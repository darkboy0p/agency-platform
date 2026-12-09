import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { runtime } from "../../../../src/web/server";
import { isPlatformHost } from "../../../../src/web/adminAccess";
import { customerResetTokenValid } from "../../../../src/email/passwordReset";
import { resetCustomerPasswordAction } from "../../actions";

export const dynamic = "force-dynamic";

export default async function ResetCustomerPassword({
  params,
  searchParams,
}: {
  params: Promise<{ token: string }>;
  searchParams: Promise<{ error?: string }>;
}) {
  const { env, control } = runtime();
  if (!isPlatformHost(env, (await headers()).get("host") ?? "")) notFound();
  const { token } = await params;
  const { error } = await searchParams;
  if (!(await customerResetTokenValid(control, token))) redirect("/account/forgot-password?invalid=1");
  return (
    <section className="av-auth-card">
      <p className="av-auth-kicker">ACCOUNT RECOVERY</p>
      <h1>Choose a new password</h1>
      <p>Use at least 12 characters. Your other signed-in sessions will be ended after the password changes.</p>
      {error === "mismatch" && <p className="av-auth-error" role="alert">The passwords do not match.</p>}
      {error === "weak" && <p className="av-auth-error" role="alert">Choose a stronger password with at least 12 characters. Avoid using your email name.</p>}
      <form action={resetCustomerPasswordAction}>
        <input type="hidden" name="token" value={token} />
        <label>New password<input name="password" type="password" required minLength={12} maxLength={128} autoComplete="new-password" /></label>
        <label>Confirm new password<input name="again" type="password" required minLength={12} maxLength={128} autoComplete="new-password" /></label>
        <button className="av-btn" type="submit">Save new password</button>
      </form>
    </section>
  );
}
