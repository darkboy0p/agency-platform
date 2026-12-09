import { cookies, headers } from "next/headers";
import { notFound } from "next/navigation";
import { runtime } from "../../../src/web/server";
import { isPlatformHost } from "../../../src/web/adminAccess";
import { getSettings } from "../../../src/packages/requests";

export const dynamic = "force-dynamic";
export const metadata = { title: "Order received", robots: { index: false, follow: false } };

export default async function Thanks() {
  const { env, control } = runtime();
  if (!isPlatformHost(env, (await headers()).get("host") ?? "")) notFound();
  let flash: { id?: string; code?: string } = {};
  try { flash = JSON.parse((await cookies()).get("order_flash")?.value ?? "{}"); } catch { /* ignore a damaged cookie */ }
  const id = typeof flash.id === "string" && /^ORD-\d{3,9}$/.test(flash.id) ? flash.id : null;
  const code = typeof flash.code === "string" && /^[A-Z2-9]{8}$/.test(flash.code) ? flash.code : null;
  const s = await getSettings(control);
  const wa = s.agency_whatsapp;
  const text = encodeURIComponent(`Hello, I just sent an order request${id ? ` (${id})` : ""}.`);
  return (
    <div className="buy"><div className="wrap" style={{ padding: "48px 20px", maxWidth: 680 }}>
      <h1>Thank you! We received your request.</h1>
      {id && code ? (
        <div className="buy-ref" style={{ display: "block", padding: "16px 20px" }}>
          <div>Your order ID: <strong>{id}</strong></div>
          <div>Your tracking code: <strong style={{ letterSpacing: 3, fontSize: "1.4rem" }}>{code}</strong></div>
          <small>Write these down or take a screenshot. For your safety the code is shown only once. You need both to check your order at <a href="/track">/track</a>.</small>
        </div>
      ) : <p>If you just ordered and do not see your order ID, please contact us and we will help you.</p>}
      <p>We will contact you to confirm your requirements and payment. Nothing is built or charged before we talk to you.</p>
      <ol className="buy-next"><li>We read your request and contact you.</li><li>We agree on the details and payment{s.agency_payment_note ? <>: <strong>{s.agency_payment_note}</strong></> : ""}.</li><li>We build your store and set up your address.</li><li>You receive your dashboard login and manage your store yourself.</li></ol>
      {s.agency_note && <p className="buy-hint">{s.agency_note}</p>}
      <p><a className="btn" href="/track">Track my order</a> {wa && <a className="btn ghost" href={`https://wa.me/${wa}?text=${text}`} target="_blank" rel="noopener noreferrer">Message us on WhatsApp</a>}</p>
    </div></div>
  );
}
