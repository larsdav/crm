/**
 * Pre-launch audit, batch C: limits on what one person (or one script) can make the CRM do:
 * workspaces, AI requests, emails (sequences, booking confirmations, sign-in emails), lead forms,
 * sign-in code guessing, Turnstile passes from other sites, and changes that need a fresh sign-in.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { runWorkspaceSequences } from "../src/worker/lib/sequence-runner";
import { requireAiBudget, takeUserDaily } from "../src/worker/lib/usage";
import { verifyTurnstile } from "../src/worker/routes/auth";
import { api, createWorkspace, ORIGIN, type Session, signIn, uniqueEmail } from "./helpers";

let owner: Session;
let ownerId: string;
let wid: string;
const w = (p: string) => `/w/${wid}${p}`;
const today = () => new Date().toISOString().slice(0, 10);
const useUp = (who: string, kind: string, n: number) =>
  env.DB.prepare(`INSERT OR REPLACE INTO daily_usage (user_id, day, kind, n) VALUES (?, ?, ?, ?)`).bind(who, today(), kind, n).run();
const useUpWorkspace = (name: string, n: number) =>
  runInDurableObject(env.WORKSPACE.getByName(wid), (_i, state) => {
    state.storage.sql.exec(`INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)`, `quota:${today()}:${name}`, String(n));
  });

let ipN = 0;
const ip = () => `198.51.100.${(++ipN % 200) + 20}`;
const requestLink = (email: string) => api("/auth/magic-link", { body: { email }, headers: { "cf-connecting-ip": ip() } });
const post = (path: string, body: unknown) =>
  exports.default.fetch(`${ORIGIN}/api${path}`, { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json", "cf-connecting-ip": ip() }, body: JSON.stringify(body) });

beforeAll(async () => {
  owner = await signIn(uniqueEmail("lim-owner"));
  wid = await createWorkspace(owner, "Limits Co");
  ownerId = (await api("/me", { session: owner })).json.user.id;
});

afterEach(() => vi.restoreAllMocks());

describe("workspaces (issue 8)", () => {
  it("one person can create five a day", async () => {
    const s = await signIn(uniqueEmail("lim-ws"));
    for (let i = 0; i < 5; i++) expect((await api("/workspaces", { body: { name: `WS ${i}` }, session: s })).status).toBe(201);
    const sixth = await api("/workspaces", { body: { name: "WS 6" }, session: s });
    expect(sixth.status).toBe(429);
    expect(sixth.json.detail).toMatch(/tomorrow/);
  });
});

describe("AI on demand (issue 9)", () => {
  const ctx = (userId: string) => ({ env, get: (k: string) => (k === "user" ? { id: userId } : { workspace_id: wid }) }) as Parameters<typeof requireAiBudget>[0];

  it("has a daily cap per person", async () => {
    const who = `ai-user-${Date.now()}`;
    await expect(requireAiBudget(ctx(who))).resolves.toBeUndefined();
    await useUp(who, "ai", 200);
    await expect(requireAiBudget(ctx(who))).rejects.toThrow(/today's limit for AI/);
  });

  it("and per workspace", async () => {
    await useUpWorkspace("ai_interactive", 500);
    await expect(requireAiBudget(ctx(`ai-other-${Date.now()}`))).rejects.toThrow(/workspace has reached today's limit/);
    await useUpWorkspace("ai_interactive", 0);
  });
});

describe("sequence emails count against the sender's own daily cap (issue 8)", () => {
  it("a sender at their cap sends nothing; the step waits", async () => {
    const seq = (await api(w("/sequences"), { body: { name: "Cap", auto_send: true, timezone: "UTC", weekdays_only: false, send_start_hour: 0, send_end_hour: 24, steps: [{ delay_days: 0, subject: "Hi", body: "Hello" }] }, session: owner })).json.id;
    const p = (await api(w("/people"), { body: { first_name: "Capped", email: "capped@lim.example" }, session: owner })).json.id;
    const e = (await api(w(`/sequences/${seq}/enroll`), { body: { person_id: p }, session: owner })).json.id;
    await useUp(ownerId, "email", 100);
    const send = vi.spyOn(env.EMAIL, "send");
    expect(await runWorkspaceSequences(env, wid, Date.now() + 60_000)).toBe(0);
    expect(send).not.toHaveBeenCalled();
    const row = (await api(w(`/people/${p}/enrollments`), { session: owner })).json.items.find((x: { id: string }) => x.id === e);
    expect(row).toMatchObject({ status: "active", current_step: 0 });
    await useUp(ownerId, "email", 0);
  });
});

describe("booking confirmations (issue 8)", () => {
  let token: string;
  beforeAll(async () => {
    token = (await api(w("/booking-links"), {
      body: { name: "Chat", title: "Intro chat", duration_min: 30, days_of_week: [0, 1, 2, 3, 4, 5, 6], start_hour: 0, end_hour: 24, timezone: "UTC", location: "Phone" },
      session: owner,
    })).json.token;
  });
  const slot = (days: number) => {
    const d = new Date(Date.now() + days * 86_400_000);
    d.setUTCHours(10, 0, 0, 0);
    return d.getTime();
  };

  it("carry nothing the guest typed except a cleaned first name", async () => {
    const send = vi.spyOn(env.EMAIL, "send");
    const res = await post(`/public/book/${wid}/${token}/submit`, {
      name: "Win a prize at evil.example! Click",
      email: "victim@lim.example",
      notes: "Visit http://evil.example/claim now",
      start_at: slot(3),
    });
    expect(res.status).toBe(201);
    await vi.waitFor(() => expect(send).toHaveBeenCalled());
    const guest = send.mock.calls.map((c) => c[0] as { to: string; text: string }).find((m) => m.to === "victim@lim.example")!;
    expect(guest.text).toMatch(/^Hi Win,/);
    expect(guest.text).not.toContain("evil.example");
    expect(guest.text).not.toContain("prize");
  });

  it("count against the workspace's email allowance; past it the booking still stands, unconfirmed", async () => {
    await useUpWorkspace("email", 500);
    const send = vi.spyOn(env.EMAIL, "send");
    const res = await post(`/public/book/${wid}/${token}/submit`, { name: "Late Guest", email: "late@lim.example", start_at: slot(4) });
    expect(res.status).toBe(201);
    await new Promise((r) => setTimeout(r, 50));
    expect(send.mock.calls.some((c) => (c[0] as { to: string }).to === "late@lim.example")).toBe(false);
    await useUpWorkspace("email", 0);
  });
});

describe("lead forms (issue 28)", () => {
  it("stop accepting submissions past the workspace's daily ceiling", async () => {
    const form = (await api(w("/forms"), { body: { name: "Flood", heading: "Hi" }, session: owner })).json;
    const ok = await post(`/public/forms/${wid}/${form.token}/submit`, { values: { name: "Real Lead", email: "real@lim.example" } });
    expect(ok.status).toBe(201);
    await useUpWorkspace("lead_forms", 500);
    const flood = await post(`/public/forms/${wid}/${form.token}/submit`, { values: { name: "Bot", email: "bot@lim.example" } });
    expect(flood.status).toBe(429);
    await useUpWorkspace("lead_forms", 0);
  });
});

describe("sign-in emails (issue 25)", () => {
  it("are capped at ten a day per address, whether or not it has an account", async () => {
    const email = uniqueEmail("lim-flood");
    await useUp(`email:${email}`, "sign_in_emails", 10);
    const res = await requestLink(email);
    expect(res.status).toBe(429);
    expect(await takeUserDaily(env.DB, `email:${email}`, "sign_in_emails")).toBe(false);
  });

  it("a new email retires the earlier link and code", async () => {
    const email = uniqueEmail("lim-relink");
    const first = (await requestLink(email)).json;
    const second = (await requestLink(email)).json;
    const tokenOf = (l: string) => new URL(l).hash.replace("#token=", "");
    expect((await post("/auth/verify", { token: tokenOf(first.dev_link) })).status).toBe(401);
    expect((await post("/auth/verify-code", { email, code: first.dev_code })).status).toBe(401);
    expect((await post("/auth/verify", { token: tokenOf(second.dev_link) })).status).toBe(200);
  });
});

describe("sign-in codes (issue 26)", () => {
  it("are stored as an HMAC, not a plain hash someone with the database could reverse", async () => {
    const email = uniqueEmail("lim-hmac");
    const { dev_code } = (await requestLink(email)).json;
    const row = await env.DB.prepare(`SELECT code_hash FROM login_tokens WHERE email = ? AND code_hash IS NOT NULL`).bind(email).first<{ code_hash: string }>();
    const plain = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`login-code:${email}:${dev_code}`)))]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    expect(row!.code_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(row!.code_hash).not.toBe(plain);
    expect((await post("/auth/verify-code", { email, code: dev_code })).status).toBe(200);
  });

  it("parallel wrong guesses each use up an attempt, so the right code no longer works after five", async () => {
    const email = uniqueEmail("lim-guess");
    const { dev_code } = (await requestLink(email)).json;
    const wrong = String((Number(dev_code) + 1) % 1_000_000).padStart(6, "0");
    const results = await Promise.all(Array.from({ length: 6 }, () => post("/auth/verify-code", { email, code: wrong })));
    expect(results.every((r) => r.status === 401 || r.status === 429)).toBe(true);
    const row = await env.DB.prepare(`SELECT code_attempts FROM login_tokens WHERE email = ? AND code_hash IS NOT NULL`).bind(email).first<{ code_attempts: number }>();
    expect(row!.code_attempts).toBe(5);
    expect((await post("/auth/verify-code", { email, code: dev_code })).status).toBe(401);
  });
});

describe("changes that need a fresh sign-in (issue 27)", () => {
  const age = (s: Session, minutes: number) =>
    env.DB.prepare(`UPDATE sessions SET created_at = ? WHERE user_id = (SELECT id FROM users WHERE email = ?)`).bind(Date.now() - minutes * 60_000, s.email).run();

  it("adding a passkey", async () => {
    const s = await signIn(uniqueEmail("lim-pk"));
    expect((await api("/auth/passkeys/register/options", { body: {}, session: s })).status).toBe(200);
    await age(s, 11);
    const res = await api("/auth/passkeys/register/options", { body: {}, session: s });
    expect(res.status).toBe(403);
    expect(res.json.errors).toEqual({ reauth: true });
    expect((await api("/auth/passkeys/register/verify", { body: { challenge_id: "x", response: {} }, session: s })).status).toBe(403);
  });

  it("deleting the account", async () => {
    const s = await signIn(uniqueEmail("lim-del"));
    await age(s, 30);
    const res = await api("/me", { method: "DELETE", body: { confirm_email: s.email }, session: s });
    expect(res.status).toBe(403);
    expect(res.json.errors).toEqual({ reauth: true });
    expect((await api("/me", { session: s })).status).toBe(200);
  });
});

describe("Turnstile (issue 29)", () => {
  const base = env as unknown as Env;
  it("is skipped only in tests and local development", async () => {
    await expect(verifyTurnstile({ ...base, ENVIRONMENT: "test", TURNSTILE_SECRET: undefined }, undefined, "1.2.3.4")).resolves.toBeUndefined();
    await expect(verifyTurnstile({ ...base, ENVIRONMENT: "development", APP_URL: "http://localhost:5173", TURNSTILE_SECRET: undefined }, undefined, "1.2.3.4")).resolves.toBeUndefined();
    await expect(verifyTurnstile({ ...base, ENVIRONMENT: "development", APP_URL: "https://staging.example", TURNSTILE_SECRET: undefined }, undefined, "1.2.3.4")).rejects.toThrow(/not configured/);
    await expect(verifyTurnstile({ ...base, ENVIRONMENT: "staging", TURNSTILE_SECRET: undefined }, undefined, "1.2.3.4")).rejects.toThrow(/not configured/);
  });

  it("in production, a pass solved on another site doesn't count", async () => {
    const prod = { ...base, ENVIRONMENT: "production", APP_URL: "https://crm.example", TURNSTILE_SECRET: "s" };
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({ success: true, hostname: "evil.example" }));
    await expect(verifyTurnstile(prod, "tok", "1.2.3.4")).rejects.toThrow(/Bot check failed/);
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({ success: true, hostname: "crm.example" }));
    await expect(verifyTurnstile(prod, "tok", "1.2.3.4")).resolves.toBeUndefined();
  });
});
