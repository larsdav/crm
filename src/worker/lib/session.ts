import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { Ctx, User } from "./context";
import { DAY, randomToken, sha256 } from "./util";

export const SESSION_COOKIE = "__Host-sid";
const ABSOLUTE_TTL = 30 * DAY;
const IDLE_TTL = 7 * DAY;
const TOUCH_EVERY = 60 * 60 * 1000;

export async function createSession(c: Ctx, userId: string): Promise<void> {
  const token = randomToken();
  const now = Date.now();
  await c.env.DB.prepare(
    `INSERT INTO sessions (id_hash, user_id, created_at, expires_at, last_seen_at, user_agent) VALUES (?, ?, ?, ?, ?, ?)`,
  )
    .bind(await sha256(token), userId, now, now + ABSOLUTE_TTL, now, (c.req.header("user-agent") ?? "").slice(0, 300))
    .run();
  setCookie(c, SESSION_COOKIE, token, {
    path: "/",
    secure: true,
    httpOnly: true,
    sameSite: "Lax",
    maxAge: ABSOLUTE_TTL / 1000,
  });
}

/** Resolve the session cookie to a user, enforcing absolute and idle expiry. */
export async function loadSession(c: Ctx): Promise<{ user: User; hash: string } | null> {
  const token = getCookie(c, SESSION_COOKIE);
  if (!token || token.length > 100) return null;
  const hash = await sha256(token);
  const row = await c.env.DB.prepare(
    `SELECT s.expires_at, s.last_seen_at, u.id, u.email, u.name
     FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id_hash = ?`,
  )
    .bind(hash)
    .first<{ expires_at: number; last_seen_at: number; id: string; email: string; name: string | null }>();
  const now = Date.now();
  if (!row || row.expires_at < now || row.last_seen_at + IDLE_TTL < now) {
    if (row) await c.env.DB.prepare(`DELETE FROM sessions WHERE id_hash = ?`).bind(hash).run();
    return null;
  }
  if (now - row.last_seen_at > TOUCH_EVERY) {
    c.executionCtx.waitUntil(
      c.env.DB.prepare(`UPDATE sessions SET last_seen_at = ? WHERE id_hash = ?`).bind(now, hash).run(),
    );
  }
  return { user: { id: row.id, email: row.email, name: row.name }, hash };
}

export async function destroySession(c: Ctx, hash: string | undefined) {
  if (hash) await c.env.DB.prepare(`DELETE FROM sessions WHERE id_hash = ?`).bind(hash).run();
  deleteCookie(c, SESSION_COOKIE, { path: "/", secure: true });
}
