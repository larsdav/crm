/**
 * Durable background jobs for exports, nightly backups and restores.
 *
 * Every page of every table is its own Workflow step, so each step does a
 * small, bounded amount of work (well inside the CPU cap), is retried on
 * failure, and never holds a whole workspace in memory.
 *
 * Export format (NDJSON): one JSON object per line, {"t": table, "r": row}.
 * Parts are stored in R2 and a manifest lists them in order; downloading
 * simply concatenates the stored parts.
 */
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import { vectorIds } from "./ai";
import { EXPORT_TABLES } from "./do/workspace";

export const EXPORT_FORMAT = "crm-export/v2";
const STEP_RETRY: WorkflowStepConfig = { retries: { limit: 3, delay: "10 seconds", backoff: "exponential" } };

export interface ExportParams {
  workspace_id: string;
  job_id: string;
  prefix: string;
}
export interface Manifest {
  format: string;
  workspace_id: string;
  created_at: string;
  parts: string[];
  counts: Record<string, number>;
  bytes: number;
}

export class ExportWorkflow extends WorkflowEntrypoint<Env, ExportParams> {
  async run(event: WorkflowEvent<ExportParams>, step: WorkflowStep) {
    const p = event.payload;
    const exists = await step.do("check workspace", STEP_RETRY, async () =>
      Boolean(await this.env.DB.prepare(`SELECT 1 FROM workspaces WHERE id = ?`).bind(p.workspace_id).first()),
    );
    if (!exists) return { parts: 0, counts: {} };
    const stub = this.env.WORKSPACE.getByName(p.workspace_id);
    const parts: string[] = [];
    const counts: Record<string, number> = {};
    let bytes = 0;
    try {
      for (const table of Object.keys(EXPORT_TABLES)) {
        let after: (string | number | null)[] | null = null;
        for (let page = 0; ; page++) {
          const res = (await step.do(`${table} page ${page}`, STEP_RETRY, async () => {
            const { rows, next } = (await stub.exportPage(table, after as never)) as { rows: Record<string, unknown>[]; next: (string | number | null)[] | null };
            if (!rows.length) return { key: null, count: 0, bytes: 0, next: null };
            const body = rows.map((r) => JSON.stringify({ t: table, r })).join("\n") + "\n";
            const key = `${p.prefix}/part-${table}-${String(page).padStart(5, "0")}.ndjson`;
            await this.env.FILES.put(key, body, { httpMetadata: { contentType: "application/x-ndjson" } });
            return { key, count: rows.length, bytes: body.length, next };
          })) as { key: string | null; count: number; bytes: number; next: (string | number | null)[] | null };
          if (res.key) parts.push(res.key);
          counts[table] = (counts[table] ?? 0) + res.count;
          bytes += res.bytes;
          if (!res.next) break;
          after = res.next;
        }
      }
      await step.do("manifest", STEP_RETRY, async () => {
        const manifest: Manifest = { format: EXPORT_FORMAT, workspace_id: p.workspace_id, created_at: new Date().toISOString(), parts, counts, bytes };
        await this.env.FILES.put(`${p.prefix}/manifest.json`, JSON.stringify(manifest), { httpMetadata: { contentType: "application/json" } });
        await stub.finishJob(p.job_id, { ok: true, rows: Object.values(counts).reduce((a, b) => a + b, 0), bytes });
      });
      return { parts: parts.length, counts };
    } catch (err) {
      await step.do("mark failed", async () => stub.finishJob(p.job_id, { ok: false, error: String(err).slice(0, 300) }));
      throw err;
    }
  }
}

export interface RestoreParams {
  /** R2 prefix of the backup to restore from. */
  source_prefix: string;
  target_workspace_id: string;
  job_id: string;
}

export class RestoreWorkflow extends WorkflowEntrypoint<Env, RestoreParams> {
  async run(event: WorkflowEvent<RestoreParams>, step: WorkflowStep) {
    const p = event.payload;
    const stub = this.env.WORKSPACE.getByName(p.target_workspace_id);
    try {
      const manifest = (await step.do("read manifest", STEP_RETRY, async () => {
        const obj = await this.env.FILES.get(`${p.source_prefix}/manifest.json`);
        if (!obj) throw new Error("Backup manifest not found");
        const m = (await obj.json()) as Manifest;
        if (m.format !== EXPORT_FORMAT) throw new Error(`Unsupported backup format ${m.format}`);
        return m;
      })) as Manifest;
      let total = 0;
      for (const key of manifest.parts) {
        total += (await step.do(`restore ${key.split("/").pop()}`, STEP_RETRY, async () => {
          const obj = await this.env.FILES.get(key);
          if (!obj) throw new Error(`Missing backup part ${key}`);
          const byTable = new Map<string, Record<string, unknown>[]>();
          for (const line of (await obj.text()).split("\n")) {
            if (!line) continue;
            const { t, r } = JSON.parse(line) as { t: string; r: Record<string, unknown> };
            let list = byTable.get(t);
            if (!list) byTable.set(t, (list = []));
            list.push(r);
          }
          let n = 0;
          for (const [table, rows] of byTable) {
            const res = await stub.restoreRows(table, rows, manifest.workspace_id);
            n += res.rows;
            // Copy the files those rows point at into the new workspace's own storage.
            for (const [from, to] of res.copies) {
              const file = await this.env.FILES.get(from);
              if (file) await this.env.FILES.put(to, file.body, { httpMetadata: file.httpMetadata, customMetadata: file.customMetadata });
            }
          }
          return n;
        })) as number;
      }
      for (const table of ["people", "companies", "deals", "tasks", "records", "activities"] as const) {
        let after: string | null = null;
        for (let page = 0; ; page++) {
          const cursor: string | null = after;
          after = (await step.do(`index ${table} ${page}`, STEP_RETRY, async () => stub.rebuildSearchPage(table, cursor))) as string | null;
          if (!after) break;
        }
      }
      await step.do("mark done", async () => stub.finishJob(p.job_id, { ok: true, rows: total }));
      return { rows: total };
    } catch (err) {
      await step.do("mark failed", async () => stub.finishJob(p.job_id, { ok: false, error: String(err).slice(0, 300) }));
      throw err;
    }
  }
}

/** Stream an export as one NDJSON download: a header line, then every stored part in order. */
export function streamExport(env: Env, manifest: Manifest): ReadableStream<Uint8Array> {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  (async () => {
    const writer = writable.getWriter();
    try {
      const header = { format: manifest.format, workspace_id: manifest.workspace_id, created_at: manifest.created_at, counts: manifest.counts };
      await writer.write(new TextEncoder().encode(JSON.stringify({ t: "_meta", r: header }) + "\n"));
      writer.releaseLock();
      for (const key of manifest.parts) {
        const obj = await env.FILES.get(key);
        if (!obj) throw new Error(`Missing export part ${key}`);
        await obj.body.pipeTo(writable, { preventClose: true });
      }
      await writable.close();
    } catch (err) {
      await writable.abort(err);
    }
  })();
  return readable;
}

/** Delete every object under an R2 prefix (paged). Returns how many were deleted. */
export async function deletePrefix(bucket: R2Bucket, prefix: string): Promise<number> {
  let cursor: string | undefined;
  let n = 0;
  do {
    const list = await bucket.list({ prefix, cursor, limit: 1000 });
    if (list.objects.length) await bucket.delete(list.objects.map((o) => o.key));
    n += list.objects.length;
    cursor = list.truncated ? list.cursor : undefined;
  } while (cursor);
  return n;
}

export interface DeletionParams {
  workspace_id: string;
}

/**
 * Deletes everything a workspace left behind once its control-plane row is
 * gone (access is already revoked): search vectors, raw emails, exports,
 * backups, and finally the workspace database itself.
 */
export class WorkspaceDeletionWorkflow extends WorkflowEntrypoint<Env, DeletionParams> {
  async run(event: WorkflowEvent<DeletionParams>, step: WorkflowStep) {
    const wid = event.payload.workspace_id;
    const stub = this.env.WORKSPACE.getByName(wid);
    let after: string | null = null;
    for (let page = 0; ; page++) {
      const cursor: string | null = after;
      after = (await step.do(`vectors ${page}`, STEP_RETRY, async () => {
        const ids = (await stub.activityIdPage(cursor, 250)) as string[];
        if (ids.length && (this.env as { VECTORS?: unknown }).VECTORS) {
          await this.env.VECTORS.deleteByIds(ids.flatMap((id) => vectorIds(wid, id, true)));
        }
        return ids.length === 250 ? ids[ids.length - 1] : null;
      })) as string | null;
      if (!after) break;
    }
    for (const prefix of ["emails", "exports", "backups", "quotes", "attachments"]) {
      await step.do(`r2 ${prefix}`, STEP_RETRY, async () => deletePrefix(this.env.FILES, `${prefix}/${wid}/`));
    }
    await step.do("database", STEP_RETRY, async () => stub.wipe());
    return { ok: true };
  }
}
