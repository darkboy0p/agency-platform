import { redirect } from "next/navigation";
import { AdminShell } from "../../../src/web/AdminShell";
import { assertAdminHost, getCurrentAdmin } from "../../../src/web/adminSession";
import { adminForgotPasswordAction } from "../reset-actions";

export const dynamic = "force-dynamic";
export default async function AdminForgot({ searchParams }: { searchParams: Promise<{ sent?: string; invalid?: string }> }) {
  await assertAdminHost();
  if (await getCurrentAdmin()) redirect("/admin");
  const { sent, invalid } = await searchParams;
  return (
    <AdminShell bare narrow>
      <h1>Forgot your password?</h1>
      {sent && <p className="notice ok" data-testid="reset-requested">If that email address has an account, we have sent a link to choose a new password. It works once and expires in 30 minutes.</p>}
      {invalid && <p className="warn">That link is not valid any more. Ask for a new one below.</p>}
      <form action={adminForgotPasswordAction} className="card" data-testid="forgot-password-form">
        <p><label>Your login email<br /><input name="email" type="email" required autoComplete="username" maxLength={254} style={{ width: "100%", padding: 8 }} /></label></p>
        <button className="btn" type="submit" style={{ border: 0, cursor: "pointer" }}>Send me a link</button>
      </form>
      <p><a href="/admin/login">Back to log in</a></p>
    </AdminShell>
  );
}
