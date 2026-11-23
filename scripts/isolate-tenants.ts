import pg from "pg";
import { loadEnv } from "../src/config/env";
import { createProvider } from "../src/provisioning/providers/index";
import { protectControlDatabase } from "../src/provisioning/providers/localPostgres";
import { isolateExistingTenants } from "../src/provisioning/isolateTenants";

/**
 * Moves existing clients from the old shared database login to their own restricted login.
 *   npm run tenants:isolate -- --dry-run        shows what would change, changes nothing
 *   npm run tenants:isolate                     does it, client by client
 *   npm run tenants:isolate -- --client my-shop only that client
 * Nothing is deleted. A client keeps its working connection if any step fails. Safe to repeat.
 */
const args = process.argv.slice(2);
const env = loadEnv();
const provider = createProvider(env);
const control = new pg.Pool({ connectionString: env.CONTROL_DATABASE_URL, max: 1 });
try {
  const i = args.indexOf("--client");
  const results = await isolateExistingTenants(control, provider, env.SECRETS_MASTER_KEY,
    { dryRun: args.includes("--dry-run"), onlySlug: i >= 0 ? args[i + 1] : undefined, repair: args.includes("--repair") }, "cli");
  for (const r of results) console.log(`${r.status.toUpperCase().padEnd(9)} ${r.slug}${r.note ? `  (${r.note})` : ""}`);
  if (!args.includes("--dry-run") && env.PROVISIONER_ADMIN_URL) await protectControlDatabase(env.PROVISIONER_ADMIN_URL, env.CONTROL_DATABASE_URL);
  if (results.some((r) => r.status === "failed")) process.exitCode = 1;
  if (!results.length) console.log("No clients found.");
} finally { await control.end(); }
