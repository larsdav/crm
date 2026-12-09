/**
 * Inbound email capture. Members forward or BCC emails to
 * <workspace-alias>@INBOUND_DOMAIN and they are logged to the right records.
 *
 * Security: only emails whose envelope sender is a workspace member are
 * accepted, AND the sender's own domain must have authenticated the message
 * (SPF or DKIM aligned with that domain). Email Routing alone only requires
 * *some* SPF/DKIM pass, which a forger can get for their own domain.
 */
import type { Address } from "postal-mime";
import type { EmailAddress } from "../do/workspace";
import { ulid } from "../lib/util";
import { emailsOff, sendMail } from "../lib/mail";

const MAX_RAW_BYTES = 10 * 1024 * 1024;

/**
 * Entry point for Email Routing. The message is read once up front; if processing then fails
 * (a database or storage blip), it is kept in R2 and retried from the jobs queue with backoff,
 * instead of permanently bouncing a customer's reply. Retries can't log it twice: messages are
 * de-duplicated by Message-ID.
 */
export async function receiveEmail(message: ForwardableEmailMessage, env: Env): Promise<void> {
  if (message.rawSize > MAX_RAW_BYTES) return message.setReject("Message too large");
  const bytes = await new Response(message.raw).arrayBuffer();
  const replay = replayable({ from: message.from, to: message.to, auth: message.headers.get("authentication-results") ?? "" }, bytes, (r) => message.setReject(r));
  try {
    await handleInboundEmail(replay, env);
  } catch (err) {
    console.error(JSON.stringify({ level: "error", where: "email", error: String(err).slice(0, 300) }));
    try {
      const key = `inbound-retry/${ulid()}.eml`;
      await env.FILES.put(key, bytes, {
        httpMetadata: { contentType: "message/rfc822" },
        customMetadata: { from: message.from, to: message.to, auth: (message.headers.get("authentication-results") ?? "").slice(0, 1800) },
      });
      await env.JOBS.send({ kind: "inbound", key });
    } catch (err2) {
      console.error(JSON.stringify({ level: "error", where: "email-retry-queue", error: String(err2).slice(0, 300) }));
      message.setReject("Temporary failure, please retry");
    }
  }
}

/** A message that can be read again (for processing now or on a retry from the queue). */
function replayable(meta: { from: string; to: string; auth: string }, bytes: ArrayBuffer, reject: (reason: string) => void): ForwardableEmailMessage {
  return {
    from: meta.from,
    to: meta.to,
    rawSize: bytes.byteLength,
    headers: new Headers(meta.auth ? { "authentication-results": meta.auth } : {}),
    get raw() {
      return new Response(bytes).body!;
    },
    setReject: reject,
  } as unknown as ForwardableEmailMessage;
}

/** Queue job: process an email kept after a failed first attempt. Throws to be retried; deletes the copy when done. */
export async function retryInboundEmail(env: Env, key: string): Promise<void> {
  const obj = await env.FILES.get(key);
  if (!obj) return; // already handled
  const meta = obj.customMetadata ?? {};
  const bytes = await obj.arrayBuffer();
  // Too late to bounce now: a message we'd have refused is just dropped (and logged).
  const replay = replayable({ from: meta.from ?? "", to: meta.to ?? "", auth: meta.auth ?? "" }, bytes, (reason) =>
    console.warn(JSON.stringify({ level: "warn", where: "email-retry", key, dropped: reason })),
  );
  await handleInboundEmail(replay, env);
  await env.FILES.delete(key);
}

export async function handleInboundEmail(message: ForwardableEmailMessage, env: Env): Promise<void> {
  const alias = aliasFromAddress(message.to, env.INBOUND_DOMAIN);
  if (!alias) return message.setReject("Unknown address");
  if (message.rawSize > MAX_RAW_BYTES) return message.setReject("Message too large");

  const workspace = await env.DB.prepare(`SELECT id FROM workspaces WHERE inbound_alias = ?`).bind(alias).first<{ id: string }>();
  if (!workspace) return message.setReject("Unknown address");

  // A customer replying to an email sent from the CRM (alias+r<token>@...).
  const token = replyTokenFromAddress(message.to);
  if (token) return handleReply(message, env, workspace.id, alias, token);

  const { results: members } = await env.DB.prepare(
    `SELECT u.id, u.email, m.role FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = ?`,
  )
    .bind(workspace.id)
    .all<{ id: string; email: string; role: string }>();
  const envelope = message.from.toLowerCase();
  if (!members.some((m) => m.email === envelope && m.role !== "viewer")) return message.setReject("Sender is not allowed to log to this workspace");

  const raw = await new Response(message.raw).arrayBuffer();
  const { default: PostalMime } = await import("postal-mime");
  const parsed = await PostalMime.parse(raw);
  // Identify the member by the From header, which DKIM signs and DMARC checks: the envelope sender
  // alone is whatever the sending server claims. Otherwise a DKIM-valid message from the attacker's
  // own account at a shared provider (gmail.com) could pass as any member who uses that provider.
  const sender = (parsed.from?.address ?? "").toLowerCase();
  const actor = members.find((m) => m.email === sender);
  if (!actor || actor.role === "viewer" || sender !== envelope) return message.setReject("Sender is not allowed to log to this workspace");
  if (!senderAuthenticated(trustedAuthResults(parsed.headers, message.headers), sender, { envelopeSender: envelope })) {
    return message.setReject("Sender could not be authenticated");
  }
  const messageId = (parsed.messageId ?? `<${ulid()}@generated>`).slice(0, 500);

  const stub = env.WORKSPACE.getByName(workspace.id);
  if (parsed.messageId && (await stub.hasEmailMessage(messageId))) return;

  // Keep the original for audit/re-processing.
  const rawKey = `emails/${workspace.id}/${ulid()}.eml`;
  await env.FILES.put(rawKey, raw, { httpMetadata: { contentType: "message/rfc822" } });

  const text = parsed.text ?? stripHtml(parsed.html ?? "");
  const subject = parsed.subject ?? "(no subject)";
  const forwarded = /^\s*(fwd?|fw)\s*:/i.test(subject) ? parseForwardedParticipants(text) : [];

  const logged = await stub.logEmail(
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
  if (logged.duplicate) await env.FILES.delete(rawKey);
}

/**
 * Split an RFC 8601 Authentication-Results header into semicolon-delimited
 * clauses while stripping nested (comments) and keeping quoted strings intact.
 */
function splitAuthClauses(raw: string): string[] {
  const clauses: string[] = [];
  let cur = "";
  let inQuotes = false;
  let escaped = false;
  let commentDepth = 0;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (escaped) {
      if (commentDepth === 0) cur += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && (inQuotes || commentDepth > 0)) {
      if (commentDepth === 0) cur += ch;
      escaped = true;
      continue;
    }
    if (!inQuotes) {
      if (ch === "(") {
        commentDepth++;
        continue;
      }
      if (ch === ")" && commentDepth > 0) {
        commentDepth--;
        if (commentDepth === 0) cur += " ";
        continue;
      }
    }
    if (commentDepth > 0) continue;
    if (ch === '"') {
      inQuotes = !inQuotes;
      cur += ch;
      continue;
    }
    if (ch === ";" && !inQuotes) {
      if (cur.trim()) clauses.push(cur.trim().toLowerCase());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) clauses.push(cur.trim().toLowerCase());
  return clauses;
}

/**
 * True when an RFC 8601 Authentication-Results header shows DMARC pass, or
 * SPF/DKIM pass for the sender's own domain (or a parent domain of it).
 * When `envelopeSender` is supplied (for displayed-From verification), SPF-only
 * auth also requires the envelope sender to align with `sender`'s domain.
 */
export function senderAuthenticated(headers: Headers | string, sender: string, opts?: { envelopeSender?: string }): boolean {
  const domain = sender.split("@")[1]?.toLowerCase();
  if (!domain) return false;
  const aligned = (d: string | undefined) => {
    const v = (d ?? "").toLowerCase().replace(/^.*@/, "");
    // A parent domain may vouch for a subdomain, but a bare TLD ("com") never can.
    return !!v && (v === domain || (v.includes(".") && domain.endsWith(`.${v}`)));
  };
  const raw = typeof headers === "string" ? headers : (headers.get("authentication-results") ?? "");
  for (const clause of splitAuthClauses(raw)) {
    const m = /^(spf|dkim|dmarc)=(\w+)(.*)$/s.exec(clause);
    if (!m || m[2] !== "pass") continue;
    const props = Object.fromEntries([...m[3].matchAll(/([\w.]+)=("[^"]*"|\S+)/g)].map((x) => [x[1], x[2].replace(/"/g, "")]));
    if (m[1] === "dmarc" && aligned(props["header.from"])) return true;
    if (m[1] === "spf" && aligned(props["smtp.mailfrom"]) && (opts?.envelopeSender === undefined || aligned(opts.envelopeSender))) return true;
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

function headerValue(parsed: { key: string; value: string }[] | undefined, fallback: Headers, name: string): string {
  const lower = name.toLowerCase();
  const h = (parsed ?? []).find((x) => x.key.toLowerCase() === lower);
  return (h?.value ?? fallback.get(name) ?? "").trim().toLowerCase();
}

function isAutomatedOrLoop(
  parsed: { key: string; value: string }[] | undefined,
  fallback: Headers,
  envelopeFrom: string,
  headerFromEmail: string,
  inboundDomain: string,
): boolean {
  if (!envelopeFrom.trim()) return true;
  const ownSuffix = `@${inboundDomain.toLowerCase()}`;
  if (envelopeFrom.toLowerCase().endsWith(ownSuffix) || headerFromEmail.toLowerCase().endsWith(ownSuffix)) return true;
  const autoSubmitted = headerValue(parsed, fallback, "auto-submitted");
  if (autoSubmitted && autoSubmitted !== "no") return true;
  const precedence = headerValue(parsed, fallback, "precedence");
  if (/^(bulk|junk|list|auto_reply)$/i.test(precedence)) return true;
  return false;
}

/**
 * Reply capture: pass genuine replies on to the rep (so nothing is lost), and
 * log them on the person's timeline only when the displayed From domain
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
  const { default: PostalMime } = await import("postal-mime");
  const parsed = await PostalMime.parse(raw);
  const sender = message.from.toLowerCase();
  const from = flatten(parsed.from ? [parsed.from] : [])[0] ?? { email: sender, name: null };
  const subject = parsed.subject ?? "(no subject)";
  const text = parsed.text ?? stripHtml(parsed.html ?? "");
  const messageId = (parsed.messageId ?? `<${ulid()}@generated>`).slice(0, 500);

  if (parsed.messageId && (await stub.hasEmailMessage(messageId))) return;

  // Believe only our own mail server's verdict (the topmost header), aligned with the displayed From address.
  const verified = senderAuthenticated(trustedAuthResults(parsed.headers, message.headers), from.email, { envelopeSender: sender });

  let logged = false;
  if (verified) {
    const rawKey = `emails/${workspaceId}/${ulid()}.eml`;
    await env.FILES.put(rawKey, raw, { httpMetadata: { contentType: "message/rfc822" } });
    const id = await stub.logReply({
      person_id: target.person_id,
      user_id: target.user_id,
      message_id: messageId,
      subject,
      text,
      from,
      occurred_at: parsed.date ? Date.parse(parsed.date) || Date.now() : Date.now(),
      raw_key: rawKey,
    });
    if (!id) {
      await env.FILES.delete(rawKey);
      if (parsed.messageId && (await stub.hasEmailMessage(messageId))) return;
    }
    logged = !!id;
  }
  if (!rep) return; // The rep left the workspace: the reply is logged, there's no one to pass it to.
  if (emailsOff(env)) return; // Email turned off: the reply is logged, not passed on.
  if (isAutomatedOrLoop(parsed.headers, message.headers, sender, from.email, env.INBOUND_DOMAIN)) return;
  if (env.RL_EMAIL && !(await env.RL_EMAIL.limit({ key: `reply:${workspaceId}:${token}` })).success) return;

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
  await sendMail(env, {
    from: { email: `${alias}@${env.INBOUND_DOMAIN}`, name: `${from.name || from.email} via Clearline` },
    to: rep.email,
    replyTo: from.name ? { email: from.email, name: from.name } : from.email,
    subject,
    text: `${text}\n\n—\nReply from ${from.name ? `${from.name} <${from.email}>` : from.email} to an email you sent from Clearline. ${note} Replying to this email goes straight to them.`,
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

/**
 * "Name <addr>" or a bare address. Written so no part can match the same characters two ways
 * (no lazy name followed by optional spaces, no "@" or "." on both sides of a repeat), which keeps
 * matching linear: the earlier pattern took seconds on a few kilobytes of crafted header.
 */
const ADDR = /([^<>,;]*)<([^<>\s@]+@[^<>\s@]+)>|([^\s<>,;:"@]+@(?:[a-z0-9-]+\.)+[a-z]{2,})/gi;
/** Header lines longer than this aren't real headers; only their start is read. */
const MAX_HEADER_LINE = 1000;

/**
 * Recover participants from a forwarded message's quoted header block
 * ("From: Jane <jane@acme.com>", "To: ...", "Cc: ..."). Gmail, Outlook and
 * Apple Mail all use this shape.
 */
export function parseForwardedParticipants(text: string): EmailAddress[] {
  const out: EmailAddress[] = [];
  const lines = text.split(/\r?\n/).slice(0, 400);
  for (const line of lines) {
    const m = /^\s*[>*]*\s*(from|to|cc)\s*:\s*\**\s*(.+)$/i.exec(line.slice(0, MAX_HEADER_LINE));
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
