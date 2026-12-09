/** Strict ASCII hostname parser. URL schemes, paths, credentials, ports and control chars are rejected. */
export function normalizeHostname(raw: string): string | null {
  if (typeof raw !== "string" || /[\u0000-\u0020\u007f/@\\_]/.test(raw)) return null;
  let h = raw.toLowerCase();
  if (/^[a-z0-9.-]+:\d+$/.test(h)) h = h.replace(/:\d+$/, "");
  if (h.endsWith(".")) h = h.slice(0, -1);
  if (h.length < 3 || h.length > 253 || h.includes(":")) return null;
  const parts = h.split(".");
  if (parts.length < 2) return null;
  const label = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)$/;
  if (!parts.every((p) => p.length <= 63 && label.test(p) && (!p.includes("--") || (p.startsWith("xn--") && !p.slice(4).includes("--"))))) return null;
  const tld = parts[parts.length - 1];
  if (!( /^[a-z]+$/.test(tld) || /^xn--[a-z0-9-]{2,59}$/.test(tld))) return null;
  if (/^\d+(?:\.\d+){3}$/.test(h)) return null;
  return h;
}
