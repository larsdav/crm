import { isSafeOutboundUrl } from "./net";
import { randomToken } from "./util";

/** Valid 43-byte 1x1 transparent GIF for optional email open tracking. */
export const TRANSPARENT_GIF_BYTES = new Uint8Array([
  0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00, 0x00, 0x00, 0x00,
  0xff, 0xff, 0xff, 0x21, 0xf9, 0x04, 0x01, 0x00, 0x00, 0x00, 0x00, 0x2c, 0x00, 0x00, 0x00, 0x00,
  0x01, 0x00, 0x01, 0x00, 0x00, 0x02, 0x02, 0x44, 0x01, 0x00, 0x3b,
]);

const URL_RE = /https?:\/\/[^\s<>"')\]}]+/gi;

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export interface PreparedEmailTracking {
  openToken: string;
  links: { token: string; targetUrl: string }[];
  html: string;
}

/**
 * Prepare HTML email with optional open pixel and/or safe click-tracking redirects.
 * Only public http(s) URLs validated by `isSafeOutboundUrl` are rewritten.
 */
export function prepareTrackedEmail(
  appUrl: string,
  wid: string,
  textBody: string,
  opts: { trackOpens: boolean; trackClicks: boolean },
): PreparedEmailTracking {
  const openToken = randomToken(20);
  const links: { token: string; targetUrl: string }[] = [];
  const urlToTracked = new Map<string, string>();
  const base = appUrl.replace(/\/$/, "");

  const parts: string[] = [];
  let lastIndex = 0;
  for (const m of textBody.matchAll(URL_RE)) {
    const start = m.index ?? 0;
    const rawUrl = m[0];
    // Strip trailing sentence punctuation like "." or "," not part of URLs.
    const cleanUrl = rawUrl.replace(/[.,;:!?]+$/, "");
    const trailing = rawUrl.slice(cleanUrl.length);
    parts.push(escapeHtml(textBody.slice(lastIndex, start)));

    if (opts.trackClicks && isSafeOutboundUrl(cleanUrl)) {
      let trackedHref = urlToTracked.get(cleanUrl);
      if (!trackedHref) {
        const tok = randomToken(20);
        links.push({ token: tok, targetUrl: cleanUrl });
        trackedHref = `${base}/api/public/t/c/${wid}/${tok}`;
        urlToTracked.set(cleanUrl, trackedHref);
      }
      parts.push(`<a href="${escapeHtml(trackedHref)}" rel="noopener noreferrer">${escapeHtml(cleanUrl)}</a>${escapeHtml(trailing)}`);
    } else if (/^https?:\/\//i.test(cleanUrl)) {
      parts.push(`<a href="${escapeHtml(cleanUrl)}" rel="noopener noreferrer">${escapeHtml(cleanUrl)}</a>${escapeHtml(trailing)}`);
    } else {
      parts.push(escapeHtml(rawUrl));
    }
    lastIndex = start + rawUrl.length;
  }
  parts.push(escapeHtml(textBody.slice(lastIndex)));

  const htmlBody = parts.join("").replace(/\r?\n/g, "<br>");
  const pixel = opts.trackOpens
    ? `<img src="${escapeHtml(`${base}/api/public/t/o/${wid}/${openToken}`)}" width="1" height="1" alt="" style="display:block;width:1px;height:1px;border:0;opacity:0;" />`
    : "";

  const html = `<!doctype html><html><body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;font-size:14px;line-height:1.6;color:#111827;"><div>${htmlBody}</div>${pixel}</body></html>`;
  return { openToken, links, html };
}
