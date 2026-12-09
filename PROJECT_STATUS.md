# AVERIX TECHNOLOGIES — Project Status

Release: **0.31.1** (`package.json`, `src/version.ts`)
Previous display name: ShopPro BD. Internal `shop_` table names and `_agency-verify` DNS label are unchanged.

## UI/UX refresh status
- UI checkpoint 2: platform homepage and dashboard refresh retained; platform merchant-login routing uses a verified-domain lookup; global customer accounts and mandatory email verification are implemented; six replacement storefront presets and six matching themes are added. See `docs/14-ui-ux-refresh.md`.
- This is not the complete UI redesign. Dependency installation timed out; full typecheck, tests, production build, and browser verification remain outstanding. A guarded clean-slate reset command is available in v0.29.0; it has not been run against any live database.

## Phase 2 status
- 2.1–2.6: inherited as complete from v0.25. Their previously documented limitations remain: live R2 and Resend not verified; no production VPS/real merchant data.
- 2.7: implementation added in v0.27.0; **verification is incomplete in this delivery environment**. See docs/11-admin-roles.md, docs/12-domains.md and docs/13-security.md.
- 2.8 and 3: not started. Phase 4: customer account registration/login, verification, profile, order/site lists, account-owned website requests and customer password reset are implemented; browser end-to-end verification remains open. No deployment or DNS configuration performed.

## Phase 2.7 change inventory
- Control migration `0013_admin_roles_domains_security.sql` adds admin roles/overrides, domain suspension/platform metadata, canonical partial domain ownership uniqueness, and append-only audit triggers.
- `src/auth/permissions.ts`, `src/web/adminSession.ts`, administrator management and audit pages add database-backed permission checks and anti-escalation controls.
- Admin pages and server actions now use granular permission guards; client JSON export requires `clients.export` and route handlers return 401/403.
- Domain resolver continues to serve only verified domains of active tenants. Pending claims do not reserve names; verified/suspended apex and `www` names share one ownership key. Suspensions stop serving immediately.
- `PLATFORM_ROOT_DOMAIN` optionally provisions verified platform addresses. HTTPS/Host/security-header middleware added; `/api/health` remains available over HTTP after Host validation.
- Customer-facing email display branding uses configuration-driven AVERIX TECHNOLOGIES.

## Verification — v0.29.0
- **Automated tests:** 0 executed, 0 passed, 0 failed (Vitest could not start: `vitest: not found`). The v0.25 baseline was documented as 558/558 passing; that is not a v0.28 result.
- **Typecheck:** incomplete; not a valid project typecheck. `npm ci` timed out and left dependencies incomplete; `tsc` reports unresolved `next`, `react`, `pg`, `zod` and related package types. A syntax-only transpile scan passed.
- **Production build:** not run; `npm run build` exited 127 (`next: not found`).
- **Fresh-database migration:** 0 runs; PostgreSQL server/client tools were unavailable (`docker`, `psql`, `pg_ctl`, `pg_isready` not present).
- **Upgrade migration:** 0 runs for the same reason.
- **Manual browser/VPS/DNS/email tests:** not run. No real DNS, deployment, real email, live R2/Resend or production data was touched.
- **Additional static checks:** TypeScript syntax transpilation inspected 292 `.ts`/`.tsx` files with 0 syntax diagnostics (not a typecheck). A separate source scan found guards on 15 protected admin pages, 37 admin actions and 1 admin route; no guard gaps or browser-supplied tenant-id patterns were found by that scan.
- Added automated tests (not executed): source guard scanner, hostname validation checks, fresh/upgrade migration and audit-trigger tests, plus domain claim/suspension tests.

## Known pre-existing risks retained
- Live Cloudflare R2 and Resend remain unverified; email is off by default.
- PostgreSQL metadata visibility and control-plane privilege hardening remain prior-phase work.
- CSRF beyond Next.js defaults, MFA, external audit-log shipping, production reverse-proxy behavior, multi-instance cache purge, load/penetration testing and real browser checks remain open.
- Root-domain wildcard DNS and certificate provisioning are operator tasks; the app does not configure DNS or certificates.

## Release gate
Do not deploy or onboard real merchants from this unverified build. Run `npm ci`, `npm run typecheck`, `npm test`, `npm run build`, and validate migrations 0013 and 0014 on both fresh and upgraded PostgreSQL 16 databases before approval. Phase 2.8 remains untouched; Phase 4 is partially implemented as described above.

## v0.28.0 — global customer accounts and storefront refresh

See `docs/15-customer-accounts-and-storefront-redesign.md`. Global account registration, email verification, customer sessions, account profile, account-owned order/site lists, account-gated website ordering, additive ownership columns, six replacement visual builder presets and six matching theme presets are implemented in source. Existing merchant data is retained. Full dependency-backed typecheck, integration tests and production build remain unverified because the dependency install did not complete.


## v0.29.0 — approved clean-slate reset tooling

- Added `npm run reset:all-storefronts`, a manual-only destructive command requiring an exact confirmation token, exact target control database name, and a second production confirmation.
- The reset drops registered tenant databases/roles, tenant-owned media objects, catalogued backup objects, and operational control-plane rows, including old customer accounts and storefront purchase data.
- Platform admin accounts, package/pricing definitions, global platform settings, subscription plan definitions and migration history are preserved.
- The reset command has NOT been executed. It is not run during startup, migration, build or deployment. External DNS records and unregistered/orphan databases require separate operator review.
- Full typecheck, Vitest, PostgreSQL integration tests and production build remain unverified because dependencies/database services are unavailable in this environment.


## v0.30.0 — account recovery and UI polish
- Added customer password reset using the existing hashed, single-use token system (30-minute expiry).
- Successful customer password reset revokes all active platform customer sessions and queues a security notice.
- Registration and verification resend now wait for a best-effort immediate queue pass and display the outbox state. `accepted` means Resend accepted the request, not that the inbox received it; signed webhooks remain the delivery source of truth.
- Quick-send runs are single-flight and requests arriving during a run trigger a follow-up pass.
- Refined merchant dashboard responsive layout, KPI/action cards and six theme preview cards.
- **Not verified in this environment:** full TypeScript typecheck, Vitest, PostgreSQL integration, Next production build, live Resend delivery and browser E2E. The dependency installation was interrupted; no claim of successful build or live email delivery is made.


## v0.30.1 — shared email runtime configuration
- Fixed email configuration storage to use a process-wide `globalThis` singleton. This prevents separate Next.js server bundles from retaining independent module-local defaults where one reports Resend enabled while another still treats email as disabled.
- Existing outbox rows already marked `skipped` / `Not sent` are historical records and are not automatically converted into sendable messages. Generate a fresh verification email after restarting the server to validate the fix.
- Full dependency-backed typecheck, Vitest, PostgreSQL integration tests, production build and live Resend delivery remain unverified.


## v0.31.0 — SMTP email transport
- Added generic SMTP delivery using mandatory STARTTLS (port 587) or implicit TLS (port 465), authenticated SMTP, MIME multipart text/HTML, and credential-redacted errors. Local protocol smoke tests passed for both TLS modes against a local test SMTP server; no external provider or inbox has been tested.
- Kept the existing outbox, templates, retry worker and optional Resend adapter. SMTP acceptance is not reported as inbox delivery; SMTP bounce ingestion remains future work.


## v0.31.1 — deployment packaging and production runbook
- Added the previously referenced `deploy/systemd/` units for the app, email worker, encrypted backups, weekly restore tests, and subscription processing.
- Added `docs/17-production-deployment.md` with a loopback-only app deployment model, systemd setup, explicit migration step, OpenPort limitations, and production release checklist.
- Set `AUTO_MIGRATE=false` in the production example so migrations are an explicit deployment action.
- Changed maintenance script env loading to Node 22 `--env-file-if-exists=.env`, allowing systemd-injected production variables when no local `.env` file exists.
- **Verification limitation:** dependency installation timed out in this environment. Vitest, full TypeScript typecheck, Next.js production build, PostgreSQL migration tests, systemd runtime behavior, OpenPort routing, live SMTP/R2 and browser E2E were not verified. A TypeScript transpile-only syntax scan covered 297 `.ts`/`.tsx` implementation files with zero syntax diagnostics; `tests/s3rver.d.ts` was excluded because the transpile emitter cannot emit declaration files.
- This is deployment preparation, **not a production-readiness certification**. All release gates in `docs/17-production-deployment.md` remain required.
