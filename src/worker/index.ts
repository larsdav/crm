import { app } from "./app";
import { handleInboundEmail } from "./email/inbound";
import { handleQueue, type QueueMessage } from "./queue";

export { WorkspaceDO } from "./do/workspace";
export { AutomationWorkflow } from "./workflows";
export { ExportWorkflow, RestoreWorkflow, WorkspaceDeletionWorkflow } from "./jobs";
import { deletePrefix } from "./jobs";
// The entry module may only export handlers and classes (Workers runtime rule), so constants live elsewhere.
import { DIGEST_CRON, dueDigests } from "./digest";

export default {
  fetch: app.fetch,

  async queue(batch, env) {
    await handleQueue(batch as MessageBatch<QueueMessage>, env);
  },

  async email(message, env) {
    try {
      await handleInboundEmail(message, env);
    } catch (err) {
      console.error(JSON.stringify({ level: "error", where: "email", error: String(err) }));
      message.setReject("Temporary failure, please retry");
    }
  },

  /** Nightly: back up every workspace to R2 and purge expired auth rows. */
  async scheduled(controller, env, ctx) {
    const now = Date.now();
    // Hourly: queue the daily summaries for users whose local time is 7am.
    if (controller.cron === DIGEST_CRON) {
      const due = await dueDigests(env, now);
      for (let i = 0; i < due.length; i += 100) await env.EVENTS.sendBatch(due.slice(i, i + 100).map((d) => ({ body: { kind: "digest" as const, ...d } })));
      return;
    }
    ctx.waitUntil(
      env.DB.batch([
        env.DB.prepare(`DELETE FROM sessions WHERE expires_at < ?`).bind(now),
        env.DB.prepare(`DELETE FROM login_tokens WHERE expires_at < ?`).bind(now - 86_400_000),
      ]),
    );
    await backupAll(env, new Date(now).toISOString().slice(0, 10));
  },
} satisfies ExportedHandler<Env>;

/**
 * Start one backup Workflow per workspace (idempotent per day) and remove
 * backups older than 30 days and exports older than 7 days.
 */
export async function backupAll(env: Env, date: string): Promise<number> {
  let after = "";
  let started = 0;
  const now = Date.now();
  for (;;) {
    const { results } = await env.DB.prepare(`SELECT id FROM workspaces WHERE id > ? ORDER BY id LIMIT 50`).bind(after).all<{ id: string }>();
    if (!results.length) return started;
    for (const w of results) {
      try {
        const stub = env.WORKSPACE.getByName(w.id);
        const jobId = `backup-${date}`;
        const prefix = `backups/${w.id}/${date}`;
        await stub.startJob(jobId, "backup", prefix, null);
        try {
          await env.EXPORTS.create({ id: `backup-${w.id}-${date}`, params: { workspace_id: w.id, job_id: jobId, prefix } });
          started++;
        } catch (err) {
          if (!/already exists/i.test(String(err))) throw err;
        }
        for (const [kind, days] of [["backup", 30], ["export", 7]] as const) {
          for (const j of (await stub.expiredJobs(kind, now - days * 86_400_000)) as unknown as { id: string; r2_prefix: string }[]) {
            await deletePrefix(env.FILES, `${j.r2_prefix}/`);
            await stub.deleteJob(j.id);
          }
        }
      } catch (err) {
        console.error(JSON.stringify({ level: "error", where: "backup", workspace: w.id, error: String(err) }));
      }
    }
    after = results[results.length - 1].id;
  }
}
