import { workspaceStub } from "./context";
import { sendActionEmail } from "./mail";

export interface ExpiringQuoteRow {
  id: string;
  number: number;
  title: string | null;
  deal_name: string;
  valid_until: string;
  currency: string;
  total_minor: number;
  recipient_email: string;
  recipient_name: string | null;
  owner_id: string | null;
  share_enabled: boolean;
}

/** Send expiry reminder emails for sent quotes expiring within 3 days in one workspace. */
export async function runWorkspaceQuoteNudges(env: Env, wid: string, now = Date.now()): Promise<number> {
  const ws = await env.DB.prepare(`SELECT id, name FROM workspaces WHERE id = ?`).bind(wid).first<{ id: string; name: string }>();
  if (!ws) return 0;

  const stub = workspaceStub(env, wid);
  const expiring = (await stub.listExpiringQuotes(now, 3)) as unknown as ExpiringQuoteRow[];
  if (!expiring.length) return 0;

  let nudged = 0;
  for (const q of expiring) {
    if (!(await stub.reserveDaily("email", undefined, now))) break;
    const total = new Intl.NumberFormat("en-US", { style: "currency", currency: q.currency || "USD" }).format(q.total_minor / 100);
    const label = q.title ? `Q-${q.number} (${q.title})` : `Q-${q.number}`;
    try {
      await env.EMAIL.send({
        from: { email: env.MAIL_FROM, name: ws.name },
        to: q.recipient_email,
        subject: `Reminder: Quote ${label} expires on ${q.valid_until}`,
        text: `Hi${q.recipient_name ? ` ${q.recipient_name}` : ""},\n\nJust a quick reminder that quote ${label} for ${total} is valid until ${q.valid_until}.\n\nPlease reply to this email if you have any questions or would like to move forward.\n\n— ${ws.name}`,
      });
      await stub.markQuoteExpiryNudged(q.id, now);
      if (q.owner_id) {
        await stub.createNotification({
          user_id: q.owner_id,
          type: "quote_expiring",
          title: `Expiry reminder sent for Q-${q.number}`,
          body: `Reminded ${q.recipient_email} — valid until ${q.valid_until}`,
          link: `/w/${wid}/quotes/${q.id}`,
        });
        const owner = await env.DB.prepare(`SELECT email FROM users WHERE id = ?`).bind(q.owner_id).first<{ email: string }>();
        if (owner?.email) {
          await sendActionEmail(env, {
            to: owner.email,
            subject: `Quote Q-${q.number} expires on ${q.valid_until}`,
            intro: `We sent an automatic expiry reminder to ${q.recipient_email} for quote ${label} (${total}).`,
            cta: "Open quote",
            url: `${env.APP_URL}/w/${wid}/quotes/${q.id}`,
          }).catch(() => {});
        }
      }
      nudged++;
    } catch (err) {
      console.error(JSON.stringify({ level: "warn", where: "quote-nudges", wid, quote: q.id, error: String(err) }));
    }
  }
  return nudged;
}

/** Hourly cron runner across workspaces for quote expiry reminders. */
export async function runQuoteExpiryNudges(env: Env, now = Date.now()): Promise<number> {
  let after = "";
  let total = 0;
  for (;;) {
    const { results } = await env.DB.prepare(`SELECT id FROM workspaces WHERE id > ? ORDER BY id LIMIT 100`).bind(after).all<{ id: string }>();
    if (!results.length) return total;
    for (const w of results) {
      try {
        total += await runWorkspaceQuoteNudges(env, w.id, now);
      } catch (err) {
        console.error(JSON.stringify({ level: "error", where: "quote-nudges", workspace: w.id, error: String(err) }));
      }
    }
    after = results[results.length - 1].id;
  }
}
