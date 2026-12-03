import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { computeTotals } from "../src/shared/quotes";
import { ensureQuotePdf, quoteHtml } from "../src/worker/quote-pdf";
import { api, createWorkspace, ORIGIN, type Session, signIn, uniqueEmail } from "./helpers";

let owner: Session;
let viewer: Session;
let wid: string;
let deal: string;
let person: string;
const w = (p: string) => `/w/${wid}${p}`;

beforeAll(async () => {
  owner = await signIn(uniqueEmail("quotes"));
  wid = await createWorkspace(owner, "Quote Co");
  const viewerEmail = uniqueEmail("qviewer");
  const inv = await api(w("/invites"), { body: { email: viewerEmail, role: "viewer" }, session: owner });
  viewer = await signIn(viewerEmail);
  await api("/invites/accept", { body: { token: new URL(inv.json.dev_link).hash.replace("#token=", "") }, session: viewer });
  const co = (await api(w("/companies"), { body: { name: "Initrode <Labs>", domain: "initrode.example" }, session: owner })).json.id;
  person = (await api(w("/people"), { body: { first_name: "Peter", last_name: "Gibbons", email: "peter@initrode.example", title: "Engineer", company_id: co }, session: owner })).json.id;
  deal = (await api(w("/deals"), { body: { name: "TPS rollout", amount_minor: 100, company_id: co, person_id: person }, session: owner })).json.id;
});

describe("quote totals", () => {
  it("rounds per line, then applies the quote discount and tax", () => {
    const t = computeTotals(
      [
        { quantity_milli: 1500, unit_price_minor: 9999, discount_bp: 0 }, // 1.5 × 99.99 = 149.985 -> 149.99
        { quantity_milli: 3000, unit_price_minor: 1000, discount_bp: 1250 }, // 30.00 − 12.5% = 26.25
      ],
      1000, // 10% off
      825, // 8.25% tax
    );
    expect(t.lines).toEqual([14999, 2625]);
    expect(t.subtotal).toBe(17624);
    expect(t.discount).toBe(1762);
    expect(t.tax).toBe(1309); // (17624 − 1762) × 8.25% = 1308.6
    expect(t.total).toBe(17624 - 1762 + 1309);
    expect(computeTotals([])).toEqual({ lines: [], subtotal: 0, discount: 0, tax: 0, total: 0 });
  });
});

describe("price book and settings", () => {
  let product: string;
  it("admins manage products and quote settings; others read", async () => {
    expect((await api(w("/products"), { body: { name: "Seat", unit_price_minor: 5000 }, session: viewer })).status).toBe(403);
    const p = await api(w("/products"), { body: { name: "Seat licence", sku: "SEAT-1", unit_price_minor: 5000, currency: "USD" }, session: owner });
    expect(p.status).toBe(201);
    product = p.json.id;
    await api(w("/products"), { body: { name: "Euro seat", unit_price_minor: 4000, currency: "EUR" }, session: owner });
    await api(w("/products"), { body: { name: "Old plan", unit_price_minor: 1, active: false }, session: owner });
    expect((await api(w("/products"), { session: viewer })).json.items.map((x: any) => x.name)).toEqual(["Euro seat", "Seat licence"]);
    expect((await api(w("/products?all=1"), { session: owner })).json.items).toHaveLength(3);

    expect((await api(w("/quote-settings"), { session: owner })).json).toMatchObject({ valid_days: 30, paper: "letter", default_tax_bp: 0 });
    const s = await api(w("/quote-settings"), {
      method: "PUT",
      body: { seller: "Acme Inc.\n1 Main St\nSpringfield", default_terms: "Net 30.", default_tax_bp: 500, tax_label: "VAT", valid_days: 14, paper: "a4" },
      session: owner,
    });
    expect(s.status).toBe(200);
    expect((await api(w("/quote-settings"), { method: "PUT", body: { paper: "a4" }, session: viewer })).status).toBe(403);
  });

  let quote: any;
  it("creates numbered quotes with defaults, product checks and server-side totals", async () => {
    const bad = await api(w("/quotes"), {
      body: { deal_id: deal, lines: [{ product_id: (await api(w("/products"), { session: owner })).json.items[0].id, name: "Euro seat", quantity_milli: 1000, unit_price_minor: 4000 }] },
      session: owner,
    });
    expect(bad.status).toBe(422);
    expect(bad.json.detail).toMatch(/priced in EUR/);

    const r = await api(w("/quotes"), {
      body: {
        deal_id: deal,
        lines: [
          { product_id: product, name: "Seat licence", quantity_milli: 10_000, unit_price_minor: 5000 },
          { name: "Onboarding <workshop>", description: "Two days\non site", quantity_milli: 1500, unit_price_minor: 120_000, discount_bp: 1000 },
        ],
      },
      session: owner,
    });
    expect(r.status).toBe(201);
    quote = r.json;
    expect(quote).toMatchObject({ number: 1001, status: "draft", currency: "USD", title: "TPS rollout", tax_bp: 500, tax_label: "VAT", terms: "Net 30." });
    expect(quote.valid_until).toBe(new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10));
    expect(quote.lines.map((l: any) => l.total_minor)).toEqual([50_000, 162_000]);
    expect(quote).toMatchObject({ subtotal_minor: 212_000, discount_minor: 0, tax_minor: 10_600, total_minor: 222_600 });
    expect(quote.bill_to).toMatchObject({ company_name: "Initrode <Labs>", person_name: "Peter Gibbons", person_email: "peter@initrode.example", person_id: person });
    const second = await api(w("/quotes"), { body: { deal_id: deal }, session: owner });
    expect(second.json.number).toBe(1002);
    expect((await api(w(`/quotes/${second.json.id}`), { method: "DELETE", session: owner })).status).toBe(204);
    expect((await api(w("/quotes"), { body: { deal_id: deal }, session: viewer })).status).toBe(403);
  });

  it("edits drafts with version checks", async () => {
    const stale = quote.version;
    const ok = await api(w(`/quotes/${quote.id}`), { method: "PATCH", body: { discount_bp: 1000 }, headers: { "if-match": `"${stale}"` }, session: owner });
    expect(ok.status).toBe(200);
    expect(ok.json).toMatchObject({ discount_minor: 21_200, tax_minor: 9_540, total_minor: 200_340 });
    expect(ok.json.lines).toHaveLength(2); // lines untouched when not sent
    expect((await api(w(`/quotes/${quote.id}`), { method: "PATCH", body: { notes: "x" }, headers: { "if-match": `"${stale}"` }, session: owner })).status).toBe(409);
    quote = ok.json;
    const deals = await api(w(`/deals/${deal}`), { session: owner });
    expect(deals.json.related.quotes.map((q: any) => q.number)).toEqual([1001]);
  });

  it("prints every value escaped, and the preview can't run scripts", async () => {
    const html = quoteHtml({ ...quote, notes: `<img src=x onerror=alert(1)>\nline 2` }, (await api(w("/quote-settings"), { session: owner })).json, "Fallback");
    expect(html).toContain("Initrode &#60;Labs&#62;");
    expect(html).toContain("Onboarding &#60;workshop&#62;");
    expect(html).toContain("&#60;img src=x onerror=alert(1)&#62;<br>line 2");
    expect(html).not.toMatch(/<img|<script/);
    expect(html).toContain("<strong>Acme Inc.</strong>1 Main St<br>Springfield");
    expect(html).toContain("size: A4");
    expect(html).toContain("Draft — not yet sent");
    expect(html).toContain("Discount (10%)");
    expect(html).toContain("VAT (5%)");
    expect(html).toContain("$2,003.40");

    const res = await api(w(`/quotes/${quote.id}/preview`), { session: viewer });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/text\/html/);
    expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'none'");
    // Every other API response keeps the strict default.
    const json = await api(w(`/quotes/${quote.id}`), { session: viewer });
    expect(json.headers.get("content-security-policy")).toBe("default-src 'none'; frame-ancestors 'none'");
  });

  it("renders the PDF once per version and caches it in R2", async () => {
    const calls: string[] = [];
    const render = async (_e: Env, html: string) => (calls.push(html), new TextEncoder().encode("%PDF-fake"));
    const a = await ensureQuotePdf(env, wid, "Quote Co", quote.id, render);
    const b = await ensureQuotePdf(env, wid, "Quote Co", quote.id, render);
    expect(calls).toHaveLength(1);
    expect(a.key).toBe(b.key);
    expect(a.filename).toBe("Q-1001 TPS rollout.pdf");
    const dl = await fetchRaw(w(`/quotes/${quote.id}/pdf`), viewer);
    expect(dl.status).toBe(200);
    expect(dl.headers.get("content-type")).toBe("application/pdf");
    expect(dl.headers.get("content-disposition")).toBe(`attachment; filename="Q-1001 TPS rollout.pdf"; filename*=UTF-8''Q-1001%20TPS%20rollout.pdf`);
    expect(await dl.text()).toBe("%PDF-fake");
    // A new version renders again and the old file is removed.
    await api(w(`/quotes/${quote.id}`), { method: "PATCH", body: { notes: "Updated" }, session: owner });
    await ensureQuotePdf(env, wid, "Quote Co", quote.id, render);
    expect(calls).toHaveLength(2);
    expect(await env.FILES.head(a.key)).toBeNull();
  });

  it("emails the PDF to the deal contact, logs it, and locks the quote", async () => {
    const res = await api(w(`/quotes/${quote.id}/send`), { body: { subject: "Your quote", message: "Hi Peter,\n\nAttached." }, session: owner });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ status: "sent", sent_to: "peter@initrode.example" });
    expect(res.json.sent_at).toBeGreaterThan(0);
    // The emailed PDF is the sent version (no draft badge).
    const pdf = await (await env.FILES.get(res.json.pdf_key))!.text();
    expect(pdf).toContain("Q-1001");
    expect(pdf).not.toContain("Draft — not yet sent");

    const tl = (await api(`/w/${wid}/people/${person}/timeline`, { session: owner })).json.items;
    expect(tl[0]).toMatchObject({ type: "email", direction: "outbound", subject: "Your quote" });
    expect(tl[0].body).toContain("[Attached: Q-1001 TPS rollout.pdf]");
    const dealTl = (await api(w(`/deals/${deal}/timeline`), { session: owner })).json.items.map((a: any) => a.subject);
    expect(dealTl).toContain("Quote Q-1001 sent to peter@initrode.example");

    const locked = await api(w(`/quotes/${quote.id}`), { method: "PATCH", body: { notes: "late change" }, session: owner });
    expect(locked.status).toBe(409);
    expect(locked.json.detail).toMatch(/Duplicate it/);
    expect((await api(w(`/quotes/${quote.id}`), { method: "DELETE", session: owner })).status).toBe(409);
    quote = res.json;
  });

  it("accepting sets the deal's amount; duplicates start a new draft", async () => {
    const acc = await api(w(`/quotes/${quote.id}/status`), { body: { status: "accepted" }, session: owner });
    expect(acc.json.status).toBe("accepted");
    const d = (await api(w(`/deals/${deal}`), { session: owner })).json;
    expect(d.amount_minor).toBe(quote.total_minor);
    expect((await api(w(`/quotes/${quote.id}/status`), { body: { status: "declined" }, session: owner })).status).toBe(409);
    const dup = await api(w(`/quotes/${quote.id}/duplicate`), { method: "POST", session: owner });
    expect(dup.status).toBe(201);
    expect(dup.json).toMatchObject({ number: 1003, status: "draft", total_minor: quote.total_minor });
    expect(dup.json.lines.map((l: any) => l.name)).toEqual(["Seat licence", "Onboarding <workshop>"]);
  });

  it("is included in backups and scrubbed when a person is erased", async () => {
    const stub = env.WORKSPACE.getByName(wid);
    for (const t of ["products", "quotes", "quote_lines"]) {
      const page = (await stub.exportPage(t, null)) as unknown as { rows: unknown[] };
      expect(page.rows.length).toBeGreaterThan(0);
    }
    const pe = await fetchRaw(w(`/people/${person}/privacy-export`), owner);
    expect(((await pe.json()) as any).quotes.map((x: any) => x.number).sort()).toEqual([1001, 1002, 1003]); // every quote addressed to them, even a deleted draft
    const before = (await api(w(`/quotes/${quote.id}`), { session: owner })).json;
    expect(await env.FILES.head(before.pdf_key)).not.toBeNull();
    expect((await api(w(`/people/${person}/erase`), { method: "POST", session: owner })).status).toBe(200);
    const after = (await api(w(`/quotes/${quote.id}`), { session: owner })).json;
    expect(after.bill_to).toMatchObject({ person_id: null, person_name: "[erased]", person_email: null, company_name: "Initrode <Labs>" });
    expect(after.sent_to).toBe("[erased]");
    expect(after.pdf_key).toBeNull();
    // Files are purged from the job queue (retried until done), so allow it a moment.
    for (let i = 0; i < 150 && (await env.FILES.head(before.pdf_key)) !== null; i++) await new Promise((r) => setTimeout(r, 100));
    expect(await env.FILES.head(before.pdf_key)).toBeNull();
  }, 30_000);
});

async function fetchRaw(path: string, s: Session) {
  const { exports } = await import("cloudflare:workers");
  return exports.default.fetch(`${ORIGIN}/api${path}`, { headers: { cookie: s.cookie } });
}
