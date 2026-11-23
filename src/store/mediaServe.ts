import "../db/pgTypes";
import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { UUID_RE } from "../config/siteConfig";
import { storageMode } from "../storage/mediaMigration";
import type { TenantStorage } from "../storage/tenantStorage";

export interface ServedMedia { contentType: string; bytes: Uint8Array; source: "object" | "database" }
export const serveStats = { objectHits: 0, databaseHits: 0, fallbacks: 0 };

/**
 * Finds the image bytes for /media/<id> of THIS client. The URL, the lookup by id inside the client's own database, and the
 * response headers are exactly as before. When the client has been cut over and the image is verified, the bytes come from object
 * storage after a size and checksum check; if anything is wrong (missing, damaged, storage down) the database copy is served, so a
 * partial or failed migration can never break an image.
 */
export async function serveMedia(pool: Pool, id: string, storage: TenantStorage | null): Promise<ServedMedia | null> {
  if (!UUID_RE.test(id)) return null;
  const meta = (await pool.query("SELECT content_type, size_bytes, sha256, storage_status FROM media WHERE id = $1", [id])).rows[0] as
    { content_type: string; size_bytes: number; sha256: string | null; storage_status: string } | undefined;
  if (!meta) return null;
  if (storage && meta.storage_status === "verified" && meta.sha256 && (await storageMode(pool)) === "object") {
    try {
      const obj = await storage.get("public", "media", id);
      if (obj && obj.body.length === meta.size_bytes && obj.head.contentType === meta.content_type && createHash("sha256").update(obj.body).digest("hex") === meta.sha256) {
        serveStats.objectHits++;
        return { contentType: meta.content_type, bytes: obj.body, source: "object" };
      }
      serveStats.fallbacks++;
    } catch { serveStats.fallbacks++; }
  }
  const r = (await pool.query("SELECT content_type, data FROM media WHERE id = $1", [id])).rows[0] as { content_type: string; data: Buffer } | undefined;
  if (!r) return null;
  serveStats.databaseHits++;
  return { contentType: r.content_type, bytes: new Uint8Array(r.data), source: "database" };
}
