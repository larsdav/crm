/**
 * Inbound email capture. Members forward or BCC emails to
 * <workspace-alias>@INBOUND_DOMAIN and they are logged to the right records.
 *
 * Security: only emails whose envelope sender is a workspace member are
 * accepted, so outsiders can't inject records by mailing the address.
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
