import { redirect } from "next/navigation";
import { AdminShell } from "../../../../src/web/AdminShell";
import { assertAdminHost } from "../../../../src/web/adminSession";
import { runtime } from "../../../../src/web/server";
import { adminResetTokenValid } from "../../../../src/email/passwordReset";
import { adminResetPasswordAction } from "../../reset-actions";

export const dynamic = "force-dynamic";
export default async function AdminReset({ params, searchParams }: { params: Promise<{ token: string }>; searchParams: Promise<{ error?: string }> }) {
  await assertAdminHost();
  const { token } = await params; const { error } = await searchParams;
  if (!(await adminResetTokenValid(runtime().control, token))) redirect("/admin/forgot-password?invalid=1");
  return (
    <AdminShell bare narrow>
      <h1>Choose a new password</h1>
      {error === "mismatch" && <p className="warn">The two passwords do not match.</p>}
      {error === "weak" && <p className="warn">That password is too weak. Use at least 12 characters that are not easy to guess.</p>}
      <form action={adminResetPasswordAction} className="card" data-testid="reset-password-form">
        <input type="hidden" name="token" value={token} />
        <p><label>New password<br /><input name="password" type="password" required autoComplete="new-password" minLength={12} maxLength={1000} style={{ width: "100%", padding: 8 }} /></label></p>
        <p><label>Type it again<br /><input name="again" type="password" required autoComplete="new-password" minLength={12} maxLength={1000} style={{ width: "100%", padding: 8 }} /></label></p>
        <button className="btn" type="submit" style={{ border: 0, cursor: "pointer" }}>Save new password</button>
      </form>
    </AdminShell>
  );
}
