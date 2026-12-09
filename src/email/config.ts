import type { Locale } from "./types";

/**
 * Process-wide email settings. Next.js may evaluate this module in more than one
 * server bundle, so module-local state is not reliable: each bundle could retain
 * the default disabled configuration even after the runtime configured Resend.
 * Keep the single configuration on globalThis so all server bundles in this
 * process observe the same settings. Off by default, so tests and development
 * never send anything unless explicitly configured.
 */
export interface EmailConfig { enabled: boolean; fromAddress?: string; fromName: string; supportAddress?: string; defaultLocale: Locale; maxAttempts: number; publicBaseUrl?: string }

type EmailConfigGlobal = typeof globalThis & { __averixEmailConfig?: EmailConfig };
const g = globalThis as EmailConfigGlobal;
const defaults: EmailConfig = { enabled: false, fromName: "AVERIX TECHNOLOGIES", defaultLocale: "en", maxAttempts: 6 };

function current(): EmailConfig {
  if (!g.__averixEmailConfig) g.__averixEmailConfig = { ...defaults };
  return g.__averixEmailConfig;
}

export const configureEmail = (c: Partial<EmailConfig>): void => {
  g.__averixEmailConfig = { ...current(), ...c };
};
export const emailConfig = (): EmailConfig => current();
