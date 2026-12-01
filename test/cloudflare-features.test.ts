/** Tests for the Cloudflare features added after the review: job queue, browser reuse, D1 sessions, rewind. */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { type BrowserLauncher, openBrowser } from "../src/worker/enrich";
import { DB_BOOKMARK_COOKIE, sessionConstraint, withDbSession } from "../src/worker/lib/db";
import { api, createWorkspace, type Session, signIn, uniqueEmail } from "./helpers";

let owner: Session;
let wid: string;
const w = (p: string) => `/w/${wid}${p}`;

beforeAll(async () => {
  owner = await signIn(uniqueEmail("cf"));
  wid = await createWorkspace(owner, "Features Co");
});

describe("job queue", () => {
  it("sends background jobs to their own queue, apart from webhook deliveries", async () => {
    const ws = await createWorkspace(owner, "Queues Co");
    const sent = { events: [] as string[], jobs: [] as string[] };
    await api(`/w/${ws}/webhooks`, { body: { url: "https://queues.example.com/hook", events: ["*"] }, session: owner });
    await runInDurableObject(env.WORKSPACE.getByName(ws), async (instance, state) => {
      const i = instance as unknown as { env: Env; alarm(): Promise<void> };
      const record = (list: string[]) => ({ sendBatch: async (b: { body: { kind: string } }[]) => void list.push(...b.map((m) => m.body.kind)), send: async (m: { kind: string }) => void list.push(m.kind) });
      i.env = { ...i.env, ENRICHMENT: "on", EVENTS: record(sent.events) as never, JOBS: record(sent.jobs) as never };
      // A company with a real-looking domain: one webhook delivery and one website lookup.
      state.storage.sql.exec(`UPDATE events SET dispatched = 1`);
      state.storage.sql.exec(`INSERT INTO companies (id, name, domain, created_at, updated_at) VALUES ('01TESTCOMPANY0000000000000', 'Split', 'split-queues.io', 1, 1)`);
      state.storage.sql.exec(`INSERT INTO events (type, object_type, object_id, data, at) VALUES ('created', 'companies', '01TESTCOMPANY0000000000000', '{}', 1)`);
      await i.alarm();
    });
    expect(sent.events).toEqual(["webhook"]);
    expect(sent.jobs).toEqual(["enrich"]);
  });
});

describe("Browser Run session reuse", () => {
  const launcher = (over: Partial<BrowserLauncher<string>>): BrowserLauncher<string> => ({
    sessions: async () => [],
    connect: async (_b, id) => `connected:${id}`,
    launch: async (_b, o) => `launched:${o.keep_alive}`,
    ...over,
  });

  it("reconnects to an idle browser instead of starting a new one", async () => {
    const r = await openBrowser(launcher({ sessions: async () => [{ sessionId: "busy", connectionId: "c1" }, { sessionId: "idle" }] }), {});
    expect(r).toEqual({ browser: "connected:idle", reused: true });
  });

  it("starts a browser that stays warm when none is free, or when reconnecting fails", async () => {
    expect(await openBrowser(launcher({ sessions: async () => [{ sessionId: "busy", connectionId: "c1" }] }), {})).toEqual({ browser: "launched:60000", reused: false });
    const taken = launcher({ sessions: async () => [{ sessionId: "a" }, { sessionId: "b" }], connect: async (_b, id) => (id === "a" ? Promise.reject(new Error("taken")) : `connected:${id}`) });
    expect(await openBrowser(taken, {})).toEqual({ browser: "connected:b", reused: true });
    const broken = launcher({ sessions: async () => Promise.reject(new Error("listing failed")) });
    expect((await openBrowser(broken, {})).reused).toBe(false);
  });
});

describe("D1 read replication sessions", () => {
  it("starts from the browser's bookmark only when it is well-formed", () => {
    expect(sessionConstraint(undefined)).toBe("first-unconstrained");
    expect(sessionConstraint("0000007b-0000b26e-00001538-0c3e87bb37b3db5cc52eedb93cd3b96b")).toBe("0000007b-0000b26e-00001538-0c3e87bb37b3db5cc52eedb93cd3b96b");
    for (const bad of ["first-primary", "x", "'; DROP TABLE users; --", "a".repeat(500)]) expect(sessionConstraint(bad)).toBe("first-unconstrained");
  });

  it("runs the request on one session and hands the new bookmark back as a cookie", async () => {
    const B1 = "00000001-00000000-00000000-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const B2 = "00000002-00000000-00000000-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const run = async (cookie: string | undefined, useCookie: boolean, bookmarkAfter: string | null) => {
      const opened: string[] = [];
      const session = { prepare: () => ({}), batch: async () => [], getBookmark: () => bookmarkAfter };
      const headers = new Headers();
      const c = {
        env: { DB: { withSession: (k: string) => (opened.push(k), session) } },
        req: { raw: new Request("https://crm.test/api/me", { headers: cookie ? { cookie: `${DB_BOOKMARK_COOKIE}=${cookie}` } : {} }), header: (n: string) => (n.toLowerCase() === "cookie" && cookie ? `${DB_BOOKMARK_COOKIE}=${cookie}` : undefined) },
        res: { status: 200 },
        header: (n: string, v: string) => headers.append(n, v),
      } as any;
      let usedSession = false;
      await withDbSession(c, async () => void (usedSession = c.env.DB === session), useCookie);
      return { opened, usedSession, setCookie: headers.get("set-cookie") };
    };
    const first = await run(undefined, true, B1);
    expect(first.opened).toEqual(["first-unconstrained"]);
    expect(first.usedSession).toBe(true);
    expect(first.setCookie).toMatch(new RegExp(`^${DB_BOOKMARK_COOKIE}=${B1};.*HttpOnly.*Secure`));
    // The next request asks for at least that version; an unchanged bookmark sets no cookie.
    const second = await run(B1, true, B1);
    expect(second.opened).toEqual([B1]);
    expect(second.setCookie).toBeNull();
    expect((await run(B1, true, B2)).setCookie).toContain(B2);
    // API-key clients keep no cookies and read from primary so revocations take effect immediately.
    const key = await run(B1, false, B2);
    expect(key.opened).toEqual(["first-primary"]);
    expect(key.setCookie).toBeNull();
  });

  it("keeps a user's own writes visible on their next request", async () => {
    const s = await signIn(uniqueEmail("ryow"));
    const ws = await createWorkspace(s, "Fresh Co");
    expect((await api(`/w/${ws}`, { session: s })).json.name).toBe("Fresh Co");
    await api(`/w/${ws}`, { method: "PATCH", body: { name: "Renamed Co" }, session: s });
    expect((await api(`/w/${ws}`, { session: s })).json.name).toBe("Renamed Co");
  });
});

describe("rewind (point-in-time recovery)", () => {
  const hour = 3_600_000;

  it("is owner-only, needs the workspace name, and only accepts the last 30 days", async () => {
    const adminEmail = uniqueEmail("admin");
    const inv = await api(w("/invites"), { body: { email: adminEmail, role: "admin" }, session: owner });
    const admin = await signIn(adminEmail);
    await api("/invites/accept", { body: { token: new URL(inv.json.dev_link).hash.replace("#token=", "") }, session: admin });
    const body = { to: Date.now() - hour, confirm_name: "Features Co" };
    expect((await api(w("/rewind"), { body, session: admin })).status).toBe(403);
    const key = (await api(w("/api-keys"), { body: { name: "k", role: "member" }, session: owner })).json.key as string;
    expect((await api(w("/rewind"), { body, headers: { authorization: `Bearer ${key}` } })).status).toBe(403);

    const bad = async (b: Record<string, unknown>) => (await api(w("/rewind"), { body: b, session: owner })).json;
    expect((await bad({ ...body, confirm_name: "wrong" })).detail).toMatch(/workspace name/);
    expect((await bad({ ...body, to: Date.now() + hour })).detail).toMatch(/in the past/);
    expect((await bad({ ...body, to: Date.now() - 31 * 24 * hour })).detail).toMatch(/30 days/);
    expect((await bad({ confirm_name: "Features Co" })).status).toBe(422);
    expect((await bad({ ...body, bookmark: "0000007b-0000b26e-00001538-0c3e87bb37b3db5cc52eedb93cd3b96b" })).status).toBe(422);
    expect((await bad({ bookmark: "not a bookmark", confirm_name: "Features Co" })).status).toBe(422);
  });

  it("restores, restarts, then silences old undelivered history and returns an undo bookmark", async () => {
    const ws = await createWorkspace(owner, "Rewind Co");
    const stub = env.WORKSPACE.getByName(ws);
    const calls: string[] = [];
    // The local runtime keeps no change log, so the platform calls are faked; everything around them is real.
    await runInDurableObject(stub, (instance, state) => {
      const i = instance as unknown as { ctx: DurableObjectState };
      const storage = state.storage;
      vi.spyOn(storage, "getBookmarkForTime").mockImplementation(async (t) => (calls.push(`bookmarkFor:${typeof t}`), "0000aaaa-00000000-00000000-11111111111111111111111111111111"));
      vi.spyOn(storage, "onNextSessionRestoreBookmark").mockImplementation(async (b) => (calls.push(`restore:${b}`), "0000bbbb-00000000-00000000-22222222222222222222222222222222"));
      vi.spyOn(i.ctx, "abort").mockImplementation(() => void calls.push("abort"));
      storage.sql.exec(`INSERT INTO events (type, object_type, object_id, data, at, dispatched) VALUES ('created', 'people', 'pending-then', '{}', 1, 0)`);
    });
    const res = await api(`/w/${ws}/rewind`, { body: { to: new Date(Date.now() - hour).toISOString(), confirm_name: "Rewind Co" }, session: owner });
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ ok: true, undo_bookmark: "0000bbbb-00000000-00000000-22222222222222222222222222222222" });
    expect(calls).toEqual(["bookmarkFor:number", "restore:0000aaaa-00000000-00000000-11111111111111111111111111111111", "abort"]);
    const after = await runInDurableObject(stub, (_i, state) => ({
      pending: state.storage.sql.exec(`SELECT count(*) AS n FROM events WHERE dispatched = 0`).one().n,
      logged: state.storage.sql.exec(`SELECT count(*) AS n FROM events WHERE type = 'rewound'`).one().n,
    }));
    expect(after).toEqual({ pending: 0, logged: 1 });

    // Undo goes straight to the bookmark.
    calls.length = 0;
    const undo = await api(`/w/${ws}/rewind`, { body: { bookmark: res.json.undo_bookmark, confirm_name: "Rewind Co" }, session: owner });
    expect(undo.status).toBe(200);
    expect(calls).toEqual(["restore:0000bbbb-00000000-00000000-22222222222222222222222222222222", "abort"]);
  });

  it("says so plainly where the platform can't rewind (local development)", async () => {
    const ws = await createWorkspace(owner, "Local Co");
    const res = await api(`/w/${ws}/rewind`, { body: { to: Date.now() - hour, confirm_name: "Local Co" }, session: owner });
    expect([503, 422]).toContain(res.status);
    expect((await api(`/w/${ws}/pipelines`, { session: owner })).status).toBe(200);
  });
});
