import { Hono } from "hono";
import { magicLinkInput, profileInput, tokenInput } from "../../shared/schema";
import { type AppEnv, exposeDevLinks, clientIp, jsonBody, parse } from "../lib/context";
import { AppError } from "../lib/errors";
import { sendActionEmail } from "../lib/mail";
import { enabledProviders } from "./auth-methods";
import { createSession, destroySession } from "../lib/session";
import { randomToken, sha256, ulid } from "../lib/util";

const LINK_TTL = 15 * 60 * 1000;

export const auth = new Hono<AppEnv>();

/** Public client config (no secrets). */
auth.get("/config", (c) => {
  // Same for every visitor and only changes on deploy: let browsers and the edge keep it briefly.
  c.header("cache-control", "public, max-age=300");
  return c.json({ turnstile_site_key: c.env.TURNSTILE_SITE_KEY, inbound_domain: c.env.INBOUND_DOMAIN, passkeys: true, sso: enabledProviders(c.env) });
});

/**
 * Request a sign-in link. Always answers 202 so the response never reveals
 * whether an account exists.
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

  const token = randomToken();
  const now = Date.now();
  await c.env.DB.prepare(`INSERT INTO login_tokens (token_hash, email, created_at, expires_at) VALUES (?, ?, ?, ?)`)
    .bind(await sha256(token), email, now, now + LINK_TTL)
    .run();

  // The link opens a page with a button; the token is only consumed by POST,
  // so email link scanners that prefetch URLs can't burn it.
  const url = `${c.env.APP_URL}/auth/verify#token=${token}`;
  if (exposeDevLinks(c)) {
    console.log(`[dev] sign-in link for ${email}: ${url}`);
    return c.json({ ok: true, dev_link: url }, 202);
  }
  c.executionCtx.waitUntil(
    sendActionEmail(c.env, {
      to: email,
      subject: "Your sign-in link",
      intro: "Use the button below to sign in. The link expires in 15 minutes and works once.",
      cta: "Sign in",
      url,
    }).catch((err) => console.error("magic link email failed", err)),
  );
  return c.json({ ok: true }, 202);
});

auth.post("/auth/verify", async (c) => {
  const { token } = parse(tokenInput, await jsonBody(c, 10_000));
  const rl = await c.env.RL_AUTH.limit({ key: `ip:${clientIp(c)}` });
  if (!rl.success) throw new AppError("rate_limited", "Too many attempts. Try again in a minute.");

  const now = Date.now();
  // Atomically consume the token: only one request can flip used_at.
  const row = await c.env.DB.prepare(
    `UPDATE login_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ? RETURNING email`,
  )
    .bind(now, await sha256(token), now)
    .first<{ email: string }>();
  if (!row) throw new AppError("unauthorized", "This sign-in link is invalid or has expired. Request a new one.");

  let user = await c.env.DB.prepare(`SELECT id FROM users WHERE email = ?`).bind(row.email).first<{ id: string }>();
  if (!user) {
    user = { id: ulid() };
    await c.env.DB.prepare(`INSERT INTO users (id, email, created_at) VALUES (?, ?, ?)`).bind(user.id, row.email, now).run();
  }
  await c.env.DB.prepare(`UPDATE users SET last_login_at = ? WHERE id = ?`).bind(now, user.id).run();
  await createSession(c, user.id);
  return c.json({ ok: true });
});

auth.post("/auth/logout", async (c) => {
  await destroySession(c, c.get("sessionHash"));
  return c.json({ ok: true });
});

auth.post("/auth/logout-all", async (c) => {
  await c.env.DB.prepare(`DELETE FROM sessions WHERE user_id = ?`).bind(c.get("user").id).run();
  await destroySession(c, undefined);
  return c.json({ ok: true });
});

auth.get("/me", async (c) => {
  const user = c.get("user");
  const { results } = await c.env.DB.prepare(
    `SELECT w.id, w.name, w.inbound_alias, m.role FROM memberships m JOIN workspaces w ON w.id = m.workspace_id
     WHERE m.user_id = ? ORDER BY w.created_at`,
  )
    .bind(user.id)
    .all<{ id: string; name: string; inbound_alias: string; role: string }>();
  return c.json({
    user,
    workspaces: results.map((w) => ({
      id: w.id,
      name: w.name,
      role: w.role,
      inbound_address: `${w.inbound_alias}@${c.env.INBOUND_DOMAIN}`,
    })),
  });
});

auth.patch("/me", async (c) => {
  const { name } = parse(profileInput, await jsonBody(c, 10_000));
  await c.env.DB.prepare(`UPDATE users SET name = ? WHERE id = ?`).bind(name, c.get("user").id).run();
  return c.json({ ok: true });
});

async function verifyTurnstile(env: Env, token: string | undefined, ip: string) {
  if (!env.TURNSTILE_SECRET) {
    // Only allowed outside production; production fails closed.
    if (env.ENVIRONMENT === "production") throw new AppError("forbidden", "Bot protection is not configured");
    return;
  }
  if (!token) throw new AppError("forbidden", "Please complete the bot check");
  const body = new FormData();
  body.set("secret", env.TURNSTILE_SECRET);
  body.set("response", token);
  body.set("remoteip", ip);
  const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body });
  const data = (await res.json()) as { success: boolean };
  if (!data.success) throw new AppError("forbidden", "Bot check failed. Please try again.");
}
