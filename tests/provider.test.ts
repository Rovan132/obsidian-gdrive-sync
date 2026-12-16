import { test } from "node:test";
import assert from "node:assert/strict";
import { OneDriveRemoteStore } from "../src/onedrive";
import { DriveRemoteStore } from "../src/drive";
import { SyncEngine, type LocalStore } from "../src/engine";

// Fake Microsoft Graph + token endpoint, recording every request.
function fakeGraph() {
  const calls: { url: string; method: string }[] = [];
  const files = new Map<string, { id: string; name: string; data: Uint8Array }>();
  let seq = 0;
  const fetchFn = (async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    calls.push({ url, method });
    const json = (obj: unknown, status = 200) =>
      new Response(JSON.stringify(obj), { status });
    if (url.includes("login.microsoftonline.com")) {
      assert.match(String(init.body), /Files\.ReadWrite\.AppFolder/);
      return json({ access_token: "fake", expires_in: 3600 });
    }
    if (url.endsWith("/children?$select=id,name,size,lastModifiedDateTime&$top=1000")) {
      return json({
        value: [...files.values()].map((f) => ({
          id: f.id, name: f.name, size: f.data.byteLength,
        })),
      });
    }
    const put = url.match(/approot:\/(.+):\/content$/);
    if (put && method === "PUT") {
      const name = decodeURIComponent(put[1]);
      const existing = [...files.values()].find((f) => f.name === name);
      const id = existing?.id ?? `od-${++seq}`;
      files.set(id, { id, name, data: init.body as Uint8Array });
      return json({ id });
    }
    const content = url.match(/\/items\/(.+)\/content$/);
    if (content) {
      const f = files.get(content[1]);
      return f ? new Response(f.data as BodyInit) : new Response("nf", { status: 404 });
    }
    const del = url.match(/\/items\/(.+)$/);
    if (del && method === "DELETE") {
      files.delete(del[1]);
      return new Response(null, { status: 204 });
    }
    return new Response("unhandled " + url, { status: 500 });
  }) as typeof fetch;
  return { calls, files, fetchFn };
}

class MockLocal implements LocalStore {
  files = new Map<string, Uint8Array>();
  state = new Map<string, string>();
  async list() { return [...this.files.keys()]; }
  async read(p: string) { return this.files.get(p)!; }
  async write(p: string, d: Uint8Array) { this.files.set(p, d); }
  async remove(p: string) { this.files.delete(p); }
  async readState(n: string) { return this.state.get(n) ?? null; }
  async writeState(n: string, c: string) { this.state.set(n, c); }
  async clearState(n: string) { this.state.delete(n); }
}

test("OneDrive provider: upload/list/download/delete via Graph approot", async () => {
  const { fetchFn, calls } = fakeGraph();
  const od = new OneDriveRemoteStore(
    { clientId: "cid", clientSecret: "sec", refreshToken: "rt", tenant: "common" },
    fetchFn,
  );
  assert.equal(od.kind, "onedrive");
  const id = await od.upload("folder/note.md", new TextEncoder().encode("hi"));
  const listed = await od.list();
  assert.equal(listed[0].name, "folder%2Fnote.md"); // URL-encoded flattening
  assert.equal(new TextDecoder().decode(await od.download(id)), "hi");
  await od.delete(id);
  assert.equal((await od.list()).length, 0);
  assert.ok(calls.some((c) => c.url.includes("special/approot")));
});

test("engine syncs identically against OneDrive provider (dual-target ready)", async () => {
  const { fetchFn } = fakeGraph();
  const od = new OneDriveRemoteStore(
    { clientId: "cid", clientSecret: "sec", refreshToken: "rt", tenant: "common" },
    fetchFn,
  );
  const a = new MockLocal();
  a.files.set("note.md", new TextEncoder().encode("via onedrive"));
  const opts = {
    targetId: "onedrive", deviceName: "claw",
    includeObsidianDir: false, mode: "full" as const,
  };
  await new SyncEngine(a, od, opts).sync();
  const b = new MockLocal();
  await new SyncEngine(b, od, opts).sync();
  assert.equal(new TextDecoder().decode(b.files.get("note.md")!), "via onedrive");
  // Manifest round-trips through approot too.
  const manifest = await od.getManifest();
  assert.equal(manifest?.targetId, "onedrive");
});

// --- Large-file chunked uploads -------------------------------------------

function bigData(size: number): Uint8Array {
  const d = new Uint8Array(size);
  for (let i = 0; i < size; i++) d[i] = i % 251;
  return d;
}

test("Google Drive: file over multipart limit uses resumable chunks", async () => {
  const data = bigData(9 * 1024 * 1024 + 123); // > 4MiB limit, 2 chunks
  const received: { range: string; body: Uint8Array }[] = [];
  let chunkPuts = 0;
  const fetchFn = (async (url: string, init: RequestInit = {}) => {
    const json = (obj: unknown, status = 200, headers?: HeadersInit) =>
      new Response(JSON.stringify(obj), { status, headers });
    if (url.includes("oauth2.googleapis.com")) {
      return json({ access_token: "fake", expires_in: 3600 });
    }
    if (url.includes("uploadType=resumable")) {
      assert.equal(
        (init.headers as Record<string, string>)["X-Upload-Content-Length"],
        String(data.length),
      );
      return new Response(null, {
        status: 200,
        headers: { Location: "https://upload.example/session-1" },
      });
    }
    if (url === "https://upload.example/session-1") {
      chunkPuts++;
      const range = (init.headers as Record<string, string>)["Content-Range"];
      // First chunk: simulate a transient 500, client must retry it.
      if (chunkPuts === 1) return new Response("boom", { status: 500 });
      received.push({ range, body: init.body as Uint8Array });
      const m = range.match(/bytes (\d+)-(\d+)\/(\d+)/)!;
      const end = Number(m[2]);
      if (end + 1 < data.length) {
        return new Response(null, {
          status: 308,
          headers: { Range: `bytes=0-${end}` },
        });
      }
      return json({ id: "drive-big-1" }, 201);
    }
    return new Response("unhandled " + url, { status: 500 });
  }) as typeof fetch;
  const drive = new DriveRemoteStore(
    {
      clientId: "cid", clientSecret: "sec", refreshToken: "rt",
      folderId: "folder-1", folderName: "vault",
    },
    undefined,
    fetchFn,
  );
  const id = await drive.upload("images/big.png", data);
  assert.equal(id, "drive-big-1");
  assert.equal(received.length, 2);
  const assembled = new Uint8Array(data.length);
  for (const r of received) {
    const start = Number(r.range.match(/bytes (\d+)-/)![1]);
    assembled.set(r.body, start);
  }
  assert.deepEqual(assembled, data);
});

test("OneDrive: file over simple limit uses upload session fragments", async () => {
  const data = bigData(6 * 1024 * 1024 + 7); // > 4MiB limit, 2 fragments
  const received: { range: string; body: Uint8Array }[] = [];
  const fetchFn = (async (url: string, init: RequestInit = {}) => {
    const json = (obj: unknown, status = 200) =>
      new Response(JSON.stringify(obj), { status });
    if (url.includes("login.microsoftonline.com")) {
      return json({ access_token: "fake", expires_in: 3600 });
    }
    if (url.endsWith(":/createUploadSession")) {
      assert.match(String(init.body), /conflictBehavior/);
      return json({ uploadUrl: "https://upload.example/od-session" });
    }
    if (url === "https://upload.example/od-session") {
      // Session URL is pre-authenticated: no Authorization header.
      assert.equal(
        (init.headers as Record<string, string>)["Authorization"],
        undefined,
      );
      const range = (init.headers as Record<string, string>)["Content-Range"];
      received.push({ range, body: init.body as Uint8Array });
      const end = Number(range.match(/bytes \d+-(\d+)\//)![1]);
      if (end + 1 < data.length) {
        return json({ nextExpectedRanges: [`${end + 1}-`] }, 202);
      }
      return json({ id: "od-big-1" }, 201);
    }
    return new Response("unhandled " + url, { status: 500 });
  }) as typeof fetch;
  const od = new OneDriveRemoteStore(
    { clientId: "cid", clientSecret: "sec", refreshToken: "rt", tenant: "common" },
    fetchFn,
  );
  const id = await od.upload("images/big.png", data);
  assert.equal(id, "od-big-1");
  assert.equal(received.length, 2);
  const assembled = new Uint8Array(data.length);
  for (const r of received) {
    const start = Number(r.range.match(/bytes (\d+)-/)![1]);
    assembled.set(r.body, start);
  }
  assert.deepEqual(assembled, data);
});
