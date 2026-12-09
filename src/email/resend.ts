import type { EmailMessage, EmailProvider, SendOutcome } from "./types";

export type FetchFn = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{ status: number; headers: { get(name: string): string | null }; text(): Promise<string> }>;

export interface ResendConfig { apiKey: string; baseUrl?: string; timeoutMs?: number; fetch?: FetchFn }

/** Removes the API key and anything that looks like a credential before text is stored or shown. */
export function scrubSecrets(text: string, secrets: string[]): string {
  let t = text;
  for (const s of secrets) if (s) t = t.split(s).join("[redacted]");
  return t.replace(/\bre_[A-Za-z0-9_]{10,}\b/g, "[redacted]").replace(/Bearer\s+\S+/gi, "Bearer [redacted]").replace(/whsec_\S+/g, "[redacted]").slice(0, 240);
}
const safeHeader = (v: string) => v.replace(/[\r\n]+/g, " ");
const quote = (name: string) => `"${safeHeader(name).replace(/["\\<>]/g, "").trim().slice(0, 80)}"`;

/**
 * Resend (https://resend.com) over its REST API. No SDK: a small, auditable HTTP call.
 * Mapping of results (this decides what is retried):
 *   2xx + id          accepted by Resend (NOT yet delivered)
 *   429               rate limited: retry after the time Resend asks for
 *   5xx, timeout, network error, unreadable reply   temporary: retry later with the same idempotency key (so a repeat cannot double-send)
 *   401 / 403         configuration problem (bad key, unverified domain): the queue pauses instead of burning retries
 *   400 / 422 / other 4xx   permanent: the message itself was rejected (e.g. invalid recipient)
 */
export class ResendProvider implements EmailProvider {
  readonly name = "resend";
  constructor(private readonly cfg: ResendConfig) {}

  async send(msg: EmailMessage): Promise<SendOutcome> {
    const f: FetchFn = this.cfg.fetch ?? ((url, init) => fetch(url, init) as unknown as ReturnType<FetchFn>);
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), this.cfg.timeoutMs ?? 15_000);
    const body: Record<string, unknown> = {
      from: `${quote(msg.from.name)} <${msg.from.address}>`, to: [msg.to], subject: safeHeader(msg.subject), html: msg.html, text: msg.text,
      ...(msg.replyTo ? { reply_to: msg.replyTo } : {}),
      ...(msg.tags ? { tags: Object.entries(msg.tags).map(([name, value]) => ({ name: name.replace(/[^A-Za-z0-9_-]/g, "_"), value: String(value).replace(/[^A-Za-z0-9_-]/g, "_") })) } : {}),
    };
    const scrub = (t: string) => scrubSecrets(t, [this.cfg.apiKey]);
    try {
      const res = await f(`${this.cfg.baseUrl ?? "https://api.resend.com"}/emails`, {
        method: "POST", signal: ctl.signal, body: JSON.stringify(body),
        headers: { Authorization: `Bearer ${this.cfg.apiKey}`, "Content-Type": "application/json", "Idempotency-Key": msg.idempotencyKey, "User-Agent": "averix-technologies/1" },
      });
      const raw = await res.text().catch(() => "");
      let json: { id?: unknown; message?: unknown; name?: unknown } | null = null;
      try { json = raw ? JSON.parse(raw) : null; } catch { json = null; }
      const detail = scrub(`${typeof json?.name === "string" ? json.name + ": " : ""}${typeof json?.message === "string" ? json.message : ""}`.trim());
      if (res.status >= 200 && res.status < 300) {
        if (json && typeof json.id === "string" && json.id.length >= 8 && json.id.length <= 100) return { ok: true, messageId: json.id };
        return { ok: false, kind: "temporary", reason: "provider reply was not understood", httpStatus: res.status };
      }
      if (res.status === 429) {
        const ra = Number(res.headers.get("retry-after"));
        return { ok: false, kind: "rate_limited", reason: "provider rate limit", httpStatus: 429, retryAfterMs: Number.isFinite(ra) && ra > 0 ? Math.min(ra, 3600) * 1000 : undefined };
      }
      if (res.status === 401 || res.status === 403) return { ok: false, kind: "config", reason: `provider refused our credentials or sender domain${detail ? ` (${detail})` : ""}`, httpStatus: res.status };
      if (res.status === 409 && /concurrent/i.test(detail)) return { ok: false, kind: "temporary", reason: "same message is still being processed", httpStatus: 409 };
      if (res.status >= 500 || res.status === 408) return { ok: false, kind: "temporary", reason: `provider error${detail ? ` (${detail})` : ""}`, httpStatus: res.status };
      return { ok: false, kind: "permanent", reason: `rejected${detail ? `: ${detail}` : ""}`, httpStatus: res.status };
    } catch (e) {
      const aborted = (e as { name?: string }).name === "AbortError";
      return { ok: false, kind: "temporary", reason: aborted ? "timed out waiting for the provider" : `network error: ${scrub(String((e as Error).message ?? e))}` };
    } finally { clearTimeout(timer); }
  }
}
