/**
 * Daily summary email ("digest"): what needs you today across your workspaces.
 *
 * An hourly cron finds users for whom it's 7am locally and queues one job per
 * user. Each job marks the day as sent first (so retries never double-send),
 * gathers the user's Today view from each workspace, and sends one email —
 * or nothing, when there's nothing to report. Every email has a one-click
 * unsubscribe link (RFC 8058).
 */
import { escapeHtml, randomToken } from "./lib/util";
import { emailsOff, sendMail } from "./lib/mail";

export const DIGEST_HOUR = 7;
/** Must match the hourly entry in wrangler.jsonc "triggers.crons". */
export const DIGEST_CRON = "7 * * * *";

const dtfCache = new Map<string, Intl.DateTimeFormat>();
function tzFormatter(timeZone: string): Intl.DateTimeFormat | null {
  const cached = dtfCache.get(timeZone);
  if (cached) return cached;
  try {
    const fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    if (dtfCache.size < 600) dtfCache.set(timeZone, fmt);
    return fmt;
  } catch {
    return null;
  }
}

/** Local date and hour for a timezone; null for an invalid zone. */
export function localTime(now: number, timeZone: string): { date: string; hour: number } | null {
  const fmt = tzFormatter(timeZone);
  if (!fmt) return null;
  const parts = Object.fromEntries(fmt.formatToParts(new Date(now)).map((p) => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
}

/** UTC minus local time in minutes (matches Date.prototype.getTimezoneOffset() sign convention). */
export function tzOffsetMinutes(now: number, timeZone: string): number {
  const fmt = tzFormatter(timeZone);
  if (!fmt) return 0;
  const parts = Object.fromEntries(fmt.formatToParts(new Date(now)).map((p) => [p.type, p.value]));
  const localAsUtc = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute));
  const utcMinute = Math.floor(now / 60_000) * 60_000;
  return Math.round((utcMinute - localAsUtc) / 60_000);
}

export function validTimeZone(tz: string): boolean {
  return /^[A-Za-z_]+(\/[A-Za-z0-9_+-]+){0,2}$/.test(tz) && localTime(0, tz) !== null;
}

/** Users whose local time is the digest hour and who haven't had today's digest. Paged so it scales. */
export async function dueDigests(env: Env, now = Date.now()): Promise<{ user_id: string; date: string }[]> {
  if (emailsOff(env)) return []; // email turned off: nothing to queue
  const out: { user_id: string; date: string }[] = [];
  let after = "";
  for (;;) {
    const { results } = await env.DB.prepare(
      `SELECT id, timezone, digest_sent_on FROM users WHERE digest = 1 AND timezone IS NOT NULL AND id > ? ORDER BY id LIMIT 1000`,
    )
      .bind(after)
      .all<{ id: string; timezone: string; digest_sent_on: string | null }>();
    for (const u of results) {
      const t = localTime(now, u.timezone);
      if (t && t.hour === DIGEST_HOUR && u.digest_sent_on !== t.date) out.push({ user_id: u.id, date: t.date });
    }
    if (results.length < 1000) break;
    after = results[results.length - 1].id;
  }
  return out;
}

interface TodayData {
  overdue: { id: string; title: string; due_at: number }[];
  due_today: { id: string; title: string }[];
  closing_soon: { id: string; name: string; close_date: string; amount_minor: number | null; currency: string }[];
  gone_quiet: { id: string; name: string; last_activity_at: number | null; created_at: number }[];
}
export interface DigestSection {
  workspace: { id: string; name: string };
  today: TodayData;
}

const money = (minor: number | null, currency: string) =>
  minor == null ? "" : ` (${new Intl.NumberFormat("en-US", { style: "currency", currency, maximumFractionDigits: 0 }).format(minor / 100)})`;

/** Build the email. Returns null when there's nothing worth sending. */
export function buildDigest(appUrl: string, name: string | null, sections: DigestSection[], unsubscribeUrl: string): { subject: string; text: string; html: string } | null {
  const useful = sections.filter((s) => s.today.overdue.length + s.today.due_today.length + s.today.closing_soon.length + s.today.gone_quiet.length > 0);
  if (!useful.length) return null;
  const count = (k: keyof TodayData) => useful.reduce((n, s) => n + s.today[k].length, 0);
  const tasks = count("overdue") + count("due_today");
  const subjectBits = [tasks && `${tasks} task${tasks === 1 ? "" : "s"}`, count("closing_soon") && `${count("closing_soon")} closing soon`, count("gone_quiet") && `${count("gone_quiet")} gone quiet`].filter(Boolean);
  const subject = `Today: ${subjectBits.join(", ")}`;
  const MAX = 8;
  const text: string[] = [`Good morning${name ? ` ${name.split(" ")[0]}` : ""}. Here's what needs you today.`, ""];
  const html: string[] = [
    `<!doctype html><html><body style="font-family:system-ui,sans-serif;color:#111;max-width:560px;margin:auto;padding:24px;line-height:1.45">`,
    `<p>Good morning${name ? ` ${escapeHtml(name.split(" ")[0])}` : ""}. Here's what needs you today.</p>`,
  ];
  for (const s of useful) {
    const base = `${appUrl}/w/${s.workspace.id}`;
    if (useful.length > 1) text.push(`== ${s.workspace.name} ==`), html.push(`<h2 style="font-size:16px;margin:24px 0 4px">${escapeHtml(s.workspace.name)}</h2>`);
    const block = (title: string, items: { label: string; url: string }[]) => {
      if (!items.length) return;
      text.push(`${title}:`, ...items.slice(0, MAX).map((i) => `- ${i.label}`));
      if (items.length > MAX) text.push(`- and ${items.length - MAX} more`);
      text.push("");
      html.push(
        `<p style="margin:16px 0 4px;font-weight:600">${escapeHtml(title)}</p><ul style="margin:0;padding-left:20px">`,
        ...items.slice(0, MAX).map((i) => `<li><a href="${escapeHtml(i.url)}" style="color:#4f46e5">${escapeHtml(i.label)}</a></li>`),
        items.length > MAX ? `<li style="color:#555">and ${items.length - MAX} more</li>` : "",
        `</ul>`,
      );
    };
    block("Overdue tasks", s.today.overdue.map((t) => ({ label: t.title, url: `${base}/tasks` })));
    block("Due today", s.today.due_today.map((t) => ({ label: t.title, url: `${base}/tasks` })));
    block("Deals closing in the next 2 weeks", s.today.closing_soon.map((d) => ({ label: `${d.name} — ${d.close_date}${money(d.amount_minor, d.currency)}`, url: `${base}/deals/${d.id}` })));
    block("Deals gone quiet (no activity for 14+ days)", s.today.gone_quiet.map((d) => ({ label: d.name, url: `${base}/deals/${d.id}` })));
    text.push(`Open the CRM: ${base}`, "");
  }
  text.push(`You get this summary at ${DIGEST_HOUR}am on days with something to do. Unsubscribe: ${unsubscribeUrl}`);
  html.push(
    `<p style="color:#555;font-size:12px;margin-top:28px">You get this summary at ${DIGEST_HOUR}am on days with something to do. <a href="${escapeHtml(unsubscribeUrl)}" style="color:#555">Unsubscribe</a> or change it in Settings.</p></body></html>`,
  );
  return { subject, text: text.join("\n"), html: html.join("") };
}

/** Send one user's digest for a local date. Safe to retry: the date is claimed before sending. */
export async function sendDigest(env: Env, userId: string, date: string, now = Date.now()): Promise<"sent" | "empty" | "skipped"> {
  if (emailsOff(env)) return "skipped"; // email turned off: the day is not claimed and nothing goes out
  const claim = await env.DB.prepare(
    `UPDATE users SET digest_sent_on = ?, unsubscribe_token = coalesce(unsubscribe_token, ?)
     WHERE id = ? AND digest = 1 AND (digest_sent_on IS NULL OR digest_sent_on <> ?) RETURNING email, name, timezone, unsubscribe_token`,
  )
    .bind(date, randomToken(24), userId, date)
    .first<{ email: string; name: string | null; timezone: string | null; unsubscribe_token: string }>();
  if (!claim) return "skipped";
  const { results: workspaces } = await env.DB.prepare(
    `SELECT w.id, w.name, m.role FROM memberships m JOIN workspaces w ON w.id = m.workspace_id WHERE m.user_id = ? AND m.role <> 'viewer' ORDER BY w.created_at`,
  )
    .bind(userId)
    .all<{ id: string; name: string; role: string }>();
  const tzOffset = claim.timezone ? tzOffsetMinutes(now, claim.timezone) : 0;
  const sections: DigestSection[] = await Promise.all(
    workspaces.map(async ({ role, ...w }) => ({
      workspace: w,
      today: (await env.WORKSPACE.getByName(w.id).today(userId, now, tzOffset, { userId, isAdmin: role === "owner" || role === "admin" })) as unknown as TodayData,
    })),
  );
  const unsubscribeUrl = `${env.APP_URL}/api/digest/unsubscribe?u=${encodeURIComponent(userId)}&t=${encodeURIComponent(claim.unsubscribe_token)}`;
  const mail = buildDigest(env.APP_URL, claim.name, sections, unsubscribeUrl);
  if (!mail) return "empty";
  const message = { from: { email: env.MAIL_FROM, name: "Clearline" }, to: claim.email, subject: mail.subject, text: mail.text, html: mail.html };
  try {
    await sendMail(env, { ...message, headers: { "List-Unsubscribe": `<${unsubscribeUrl}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } });
  } catch (err) {
    // If custom headers are refused, still send: the body carries the unsubscribe link.
    if (!/header/i.test(String(err))) throw err;
    await sendMail(env, message);
  }
  return "sent";
}
