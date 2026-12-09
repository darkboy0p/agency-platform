import { headers } from "next/headers";
import { runtime } from "../src/web/server";
import { isPlatformHost } from "../src/web/adminAccess";
import { renderClientSite, siteMetadata } from "../src/web/renderSite";

export const dynamic = "force-dynamic"; // depends on the visitor's host: never statically cached

export async function generateMetadata() {
  const host = (await headers()).get("host") ?? "";
  if (isPlatformHost(runtime().env, host)) return { title: "AVERIX TECHNOLOGIES — Your business, online" };
  return siteMetadata(host, "home");
}

export default async function Home({ searchParams }: { searchParams: Promise<{ sent?: string; ie?: string }> }) {
  const host = (await headers()).get("host") ?? "";
  if (isPlatformHost(runtime().env, host)) {
    const { env, control } = runtime();
    const port = host.includes(":") ? ":" + host.split(":")[1] : "";
    const sites = env.APP_ENV === "development"
      ? (await control.query(
          `SELECT t.business_name, d.hostname FROM domains d JOIN tenants t ON t.id = d.tenant_id
            WHERE d.status = 'verified' AND t.status = 'active' ORDER BY t.business_name LIMIT 30`)).rows
      : [];
    return (
      <div className="averix-site">
        <header className="av-nav"><a className="av-logo" href="/"><span className="av-mark">A</span><span>AVERIX<small>TECHNOLOGIES</small></span></a><nav><a href="#platform">Platform</a><a href="#how">How it works</a><a href="/pricing">Pricing</a></nav><div className="av-nav-actions"><a className="av-login" href="/account/login">Sign in</a><a className="av-login" href="/merchant-login">Store login</a><a className="av-btn av-btn-small" href="/buy">Start your store <span>↗</span></a></div></header>
        <main>
          <section className="av-hero"><div className="av-hero-copy"><div className="av-eyebrow"><i/> THE COMMERCE PLATFORM FOR BANGLADESH</div><h1>Your business deserves<br/><em>a bigger</em> digital future.</h1><p>Launch your online store, manage products and orders, and grow your business — all from one simple platform built for Bangladesh.</p><div className="av-hero-actions"><a className="av-btn" href="/buy">Build my online store <span>↗</span></a><a className="av-text-link" href="/pricing">Explore plans <span>→</span></a></div><div className="av-proof"><div className="av-avatars"><b>SM</b><b>BD</b><b>৳</b></div><span><strong>Built for ambitious businesses</strong><small>Simple tools. Real control. Room to grow.</small></span></div></div><div className="av-hero-visual"><div className="av-orbit av-orbit-one"/><div className="av-orbit av-orbit-two"/><div className="av-dashboard-preview"><div className="av-preview-top"><span className="av-preview-brand"><i/> averix<span>.</span></span><span className="av-preview-user">Your store overview　●</span></div><div className="av-preview-body"><aside><b>▦</b><b>▤</b><b>▧</b><b>◷</b><b>⚙</b></aside><div className="av-preview-content"><small>MONDAY, 09:41 AM</small><h3>Good morning, merchant 👋</h3><p>Here&apos;s what&apos;s happening with your store.</p><div className="av-stat-grid"><div><small>Total sales</small><strong>৳48,590</strong><i>↗ 12.8%</i></div><div><small>Orders</small><strong>128</strong><i>↗ 8.2%</i></div><div><small>Visitors</small><strong>2,840</strong><i>↗ 18.4%</i></div></div><div className="av-chart"><div><b>Sales overview</b><small>Last 7 days</small></div><div className="av-chart-bars"><i/><i/><i/><i/><i/><i/><i/></div></div><div className="av-preview-bottom"><span>Recent orders</span><span>View all →</span></div></div></div></div><div className="av-float-card"><span>●</span><div><b>New order received</b><small>Order #AVX-1048 · ৳2,450</small></div></div><div className="av-float-tag">MADE FOR GROWTH <b>✳</b></div></div></section>
          <section className="av-trust"><span>ONE PLATFORM FOR YOUR BUSINESS</span><div><b>Storefront</b><b>Products</b><b>Orders</b><b>Customers</b><b>Growth tools</b></div></section>
          <section className="av-section" id="platform"><div className="av-section-heading"><div><div className="av-eyebrow">YOUR BUSINESS, IN ONE PLACE</div><h2>Everything you need.<br/><em>Nothing in your way.</em></h2></div><p>Stop juggling messages, spreadsheets and disconnected tools. Run your online business from one clear workspace.</p></div><div className="av-feature-grid"><article className="av-feature av-feature-dark"><span className="av-feature-icon">▣</span><h3>Your own online store</h3><p>A professional storefront that works beautifully on mobile, with your brand and your products front and center.</p><a href="/pricing">Explore storefronts ↗</a><div className="av-mini-store"><div/><div/><div/></div></article><article className="av-feature"><span className="av-feature-icon">▤</span><h3>Orders without chaos</h3><p>See every order, update its status and keep fulfilment moving from a single dashboard.</p><a href="/pricing">Explore order tools ↗</a><div className="av-order-lines"><i/><i/><i/></div></article><article className="av-feature"><span className="av-feature-icon">⌁</span><h3>Know your numbers</h3><p>Understand sales and store activity with reports that make the next step clearer.</p><a href="/pricing">Explore reports ↗</a><div className="av-sparkline">╱╲___╱╲__╱╱</div></article></div></section>
          <section className="av-how" id="how"><div className="av-how-inner"><div><div className="av-eyebrow">A BETTER WAY TO SELL ONLINE</div><h2>From idea to<br/><em>open for business.</em></h2><p>Get the essentials in place, then manage your store yourself. No complicated setup or technical background required.</p><a className="av-btn" href="/buy">Get started <span>↗</span></a></div><div className="av-steps"><article><b>01</b><div><h3>Choose your plan</h3><p>Pick the package that fits your business today.</p></div></article><article><b>02</b><div><h3>Set up your storefront</h3><p>Add your brand, products and business details.</p></div></article><article><b>03</b><div><h3>Manage and grow</h3><p>Handle orders, customers and store updates in your dashboard.</p></div></article></div></div></section>
          <section className="av-cta"><div><div className="av-eyebrow">YOUR NEXT CHAPTER STARTS HERE</div><h2>Ready to take your business online?</h2><p>Start with the right tools and build something that lasts.</p></div><a className="av-btn av-btn-light" href="/buy">Create your store <span>↗</span></a></section>
        </main><footer className="av-footer"><a className="av-logo" href="/"><span className="av-mark">A</span><span>AVERIX<small>TECHNOLOGIES</small></span></a><span>© {new Date().getFullYear()} AVERIX TECHNOLOGIES. Built for businesses in Bangladesh.</span><div><a href="/pricing">Pricing</a><a href="/admin/login">Admin</a></div></footer>
        {sites.length > 0 && <div className="av-dev-sites"><b>Development preview</b>{sites.map((s) => <span key={s.hostname}>{s.business_name}: <a href={`http://${s.hostname}${port}/`}>website</a> · <a href={`http://${s.hostname}${port}/dashboard`}>dashboard</a></span>)}</div>}
      </div>
    );
  }
  return renderClientSite(host, "home", await searchParams);
}
