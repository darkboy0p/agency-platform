import { runtime } from "../../../src/web/server";
import { AdminShell } from "../../../src/web/AdminShell";
import { requirePermission } from "../../../src/web/adminSession";
import { formatTaka } from "../../../src/billing/values";
import { getSettings, listPlans, listSubscriptions, pendingReminders, subscriptionMrr } from "../../../src/subscriptions/service";
import { SUB_ERRORS, SUB_NOTICES } from "../../../src/subscriptions/messages";
import { savePlanAction, saveSubscriptionSettingsAction, runSubscriptionsNowAction } from "../subscription-actions";

export const dynamic = "force-dynamic";

export default async function SubscriptionsPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  await requirePermission("subscriptions.view");
  const sp = await searchParams;
  const control = runtime().control;
  const [plans, settings, subs, reminders, mrr] = await Promise.all([listPlans(control), getSettings(control), listSubscriptions(control), pendingReminders(control, 50), subscriptionMrr(control)]);
  const legacy = (await control.query(
    `SELECT t.slug, t.business_name, b.monthly_fee_bdt FROM tenants t JOIN tenant_billing b ON b.tenant_id = t.id
      WHERE NOT EXISTS (SELECT 1 FROM subscriptions s WHERE s.tenant_id = t.id AND s.status IN ('trialing','pending_payment','active','past_due','suspended')) ORDER BY t.slug`)).rows;
  const ran = sp.ran?.split("-");
  return (
    <AdminShell>
      <h1>Subscriptions</h1>
      {sp.ok && <p className="notice ok">{SUB_NOTICES[sp.ok] ?? "Saved."}</p>}
      {sp.err && <p className="notice err">{(SUB_ERRORS as Record<string, string>)[sp.err] ?? "That did not work."}</p>}
      {ran && <p className="notice ok">Checked {ran[0]} subscriptions: {ran[1]} invoices issued, {ran[2]} renewed, {ran[3]} suspended, {ran[4]} reactivated, {ran[5]} ended.</p>}

      <div className="card">
        <h2>Plans for new customers</h2>
        <p style={{ color: "#5b6573" }}>
          Prices are per month. Annual billing charges the number of months shown for 12 months of service. A change here applies only to subscriptions started
          afterwards, and to existing subscriptions only when they change plan. Features and limits of each plan are edited under <a href="/admin/packages">Packages and pricing</a>.
        </p>
        <table>
          <thead><tr><th>Plan</th><th>Name</th><th>Monthly ৳</th><th>Annual months charged</th><th>Annual price</th><th>Annual on</th><th>On sale</th><th /></tr></thead>
          <tbody>
            {plans.map((p) => (
              <tr key={p.tier}>
                <td>Tier {p.tier}</td>
                <td colSpan={7}>
                  <form action={savePlanAction} style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                    <input type="hidden" name="tier" value={p.tier} />
                    <input name="name" defaultValue={p.name} maxLength={40} aria-label="Plan name" style={{ width: 130 }} />
                    <input name="monthlyBdt" defaultValue={p.monthlyBdt} inputMode="numeric" aria-label="Monthly price" style={{ width: 90 }} />
                    <input name="annualMonthsCharged" defaultValue={p.annualMonthsCharged} inputMode="numeric" aria-label="Annual months charged" style={{ width: 60 }} />
                    <span>{formatTaka(p.annualBdt)} / year</span>
                    <label><input type="checkbox" name="annualEnabled" defaultChecked={p.annualEnabled} /> annual</label>
                    <label><input type="checkbox" name="active" defaultChecked={p.active} /> on sale</label>
                    <button type="submit">Save</button>
                  </form>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="card">
        <h2>Trial, grace period and reminders</h2>
        <form action={saveSubscriptionSettingsAction} style={{ display: "grid", gap: 10, maxWidth: 520 }}>
          <label><input type="checkbox" name="trialEnabled" defaultChecked={settings.trialEnabled} /> Offer a free trial to new subscribers (first subscription only)</label>
          <label>Trial length (days) <input name="trialDays" defaultValue={settings.trialDays} inputMode="numeric" style={{ width: 70 }} /></label>
          <label>Grace period after the due date (days) <input name="graceDays" defaultValue={settings.graceDays} inputMode="numeric" style={{ width: 70 }} /></label>
          <label>Issue the renewal invoice this many days before the period ends <input name="invoiceLeadDays" defaultValue={settings.invoiceLeadDays} inputMode="numeric" style={{ width: 70 }} /></label>
          <label>Reminder days before due (comma separated) <input name="reminderDays" defaultValue={settings.reminderDays.join(",")} style={{ width: 120 }} /></label>
          <div><button type="submit">Save settings</button></div>
        </form>
        <p style={{ color: "#5b6573" }}>New subscriptions copy the grace period when they start. Websites are suspended automatically only for new-style subscriptions, only after the grace period, and a suspension never deletes anything.</p>
      </div>

      <div className="card">
        <h2>Live subscriptions <small style={{ fontWeight: 400 }}>(subscription revenue: {formatTaka(mrr)} a month)</small></h2>
        <form action={runSubscriptionsNowAction}><button type="submit">Check all subscriptions now</button> <small>The server also does this once a day.</small></form>
        <table>
          <thead><tr><th>Client</th><th>Plan</th><th>Billing</th><th>Status</th><th>Period</th><th>Price</th><th /></tr></thead>
          <tbody>
            {subs.map((s) => (
              <tr key={s.id}>
                <td><a href={`/admin/subscriptions/${s.slug}`}>{s.slug}</a></td>
                <td>Tier {s.planTier}</td><td>{s.period}</td>
                <td>{s.status}{s.cancelAtPeriodEnd ? " (ending)" : ""}{s.origin === "migrated" ? " · migrated" : ""}</td>
                <td>{s.periodStart} to {s.periodEnd}</td><td>{formatTaka(s.priceBdt)}</td><td />
              </tr>
            ))}
            {!subs.length && <tr><td colSpan={7}>No subscriptions yet. Start one from a client&apos;s subscription page.</td></tr>}
          </tbody>
        </table>
      </div>

      <div className="card">
        <h2>Clients on an older agreement</h2>
        <p style={{ color: "#5b6573" }}>These keep their agreed price, benefits and invoices. Nothing here changes unless you open a client and choose &quot;Move to a new plan&quot;.</p>
        <table>
          <thead><tr><th>Client</th><th>Agreed monthly fee</th></tr></thead>
          <tbody>
            {legacy.map((l) => <tr key={l.slug}><td><a href={`/admin/subscriptions/${l.slug}`}>{l.business_name}</a></td><td>{formatTaka(Number(l.monthly_fee_bdt))}</td></tr>)}
            {!legacy.length && <tr><td colSpan={2}>None.</td></tr>}
          </tbody>
        </table>
      </div>

      <div className="card">
        <h2>Reminders waiting to be sent</h2>
        <p style={{ color: "#5b6573" }}>Reminders are queued here. Nothing is sent until an email service is connected, and a reminder is never marked as delivered unless it really was.</p>
        <table>
          <thead><tr><th>Client</th><th>Kind</th><th>Days before due</th><th>Due</th></tr></thead>
          <tbody>
            {reminders.map((r) => <tr key={r.id}><td>{r.slug}</td><td>{r.kind}</td><td>{r.days_offset}</td><td>{r.due_on ?? ""}</td></tr>)}
            {!reminders.length && <tr><td colSpan={4}>None waiting.</td></tr>}
          </tbody>
        </table>
      </div>
    </AdminShell>
  );
}
