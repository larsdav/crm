/**
 * Additional sign-in methods: passkeys (WebAuthn) and Google / Microsoft
 * (OpenID Connect, authorization code + PKCE).
 */
import { countSignup } from "../lib/metrics";
import { Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import { type AppEnv, type Ctx, clientIp, jsonBody, parse } from "../lib/context";
import { AppError } from "../lib/errors";
import { createSession, requireRecentSignIn } from "../lib/session";
import { sendActionEmail } from "../lib/mail";
import { assertSsoNotRequired, connectionForEmail } from "./sso";
import { safeNextPath } from "../lib/net";
import { base64url, randomToken, sha256, ulid } from "../lib/util";

export const authMethods = new Hono<AppEnv>();

const CHALLENGE_TTL = 5 * 60 * 1000;
const rp = (env: Env) => {
  const url = new URL(env.APP_URL);
  return { id: url.hostname, origin: url.origin };
};
const fromB64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));

async function rateLimit(c: Ctx) {
  const rl = await c.env.RL_AUTH.limit({ key: `ip:${clientIp(c)}` });
  if (!rl.success) throw new AppError("rate_limited", "Too many attempts. Try again in a minute.");
}

/** Take a challenge exactly once. */
async function consumeChallenge(env: Env, id: string, purpose: "register" | "login") {
  const row = await env.DB.prepare(`DELETE FROM webauthn_challenges WHERE id = ? AND purpose = ? RETURNING challenge, user_id, expires_at`)
    .bind(id, purpose)
    .first<{ challenge: string; user_id: string | null; expires_at: number }>();
  if (!row || row.expires_at < Date.now()) throw new AppError("unauthorized", "This sign-in attempt expired. Try again.");
  return row;
}

// ------------------------------------------------------------------ passkeys

authMethods.get("/auth/passkeys", async (c) => {
  const { results } = await c.env.DB.prepare(`SELECT id, name, created_at, last_used_at FROM passkeys WHERE user_id = ? ORDER BY created_at`)
    .bind(c.get("user").id)
    .all();
  return c.json({ items: results });
});

authMethods.post("/auth/passkeys/register/options", async (c) => {
  if (c.get("apiKey")) throw new AppError("forbidden", "Not available with an API key");
  await requireRecentSignIn(c);
  const user = c.get("user");
  const { results: existing } = await c.env.DB.prepare(`SELECT id, transports FROM passkeys WHERE user_id = ?`).bind(user.id).all<{ id: string; transports: string }>();
  if (existing.length >= 10) throw new AppError("forbidden", "You can register up to 10 passkeys");
  const { generateRegistrationOptions } = await import("@simplewebauthn/server");
  const options = await generateRegistrationOptions({
    rpName: "Clearline",
    rpID: rp(c.env).id,
    userName: user.email,
    userDisplayName: user.name ?? user.email,
    userID: new Uint8Array(new TextEncoder().encode(user.id)),
    attestationType: "none",
    excludeCredentials: existing.map((p) => ({ id: p.id, transports: JSON.parse(p.transports) })),
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
  });
  const id = ulid();
  await c.env.DB.prepare(`INSERT INTO webauthn_challenges (id, challenge, purpose, user_id, expires_at) VALUES (?, ?, 'register', ?, ?)`)
    .bind(id, options.challenge, user.id, Date.now() + CHALLENGE_TTL)
    .run();
  return c.json({ challenge_id: id, options });
});

authMethods.post("/auth/passkeys/register/verify", async (c) => {
  if (c.get("apiKey")) throw new AppError("forbidden", "Not available with an API key");
  await requireRecentSignIn(c);
  const user = c.get("user");
  const body = parse(z.object({ challenge_id: z.string().max(40), response: z.record(z.string(), z.unknown()), name: z.string().trim().max(60).optional() }), await jsonBody(c, 50_000));
  const ch = await consumeChallenge(c.env, body.challenge_id, "register");
  if (ch.user_id !== user.id) throw new AppError("forbidden", "Challenge doesn't belong to you");
  const { id, origin } = rp(c.env);
  let verified;
  try {
    const { verifyRegistrationResponse } = await import("@simplewebauthn/server");
    verified = await verifyRegistrationResponse({
      response: body.response as never,
      expectedChallenge: ch.challenge,
      expectedOrigin: origin,
      expectedRPID: id,
      requireUserVerification: true,
    });
  } catch {
    throw new AppError("bad_request", "Passkey could not be verified");
  }
  if (!verified.verified || !verified.registrationInfo) throw new AppError("bad_request", "Passkey could not be verified");
  const cred = verified.registrationInfo.credential;
  await c.env.DB.prepare(`INSERT INTO passkeys (id, user_id, public_key, counter, transports, name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .bind(cred.id, user.id, base64url(cred.publicKey), cred.counter, JSON.stringify(cred.transports ?? []), body.name || "Passkey", Date.now())
    .run();
  // Tell the account's owner, so a passkey added by someone else doesn't go unnoticed.
  c.executionCtx.waitUntil(
    sendActionEmail(c.env, {
      to: user.email,
      subject: "A passkey was added to your account",
      intro: `A passkey named "${(body.name || "Passkey").replace(/[\r\n]/g, " ")}" can now sign in to your account. If this wasn't you, remove it in Settings and sign out of your other sessions.`,
      cta: "Review sign-in methods",
      url: `${c.env.APP_URL}/settings`,
    }).catch((err) => console.error("passkey added email failed", err)),
  );
  return c.json({ ok: true, id: cred.id }, 201);
});

authMethods.delete("/auth/passkeys/:id", async (c) => {
  const res = await c.env.DB.prepare(`DELETE FROM passkeys WHERE id = ? AND user_id = ?`).bind(c.req.param("id"), c.get("user").id).run();
  if (!res.meta.changes) throw new AppError("not_found", "Passkey not found");
  return c.body(null, 204);
});

/** Public: start a passkey sign-in (discoverable credentials, no email needed). */
authMethods.post("/auth/passkeys/login/options", async (c) => {
  await rateLimit(c);
  const { generateAuthenticationOptions } = await import("@simplewebauthn/server");
  const options = await generateAuthenticationOptions({ rpID: rp(c.env).id, userVerification: "required" });
  const id = ulid();
  await c.env.DB.prepare(`INSERT INTO webauthn_challenges (id, challenge, purpose, expires_at) VALUES (?, ?, 'login', ?)`)
    .bind(id, options.challenge, Date.now() + CHALLENGE_TTL)
    .run();
  c.executionCtx.waitUntil(c.env.DB.prepare(`DELETE FROM webauthn_challenges WHERE expires_at < ?`).bind(Date.now()).run());
  return c.json({ challenge_id: id, options });
});

authMethods.post("/auth/passkeys/login/verify", async (c) => {
  await rateLimit(c);
  const body = parse(z.object({ challenge_id: z.string().max(40), response: z.object({ id: z.string().max(1024) }).passthrough() }), await jsonBody(c, 50_000));
  const ch = await consumeChallenge(c.env, body.challenge_id, "login");
  const pk = await c.env.DB.prepare(`SELECT id, user_id, public_key, counter, transports FROM passkeys WHERE id = ?`)
    .bind(body.response.id)
    .first<{ id: string; user_id: string; public_key: string; counter: number; transports: string }>();
  if (!pk) throw new AppError("unauthorized", "This passkey isn't registered. Sign in with email and add it in Settings.");
  const { id, origin } = rp(c.env);
  let verified;
  try {
    const { verifyAuthenticationResponse } = await import("@simplewebauthn/server");
    verified = await verifyAuthenticationResponse({
      response: body.response as never,
      expectedChallenge: ch.challenge,
      expectedOrigin: origin,
      expectedRPID: id,
      credential: { id: pk.id, publicKey: fromB64url(pk.public_key), counter: pk.counter, transports: JSON.parse(pk.transports) },
      // A passkey is the only factor here, so the authenticator must have checked the user (PIN/biometric).
      requireUserVerification: true,
    });
  } catch {
    throw new AppError("unauthorized", "Passkey sign-in failed");
  }
  if (!verified.verified) throw new AppError("unauthorized", "Passkey sign-in failed");
  const owner = await c.env.DB.prepare(`SELECT email FROM users WHERE id = ?`).bind(pk.user_id).first<{ email: string }>();
  if (owner) await assertSsoNotRequired(c.env, owner.email);
  const now = Date.now();
  await c.env.DB.batch([
    c.env.DB.prepare(`UPDATE passkeys SET counter = ?, last_used_at = ? WHERE id = ?`).bind(verified.authenticationInfo.newCounter, now, pk.id),
    c.env.DB.prepare(`UPDATE users SET last_login_at = ? WHERE id = ?`).bind(now, pk.user_id),
  ]);
  await createSession(c, pk.user_id, "passkey");
  return c.json({ ok: true });
});

// ------------------------------------------------------------------ Google / Microsoft (OIDC)

/** Fixed error codes sent to /login?error=…; the web app maps them to text (never free text in the URL). */
export type OAuthError = "cancelled" | "expired" | "failed" | "unverified" | "email_unverified" | "no_email" | "not_enabled" | "sso_required" | "rate_limited";

interface Provider {
  name: string;
  clientId?: string;
  clientSecret?: string;
  authorize: string;
  token: string;
  jwks: string;
  /** Validates the issuer and that the email is verified by the provider. Returns an error code. */
  check: (claims: Record<string, unknown>) => OAuthError | null;
}

export function providers(env: Env): Record<string, Provider> {
  return {
    google: {
      name: "Google",
      clientId: env.GOOGLE_CLIENT_ID,
      clientSecret: env.GOOGLE_CLIENT_SECRET,
      authorize: "https://accounts.google.com/o/oauth2/v2/auth",
      token: "https://oauth2.googleapis.com/token",
      jwks: "https://www.googleapis.com/oauth2/v3/certs",
      check: (c) => {
        if (c.iss !== "https://accounts.google.com" && c.iss !== "accounts.google.com") return "unverified";
        if (c.email_verified !== true) return "email_unverified";
        return null;
      },
    },
    microsoft: {
      name: "Microsoft",
      clientId: env.MICROSOFT_CLIENT_ID,
      clientSecret: env.MICROSOFT_CLIENT_SECRET,
      authorize: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
      token: "https://login.microsoftonline.com/common/oauth2/v2.0/token",
      jwks: "https://login.microsoftonline.com/common/discovery/v2.0/keys",
      check: (c) => {
        if (typeof c.tid !== "string" || c.iss !== `https://login.microsoftonline.com/${c.tid}/v2.0`) return "unverified";
        // Only trust the email when Microsoft confirms the domain owner verified it
        // (optional claim xms_edov); otherwise anyone could claim any address.
        if (c.xms_edov !== true && c.xms_edov !== "1" && c.xms_edov !== 1) return "email_unverified";
        return null;
      },
    },
  };
}

export const enabledProviders = (env: Env) =>
  Object.entries(providers(env))
    .filter(([, p]) => p.clientId && p.clientSecret)
    .map(([id, p]) => ({ id, name: p.name }));

const getProvider = (c: Ctx) => {
  const p = providers(c.env)[c.req.param("provider") ?? ""];
  if (!p || !p.clientId || !p.clientSecret) throw new AppError("not_found", "This sign-in method isn't enabled");
  return p;
};
const redirectUri = (env: Env, provider: string) => `${new URL(env.APP_URL).origin}/api/auth/oauth/${provider}/callback`;
const OAUTH_COOKIE = "__Host-oauth";

authMethods.get("/auth/oauth/:provider/start", async (c) => {
  await rateLimit(c);
  const p = getProvider(c);
  const provider = c.req.param("provider")!;
  const next = c.req.query("next");
  const state = randomToken();
  const nonce = randomToken();
  const verifier = randomToken(48);
  const challenge = base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  await c.env.DB.prepare(`INSERT INTO oauth_states (state_hash, provider, code_verifier, nonce, next, expires_at) VALUES (?, ?, ?, ?, ?, ?)`)
    .bind(await sha256(state), provider, verifier, nonce, safeNextPath(next, c.env.APP_URL), Date.now() + 10 * 60 * 1000)
    .run();
  // Binds the attempt to this browser (login CSRF protection).
  setCookie(c, OAUTH_COOKIE, state, { path: "/", secure: true, httpOnly: true, sameSite: "Lax", maxAge: 600 });
  const url = new URL(p.authorize);
  url.search = new URLSearchParams({
    client_id: p.clientId!,
    redirect_uri: redirectUri(c.env, provider),
    response_type: "code",
    scope: "openid email profile",
    state,
    nonce,
    code_challenge: challenge,
    code_challenge_method: "S256",
    prompt: "select_account",
  }).toString();
  return c.redirect(url.toString(), 302);
});

authMethods.get("/auth/oauth/:provider/callback", async (c) => {
  const provider = c.req.param("provider")!;
  const fail = (code: OAuthError) => c.redirect(`/login?error=${code}`, 302);
  if (!(await c.env.RL_AUTH.limit({ key: `oauth-cb:${clientIp(c)}` })).success) return fail("rate_limited");
  try {
    const p = getProvider(c);
    const state = c.req.query("state") ?? "";
    const code = c.req.query("code") ?? "";
    const cookie = getCookie(c, OAUTH_COOKIE);
    deleteCookie(c, OAUTH_COOKIE, { path: "/", secure: true });
    if (c.req.query("error")) return fail("cancelled");
    if (!state || !code || !cookie || cookie !== state) return fail("expired");
    const row = await c.env.DB.prepare(`DELETE FROM oauth_states WHERE state_hash = ? AND provider = ? RETURNING code_verifier, nonce, next, expires_at`)
      .bind(await sha256(state), provider)
      .first<{ code_verifier: string; nonce: string; next: string | null; expires_at: number }>();
    if (!row || row.expires_at < Date.now()) return fail("expired");

    const tokenRes = await fetch(p.token, {
      method: "POST",
      signal: AbortSignal.timeout(8_000),
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri(c.env, provider),
        client_id: p.clientId!,
        client_secret: p.clientSecret!,
        code_verifier: row.code_verifier,
      }),
    });
    const tokens = (await tokenRes.json().catch(() => ({}))) as { id_token?: string };
    if (!tokenRes.ok || !tokens.id_token) return fail("failed");
    const claims = await verifyIdToken(tokens.id_token, p.jwks, p.clientId!);
    if (claims.nonce !== row.nonce) return fail("unverified");
    const problem = p.check(claims);
    if (problem) return fail(problem);
    const email = String(claims.email ?? "").toLowerCase();
    if (!email.includes("@")) return fail("no_email");

    if ((await connectionForEmail(c.env, email))?.enforce) return fail("sso_required");
    const userId = await findOrCreateUser(c.env, provider, String(claims.sub), email, typeof claims.name === "string" ? claims.name : null);
    await createSession(c, userId, provider === "microsoft" ? "microsoft" : "google");
    // Re-check on the way out too: rows written before this check existed are not trusted.
    return c.redirect(safeNextPath(row.next, c.env.APP_URL) ?? "/", 302);
  } catch (err) {
    if (err instanceof AppError && err.code === "not_found") return fail("not_enabled");
    console.error(JSON.stringify({ level: "error", where: "oauth-callback", provider, error: String(err).slice(0, 300) }));
    return fail("unverified");
  }
});

/** Linked identity first; otherwise the verified email links to (or creates) the account. */
async function findOrCreateUser(env: Env, provider: string, subject: string, email: string, name: string | null): Promise<string> {
  const now = Date.now();
  const linked = await env.DB.prepare(`SELECT user_id FROM user_identities WHERE provider = ? AND subject = ?`).bind(provider, subject).first<{ user_id: string }>();
  if (linked) {
    await env.DB.prepare(`UPDATE users SET last_login_at = ? WHERE id = ?`).bind(now, linked.user_id).run();
    return linked.user_id;
  }
  countSignup(env, await env.DB.prepare(`INSERT OR IGNORE INTO users (id, email, name, created_at) VALUES (?, ?, ?, ?)`).bind(ulid(), email, name, now).run(), provider);
  const user = await env.DB.prepare(`SELECT id FROM users WHERE email = ?`).bind(email).first<{ id: string }>();
  if (!user) throw new Error("Failed to resolve user");
  await env.DB.batch([
    env.DB.prepare(`INSERT OR IGNORE INTO user_identities (provider, subject, user_id, email, created_at) VALUES (?, ?, ?, ?, ?)`).bind(provider, subject, user.id, email, now),
    env.DB.prepare(`UPDATE users SET last_login_at = ? WHERE id = ?`).bind(now, user.id),
  ]);
  return user.id;
}

// ------------------------------------------------------------------ id_token verification

const jwksCache = new Map<string, { at: number; keys: JsonWebKey[] }>();

async function verifyIdToken(token: string, jwksUrl: string, audience: string): Promise<Record<string, unknown>> {
  const [h, p, s] = token.split(".");
  if (!h || !p || !s) throw new Error("Malformed id_token");
  const header = JSON.parse(new TextDecoder().decode(fromB64url(h))) as { alg?: string; kid?: string };
  if (header.alg !== "RS256") throw new Error("Unsupported id_token algorithm");
  const jwk = await findKey(jwksUrl, header.kid);
  const key = await crypto.subtle.importKey("jwk", { ...jwk, alg: "RS256", ext: true }, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, fromB64url(s), new TextEncoder().encode(`${h}.${p}`));
  if (!ok) throw new Error("Bad id_token signature");
  const claims = JSON.parse(new TextDecoder().decode(fromB64url(p))) as Record<string, unknown>;
  const now = Math.floor(Date.now() / 1000);
  const aud = claims.aud;
  if (!(aud === audience || (Array.isArray(aud) && aud.includes(audience)))) throw new Error("Wrong audience");
  if (typeof claims.exp !== "number" || claims.exp < now - 60) throw new Error("id_token expired");
  if (typeof claims.iat === "number" && claims.iat > now + 300) throw new Error("id_token from the future");
  return claims;
}

async function findKey(url: string, kid: string | undefined): Promise<JsonWebKey> {
  const pick = (keys: JsonWebKey[]) => keys.find((k) => (k as { kid?: string }).kid === kid);
  const cached = jwksCache.get(url);
  if (cached && Date.now() - cached.at < 3600_000) {
    const k = pick(cached.keys);
    if (k) return k;
  }
  // Unknown kid or stale cache: refetch (keys rotate).
  const res = await fetch(url, { signal: AbortSignal.timeout(8_000) });
  if (!res.ok) throw new Error(`JWKS fetch failed: ${res.status}`);
  const { keys } = (await res.json()) as { keys?: JsonWebKey[] };
  if (!Array.isArray(keys)) throw new Error("Invalid JWKS response");
  jwksCache.set(url, { at: Date.now(), keys });
  const k = pick(keys);
  if (!k) throw new Error("Signing key not found");
  return k;
}
