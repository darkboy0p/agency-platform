> **Version note (0.26.0):** This file contains historical specification tracking. Phase 2.7 implementation details and current verification status are in `PROJECT_STATUS.md`, `IMPLEMENTATION_ROADMAP.md`, and `docs/11-admin-roles.md` through `docs/13-security.md`. The RBAC/domain security changes are not considered release-verified until the full test suite, typecheck, build and PostgreSQL fresh/upgrade migrations pass.

# Status against the master specification (v0.20)

Honest summary. "Done" means built, covered by automated tests that pass (250 tests, run against a real PostgreSQL) and loaded on a running server. "Partial" and "Not done" are listed with what is missing. Nothing below is a placeholder button.

## Phase 1: audit
Done. See the first section of this file's sources: architecture (one shared Next.js app, one platform database, one separate encrypted-credential database per client), packages and limits editable by the admin and enforced in one place, no automatic provisioning from orders.

## Phase 2: public SaaS website
| Item | Status |
|---|---|
| Pricing page (editable names, prices, limits, features) | Done |
| Order form with all requested fields, no account needed | Done |
| Order confirmation page (order ID and one-time tracking code) | Done |
| Order tracking page with secure verification | Done |
| Home page (hero, packages, how it works) | Partial: a simple platform home exists |
| Features, Templates gallery with live previews, About, Contact, FAQ, Privacy, Terms pages | Not done |
| Testimonials, animations, premium marketing design | Not done |

## Phase 3: order management
Done: 13 statuses, unique order IDs, status history with who and why, private notes, WhatsApp (configurable message), phone and email contact, dashboard counts, search, filter, sort, pagination, secure public tracking, no private data exposed, brute-force limits.
Not done: in-app notifications for new orders (see Phase 8).

## Phase 4: Super Admin
| Item | Status |
|---|---|
| Client list and details, package change, template change, domains and DNS checks, suspend and reactivate, audit log | Done |
| Packages: price, limits, features editable; setup, monthly and yearly fees | Partial: prices and limits are editable; yearly fee and per-package admin/domain limits are not separate fields |
| Manual payments and invoices (record, status, method, reference, notes) | Partial: recorded and invoiced; downloadable receipts and refunded/failed states are limited |
| Subscriptions (renewals, grace periods, expiry reminders, suspension rules) | Not done |
| Dashboard with revenue, growth charts, expiring subscriptions | Not done |
| Homepage, FAQ, announcement, notification and contact-message managers | Not done |
| Guided store-creation wizard (11 steps with progress) | Partial: one form creates the store, database, migrations and owner; no step-by-step wizard |

## Phase 5: provisioning
Done: separate database per store, migrations run on creation and automatically on every start, owner account with one-time temporary password, domain assignment, safe retry.

## Phase 6: client dashboard
Done: products (images, variants, stock, sale price, featured, search), categories, orders, customers (built from orders), discount codes, campaigns, reports, delivery settings, domain, password, visual page builder.
Not done: product bulk actions and import/export, category images and ordering by drag, inventory movement history and adjustments page, favicon, navigation menu editor, notification preferences.

## Phase 7: storefronts
Done: one shared engine with cart, checkout, product pages, orders and a visual builder with four designed looks.
Not done: the five specific store identities (Minimal Modern, Fashion, Electronics, Grocery, General). Today's five templates differ in starting pages and look, not in product-card layout.

## Phase 8: integrations
Done (v0.21): Steadfast courier per store (see "Courier, payments and delivery areas" below). Not done: shopper accounts (register, login, password reset, addresses, history), in-app notifications, email and WhatsApp notification sending. Other couriers: name and tracking code can still be typed in by hand.

## Phase 9: security and production
Done: tenant isolation (tests prove one client cannot read another's data or photos), encrypted database credentials, hashed passwords, rate limits, validated input, safe errors, audit log, health endpoint, automatic migrations, `npm run doctor`.
Not done: backup and restore scripts and procedures, monitoring and error-log shipping, deployment and HTTPS guide, file storage outside the database, CSRF review beyond Next.js defaults.

## What is needed from you
Each store owner's own Steadfast API key and secret (entered in their dashboard); a decision on where to host (HTTPS depends on the host); your email or WhatsApp provider for outgoing notifications.
