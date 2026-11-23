# Tenant database isolation (Phase 2)

## Two kinds of database login, never mixed
| Login | Who uses it | Rights |
|---|---|---|
| **Application** (`CONTROL_DATABASE_URL`) | the running website, every request | the control database only. Not a superuser. |
| **Provisioner** (`PROVISIONER_ADMIN_URL`) | only code that creates / adopts / drops a client database | `CREATEDB CREATEROLE`. Never serves a page. |
| **One role per client** (stored encrypted, `tenant_<slug>_<id>_u`) | requests for that client's website and dashboard | owns exactly one database. `NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`, 25 connections, `CONNECT` on its database only. |

How a client database is created: role (derived password, `HMAC(master key, db name)`, so retries and parallel retries agree) → `CREATE DATABASE … OWNER role` → `REVOKE ALL … FROM PUBLIC` → migrations run **as the client's own role**.
The control database has `CONNECT` revoked from everyone except the application login (`protectControlDatabase`, run by `npm run db:migrate` and `npm run tenants:isolate`).

## Existing clients (grandfathered, nothing deleted)
Clients created before this version still use the old shared login until you move them:
```
npm run tenants:isolate -- --dry-run     # shows what would change
npm run tenants:isolate                  # moves each client, one by one
npm run doctor                           # shows which clients still use the shared login
```
Per client: create role → move ownership of the database and every table/sequence/view/function in it → prove the new login works and is restricted → swap the stored connection (compare-and-swap) → audit entry. If any step fails the client keeps its old, working connection. Rows are never copied, rewritten or dropped. Safe to repeat. Running servers close their old connections within 30 s.

## Production rules enforced at start-up (`src/config/env.ts`)
- provider must be `self-hosted-postgres` (or a managed provider, not built yet); `local-postgres` is refused;
- provisioner login ≠ application login; the application may not be `postgres`.

## Known limits (honest)
- Tenant roles can still **see** the list of database and role names (PostgreSQL metadata) and can connect to the `postgres` maintenance database and `template1` with no rights; the Phase 9 hardening script will revoke those too. They cannot read or write anything outside their own database.
- A bug in the application code that uses the wrong *tenant id* is not stopped by database roles; that is covered by the resolver tests, not by this layer.
- The application login can read every client's encrypted connection string (it must, to serve them). Protecting the master key and the server is what protects those.
- The master key derives client DB passwords: rotating it requires re-running credential rotation (not built yet).
- Not tested here: PostgreSQL other than 16, SSL connections, pgbouncer.

## Adopting a legacy database: what is covered
`isolateExistingDatabase` first **inspects** the database and refuses (naming the object, changing nothing) if it holds something that needs a manual migration; then moves ownership of everything else to the client's role and **verifies** that no object of a handled kind is still owned by anyone else. Only after that is the stored connection swapped.

| Handled (ownership moved) | Refused: manual migration needed | Left alone |
|---|---|---|
| schemas, tables, partitioned tables, views, materialized views, sequences (incl. identity), foreign tables, enum/composite/domain/range types, functions, procedures, aggregates, large objects, collations, text-search configurations and dictionaries, extended statistics, operators | event triggers, publications, foreign-data wrappers and foreign servers, user-defined base types, procedural languages other than plpgsql, operator classes/families | objects that belong to an extension (pgcrypto, citext, ...) stay with the extension and keep working; system objects; the `public` schema's own `pg_database_owner` |

Manual migration for a refused object: drop or re-create it as the client's role (or, for server-level objects such as publications, decide with the client), then run `npm run tenants:isolate` again. Grants to `PUBLIC` or other roles are kept as they are (harmless: no other role can connect). Default privileges are not changed. Extension updates (`ALTER EXTENSION ... UPDATE`) still need the provisioner. Tested with a representative database (real migrations + real orders/products + every handled kind; row hashes and object lists identical before/after; app keeps working as the restricted login; future migrations can alter adopted tables).
