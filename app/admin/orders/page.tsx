import { requirePermission } from "../../../src/web/adminSession";
import { runtime } from "../../../src/web/server";
import { AdminShell } from "../../../src/web/AdminShell";
import { listOrders, orderStats, publicOrderId, SORTS } from "../../../src/orders/service";
import { ORDER_STATUSES, STATUS_GROUPS, STATUS_LABEL, isGroup, isStatus, type OrderStatus } from "../../../src/orders/statuses";
import { PACKAGE_NAMES } from "../../../src/config/templates";

export const dynamic = "force-dynamic";
const SORT_LABEL: Record<string, string> = { newest: "Newest first", oldest: "Oldest first", updated: "Recently updated", name: "Business name", status: "Status" };
const chip = (s: OrderStatus) => (s === "new" ? "chip warn" : s === "rejected" || s === "cancelled" ? "chip off" : "chip");

export default async function OrdersPage({ searchParams }: { searchParams: Promise<{ status?: string; group?: string; q?: string; sort?: string; page?: string }> }) {
  await requirePermission("orders.view");
  const sp = await searchParams;
  const { control } = runtime();
  const [stats, list] = await Promise.all([orderStats(control), listOrders(control, sp)]);
  const cur = new URLSearchParams(Object.entries({ status: isStatus(sp.status) ? sp.status : "", group: isGroup(sp.group) ? sp.group : "", q: sp.q ?? "", sort: sp.sort ?? "" }).filter(([, v]) => v));
  const href = (extra: Record<string, string>) => { const p = new URLSearchParams(cur); for (const [k, v] of Object.entries(extra)) v ? p.set(k, v) : p.delete(k); return `/admin/orders?${p}`; };
  const tiles: [string, string, number][] = [["", "All orders", stats.total], ["new", "New", stats.new], ["pending", "Pending", stats.pending], ["approved", "Approved", stats.approved], ["development", "In development", stats.development], ["completed", "Completed", stats.completed], ["cancelled", "Cancelled or rejected", stats.cancelled]];
  return (
    <AdminShell>
      <h1>Orders</h1>
      <p className="lead">Order requests from the public website. Contact the customer, move the order through the steps, then create their store when you are ready. Nothing is created automatically.</p>
      <div className="kpis">{tiles.map(([g, label, n]) => <a key={label} className={g === "new" && n > 0 ? "kpi alert" : "kpi"} href={g ? `/admin/orders?group=${g}` : "/admin/orders"}><span>{label}</span><b>{n}</b></a>)}</div>
      <form className="toolbar" method="get">
        <input type="search" name="q" defaultValue={sp.q ?? ""} placeholder="Order ID, name, business, phone or email" aria-label="Search orders" style={{ flex: "1 1 260px", width: "auto" }} />
        <select name="status" defaultValue={isStatus(sp.status) ? sp.status : ""} aria-label="Status" style={{ width: "auto" }}><option value="">Any status</option>{ORDER_STATUSES.map((s) => <option key={s} value={s}>{STATUS_LABEL[s]}</option>)}</select>
        <select name="group" defaultValue={isGroup(sp.group) ? sp.group : ""} aria-label="Group" style={{ width: "auto" }}><option value="">Any group</option>{Object.keys(STATUS_GROUPS).map((g) => <option key={g} value={g}>{g[0]!.toUpperCase() + g.slice(1)}</option>)}</select>
        <select name="sort" defaultValue={Object.keys(SORTS).includes(sp.sort ?? "") ? sp.sort : "newest"} aria-label="Sort" style={{ width: "auto" }}>{Object.keys(SORTS).map((k) => <option key={k} value={k}>{SORT_LABEL[k]}</option>)}</select>
        <button className="btn ghost" type="submit">Apply</button>
      </form>
      <div className="tbl-wrap"><table>
        <thead><tr><th>Order</th><th>Customer</th><th>Package</th><th>Status</th><th>Updated</th><th></th></tr></thead>
        <tbody>
          {list.rows.map((o) => (
            <tr key={o.id}>
              <td><a href={`/admin/orders/${o.id}`}><strong>{publicOrderId(o.order_number)}</strong></a><br /><small className="hint">{new Date(o.created_at).toISOString().slice(0, 10)}</small></td>
              <td><strong>{o.business_name}</strong><br /><small className="hint">{o.contact_name} &middot; {o.phone}</small></td>
              <td>{PACKAGE_NAMES[o.package_tier as keyof typeof PACKAGE_NAMES] ?? `Tier ${o.package_tier}`}{o.template_key && <><br /><small className="hint">{o.template_key}</small></>}</td>
              <td><span className={chip(o.status)}>{STATUS_LABEL[o.status]}</span></td>
              <td><small className="hint">{new Date(o.updated_at).toISOString().slice(0, 16).replace("T", " ")} UTC</small></td>
              <td className="num"><a className="btn ghost" style={{ padding: "4px 12px", fontSize: ".85rem" }} href={`/admin/orders/${o.id}`}>Open</a></td>
            </tr>
          ))}
          {list.rows.length === 0 && <tr><td colSpan={6} className="hint">No orders match.</td></tr>}
        </tbody>
      </table></div>
      <p className="toolbar" style={{ alignItems: "center" }}>
        {list.page > 1 && <a className="btn ghost" href={href({ page: String(list.page - 1) })}>&larr; Previous</a>}
        <span className="hint">{list.total} order{list.total === 1 ? "" : "s"} &middot; page {list.page} of {list.pages}</span>
        {list.page < list.pages && <a className="btn ghost" href={href({ page: String(list.page + 1) })}>Next &rarr;</a>}
      </p>
    </AdminShell>
  );
}
