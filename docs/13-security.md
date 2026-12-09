# Phase 2.7 — Security review

## Review scope
Reviewed the existing administrator authentication/session code, permission gates, tenant Host resolution, domain service and migrations, server actions and API routes, tenant database connection management, input validation, audit writes, email configuration/templates/webhooks, secret handling and error paths. Only Phase 2.7-related changes were made.

## Findings fixed in 2.7
1. **Administrator authorization was all-or-nothing.** Added six roles, 27 granular permissions, per-admin grant/deny overrides, database-on-every-request evaluation, page/action guards, and a route-handler 401/403 guard. Added the `clients.export` check to the export route.
2. **Administrator changes could not be safely scoped.** Added owner-only account creation/owner assignment, no-self-change, target-permission containment, grant containment, last-active-owner protection, and session revocation after access changes.
3. **Audit records were mutable.** Added database triggers rejecting UPDATE, DELETE and TRUNCATE.
4. **Pending domain claims could squat.** Removed unconditional hostname uniqueness and added a partial unique index for verified/suspended canonical ownership. Apex and `www` share a key; competing proofs are arbitrated by PostgreSQL.
5. **Domain suspension did not exist.** Added reasoned/audited suspension and admin-only reactivation; suspended domains no longer resolve.
6. **Hostname validation was weak.** Added strict ASCII/punycode hostname checks and rejected paths, credentials, underscores, `@` and control characters.
7. **Development verification could update any non-removed row.** It now updates only pending domains.
8. **Admin session scope and response headers.** The admin cookie is scoped to `/admin`; middleware validates Host, redirects production HTTP to HTTPS with 308 (except health), emits HSTS on HTTPS and common security headers, and adds no-store/noindex to `/admin` and `/dashboard`.
9. **Customer-facing platform email branding.** Platform email defaults/templates now use configuration-driven `AVERIX TECHNOLOGIES`; no customer-facing email template contains the former display name.
10. **Platform-managed addresses.** Added optional `PLATFORM_ROOT_DOMAIN` assignment and reserved-root checks; merchant removal is blocked.

## Existing controls reviewed (not rewritten)
- Administrator passwords remain scrypt-hashed; session tokens are random and only SHA-256 hashes are stored. Existing idle and absolute session expiry remain.
- Tenant connection strings remain encrypted at rest and tenant pools are selected server-side through the control-plane tenant record.
- The resolver accepts only verified domains and active tenants. The Host is a lookup key, not an authorization token.
- Email remains disabled by default (`EMAIL_PROVIDER=none`); Resend webhooks use the existing signature verification; SMTP connections require TLS and do not disable certificate validation. No real email was sent.
- Existing Zod configuration validation and server-side input validation remain in place. Secret redaction and encryption code were not refactored.

## Remaining risks
- No independent penetration test or third-party security audit was performed.
- No MFA; email/password remains the administrator login method.
- PostgreSQL metadata visibility and the control-plane application's database privileges remain prior-phase risks documented in the project status. The provisioner login must remain separate from the runtime login.
- Audit triggers do not protect against a database owner/superuser disabling triggers or altering the audit table. Consider external log shipping/WORM retention before production.
- CSRF behavior outside the existing Next.js Server Action protections was not penetration-tested.
- HTTPS middleware assumes the production edge presents the original validated Host and HTTPS request scheme correctly. Confirm reverse-proxy header handling before deployment.
- HSTS with `includeSubDomains` is emitted for HTTPS responses; only enable production root/subdomain DNS when all relevant subdomains are HTTPS-ready.
- No live DNS, Cloudflare, R2, Resend, production VPS or real customer data was used.
- Browser-side UI behavior and the security headers were not manually tested in a real browser in this environment.
