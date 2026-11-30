import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { buildCatalog, dateBounds, describeSpec, reportSpec } from "../src/shared/reports";
import { reportFromQuestion, ReportSpecError } from "../src/worker/ai";
import { compileReport } from "../src/worker/reports";
import { api, createWorkspace, type Session, signIn, uniqueEmail } from "./helpers";

let owner: Session;
let member: Session;
let viewer: Session;
let wid: string;
let ownerId: string;
let memberId: string;
const w = (p: string) => `/w/${wid}${p}`;
const run = async (spec: unknown, s: Session = owner) => api(w("/reports/run"), { body: { spec }, session: s });

async function join(role: "member" | "viewer") {
  const email = uniqueEmail(role);
  const inv = await api(w("/invites"), { body: { email, role }, session: owner });
  const s = await signIn(email);
  await api("/invites/accept", { body: { token: new URL(inv.json.dev_link).hash.replace("#token=", "") }, session: s });
  return s;
}

beforeAll(async () => {
  owner = await signIn(uniqueEmail("rep-owner"));
  wid = await createWorkspace(owner, "Reports Co");
  member = await join("member");
  viewer = await join("viewer");
  const members = (await api(w("/members"), { session: owner })).json.members;
  ownerId = members.find((m: any) => m.email === owner.email).id;
  memberId = members.find((m: any) => m.email === member.email).id;

  const stages = (await api(w("/pipelines"), { session: owner })).json.items[0].stages;
  const stage = (name: string) => stages.find((s: any) => s.name === name).id;
  await api(w("/fields"), { body: { object_type: "deals", label: "Region", type: "select", options: ["EMEA", "AMER"] }, session: owner });
  const deal = async (name: string, amount: number, st: string, owner_id: string, extra: Record<string, unknown> = {}) => {
    const d = await api(w("/deals"), { body: { name, amount_minor: amount * 100, owner_id, ...extra }, session: owner });
    if (st !== "Lead") await api(w(`/deals/${d.json.id}`), { method: "PATCH", body: { stage_id: stage(st) }, session: owner });
    return d.json.id;
  };
  await deal("Alpha", 10_000, "Lead", ownerId, { custom: { region: "EMEA" } });
  await deal("Beta", 20_000, "Proposal", ownerId, { custom: { region: "AMER" } });
  await deal("Gamma 50% off", 5_000, "Proposal", memberId, { custom: { region: "EMEA" } });
  await deal("Delta", 40_000, "Won", memberId);
  await deal("Epsilon", 7_000, "Lost", ownerId);
  await deal("Euro deal", 99_000, "Proposal", ownerId, { currency: "EUR" });
});

describe("report engine", () => {
  it("counts deals by stage in pipeline order", async () => {
    const r = await run({ object: "deals", group_by: { field: "stage" } });
    expect(r.status).toBe(200);
    expect(r.json.rows.map((x: any) => [x.label, x.value])).toEqual([
      ["Lead", 1],
      ["Proposal", 3],
      ["Won", 1],
      ["Lost", 1],
    ]);
    expect(r.json.total).toEqual({ value: 6, count: 6 });
    expect(r.json.value_type).toBe("count");
  });

  it("sums open pipeline by owner in one currency at a time", async () => {
    const usd = await run({ object: "deals", measure: { fn: "sum", field: "amount" }, group_by: { field: "owner" }, filters: [{ field: "status", op: "eq", value: "open" }] });
    expect(usd.json.currency).toBe("USD");
    expect(usd.json.value_type).toBe("money");
    expect(Object.fromEntries(usd.json.rows.map((x: any) => [x.label, x.value]))).toEqual({ [ownerId]: 3_000_000, [memberId]: 500_000 });
    const eur = await run({ object: "deals", measure: { fn: "sum", field: "amount" }, currency: "EUR" });
    expect(eur.json.total.value).toBe(9_900_000);
    expect(eur.json.currencies).toEqual(["USD", "EUR"]);
  });

  it("compares money in whole units, matches text literally, and resolves 'me'", async () => {
    const big = await run({ object: "deals", filters: [{ field: "amount", op: "gte", value: 20000 }] });
    expect(big.json.total.count).toBe(2); // Beta and Delta (Euro deal excluded: other currency)
    const pct = await run({ object: "deals", filters: [{ field: "name", op: "contains", value: "50%" }] });
    expect(pct.json.total.count).toBe(1);
    const underscore = await run({ object: "deals", filters: [{ field: "name", op: "contains", value: "_" }] });
    expect(underscore.json.total.count).toBe(0);
    const mine = await run({ object: "deals", filters: [{ field: "owner", op: "eq", value: "me" }] }, member);
    expect(mine.json.total.count).toBe(2);
    const caseless = await run({ object: "deals", filters: [{ field: "stage", op: "in", value: ["proposal", "WON"] }] });
    expect(caseless.json.total.count).toBe(4);
  });

  it("filters by date presets and buckets by month", async () => {
    const thisMonth = new Date().toISOString().slice(0, 7);
    const won = await run({ object: "deals", measure: { fn: "sum", field: "amount" }, filters: [{ field: "status", op: "eq", value: "won" }], date: { field: "closed_at", range: "this_quarter" } });
    expect(won.json.total.value).toBe(4_000_000);
    const lastYear = await run({ object: "deals", date: { field: "created_at", range: "last_year" } });
    expect(lastYear.json.total.count).toBe(0);
    const perMonth = await run({ object: "deals", group_by: { field: "created_at" } });
    expect(perMonth.json.rows).toEqual([{ label: thisMonth, value: 6, count: 6 }]);
    const quarter = await run({ object: "deals", group_by: { field: "created_at", bucket: "quarter" } });
    expect(quarter.json.rows[0].label).toMatch(/^\d{4}-Q[1-4]$/);
  });

  it("reports on custom fields, other objects, and custom objects", async () => {
    const region = await run({ object: "deals", group_by: { field: "custom.region" }, filters: [{ field: "custom.region", op: "not_empty" }] });
    expect(Object.fromEntries(region.json.rows.map((x: any) => [x.label, x.value]))).toEqual({ EMEA: 2, AMER: 1 });
    const avgCycle = await run({ object: "deals", measure: { fn: "avg", field: "cycle_days" }, filters: [{ field: "status", op: "neq", value: "open" }] });
    expect(avgCycle.json.total.count).toBe(2);

    await api(w("/tasks"), { body: { title: "Call", assignee_id: memberId }, session: owner });
    await api(w("/tasks"), { body: { title: "Done", done: true }, session: owner });
    const tasks = await run({ object: "tasks", group_by: { field: "status" } });
    expect(Object.fromEntries(tasks.json.rows.map((x: any) => [x.label, x.value]))).toEqual({ open: 1, done: 1 });

    // Stage changes write system activities, which aren't counted as activities.
    const acts = await run({ object: "activities" });
    expect(acts.json.total.count).toBe(0);

    const obj = (await api(w("/objects"), { body: { singular: "Contract", plural: "Contracts" }, session: owner })).json.id;
    await api(w("/fields"), { body: { object_type: obj, label: "Value", type: "number" }, session: owner });
    for (const v of [100, 250]) await api(w("/records"), { body: { object_id: obj, name: `C${v}`, custom: { value: v } }, session: owner });
    const contracts = await run({ object: "records", object_id: obj, measure: { fn: "sum", field: "custom.value" } });
    expect(contracts.json.total).toEqual({ value: 350, count: 2 });
    expect((await run({ object: "records" })).status).toBe(422);
  });

  it("rejects anything outside the catalog instead of building SQL from it", async () => {
    const attacks = [
      { object: "deals", group_by: { field: "name); DROP TABLE deals; --" } },
      { object: "deals", filters: [{ field: "1=1 OR name", op: "eq", value: "x" }] },
      { object: "deals", measure: { fn: "sum", field: "custom.region') FROM deals; --" } },
      { object: "deals", measure: { fn: "sum", field: "name" } },
      { object: "deals", group_by: { field: "amount" } },
      { object: "deals", date: { field: "name", range: "this_year" } },
      { object: "sqlite_master" },
    ];
    for (const spec of attacks) expect((await run(spec)).status).toBe(422);
    // Values are always bound: a hostile value just matches nothing.
    const hostile = await run({ object: "deals", filters: [{ field: "name", op: "eq", value: "x' OR '1'='1" }] });
    expect(hostile.json.total.count).toBe(0);
    expect((await run({ object: "deals" })).json.total.count).toBe(6);
  });

  it("never puts spec values into the SQL text", () => {
    const catalog = buildCatalog({ fieldDefs: [], objects: [] });
    const spec = reportSpec.parse({ object: "deals", filters: [{ field: "name", op: "contains", value: "zzSECRETzz" }, { field: "owner", op: "eq", value: "me" }] });
    const c = compileReport(spec, catalog, { now: Date.now(), userId: "U1", defaultCurrency: "USD" });
    expect(c.total.sql).not.toContain("zzSECRETzz");
    expect(c.total.args).toContain("%zzSECRETzz%");
    expect(c.total.args).toContain("U1");
  });
});

describe("report descriptions and dates", () => {
  const catalog = buildCatalog({ fieldDefs: [], objects: [] });
  it("describes a spec in plain English", () => {
    const spec = reportSpec.parse({
      object: "deals",
      measure: { fn: "sum", field: "amount" },
      group_by: { field: "owner" },
      filters: [{ field: "status", op: "eq", value: "won" }, { field: "amount", op: "gt", value: 5000 }],
      date: { field: "closed_at", range: "this_quarter" },
    });
    expect(describeSpec(spec, catalog)).toBe("Total amount of deals, by owner, where status is won and amount is more than 5,000, with closed (won or lost) this quarter.");
  });
  it("computes UTC calendar ranges", () => {
    const now = Date.parse("2026-11-30T15:00:00Z"); // a Monday
    const iso = (r: { from: number | null; to: number | null }) => [new Date(r.from!).toISOString().slice(0, 10), new Date(r.to!).toISOString().slice(0, 10)];
    expect(iso(dateBounds("this_quarter", now))).toEqual(["2026-10-01", "2027-01-01"]);
    expect(iso(dateBounds("last_quarter", now))).toEqual(["2026-07-01", "2026-10-01"]);
    expect(iso(dateBounds("next_quarter", now))).toEqual(["2027-01-01", "2027-04-01"]);
    expect(iso(dateBounds("this_week", now))).toEqual(["2026-11-30", "2026-12-07"]);
    expect(iso(dateBounds("last_month", Date.parse("2026-01-15T00:00:00Z")))).toEqual(["2025-12-01", "2026-01-01"]);
    expect(iso(dateBounds({ from: "2026-01-01", to: "2026-01-31" }, now))).toEqual(["2026-01-01", "2026-02-01"]);
  });
});

describe("saved reports", () => {
  let id: string;
  const spec = { object: "deals", group_by: { field: "stage" } };
  it("members save; viewers can only read", async () => {
    expect((await api(w("/reports"), { body: { name: "Pipeline", spec }, session: viewer })).status).toBe(403);
    const r = await api(w("/reports"), { body: { name: "Pipeline", spec }, session: member });
    expect(r.status).toBe(201);
    id = r.json.id;
    expect((await api(w("/reports"), { session: viewer })).json.items.map((x: any) => x.name)).toEqual(["Pipeline"]);
    expect((await api(w(`/reports/${id}`), { session: viewer })).json.spec.group_by.field).toBe("stage");
  });
  it("only the creator or an admin can change or delete it", async () => {
    const other = await join("member");
    expect((await api(w(`/reports/${id}`), { method: "DELETE", session: other })).status).toBe(403);
    expect((await api(w(`/reports/${id}`), { method: "PUT", body: { name: "Renamed", spec }, session: member })).json.name).toBe("Renamed");
    expect((await api(w(`/reports/${id}`), { method: "DELETE", session: owner })).status).toBe(204);
    expect((await api(w("/reports"), { session: owner })).json.items).toEqual([]);
  });
  it("refuses to save an invalid spec", async () => {
    expect((await api(w("/reports"), { body: { name: "Bad", spec: { object: "nope" } }, session: owner })).status).toBe(422);
  });
});

describe("plain-English questions", () => {
  it("explains that AI is off when it isn't configured", async () => {
    const r = await api(w("/reports/ask"), { body: { question: "won deals by owner this quarter" }, session: owner });
    expect(r.status).toBe(400);
    expect(r.json.detail).toMatch(/AI isn't enabled/);
  });

  const fakeEnv = (response: unknown) => {
    const calls: any[] = [];
    return { calls, env: { ...env, AI: { run: async (_m: string, input: any) => (calls.push(input), { response }) } } as unknown as Env };
  };
  const catalog = buildCatalog({ fieldDefs: [{ object_type: "deals", key: "region", label: "Region", type: "select", options: ["EMEA"] }], objects: [] });

  it("turns the model's answer into a validated spec and gives it the catalog and team", async () => {
    const { env: e, calls } = fakeEnv({
      object: "deals",
      measure: { fn: "sum", field: "amount" },
      group_by: { field: "owner" },
      filters: [{ field: "status", op: "eq", value: "won" }],
      date: { field: "closed_at", range: "this_quarter" },
    });
    const spec = await reportFromQuestion(e, "Won revenue by rep this quarter", catalog, [{ id: "U1", name: "Ada" }]);
    expect(spec).toMatchObject({ object: "deals", chart: "bar", group_by: { field: "owner" } });
    const system = calls[0].messages[0].content as string;
    expect(system).toContain("custom.region:enum[EMEA]");
    expect(system).toContain("U1=Ada");
    expect(calls[0].messages[1].content).toBe("Won revenue by rep this quarter");
  });

  it("rejects answers that reference fields that don't exist", async () => {
    const { env: e } = fakeEnv({ object: "deals", measure: { fn: "sum", field: "salary" } });
    await expect(reportFromQuestion(e, "x", catalog, [])).rejects.toThrow(/no field "salary"/);
    const { env: e2 } = fakeEnv({ object: "deals; DROP", measure: { fn: "count" } });
    await expect(reportFromQuestion(e2, "x", catalog, [])).rejects.toThrow(/report format/);
    await expect(reportFromQuestion(e2, "x", catalog, [])).rejects.toBeInstanceOf(ReportSpecError);
  });

  it("keeps model/network failures distinct, so their details are never shown to users", async () => {
    const broken = { ...env, AI: { run: async () => { throw new Error("Network connection failed at /srv/internal/path.js"); } } } as unknown as Env;
    const err = await reportFromQuestion(broken, "x", catalog, []).catch((e) => e);
    expect(err).not.toBeInstanceOf(ReportSpecError);
  });
});

describe("reports over MCP", () => {
  it("lets an agent list report fields and run a report", async () => {
    const { exports } = await import("cloudflare:workers");
    const { ORIGIN } = await import("./helpers");
    const key = (await api(w("/api-keys"), { body: { name: "Agent", role: "viewer" }, session: owner })).json.key;
    const call = async (method: string, params?: unknown) => {
      const res = await exports.default.fetch(`${ORIGIN}/api${w("/mcp")}`, {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      return res.json<any>();
    };
    const tools = (await call("tools/list")).result.tools;
    const runTool = tools.find((t: any) => t.name === "run_report");
    expect(runTool.inputSchema.properties.object.enum).toContain("deals");
    const fields = (await call("tools/call", { name: "report_fields", arguments: {} })).result.structuredContent.items;
    expect(fields.find((o: any) => o.object === "deals").fields.find((f: any) => f.key === "stage").values).toContain("Proposal");
    const out = (await call("tools/call", { name: "run_report", arguments: { object: "deals", group_by: { field: "status" } } })).result.structuredContent;
    expect(Object.fromEntries(out.rows.map((r: any) => [r.label, r.value]))).toEqual({ open: 4, won: 1, lost: 1 });
    const bad = await call("tools/call", { name: "run_report", arguments: { object: "deals", group_by: { field: "nope" } } });
    expect(bad.result.isError).toBe(true);
  });
});

describe("spec validation details", () => {
  const catalog = buildCatalog({ fieldDefs: [], objects: [{ id: "01KAAAAAAAAAAAAAAAAAAAAAAA", plural: "Projects" }] });
  it("rejects relative or malformed dates and non-numeric amounts in filters", async () => {
    for (const filters of [
      [{ field: "done_at", op: "gt", value: "30 days ago" }],
      [{ field: "done_at", op: "gt", value: "2026-13-45" }],
    ]) expect((await run({ object: "tasks", filters })).status).toBe(422);
    expect((await run({ object: "deals", filters: [{ field: "amount", op: "gt", value: "lots" }] })).status).toBe(422);
    expect((await run({ object: "tasks", filters: [{ field: "done_at", op: "gte", value: "2026-01-01" }] })).status).toBe(200);
  });
  it("fills in the only custom object and drops a field named on a count", async () => {
    const e = { ...env, AI: { run: async () => ({ response: { object: "records", measure: { fn: "count", field: "id" }, group_by: { field: "company" } } }) } } as unknown as Env;
    const spec = await reportFromQuestion(e, "projects per company", catalog, []);
    expect(spec.object_id).toBe("01KAAAAAAAAAAAAAAAAAAAAAAA");
    expect(spec.measure).toEqual({ fn: "count" });
  });
});

describe("model answer clean-up", () => {
  const catalog = buildCatalog({ fieldDefs: [{ object_type: "deals", key: "lead_source", label: "Lead source", type: "select", options: ["Inbound"] }], objects: [] });
  const answer = (response: unknown) => ({ ...env, AI: { run: async () => ({ response }) } }) as unknown as Env;
  it("adds the won filter for revenue questions and drops date buckets on non-date fields", async () => {
    const spec = await reportFromQuestion(
      answer({ object: "deals", measure: { fn: "sum", field: "amount" }, group_by: { field: "custom.lead_source", bucket: "month" }, date: { field: "closed_at", range: "last_quarter" } }),
      "bookings last quarter by lead source",
      catalog,
      [],
    );
    expect(spec.group_by).toEqual({ field: "custom.lead_source" });
    expect(spec.filters).toEqual([{ field: "status", op: "eq", value: "won" }]);
  });
  it("leaves an explicit status alone", async () => {
    const spec = await reportFromQuestion(answer({ object: "deals", measure: { fn: "count" }, filters: [{ field: "status", op: "eq", value: "open" }] }), "revenue still open", catalog, []);
    expect(spec.filters).toEqual([{ field: "status", op: "eq", value: "open" }]);
  });
});
