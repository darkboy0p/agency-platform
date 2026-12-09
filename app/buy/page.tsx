import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { runtime } from "../../src/web/server";
import { isPlatformHost } from "../../src/web/adminAccess";
import { getPricingData } from "../../src/packages/pricing";
import { formatTaka } from "../../src/billing/values";
import { BuyForm, type BuyPackage } from "../../src/web/BuyForm";
import { TEMPLATES } from "../../src/config/templates";
import { FEATURE_WISHES } from "../../src/orders/statuses";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { CUSTOMER_COOKIE, getCustomerSession } from "../../src/auth/customerAccounts";

export const dynamic = "force-dynamic";
export const metadata = { title: "Buy a website" };

/** Public order page, on the platform's own address only. */
export default async function BuyPage({ searchParams }: { searchParams: Promise<{ package?: string }> }) {
  const { env, control } = runtime();
  if (!isPlatformHost(env, (await headers()).get("host") ?? "")) notFound();
  const { package: pk } = await searchParams;
  const customer = await getCustomerSession(control, (await cookies()).get(CUSTOMER_COOKIE)?.value);
  const next = `/buy${pk ? `?package=${encodeURIComponent(pk)}` : ""}`;
  if (!customer) redirect(`/account/login?next=${encodeURIComponent(next)}`);
  if (!customer.emailVerifiedAt) redirect(`/account/verify-pending?next=${encodeURIComponent(next)}`);
  const data = await getPricingData(control);
  const packages: BuyPackage[] = data.packages.map((p) => ({ tier: p.tier, name: p.name, description: p.description, setup: p.setup > 0 ? formatTaka(p.setup) : "", monthly: formatTaka(p.monthly), points: p.summary }));
  const wanted = Number(pk);
  const initial = packages.some((p) => p.tier === wanted) ? wanted : (packages[0]?.tier ?? 1);
  return (
    <div className="buy averix-buy">
      <header className="av-nav"><a className="av-logo" href="/"><span className="av-mark">A</span><span>AVERIX<small>TECHNOLOGIES</small></span></a><nav><a href="/#platform">Platform</a><a href="/#how">How it works</a><a href="/pricing">Pricing</a></nav><div className="av-nav-actions"><a className="av-login" href="/account">My account</a><a className="av-login" href="/merchant-login">Store login</a></div></header>
      <div className="wrap av-buy-main" style={{ padding: "36px 20px 60px" }}>
        <p><a href="/pricing">&larr; All packages</a></p>
        <h1>Let&apos;s get your business online.</h1>
        <p className="buy-lead">{data.settings.agency_name ? `${data.settings.agency_name} builds, hosts and looks after your website. ` : ""}Tell us about your business and we will contact you.</p>
        <ol className="buy-steps"><li><b>1</b> Send this form</li><li><b>2</b> We contact you and confirm</li><li><b>3</b> You pay, we build your site</li><li><b>4</b> You get your own dashboard</li></ol>
        <BuyForm packages={packages} initialTier={initial} customerName={customer.fullName} customerEmail={customer.email} templates={Object.entries(TEMPLATES).filter(([, t]) => t.built).map(([key, t]) => ({ key, label: t.label }))} features={Object.entries(FEATURE_WISHES).map(([key, label]) => ({ key, label }))} />
      </div>
    </div>
  );
}
