import { Hono } from "hono";
import { neutralizeFormula } from "../../shared/csv-safe";
import { MEMBER_PERMISSIONS, type MemberPermission } from "../../shared/permissions";
import { z } from "zod";
import {
  activityPatchInput,
  fieldDefInput,
  importInput,
  inputSchemas,
  listQuery,
  noteInput,
  objectDefInput,
  objectDefPatch,
  objectTypeSchema,
  type ObjectType,
  parseNotifyPrefs,
  pipelineInput,
  personInput,
  companyInput,
  recordInput,
  timelineFilterSchema,
} from "../../shared/schema";
import { type AppEnv, type Ctx, jsonBody, parse, parseIfMatch, requireRole, workspaceStub, viewerOf, requirePermission } from "../lib/context";
import { dispatchChatAlerts } from "../lib/chat-alerts";
import { AppError } from "../lib/errors";
import { sendActionEmail } from "../lib/mail";
import { hybridSearch } from "../lib/search";
import { enqueuePurge } from "../queue";

/** Tenant-scoped CRM routes, mounted at /api/w/:wid. Membership is verified upstream. */
export const crm = new Hono<AppEnv>();

const stub = (c: Ctx) => workspaceStub(c.env, c.get("membership").workspace_id);
const actor = (c: Ctx) => ({ id: c.get("user").id });
const viewer = viewerOf;
const objectType = (c: Ctx): ObjectType => parse(objectTypeSchema, c.req.param("type"));
const ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const recordId = (c: Ctx) => {
  const id = c.req.param("id") ?? "";
  if (!ID.test(id)) throw new AppError("not_found", "Record not found");
  return id;
};

// ------------------------------------------------------------- live updates
crm.get("/live", async (c) => {
  if (c.req.header("upgrade") !== "websocket") throw new AppError("bad_request", "Expected a WebSocket upgrade");
  // WebSocket handshakes are GETs, so the CSRF middleware skips them: check Origin here
  // to stop other sites opening a socket with the user's cookies.
  const origin = c.req.header("origin");
  if (!origin || (origin !== new URL(c.env.APP_URL).origin && origin !== new URL(c.req.url).origin)) {
    throw new AppError("forbidden", "Cross-site WebSocket blocked");
  }
  // Build a fresh request so no client-supplied identity headers reach the DO.
  const role = c.get("membership").role;
  const headers = new Headers({
    upgrade: "websocket",
    "x-user-id": c.get("user").id,
    "x-user-role": role === "owner" || role === "admin" ? "admin" : "member",
  });
  for (const h of ["sec-websocket-key", "sec-websocket-version", "sec-websocket-extensions"]) {
    const v = c.req.header(h);
    if (v) headers.set(h, v);
  }
  return stub(c).fetch(new Request("https://do/live", { headers }));
});

// ------------------------------------------------------------- global
crm.get("/search", async (c) => {
  const q = (c.req.query("q") ?? "").slice(0, 200);
  const rl = await c.env.RL_SEARCH.limit({ key: `user:${c.get("user").id}` });
  if (!rl.success) throw new AppError("rate_limited", "Slow down a little");
  return c.json({ items: await hybridSearch(c.env, c.get("membership").workspace_id, q, 20, viewer(c)) });
});

crm.get("/today", async (c) => {
  // The browser sends Date.getTimezoneOffset() so "today" and "overdue" follow the user's own day.
  const raw = Number(c.req.query("tz_offset") ?? 0);
  const tz = Number.isInteger(raw) && raw >= -840 && raw <= 840 ? raw : 0;
  return c.json(await stub(c).today(c.get("user").id, Date.now(), tz, viewer(c)));
});

crm.get("/pipelines", async (c) => c.json({ items: await stub(c).pipelines() }));
crm.post("/pipelines", async (c) => {
  requireRole(c, "admin");
  const input = parse(pipelineInput, await jsonBody(c));
  const id = await stub(c).createPipeline(input.name, input.stages, actor(c));
  return c.json({ id }, 201);
});

crm.get("/fields", async (c) => c.json({ items: await stub(c).fieldDefs(c.req.query("object_type")) }));
crm.post("/fields", async (c) => {
  requireRole(c, "admin");
  const input = parse(fieldDefInput, await jsonBody(c));
  return c.json(await stub(c).createFieldDef(input, actor(c)), 201);
});
crm.delete("/fields/:id", async (c) => {
  requireRole(c, "admin");
  await stub(c).deleteFieldDef(recordId(c), actor(c));
  return c.body(null, 204);
});

// Custom objects: admins define them; everyone with access uses their records via /records.
crm.get("/objects", async (c) => c.json({ items: await stub(c).objectDefs() }));
crm.post("/objects", async (c) => {
  requireRole(c, "admin");
  return c.json(await stub(c).createObjectDef(parse(objectDefInput, await jsonBody(c)), actor(c)), 201);
});
crm.patch("/objects/:id", async (c) => {
  requireRole(c, "admin");
  const input = parse(objectDefPatch, await jsonBody(c));
  return c.json(await stub(c).updateObjectDef(recordId(c), input, actor(c)));
});
crm.delete("/objects/:id", async (c) => {
  requireRole(c, "admin");
  return c.json(await stub(c).deleteObjectDef(recordId(c), actor(c)));
});

crm.get("/trash", async (c) => {
  requireRole(c, "member");
  return c.json({ items: await stub(c).listDeleted(viewer(c)) });
});

crm.delete("/trash", async (c) => {
  requireRole(c, "admin");
  const res = await stub(c).emptyTrash(actor(c));
  if (res.r2_keys.length || res.activity_ids.length) {
    await enqueuePurge(c.env, c.get("membership").workspace_id, res.r2_keys, res.activity_ids);
  }
  return c.json({ ok: true, deleted: res.deleted });
});

crm.delete("/trash/:type/:id", async (c) => {
  requireRole(c, "admin");
  const res = await stub(c).permanentlyDelete(objectType(c), recordId(c), actor(c));
  if (res.r2_keys.length || res.activity_ids.length) {
    await enqueuePurge(c.env, c.get("membership").workspace_id, res.r2_keys, res.activity_ids);
  }
  return c.body(null, 204);
});

function extractMentionTokens(body: string): string[] {
  return [...body.matchAll(/(?:^|[\s(])@([A-Za-z0-9._%+-]+(?:@[A-Za-z0-9.-]+\.[A-Za-z]{2,})?)/g)].map((m) => m[1].toLowerCase());
}

async function notifyMentions(
  c: Ctx,
  opts: { target_type: string; target_id: string; activityType: string; body: string; excludeTokens?: Set<string> },
) {
  const rawMentions = extractMentionTokens(opts.body).filter((t) => !opts.excludeTokens?.has(t));
  if (rawMentions.length === 0) return;
  const wid = c.get("membership").workspace_id;
  const me = c.get("user");
  const { results: members } = await c.env.DB.prepare(
    `SELECT u.id, u.email, u.name, u.notify_prefs FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = ?`,
  )
    .bind(wid)
    .all<{ id: string; email: string; name: string | null; notify_prefs: string | null }>();
  const targets = new Map<string, { email: string; name: string | null; sendEmail: boolean }>();
  for (const token of rawMentions) {
    for (const m of members) {
      if (m.id === me.id) continue;
      const emailLower = m.email.toLowerCase();
      const localPart = emailLower.split("@")[0];
      const firstName = (m.name ?? "").trim().split(/\s+/)[0]?.toLowerCase() ?? "";
      const handle = (m.name ?? "").trim().toLowerCase().replace(/\s+/g, "");
      if (token === emailLower || token === localPart || (firstName && token === firstName) || (handle && token === handle)) {
        targets.set(m.id, { email: m.email, name: m.name, sendEmail: parseNotifyPrefs(m.notify_prefs).mention_email });
      }
    }
  }
  if (targets.size === 0) return;
  const linkPath = `/w/${wid}/${opts.target_type}/${opts.target_id}`;
  const url = `${c.env.APP_URL}${linkPath}`;
  const who = me.name ?? me.email;
  const snippet = opts.body.length > 240 ? `${opts.body.slice(0, 240)}…` : opts.body;
  const doStub = stub(c);
  for (const targetUserId of targets.keys()) {
    await doStub.createNotification({
      user_id: targetUserId,
      type: "mention",
      title: `${who} mentioned you`,
      body: snippet,
      link: linkPath,
    });
  }
  const emailTargets = [...targets.values()].filter((t) => t.sendEmail);
  if (emailTargets.length > 0) {
    c.executionCtx.waitUntil(
      Promise.allSettled(
        emailTargets.map((t) =>
          sendActionEmail(c.env, {
            to: t.email,
            subject: `${who} mentioned you in Clearline`,
            intro: `${who} mentioned you in a ${opts.activityType}: "${snippet}"`,
            cta: "Open record",
            url,
          }),
        ),
      ),
    );
  }
}

crm.post("/notes", async (c) => {
  requireRole(c, "member");
  const input = parse(noteInput, await jsonBody(c));
  const note = await stub(c).addNote(input, actor(c), viewer(c));
  await notifyMentions(c, {
    target_type: input.target_type,
    target_id: input.target_id,
    activityType: input.type,
    body: input.body,
  });
  return c.json(note, 201);
});

/** One activity in full, with the records it's linked to (the timeline cuts long emails short). */
crm.get("/activities/:id", async (c) => c.json(await stub(c).getActivity(recordId(c), viewer(c))));

crm.patch("/activities/:id", async (c) => {
  requireRole(c, "member");
  const id = recordId(c);
  const patch = parse(activityPatchInput, await jsonBody(c, 50_000));
  const prev =
    patch.body !== undefined
      ? ((await stub(c).getActivity(id, viewer(c))) as unknown as {
          body?: string | null;
          type?: string;
          links: { object_type: string; object_id: string }[];
        })
      : null;
  const updated = await stub(c).updateActivity(id, patch, actor(c), viewer(c));
  if (prev && patch.body !== undefined) {
    const primary = prev.links.find((l) => l.object_type !== "companies") ?? prev.links[0];
    if (primary) {
      await notifyMentions(c, {
        target_type: primary.object_type,
        target_id: primary.object_id,
        activityType: prev.type ?? "note",
        body: patch.body,
        excludeTokens: new Set(extractMentionTokens(String(prev.body ?? ""))),
      });
    }
  }
  return c.json(updated);
});

crm.delete("/activities/:id", async (c) => {
  requireRole(c, "member");
  await requirePermission(c, "delete");
  await stub(c).deleteActivity(recordId(c), actor(c), viewer(c));
  return c.body(null, 204);
});

/** The audit log, filtered and paged on the server; `format=csv` downloads what the filters match (up to 10,000). */
crm.get("/audit", async (c) => {
  requireRole(c, "admin");
  const q = parse(
    z.object({
      before: z.coerce.number().int().positive().optional(),
      security: z.enum(["1"]).optional(),
      actor_id: z.string().max(64).optional(),
      object_type: z.string().regex(/^[a-z_]{1,40}$/).optional(),
      from: z.coerce.number().int().optional(),
      to: z.coerce.number().int().optional(),
      format: z.enum(["json", "csv"]).default("json"),
    }),
    c.req.query(),
  );
  const filters = { security: q.security === "1", actor_id: q.actor_id, object_type: q.object_type, from: q.from, to: q.to };
  if (q.format === "json") return c.json(await stub(c).auditLog(100, q.before, filters));
  const rows: Record<string, unknown>[] = [];
  let before = q.before;
  while (rows.length < 10_000) {
    const page = (await stub(c).auditLog(1000, before, filters)) as unknown as { items: Record<string, unknown>[]; next_before: number | null };
    rows.push(...page.items);
    if (!page.next_before) break;
    before = page.next_before;
  }
  const head = ["seq", "at", "type", "object_type", "object_id", "actor_id", "data"];
  const cell = (v: unknown) => {
    const s = neutralizeFormula(v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : String(v));
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const csv = [head.join(","), ...rows.map((r) => head.map((h) => (h === "at" ? new Date(Number(r.at)).toISOString() : cell(r[h]))).join(","))].join("\r\n");
  await stub(c).logSecurityEvent("csv_exported", "audit", null, c.get("user").id, { rows: rows.length });
  return new Response(`\uFEFF${csv}\r\n`, {
    headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="audit-log.csv"` },
  });
});

/** What members may do (anyone in the workspace can read it, so the app can hide what's off). */
crm.get("/member-permissions", async (c) => c.json(await stub(c).memberPermissions()));
crm.put("/member-permissions", async (c) => {
  requireRole(c, "admin");
  const patch = parse(z.partialRecord(z.enum(Object.keys(MEMBER_PERMISSIONS) as [MemberPermission, ...MemberPermission[]]), z.boolean()), await jsonBody(c, 2_000));
  return c.json(await stub(c).setMemberPermissions(patch, actor(c)));
});

/** Import pre-mapped rows (the browser parses CSV and maps columns). */
crm.post("/import/:type", async (c) => {
  requireRole(c, "member");
  const type = c.req.param("type");
  if (type !== "people" && type !== "companies" && type !== "records") throw new AppError("bad_request", "Import supports people, companies and custom objects");
  const { rows } = parse(importInput, await jsonBody(c, 5_000_000));
  // Custom objects: rows go into the object named by ?object_id=; custom field columns are "custom.<key>".
  const objectId = type === "records" ? (c.req.query("object_id") ?? "") : null;
  if (type === "records") {
    const def = ((await stub(c).objectDefs()) as { id: string; link_companies: number }[]).find((o) => o.id === objectId);
    if (!def) throw new AppError("validation", "Choose which custom object to import into");
    if (!def.link_companies) rows.forEach((r) => delete (r as Record<string, unknown>).company);
  }
  const schema = type === "people" ? personInput : type === "companies" ? companyInput : recordInput;
  const valid: { index: number; data: Record<string, unknown>; company_name?: string | null }[] = [];
  const skipped: { index: number; reason: string }[] = [];
  rows.forEach((raw, index) => {
    const { company: companyName, ...rest } = raw as Record<string, unknown>;
    const cleaned: Record<string, unknown> = Object.fromEntries(
      Object.entries(rest).filter(([k]) => !k.startsWith("custom.")).map(([k, v]) => [k, typeof v === "string" ? v.trim() : v]),
    );
    if (type === "records") {
      cleaned.object_id = objectId;
      const custom = Object.fromEntries(
        Object.entries(rest)
          .filter(([k, v]) => k.startsWith("custom.") && typeof v === "string" && v.trim() !== "")
          .map(([k, v]) => [k.slice(7), String(v).trim()]),
      );
      if (Object.keys(custom).length) cleaned.custom = custom;
    }
    const r = schema.safeParse(cleaned);
    if (!r.success) skipped.push({ index, reason: r.error.issues[0]?.message ?? "Invalid row" });
    else valid.push({ index, data: r.data, company_name: typeof companyName === "string" ? companyName.trim() || null : null });
  });
  // What to do when a row matches an existing person (email) or company (domain, else name).
  const onMatch = parse(z.enum(["fill", "overwrite", "skip"]).default("fill"), c.req.query("on_match"));
  // Changing existing records in bulk is a bulk edit.
  if (onMatch !== "skip") await requirePermission(c, "bulk_edit");
  const result = valid.length ? await stub(c).importRows(type, valid, actor(c), onMatch, viewer(c)) : { created: 0, updated: 0, skipped: [] };
  return c.json({ created: result.created, updated: result.updated, skipped: [...skipped, ...result.skipped].sort((a, b) => a.index - b.index) });
});

// ------------------------------------------------------------- records
crm.get("/:type", async (c) => {
  const type = objectType(c);
  const q = parse(listQuery, c.req.query());
  return c.json(await stub(c).list(type, q, viewer(c)));
});

async function maybeEmailTaskAssignee(
  c: Ctx,
  task: Record<string, unknown>,
  assigneeId: string,
) {
  const me = c.get("user");
  if (!assigneeId || assigneeId === me.id) return;
  const wid = c.get("membership").workspace_id;
  const row = await c.env.DB.prepare(
    `SELECT u.email, u.notify_prefs FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = ? AND u.id = ?`,
  )
    .bind(wid, assigneeId)
    .first<{ email: string; notify_prefs: string | null }>();
  if (!row?.email || !parseNotifyPrefs(row.notify_prefs).task_email) return;
  const who = me.name ?? me.email;
  const title = String(task.title ?? "a task");
  const taskUrl = `${c.env.APP_URL}/w/${wid}/tasks?status=open&owner=&task=${encodeURIComponent(String(task.id ?? ""))}`;
  c.executionCtx.waitUntil(
    sendActionEmail(c.env, {
      to: row.email,
      subject: `${who} assigned you a task: ${title}`,
      intro: `${who} assigned you the task "${title}"${task.notes ? ` — ${String(task.notes).slice(0, 200)}` : ""}.`,
      cta: "View task",
      url: taskUrl,
    }).catch((err) => console.error("task assignment email failed", err)),
  );
}

crm.post("/:type", async (c) => {
  requireRole(c, "member");
  const type = objectType(c);
  const input = parse(inputSchemas[type], await jsonBody(c));
  const created = (await stub(c).create(type, input, actor(c), viewer(c))) as unknown as Record<string, unknown>;
  if (type === "tasks" && typeof created.assignee_id === "string") {
    await maybeEmailTaskAssignee(c, created, created.assignee_id);
  }
  return c.json(created, 201);
});

crm.get("/:type/:id", async (c) => c.json(await stub(c).get(objectType(c), recordId(c), viewer(c))));

crm.patch("/:type/:id", async (c) => {
  requireRole(c, "member");
  const type = objectType(c);
  const patch = parse(inputSchemas[type].partial(), await jsonBody(c));
  const id = recordId(c);
  let prevAssignee: string | null = null;
  if (type === "tasks" && "assignee_id" in patch && typeof patch.assignee_id === "string" && patch.assignee_id !== c.get("user").id) {
    try {
      const existing = (await stub(c).get("tasks", id, viewer(c))) as unknown as Record<string, unknown> | null;
      prevAssignee = typeof existing?.assignee_id === "string" ? existing.assignee_id : null;
    } catch {
      prevAssignee = null;
    }
  }
  // Optimistic concurrency: clients send If-Match: "<version>".
  const updated = (await stub(c).update(type, id, patch, actor(c), parseIfMatch(c), viewer(c))) as unknown as Record<string, unknown>;
  if (
    type === "tasks" &&
    "assignee_id" in patch &&
    typeof updated.assignee_id === "string" &&
    updated.assignee_id !== prevAssignee
  ) {
    await maybeEmailTaskAssignee(c, updated, updated.assignee_id);
  }
  if (type === "deals" && "stage_id" in patch && updated.stage_kind === "won") {
    const wid = c.get("membership").workspace_id;
    const amt =
      typeof updated.amount_minor === "number" && updated.amount_minor > 0
        ? new Intl.NumberFormat("en-US", { style: "currency", currency: String(updated.currency ?? "USD") }).format(updated.amount_minor / 100)
        : "—";
    c.executionCtx.waitUntil(
      dispatchChatAlerts(c.env, wid, "deal_won", {
        title: `Deal won: ${String(updated.name ?? "Deal")}`,
        summary: `${c.get("user").name ?? c.get("user").email} marked *${String(updated.name ?? "Deal")}* as won.`,
        fields: [
          { label: "Amount", value: amt },
          { label: "Company", value: String(updated.company_name ?? "—") },
        ],
        url: `${c.env.APP_URL}/w/${wid}/deals/${id}`,
      }),
    );
  }
  return c.json(updated);
});

crm.delete("/:type/:id", async (c) => {
  requireRole(c, "member");
  await requirePermission(c, "delete");
  await stub(c).remove(objectType(c), recordId(c), actor(c), viewer(c));
  return c.body(null, 204);
});

crm.post("/:type/:id/restore", async (c) => {
  requireRole(c, "member");
  return c.json(await stub(c).restore(objectType(c), recordId(c), actor(c), viewer(c)));
});

crm.get("/:type/:id/timeline", async (c) => {
  const type = objectType(c);
  const rawFilter = c.req.query("type");
  const filterType = rawFilter ? parse(timelineFilterSchema, rawFilter) : undefined;
  return c.json(await stub(c).timeline(type, recordId(c), c.req.query("cursor"), 50, filterType, viewer(c)));
});
