// Sync engine core. Deliberately decoupled from Obsidian and Google Drive:
// it only talks to the LocalStore / RemoteStore interfaces below, so the
// whole diff / conflict / journal logic is unit-testable with mocks.

export interface FileMeta {
  hash: string;
  size: number;
  updatedAt: number;
  driveId?: string;
  deleted?: boolean; // tombstone
}

export interface Manifest {
  version: 1;
  targetId: string;
  files: Record<string, FileMeta>;
}

export interface LocalStore {
  /** All vault-relative file paths currently present. */
  list(): Promise<string[]>;
  read(path: string): Promise<Uint8Array>;
  write(path: string, data: Uint8Array): Promise<void>;
  remove(path: string): Promise<void>;
  /** Persist small JSON state (manifest / journal). Must be atomic-ish:
   *  write to temp then rename where the platform allows. */
  readState(name: string): Promise<string | null>;
  writeState(name: string, content: string): Promise<void>;
  clearState(name: string): Promise<void>;
}

import { LOCK_NAME, type StorageProvider } from "./provider";
import { isTextPath, threeWayMerge } from "./merge";
/** Engine depends only on the provider abstraction (Drive / OneDrive / mock). */
export type RemoteStore = StorageProvider;

export type ActionKind =
  | "upload"
  | "download"
  | "deleteRemote"
  | "deleteLocal"
  | "conflict"
  | "merge";

export interface Action {
  kind: ActionKind;
  path: string;
  driveId?: string;
  /** For conflict: where the remote copy is saved locally. */
  conflictPath?: string;
  /** For merge: computed merged text, persisted in journal before applying
   *  so a crash-resume re-applies the same result instead of re-merging. */
  mergedText?: string;
  done?: boolean;
}

export interface Journal {
  targetId: string;
  startedAt: number;
  actions: Action[];
  /** Manifest to commit (locally + remotely) after all actions succeed. */
  nextManifest: Manifest;
}

export interface SyncOptions {
  targetId: string;
  deviceName: string;
  includeObsidianDir: boolean;
  mode: "full" | "pull" | "push";
  now?: () => number;
  /** Test hook: throw after N completed actions to simulate a crash. */
  crashAfterActions?: number;
  /** Push lock TTL; expired locks are ignored (crash-safe). Default 10 min. */
  lockTtlMs?: number;
  onWarning?: (msg: string) => void;
}

export async function sha256(data: Uint8Array): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", data as BufferSource);
  return [...new Uint8Array(buf)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function emptyManifest(targetId: string): Manifest {
  return { version: 1, targetId, files: {} };
}

/**
 * Deterministic conflict-copy name: one copy per file per device.
 * A repeated conflict updates the same copy instead of proliferating.
 */
export function conflictName(path: string, device: string, _ts?: number): string {
  const slash = path.lastIndexOf("/");
  const dir = slash >= 0 ? path.slice(0, slash + 1) : "";
  const base = slash >= 0 ? path.slice(slash + 1) : path;
  const dot = base.lastIndexOf(".");
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const ext = dot > 0 ? base.slice(dot) : "";
  return `${dir}${stem} (衝突副本 ${device})${ext}`;
}

export function isConflictCopy(path: string): boolean {
  return / \(衝突副本 [^)]+\)(\.[^.]+)?$/.test(path);
}

/** Paths differing only by case (Note.md vs note.md): Windows treats them
 *  as one file, iOS as two. Never silently eat one; caller must surface. */
export function detectCaseConflicts(paths: Iterable<string>): string[][] {
  const byLower = new Map<string, Set<string>>();
  for (const p of paths) {
    const k = p.toLowerCase();
    if (!byLower.has(k)) byLower.set(k, new Set());
    byLower.get(k)!.add(p);
  }
  return [...byLower.values()].filter((v) => v.size > 1).map((v) => [...v].sort());
}

interface LocalScan {
  meta: Record<string, FileMeta>;
}

export class SyncEngine {
  constructor(
    private local: LocalStore,
    private remote: RemoteStore,
    private opts: SyncOptions,
  ) {}

  private stateName(kind: "manifest" | "journal" | "base"): string {
    return `${kind}-${this.opts.targetId}.json`;
  }

  private included(path: string): boolean {
    if (!this.opts.includeObsidianDir && path.startsWith(".obsidian/"))
      return false;
    return true;
  }

  /** Full scan: hash every file. This is what catches external edits. */
  async scanLocal(): Promise<LocalScan> {
    const meta: Record<string, FileMeta> = {};
    for (const path of await this.local.list()) {
      if (!this.included(path)) continue;
      const data = await this.local.read(path);
      meta[path] = {
        hash: await sha256(data),
        size: data.byteLength,
        updatedAt: 0,
      };
    }
    return { meta };
  }

  private async loadLocalManifest(): Promise<Manifest> {
    const raw = await this.local.readState(this.stateName("manifest"));
    return raw ? (JSON.parse(raw) as Manifest) : emptyManifest(this.opts.targetId);
  }

  /** Base text snapshots (last synced content) enable three-way merge. */
  private async loadBaseSnapshots(): Promise<Record<string, string>> {
    const raw = await this.local.readState(this.stateName("base"));
    return raw ? (JSON.parse(raw) as Record<string, string>) : {};
  }

  private async saveBaseSnapshots(next: Manifest): Promise<void> {
    const snaps: Record<string, string> = {};
    for (const [path, meta] of Object.entries(next.files)) {
      if (meta.deleted || !isTextPath(path) || meta.size > 262144) continue;
      try {
        snaps[path] = new TextDecoder().decode(await this.local.read(path));
      } catch { /* file may not exist locally in pull/push modes */ }
    }
    await this.local.writeState(this.stateName("base"), JSON.stringify(snaps));
  }

  /** Three-way diff: base = last synced manifest, local scan, remote manifest. */
  plan(
    base: Manifest,
    localMeta: Record<string, FileMeta>,
    remote: Manifest,
  ): { actions: Action[]; next: Manifest } {
    const now = (this.opts.now ?? Date.now)();
    const actions: Action[] = [];
    const next: Manifest = emptyManifest(this.opts.targetId);
    const paths = new Set([
      ...Object.keys(base.files),
      ...Object.keys(localMeta),
      ...Object.keys(remote.files),
    ]);

    for (const path of [...paths].sort()) {
      if (!this.included(path)) continue;
      const b = base.files[path];
      const l = localMeta[path];
      const r = remote.files[path];
      const baseHash = b && !b.deleted ? b.hash : undefined;
      const localHash = l?.hash;
      const remoteHash = r && !r.deleted ? r.hash : undefined;
      const localChanged = localHash !== baseHash;
      const remoteChanged = remoteHash !== baseHash;
      const mode = this.opts.mode;

      const keepRemote = () => {
        if (r) next.files[path] = { ...r };
      };
      const keepLocalAsSynced = (driveId?: string) => {
        if (l)
          next.files[path] = {
            hash: l.hash,
            size: l.size,
            updatedAt: now,
            driveId: driveId ?? r?.driveId,
          };
      };

      if (!localChanged && !remoteChanged) {
        keepRemote();
        continue;
      }
      if (localChanged && remoteChanged && localHash === remoteHash) {
        // Both sides made the same change (or both deleted).
        if (localHash) keepLocalAsSynced();
        else if (r) next.files[path] = { ...r, deleted: true, updatedAt: now };
        continue;
      }

      if (localChanged && !remoteChanged) {
        if (mode === "pull") {
          keepRemote(); // local change not pushed; base stays remote state
          // Mark base as remote so the local change is re-detected next full sync:
          // we achieve that by keeping remote meta; local hash != base hash.
          continue;
        }
        if (l) {
          actions.push({ kind: "upload", path, driveId: r?.driveId });
          keepLocalAsSynced();
        } else {
          // Local delete -> tombstone on remote.
          if (r?.driveId)
            actions.push({ kind: "deleteRemote", path, driveId: r.driveId });
          next.files[path] = {
            hash: baseHash ?? "",
            size: 0,
            updatedAt: now,
            deleted: true,
          };
        }
        continue;
      }

      if (remoteChanged && !localChanged) {
        if (mode === "push") {
          keepRemote();
          continue;
        }
        if (r && !r.deleted) {
          actions.push({ kind: "download", path, driveId: r.driveId });
          keepRemote();
        } else {
          // Remote tombstone -> delete locally, keep tombstone in manifest.
          if (l) actions.push({ kind: "deleteLocal", path });
          if (r) next.files[path] = { ...r };
        }
        continue;
      }

      // Both changed, differently: conflict. Never overwrite silently.
      if (mode === "pull") {
        keepRemote();
        continue;
      }
      if (mode === "push") {
        keepRemote();
        continue;
      }
      if (l && r && !r.deleted) {
        if (isConflictCopy(path)) {
          // Anti-proliferation: a conflict copy never spawns another copy.
          // Local version wins the copy path (device resolving it).
          actions.push({ kind: "upload", path, driveId: r.driveId });
          keepLocalAsSynced();
        } else if (isTextPath(path)) {
          // Try three-way merge at execution; falls back to conflict copy.
          actions.push({ kind: "merge", path, driveId: r.driveId });
          keepLocalAsSynced();
        } else {
          const cp = conflictName(path, this.opts.deviceName, now);
          actions.push({
            kind: "conflict",
            path,
            driveId: r.driveId,
            conflictPath: cp,
          });
          keepLocalAsSynced();
        }
        // Conflict copy itself becomes a new local file; it will be picked
        // up as an upload on the next sync (recorded after execution).
      } else if (l && (!r || r.deleted)) {
        // Remote deleted, local edited: keep local, re-upload (resurrect by edit).
        actions.push({ kind: "upload", path });
        keepLocalAsSynced(undefined);
      } else if (!l && r && !r.deleted) {
        // Local deleted, remote edited: keep remote, download it back.
        actions.push({ kind: "download", path, driveId: r.driveId });
        keepRemote();
      }
    }
    return { actions, next };
  }

  private async verifyRemote(id: string, expectedHash: string, path: string): Promise<void> {
    const back = await this.remote.download(id);
    if ((await sha256(back)) !== expectedHash)
      throw new Error(`hash mismatch after upload (verified by re-download): ${path}`);
  }

  private async executeAction(
    a: Action,
    next: Manifest,
    persistJournal: () => Promise<void>,
  ): Promise<void> {
    switch (a.kind) {
      case "upload": {
        const data = await this.local.read(a.path);
        const id = await this.remote.upload(a.path, data, a.driveId);
        const sentHash = await sha256(data);
        const entry = next.files[a.path];
        if (entry && entry.hash !== sentHash)
          throw new Error(`hash mismatch after upload: ${a.path}`);
        await this.verifyRemote(id, sentHash, a.path);
        if (entry) entry.driveId = id;
        break;
      }
      case "download": {
        if (!a.driveId) throw new Error(`download without driveId: ${a.path}`);
        const data = await this.remote.download(a.driveId);
        const entry = next.files[a.path];
        if (entry && (await sha256(data)) !== entry.hash)
          throw new Error(`hash mismatch after download: ${a.path}`);
        await this.local.write(a.path, data);
        break;
      }
      case "deleteRemote":
        if (a.driveId) await this.remote.delete(a.driveId);
        break;
      case "deleteLocal":
        await this.local.remove(a.path);
        break;
      case "conflict": {
        if (!a.driveId || !a.conflictPath)
          throw new Error(`conflict missing fields: ${a.path}`);
        // Remote version preserved as conflict copy, local version uploaded.
        const remoteData = await this.remote.download(a.driveId);
        await this.local.write(a.conflictPath, remoteData);
        const localData = await this.local.read(a.path);
        const id = await this.remote.upload(a.path, localData, a.driveId);
        await this.verifyRemote(id, await sha256(localData), a.path);
        const entry = next.files[a.path];
        if (entry) entry.driveId = id;
        break;
      }
      case "merge": {
        if (!a.driveId) throw new Error(`merge without driveId: ${a.path}`);
        if (a.mergedText === undefined) {
          const snaps = await this.loadBaseSnapshots();
          const baseText = snaps[a.path];
          const localText = new TextDecoder().decode(await this.local.read(a.path));
          const remoteText = new TextDecoder().decode(
            await this.remote.download(a.driveId),
          );
          const merged =
            baseText !== undefined
              ? threeWayMerge(baseText, localText, remoteText)
              : null;
          if (merged === null) {
            // Same-line overlap or no base snapshot: conflict copy fallback.
            a.kind = "conflict";
            a.conflictPath = conflictName(a.path, this.opts.deviceName);
            await persistJournal();
            await this.executeAction(a, next, persistJournal);
            break;
          }
          a.mergedText = merged;
          await persistJournal(); // crash-resume re-applies same result
        }
        const data = new TextEncoder().encode(a.mergedText);
        await this.local.write(a.path, data);
        const id = await this.remote.upload(a.path, data, a.driveId);
        const hash = await sha256(data);
        await this.verifyRemote(id, hash, a.path);
        const entry = next.files[a.path];
        if (entry) {
          entry.hash = hash;
          entry.size = data.byteLength;
          entry.driveId = id;
        }
        break;
      }
    }
  }

  private async acquireLock(): Promise<{ id: string; token: string } | null> {
    const now = (this.opts.now ?? Date.now)();
    const ttl = this.opts.lockTtlMs ?? 10 * 60 * 1000;
    const token = `${this.opts.deviceName}-${now}-${Math.random().toString(36).slice(2)}`;
    const existing = (await this.remote.list()).find((f) => f.name === LOCK_NAME);
    if (existing) {
      try {
        const lock = JSON.parse(new TextDecoder().decode(await this.remote.download(existing.id)));
        if (lock.expiresAt > now && lock.device !== this.opts.deviceName) return null;
      } catch { /* unreadable lock: treat as expired */ }
    }
    const id = await this.remote.upload(
      LOCK_NAME,
      new TextEncoder().encode(JSON.stringify({
        device: this.opts.deviceName, token, expiresAt: now + ttl,
      })),
      existing?.id,
    );
    // Re-read to detect a simultaneous pusher winning the race.
    try {
      const back = JSON.parse(new TextDecoder().decode(await this.remote.download(id)));
      if (back.token !== token) return null;
    } catch { return null; }
    return { id, token };
  }

  /** Run one sync. Resumes an unfinished journal first (crash recovery). */
  async sync(): Promise<{ actions: Action[]; resumed: boolean; locked?: boolean }> {
    const lock = await this.acquireLock();
    if (!lock) {
      this.opts.onWarning?.("另一台設備正在同步，本次跳過（推送鎖）");
      return { actions: [], resumed: false, locked: true };
    }
    try {
      return await this.syncLocked();
    } finally {
      try { await this.remote.delete(lock.id); } catch { /* expires anyway */ }
    }
  }

  private async syncLocked(): Promise<{ actions: Action[]; resumed: boolean }> {
    const existingRaw = await this.local.readState(this.stateName("journal"));
    let journal: Journal;
    let resumed = false;

    if (existingRaw) {
      journal = JSON.parse(existingRaw) as Journal;
      resumed = journal.actions.some((a) => !a.done);
    } else {
      const base = await this.loadLocalManifest();
      const remote =
        (await this.remote.getManifest()) ?? emptyManifest(this.opts.targetId);
      const scan = await this.scanLocal();
      const caseConflicts = detectCaseConflicts([
        ...Object.keys(base.files),
        ...Object.keys(scan.meta),
        ...Object.keys(remote.files),
      ]);
      if (caseConflicts.length > 0) {
        const msg = `大小寫衝突（同一路徑僅大小寫不同），已停止同步避免吃檔：${caseConflicts.map((g) => g.join(" / ")).join("; ")}`;
        this.opts.onWarning?.(msg);
        throw new Error(msg);
      }
      const { actions, next } = this.plan(base, scan.meta, remote);
      journal = {
        targetId: this.opts.targetId,
        startedAt: (this.opts.now ?? Date.now)(),
        actions,
        nextManifest: next,
      };
      await this.local.writeState(
        this.stateName("journal"),
        JSON.stringify(journal),
      );
    }

    const persistJournal = () =>
      this.local.writeState(this.stateName("journal"), JSON.stringify(journal));
    let completed = 0;
    for (const action of journal.actions) {
      if (action.done) continue;
      await this.executeAction(action, journal.nextManifest, persistJournal);
      action.done = true;
      completed++;
      await persistJournal();
      if (
        this.opts.crashAfterActions !== undefined &&
        completed >= this.opts.crashAfterActions
      ) {
        throw new Error("simulated crash");
      }
    }

    // Commit manifests last, remote first then local, then clear journal.
    await this.remote.putManifest(journal.nextManifest);
    await this.local.writeState(
      this.stateName("manifest"),
      JSON.stringify(journal.nextManifest),
    );
    await this.saveBaseSnapshots(journal.nextManifest);
    await this.local.clearState(this.stateName("journal"));
    return { actions: journal.actions, resumed };
  }
}
