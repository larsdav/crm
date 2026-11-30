/**
 * Queue consumer: delivers webhook events. Each message is one delivery to one
 * endpoint, retried with exponential backoff; persistent failures land in the
 * dead-letter queue and are reported back to the workspace.
 */
import { isSafeOutboundUrl, signPayload } from "./lib/net";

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

export type QueueMessage = {
  kind: "webhook";
  workspace_id: string;
  webhook_id: string;
  url: string;
  secret: string;
  event: WebhookEvent;
};

export const MAX_ATTEMPTS = 8;
const TIMEOUT_MS = 10_000;

export async function handleQueue(batch: MessageBatch<QueueMessage>, env: Env): Promise<void> {
  // Dead-letter queue: just record that delivery was abandoned.
  if (batch.queue.endsWith("-dlq")) {
    for (const msg of batch.messages) {
      console.error(JSON.stringify({ level: "error", where: "webhook-dlq", webhook: msg.body.webhook_id, event: msg.body.event?.id }));
      msg.ack();
    }
    return;
  }
  await Promise.all(batch.messages.map((msg) => deliver(msg, env)));
}

async function deliver(msg: Message<QueueMessage>, env: Env): Promise<void> {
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

export async function post(m: QueueMessage): Promise<{ ok: boolean; status: number | null; error: string | null; permanent?: boolean }> {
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
