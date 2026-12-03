import { Hono } from "hono";
import { z } from "zod";
import { aiEnabled, summarize, vectorsEnabled } from "../ai";
import { type AppEnv, type Ctx, jsonBody, parse, requireRole, workspaceStub, viewerOf } from "../lib/context";
import { AppError } from "../lib/errors";
import { runEnrichment } from "../queue";
import { fetchPublicRecord, RECORD_SOURCES, type RecordSource, samEnabled, searchPublicRecords } from "../records";

/** Phase 3 routes, mounted at /api/w/:wid before the generic record routes. */
export const intel = new Hono<AppEnv>();

const stub = (c: Ctx) => workspaceStub(c.env, c.get("membership").workspace_id);
const ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const recordId = (c: Ctx) => {
  const id = c.req.param("id") ?? "";
  if (!ID.test(id)) throw new AppError("not_found", "Not found");
  return id;
};

intel.get("/features", (c) => c.json({ ai: aiEnabled(c.env), semantic_search: vectorsEnabled(c.env) }));

/**
 * "Catch me up": an AI summary of a record and its timeline. Cached per
 * record version + latest activity, so repeat views cost nothing.
 */
intel.post("/:type{people|companies|deals}/:id/summary", async (c) => {
  if (!aiEnabled(c.env)) throw new AppError("bad_request", "AI isn't enabled for this workspace");
  const type = c.req.param("type") as "people" | "companies" | "deals";
  const { refresh } = parse(z.object({ refresh: z.boolean().optional() }), await jsonBody(c, 1000));
  const ctx = (await stub(c).summaryContext(type, recordId(c), viewerOf(c))) as unknown as { key: string; context: string; cached: Record<string, unknown> | null };
  if (ctx.cached && !refresh) return c.json({ ...ctx.cached, cached: true });
  const rl = await c.env.RL_AI.limit({ key: `user:${c.get("user").id}` });
  if (!rl.success) throw new AppError("rate_limited", "Too many AI requests. Try again in a minute.");
  const summary = await summarize(c.env, ctx.context, Boolean(refresh));
  const value = { ...summary, generated_at: Date.now() };
  await stub(c).putCache(ctx.key, value);
  return c.json({ ...value, cached: false });
});

intel.get("/:type{people|companies|deals}/:id/suggestions", async (c) => {
  return c.json({ items: await stub(c).listSuggestions(c.req.param("type"), recordId(c), viewerOf(c)) });
});

intel.post("/suggestions/:id/:action{accept|dismiss}", async (c) => {
  requireRole(c, "member");
  await stub(c).resolveSuggestion(recordId(c), c.req.param("action") === "accept", { id: c.get("user").id }, viewerOf(c));
  return c.json({ ok: true });
});

/** Look the company's website up now (also happens automatically when a domain is added). */
// Owner-only workspaces: lookups and public records act on a company the person must be able to see.
intel.use("/companies/:id/*", async (c, next) => {
  const v = viewerOf(c);
  if (!v.isAdmin) await stub(c).assertVisible("companies", recordId(c), v);
  await next();
});

intel.post("/companies/:id/enrich", async (c) => {
  requireRole(c, "member");
  const id = recordId(c);
  const rl = await c.env.RL_AI.limit({ key: `enrich:${c.get("user").id}` });
  if (!rl.success) throw new AppError("rate_limited", "Too many lookups. Try again in a minute.");
  if (!(await stub(c).companyDomain(id))) throw new AppError("validation", "Add the company's website domain first");
  if (!(await stub(c).reserveDaily("enrich"))) throw new AppError("rate_limited", "This workspace has reached today's limit for website lookups. It resets at midnight UTC.");
  const suggestions = await runEnrichment(c.env, c.get("membership").workspace_id, id);
  return c.json({ suggestions, company: await stub(c).get("companies", id, viewerOf(c)) });
});

/**
 * Public records (SEC EDGAR, IRS nonprofit records, SAM.gov), looked up on
 * demand. Searching shows candidates; linking one stores it on the company.
 */
const recordsBudget = async (c: Ctx) => {
  const rl = await c.env.RL_AI.limit({ key: `records:${c.get("user").id}` });
  if (!rl.success) throw new AppError("rate_limited", "Too many lookups. Try again in a minute.");
  if (!(await stub(c).reserveDaily("records"))) throw new AppError("rate_limited", "This workspace has reached today's limit for public-record lookups. It resets at midnight UTC.");
};

intel.get("/companies/:id/public-records/search", async (c) => {
  requireRole(c, "member");
  const id = recordId(c);
  const q = parse(z.object({ q: z.string().trim().min(2).max(120).optional(), state: z.string().regex(/^[A-Z]{2}$/).optional() }), c.req.query());
  const co = await stub(c).companyIdentity(id);
  if (!co) throw new AppError("not_found", "Not found");
  await recordsBudget(c);
  const name = q.q ?? co.name;
  const state = q.state ?? co.state;
  return c.json({ query: { name, state }, sources: await searchPublicRecords(c.env, { name, state }) });
});

const SOURCE = z.enum(RECORD_SOURCES as [RecordSource, ...RecordSource[]]);
intel.post("/companies/:id/public-records", async (c) => {
  requireRole(c, "member");
  const id = recordId(c);
  const body = parse(z.object({ source: SOURCE, id: z.string().trim().min(1).max(20) }), await jsonBody(c, 1000));
  if (body.source === "sam" && !samEnabled(c.env)) throw new AppError("validation", "SAM.gov lookups need a SAM.gov API key");
  if (!(await stub(c).companyIdentity(id))) throw new AppError("not_found", "Not found");
  await recordsBudget(c);
  const record = await fetchPublicRecord(c.env, body.source, body.id);
  if (!record) throw new AppError("not_found", "That record wasn't found at the source");
  const suggestions = await stub(c).setPublicRecord(id, body.source, record as never, { id: c.get("user").id });
  return c.json({ suggestions, company: await stub(c).get("companies", id, viewerOf(c)) });
});

intel.delete("/companies/:id/public-records/:source", async (c) => {
  requireRole(c, "member");
  const source = parse(SOURCE, c.req.param("source"));
  await stub(c).setPublicRecord(recordId(c), source, null, { id: c.get("user").id });
  return c.json({ ok: true });
});

intel.get("/public-records/sources", (c) => c.json({ sec: true, nonprofit: true, sam: samEnabled(c.env) }));

intel.get("/dashboard", async (c) => {
  const q = parse(
    z.object({
      pipeline_id: z.string().regex(ID).optional(),
      owner_id: z.string().regex(ID).optional(),
      currency: z.string().regex(/^[A-Z]{3}$/).optional(),
    }),
    c.req.query(),
  );
  return c.json(await stub(c).dashboard(q, undefined, viewerOf(c)));
});
