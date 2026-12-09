# Customer accounts and storefront redesign — v0.29.0

## Global account model

- `platform_customers` is the single AVERIX-wide identity for a buyer/merchant; it is separate from store staff and store shoppers.
- Email addresses are normalized and unique. Passwords use the existing scrypt password hasher.
- Registration creates an unverified account. A single-use, expiring `customer_email_verify` token is delivered through the platform-branded transactional email queue.
- Registration is unavailable while the transactional email provider or `PUBLIC_BASE_URL` is not configured. This prevents creating an account that cannot complete mandatory verification.
- Customer sessions use random 256-bit tokens; only SHA-256 token hashes are stored. Cookies are HttpOnly, SameSite=Lax, Secure outside development, and expire after 30 days.
- Login attempts are rate-limited by account/email and IP; registration attempts are rate-limited by IP. Verification resend responses do not disclose whether an email exists.
- Account routes: `/account/register`, `/account/login`, `/account/verify`, `/account/verify-pending`, `/account`, `/account/orders`, `/account/sites`.

## Website orders and ownership

- `/buy` and its server action both require an authenticated, email-verified platform customer. The server action rechecks the session; UI-only gating is not relied upon.
- Order contact name and email come from the authenticated profile, not from editable browser fields.
- `purchase_requests.customer_id` links each request to its account. It is intentionally not unique: one account can submit many website orders.
- When an admin provisions a tenant from an order, `linkPurchaseToClient` copies the order's customer owner to `tenants.owner_customer_id`.
- `/account/orders` and `/account/sites` filter exclusively by the current customer ID.
- Store staff login and platform admin login remain separate from the global customer account.

## Storefront templates

- Replaced the old generic builder presets with six category-specific presets: Atelier Commerce, Techline Store, Flora Living, Daily Market, Café House and Northstar Business.
- Replaced the five plan-template labels and starting theme/layout mappings with the new visual direction while retaining the existing internal template keys for compatibility with existing tenant records and tests.
- The v0.29.0 reset command can remove registered tenant storefronts, tenant databases, customer accounts and related operational data. The reset is manual and has not been executed. New template choices apply to newly provisioned websites.

## Migration

`migrations/control/0014_customer_accounts.sql` is additive. It adds global customer accounts, hashed sessions, registration/login attempt tables, and nullable ownership links on existing purchase requests and tenants. Existing records remain intact.

## Verification status

- TypeScript transpile syntax scan: 291 `.ts`/`.tsx` files, zero syntax diagnostics.
- Full `tsc --noEmit`: blocked because the interrupted dependency install left `next`, `react`, `pg`, `zod` and Vitest packages incomplete. The error output therefore includes missing-dependency diagnostics and is not a valid project typecheck.
- PostgreSQL migration integration tests, Vitest suite and Next production build have not been run in this environment.


## v0.30.0 — account recovery and email send visibility

- Added platform customer password-reset request and completion routes.
- Reset links are single-use, expire after 30 minutes, and are stored as SHA-256 token hashes.
- A successful reset updates the account password and revokes every existing platform customer session.
- Password-reset requests use a uniform response to avoid revealing whether an email address is registered.
- Registration and resend actions now await the best-effort quick worker run and report the actual outbox state (`accepted`, `queued`, `failed_permanent`, or `skipped`) rather than claiming delivery.
- Quick worker runs are single-flight; requests arriving during an active run trigger a follow-up pass so a newly queued verification message is not stranded behind an earlier batch.
- Resend acceptance is not delivery confirmation. A signed Resend webhook is still required to mark messages delivered.
