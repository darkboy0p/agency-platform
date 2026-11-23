import { requireStaff } from "../../../src/web/storeSession";
import { StoreShell } from "../../../src/web/StoreShell";
import { entitlementsOf } from "../../../src/web/entitlements";
import { LockedCard } from "../../../src/web/LockedCard";
import { Msg } from "../../../src/web/dashboard/bits";
import { getShopSettings } from "../../../src/shop/extras";
import { saveShopSettingsAction } from "../shop-actions";

export const dynamic = "force-dynamic";

export default async function ShopSettingsPage({ searchParams }: { searchParams: Promise<{ error?: string; notice?: string }> }) {
  const { pool, staff, businessName, tenant } = await requireStaff();
  const { error, notice } = await searchParams;
  const ent = await entitlementsOf(tenant.packageTier);
  if (!ent.shop.products) return <StoreShell businessName={businessName} email={staff.email}><LockedCard title="Shop settings" text="Your package does not include the shop." /></StoreShell>;
  const s = await getShopSettings(pool);
  const cart = ent.shop.cart;
  return (
    <StoreShell businessName={businessName} email={staff.email}>
      <h1>Shop settings</h1>
      <p className="lead">Delivery charges, ways to pay and the message customers see when they order.{cart ? "" : " Without checkout, customers send an order request that you confirm by phone."}</p>
      <Msg error={error} notice={notice} />
      <form action={saveShopSettingsAction} className="card">
        <h2>Delivery</h2>
        <div className="ed-cols">
          <label>Delivery charge, inside Dhaka (taka)<span className="hint">Added to every checkout order. 0 = free.</span><input name="deliveryFee" inputMode="numeric" pattern="[0-9]*" defaultValue={String(s.delivery_fee_bdt)} disabled={!cart} /></label>
          <label>Delivery charge, outside Dhaka (taka)<span className="hint">Leave blank to charge the same everywhere.</span><input name="deliveryFeeOutside" inputMode="numeric" pattern="[0-9]*" defaultValue={s.delivery_fee_outside_bdt == null ? "" : String(s.delivery_fee_outside_bdt)} disabled={!cart} /></label>
          <label>Free delivery over (taka)<span className="hint">Leave blank for no free-delivery offer.</span><input name="freeOver" inputMode="numeric" pattern="[0-9]*" defaultValue={s.free_delivery_over_bdt == null ? "" : String(s.free_delivery_over_bdt)} disabled={!cart} /></label>
        </div>
        {!cart && <p className="hint">Delivery charges and payment options apply to cart checkout, which is in higher packages.</p>}
        {cart && (
          <>
            <h2>Ways to pay</h2>
            <p className="hint">Customers can pay with anything you switch on. For bKash, Nagad, Rocket and bank transfer the customer sends the money, then types the transaction ID; the order stays &quot;unpaid&quot; until you check the money arrived and mark it paid.</p>
            <p><label><input type="checkbox" name="codEnabled" defaultChecked={s.cod_enabled} /> Cash on delivery</label></p>
            <div className="ed-cols">
              <label>bKash number<span className="hint">Blank = not offered.</span><input name="bkash" inputMode="tel" maxLength={20} placeholder="01XXXXXXXXX" defaultValue={s.bkash_number} /></label>
              <label>Nagad number<input name="nagad" inputMode="tel" maxLength={20} placeholder="01XXXXXXXXX" defaultValue={s.nagad_number} /></label>
              <label>Rocket number<input name="rocket" inputMode="tel" maxLength={20} placeholder="01XXXXXXXXX" defaultValue={s.rocket_number} /></label>
            </div>
            <label>Bank transfer details<span className="hint">Bank, account name and number. Blank = not offered.</span><textarea name="bank" rows={2} maxLength={300} defaultValue={s.bank_details} /></label>
          </>
        )}
        <label>Message shown to customers<span className="hint">For example: &quot;Delivery in 2 to 3 days.&quot;</span><textarea name="orderNote" rows={3} maxLength={300} defaultValue={s.order_note} /></label>
        <button className="btn" type="submit">Save</button>
      </form>
    </StoreShell>
  );
}
