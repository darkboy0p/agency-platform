# Transactional email (Phase 2.6)

## Architecture
```
 event (order placed, invoice created, payment recorded, ...)
   │  enqueueEmail()  — one row per event key in `email_outbox` (control DB)   ← never blocks or fails the event
   ▼
 queue ──claim (FOR UPDATE SKIP LOCKED)──▶ render template ──▶ EmailProvider.send() ──▶ SMTP / Resend
   ▲                                                                                              │
   └── retry with exponential backoff                       signed Resend webhook ◀───────────────┘
```
* **Provider interface** `src/email/types.ts`: `EmailProvider.send(message) → accepted | temporary | rate_limited | permanent | config`. Providers: **SMTP** (`smtp.ts`, Node net/TLS, no external package) and optional **Resend** (`resend.ts`, HTTPS). Templates, queue, retries and outbox remain provider-independent.
* **Off by default** (`EMAIL_PROVIDER=none`): nothing is sent; events are recorded as "Not sent"; the application behaves exactly the same. Start-up never contacts the provider. Outside production, real sending additionally needs `EMAIL_ALLOW_DEV_SEND=true`.
* **Queue** (`queue.ts`, migration `control/0012_email.sql`): persistent; unique `event_key` (no duplicates, even concurrently); claims with `SKIP LOCKED` (two workers never take the same email); attempts recorded (`email_attempts`); retries 1 min, 2, 4, ... up to 6 h with jitter; default 6 attempts, then `failed_permanent`; provider rate-limit waits honoured; a provider **configuration** problem (bad SMTP credentials/TLS or bad API key / unverified domain) pauses the queue for 15 min without using up attempts; a crashed worker's emails are recovered; the provider idempotency key is `<queue id>:<nonce>` for Resend. SMTP carries this value in an `X-Averix-Idempotency-Key` header for tracing, but SMTP has no standard idempotency guarantee; a connection loss after remote acceptance can result in a duplicate on retry. Message data is kept only as long as needed (security emails: cleared as soon as sent; others: 30 days).
* **States**: queued → sending → **accepted** (SMTP server/provider accepted the message; not proof of inbox delivery) → optionally **delivered** / **bounced** / **complained** from a verified Resend webhook · **failed_permanent** · **skipped** (not sent: email off, store preference, throttled, same address as the customer).
* **Webhook** `POST /api/webhooks/resend` remains available for Resend only. SMTP has no universal signed delivery webhook; SMTP acceptance stays at `accepted` until a future provider-specific bounce/event integration is added.
* **Sender identity** (`sender.ts`): always the one verified address `EMAIL_FROM_ADDRESS`. Stores change only the display name ("<Store> via AVERIX TECHNOLOGIES") and an optional validated reply-to. Merchants need no domain.
* **Templates** (`templates.ts`): 20 templates × English/Bangla, responsive table layout, plain-text twin, all data HTML-escaped, https-only links, WCAG-AA colours, Bangla digits/dates (Asia/Dhaka). AVERIX TECHNOLOGIES branding for subscription/account mail; the store's name/contact for order mail.
* **Tokens** (`tokens.ts`): 256-bit random, only a SHA-256 hash stored, single use (atomic), 30 min (reset) / 24 h (verification), newest link cancels older ones, 3 per address per hour.
* **Super Admin → Email**: counts by state, queue health, provider status (no secrets), search/filter, masked addresses, no message contents, safe retry of permanently failed non-security emails (audited).
* **Merchant → Email notifications**: new-order email on/off and address, customer status/shipment emails on/off, reply-to, phone shown to customers, language.

## Environment variables (exact names)
| Name | Meaning |
|---|---|
| `EMAIL_PROVIDER` | `none` (default), `smtp`, or `resend` |
| `SMTP_HOST` | SMTP server hostname (SMTP only). |
| `SMTP_PORT` | `587` by default; use `465` for implicit TLS. |
| `SMTP_SECURE` | `false` for mandatory STARTTLS (587); `true` for implicit TLS (465). Plaintext is refused. |
| `SMTP_USERNAME` / `SMTP_PASSWORD` | SMTP authentication credentials. Server only. |
| `RESEND_API_KEY` | Optional Resend API key (`re_...`). Server only. |
| `RESEND_WEBHOOK_SECRET` | Resend webhook signing secret (`whsec_...`). Required only for Resend in production. |
| `EMAIL_FROM_ADDRESS` | Sender on your verified domain, e.g. `no-reply@mail.example.com` |
| `EMAIL_FROM_NAME` | Default `AVERIX TECHNOLOGIES` |
| `EMAIL_SUPPORT_ADDRESS` | Optional reply-to for AVERIX TECHNOLOGIES' own mail |
| `EMAIL_DEFAULT_LOCALE` | `en` (default) or `bn` |
| `PUBLIC_BASE_URL` | Address used in links, e.g. `https://admin.example.com` (https required in production) |
| `EMAIL_MAX_ATTEMPTS` | Default 6 |
| `EMAIL_ALLOW_DEV_SEND` | `true` only to approve real sending outside production |

## Set up SMTP

1. Create/enable an SMTP sending account with your mail provider (for example Brevo SMTP, Google Workspace, Zoho Mail, or your hosting provider's authenticated SMTP service).
2. In the provider dashboard, obtain its exact SMTP hostname, port, username and SMTP password/API credential. These are not necessarily the same as your normal mailbox password.
3. Add the provider's required SPF and DKIM DNS records for the sending domain. Use the exact records supplied by that provider; do not copy sample values.
4. Configure AVERIX in the server `.env`:

```env
EMAIL_PROVIDER=smtp
SMTP_HOST=smtp-relay.example.com
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USERNAME=your-smtp-username
SMTP_PASSWORD=your-smtp-password
EMAIL_FROM_ADDRESS=no-reply@example.com
EMAIL_FROM_NAME=AVERIX TECHNOLOGIES
EMAIL_ALLOW_DEV_SEND=true
PUBLIC_BASE_URL=http://localhost:3000
```

For port 465, set `SMTP_PORT=465` and `SMTP_SECURE=true`. Port 587 uses STARTTLS (`SMTP_SECURE=false`); AVERIX refuses to send if the server does not offer STARTTLS. TLS certificate validation stays enabled. In production, `PUBLIC_BASE_URL` must use HTTPS and `EMAIL_ALLOW_DEV_SEND` is not needed.

5. Restart the app and request a new verification email. Check Super Admin → Email. `Accepted by provider` means the SMTP server accepted the message, not that it reached the inbox. Check the provider's own delivery/bounce logs and the recipient's spam folder.
6. Run `npm run email:work` to process pending queue items. The scheduled worker remains the retry/recovery mechanism.

SMTP bounce reports are not currently ingested into AVERIX, so SMTP messages do not automatically transition to `delivered`, `bounced`, or `complained`. Do not interpret `accepted` as delivered.

## Set up Resend (not yet done or tested live)
1. Create an account at resend.com. Never paste keys into chat.
2. **Domains → Add domain**: use a sending sub-domain, e.g. `mail.example.com` (keeps your main domain's reputation separate). Choose the region closest to you.
3. Resend shows DNS records. Add them at your DNS provider **exactly as shown**: the **SPF** (a TXT record on the `send.`/sending sub-domain, plus an MX for bounces), the **DKIM** (a TXT record on `resend._domainkey...`). Do not copy values from this document.
4. Add a **DMARC** record at `_dmarc.example.com` (TXT). Start in monitoring mode, e.g. `v=DMARC1; p=none; rua=mailto:dmarc@example.com`; after a few weeks of clean reports move to `p=quarantine`.
5. Click **Verify** at Resend and wait until the domain shows *Verified*. Do not assume it is verified until it says so.
6. **API Keys → Create**: permission *Sending access*, restricted to that domain. Copy it once.
7. On the VPS put the variables above in `/etc/averix/app.env` (`chmod 600`). Restart the app.
8. **Webhooks → Add endpoint**: URL `https://<PUBLIC_BASE_URL host>/api/webhooks/resend`; events: `email.delivered`, `email.bounced`, `email.complained` (others are accepted and ignored). Copy the **Signing secret** into `RESEND_WEBHOOK_SECRET` and restart.
9. Install the queue timer (every minute): `sudo cp deploy/systemd/shoppro-email.* /etc/systemd/system/ && sudo systemctl daemon-reload && sudo systemctl enable --now shoppro-email.timer`.
10. **Test**: use the "Forgot password" link on the admin login for an admin address you own. Watch Super Admin → Email: *Queued* → *Accepted* → *Delivered*. Run `npm run doctor`.
11. **Troubleshooting**: *Queued, "waiting: provider configuration problem"* → key wrong, domain not verified, or sender address not on the verified domain. *Accepted but never Delivered* → webhook not configured (secret missing/wrong, URL unreachable): check Resend's webhook log. *Failed (permanent), "rejected"* → invalid recipient. *Bounced* → the address does not exist. *Not sent, "email is switched off"* → `EMAIL_PROVIDER=none`. Check spam folders until DMARC/DKIM are settled.

## Notification matrix
| Notification | Trigger | Recipient | Template | Automated test |
|---|---|---|---|---|
| Trial started | subscription event `trial_started` | store owner | `trial_started` | email-flows "trial started" |
| Trial ending | reminder `trial_ending` | store owner | `trial_ending` | email-templates (render); reminder path in email-flows |
| Upcoming renewal | reminder `renewal_upcoming` / `payment_due` (skipped if the invoice email went out the same day) | store owner | `renewal_upcoming`, `payment_due` | email-flows "redundant reminder" |
| Invoice generated | every subscription invoice and upgrade adjustment | store owner | `invoice_generated` | email-flows "invoice generated" |
| Payment confirmation | a payment is recorded on a subscription invoice (part or full) | store owner | `payment_received` | email-flows "payment recorded", email-templates |
| Payment overdue | reminder `overdue` | store owner | `payment_overdue` | email-flows lifecycle |
| Subscription suspended | reminder `suspended` | store owner | `subscription_suspended` | email-flows lifecycle |
| Subscription reactivated | event `reactivated` (payment after suspension) | store owner | `subscription_reactivated` | email-flows lifecycle |
| Subscription cancelled | event `cancelled` / `cancel_scheduled` | store owner | `subscription_cancelled` | email-flows lifecycle |
| Subscription expired | event `expired` | store owner | `subscription_expired` | email-flows lifecycle |
| New order (merchant) | order placed | owner (or the store's chosen address) | `merchant_new_order` | email-flows orders |
| Order confirmation (customer) | order placed, customer gave an email | customer | `order_confirmation` | email-flows orders |
| Order status update | dashboard status change / courier refresh to confirmed, processing, shipped, delivered, cancelled | customer | `order_status_update` | email-flows "status emails" |
| Shipment / tracking | parcel created **with** consignment id and courier name | customer | `shipment_update` | email-flows "shipment emails" |
| Password reset (admin / store owner) | "Forgot password" | that account | `password_reset` | email-flows password reset |
| Password changed notice | after a reset | that account | `security_notice` | email-flows password reset |
| Email verification (merchant) | **no trigger yet** (owner accounts are created by an administrator) | — | `email_verification` | email-templates (render), tokens in email-flows |
| Platform customer email verification | registration and resend-verification actions | platform customer | `platform_customer_email_verification` | account-first source checks; live delivery not tested |
| Platform customer password reset | forgot-password request and successful reset | platform customer | `password_reset`, `security_notice` | account recovery source checks; live delivery not tested |

Policy: security emails and the customer's order confirmation cannot be switched off. New-order, status and shipment emails are store preferences. No marketing mail exists.

## Honest status
* **Implemented and automated-tested** (mocked HTTP and a fake provider): everything above except the two "no trigger yet" rows.
* **Manually tested**: the built app was started and the webhook route answered correctly over HTTP (unsigned 401, signed 200 recorded), the forgot/reset pages and admin protection responded as designed.
* **Live-provider-tested**: **no**. SMTP transport is implemented but still requires the operator's SMTP credentials, authenticated sender domain and real inbox test.
* **Not tested**: delivery to real inboxes and email-client rendering (Gmail/Outlook/Apple Mail, Bangla fonts), the systemd timer, the new pages in a real browser, load.

## Browser tests to write later (Playwright)
Test ids are in place: `notification-settings-form`, `new-order-email`, `forgot-password-form`, `reset-requested`, `reset-password-form`, `email-table`, `queue-health`, `retry-email`. Scenarios: merchant changes notification settings; forgot-password shows the same message for known and unknown addresses; reset link sets a new password and logs in; place an order and see confirmation queued (with a fake provider); Super Admin Email page shows a failed email and retries it (as an authorised admin only); a merchant cannot reach `/admin/email`.

## Remaining risks
* Order confirmations go to whatever email a visitor types. Mitigation: at most 5 per address per hour, no marketing content, "not an advertisement" footer. Spam-complaint rates must be watched (Super Admin → Email shows complaints).
* If the queue insert fails after an order is saved (database trouble), that email is lost (logged, not retried): a tiny window by design, because email must never undo an order.
* Status emails fire from dashboard actions and refresh buttons; a courier status that changes without anyone clicking refresh sends nothing until Steadfast sync exists (Phase 6).
* Quick-send runs in the web process; the timer is the safety net. Nothing sends until the timer and the provider are set up.
* Bangla email rendering needs a real-device check.
