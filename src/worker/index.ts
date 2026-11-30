import { app } from "./app";
import { handleInboundEmail } from "./email/inbound";
import { handleQueue, type QueueMessage } from "./queue";

export { WorkspaceDO } from "./do/workspace";
export { AutomationWorkflow } from "./workflows";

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
  async scheduled(_controller, env, ctx) {
    const now = Date.now();
    ctx.waitUntil(
      env.DB.batch([
        env.DB.prepare(`DELETE FROM sessions WHERE expires_at < ?`).bind(now),
        env.DB.prepare(`DELETE FROM login_tokens WHERE expires_at < ?`).bind(now - 86_400_000),
      ]),
    );
    await backupAll(env, new Date(now).toISOString().slice(0, 10));
  },
} satisfies ExportedHandler<Env>;

export async function backupAll(env: Env, date: string): Promise<number> {
  let after = "";
  let count = 0;
  for (;;) {
    const { results } = await env.DB.prepare(`SELECT id FROM workspaces WHERE id > ? ORDER BY id LIMIT 50`)
      .bind(after)
      .all<{ id: string }>();
    if (!results.length) return count;
    for (const w of results) {
      try {
        const data = await env.WORKSPACE.getByName(w.id).exportAll();
        await env.FILES.put(`backups/${w.id}/${date}.json`, JSON.stringify(data), {
          httpMetadata: { contentType: "application/json" },
        });
        count++;
      } catch (err) {
        console.error(JSON.stringify({ level: "error", where: "backup", workspace: w.id, error: String(err) }));
      }
    }
    after = results[results.length - 1].id;
  }
}
