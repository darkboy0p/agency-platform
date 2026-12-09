import { requireStaff } from "../../../src/web/storeSession";
import { StoreShell } from "../../../src/web/StoreShell";
import { Msg } from "../../../src/web/dashboard/bits";
import { getNotificationSettings, storeOwnerEmail } from "../../../src/email/orderMail";
import { saveNotificationSettingsAction } from "../notification-actions";

export const dynamic = "force-dynamic";
export default async function NotificationsPage({ searchParams }: { searchParams: Promise<{ error?: string; notice?: string }> }) {
  const { pool, staff, businessName } = await requireStaff();
  const { error, notice } = await searchParams;
  const s = await getNotificationSettings(pool);
  const owner = await storeOwnerEmail(pool);
  return (
    <StoreShell businessName={businessName} email={staff.email}>
      <h1>Email notifications</h1>
      <p className="lead">Choose which emails your store sends. Order confirmations to customers who give an email address, and security emails about your account (such as password reset), are always sent and cannot be switched off.</p>
      <Msg error={error === "invalid_email" ? "That email address is not valid." : error === "invalid_phone" ? "That phone number is not valid." : error} notice={notice} />
      <form action={saveNotificationSettingsAction} className="card" data-testid="notification-settings-form">
        <p><label><input type="checkbox" name="newOrderEmail" data-testid="new-order-email" defaultChecked={s.newOrderEmail} /> Email me when a new order arrives</label></p>
        <p><label>Send new-order emails to<span className="hint">Leave blank to use your login email ({owner ?? "none"}).</span><input name="notifyAddress" type="email" maxLength={254} defaultValue={s.notifyAddress ?? ""} /></label></p>
        <p><label><input type="checkbox" name="statusEmails" defaultChecked={s.statusEmails} /> Email customers when their order is confirmed, shipped, delivered or cancelled</label></p>
        <p><label><input type="checkbox" name="shipmentEmails" defaultChecked={s.shipmentEmails} /> Email customers when a courier parcel with a tracking code is created</label></p>
        <p><label>Customers&apos; replies go to<span className="hint">Optional. Shown to customers as the way to reach you. Emails are always sent from AVERIX TECHNOLOGIES&apos;s verified address.</span><input name="replyToAddress" type="email" maxLength={254} defaultValue={s.replyToAddress ?? ""} /></label></p>
        <p><label>Phone number shown in customer emails<input name="contactPhone" maxLength={30} defaultValue={s.contactPhone ?? ""} /></label></p>
        <p><label>Language of customer emails<select name="language" defaultValue={s.language}><option value="en">English</option><option value="bn">বাংলা (Bangla)</option></select></label></p>
        <button className="btn" type="submit" style={{ border: 0, cursor: "pointer" }}>Save</button>
      </form>
    </StoreShell>
  );
}
