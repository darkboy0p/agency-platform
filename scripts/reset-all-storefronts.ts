import "../src/db/pgTypes";
import pg from "pg";
import { loadEnv } from "../src/config/env";
import { createProvider } from "../src/provisioning/providers";
import { createBackupStore, createMediaStore } from "../src/storage/config";

/**
 * Destructive, explicit clean-slate reset.
 * Keeps platform admin accounts, package definitions, global platform settings,
 * subscription plan definitions and schema migration history. Removes every
 * registered tenant DB, tenant media object, backup object, customer account,
 * purchase request, domain, invoice, subscription, email token and operational row.
 */
const REQUIRED_CONFIRMATION = "DELETE_ALL_AVERIX_STOREFRONTS_AND_TENANT_DATABASES";
const confirmation = process.env.AVERIX_RESET_CONFIRMATION;
if (confirmation !== REQUIRED_CONFIRMATION) {
  console.error(`Refusing to run. Set AVERIX_RESET_CONFIRMATION=${REQUIRED_CONFIRMATION}`);
  process.exit(2);
}
if (process.env.APP_ENV === "production" && process.env.AVERIX_RESET_ALLOW_PRODUCTION !== "YES") {
  console.error("Refusing production reset. Set AVERIX_RESET_ALLOW_PRODUCTION=YES after confirming the target server.");
  process.exit(2);
}

const env = loadEnv();
if (env.BACKUP_STORAGE !== "s3") {
  throw new Error("To guarantee old backup removal, configure the original BACKUP_STORAGE=s3 bucket and credentials before resetting.");
}
if (env.MEDIA_STORAGE !== "s3" && process.env.AVERIX_RESET_MEDIA_BUCKET_CHECKED !== "YES") {
  throw new Error("MEDIA_STORAGE is not s3. Set AVERIX_RESET_MEDIA_BUCKET_CHECKED=YES only after confirming there is no old external media bucket to clean, or configure its original R2 settings.");
}
if (!env.PROVISIONER_ADMIN_URL || !["local-postgres", "self-hosted-postgres"].includes(env.TENANT_DB_PROVIDER)) {
  throw new Error("Reset requires PROVISIONER_ADMIN_URL and a supported PostgreSQL tenant provider.");
}
const expectedDb = process.env.AVERIX_RESET_EXPECTED_CONTROL_DB?.trim();
if (!expectedDb) throw new Error("Set AVERIX_RESET_EXPECTED_CONTROL_DB to the exact control database name shown in your database URL.");
const controlUrl = new URL(env.CONTROL_DATABASE_URL);
const actualDb = decodeURIComponent(controlUrl.pathname.replace(/^\//, ""));
if (actualDb !== expectedDb) throw new Error(`Target mismatch: expected control DB '${expectedDb}', connected URL names '${actualDb}'.`);

const control = new pg.Pool({ connectionString: env.CONTROL_DATABASE_URL, max: 1 });
const quoteIdent = (value: string) => `"${value.replace(/"/g, '""')}"`;
const listAll = async (store: { list(prefix: string, limit?: number): Promise<string[]> }, prefix: string) => {
  const keys = await store.list(prefix, 100_001);
  if (keys.length >= 100_001) throw new Error(`More than 100,000 objects under '${prefix}'. Reset stopped before deleting this storage prefix.`);
  return keys;
};
const deleteObjects = async (store: { delete(key: string): Promise<void> }, keys: string[]) => {
  for (let i = 0; i < keys.length; i += 20) await Promise.all(keys.slice(i, i + 20).map((key) => store.delete(key)));
};

try {
  const identity = await control.query("SELECT current_database() AS db, current_user AS role");
  console.log(`Target: ${env.APP_ENV} | database=${identity.rows[0].db} | role=${identity.rows[0].role} | provider=${env.TENANT_DB_PROVIDER}`);
  const tenants = (await control.query("SELECT id, slug FROM tenants ORDER BY slug")).rows as { id: string; slug: string }[];
  const databases = (await control.query("SELECT tenant_id, database_name FROM tenant_databases ORDER BY database_name")).rows as { tenant_id: string; database_name: string }[];
  const backupRows = await control.query("SELECT object_key, manifest_key FROM backup_items WHERE object_key IS NOT NULL OR manifest_key IS NOT NULL");
  const backupStore = createBackupStore(env);
  if (backupRows.rowCount && !backupStore) {
    throw new Error("Backup objects are recorded in the control DB, but the backup store is unavailable.");
  }

  for (const row of databases) {
    if (!/^tenant_[a-z0-9_]{1,56}$/.test(row.database_name)) throw new Error(`Unsafe tenant database name in control DB: ${row.database_name}`);
  }
  const provider = createProvider(env);
  const provisionerCheck = new pg.Client({ connectionString: env.PROVISIONER_ADMIN_URL });
  await provisionerCheck.connect();
  try { await provisionerCheck.query("SELECT 1"); }
  finally { await provisionerCheck.end(); }

  const mediaStore = createMediaStore(env);
  const mediaKeys = mediaStore ? await listAll(mediaStore, "tenants") : [];
  const backupKeys = backupStore ? [
    ...await listAll(backupStore, "control"),
    ...await listAll(backupStore, "tenants"),
  ] : [];

  console.log(`Found ${tenants.length} tenant records, ${databases.length} registered tenant databases, ${mediaKeys.length} media objects, ${backupKeys.length} backup objects.`);
  console.log("Removing tenant media and backup objects...");
  if (mediaStore) await deleteObjects(mediaStore, mediaKeys);
  if (backupStore) await deleteObjects(backupStore, backupKeys);

  for (const row of databases) {
    console.log(`Dropping tenant database: ${row.database_name}`);
    await provider.dropDatabase(row.database_name);
  }

  // Drop known platform tenant DBs even if their control-plane row was already lost only when explicitly registered.
  // Unknown databases are never guessed or deleted.
  const protectedTables = new Set([
    "schema_migrations",
    "platform_admins",
    "packages",
    "package_features",
    "platform_settings",
    "subscription_plans",
    "subscription_settings",
  ]);
  const tableRows = await control.query(
    "SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename",
  );
  const resetTables = (tableRows.rows as { tablename: string }[])
    .map((r) => r.tablename)
    .filter((name) => !protectedTables.has(name));

  await control.query("BEGIN");
  try {
    if (resetTables.includes("audit_log")) await control.query("ALTER TABLE public.audit_log DISABLE TRIGGER USER");
    if (resetTables.length) {
      const qualified = resetTables.map((name) => `public.${quoteIdent(name)}`).join(", ");
      await control.query(`TRUNCATE TABLE ${qualified} RESTART IDENTITY CASCADE`);
    }
    if (resetTables.includes("audit_log")) await control.query("ALTER TABLE public.audit_log ENABLE TRIGGER USER");
    await control.query("COMMIT");
  } catch (error) {
    await control.query("ROLLBACK").catch(() => {});
    throw error;
  }

  console.log("Clean-slate reset completed.");
  console.log(`Removed ${tenants.length} tenant records and ${databases.length} registered tenant databases.`);
  console.log(`Removed ${mediaKeys.length} tenant media objects and ${backupKeys.length} backup objects.`);
  console.log("Preserved: platform admin accounts, package/pricing definitions, global platform settings, subscription plan definitions and migration history.");
  console.log("Note: DNS records at external registrars and unregistered/orphan databases are not modified.");
} finally {
  await control.end();
}
