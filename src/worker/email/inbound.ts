/**
 * Inbound email capture. Members forward or BCC emails to
 * <workspace-alias>@INBOUND_DOMAIN and they are logged to the right records.
 *
 * Security: only emails whose envelope sender is a workspace member are
 * accepted, AND the sender's own domain must have authenticated the message
 * (SPF or DKIM aligned with that domain). Email Routing alone only requires
 * *some* SPF/DKIM pass, which a forger can get for their own domain.
 */
import PostalMime, { type Address } from "postal-mime";
import type { EmailAddress } from "../do/workspace";
import { ulid } from "../lib/util";

const MAX_RAW_BYTES = 10 * 1024 * 1024;

export async function handleInboundEmail(message: ForwardableEmailMessage, env: Env): Promise<void> {
  const alias = aliasFromAddress(message.to, env.INBOUND_DOMAIN);
  if (!alias) return message.setReject("Unknown address");
  if (message.rawSize > MAX_RAW_BYTES) return message.setReject("Message too large");

  const workspace = await env.DB.prepare(`SELECT id FROM workspaces WHERE inbound_alias = ?`).bind(alias).first<{ id: string }>();
  if (!workspace) return message.setReject("Unknown address");

  // A customer replying to an email sent from the CRM (alias+r<token>@...).
  const token = replyTokenFromAddress(message.to);
  if (token) return handleReply(message, env, workspace.id, alias, token);

  const sender = message.from.toLowerCase();
  const { results: members } = await env.DB.prepare(
    `SELECT u.id, u.email, m.role FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = ?`,
  )
    .bind(workspace.id)
    .all<{ id: string; email: string; role: string }>();
  const actor = members.find((m) => m.email === sender);
  if (!actor || actor.role === "viewer") return message.setReject("Sender is not allowed to log to this workspace");

  const raw = await new Response(message.raw).arrayBuffer();
  const parsed = await PostalMime.parse(raw);
  if (!senderAuthenticated(trustedAuthResults(parsed.headers, message.headers), sender)) return message.setReject("Sender could not be authenticated");
  const messageId = (parsed.messageId ?? `<${ulid()}@generated>`).slice(0, 500);

  // Keep the original for audit/re-processing.
  const rawKey = `emails/${workspace.id}/${ulid()}.eml`;
  await env.FILES.put(rawKey, raw, { httpMetadata: { contentType: "message/rfc822" } });

  const text = parsed.text ?? stripHtml(parsed.html ?? "");
  const subject = parsed.subject ?? "(no subject)";
  const forwarded = /^\s*(fwd?|fw)\s*:/i.test(subject) ? parseForwardedParticipants(text) : [];

  await env.WORKSPACE.getByName(workspace.id).logEmail(
    {
      message_id: messageId,
      subject: subject.replace(/^\s*(fwd?|fw)\s*:\s*/i, ""),
      text,
      from: flatten(parsed.from ? [parsed.from] : [])[0] ?? { email: sender },
      to: flatten(parsed.to),
      cc: flatten(parsed.cc),
      forwarded,
      occurred_at: parsed.date ? Date.parse(parsed.date) || Date.now() : Date.now(),
      raw_key: rawKey,
      member_emails: members.map((m) => m.email),
      ignore_addresses: [`${alias}@${env.INBOUND_DOMAIN}`],
    },
    { id: actor.id },
  );
}

/**
 * True when an RFC 8601 Authentication-Results header shows DMARC pass, or
 * SPF/DKIM pass for the sender's own domain (or a parent domain of it).
 */
export function senderAuthenticated(headers: Headers | string, sender: string): boolean {
  const domain = sender.split("@")[1]?.toLowerCase();
  if (!domain) return false;
  const aligned = (d: string | undefined) => {
    const v = (d ?? "").toLowerCase().replace(/^.*@/, "");
    // A parent domain may vouch for a subdomain, but a bare TLD ("com") never can.
    return !!v && (v === domain || (v.includes(".") && domain.endsWith(`.${v}`)));
  };
  const raw = typeof headers === "string" ? headers : (headers.get("authentication-results") ?? "");
  for (const clause of raw.split(";").map((c) => c.trim().toLowerCase())) {
    const m = /^(spf|dkim|dmarc)=(\w+)(.*)$/s.exec(clause);
    if (!m || m[2] !== "pass") continue;
    const props = Object.fromEntries([...m[3].matchAll(/([\w.]+)=("[^"]*"|\S+)/g)].map((x) => [x[1], x[2].replace(/"/g, "")]));
    if (m[1] === "dmarc" && aligned(props["header.from"])) return true;
    if (m[1] === "spf" && aligned(props["smtp.mailfrom"])) return true;
    if (m[1] === "dkim" && (aligned(props["header.d"]) || aligned(props["header.i"]))) return true;
  }
  return false;
}

/**
 * The one Authentication-Results header to believe: the topmost, which is the
 * one our own mail server (Cloudflare Email Routing) put there. A sender can
 * include any number of forged copies in the message, but they sit below it.
 * `Headers.get()` would merge them all into one string, so the parsed header
 * list (which keeps them apart, in order) is used instead.
 */
export function trustedAuthResults(parsed: { key: string; value: string }[] | undefined, fallback: Headers): string {
  const own = (parsed ?? []).filter((h) => h.key.toLowerCase() === "authentication-results");
  return own.length ? own[0].value : (fallback.get("authentication-results") ?? "");
}

/** "abc123+r0f3a…@domain" -> "0f3a…" (the reply token), else null. */
export function replyTokenFromAddress(to: string): string | null {
  const m = /^[^@+]+\+r([0-9a-f]{20})@/i.exec(to.trim());
  return m ? m[1].toLowerCase() : null;
}

/**
 * Reply capture: always pass the reply on to the rep (so nothing is lost), and
 * log it on the person's timeline only when the sender's own domain
 * authenticated the message, so nobody can plant fake replies.
 */
async function handleReply(message: ForwardableEmailMessage, env: Env, workspaceId: string, alias: string, token: string): Promise<void> {
  const stub = env.WORKSPACE.getByName(workspaceId);
  const target = await stub.replyTarget(token);
  if (!target) return message.setReject("Unknown address");
  const rep = await env.DB.prepare(
    `SELECT u.email, u.name FROM users u JOIN memberships m ON m.user_id = u.id WHERE u.id = ? AND m.workspace_id = ?`,
  )
    .bind(target.user_id, workspaceId)
    .first<{ email: string; name: string | null }>();

  const raw = await new Response(message.raw).arrayBuffer();
  const parsed = await PostalMime.parse(raw);
  const sender = message.from.toLowerCase();
  const from = flatten(parsed.from ? [parsed.from] : [])[0] ?? { email: sender, name: null };
  const subject = parsed.subject ?? "(no subject)";
  const text = parsed.text ?? stripHtml(parsed.html ?? "");
  // Believe only our own mail server's verdict (the topmost header), never one forged inside the message.
  const verified = senderAuthenticated(trustedAuthResults(parsed.headers, message.headers), sender);

  let logged = false;
  if (verified) {
    const rawKey = `emails/${workspaceId}/${ulid()}.eml`;
    await env.FILES.put(rawKey, raw, { httpMetadata: { contentType: "message/rfc822" } });
    const id = await stub.logReply({
      person_id: target.person_id,
      user_id: target.user_id,
      message_id: (parsed.messageId ?? `<${ulid()}@generated>`).slice(0, 500),
      subject,
      text,
      from,
      occurred_at: parsed.date ? Date.parse(parsed.date) || Date.now() : Date.now(),
      raw_key: rawKey,
    });
    logged = !!id;
  }
  if (!rep) return; // The rep left the workspace: the reply is logged, there's no one to pass it to.

  const note = logged
    ? "Logged to their timeline in the CRM."
    : "Not logged to the CRM: the sender's email could not be verified.";
  const attachments = (parsed.attachments ?? [])
    .filter((a) => a.content && a.filename)
    .slice(0, 10)
    .map((a) => ({
      disposition: "attachment" as const,
      filename: String(a.filename).slice(0, 200),
      type: a.mimeType || "application/octet-stream",
      content: a.content as ArrayBuffer,
    }));
  await env.EMAIL.send({
    from: { email: `${alias}@${env.INBOUND_DOMAIN}`, name: `${from.name || from.email} via CRM` },
    to: rep.email,
    replyTo: from.name ? { email: from.email, name: from.name } : from.email,
    subject,
    text: `${text}\n\n—\nReply from ${from.name ? `${from.name} <${from.email}>` : from.email} to an email you sent from the CRM. ${note} Replying to this email goes straight to them.`,
    ...(attachments.length ? { attachments } : {}),
  });
}

export function aliasFromAddress(to: string, domain: string): string | null {
  const m = /^([^@+]+)(?:\+[^@]*)?@(.+)$/.exec(to.trim().toLowerCase());
  if (!m || m[2] !== domain.toLowerCase()) return null;
  return /^[a-z0-9]{6,32}$/.test(m[1]) ? m[1] : null;
}

function flatten(list: Address[] | undefined): EmailAddress[] {
  const out: EmailAddress[] = [];
  for (const a of list ?? []) {
    if ("group" in a && a.group) out.push(...flatten(a.group));
    else if (a.address) out.push({ email: a.address.toLowerCase(), name: a.name || null });
  }
  return out;
}

const ADDR = /([^<>,;"]*?)\s*<([^<>\s@]+@[^<>\s@]+)>|([^\s<>,;:"]+@[^\s<>,;:"]+\.[a-z]{2,})/gi;

/**
 * Recover participants from a forwarded message's quoted header block
 * ("From: Jane <jane@acme.com>", "To: ...", "Cc: ..."). Gmail, Outlook and
 * Apple Mail all use this shape.
 */
export function parseForwardedParticipants(text: string): EmailAddress[] {
  const out: EmailAddress[] = [];
  const lines = text.split(/\r?\n/).slice(0, 400);
  for (const line of lines) {
    const m = /^\s*[>*]*\s*(from|to|cc)\s*:\s*\**\s*(.+)$/i.exec(line);
    if (!m) continue;
    for (const a of m[2].matchAll(ADDR)) {
      const email = (a[2] ?? a[3] ?? "").toLowerCase().replace(/[.>]+$/, "");
      if (email) out.push({ email, name: a[1]?.trim().replace(/^["']|["']$/g, "") || null });
    }
  }
  return out;
}

function stripHtml(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>|<\/p>|<\/div>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .trim();
}
