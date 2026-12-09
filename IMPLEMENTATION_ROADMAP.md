# AVERIX TECHNOLOGIES — Implementation Roadmap

Release 0.31.1. Internal `shop_` tables and `_agency-verify` stay unchanged.

## Phase 1 — Audit and stabilization
✔ Complete (approved).

## Phase 2 — Core SaaS infrastructure
1. ✔ 2.1 Tenant database isolation.
2. ✔ 2.2 Legacy database adoption review.
3. ✔ 2.3 Subscription engine and grandfathering.
4. ✔ 2.4 S3-compatible object storage adapter and image migration (live R2 not verified).
5. ✔ 2.5 Encrypted backups and restore tests (live R2 not verified).
6. ✔ 2.6 Transactional email and queue (live Resend not verified; sending remains disabled by default).
7. ◐ **2.7 Administrator RBAC, domain ownership/suspension and security review.** Implementation added in v0.26.0; automated suite, typecheck, build and PostgreSQL migration validation still need to be run before marking complete. See docs/11-admin-roles.md, docs/12-domains.md, docs/13-security.md.
8. ☐ 2.8 Browser end-to-end tests (Playwright) scaffold. Not started.

## Phase 3 — Commerce engine hardening
14-status order model, variants, categories, inventory movements, idempotent checkout, delivery zones and Playwright journeys. Not started in this work.

## Phase 4 — Customer accounts, tracking and PDFs
Customer registration/login, email verification, account profile, account-owned order/site lists and account-gated purchase requests are implemented in v0.28.0. Platform customer password reset is implemented in v0.30.0. Customer self-service order details/claim, PDF documents and browser end-to-end verification remain open.

## Approved commercial decisions retained
New-customer monthly plans: Starter ৳499, Growth ৳999, Store ৳1,599, Professional ৳2,299, Business ৳2,999. Annual = 10 months for 12. Existing merchants remain grandfathered and move only through an audited manual action. Plan limits/features remain unchanged without approval. No real merchant onboarding until security and production checks pass.

## Phase boundary
This release does not begin Phase 2.8 or Phase 3. Phase 4 is partially implemented as listed above. No deployment, real DNS setup, or real email sending was performed.


## UI/UX workstream — 0.28.0 checkpoint
- Merchant login entry routing: platform hostname -> verified merchant domain selector -> that tenant's `/dashboard/login`; separate from platform admin login.
- Replaced the generic builder preset library and theme catalogue with six category-specific designs; refreshed plan template labels and starting layouts.
- Added global customer profile and multiple website ownership flow. The approved clean-slate reset command is available in v0.29.0; it has not been executed against a live server.
- Remaining: platform customer password reset, browser E2E tests, and comprehensive design pass across all merchant/admin screens.


## v0.28.0 customer account and storefront reset
- [x] Global platform customer registration and mandatory email verification flow
- [x] One customer profile with support for multiple website purchase requests
- [x] Gate website purchase route and server action on verified customer session
- [x] Link purchase requests and provisioned tenants to the account owner
- [x] Replace generic visual builder presets and plan template labels/layouts
- [x] Complete password reset for platform customer accounts (v0.30.0)
- [ ] Run full typecheck, database migration integration suite, Vitest and production build with complete dependencies
- [ ] Browser-test register → verify → login → multiple purchases → provisioned website ownership


## v0.29.0 clean-slate reset
- [x] Add explicit, confirmation-gated reset command for all registered storefronts and tenant databases
- [x] Remove tenant media and backup objects from configured storage prefixes
- [x] Preserve platform administrator access and global package/platform configuration
- [ ] Execute reset on the intended server after verifying `.env`, storage buckets and target database name
- [ ] Remove old external DNS records at the registrar
- [ ] Verify empty tenant/customer/order state and register a new verified customer account


## v0.30.0 — account recovery, email dispatch and storefront design polish
- [x] Add platform customer password-reset request and one-time completion flow.
- [x] Revoke all platform customer sessions after a successful password reset.
- [x] Make verification registration/resend await the best-effort queue worker.
- [x] Display the actual outbox state instead of implying an email was delivered.
- [x] Ensure an email queued during an active quick-send pass triggers a follow-up pass.
- [x] Refine merchant dashboard cards, responsive layout and storefront theme previews.
- [ ] Run full dependency-backed typecheck, Vitest, PostgreSQL migration tests and production build.
- [ ] Browser-test registration → Resend acceptance → signed delivery webhook → verification → login.
- [ ] Browser-test customer password reset, multi-site purchase flow and each storefront design.


## v0.30.1 — email configuration consistency
- [x] Store configured email settings on `globalThis` so independently bundled Next.js server modules share the same enabled state.
- [ ] Restart the development server and verify a newly requested customer email reaches `accepted` in the outbox.
- [ ] Complete live Resend delivery and signed webhook verification.


## v0.31.0 — SMTP email transport
- Added generic SMTP delivery using mandatory STARTTLS (port 587) or implicit TLS (port 465), authenticated SMTP, MIME multipart text/HTML, and credential-redacted errors.
- Kept the existing outbox, templates, retry worker and optional Resend adapter. SMTP acceptance is not reported as inbox delivery; SMTP bounce ingestion remains future work.


## v0.31.1 — production deployment preparation
- [x] Add the missing systemd unit/timer files referenced by the backup and email runbooks.
- [x] Add the production deployment and OpenPort network requirements runbook.
- [x] Make production migrations explicit (`AUTO_MIGRATE=false`) and allow maintenance scripts to consume systemd-provided environment variables.
- [ ] Complete dependency-backed typecheck, full Vitest suite, Next.js production build and PostgreSQL 16 fresh/upgrade migration validation.
- [ ] Validate OpenPort HTTPS termination, Host preservation, forwarded-header sanitization and merchant custom-domain routing.
- [ ] Validate live SMTP/R2, backups and restore drills, browser E2E, security review and load testing.
