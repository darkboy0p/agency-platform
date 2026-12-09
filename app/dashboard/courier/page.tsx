import { requireStaff } from "../../../src/web/storeSession";
import { StoreShell } from "../../../src/web/StoreShell";
import { entitlementsOf } from "../../../src/web/entitlements";
import { LockedCard } from "../../../src/web/LockedCard";
import { Msg, taka } from "../../../src/web/dashboard/bits";
import { courierBalance, getCourierSettings } from "../../../src/shop/courier";
import { saveCourierSettingsAction } from "../shop-actions";

export const dynamic = "force-dynamic";

export default async function CourierPage({ searchParams }: { searchParams: Promise<{ error?: string; notice?: string }> }) {
  const { pool, staff, businessName, tenant, env } = await requireStaff();
  const { error, notice } = await searchParams;
  const ent = await entitlementsOf(tenant.packageTier);
  if (!ent.shop.courier) return <StoreShell businessName={businessName} email={staff.email}><LockedCard title="Courier" text="Steadfast courier is included in higher packages." /></StoreShell>;
  const c = await getCourierSettings(pool);
  const bal = c.enabled && c.mode === "live" && c.hasKeys ? await courierBalance(pool, ent, env.SECRETS_MASTER_KEY) : null;
  return (
    <StoreShell businessName={businessName} email={staff.email}>
      <h1>Courier (Steadfast)</h1>
      <p className="lead">Send an order to Steadfast with one button, then follow delivery from the order page. Steadfast keys are in your Steadfast merchant dashboard (ask Steadfast support if you cannot find them).</p>
      <Msg error={error} notice={notice} />
      {bal && (bal.ok ? <p className="ok" role="status">Steadfast balance: <strong>{taka(bal.balance)}</strong></p> : <p className="warn" role="alert">Could not read the Steadfast balance{bal.message ? `: ${bal.message}` : "."}</p>)}
      <form action={saveCourierSettingsAction} className="card">
        <p><label><input type="checkbox" name="enabled" defaultChecked={c.enabled} /> Use Steadfast for my orders</label></p>
        <label>Mode
          <select name="mode" defaultValue={c.mode}>
            <option value="test">Test (nothing is sent to Steadfast; fake parcel numbers)</option>
            <option value="live">Live (creates real parcels at Steadfast)</option>
          </select></label>
        <div className="ed-cols">
          <label>API key<span className="hint">{c.hasKeys ? "Saved. Leave blank to keep it." : "Not saved yet."}</span><input name="apiKey" autoComplete="off" maxLength={200} placeholder={c.hasKeys ? "••••••••" : ""} /></label>
          <label>Secret key<span className="hint">{c.hasKeys ? "Saved. Leave blank to keep it." : "Not saved yet."}</span><input name="secretKey" type="password" autoComplete="new-password" maxLength={200} placeholder={c.hasKeys ? "••••••••" : ""} /></label>
        </div>
        <p className="hint">The keys are stored encrypted and are never shown again. Use test mode first to try the buttons, then switch to live. Steadfast has no test system, so live mode creates real parcels.</p>
        <button className="btn" type="submit">Save</button>
      </form>
    </StoreShell>
  );
}
