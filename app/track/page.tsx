import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { runtime } from "../../src/web/server";
import { isPlatformHost } from "../../src/web/adminAccess";
import { TrackForm } from "../../src/web/TrackForm";

export const dynamic = "force-dynamic";
export const metadata = { title: "Track your order", robots: { index: false, follow: false } };

export default async function TrackPage() {
  if (!isPlatformHost(runtime().env, (await headers()).get("host") ?? "")) notFound();
  return (
    <div className="buy"><div className="wrap" style={{ padding: "36px 20px 60px", maxWidth: 560 }}>
      <p><a href="/">&larr; Home</a></p>
      <h1>Track your order</h1>
      <p className="buy-lead">Enter the order ID and the tracking code you were given when you ordered. If you lost the code, contact us and we will give you a new one.</p>
      <TrackForm />
    </div></div>
  );
}
