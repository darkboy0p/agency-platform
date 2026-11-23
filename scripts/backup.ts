import pg from "pg";
import { loadEnv } from "../src/config/env";
import { createBackupStore } from "../src/storage/config";
import { backupDepsFromEnv, runBackup, verifyBackup, restoreTest, restoreToNewDatabase, pruneBackups, backupStatus, latestBackup } from "../src/backup/service";

/**
 * Encrypted backups to the BACKUP bucket (separate from image storage).
 *   npm run backup -- run                      back up the control database and every client, now
 *   npm run backup -- run --only my-shop       just one (a client slug, or "control")
 *   npm run backup -- verify [label]           download, decrypt and check the newest backup of everything (or of one label)
 *   npm run backup -- restore-test [label]     restore the newest backup into a throwaway database and compare row counts
 *   npm run backup -- restore <label> <new_db> restore into a NEW database named restore_...  (never overwrites anything)
 *   npm run backup -- prune [--dry-run]        apply the retention policy (7 daily, 4 weekly, 6 monthly by default)
 *   npm run backup -- status                   when was each thing last backed up / verified / restore-tested
 * `restore-test` and `restore` need PROVISIONER_ADMIN_URL (they create databases).
 */
const [cmd = "status", ...rest] = process.argv.slice(2);
const flag = (n: string) => rest.includes(`--${n}`);
const positional = rest.filter((a) => !a.startsWith("--"));
const env = loadEnv();
const store = createBackupStore(env);
if (!store) { console.error("Backups are switched off. Set BACKUP_STORAGE=s3 and the BACKUP_S3_* settings and BACKUP_ENCRYPTION_KEY (see docs/09-backups.md)."); process.exit(2); }
const control = new pg.Pool({ connectionString: env.CONTROL_DATABASE_URL, max: 2 });
const deps = backupDepsFromEnv(env, control, store);
deps.tmpDir = process.env.BACKUP_TMP_DIR ?? undefined;
const show = (x: unknown) => console.log(JSON.stringify(x, null, 2));
const labels = async () => positional.length ? positional : (await control.query("SELECT DISTINCT label FROM backup_items WHERE status IN ('uploaded','verified') ORDER BY label")).rows.map((r) => r.label as string);
try {
  if (cmd === "run") {
    const only = rest.includes("--only") ? [rest[rest.indexOf("--only") + 1]!] : undefined;
    const r = await runBackup(deps, { actor: "cli", only }); show(r);
    if (r.status !== "completed") process.exitCode = 1;
  } else if (cmd === "verify") {
    let bad = 0;
    for (const l of await labels()) { const id = await latestBackup(deps, l); const v = id ? await verifyBackup(deps, id, "cli") : { ok: false, error: "no backup" }; console.log(`${v.ok ? "OK    " : "FAILED"} ${l}${v.ok ? "" : `  (${v.error})`}`); if (!v.ok) bad++; }
    if (bad) process.exitCode = 1;
  } else if (cmd === "restore-test") {
    if (!env.PROVISIONER_ADMIN_URL) { console.error("PROVISIONER_ADMIN_URL is needed to create the throwaway database."); process.exit(2); }
    let bad = 0;
    for (const l of await labels()) { const id = await latestBackup(deps, l); const r = id ? await restoreTest(deps, id, env.PROVISIONER_ADMIN_URL, "cli") : { ok: false, tables: 0, mismatches: [], error: "no backup" }; console.log(`${r.ok ? "OK    " : "FAILED"} ${l}: ${r.tables} tables compared${r.ok ? "" : `  (${r.error ?? r.mismatches.join("; ")})`}`); if (!r.ok) bad++; }
    if (bad) process.exitCode = 1;
  } else if (cmd === "restore") {
    const [label, db] = positional;
    if (!label || !db || !env.PROVISIONER_ADMIN_URL) { console.error("usage: npm run backup -- restore <label> <restore_new_database_name>   (needs PROVISIONER_ADMIN_URL)"); process.exit(2); }
    const id = await latestBackup(deps, label);
    if (!id) { console.error(`No usable backup for "${label}".`); process.exit(1); }
    const r = await restoreToNewDatabase(deps, id, env.PROVISIONER_ADMIN_URL, db); show(r);
    if (!r.ok) process.exitCode = 1;
  } else if (cmd === "prune") {
    const r = await pruneBackups(deps, { actor: "cli", dryRun: flag("dry-run") });
    for (const p of r.plans) console.log(`${p.label}: keep ${p.keep.length}, remove ${p.remove.length}${flag("dry-run") ? " (dry run)" : ""}`);
    console.log(flag("dry-run") ? "Nothing was removed." : `Removed ${r.removed}.`);
  } else if (cmd === "status") {
    show(await backupStatus(control));
  } else { console.error(`Unknown command "${cmd}".`); process.exitCode = 2; }
} finally { await control.end(); }
