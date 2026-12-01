import { Hono } from "hono";
import type { Manifest } from "../jobs";
import { streamExport } from "../jobs";
import { z } from "zod";
import { type AppEnv, type Ctx, jsonBody, parse, requireRole, workspaceStub } from "../lib/context";
import { AppError } from "../lib/errors";
import { ulid } from "../lib/util";
import { createWorkspaceFor } from "./workspaces";

/** Exports, backups and restores. Mounted at /api/w/:wid. */
export const data = new Hono<AppEnv>();

const wid = (c: Ctx) => c.get("membership").workspace_id;
const stub = (c: Ctx) => workspaceStub(c.env, wid(c));
const ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
type Job = { id: string; kind: string; status: string; r2_prefix: string; created_at: number; rows: number; bytes: number };

const humanOnly = (c: Ctx) => {
  if (c.get("apiKey")) throw new AppError("forbidden", "Use the app to export or restore data");
};

data.get("/exports", async (c) => {
  requireRole(c, "admin");
  return c.json({ items: await stub(c).listJobs("export") });
});

/** Start an export. It runs in the background; the list shows when it's ready. */
data.post("/exports", async (c) => {
  requireRole(c, "admin");
  humanOnly(c);
  const running = ((await stub(c).listJobs("export")) as unknown as Job[]).filter((j) => j.status === "running");
  if (running.length) throw new AppError("conflict", "An export is already running");
  const id = ulid();
  const prefix = `exports/${wid(c)}/${id}`;
  await stub(c).startJob(id, "export", prefix, c.get("user").id);
  try {
    await c.env.EXPORTS.create({ id: `export-${id}`, params: { workspace_id: wid(c), job_id: id, prefix } });
  } catch (err) {
    await stub(c).finishJob(id, { ok: false, error: "Could not start export" });
    throw err;
  }
  return c.json({ id, status: "running" }, 202);
});

data.get("/exports/:id/download", async (c) => {
  requireRole(c, "admin");
  const id = c.req.param("id");
  if (!ID.test(id)) throw new AppError("not_found", "Export not found");
  const job = (await stub(c).getJob(id)) as unknown as Job | null;
  if (!job || job.kind !== "export") throw new AppError("not_found", "Export not found");
  if (job.status !== "done") throw new AppError("conflict", "This export isn't ready yet");
  const obj = await c.env.FILES.get(`${job.r2_prefix}/manifest.json`);
  if (!obj) throw new AppError("not_found", "Export files have expired. Start a new export.");
  const manifest = (await obj.json()) as Manifest;
  const date = new Date(job.created_at).toISOString().slice(0, 10);
  return new Response(streamExport(c.env, manifest), {
    headers: {
      "content-type": "application/x-ndjson",
      "content-disposition": `attachment; filename="crm-export-${date}.ndjson"`,
      "cache-control": "no-store",
    },
  });
});

data.get("/backups", async (c) => {
  requireRole(c, "owner");
  return c.json({ items: await stub(c).listJobs("backup") });
});

/**
 * Restore a backup into a NEW workspace (never over the live one), owned by
 * the requester. Compare, then switch over or copy what you need.
 */
data.post("/backups/:id/restore", async (c) => {
  requireRole(c, "owner");
  humanOnly(c);
  const backup = (await stub(c).getJob(c.req.param("id"))) as unknown as Job | null;
  if (!backup || backup.kind !== "backup" || backup.status !== "done") throw new AppError("not_found", "Backup not found");
  const date = new Date(backup.created_at).toISOString().slice(0, 10);
  const target = await createWorkspaceFor(c.env, c.get("user").id, `${c.get("membership").workspace_name} (restored ${date})`, { seed: false });
  const jobId = ulid();
  const targetStub = workspaceStub(c.env, target);
  await targetStub.startJob(jobId, "restore", backup.r2_prefix, c.get("user").id);
  try {
    await c.env.RESTORES.create({ id: `restore-${jobId}`, params: { source_prefix: backup.r2_prefix, target_workspace_id: target, job_id: jobId } });
  } catch (err) {
    await targetStub.finishJob(jobId, { ok: false, error: "Could not start restore" });
    throw err;
  }
  return c.json({ workspace_id: target, job_id: jobId }, 202);
});

data.get("/restore-status", async (c) => {
  requireRole(c, "admin");
  const items = (await stub(c).listJobs("restore")) as Record<string, unknown>[];
  return c.json({
    items: items.map(({ r2_prefix: _p, ...rest }) => rest),
  });
});

const REWIND_WINDOW_MS = 30 * 86_400_000;
const rewindInput = z
  .object({
    /** A moment in the last 30 days (ISO date-time or epoch milliseconds)... */
    to: z.union([z.number().int(), z.iso.datetime({ offset: true })]).optional(),
    /** ...or the undo bookmark returned by an earlier rewind. */
    bookmark: z.string().regex(/^[0-9a-f-]{20,120}$/i, "Invalid bookmark").optional(),
    confirm_name: z.string(),
  })
  .refine((v) => (v.to === undefined) !== (v.bookmark === undefined), "Give either a time or a bookmark");

/**
 * Rewind the whole workspace to an earlier moment (Durable Objects
 * point-in-time recovery, any second in the last 30 days). Unlike restoring
 * a nightly backup this changes the live workspace, so it is owner-only,
 * needs the workspace name typed, and returns a bookmark that undoes it.
 */
data.post("/rewind", async (c) => {
  requireRole(c, "owner");
  humanOnly(c);
  const input = parse(rewindInput, await jsonBody(c, 2000));
  if (input.confirm_name.trim() !== c.get("membership").workspace_name) throw new AppError("validation", "Type the workspace name exactly to confirm");
  let to: number | string;
  if (input.bookmark) to = input.bookmark;
  else {
    to = typeof input.to === "number" ? input.to : Date.parse(input.to!);
    const now = Date.now();
    if (!Number.isFinite(to) || to >= now) throw new AppError("validation", "Pick a time in the past");
    if (to < now - REWIND_WINDOW_MS) throw new AppError("validation", "Pick a time within the last 30 days");
  }
  const { undo_bookmark } = await stub(c).prepareRewind(to);
  // Restarting the workspace ends this call with an error: that is the restart happening.
  await stub(c).restart().catch(() => {});
  await stub(c).afterRewind({ id: c.get("user").id }, to);
  return c.json({ ok: true, undo_bookmark });
});
