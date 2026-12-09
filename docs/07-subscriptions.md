# Subscriptions (Phase 2)

## Two ways a client can be billed
| | Older agreement (existing clients) | Subscription (new customers) |
|---|---|---|
| Price | the client's own agreed fee/discount (`tenant_billing`) | the plan price at the time it started, **locked** until the plan changes |
| Invoices | setup + monthly, created by an administrator | created by the engine (`subscription`, `adjustment`) |
| Suspension | never automatic | automatic **only** after the grace period |
| Changes | unchanged by anything in this release | plan / period / cancel through the engine |

Existing clients have **no** subscription row. They stay on their agreement until an administrator moves them on purpose.
Package features and limits still come from `packages` (unchanged). Prices for new customers live in `subscription_plans` (editable in Super Admin → Subscriptions).

## Launch plans (monthly, ৳; annual = 10 months' price for 12 months)
Starter 499 (4,990/yr) · Growth 999 (9,990) · Store 1,599 (15,990) · Professional 2,299 (22,990) · Business 2,999 (29,990). No setup fee.

## Lifecycle (dates are Bangladesh calendar days)
`trialing` (14 days, switchable on/off, first subscription only, no invoice) → first invoice due on the trial end date → `pending_payment` → paid → `active`.
Each period: renewal invoice issued `invoice_lead_days` (7) before the period ends, at the **locked** price (new price only if the plan changed) → paid → the period rolls over on its date. Unpaid after the due date → `past_due` (still served, in grace) → after `grace_days` (7) → `suspended` (website off, nothing deleted). **Any recorded payment** re-evaluates the subscription immediately: renews, activates and reactivates the website, but only if the website was suspended by the subscription (an administrator's own suspension is never lifted by a payment).
Month-end dates keep their anchor (31 Jan → 28 Feb → 31 Mar).

| Action | Effect |
|---|---|
| Upgrade (active) | immediate; invoice for the unused time at the new price minus credit for the unused old price (whole taka, rounded). Unpaid adjustment counts toward grace/suspension like any invoice |
| Downgrade | needs confirmation; applies at the next renewal; no refund; refused if the current template needs the higher plan |
| Monthly ↔ annual | applies at the next renewal |
| During trial | any change is immediate and free |
| Cancel at period end | no renewal invoice; ends at the period end (`expired`, website suspended, data kept); can be withdrawn before |
| Cancel now | unpaid invoices voided (paid ones kept), website suspended, data kept |
| Re-subscribe | allowed; no second trial; website returns when the first invoice is paid |

## Reminders
Queued in `subscription_reminders` (trial ending, renewal upcoming, payment due, overdue, suspended). **Nothing is sent yet**: a reminder stays `pending` until an email channel marks it `delivered` or `failed` (`markReminder`). They show on the Subscriptions page.

## Running it
`npm run subscriptions:process` once a day (systemd timer or cron; idempotent, safe more often). Super Admin → Subscriptions has "Check all subscriptions now". Payments run the engine for that client immediately.

## Manual migration of an existing client (Super Admin → Subscriptions → client)
Requires a reason and a confirmation. Creates a `migrated` subscription at the chosen plan/period with its first invoice due on the chosen date (today to 62 days ahead — choose a date after the period already paid under the old agreement). The old agreement, its invoices and payments are never edited; old-style monthly invoicing for that client stops (no double billing). Tier changes immediately. **Rollback** is possible only while nothing has been paid on the new subscription: it voids the new invoices, cancels the subscription, restores the previous tier, and the old agreement carries on. After a payment, rollback is refused (refunds are not built).

## Not built yet (honest)
Customer-facing subscription page for merchants, online payment, automatic emails, refunds/credit notes, self-service sign-up that starts a trial (today an administrator starts it), downgrade-driven template switching, per-subscription price overrides.
