import { AppError } from "./errors";
import { escapeHtml } from "./util";

type Message = Parameters<SendEmail["send"]>[0];

/** One line of header text: no line breaks or control characters (they could add headers), and a sane length. */
export function oneLine(value: string, max = 200): string {
  return value.replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]+/g, " ").replace(/\s{2,}/g, " ").trim().slice(0, max);
}

function cleanAddress<T>(a: T): T {
  const named = a as unknown as { name?: unknown } | null;
  if (!named || typeof named !== "object" || typeof named.name !== "string") return a;
  return { ...named, name: oneLine(named.name, 100) } as unknown as T;
}

/**
 * EMAILS_OFF = "1" (wrangler.jsonc): the CRM emails nobody, except the sign-in link and code, without which
 * no one could sign in. Background senders (daily summaries, sequences, quote nudges, scheduled reports,
 * automations, booking confirmations, passed-on replies) stand still; a send someone asks for is refused
 * with EmailsOff; notices (invite links aside, which are refused) are dropped. Set by the owner, Dec 2026.
 */
export function emailsOff(env: Env): boolean {
  return env.EMAILS_OFF === "1";
}

export class EmailsOff extends AppError {
  constructor() {
    super("validation", "Email is turned off for this CRM, so nothing was sent.");
  }
}

/** Throws EmailsOff when email is turned off: call it before a send someone asked for uses up any allowance. */
export function requireEmailsOn(env: Env): void {
  if (emailsOff(env)) throw new EmailsOff();
}

/**
 * Every email goes out through here. Subjects and display names often contain text someone else
 * typed (a record's name, a guest's name, an incoming subject), so they're flattened to one line.
 * With email turned off it refuses everything but the sign-in email (`signIn`).
 */
export function sendMail(env: Env, message: Message, opts: { signIn?: boolean } = {}): Promise<EmailSendResult> {
  if (emailsOff(env) && !opts.signIn) return Promise.reject(new EmailsOff());
  const m = message as Message & { subject?: string; from?: unknown; replyTo?: unknown; to?: unknown };
  const clean = {
    ...m,
    ...(typeof m.subject === "string" ? { subject: oneLine(m.subject, 250) } : {}),
    ...(m.from !== undefined ? { from: cleanAddress(m.from) } : {}),
    ...(m.replyTo !== undefined ? { replyTo: cleanAddress(m.replyTo) } : {}),
    ...(m.to !== undefined ? { to: Array.isArray(m.to) ? m.to.map(cleanAddress) : cleanAddress(m.to) } : {}),
  } as Message;
  return env.EMAIL.send(clean);
}

/** Send a simple transactional email with a call-to-action link and optional one-time code. */
export async function sendActionEmail(
  env: Env,
  opts: {
    to: string;
    subject: string;
    intro: string;
    cta: string;
    url: string;
    code?: { label: string; value: string };
    outro?: string;
    /** The sign-in link and code: the one email that still goes out with email turned off. */
    signIn?: boolean;
  },
): Promise<void> {
  if (emailsOff(env) && !opts.signIn) return; // a notice: dropped, so the request it rides on still works
  const formattedCode = opts.code ? opts.code.value.replace(/^(\d{3})(\d{3})$/, "$1 $2") : null;
  const codeHtml =
    opts.code && formattedCode
      ? `\n<p style="margin-top:20px;margin-bottom:8px;color:#555;font-size:13px">${escapeHtml(opts.code.label)}</p>\n<div style="display:inline-block;padding:12px 20px;border:1px solid #e5e7eb;border-radius:8px;background:#f9fafb;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:24px;font-weight:700;letter-spacing:0.18em;color:#111">${escapeHtml(formattedCode)}</div>`
      : "";
  const codeText = opts.code && formattedCode ? `\n\n${opts.code.label}\n${formattedCode}` : "";
  const outro = opts.outro ?? "If you didn't request this, you can ignore this email.";
  const html = `<!doctype html><html><body style="font-family:system-ui,sans-serif;color:#111;max-width:520px;margin:auto;padding:24px">
<p>${escapeHtml(opts.intro)}</p>
<p><a href="${escapeHtml(opts.url)}" style="display:inline-block;background:#4f46e5;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none">${escapeHtml(opts.cta)}</a></p>${codeHtml}
<p style="color:#555;font-size:13px;margin-top:20px">${escapeHtml(outro)}</p>
</body></html>`;
  const text = `${opts.intro}\n\n${opts.cta}: ${opts.url}${codeText}\n\n${outro}`;
  await sendMail(env, { from: { email: env.MAIL_FROM, name: "Clearline" }, to: opts.to, subject: opts.subject, html, text }, { signIn: opts.signIn });
}

/**
 * Reply-To for an email a rep sends from the CRM. With reply capture on, replies
 * come back through the CRM (alias+r<token>@domain), get logged, and are passed
 * on to the rep; otherwise they go straight to the rep.
 */
export async function replyAddress(
  env: Env,
  workspaceId: string,
  alias: string,
  personId: string,
  user: { id: string; email: string; name: string | null },
): Promise<string | { email: string; name: string }> {
  const token = await env.WORKSPACE.getByName(workspaceId).createReplyToken(personId, user.id);
  return token ? { email: `${alias}+r${token}@${env.INBOUND_DOMAIN}`, name: user.name ?? user.email } : user.email;
}

/** Where a sequence email's unsubscribe link and one-click header point. */
export function unsubscribeUrl(env: Env, workspaceId: string, token: string): string {
  return `${env.APP_URL}/api/public/unsubscribe/${workspaceId}/${token}`;
}

/**
 * Sequence emails are automated outreach: they carry an unsubscribe link in
 * the body and RFC 8058 one-click headers (which Gmail and Yahoo require of
 * bulk senders), so a recipient can always opt out.
 */
export function withUnsubscribe(env: Env, workspaceId: string, token: string, body: string): { body: string; headers: Record<string, string> } {
  const url = unsubscribeUrl(env, workspaceId, token);
  return {
    body: `${body}\n\n--\nDon't want these emails? Unsubscribe: ${url}`,
    headers: { "List-Unsubscribe": `<${url}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
  };
}

/** Cloudflare refused the recipient: it bounced, reported spam, or is otherwise on the sending suppression list. */
export class RecipientBlocked extends AppError {
  constructor(public address: string) {
    super("validation", `Emails to ${address} are blocked: it bounced or reported spam before. Check the address, or reach them another way.`);
  }
}

/**
 * Send to a contact (a person record). If Email Service refuses the address because it's
 * suppressed (bounces, spam complaints), the workspace remembers that, stops sequences to it,
 * and a RecipientBlocked error explains why instead of a generic failure. Callers must not
 * retry a RecipientBlocked send.
 */
export async function sendToContact(env: Env, workspaceId: string, message: Message): Promise<EmailSendResult> {
  try {
    return await sendMail(env, message);
  } catch (err) {
    if ((err as { code?: string } | null)?.code === "E_RECIPIENT_SUPPRESSED") {
      const to = typeof message.to === "string" ? message.to : Array.isArray(message.to) ? String(message.to[0]) : String((message.to as { email?: string })?.email ?? "");
      await env.WORKSPACE.getByName(workspaceId).suppressEmail(to, "bounced");
      throw new RecipientBlocked(to);
    }
    throw err;
  }
}
