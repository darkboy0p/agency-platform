import { createHash } from "node:crypto";
import { StorageError, type ObjectHead, type ObjectStore } from "./types";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export type Area = "public" | "private";
export type Kind = "media" | "documents";

/**
 * A view of the object store that can only touch ONE client's folder:  tenants/<tenant id>/<public|private>/<media|documents>/<id>.
 * The tenant id comes from the server (never from a browser), and ids must be UUIDs, so there is no way to build a key that
 * leaves the client's folder (no slashes, dots, or encoded tricks are accepted). Nothing else in the app builds storage keys.
 */
export class TenantStorage {
  readonly root: string;
  constructor(private readonly store: ObjectStore, readonly tenantId: string) {
    if (!UUID.test(tenantId)) throw new StorageError("invalid_key", "invalid tenant id");
    this.root = `tenants/${tenantId}`;
  }
  private id(raw: string): string {
    const id = String(raw).toLowerCase();
    if (!UUID.test(id)) throw new StorageError("invalid_key", "invalid object id");
    return id;
  }
  key(area: Area, kind: Kind, id: string): string { return `${this.root}/${area}/${kind}/${this.id(id)}`; }
  private prefix(area: Area, kind: Kind) { return `${this.root}/${area}/${kind}`; }

  async put(area: Area, kind: Kind, id: string, body: Uint8Array, contentType: string, metadata: Record<string, string> = {}): Promise<ObjectHead> {
    const sha256 = createHash("sha256").update(body).digest("hex");
    return this.store.put(this.key(area, kind, id), body, { contentType, sha256, metadata: { ...metadata, tenant: this.tenantId, "object-id": this.id(id) } });
  }
  async get(area: Area, kind: Kind, id: string) {
    const r = await this.store.get(this.key(area, kind, id));
    // Belt and braces: an object that claims to belong to another client is never returned.
    if (r && r.head.metadata.tenant && r.head.metadata.tenant !== this.tenantId) throw new StorageError("forbidden", "object belongs to another client");
    return r;
  }
  head(area: Area, kind: Kind, id: string) { return this.store.head(this.key(area, kind, id)); }
  exists(area: Area, kind: Kind, id: string) { return this.store.exists(this.key(area, kind, id)); }
  delete(area: Area, kind: Kind, id: string) { return this.store.delete(this.key(area, kind, id)); }
  /** Ids stored in this client's folder (never another client's). */
  async list(area: Area, kind: Kind, limit = 1000): Promise<string[]> {
    const p = this.prefix(area, kind) + "/";
    return (await this.store.list(this.prefix(area, kind), limit)).filter((k) => k.startsWith(p)).map((k) => k.slice(p.length)).filter((id) => UUID.test(id));
  }
  signedGetUrl(area: Area, kind: Kind, id: string, ttlSeconds: number) { return this.store.signedGetUrl(this.key(area, kind, id), ttlSeconds); }
}
