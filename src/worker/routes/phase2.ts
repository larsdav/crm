import { reportSpec } from "../../shared/reports";
import { replyAddress, requireEmailsOn, sendToContact } from "../lib/mail";
import { productInput, quoteInput, quotePatch } from "../../shared/quotes";
import { Hono } from "hono";
import { z } from "zod";
import {
  activityPatchInput,
  apiKeyInput,
  automationInput,
  companyInput,
  dealInput,
  mergeInput,
  noteInput,
  objectDefInput,
  objectDefPatch,
  personInput,
  recordInput,
  sendEmailInput,
  taskInput,
  WEBHOOK_EVENTS,
  webhookInput,
} from "../../shared/schema";
import { emailSettingsInput } from "../../shared/extras";
import { type AppEnv, type Ctx, jsonBody, parse, requireRole, workspaceStub, viewerOf, requirePermission } from "../lib/context";
import { prepareTrackedEmail } from "../lib/email-tracking";
import { AppError } from "../lib/errors";
import { isSafeOutboundUrl } from "../lib/net";
import { takeUserDaily } from "../lib/usage";
import { randomToken, sha256, ulid } from "../lib/util";

/** Tenant-scoped Phase 2 routes, mounted at /api/w/:wid (before the generic record routes). */
export const phase2 = new Hono<AppEnv>();

const stub = (c: Ctx) => workspaceStub(c.env, c.get("membership").workspace_id);
const actor = (c: Ctx) => ({ id: c.get("user").id });
const viewer = (c: Ctx) => {
  const r = c.get("membership").role;
  return { userId: c.get("user").id, isAdmin: r === "owner" || r === "admin" };
};
const MAX_EMAIL_ATTACHMENTS_BYTES = 10 * 1024 * 1024;
const ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const idParam = (c: Ctx, name = "id") => {
  const v = c.req.param(name) ?? "";
  if (!ID.test(v)) throw new AppError("not_found", "Not found");
  return v;
};
/** API keys can't manage API keys, webhooks or automations: those need a signed-in admin. */
const requireHumanAdmin = (c: Ctx) => {
  if (c.get("apiKey")) throw new AppError("forbidden", "API keys can't change workspace settings");
  requireRole(c, "admin");
};

// ------------------------------------------------------------- API keys
phase2.get("/api-keys", async (c) => {
  requireHumanAdmin(c);
  const { results } = await c.env.DB.prepare(
    `SELECT id, name, prefix, role, created_by, created_at, last_used_at FROM api_keys
     WHERE workspace_id = ? AND revoked_at IS NULL ORDER BY created_at`,
  )
    .bind(c.get("membership").workspace_id)
    .all();
  return c.json({ items: results });
});

phase2.post("/api-keys", async (c) => {
  requireHumanAdmin(c);
  const { name, role } = parse(apiKeyInput, await jsonBody(c, 10_000));
  const wid = c.get("membership").workspace_id;
  const count = await c.env.DB.prepare(`SELECT count(*) AS n FROM api_keys WHERE workspace_id = ? AND revoked_at IS NULL`).bind(wid).first<number>("n");
  if ((count ?? 0) >= 25) throw new AppError("forbidden", "API key limit reached (25)");
  const key = `crm_${randomToken(32)}`;
  const id = ulid();
  await c.env.DB.prepare(
    `INSERT INTO api_keys (id, workspace_id, name, prefix, key_hash, role, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(id, wid, name, key.slice(0, 10), await sha256(key), role, c.get("user").id, Date.now())
    .run();
  await stub(c).logSecurityEvent("api_key_created", "api_keys", id, c.get("user").id, { name, role });
  // The only time the full key is ever returned.
  return c.json({ id, name, role, key }, 201);
});

phase2.delete("/api-keys/:id", async (c) => {
  requireHumanAdmin(c);
  const keyId = idParam(c);
  const res = await c.env.DB.prepare(`UPDATE api_keys SET revoked_at = ? WHERE id = ? AND workspace_id = ? AND revoked_at IS NULL`)
    .bind(Date.now(), keyId, c.get("membership").workspace_id)
    .run();
  if (!res.meta.changes) throw new AppError("not_found", "API key not found");
  await stub(c).logSecurityEvent("api_key_revoked", "api_keys", keyId, c.get("user").id, {});
  return c.body(null, 204);
});

// ------------------------------------------------------------- webhooks
phase2.get("/webhooks", async (c) => {
  requireHumanAdmin(c);
  return c.json({ items: await stub(c).listWebhooks(), events: WEBHOOK_EVENTS });
});
phase2.post("/webhooks", async (c) => {
  requireHumanAdmin(c);
  const input = parse(webhookInput, await jsonBody(c, 10_000));
  if (!isSafeOutboundUrl(input.url)) throw new AppError("validation", "Use a public https:// URL with a hostname (no IP addresses or internal hosts)");
  return c.json(await stub(c).createWebhook(input, actor(c)), 201);
});
phase2.patch("/webhooks/:id", async (c) => {
  requireHumanAdmin(c);
  const { enabled } = parse(z.object({ enabled: z.boolean() }), await jsonBody(c, 1000));
  await stub(c).setWebhookEnabled(idParam(c), enabled);
  return c.json({ ok: true });
});
phase2.delete("/webhooks/:id", async (c) => {
  requireHumanAdmin(c);
  await stub(c).deleteWebhook(idParam(c), actor(c));
  return c.body(null, 204);
});
phase2.post("/webhooks/:id/test", async (c) => {
  requireHumanAdmin(c);
  await stub(c).pingWebhook(idParam(c));
  return c.json({ ok: true }, 202);
});

// ------------------------------------------------------------- automations
phase2.get("/automations", async (c) => {
  requireRole(c, "member");
  return c.json({ items: await stub(c).listAutomations() });
});
phase2.post("/automations", async (c) => {
  requireHumanAdmin(c);
  return c.json(await stub(c).saveAutomation(parse(automationInput, await jsonBody(c, 50_000)), actor(c)), 201);
});
phase2.put("/automations/:id", async (c) => {
  requireHumanAdmin(c);
  return c.json(await stub(c).saveAutomation(parse(automationInput, await jsonBody(c, 50_000)), actor(c), idParam(c)));
});
phase2.delete("/automations/:id", async (c) => {
  requireHumanAdmin(c);
  await stub(c).deleteAutomation(idParam(c));
  return c.body(null, 204);
});

// ------------------------------------------------------------- duplicates
phase2.get("/duplicates/:type", async (c) => {
  requireRole(c, "member");
  const type = c.req.param("type");
  if (type !== "people" && type !== "companies") throw new AppError("not_found", "Not found");
  return c.json({ groups: await stub(c).findDuplicates(type, undefined, viewerOf(c)) });
});
phase2.post("/:type{people|companies}/:id/merge", async (c) => {
  requireRole(c, "member");
  // Merging deletes the duplicate.
  await requirePermission(c, "delete");
  const type = c.req.param("type") as "people" | "companies";
  const { duplicate_id } = parse(mergeInput, await jsonBody(c, 1000));
  return c.json(await stub(c).merge(type, idParam(c), duplicate_id, actor(c), viewer(c)));
});

// ------------------------------------------------------------- email settings
phase2.get("/email-settings", async (c) => c.json(await stub(c).emailSettings()));
phase2.put("/email-settings", async (c) => {
  requireRole(c, "admin");
  const input = parse(emailSettingsInput, await jsonBody(c, 1000));
  return c.json(await stub(c).saveEmailSettings(input));
});

// ------------------------------------------------------------- send email
phase2.post("/emails", async (c) => {
  requireEmailsOn(c.env);
  requireRole(c, "member");
  await requirePermission(c, "send_email");
  if (c.get("apiKey")) throw new AppError("forbidden", "Email can only be sent by a signed-in user");
  const input = parse(sendEmailInput, await jsonBody(c, 100_000));
  const user = c.get("user");
  const v = viewer(c);
  const rl = await c.env.RL_EMAIL.limit({ key: `user:${user.id}` });
  if (!rl.success) throw new AppError("rate_limited", "You're sending a lot of email. Wait a minute and try again.");
  const doStub = stub(c);
  const person = (await doStub.get("people", input.person_id, v)) as { email?: string | null; first_name?: string };
  if (!person.email) throw new AppError("validation", "This person has no email address");
  if (input.deal_id) await doStub.get("deals", input.deal_id, v);

  // Resolve any attached CRM files (enforcing visibility and 10 MB combined limit).
  const emailAttachments: { disposition: "attachment"; filename: string; type: string; content: ArrayBuffer }[] = [];
  const attachedNames: string[] = [];
  if (input.attachment_ids?.length) {
    const seenIds = [...new Set(input.attachment_ids)];
    let totalBytes = 0;
    for (const aid of seenIds) {
      const att = await doStub.getAttachment(aid, v);
      if (!att) throw new AppError("not_found", "Attachment not found");
      totalBytes += Number(att.size_bytes ?? 0);
      if (totalBytes > MAX_EMAIL_ATTACHMENTS_BYTES) {
        throw new AppError("validation", "Email attachments cannot exceed 10 MB total");
      }
      const obj = await c.env.FILES.get(att.r2_key);
      if (!obj) throw new AppError("not_found", `Attachment "${att.filename}" could not be loaded`);
      emailAttachments.push({
        disposition: "attachment",
        filename: att.filename.replace(/["\\\r\n]/g, "_"),
        type: att.content_type || "application/octet-stream",
        content: await obj.arrayBuffer(),
      });
      attachedNames.push(att.filename);
    }
  }

  // Daily caps on top of the per-minute limit: mail goes out under our domain,
  // so one account must not be able to use the CRM as a bulk sender.
  if (!(await takeUserDaily(c.env.DB, user.id, "email"))) throw new AppError("rate_limited", "You've reached today's limit for emails sent from the CRM. It resets at midnight UTC.");
  if (!(await doStub.reserveDaily("email"))) throw new AppError("rate_limited", "This workspace has reached today's limit for emails sent from the CRM. It resets at midnight UTC.");

  const m = c.get("membership");
  const fromAddress = `${m.inbound_alias}@${c.env.INBOUND_DOMAIN}`;
  const fromName = user.name ?? user.email;
  const emailCfg = await doStub.emailSettings();
  const track = emailCfg.track_opens || emailCfg.track_clicks;
  const prepared = track
    ? prepareTrackedEmail(c.env.APP_URL, m.workspace_id, input.body, {
        trackOpens: emailCfg.track_opens,
        trackClicks: emailCfg.track_clicks,
      })
    : null;

  // Replies go to the rep's own inbox, or (with reply capture on) through the CRM, which logs them and passes them on.
  const replyTo = await replyAddress(c.env, m.workspace_id, m.inbound_alias, input.person_id, user);
  const sent = await sendToContact(c.env, m.workspace_id, {
    from: { email: fromAddress, name: fromName },
    replyTo,
    to: person.email,
    subject: input.subject,
    text: input.body,
    ...(prepared ? { html: prepared.html } : {}),
    ...(emailAttachments.length ? { attachments: emailAttachments } : {}),
  });
  const messageId = (sent as { messageId?: string } | undefined)?.messageId?.replace(/^<|>$/g, "") ?? null;
  const activity = (await doStub.logOutboundEmail(
    {
      person_id: input.person_id,
      deal_id: input.deal_id ?? null,
      subject: input.subject,
      body: input.body,
      message_id: messageId,
      from: { email: fromAddress, name: fromName },
      to: person.email,
      reply_to: typeof replyTo === "string" ? replyTo : replyTo.email,
      ...(attachedNames.length ? { attachments: attachedNames } : {}),
    },
    actor(c),
  )) as unknown as Record<string, unknown>;
  if (prepared && typeof activity.id === "string") {
    await doStub.createEmailTracking({
      open_token: prepared.openToken,
      activity_id: activity.id,
      person_id: input.person_id,
      sender_id: user.id,
      subject: input.subject,
      links: prepared.links.map((l) => ({ token: l.token, target_url: l.targetUrl })),
    });
    return c.json({ ...activity, tracking_token: prepared.openToken, tracking_links: prepared.links }, 201);
  }
  return c.json(activity, 201);
});

// ------------------------------------------------------------- OpenAPI (public)
export function openApiDocument(appUrl: string) {
  const schema = (s: z.ZodType) => z.toJSONSchema(s, { io: "input", unrepresentable: "any" });
  const record = (name: string, input: z.ZodObject) => ({
    [`/w/{workspace_id}/${name}`]: {
      get: {
        summary: `List ${name}`,
        parameters: [
          { name: "cursor", in: "query" },
          { name: "limit", in: "query" },
          { name: "q", in: "query" },
          { name: "sort", in: "query" },
          { name: "owner_id", in: "query", description: "User ID or 'unassigned'" },
          { name: "stale_days", in: "query", description: "Records with no activity for N+ days" },
        ],
        responses: { 200: { description: "A page of records: { items, next_cursor }" } },
      },
      post: { summary: `Create`, requestBody: { content: { "application/json": { schema: schema(input) } } }, responses: { 201: { description: "Created" }, 409: { description: "Duplicate" }, 422: { description: "Validation error" } } },
    },
    [`/w/{workspace_id}/${name}/{id}`]: {
      get: { summary: "Get one, with related records", responses: { 200: { description: "Record" }, 404: { description: "Not found" } } },
      patch: {
        summary: "Update fields. Send If-Match: \"<version>\" to avoid overwriting someone else's change.",
        requestBody: { content: { "application/json": { schema: schema(input.partial()) } } },
        responses: { 200: { description: "Updated" }, 409: { description: "Version conflict" } },
      },
      delete: { summary: "Soft-delete (restorable)", responses: { 204: { description: "Deleted" } } },
    },
  });
  return {
    openapi: "3.1.0",
    info: { title: "CRM API", version: "1.0.0", description: "Authenticate with `Authorization: Bearer crm_...` (create keys in Settings → API keys). Errors use RFC 9457 problem+json." },
    servers: [{ url: `${appUrl}/api` }],
    components: { securitySchemes: { bearer: { type: "http", scheme: "bearer" } } },
    security: [{ bearer: [] }],
    paths: {
      ...record("people", personInput),
      ...record("companies", companyInput),
      ...record("deals", dealInput),
      ...record("tasks", taskInput),
      ...record("records", recordInput),
      "/w/{workspace_id}/objects": {
        get: { summary: "Custom object types (Projects, Contracts…). Their records live under /records?object_id=…", responses: { 200: { description: "{ items }" } } },
        post: { summary: "Define a custom object (admin)", requestBody: { content: { "application/json": { schema: schema(objectDefInput) } } }, responses: { 201: { description: "Created" } } },
      },
      "/w/{workspace_id}/objects/{id}": {
        patch: { summary: "Rename or change links (admin)", requestBody: { content: { "application/json": { schema: schema(objectDefPatch) } } }, responses: { 200: { description: "Updated" } } },
        delete: { summary: "Remove the object type; its records are soft-deleted (admin)", responses: { 200: { description: "{ records }" } } },
      },
      "/w/{workspace_id}/notes": { post: { summary: "Log a note, call or meeting on a record (supports optional backdated occurred_at)", requestBody: { content: { "application/json": { schema: schema(noteInput) } } }, responses: { 201: { description: "Activity" } } } },
      "/w/{workspace_id}/activities/{id}": {
        get: { summary: "One activity in full, with its linked records (the timeline cuts emails over 5,000 characters short and sets body_truncated)", responses: { 200: { description: "Activity with links" } } },
        patch: { summary: "Edit a note/call/meeting body or pin/unpin an activity", requestBody: { content: { "application/json": { schema: schema(activityPatchInput) } } }, responses: { 200: { description: "Updated activity" } } },
        delete: { summary: "Delete a non-system activity", responses: { 204: { description: "Deleted" } } },
      },
      "/w/{workspace_id}/emails": {
        post: { summary: "Send and log an outbound email to a person (browser session only, optional CRM attachment_ids)", requestBody: { content: { "application/json": { schema: schema(sendEmailInput) } } }, responses: { 201: { description: "Logged email activity" } } },
      },
      "/w/{workspace_id}/trash": {
        get: { summary: "List soft-deleted records (auto-purged after 30 days)", responses: { 200: { description: "{ items }" } } },
        delete: { summary: "Permanently empty Trash (admin)", responses: { 200: { description: "{ ok, deleted }" } } },
      },
      "/w/{workspace_id}/trash/{type}/{id}": {
        delete: { summary: "Permanently delete one trashed record (admin)", responses: { 204: { description: "Permanently deleted" } } },
      },
      "/w/{workspace_id}/reports/catalog": { get: { summary: "Objects and fields reports can use", responses: { 200: { description: "{ catalog, currencies }" } } } },
      "/w/{workspace_id}/reports/run": {
        post: { summary: "Run a report spec", requestBody: { content: { "application/json": { schema: schema(z.object({ spec: reportSpec })) } } }, responses: { 200: { description: "{ rows, total, value_type, currency }" }, 422: { description: "Field not in the catalog" } } },
      },
      "/w/{workspace_id}/reports/ask": {
        post: { summary: "Plain-English question to a validated spec and its result (needs AI)", requestBody: { content: { "application/json": { schema: schema(z.object({ question: z.string() })) } } }, responses: { 200: { description: "{ spec, result }" } } },
      },
      "/w/{workspace_id}/reports": { get: { summary: "Saved reports", responses: { 200: { description: "{ items }" } } }, post: { summary: "Save a report", responses: { 201: { description: "Saved" } } } },
      "/w/{workspace_id}/products": {
        get: { summary: "Price book (add ?all=1 for archived)", responses: { 200: { description: "{ items }" } } },
        post: { summary: "Add a product (admin)", requestBody: { content: { "application/json": { schema: schema(productInput) } } }, responses: { 201: { description: "Created" } } },
      },
      "/w/{workspace_id}/quotes": {
        get: { summary: "Quotes, optionally for one deal", parameters: [{ name: "deal_id", in: "query" }], responses: { 200: { description: "{ items }" } } },
        post: { summary: "Create a draft quote. Money in minor units; quantity in thousandths; percentages in basis points.", requestBody: { content: { "application/json": { schema: schema(quoteInput) } } }, responses: { 201: { description: "Quote with lines and totals" } } },
      },
      "/w/{workspace_id}/quotes/{id}": {
        get: { summary: "Quote with lines and totals", responses: { 200: { description: "Quote" } } },
        patch: { summary: "Edit a draft (If-Match: \"<version>\")", requestBody: { content: { "application/json": { schema: schema(quotePatch) } } }, responses: { 200: { description: "Quote" }, 409: { description: "Sent quotes are locked" } } },
        delete: { summary: "Delete a draft", responses: { 204: { description: "Deleted" } } },
      },
      "/w/{workspace_id}/quotes/{id}/status": { post: { summary: "Mark sent, accepted (sets the deal amount) or declined", responses: { 200: { description: "Quote" } } } },
      "/w/{workspace_id}/quotes/{id}/pdf": { get: { summary: "The quote as a PDF", responses: { 200: { description: "application/pdf" } } } },
      "/w/{workspace_id}/directory/search": {
        get: {
          summary: "Search the open-data business directory (companies only)",
          parameters: ["q", "state", "city", "category", "website", "phone", "unverified", "page"].map((name) => ({ name, in: "query" })),
          responses: { 200: { description: "{ items (with company_id when already in the CRM), page, has_more }" } },
        },
      },
      "/w/{workspace_id}/directory/add": {
        post: { summary: "Add listings as companies (deduped)", requestBody: { content: { "application/json": { schema: schema(z.object({ ids: z.array(z.string()).max(100) })) } } }, responses: { 200: { description: "{ added, linked, items }" } } },
      },
      "/w/{workspace_id}/companies/{id}/public-records/search": {
        get: {
          summary: "Find a company in public records: SEC EDGAR, IRS nonprofit records (ProPublica) and SAM.gov (when configured). Defaults to the company's name and state.",
          parameters: [{ name: "q", in: "query" }, { name: "state", in: "query" }],
          responses: { 200: { description: "{ query, sources: { sec, nonprofit, sam } }, each { items } or { error } or { disabled }" } },
        },
      },
      "/w/{workspace_id}/companies/{id}/public-records": {
        post: {
          summary: "Link a public record to the company; empty fields become suggestions",
          requestBody: { content: { "application/json": { schema: schema(z.object({ source: z.enum(["sec", "nonprofit", "sam"]), id: z.string().max(20) })) } } },
          responses: { 200: { description: "{ suggestions, company }" } },
        },
      },
      "/w/{workspace_id}/companies/{id}/public-records/{source}": { delete: { summary: "Unlink a public record", responses: { 200: { description: "{ ok }" } } } },
      "/w/{workspace_id}/audit": {
        get: {
          summary: "Audit log (admins). Newest first, 100 per page; follow next_before. format=csv downloads up to 10,000 matching rows",
          parameters: [
            { name: "before", in: "query", description: "next_before from the previous page" },
            { name: "security", in: "query", description: "1 = only security and admin events (access, keys, exports, privacy, SSO, webhooks, automations)" },
            { name: "actor_id", in: "query" },
            { name: "object_type", in: "query" },
            { name: "from", in: "query", description: "Unix ms, inclusive" },
            { name: "to", in: "query", description: "Unix ms, exclusive" },
            { name: "format", in: "query", schema: { enum: ["json", "csv"] } },
          ],
          responses: { 200: { description: "{ items, next_before } or text/csv" } },
        },
      },
      "/w/{workspace_id}/member-permissions": {
        get: { summary: "What members may do: export, delete, bulk_edit, send_email, manage_automations (admins and owners always may)", responses: { 200: { description: "{ export, delete, ... }" } } },
        put: { summary: "Turn member powers on or off (admins); send only the ones to change", responses: { 200: { description: "The full set" } } },
      },
      "/w/{workspace_id}/sso": {
        get: { summary: "SAML single sign-on settings (admins), with the entity ID, ACS URL and DNS record to add", responses: { 200: { description: "{ connection }" } } },
        put: { summary: "Set up or change SSO (signed-in admins only, not API keys): domain, idp_entity_id, idp_sso_url, idp_cert, auto_join_role", responses: { 200: { description: "{ connection }" } } },
        patch: { summary: "Require SSO for the domain ({ enforce }); needs a verified domain and one successful SSO sign-in", responses: { 200: { description: "{ connection }" } } },
        delete: { summary: "Turn SSO off", responses: { 204: { description: "Removed" } } },
      },
      "/w/{workspace_id}/sso/verify": { post: { summary: "Check the DNS TXT record that proves the domain", responses: { 200: { description: "{ connection }" } } } },
      "/w/{workspace_id}/search": { get: { summary: "Full-text search", parameters: [{ name: "q", in: "query", required: true }], responses: { 200: { description: "Hits" } } } },
      "/w/{workspace_id}/pipelines": { get: { summary: "Pipelines and stages", responses: { 200: { description: "Pipelines" } } } },
      "/w/{workspace_id}/{type}/{id}/timeline": {
        get: {
          summary: "Activity timeline for a person, company, deal or custom record",
          parameters: [
            { name: "cursor", in: "query" },
            { name: "type", in: "query", description: "Filter by type: note, email, call, meeting, calls_meetings, or system" },
          ],
          responses: { 200: { description: "{ items, pinned_items, next_cursor }" } },
        },
      },
    },
    "x-webhooks": {
      description:
        "Deliveries are POSTed as JSON with headers X-CRM-Event, X-CRM-Delivery (unique, use it to dedupe) and X-CRM-Signature: t=<unix>,v1=<hex HMAC-SHA256 of `${t}.${body}` with your whsec_ secret>. Failed deliveries are retried with exponential backoff for about an hour, 8 attempts in total.",
      events: WEBHOOK_EVENTS,
    },
  };
}
