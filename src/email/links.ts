import type { Pool, PoolClient } from "pg";
import { emailConfig } from "./config";

type Q = Pool | PoolClient;
/** The public web address of a store, taken from OUR records of verified domains (never from a request header). */
export async function tenantBaseUrl(q: Q, tenantId: string): Promise<string | null> {
  const r = (await q.query("SELECT hostname FROM domains WHERE tenant_id = $1 AND status = 'verified' ORDER BY is_primary DESC, hostname LIMIT 1", [tenantId])).rows[0];
  if (r?.hostname) return /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(r.hostname) ? `http://${r.hostname}` : `https://${r.hostname}`;
  return emailConfig().publicBaseUrl?.replace(/\/$/, "") ?? null;
}
