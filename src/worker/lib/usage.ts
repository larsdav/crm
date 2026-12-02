import { AppError } from "./errors";

/** Per-user daily caps, counted across all of the user's workspaces (UTC day). */
export const USER_DAILY_LIMITS = { email: 100 } as const;

/**
 * Count one use of a capped action for this user today. Returns false, and
 * counts nothing, once the user is at the limit. A single atomic statement,
 * so parallel requests can't slip past the cap.
 */
export async function takeUserDaily(
  db: D1Database,
  userId: string,
  kind: keyof typeof USER_DAILY_LIMITS,
  limit: number = USER_DAILY_LIMITS[kind],
  now = Date.now(),
  count = 1,
): Promise<boolean> {
  if (count > limit) return false;
  const day = new Date(now).toISOString().slice(0, 10);
  const row = await db
    .prepare(
      `INSERT INTO daily_usage (user_id, day, kind, n) VALUES (?, ?, ?, ?)
       ON CONFLICT (user_id, day, kind) DO UPDATE SET n = n + excluded.n WHERE n + excluded.n <= ?
       RETURNING n`,
    )
    .bind(userId, day, kind, count, limit)
    .first<{ n: number }>();
  return row !== null;
}

/**
 * Every email a person triggers (invites, sequence steps, report sends, emails
 * to contacts) goes out from the platform's own domain, so each one counts
 * against a short-term rate limit and the sender's daily cap. API keys can't
 * send on a person's behalf.
 */
export async function requireEmailBudget(
  c: { env: Env; get(key: "user"): { id: string }; get(key: "apiKey"): unknown },
  count = 1,
): Promise<void> {
  if (c.get("apiKey")) throw new AppError("forbidden", "Emails can only be sent from the app");
  const user = c.get("user");
  const rl = await c.env.RL_EMAIL.limit({ key: `user:${user.id}` });
  if (!rl.success) throw new AppError("rate_limited", "You're sending emails too quickly. Try again in a minute.");
  if (!(await takeUserDaily(c.env.DB, user.id, "email", undefined, undefined, count))) {
    throw new AppError("rate_limited", "You've reached today's limit for emails sent from the CRM. It resets at midnight UTC.");
  }
}
