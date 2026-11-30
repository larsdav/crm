import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { api, createWorkspace, ORIGIN, signIn, uniqueEmail } from "./helpers";

describe("authentication", () => {
  it("rejects unauthenticated API access", async () => {
    const res = await api("/me");
    expect(res.status).toBe(401);
    expect(res.headers.get("content-type")).toContain("application/problem+json");
  });

  it("signs in with a magic link and sets a hardened session cookie", async () => {
    const email = uniqueEmail();
    const link = await api("/auth/magic-link", { body: { email } });
    expect(link.status).toBe(202);
    const token = new URL(link.json.dev_link).hash.replace("#token=", "");

    const res = await exports.default.fetch(`${ORIGIN}/api/auth/verify`, {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ token }),
    });
    expect(res.status).toBe(200);
    const cookie = res.headers.get("set-cookie")!;
    expect(cookie).toMatch(/^__Host-sid=/);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/Secure/i);
    expect(cookie).toMatch(/SameSite=Lax/i);

    const me = await api("/me", { session: { cookie: cookie.split(";")[0], email } });
    expect(me.status).toBe(200);
    expect(me.json.user.email).toBe(email);
  });

  it("never returns sign-in links outside local development", async () => {
    const { app } = await import("../src/worker/app");
    const { env } = await import("cloudflare:workers");
    const res = await app.request(
      "https://crm.example.com/api/auth/magic-link",
      { method: "POST", headers: { origin: "https://crm.example.com", "content-type": "application/json", "cf-connecting-ip": "198.51.100.7" }, body: JSON.stringify({ email: uniqueEmail() }) },
      { ...env, ENVIRONMENT: "development" },
      { waitUntil: () => {}, passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext,
    );
    expect(res.status).toBe(202);
    expect((await res.json()) as object).not.toHaveProperty("dev_link");
  });

  it("only lets a sign-in link be used once", async () => {
    const link = await api("/auth/magic-link", { body: { email: uniqueEmail() } });
    const token = new URL(link.json.dev_link).hash.replace("#token=", "");
    const first = await api("/auth/verify", { body: { token } });
    const second = await api("/auth/verify", { body: { token } });
    expect(first.status).toBe(200);
    expect(second.status).toBe(401);
  });

  it("normalises email case so one person gets one account", async () => {
    const base = uniqueEmail();
    const a = await signIn(base.toUpperCase());
    const b = await signIn(base);
    const meA = await api("/me", { session: a });
    const meB = await api("/me", { session: b });
    expect(meA.json.user.id).toBe(meB.json.user.id);
  });

  it("blocks cross-site state-changing requests (CSRF)", async () => {
    const s = await signIn(uniqueEmail());
    const evil = await api("/workspaces", { body: { name: "x" }, session: s, headers: { origin: "https://evil.example" } });
    expect(evil.status).toBe(403);
    const noOrigin = await exports.default.fetch(`${ORIGIN}/api/workspaces`, {
      method: "POST",
      headers: { cookie: s.cookie, "content-type": "application/json" },
      body: JSON.stringify({ name: "x" }),
    });
    expect(noOrigin.status).toBe(403);
  });

  it("logs out and invalidates the session server-side", async () => {
    const s = await signIn(uniqueEmail());
    expect((await api("/auth/logout", { method: "POST", session: s })).status).toBe(200);
    expect((await api("/me", { session: s })).status).toBe(401);
  });

  it("sets security headers on API responses", async () => {
    const res = await api("/health");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
  });
});

describe("workspaces and permissions", () => {
  it("isolates tenants: a non-member cannot see another workspace", async () => {
    const owner = await signIn(uniqueEmail("owner"));
    const outsider = await signIn(uniqueEmail("outsider"));
    const wid = await createWorkspace(owner);
    await api(`/w/${wid}/people`, { body: { first_name: "Secret" }, session: owner });

    const read = await api(`/w/${wid}/people`, { session: outsider });
    expect(read.status).toBe(404);
    const write = await api(`/w/${wid}/people`, { body: { first_name: "Hack" }, session: outsider });
    expect(write.status).toBe(404);
  });

  it("invites a member, binds the invite to the invited email, and enforces viewer read-only", async () => {
    const owner = await signIn(uniqueEmail("owner"));
    const wid = await createWorkspace(owner);
    const viewerEmail = uniqueEmail("viewer");
    const invite = await api(`/w/${wid}/invites`, { body: { email: viewerEmail, role: "viewer" }, session: owner });
    expect(invite.status).toBe(201);
    const token = new URL(invite.json.dev_link).hash.replace("#token=", "");

    // Someone else can't use the invite.
    const thief = await signIn(uniqueEmail("thief"));
    expect((await api("/invites/accept", { body: { token }, session: thief })).status).toBe(403);

    const viewer = await signIn(viewerEmail);
    expect((await api("/invites/accept", { body: { token }, session: viewer })).status).toBe(200);

    expect((await api(`/w/${wid}/people`, { session: viewer })).status).toBe(200);
    expect((await api(`/w/${wid}/people`, { body: { first_name: "Nope" }, session: viewer })).status).toBe(403);
    expect((await api(`/w/${wid}/invites`, { body: { email: uniqueEmail(), role: "member" }, session: viewer })).status).toBe(403);
    expect((await api(`/w/${wid}/exports`, { method: "POST", session: viewer })).status).toBe(403);
  });

  it("blocks cross-site WebSocket connections", async () => {
    const owner = await signIn(uniqueEmail());
    const wid = await createWorkspace(owner);
    const res = await exports.default.fetch(`${ORIGIN}/api/w/${wid}/live`, {
      headers: { upgrade: "websocket", cookie: owner.cookie, origin: "https://evil.example" },
    });
    expect(res.status).toBe(403);
    const ok = await exports.default.fetch(`${ORIGIN}/api/w/${wid}/live`, {
      headers: { upgrade: "websocket", cookie: owner.cookie, origin: ORIGIN },
    });
    expect(ok.status).toBe(101);
    ok.webSocket?.accept();
    ok.webSocket?.close();
  });

  it("lists the workspace forwarding address in /me", async () => {
    const owner = await signIn(uniqueEmail());
    const wid = await createWorkspace(owner);
    const me = await api("/me", { session: owner });
    const ws = me.json.workspaces.find((w: any) => w.id === wid);
    expect(ws.role).toBe("owner");
    expect(ws.inbound_address).toMatch(/^[a-z0-9]{10}@example\.com$/);
  });
});
