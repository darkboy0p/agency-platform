import { headers } from "next/headers"; import { notFound } from "next/navigation"; import { runtime } from "../../../src/web/server"; import { isPlatformHost } from "../../../src/web/adminAccess"; import { resendVerificationByEmailAction } from "../actions";
export const dynamic="force-dynamic";
export default async function VerifyPending({searchParams}:{searchParams:Promise<{sent?:string;error?:string;next?:string;delivery?:string}>}) { const {env}=runtime(); if(!isPlatformHost(env,(await headers()).get("host")??"")) notFound(); const q=await searchParams;
  const delivery = q.delivery ?? "";
  const deliveryMessage = delivery === "delivered"
    ? "Resend confirmed delivery. Check your inbox and spam folder for the verification link."
    : delivery === "accepted"
      ? "Resend accepted the verification email. Check your inbox and spam folder. Delivery confirmation may take a little longer."
      : delivery === "queued" || delivery === "sending"
        ? "Your verification email is queued but has not yet been accepted by Resend. Please wait a moment and check again."
        : delivery === "failed_permanent" || delivery === "skipped" || delivery === "bounced" || delivery === "complained"
          ? "The verification email could not be delivered. Check the email configuration or try requesting another link."
          : "If the account needs verification, a new email has been queued.";
  return <section className="av-auth-card"><p className="av-auth-kicker">ONE LAST STEP</p><h1>Verify your email</h1><p>Open the verification link to activate your AVERIX account. You cannot order or create websites until verification is complete.</p>{q.sent&&<p className={["failed_permanent", "skipped", "bounced", "complained"].includes(delivery) ? "av-auth-error" : "av-auth-success"} role="status">{deliveryMessage}</p>}{q.error&&<p className="av-auth-error">Please wait before requesting another verification email.</p>}<form action={resendVerificationByEmailAction}><input type="hidden" name="next" value={q.next??"/account"}/><label>Email address<input name="email" type="email" required maxLength={254}/></label><button className="av-btn" type="submit">Resend verification email</button></form><p className="av-auth-foot"><a href="/account/login">Back to sign in</a></p></section>; }
