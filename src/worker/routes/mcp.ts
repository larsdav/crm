/**
 * MCP server (Model Context Protocol, Streamable HTTP transport, stateless).
 * Lets Claude and other agents search and update the CRM with an API key:
 *
 *   URL:    https://<app>/api/w/<workspace_id>/mcp
 *   Header: Authorization: Bearer crm_...
 *
 * Read-only keys get read-only tools. Every write goes through the same
 * validation, permissions and audit log as the web app.
 */
import { Hono } from "hono";
import { z } from "zod";
import { companyInput, dealInput, personInput } from "../../shared/schema";
import { type DealLike, dealSignals } from "../../shared/health";
import { type AppEnv, type Ctx, jsonBody, workspaceStub, viewerOf } from "../lib/context";
import { reportSpec } from "../../shared/reports";
import { AppError, fromUnknown } from "../lib/errors";
import { hybridSearch } from "../lib/search";
import { fetchPublicRecord, searchPublicRecords } from "../records";
import { addInput, addToCrm, searchDirectory, searchQuery } from "./directory";
import { formatQty } from "../../shared/quotes";

export const mcp = new Hono<AppEnv>();

const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
const id = z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/, "Invalid id");

interface ToolDef<S extends z.ZodObject> {
  description: string;
  input: S;
  write?: boolean;
  run: (c: Ctx, args: z.infer<S>) => Promise<unknown>;
}

interface RegisteredTool {
  description: string;
  input: z.ZodObject;
  write?: boolean;
  run: (c: Ctx, args: unknown) => Promise<unknown>;
}

function defineTool<S extends z.ZodObject>(def: ToolDef<S>): RegisteredTool {
  return {
    description: def.description,
    input: def.input,
    write: def.write,
    run: (c, args) => def.run(c, args as z.infer<S>),
  };
}

interface ProductRow {
  id: string;
  name: string;
  sku: string | null;
  unit_price_minor: number;
  currency: string;
  description: string | null;
}

interface QuoteSummaryRow {
  id: string;
  number: number;
  title: string | null;
  deal_name: string | null;
  status: string;
  total_minor: number;
  currency: string;
}

interface QuoteLineRow {
  name: string;
  quantity_milli: number;
  unit_price_minor: number;
  discount_bp: number;
  total_minor: number;
}

interface QuoteDetailRow extends QuoteSummaryRow {
  deal_id: string;
  valid_until: string | null;
  lines: QuoteLineRow[];
  subtotal_minor: number;
  discount_minor: number;
  tax_minor: number;
}

interface DashboardSummary {
  currency: string;
  by_stage: { name: string; count: number; amount: number; weighted: number }[];
  forecast: { month: string; amount: number; weighted: number }[];
  win_rate: unknown;
  open_deals: ({ id: string; name: string; stage_name: string } & DealLike)[];
}

const stub = (c: Ctx) => workspaceStub(c.env, c.get("membership").workspace_id);
const actor = (c: Ctx) => ({ id: c.get("user").id });
const viewer = (c: Ctx) => {
  const r = c.get("membership").role;
  return { userId: c.get("user").id, isAdmin: r === "owner" || r === "admin" };
};
/** Drop nulls and internal bookkeeping so agents get compact records. */
const slim = (r: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(r).filter(([k, v]) => {
      if (v === null || ["version", "created_by", "deleted_at"].includes(k)) return false;
      if (k === "custom") return typeof v === "object" && Object.keys(v as object).length > 0;
      return true;
    }),
  );

const TOOLS: Record<string, RegisteredTool> = {
  search_crm: defineTool({
    description: "Search people, companies, deals, tasks, notes and emails by keyword or meaning. Returns ids to use with get_record.",
    input: z.object({ query: z.string().min(1).max(200) }),
    run: async (c, a) => hybridSearch(c.env, c.get("membership").workspace_id, a.query, 15, viewer(c)),
  }),
  get_record: defineTool({
    description: "Get a person, company, deal or custom-object record ('records') with related records, deal health signals and its 15 most recent timeline items.",
    input: z.object({ type: z.enum(["people", "companies", "deals", "records"]), id }),
    run: async (c, a) => {
      const v = viewer(c);
      const r = (await stub(c).get(a.type, a.id, v)) as Record<string, unknown>;
      const timeline = (await stub(c).timeline(a.type, a.id, undefined, 15, undefined, v)) as unknown as { items: Record<string, unknown>[] };
      return {
        record: slim(r),
        ...(a.type === "deals" ? { health: dealSignals(r) } : {}),
        timeline: timeline.items.map((t) => ({ type: t.type, subject: t.subject, body: String(t.body ?? "").slice(0, 600), at: new Date(Number(t.occurred_at)).toISOString() })),
      };
    },
  }),
  list_custom_objects: defineTool({
    description: "List the workspace's custom object types (e.g. Projects, Contracts) with their ids, for use with list_records.",
    input: z.object({}),
    run: async (c) => stub(c).objectDefs(),
  }),
  list_records: defineTool({
    description:
      "List people, companies, deals, tasks or custom-object records ('records', pass object_id from list_custom_objects), newest first. Optional text filter. For deals, status 'open' limits to open deals.",
    input: z.object({
      type: z.enum(["people", "companies", "deals", "tasks", "records"]),
      object_id: id.optional(),
      query: z.string().max(200).optional(),
      status: z.enum(["open", "done", "all"]).optional(),
      limit: z.number().int().min(1).max(50).default(20),
    }),
    run: async (c, a) => ((await stub(c).list(a.type, { q: a.query, status: a.status, limit: a.limit, object_id: a.object_id }, viewer(c))) as unknown as { items: Record<string, unknown>[] }).items.map(slim),
  }),
  run_report: defineTool({
    description:
      "Run a report: count, sum, average, min or max of a field over deals, people, companies, tasks, activities or custom-object records, optionally grouped (e.g. by stage, owner, or created_at per month) and filtered. Money is in minor units of the returned currency. Example: {\"object\":\"deals\",\"measure\":{\"fn\":\"sum\",\"field\":\"amount\"},\"group_by\":{\"field\":\"stage\"},\"filters\":[{\"field\":\"status\",\"op\":\"eq\",\"value\":\"open\"}]}. Call report_fields first to see the fields.",
    input: reportSpec,
    run: async (c, a) => stub(c).runReport(a, c.get("user").id, undefined, viewerOf(c)),
  }),
  report_fields: defineTool({
    description: "List the objects and fields that run_report can use, with their types and known values.",
    input: z.object({}),
    run: async (c) =>
      ((await stub(c).reportCatalog()) as unknown as { catalog: { key: string; object_id?: string; label: string; fields: { key: string; type: string; values?: string[] }[] }[] }).catalog.map((o) => ({
        object: o.key,
        object_id: o.object_id,
        label: o.label,
        fields: o.fields.map((f) => ({ key: f.key, type: f.type, values: f.values })),
      })),
  }),
  create_record: defineTool({
    description: "Create a record of a custom object (get object ids from list_custom_objects). Optionally link a company, person or deal if the object allows it.",
    input: z.object({ object_id: id, name: z.string().min(1).max(200), company_id: id.optional(), person_id: id.optional(), deal_id: id.optional() }),
    write: true,
    run: async (c, a) => slim(await stub(c).create("records", a, actor(c), viewerOf(c))),
  }),
  list_products: defineTool({
    description: "List the price book: products with unit prices (major currency units) for building quotes.",
    input: z.object({}),
    run: async (c) =>
      ((await stub(c).listProducts()) as unknown as ProductRow[]).map((p) => ({ id: p.id, name: p.name, sku: p.sku, unit_price: p.unit_price_minor / 100, currency: p.currency, description: p.description })),
  }),
  list_quotes: defineTool({
    description: "List quotes (number, status, total), optionally for one deal.",
    input: z.object({ deal_id: id.optional() }),
    run: async (c, a) =>
      ((await stub(c).listQuotes(a.deal_id, viewerOf(c))) as unknown as QuoteSummaryRow[]).map((q) => ({ id: q.id, number: `Q-${q.number}`, title: q.title, deal: q.deal_name, status: q.status, total: q.total_minor / 100, currency: q.currency })),
  }),
  get_quote: defineTool({
    description: "Get one quote with its lines and totals (major currency units).",
    input: z.object({ id }),
    run: async (c, a) => {
      const q = (await stub(c).getQuote(a.id, viewerOf(c))) as unknown as QuoteDetailRow;
      return {
        id: q.id,
        number: `Q-${q.number}`,
        status: q.status,
        deal: { id: q.deal_id, name: q.deal_name },
        currency: q.currency,
        valid_until: q.valid_until,
        lines: q.lines.map((l) => ({ name: l.name, quantity: formatQty(l.quantity_milli), unit_price: l.unit_price_minor / 100, discount_pct: l.discount_bp / 100, total: l.total_minor / 100 })),
        subtotal: q.subtotal_minor / 100,
        discount: q.discount_minor / 100,
        tax: q.tax_minor / 100,
        total: q.total_minor / 100,
      };
    },
  }),
  create_quote: defineTool({
    description:
      "Create a DRAFT quote on a deal (a person reviews and sends it). Lines use product_id from list_products or a free-text name; prices in major units (e.g. 480.00); discounts in percent.",
    input: z.object({
      deal_id: id,
      lines: z
        .array(
          z.object({
            product_id: id.optional(),
            name: z.string().min(1).max(200).optional(),
            quantity: z.number().positive().max(1e6).default(1),
            unit_price: z.number().min(0).max(1e11).optional(),
            discount_pct: z.number().min(0).max(100).default(0),
          }),
        )
        .min(1)
        .max(50),
      discount_pct: z.number().min(0).max(100).default(0),
      tax_pct: z.number().min(0).max(100).optional(),
      notes: z.string().max(5000).optional(),
    }),
    write: true,
    run: async (c, a) => {
      const products = new Map(((await stub(c).listProducts(true)) as unknown as ProductRow[]).map((p) => [p.id, p]));
      const lines = a.lines.map((l, i) => {
        const p = l.product_id ? products.get(l.product_id) : null;
        if (l.product_id && !p) throw new AppError("validation", `Line ${i + 1}: unknown product_id`);
        const name = l.name ?? p?.name;
        if (!name) throw new AppError("validation", `Line ${i + 1}: give a product_id or a name`);
        const unit = l.unit_price ?? (p ? p.unit_price_minor / 100 : undefined);
        if (unit === undefined) throw new AppError("validation", `Line ${i + 1}: give a unit_price`);
        return {
          product_id: p ? p.id : null,
          name,
          description: p?.description ?? null,
          quantity_milli: Math.round(l.quantity * 1000),
          unit_price_minor: Math.round(unit * 100),
          discount_bp: Math.round(l.discount_pct * 100),
        };
      });
      await stub(c).assertVisible("deals", a.deal_id, viewerOf(c));
      const q = (await stub(c).createQuote(
        {
          deal_id: a.deal_id,
          lines,
          discount_bp: Math.round(a.discount_pct * 100),
          ...(a.tax_pct !== undefined ? { tax_bp: Math.round(a.tax_pct * 100) } : {}),
          notes: a.notes ?? null,
        },
        actor(c),
      )) as unknown as QuoteSummaryRow;
      return { id: q.id, number: `Q-${q.number}`, status: q.status, total: q.total_minor / 100, currency: q.currency, url: `${c.env.APP_URL}/w/${c.get("membership").workspace_id}/quotes/${q.id}` };
    },
  }),
  search_directory: defineTool({
    description:
      "Search the open-data business directory (company listings, no people) by name/type/city, e.g. 'dental rochester'. Results show company_id when already in the CRM. Use add_from_directory to add them.",
    input: z.object({ query: z.string().max(120).optional(), state: z.string().regex(/^[A-Z]{2}$/).default("MN"), category: z.string().max(60).optional(), city: z.string().max(80).optional(), page: z.number().int().min(0).max(40).default(0) }),
    run: async (c, a) => {
      const q = searchQuery.parse({ q: a.query, state: a.state, category: a.category, city: a.city?.toLowerCase(), page: a.page });
      const r = await searchDirectory(c.env, c.get("membership").workspace_id, q, viewerOf(c));
      return {
        items: r.items.map((x) => ({ id: x.id, name: x.name, category: x.category_label, city: x.city, phone: x.phone, website: x.domain, in_crm: x.company_id })),
        has_more: r.has_more,
      };
    },
  }),
  add_from_directory: defineTool({
    description: "Add directory listings (ids from search_directory) to the CRM as companies. Deduplicates against existing companies.",
    input: addInput,
    write: true,
    run: async (c, a) => addToCrm(c.env, c.get("membership").workspace_id, a.ids, c.get("user").id, viewerOf(c)),
  }),
  search_public_records: defineTool({
    description:
      "Look a CRM company up in public records: SEC EDGAR (publicly traded companies), IRS nonprofit records (via ProPublica) and SAM.gov (federal contractors, when a SAM.gov key is configured). Searches by the company's name and state unless a query is given. Returns candidates; use link_public_record with the right one.",
    input: z.object({ company_id: id, query: z.string().min(2).max(120).optional() }),
    write: true,
    run: async (c, a) => {
      const v = viewerOf(c);
      await stub(c).assertVisible("companies", a.company_id, v);
      const co = await stub(c).companyIdentity(a.company_id, v);
      if (!co) throw new AppError("not_found", "Company not found");
      if (!(await stub(c).reserveDaily("records"))) throw new AppError("rate_limited", "Today's limit for public-record lookups is reached");
      const name = a.query ?? co.name;
      return { query: { name, state: co.state }, sources: await searchPublicRecords(c.env, { name, state: co.state }) };
    },
  }),
  link_public_record: defineTool({
    description: "Link a public record (a candidate from search_public_records) to a company. Stores its facts on the company and suggests values for empty fields.",
    input: z.object({ company_id: id, source: z.enum(["sec", "nonprofit", "sam"]), id: z.string().max(20) }),
    write: true,
    run: async (c, a) => {
      const v = viewerOf(c);
      await stub(c).assertVisible("companies", a.company_id, v);
      if (!(await stub(c).companyIdentity(a.company_id, v))) throw new AppError("not_found", "Company not found");
      if (!(await stub(c).reserveDaily("records"))) throw new AppError("rate_limited", "Today's limit for public-record lookups is reached");
      const record = await fetchPublicRecord(c.env, a.source, a.id);
      if (!record) throw new AppError("not_found", "That record wasn't found at the source");
      const suggestions = await stub(c).setPublicRecord(a.company_id, a.source, record as never, actor(c), v);
      return { linked: { source: a.source, id: record.id, name: record.name, url: record.url }, facts: record.facts, suggestions };
    },
  }),
  pipeline_overview: defineTool({
    description: "Pipeline totals by stage, 6-month weighted forecast, 90-day win rate, and open deals with health warnings.",
    input: z.object({}),
    run: async (c) => {
      const d = (await stub(c).dashboard({}, undefined, viewerOf(c))) as unknown as DashboardSummary;
      return {
        currency: d.currency,
        by_stage: d.by_stage.map((s) => ({ stage: s.name, count: s.count, amount: s.amount / 100, weighted: Math.round(s.weighted) / 100 })),
        forecast: d.forecast.map((f) => ({ month: f.month, amount: f.amount / 100, weighted: Math.round(f.weighted) / 100 })),
        win_rate: d.win_rate,
        deals_needing_attention: d.open_deals
          .map((x) => ({ id: x.id, name: x.name, stage: x.stage_name, signals: dealSignals(x).map((s) => s.label) }))
          .filter((x) => x.signals.length)
          .slice(0, 15),
      };
    },
  }),
  create_note: defineTool({
    description: "Log a note, call or meeting on a person, company, deal or custom-object record ('records').",
    input: z.object({
      target_type: z.enum(["people", "companies", "deals", "records"]),
      target_id: id,
      body: z.string().min(1).max(20000),
      kind: z.enum(["note", "call", "meeting"]).default("note"),
    }),
    write: true,
    run: async (c, a) => slim(await stub(c).addNote({ target_type: a.target_type, target_id: a.target_id, body: a.body, type: a.kind }, actor(c), viewer(c))),
  }),
  create_task: defineTool({
    description: "Create a task, optionally due on a date (YYYY-MM-DD) and linked to a person, company or deal.",
    input: z.object({
      title: z.string().min(1).max(300),
      due_date: z.iso.date().optional(),
      related_type: z.enum(["people", "companies", "deals", "records"]).optional(),
      related_id: id.optional(),
    }),
    write: true,
    run: async (c, a) =>
      slim(
        await stub(c).create(
          "tasks",
          { title: a.title, due_at: a.due_date ? Date.parse(`${a.due_date}T17:00:00Z`) : null, related_type: a.related_type ?? null, related_id: a.related_id ?? null },
          actor(c),
          viewerOf(c),
        ),
      ),
  }),
  create_person: defineTool({
    description: "Create a person. Fails if someone with the same email already exists (search first).",
    input: personInput.pick({ first_name: true, last_name: true, email: true, title: true, phone: true, company_id: true }),
    write: true,
    run: async (c, a) => slim(await stub(c).create("people", a, actor(c), viewerOf(c))),
  }),
  create_company: defineTool({
    description: "Create a company. Fails if one with the same domain already exists (search first).",
    input: companyInput.pick({ name: true, domain: true, industry: true }),
    write: true,
    run: async (c, a) => slim(await stub(c).create("companies", a, actor(c), viewerOf(c))),
  }),
  update_deal: defineTool({
    description: "Update a deal: move it to a stage by name (e.g. 'Proposal', 'Won'), or change amount (in major units, e.g. 12000.50), close date or name.",
    input: z.object({
      id,
      stage: z.string().max(80).optional(),
      amount: z.number().min(0).optional(),
      close_date: z.iso.date().optional(),
      name: dealInput.shape.name.optional(),
    }),
    write: true,
    run: async (c, a) => {
      const v = viewer(c);
      const patch: Record<string, unknown> = {};
      if (a.stage) {
        const deal = (await stub(c).get("deals", a.id, v)) as Record<string, unknown>;
        const pipelines = (await stub(c).pipelines()) as { id: string; stages: { id: string; name: string }[] }[];
        const stages = pipelines.find((p) => p.id === deal.pipeline_id)?.stages ?? [];
        const stage = stages.find((s) => s.name.toLowerCase() === a.stage!.toLowerCase());
        if (!stage) throw new AppError("validation", `Unknown stage "${a.stage}". Stages: ${stages.map((s) => s.name).join(", ")}`);
        patch.stage_id = stage.id;
      }
      if (a.amount !== undefined) patch.amount_minor = Math.round(a.amount * 100);
      if (a.close_date) patch.close_date = a.close_date;
      if (a.name) patch.name = a.name;
      if (!Object.keys(patch).length) throw new AppError("validation", "Nothing to update");
      return slim(await stub(c).update("deals", a.id, patch, actor(c), undefined, v));
    },
  }),
};

const MAX_BODY_BYTES = 200_000;
export const MAX_BATCH = 10;
/** Tools that search, look up external records, or aggregate: share the per-key search limit. */
const COSTLY = new Set([
  "search_crm",
  "run_report",
  "pipeline_overview",
  "list_records",
  "search_directory",
  "search_public_records",
  "link_public_record",
]);

type RpcRequest = { jsonrpc: "2.0"; id?: string | number | null; method: string; params?: Record<string, unknown> };

mcp.post("/", async (c) => {
  if (!c.get("apiKey")) throw new AppError("unauthorized", "Use an API key: Authorization: Bearer crm_...");
  let body: unknown;
  try {
    body = await jsonBody(c, MAX_BODY_BYTES);
  } catch (err) {
    const tooLarge = err instanceof AppError && /too large/i.test(err.detail);
    return c.json(rpcError(null, tooLarge ? -32600 : -32700, tooLarge ? "Request too large" : "Parse error"), tooLarge ? 413 : 400);
  }
  if (Array.isArray(body) && body.length === 0) return c.json(rpcError(null, -32600, "Invalid request"), 400);
  const requests = (Array.isArray(body) ? body : [body]) as RpcRequest[];
  // One HTTP request is one unit for the API rate limit, so a batch can't be a way around it.
  if (requests.length > MAX_BATCH) return c.json(rpcError(null, -32600, `Too many requests in one batch (max ${MAX_BATCH})`), 400);
  const responses = [];
  for (const r of requests) {
    const res = await handle(c, r);
    if (res) responses.push(res);
  }
  if (!responses.length) return c.body(null, 202);
  return c.json(Array.isArray(body) ? responses : responses[0]);
});

mcp.get("/", (c) => c.body(null, 405, { allow: "POST" }));
mcp.delete("/", (c) => c.body(null, 405, { allow: "POST" }));

async function handle(c: Ctx, r: RpcRequest) {
  if (!r || r.jsonrpc !== "2.0" || typeof r.method !== "string") return rpcError(r?.id ?? null, -32600, "Invalid request");
  const isNotification = r.id === undefined;
  const canWrite = c.get("apiKey")?.role === "member";
  const visible = Object.entries(TOOLS).filter(([, t]) => canWrite || !t.write);

  switch (r.method) {
    case "initialize": {
      if (isNotification) return null;
      const asked = String(r.params?.protocolVersion ?? "");
      return rpcResult(r.id, {
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "crm", title: `CRM: ${c.get("membership").workspace_name}`, version: "1.0.0" },
        instructions:
          "Tools for a sales CRM. Search before creating records to avoid duplicates. Record ids are 26-character ULIDs. Money amounts in tool output are in major units.",
      });
    }
    case "ping":
      return isNotification ? null : rpcResult(r.id, {});
    case "tools/list":
      if (isNotification) return null;
      return rpcResult(r.id, {
        tools: visible.map(([name, t]) => ({
          name,
          description: t.description,
          inputSchema: z.toJSONSchema(t.input, { io: "input", unrepresentable: "any" }),
          annotations: { readOnlyHint: !t.write },
        })),
      });
    case "tools/call": {
      const name = String(r.params?.name ?? "");
      // Own properties only: "constructor" or "__proto__" are not tools.
      const tool = Object.hasOwn(TOOLS, name) ? TOOLS[name] : undefined;
      if (!tool || (tool.write && !canWrite)) return isNotification ? null : rpcError(r.id, -32602, `Unknown tool: ${name}`);
      const parsed = tool.input.safeParse(r.params?.arguments ?? {});
      if (!parsed.success) return isNotification ? null : rpcResult(r.id, toolError(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")));
      if (COSTLY.has(name)) {
        const rl = await c.env.RL_SEARCH.limit({ key: `user:${c.get("user").id}` });
        if (!rl.success) return isNotification ? null : rpcResult(r.id, toolError("Rate limited: too many searches and reports. Wait a minute and try again."));
      }
      try {
        const out = await tool.run(c, parsed.data);
        if (isNotification) return null;
        return rpcResult(r.id, { content: [{ type: "text", text: JSON.stringify(out, null, 1) }], structuredContent: Array.isArray(out) ? { items: out } : out });
      } catch (err) {
        const known = fromUnknown(err);
        if (known) return isNotification ? null : rpcResult(r.id, toolError(known.detail));
        throw err;
      }
    }
    default:
      if (isNotification || r.id === null) return null; // notifications/initialized etc.
      return rpcError(r.id, -32601, `Method not found: ${r.method}`);
  }
}

const rpcResult = (id: RpcRequest["id"], result: unknown) => ({ jsonrpc: "2.0", id: id ?? null, result });
const rpcError = (id: RpcRequest["id"] | null, code: number, message: string) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
const toolError = (message: string) => ({ content: [{ type: "text", text: message }], isError: true });
