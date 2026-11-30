/** Per-user daily caps, counted across all of the user's workspaces (UTC day). */
export const USER_DAILY_LIMITS = { email: 100 } as const;

/**
 * Count one use of a capped action for this user today. Returns false, and
 * counts nothing, once the user is at the limit. A single atomic statement,
 * so parallel requests can't slip past the cap.
 */
export async function takeUserDaily(db: D1Database, userId: string, kind: keyof typeof USER_DAILY_LIMITS, limit: number = USER_DAILY_LIMITS[kind], now = Date.now()): Promise<boolean> {
  const day = new Date(now).toISOString().slice(0, 10);
  const row = await db
    .prepare(
      `INSERT INTO daily_usage (user_id, day, kind, n) VALUES (?, ?, ?, 1)
       ON CONFLICT (user_id, day, kind) DO UPDATE SET n = n + 1 WHERE n < ?
       RETURNING n`,
    )
    .bind(userId, day, kind, limit)
    .first<{ n: number }>();
  return row !== null;
}
