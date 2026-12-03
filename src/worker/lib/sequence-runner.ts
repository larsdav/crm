import { renderEmailTemplate } from "../../shared/extras";
import { workspaceStub } from "./context";
import { prepareTrackedEmail } from "./email-tracking";
import { takeUserDaily } from "./usage";
import { RecipientBlocked, replyAddress, sendToContact, withUnsubscribe } from "./mail";

/** Check if `now` falls inside a sequence's configured local send window. */
export function isWithinSendWindow(
  nowMs: number,
  opts: { weekdays_only: boolean; send_start_hour: number; send_end_hour: number; timezone: string },
): boolean {
  let tz = opts.timezone || "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz }).format(nowMs);
  } catch {
    tz = "UTC";
  }
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    weekday: "short",
    hour: "numeric",
    hourCycle: "h23",
  }).formatToParts(nowMs);
  const weekday = parts.find((p) => p.type === "weekday")?.value ?? "Mon";
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? 0);
  if (opts.weekdays_only && (weekday === "Sat" || weekday === "Sun")) return false;
  return hour >= opts.send_start_hour && hour < opts.send_end_hour;
}

/** Enrollments handled per run. A full batch that made progress is followed by another run straight away. */
export const SEQUENCE_BATCH = 50;
/** Follow-up runs per hour at most (with the first, up to 550 sends an hour; the daily caps still apply). */
export const MAX_SEQUENCE_ROUNDS = 10;

/** Process due automated sequence enrollments for a single workspace. Returns count sent. */
export async function runWorkspaceSequences(env: Env, wid: string, now = Date.now()): Promise<number> {
  return (await runWorkspaceSequenceBatch(env, wid, now)).sent;
}

/** One batch of due enrollments. `full` means more may be waiting. */
export async function runWorkspaceSequenceBatch(env: Env, wid: string, now = Date.now()): Promise<{ sent: number; full: boolean }> {
  const ws = await env.DB.prepare(`SELECT id, name, inbound_alias FROM workspaces WHERE id = ?`)
    .bind(wid)
    .first<{ id: string; name: string; inbound_alias: string }>();
  if (!ws) return { sent: 0, full: false };

  const stub = workspaceStub(env, wid);
  const due = (await stub.listDueAutoEnrollments(now, SEQUENCE_BATCH)) as unknown as {
    enrollment_id: string;
    created_by: string;
    weekdays_only: boolean;
    send_start_hour: number;
    send_end_hour: number;
    timezone: string;
  }[];
  if (!due.length) return { sent: 0, full: false };

  let sentCount = 0;
  const userCache = new Map<string, { id: string; email: string; name: string | null } | null>();
  // Outside their send window: look again in an hour, so they don't fill the batch and starve others.
  const waiting = due.filter((item) => !isWithinSendWindow(now, item)).map((item) => item.enrollment_id);
  if (waiting.length) await stub.deferEnrollments(waiting, now + 60 * 60 * 1000);
  let perms: Awaited<ReturnType<typeof stub.memberPermissions>> | null = null;
  // Read once per batch, not once per email.
  let emailCfg: Awaited<ReturnType<typeof stub.emailSettings>> | null = null;
  let stopped = false;
  for (const item of due) {
    if (!isWithinSendWindow(now, item)) continue;

    // Emails go out in the name of whoever enrolled the person, so only while they're still in the
    // workspace and allowed to send email. Otherwise the enrollment pauses until someone resumes it.
    let sender = userCache.get(item.created_by);
    if (sender === undefined) {
      const row = await env.DB.prepare(
        `SELECT u.id, u.email, u.name, m.role FROM users u JOIN memberships m ON m.user_id = u.id AND m.workspace_id = ? WHERE u.id = ?`,
      )
        .bind(wid, item.created_by)
        .first<{ id: string; email: string; name: string | null; role: string }>();
      let allowed = row != null && row.role !== "viewer";
      if (row?.role === "member") allowed = Boolean((perms ??= await stub.memberPermissions()).send_email);
      sender = allowed && row ? { id: row.id, email: row.email, name: row.name } : null;
      userCache.set(item.created_by, sender);
    }
    if (!sender) {
      try {
        await stub.updateEnrollmentStatus(item.enrollment_id, "paused");
      } catch {
        // Already completed or gone: nothing to pause.
      }
      continue;
    }
    // The sender's own daily cap (shared by all their workspaces), then the workspace's.
    if (!(await takeUserDaily(env.DB, sender.id, "email", undefined, now))) continue;
    if (!(await stub.reserveDaily("email", undefined, now))) {
      stopped = true;
      break;
    }

    try {
      // Claim first: the enrollment moves past this step before anything is sent.
      const prep = (await stub.claimNextSequenceStep(item.enrollment_id)) as unknown as {
        enrollment_id: string;
        step_index: number;
        unsubscribe_token: string;
        step: { delay_days: number; subject: string; body: string };
        person: { id: string; first_name: string; last_name: string | null; email: string; company_name: string | null };
      };
      const vars = {
        first_name: prep.person.first_name,
        last_name: prep.person.last_name ?? "",
        full_name: [prep.person.first_name, prep.person.last_name].filter(Boolean).join(" "),
        company: prep.person.company_name ?? "",
        sender_name: sender.name ?? sender.email,
      };
      const subject = renderEmailTemplate(prep.step.subject, vars);
      const unsub = withUnsubscribe(env, ws.id, prep.unsubscribe_token, renderEmailTemplate(prep.step.body, vars));
      const body = unsub.body;
      emailCfg ??= await stub.emailSettings();
      const track = emailCfg.track_opens || emailCfg.track_clicks;
      const prepared = track
        ? prepareTrackedEmail(env.APP_URL, ws.id, body, {
            trackOpens: emailCfg.track_opens,
            trackClicks: emailCfg.track_clicks,
          })
        : null;
      let sent: unknown;
      let replyTo: Awaited<ReturnType<typeof replyAddress>>;
      try {
        replyTo = await replyAddress(env, ws.id, ws.inbound_alias, prep.person.id, sender);
        sent = await sendToContact(env, ws.id, {
          from: { email: `${ws.inbound_alias}@${env.INBOUND_DOMAIN}`, name: sender.name ?? ws.name },
          replyTo,
          to: prep.person.email,
          subject,
          text: body,
          ...(prepared ? { html: prepared.html } : {}),
          headers: unsub.headers,
        });
      } catch (err) {
        // Not sent: give the step back so the next run tries again (unless the address is blocked:
        // the enrollment is already paused and retrying would only fail again).
        if (!(err instanceof RecipientBlocked)) await stub.releaseSequenceStep(item.enrollment_id, prep.step_index);
        throw err;
      }
      sentCount++;
      // From here the email is out: problems recording it are logged, never a reason to send it again.
      const messageId = (sent as { messageId?: string } | void)?.messageId ?? null;
      // One call logs the email and its open/click tracking together.
      await stub.logOutboundEmail(
        {
          person_id: prep.person.id,
          subject,
          body,
          message_id: messageId,
          from: { email: sender.email, name: sender.name },
          to: prep.person.email,
          reply_to: typeof replyTo === "string" ? replyTo : replyTo.email,
        },
        { id: sender.id },
        prepared
          ? {
              open_token: prepared.openToken,
              sender_id: sender.id,
              links: prepared.links.map((l) => ({ token: l.token, target_url: l.targetUrl })),
            }
          : undefined,
      );
    } catch (err) {
      console.error(JSON.stringify({ level: "warn", where: "sequence-runner", wid, enrollment: item.enrollment_id, error: String(err) }));
    }
  }
  return { sent: sentCount, full: !stopped && due.length >= SEQUENCE_BATCH && sentCount > 0 };
}
