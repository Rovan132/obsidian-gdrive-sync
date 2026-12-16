// Storage provider abstraction. The sync engine only depends on this
// interface; Google Drive and OneDrive are interchangeable backends,
// and a vault can sync to one or both (dual target).
import type { Manifest } from "./engine";

export interface RemoteFileMeta {
  id: string;
  name: string;
  size?: number;
  modifiedAt?: string;
}

export interface StorageProvider {
  readonly kind: "google-drive" | "onedrive";
  /** List files in the sync folder. */
  list(): Promise<RemoteFileMeta[]>;
  /** Upload (create or replace by id when given); returns remote id. */
  upload(path: string, data: Uint8Array, existingId?: string): Promise<string>;
  download(id: string): Promise<Uint8Array>;
  delete(id: string): Promise<void>;
  metadata(id: string): Promise<RemoteFileMeta | null>;
  getManifest(): Promise<Manifest | null>;
  putManifest(m: Manifest): Promise<void>;
}

export const MANIFEST_NAME = ".gdrive-sync-manifest.json";
export const LOCK_NAME = ".gdrive-sync-lock.json";

/**
 * Vault paths are flattened into one remote folder; real path lives in
 * manifest. URL-encoding is injective, so `a/b.md` (-> `a%2Fb.md`) can
 * never collide with a real file named `a__b.md` or `a%2Fb.md`
 * (the latter encodes to `a%252Fb.md`).
 */
export function flattenPath(path: string): string {
  return encodeURIComponent(path);
}

export function unflattenPath(name: string): string {
  return decodeURIComponent(name);
}
