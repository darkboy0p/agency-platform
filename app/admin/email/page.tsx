import { runtime } from "../../../src/web/server";
import { AdminShell } from "../../../src/web/AdminShell";
import { requirePermission } from "../../../src/web/adminSession";
import { ALL_STATUSES, listEmails, providerStatus, queueHealth } from "../../../src/email/admin";
import { retryEmailAction, processEmailQueueAction } from "../email-actions";

export const dynamic = "force-dynamic";
const MSG: Record<string, string> = { retried: "Put back in the queue.", not_retryable: "This email cannot be retried (only permanently failed, non-security emails can).", not_found: "Email not found.", email_off: "Email is switched off (EMAIL_PROVIDER=none)." };
const LABEL: Record<string, string> = { queued: "Queued", sending: "Sending", accepted: "Accepted by provider", delivered: "Delivered", bounced: "Bounced", complained: "Complained", failed_permanent: "Failed (permanent)", skipped: "Not sent" };

export default async function EmailPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  await requirePermission("email.view");
  const sp = await searchParams;
  const { control, env } = runtime();
  const [health, list] = await Promise.all([queueHealth(control), listEmails(control, { status: sp.status, category: sp.category, template: sp.template, tenant: sp.tenant, q: sp.q, page: Number(sp.page) || 1 })]);
  const prov = providerStatus(env);
  const ran = sp.ran?.split("-");
  const link = (page: number) => `/admin/email?${new URLSearchParams({ ...(sp.status ? { status: sp.status } : {}), ...(sp.category ? { category: sp.category } : {}), ...(sp.q ? { q: sp.q } : {}), ...(sp.tenant ? { tenant: sp.tenant } : {}), page: String(page) })}`;
  return (
    <AdminShell>
      <h1>Email</h1>
      {sp.ok && <p className="notice ok">{MSG[sp.ok]}</p>}
      {sp.err && <p className="notice err">{MSG[sp.err] ?? "That did not work."}</p>}
      {ran && <p className="notice ok">Queue run: {ran[0]} picked up, {ran[1]} accepted by the provider, {ran[2]} to retry, {ran[3]} failed.</p>}

      <div className="card">
        <h2>Provider</h2>
        <p>
          {prov.enabled ? <strong>On</strong> : <strong>Off</strong>} · provider: {prov.provider} · environment: {prov.environment} · sender: {prov.fromAddress ?? "(not set)"} ({prov.fromName}) ·
          {prov.provider === "smtp" ? <>SMTP server: {prov.smtpHost ?? "(not set)"}:{prov.smtpPort} · TLS: {prov.smtpSecure ? "implicit TLS" : "STARTTLS required"} · username: {prov.smtpUsernameSet ? "set" : "not set"} · password: {prov.smtpPasswordSet ? "set" : "not set"}</> : <>API key: {prov.apiKeySet ? "set" : "not set"} · webhook secret: {prov.webhookSecretSet ? "set" : "not set"}</>} · links use: {prov.baseUrl ?? "(not set)"}
        </p>
        <p style={{ color: "#5b6573" }}>Credentials are never shown. {prov.enabled ? "" : "With email off, nothing is sent and messages are recorded as \"Not sent\"."} {prov.provider === "smtp" ? "SMTP acceptance means the receiving mail server accepted the message; it does not confirm inbox delivery. SMTP bounce reports are not currently ingested." : "Delivery is confirmed only by signed reports from the provider; Accepted means the provider took the message, not that it arrived."}</p>
        {prov.fromAddress === "onboarding@resend.dev" && <p className="warn">Resend's shared test sender is restricted to testing recipients permitted by Resend (typically the email address on your Resend account). To email customers, verify a domain in Resend and use a sender address on that domain.</p>}
        {prov.provider === "smtp" && <p style={{ color: "#5b6573" }}>SMTP connections always use encryption: port 465 uses implicit TLS; other ports use STARTTLS and fail closed if the server does not offer it. Configure the sender address with your SMTP provider.</p>}
        <p style={{ color: "#5b6573" }}>New registration and resend requests trigger an immediate queue pass. If a message remains queued, inspect its Note column for the provider/configuration reason. The scheduled worker is the retry and recovery mechanism.</p>
        <form action={processEmailQueueAction}><button type="submit">Run the queue now</button></form>
      </div>

      <div className="card" data-testid="queue-health">
        <h2>Queue health</h2>
        <p>
          {ALL_STATUSES.map((s) => `${LABEL[s]}: ${health.counts[s]}`).join(" · ")}
        </p>
        <p>
          Oldest waiting: {health.oldestQueuedMinutes === null ? "none" : `${health.oldestQueuedMinutes} min`} · stuck while sending: {health.stuckSending} · failed in 24 h: {health.failed24h} · bounced in 24 h: {health.bounced24h} · complaints in 24 h: {health.complained24h} · delivery reports not matched to an email: {health.unmatchedWebhooks}
        </p>
      </div>

      <div className="card">
        <h2>Messages <small style={{ fontWeight: 400 }}>({list.total})</small></h2>
        <form method="get" style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 12 }}>
          <select name="status" defaultValue={sp.status ?? ""}><option value="">All statuses</option>{ALL_STATUSES.map((s) => <option key={s} value={s}>{LABEL[s]}</option>)}</select>
          <select name="category" defaultValue={sp.category ?? ""}><option value="">All kinds</option><option value="subscription">Subscription</option><option value="merchant">Merchant</option><option value="customer">Customer</option><option value="security">Security</option></select>
          <input name="tenant" placeholder="client slug" defaultValue={sp.tenant ?? ""} style={{ width: 130 }} />
          <input name="q" placeholder="recipient, message id or id" defaultValue={sp.q ?? ""} />
          <button type="submit">Filter</button>
        </form>
        <div style={{ overflowX: "auto" }}>
          <table data-testid="email-table">
            <thead><tr><th>Created</th><th>Kind</th><th>Template</th><th>Client</th><th>To</th><th>Status</th><th>Tries</th><th>Last try</th><th>Provider id</th><th>Note</th><th /></tr></thead>
            <tbody>
              {list.rows.map((r) => (
                <tr key={r.id}>
                  <td>{r.createdAt.slice(0, 16).replace("T", " ")}</td><td>{r.category}</td><td>{r.template}</td><td>{r.tenant ?? ""}</td><td>{r.recipient}</td>
                  <td>{LABEL[r.status] ?? r.status}</td><td>{r.attempts}/{r.maxAttempts}</td><td>{r.lastAttemptAt ? r.lastAttemptAt.slice(0, 16).replace("T", " ") : ""}</td>
                  <td><small>{r.providerMessageId ?? ""}</small></td><td><small>{r.lastError ?? r.reason ?? ""}</small></td>
                  <td>{r.canRetry && <form action={retryEmailAction} data-testid="retry-email"><input type="hidden" name="id" value={r.id} /><button type="submit">Retry</button></form>}</td>
                </tr>
              ))}
              {!list.rows.length && <tr><td colSpan={11}>No messages match.</td></tr>}
            </tbody>
          </table>
        </div>
        <p>Page {list.page} of {list.pages} {list.page > 1 && <a href={link(list.page - 1)}>Previous</a>} {list.page < list.pages && <a href={link(list.page + 1)}>Next</a>}</p>
        <p style={{ color: "#5b6573" }}>Addresses are masked and message contents are never shown here. Only permanently failed, non-security emails can be retried; bounced and complained addresses are not retried.</p>
      </div>
    </AdminShell>
  );
}
