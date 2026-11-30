import { exports } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { api, ORIGIN, type Session, signIn, uniqueEmail } from "./helpers";
import { SoftAuthenticator } from "./webauthn";

// Tests run with APP_URL http://localhost:5173 (wrangler.jsonc dev vars).
const RP_ID = "localhost";
const APP_ORIGIN = "http://localhost:5173";

afterEach(() => vi.restoreAllMocks());

describe("passkeys", () => {
  let s: Session;
  let auth: SoftAuthenticator;

  beforeAll(async () => {
    s = await signIn(uniqueEmail("pk"));
    auth = new SoftAuthenticator(RP_ID, APP_ORIGIN);
  });

  it("registers a passkey and signs in with it (no email, no password)", async () => {
    const opts = await api("/auth/passkeys/register/options", { method: "POST", session: s });
    expect(opts.json.options.authenticatorSelection.residentKey).toBe("required");
    const reg = await api("/auth/passkeys/register/verify", {
      body: { challenge_id: opts.json.challenge_id, response: await auth.register(opts.json.options), name: "Laptop" },
      session: s,
    });
    expect(reg.status).toBe(201);
    expect((await api("/auth/passkeys", { session: s })).json.items[0].name).toBe("Laptop");

    const login = await api("/auth/passkeys/login/options", { method: "POST", headers: { "cf-connecting-ip": "198.51.100.30" } });
    const res = await exports.default.fetch(`${ORIGIN}/api/auth/passkeys/login/verify`, {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json", "cf-connecting-ip": "198.51.100.30" },
      body: JSON.stringify({ challenge_id: login.json.challenge_id, response: await auth.assert(login.json.options) }),
    });
    expect(res.status).toBe(200);
    const cookie = res.headers.get("set-cookie")!.split(";")[0];
    const me = await api("/me", { session: { cookie, email: s.email } });
    expect(me.json.user.email).toBe(s.email);
  });

  it("rejects replayed challenges, wrong origins and unknown credentials", async () => {
    const ip = { "cf-connecting-ip": "198.51.100.31" };
    const login = await api("/auth/passkeys/login/options", { method: "POST", headers: ip });
    const response = await auth.assert(login.json.options);
    expect((await api("/auth/passkeys/login/verify", { body: { challenge_id: login.json.challenge_id, response }, headers: ip })).status).toBe(200);
    // Same challenge again: already used.
    expect((await api("/auth/passkeys/login/verify", { body: { challenge_id: login.json.challenge_id, response }, headers: ip })).status).toBe(401);

    // A phishing site's origin fails verification.
    const l2 = await api("/auth/passkeys/login/options", { method: "POST", headers: ip });
    const phished = await auth.assert(l2.json.options, { origin: "https://crm-login.evil.example" });
    expect((await api("/auth/passkeys/login/verify", { body: { challenge_id: l2.json.challenge_id, response: phished }, headers: ip })).status).toBe(401);

    const stranger = new SoftAuthenticator(RP_ID, APP_ORIGIN);
    await stranger.register({ challenge: "x", user: { id: "eA" } });
    const l3 = await api("/auth/passkeys/login/options", { method: "POST", headers: ip });
    const unknown = await api("/auth/passkeys/login/verify", { body: { challenge_id: l3.json.challenge_id, response: await stranger.assert(l3.json.options) }, headers: ip });
    expect(unknown.status).toBe(401);
    expect(unknown.json.detail).toContain("isn't registered");
  });

  it("requires the authenticator to verify the user (PIN or biometric), not just a touch", async () => {
    const ip = { "cf-connecting-ip": "198.51.100.32" };
    const login = await api("/auth/passkeys/login/options", { method: "POST", headers: ip });
    expect(login.json.options.userVerification).toBe("required");
    // Flags 0x01 = user present only (no verification): must be refused.
    const touchOnly = await auth.assert(login.json.options, { flags: 0x01 });
    expect((await api("/auth/passkeys/login/verify", { body: { challenge_id: login.json.challenge_id, response: touchOnly }, headers: ip })).status).toBe(401);
    const reg = await api("/auth/passkeys/register/options", { method: "POST", session: s });
    expect(reg.json.options.authenticatorSelection.userVerification).toBe("required");
  });

  it("removes a passkey", async () => {
    const id = (await api("/auth/passkeys", { session: s })).json.items[0].id;
    expect((await api(`/auth/passkeys/${id}`, { method: "DELETE", session: s })).status).toBe(204);
    expect((await api("/auth/passkeys", { session: s })).json.items).toHaveLength(0);
  });
});

describe("Google sign-in (OIDC)", () => {
  let keys: CryptoKeyPair;
  let jwk: JsonWebKey;
  const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const enc = (o: unknown) => b64url(new TextEncoder().encode(JSON.stringify(o)));

  beforeAll(async () => {
    keys = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
    jwk = { ...((await crypto.subtle.exportKey("jwk", keys.publicKey)) as JsonWebKey), kid: "test-key" } as JsonWebKey;
  });

  async function idToken(claims: Record<string, unknown>) {
    const head = enc({ alg: "RS256", kid: "test-key", typ: "JWT" });
    const body = enc({ iss: "https://accounts.google.com", aud: "test-google-client", exp: Math.floor(Date.now() / 1000) + 600, iat: Math.floor(Date.now() / 1000), ...claims });
    const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keys.privateKey, new TextEncoder().encode(`${head}.${body}`)));
    return `${head}.${body}.${b64url(sig)}`;
  }

  /** Runs start -> (fake Google) -> callback; returns the callback response. */
  async function flow(claims: (nonce: string) => Record<string, unknown>, opts: { tamperState?: boolean; next?: string } = {}) {
    const ip = { "cf-connecting-ip": `198.51.100.${40 + Math.floor(Math.random() * 100)}` };
    const start = await exports.default.fetch(`${ORIGIN}/api/auth/oauth/google/start?next=${encodeURIComponent(opts.next ?? "/w/abc")}`, { headers: ip, redirect: "manual" });
    expect(start.status).toBe(302);
    const loc = new URL(start.headers.get("location")!);
    expect(loc.origin).toBe("https://accounts.google.com");
    expect(loc.searchParams.get("code_challenge_method")).toBe("S256");
    const state = loc.searchParams.get("state")!;
    const nonce = loc.searchParams.get("nonce")!;
    const cookie = start.headers.get("set-cookie")!.split(";")[0];

    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://oauth2.googleapis.com/token") {
        const form = new URLSearchParams(String(init?.body));
        expect(form.get("code_verifier")).toBeTruthy();
        return Response.json({ id_token: await idToken(claims(nonce)), access_token: "x" });
      }
      if (url === "https://www.googleapis.com/oauth2/v3/certs") return Response.json({ keys: [jwk] });
      return realFetch(input, init);
    });
    const qs = new URLSearchParams({ code: "auth-code", state: opts.tamperState ? `${state}x` : state });
    return exports.default.fetch(`${ORIGIN}/api/auth/oauth/google/callback?${qs}`, { headers: { cookie, ...ip }, redirect: "manual" });
  }

  it("is advertised only when configured", async () => {
    const cfg = await api("/config");
    expect(cfg.json.sso).toEqual([{ id: "google", name: "Google" }]);
    expect(cfg.json.passkeys).toBe(true);
    const ms = await exports.default.fetch(`${ORIGIN}/api/auth/oauth/microsoft/start`, { redirect: "manual" });
    expect(ms.status).toBe(404);
  });

  it("signs in a verified Google user and links an existing account by email", async () => {
    const email = uniqueEmail("g");
    const existing = await signIn(email);
    const existingId = (await api("/me", { session: existing })).json.user.id;
    const res = await flow((nonce) => ({ sub: "google-sub-1", email, email_verified: true, nonce, name: "Gee User" }));
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/w/abc");
    const cookie = res.headers.getSetCookie().find((c) => c.startsWith("__Host-sid="))!.split(";")[0];
    expect((await api("/me", { session: { cookie, email } })).json.user.id).toBe(existingId);
  });

  it("refuses unverified emails, wrong nonce, wrong audience and state mismatches", async () => {
    // Errors are fixed codes, never free text in the URL (the login page maps them to messages).
    const cases: [string, (n: string) => Record<string, unknown>, { tamperState?: boolean }?][] = [
      ["email_unverified", (nonce) => ({ sub: "s2", email: uniqueEmail(), email_verified: false, nonce })],
      ["unverified", () => ({ sub: "s3", email: uniqueEmail(), email_verified: true, nonce: "other" })],
      ["unverified", (nonce) => ({ sub: "s4", email: uniqueEmail(), email_verified: true, nonce, aud: "someone-else" })],
      ["expired", (nonce) => ({ sub: "s5", email: uniqueEmail(), email_verified: true, nonce }), { tamperState: true }],
    ];
    for (const [name, claims, opts] of cases) {
      const res = await flow(claims, opts);
      expect(res.status, name).toBe(302);
      expect(res.headers.get("location"), name).toBe(`/login?error=${name}`);
      expect(res.headers.getSetCookie().some((c) => c.startsWith("__Host-sid=")), name).toBe(false);
      vi.restoreAllMocks();
    }
  });

  it("never redirects off-site after sign-in, whatever `next` says", async () => {
    // "/\\host" and "//host" are read by browsers as another site.
    for (const next of ["/\\evil.example/x", "//evil.example/x", "https://evil.example/", "/ok\\..\\evil", "javascript:alert(1)"]) {
      const res = await flow((nonce) => ({ sub: `redir-${next}`, email: uniqueEmail("r"), email_verified: true, nonce }), { next });
      expect(res.status, next).toBe(302);
      expect(res.headers.get("location"), next).toBe("/");
      vi.restoreAllMocks();
    }
    const ok = await flow((nonce) => ({ sub: "redir-ok", email: uniqueEmail("r"), email_verified: true, nonce }), { next: "/w/abc/deals?view=board" });
    expect(ok.headers.get("location")).toBe("/w/abc/deals?view=board");
  });
});
