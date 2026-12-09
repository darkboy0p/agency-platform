import type { EmailAddress, Brand } from "./types";
import type { EmailConfig } from "./config";

/** A display name can never carry header-breaking or look-alike characters. */
export function cleanDisplayName(raw: string, max = 60): string {
  return String(raw ?? "").replace(/[\u0000-\u001f\u007f<>"\\;,@]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}
export const EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
export const isValidEmail = (v: unknown): v is string => typeof v === "string" && v.length <= 254 && !/[\r\n]/.test(v) && EMAIL_RE.test(v);

/**
 * The sender address is ALWAYS the one verified AVERIX TECHNOLOGIES address from configuration. Nothing a merchant or customer types can change
 * it. A store only influences the display name ("<Store> via AVERIX TECHNOLOGIES") and the optional reply-to, which must be a plain valid address.
 */
export function senderFor(cfg: EmailConfig, brand: Brand, storeName?: string, replyTo?: string | null): { from: EmailAddress; replyTo?: string } {
  if (!cfg.fromAddress) throw new Error("EMAIL_FROM_ADDRESS is not configured");
  if (brand === "platform") return { from: { name: cfg.fromName, address: cfg.fromAddress }, replyTo: cfg.supportAddress };
  const store = cleanDisplayName(storeName ?? "", 40);
  return { from: { name: store ? `${store} via ${cfg.fromName}` : cfg.fromName, address: cfg.fromAddress }, replyTo: isValidEmail(replyTo) ? replyTo : undefined };
}

export function maskEmail(e: string | null | undefined): string {
  if (!e) return "";
  const [local = "", domain = ""] = e.split("@");
  const [host = "", ...rest] = domain.split(".");
  return `${local.slice(0, 1)}***@${host.slice(0, 1)}***${rest.length ? "." + rest.join(".") : ""}`;
}
