import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { dealSignals } from "../src/shared/health";
import { chunk } from "../src/worker/ai";
import { hybridSearch } from "../src/worker/lib/search";
import { runAiJob } from "../src/worker/queue";
import { api, createWorkspace, ORIGIN, type Session, signIn, uniqueEmail } from "./helpers";

let s: Session;
let wid: string;
const w = (p: string) => `/w/${wid}${p}`;
const DAY = 86_400_000;

beforeAll(async () => {
  s = await signIn(uniqueEmail("p3"));
  wid = await createWorkspace(s, "Phase 3");
});

/** Fake Workers AI: records calls and returns canned output per model. */
function fakeAi(responses: { text?: unknown; vector?: number[] }) {
  const calls: { model: string; input: any }[] = [];
  return {
    calls,
    run: async (model: string, input: any) => {
      calls.push({ model, input });
      if (model.includes("bge")) return { data: input.text.map(() => responses.vector ?? Array(768).fill(0.1)) };
      return { response: responses.text };
    },
  };
}
function fakeVectors() {
  const store = new Map<string, { values: number[]; metadata: Record<string, unknown> }>();
  return {
    store,
    upsert: async (vs: { id: string; values: number[]; metadata: Record<string, unknown> }[]) => {
      for (const v of vs) store.set(v.id, v);
      return { mutationId: "m" };
    },
    deleteByIds: async (ids: string[]) => {
      for (const id of ids) store.delete(id);
      return { mutationId: "m" };
    },
    query: async (_v: number[], opts: { filter: { ws: string } }) => ({
      matches: [...store.entries()].filter(([, v]) => v.metadata.ws === opts.filter.ws).map(([id]) => ({ id, score: 0.82 })),
      count: 0,
    }),
  };
}

describe("deal health signals", () => {
  const now = Date.parse("2026-12-01T12:00:00Z");
  it("flags quiet, overdue, single-threaded deals with no next step", () => {
    const codes = dealSignals(
      { stage_kind: "open", close_date: "2026-11-20", last_activity_at: now - 20 * DAY, created_at: now - 60 * DAY, stage_changed_at: now - 40 * DAY, open_tasks: 0, contact_count: 1 },
      now,
    ).map((x) => x.code);
    expect(codes.sort()).toEqual(["gone_quiet", "no_next_step", "past_close_date", "single_threaded", "stuck_in_stage"]);
  });
  it("is quiet for healthy and closed deals", () => {
    expect(dealSignals({ stage_kind: "open", close_date: "2027-01-10", last_activity_at: now - DAY, stage_changed_at: now - 5 * DAY, open_tasks: 2, contact_count: 3 }, now)).toEqual([]);
    expect(dealSignals({ stage_kind: "won", close_date: "2020-01-01" }, now)).toEqual([]);
  });
  it("exposes the inputs on deal records", async () => {
    const p = await api(w("/people"), { body: { first_name: "Health" }, session: s });
    const d = await api(w("/deals"), { body: { name: "Health check", person_id: p.json.id }, session: s });
    expect(d.json.open_tasks).toBe(0);
    expect(d.json.contact_count).toBe(1);
    await api(w("/tasks"), { body: { title: "Next step", related_type: "deals", related_id: d.json.id }, session: s });
    expect((await api(w(`/deals/${d.json.id}`), { session: s })).json.open_tasks).toBe(1);
  });
});

describe("AI features degrade gracefully when AI is not configured", () => {
  it("reports features and refuses summaries", async () => {
    expect((await api(w("/features"), { session: s })).json).toEqual({ ai: false, semantic_search: false });
    const d = await api(w("/deals"), { body: { name: "No AI" }, session: s });
    expect((await api(w(`/deals/${d.json.id}/summary`), { body: {}, session: s })).status).toBe(400);
    // Search still works (keyword only).
    expect((await api(w("/search?q=no%20ai"), { session: s })).status).toBe(200);
  });

  it("formats deal amounts in dollars rather than raw cents in AI summary context", async () => {
    const d = await api(w("/deals"), { body: { name: "Pizza", amount_minor: 400_000, currency: "USD" }, session: s });
    expect(d.status).toBe(201);
    const ctx = (await env.WORKSPACE.getByName(wid).summaryContext("deals", d.json.id)) as unknown as { key: string; context: string; cached: unknown };
    expect(ctx.context).toContain("amount: $4,000.00 (USD)");
    expect(ctx.context).not.toContain("amount_minor");
    expect(ctx.context).not.toContain("400000");
  });
});

describe("AI jobs (with fake Workers AI and Vectorize)", () => {
  let person: { id: string };
  let activityId: string;

  beforeAll(async () => {
    const co = await api(w("/companies"), { body: { name: "Soylent", domain: "soylent.example" }, session: s });
    person = (await api(w("/people"), { body: { first_name: "Sol", email: "sol@soylent.example", company_id: co.json.id }, session: s })).json;
    const note = await api(w("/notes"), {
      body: { target_type: "people", target_id: person.id, body: "Customer worried the price is too high for their budget this quarter." },
      session: s,
    });
    activityId = note.json.id;
  });

  it("embeds activities into the workspace's vector space and searches by meaning", async () => {
    const vectors = fakeVectors();
    const ai = fakeAi({});
    const fake = { ...env, AI: ai, VECTORS: vectors } as unknown as Env;
    await runAiJob({ kind: "embed", workspace_id: wid, activity_id: activityId }, fake);
    // Ids carry the workspace, so a restored copy of the same activity can't overwrite or delete these.
    expect([...vectors.store.keys()]).toEqual([`${wid}:${activityId}:0`]);
    expect(vectors.store.get(`${wid}:${activityId}:0`)!.metadata.ws).toBe(wid);

    // "pricing concerns" shares no words with the note, so only semantic search finds it.
    const hits = await hybridSearch(fake, wid, "pricing concerns");
    expect(hits[0]).toMatchObject({ object_type: "activities", object_id: activityId, match: "semantic", target: `people:${person.id}` });
    // Another workspace's vectors are never returned.
    expect(await hybridSearch(fake, "01ARZ3NDEKTSV4RRFFQ69G5FAV", "pricing concerns")).toEqual([]);

    await runAiJob({ kind: "unembed", workspace_id: wid, activity_id: activityId }, fake);
    expect(vectors.store.size).toBe(0);
  });

  it("turns email signatures and commitments into suggestions, only for empty fields and real participants", async () => {
    // Log an email from Sol via the inbound pipeline's DO method.
    const stub = env.WORKSPACE.getByName(wid);
    const me = await api("/me", { session: s });
    const logged = await stub.logEmail(
      {
        message_id: "sig-1@soylent",
        subject: "Re: proposal",
        text: "Thanks! Can you send the security questionnaire by Friday?\n\nSol Green\nVP Operations\n+1 (555) 010-2000",
        from: { email: "sol@soylent.example", name: "Sol Green" },
        to: [{ email: s.email }],
        cc: [],
        forwarded: [],
        occurred_at: Date.now(),
        raw_key: null,
        member_emails: [s.email],
        ignore_addresses: [],
      },
      { id: me.json.user.id },
    );
    const ai = fakeAi({
      text: {
        contacts: [
          { email: "sol@soylent.example", title: "VP Operations", phone: "+1 (555) 010-2000" },
          { email: "attacker@evil.example", title: "Injected" },
        ],
        tasks: [{ title: "Send security questionnaire", due_in_days: 3 }],
      },
    });
    await runAiJob({ kind: "extract", workspace_id: wid, activity_id: logged.activity_id }, { ...env, AI: ai } as unknown as Env);
    expect(ai.calls[0].input.response_format.type).toBe("json_schema");

    const sugg = await api(w(`/people/${person.id}/suggestions`), { session: s });
    const fields = sugg.json.items.filter((x: any) => x.kind === "update_field").map((x: any) => x.payload.field).sort();
    expect(fields).toEqual(["phone", "title"]);
    const task = sugg.json.items.find((x: any) => x.kind === "create_task");
    expect(task.payload.title).toBe("Send security questionnaire");

    // Accept the title, dismiss the phone, accept the task.
    const title = sugg.json.items.find((x: any) => x.payload.field === "title");
    const phone = sugg.json.items.find((x: any) => x.payload.field === "phone");
    expect((await api(w(`/suggestions/${title.id}/accept`), { method: "POST", session: s })).status).toBe(200);
    expect((await api(w(`/suggestions/${phone.id}/dismiss`), { method: "POST", session: s })).status).toBe(200);
    expect((await api(w(`/suggestions/${task.id}/accept`), { method: "POST", session: s })).status).toBe(200);
    const p = await api(w(`/people/${person.id}`), { session: s });
    expect(p.json.title).toBe("VP Operations");
    expect(p.json.phone).toBeNull();
    expect(p.json.related.tasks.map((t: any) => t.title)).toContain("Send security questionnaire");
    expect((await api(w(`/people/${person.id}/suggestions`), { session: s })).json.items).toHaveLength(0);
    expect((await api(w(`/suggestions/${title.id}/accept`), { method: "POST", session: s })).status).toBe(404);
  });

  it("chunks long text on sensible boundaries", () => {
    const text = Array.from({ length: 40 }, (_, i) => `Sentence number ${i} talks about the renewal.`).join(" ");
    const parts = chunk(text, 300);
    expect(parts.length).toBe(4);
    expect(parts.every((p) => p.length <= 301)).toBe(true);
    expect(chunk("   ")).toEqual([]);
  });
});

describe("dashboard", () => {
  it("sums the pipeline by stage, forecast and win rate", async () => {
    const ws = await createWorkspace(s, "Dash");
    const stages = (await api(`/w/${ws}/pipelines`, { session: s })).json.items[0].stages;
    const byName = (n: string) => stages.find((x: any) => x.name === n).id;
    const month = new Date().toISOString().slice(0, 7);
    await api(`/w/${ws}/deals`, { body: { name: "A", amount_minor: 100000, stage_id: byName("Proposal"), close_date: `${month}-28` }, session: s });
    await api(`/w/${ws}/deals`, { body: { name: "B", amount_minor: 50000, stage_id: byName("Proposal") }, session: s });
    const won = await api(`/w/${ws}/deals`, { body: { name: "C", amount_minor: 20000 }, session: s });
    await api(`/w/${ws}/deals/${won.json.id}`, { method: "PATCH", body: { stage_id: byName("Won") }, session: s });
    const lost = await api(`/w/${ws}/deals`, { body: { name: "D", amount_minor: 1 }, session: s });
    await api(`/w/${ws}/deals/${lost.json.id}`, { method: "PATCH", body: { stage_id: byName("Lost") }, session: s });

    const d = (await api(`/w/${ws}/dashboard`, { session: s })).json;
    const proposal = d.by_stage.find((x: any) => x.name === "Proposal");
    expect(proposal).toMatchObject({ count: 2, amount: 150000, weighted: 75000 });
    expect(d.forecast[0]).toMatchObject({ month, count: 1, amount: 100000, weighted: 50000 });
    expect(d.won_by_month[5]).toMatchObject({ month, count: 1, amount: 20000 });
    expect(d.win_rate).toMatchObject({ won: 1, lost: 1, rate: 0.5, avg_won: 20000 });
  });
});

describe("MCP server", () => {
  let key: string;
  let readKey: string;
  /** id null = a JSON-RPC notification (no id field). */
  const rpc = (k: string, method: string, params?: unknown, id: number | null = 1) =>
    exports.default
      .fetch(`${ORIGIN}/api${w("/mcp")}`, {
        method: "POST",
        headers: { authorization: `Bearer ${k}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", ...(id === null ? {} : { id }), method, params }),
      })
      .then(async (r) => ({ status: r.status, json: r.status === 202 ? null : ((await r.json()) as any) }));

  beforeAll(async () => {
    key = (await api(w("/api-keys"), { body: { name: "Claude", role: "member" }, session: s })).json.key;
    readKey = (await api(w("/api-keys"), { body: { name: "Claude RO", role: "viewer" }, session: s })).json.key;
  });

  it("initializes and lists tools, hiding write tools from read-only keys", async () => {
    const init = await rpc(key, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    expect(init.json.result.protocolVersion).toBe("2025-06-18");
    expect(init.json.result.capabilities.tools).toBeTruthy();
    expect((await rpc(key, "notifications/initialized", undefined, null)).status).toBe(202);

    const all = (await rpc(key, "tools/list")).json.result.tools.map((t: any) => t.name);
    expect(all).toEqual(expect.arrayContaining(["search_crm", "get_record", "create_note", "update_deal", "pipeline_overview"]));
    const ro = (await rpc(readKey, "tools/list")).json.result.tools.map((t: any) => t.name);
    expect(ro).toContain("search_crm");
    expect(ro).not.toContain("create_note");
    expect((await rpc(readKey, "tools/call", { name: "create_note", arguments: {} })).json.error.code).toBe(-32602);
  });

  it("lets an agent find a deal, move it by stage name, and log a note", async () => {
    const deal = await api(w("/deals"), { body: { name: "Agentic deal" }, session: s });
    const found = await rpc(key, "tools/call", { name: "search_crm", arguments: { query: "agentic" } });
    expect(found.json.result.structuredContent.items[0].object_id).toBe(deal.json.id);

    const moved = await rpc(key, "tools/call", { name: "update_deal", arguments: { id: deal.json.id, stage: "proposal", amount: 1250.5 } });
    expect(moved.json.result.isError).toBeUndefined();
    expect(moved.json.result.structuredContent).toMatchObject({ stage_name: "Proposal", amount_minor: 125050 });

    const bad = await rpc(key, "tools/call", { name: "update_deal", arguments: { id: deal.json.id, stage: "Nirvana" } });
    expect(bad.json.result.isError).toBe(true);
    expect(bad.json.result.content[0].text).toContain("Stages: Lead");

    await rpc(key, "tools/call", { name: "create_note", arguments: { target_type: "deals", target_id: deal.json.id, body: "Agent: champion confirmed budget." } });
    const rec = await rpc(key, "tools/call", { name: "get_record", arguments: { type: "deals", id: deal.json.id } });
    expect(rec.json.result.structuredContent.timeline[0].body).toContain("champion confirmed budget");
    expect(Array.isArray(rec.json.result.structuredContent.health)).toBe(true);
  });

  it("rejects bad requests and non-API-key callers", async () => {
    expect((await rpc(key, "nope/method")).json.error.code).toBe(-32601);
    expect((await rpc(key, "tools/call", { name: "get_record", arguments: { type: "deals" } })).json.result.isError).toBe(true);
    expect((await api(w("/mcp"), { body: { jsonrpc: "2.0", id: 1, method: "ping" }, session: s })).status).toBe(401);
  });
});
