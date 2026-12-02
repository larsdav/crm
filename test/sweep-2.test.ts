/**
 * Follow-ups to the December 2026 sweep: tasks travel to the trash with their record, column
 * sorts, saved views that keep every filter, and inbound email retried instead of bounced.
 */
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { receiveEmail, retryInboundEmail } from "../src/worker/email/inbound";
import { api, createWorkspace, type Session, signIn, uniqueEmail } from "./helpers";

let s: Session;
let wid: string;
const w = (p: string) => `/w/${wid}${p}`;

beforeAll(async () => {
  s = await signIn(uniqueEmail("sweep2"));
  wid = await createWorkspace(s, "Sweep Two Co");
});

describe("tasks on trashed records", () => {
  it("go to the trash with the record (off Today and the task list) and come back when it's restored", async () => {
    const deal = (await api(w("/deals"), { body: { name: "Trash me" }, session: s })).json;
    const task = (await api(w("/tasks"), { body: { title: "Call about trashed deal", related_type: "deals", related_id: deal.id, due_at: Date.now() - 60_000 }, session: s })).json;
    const other = (await api(w("/tasks"), { body: { title: "Unrelated task" }, session: s })).json;
    const open = async () => (await api(w("/tasks?status=open"), { session: s })).json.items.map((t: any) => t.id);
    expect(await open()).toContain(task.id);

    expect((await api(w(`/deals/${deal.id}`), { method: "DELETE", session: s })).status).toBe(204);
    expect(await open()).not.toContain(task.id);
    expect(await open()).toContain(other.id);
    expect(JSON.stringify((await api(w("/today"), { session: s })).json)).not.toContain("Call about trashed deal");
    // Listed in the trash with its deal, not as a separate item.
    const trash = (await api(w("/trash"), { session: s })).json.items.map((x: any) => x.id);
    expect(trash).toContain(deal.id);
    expect(trash).not.toContain(task.id);

    expect((await api(w(`/deals/${deal.id}/restore`), { method: "POST", session: s })).status).toBe(200);
    expect(await open()).toContain(task.id);
  });

  it("restoring a record doesn't bring back a task that was deleted on its own earlier", async () => {
    const co = (await api(w("/companies"), { body: { name: "Restore Co" }, session: s })).json;
    const gone = (await api(w("/tasks"), { body: { title: "Deleted first", related_type: "companies", related_id: co.id }, session: s })).json;
    await api(w(`/tasks/${gone.id}`), { method: "DELETE", session: s });
    await new Promise((r) => setTimeout(r, 5));
    await api(w(`/companies/${co.id}`), { method: "DELETE", session: s });
    await api(w(`/companies/${co.id}/restore`), { method: "POST", session: s });
    expect((await api(w("/tasks?status=all"), { session: s })).json.items.map((t: any) => t.id)).not.toContain(gone.id);
  });
});

describe("column sorts", () => {
  it("sorts deals by amount and close date in both directions, and refuses sorts a type doesn't have", async () => {
    for (const [name, amount, close] of [["Small", 100, "2027-03-01"], ["Big", 900, "2027-01-01"], ["Mid", 500, null]] as const) {
      await api(w("/deals"), { body: { name: `Sort ${name}`, amount_minor: amount, close_date: close }, session: s });
    }
    const names = async (sort: string) =>
      (await api(w(`/deals?q=Sort&sort=${sort}`), { session: s })).json.items.map((d: any) => d.name);
    expect(await names("amount_desc")).toEqual(["Sort Big", "Sort Mid", "Sort Small"]);
    expect(await names("amount_asc")).toEqual(["Sort Small", "Sort Mid", "Sort Big"]);
    expect(await names("close_date_asc")).toEqual(["Sort Big", "Sort Small", "Sort Mid"]);
    expect(await names("name_desc")).toEqual(["Sort Small", "Sort Mid", "Sort Big"]);
    expect((await api(w("/people?sort=amount_desc"), { session: s })).status).toBe(422);
    expect((await api(w("/people?sort=activity_desc"), { session: s })).status).toBe(200);
  });
});

describe("saved views", () => {
  it("keep the tag and quiet filters, and store 'me' rather than a person", async () => {
    const tag = (await api(w("/tags"), { body: { name: "Hot" }, session: s })).json;
    const created = await api(w("/views"), {
      body: { object_type: "people", name: "My hot quiet people", config: { owner_id: "me", tag_id: tag.id, stale_days: 14, filters: [] } },
      session: s,
    });
    expect(created.status).toBe(201);
    const views = (await api(w("/views?object_type=people"), { session: s })).json.items;
    expect(views.find((v: any) => v.id === created.json.id).config).toMatchObject({ owner_id: "me", tag_id: tag.id, stale_days: 14 });
  });
});

describe("inbound email", () => {
  it("keeps a message it couldn't process and retries it from the queue instead of bouncing it", async () => {
    const me = await api("/me", { session: s });
    const inbound = me.json.workspaces.find((x: any) => x.id === wid).inbound_address as string;
    const raw = [`From: ${s.email}`, "To: buyer@retry.example", "Subject: Retry me", `Message-ID: <retry-${Date.now()}@seller>`, "", "Hello"].join("\r\n");
    const bytes = new TextEncoder().encode(raw);
    const domain = s.email.split("@")[1];
    const auth = `mx.cloudflare.net; dkim=pass header.d=${domain}; spf=pass smtp.mailfrom=${s.email}`;
    let rejected: string | null = null;
    const queued: unknown[] = [];
    // A storage outage on the first attempt: the archive write fails.
    const broken = {
      ...env,
      FILES: { ...env.FILES, put: (key: string, ...rest: unknown[]) => (key.startsWith("emails/") ? Promise.reject(new Error("R2 down")) : (env.FILES.put as any)(key, ...rest)) },
      JOBS: { send: async (m: unknown) => void queued.push(m) },
    } as unknown as Env;
    await receiveEmail(
      { from: s.email, to: inbound, raw: new Response(bytes).body!, rawSize: bytes.length, headers: new Headers({ "authentication-results": auth }), setReject: (r: string) => (rejected = r) } as unknown as ForwardableEmailMessage,
      broken,
    );
    expect(rejected).toBeNull(); // not bounced
    expect(queued).toEqual([{ kind: "inbound", key: expect.stringMatching(/^inbound-retry\//) }]);
    const key = (queued[0] as { key: string }).key;
    // The queue retries once storage is back: the email is logged and the kept copy removed.
    await retryInboundEmail(env, key);
    expect(await env.FILES.get(key)).toBeNull();
    const people = (await api(w("/people?q=buyer"), { session: s })).json.items;
    expect(people.map((p: any) => p.email)).toContain("buyer@retry.example");
  });
});
