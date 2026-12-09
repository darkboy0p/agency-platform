# Phase 2.7 — Administrator roles and permissions

## Scope and architecture
The existing administrator login, scrypt password hashes, hashed database sessions, idle/absolute expiry and `admin_session` cookie remain in place. The session cookie contains only the opaque token; role and effective permissions are read from PostgreSQL on each protected request. No role or permission is trusted from a cookie or client payload.

Migration: `migrations/control/0013_admin_roles_domains_security.sql`.

- `platform_admins.role` supports `owner`, `operations_manager`, `billing_manager`, `support`, `technical`, `read_only`.
- Existing administrators are promoted to `owner` during the one-time migration. New rows default to `read_only`.
- `admin_permission_overrides` stores per-admin `grant` / `deny` overrides.
- `src/auth/permissions.ts` is the source of the permission vocabulary and role grants.
- `requirePermission()` protects pages and server actions. `requirePermissionForRoute()` returns 401/403 for route handlers. The tenant JSON export specifically requires `clients.export`.

## Permission vocabulary
`clients.view`, `clients.create`, `clients.edit`, `clients.suspend`, `clients.export`, `clients.owner_reset`, `billing.view`, `billing.manage`, `subscriptions.view`, `subscriptions.manage`, `packages.view`, `packages.manage`, `domains.view`, `domains.manage`, `requests.view`, `requests.manage`, `orders.view`, `orders.manage`, `templates.view`, `templates.manage`, `storage.view`, `storage.manage`, `email.view`, `email.manage`, `audit.view`, `admins.view`, `admins.manage`.

Role defaults are deliberately conservative. `owner` has every permission. Other roles receive only the areas listed in `src/auth/permissions.ts`; administrators can also receive scoped per-admin overrides.

## Anti-escalation controls
- Only an administrator with `admins.manage` can invoke administrator management. Creating an administrator and assigning `owner` are restricted to an active owner.
- An administrator cannot change their own access.
- Before changing another administrator, the actor's effective permissions must contain every permission currently held by the target. The resulting role/override permissions must also be a subset of the actor's permissions.
- The last active owner cannot be demoted or deactivated; a deny override cannot remove the last active owner's permissions.
- Role and override changes revoke all target sessions. Deactivation also revokes sessions.
- Every denied protected request is recorded as `authorization.denied` when the database is available.

Bootstrap: run `npm run platform-owner:create` once on an empty/no-owner installation. An owner creates subsequent accounts from `/admin/administrators`; new accounts default to read-only. Never run the bootstrap command when an active owner already exists.

## Pages and tests
The Administrators page is `/admin/administrators`; the append-only audit viewer is `/admin/audit`. Source guard tests scan administrator pages, server actions, the export route and browser-supplied tenant-id patterns (`tests/phase27-source-guards.test.ts`). Database tests cover fresh defaults, upgrade promotion, the domain holder index and audit immutability (`tests/phase27-migrations.test.ts`).

## Findings and fixes
- Before 2.7, signed-in administrators shared one full-power authorization path. Permission checks now query the control database on each request.
- Before 2.7, audit rows could be updated or deleted. Row triggers reject UPDATE/DELETE and a statement trigger rejects TRUNCATE.
- The administrator cookie was scoped to `/`; it is now scoped to `/admin` and logout expires it at that same path.

## Remaining risks / not claimed
- Database owners/superusers can disable triggers or alter tables; append-only triggers are application-level database protection, not tamper-proof external audit storage.
- No MFA is implemented. Password and session controls remain the existing email/password system.
- CSRF protection beyond Next.js Server Action origin checks has not been independently penetration-tested.
- Permission enforcement has not been browser/manual-tested in this delivery environment; see the release status for exact test execution results.
