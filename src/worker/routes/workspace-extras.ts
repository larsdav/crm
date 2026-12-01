import { Hono } from "hono";
import { z } from "zod";
import {
  bulkActionInput,
  dealContactInput,
  emailTemplateInput,
  leadFormInput,
  leadFormPatch,
  savedViewInput,
  savedViewPatch,
} from "../../shared/extras";
import type { ObjectType } from "../../shared/schema";
import { aiEnabled, draftFollowUp } from "../ai";
import { type AppEnv, type Ctx, hasRole, jsonBody, parse, requireRole, workspaceStub } from "../lib/context";
import { AppError } from "../lib/errors";
import { ulid } from "../lib/util";

/**
 * Workspace-scoped productivity & power-user endpoints, mounted at /api/w/:wid
 * before the generic CRM routes.
 */
export const workspaceExtras = new Hono<AppEnv>();

const stub = (c: Ctx) => workspaceStub(c.env, c.get("membership").workspace_id);
const actor = (c: Ctx) => ({ id: c.get("user").id });
const ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024; // 10 MB

const idParam = (c: Ctx, name = "id", what = "Record") => {
  const v = c.req.param(name) ?? "";
  if (!ID.test(v)) throw new AppError("not_found", `${what} not found`);
  return v;
};

// ------------------------------------------------------------------ saved views

workspaceExtras.get("/views", async (c) => {
  const q = parse(
    z.object({
      object_type: z.enum(["people", "companies", "deals", "tasks", "records"]),
      object_id: z.string().regex(ID).optional(),
    }),
    c.req.query(),
  );
  return c.json({ items: await stub(c).listViews(q.object_type, c.get("user").id, q.object_id ?? null) });
});

workspaceExtras.post("/views", async (c) => {
  requireRole(c, "member");
  const input = parse(savedViewInput, await jsonBody(c, 50_000));
  return c.json(await stub(c).createView(input, actor(c)), 201);
});

workspaceExtras.patch("/views/:id", async (c) => {
  requireRole(c, "member");
  const patch = parse(savedViewPatch, await jsonBody(c, 50_000));
  return c.json(await stub(c).updateView(idParam(c, "id", "View"), patch, actor(c), hasRole(c.get("membership").role, "admin")));
});

workspaceExtras.delete("/views/:id", async (c) => {
  requireRole(c, "member");
  await stub(c).deleteView(idParam(c, "id", "View"), actor(c), hasRole(c.get("membership").role, "admin"));
  return c.body(null, 204);
});

// ------------------------------------------------------------------ bulk actions

workspaceExtras.post("/bulk/:type{people|companies|deals|tasks|records}", async (c) => {
  requireRole(c, "member");
  const type = c.req.param("type") as ObjectType;
  const input = parse(bulkActionInput, await jsonBody(c, 100_000));
  if (input.action === "delete") {
    return c.json(await stub(c).bulkDelete(type, input.ids, actor(c)));
  }
  return c.json(await stub(c).bulkUpdate(type, input.ids, input.patch as Record<string, unknown>, actor(c)));
});

// ------------------------------------------------------------------ email templates & AI follow-up draft

workspaceExtras.get("/email-templates", async (c) => {
  return c.json({ items: await stub(c).listEmailTemplates() });
});

workspaceExtras.post("/email-templates", async (c) => {
  requireRole(c, "member");
  const input = parse(emailTemplateInput, await jsonBody(c, 50_000));
  return c.json(await stub(c).saveEmailTemplate(input, actor(c)), 201);
});

workspaceExtras.put("/email-templates/:id", async (c) => {
  requireRole(c, "member");
  const input = parse(emailTemplateInput, await jsonBody(c, 50_000));
  return c.json(await stub(c).saveEmailTemplate(input, actor(c), idParam(c, "id", "Template")));
});

workspaceExtras.delete("/email-templates/:id", async (c) => {
  requireRole(c, "member");
  await stub(c).deleteEmailTemplate(idParam(c, "id", "Template"));
  return c.body(null, 204);
});

workspaceExtras.post("/people/:id/draft-followup", async (c) => {
  requireRole(c, "member");
  if (!aiEnabled(c.env)) throw new AppError("bad_request", "AI isn't enabled for this workspace");
  const rl = await c.env.RL_AI.limit({ key: `user:${c.get("user").id}` });
  if (!rl.success) throw new AppError("rate_limited", "Too many AI requests. Try again in a minute.");
  const { goal } = parse(z.object({ goal: z.string().trim().max(300).optional() }), await jsonBody(c, 2_000));
  const ctx = (await stub(c).summaryContext("people", idParam(c, "id", "Person"))) as unknown as { context: string };
  const user = c.get("user");
  const draft = await draftFollowUp(c.env, ctx.context, user.name ?? user.email, goal);
  return c.json(draft);
});

// ------------------------------------------------------------------ deal buying committee

workspaceExtras.post("/deals/:id/contacts", async (c) => {
  requireRole(c, "member");
  const input = parse(dealContactInput, await jsonBody(c, 5_000));
  const contacts = await stub(c).addDealContact(idParam(c, "id", "Deal"), input.person_id, input.role, actor(c));
  return c.json({ items: contacts }, 201);
});

workspaceExtras.delete("/deals/:id/contacts/:pid", async (c) => {
  requireRole(c, "member");
  await stub(c).removeDealContact(idParam(c, "id", "Deal"), idParam(c, "pid", "Person"), actor(c));
  return c.body(null, 204);
});

// ------------------------------------------------------------------ file attachments (R2)

workspaceExtras.get("/:type{people|companies|deals|records}/:id/attachments", async (c) => {
  const type = c.req.param("type") as "people" | "companies" | "deals" | "records";
  return c.json({ items: await stub(c).listAttachments(type, idParam(c)) });
});

workspaceExtras.post("/:type{people|companies|deals|records}/:id/attachments", async (c) => {
  requireRole(c, "member");
  const len = Number(c.req.header("content-length") ?? "0");
  if (Number.isFinite(len) && len > MAX_ATTACHMENT_BYTES + 64_000) {
    throw new AppError("bad_request", "File too large (10 MB maximum)");
  }
  const type = c.req.param("type") as "people" | "companies" | "deals" | "records";
  const recordId = idParam(c);
  let form: FormData;
  try {
    form = await c.req.formData();
  } catch {
    throw new AppError("bad_request", "Upload must be multipart/form-data");
  }
  const file = form.get("file");
  if (!file || typeof file === "string") throw new AppError("validation", "Choose a file to upload");
  if (file.size <= 0) throw new AppError("validation", "File is empty");
  if (file.size > MAX_ATTACHMENT_BYTES) throw new AppError("validation", "File exceeds the 10 MB limit");

  const wid = c.get("membership").workspace_id;
  const attId = ulid();
  const safeName = sanitizeFilename(file.name);
  const contentType = sanitizeContentType(file.type);
  const r2Key = `attachments/${wid}/${attId}`;
  const bytes = await file.arrayBuffer();
  await c.env.FILES.put(r2Key, bytes, { httpMetadata: { contentType } });
  try {
    const created = await stub(c).addAttachment(
      { id: attId, object_type: type, object_id: recordId, filename: safeName, content_type: contentType, size_bytes: bytes.byteLength, r2_key: r2Key },
      actor(c),
    );
    return c.json(created, 201);
  } catch (err) {
    await c.env.FILES.delete(r2Key).catch(() => {});
    throw err;
  }
});

workspaceExtras.get("/attachments/:aid", async (c) => {
  const att = await stub(c).getAttachment(idParam(c, "aid", "Attachment"));
  if (!att) throw new AppError("not_found", "Attachment not found");
  const obj = await c.env.FILES.get(att.r2_key);
  if (!obj) throw new AppError("not_found", "File not found");
  const safeName = att.filename.replace(/["\\\r\n]/g, "_");
  return new Response(obj.body, {
    headers: {
      "content-type": att.content_type || "application/octet-stream",
      "content-disposition": `attachment; filename="${safeName}"`,
      "x-content-type-options": "nosniff",
      "cache-control": "private, no-store",
    },
  });
});

workspaceExtras.delete("/attachments/:aid", async (c) => {
  requireRole(c, "member");
  const key = await stub(c).deleteAttachment(idParam(c, "aid", "Attachment"), actor(c));
  if (key) await c.env.FILES.delete(key).catch(() => {});
  return c.body(null, 204);
});

// ------------------------------------------------------------------ web-to-lead forms

workspaceExtras.get("/forms", async (c) => {
  return c.json({ items: await stub(c).listLeadForms() });
});

workspaceExtras.post("/forms", async (c) => {
  requireRole(c, "admin");
  const input = parse(leadFormInput, await jsonBody(c, 50_000));
  const { form, token } = (await stub(c).createLeadForm(input, actor(c))) as unknown as { form: Record<string, unknown>; token: string };
  const wid = c.get("membership").workspace_id;
  const url = `${c.env.APP_URL}/f/${wid}/${token}`;
  const embed_html = `<iframe src="${url}" width="100%" height="560" style="border:0;border-radius:12px;" loading="lazy"></iframe>`;
  return c.json({ ...form, token, url, embed_html }, 201);
});

workspaceExtras.patch("/forms/:id", async (c) => {
  requireRole(c, "admin");
  const patch = parse(leadFormPatch, await jsonBody(c, 50_000));
  return c.json(await stub(c).updateLeadForm(idParam(c, "id", "Form"), patch));
});

workspaceExtras.delete("/forms/:id", async (c) => {
  requireRole(c, "admin");
  await stub(c).deleteLeadForm(idParam(c, "id", "Form"));
  return c.body(null, 204);
});

// ------------------------------------------------------------------ private calendar feed (.ics)

workspaceExtras.get("/calendar-feed", async (c) => {
  if (c.get("apiKey")) throw new AppError("forbidden", "Calendar feeds are per signed-in user");
  return c.json({ enabled: await stub(c).hasCalendarFeed(c.get("user").id) });
});

workspaceExtras.post("/calendar-feed", async (c) => {
  if (c.get("apiKey")) throw new AppError("forbidden", "Calendar feeds are per signed-in user");
  const token = await stub(c).createCalendarToken(c.get("user").id);
  const wid = c.get("membership").workspace_id;
  const url = `${c.env.APP_URL}/api/public/cal/${wid}/${token}.ics`;
  return c.json({ enabled: true, url }, 201);
});

workspaceExtras.delete("/calendar-feed", async (c) => {
  if (c.get("apiKey")) throw new AppError("forbidden", "Calendar feeds are per signed-in user");
  await stub(c).revokeCalendarFeed(c.get("user").id);
  return c.body(null, 204);
});

// ------------------------------------------------------------------ guided sample data

workspaceExtras.get("/sample-data", async (c) => {
  return c.json({ has_sample_data: await stub(c).hasSampleData() });
});

workspaceExtras.post("/sample-data", async (c) => {
  requireRole(c, "admin");
  return c.json(await stub(c).seedSampleData(actor(c)), 201);
});

workspaceExtras.delete("/sample-data", async (c) => {
  requireRole(c, "admin");
  return c.json(await stub(c).clearSampleData(actor(c)));
});

// ------------------------------------------------------------------ helpers

function sanitizeFilename(raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? "";
  const cleaned = base.replace(/[\u0000-\u001f\u007f"<>|:*?]/g, "_").trim().slice(0, 180);
  return cleaned || "attachment";
}

function sanitizeContentType(raw: string): string {
  const clean = (raw || "").split(";")[0].trim().toLowerCase();
  if (!clean || !/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(clean)) return "application/octet-stream";
  // Never serve active HTML/SVG/JS directly even though Content-Disposition is attachment.
  if (clean.includes("html") || clean.includes("svg") || clean.includes("javascript")) return "application/octet-stream";
  return clean;
}
