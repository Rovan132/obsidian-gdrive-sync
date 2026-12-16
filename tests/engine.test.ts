import { test } from "node:test";
import assert from "node:assert/strict";
import {
  SyncEngine,
  type LocalStore,
  type Manifest,
  type RemoteStore,
} from "../src/engine";

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);

class MockLocal implements LocalStore {
  files = new Map<string, Uint8Array>();
  state = new Map<string, string>();
  async list() {
    return [...this.files.keys()];
  }
  async read(p: string) {
    const f = this.files.get(p);
    if (!f) throw new Error(`missing ${p}`);
    return f;
  }
  async write(p: string, d: Uint8Array) {
    this.files.set(p, d);
  }
  async remove(p: string) {
    this.files.delete(p);
  }
  async readState(n: string) {
    return this.state.get(n) ?? null;
  }
  async writeState(n: string, c: string) {
    this.state.set(n, c);
  }
  async clearState(n: string) {
    this.state.delete(n);
  }
}

class MockRemote implements RemoteStore {
  readonly kind = "google-drive" as const;
  manifest: Manifest | null = null;
  blobs = new Map<string, Uint8Array>(); // driveId -> content
  names = new Map<string, string>(); // driveId -> remote name
  uploads = 0;
  private seq = 0;
  async getManifest() {
    return this.manifest ? structuredClone(this.manifest) : null;
  }
  async putManifest(m: Manifest) {
    this.manifest = structuredClone(m);
  }
  async upload(path: string, data: Uint8Array, existingId?: string) {
    this.uploads++;
    const id = existingId ?? `drive-${++this.seq}`;
    this.blobs.set(id, data);
    this.names.set(id, path);
    return id;
  }
  async download(id: string) {
    const b = this.blobs.get(id);
    if (!b) throw new Error(`missing blob ${id}`);
    return b;
  }
  async delete(id: string) {
    this.blobs.delete(id);
    this.names.delete(id);
  }
  async list() {
    return [...this.blobs.keys()].map((id) => ({ id, name: this.names.get(id) ?? id }));
  }
  async metadata(id: string) {
    return this.blobs.has(id) ? { id, name: this.names.get(id) ?? id } : null;
  }
}

function engine(
  local: MockLocal,
  remote: MockRemote,
  extra: Partial<ConstructorParameters<typeof SyncEngine>[2]> = {},
) {
  return new SyncEngine(local, remote, {
    targetId: "default",
    deviceName: "claw",
    includeObsidianDir: false,
    mode: "full",
    now: () => 1_700_000_000_000,
    ...extra,
  });
}

test("first sync uploads existing vault files (non-empty vault OK)", async () => {
  const local = new MockLocal();
  local.files.set("note.md", enc("hello"));
  local.files.set("folder/a.md", enc("a"));
  const remote = new MockRemote();
  const { actions } = await engine(local, remote).sync();
  assert.equal(actions.filter((a) => a.kind === "upload").length, 2);
  assert.equal(Object.keys(remote.manifest!.files).length, 2);
});

test("second device pulls remote files", async () => {
  const remote = new MockRemote();
  const a = new MockLocal();
  a.files.set("note.md", enc("from A"));
  await engine(a, remote).sync();

  const b = new MockLocal();
  const { actions } = await engine(b, remote).sync();
  assert.equal(actions[0].kind, "download");
  assert.equal(dec(b.files.get("note.md")!), "from A");
});

test("external edit is detected by full scan", async () => {
  const remote = new MockRemote();
  const local = new MockLocal();
  local.files.set("spec.md", enc("v1"));
  await engine(local, remote).sync();
  // Simulate Muse writing the file outside Obsidian: no event, just bytes.
  local.files.set("spec.md", enc("v2 external"));
  const { actions } = await engine(local, remote).sync();
  assert.deepEqual(actions.map((x) => x.kind), ["upload"]);
  const id = remote.manifest!.files["spec.md"].driveId!;
  assert.equal(dec(remote.blobs.get(id)!), "v2 external");
});

test("both sides edited -> conflict copy kept, local wins main path", async () => {
  const remote = new MockRemote();
  const a = new MockLocal();
  a.files.set("note.md", enc("base"));
  await engine(a, remote).sync();
  const b = new MockLocal();
  await engine(b, remote).sync(); // b now at base

  a.files.set("note.md", enc("edit from A"));
  await engine(a, remote).sync();
  b.files.set("note.md", enc("edit from B"));
  const { actions } = await engine(b, remote).sync();

  assert.equal(actions[0].kind, "conflict");
  assert.equal(dec(b.files.get("note.md")!), "edit from B");
  const conflictPath = [...b.files.keys()].find((p) => p.includes("衝突副本"));
  assert.ok(conflictPath, "conflict copy exists");
  assert.equal(dec(b.files.get(conflictPath!)!), "edit from A");
});

test("delete creates tombstone and propagates, no resurrection", async () => {
  const remote = new MockRemote();
  const a = new MockLocal();
  a.files.set("note.md", enc("x"));
  await engine(a, remote).sync();
  const b = new MockLocal();
  await engine(b, remote).sync();

  a.files.delete("note.md");
  await engine(a, remote).sync();
  assert.equal(remote.manifest!.files["note.md"].deleted, true);

  const { actions } = await engine(b, remote).sync();
  assert.deepEqual(actions.map((x) => x.kind), ["deleteLocal"]);
  assert.equal(b.files.has("note.md"), false);

  // Syncing again must not resurrect it.
  const again = await engine(b, remote).sync();
  assert.equal(again.actions.length, 0);
  assert.equal(b.files.has("note.md"), false);
});

test("crash mid-sync resumes journal without redoing done actions", async () => {
  const remote = new MockRemote();
  const local = new MockLocal();
  local.files.set("1.md", enc("1"));
  local.files.set("2.md", enc("2"));
  local.files.set("3.md", enc("3"));

  await assert.rejects(
    engine(local, remote, { crashAfterActions: 1 }).sync(),
    /simulated crash/,
  );
  const uploadsBeforeResume = remote.uploads;
  assert.equal(remote.manifest, null); // manifest not committed yet

  const { actions, resumed } = await engine(local, remote).sync();
  assert.equal(resumed, true);
  assert.equal(actions.length, 3);
  // Resumed run uploads only the 2 remaining files (+1 lock), no duplicates.
  assert.equal(remote.uploads, uploadsBeforeResume + 3);
  assert.equal(Object.keys(remote.manifest!.files).length, 3);
  // Journal cleared after successful commit.
  assert.equal([...local.state.keys()].some((k) => k.startsWith("journal")), false);
});

test("binary image files round-trip byte-identical", async () => {
  const remote = new MockRemote();
  const a = new MockLocal();
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x10, 0x80]);
  a.files.set("img/pic.png", png);
  await engine(a, remote).sync();
  const b = new MockLocal();
  await engine(b, remote).sync();
  assert.deepEqual(b.files.get("img/pic.png"), png);
});

test(".obsidian dir excluded by default", async () => {
  const remote = new MockRemote();
  const local = new MockLocal();
  local.files.set(".obsidian/plugins/x/main.js", enc("code"));
  local.files.set("note.md", enc("n"));
  const { actions } = await engine(local, remote).sync();
  assert.deepEqual(actions.map((x) => x.path), ["note.md"]);
});

test("pull mode does not push local changes", async () => {
  const remote = new MockRemote();
  const local = new MockLocal();
  local.files.set("note.md", enc("local only"));
  const { actions } = await engine(local, remote, { mode: "pull" }).sync();
  assert.equal(actions.length, 0);
  assert.equal(remote.blobs.size, 0); // only the transient lock was uploaded
});
