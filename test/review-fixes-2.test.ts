/**
 * Regression tests for the full-codebase security, correctness, reliability,
 * and performance review fixes.
 */
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { tzOffsetMinutes } from "../src/worker/digest";
import { senderAuthenticated } from "../src/worker/email/inbound";
import { parseHomepage, safeGet } from "../src/worker/enrich";
import worker from "../src/worker/index";
import { isSafeOutboundUrl } from "../src/worker/lib/net";
import { handleQueue, post, type QueueMessage } from "../src/worker/queue";
import { ensureQuotePdf, quotePdfKey } from "../src/worker/quote-pdf";
import { api, createWorkspace, ORIGIN, type Session, signIn, uniqueEmail } from "./helpers";

let owner: Session;
let ownerId: string;
let wid: string;
const w = (p: string) => `/w/${wid}${p}`;
const stub = () => env.WORKSPACE.getByName(wid);
const bearer = (key: string, path: string, init: RequestInit = {}) =>
  exports.default.fetch(`${ORIGIN}/api${path}`, {
    ...init,
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json", ...(init.headers ?? {}) },
  });

function emailMsg(from: string, to: string, raw: string, auth: string | null) {
  let rejected: string | null = null;
  const bytes = new TextEncoder().encode(raw);
  return {
    msg: {
      from,
      to,
      raw: new Response(bytes).body!,
      rawSize: bytes.length,
      headers: new Headers(auth ? { "authentication-results": auth } : {}),
      setReject: (r: string) => void (rejected = r),
      forward: async () => ({}),
      reply: async () => ({}),
    } as unknown as ForwardableEmailMessage,
    rejected: () => rejected,
  };
}

beforeAll(async () => {
  owner = await signIn(uniqueEmail("rev2"));
  ownerId = (await api("/me", { session: owner })).json.user.id;
  wid = await createWorkspace(owner, "Review Two Co");
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("SSRF, headers, and input hardening", () => {
  it("rejects trailing-dot internal hostnames and malformed hostnames in isSafeOutboundUrl", () => {
    for (const bad of [
      "https://localhost./",
      "https://127.0.0.1./",
      "https://metadata.google.internal./",
      "https://foo.local./",
      "https://a..b.com/",
      "https://.example.com/",
    ]) {
      expect(isSafeOutboundUrl(bad), bad).toBe(false);
    }
    expect(isSafeOutboundUrl("https://hooks.example.com/crm")).toBe(true);
    expect(isSafeOutboundUrl("https://hooks.example.com./crm")).toBe(true);
  });

  it("parses RFC 8601 comments and quoted strings in Authentication-Results and enforces envelope alignment", () => {
    const withComments =
      'mx.example.net; spf=pass (mx.example.net: domain of alice@acme.example; verified) smtp.mailfrom="alice@acme.example" (ok)';
    expect(senderAuthenticated(withComments, "alice@acme.example")).toBe(true);
    // Forged From: with unrelated envelope SPF pass must fail when envelopeSender is checked.
    const forgedSpf = "mx.example.net; spf=pass smtp.mailfrom=attacker@evil.example";
    expect(senderAuthenticated(forgedSpf, "ceo@customer.example", { envelopeSender: "attacker@evil.example" })).toBe(false);
    // DKIM aligned with header From still passes even if envelope differs.
    const dkimOk = "mx.example.net; spf=pass smtp.mailfrom=bounce@esp.example; dkim=pass header.d=customer.example";
    expect(senderAuthenticated(dkimOk, "ceo@customer.example", { envelopeSender: "bounce@esp.example" })).toBe(true);
  });

  it("enforces strict numeric If-Match parsing on PATCH", async () => {
    const co = (await api(w("/companies"), { body: { name: "Version Co" }, session: owner })).json;
    expect((await api(w(`/companies/${co.id}`), { method: "PATCH", body: { name: "Bad" }, session: owner, headers: { "if-match": '"abc"' } })).status).toBe(400);
    expect((await api(w(`/companies/${co.id}`), { method: "PATCH", body: { name: "Wild" }, session: owner, headers: { "if-match": "*" } })).status).toBe(200);
    expect((await api(w(`/companies/${co.id}`), { method: "PATCH", body: { name: "Stale" }, session: owner, headers: { "if-match": '"1"' } })).status).toBe(409);
    expect((await api(w(`/companies/${co.id}`), { method: "PATCH", body: { name: "Fresh" }, session: owner, headers: { "if-match": '"2"' } })).status).toBe(200);
  });

  it("enforces streaming JSON body size limit even without Content-Length", async () => {
    const key = (await api(w("/api-keys"), { body: { name: "StreamKey", role: "member" }, session: owner })).json.key as string;
    const chunk = new TextEncoder().encode(`{"name":"${"a".repeat(1_050_000)}"}`);
    const stream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(chunk.slice(0, 600_000));
        ctrl.enqueue(chunk.slice(600_000));
        ctrl.close();
      },
    });
    const res = await exports.default.fetch(`${ORIGIN}/api${w("/companies")}`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: stream,
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).detail).toMatch(/too large/i);
  });
});

describe("access control and data privacy", () => {
  it("revokes every API key of an admin who is demoted", async () => {
    const email = uniqueEmail("demote");
    const inv = await api(w("/invites"), { body: { email, role: "admin" }, session: owner });
    const member = await signIn(email);
    await api("/invites/accept", { body: { token: new URL(inv.json.dev_link).hash.replace("#token=", "") }, session: member });
    const memberId = (await api("/me", { session: member })).json.user.id;

    const writeKey = (await api(w("/api-keys"), { body: { name: "WriteKey", role: "member" }, session: member })).json.key as string;
    const readKey = (await api(w("/api-keys"), { body: { name: "ReadKey", role: "viewer" }, session: member })).json.key as string;
    expect((await bearer(writeKey, w("/companies"), { method: "POST", body: JSON.stringify({ name: "Before" }) })).status).toBe(201);

    expect((await api(w(`/members/${memberId}`), { method: "PATCH", body: { role: "viewer" }, session: owner })).status).toBe(200);
    // Only admins make keys, so someone who stops being one loses all of theirs.
    expect((await bearer(writeKey, w("/pipelines"))).status).toBe(401);
    expect((await bearer(readKey, w("/pipelines"))).status).toBe(401);
  });

  it("restricts GET /restore-status to admins and omits r2_prefix", async () => {
    const email = uniqueEmail("rstat");
    const inv = await api(w("/invites"), { body: { email, role: "member" }, session: owner });
    const member = await signIn(email);
    await api("/invites/accept", { body: { token: new URL(inv.json.dev_link).hash.replace("#token=", "") }, session: member });

    expect((await api(w("/restore-status"), { session: member })).status).toBe(403);
    const adminRes = await api(w("/restore-status"), { session: owner });
    expect(adminRes.status).toBe(200);
    expect(adminRes.json.r2_prefix).toBeUndefined();
  });

  it("redacts subject & body case-insensitively, deletes reply tokens, clears ai_cache, and scrubs quote sent_to on erasePerson", async () => {
    const pEmail = "MixedCase.Target@EraseTest.Example";
    const person = (await api(w("/people"), { body: { first_name: "Ada", last_name: "Lovelace", email: pEmail }, session: owner })).json;
    const other = (await api(w("/people"), { body: { first_name: "Keep", email: "keep@erasetest.example" }, session: owner })).json;
    const deal = (await api(w("/deals"), { body: { name: "Erase Deal", person_id: person.id }, session: owner })).json;
    await stub().logEmail(
      {
        message_id: "erase-case-1",
        subject: `Call with ${pEmail.toLowerCase()}`,
        text: `Spoke to ${pEmail.toUpperCase()} about contract.`,
        from: { email: owner.email, name: null },
        to: [{ email: pEmail.toLowerCase() }, { email: other.email }],
        cc: [],
        forwarded: [],
        occurred_at: Date.now(),
        raw_key: `emails/${wid}/erase-case-1.eml`,
        member_emails: [owner.email],
        ignore_addresses: [],
      },
      { id: ownerId },
    );
    const q = (await api(w("/quotes"), { body: { deal_id: deal.id, title: "Q1", lines: [{ name: "Item", quantity_milli: 1000, unit_price_minor: 1000 }] }, session: owner })).json;
    await runInDurableObject(stub(), (_i, state) => {
      const now = Date.now();
      state.storage.sql.exec(`INSERT INTO reply_tokens (token, person_id, user_id, created_at) VALUES ('a1b2c3d4e5f6a7b8c9d0', ?, ?, ?)`, person.id, ownerId, now);
      state.storage.sql.exec(`INSERT INTO ai_cache (key, value, created_at) VALUES (?, '{"summary":"Ada"}', ?)`, `summary:people:${person.id}:v1:none`, now);
      state.storage.sql.exec(`INSERT INTO ai_cache (key, value, created_at) VALUES (?, '{"summary":"Deal"}', ?)`, `summary:deals:${deal.id}:v1:none`, now);
      state.storage.sql.exec(`UPDATE quotes SET sent_to = ? WHERE id = ?`, pEmail.toLowerCase(), q.id);
    });

    const erased = await api(w(`/people/${person.id}/erase`), { method: "POST", session: owner });
    expect(erased.status).toBe(200);

    const otherTl = (await api(w(`/people/${other.id}/timeline`), { session: owner })).json.items;
    const shared = otherTl.find((a: any) => a.type === "email");
    expect(shared.subject).toContain("[erased]");
    expect(shared.subject.toLowerCase()).not.toContain("mixedcase.target");
    expect(shared.body).toContain("[erased]");
    expect(shared.body.toLowerCase()).not.toContain("mixedcase.target");

    const leftovers = await runInDurableObject(stub(), (_i, state) => ({
      tokens: state.storage.sql.exec(`SELECT COUNT(*) AS n FROM reply_tokens WHERE person_id = ?`, person.id).one().n as number,
      cache: state.storage.sql.exec(`SELECT COUNT(*) AS n FROM ai_cache WHERE key IN (?, ?)`, `summary:people:${person.id}:v1:none`, `summary:deals:${deal.id}:v1:none`).one().n as number,
      quoteSentTo: state.storage.sql.exec(`SELECT sent_to FROM quotes WHERE id = ?`, q.id).one().sent_to as string | null,
    }));
    expect(leftovers.tokens).toBe(0);
    expect(leftovers.cache).toBe(0);
    expect(leftovers.quoteSentTo).toBe("[erased]");
  });
});

describe("replies, quotes, reports, pagination, and deduplication", () => {
  it("suppresses auto-responder loops and avoids duplicate R2 objects on duplicate replies", async () => {
    const ws = await createWorkspace(owner, "Reply Loop Co");
    await api(`/w/${ws}/email-settings`, { method: "PUT", body: { capture_replies: true }, session: owner });
    const cust = "loop@customer.example";
    const person = (await api(`/w/${ws}/people`, { body: { first_name: "Loop", email: cust }, session: owner })).json.id;
    const sent = await api(`/w/${ws}/emails`, { body: { person_id: person, subject: "Check in", body: "Hello" }, session: owner });
    const replyTo = sent.json.metadata.reply_to as string;
    const auth = `mx.cloudflare.net; dkim=pass header.d=customer.example; spf=pass smtp.mailfrom=${cust}`;

    const relayed: any[] = [];
    const testEnv = { ...env, EMAIL: { send: async (m: any) => (relayed.push(m), { messageId: "ok" }) } } as unknown as Env;

    // 1. Auto-Submitted reply should be logged but NOT forwarded.
    const oooRaw = [
      `From: Loop <${cust}>`,
      `To: ${replyTo}`,
      `Subject: Out of office`,
      `Auto-Submitted: auto-replied`,
      `Message-ID: <ooo-1@customer.example>`,
      `Content-Type: text/plain`,
      "",
      "I am away.",
    ].join("\r\n");
    const m1 = emailMsg(cust, replyTo, oooRaw, auth);
    await worker.email!(m1.msg, testEnv);
    expect(m1.rejected()).toBeNull();
    expect(relayed).toHaveLength(0);

    // 2. Duplicate Message-ID should not create a second R2 object or forward again.
    const dupRaw = [
      `From: Loop <${cust}>`,
      `To: ${replyTo}`,
      `Subject: Re: Check in`,
      `Message-ID: <dup-1@customer.example>`,
      `Content-Type: text/plain`,
      "",
      "Thanks!",
    ].join("\r\n");
    const beforeCount = (await env.FILES.list({ prefix: `emails/${ws}/` })).objects.length;
    await worker.email!(emailMsg(cust, replyTo, dupRaw, auth).msg, testEnv);
    expect(relayed).toHaveLength(1);
    const afterFirst = (await env.FILES.list({ prefix: `emails/${ws}/` })).objects.length;
    expect(afterFirst).toBe(beforeCount + 1);

    await worker.email!(emailMsg(cust, replyTo, dupRaw, auth).msg, testEnv);
    expect(relayed).toHaveLength(1);
    const afterSecond = (await env.FILES.list({ prefix: `emails/${ws}/` })).objects.length;
    expect(afterSecond).toBe(afterFirst);
  });

  it("handles quote default tax vs explicit 0%, enforces send limits, and invalidates cached PDFs on settings change", async () => {
    const ws = await createWorkspace(owner, "Quote Tax Co");
    await api(`/w/${ws}/quote-settings`, { method: "PUT", body: { default_tax_bp: 825, seller: "Seller A" }, session: owner });
    const p = (await api(`/w/${ws}/people`, { body: { first_name: "Buyer", email: "buyer@example.org" }, session: owner })).json;
    const d = (await api(`/w/${ws}/deals`, { body: { name: "Tax Deal", person_id: p.id }, session: owner })).json;

    // Omitted tax_bp inherits default 825
    const qDefault = (await api(`/w/${ws}/quotes`, { body: { deal_id: d.id, title: "Default", lines: [{ name: "A", quantity_milli: 1000, unit_price_minor: 10_000 }] }, session: owner })).json;
    expect(qDefault.tax_bp).toBe(825);
    // Explicit tax_bp: 0 overrides default to 0
    const qZero = (await api(`/w/${ws}/quotes`, { body: { deal_id: d.id, title: "Exempt", tax_bp: 0, lines: [{ name: "A", quantity_milli: 1000, unit_price_minor: 10_000 }] }, session: owner })).json;
    expect(qZero.tax_bp).toBe(0);

    // PDF cache key changes when quote settings change
    let renders = 0;
    const customRender = async (_e: Env, html: string) => {
      renders++;
      return new TextEncoder().encode(`%PDF-1.4 render-${renders} ${html.includes("Seller B Renamed") ? "B" : "A"}`);
    };
    const r1 = await ensureQuotePdf(env, ws, "Quote Tax Co", qDefault.id, customRender);
    expect(renders).toBe(1);
    const r1Cached = await ensureQuotePdf(env, ws, "Quote Tax Co", qDefault.id, customRender);
    expect(r1Cached.key).toBe(r1.key);
    expect(renders).toBe(1);

    await api(`/w/${ws}/quote-settings`, { method: "PUT", body: { default_tax_bp: 825, seller: "Seller B Renamed" }, session: owner });
    const r2 = await ensureQuotePdf(env, ws, "Quote Tax Co", qDefault.id, customRender);
    expect(r2.key).not.toBe(r1.key);
    expect(renders).toBe(2);
    const baseSettings = { seller: "A", default_terms: "", default_tax_bp: 0, tax_label: "Tax", valid_days: 30, paper: "letter" as const };
    expect(await quotePdfKey(ws, qDefault.id, 1, baseSettings, "Co")).not.toBe(
      await quotePdfKey(ws, qDefault.id, 1, { ...baseSettings, seller: "B" }, "Co"),
    );

    // Daily email limit enforced on POST /quotes/:id/send
    const day = new Date().toISOString().slice(0, 10);
    await env.DB.prepare(`INSERT OR REPLACE INTO daily_usage (user_id, day, kind, n) VALUES (?, ?, 'email', 999999)`).bind(ownerId, day).run();
    const capped = await api(`/w/${ws}/quotes/${qZero.id}/send`, {
      body: { person_id: p.id, subject: "Quote", message: "Please see attached." },
      session: owner,
      headers: { "cf-connecting-ip": "198.51.100.222" },
    });
    expect(capped.status).toBe(429);
    await env.DB.prepare(`DELETE FROM daily_usage WHERE user_id = ?`).bind(ownerId).run();
  });

  it("paginates non-ASCII names cleanly without InvalidCharacterError", async () => {
    const ws = await createWorkspace(owner, "Unicode Co");
    for (const name of ["José García", "Über Systems", "東京株式会社", "Älpha Corp"]) {
      await api(`/w/${ws}/companies`, { body: { name }, session: owner });
    }
    const p1 = await api(`/w/${ws}/companies?sort=name_asc&limit=2`, { session: owner });
    expect(p1.status).toBe(200);
    expect(p1.json.items).toHaveLength(2);
    expect(p1.json.next_cursor).toBeTruthy();
    const p2 = await api(`/w/${ws}/companies?sort=name_asc&limit=2&cursor=${encodeURIComponent(p1.json.next_cursor)}`, { session: owner });
    expect(p2.status).toBe(200);
    expect(p2.json.items).toHaveLength(2);
    const seen = new Set([...p1.json.items, ...p2.json.items].map((c: any) => c.name));
    expect(seen.size).toBe(4);
  });

  it("filters epoch-ms time columns in reports using YYYY-MM-DD date strings and computes timezone offsets", async () => {
    const ws = await createWorkspace(owner, "Report Date Co");
    await api(`/w/${ws}/companies`, { body: { name: "Today Co" }, session: owner });
    const today = new Date().toISOString().slice(0, 10);
    const rEq = await api(`/w/${ws}/reports/run`, {
      body: { spec: { object: "companies", filters: [{ field: "created_at", op: "eq", value: today }], measure: { fn: "count" } } },
      session: owner,
    });
    expect(rEq.status).toBe(200);
    expect(rEq.json.total.value).toBe(1);

    const rFuture = await api(`/w/${ws}/reports/run`, {
      body: { spec: { object: "companies", filters: [{ field: "created_at", op: "gt", value: "2099-01-01" }], measure: { fn: "count" } } },
      session: owner,
    });
    expect(rFuture.status).toBe(200);
    expect(rFuture.json.total.value).toBe(0);

    // Timezone offset helper
    const winter = Date.parse("2026-01-15T12:00:00Z");
    expect(tzOffsetMinutes(winter, "UTC")).toBe(0);
    expect(tzOffsetMinutes(winter, "America/Chicago")).toBe(360);
    expect(tzOffsetMinutes(winter, "Asia/Tokyo")).toBe(-540);
  });

  it("handles >100 duplicate records in findDuplicates without hitting SQLite parameter limits", async () => {
    const ws = await createWorkspace(owner, "Dup Batch Co");
    const s = env.WORKSPACE.getByName(ws);
    await runInDurableObject(s, (_i, state) => {
      const now = Date.now();
      for (let i = 0; i < 105; i++) {
        state.storage.sql.exec(
          `INSERT INTO companies (id, name, domain, custom, created_at, updated_at, version) VALUES (?, 'Same Duplicate Co', NULL, '{}', ?, ?, 1)`,
          `01DUPCOMPANY0000000000${String(i).padStart(4, "0")}`,
          now,
          now,
        );
      }
    });
    const res = await api(`/w/${ws}/duplicates/companies`, { session: owner });
    expect(res.status).toBe(200);
    expect(res.json.groups[0]).toHaveLength(105);
  });
});

describe("MCP, enrichment, and queue resilience", () => {
  it("handles empty MCP batches, JSON-RPC notifications, company_id validation, and create_quote default tax", async () => {
    const ws = await createWorkspace(owner, "MCP Edge Co");
    await api(`/w/${ws}/quote-settings`, { method: "PUT", body: { default_tax_bp: 750 }, session: owner });
    const d = (await api(`/w/${ws}/deals`, { body: { name: "MCP Deal" }, session: owner })).json;
    const key = (await api(`/w/${ws}/api-keys`, { body: { name: "McpKey", role: "member" }, session: owner })).json.key as string;

    const empty = await bearer(key, `/w/${ws}/mcp`, { method: "POST", body: "[]" });
    expect(empty.status).toBe(400);
    expect(((await empty.json()) as any).error.code).toBe(-32600);

    const notif = await bearer(key, `/w/${ws}/mcp`, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", method: "ping" }) });
    expect(notif.status).toBe(202);

    const badCid = await bearer(key, `/w/${ws}/mcp`, {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search_public_records", arguments: { company_id: "not-a-ulid" } } }),
    });
    expect(((await badCid.json()) as any).result.isError).toBe(true);

    const qRes = await bearer(key, `/w/${ws}/mcp`, {
      method: "POST",
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "create_quote", arguments: { deal_id: d.id, lines: [{ name: "Setup", quantity: 1, unit_price: 50 }] } },
      }),
    });
    const qBody = (await qRes.json()) as any;
    expect(qBody.result.isError).toBeUndefined();
    const created = JSON.parse(qBody.result.content[0].text);
    const fetched = (await api(`/w/${ws}/quotes/${created.id}`, { session: owner })).json;
    expect(fetched.tax_bp).toBe(750);
  });

  it("survives malformed redirects in safeGet and malformed percent-encoding in parseHomepage", async () => {
    const res = await safeGet("https://acme.example/", (async () => new Response(null, { status: 302, headers: { location: "http://[::1" } })) as typeof fetch);
    expect(res).toBeNull();

    const parsed = await parseHomepage(
      `<html><body><a href="mailto:%ZZbad@acme.example">Email</a><a href="tel:%ZZ123">Call</a></body></html>`,
      "https://acme.example/",
    );
    expect(parsed.profile.url).toBe("https://acme.example/");
  });

  it("treats 3xx webhook responses as permanent and fetches live webhook config during queue delivery", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "https://other.example/" } }));
    const r302 = await post({
      kind: "webhook",
      workspace_id: wid,
      webhook_id: "wh1",
      url: "https://hooks.example.com/crm",
      secret: "whsec_test",
      event: { id: "e1", type: "companies.created", occurred_at: "", workspace_id: wid, object_id: "c1", actor_id: null, changes: {}, record: {} },
    });
    expect(r302.ok).toBe(false);
    expect(r302.permanent).toBe(true);

    // Disabled webhook is skipped cleanly without calling fetch
    const hook = (await api(w("/webhooks"), { body: { url: "https://hooks.example.com/live", events: ["companies.created"] }, session: owner })).json;
    await api(w(`/webhooks/${hook.id}`), { method: "PATCH", body: { enabled: false }, session: owner });
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    fetchSpy.mockClear();
    let acked = false;
    const msg: Message<QueueMessage> = {
      id: "m1",
      timestamp: new Date(),
      attempts: 1,
      body: {
        kind: "webhook",
        workspace_id: wid,
        webhook_id: hook.id,
        event: { id: "e2", type: "companies.created", occurred_at: "", workspace_id: wid, object_id: "c1", actor_id: null, changes: {}, record: {} },
      },
      ack: () => void (acked = true),
      retry: () => {
        throw new Error("should not retry disabled webhook");
      },
    };
    await handleQueue({ queue: "crm-jobs", messages: [msg], ackAll() {}, retryAll() {} } as unknown as MessageBatch<QueueMessage>, env);
    expect(acked).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
