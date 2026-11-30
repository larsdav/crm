/**
 * Queue consumer: delivers webhook events. Each message is one delivery to one
 * endpoint, retried with exponential backoff; persistent failures land in the
 * dead-letter queue and are reported back to the workspace.
 */
import { chunk, embed, extractFromEmail, vectorsEnabled, aiEnabled } from "./ai";
import { isSafeOutboundUrl, signPayload } from "./lib/net";
import { lookupCompany } from "./enrich";
import { sendDigest } from "./digest";

export interface WebhookEvent {
  id: string;
  type: string;
  occurred_at: string;
  workspace_id: string;
  object_id: string | null;
  actor_id: string | null;
  changes: Record<string, unknown>;
  record: Record<string, unknown> | null;
}

export type QueueMessage =
  | {
      kind: "webhook";
      workspace_id: string;
      webhook_id: string;
      url: string;
      secret: string;
      event: WebhookEvent;
    }
  | { kind: "embed" | "unembed" | "extract"; workspace_id: string; activity_id: string }
  | { kind: "enrich"; workspace_id: string; company_id: string }
  | { kind: "digest"; user_id: string; date: string };

const MAX_CHUNKS = 4;

export const MAX_ATTEMPTS = 8;
const TIMEOUT_MS = 10_000;

export async function handleQueue(batch: MessageBatch<QueueMessage>, env: Env): Promise<void> {
  // Dead-letter queue: just record that delivery was abandoned.
  if (batch.queue.endsWith("-dlq")) {
    for (const msg of batch.messages) {
      console.error(JSON.stringify({ level: "error", where: "queue-dlq", message: { ...msg.body, secret: undefined } }));
      msg.ack();
    }
    return;
  }
  await Promise.all(
    batch.messages.map((msg) =>
      msg.body.kind === "webhook"
        ? deliver(msg as Message<Extract<QueueMessage, { kind: "webhook" }>>, env)
        : msg.body.kind === "enrich"
          ? enrichJob(msg as Message<Extract<QueueMessage, { kind: "enrich" }>>, env)
          : msg.body.kind === "digest"
            ? digestJob(msg as Message<Extract<QueueMessage, { kind: "digest" }>>, env)
            : aiJob(msg, env),
    ),
  );
}

/** One user's daily summary. The day is claimed before sending, so a retry can't send twice. */
async function digestJob(msg: Message<Extract<QueueMessage, { kind: "digest" }>>, env: Env): Promise<void> {
  try {
    await sendDigest(env, msg.body.user_id, msg.body.date);
    msg.ack();
  } catch (err) {
    console.error(JSON.stringify({ level: "error", where: "digest", user: msg.body.user_id, error: String(err).slice(0, 300) }));
    msg.ack(); // a missed digest isn't worth retrying into a duplicate
  }
}

/** Website lookup for a company. A failed lookup is stored (and shown) rather than retried forever. */
async function enrichJob(msg: Message<Extract<QueueMessage, { kind: "enrich" }>>, env: Env): Promise<void> {
  try {
    await runEnrichment(env, msg.body.workspace_id, msg.body.company_id);
    msg.ack();
  } catch (err) {
    console.error(JSON.stringify({ level: "error", where: "enrich", company: msg.body.company_id, attempt: msg.attempts, error: String(err).slice(0, 300) }));
    if (msg.attempts >= 3) msg.ack();
    else msg.retry({ delaySeconds: 60 * msg.attempts });
  }
}

export async function runEnrichment(env: Env, workspaceId: string, companyId: string, fetcher?: typeof fetch): Promise<number> {
  const stub = env.WORKSPACE.getByName(workspaceId);
  const domain = await stub.companyDomain(companyId);
  if (!domain) return 0;
  const result = await lookupCompany(env, domain, fetcher);
  return stub.applyEnrichment(companyId, result as never, domain);
}

/**
 * AI background jobs. Failures retry a few times with backoff, then give up
 * quietly: AI is an enhancement, never something that blocks the CRM.
 */
async function aiJob(msg: Message<QueueMessage>, env: Env): Promise<void> {
  const m = msg.body as Extract<QueueMessage, { kind: "embed" | "unembed" | "extract" }>;
  try {
    await runAiJob(m, env);
    msg.ack();
  } catch (err) {
    console.error(JSON.stringify({ level: "error", where: `ai-${m.kind}`, activity: m.activity_id, attempt: msg.attempts, error: String(err).slice(0, 300) }));
    if (msg.attempts >= 3) msg.ack();
    else msg.retry({ delaySeconds: 30 * msg.attempts });
  }
}

export async function runAiJob(m: Extract<QueueMessage, { kind: "embed" | "unembed" | "extract" }>, env: Env): Promise<void> {
  const ids = Array.from({ length: MAX_CHUNKS }, (_, i) => `${m.activity_id}:${i}`);
  if (m.kind === "unembed") {
    if (vectorsEnabled(env)) await env.VECTORS.deleteByIds(ids);
    return;
  }
  if (!aiEnabled(env)) return;
  const a = await env.WORKSPACE.getByName(m.workspace_id).activityForAi(m.activity_id);
  if (!a) return;
  if (m.kind === "embed") {
    if (!vectorsEnabled(env)) return;
    const pieces = chunk(`${a.subject}\n\n${a.body}`);
    if (!pieces.length) return;
    const vectors = await embed(env, pieces);
    await env.VECTORS.upsert(
      vectors.map((values, i) => ({ id: `${a.id}:${i}`, values, metadata: { ws: m.workspace_id, activity_id: a.id, type: a.type } })),
    );
    // Remove chunks left over from a longer earlier version.
    if (pieces.length < MAX_CHUNKS) await env.VECTORS.deleteByIds(ids.slice(pieces.length));
    return;
  }
  // extract
  const emails = a.participants.map((p) => p.email).filter((e): e is string => !!e);
  if (a.type !== "email" || !a.body.trim()) return;
  const ex = await extractFromEmail(env, { subject: a.subject, body: a.body, participants: emails });
  if (ex.contacts.length || ex.tasks.length) await env.WORKSPACE.getByName(m.workspace_id).addSuggestions(a.id, ex);
}

async function deliver(msg: Message<Extract<QueueMessage, { kind: "webhook" }>>, env: Env): Promise<void> {
  const m = msg.body;
  const stub = env.WORKSPACE.getByName(m.workspace_id);
  const result = await post(m);
  if (result.ok) {
    msg.ack();
    await stub.recordWebhookResult(m.webhook_id, result);
    return;
  }
  const final = msg.attempts >= MAX_ATTEMPTS || result.permanent;
  await stub.recordWebhookResult(m.webhook_id, { ...result, error: `${result.error}${final ? " (gave up)" : ` (attempt ${msg.attempts}, will retry)`}` });
  if (final) msg.ack();
  else msg.retry({ delaySeconds: Math.min(3600, 30 * 2 ** (msg.attempts - 1)) });
}

export async function post(m: Extract<QueueMessage, { kind: "webhook" }>): Promise<{ ok: boolean; status: number | null; error: string | null; permanent?: boolean }> {
  if (!isSafeOutboundUrl(m.url)) return { ok: false, status: null, error: "URL not allowed", permanent: true };
  const body = JSON.stringify(m.event);
  const ts = Math.floor(Date.now() / 1000);
  try {
    const res = await fetch(m.url, {
      method: "POST",
      redirect: "manual", // never follow redirects to somewhere we didn't validate
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        "content-type": "application/json",
        "user-agent": "CRM-Webhooks/1.0",
        "x-crm-event": m.event.type,
        "x-crm-delivery": m.event.id,
        "x-crm-signature": `t=${ts},v1=${await signPayload(m.secret, ts, body)}`,
      },
      body,
    });
    await res.body?.cancel();
    if (res.ok) return { ok: true, status: res.status, error: null };
    // 4xx (other than timeouts/rate limits) won't succeed on retry.
    const permanent = res.status >= 400 && res.status < 500 && ![408, 409, 425, 429].includes(res.status);
    return { ok: false, status: res.status, error: `HTTP ${res.status}`, permanent };
  } catch (err) {
    return { ok: false, status: null, error: err instanceof Error && err.name === "TimeoutError" ? "Timed out after 10s" : "Connection failed" };
  }
}
