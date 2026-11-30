import { introspectWorkflow } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { isSafeOutboundUrl, signPayload } from "../src/worker/lib/net";
import { post } from "../src/worker/queue";
import { api, createWorkspace, ORIGIN, type Session, signIn, uniqueEmail } from "./helpers";

let admin: Session;
let wid: string;
const w = (p: string) => `/w/${wid}${p}`;

async function waitFor<T>(fn: () => Promise<T | undefined | null | false>, timeout = 15_000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeout) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 100));
  }
}

const bearer = (key: string, path: string, init: RequestInit = {}) =>
  exports.default.fetch(`${ORIGIN}/api${path}`, {
    ...init,
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json", ...(init.headers ?? {}) },
  });

beforeAll(async () => {
  admin = await signIn(uniqueEmail("admin"));
  wid = await createWorkspace(admin, "Phase 2");
});

afterEach(() => vi.restoreAllMocks());

describe("API keys", () => {
  it("creates a key, shows it once, and uses it for the REST API without CSRF", async () => {
    const created = await api(w("/api-keys"), { body: { name: "Zapier", role: "member" }, session: admin });
    expect(created.status).toBe(201);
    expect(created.json.key).toMatch(/^crm_/);
    const list = await api(w("/api-keys"), { session: admin });
    expect(JSON.stringify(list.json)).not.toContain(created.json.key);

    const make = await bearer(created.json.key, w("/people"), { method: "POST", body: JSON.stringify({ first_name: "Via API" }) });
    expect(make.status).toBe(201);
    const person = (await make.json()) as { id: string; created_by: string };
    expect(person.created_by).toBe(`apikey:${created.json.id}`);
    expect((await bearer(created.json.key, w("/people?q=via")).then((r) => r.json()) as { items: unknown[] }).items).toHaveLength(1);
  });

  it("confines keys to their workspace and role, and honours revocation", async () => {
    const other = await createWorkspace(admin, "Other");
    const viewer = await api(w("/api-keys"), { body: { name: "Read only", role: "viewer" }, session: admin });
    const key = viewer.json.key as string;
    expect((await bearer(key, `/w/${other}/people`)).status).toBe(403);
    expect((await bearer(key, "/me")).status).toBe(403);
    expect((await bearer(key, w("/people"), { method: "POST", body: JSON.stringify({ first_name: "x" }) })).status).toBe(403);
    expect((await bearer(key, w("/webhooks"))).status).toBe(403);
    expect((await bearer(key, w("/people"))).status).toBe(200);

    expect((await api(w(`/api-keys/${viewer.json.id}`), { method: "DELETE", session: admin })).status).toBe(204);
    expect((await bearer(key, w("/people"))).status).toBe(401);
    expect((await bearer("crm_" + "x".repeat(43), w("/people"))).status).toBe(401);
  });

  it("publishes an OpenAPI document", async () => {
    const res = await api("/openapi.json");
    expect(res.status).toBe(200);
    expect(res.json.openapi).toBe("3.1.0");
    expect(res.json.paths["/w/{workspace_id}/people"].post.requestBody).toBeTruthy();
  });
});

describe("webhooks", () => {
  it("rejects unsafe URLs", async () => {
    for (const url of ["http://example.com/hook", "https://127.0.0.1/hook", "https://localhost/hook", "https://[::1]/hook", "https://169.254.169.254/latest"]) {
      const r = await api(w("/webhooks"), { body: { url, events: ["*"] }, session: admin });
      expect(r.status, url).toBe(422);
    }
    expect(isSafeOutboundUrl("https://hooks.example.com/x")).toBe(true);
    expect(isSafeOutboundUrl("https://user:pw@hooks.example.com/x")).toBe(false);
    expect(isSafeOutboundUrl("https://hooks.example.com:22/x")).toBe(false);
  });

  it("delivers signed events through the outbox and queue", async () => {
    const received: { headers: Headers; body: string }[] = [];
    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith("https://hooks.example.com/")) {
        received.push({ headers: new Headers(init?.headers), body: String(init?.body) });
        return new Response("ok");
      }
      return realFetch(input, init);
    });

    const hook = await api(w("/webhooks"), { body: { url: "https://hooks.example.com/crm", events: ["deals.created", "deals.stage_changed"] }, session: admin });
    expect(hook.status).toBe(201);
    const secret = hook.json.secret as string;
    expect(secret).toMatch(/^whsec_/);

    const deal = await api(w("/deals"), { body: { name: "Webhook deal", amount_minor: 1000 }, session: admin });
    const delivery = await waitFor(async () => received.find((r) => r.headers.get("x-crm-event") === "deals.created"));
    const payload = JSON.parse(delivery.body);
    expect(payload.record.id).toBe(deal.json.id);
    expect(payload.record.name).toBe("Webhook deal");

    // Signature verifies with the secret shown at creation.
    const [, t, v1] = /^t=(\d+),v1=([0-9a-f]+)$/.exec(delivery.headers.get("x-crm-signature")!)!;
    expect(await signPayload(secret, Number(t), delivery.body)).toBe(v1);

    // Events not subscribed to are not sent.
    await api(w(`/deals/${deal.json.id}`), { method: "PATCH", body: { name: "Renamed" }, session: admin });
    const won = (await api(w("/pipelines"), { session: admin })).json.items[0].stages.find((s: { kind: string }) => s.kind === "won");
    await api(w(`/deals/${deal.json.id}`), { method: "PATCH", body: { stage_id: won.id }, session: admin });
    const stage = await waitFor(async () => received.find((r) => r.headers.get("x-crm-event") === "deals.stage_changed"));
    expect(JSON.parse(stage.body).changes.to).toBe(won.id);
    expect(received.some((r) => r.headers.get("x-crm-event") === "deals.updated")).toBe(false);

    const list = await waitFor(async () => {
      const l = await api(w("/webhooks"), { session: admin });
      return l.json.items[0].last_status === 200 && l.json;
    });
    expect(JSON.stringify(list)).not.toContain(secret);
  });

  it("treats 4xx as permanent, retries 5xx, and never follows redirects", async () => {
    const msg = {
      kind: "webhook" as const,
      workspace_id: wid,
      webhook_id: "x",
      url: "https://hooks.example.com/y",
      secret: "whsec_test",
      event: { id: "evt_1", type: "ping", occurred_at: "", workspace_id: wid, object_id: null, actor_id: null, changes: {}, record: null },
    };
    const spy = vi.spyOn(globalThis, "fetch");
    spy.mockResolvedValueOnce(new Response("", { status: 410 }));
    expect(await post(msg)).toMatchObject({ ok: false, permanent: true });
    spy.mockResolvedValueOnce(new Response("", { status: 503 }));
    expect(await post(msg)).toMatchObject({ ok: false, permanent: false });
    spy.mockResolvedValueOnce(new Response("", { status: 302, headers: { location: "https://169.254.169.254/" } }));
    expect((await post(msg)).ok).toBe(false);
    expect((spy.mock.calls[2][1] as RequestInit).redirect).toBe("manual");
  });
});

describe("automations", () => {
  it("runs immediate actions when a deal is created", async () => {
    const me = await api("/me", { session: admin });
    const auto = await api(w("/automations"), {
      body: {
        name: "Kick-off task",
        trigger: { type: "record_created", object_type: "deals" },
        actions: [
          { type: "create_task", title: "Book discovery call for {{name}}", due_in_days: 1, assign_to: "owner" },
        ],
      },
      session: admin,
    });
    expect(auto.status).toBe(201);
    const deal = await api(w("/deals"), { body: { name: "Initech renewal", owner_id: me.json.user.id }, session: admin });
    const task = await waitFor(async () => {
      const d = await api(w(`/deals/${deal.json.id}`), { session: admin });
      return d.json.related.tasks.find((t: { title: string }) => t.title === "Book discovery call for Initech renewal");
    });
    expect(task.assignee_id).toBe(me.json.user.id);
    const list = await waitFor(async () => {
      const l = await api(w("/automations"), { session: admin });
      return l.json.items.find((a: { id: string; run_count: number }) => a.id === auto.json.id && a.run_count === 1);
    });
    expect(list.last_error).toBeNull();
    await api(w(`/automations/${auto.json.id}`), { method: "DELETE", session: admin });
  });

  it("runs delayed actions through a Workflow only if the deal is still in the stage", async () => {
    await using workflows = await introspectWorkflow(env.AUTOMATIONS);
    await workflows.modifyAll(async (m) => {
      await m.disableSleeps();
    });

    const stages = (await api(w("/pipelines"), { session: admin })).json.items[0].stages;
    const proposal = stages.find((s: { name: string }) => s.name === "Proposal");
    const negotiation = stages.find((s: { name: string }) => s.name === "Negotiation");
    const auto = await api(w("/automations"), {
      body: {
        name: "Proposal follow-up",
        trigger: { type: "stage_changed", stage_id: proposal.id },
        delay_minutes: 3 * 24 * 60,
        actions: [{ type: "create_task", title: "Chase proposal: {{name}}", due_in_days: 0, assign_to: "actor" }],
      },
      session: admin,
    });
    expect(auto.status).toBe(201);

    const stays = await api(w("/deals"), { body: { name: "Stays put" }, session: admin });
    const moves = await api(w("/deals"), { body: { name: "Moves on" }, session: admin });
    await api(w(`/deals/${stays.json.id}`), { method: "PATCH", body: { stage_id: proposal.id }, session: admin });
    await api(w(`/deals/${moves.json.id}`), { method: "PATCH", body: { stage_id: proposal.id }, session: admin });
    await api(w(`/deals/${moves.json.id}`), { method: "PATCH", body: { stage_id: negotiation.id }, session: admin });

    const instances = await waitFor(async () => {
      const all = await workflows.get();
      return all.length >= 2 && all;
    });
    for (const i of instances) await i.waitForStatus("complete");

    const stayed = await api(w(`/deals/${stays.json.id}`), { session: admin });
    expect(stayed.json.related.tasks.map((t: { title: string }) => t.title)).toContain("Chase proposal: Stays put");
    const moved = await api(w(`/deals/${moves.json.id}`), { session: admin });
    expect(moved.json.related.tasks).toHaveLength(0);
  });

  it("validates automation definitions", async () => {
    const bad = await api(w("/automations"), {
      body: { name: "x", trigger: { type: "stage_changed", stage_id: "01ARZ3NDEKTSV4RRFFQ69G5FAV" }, actions: [{ type: "create_task", title: "t" }] },
      session: admin,
    });
    expect(bad.status).toBe(422);
    const noActions = await api(w("/automations"), { body: { name: "x", trigger: { type: "deal_won" }, actions: [] }, session: admin });
    expect(noActions.status).toBe(422);
  });
});

describe("duplicates and merge", () => {
  it("finds same-name people at the same company and merges them", async () => {
    const co = await api(w("/companies"), { body: { name: "Dupe Co" }, session: admin });
    const a = await api(w("/people"), { body: { first_name: "Jane", last_name: "Doe", company_id: co.json.id, email: "jane@dupe.example" }, session: admin });
    const b = await api(w("/people"), { body: { first_name: "jane", last_name: "doe", company_id: co.json.id, phone: "+1 555 0100" }, session: admin });
    const deal = await api(w("/deals"), { body: { name: "Dupe deal", person_id: b.json.id }, session: admin });
    await api(w("/notes"), { body: { target_type: "people", target_id: b.json.id, body: "Note on the duplicate" }, session: admin });

    const dups = await api(w("/duplicates/people"), { session: admin });
    const group = dups.json.groups.find((g: { id: string }[]) => g.some((p) => p.id === a.json.id));
    expect(group.map((p: { id: string }) => p.id).sort()).toEqual([a.json.id, b.json.id].sort());

    const merged = await api(w(`/people/${a.json.id}/merge`), { body: { duplicate_id: b.json.id }, session: admin });
    expect(merged.status).toBe(200);
    expect(merged.json.phone).toBe("+1 555 0100");
    expect(merged.json.email).toBe("jane@dupe.example");
    expect(merged.json.related.deals.map((d: { id: string }) => d.id)).toContain(deal.json.id);
    const tl = await api(w(`/people/${a.json.id}/timeline`), { session: admin });
    expect(tl.json.items.some((x: { body: string }) => x.body === "Note on the duplicate")).toBe(true);
    expect((await api(w(`/people/${b.json.id}`), { session: admin })).json.deleted_at).toBeTypeOf("number");
  });
});

describe("sending email from the CRM", () => {
  it("sends to a person and logs it on their timeline", async () => {
    const p = await api(w("/people"), { body: { first_name: "Mail", email: "mail@customer.example" }, session: admin });
    const sent = await api(w("/emails"), { body: { person_id: p.json.id, subject: "Quick question", body: "Do you have 10 minutes?" }, session: admin });
    expect(sent.status).toBe(201);
    expect(sent.json.direction).toBe("outbound");
    const tl = await api(w(`/people/${p.json.id}/timeline`), { session: admin });
    expect(tl.json.items[0].subject).toBe("Quick question");

    const noEmail = await api(w("/people"), { body: { first_name: "NoMail" }, session: admin });
    expect((await api(w("/emails"), { body: { person_id: noEmail.json.id, subject: "x", body: "y" }, session: admin })).status).toBe(422);
  });
});
