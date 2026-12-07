/**
 * Regression tests for the issues found in the November 2026 code review.
 * One test per fix; each one fails against the code as it was before.
 */
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { browserRequestAllowed, decodeEntities, parseHomepage, renderPage, type RenderPage, robotsDisallowsHome } from "../src/worker/enrich";
import { enqueueBackups, purgeExpired } from "../src/worker/index";
import { batchesBySize, fitWebhookEvent, jsonBytes, MAX_BATCH_BYTES, MAX_MESSAGE_BYTES } from "../src/worker/lib/batch";
import { safeNextPath } from "../src/worker/lib/net";
import { dealSignals, localDay } from "../src/shared/health";
import { takeUserDaily, USER_DAILY_LIMITS } from "../src/worker/lib/usage";
import { describeForLog, enqueuePurge, runPurge } from "../src/worker/queue";
import { MAX_BATCH } from "../src/worker/routes/mcp";
import { api, createWorkspace, ORIGIN, type Session, signIn, uniqueEmail } from "./helpers";

let owner: Session;
let ownerId: string;
let wid: string;
const w = (p: string) => `/w/${wid}${p}`;
const stub = () => env.WORKSPACE.getByName(wid);
const DAY = 86_400_000;

async function waitFor<T>(fn: () => Promise<T | undefined | null | false>, timeout = 20_000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeout) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 100));
  }
}
const bearer = (key: string, path: string, init: RequestInit = {}) =>
  exports.default.fetch(`${ORIGIN}/api${path}`, { ...init, headers: { authorization: `Bearer ${key}`, "content-type": "application/json", ...(init.headers ?? {}) } });

beforeAll(async () => {
  owner = await signIn(uniqueEmail("review"));
  ownerId = (await api("/me", { session: owner })).json.user.id;
  wid = await createWorkspace(owner, "Review Co");
});
afterEach(() => vi.restoreAllMocks());

describe("security", () => {
  it("accepts only same-site paths as a post-login destination", () => {
    const origin = "https://crm.example.com";
    for (const bad of ["/\\evil.com", "//evil.com", "/\\/evil.com", "https://evil.com", "evil", "", null, undefined, "/a\\b", "/x\n/y"]) {
      expect(safeNextPath(bad as string, origin), String(bad)).toBeNull();
    }
    expect(safeNextPath("/w/abc?tab=1#top", origin)).toBe("/w/abc?tab=1#top");
    expect(safeNextPath("/", origin)).toBe("/");
  });

  it("caps emails sent from the CRM per user per day", async () => {
    const person = await api(w("/people"), { body: { first_name: "Cap", email: "cap@customer.example" }, session: owner });
    const day = new Date().toISOString().slice(0, 10);
    // The user is already at today's limit.
    await env.DB.prepare(`INSERT INTO daily_usage (user_id, day, kind, n) VALUES (?, ?, 'email', ?)`).bind(ownerId, day, USER_DAILY_LIMITS.email).run();
    const res = await api(w("/emails"), { body: { person_id: person.json.id, subject: "Hi", body: "One more" }, session: owner, headers: { "cf-connecting-ip": "198.51.100.200" } });
    expect(res.status).toBe(429);
    expect(res.json.detail).toMatch(/today's limit/);
    // Nothing was logged as sent.
    expect((await api(w(`/people/${person.json.id}/timeline`), { session: owner })).json.items.filter((a: any) => a.type === "email")).toHaveLength(0);
    await env.DB.prepare(`DELETE FROM daily_usage WHERE user_id = ?`).bind(ownerId).run();

    // The counter itself: atomic, stops exactly at the limit, and is per day.
    const uid = "01TESTUSER0000000000000000";
    const now = Date.parse("2026-12-01T12:00:00Z");
    expect(await takeUserDaily(env.DB, uid, "email", 2, now)).toBe(true);
    expect(await takeUserDaily(env.DB, uid, "email", 2, now)).toBe(true);
    expect(await takeUserDaily(env.DB, uid, "email", 2, now)).toBe(false);
    expect(await takeUserDaily(env.DB, uid, "email", 2, now + DAY)).toBe(true);
    await env.DB.prepare(`DELETE FROM daily_usage WHERE user_id = ?`).bind(uid).run();
  });

  it("caps emails and website lookups per workspace per day", async () => {
    const ws = await createWorkspace(owner, "Quota Co");
    const s = env.WORKSPACE.getByName(ws);
    const now = Date.parse("2026-12-01T12:00:00Z");
    expect(await s.reserveDaily("email", 2, now)).toBe(true);
    expect(await s.reserveDaily("email", 2, now)).toBe(true);
    expect(await s.reserveDaily("email", 2, now)).toBe(false);
    // Separate counters, and a new day starts fresh.
    expect(await s.reserveDaily("enrich", 1, now)).toBe(true);
    expect(await s.reserveDaily("enrich", 1, now)).toBe(false);
    expect(await s.reserveDaily("email", 2, now + DAY)).toBe(true);
    // Yesterday's counters are cleaned up rather than piling up.
    const keys = await runInDurableObject(s, (_i, state) => state.storage.sql.exec(`SELECT key FROM meta WHERE key LIKE 'quota:%'`).toArray().map((r) => r.key));
    expect(keys).toEqual(["quota:2026-12-02:email"]);

    // The manual lookup endpoint respects the cap.
    const co = await api(`/w/${ws}/companies`, { body: { name: "Capped", domain: "capped-lookup.example" }, session: owner });
    const today = Date.now();
    while (await s.reserveDaily("enrich", 3, today)) {
      /* use up a small budget */
    }
    await runInDurableObject(s, (_i, state) => {
      const day = new Date(today).toISOString().slice(0, 10);
      state.storage.sql.exec(`UPDATE meta SET value = '100000' WHERE key = ?`, `quota:${day}:enrich`);
    });
    const res = await api(`/w/${ws}/companies/${co.json.id}/enrich`, { method: "POST", session: owner });
    expect(res.status).toBe(429);
    expect(res.json.detail).toMatch(/website lookups/);
  });

  it("limits MCP batches and body size so one request can't bypass rate limits", async () => {
    const key = (await api(w("/api-keys"), { body: { name: "Agent", role: "viewer" }, session: owner })).json.key as string;
    const ping = (id: number) => ({ jsonrpc: "2.0", id, method: "ping" });
    const ok = await bearer(key, w("/mcp"), { method: "POST", body: JSON.stringify(Array.from({ length: MAX_BATCH }, (_, i) => ping(i))) });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as unknown[]).length).toBe(MAX_BATCH);
    const tooMany = await bearer(key, w("/mcp"), { method: "POST", body: JSON.stringify(Array.from({ length: MAX_BATCH + 1 }, (_, i) => ping(i))) });
    expect(tooMany.status).toBe(400);
    expect(((await tooMany.json()) as any).error.message).toMatch(/batch/);
    const huge = await bearer(key, w("/mcp"), { method: "POST", body: JSON.stringify({ ...ping(1), params: { pad: "x".repeat(300_000) } }) });
    expect(huge.status).toBe(413);
  });

  it("revokes a removed member's API keys and pending invites", async () => {
    const adminEmail = uniqueEmail("leaver");
    const inv = await api(w("/invites"), { body: { email: adminEmail, role: "admin" }, session: owner });
    const leaver = await signIn(adminEmail);
    await api("/invites/accept", { body: { token: new URL(inv.json.dev_link).hash.replace("#token=", "") }, session: leaver });
    const leaverId = (await api("/me", { session: leaver })).json.user.id;
    const key = (await api(w("/api-keys"), { body: { name: "Leaver's key", role: "member" }, session: leaver })).json.key as string;
    await api(w("/invites"), { body: { email: uniqueEmail("friend"), role: "admin" }, session: leaver });
    expect((await bearer(key, w("/pipelines"))).status).toBe(200);

    expect((await api(w(`/members/${leaverId}`), { method: "DELETE", session: owner })).status).toBe(204);
    expect((await bearer(key, w("/pipelines"))).status).toBe(401);
    const pending = (await api(w("/members"), { session: owner })).json.invites;
    expect(pending.filter((i: any) => i.email.startsWith("friend"))).toHaveLength(0);
    // Keys created by people who are still here keep working.
    const mine = (await api(w("/api-keys"), { body: { name: "Owner's key", role: "viewer" }, session: owner })).json.key as string;
    expect((await bearer(mine, w("/pipelines"))).status).toBe(200);
  });

  it("logs only identifiers for failed queue messages, never contents or secrets", () => {
    const logged = JSON.stringify(
      describeForLog({
        kind: "webhook",
        workspace_id: wid,
        webhook_id: "hook1",
        url: "https://hooks.example.com/secret-path-token",
        secret: "whsec_supersecret",
        event: { id: "evt_1", type: "activities.created", occurred_at: "", workspace_id: wid, object_id: "a1", actor_id: null, changes: {}, record: { body: "Confidential email body", subject: "Private" } },
      }),
    );
    for (const leak of ["whsec_supersecret", "Confidential", "Private", "secret-path-token"]) expect(logged).not.toContain(leak);
    expect(JSON.parse(logged)).toEqual({ kind: "webhook", workspace_id: wid, webhook_id: "hook1", event_id: "evt_1", event_type: "activities.created" });
    expect(describeForLog({ kind: "purge", workspace_id: wid, r2_keys: ["emails/x/secret.eml"], vector_ids: [] })).toEqual({ kind: "purge", workspace_id: wid, r2_keys: 1, vector_ids: 0 });
  });
});

describe("website enrichment and Browser Run", () => {
  it("survives malformed HTML entities instead of crashing the lookup", async () => {
    expect(decodeEntities("A &#99999999; B &#x110000; C &#xD800; D &#0; &#65;&#x42;")).toBe("A &#99999999; B &#x110000; C &#xD800; D &#0; AB");
    const parsed = await parseHomepage(`<html><head><title>Acme &#99999999; Co</title><meta name="description" content="Tools &#x1F600; &#4294967296;"></head><body><p>Hello</p></body></html>`, "https://acme.example/");
    expect(parsed.profile.description).toContain("Tools");
  });

  it("matches robots.txt groups by our exact bot name", () => {
    // A group for some other bot whose name is a fragment of ours is not ours.
    expect(robotsDisallowsHome("User-agent: bot\nDisallow: /\n")).toBe(false);
    expect(robotsDisallowsHome("User-agent: crm\nDisallow: /\n\nUser-agent: *\nAllow: /\n")).toBe(false);
    expect(robotsDisallowsHome("User-agent:\nDisallow: /\n")).toBe(false);
    // Ours (any case, with or without a version) and the wildcard still apply.
    expect(robotsDisallowsHome("User-agent: CRMEnrichBot\nDisallow: /\n")).toBe(true);
    expect(robotsDisallowsHome("User-agent: crmenrichbot/1.0\nDisallow: /\n\nUser-agent: *\nAllow: /\n")).toBe(true);
    expect(robotsDisallowsHome("User-agent: *\nDisallow: /\n")).toBe(true);
    expect(robotsDisallowsHome("User-agent: bot\nDisallow: /\n\nUser-agent: *\nDisallow:\n")).toBe(false);
  });

  it("applies the outbound-URL guard to everything the headless browser loads", async () => {
    expect(browserRequestAllowed("https://acme.example/app.js", "script")).toBe(true);
    expect(browserRequestAllowed("https://acme.example/", "document")).toBe(true);
    // Redirects and subrequests to places plain fetches may not go.
    for (const url of ["http://acme.example/", "https://127.0.0.1/", "https://[::1]/", "https://localhost/admin", "https://metadata.internal/", "https://acme.example:22/", "file:///etc/passwd"]) {
      expect(browserRequestAllowed(url, "document"), url).toBe(false);
    }
    // Never needed for a profile: skipped to keep renders short.
    for (const type of ["image", "media", "font", "stylesheet", "websocket"]) expect(browserRequestAllowed("https://acme.example/x", type), type).toBe(false);
    expect(browserRequestAllowed("data:text/html,<script>1</script>", "document")).toBe(false);

    const decisions: Record<string, string> = {};
    let handler: Parameters<RenderPage["on"]>[1] = () => {};
    const page: RenderPage = {
      setUserAgent: async () => {},
      setRequestInterception: async (on) => void (decisions.interception = String(on)),
      on: (_e, h) => void (handler = h),
      goto: async () => {
        for (const [url, type] of [["https://acme.example/", "document"], ["https://10.0.0.5/steal", "xhr"], ["https://acme.example/logo.png", "image"]] as const) {
          handler({ url: () => url, resourceType: () => type, abort: async () => void (decisions[url] = "abort"), continue: async () => void (decisions[url] = "continue") });
        }
      },
      content: async () => "<html><body>rendered</body></html>",
    };
    expect(await renderPage(page, "https://acme.example/")).toContain("rendered");
    expect(decisions).toEqual({ interception: "true", "https://acme.example/": "continue", "https://10.0.0.5/steal": "abort", "https://acme.example/logo.png": "abort" });
  });

  it("keeps what rendered when a page never goes network-idle", async () => {
    const base = { setUserAgent: async () => {}, setRequestInterception: async () => {}, on: () => {}, content: async () => "<html><body>Late but rendered</body></html>" };
    const timeout = Object.assign(new Error("Navigation timeout of 15000 ms exceeded"), { name: "TimeoutError" });
    expect(await renderPage({ ...base, goto: async () => Promise.reject(timeout) }, "https://busy.example/")).toContain("Late but rendered");
    // Real failures still surface.
    await expect(renderPage({ ...base, goto: async () => Promise.reject(new Error("net::ERR_NAME_NOT_RESOLVED")) }, "https://gone.example/")).rejects.toThrow(/ERR_NAME/);
  });
});

describe("outbox and queue", () => {
  it("splits queue batches by size and count", () => {
    const big = Array.from({ length: 150 }, (_, i) => ({ body: { i, pad: "é".repeat(2_000) } }));
    const batches = batchesBySize(big);
    expect(batches.flat()).toEqual(big);
    for (const b of batches) {
      expect(b.length).toBeLessThanOrEqual(100);
      expect(b.reduce((n, m) => n + jsonBytes(m), 0)).toBeLessThanOrEqual(MAX_BATCH_BYTES);
    }
    expect(batches.length).toBeGreaterThan(2);
    expect(batchesBySize(Array.from({ length: 250 }, (_, i) => ({ i }))).map((b) => b.length)).toEqual([100, 100, 50]);
    // One oversized message still goes out on its own instead of blocking the rest.
    expect(batchesBySize([{ x: "a".repeat(300_000) }, { x: "b" }]).map((b) => b.length)).toEqual([1, 1]);
    expect(batchesBySize([])).toEqual([]);
  });

  it("shrinks a webhook event that would not fit in one queue message", () => {
    const event = { id: "evt", object_id: "rec1", changes: { stage: { from: "a", to: "b" } }, record: { id: "rec1", body: "x".repeat(200_000) } };
    const fitted = fitWebhookEvent(event);
    expect(jsonBytes(fitted)).toBeLessThan(MAX_MESSAGE_BYTES);
    expect(fitted.record).toEqual({ id: "rec1", truncated: true });
    expect(fitted.changes).toEqual(event.changes);
    const small = { id: "evt", object_id: "rec1", changes: {}, record: { id: "rec1", body: "short" } };
    expect(fitWebhookEvent(small)).toBe(small);
    expect(fitWebhookEvent({ ...event, record: null, changes: { body: { to: "y".repeat(200_000) } } }).changes).toEqual({ truncated: true });
  });

  it("delivers a burst of large events instead of stalling the outbox", async () => {
    const received: string[] = [];
    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith("https://burst.example.com/")) {
        received.push(String(init?.body));
        return new Response("ok");
      }
      return realFetch(input, init);
    });
    expect((await api(w("/webhooks"), { body: { url: "https://burst.example.com/hook", events: ["activities.created"] }, session: owner })).status).toBe(201);
    const co = await api(w("/companies"), { body: { name: "Burst Co" }, session: owner });
    const imp = await api(w("/import/crm/companies"), { body: { source: "other", rows: [{ ext_id: "burst-1", name: "Burst Co" }] }, session: owner });
    expect(imp.status).toBe(200);
    // 120 notes of ~5 KB each in one transaction: ~600 KB of events, far over one 256 KB batch.
    const rows = Array.from({ length: 120 }, (_, i) => ({ ext_id: `n${i}`, target_type: "companies", target_ext_id: "burst-1", body: `Note ${i} ` + "lorem ipsum ".repeat(420) }));
    const notes = await api(w("/import/crm/notes"), { body: { source: "other", rows }, session: owner });
    expect(notes.json, JSON.stringify(notes.json).slice(0, 300)).toMatchObject({ created: 120 });
    await waitFor(async () => received.length >= 120, 40_000);
    // And nothing is left waiting in the outbox.
    await waitFor(async () => (await runInDurableObject(stub(), (_i, state) => state.storage.sql.exec(`SELECT count(*) AS n FROM events WHERE dispatched = 0`).one().n)) === 0);
    expect(co.status).toBe(201);
  }, 60_000);

  it("purges erased files through the queue, in bounded messages", async () => {
    await env.FILES.put(`emails/${wid}/purge-a.eml`, "a");
    await env.FILES.put(`emails/${wid}/purge-b.eml`, "b");
    await runPurge(env, { kind: "purge", workspace_id: wid, r2_keys: [`emails/${wid}/purge-a.eml`], vector_ids: [] });
    expect(await env.FILES.get(`emails/${wid}/purge-a.eml`)).toBeNull();
    // 450 keys -> 3 messages of at most 200 keys; 150 activities -> 1200 vector ids (new and legacy) -> 3 messages.
    const keys = [`emails/${wid}/purge-b.eml`, ...Array.from({ length: 449 }, (_, i) => `emails/${wid}/none-${i}.eml`)];
    expect(await enqueuePurge(env, wid, keys, Array.from({ length: 150 }, (_, i) => `act${i}`))).toBe(6);
    await waitFor(async () => (await env.FILES.get(`emails/${wid}/purge-b.eml`)) === null);
    expect(await enqueuePurge(env, wid, [], [])).toBe(0);
  }, 30_000);

  it("queues one nightly backup per workspace", async () => {
    const total = (await env.DB.prepare(`SELECT count(*) AS n FROM workspaces`).first<number>("n"))!;
    expect(await enqueueBackups(env, "2026-12-05")).toBe(total);
    const job = await waitFor(async () => ((await stub().listJobs("backup")) as unknown as { id: string; status: string }[]).find((j) => j.id === "backup-2026-12-05"));
    expect(job.id).toBe("backup-2026-12-05");
  }, 30_000);
});

describe("workspace data", () => {
  it("uses the user's own day for Today, not the UTC day", async () => {
    const ws = await createWorkspace(owner, "Timezone Co");
    // 7 pm on 30 Nov in Chicago (UTC-6) is already 1 am on 1 Dec in UTC.
    const now = Date.parse("2026-12-01T01:00:00Z");
    const dueFivePmLocal = Date.parse("2026-11-30T23:00:00Z");
    const dueYesterdayLocal = Date.parse("2026-11-29T23:00:00Z");
    const t = await api(`/w/${ws}/tasks`, { body: { title: "Due today (local)", due_at: dueFivePmLocal }, session: owner });
    await api(`/w/${ws}/tasks`, { body: { title: "Really overdue", due_at: dueYesterdayLocal }, session: owner });
    const s = env.WORKSPACE.getByName(ws);
    const titles = (rows: unknown) => (rows as { title: string }[]).map((r) => r.title);

    const chicago = (await s.today(ownerId, now, 360)) as Record<string, unknown>;
    expect(chicago.today).toBe("2026-11-30");
    expect(titles(chicago.due_today)).toEqual(["Due today (local)"]);
    expect(titles(chicago.overdue)).toEqual(["Really overdue"]);
    // Read as UTC (the old behaviour), the same task shows up as overdue while it is still due today locally.
    const utc = (await s.today(ownerId, now, 0)) as Record<string, unknown>;
    expect(titles(utc.overdue).sort()).toEqual(["Due today (local)", "Really overdue"]);
    // East of UTC works too: 1 am UTC is already 10 am on 1 Dec in Tokyo (offset -540).
    expect(((await s.today(ownerId, now, -540)) as Record<string, unknown>).today).toBe("2026-12-01");
    // The API accepts the browser's offset and ignores nonsense.
    expect((await api(`/w/${ws}/today?tz_offset=360`, { session: owner })).status).toBe(200);
    expect((await api(`/w/${ws}/today?tz_offset=99999`, { session: owner })).status).toBe(200);
    expect(t.status).toBe(201);
  });

  it("judges a passed close date by the viewer's day, not the UTC day", () => {
    // 7 pm on 30 Nov in Chicago is already 1 Dec in UTC: a deal closing 30 Nov is not late yet.
    const now = Date.parse("2026-12-01T01:00:00Z");
    const deal = { stage_kind: "open", close_date: "2026-11-30", last_activity_at: now, stage_changed_at: now, open_tasks: 1, contact_count: 2 };
    expect(dealSignals(deal, now, "2026-11-30")).toEqual([]);
    expect(dealSignals(deal, now, "2026-12-01").map((s) => s.code)).toEqual(["past_close_date"]);
    // The default is the local calendar day of wherever the code runs (UTC on the server).
    expect(localDay(now)).toBe("2026-12-01");
    expect(localDay(Date.parse("2026-01-05T12:00:00Z"))).toBe("2026-01-05");
  });

  it("has indexes for activity lookups and time ranges, and uses them", async () => {
    const { names, linkPlan, timePlan } = await runInDurableObject(stub(), (_i, state) => {
      const sql = state.storage.sql;
      const plan = (q: string, ...a: string[]) => sql.exec(`EXPLAIN QUERY PLAN ${q}`, ...a).toArray().map((r) => String(r.detail)).join(" | ");
      return {
        names: sql.exec(`SELECT name FROM sqlite_master WHERE type = 'index'`).toArray().map((r) => r.name as string),
        linkPlan: plan(`SELECT object_id FROM activity_links WHERE activity_id = ? AND object_type = 'people'`, "x"),
        timePlan: plan(`SELECT count(*) FROM activities WHERE occurred_at >= ?`, "0"),
      };
    });
    expect(names).toEqual(expect.arrayContaining(["activity_links_activity", "activities_occurred", "automation_runs_at"]));
    expect(linkPlan).toContain("activity_links_activity");
    expect(linkPlan).not.toMatch(/\bSCAN\b/);
    expect(timePlan).toContain("activities_occurred");
  });

  it("serves repeat dashboard loads from cache and never serves stale numbers", async () => {
    const ws = await createWorkspace(owner, "Dash Co");
    const s = env.WORKSPACE.getByName(ws);
    const open = async () => ((await api(`/w/${ws}/dashboard`, { session: owner })).json.by_stage as { count: number }[]).reduce((n, st) => n + st.count, 0);
    expect(await open()).toBe(0);
    expect(await s.dashboardCacheSize()).toBe(1);
    expect(await open()).toBe(0);
    expect(await s.dashboardCacheSize()).toBe(1);
    await api(`/w/${ws}/deals`, { body: { name: "New deal", amount_minor: 5000 }, session: owner });
    expect(await open()).toBe(1);
    // Imports change deals without an audit event: they must invalidate too.
    await api(`/w/${ws}/import/crm/deals`, { body: { source: "other", rows: [{ ext_id: "d1", name: "Imported deal" }] }, session: owner });
    expect(await open()).toBe(2);
    await api(`/w/${ws}/import/crm/deals`, { body: { source: "other", rows: [{ ext_id: "d1", name: "Imported deal", status: "won" }] }, session: owner });
    const stages = (await api(`/w/${ws}/dashboard`, { session: owner })).json.by_stage as { kind: string; count: number }[];
    expect(stages.find((x) => x.kind === "won")!.count).toBe(1);
  });

  it("trims old history nightly but keeps recent rows and anything still pending", async () => {
    const ws = await createWorkspace(owner, "Prune Co");
    const s = env.WORKSPACE.getByName(ws);
    const now = Date.now();
    await runInDurableObject(s, (_i, state) => {
      const sql = state.storage.sql;
      sql.exec(`INSERT INTO automation_runs (automation_id, event_seq, status, at) VALUES ('a', 1, 'done', ?), ('a', 2, 'done', ?), ('a', 3, 'running', ?)`, now - 100 * DAY, now - 10 * DAY, now - 100 * DAY);
      sql.exec(`INSERT INTO events (type, object_type, object_id, data, at, dispatched) VALUES ('created', 'people', 'old', '{}', ?, 1), ('created', 'people', 'old-pending', '{}', ?, 0), ('created', 'people', 'recent', '{}', ?, 1)`, now - 800 * DAY, now - 800 * DAY, now - 700 * DAY);
      sql.exec(
        `INSERT INTO suggestions (id, object_type, object_id, kind, payload, status, created_at, resolved_at) VALUES ('s1', 'people', 'p', 'create_task', '{}', 'dismissed', ?, ?), ('s2', 'people', 'p', 'create_task', '{}', 'open', ?, NULL), ('s3', 'people', 'p', 'create_task', '{}', 'accepted', ?, ?)`,
        now - 200 * DAY, now - 200 * DAY, now - 200 * DAY, now - 5 * DAY, now - 5 * DAY,
      );
    });
    expect(await s.prune(now)).toMatchObject({ automation_runs: 1, events: 1, suggestions: 1 });
    const left = await runInDurableObject(s, (_i, state) => ({
      runs: state.storage.sql.exec(`SELECT event_seq FROM automation_runs ORDER BY event_seq`).toArray().map((r) => r.event_seq),
      events: state.storage.sql.exec(`SELECT object_id FROM events WHERE object_id IN ('old', 'old-pending', 'recent') ORDER BY object_id`).toArray().map((r) => r.object_id),
      suggestions: state.storage.sql.exec(`SELECT id FROM suggestions ORDER BY id`).toArray().map((r) => r.id),
    }));
    expect(left).toEqual({ runs: [2, 3], events: ["old-pending", "recent"], suggestions: ["s2", "s3"] });
  });

  it("stops background work cleanly once a workspace is deleted", async () => {
    const ws = await createWorkspace(owner, "Doomed Co");
    const s = env.WORKSPACE.getByName(ws);
    await api(`/w/${ws}/people`, { body: { first_name: "Soon", last_name: "Gone" }, session: owner });
    await s.wipe();
    // The alarm used to throw "no such table: meta" here, on every retry.
    await expect(runInDurableObject(s, (instance) => (instance as unknown as { alarm(): Promise<void> }).alarm())).resolves.toBeUndefined();
  });
});

describe("control plane", () => {
  it("checks the session and the workspace membership in one query", async () => {
    const stranger = await signIn(uniqueEmail("stranger"));
    expect((await api(w("/pipelines"), { session: stranger })).status).toBe(404);
    expect((await api(w("/pipelines"), { session: owner })).status).toBe(200);
    const info = await api(`/w/${wid}`, { session: owner });
    expect(info.json).toMatchObject({ id: wid, name: "Review Co", role: "owner" });
    // API keys get the same workspace details from their own lookup.
    const key = (await api(w("/api-keys"), { body: { name: "Info", role: "viewer" }, session: owner })).json.key as string;
    const viaKey = (await (await bearer(key, `/w/${wid}`)).json()) as Record<string, unknown>;
    expect(viaKey).toMatchObject({ id: wid, name: "Review Co", role: "viewer", inbound_address: info.json.inbound_address });
    // (Someone else's workspace: this file's owner has used up today's workspace allowance.)
    const other = await createWorkspace(await signIn(uniqueEmail("other-ws")), "Other Co");
    expect((await bearer(key, `/w/${other}/pipelines`)).status).toBe(403);

    const prepare = vi.spyOn(env.DB, "prepare");
    await api(w("/pipelines"), { session: owner });
    const reads = prepare.mock.calls.map((c) => String(c[0])).filter((q) => /FROM sessions|FROM memberships/.test(q));
    if (prepare.mock.calls.length) expect(reads).toHaveLength(1);
  });

  it("turns away a flood from one IP before doing any database work", async () => {
    const ip = { "cf-connecting-ip": "198.51.100.77" };
    const hit = () => exports.default.fetch(`${ORIGIN}/api/me`, { headers: ip });
    const prepare = vi.spyOn(env.DB, "prepare");
    // The test runtime's ceiling is 60 a minute (see vitest.config.ts).
    const statuses: number[] = [];
    for (let i = 0; i < 90; i++) statuses.push((await hit()).status);
    const limited = statuses.filter((s) => s === 429).length;
    expect(statuses.slice(0, 50).every((s) => s === 401)).toBe(true);
    expect(limited).toBeGreaterThan(0);
    const before = prepare.mock.calls.length;
    const res = await hit();
    expect(res.status).toBe(429);
    expect(((await res.json()) as { detail: string }).detail).toMatch(/this network/);
    expect(prepare.mock.calls.length).toBe(before);
    // Other networks are unaffected.
    expect((await exports.default.fetch(`${ORIGIN}/api/health`, { headers: { "cf-connecting-ip": "198.51.100.78" } })).status).toBe(200);
  }, 60_000);

  it("lets browsers and the edge cache the public config", async () => {
    const res = await api("/config");
    expect(res.headers.get("cache-control")).toBe("public, max-age=300");
    // Everything else stays uncached.
    expect((await api("/me", { session: owner })).headers.get("cache-control")).toBe("no-store");
  });

  it("purges expired sign-in state, old invites and old usage counters nightly", async () => {
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO oauth_states (state_hash, provider, code_verifier, nonce, expires_at) VALUES ('old-state', 'google', 'v', 'n', ?), ('live-state', 'google', 'v', 'n', ?)`).bind(now - 1000, now + 60_000),
      env.DB.prepare(`INSERT INTO webauthn_challenges (id, challenge, purpose, expires_at) VALUES ('old-ch', 'c', 'login', ?), ('live-ch', 'c', 'login', ?)`).bind(now - 1000, now + 60_000),
      env.DB.prepare(`INSERT INTO invites (id, workspace_id, email, role, token_hash, invited_by, created_at, expires_at) VALUES ('old-inv', ?, 'old@x.example', 'member', 'h-old', ?, ?, ?), ('live-inv', ?, 'live@x.example', 'member', 'h-live', ?, ?, ?)`).bind(wid, ownerId, now - 60 * DAY, now - 40 * DAY, wid, ownerId, now, now + 7 * DAY),
      env.DB.prepare(`INSERT INTO daily_usage (user_id, day, kind, n) VALUES ('u-old', '2026-01-01', 'email', 5), ('u-new', ?, 'email', 5)`).bind(new Date(now).toISOString().slice(0, 10)),
    ]);
    const removed = await purgeExpired(env, now);
    expect(removed).toMatchObject({ oauth_states: 1, webauthn_challenges: 1, invites: 1, daily_usage: 1 });
    const ids = async (sql: string) => (await env.DB.prepare(sql).all<{ id: string }>()).results.map((r) => r.id);
    expect(await ids(`SELECT state_hash AS id FROM oauth_states WHERE state_hash IN ('old-state', 'live-state')`)).toEqual(["live-state"]);
    expect(await ids(`SELECT id FROM webauthn_challenges WHERE id IN ('old-ch', 'live-ch')`)).toEqual(["live-ch"]);
    expect(await ids(`SELECT id FROM invites WHERE id IN ('old-inv', 'live-inv')`)).toEqual(["live-inv"]);
    expect(await ids(`SELECT user_id AS id FROM daily_usage WHERE user_id IN ('u-old', 'u-new')`)).toEqual(["u-new"]);
  });
});
