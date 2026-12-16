// Google Drive REST client (drive.file scope).
// Credentials come from plugin settings (user's own Google Cloud project);
// nothing secret is hard-coded here.
import type { Manifest } from "./engine";
import { flattenPath, MANIFEST_NAME, type RemoteFileMeta, type StorageProvider } from "./provider";

export interface DriveCredentials {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  /** Drive folder id that holds the vault mirror; created on first sync if empty. */
  folderId: string;
  folderName: string;
}


// Multipart upload is only suitable for small files (Drive API guidance:
// under 5MB). Anything larger goes through a resumable session, chunked
// in multiples of 256KB as the API requires.
const MULTIPART_LIMIT = 4 * 1024 * 1024;
const RESUMABLE_CHUNK = 8 * 1024 * 1024;

export class DriveRemoteStore implements StorageProvider {
  readonly kind = "google-drive" as const;
  private accessToken: string | null = null;
  private tokenExpiry = 0;

  constructor(
    private creds: DriveCredentials,
    private onFolderCreated?: (folderId: string) => Promise<void>,
    private fetchFn: typeof fetch = (...args) => fetch(...args),
  ) {}

  private async token(): Promise<string> {
    if (this.accessToken && Date.now() < this.tokenExpiry) return this.accessToken;
    const res = await this.fetchFn("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: this.creds.clientId,
        client_secret: this.creds.clientSecret,
        refresh_token: this.creds.refreshToken,
        grant_type: "refresh_token",
      }),
    });
    if (!res.ok) throw new Error(`token refresh failed: ${res.status}`);
    const json = (await res.json()) as { access_token: string; expires_in: number };
    this.accessToken = json.access_token;
    this.tokenExpiry = Date.now() + (json.expires_in - 60) * 1000;
    return this.accessToken;
  }

  private async api(path: string, init: RequestInit = {}): Promise<Response> {
    const res = await this.fetchFn(`https://www.googleapis.com/${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${await this.token()}`,
        ...(init.headers ?? {}),
      },
    });
    if (!res.ok) throw new Error(`Drive API ${path}: ${res.status}`);
    return res;
  }

  private async ensureFolder(): Promise<string> {
    if (this.creds.folderId) return this.creds.folderId;
    const res = await this.api("drive/v3/files", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: this.creds.folderName || "Obsidian Vault Sync",
        mimeType: "application/vnd.google-apps.folder",
      }),
    });
    const json = (await res.json()) as { id: string };
    this.creds.folderId = json.id;
    await this.onFolderCreated?.(json.id);
    return json.id;
  }

  private async findManifestId(): Promise<string | null> {
    const folderId = await this.ensureFolder();
    const q = encodeURIComponent(
      `'${folderId}' in parents and name='${MANIFEST_NAME}' and trashed=false`,
    );
    const res = await this.api(`drive/v3/files?q=${q}&fields=files(id)`);
    const json = (await res.json()) as { files: { id: string }[] };
    return json.files[0]?.id ?? null;
  }

  async getManifest(): Promise<Manifest | null> {
    const id = await this.findManifestId();
    if (!id) return null;
    const data = await this.download(id);
    return JSON.parse(new TextDecoder().decode(data)) as Manifest;
  }

  async putManifest(m: Manifest): Promise<void> {
    const data = new TextEncoder().encode(JSON.stringify(m));
    const existing = await this.findManifestId();
    await this.uploadRaw(MANIFEST_NAME, data, existing ?? undefined);
  }

  private async uploadRaw(
    name: string,
    data: Uint8Array,
    existingId?: string,
    vaultPath?: string,
  ): Promise<string> {
    const folderId = await this.ensureFolder();
    const metadata: Record<string, unknown> = existingId
      ? { name }
      : { name, parents: [folderId] };
    if (vaultPath) metadata.appProperties = { vaultPath };
    if (data.length > MULTIPART_LIMIT) {
      return this.uploadResumable(metadata, data, existingId);
    }
    const boundary = `----gdrive-sync-${Date.now()}`;
    const head = new TextEncoder().encode(
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`,
    );
    const tail = new TextEncoder().encode(`\r\n--${boundary}--`);
    const body = new Uint8Array(head.length + data.length + tail.length);
    body.set(head, 0);
    body.set(data, head.length);
    body.set(tail, head.length + data.length);
    const url = existingId
      ? `upload/drive/v3/files/${existingId}?uploadType=multipart`
      : `upload/drive/v3/files?uploadType=multipart`;
    const res = await this.api(url, {
      method: existingId ? "PATCH" : "POST",
      headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
      body: body as BodyInit,
    });
    const json = (await res.json()) as { id: string };
    return json.id;
  }

  /** Resumable upload for large files (images, PDFs). Chunks of 8MiB;
   *  a 308 response carries the byte range Drive actually received, so
   *  we resume from there instead of assuming the whole chunk landed.
   *  Transient 5xx/network failures retry the same chunk up to 3 times;
   *  the journal in the engine still guards the overall sync. */
  private async uploadResumable(
    metadata: Record<string, unknown>,
    data: Uint8Array,
    existingId?: string,
  ): Promise<string> {
    const startUrl = existingId
      ? `upload/drive/v3/files/${existingId}?uploadType=resumable`
      : `upload/drive/v3/files?uploadType=resumable`;
    const start = await this.api(startUrl, {
      method: existingId ? "PATCH" : "POST",
      headers: {
        "Content-Type": "application/json; charset=UTF-8",
        "X-Upload-Content-Type": "application/octet-stream",
        "X-Upload-Content-Length": String(data.length),
      },
      body: JSON.stringify(metadata),
    });
    const sessionUri = start.headers.get("Location");
    if (!sessionUri) throw new Error("Drive resumable upload: no session URI");
    let offset = 0;
    while (offset < data.length) {
      const end = Math.min(offset + RESUMABLE_CHUNK, data.length);
      let res: Response | null = null;
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          res = await this.fetchFn(sessionUri, {
            method: "PUT",
            headers: {
              "Content-Length": String(end - offset),
              "Content-Range": `bytes ${offset}-${end - 1}/${data.length}`,
            },
            body: data.subarray(offset, end) as BodyInit,
          });
        } catch (e) {
          if (attempt === 3) throw e;
          continue;
        }
        if (res.status < 500 || attempt === 3) break;
      }
      if (!res) throw new Error("Drive resumable upload: no response");
      if (res.status === 200 || res.status === 201) {
        return ((await res.json()) as { id: string }).id;
      }
      if (res.status !== 308) {
        throw new Error(`Drive resumable upload: ${res.status}`);
      }
      const range = res.headers.get("Range"); // e.g. "bytes=0-8388607"
      const received = range ? Number(range.split("-")[1]) : NaN;
      offset = Number.isFinite(received) ? received + 1 : end;
    }
    throw new Error("Drive resumable upload: finished without file id");
  }

  async upload(
    path: string,
    data: Uint8Array,
    existingId?: string,
  ): Promise<string> {
    // Flatten vault path into the file name to keep one Drive folder;
    // the real path is preserved in appProperties + the manifest.
    const flat = flattenPath(path);
    return this.uploadRaw(flat, data, existingId, path);
  }

  async download(driveId: string): Promise<Uint8Array> {
    const res = await this.api(`drive/v3/files/${driveId}?alt=media`);
    return new Uint8Array(await res.arrayBuffer());
  }

  async delete(driveId: string): Promise<void> {
    await this.api(`drive/v3/files/${driveId}`, { method: "DELETE" });
  }

  async list(): Promise<RemoteFileMeta[]> {
    const folderId = await this.ensureFolder();
    const q = encodeURIComponent(`'${folderId}' in parents and trashed=false`);
    const res = await this.api(
      `drive/v3/files?q=${q}&fields=files(id,name,size,modifiedTime)&pageSize=1000`,
    );
    const json = (await res.json()) as {
      files: { id: string; name: string; size?: string; modifiedTime?: string }[];
    };
    return json.files.map((f) => ({
      id: f.id,
      name: f.name,
      size: f.size ? Number(f.size) : undefined,
      modifiedAt: f.modifiedTime,
    }));
  }

  async metadata(driveId: string): Promise<RemoteFileMeta | null> {
    try {
      const res = await this.api(
        `drive/v3/files/${driveId}?fields=id,name,size,modifiedTime`,
      );
      const f = (await res.json()) as {
        id: string; name: string; size?: string; modifiedTime?: string;
      };
      return {
        id: f.id,
        name: f.name,
        size: f.size ? Number(f.size) : undefined,
        modifiedAt: f.modifiedTime,
      };
    } catch {
      return null;
    }
  }
}
