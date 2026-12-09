import { Hono } from "hono";
import { countSignup } from "../lib/metrics";
import { assertSsoNotRequired } from "./sso";
import { z } from "zod";
import { validTimeZone } from "../digest";
import { magicLinkInput, notifyPrefsPatchSchema, parseNotifyPrefs, profileInput, tokenInput, verifyCodeInput } from "../../shared/schema";
import { type AppEnv, type Ctx, exposeDevLinks, clientIp, jsonBody, parse, workspaceStub } from "../lib/context";
import { AppError } from "../lib/errors";
import { sendActionEmail } from "../lib/mail";
import { takeUserDaily } from "../lib/usage";
import { enabledProviders } from "./auth-methods";
import { createSession, destroySession } from "../lib/session";
import { DAY, escapeHtml, randomSixDigitCode, randomToken, sha256, ulid } from "../lib/util";

const LINK_TTL = 15 * 60 * 1000;
const MAX_CODE_ATTEMPTS = 5;
/** Wrong codes allowed per email per hour, summed over every code sent to it. */
const MAX_CODE_FAILURES_PER_HOUR = 10;

/**
 * A six-digit code has only a million values, so a plain hash in the database could be reversed
 * in moments by anyone holding a copy. With AUTH_PEPPER set (a secret outside the database) it's
 * an HMAC instead. Without it (local development), a plain hash.
 */
async function codeHashFor(env: Env, email: string, code: string): Promise<string> {
  const message = `login-code:${email}:${code}`;
  if (!env.AUTH_PEPPER) return sha256(message);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.AUTH_PEPPER), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message)));
  return [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function signInEmail(c: Ctx, email: string, now: number): Promise<void> {
  await assertSsoNotRequired(c.env, email);
  countSignup(c.env, await c.env.DB.prepare(`INSERT OR IGNORE INTO users (id, email, created_at) VALUES (?, ?, ?)`).bind(ulid(), email, now).run(), "email");
  const user = await c.env.DB.prepare(`SELECT id FROM users WHERE email = ?`).bind(email).first<{ id: string }>();
  if (!user) throw new AppError("unavailable", "Could not sign in. Please try again.");
  await c.env.DB.prepare(`UPDATE users SET last_login_at = ? WHERE id = ?`).bind(now, user.id).run();
  await createSession(c, user.id, "email");
}

export const auth = new Hono<AppEnv>();

/** Public client config (no secrets). */
auth.get("/config", (c) => {
  // Same for every visitor and only changes on deploy: let browsers and the edge keep it briefly.
  c.header("cache-control", "public, max-age=300");
  return c.json({ turnstile_site_key: c.env.TURNSTILE_SITE_KEY, inbound_domain: c.env.INBOUND_DOMAIN, passkeys: true, sso: enabledProviders(c.env) });
});

/**
 * Request a sign-in link and paired 6-digit code. Always answers 202 so the
 * response never reveals whether an account exists.
 */
auth.post("/auth/magic-link", async (c) => {
  const { email, turnstile_token } = parse(magicLinkInput, await jsonBody(c, 10_000));
  const ip = clientIp(c);
  const [byIp, byEmail] = await Promise.all([
    c.env.RL_AUTH.limit({ key: `ip:${ip}` }),
    c.env.RL_AUTH.limit({ key: `email:${email}` }),
  ]);
  if (!byIp.success || !byEmail.success) throw new AppError("rate_limited", "Too many attempts. Try again in a minute.");
  await verifyTurnstile(c.env, turnstile_token, ip);
  await assertSsoNotRequired(c.env, email);
  // A daily cap per address, so the form can't be used to flood someone's inbox. Counted the same
  // whether or not the address has an account, so it reveals nothing.
  if (!(await takeUserDaily(c.env.DB, `email:${email}`, "sign_in_emails"))) {
    throw new AppError("rate_limited", "We've sent several sign-in emails to this address today. Use the newest one, or try again tomorrow.");
  }

  const token = randomToken();
  const code = randomSixDigitCode();
  const now = Date.now();
  const [tokenHash, codeHash] = await Promise.all([sha256(token), codeHashFor(c.env, email, code)]);
  await c.env.DB.batch([
    // Only the newest link and code work: a new email retires every earlier one, so a pile of
    // emails never means a pile of live ways in. (Kept, expired, for the hourly wrong-code count.)
    c.env.DB.prepare(`UPDATE login_tokens SET code_hash = NULL, expires_at = min(expires_at, ?) WHERE email = ? AND used_at IS NULL`).bind(now, email),
    c.env.DB.prepare(
      `INSERT INTO login_tokens (token_hash, email, created_at, expires_at, code_hash, code_attempts) VALUES (?, ?, ?, ?, ?, 0)`,
    ).bind(tokenHash, email, now, now + LINK_TTL, codeHash),
  ]);

  // The link opens a page with a button; the token is only consumed by POST,
  // so email link scanners that prefetch URLs can't burn it.
  const url = `${c.env.APP_URL}/auth/verify#token=${token}`;
  if (exposeDevLinks(c)) {
    console.log(`[dev] sign-in link for ${email}: ${url} (code: ${code})`);
    return c.json({ ok: true, dev_link: url, dev_code: code }, 202);
  }
  c.executionCtx.waitUntil(
    sendActionEmail(c.env, {
      to: email,
      subject: "Your Clearline sign-in link & code",
      intro: "Use the button below to sign in, or enter the 6-digit code on the device where you requested it. Both expire in 15 minutes and work once.",
      cta: "Sign in",
      url,
      code: {
        label: "Opening this on a different device? Enter this 6-digit code on the sign-in screen:",
        value: code,
      },
      signIn: true,
    }).catch((err) => console.error("magic link email failed", err)),
  );
  return c.json({ ok: true }, 202);
});

auth.post("/auth/verify", async (c) => {
  const { token } = parse(tokenInput, await jsonBody(c, 10_000));
  const rl = await c.env.RL_AUTH.limit({ key: `ip:${clientIp(c)}` });
  if (!rl.success) throw new AppError("rate_limited", "Too many attempts. Try again in a minute.");

  const now = Date.now();
  // Atomically consume the token: only one request can flip used_at, invalidating both link and code.
  const row = await c.env.DB.prepare(
    `UPDATE login_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ? RETURNING email`,
  )
    .bind(now, await sha256(token), now)
    .first<{ email: string }>();
  if (!row) throw new AppError("unauthorized", "This sign-in link is invalid or has expired. Request a new one.");

  await signInEmail(c, row.email, now);
  return c.json({ ok: true });
});

auth.post("/auth/verify-code", async (c) => {
  const { email, code } = parse(verifyCodeInput, await jsonBody(c, 10_000));
  const ip = clientIp(c);
  const [byIp, byEmail] = await Promise.all([
    c.env.RL_AUTH.limit({ key: `ip:${ip}` }),
    c.env.RL_AUTH.limit({ key: `email:${email}` }),
  ]);
  if (!byIp.success || !byEmail.success) throw new AppError("rate_limited", "Too many attempts. Try again in a minute.");

  const now = Date.now();
  // Take one attempt before comparing, in a single statement: parallel guesses each use up an
  // attempt, so none can slip past the per-code or per-hour caps. Only the newest code is live.
  const live = await c.env.DB.prepare(
    `UPDATE login_tokens SET code_attempts = code_attempts + 1
     WHERE email = ? AND used_at IS NULL AND expires_at > ? AND code_hash IS NOT NULL AND code_attempts < ?
       AND (SELECT coalesce(sum(code_attempts), 0) FROM login_tokens WHERE email = ? AND created_at > ?) < ?
     RETURNING token_hash, code_hash`,
  )
    .bind(email, now, MAX_CODE_ATTEMPTS, email, now - 60 * 60 * 1000, MAX_CODE_FAILURES_PER_HOUR)
    .first<{ token_hash: string; code_hash: string }>();
  if (!live) {
    const recent = await c.env.DB.prepare(`SELECT coalesce(sum(code_attempts), 0) AS n FROM login_tokens WHERE email = ? AND created_at > ?`)
      .bind(email, now - 60 * 60 * 1000)
      .first<{ n: number }>();
    if ((recent?.n ?? 0) >= MAX_CODE_FAILURES_PER_HOUR) {
      throw new AppError("rate_limited", "Too many wrong codes. Use the sign-in link in your email, or try the code again in an hour.");
    }
    throw new AppError("unauthorized", "That code is invalid or has expired. Request a new sign-in email.");
  }
  const right = timingSafeEqual(live.code_hash, await codeHashFor(c.env, email, code));
  // Consume it (which also retires its link); only one request can.
  const row = right
    ? await c.env.DB.prepare(`UPDATE login_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL RETURNING email`)
        .bind(now, live.token_hash)
        .first<{ email: string }>()
    : null;
  if (!row) throw new AppError("unauthorized", "That code is invalid or has expired. Request a new sign-in email.");

  await signInEmail(c, row.email, now);
  return c.json({ ok: true });
});

async function closeAllUserSockets(env: Env, userId: string): Promise<void> {
  const { results } = await env.DB.prepare(`SELECT workspace_id FROM memberships WHERE user_id = ?`)
    .bind(userId)
    .all<{ workspace_id: string }>();
  await Promise.allSettled(results.map((r) => workspaceStub(env, r.workspace_id).closeUserSockets(userId)));
}

auth.post("/auth/logout", async (c) => {
  await destroySession(c, c.get("sessionHash"));
  return c.json({ ok: true });
});

auth.post("/auth/logout-all", async (c) => {
  const uid = c.get("user").id;
  await c.env.DB.prepare(`DELETE FROM sessions WHERE user_id = ?`).bind(uid).run();
  await destroySession(c, undefined);
  c.executionCtx.waitUntil(closeAllUserSockets(c.env, uid));
  return c.json({ ok: true });
});

async function loadUserProfile(c: Ctx) {
  const user = c.get("user");
  const { results } = await c.env.DB.prepare(
    `SELECT w.id, w.name, w.inbound_alias, m.role FROM memberships m JOIN workspaces w ON w.id = m.workspace_id
     WHERE m.user_id = ? ORDER BY w.created_at`,
  )
    .bind(user.id)
    .all<{ id: string; name: string; inbound_alias: string; role: string }>();
  const prefs = await c.env.DB.prepare(`SELECT timezone, digest, notify_prefs, email_signature FROM users WHERE id = ?`)
    .bind(user.id)
    .first<{ timezone: string | null; digest: number; notify_prefs: string | null; email_signature: string | null }>();
  return {
    user: {
      ...user,
      timezone: prefs?.timezone ?? null,
      digest: !!prefs?.digest,
      notify_prefs: parseNotifyPrefs(prefs?.notify_prefs),
      email_signature: prefs?.email_signature ?? null,
    },
    workspaces: results.map((w) => ({
      id: w.id,
      name: w.name,
      role: w.role,
      inbound_address: `${w.inbound_alias}@${c.env.INBOUND_DOMAIN}`,
    })),
  };
}

/** Lightweight session probe for public pages (returns 200 whether signed in or not). */
auth.get("/auth/session", async (c) => {
  if (!c.get("user")) return c.json({ signed_in: false });
  return c.json({ signed_in: true, ...(await loadUserProfile(c)) });
});

auth.get("/me", async (c) => c.json(await loadUserProfile(c)));

auth.patch("/me", async (c) => {
  const { name } = parse(profileInput, await jsonBody(c, 10_000));
  await c.env.DB.prepare(`UPDATE users SET name = ? WHERE id = ?`).bind(name, c.get("user").id).run();
  return c.json({ ok: true });
});

/** Timezone (set automatically from the browser), daily summary, email signature, and per-event email notifications. */
auth.patch("/me/preferences", async (c) => {
  const input = parse(
    z.object({
      timezone: z.string().max(64).optional(),
      digest: z.boolean().optional(),
      notify_prefs: notifyPrefsPatchSchema.optional(),
      email_signature: z.string().trim().max(1000).nullable().optional(),
    }),
    await jsonBody(c, 8_000),
  );
  const uid = c.get("user").id;
  if (input.timezone !== undefined && !validTimeZone(input.timezone)) throw new AppError("validation", "Unknown timezone");
  if (input.timezone !== undefined) await c.env.DB.prepare(`UPDATE users SET timezone = ? WHERE id = ?`).bind(input.timezone, uid).run();
  if (input.digest !== undefined) await c.env.DB.prepare(`UPDATE users SET digest = ? WHERE id = ?`).bind(+input.digest, uid).run();
  if (input.email_signature !== undefined) {
    const sig = input.email_signature && input.email_signature.length > 0 ? input.email_signature : null;
    await c.env.DB.prepare(`UPDATE users SET email_signature = ? WHERE id = ?`).bind(sig, uid).run();
  }
  if (input.notify_prefs !== undefined) {
    const existing = await c.env.DB.prepare(`SELECT notify_prefs FROM users WHERE id = ?`).bind(uid).first<{ notify_prefs: string | null }>();
    const merged = { ...parseNotifyPrefs(existing?.notify_prefs), ...input.notify_prefs };
    await c.env.DB.prepare(`UPDATE users SET notify_prefs = ? WHERE id = ?`).bind(JSON.stringify(merged), uid).run();
  }
  return c.json({ ok: true });
});

const sessionRef = async (idHash: string) => (await sha256(`session-ref:${idHash}`)).slice(0, 24);

function describeUserAgent(ua: string | null): string {
  const s = (ua ?? "").trim();
  if (!s) return "Unknown device";
  const browser = /Edg\//.test(s)
    ? "Edge"
    : /Chrome\//.test(s) && !/Chromium\//.test(s)
      ? "Chrome"
      : /Firefox\//.test(s)
        ? "Firefox"
        : /Safari\//.test(s)
          ? "Safari"
          : "Browser";
  const os = /iPhone|iPad|iPod/.test(s)
    ? "iOS"
    : /Android/.test(s)
      ? "Android"
      : /Mac OS X|Macintosh/.test(s)
        ? "macOS"
        : /Windows/.test(s)
          ? "Windows"
          : /Linux/.test(s)
            ? "Linux"
            : null;
  return os ? `${browser} on ${os}` : browser;
}

/** Active browser sessions for the signed-in user (never exposes raw session hashes). */
auth.get("/me/sessions", async (c) => {
  if (c.get("apiKey")) throw new AppError("forbidden", "Sessions can only be managed from a browser sign-in");
  const now = Date.now();
  const idleCutoff = now - 7 * DAY;
  const currentHash = c.get("sessionHash");
  const { results } = await c.env.DB.prepare(
    `SELECT id_hash, created_at, expires_at, last_seen_at, user_agent
     FROM sessions
     WHERE user_id = ? AND expires_at > ? AND last_seen_at > ?
     ORDER BY last_seen_at DESC`,
  )
    .bind(c.get("user").id, now, idleCutoff)
    .all<{ id_hash: string; created_at: number; expires_at: number; last_seen_at: number; user_agent: string | null }>();
  const items = await Promise.all(
    results.map(async (r) => ({
      id: await sessionRef(r.id_hash),
      device: describeUserAgent(r.user_agent),
      user_agent: (r.user_agent ?? "").slice(0, 160),
      created_at: r.created_at,
      last_seen_at: r.last_seen_at,
      expires_at: r.expires_at,
      current: r.id_hash === currentHash,
    })),
  );
  return c.json({ items });
});

/** Revoke one active session belonging to the signed-in user. */
auth.delete("/me/sessions/:id", async (c) => {
  if (c.get("apiKey")) throw new AppError("forbidden", "Sessions can only be managed from a browser sign-in");
  const targetRef = c.req.param("id");
  if (!/^[a-f0-9]{24}$/.test(targetRef)) throw new AppError("not_found", "Session not found");
  const uid = c.get("user").id;
  const { results } = await c.env.DB.prepare(`SELECT id_hash FROM sessions WHERE user_id = ?`)
    .bind(uid)
    .all<{ id_hash: string }>();
  let matchedHash: string | null = null;
  for (const row of results) {
    if ((await sessionRef(row.id_hash)) === targetRef) {
      matchedHash = row.id_hash;
      break;
    }
  }
  if (!matchedHash) throw new AppError("not_found", "Session not found");
  await c.env.DB.prepare(`DELETE FROM sessions WHERE id_hash = ? AND user_id = ?`).bind(matchedHash, uid).run();
  const current = matchedHash === c.get("sessionHash");
  if (current) await destroySession(c, matchedHash);
  // Close open sockets so a revoked browser stops receiving live events immediately; remaining valid sessions reconnect cleanly.
  c.executionCtx.waitUntil(closeAllUserSockets(c.env, uid));
  return c.json({ ok: true, revoked_current: current });
});

export const unsubscribePage = (title: string, body: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>body{font-family:system-ui,sans-serif;max-width:480px;margin:15vh auto;padding:0 16px;color:#111;line-height:1.5}button{font:inherit;background:#4f46e5;color:#fff;border:0;border-radius:6px;padding:10px 18px;cursor:pointer}</style></head><body>${body}</body></html>`;
export const unsubscribeHeaders = { "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'" };
async function unsubscribeUser(c: Ctx): Promise<boolean> {
  const u = c.req.query("u") ?? "";
  const t = c.req.query("t") ?? "";
  if (!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(u) || t.length < 20 || t.length > 100) return false;
  const row = await c.env.DB.prepare(`SELECT unsubscribe_token FROM users WHERE id = ?`).bind(u).first<{ unsubscribe_token: string | null }>();
  if (!row?.unsubscribe_token || !timingSafeEqual(row.unsubscribe_token, t)) return false;
  await c.env.DB.prepare(`UPDATE users SET digest = 0 WHERE id = ?`).bind(u).run();
  return true;
}
/** Link from the email body: a confirm button (GETs must not change anything, so link scanners can't unsubscribe people). */
auth.get("/digest/unsubscribe", (c) => {
  const qs = new URL(c.req.url).search;
  return c.html(
    unsubscribePage(
      "Unsubscribe",
      `<h1>Stop the daily summary?</h1><p>You won't get the 7am summary email any more. You can turn it back on in Settings.</p><form method="post" action="/api/digest/unsubscribe${escapeHtml(qs)}"><button type="submit">Unsubscribe</button></form>`,
    ),
    200,
    unsubscribeHeaders,
  );
});
/** Form submit, and mail apps' one-click unsubscribe (RFC 8058 POST). */
auth.post("/digest/unsubscribe", async (c) => {
  const ok = await unsubscribeUser(c);
  return c.html(
    unsubscribePage(ok ? "Unsubscribed" : "Link not valid", ok ? "<h1>You're unsubscribed</h1><p>No more daily summaries. You can turn them back on in Settings.</p>" : "<h1>That link isn't valid</h1><p>Turn the summary off in Settings instead.</p>"),
    ok ? 200 : 400,
    unsubscribeHeaders,
  );
});

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** The app's own host name, which a Turnstile pass must have been solved on. */
const appHost = (env: Env) => {
  try {
    return new URL(env.APP_URL).hostname;
  } catch {
    return "";
  }
};

export async function verifyTurnstile(env: Env, token: string | undefined, ip: string) {
  if (!env.TURNSTILE_SECRET) {
    // Skipped only in tests and local development; any deployed environment fails closed.
    const local = env.ENVIRONMENT === "test" || (env.ENVIRONMENT === "development" && ["localhost", "127.0.0.1"].includes(appHost(env)));
    if (!local) throw new AppError("forbidden", "Bot protection is not configured");
    return;
  }
  if (!token) throw new AppError("forbidden", "Please complete the bot check");
  const body = new FormData();
  body.set("secret", env.TURNSTILE_SECRET);
  body.set("response", token);
  body.set("remoteip", ip);
  let res: Response;
  try {
    res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      body,
      signal: AbortSignal.timeout(8_000),
    });
  } catch {
    throw new AppError("unavailable", "Bot check service unavailable. Please try again.");
  }
  if (!res.ok) throw new AppError("unavailable", "Bot check service unavailable. Please try again.");
  const data = (await res.json()) as { success: boolean; hostname?: string };
  if (!data.success) throw new AppError("forbidden", "Bot check failed. Please try again.");
  // A pass solved on someone else's site (with our public site key) doesn't count.
  if (env.ENVIRONMENT === "production" && data.hostname !== appHost(env)) throw new AppError("forbidden", "Bot check failed. Please try again.");
}
