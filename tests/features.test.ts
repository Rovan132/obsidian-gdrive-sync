import { test } from "node:test";
import assert from "node:assert/strict";
import {
  SyncEngine,
  conflictName,
  detectCaseConflicts,
  isConflictCopy,
  type LocalStore,
  type Manifest,
  type RemoteStore,
} from "../src/engine";
import { flattenPath, LOCK_NAME } from "../src/provider";
import { threeWayMerge } from "../src/merge";
import { Debouncer } from "../src/debounce";

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);

class MockLocal implements LocalStore {
  files = new Map<string, Uint8Array>();
  state = new Map<string, string>();
  async list() { return [...this.files.keys()]; }
  async read(p: string) {
    const f = this.files.get(p);
    if (!f) throw new Error(`missing ${p}`);
    return f;
  }
  async write(p: string, d: Uint8Array) { this.files.set(p, d); }
  async remove(p: string) { this.files.delete(p); }
  async readState(n: string) { return this.state.get(n) ?? null; }
  async writeState(n: string, c: string) { this.state.set(n, c); }
  async clearState(n: string) { this.state.delete(n); }
}

class MockRemote implements RemoteStore {
  readonly kind = "google-drive" as const;
  manifest: Manifest | null = null;
  blobs = new Map<string, Uint8Array>();
  names = new Map<string, string>();
  private seq = 0;
  async getManifest() { return this.manifest ? structuredClone(this.manifest) : null; }
  async putManifest(m: Manifest) { this.manifest = structuredClone(m); }
  async upload(path: string, data: Uint8Array, existingId?: string) {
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
  async delete(id: string) { this.blobs.delete(id); this.names.delete(id); }
  async list() {
    return [...this.blobs.keys()].map((id) => ({ id, name: this.names.get(id) ?? id }));
  }
  async metadata(id: string) {
    return this.blobs.has(id) ? { id, name: this.names.get(id) ?? id } : null;
  }
}

function engine(local: MockLocal, remote: MockRemote, device = "claw") {
  return new SyncEngine(local, remote, {
    targetId: "default",
    deviceName: device,
    includeObsidianDir: false,
    mode: "full",
    now: () => 1_700_000_000_000,
  });
}

async function twoDevicesAtBase(content: string, path = "note.md") {
  const remote = new MockRemote();
  const a = new MockLocal();
  a.files.set(path, enc(content));
  await engine(a, remote, "A").sync();
  const b = new MockLocal();
  await engine(b, remote, "B").sync();
  return { remote, a, b };
}

test("merge: edits in different paragraphs auto-merge", async () => {
  const { remote, a, b } = await twoDevicesAtBase("段一\n段二\n段三");
  a.files.set("note.md", enc("段一改\n段二\n段三"));
  await engine(a, remote, "A").sync();
  b.files.set("note.md", enc("段一\n段二\n段三改"));
  const { actions } = await engine(b, remote, "B").sync();
  assert.equal(actions[0].kind, "merge");
  assert.equal(dec(b.files.get("note.md")!), "段一改\n段二\n段三改");
  assert.equal([...b.files.keys()].some((p) => isConflictCopy(p)), false);
});

test("merge: both append at end -> abc+def in push order", async () => {
  const { remote, a, b } = await twoDevicesAtBase("開會紀錄：");
  a.files.set("note.md", enc("開會紀錄：abc abc"));
  await engine(a, remote, "A").sync(); // abc pushed first
  b.files.set("note.md", enc("開會紀錄：def def"));
  await engine(b, remote, "B").sync();
  assert.equal(dec(b.files.get("note.md")!), "開會紀錄：abc abcdef def");
});

test("merge unit: same line overlap returns null", () => {
  assert.equal(threeWayMerge("x", "y", "z"), null);
  assert.equal(threeWayMerge("a\nb\nc", "A\nb\nc", "a\nb\nC"), "A\nb\nC");
});

test("conflict copy anti-proliferation: one copy per device, no copy-of-copy", async () => {
  const { remote, a, b } = await twoDevicesAtBase("base");
  a.files.set("note.md", enc("A1"));
  await engine(a, remote, "A").sync();
  b.files.set("note.md", enc("B1"));
  await engine(b, remote, "B").sync(); // same-line -> conflict copy
  const copies1 = [...b.files.keys()].filter(isConflictCopy);
  assert.equal(copies1.length, 1);
  assert.equal(copies1[0], conflictName("note.md", "B"));

  await engine(b, remote, "B").sync(); // copy uploads
  // Both edit the conflict copy itself -> must not spawn copy-of-copy.
  const copyPath = copies1[0];
  a.files.set(copyPath, enc("copy A edit"));
  await engine(a, remote, "A").sync();
  b.files.set(copyPath, enc("copy B edit"));
  await engine(b, remote, "B").sync();
  const copies2 = [...b.files.keys()].filter(isConflictCopy);
  assert.equal(copies2.length, 1, `copies: ${copies2.join(",")}`);
  assert.equal(dec(b.files.get(copyPath)!), "copy B edit");

  // Resolving by deleting the copy propagates via tombstone, no revival.
  b.files.delete(copyPath);
  await engine(b, remote, "B").sync();
  await engine(a, remote, "A").sync();
  assert.equal(a.files.has(copyPath), false);
  await engine(a, remote, "A").sync();
  assert.equal(a.files.has(copyPath), false);
});

test("binary conflict makes copy, never merges", async () => {
  const remote = new MockRemote();
  const a = new MockLocal();
  a.files.set("img.png", new Uint8Array([1, 2, 3]));
  await engine(a, remote, "A").sync();
  const b = new MockLocal();
  await engine(b, remote, "B").sync();
  a.files.set("img.png", new Uint8Array([9, 9]));
  await engine(a, remote, "A").sync();
  b.files.set("img.png", new Uint8Array([7, 7]));
  const { actions } = await engine(b, remote, "B").sync();
  assert.equal(actions[0].kind, "conflict");
  assert.deepEqual(b.files.get("img.png"), new Uint8Array([7, 7]));
});

test("flattening never collides: a/b.md vs a__b.md vs a%2Fb.md", async () => {
  assert.notEqual(flattenPath("a/b.md"), flattenPath("a__b.md"));
  assert.notEqual(flattenPath("a/b.md"), flattenPath("a%2Fb.md"));
  const remote = new MockRemote();
  const local = new MockLocal();
  local.files.set("a/b.md", enc("nested"));
  local.files.set("a__b.md", enc("flat"));
  await engine(local, remote).sync();
  const other = new MockLocal();
  await engine(other, remote).sync();
  assert.equal(dec(other.files.get("a/b.md")!), "nested");
  assert.equal(dec(other.files.get("a__b.md")!), "flat");
});

test("push lock: held by other device blocks sync, expired lock ignored", async () => {
  const remote = new MockRemote();
  const local = new MockLocal();
  local.files.set("note.md", enc("x"));
  await remote.upload(LOCK_NAME, enc(JSON.stringify({
    device: "other", token: "t", expiresAt: 1_700_000_000_000 + 60000,
  })));
  const blocked = await engine(local, remote).sync();
  assert.equal(blocked.locked, true);
  assert.equal(blocked.actions.length, 0);

  // Expire it: sync proceeds and cleans the lock up.
  const lockId = [...remote.names.entries()].find(([, n]) => n === LOCK_NAME)![0];
  remote.blobs.set(lockId, enc(JSON.stringify({
    device: "other", token: "t", expiresAt: 1_700_000_000_000 - 1,
  })));
  const ok = await engine(local, remote).sync();
  assert.equal(ok.locked, undefined);
  assert.equal([...remote.names.values()].includes(LOCK_NAME), false);
});

test("case conflict Note.md vs note.md aborts with warning, no overwrite", async () => {
  assert.deepEqual(detectCaseConflicts(["Note.md", "note.md", "x.md"]), [["Note.md", "note.md"]]);
  const remote = new MockRemote();
  const local = new MockLocal();
  local.files.set("Note.md", enc("upper"));
  local.files.set("note.md", enc("lower"));
  const warnings: string[] = [];
  const e = new SyncEngine(local, remote, {
    targetId: "default", deviceName: "claw", includeObsidianDir: false,
    mode: "full", now: () => 1_700_000_000_000,
    onWarning: (m) => warnings.push(m),
  });
  await assert.rejects(e.sync(), /大小寫衝突/);
  assert.equal(warnings.length, 1);
  assert.equal(remote.manifest, null);
});

test("debouncer: repeated edits fire once after quiet period", async () => {
  let calls = 0;
  const d = new Debouncer(30, () => calls++);
  d.schedule();
  d.schedule();
  d.schedule();
  assert.equal(d.pending, true);
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(calls, 1);
  d.schedule();
  d.cancel();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(calls, 1);
});
