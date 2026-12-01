import type { Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";

/**
 * D1 read replication. Reads may be served by a replica near the Worker
 * instead of the primary. A "bookmark" keeps each browser consistent with its
 * own writes: every response hands back the newest database version that
 * request saw, and the next request asks for a copy at least that fresh. So a
 * user always sees their own changes; another user's change may take a moment
 * (replication lag, normally well under a second) to show up.
 *
 * Has no effect until read replication is switched on for the database, and
 * none in local development.
 */
export const DB_BOOKMARK_COOKIE = "__Host-db";
const BOOKMARK = /^[0-9a-f-]{20,120}$/i;

/** The constraint to open a session with: the browser's bookmark if it is well-formed, else any replica. */
export function sessionConstraint(cookie: string | undefined): string {
  return cookie && BOOKMARK.test(cookie) ? cookie : "first-unconstrained";
}

type SessionDb = Pick<D1Database, "prepare" | "batch"> & { getBookmark(): string | null };

/**
 * Run the rest of the request against one D1 session, then remember its
 * bookmark. `useCookie` is false for API-key clients, which keep no cookies.
 */
export async function withDbSession(c: Context, next: () => Promise<void>, useCookie: boolean): Promise<void> {
  const db = c.env.DB as D1Database & { withSession?: (constraint: string) => SessionDb };
  if (typeof db.withSession !== "function") return next();
  const before = useCookie ? getCookie(c, DB_BOOKMARK_COOKIE) : undefined;
  // API-key clients keep no bookmark cookie; pin to primary so key revocations and role changes take effect immediately.
  const session = db.withSession(useCookie ? sessionConstraint(before) : "first-primary");
  // Route code keeps using `c.env.DB`; for this request that is the session.
  c.env = { ...c.env, DB: session as unknown as D1Database };
  await next();
  if (!useCookie || c.res.status === 101) return;
  const after = session.getBookmark();
  if (after && after !== before && BOOKMARK.test(after)) {
    setCookie(c, DB_BOOKMARK_COOKIE, after, { path: "/", secure: true, httpOnly: true, sameSite: "Lax", maxAge: 3600 });
  }
}
