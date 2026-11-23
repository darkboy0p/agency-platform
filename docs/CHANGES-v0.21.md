# v0.21 changes (Steadfast courier, payment choices, delivery areas)

Ported from the ShopProBD hobby project into the multi-store agency platform, redesigned for it (per-store, server-side, encrypted keys).

## New files
- `migrations/tenant/0007_courier_payments.sql` : new columns on `shop_config` and `shop_orders`, new table `shop_courier_config`. Only adds; nothing is changed or removed.
- `src/shop/courier.ts` : Steadfast: settings (encrypted keys), send parcel, check status, check all, balance, test mode.
- `src/data/bangladesh.ts` : 64 districts and their areas (English and Bangla), from the hobby project.
- `app/dashboard/courier/page.tsx` : owner's Courier settings page.
- `tests/courier.test.ts` (no database needed), `tests/courier-db.test.ts` (needs PostgreSQL, like the other tests).

## Changed files
- `src/packages/features.ts`: "Steadfast courier integration" is now marked built (pricing page and package screens stop saying "coming soon" / "not built yet").
- `src/config/entitlements.ts`: new `shop.courier` rule (checkout + order management + the Steadfast feature switch).
- `src/shop/orders.ts`: district/area validation, payment method and transaction ID, delivery charge by district (`buildQuote` has an optional district argument; callers that do not pass one behave as before).
- `src/shop/extras.ts`: shop settings now include outside-Dhaka charge, cash on delivery switch, bKash/Nagad/Rocket numbers, bank details.
- Checkout: `src/web/shop/OrderForm.tsx`, `CartClient.tsx`, `app/checkout/page.tsx`, `app/shop-actions.ts`, `src/web/templates/ShopBlocks.tsx`.
- Dashboard: `app/dashboard/shop-actions.ts`, `app/dashboard/shop-settings/page.tsx`, `app/dashboard/orders/page.tsx`, `app/dashboard/orders/[id]/page.tsx`, `src/web/StoreShell.tsx` (Courier menu item), message texts.
- `tests/upgrade.test.ts`: the "old database" simulation now also rewinds migration 0007.
- Docs: README, `docs/04-status.md`, `docs/05-spec-status.md`.

## Not ported from the hobby project (on purpose)
- Shopper accounts, wishlist, refund-request chat, in-app notifications, Bangla/English switch, flash-sale timer, invoice modal: either large separate features or already covered differently here (campaigns, printable order page). Say which you want next.
- The hobby project sent the Steadfast keys from the browser and stored them in a readable settings record. That was not copied.
