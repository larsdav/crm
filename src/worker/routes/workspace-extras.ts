import { Hono } from "hono";
import { neutralizeFormula } from "../../shared/csv-safe";
import { z } from "zod";
import {
  bookingLinkInput,
  bookingLinkPatch,
  bulkActionInput,
  chatAlertInput,
  chatAlertPatch,
  dealChecklistToggleInput,
  dealContactInput,
  emailTemplateInput,
  leadFormInput,
  leadFormPatch,
  leadRoutingRuleInput,
  leadRoutingRulePatch,
  pipelineUpdateInput,
  recordTagsInput,
  renderEmailTemplate,
  reportScheduleInput,
  reportSchedulePatch,
  revenueGoalInput,
  savedViewInput,
  savedViewPatch,
  sequenceEnrollInput,
  sequenceInput,
  sequencePatch,
  stagePlaybookInput,
  tagInput,
  visibilitySettingsInput,
} from "../../shared/extras";
import { listQuery, type ObjectType } from "../../shared/schema";
import { aiEnabled, draftFollowUp } from "../ai";
import { postChatAlert } from "../lib/chat-alerts";
import { type AppEnv, type Ctx, hasRole, jsonBody, limitedBody, parse, requireRole, workspaceStub, viewerOf, requirePermission } from "../lib/context";
import { prepareTrackedEmail } from "../lib/email-tracking";
import { ownsKey } from "../queue";
import { AppError } from "../lib/errors";
import { RecipientBlocked, replyAddress, requireEmailsOn, sendToContact, withUnsubscribe } from "../lib/mail";
import { requireAiBudget, requireEmailBudget } from "../lib/usage";
import { isSafeOutboundUrl } from "../lib/net";
import { deliverReportSchedule, memberEmails, type ReportScheduleRow } from "../lib/report-scheduler";
import { ulid } from "../lib/util";
import { contentDisposition } from "../lib/net";

/**
 * Workspace-scoped productivity & power-user endpoints, mounted at /api/w/:wid
 * before the generic CRM routes.
 */
export const workspaceExtras = new Hono<AppEnv>();

const stub = (c: Ctx) => workspaceStub(c.env, c.get("membership").workspace_id);
const actor = (c: Ctx) => ({ id: c.get("user").id });
const viewer = (c: Ctx) => {
  const r = c.get("membership").role;
  return { userId: c.get("user").id, isAdmin: r === "owner" || r === "admin" };
};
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
  await requirePermission(c, "bulk_edit");
  const type = c.req.param("type") as ObjectType;
  const input = parse(bulkActionInput, await jsonBody(c, 100_000));
  if (input.action === "delete") {
    // Deleting many is still deleting.
    await requirePermission(c, "delete");
    return c.json(await stub(c).bulkDelete(type, input.ids, actor(c), viewer(c)));
  }
  if (input.action === "tag") {
    return c.json(await stub(c).bulkTag(type, input.ids, input.tag_id, input.mode, actor(c), viewer(c)));
  }
  return c.json(await stub(c).bulkUpdate(type, input.ids, input.patch as Record<string, unknown>, actor(c), viewer(c)));
});

// ------------------------------------------------------------------ email templates & AI follow-up draft

workspaceExtras.get("/email-templates", async (c) => {
  return c.json({ items: await stub(c).listEmailTemplates() });
});

workspaceExtras.post("/email-templates", async (c) => {
  requireRole(c, "member");
  await requirePermission(c, "manage_automations");
  const input = parse(emailTemplateInput, await jsonBody(c, 50_000));
  return c.json(await stub(c).saveEmailTemplate(input, actor(c)), 201);
});

workspaceExtras.put("/email-templates/:id", async (c) => {
  requireRole(c, "member");
  await requirePermission(c, "manage_automations");
  const input = parse(emailTemplateInput, await jsonBody(c, 50_000));
  return c.json(await stub(c).saveEmailTemplate(input, actor(c), idParam(c, "id", "Template")));
});

workspaceExtras.delete("/email-templates/:id", async (c) => {
  requireRole(c, "member");
  await requirePermission(c, "manage_automations");
  await stub(c).deleteEmailTemplate(idParam(c, "id", "Template"));
  return c.body(null, 204);
});

workspaceExtras.post("/people/:id/draft-followup", async (c) => {
  requireRole(c, "member");
  if (!aiEnabled(c.env)) throw new AppError("bad_request", "AI isn't enabled for this workspace");
  await requireAiBudget(c);
  const { goal } = parse(z.object({ goal: z.string().trim().max(300).optional() }), await jsonBody(c, 2_000));
  const pid = idParam(c, "id", "Person");
  await stub(c).get("people", pid, viewer(c));
  const ctx = (await stub(c).summaryContext("people", pid, viewerOf(c))) as unknown as { context: string };
  const user = c.get("user");
  const draft = await draftFollowUp(c.env, ctx.context, user.name ?? user.email, goal);
  return c.json(draft);
});

// ------------------------------------------------------------------ deal buying committee

workspaceExtras.post("/deals/:id/contacts", async (c) => {
  requireRole(c, "member");
  const input = parse(dealContactInput, await jsonBody(c, 5_000));
  const contacts = await stub(c).addDealContact(idParam(c, "id", "Deal"), input.person_id, input.role, actor(c), viewer(c));
  return c.json({ items: contacts }, 201);
});

workspaceExtras.delete("/deals/:id/contacts/:pid", async (c) => {
  requireRole(c, "member");
  await stub(c).removeDealContact(idParam(c, "id", "Deal"), idParam(c, "pid", "Person"), actor(c), viewer(c));
  return c.body(null, 204);
});

// ------------------------------------------------------------------ file attachments (R2)

workspaceExtras.get("/attachments/usage", async (c) => {
  return c.json(await stub(c).attachmentUsage());
});

workspaceExtras.get("/:type{people|companies|deals|records}/:id/attachments", async (c) => {
  const type = c.req.param("type") as "people" | "companies" | "deals" | "records";
  return c.json({ items: await stub(c).listAttachments(type, idParam(c), viewer(c)) });
});

workspaceExtras.post("/:type{people|companies|deals|records}/:id/attachments", async (c) => {
  requireRole(c, "member");
  const type = c.req.param("type") as "people" | "companies" | "deals" | "records";
  const recordId = idParam(c);
  // Check record visibility before accepting/storing bytes in R2.
  await stub(c).get(type, recordId, viewer(c));
  // Counted as it arrives, so an upload without a declared length can't run past the limit.
  const raw = await limitedBody(c, MAX_ATTACHMENT_BYTES + 64_000, "File too large (10 MB maximum)");
  let form: FormData;
  try {
    form = await new Response(raw, { headers: { "content-type": c.req.header("content-type") ?? "" } }).formData();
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
  const bytes = await file.arrayBuffer();
  const contentType = verifyUploadContentType(file.type, new Uint8Array(bytes, 0, Math.min(bytes.byteLength, 512)));
  const r2Key = `attachments/${wid}/${attId}`;
  await c.env.FILES.put(r2Key, bytes, { httpMetadata: { contentType } });
  try {
    const created = await stub(c).addAttachment(
      { id: attId, object_type: type, object_id: recordId, filename: safeName, content_type: contentType, size_bytes: bytes.byteLength, r2_key: r2Key },
      actor(c),
      viewer(c),
    );
    return c.json(created, 201);
  } catch (err) {
    await c.env.FILES.delete(r2Key).catch(() => {});
    throw err;
  }
});

workspaceExtras.get("/attachments/:aid", async (c) => {
  const att = await stub(c).getAttachment(idParam(c, "aid", "Attachment"), viewer(c));
  if (!att || !ownsKey(c.get("membership").workspace_id, att.r2_key)) throw new AppError("not_found", "Attachment not found");
  const obj = await c.env.FILES.get(att.r2_key);
  if (!obj) throw new AppError("not_found", "File not found");
  return new Response(obj.body, {
    headers: {
      "content-type": att.content_type || "application/octet-stream",
      "content-disposition": contentDisposition("attachment", att.filename),
      "x-content-type-options": "nosniff",
      "cache-control": "private, no-store",
    },
  });
});

workspaceExtras.delete("/attachments/:aid", async (c) => {
  requireRole(c, "member");
  await requirePermission(c, "delete");
  const key = await stub(c).deleteAttachment(idParam(c, "aid", "Attachment"), actor(c), viewer(c));
  if (key && ownsKey(c.get("membership").workspace_id, key)) await c.env.FILES.delete(key).catch(() => {});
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

// ------------------------------------------------------------------ server-side full CSV export

workspaceExtras.get("/export/:file", async (c) => {
  await requirePermission(c, "export");
  const raw = c.req.param("file") ?? "";
  const maybeType = raw.endsWith(".csv") ? raw.slice(0, -4) : "";
  if (!["people", "companies", "deals", "tasks", "records"].includes(maybeType)) {
    throw new AppError("not_found", "Export type not found");
  }
  const type = maybeType as ObjectType;
  const q = parse(listQuery, c.req.query());
  const doStub = stub(c);
  const fieldDefs = (await doStub.fieldDefs(type === "records" ? q.object_id : type)) as unknown as { key: string; label: string }[];
  await doStub.logSecurityEvent("csv_exported", type, null, c.get("user").id, { q: q.q ?? null, filters: q.filters?.length ?? 0 });

  const baseCols: { label: string; get: (r: Record<string, unknown>) => unknown }[] =
    type === "people"
      ? [
          { label: "First name", get: (r) => r.first_name },
          { label: "Last name", get: (r) => r.last_name },
          { label: "Email", get: (r) => r.email },
          { label: "Phone", get: (r) => r.phone },
          { label: "Title", get: (r) => r.title },
          { label: "Company", get: (r) => r.company_name },
        ]
      : type === "companies"
        ? [
            { label: "Name", get: (r) => r.name },
            { label: "Domain", get: (r) => r.domain },
            { label: "Industry", get: (r) => r.industry },
            { label: "Size", get: (r) => r.size },
            { label: "Phone", get: (r) => r.phone },
            { label: "City", get: (r) => r.city },
            { label: "State", get: (r) => r.state },
          ]
        : type === "deals"
          ? [
              { label: "Deal", get: (r) => r.name },
              { label: "Company", get: (r) => r.company_name },
              { label: "Contact", get: (r) => r.person_name },
              { label: "Stage", get: (r) => r.stage_name },
              { label: "Status", get: (r) => r.stage_kind },
              { label: "Amount", get: (r) => (typeof r.amount_minor === "number" ? (r.amount_minor / 100).toFixed(2) : "") },
              { label: "Currency", get: (r) => r.currency ?? "USD" },
              { label: "Close date", get: (r) => r.close_date },
              { label: "Lost reason", get: (r) => r.lost_reason },
            ]
          : type === "tasks"
            ? [
                { label: "Title", get: (r) => r.title },
                { label: "Notes", get: (r) => r.notes },
                { label: "Due", get: (r) => (typeof r.due_at === "number" ? new Date(r.due_at).toISOString() : "") },
                { label: "Recurrence", get: (r) => r.recurrence },
                { label: "Done", get: (r) => (r.done_at ? "Yes" : "No") },
              ]
            : [
                { label: "Name", get: (r) => r.name },
                { label: "Company", get: (r) => r.company_name },
                { label: "Person", get: (r) => r.person_name },
                { label: "Deal", get: (r) => r.deal_name },
              ];

  const customCols =
    type === "tasks"
      ? []
      : fieldDefs.map((f) => ({
          label: f.label,
          get: (r: Record<string, unknown>) => (r.custom as Record<string, unknown> | undefined)?.[f.key] ?? "",
        }));
  const cols = [...baseCols, ...customCols];

  const encoder = new TextEncoder();
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();

  const pump = (async () => {
    try {
      await writer.write(encoder.encode("\uFEFF" + cols.map((col) => csvCell(col.label)).join(",") + "\r\n"));
      let cursor: string | undefined;
      let exported = 0;
      const MAX_ROWS = 10_000;
      const v = viewer(c);
      while (exported < MAX_ROWS) {
        const page = (await doStub.list(type, { ...q, limit: 200, cursor }, v)) as unknown as {
          items: Record<string, unknown>[];
          next_cursor: string | null;
        };
        if (!page.items.length) break;
        const lines: string[] = [];
        for (const row of page.items) {
          lines.push(cols.map((col) => csvCell(col.get(row))).join(","));
          exported++;
          if (exported >= MAX_ROWS) break;
        }
        await writer.write(encoder.encode(lines.join("\r\n") + "\r\n"));
        if (!page.next_cursor) break;
        cursor = page.next_cursor;
      }
      await writer.close();
    } catch (err) {
      await writer.abort(err);
    }
  })();
  c.executionCtx.waitUntil(pump);

  const day = new Date().toISOString().slice(0, 10);
  return new Response(readable, {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="${type}-${day}.csv"`,
      "x-content-type-options": "nosniff",
      "cache-control": "private, no-store",
    },
  });
});

// ------------------------------------------------------------------ follow-up sequences

workspaceExtras.get("/sequences", async (c) => {
  return c.json({ items: await stub(c).listSequences() });
});

workspaceExtras.post("/sequences", async (c) => {
  requireRole(c, "member");
  await requirePermission(c, "manage_automations");
  const input = parse(sequenceInput, await jsonBody(c, 100_000));
  return c.json(await stub(c).createSequence(input, actor(c)), 201);
});

workspaceExtras.patch("/sequences/:id", async (c) => {
  requireRole(c, "member");
  await requirePermission(c, "manage_automations");
  const patch = parse(sequencePatch, await jsonBody(c, 100_000));
  return c.json(await stub(c).updateSequence(idParam(c, "id", "Sequence"), patch));
});

workspaceExtras.delete("/sequences/:id", async (c) => {
  requireRole(c, "member");
  await requirePermission(c, "manage_automations");
  await stub(c).deleteSequence(idParam(c, "id", "Sequence"));
  return c.body(null, 204);
});

/** Sequence emails are sent as a person, so an API key can't start or send them. */
const humanSender = (c: Ctx) => {
  if (c.get("apiKey")) throw new AppError("forbidden", "Sequences send email as a person: sign in to do this");
};

workspaceExtras.post("/sequences/:id/enroll", async (c) => {
  requireRole(c, "member");
  humanSender(c);
  await requirePermission(c, "send_email");
  const { person_id } = parse(sequenceEnrollInput, await jsonBody(c, 5_000));
  await stub(c).assertVisible("people", person_id, viewerOf(c));
  return c.json(await stub(c).enrollInSequence(idParam(c, "id", "Sequence"), person_id, actor(c)), 201);
});

workspaceExtras.get("/people/:id/enrollments", async (c) => {
  const pid = idParam(c, "id", "Person");
  await stub(c).assertVisible("people", pid, viewerOf(c));
  return c.json({ items: await stub(c).listPersonEnrollments(pid) });
});

workspaceExtras.patch("/sequences/enrollments/:id", async (c) => {
  requireRole(c, "member");
  const { status } = parse(z.object({ status: z.enum(["active", "paused"]) }), await jsonBody(c, 2_000));
  // Resuming starts emails again; pausing is always allowed.
  if (status === "active") await requirePermission(c, "send_email");
  return c.json(await stub(c).updateEnrollmentStatus(idParam(c, "id", "Enrollment"), status, viewerOf(c)));
});

workspaceExtras.post("/sequences/enrollments/:id/send-next", async (c) => {
  requireRole(c, "member");
  humanSender(c);
  await requirePermission(c, "send_email");
  requireEmailsOn(c.env);
  const eid = idParam(c, "id", "Enrollment");
  await requireEmailBudget(c);
  const doStub = stub(c);
  if (!(await doStub.reserveDaily("email"))) {
    throw new AppError("rate_limited", "Daily outbound email limit reached for this workspace.");
  }
  // Claim the step before sending: a double click or the hourly run can't send it twice.
  const prep = (await doStub.claimNextSequenceStep(eid, viewerOf(c))) as unknown as {
    enrollment_id: string;
    sequence_name: string;
    step_index: number;
    unsubscribe_token: string;
    advanced: { current_step: number; status: string; next_run_at: number | null };
    total_steps: number;
    step: { delay_days: number; subject: string; body: string };
    person: { id: string; first_name: string; last_name: string | null; email: string; company_name: string | null };
  };
  const user = c.get("user");
  const m = c.get("membership");
  const vars = {
    first_name: prep.person.first_name,
    last_name: prep.person.last_name ?? "",
    full_name: [prep.person.first_name, prep.person.last_name].filter(Boolean).join(" "),
    company: prep.person.company_name ?? "",
    sender_name: user.name ?? user.email,
  };
  const subject = renderEmailTemplate(prep.step.subject, vars);
  const unsub = withUnsubscribe(c.env, m.workspace_id, prep.unsubscribe_token, renderEmailTemplate(prep.step.body, vars));
  const body = unsub.body;
  const emailCfg = await doStub.emailSettings();
  const track = emailCfg.track_opens || emailCfg.track_clicks;
  const prepared = track
    ? prepareTrackedEmail(c.env.APP_URL, m.workspace_id, body, {
        trackOpens: emailCfg.track_opens,
        trackClicks: emailCfg.track_clicks,
      })
    : null;
  const replyTo = await replyAddress(c.env, m.workspace_id, m.inbound_alias, prep.person.id, user);
  let messageId: string | null = null;
  try {
    const sent = await sendToContact(c.env, m.workspace_id, {
      from: { email: `${m.inbound_alias}@${c.env.INBOUND_DOMAIN}`, name: user.name ?? m.workspace_name },
      replyTo,
      to: prep.person.email,
      subject,
      text: body,
      ...(prepared ? { html: prepared.html } : {}),
      headers: unsub.headers,
    });
    messageId = (sent as { messageId?: string } | void)?.messageId ?? null;
  } catch (err) {
    if (err instanceof RecipientBlocked) throw err; // enrollment paused; the message says why
    console.error("sequence email send failed", err);
    await doStub.releaseSequenceStep(eid, prep.step_index, Date.now());
    throw new AppError("unavailable", "Could not send email right now. Please try again.");
  }
  // The email is out; failing to record it is logged, not reported as a failed send.
  try {
    const activity = (await doStub.logOutboundEmail(
      {
        person_id: prep.person.id,
        subject,
        body,
        message_id: messageId,
        from: { email: user.email, name: user.name },
        to: prep.person.email,
        reply_to: typeof replyTo === "string" ? replyTo : replyTo.email,
      },
      actor(c),
    )) as unknown as Record<string, unknown>;
    if (prepared && typeof activity.id === "string") {
      await doStub.createEmailTracking({
        open_token: prepared.openToken,
        activity_id: activity.id,
        person_id: prep.person.id,
        sender_id: user.id,
        subject,
        links: prepared.links.map((l) => ({ token: l.token, target_url: l.targetUrl })),
      });
    }
  } catch (err) {
    console.error(JSON.stringify({ level: "error", where: "sequence send-next log", enrollment: eid, error: String(err).slice(0, 300) }));
  }
  return c.json({ ok: true, subject, ...prep.advanced });
});

// ------------------------------------------------------------------ pipeline & stage editor

workspaceExtras.patch("/pipelines/:id", async (c) => {
  requireRole(c, "admin");
  const input = parse(pipelineUpdateInput, await jsonBody(c, 50_000));
  return c.json(await stub(c).updatePipeline(idParam(c, "id", "Pipeline"), input, actor(c)));
});

// ------------------------------------------------------------------ revenue goals

workspaceExtras.get("/goals", async (c) => {
  return c.json({ items: await stub(c).listGoals(viewer(c)) });
});

workspaceExtras.post("/goals", async (c) => {
  requireRole(c, "admin");
  const input = parse(revenueGoalInput, await jsonBody(c, 10_000));
  return c.json(await stub(c).upsertGoal(input, actor(c)), 201);
});

workspaceExtras.delete("/goals/:id", async (c) => {
  requireRole(c, "admin");
  await stub(c).deleteGoal(idParam(c, "id", "Goal"));
  return c.body(null, 204);
});

// ------------------------------------------------------------------ global tags

workspaceExtras.get("/tags", async (c) => {
  return c.json({ items: await stub(c).listTags() });
});

workspaceExtras.post("/tags", async (c) => {
  requireRole(c, "member");
  const input = parse(tagInput, await jsonBody(c, 5_000));
  return c.json(await stub(c).createTag(input), 201);
});

workspaceExtras.delete("/tags/:id", async (c) => {
  requireRole(c, "admin");
  await stub(c).deleteTag(idParam(c, "id", "Tag"));
  return c.body(null, 204);
});

workspaceExtras.put("/:type{people|companies|deals}/:id/tags", async (c) => {
  requireRole(c, "member");
  const type = c.req.param("type") as "people" | "companies" | "deals";
  const { tag_ids } = parse(recordTagsInput, await jsonBody(c, 10_000));
  const tags = await stub(c).setRecordTags(type, idParam(c), tag_ids, actor(c), viewer(c));
  return c.json({ items: tags });
});

// ------------------------------------------------------------------ in-app notifications

workspaceExtras.get("/notifications", async (c) => {
  if (c.get("apiKey")) return c.json({ items: [], unread_count: 0 });
  return c.json(await stub(c).listNotifications(c.get("user").id, 30));
});

workspaceExtras.post("/notifications/read", async (c) => {
  if (c.get("apiKey")) return c.json({ ok: true });
  await stub(c).markNotificationRead(c.get("user").id);
  return c.json({ ok: true });
});

workspaceExtras.post("/notifications/:id/read", async (c) => {
  if (c.get("apiKey")) return c.json({ ok: true });
  await stub(c).markNotificationRead(c.get("user").id, idParam(c, "id", "Notification"));
  return c.json({ ok: true });
});

// ------------------------------------------------------------------ meeting booking links

workspaceExtras.get("/booking-links", async (c) => {
  return c.json({ items: await stub(c).listBookingLinks() });
});

workspaceExtras.post("/booking-links", async (c) => {
  requireRole(c, "member");
  if (c.get("apiKey")) throw new AppError("forbidden", "Booking links are created per signed-in user");
  const input = parse(bookingLinkInput, await jsonBody(c, 20_000));
  const { link, token } = (await stub(c).createBookingLink(c.get("user").id, input)) as unknown as {
    link: Record<string, unknown>;
    token: string;
  };
  const wid = c.get("membership").workspace_id;
  const url = `${c.env.APP_URL}/book/${wid}/${token}`;
  return c.json({ ...link, token, url }, 201);
});

workspaceExtras.patch("/booking-links/:id", async (c) => {
  requireRole(c, "member");
  const id = idParam(c, "id", "Booking link");
  await requireOwnerOrAdmin(c, "booking_links", id);
  const patch = parse(bookingLinkPatch, await jsonBody(c, 20_000));
  return c.json(await stub(c).updateBookingLink(id, patch));
});

workspaceExtras.delete("/booking-links/:id", async (c) => {
  requireRole(c, "member");
  const id = idParam(c, "id", "Booking link");
  await requireOwnerOrAdmin(c, "booking_links", id);
  await stub(c).deleteBookingLink(id);
  return c.body(null, 204);
});

// ------------------------------------------------------------------ Slack & Teams chat alerts

workspaceExtras.get("/chat-alerts", async (c) => {
  requireRole(c, "admin");
  return c.json({ items: await stub(c).listChatAlerts() });
});

workspaceExtras.post("/chat-alerts", async (c) => {
  requireRole(c, "admin");
  const input = parse(chatAlertInput, await jsonBody(c, 10_000));
  if (!isSafeOutboundUrl(input.url)) {
    throw new AppError("validation", "Webhook URL must be a public HTTPS address");
  }
  return c.json(await stub(c).createChatAlert(input, actor(c)), 201);
});

workspaceExtras.patch("/chat-alerts/:id", async (c) => {
  requireRole(c, "admin");
  const patch = parse(chatAlertPatch, await jsonBody(c, 10_000));
  if (patch.url && !isSafeOutboundUrl(patch.url)) {
    throw new AppError("validation", "Webhook URL must be a public HTTPS address");
  }
  return c.json(await stub(c).updateChatAlert(idParam(c, "id", "Alert"), patch));
});

workspaceExtras.delete("/chat-alerts/:id", async (c) => {
  requireRole(c, "admin");
  await stub(c).deleteChatAlert(idParam(c, "id", "Alert"));
  return c.body(null, 204);
});

workspaceExtras.post("/chat-alerts/:id/test", async (c) => {
  requireRole(c, "admin");
  const id = idParam(c, "id", "Alert");
  const doStub = stub(c);
  const alerts = (await doStub.listChatAlerts()) as unknown as { id: string; name: string; provider: "slack" | "teams"; url: string }[];
  const alert = alerts.find((a) => a.id === id);
  if (!alert) throw new AppError("not_found", "Alert not found");
  const m = c.get("membership");
  const status = await postChatAlert(alert.provider, alert.url, {
    title: `Test alert from ${m.workspace_name}`,
    summary: `Your ${alert.provider === "slack" ? "Slack" : "Microsoft Teams"} webhook "${alert.name}" is connected to Clearline.`,
    fields: [
      { label: "Workspace", value: m.workspace_name },
      { label: "Triggered by", value: c.get("user").name ?? c.get("user").email },
    ],
    url: `${c.env.APP_URL}/w/${m.workspace_id}/settings`,
  });
  await doStub.recordChatAlertResult(id, status);
  return c.json({ ok: status >= 200 && status < 300, status });
});

// ------------------------------------------------------------------ onboarding checklist

workspaceExtras.get("/onboarding-status", async (c) => {
  return c.json(await stub(c).onboardingStatus());
});

workspaceExtras.post("/onboarding-status/dismiss", async (c) => {
  requireRole(c, "member");
  return c.json(await stub(c).dismissOnboarding());
});

// ------------------------------------------------------------------ automated lead routing

workspaceExtras.get("/lead-routing", async (c) => {
  return c.json({ items: await stub(c).listRoutingRules() });
});

workspaceExtras.post("/lead-routing", async (c) => {
  requireRole(c, "admin");
  const input = parse(leadRoutingRuleInput, await jsonBody(c, 20_000));
  return c.json(await stub(c).createRoutingRule(input, actor(c)), 201);
});

workspaceExtras.patch("/lead-routing/:id", async (c) => {
  requireRole(c, "admin");
  const input = parse(leadRoutingRulePatch, await jsonBody(c, 20_000));
  return c.json(await stub(c).updateRoutingRule(idParam(c, "id", "Routing rule"), input));
});

workspaceExtras.delete("/lead-routing/:id", async (c) => {
  requireRole(c, "admin");
  await stub(c).deleteRoutingRule(idParam(c, "id", "Routing rule"));
  return c.body(null, 204);
});

// ------------------------------------------------------------------ stage checklists & call playbooks

workspaceExtras.get("/stage-playbooks", async (c) => {
  return c.json({ items: await stub(c).listStagePlaybooks() });
});

workspaceExtras.put("/stages/:id/playbook", async (c) => {
  requireRole(c, "admin");
  const input = parse(stagePlaybookInput, await jsonBody(c, 50_000));
  return c.json(await stub(c).upsertStagePlaybook(idParam(c, "id", "Stage"), input, actor(c)));
});

workspaceExtras.get("/deals/:id/playbook", async (c) => {
  return c.json(await stub(c).getDealPlaybook(idParam(c, "id", "Deal"), viewer(c)));
});

workspaceExtras.post("/deals/:id/playbook/toggle", async (c) => {
  requireRole(c, "member");
  const input = parse(dealChecklistToggleInput, await jsonBody(c, 5_000));
  return c.json(await stub(c).toggleDealChecklistItem(idParam(c, "id", "Deal"), input.stage_id, input.item_id, input.checked, actor(c), viewer(c)));
});

// ------------------------------------------------------------------ team leaderboard & rep performance

workspaceExtras.get("/leaderboard", async (c) => {
  const days = Number(c.req.query("days") ?? 30);
  const currency = c.req.query("currency") || undefined;
  const pipelineId = c.req.query("pipeline_id") || undefined;
  if (pipelineId && !ID.test(pipelineId)) throw new AppError("validation", "Invalid pipeline_id");
  const wid = c.get("membership").workspace_id;
  const [board, membersRes] = await Promise.all([
    stub(c).teamLeaderboard({ days: Number.isFinite(days) ? days : 30, currency, pipeline_id: pipelineId }) as unknown as Promise<{
      currency: string;
      days: number;
      stats: Record<string, Record<string, unknown>>;
    }>,
    c.env.DB.prepare(
      `SELECT u.id, u.email, u.name, m.role
       FROM memberships m JOIN users u ON u.id = m.user_id
       WHERE m.workspace_id = ?
       ORDER BY m.created_at ASC`,
    )
      .bind(wid)
      .all<{ id: string; email: string; name: string | null; role: string }>(),
  ]);

  const rows: Record<string, unknown>[] = membersRes.results.map((m) => {
    const s = board.stats[m.id] ?? {
      owner_id: m.id,
      won_count: 0,
      won_minor: 0,
      lost_count: 0,
      win_rate: null,
      open_count: 0,
      open_minor: 0,
      weighted_open_minor: 0,
      avg_cycle_days: null,
      activities_count: 0,
      tasks_completed: 0,
      target_minor: null,
      attainment_pct: null,
    };
    return {
      user_id: m.id,
      name: m.name ?? m.email,
      email: m.email,
      role: m.role,
      ...s,
    };
  });
  rows.sort((a, b) => Number(b.won_minor ?? 0) - Number(a.won_minor ?? 0) || Number(b.weighted_open_minor ?? 0) - Number(a.weighted_open_minor ?? 0));
  // Owner-only workspaces: members see their own numbers, not everyone's pipeline.
  const v = viewerOf(c);
  if (!v.isAdmin && (await stub(c).visibilityMode()).visibility_mode === "owner_only") {
    return c.json({ currency: board.currency, days: board.days, reps: rows.filter((r) => r.user_id === v.userId) });
  }
  return c.json({ currency: board.currency, days: board.days, reps: rows });
});

// ------------------------------------------------------------------ scheduled report emails

workspaceExtras.get("/report-schedules", async (c) => {
  return c.json({ items: await stub(c).listReportSchedules(viewer(c)) });
});

workspaceExtras.post("/report-schedules", async (c) => {
  requireRole(c, "member");
  const input = parse(reportScheduleInput, await jsonBody(c, 20_000));
  await requireMemberRecipients(c, input.recipients);
  return c.json(await stub(c).createReportSchedule(input, actor(c)), 201);
});

workspaceExtras.patch("/report-schedules/:id", async (c) => {
  requireRole(c, "member");
  const id = idParam(c, "id", "Report schedule");
  await requireOwnerOrAdmin(c, "report_schedules", id);
  const input = parse(reportSchedulePatch, await jsonBody(c, 20_000));
  if (input.recipients) await requireMemberRecipients(c, input.recipients);
  return c.json(await stub(c).updateReportSchedule(id, input));
});

workspaceExtras.delete("/report-schedules/:id", async (c) => {
  requireRole(c, "member");
  const id = idParam(c, "id", "Report schedule");
  await requireOwnerOrAdmin(c, "report_schedules", id);
  await stub(c).deleteReportSchedule(id);
  return c.body(null, 204);
});

workspaceExtras.post("/report-schedules/:id/send-now", async (c) => {
  requireRole(c, "member");
  requireEmailsOn(c.env); // before any allowance is used or the report is run
  const id = idParam(c, "id", "Report schedule");
  await requireOwnerOrAdmin(c, "report_schedules", id);
  const m = c.get("membership");
  const all = (await stub(c).listReportSchedules()) as unknown as ReportScheduleRow[];
  const sched = all.find((s) => s.id === id);
  if (!sched) throw new AppError("not_found", "Report schedule not found");
  await requireEmailBudget(c, sched.recipients.length);
  const sent = await deliverReportSchedule(c.env, m.workspace_id, m.workspace_name, sched);
  return c.json({ ok: true, sent });
});

// ------------------------------------------------------------------ owner-only visibility settings

workspaceExtras.get("/visibility-settings", async (c) => {
  return c.json(await stub(c).visibilityMode());
});

workspaceExtras.put("/visibility-settings", async (c) => {
  requireRole(c, "admin");
  const input = parse(visibilitySettingsInput, await jsonBody(c, 2_000));
  return c.json(await stub(c).setVisibilityMode(input.visibility_mode, actor(c)));
});

// ------------------------------------------------------------------ helpers

/** A rep's booking link goes out under their name, and a report schedule mails their choice of people: owner or admin only. */
async function requireOwnerOrAdmin(c: Ctx, kind: "booking_links" | "report_schedules", id: string) {
  const owner = await stub(c).ownerOf(kind, id);
  if (owner === null) throw new AppError("not_found", kind === "booking_links" ? "Booking link not found" : "Report schedule not found");
  if (owner !== c.get("user").id && !hasRole(c.get("membership").role, "admin")) {
    throw new AppError("forbidden", "Only its owner or an admin can change this");
  }
}

/**
 * Scheduled reports go to people in the workspace only. Mailing workspace data
 * to any address would make them a spam relay and a way to send data outside.
 */
async function requireMemberRecipients(c: Ctx, recipients: string[]) {
  const emails = await memberEmails(c.env, c.get("membership").workspace_id);
  const outside = recipients.filter((r) => !emails.has(r.trim().toLowerCase()));
  if (outside.length) throw new AppError("validation", `Reports can only be sent to members of this workspace. Not a member: ${outside.slice(0, 3).join(", ")}`);
}

function csvCell(value: unknown): string {
  const raw = value == null ? "" : String(value);
  const safe = neutralizeFormula(raw);
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

function sanitizeFilename(raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? "";
  const cleaned = base.replace(/[\u0000-\u001f\u007f"<>|:*?]/g, "_").trim().slice(0, 180);
  return cleaned || "attachment";
}

function sanitizeContentType(raw: string): string {
  const clean = (raw || "").split(";")[0].trim().toLowerCase();
  if (!clean || !/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(clean)) return "application/octet-stream";
  // Never serve active HTML/SVG/JS directly even though Content-Disposition is attachment.
  if (clean.includes("html") || clean.includes("svg") || clean.includes("javascript") || clean.includes("xml")) {
    return "application/octet-stream";
  }
  return clean;
}

/**
 * Inspect leading magic bytes so disguised HTML/SVG/script/executable payloads
 * cannot masquerade as benign images or PDFs.
 */
function verifyUploadContentType(claimed: string, head: Uint8Array): string {
  const clean = sanitizeContentType(claimed);
  // Detect PE/ELF/Mach-O executables or scripts disguised as safe files.
  if (head.length >= 2 && head[0] === 0x4d && head[1] === 0x5a) return "application/octet-stream"; // MZ (Windows PE)
  if (head.length >= 4 && head[0] === 0x7f && head[1] === 0x45 && head[2] === 0x4c && head[3] === 0x46) return "application/octet-stream"; // ELF
  const textHead = new TextDecoder("utf-8").decode(head).trimStart().toLowerCase();
  if (
    textHead.startsWith("<!doctype html") ||
    textHead.startsWith("<html") ||
    textHead.startsWith("<svg") ||
    textHead.startsWith("<script") ||
    textHead.startsWith("<?xml") ||
    textHead.startsWith("<?php")
  ) {
    if (clean.startsWith("image/") || clean === "application/pdf") {
      throw new AppError("validation", "File content does not match its declared file type.");
    }
    return "application/octet-stream";
  }
  // Verify PDF magic header when claiming application/pdf.
  if (clean === "application/pdf" && !(head.length >= 4 && head[0] === 0x25 && head[1] === 0x50 && head[2] === 0x44 && head[3] === 0x46)) {
    return "application/octet-stream";
  }
  return clean;
}
