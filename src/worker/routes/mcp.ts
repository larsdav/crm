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
import { dealSignals } from "../../shared/health";
import { type AppEnv, type Ctx, jsonBody, workspaceStub } from "../lib/context";
import { reportSpec } from "../../shared/reports";
import { AppError, fromUnknown } from "../lib/errors";
import { hybridSearch } from "../lib/search";

export const mcp = new Hono<AppEnv>();

const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
const id = z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/, "Invalid id");

interface Tool {
  description: string;
  input: z.ZodObject;
  write?: boolean;
  run: (c: Ctx, args: any) => Promise<unknown>;
}

const stub = (c: Ctx) => workspaceStub(c.env, c.get("membership").workspace_id);
const actor = (c: Ctx) => ({ id: c.get("user").id });
/** Drop nulls and internal bookkeeping so agents get compact records. */
const slim = (r: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(r).filter(([k, v]) => {
      if (v === null || ["version", "created_by", "deleted_at"].includes(k)) return false;
      if (k === "custom") return typeof v === "object" && Object.keys(v as object).length > 0;
      return true;
    }),
  );

const TOOLS: Record<string, Tool> = {
  search_crm: {
    description: "Search people, companies, deals, tasks, notes and emails by keyword or meaning. Returns ids to use with get_record.",
    input: z.object({ query: z.string().min(1).max(200) }),
    run: async (c, a) => hybridSearch(c.env, c.get("membership").workspace_id, a.query, 15),
  },
  get_record: {
    description: "Get a person, company, deal or custom-object record ('records') with related records, deal health signals and its 15 most recent timeline items.",
    input: z.object({ type: z.enum(["people", "companies", "deals", "records"]), id }),
    run: async (c, a) => {
      const r = (await stub(c).get(a.type, a.id)) as Record<string, unknown>;
      const timeline = (await stub(c).timeline(a.type, a.id, undefined, 15)) as unknown as { items: Record<string, unknown>[] };
      return {
        record: slim(r),
        ...(a.type === "deals" ? { health: dealSignals(r) } : {}),
        timeline: timeline.items.map((t) => ({ type: t.type, subject: t.subject, body: String(t.body ?? "").slice(0, 600), at: new Date(Number(t.occurred_at)).toISOString() })),
      };
    },
  },
  list_custom_objects: {
    description: "List the workspace's custom object types (e.g. Projects, Contracts) with their ids, for use with list_records.",
    input: z.object({}),
    run: async (c) => stub(c).objectDefs(),
  },
  list_records: {
    description:
      "List people, companies, deals, tasks or custom-object records ('records', pass object_id from list_custom_objects), newest first. Optional text filter. For deals, status 'open' limits to open deals.",
    input: z.object({
      type: z.enum(["people", "companies", "deals", "tasks", "records"]),
      object_id: id.optional(),
      query: z.string().max(200).optional(),
      status: z.enum(["open", "done", "all"]).optional(),
      limit: z.number().int().min(1).max(50).default(20),
    }),
    run: async (c, a) => ((await stub(c).list(a.type, { q: a.query, status: a.status, limit: a.limit, object_id: a.object_id })) as unknown as { items: Record<string, unknown>[] }).items.map(slim),
  },
  run_report: {
    description:
      "Run a report: count, sum, average, min or max of a field over deals, people, companies, tasks, activities or custom-object records, optionally grouped (e.g. by stage, owner, or created_at per month) and filtered. Money is in minor units of the returned currency. Example: {\"object\":\"deals\",\"measure\":{\"fn\":\"sum\",\"field\":\"amount\"},\"group_by\":{\"field\":\"stage\"},\"filters\":[{\"field\":\"status\",\"op\":\"eq\",\"value\":\"open\"}]}. Call report_fields first to see the fields.",
    input: reportSpec,
    run: async (c, a) => stub(c).runReport(a, c.get("user").id),
  },
  report_fields: {
    description: "List the objects and fields that run_report can use, with their types and known values.",
    input: z.object({}),
    run: async (c) =>
      ((await stub(c).reportCatalog()) as unknown as { catalog: { key: string; object_id?: string; label: string; fields: { key: string; type: string; values?: string[] }[] }[] }).catalog.map((o) => ({
        object: o.key,
        object_id: o.object_id,
        label: o.label,
        fields: o.fields.map((f) => ({ key: f.key, type: f.type, values: f.values })),
      })),
  },
  pipeline_overview: {
    description: "Pipeline totals by stage, 6-month weighted forecast, 90-day win rate, and open deals with health warnings.",
    input: z.object({}),
    run: async (c) => {
      const d = (await stub(c).dashboard({})) as Record<string, any>;
      return {
        currency: d.currency,
        by_stage: d.by_stage.map((s: any) => ({ stage: s.name, count: s.count, amount: s.amount / 100, weighted: Math.round(s.weighted) / 100 })),
        forecast: d.forecast.map((f: any) => ({ month: f.month, amount: f.amount / 100, weighted: Math.round(f.weighted) / 100 })),
        win_rate: d.win_rate,
        deals_needing_attention: d.open_deals
          .map((x: any) => ({ id: x.id, name: x.name, stage: x.stage_name, signals: dealSignals(x).map((s) => s.label) }))
          .filter((x: any) => x.signals.length)
          .slice(0, 15),
      };
    },
  },
  create_note: {
    description: "Log a note, call or meeting on a person, company or deal.",
    input: z.object({
      target_type: z.enum(["people", "companies", "deals"]),
      target_id: id,
      body: z.string().min(1).max(20000),
      kind: z.enum(["note", "call", "meeting"]).default("note"),
    }),
    write: true,
    run: async (c, a) => slim(await stub(c).addNote({ target_type: a.target_type, target_id: a.target_id, body: a.body, type: a.kind }, actor(c))),
  },
  create_task: {
    description: "Create a task, optionally due on a date (YYYY-MM-DD) and linked to a person, company or deal.",
    input: z.object({
      title: z.string().min(1).max(300),
      due_date: z.iso.date().optional(),
      related_type: z.enum(["people", "companies", "deals"]).optional(),
      related_id: id.optional(),
    }),
    write: true,
    run: async (c, a) =>
      slim(
        await stub(c).create(
          "tasks",
          { title: a.title, due_at: a.due_date ? Date.parse(`${a.due_date}T17:00:00Z`) : null, related_type: a.related_type ?? null, related_id: a.related_id ?? null },
          actor(c),
        ),
      ),
  },
  create_person: {
    description: "Create a person. Fails if someone with the same email already exists (search first).",
    input: personInput.pick({ first_name: true, last_name: true, email: true, title: true, phone: true, company_id: true }),
    write: true,
    run: async (c, a) => slim(await stub(c).create("people", a, actor(c))),
  },
  create_company: {
    description: "Create a company. Fails if one with the same domain already exists (search first).",
    input: companyInput.pick({ name: true, domain: true, industry: true }),
    write: true,
    run: async (c, a) => slim(await stub(c).create("companies", a, actor(c))),
  },
  update_deal: {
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
      const patch: Record<string, unknown> = {};
      if (a.stage) {
        const deal = (await stub(c).get("deals", a.id)) as Record<string, unknown>;
        const pipelines = (await stub(c).pipelines()) as { id: string; stages: { id: string; name: string }[] }[];
        const stages = pipelines.find((p) => p.id === deal.pipeline_id)?.stages ?? [];
        const stage = stages.find((s) => s.name.toLowerCase() === a.stage.toLowerCase());
        if (!stage) throw new AppError("validation", `Unknown stage "${a.stage}". Stages: ${stages.map((s) => s.name).join(", ")}`);
        patch.stage_id = stage.id;
      }
      if (a.amount !== undefined) patch.amount_minor = Math.round(a.amount * 100);
      if (a.close_date) patch.close_date = a.close_date;
      if (a.name) patch.name = a.name;
      if (!Object.keys(patch).length) throw new AppError("validation", "Nothing to update");
      return slim(await stub(c).update("deals", a.id, patch, actor(c)));
    },
  },
};

const MAX_BODY_BYTES = 200_000;
export const MAX_BATCH = 10;
/** Tools that search or aggregate: they share the per-key search limit with the REST API. */
const COSTLY = new Set(["search_crm", "run_report", "pipeline_overview", "list_records"]);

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
  const isNotification = r.id === undefined || r.id === null;
  const canWrite = c.get("apiKey")?.role === "member";
  const visible = Object.entries(TOOLS).filter(([, t]) => canWrite || !t.write);

  switch (r.method) {
    case "initialize": {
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
      return rpcResult(r.id, {});
    case "tools/list":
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
      const tool = TOOLS[name];
      if (!tool || (tool.write && !canWrite)) return rpcError(r.id, -32602, `Unknown tool: ${name}`);
      const parsed = tool.input.safeParse(r.params?.arguments ?? {});
      if (!parsed.success) return rpcResult(r.id, toolError(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")));
      if (COSTLY.has(name)) {
        const rl = await c.env.RL_SEARCH.limit({ key: `user:${c.get("user").id}` });
        if (!rl.success) return rpcResult(r.id, toolError("Rate limited: too many searches and reports. Wait a minute and try again."));
      }
      try {
        const out = await tool.run(c, parsed.data);
        return rpcResult(r.id, { content: [{ type: "text", text: JSON.stringify(out, null, 1) }], structuredContent: Array.isArray(out) ? { items: out } : out });
      } catch (err) {
        const known = fromUnknown(err);
        if (known) return rpcResult(r.id, toolError(known.detail));
        throw err;
      }
    }
    default:
      if (isNotification) return null; // notifications/initialized etc.
      return rpcError(r.id, -32601, `Method not found: ${r.method}`);
  }
}

const rpcResult = (id: RpcRequest["id"], result: unknown) => ({ jsonrpc: "2.0", id: id ?? null, result });
const rpcError = (id: RpcRequest["id"] | null, code: number, message: string) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
const toolError = (message: string) => ({ content: [{ type: "text", text: message }], isError: true });
