/**
 * Provider-independent object storage. Anything S3-compatible (Cloudflare R2, Backblaze B2, MinIO, AWS S3, Wasabi) implements this.
 * The rest of the application never imports a provider SDK: it only sees `ObjectStore`.
 */
export type StorageErrorCode = "not_found" | "exists" | "forbidden" | "unavailable" | "corrupt" | "invalid_key" | "not_configured";

export class StorageError extends Error {
  constructor(readonly code: StorageErrorCode, message: string, readonly transient = false) { super(message); this.name = "StorageError"; }
}

export interface ObjectHead {
  key: string; size: number; contentType: string; etag?: string;
  /** Lower-case hex SHA-256 of the content, as recorded when the object was written. */
  sha256?: string;
  metadata: Record<string, string>;
}
export interface PutOptions {
  contentType: string;
  /** Hex SHA-256 of `body`. The store sends it so the provider can reject a body damaged in transit, and records it with the object. */
  sha256: string;
  metadata?: Record<string, string>;
}
export interface ObjectStore {
  readonly name: string;
  /** Writes a NEW object. Never overwrites: throws StorageError("exists") if the key is taken. */
  put(key: string, body: Uint8Array, opts: PutOptions): Promise<ObjectHead>;
  get(key: string): Promise<{ head: ObjectHead; body: Uint8Array } | null>;
  head(key: string): Promise<ObjectHead | null>;
  exists(key: string): Promise<boolean>;
  /** Idempotent: deleting a missing object is not an error. */
  delete(key: string): Promise<void>;
  /** Keys that start with `prefix` (at most `limit`). */
  list(prefix: string, limit?: number): Promise<string[]>;
  /** Streams a local file up as a NEW object (never overwrites). For backups, which can be large. `sha256` is the hex SHA-256 of the file. */
  putFile(key: string, path: string, opts: PutOptions): Promise<ObjectHead>;
  /** Streams an object down to a local file (created new, mode 0600). Returns what was stored. */
  getToFile(key: string, path: string): Promise<ObjectHead | null>;
  /** Time-limited link for one object. Only for objects that are meant to be fetched directly (never put in public pages for private files). */
  signedGetUrl(key: string, ttlSeconds: number): Promise<string>;
}

/** Keys are built by the server from validated parts. This is the last line of defence against a key that escapes its folder. */
export const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;
export function assertKey(key: string): string {
  if (typeof key !== "string" || key.length === 0 || key.length > 400 || !KEY_RE.test(key) || key.split("/").some((p) => p === "." || p === ".."))
    throw new StorageError("invalid_key", "invalid storage key");
  return key;
}
