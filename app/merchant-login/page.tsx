import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { runtime } from "../../src/web/server";
import { isPlatformHost } from "../../src/web/adminAccess";
import { routeMerchantLogin } from "./actions";

export const dynamic = "force-dynamic";
export const metadata = { title: "Merchant login | AVERIX TECHNOLOGIES" };

export default async function MerchantLoginPage({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  const { env } = runtime();
  if (!isPlatformHost(env, (await headers()).get("host") ?? "")) notFound();
  const { error } = await searchParams;
  return (
    <main className="av-auth-page">
      <a className="av-logo" href="/"><span className="av-mark">A</span><span>AVERIX<small>TECHNOLOGIES</small></span></a>
      <section className="av-auth-card">
        <span className="av-eyebrow">MERCHANT PORTAL</span>
        <h1>Sign in to your store</h1>
        <p>Enter the domain connected to your AVERIX store. We’ll securely take you to its login page.</p>
        {error === "invalid" && <p className="buy-error" role="alert">Enter a valid domain name without https:// or a page path.</p>}
        {error === "not_found" && <p className="buy-error" role="alert">We couldn’t find an active store with that verified domain.</p>}
        <form action={routeMerchantLogin}>
          <label htmlFor="shopDomain">Your store domain</label>
          <input id="shopDomain" name="shopDomain" required maxLength={253} placeholder="www.yourstore.com" autoCapitalize="none" autoCorrect="off" spellCheck={false} />
          <button className="av-btn" type="submit">Continue to store login <span>↗</span></button>
        </form>
        <p className="av-auth-foot"><a href="/">Back to AVERIX</a> · <a href="/buy">Create a store</a></p>
      </section>
    </main>
  );
}
