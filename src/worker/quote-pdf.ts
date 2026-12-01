/**
 * Quote documents: one HTML template, printed to PDF by Browser Run.
 *
 * Every value from the database is HTML-escaped. The page is rendered with
 * JavaScript off and all network requests blocked, so nothing in a quote can
 * load or run anything. PDFs are cached in R2 per quote version.
 */
import { formatPct, formatQty, type QuoteSettings } from "../shared/quotes";
import { openBrowser, type BrowserLauncher } from "./enrich";
import { escapeHtml, sha256 } from "./lib/util";

type Values = Record<string, unknown>;
export type PdfRenderer = (env: Env, html: string, paper: QuoteSettings["paper"]) => Promise<Uint8Array>;

const esc = (v: unknown) => escapeHtml(v == null ? "" : String(v));
/** Escaped text with line breaks kept. */
const multiline = (v: unknown) => esc(v).replace(/\r?\n/g, "<br>");

export function quoteMoney(minor: number, currency: string): string {
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency }).format(minor / 100);
  } catch {
    return `${(minor / 100).toFixed(2)} ${currency}`;
  }
}

export function quoteFilename(q: Values): string {
  const title = String(q.title ?? q.deal_name ?? "")
    .replace(/[^\p{L}\p{N} ._-]+/gu, "")
    .trim()
    .slice(0, 60);
  return `Q-${q.number}${title ? ` ${title}` : ""}.pdf`;
}

const fmtDate = (d: unknown) => (d ? new Date(`${String(d).slice(0, 10)}T00:00:00Z`).toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" }) : "");

export function quoteHtml(q: Values, settings: QuoteSettings, workspaceName: string): string {
  const cur = String(q.currency);
  const m = (v: unknown) => esc(quoteMoney(Number(v ?? 0), cur));
  const bill = (q.bill_to ?? {}) as Record<string, string | null>;
  const lines = (q.lines ?? []) as Values[];
  const anyLineDiscount = lines.some((l) => Number(l.discount_bp) > 0);
  const issued = q.sent_at ? new Date(Number(q.sent_at)).toISOString() : new Date(Number(q.updated_at ?? Date.now())).toISOString();
  const status = q.status === "draft" ? `<p class="draft">Draft — not yet sent</p>` : "";
  const sellerLines = (settings.seller || workspaceName).trim();

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<title>${esc(`Quote Q-${q.number}`)}</title>
<style>
  @page { size: ${settings.paper === "a4" ? "A4" : "Letter"}; margin: 18mm 16mm 20mm; }
  * { box-sizing: border-box; }
  body { font: 10.5pt/1.45 -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; color: #18181b; margin: 0; }
  .wrap { max-width: 780px; margin: 0 auto; }
  header { display: flex; justify-content: space-between; gap: 24px; border-bottom: 2px solid #18181b; padding-bottom: 14px; }
  h1 { font-size: 22pt; margin: 0 0 2px; letter-spacing: -0.02em; }
  .muted { color: #52525b; }
  .seller { text-align: right; white-space: normal; }
  .seller strong { display: block; font-size: 11.5pt; color: #18181b; }
  .meta { display: grid; grid-template-columns: 1fr 1fr; gap: 24px; margin: 18px 0 22px; }
  .label { font-size: 8pt; text-transform: uppercase; letter-spacing: 0.06em; color: #71717a; margin: 0 0 3px; }
  dl { display: grid; grid-template-columns: auto 1fr; gap: 2px 14px; margin: 0; }
  dt { color: #71717a; } dd { margin: 0; }
  table { width: 100%; border-collapse: collapse; }
  th { text-align: left; font-size: 8pt; text-transform: uppercase; letter-spacing: 0.06em; color: #71717a; font-weight: 600; border-bottom: 1px solid #d4d4d8; padding: 6px 8px; }
  td { border-bottom: 1px solid #ececef; padding: 8px; vertical-align: top; }
  .num { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
  tr { break-inside: avoid; }
  .desc { color: #52525b; font-size: 9.5pt; margin-top: 2px; }
  .totals { margin: 14px 0 0 auto; width: 300px; }
  .totals td { border: 0; padding: 3px 8px; }
  .totals .grand td { border-top: 2px solid #18181b; font-weight: 700; font-size: 12pt; padding-top: 8px; }
  section { margin-top: 22px; break-inside: avoid; }
  .draft { display: inline-block; margin: 6px 0 0; padding: 2px 8px; border: 1px solid #b45309; color: #b45309; border-radius: 4px; font-size: 9pt; }
  .accept { margin-top: 34px; display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 24px; break-inside: avoid; }
  @media screen { body { background: #f4f4f5; padding: 32px 16px; } .wrap { background: #fff; padding: 48px 56px; box-shadow: 0 1px 3px rgb(0 0 0 / 0.12); border-radius: 4px; } }
  @media screen and (max-width: 640px) { body { padding: 0; } .wrap { padding: 20px 16px; border-radius: 0; } header, .meta { display: block; } .seller { text-align: left; margin-top: 12px; } .meta > div + div { margin-top: 16px; } }
  .line { border-top: 1px solid #a1a1aa; padding-top: 4px; font-size: 8.5pt; color: #71717a; margin-top: 34px; }
</style></head>
<body><div class="wrap">
<header>
  <div>
    <h1>Quote</h1>
    <div class="muted">Q-${esc(q.number)}${q.title ? ` · ${esc(q.title)}` : ""}</div>
    ${status}
  </div>
  <div class="seller muted">${multiline(sellerLines).replace(/^([^<]*)(<br>)?/, "<strong>$1</strong>")}</div>
</header>

<div class="meta">
  <div>
    <p class="label">Prepared for</p>
    ${bill.company_name ? `<strong>${esc(bill.company_name)}</strong><br>` : ""}
    ${bill.person_name ? `${esc(bill.person_name)}${bill.person_title ? `, ${esc(bill.person_title)}` : ""}<br>` : ""}
    ${bill.person_email ? `<span class="muted">${esc(bill.person_email)}</span>` : ""}
    ${!bill.company_name && !bill.person_name ? `<span class="muted">${esc(q.deal_name)}</span>` : ""}
  </div>
  <div>
    <dl>
      <dt>Quote number</dt><dd>Q-${esc(q.number)}</dd>
      <dt>Date</dt><dd>${esc(fmtDate(issued))}</dd>
      ${q.valid_until ? `<dt>Valid until</dt><dd>${esc(fmtDate(q.valid_until))}</dd>` : ""}
      <dt>Currency</dt><dd>${esc(cur)}</dd>
    </dl>
  </div>
</div>

<table>
  <thead><tr>
    <th>Item</th><th class="num">Qty</th><th class="num">Unit price</th>${anyLineDiscount ? `<th class="num">Discount</th>` : ""}<th class="num">Amount</th>
  </tr></thead>
  <tbody>
  ${lines
    .map(
      (l) => `<tr>
      <td><strong>${esc(l.name)}</strong>${l.description ? `<div class="desc">${multiline(l.description)}</div>` : ""}</td>
      <td class="num">${esc(formatQty(Number(l.quantity_milli)))}</td>
      <td class="num">${m(l.unit_price_minor)}</td>
      ${anyLineDiscount ? `<td class="num">${Number(l.discount_bp) ? esc(formatPct(Number(l.discount_bp))) : ""}</td>` : ""}
      <td class="num">${m(l.total_minor)}</td>
    </tr>`,
    )
    .join("")}
  ${lines.length === 0 ? `<tr><td colspan="5" class="muted">No items yet.</td></tr>` : ""}
  </tbody>
</table>

<table class="totals">
  <tr><td>Subtotal</td><td class="num">${m(q.subtotal_minor)}</td></tr>
  ${Number(q.discount_bp) ? `<tr><td>Discount (${esc(formatPct(Number(q.discount_bp)))})</td><td class="num">−${m(q.discount_minor)}</td></tr>` : ""}
  ${Number(q.tax_bp) ? `<tr><td>${esc(q.tax_label || "Tax")} (${esc(formatPct(Number(q.tax_bp)))})</td><td class="num">${m(q.tax_minor)}</td></tr>` : ""}
  <tr class="grand"><td>Total</td><td class="num">${m(q.total_minor)}</td></tr>
</table>

${q.notes ? `<section><p class="label">Notes</p><div>${multiline(q.notes)}</div></section>` : ""}
${q.terms ? `<section><p class="label">Terms</p><div class="muted">${multiline(q.terms)}</div></section>` : ""}

<div class="accept">
  <div class="line">Accepted by (name)</div><div class="line">Signature</div><div class="line">Date</div>
</div>
</div></body></html>`;
}

/** Browser Run: JavaScript off, every network request blocked, then print. */
export const browserRenderer: PdfRenderer = async (env, html, paper) => {
  const binding = env.BROWSER;
  if (!binding) throw new PdfUnavailable();
  const { default: puppeteer } = await import("@cloudflare/puppeteer");
  const { browser } = await openBrowser(puppeteer as unknown as BrowserLauncher<import("@cloudflare/puppeteer").Browser>, binding);
  const context = await browser.createBrowserContext();
  try {
    const page = await context.newPage();
    await page.setJavaScriptEnabled(false);
    await page.setRequestInterception(true);
    page.on("request", (r) => (r.url().startsWith("data:") ? r.continue() : r.abort()));
    await page.setContent(html, { waitUntil: "load", timeout: 15_000 });
    const pdf = await page.pdf({ format: paper === "a4" ? "a4" : "letter", printBackground: true, preferCSSPageSize: true });
    return new Uint8Array(pdf);
  } finally {
    await context.close().catch(() => {});
    await Promise.resolve(browser.disconnect()).catch(() => {});
  }
};

/**
 * Test runner only (ENVIRONMENT=test has no Browser Run): a minimal valid PDF
 * that carries the escaped HTML, so tests can check what would be printed.
 */
export const testRenderer: PdfRenderer = async (_env, html) =>
  new TextEncoder().encode(`%PDF-1.4\n% test render\n${html.replace(/\n/g, " ")}\n%%EOF\n`);

/** The renderer for this environment. */
export const rendererFor = (env: Env): PdfRenderer => (env.ENVIRONMENT === "test" ? testRenderer : browserRenderer);

export class PdfUnavailable extends Error {
  constructor() {
    super("PDF rendering isn't available here. Use Preview and your browser's Print → Save as PDF instead.");
  }
}

export async function quotePdfKey(
  workspaceId: string,
  quoteId: string,
  version: number,
  settings: QuoteSettings,
  workspaceName: string,
): Promise<string> {
  const hash = (await sha256(JSON.stringify({ seller: settings.seller, paper: settings.paper, workspaceName }))).slice(0, 12);
  return `quotes/${workspaceId}/${quoteId}/v${version}-${hash}.pdf`;
}

/** Render a quote to PDF bytes without writing to R2 (lets send verify rendering before locking a draft). */
export async function renderQuotePdfBytes(
  env: Env,
  quote: Values,
  settings: QuoteSettings,
  workspaceName: string,
  render: PdfRenderer = rendererFor(env),
): Promise<Uint8Array> {
  return render(env, quoteHtml(quote, settings, workspaceName), settings.paper);
}

/** Store already-rendered PDF bytes in R2 and point the quote at the new key, deleting any replaced file. */
export async function storeQuotePdf(
  env: Env,
  workspaceId: string,
  workspaceName: string,
  quoteId: string,
  version: number,
  settings: QuoteSettings,
  bytes: Uint8Array,
): Promise<string> {
  const stub = env.WORKSPACE.getByName(workspaceId);
  const key = await quotePdfKey(workspaceId, quoteId, version, settings, workspaceName);
  await env.FILES.put(key, bytes, { httpMetadata: { contentType: "application/pdf" } });
  const replaced = await stub.setQuotePdf(quoteId, version, key);
  if (replaced && replaced !== key) await env.FILES.delete(replaced);
  return key;
}

/** The PDF for the quote's current version and settings, rendering and caching it in R2 if needed. */
export async function ensureQuotePdf(
  env: Env,
  workspaceId: string,
  workspaceName: string,
  quoteId: string,
  render: PdfRenderer = rendererFor(env),
): Promise<{ key: string; filename: string; quote: Values }> {
  const stub = env.WORKSPACE.getByName(workspaceId);
  const [q, settings] = (await Promise.all([stub.getQuote(quoteId), stub.quoteSettings()])) as [Values, QuoteSettings];
  const filename = quoteFilename(q);
  const expectedKey = await quotePdfKey(workspaceId, quoteId, q.version as number, settings, workspaceName);
  if (q.pdf_key === expectedKey && q.pdf_version === q.version && (await env.FILES.head(expectedKey))) {
    return { key: expectedKey, filename, quote: q };
  }
  const bytes = await renderQuotePdfBytes(env, q, settings, workspaceName, render);
  const key = await storeQuotePdf(env, workspaceId, workspaceName, quoteId, q.version as number, settings, bytes);
  return { key, filename, quote: q };
}
