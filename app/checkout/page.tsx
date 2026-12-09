import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { runtime } from "../../src/web/server";
import { isPlatformHost } from "../../src/web/adminAccess";
import { TemplateSite, loadShopContext } from "../../src/web/renderSite";
import { CartPage } from "../../src/web/templates/ShopBlocks";
import { enabledPayments } from "../../src/shop/orders";

export const dynamic = "force-dynamic";
export const metadata = { title: "Checkout", robots: { index: false, follow: false } };

export default async function CheckoutRoute() {
  const host = (await headers()).get("host") ?? "";
  if (isPlatformHost(runtime().env, host)) notFound();
  const ctx = await loadShopContext(host);
  if (!ctx.ent.shop.cart) notFound(); // simple packages take orders on the product page instead
  return (
    <TemplateSite templateKey={ctx.site.tenant.templateKey} businessName={ctx.site.tenant.businessName} config={ctx.config} page="products" siteUrl={ctx.siteUrl} shop={ctx.shop}
      body={<CartPage checkout={true} discounts={ctx.ent.shop.discounts} orderNote={ctx.settings.order_note || undefined}
        pay={{ methods: enabledPayments(ctx.settings), bkash: ctx.settings.bkash_number, nagad: ctx.settings.nagad_number, rocket: ctx.settings.rocket_number, bank: ctx.settings.bank_details }} />} />
  );
}
