import "../db/pgTypes";
import pg from "pg";
import { loadEnv, type Env } from "../config/env";
import { TenantConnectionManager } from "../tenancy/connectionManager";
import { createMediaStore } from "../storage/config";
import { TenantStorage } from "../storage/tenantStorage";
import type { ObjectStore } from "../storage/types";
import { setupEmail, kickWorker } from "../email/runtime";
import type { EmailProvider } from "../email/types";

interface Runtime { env: Env; control: pg.Pool; mgr: TenantConnectionManager; mediaStore?: ObjectStore | null; emailProvider?: EmailProvider | null }
const g = globalThis as unknown as { __agency?: Runtime };

/** One set of pools per server process (survives hot reloads in development). */
export function runtime(): Runtime {
  if (!g.__agency) {
    const env = loadEnv();
    const control = new pg.Pool({ connectionString: env.CONTROL_DATABASE_URL, max: 5, idleTimeoutMillis: 30_000 });
    control.on("error", (e) => console.error("[control-pool]", e.message));
    const mgr = new TenantConnectionManager(control, env.SECRETS_MASTER_KEY, {
      maxTenants: env.TENANT_POOL_MAX_TENANTS, maxConnections: env.TENANT_POOL_MAX_CONNECTIONS, idleMs: env.TENANT_POOL_IDLE_MS,
    });
    g.__agency = { env, control, mgr, emailProvider: setupEmail(env) };
  }
  return g.__agency;
}

/** The image store for ONE client, or null when image storage is off. The client id comes from the server, never from a browser. */
export function tenantMediaStorage(tenantId: string): TenantStorage | null {
  const rt = runtime();
  if (rt.mediaStore === undefined) rt.mediaStore = createMediaStore(rt.env);
  return rt.mediaStore ? new TenantStorage(rt.mediaStore, tenantId) : null;
}

/** Quick-send for newly queued emails (best effort; the queue and the timer are the safety net). */
export async function kickEmails() {
  const rt = runtime();
  return kickWorker(rt.control, rt.mgr, rt.emailProvider ?? null);
}
