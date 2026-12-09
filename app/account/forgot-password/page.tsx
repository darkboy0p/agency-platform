import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { runtime } from "../../../src/web/server";
import { isPlatformHost } from "../../../src/web/adminAccess";
import { forgotCustomerPasswordAction } from "../actions";

export const dynamic = "force-dynamic";

export default async function ForgotCustomerPassword({ searchParams }: { searchParams: Promise<{ sent?: string; invalid?: string }> }) {
  const { env } = runtime();
  if (!isPlatformHost(env, (await headers()).get("host") ?? "")) notFound();
  const { sent, invalid } = await searchParams;
  return (
    <section className="av-auth-card">
      <p className="av-auth-kicker">ACCOUNT RECOVERY</p>
      <h1>Reset your password</h1>
      <p>Enter the email address linked to your AVERIX account. If an active account matches, we will send a one-time reset link.</p>
      {sent && <p className="av-auth-success" role="status">If that email address has an account, a reset link has been queued. Check your inbox and spam folder.</p>}
      {invalid && <p className="av-auth-error" role="alert">That reset link is invalid or expired. Request a new one.</p>}
      <form action={forgotCustomerPasswordAction}>
        <label>Email address<input name="email" type="email" required maxLength={254} autoComplete="email" /></label>
        <button className="av-btn" type="submit">Send reset link</button>
      </form>
      <p className="av-auth-foot"><a href="/account/login">Back to sign in</a></p>
    </section>
  );
}
