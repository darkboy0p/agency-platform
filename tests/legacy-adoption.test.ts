import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { join } from "node:path";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { ADMIN_URL, createTestWorld } from "./helpers";
import { runMigrations } from "../src/db/migrate";
import { encryptSecret, decryptSecret } from "../src/crypto/secrets";
import { entitlementsFor } from "../src/config/entitlements";
import { createProduct, listPublicProducts } from "../src/shop/products";
import { createOrder, listOrders } from "../src/shop/orders";
import { isolateExistingTenants, usesOwnRole, verifyRestrictedConnection } from "../src/provisioning/isolateTenants";
import { RolePostgresProvider } from "../src/provisioning/providers/localPostgres";
import { findForeignOwned } from "../src/provisioning/providers/legacyAdoption";

const T4 = entitlementsFor(4);
let w: Awaited<ReturnType<typeof createTestWorld>>;
const url = (db: string) => { const u = new URL(ADMIN_URL); u.pathname = `/${db}`; return u.toString(); };
const mkDb = async (name: string) => { const a = new pg.Client({ connectionString: ADMIN_URL }); await a.connect(); await a.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`); await a.query(`CREATE DATABASE "${name}"`); await a.end(); };
const mkTenant = async (slug: string, db: string) => {
  const id = (await w.control.query("INSERT INTO tenants (slug, business_name, package_tier, template_key, status) VALUES ($1,$1,4,'professional','active') RETURNING id", [slug])).rows[0].id as string;
  await w.control.query("INSERT INTO tenant_databases (tenant_id, provider, database_name, conn_encrypted) VALUES ($1,'local-postgres',$2,$3)", [id, db, encryptSecret(url(db), w.masterKey)]);
  return id;
};
const dbNameFor = (slug: string) => `tenant_${slug.replace(/-/g, "_")}_00000000`.slice(0, 40);

/** Everything in a database as comparable text: every row of every table, and the full list of objects with their kind. */
async function snapshot(conn: string) {
  const p = new pg.Pool({ connectionString: conn, max: 1 });
  try {
    const tables = (await p.query("SELECT schemaname || '.' || tablename AS t FROM pg_tables WHERE schemaname NOT IN ('pg_catalog','information_schema') ORDER BY 1")).rows.map((r) => r.t as string);
    const rows: Record<string, string> = {};
    for (const t of tables) {
      const [s, n] = t.split(".");
      rows[t] = (await p.query(`SELECT md5(COALESCE(string_agg(x::text, '|' ORDER BY x::text), '')) AS h, count(*)::int AS c FROM "${s}"."${n}" x`)).rows.map((r) => `${r.c}:${r.h}`)[0]!;
    }
    const objects = (await p.query(`
      SELECT c.relkind::text || ' ' || n.nspname || '.' || c.relname AS o FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname !~ '^pg_toast' AND c.relkind IN ('r','v','m','S','i','c','p')
      UNION ALL SELECT 'type ' || n.nspname || '.' || t.typname FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typtype IN ('e','d','r') AND n.nspname NOT IN ('pg_catalog','information_schema')
      UNION ALL SELECT 'func ' || n.nspname || '.' || p.proname || '/' || p.prokind::text FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
      UNION ALL SELECT 'schema ' || nspname FROM pg_namespace WHERE nspname NOT IN ('pg_catalog','information_schema') AND nspname !~ '^pg_'
      UNION ALL SELECT 'ext ' || extname FROM pg_extension
      UNION ALL SELECT 'trigger ' || tgname FROM pg_trigger WHERE NOT tgisinternal
      ORDER BY 1`)).rows.map((r) => r.o as string);
    const mv = (await p.query("SELECT count(*)::int AS c FROM legacy_extra.sales_summary")).rows[0].c;
    return { rows, objects, mv };
  } finally { await p.end(); }
}

let legacy = { id: "", db: "", conn: "" };
let before: Awaited<ReturnType<typeof snapshot>>;

beforeAll(async () => {
  w = await createTestWorld();
  const slug = "legacy-rich";
  legacy.id = ""; legacy.db = dbNameFor(slug);
  await mkDb(legacy.db);
  legacy.conn = url(legacy.db);
  // 1. The real tenant migrations, run the OLD way (as the shared superuser), then real data through the real services.
  const sup = new pg.Pool({ connectionString: legacy.conn, max: 2 });
  await runMigrations(sup, join(process.cwd(), "migrations/tenant"));
  const names: string[] = [];
  for (let i = 1; i <= 6; i++) {
    const r = await createProduct(sup, T4, { name: `Legacy product ${i}`, priceBdt: 300 + i * 50, trackStock: true, stockQty: 20, variants: i % 2 ? [{ label: "S" }, { label: "M", priceBdt: 400 }] : [] });
    if (!r.ok) throw new Error(r.error);
    names.push(r.id);
  }
  for (let i = 0; i < 3; i++) {
    const o = await createOrder(sup, T4, { channel: "checkout", items: [{ productId: names[i * 2 + 1]!, qty: 2 }], name: "Karim", phone: `0171000${1000 + i}`, address: "House 5, Road 3, Dhaka", ip: "9.9.9.9" });
    if (!o.ok) throw new Error(JSON.stringify(o));
  }
  // 2. Exotic objects an old version or a hand-edit could have left behind.
  await sup.query(`
    CREATE EXTENSION IF NOT EXISTS pgcrypto; CREATE EXTENSION IF NOT EXISTS citext;
    CREATE SCHEMA legacy_extra;
    CREATE TYPE legacy_extra.mood AS ENUM ('ok','good');
    CREATE TYPE legacy_extra.pair AS (a int, b text);
    CREATE DOMAIN legacy_extra.taka AS bigint CHECK (VALUE >= 0);
    CREATE TYPE legacy_extra.span AS RANGE (subtype = int4);
    CREATE TABLE legacy_extra.notes (id INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, mood legacy_extra.mood, amount legacy_extra.taka, who citext, secret bytea DEFAULT gen_random_bytes(4));
    INSERT INTO legacy_extra.notes (mood, amount, who) VALUES ('good', 10, 'Alice'), ('ok', 20, 'bob');
    CREATE TABLE legacy_extra.big (id INT, day DATE) PARTITION BY RANGE (day);
    CREATE TABLE legacy_extra.big_2026 PARTITION OF legacy_extra.big FOR VALUES FROM ('2026-01-01') TO ('2027-01-01');
    INSERT INTO legacy_extra.big VALUES (1, '2026-05-05');
    CREATE VIEW legacy_extra.v_orders AS SELECT id, total_bdt FROM shop_orders;
    CREATE MATERIALIZED VIEW legacy_extra.sales_summary AS SELECT count(*) AS orders, COALESCE(sum(total_bdt),0) AS total FROM shop_orders;
    CREATE SEQUENCE legacy_extra.standalone_seq START 100;
    CREATE FUNCTION legacy_extra.double_it(x int) RETURNS int LANGUAGE sql IMMUTABLE AS 'SELECT x * 2';
    CREATE PROCEDURE legacy_extra.bump(IN n int) LANGUAGE plpgsql AS $$ BEGIN UPDATE legacy_extra.notes SET amount = amount + n; END $$;
    CREATE FUNCTION legacy_extra.sfunc(int, int) RETURNS int LANGUAGE sql IMMUTABLE AS 'SELECT $1 + $2';
    CREATE AGGREGATE legacy_extra.mysum(int) (SFUNC = legacy_extra.sfunc, STYPE = int, INITCOND = '0');
    CREATE FUNCTION legacy_extra.touch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.who := upper(NEW.who::text); RETURN NEW; END $$;
    CREATE TRIGGER notes_touch BEFORE INSERT ON legacy_extra.notes FOR EACH ROW EXECUTE FUNCTION legacy_extra.touch();
    CREATE COLLATION legacy_extra.case_ins (provider = icu, locale = 'und-u-ks-level2', deterministic = false);
    CREATE TEXT SEARCH CONFIGURATION legacy_extra.bn (COPY = simple);
    CREATE STATISTICS legacy_extra.notes_stats ON mood, amount FROM legacy_extra.notes;
    CREATE OPERATOR legacy_extra.### (LEFTARG = int, RIGHTARG = int, FUNCTION = legacy_extra.sfunc);
    GRANT SELECT ON legacy_extra.notes TO PUBLIC;
    CREATE INDEX notes_amount_idx ON legacy_extra.notes (amount);
  `).catch(async (e) => { throw new Error("legacy setup: " + e.message); });
  const lo = (await sup.query("SELECT lo_from_bytea(0, 'hello legacy'::bytea) AS oid")).rows[0].oid;
  await sup.query("CREATE TABLE legacy_extra.lo_ref (oid_ref oid)"); await sup.query("INSERT INTO legacy_extra.lo_ref VALUES ($1)", [lo]);
  await sup.end();
  legacy.id = await mkTenant(slug, legacy.db);
  before = await snapshot(legacy.conn);
}, 180_000);
afterAll(async () => { await w.cleanup(); }, 180_000);

describe("adopting a representative legacy database", () => {
  it("starts out owned by the shared superuser (the situation being fixed)", async () => {
    const p = new pg.Pool({ connectionString: legacy.conn, max: 1 });
    const bad = (await p.query("SELECT count(*)::int AS n FROM pg_tables WHERE schemaname IN ('public','legacy_extra') AND tableowner = 'postgres'")).rows[0].n;
    await p.end();
    expect(bad).toBeGreaterThan(10);
    expect(usesOwnRole(legacy.db, legacy.conn)).toBe(false);
  });

  it("adopts every object kind, keeps every row and object, and reports what it moved", async () => {
    const r = await isolateExistingTenants(w.control, w.provider, w.masterKey, { onlySlug: "legacy-rich" }, "test");
    expect(r[0]).toMatchObject({ status: "isolated" });
    const now = decryptSecret((await w.control.query("SELECT conn_encrypted FROM tenant_databases WHERE tenant_id=$1", [legacy.id])).rows[0].conn_encrypted, w.masterKey);
    expect(await verifyRestrictedConnection(now)).toEqual({ ok: true });
    const after = await snapshot(now);
    expect(after.rows).toEqual(before.rows);       // every row of every table identical (hash + count)
    expect(after.objects).toEqual(before.objects); // nothing added, dropped or renamed
    expect(after.mv).toBe(before.mv);
    const detail = (await w.control.query("SELECT detail FROM audit_log WHERE action='tenant.db_isolated' AND tenant_id=$1", [legacy.id])).rows[0].detail;
    const adopted = (typeof detail === "string" ? JSON.parse(detail) : detail).adopted as Record<string, number>;
    for (const k of ["table", "partitioned table", "materialized view", "view", "sequence", "schema", "type", "procedure", "aggregate", "function", "collation", "text search configuration", "statistics", "operator"])
      expect(adopted[k], `adopted ${k}`).toBeGreaterThan(0);
  });

  it("leaves nothing owned by the old login (all object kinds), and extensions stay with their extension", async () => {
    const c = new pg.Client({ connectionString: url(legacy.db) }); await c.connect();
    const role = RolePostgresProvider.roleNameFor(legacy.db);
    expect(await findForeignOwned(c, role)).toEqual([]);
    const lo = (await c.query("SELECT pg_get_userbyid(lomowner) AS o FROM pg_largeobject_metadata")).rows.map((r) => r.o);
    expect(lo.length).toBeGreaterThan(0); expect(lo.every((o) => o === role)).toBe(true);
    const ext = (await c.query("SELECT extname FROM pg_extension WHERE extname IN ('pgcrypto','citext')")).rows.length;
    expect(ext).toBe(2);
    await c.end();
  });

  it("the application keeps working as the restricted login: reads, new orders, products, stored procedures, triggers, large objects", async () => {
    const now = decryptSecret((await w.control.query("SELECT conn_encrypted FROM tenant_databases WHERE tenant_id=$1", [legacy.id])).rows[0].conn_encrypted, w.masterKey);
    const p = new pg.Pool({ connectionString: now, max: 2 });
    p.on("error", () => {});
    try {
    expect((await listPublicProducts(p, T4)).total).toBe(6);
    const pr = await createProduct(p, T4, { name: "Created after adoption", priceBdt: 999, trackStock: true, stockQty: 5 });
    expect(pr.ok).toBe(true);
    if (!pr.ok) throw new Error("product");
    const o = await createOrder(p, T4, { channel: "checkout", items: [{ productId: pr.id, qty: 1 }], name: "New", phone: "01719999999", address: "House 7, Road 1, Dhaka", ip: "8.8.8.8" });
    expect(o.ok).toBe(true);
    expect((await listOrders(p, {})).total).toBe(4);
    await p.query("CALL legacy_extra.bump(5)");
    expect((await p.query("SELECT amount FROM legacy_extra.notes ORDER BY id")).rows.map((r) => Number(r.amount))).toEqual([15, 25]);
    await p.query("INSERT INTO legacy_extra.notes (mood, amount, who) VALUES ('ok', 1, 'carol')"); // identity sequence + trigger + domain + enum
    expect((await p.query("SELECT who::text FROM legacy_extra.notes WHERE id = 3")).rows[0].who).toBe("CAROL");
    expect((await p.query("SELECT legacy_extra.double_it(4) AS d, legacy_extra.mysum(x) AS s FROM generate_series(1,4) x GROUP BY 1")).rows[0]).toMatchObject({ d: 8, s: 10 });
    await p.query("REFRESH MATERIALIZED VIEW legacy_extra.sales_summary");
    expect((await p.query("SELECT orders FROM legacy_extra.sales_summary")).rows[0].orders).toBe(4);
    await p.query("INSERT INTO legacy_extra.big VALUES (2, '2026-06-06')");
    const oid = (await p.query("SELECT oid_ref FROM legacy_extra.lo_ref")).rows[0].oid_ref;
    expect((await p.query("SELECT convert_from(lo_get($1), 'UTF8') AS t", [oid])).rows[0].t).toBe("hello legacy");
    } finally { await p.end(); }
  });

  it("future migrations can change the adopted tables (the role really owns them)", async () => {
    const now = decryptSecret((await w.control.query("SELECT conn_encrypted FROM tenant_databases WHERE tenant_id=$1", [legacy.id])).rows[0].conn_encrypted, w.masterKey);
    const dir = mkdtempSync(join(tmpdir(), "mig-"));
    writeFileSync(join(dir, "9999_future.sql"), "ALTER TABLE shop_products ADD COLUMN IF NOT EXISTS future_flag BOOLEAN DEFAULT false; ALTER TABLE legacy_extra.notes ADD COLUMN extra TEXT; CREATE INDEX future_idx ON shop_orders (created_at);");
    const p = new pg.Pool({ connectionString: now, max: 1 });
    await runMigrations(p, join(process.cwd(), "migrations/tenant")); // already applied: no-op
    await runMigrations(p, dir).catch((e) => { throw e; });
    expect((await p.query("SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name='shop_products' AND column_name='future_flag'")).rows[0].n).toBe(1);
    await p.end();
  });

  it("is safe to repeat", async () => {
    const r = await isolateExistingTenants(w.control, w.provider, w.masterKey, { onlySlug: "legacy-rich" });
    expect(r[0]!.status).toBe("already");
  });
});

describe("objects that cannot be adopted are refused, named, and leave the client untouched", () => {
  it("refuses a database with an event trigger, a publication or a foreign-data wrapper", async () => {
    const cases: [string, string, string][] = [
      ["evt", "CREATE FUNCTION public.f_evt() RETURNS event_trigger LANGUAGE plpgsql AS $$ BEGIN NULL; END $$; CREATE EVENT TRIGGER evt_x ON ddl_command_end EXECUTE FUNCTION public.f_evt();", "event trigger"],
      ["pub", "CREATE PUBLICATION pub_x FOR TABLE shop_orders", "publication"],
      ["fdw", "CREATE FOREIGN DATA WRAPPER fdw_x", "foreign data wrapper"],
    ];
    for (const [tag, sql, label] of cases) {
      const slug = `legacy-${tag}`; const db = dbNameFor(slug) + tag;
      await mkDb(db);
      const sup = new pg.Pool({ connectionString: url(db), max: 1 });
      await runMigrations(sup, join(process.cwd(), "migrations/tenant"));
      await sup.query(sql).catch(() => { /* a shell type may need extra steps; the refusal below is asserted regardless */ });
      await sup.end();
      const id = await mkTenant(slug, db);
      const enc = (await w.control.query("SELECT conn_encrypted FROM tenant_databases WHERE tenant_id=$1", [id])).rows[0].conn_encrypted;
      const r = await isolateExistingTenants(w.control, w.provider, w.masterKey, { onlySlug: slug });
      expect(r[0]!.status, label).toBe("failed");
      expect(r[0]!.note).toContain(label);
      expect((await w.control.query("SELECT conn_encrypted FROM tenant_databases WHERE tenant_id=$1", [id])).rows[0].conn_encrypted).toBe(enc); // unchanged
      const still = new pg.Pool({ connectionString: url(db), max: 1 });
      expect((await still.query("SELECT 1 FROM shop_orders LIMIT 1")).rowCount).toBe(0); // old connection still works
      await still.end();
      // the event trigger / publication are server-level objects: remove them so test cleanup can drop the database
      const c = new pg.Client({ connectionString: url(db) }); await c.connect();
      await c.query("DROP EVENT TRIGGER IF EXISTS evt_x").catch(() => {}); await c.query("DROP PUBLICATION IF EXISTS pub_x").catch(() => {}); await c.query("DROP FOREIGN DATA WRAPPER IF EXISTS fdw_x").catch(() => {}); await c.end();
    }
  });
});
