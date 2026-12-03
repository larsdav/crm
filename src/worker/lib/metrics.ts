/**
 * Product counters in Workers Analytics Engine (the METRICS dataset), next to the per-request
 * points app.ts writes. Query with SQL, e.g.
 *   SELECT blob2 AS method, sum(_sample_interval) FROM crm_api
 *   WHERE blob1 = 'signup' AND timestamp > NOW() - INTERVAL '7' DAY GROUP BY method
 * Holds no personal data: only the event name and how it happened. Never throws.
 */
export function countEvent(env: Env, event: "signup" | "workspace_created", detail: string): void {
  try {
    env.METRICS?.writeDataPoint({ blobs: [event, detail], doubles: [1], indexes: [event] });
  } catch {
    // Metrics must never break a request.
  }
}

/** Run after `INSERT OR IGNORE INTO users`: counts it as a sign-up only if a row was added. */
export function countSignup(env: Env, result: D1Result, method: string): void {
  if ((result.meta?.changes ?? 0) > 0) countEvent(env, "signup", method);
}
