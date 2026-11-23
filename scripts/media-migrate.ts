import pg from "pg";
import { loadEnv } from "../src/config/env";
import { TenantConnectionManager } from "../src/tenancy/connectionManager";
import { createMediaStore } from "../src/storage/config";
import { TenantStorage } from "../src/storage/tenantStorage";
import { runMigration, verifyAll, cutover, rollback, mediaStorageStatus, findOrphans, deleteOrphans } from "../src/storage/mediaMigration";

/**
 * Move ONE client's images to object storage. There is deliberately no "all clients" option.
 *   npm run media:migrate -- --client my-shop --status       what state is it in
 *   npm run media:migrate -- --client my-shop --dry-run      what would be copied (writes nothing)
 *   npm run media:migrate -- --client my-shop                copy + verify (repeat after any failure: it resumes)
 *   npm run media:migrate -- --client my-shop --verify       re-check every copied object against the database copy
 *   npm run media:migrate -- --client my-shop --cutover      start serving from storage (refused unless everything verifies)
 *   npm run media:migrate -- --client my-shop --rollback     serve from the database again (instant, deletes nothing)
 *   npm run media:migrate -- --client my-shop --orphans      list objects that have no image record (add --delete --yes to remove them)
 * Database copies are never deleted by this tool.
 */
const args = process.argv.slice(2);
const flag = (n: string) => args.includes(`--${n}`);
const slug = args[args.indexOf("--client") + 1];
if (args.includes("--all") || !slug || slug.startsWith("--")) { console.error("Name exactly one client with --client <slug>. Migrating everyone at once is not supported."); process.exit(2); }

const env = loadEnv();
const store = createMediaStore(env);
if (!store) { console.error("Image storage is switched off. Set MEDIA_STORAGE=s3 and the MEDIA_S3_* settings first (see docs/08-object-storage.md)."); process.exit(2); }
const control = new pg.Pool({ connectionString: env.CONTROL_DATABASE_URL, max: 2 });
const mgr = new TenantConnectionManager(control, env.SECRETS_MASTER_KEY);
try {
  const t = (await control.query("SELECT id, status FROM tenants WHERE slug = $1", [slug])).rows[0];
  if (!t) { console.error(`No client called "${slug}".`); process.exit(2); }
  const pool = await mgr.getPool(t.id);
  const storage = new TenantStorage(store, t.id);
  const actor = "cli";
  const show = (x: unknown) => console.log(JSON.stringify(x, null, 2));
  if (flag("status")) show(await mediaStorageStatus(pool));
  else if (flag("verify")) show(await verifyAll(pool, storage, actor));
  else if (flag("cutover")) show(await cutover(pool, storage, actor));
  else if (flag("rollback")) show(await rollback(pool, actor));
  else if (flag("orphans")) {
    if (flag("delete")) show(await deleteOrphans(pool, storage, actor, flag("yes")));
    else show({ orphans: await findOrphans(pool, storage) });
  } else {
    const r = await runMigration(pool, storage, { actor, dryRun: flag("dry-run") });
    show(r);
    if (!r.ok || r.report.failed || r.report.conflicts || r.report.aborted) process.exitCode = 1;
  }
} finally { await mgr.closeAll(); await control.end(); }
