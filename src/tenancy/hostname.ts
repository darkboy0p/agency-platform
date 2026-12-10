/** Strict ASCII hostname parser. URL schemes, paths, credentials, ports and control chars are rejected. */
export function normalizeHostname(raw: string): string | null {
  if (typeof raw !== "string" || /[\u0000-\u0020\u007f/@\\_]/.test(raw)) return null;
  let h = raw.toLowerCase();
  if (/^[a-z0-9.-]+:\d+$/.test(h)) h = h.replace(/:\d+$/, "");
  if (h.endsWith(".")) h = h.slice(0, -1);
  if (h.length < 3 || h.length > 253 || h.includes(":")) return null;
  // Accept a syntactically valid IPv4 address for single-server/platform access.
  // Validate it before DNS-label/TLD checks because IPv4 octets are numeric.
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (ipv4) {
    const octets = ipv4.slice(1).map(Number);
    return octets.every((part) => part >= 0 && part <= 255) ? h : null;
  }
  const parts = h.split(".");
  if (parts.length < 2) return null;
  const label = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)$/;
  if (!parts.every((p) => p.length <= 63 && label.test(p) && (!p.includes("--") || (p.startsWith("xn--") && !p.slice(4).includes("--"))))) return null;
  const tld = parts[parts.length - 1];
  if (!( /^[a-z]+$/.test(tld) || /^xn--[a-z0-9-]{2,59}$/.test(tld))) return null;
  return h;
}
