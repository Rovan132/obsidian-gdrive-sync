// OneDrive provider via Microsoft Graph.
// Scope: Files.ReadWrite.AppFolder + offline_access. Files live in the
// app folder (Apps/<app name>), invisible to other apps, no full-Drive access.
// Credentials come from plugin settings (user's own Azure app registration);
// nothing secret is hard-coded here.
import type { Manifest } from "./engine";
import {
  flattenPath,
  MANIFEST_NAME,
  type RemoteFileMeta,
  type StorageProvider,
} from "./provider";

export interface OneDriveCredentials {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  /** "common" for personal+work accounts, "consumers" for personal only. */
  tenant: string;
}

const GRAPH = "https://graph.microsoft.com/v1.0";
const SIMPLE_UPLOAD_LIMIT = 4 * 1024 * 1024;
const SESSION_FRAGMENT = 320 * 1024 * 16; // 5MiB, multiple of 320KiB

export class OneDriveRemoteStore implements StorageProvider {
  readonly kind = "onedrive" as const;
  private accessToken: string | null = null;
  private tokenExpiry = 0;

  constructor(
    private creds: OneDriveCredentials,
    private fetchFn: typeof fetch = (...args) => fetch(...args),
  ) {}

  private async token(): Promise<string> {
    if (this.accessToken && Date.now() < this.tokenExpiry) return this.accessToken;
    const tenant = this.creds.tenant || "common";
    const res = await this.fetchFn(
      `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: this.creds.clientId,
          client_secret: this.creds.clientSecret,
          refresh_token: this.creds.refreshToken,
          grant_type: "refresh_token",
          scope: "Files.ReadWrite.AppFolder offline_access",
        }),
      },
    );
    if (!res.ok) throw new Error(`OneDrive token refresh failed: ${res.status}`);
    const json = (await res.json()) as { access_token: string; expires_in: number };
    this.accessToken = json.access_token;
    this.tokenExpiry = Date.now() + (json.expires_in - 60) * 1000;
    return this.accessToken;
  }

  private async api(path: string, init: RequestInit = {}): Promise<Response> {
    const res = await this.fetchFn(`${GRAPH}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${await this.token()}`,
        ...(init.headers ?? {}),
      },
    });
    if (!res.ok) throw new Error(`Graph API ${path}: ${res.status}`);
    return res;
  }

  private itemPath(name: string): string {
    return `/me/drive/special/approot:/${encodeURIComponent(name)}`;
  }

  async list(): Promise<RemoteFileMeta[]> {
    const res = await this.api(
      "/me/drive/special/approot/children?$select=id,name,size,lastModifiedDateTime&$top=1000",
    );
    const json = (await res.json()) as {
      value: { id: string; name: string; size?: number; lastModifiedDateTime?: string }[];
    };
    return json.value.map((f) => ({
      id: f.id,
      name: f.name,
      size: f.size,
      modifiedAt: f.lastModifiedDateTime,
    }));
  }

  async upload(
    path: string,
    data: Uint8Array,
    _existingId?: string,
  ): Promise<string> {
    const name = flattenPath(path);
    // Simple PUT for small files; larger ones (images, PDFs) go through
    // an upload session so a dropped connection only loses one fragment.
    if (data.length > SIMPLE_UPLOAD_LIMIT) {
      return this.uploadSession(name, data);
    }
    const res = await this.api(`${this.itemPath(name)}:/content`, {
      method: "PUT",
      headers: { "Content-Type": "application/octet-stream" },
      body: data as BodyInit,
    });
    const json = (await res.json()) as { id: string };
    return json.id;
  }

  /** Graph upload session: fragments must be a multiple of 320KiB
   *  (except the last). The session URL is pre-authenticated, so chunk
   *  PUTs carry no Authorization header. 202 = keep going, with
   *  nextExpectedRanges saying where Graph wants us to resume. */
  private async uploadSession(name: string, data: Uint8Array): Promise<string> {
    const start = await this.api(`${this.itemPath(name)}:/createUploadSession`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        item: { "@microsoft.graph.conflictBehavior": "replace" },
      }),
    });
    const { uploadUrl } = (await start.json()) as { uploadUrl: string };
    if (!uploadUrl) throw new Error("OneDrive upload session: no uploadUrl");
    let offset = 0;
    while (offset < data.length) {
      const end = Math.min(offset + SESSION_FRAGMENT, data.length);
      let res: Response | null = null;
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          res = await this.fetchFn(uploadUrl, {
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
      if (!res) throw new Error("OneDrive upload session: no response");
      if (res.status === 200 || res.status === 201) {
        return ((await res.json()) as { id: string }).id;
      }
      if (res.status !== 202) {
        throw new Error(`OneDrive upload session: ${res.status}`);
      }
      const json = (await res.json().catch(() => null)) as
        | { nextExpectedRanges?: string[] }
        | null;
      const next = json?.nextExpectedRanges?.[0]?.split("-")[0];
      offset = next ? Number(next) : end;
    }
    throw new Error("OneDrive upload session: finished without file id");
  }

  async download(id: string): Promise<Uint8Array> {
    const res = await this.api(`/me/drive/items/${id}/content`);
    return new Uint8Array(await res.arrayBuffer());
  }

  async delete(id: string): Promise<void> {
    await this.api(`/me/drive/items/${id}`, { method: "DELETE" });
  }

  async metadata(id: string): Promise<RemoteFileMeta | null> {
    try {
      const res = await this.api(
        `/me/drive/items/${id}?$select=id,name,size,lastModifiedDateTime`,
      );
      const f = (await res.json()) as {
        id: string; name: string; size?: number; lastModifiedDateTime?: string;
      };
      return { id: f.id, name: f.name, size: f.size, modifiedAt: f.lastModifiedDateTime };
    } catch {
      return null;
    }
  }

  async getManifest(): Promise<Manifest | null> {
    const files = await this.list();
    const m = files.find((f) => f.name === MANIFEST_NAME);
    if (!m) return null;
    const data = await this.download(m.id);
    return JSON.parse(new TextDecoder().decode(data)) as Manifest;
  }

  async putManifest(m: Manifest): Promise<void> {
    await this.upload(MANIFEST_NAME, new TextEncoder().encode(JSON.stringify(m)));
  }
}
