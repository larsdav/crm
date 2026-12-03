import { Hono } from "hono";
import { z } from "zod";
import { type AppEnv, type Ctx, jsonBody, parse, requirePermission, requireRole, viewerOf, workspaceStub } from "../lib/context";
import { AppError } from "../lib/errors";

/** Import from HubSpot, Pipedrive, Salesforce (or any CRM) exports. Mounted at /api/w/:wid. */
export const importer = new Hono<AppEnv>();

const ext = z.union([z.string(), z.number()]).transform(String).pipe(z.string().trim().max(200)).optional().nullable();
const text = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .nullable()
    .transform((v) => (v ? v : null));
const email = z
  .string()
  .trim()
  .toLowerCase()
  .optional()
  .nullable()
  .transform((v) => (v && z.email().safeParse(v).success ? v : null));
const date = z
  .string()
  .optional()
  .nullable()
  .transform((v) => (v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null));
const epoch = z.number().int().min(0).max(4_102_444_800_000).optional().nullable();

const ROW_SCHEMAS = {
  companies: z.object({
    ext_id: ext,
    name: z.string().trim().min(1, "Company name is missing").max(200),
    domain: z
      .string()
      .trim()
      .toLowerCase()
      .optional()
      .nullable()
      .transform((v) => (v && /^([a-z0-9-]+\.)+[a-z]{2,}$/.test(v) ? v : null)),
    industry: text(120),
    size: text(40),
    description: text(5000),
  }),
  people: z.object({
    ext_id: ext,
    first_name: z.string().trim().min(1, "Name is missing").max(120),
    last_name: text(120),
    email,
    phone: text(50),
    title: text(200),
    company_ext_id: ext,
    company_name: text(200),
  }),
  deals: z.object({
    ext_id: ext,
    name: z.string().trim().min(1, "Deal name is missing").max(200),
    amount_minor: z.number().int().min(0).max(1e15).optional().nullable(),
    currency: z
      .string()
      .trim()
      .toUpperCase()
      .optional()
      .nullable()
      .transform((v) => (v && /^[A-Z]{3}$/.test(v) ? v : null)),
    close_date: date,
    closed_at: epoch,
    stage: text(80),
    pipeline: text(80),
    status: z.enum(["open", "won", "lost"]).default("open"),
    company_ext_id: ext,
    company_name: text(200),
    person_ext_id: ext,
    person_name: text(200),
  }),
  notes: z.object({
    ext_id: ext,
    target_type: z.enum(["people", "companies", "deals"]).optional().nullable(),
    target_ext_id: ext,
    subject: text(500),
    body: z.string().trim().min(1, "Note is empty").max(50_000),
    kind: z.enum(["note", "call", "meeting", "email"]).default("note"),
    occurred_at: epoch,
  }),
  tasks: z.object({
    ext_id: ext,
    target_type: z.enum(["people", "companies", "deals"]).optional().nullable(),
    target_ext_id: ext,
    title: z.string().trim().min(1, "Task title is missing").max(300),
    notes: text(5000),
    due_at: epoch,
    done: z.boolean().default(false),
  }),
} as const;

importer.post("/import/crm/:kind{companies|people|deals|notes|tasks}", async (c: Ctx) => {
  requireRole(c, "member");
  // Re-importing updates records that are already here, so it's a bulk edit.
  await requirePermission(c, "bulk_edit");
  const kind = c.req.param("kind") as keyof typeof ROW_SCHEMAS;
  const body = parse(
    z.object({ source: z.enum(["hubspot", "pipedrive", "salesforce", "other"]), rows: z.array(z.record(z.string(), z.unknown())).min(1).max(500) }),
    await jsonBody(c, 5_000_000),
  );
  const valid: { index: number; row: Record<string, unknown> }[] = [];
  const skipped: { index: number; reason: string }[] = [];
  body.rows.forEach((raw, index) => {
    const r = ROW_SCHEMAS[kind].safeParse(raw);
    if (r.success) valid.push({ index, row: r.data as Record<string, unknown> });
    else skipped.push({ index, reason: r.error.issues[0]?.message ?? "Invalid row" });
  });
  if (!valid.length) return c.json({ created: 0, updated: 0, skipped });
  const res = (await workspaceStub(c.env, c.get("membership").workspace_id).importBatch(
    body.source,
    kind,
    valid.map((v) => v.row),
    { id: c.get("user").id },
    viewerOf(c),
  )) as { created: number; updated: number; skipped: { index: number; reason: string }[] };
  if (!res) throw new AppError("bad_request", "Import failed");
  return c.json({
    created: res.created,
    updated: res.updated,
    skipped: [...skipped, ...res.skipped.map((s) => ({ index: valid[s.index].index, reason: s.reason }))].sort((a, b) => a.index - b.index),
  });
});
