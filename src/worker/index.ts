import { app } from "./app";
import { receiveEmail } from "./email/inbound";
import { backupWorkspace, handleQueue, type QueueMessage } from "./queue";

export { WorkspaceDO } from "./do/workspace";
export { AutomationWorkflow } from "./workflows";
export { ExportWorkflow, RestoreWorkflow, WorkspaceDeletionWorkflow } from "./jobs";
// The entry module may only export handlers and classes (Workers runtime rule), so constants live elsewhere.
import { DIGEST_CRON, dueDigests } from "./digest";

export default {
  fetch: app.fetch,

  async queue(batch, env) {
    await handleQueue(batch as MessageBatch<QueueMessage>, env);
  },

  async email(message: ForwardableEmailMessage, env: Env, _ctx?: ExecutionContext) {
    await receiveEmail(message, env);
  },

  /** Hourly: queue daily summaries. Nightly: queue a backup for every workspace and purge expired auth rows. */
  async scheduled(controller, env, ctx) {
    const now = Date.now();
    // Hourly: queue daily summaries and process automated follow-up sequences.
    if (controller.cron === DIGEST_CRON) {
      const due = await dueDigests(env, now);
      for (let i = 0; i < due.length; i += 100) await env.JOBS.sendBatch(due.slice(i, i + 100).map((d) => ({ body: { kind: "digest" as const, ...d } })));
      // One message per workspace: each gets its own invocation and retries, so the hourly work
      // keeps up as customers are added instead of timing out partway through the list.
      await enqueueHourly(env, now);
      // Every start of an SSO sign-in leaves a row; don't let a day's worth pile up.
      ctx.waitUntil(env.DB.prepare(`DELETE FROM saml_requests WHERE expires_at < ?`).bind(now).run());
      return;
    }
    ctx.waitUntil(purgeExpired(env, now));
    await enqueueBackups(env, new Date(now).toISOString().slice(0, 10));
  },
} satisfies ExportedHandler<Env>;

/** Remove control-plane rows that can never be used again. Returns rows removed per table. */
export async function purgeExpired(env: Env, now = Date.now()): Promise<Record<string, number>> {
  const DAY = 86_400_000;
  const res = await env.DB.batch([
    env.DB.prepare(`DELETE FROM sessions WHERE expires_at < ?`).bind(now),
    env.DB.prepare(`DELETE FROM login_tokens WHERE expires_at < ?`).bind(now - DAY),
    env.DB.prepare(`DELETE FROM oauth_states WHERE expires_at < ?`).bind(now),
    env.DB.prepare(`DELETE FROM saml_requests WHERE expires_at < ?`).bind(now),
    env.DB.prepare(`DELETE FROM webauthn_challenges WHERE expires_at < ?`).bind(now),
    // Expired or accepted invites are kept 30 days for reference, then dropped.
    env.DB.prepare(`DELETE FROM invites WHERE expires_at < ? OR accepted_at < ?`).bind(now - 30 * DAY, now - 30 * DAY),
    env.DB.prepare(`DELETE FROM daily_usage WHERE day < ?`).bind(new Date(now - 2 * DAY).toISOString().slice(0, 10)),
  ]);
  const names = ["sessions", "login_tokens", "oauth_states", "saml_requests", "webauthn_challenges", "invites", "daily_usage"];
  return Object.fromEntries(names.map((n, i) => [n, res[i].meta.changes ?? 0]));
}

/**
 * Put one backup message per workspace on the queue. Each workspace is then
 * handled in its own invocation with its own retries, so one slow or failing
 * workspace can't hold up the rest and the nightly run scales with the queue.
 */
export async function enqueueBackups(env: Env, date: string): Promise<number> {
  let after = "";
  let queued = 0;
  for (;;) {
    const { results } = await env.DB.prepare(`SELECT id FROM workspaces WHERE id > ? ORDER BY id LIMIT 100`).bind(after).all<{ id: string }>();
    if (!results.length) return queued;
    await env.JOBS.sendBatch(results.map((w) => ({ body: { kind: "backup", workspace_id: w.id, date } satisfies QueueMessage })));
    queued += results.length;
    after = results[results.length - 1].id;
  }
}

/** Queue one "hourly" message per workspace (sequences, quote reminders, scheduled reports). */
export async function enqueueHourly(env: Env, at: number): Promise<number> {
  let after = "";
  let queued = 0;
  for (;;) {
    const { results } = await env.DB.prepare(`SELECT id FROM workspaces WHERE id > ? ORDER BY id LIMIT 100`).bind(after).all<{ id: string }>();
    if (!results.length) return queued;
    await env.JOBS.sendBatch(results.map((w) => ({ body: { kind: "hourly", workspace_id: w.id, at } satisfies QueueMessage })));
    queued += results.length;
    after = results[results.length - 1].id;
  }
}

/** Back up every workspace right now, in this invocation (restore drills and tests). Returns how many backups started. */
export async function backupAll(env: Env, date: string): Promise<number> {
  let after = "";
  let started = 0;
  for (;;) {
    const { results } = await env.DB.prepare(`SELECT id FROM workspaces WHERE id > ? ORDER BY id LIMIT 50`).bind(after).all<{ id: string }>();
    if (!results.length) return started;
    for (const w of results) {
      try {
        if (await backupWorkspace(env, w.id, date)) started++;
      } catch (err) {
        console.error(JSON.stringify({ level: "error", where: "backup", workspace: w.id, error: String(err) }));
      }
    }
    after = results[results.length - 1].id;
  }
}
