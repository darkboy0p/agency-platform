# AVERIX UI/UX refresh — 0.28.0 checkpoint

## Merchant login routing
- Public platform navigation uses `/merchant-login`, not the tenant-only `/dashboard/login` route.
- `/merchant-login` accepts a bare hostname only, normalizes it, then checks that the exact domain is verified and its tenant is active in the control database.
- The browser is redirected only to the verified store's HTTPS `/dashboard/login` route. User-supplied schemes, paths, ports, credentials and arbitrary redirect URLs are not accepted.
- The legacy `/dashboard/login` entry on a platform hostname redirects to `/merchant-login`; on a tenant hostname it continues to show that tenant's staff login.
- Admin authentication remains separate at `/admin/login`.

## Visual editor and template library
The full-screen digital visual editor remains the editing surface. It supports click-to-edit text, block selection, drag-and-drop ordering, add/duplicate/remove blocks, desktop/tablet/mobile preview, page-wide colour/font controls, per-block spacing/width/alignment/colour controls, undo/redo, draft saving and publishing.

The old generic preset library and theme catalogue have been replaced with six distinct storefront directions: Atelier Commerce, Techline Store, Flora Living, Daily Market, Café House and Northstar Business. Plan template labels and their starting layouts now map to the new visual direction. Package entitlements still filter unavailable blocks.

## Data safety
No control-plane rows, tenant databases, merchant accounts, products, orders, images, domains, subscriptions, or saved site content are deleted by this update. The new template catalogue is used for new choices; existing storefront content is not overwritten automatically. Applying a template in the editor remains an explicit owner action and replaces the current builder block layout; the editor warns that it changes the current page design.

## Global customer accounts
The platform now has a global customer registration/login flow with mandatory email verification, hashed sessions, profile management, account-owned order and website lists, and server-side enforcement on the website purchase form. Platform customer password reset and full browser E2E verification remain open.
