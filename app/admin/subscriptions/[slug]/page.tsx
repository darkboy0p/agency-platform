import { notFound } from "next/navigation";
import { runtime } from "../../../../src/web/server";
import { AdminShell } from "../../../../src/web/AdminShell";
import { requirePermission } from "../../../../src/web/adminSession";
import { formatTaka } from "../../../../src/billing/values";
import { listPlans, subscriptionView } from "../../../../src/subscriptions/service";
import { SUB_ERRORS, SUB_NOTICES } from "../../../../src/subscriptions/messages";
import { todayDhaka } from "../../../../src/subscriptions/values";
import {
  startSubscriptionAction, changePlanAction, cancelSubscriptionAction, resumeSubscriptionAction, migrateLegacyAction, rollbackMigrationAction,
} from "../../subscription-actions";

export const dynamic = "force-dynamic";

export default async function ClientSubscription({ params, searchParams }: { params: Promise<{ slug: string }>; searchParams: Promise<Record<string, string | undefined>> }) {
  await requirePermission("subscriptions.view");
  const { slug } = await params; const sp = await searchParams;
  const control = runtime().control;
  const v = await subscriptionView(control, slug);
  if (!v) notFound();
  const plans = await listPlans(control);
  const cur = v.current;
  const planSelect = (name: string, def?: number) => (
    <select name={name} defaultValue={def}>
      {plans.map((p) => <option key={p.tier} value={p.tier} disabled={!p.active}>{p.name}: {formatTaka(p.monthlyBdt)}/month, {formatTaka(p.annualBdt)}/year{p.active ? "" : " (off)"}</option>)}
    </select>
  );
  const periodSelect = (def?: string) => <select name="period" defaultValue={def}><option value="monthly">Monthly</option><option value="annual">Annual (10 months for 12)</option></select>;
  return (
    <AdminShell>
      <p><a href="/admin/subscriptions">&larr; Subscriptions</a> · <a href={`/admin/clients/${slug}`}>Client page</a></p>
      <h1>Subscription: {slug}</h1>
      {sp.ok && <p className="notice ok">{SUB_NOTICES[sp.ok] ?? "Saved."}</p>}
      {sp.err && <p className="notice err">{(SUB_ERRORS as Record<string, string>)[sp.err] ?? "That did not work."}</p>}

      {cur ? (
        <div className="card">
          <h2>Current: {cur.status}{cur.cancelAtPeriodEnd ? " (ends at the end of the period)" : ""}</h2>
          <p>Plan tier {cur.planTier} · {cur.period} · {formatTaka(cur.priceBdt)} per period (price locked) · period {cur.periodStart} to {cur.periodEnd}{cur.trialEndsOn ? ` · trial ends ${cur.trialEndsOn}` : ""} · grace {cur.graceDays} days · today in Bangladesh: {todayDhaka()}</p>
          {(cur.pendingTier || cur.pendingPeriod) && <p>Scheduled for the next renewal: {cur.pendingTier ? `plan tier ${cur.pendingTier}` : ""} {cur.pendingPeriod ? `${cur.pendingPeriod} billing` : ""}</p>}
          {(cur.status === "trialing" || cur.status === "active") && (
            <form action={changePlanAction} style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
              <input type="hidden" name="slug" value={slug} />
              {planSelect("tier", cur.planTier)} {periodSelect(cur.period)}
              <label><input type="checkbox" name="confirmDowngrade" /> I confirm a downgrade (applies at the next renewal, no refund)</label>
              <button type="submit">Change plan</button>
            </form>
          )}
          {cur.status === "active" && <p style={{ color: "#5b6573" }}>Upgrades start now with a prorated invoice. Downgrades and billing-period changes start at the next renewal.</p>}
          <form action={cancelSubscriptionAction} style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", marginTop: 12 }}>
            <input type="hidden" name="slug" value={slug} />
            <input name="reason" placeholder="Reason (required)" required style={{ width: 260 }} />
            <select name="when"><option value="end">At the end of the paid period</option><option value="now">Now (suspends the website)</option></select>
            <button type="submit">Cancel subscription</button>
          </form>
          {cur.cancelAtPeriodEnd && <form action={resumeSubscriptionAction}><input type="hidden" name="slug" value={slug} /><button type="submit">Withdraw the cancellation</button></form>}
          {cur.origin === "migrated" && (
            <form action={rollbackMigrationAction} style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", marginTop: 12 }}>
              <input type="hidden" name="slug" value={slug} />
              <input name="reason" placeholder="Reason to roll back (required)" required style={{ width: 260 }} />
              <button type="submit">Roll back the migration</button>
              <small>Only possible while nothing has been paid on the new subscription.</small>
            </form>
          )}
        </div>
      ) : v.legacy ? (
        <div className="card">
          <h2>Older agreement</h2>
          <p>This client keeps its agreed price, benefits and invoices (see <a href={`/admin/clients/${slug}#billing`}>Billing</a>). Nothing changes unless you move it.</p>
          <form action={migrateLegacyAction} style={{ display: "grid", gap: 8, maxWidth: 560 }}>
            <input type="hidden" name="slug" value={slug} />
            <h3>Move to a new plan</h3>
            <label>Plan {planSelect("tier")}</label>
            <label>Billing {periodSelect()}</label>
            <label>First invoice due on (leave empty for today; choose a date after the period already paid under the old agreement) <input name="effectiveOn" placeholder="YYYY-MM-DD" style={{ width: 130 }} /></label>
            <input name="reason" placeholder="Reason, e.g. client asked to move (required)" required />
            <label><input type="checkbox" name="confirm" /> I understand the client&apos;s plan, price and billing will change and old monthly invoicing stops.</label>
            <div><button type="submit">Move to the new plan</button></div>
          </form>
        </div>
      ) : (
        <div className="card">
          <h2>No subscription</h2>
          <form action={startSubscriptionAction} style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <input type="hidden" name="slug" value={slug} />
            {planSelect("tier")} {periodSelect()}
            <label><input type="checkbox" name="noTrial" /> no trial</label>
            <button type="submit">Start subscription</button>
          </form>
        </div>
      )}

      <div className="card">
        <h2>Subscription invoices</h2>
        <table>
          <thead><tr><th>Invoice</th><th>Type</th><th>Description</th><th>Due</th><th>Amount</th><th>Status</th></tr></thead>
          <tbody>
            {v.invoices.map((i) => <tr key={i.id}><td>{i.number}</td><td>{i.kind}</td><td>{i.description}</td><td>{i.dueDate}</td><td>{formatTaka(i.amount)}</td><td>{i.status}</td></tr>)}
            {!v.invoices.length && <tr><td colSpan={6}>None yet.</td></tr>}
          </tbody>
        </table>
        <p>Record payments under the client&apos;s <a href={`/admin/clients/${slug}#billing`}>Billing</a> section; a payment activates or renews the subscription immediately.</p>
      </div>

      <div className="card">
        <h2>History</h2>
        <table>
          <thead><tr><th>When</th><th>Event</th><th>By</th><th>Detail</th></tr></thead>
          <tbody>
            {v.events.map((e, i) => <tr key={i}><td>{e.at.slice(0, 16).replace("T", " ")}</td><td>{e.kind.replace(/_/g, " ")}</td><td>{e.actor}</td><td><small>{JSON.stringify(e.detail).slice(0, 220)}</small></td></tr>)}
            {!v.events.length && <tr><td colSpan={4}>No history.</td></tr>}
          </tbody>
        </table>
        {v.history.length > 1 && <p>Earlier subscriptions: {v.history.filter((h) => h.id !== cur?.id).map((h) => `${h.status} (${h.periodStart} to ${h.periodEnd})`).join("; ")}</p>}
      </div>
    </AdminShell>
  );
}
