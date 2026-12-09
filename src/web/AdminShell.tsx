import type { ReactNode } from "react";
import { runtime } from "./server";
import { getCurrentAdmin, adminPermissionSet } from "./adminSession";
import { logoutAction } from "../../app/admin/actions";
import { SideNav, type SideGroup } from "./SideNav";
import { ThemeToggle, THEME_INIT } from "./ThemeToggle";
import { countNewPurchases } from "../orders/service";
import { orIfMissingSchema } from "../shop/safe";

/** Common frame for every admin page: navigation, who is signed in, and the number of open client requests. */
export async function AdminShell({ children, bare = false, narrow = false }: { children: ReactNode; bare?: boolean; narrow?: boolean }) {
  let email: string | undefined, open = 0, newOrders = 0;
  let permissions = new Set<string>();
  if (!bare) {
    const admin = await getCurrentAdmin(); email = admin?.email;
    if (admin) permissions = await adminPermissionSet(admin);
    if (permissions.has("requests.view")) open = Number((await runtime().control.query("SELECT count(*) AS n FROM client_requests WHERE status = 'open'")).rows[0].n);
    if (permissions.has("orders.view")) newOrders = await orIfMissingSchema(() => countNewPurchases(runtime().control), 0);
  }
  const links = [
    { href: "/admin", label: "Overview", match: ["/admin$", "/admin/clients"], permission: "clients.view" },
    { href: "/admin/orders", label: "Orders", permission: "orders.view", badge: newOrders },
    { href: "/admin/domains", label: "Domains", permission: "domains.view" },
    { href: "/admin/templates", label: "Storefront templates", permission: "templates.view" },
    { href: "/admin/billing", label: "Billing", permission: "billing.view" },
    { href: "/admin/subscriptions", label: "Subscriptions", permission: "subscriptions.view" },
    { href: "/admin/storage", label: "Image storage", permission: "storage.view" },
    { href: "/admin/email", label: "Email operations", permission: "email.view" },
    { href: "/admin/packages", label: "Plans and pricing", permission: "packages.view" },
    { href: "/admin/requests", label: "Client requests", permission: "requests.view", badge: open },
    { href: "/admin/administrators", label: "Administrators", permission: "admins.view" },
    { href: "/admin/audit", label: "Audit log", permission: "audit.view" },
  ];
  const groups: SideGroup[] = [
    { title: "Platform", items: links.filter((l) => ["clients.view", "orders.view", "domains.view", "templates.view"].includes(l.permission) && permissions.has(l.permission)).map(({ permission: _p, ...l }) => l) },
    { title: "Commerce", items: links.filter((l) => ["billing.view", "subscriptions.view", "packages.view", "requests.view"].includes(l.permission) && permissions.has(l.permission)).map(({ permission: _p, ...l }) => l) },
    { title: "Operations", items: links.filter((l) => ["storage.view", "email.view", "admins.view", "audit.view"].includes(l.permission) && permissions.has(l.permission)).map(({ permission: _p, ...l }) => l) },
  ].filter((g) => g.items.length > 0);
  return (
    <div className="dash">
      <script dangerouslySetInnerHTML={{ __html: THEME_INIT }} />
      <header className="dash-top">
        <div className="inner wide-inner">
          <span className="dash-brand">AVERIX control center<small>Platform administration</small></span>
          {!bare && <span className="dash-user"><ThemeToggle /><a href="/" target="_blank" rel="noopener">View platform</a><span>{email}</span><form action={logoutAction}><button type="submit">Log out</button></form></span>}
        </div>
      </header>
      {bare ? <main className="dash-main" style={narrow ? { maxWidth: 480 } : undefined}>{children}</main> : <div className="dash-layout"><SideNav groups={groups} /><main className="dash-main" style={narrow ? { maxWidth: 480 } : undefined}>{children}</main></div>}
    </div>
  );
}
