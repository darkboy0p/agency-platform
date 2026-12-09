import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { runtime } from "../../src/web/server";
import { isPlatformHost } from "../../src/web/adminAccess";
import { getPricingData } from "../../src/packages/pricing";
import { PricingView } from "../../src/web/PricingView";

export const dynamic = "force-dynamic";
export const metadata = { title: "Website packages and pricing" };

/** Public pricing page, shown on the platform's own address (not on a client's domain). */
export default async function PricingPage() {
  const { env, control } = runtime();
  if (!isPlatformHost(env, (await headers()).get("host") ?? "")) notFound();
  const data = await getPricingData(control);
  return (
    <div className="averix-pricing">
      <header className="av-nav"><a className="av-logo" href="/"><span className="av-mark">A</span><span>AVERIX<small>TECHNOLOGIES</small></span></a><nav><a href="/#platform">Platform</a><a href="/#how">How it works</a><a href="/pricing" aria-current="page">Pricing</a></nav><div className="av-nav-actions"><a className="av-login" href="/account/login">Sign in</a><a className="av-login" href="/merchant-login">Store login</a><a className="av-btn av-btn-small" href="/buy">Get started <span>↗</span></a></div></header>
      <main className="av-pricing-main"><div className="av-eyebrow"><i/> SIMPLE, TRANSPARENT PRICING</div><h1>Choose the plan that<br/><em>moves you forward.</em></h1><p className="av-pricing-lead">The right tools for every stage of your business. All prices in Bangladeshi taka.</p>
        <PricingView data={data} />
      </main>
      <footer className="av-footer"><a className="av-logo" href="/"><span className="av-mark">A</span><span>AVERIX<small>TECHNOLOGIES</small></span></a><span>© {new Date().getFullYear()} AVERIX TECHNOLOGIES.</span><div><a href="/">Home</a><a href="/admin/login">Admin</a></div></footer>
    </div>
  );
}
