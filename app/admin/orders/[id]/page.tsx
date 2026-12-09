import { notFound } from "next/navigation";
import { requirePermission } from "../../../../src/web/adminSession";
import { runtime } from "../../../../src/web/server";
import { AdminShell } from "../../../../src/web/AdminShell";
import { getOrderDetail, publicOrderId, whatsappLink } from "../../../../src/orders/service";
import { getSettings } from "../../../../src/packages/requests";
import { ORDER_STATUSES, STATUS_LABEL } from "../../../../src/orders/statuses";
import { PACKAGE_NAMES, TEMPLATES } from "../../../../src/config/templates";
import { PAYMENT_LABELS } from "../../../../src/orders/service";
import { FEATURE_WISHES } from "../../../../src/orders/statuses";
import { addOrderNoteAction, changeOrderStatusAction, resetTrackingCodeAction } from "../../order-actions";

export const dynamic = "force-dynamic";
const ERR: Record<string, string> = { same_status: "The order already has that status.", invalid_status: "Choose a status.", invalid_note: "The note must be 1 to 1500 characters.", not_found: "Order not found." };
const when = (d: Date) => new Date(d).toISOString().slice(0, 16).replace("T", " ") + " UTC";

export default async function OrderDetailPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ error?: string; notice?: string; code?: string }> }) {
  await requirePermission("orders.view");
  const { id } = await params; const { error, notice, code } = await searchParams;
  const { control } = runtime();
  const d = await getOrderDetail(control, id);
  if (!d) notFound();
  const { order: o, history, notes } = d;
  const settings = await getSettings(control);
  const pkg = PACKAGE_NAMES[o.package_tier as keyof typeof PACKAGE_NAMES] ?? `Tier ${o.package_tier}`;
  const wa = whatsappLink(o, pkg, settings.order_whatsapp_template);
  const subject = encodeURIComponent(`Your order ${publicOrderId(o.order_number)}`);
  return (
    <AdminShell>
      <p><a href="/admin/orders">&larr; Orders</a></p>
      <h1>{publicOrderId(o.order_number)} <span className={o.status === "new" ? "chip warn" : "chip"}>{STATUS_LABEL[o.status]}</span></h1>
      {error && <p className="warn" role="alert">{ERR[error] ?? "Something went wrong."}</p>}
      {notice === "status" && <p className="ok" role="status">Status updated and saved in the history.</p>}
      {notice === "note" && <p className="ok" role="status">Private note added. The customer cannot see it.</p>}
      {notice === "code" && code && <p className="ok" role="status">New tracking code: <strong style={{ letterSpacing: 2, fontSize: "1.2rem" }}>{code}</strong>. The old code no longer works. Send this to the customer; it is not shown again.</p>}
      <div className="ed-cols" style={{ alignItems: "start", gap: 16 }}>
        <section className="card">
          <h2>Customer</h2>
          <p style={{ margin: "0 0 6px" }}><strong>{o.business_name}</strong>{o.business_category && <> &middot; {o.business_category}</>}<br />{o.contact_name}</p>
          <div className="ed-tools">
            <a className="btn" href={wa} target="_blank" rel="noopener noreferrer">WhatsApp</a>
            <a className="btn ghost" href={`tel:${o.phone}`}>Call {o.phone}</a>
            {o.email && <a className="btn ghost" href={`mailto:${o.email}?subject=${subject}`}>Email</a>}
          </div>
          <p className="hint" style={{ marginTop: 10 }}>Prefers: <strong>{o.preferred_contact}</strong>{o.email && <> &middot; {o.email}</>}{o.whatsapp && <> &middot; WhatsApp {o.whatsapp}</>}</p>
          <p className="hint" style={{ margin: 0 }}>Ordered {when(o.created_at)}. The WhatsApp message comes from the template under <a href="/admin/packages">Packages and pricing</a>.</p>
        </section>
        <section className="card">
          <h2>Requirements</h2>
          <p style={{ margin: "0 0 6px" }}>Package: <strong>{pkg}</strong><br />Template: <strong>{o.template_key ? (TEMPLATES[o.template_key as keyof typeof TEMPLATES]?.label ?? o.template_key) : "Not chosen"}</strong><br />Expected products: <strong>{o.expected_products || "Not said"}</strong><br />Payment: <strong>{PAYMENT_LABELS[o.payment_method as keyof typeof PAYMENT_LABELS] ?? o.payment_method}</strong><br />Domain: <strong>{o.desired_hostname ?? (o.needs_custom_domain ? "Wants a custom domain" : "Not needed")}</strong></p>
          {o.required_features.length > 0 && <p style={{ margin: "0 0 6px" }}>Wants: {o.required_features.map((f) => FEATURE_WISHES[f] ?? f).join(", ")}</p>}
          {o.message && <p className="hint" style={{ whiteSpace: "pre-wrap", margin: 0 }}>{o.message}</p>}
        </section>
      </div>

      <section className="card">
        <h2>Change status</h2>
        <form action={changeOrderStatusAction}>
          <input type="hidden" name="id" value={o.id} />
          <div className="ed-cols">
            <label>New status<select name="status" defaultValue={o.status}>{ORDER_STATUSES.map((s) => <option key={s} value={s}>{STATUS_LABEL[s]}</option>)}</select></label>
            <label>Note for the history (optional)<input name="note" maxLength={500} placeholder="For example: customer agreed to pay by bKash" /></label>
          </div>
          <button className="btn" type="submit">Save status</button>
        </form>
        {!o.tenant_id ? <p style={{ marginBottom: 0 }}><a className="btn ghost" href={`/admin?order=${o.id}#new-client`}>Create the store for this order</a> <span className="hint">You create stores by hand. Nothing is created automatically.</span></p> : <p className="hint" style={{ marginBottom: 0 }}>A store was created for this order.</p>}
      </section>

      <div className="ed-cols" style={{ alignItems: "start", gap: 16 }}>
        <section className="card">
          <h2>History</h2>
          <ol style={{ margin: 0, paddingLeft: 18 }}>
            {history.map((h, i) => <li key={i} style={{ marginBottom: 6 }}><strong>{STATUS_LABEL[h.to_status]}</strong>{h.from_status && <small className="hint"> (from {STATUS_LABEL[h.from_status]})</small>}<br /><small className="hint">{when(h.created_at)} &middot; {h.actor}{h.note && <> &middot; {h.note}</>}</small></li>)}
          </ol>
        </section>
        <section className="card">
          <h2>Private notes <span className="chip off">Only you see these</span></h2>
          <form action={addOrderNoteAction}><input type="hidden" name="id" value={o.id} /><textarea name="body" rows={3} maxLength={1500} required placeholder="Add a private note" aria-label="Private note" /><button className="btn" type="submit" style={{ marginTop: 8 }}>Add note</button></form>
          {notes.map((n, i) => <p key={i} style={{ borderTop: "1px solid var(--d-line)", paddingTop: 8, whiteSpace: "pre-wrap" }}>{n.body}<br /><small className="hint">{when(n.created_at)} &middot; {n.actor}</small></p>)}
        </section>
      </div>
      <section className="card">
        <h2>Customer tracking</h2>
        <p className="hint">The customer checks progress at <code>/track</code> with the order ID <strong>{publicOrderId(o.order_number)}</strong> and the code they were shown when ordering. If they lost it, make a new one.</p>
        <form action={resetTrackingCodeAction}><input type="hidden" name="id" value={o.id} /><button type="submit">Make a new tracking code</button></form>
      </section>
    </AdminShell>
  );
}
