/**
 * Queue consumer: delivers webhook events. Each message is one delivery to one
 * endpoint, retried with exponential backoff; persistent failures land in the
 * dead-letter queue and are reported back to the workspace.
 */
import { chunk, embed, extractFromEmail, MAX_CHUNKS, vectorIds, vectorsEnabled, aiEnabled } from "./ai";
import { isSafeOutboundUrl, signPayload } from "./lib/net";
import { retryInboundEmail } from "./email/inbound";
import { lookupCompany } from "./enrich";
import { opsAlert } from "./lib/ops";
import { runWorkspaceQuoteNudges } from "./lib/quote-nudges";
import { runWorkspaceReportSchedules } from "./lib/report-scheduler";
import { MAX_SEQUENCE_ROUNDS, runWorkspaceSequenceBatch } from "./lib/sequence-runner";
import { deletePrefix } from "./jobs";
import { batchesBySize } from "./lib/batch";
import { sendDigest } from "./digest";
import { emailsOff } from "./lib/mail";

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
      /** Optional on newly queued messages; fetched fresh from the workspace DO on delivery. */
      url?: string;
      secret?: string;
      event: WebhookEvent;
    }
  | { kind: "embed" | "unembed" | "extract"; workspace_id: string; activity_id: string }
  | { kind: "enrich"; workspace_id: string; company_id: string }
  /** Delete stored files and search vectors left behind by an erasure (retried until it works). */
  | { kind: "purge"; workspace_id: string; r2_keys: string[]; vector_ids: string[] }
  /** Nightly backup and housekeeping for one workspace. */
  | { kind: "backup"; workspace_id: string; date: string }
  /** Hourly work for one workspace: due sequence steps, quote expiry reminders, scheduled reports. */
  /** `round` is set on a follow-up run that only sends sequence emails (the last batch was full). */
  | { kind: "hourly"; workspace_id: string; at: number; round?: number }
  | { kind: "digest"; user_id: string; date: string }
  /** An inbound email whose first processing attempt failed, kept in R2 under `key`. */
  | { kind: "inbound"; key: string };


export const MAX_ATTEMPTS = 10;
const TIMEOUT_MS = 10_000;

async function workspaceExists(env: Env, workspaceId: string): Promise<boolean> {
  return !!(await env.DB.prepare("SELECT 1 FROM workspaces WHERE id = ?").bind(workspaceId).first());
}

export async function handleQueue(batch: MessageBatch<QueueMessage>, env: Env): Promise<void> {
  // Dead-letter queue: just record that delivery was abandoned.
  if (batch.queue.endsWith("-dlq")) {
    for (const msg of batch.messages) {
      console.error(JSON.stringify({ level: "error", where: "queue-dlq", message: describeForLog(msg.body) }));
      // Erasure clean-up must eventually happen: keep it for the nightly run instead of dropping it.
      if (msg.body.kind === "purge") {
        try {
          await env.WORKSPACE.getByName(msg.body.workspace_id).savePendingPurge(msg.body.r2_keys, msg.body.vector_ids);
          await opsAlert(env, "Erasure clean-up ran out of retries; kept and retried nightly", { workspace_id: msg.body.workspace_id, files: msg.body.r2_keys.length, vectors: msg.body.vector_ids.length });
        } catch (err) {
          console.error(JSON.stringify({ level: "error", where: "queue-dlq-purge", error: String(err).slice(0, 300) }));
          msg.retry();
          continue;
        }
      }
      msg.ack();
    }
    return;
  }
  // Each message settles on its own: one failure must not fail the batch, which would redeliver
  // messages that already went out (webhooks a receiver already got, emails already sent).
  await Promise.allSettled(
    batch.messages.map((msg) => handleOne(msg, env).catch((err) => {
      console.error(JSON.stringify({ level: "error", where: "queue", message: describeForLog(msg.body), attempt: msg.attempts, error: String(err).slice(0, 300) }));
      msg.retry({ delaySeconds: Math.min(60 * 2 ** Math.min(msg.attempts, 6), 3600) });
    })),
  );
}

function handleOne(msg: Message<QueueMessage>, env: Env): Promise<void> {
  switch (msg.body.kind) {
    case "webhook":
      return deliver(msg as Message<Extract<QueueMessage, { kind: "webhook" }>>, env);
    case "enrich":
      return enrichJob(msg as Message<Extract<QueueMessage, { kind: "enrich" }>>, env);
    case "digest":
      return digestJob(msg as Message<Extract<QueueMessage, { kind: "digest" }>>, env);
    case "purge":
    case "backup":
      return maintenanceJob(msg, env);
    case "hourly":
      return hourlyJob(msg as Message<Extract<QueueMessage, { kind: "hourly" }>>, env);
    case "inbound":
      return retryInboundEmail(env, (msg.body as Extract<QueueMessage, { kind: "inbound" }>).key).then(() => msg.ack());
    default:
      return aiJob(msg, env);
  }
}

/**
 * One workspace's hourly work. Each runner claims what it sends before sending, so a redelivered
 * message can't send anything twice; a runner's failure is logged and doesn't stop the others.
 */
async function hourlyJob(msg: Message<Extract<QueueMessage, { kind: "hourly" }>>, env: Env): Promise<void> {
  const { workspace_id: wid, at, round = 0 } = msg.body;
  if (!(await workspaceExists(env, wid))) return msg.ack();
  // All three runners only send email: with email off they stand still and pick up where they were once it's back on.
  if (emailsOff(env)) return msg.ack();
  const sequences = runWorkspaceSequenceBatch(env, wid, at).then(async (r) => {
    // More were due than one batch holds: carry on in a minute instead of waiting for the next hour.
    if (r.full && round < MAX_SEQUENCE_ROUNDS) {
      await env.JOBS.send({ kind: "hourly", workspace_id: wid, at: Date.now(), round: round + 1 } satisfies QueueMessage, { delaySeconds: 60 });
    }
  });
  const results = await Promise.allSettled(
    round > 0 ? [sequences] : [sequences, runWorkspaceQuoteNudges(env, wid, at), runWorkspaceReportSchedules(env, wid, at)],
  );
  results.forEach((r, i) => {
    if (r.status === "rejected") {
      console.error(JSON.stringify({ level: "error", where: ["sequences", "quote-nudges", "report-schedules"][i], workspace: wid, error: String(r.reason).slice(0, 300) }));
    }
  });
  msg.ack();
}

/**
 * What a message was, without what it carried. Queue messages hold customer
 * data (record contents, email bodies, signing secrets), so logs only ever
 * get identifiers.
 */
export function describeForLog(m: QueueMessage): Record<string, unknown> {
  if (m.kind === "digest") return { kind: m.kind, user_id: m.user_id, date: m.date };
  if (m.kind === "hourly") return { kind: m.kind, workspace_id: m.workspace_id, at: m.at };
  if (m.kind === "inbound") return { kind: m.kind, key: m.key };
  const base = { kind: m.kind, workspace_id: m.workspace_id };
  switch (m.kind) {
    case "webhook":
      return { ...base, webhook_id: m.webhook_id, event_id: m.event.id, event_type: m.event.type };
    case "enrich":
      return { ...base, company_id: m.company_id };
    case "purge":
      return { ...base, r2_keys: m.r2_keys.length, vector_ids: m.vector_ids.length };
    case "backup":
      return { ...base, date: m.date };
    default:
      return { ...base, activity_id: m.activity_id };
  }
}

/** Purges and backups must not be lost: retry with backoff and let the dead-letter queue record a final failure. */
async function maintenanceJob(msg: Message<QueueMessage>, env: Env): Promise<void> {
  try {
    if (msg.body.kind === "purge") await runPurge(env, msg.body);
    else if (msg.body.kind === "backup") {
      if (await workspaceExists(env, msg.body.workspace_id)) await backupWorkspace(env, msg.body.workspace_id, msg.body.date);
    }
    msg.ack();
  } catch (err) {
    console.error(JSON.stringify({ level: "error", where: `queue-${msg.body.kind}`, message: describeForLog(msg.body), attempt: msg.attempts, error: String(err).slice(0, 300) }));
    msg.retry({ delaySeconds: Math.min(3600, 60 * 2 ** (msg.attempts - 1)) });
  }
}

/** Whether a stored file belongs to this workspace (keys are `<kind>/<workspace id>/...`). */
export function ownsKey(workspaceId: string, key: string): boolean {
  const [kind, wid, rest] = key.split("/", 3);
  return ["emails", "attachments", "quotes"].includes(kind) && wid === workspaceId && Boolean(rest) && !key.includes("..");
}

export async function runPurge(env: Env, m: Extract<QueueMessage, { kind: "purge" }>): Promise<void> {
  // Only ever this workspace's own files and vectors (or legacy unprefixed vector ids).
  const keys = m.r2_keys.filter((k) => ownsKey(m.workspace_id, k));
  const vectors = m.vector_ids.filter((v) => v.startsWith(`${m.workspace_id}:`) || v.split(":").length === 2);
  if (keys.length) await env.FILES.delete(keys);
  if (vectors.length && vectorsEnabled(env)) await env.VECTORS.deleteByIds(vectors);
}

/** Queue the clean-up that follows an erasure, in messages small enough to always fit. */
export async function enqueuePurge(env: Env, workspaceId: string, r2Keys: string[], activityIds: string[]): Promise<number> {
  const ids = activityIds.flatMap((a) => vectorIds(workspaceId, a, true));
  return enqueuePurgeKeys(env, workspaceId, r2Keys, ids);
}

async function enqueuePurgeKeys(env: Env, workspaceId: string, r2Keys: string[], vectorIds: string[]): Promise<number> {
  const messages: { body: QueueMessage }[] = [];
  for (let i = 0; i < Math.max(r2Keys.length, 1); i += 200) {
    if (r2Keys.length) messages.push({ body: { kind: "purge", workspace_id: workspaceId, r2_keys: r2Keys.slice(i, i + 200), vector_ids: [] } });
  }
  for (let i = 0; i < vectorIds.length; i += 400) messages.push({ body: { kind: "purge", workspace_id: workspaceId, r2_keys: [], vector_ids: vectorIds.slice(i, i + 400) } });
  for (const batch of batchesBySize(messages)) await env.JOBS.sendBatch(batch);
  return messages.length;
}

/**
 * Nightly work for one workspace: start today's backup (idempotent per day),
 * delete backups older than 30 days and exports older than 7, and trim old
 * history. Returns true when a new backup was started.
 */
export async function backupWorkspace(env: Env, workspaceId: string, date: string, now = Date.now()): Promise<boolean> {
  const stub = env.WORKSPACE.getByName(workspaceId);
  const jobId = `backup-${date}`;
  const prefix = `backups/${workspaceId}/${date}`;
  await stub.startJob(jobId, "backup", prefix, null);
  let started = false;
  try {
    await env.EXPORTS.create({ id: `backup-${workspaceId}-${date}`, params: { workspace_id: workspaceId, job_id: jobId, prefix } });
    started = true;
  } catch (err) {
    if (!/already exists/i.test(String(err))) throw err;
  }
  // Backup health: alert when a workspace has had no successful backup for two days (its first
  // backups run at least two nights before this can fire).
  const health = (await stub.jobHealth("backup")) as unknown as { last_ok: number | null; created_at: number | null };
  const since = health.last_ok ?? health.created_at;
  if (since !== null && now - since > 2 * 86_400_000) {
    await opsAlert(env, "Backups are failing for a workspace", { workspace_id: workspaceId, last_successful_backup: health.last_ok ? new Date(health.last_ok).toISOString() : null });
  }
  // Retention: backups older than 30 days and exports older than 7 are removed, but the newest
  // seven successful backups are always kept, however old.
  for (const [kind, days, keep] of [["backup", 30, 7], ["export", 7, 0]] as const) {
    for (const j of (await stub.expiredJobs(kind, now - days * 86_400_000, keep)) as unknown as { id: string; r2_prefix: string }[]) {
      await deletePrefix(env.FILES, `${j.r2_prefix}/`);
      await stub.deleteJob(j.id);
    }
  }
  await stub.prune(now);
  // Erasure clean-up the queue gave up on goes round again until it works.
  for (const p of await stub.takePendingPurges()) {
    await enqueuePurgeKeys(env, workspaceId, p.r2_keys, p.vector_ids);
  }
  const purged = await stub.purgeExpiredTrash(now);
  if (purged.r2_keys.length || purged.activity_ids.length) {
    await enqueuePurge(env, workspaceId, purged.r2_keys, purged.activity_ids);
  }
  return started;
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
    if (await workspaceExists(env, msg.body.workspace_id)) await runEnrichment(env, msg.body.workspace_id, msg.body.company_id);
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
    if (m.kind === "unembed" || (await workspaceExists(env, m.workspace_id))) await runAiJob(m, env);
    msg.ack();
  } catch (err) {
    console.error(JSON.stringify({ level: "error", where: `ai-${m.kind}`, activity: m.activity_id, attempt: msg.attempts, error: String(err).slice(0, 300) }));
    if (msg.attempts >= 3) msg.ack();
    else msg.retry({ delaySeconds: 30 * msg.attempts });
  }
}

export async function runAiJob(m: Extract<QueueMessage, { kind: "embed" | "unembed" | "extract" }>, env: Env): Promise<void> {
  const ids = vectorIds(m.workspace_id, m.activity_id);
  if (m.kind === "unembed") {
    if (vectorsEnabled(env)) await env.VECTORS.deleteByIds(vectorIds(m.workspace_id, m.activity_id, true));
    return;
  }
  if (!aiEnabled(env)) return;
  const stub = env.WORKSPACE.getByName(m.workspace_id);
  // Background AI has a daily budget per workspace; past it, activities just aren't indexed or
  // mined for suggestions until tomorrow (search still finds them by keyword).
  if (!(await stub.reserveDaily(m.kind === "embed" ? "ai_embed" : "ai_extract"))) return;
  const a = await stub.activityForAi(m.activity_id);
  if (!a) return;
  if (m.kind === "embed") {
    if (!vectorsEnabled(env)) return;
    const pieces = chunk(`${a.subject}\n\n${a.body}`);
    if (!pieces.length) return;
    const vectors = await embed(env, pieces);
    await env.VECTORS.upsert(
      vectors.map((values, i) => ({ id: ids[i], values, metadata: { ws: m.workspace_id, activity_id: a.id, type: a.type } })),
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
  if (!(await workspaceExists(env, m.workspace_id))) {
    msg.ack();
    return;
  }
  const stub = env.WORKSPACE.getByName(m.workspace_id);
  const hook = await stub.webhookForDelivery(m.webhook_id);
  if (!hook || !hook.enabled) {
    msg.ack();
    return;
  }
  const result = await post({ ...m, url: hook.url, secret: hook.secret });
  if (result.ok) {
    msg.ack();
    await stub.recordWebhookResult(m.webhook_id, result);
    return;
  }
  const exhausted = msg.attempts >= MAX_ATTEMPTS;
  const final = exhausted || !!result.permanent;
  await stub.recordWebhookResult(m.webhook_id, { ...result, error: `${result.error}${final ? " (gave up)" : ` (attempt ${msg.attempts}, will retry)`}` });
  if (result.permanent) msg.ack();
  else if (exhausted) msg.retry(); // let Cloudflare Queues route exhausted deliveries to the DLQ
  else msg.retry({ delaySeconds: Math.min(3600, 30 * 2 ** (msg.attempts - 1)) });
}

export async function post(m: Extract<QueueMessage, { kind: "webhook" }>): Promise<{ ok: boolean; status: number | null; error: string | null; permanent?: boolean }> {
  if (!m.url || !m.secret || !isSafeOutboundUrl(m.url)) return { ok: false, status: null, error: "URL not allowed", permanent: true };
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
    // 3xx (manual redirect) and 4xx (other than timeouts/rate limits) won't succeed on retry.
    const permanent =
      (res.status >= 300 && res.status < 400) || (res.status >= 400 && res.status < 500 && ![408, 409, 425, 429].includes(res.status));
    return { ok: false, status: res.status, error: `HTTP ${res.status}`, permanent };
  } catch (err) {
    return { ok: false, status: null, error: err instanceof Error && err.name === "TimeoutError" ? "Timed out after 10s" : "Connection failed" };
  }
}
