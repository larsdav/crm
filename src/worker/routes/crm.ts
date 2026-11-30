import { Hono } from "hono";
import {
  fieldDefInput,
  importInput,
  inputSchemas,
  listQuery,
  noteInput,
  objectDefInput,
  objectDefPatch,
  objectTypeSchema,
  type ObjectType,
  pipelineInput,
  personInput,
  companyInput,
} from "../../shared/schema";
import { type AppEnv, type Ctx, jsonBody, parse, requireRole, workspaceStub } from "../lib/context";
import { AppError } from "../lib/errors";
import { hybridSearch } from "../lib/search";

/** Tenant-scoped CRM routes, mounted at /api/w/:wid. Membership is verified upstream. */
export const crm = new Hono<AppEnv>();

const stub = (c: Ctx) => workspaceStub(c.env, c.get("membership").workspace_id);
const actor = (c: Ctx) => ({ id: c.get("user").id });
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
  const headers = new Headers({ upgrade: "websocket", "x-user-id": c.get("user").id });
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
  return c.json({ items: await hybridSearch(c.env, c.get("membership").workspace_id, q) });
});

crm.get("/today", async (c) => {
  // The browser sends Date.getTimezoneOffset() so "today" and "overdue" follow the user's own day.
  const raw = Number(c.req.query("tz_offset") ?? 0);
  const tz = Number.isInteger(raw) && raw >= -840 && raw <= 840 ? raw : 0;
  return c.json(await stub(c).today(c.get("user").id, Date.now(), tz));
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

crm.post("/notes", async (c) => {
  requireRole(c, "member");
  const input = parse(noteInput, await jsonBody(c));
  return c.json(await stub(c).addNote(input, actor(c)), 201);
});
crm.delete("/activities/:id", async (c) => {
  requireRole(c, "member");
  await stub(c).deleteActivity(recordId(c), actor(c));
  return c.body(null, 204);
});

crm.get("/audit", async (c) => {
  requireRole(c, "admin");
  const before = Number(c.req.query("before")) || undefined;
  return c.json({ items: await stub(c).auditLog(100, before) });
});

/** Import pre-mapped rows (the browser parses CSV and maps columns). */
crm.post("/import/:type", async (c) => {
  requireRole(c, "member");
  const type = c.req.param("type");
  if (type !== "people" && type !== "companies") throw new AppError("bad_request", "Import supports people and companies");
  const { rows } = parse(importInput, await jsonBody(c, 5_000_000));
  const schema = type === "people" ? personInput : companyInput;
  const valid: { index: number; data: Record<string, unknown>; company_name?: string | null }[] = [];
  const skipped: { index: number; reason: string }[] = [];
  rows.forEach((raw, index) => {
    const { company: companyName, ...rest } = raw as Record<string, unknown>;
    const cleaned = Object.fromEntries(
      Object.entries(rest).map(([k, v]) => [k, typeof v === "string" ? v.trim() : v]),
    );
    const r = schema.safeParse(cleaned);
    if (!r.success) skipped.push({ index, reason: r.error.issues[0]?.message ?? "Invalid row" });
    else valid.push({ index, data: r.data, company_name: typeof companyName === "string" ? companyName.trim() || null : null });
  });
  const result = valid.length ? await stub(c).importRows(type, valid, actor(c)) : { created: 0, skipped: [] };
  return c.json({ created: result.created, skipped: [...skipped, ...result.skipped].sort((a, b) => a.index - b.index) });
});

// ------------------------------------------------------------- records
crm.get("/:type", async (c) => {
  const type = objectType(c);
  const q = parse(listQuery, c.req.query());
  return c.json(await stub(c).list(type, q));
});

crm.post("/:type", async (c) => {
  requireRole(c, "member");
  const type = objectType(c);
  const input = parse(inputSchemas[type], await jsonBody(c));
  return c.json(await stub(c).create(type, input, actor(c)), 201);
});

crm.get("/:type/:id", async (c) => c.json(await stub(c).get(objectType(c), recordId(c))));

crm.patch("/:type/:id", async (c) => {
  requireRole(c, "member");
  const type = objectType(c);
  const patch = parse(inputSchemas[type].partial(), await jsonBody(c));
  // Optimistic concurrency: clients send If-Match: "<version>".
  const ifMatch = c.req.header("if-match");
  const version = ifMatch ? Number(ifMatch.replace(/\D/g, "")) : undefined;
  return c.json(await stub(c).update(type, recordId(c), patch, actor(c), Number.isFinite(version) ? version : undefined));
});

crm.delete("/:type/:id", async (c) => {
  requireRole(c, "member");
  await stub(c).remove(objectType(c), recordId(c), actor(c));
  return c.body(null, 204);
});

crm.post("/:type/:id/restore", async (c) => {
  requireRole(c, "member");
  return c.json(await stub(c).restore(objectType(c), recordId(c), actor(c)));
});

crm.get("/:type/:id/timeline", async (c) => {
  const type = objectType(c);
  return c.json(await stub(c).timeline(type, recordId(c), c.req.query("cursor")));
});
