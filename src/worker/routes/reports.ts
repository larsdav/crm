import { Hono } from "hono";
import { z } from "zod";
import { reportSpec } from "../../shared/reports";
import { aiEnabled, reportFromQuestion, ReportSpecError } from "../ai";
import { type AppEnv, type Ctx, hasRole, jsonBody, parse, requireRole, workspaceStub, viewerOf } from "../lib/context";
import { AppError } from "../lib/errors";

/** Reports: run a spec, ask in plain English, and save reports. Mounted at /api/w/:wid. */
export const reports = new Hono<AppEnv>();

const stub = (c: Ctx) => workspaceStub(c.env, c.get("membership").workspace_id);
const ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const reportId = (c: Ctx) => {
  const id = c.req.param("id") ?? "";
  if (!ID.test(id)) throw new AppError("not_found", "Report not found");
  return id;
};
const saveInput = z.object({ name: z.string().trim().min(1, "Name is required").max(120), spec: reportSpec });

reports.get("/reports/catalog", async (c) => c.json(await stub(c).reportCatalog()));

reports.post("/reports/run", async (c) => {
  const { spec } = parse(z.object({ spec: reportSpec }), await jsonBody(c, 50_000));
  const rl = await c.env.RL_SEARCH.limit({ key: `user:${c.get("user").id}` });
  if (!rl.success) throw new AppError("rate_limited", "Slow down a little");
  return c.json(await stub(c).runReport(spec, c.get("user").id, undefined, viewerOf(c)));
});

/** Plain-English question -> validated spec -> result. The spec is returned so the UI can show and edit it. */
reports.post("/reports/ask", async (c) => {
  if (!aiEnabled(c.env)) throw new AppError("bad_request", "AI isn't enabled for this workspace. Build the report with the fields below instead.");
  const { question } = parse(z.object({ question: z.string().trim().min(3, "Ask a question").max(500) }), await jsonBody(c, 5_000));
  const rl = await c.env.RL_AI.limit({ key: `user:${c.get("user").id}` });
  if (!rl.success) throw new AppError("rate_limited", "Too many AI requests. Try again in a minute.");
  const { catalog } = (await stub(c).reportCatalog()) as unknown as { catalog: Parameters<typeof reportFromQuestion>[2] };
  const { results } = await c.env.DB.prepare(
    `SELECT u.id, coalesce(u.name, u.email) AS name FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = ?`,
  )
    .bind(c.get("membership").workspace_id)
    .all<{ id: string; name: string }>();
  let spec;
  try {
    spec = await reportFromQuestion(c.env, question, catalog, results);
  } catch (err) {
    console.warn(JSON.stringify({ level: "warn", where: "reports-ask", error: String(err).slice(0, 300) }));
    // Only messages about the spec itself are shown; anything else (network, model errors) stays in the logs.
    if (err instanceof ReportSpecError) throw new AppError("validation", `I couldn't turn that into a report (${err.message}). Try rephrasing, or build it below.`);
    throw new AppError("unavailable", "The AI service didn't respond. Try again in a moment, or build the report below.");
  }
  return c.json({ spec, result: await stub(c).runReport(spec, c.get("user").id, undefined, viewerOf(c)) });
});

reports.get("/reports", async (c) => c.json({ items: await stub(c).listReports() }));
reports.post("/reports", async (c) => {
  requireRole(c, "member");
  const input = parse(saveInput, await jsonBody(c, 50_000));
  return c.json(await stub(c).saveReport(input, { id: c.get("user").id }), 201);
});
reports.get("/reports/:id", async (c) => {
  const r = await stub(c).getReport(reportId(c));
  if (!r) throw new AppError("not_found", "Report not found");
  return c.json(r);
});

/** Saved reports can be changed by whoever created them, or an admin. */
async function assertCanChange(c: Ctx, id: string) {
  requireRole(c, "member");
  const r = (await stub(c).getReport(id)) as { created_by: string } | null;
  if (!r) throw new AppError("not_found", "Report not found");
  if (r.created_by !== c.get("user").id && !hasRole(c.get("membership").role, "admin")) {
    throw new AppError("forbidden", "Only the person who saved this report, or an admin, can change it");
  }
}
reports.put("/reports/:id", async (c) => {
  const id = reportId(c);
  await assertCanChange(c, id);
  const input = parse(saveInput, await jsonBody(c, 50_000));
  return c.json(await stub(c).saveReport(input, { id: c.get("user").id }, id));
});
reports.delete("/reports/:id", async (c) => {
  const id = reportId(c);
  await assertCanChange(c, id);
  await stub(c).deleteReport(id, { id: c.get("user").id });
  return c.body(null, 204);
});
