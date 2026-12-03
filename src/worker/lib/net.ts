import { sameSitePath } from "../../shared/links";
/**
 * SSRF guard for user-supplied outbound URLs (webhooks). Workers can't reach
 * private networks, but we still refuse anything that isn't a public HTTPS
 * hostname so a webhook can't be pointed at internal or metadata addresses.
 */
export function isSafeOutboundUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username || url.password) return false;
  if (url.port && !["443", "8443"].includes(url.port)) return false;
  const host = url.hostname.toLowerCase().replace(/\.+$/, "");
  if (!host || host.startsWith(".") || host.includes("..")) return false;
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return false;
  // Reject every IP literal: v6 (bracketed) and v4. Webhooks must use DNS names.
  if (host.startsWith("[") || /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || /^\d+$/.test(host) || /^0x/i.test(host)) return false;
  return host.includes(".");
}

/**
 * A same-site path to send the browser to after sign-in, or null. Browsers
 * read "/\\host" and "//host" as another site, so both are refused, as is
 * anything that doesn't resolve back onto our own origin.
 */
export function safeNextPath(next: string | undefined | null, origin: string): string | null {
  return sameSitePath(next, origin);
}

/** Stripe-style signature: HMAC-SHA256 over "<timestamp>.<body>". */
export async function signPayload(secret: string, timestamp: number, body: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${timestamp}.${body}`));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * A Content-Disposition header for a download. Non-ASCII names (accents, CJK) go in `filename*`
 * (RFC 6266/5987) so browsers keep them; the plain `filename` is an ASCII stand-in for old clients.
 */
export function contentDisposition(kind: "attachment" | "inline", filename: string): string {
  const name = filename.replace(/[\u0000-\u001f\u007f"\\/]/g, "_").slice(0, 200) || "download";
  const ascii = name.replace(/[^\x20-\x7e]/g, "_");
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}
