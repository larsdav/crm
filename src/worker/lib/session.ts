import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { Role } from "../../shared/schema";
import type { Ctx, Membership, User } from "./context";
import { AppError } from "./errors";
import { DAY, randomToken, sha256 } from "./util";

export const SESSION_COOKIE = "__Host-sid";
const ABSOLUTE_TTL = 30 * DAY;
const IDLE_TTL = 7 * DAY;
const TOUCH_EVERY = 60 * 60 * 1000;

/** How a session was signed in to. "Require SSO" signs out every session that isn't "sso". */
export type SignInMethod = "email" | "passkey" | "google" | "microsoft" | "sso";

export async function createSession(c: Ctx, userId: string, method: SignInMethod): Promise<void> {
  const token = randomToken();
  const now = Date.now();
  // Signing in again from this browser replaces its previous session instead of leaving it behind.
  const previous = getCookie(c, SESSION_COOKIE);
  await c.env.DB.batch([
    ...(previous && previous.length <= 100 ? [c.env.DB.prepare(`DELETE FROM sessions WHERE id_hash = ?`).bind(await sha256(previous))] : []),
    c.env.DB.prepare(
      `INSERT INTO sessions (id_hash, user_id, created_at, expires_at, last_seen_at, user_agent, method) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).bind(await sha256(token), userId, now, now + ABSOLUTE_TTL, now, (c.req.header("user-agent") ?? "").slice(0, 300), method),
  ]);
  setCookie(c, SESSION_COOKIE, token, {
    path: "/",
    secure: true,
    httpOnly: true,
    sameSite: "Lax",
    maxAge: ABSOLUTE_TTL / 1000,
  });
}

/**
 * Resolve the session cookie to a user, enforcing absolute and idle expiry.
 * For workspace routes pass `workspaceId`: the user's membership of that
 * workspace is read in the same query (`membership` is null when they have
 * none), saving a second database round trip on every request.
 */
export async function loadSession(c: Ctx, workspaceId?: string): Promise<{ user: User; hash: string; membership?: Membership | null } | null> {
  const token = getCookie(c, SESSION_COOKIE);
  if (!token || token.length > 100) return null;
  const hash = await sha256(token);
  const row = await c.env.DB.prepare(
    `SELECT s.expires_at, s.last_seen_at, u.id, u.email, u.name,
            w.id AS workspace_id, w.name AS workspace_name, w.inbound_alias, m.role
     FROM sessions s JOIN users u ON u.id = s.user_id
     LEFT JOIN memberships m ON m.user_id = u.id AND m.workspace_id = ?
     LEFT JOIN workspaces w ON w.id = m.workspace_id
     WHERE s.id_hash = ?`,
  )
    .bind(workspaceId ?? "", hash)
    .first<{ expires_at: number; last_seen_at: number; id: string; email: string; name: string | null; workspace_id: string | null; workspace_name: string | null; inbound_alias: string | null; role: Role | null }>();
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
  const membership =
    workspaceId === undefined
      ? undefined
      : row.workspace_id && row.role
        ? { workspace_id: row.workspace_id, workspace_name: row.workspace_name!, inbound_alias: row.inbound_alias!, role: row.role }
        : null;
  return { user: { id: row.id, email: row.email, name: row.name }, hash, membership };
}

export async function destroySession(c: Ctx, hash: string | undefined) {
  if (hash) await c.env.DB.prepare(`DELETE FROM sessions WHERE id_hash = ?`).bind(hash).run();
  deleteCookie(c, SESSION_COOKIE, { path: "/", secure: true });
}

/** How recently someone must have signed in to add a sign-in method or delete their account. */
export const RECENT_SIGN_IN_MS = 10 * 60 * 1000;

/**
 * For changes a stolen session could use to stay in for good (adding a passkey) or do lasting
 * damage with (deleting the account): the session must have been signed in within the last few
 * minutes. The `reauth` detail lets the app send the person to sign in again.
 */
export async function requireRecentSignIn(c: Ctx, now = Date.now()): Promise<void> {
  const hash = c.get("sessionHash");
  const row = hash ? await c.env.DB.prepare(`SELECT created_at FROM sessions WHERE id_hash = ?`).bind(hash).first<{ created_at: number }>() : null;
  if (!row || now - row.created_at > RECENT_SIGN_IN_MS) {
    throw new AppError("forbidden", "For your security, sign in again to do this.", { reauth: true });
  }
}
