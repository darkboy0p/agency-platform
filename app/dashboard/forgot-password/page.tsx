import { redirect } from "next/navigation";
import { currentStaffOrNull } from "../../../src/web/storeSession";
import { StoreShell } from "../../../src/web/StoreShell";
import { storeForgotPasswordAction } from "../notification-actions";

export const dynamic = "force-dynamic";
export default async function ForgotPassword({ searchParams }: { searchParams: Promise<{ sent?: string; invalid?: string }> }) {
  const { ctx, staff } = await currentStaffOrNull();
  if (staff) redirect("/dashboard");
  const { sent, invalid } = await searchParams;
  return (
    <StoreShell businessName={ctx.businessName}>
      <div style={{ maxWidth: 420 }}>
        <h1>Forgot your password?</h1>
        {sent && <p className="notice ok" data-testid="reset-requested">If that email address has an account, we have sent a link to choose a new password. It works once and expires in 30 minutes.</p>}
        {invalid && <p className="warn">That link is not valid any more. Ask for a new one below.</p>}
        <form action={storeForgotPasswordAction} className="card" data-testid="forgot-password-form">
          <p><label>Your login email<br /><input name="email" type="email" required autoComplete="username" maxLength={254} style={{ width: "100%", padding: 8 }} /></label></p>
          <button className="btn" type="submit" style={{ border: 0, cursor: "pointer" }}>Send me a link</button>
        </form>
        <p><a href="/dashboard/login">Back to log in</a></p>
      </div>
    </StoreShell>
  );
}
