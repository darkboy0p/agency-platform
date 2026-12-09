import { spawn } from "node:child_process";
import { redactSecrets } from "../util/redact";

/** Connection details are passed to pg_dump / pg_restore through the environment, never on the command line (where `ps` would show the password). */
export function pgEnv(connectionString: string): { env: Record<string, string | undefined>; database: string } {
  const u = new URL(connectionString);
  const database = decodeURIComponent(u.pathname.replace(/^\//, ""));
  const env: Record<string, string | undefined> = {
    PATH: process.env.PATH, LANG: "C", PGHOST: u.hostname, PGPORT: u.port || "5432", PGUSER: decodeURIComponent(u.username), PGPASSWORD: decodeURIComponent(u.password), PGDATABASE: database,
    PGCONNECT_TIMEOUT: "10", PGSSLMODE: u.searchParams.get("sslmode") ?? process.env.PGSSLMODE ?? "prefer",
  };
  return { env, database };
}

export class PgToolError extends Error {}
function run(cmd: string, args: string[], env: Record<string, string | undefined>, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { env: env as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    const t = setTimeout(() => { p.kill("SIGKILL"); reject(new PgToolError(`${cmd} timed out`)); }, timeoutMs);
    p.stdout.on("data", (d) => { out += d; if (out.length > 200_000) out = out.slice(-100_000); });
    p.stderr.on("data", (d) => { err += d; if (err.length > 20_000) err = err.slice(-10_000); });
    p.on("error", (e) => { clearTimeout(t); reject(new PgToolError(`${cmd} could not start: ${(e as Error).message}`)); });
    p.on("close", (code) => {
      clearTimeout(t);
      if (code === 0) resolve(out);
      else reject(new PgToolError(redactSecrets(`${cmd} failed (exit ${code}): ${err.trim().split("\n").slice(-3).join(" | ")}`)));
    });
  });
}
const bin = (name: string) => (process.env.BACKUP_PG_BIN_DIR ? `${process.env.BACKUP_PG_BIN_DIR.replace(/\/$/, "")}/${name}` : name);

export async function pgDumpVersion(): Promise<string> { return (await run(bin("pg_dump"), ["--version"], { PATH: process.env.PATH }, 10_000)).trim(); }
/** A consistent snapshot of one database in PostgreSQL's custom format. Owners and grants are left out so it restores anywhere. */
export async function pgDump(connectionString: string, file: string, timeoutMs = 3_600_000, snapshot?: string): Promise<void> {
  const { env } = pgEnv(connectionString);
  if (snapshot !== undefined && !/^[0-9A-F-]{3,40}$/i.test(snapshot)) throw new PgToolError("unsafe snapshot id");
  await run(bin("pg_dump"), ["--format=custom", "--no-owner", "--no-privileges", ...(snapshot ? [`--snapshot=${snapshot}`] : []), "--file", file], env, timeoutMs);
}
export async function pgRestoreList(file: string): Promise<string> { return run(bin("pg_restore"), ["--list", file], { PATH: process.env.PATH }, 120_000); }
/** Restores into an EMPTY database (the caller creates it). Never touches any other database. */
export async function pgRestore(connectionString: string, file: string, timeoutMs = 3_600_000): Promise<void> {
  const { env } = pgEnv(connectionString);
  await run(bin("pg_restore"), ["--no-owner", "--no-privileges", "--exit-on-error", "--dbname", env.PGDATABASE!, file], env, timeoutMs);
}
