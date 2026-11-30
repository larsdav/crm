/**
 * Queue size limits. Cloudflare Queues accepts at most 100 messages and
 * 256 KB per sendBatch call, and 128 KB per message; a batch over either
 * limit is refused as a whole. These helpers keep every send inside them.
 */
export const MAX_MESSAGE_BYTES = 100_000;
export const MAX_BATCH_BYTES = 200_000;
export const MAX_BATCH_COUNT = 100;

const enc = new TextEncoder();
export const jsonBytes = (v: unknown) => enc.encode(JSON.stringify(v)).byteLength;

/** Split messages into batches that each fit the count and size limits, keeping their order. */
export function batchesBySize<T>(messages: T[], maxBytes = MAX_BATCH_BYTES, maxCount = MAX_BATCH_COUNT): T[][] {
  const out: T[][] = [];
  let cur: T[] = [];
  let size = 0;
  for (const m of messages) {
    const b = jsonBytes(m);
    if (cur.length && (cur.length >= maxCount || size + b > maxBytes)) {
      out.push(cur);
      cur = [];
      size = 0;
    }
    cur.push(m);
    size += b;
  }
  if (cur.length) out.push(cur);
  return out;
}

/**
 * Make a webhook event fit in one queue message. Large records (long emails
 * and notes) are replaced by a stub with `truncated: true`; receivers fetch
 * the full record from the API by `object_id`.
 */
export function fitWebhookEvent<E extends { object_id: string | null; changes: Record<string, unknown>; record: Record<string, unknown> | null }>(event: E, maxBytes = MAX_MESSAGE_BYTES - 4_000): E {
  if (jsonBytes(event) <= maxBytes) return event;
  const slim = { ...event, record: event.record ? { id: event.object_id, truncated: true } : null };
  if (jsonBytes(slim) <= maxBytes) return slim;
  return { ...slim, changes: { truncated: true } };
}
