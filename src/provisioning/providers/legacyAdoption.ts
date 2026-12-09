import type pg from "pg";

/**
 * Taking over a database that an older version created under the shared superuser login.
 * Every kind of object that can live in a client database is handled, or the adoption is REFUSED before anything
 * is changed (so the client keeps its working connection) and the object is named for a manual migration.
 *
 * Handled (ownership moved to the client's own role): schemas, tables, partitioned tables, views, materialized views,
 * sequences (incl. identity), foreign tables, composite/enum/domain/range types, functions, procedures, aggregates,
 * large objects, collations, text-search configurations and dictionaries, extended statistics, operators.
 * Objects that belong to an extension stay with the extension (they are not the client's to own) and keep working.
 *
 * NOT handled (adoption refused, manual migration needed): event triggers, publications, foreign-data wrappers and
 * foreign servers, user-defined base types, procedural languages other than plpgsql, operator classes and families.
 * Pinned system objects are never touched.
 */
export interface AdoptionReport { adopted: Record<string, number>; extensions: string[] }
export interface ObjectRef { kind: string; name: string }

const NOT_EXT = (cat: string, alias: string) =>
  `NOT EXISTS (SELECT 1 FROM pg_depend dx WHERE dx.classid = '${cat}'::regclass AND dx.objid = ${alias}.oid AND dx.deptype = 'e')`;
const USER_NS = (alias: string) => `${alias} NOT IN ('pg_catalog','information_schema') AND ${alias} !~ '^pg_(toast|temp)'`;

export async function findUnsupportedObjects(db: pg.Client): Promise<ObjectRef[]> {
  const q = `
    SELECT 'event trigger' AS kind, evtname::text AS name FROM pg_event_trigger
    UNION ALL SELECT 'publication', pubname::text FROM pg_publication
    UNION ALL SELECT 'foreign data wrapper', fdwname::text FROM pg_foreign_data_wrapper w WHERE ${NOT_EXT("pg_foreign_data_wrapper", "w")}
    UNION ALL SELECT 'foreign server', srvname::text FROM pg_foreign_server
    UNION ALL SELECT 'user-defined base type', format('%I.%I', n.nspname, t.typname)
      FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE t.typtype = 'b' AND t.typcategory <> 'A' AND ${USER_NS("n.nspname")} AND ${NOT_EXT("pg_type", "t")}
    UNION ALL SELECT 'procedural language', lanname::text FROM pg_language l
      WHERE lanname NOT IN ('internal','c','sql','plpgsql') AND ${NOT_EXT("pg_language", "l")}
    UNION ALL SELECT 'operator class', format('%I.%I', n.nspname, c.opcname)
      FROM pg_opclass c JOIN pg_namespace n ON n.oid = c.opcnamespace WHERE ${USER_NS("n.nspname")} AND ${NOT_EXT("pg_opclass", "c")}
    UNION ALL SELECT 'operator family', format('%I.%I', n.nspname, f.opfname)
      FROM pg_opfamily f JOIN pg_namespace n ON n.oid = f.opfnamespace WHERE ${USER_NS("n.nspname")} AND ${NOT_EXT("pg_opfamily", "f")}`;
  return (await db.query(q)).rows as ObjectRef[];
}

export async function listExtensions(db: pg.Client): Promise<string[]> {
  return (await db.query("SELECT extname FROM pg_extension WHERE extname <> 'plpgsql' ORDER BY 1")).rows.map((r) => r.extname as string);
}

/** Objects in this database NOT owned by the role (extension members and system objects excluded). Empty = fully adopted. */
export function foreignOwnedSql(): string {
  return `
    SELECT CASE c.relkind WHEN 'r' THEN 'table' WHEN 'p' THEN 'partitioned table' WHEN 'v' THEN 'view' WHEN 'm' THEN 'materialized view'
                          WHEN 'S' THEN 'sequence' WHEN 'f' THEN 'foreign table' ELSE 'composite type' END AS kind,
           format('%I.%I', n.nspname, c.relname) AS name
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind IN ('r','p','v','m','S','f','c') AND c.relowner <> $1::oid AND ${USER_NS("n.nspname")} AND ${NOT_EXT("pg_class", "c")}
    UNION ALL SELECT 'schema', nspname::text FROM pg_namespace n
     WHERE nspowner <> $1::oid AND pg_get_userbyid(nspowner) <> 'pg_database_owner' AND ${USER_NS("nspname")} AND ${NOT_EXT("pg_namespace", "n")}
    UNION ALL SELECT 'type', format('%I.%I', n.nspname, t.typname) FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
     WHERE t.typtype IN ('e','d','r') AND t.typowner <> $1::oid AND ${USER_NS("n.nspname")} AND ${NOT_EXT("pg_type", "t")}
    UNION ALL SELECT CASE p.prokind WHEN 'p' THEN 'procedure' WHEN 'a' THEN 'aggregate' ELSE 'function' END,
           format('%I.%I', n.nspname, p.proname) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE p.proowner <> $1::oid AND ${USER_NS("n.nspname")} AND ${NOT_EXT("pg_proc", "p")}
    UNION ALL SELECT 'large object', oid::text FROM pg_largeobject_metadata WHERE lomowner <> $1::oid
    UNION ALL SELECT 'collation', format('%I.%I', n.nspname, c.collname) FROM pg_collation c JOIN pg_namespace n ON n.oid = c.collnamespace
     WHERE c.collowner <> $1::oid AND ${USER_NS("n.nspname")} AND ${NOT_EXT("pg_collation", "c")}
    UNION ALL SELECT 'text search configuration', format('%I.%I', n.nspname, c.cfgname) FROM pg_ts_config c JOIN pg_namespace n ON n.oid = c.cfgnamespace
     WHERE c.cfgowner <> $1::oid AND ${USER_NS("n.nspname")} AND ${NOT_EXT("pg_ts_config", "c")}
    UNION ALL SELECT 'text search dictionary', format('%I.%I', n.nspname, d.dictname) FROM pg_ts_dict d JOIN pg_namespace n ON n.oid = d.dictnamespace
     WHERE d.dictowner <> $1::oid AND ${USER_NS("n.nspname")} AND ${NOT_EXT("pg_ts_dict", "d")}
    UNION ALL SELECT 'statistics', format('%I.%I', n.nspname, s.stxname) FROM pg_statistic_ext s JOIN pg_namespace n ON n.oid = s.stxnamespace
     WHERE s.stxowner <> $1::oid AND ${USER_NS("n.nspname")}
    UNION ALL SELECT 'operator', format('%I.%s', n.nspname, o.oprname) FROM pg_operator o JOIN pg_namespace n ON n.oid = o.oprnamespace
     WHERE o.oprowner <> $1::oid AND ${USER_NS("n.nspname")} AND ${NOT_EXT("pg_operator", "o")}`;
}

export async function findForeignOwned(db: pg.Client, role: string): Promise<ObjectRef[]> {
  const oid = (await db.query("SELECT oid FROM pg_roles WHERE rolname = $1", [role])).rows[0]?.oid;
  if (!oid) throw new Error("role not found");
  return (await db.query(foreignOwnedSql(), [oid])).rows as ObjectRef[];
}

/** How many objects of each kind are about to change owner (before adoption). */
export async function ownershipCounts(db: pg.Client, role: string): Promise<Record<string, number>> {
  const rows = await findForeignOwned(db, role);
  const out: Record<string, number> = {};
  for (const r of rows) out[r.kind] = (out[r.kind] ?? 0) + 1;
  return out;
}

/** One DO block that moves ownership of every supported kind, skipping extension members and system objects. */
export function adoptionSql(role: string): string {
  if (!/^[a-z0-9_]{1,63}$/.test(role)) throw new Error("unsafe role name");
  const ext = NOT_EXT;
  return `
DO $adopt$
DECLARE r record; t oid := (SELECT oid FROM pg_roles WHERE rolname = '${role}'); target text := '${role}';
BEGIN
  FOR r IN SELECT quote_ident(nspname) AS n FROM pg_namespace n WHERE nspowner <> t AND pg_get_userbyid(nspowner) <> 'pg_database_owner'
           AND ${USER_NS("nspname")} AND ${ext("pg_namespace", "n")} LOOP
    EXECUTE format('ALTER SCHEMA %s OWNER TO %I', r.n, target); END LOOP;
  FOR r IN SELECT c.relkind AS k, format('%I.%I', n.nspname, c.relname) AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE c.relkind IN ('r','p','v','m','f','c','S') AND c.relowner <> t AND ${USER_NS("n.nspname")} AND ${ext("pg_class", "c")}
           ORDER BY CASE c.relkind WHEN 'S' THEN 2 ELSE 1 END LOOP
    EXECUTE format('ALTER %s %s OWNER TO %I',
      CASE r.k WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED VIEW' WHEN 'S' THEN 'SEQUENCE' WHEN 'f' THEN 'FOREIGN TABLE' WHEN 'c' THEN 'TYPE' ELSE 'TABLE' END,
      r.n, target); END LOOP;
  FOR r IN SELECT t2.typtype AS k, format('%I.%I', n.nspname, t2.typname) AS n FROM pg_type t2 JOIN pg_namespace n ON n.oid = t2.typnamespace
           WHERE t2.typtype IN ('e','d','r') AND t2.typowner <> t AND ${USER_NS("n.nspname")} AND ${ext("pg_type", "t2")} LOOP
    EXECUTE format('ALTER %s %s OWNER TO %I', CASE r.k WHEN 'd' THEN 'DOMAIN' ELSE 'TYPE' END, r.n, target); END LOOP;
  FOR r IN SELECT p.prokind AS k, format('%I.%I(%s)', n.nspname, p.proname, pg_get_function_identity_arguments(p.oid)) AS n
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE p.proowner <> t AND ${USER_NS("n.nspname")} AND ${ext("pg_proc", "p")} LOOP
    EXECUTE format('ALTER %s %s OWNER TO %I', CASE r.k WHEN 'p' THEN 'PROCEDURE' WHEN 'a' THEN 'AGGREGATE' ELSE 'FUNCTION' END, r.n, target); END LOOP;
  FOR r IN SELECT oid AS o FROM pg_largeobject_metadata WHERE lomowner <> t LOOP
    EXECUTE format('ALTER LARGE OBJECT %s OWNER TO %I', r.o, target); END LOOP;
  FOR r IN SELECT format('%I.%I', n.nspname, c.collname) AS n FROM pg_collation c JOIN pg_namespace n ON n.oid = c.collnamespace
           WHERE c.collowner <> t AND ${USER_NS("n.nspname")} AND ${ext("pg_collation", "c")} LOOP
    EXECUTE format('ALTER COLLATION %s OWNER TO %I', r.n, target); END LOOP;
  FOR r IN SELECT format('%I.%I', n.nspname, c.cfgname) AS n FROM pg_ts_config c JOIN pg_namespace n ON n.oid = c.cfgnamespace
           WHERE c.cfgowner <> t AND ${USER_NS("n.nspname")} AND ${ext("pg_ts_config", "c")} LOOP
    EXECUTE format('ALTER TEXT SEARCH CONFIGURATION %s OWNER TO %I', r.n, target); END LOOP;
  FOR r IN SELECT format('%I.%I', n.nspname, d.dictname) AS n FROM pg_ts_dict d JOIN pg_namespace n ON n.oid = d.dictnamespace
           WHERE d.dictowner <> t AND ${USER_NS("n.nspname")} AND ${ext("pg_ts_dict", "d")} LOOP
    EXECUTE format('ALTER TEXT SEARCH DICTIONARY %s OWNER TO %I', r.n, target); END LOOP;
  FOR r IN SELECT format('%I.%I', n.nspname, s.stxname) AS n FROM pg_statistic_ext s JOIN pg_namespace n ON n.oid = s.stxnamespace
           WHERE s.stxowner <> t AND ${USER_NS("n.nspname")} LOOP
    EXECUTE format('ALTER STATISTICS %s OWNER TO %I', r.n, target); END LOOP;
  FOR r IN SELECT o.oid::regoperator::text AS n FROM pg_operator o JOIN pg_namespace n ON n.oid = o.oprnamespace
           WHERE o.oprowner <> t AND ${USER_NS("n.nspname")} AND ${ext("pg_operator", "o")} LOOP
    EXECUTE format('ALTER OPERATOR %s OWNER TO %I', r.n, target); END LOOP;
END
$adopt$;`;
}
