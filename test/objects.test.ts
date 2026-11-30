import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { api, createWorkspace, ORIGIN, type Session, signIn, uniqueEmail } from "./helpers";

let owner: Session;
let viewer: Session;
let wid: string;
const w = (p: string) => `/w/${wid}${p}`;

beforeAll(async () => {
  owner = await signIn(uniqueEmail("obj"));
  wid = await createWorkspace(owner, "Custom objects");
  const viewerEmail = uniqueEmail("objviewer");
  const inv = await api(w("/invites"), { body: { email: viewerEmail, role: "viewer" }, session: owner });
  viewer = await signIn(viewerEmail);
  const token = new URL(inv.json.dev_link).hash.replace("#token=", "");
  const accepted = await api("/invites/accept", { body: { token }, session: viewer });
  expect(accepted.status).toBe(200);
});

describe("custom objects", () => {
  let projects: string;
  let company: string;
  let person: string;

  it("lets admins define an object type, and blocks everyone else", async () => {
    const denied = await api(w("/objects"), { body: { singular: "Project", plural: "Projects" }, session: viewer });
    expect(denied.status).toBe(403);
    const res = await api(w("/objects"), { body: { singular: "Project", plural: "Projects", icon: "📁", links: { companies: true, people: true } }, session: owner });
    expect(res.status).toBe(201);
    expect(res.json).toMatchObject({ singular: "Project", plural: "Projects", icon: "📁", link_companies: 1, link_people: 1, link_deals: 0 });
    projects = res.json.id;
    const dup = await api(w("/objects"), { body: { singular: "project", plural: "projects" }, session: owner });
    expect(dup.status).toBe(409);
    const list = await api(w("/objects"), { session: viewer });
    expect(list.json.items.map((o: any) => o.plural)).toEqual(["Projects"]);
  });

  it("renames without resetting links or icon", async () => {
    const res = await api(w(`/objects/${projects}`), { method: "PATCH", body: { plural: "Client projects" }, session: owner });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ plural: "Client projects", icon: "📁", link_companies: 1, link_people: 1 });
  });

  it("validates custom fields per object type", async () => {
    const f = await api(w("/fields"), { body: { object_type: projects, label: "Phase", type: "select", options: ["Scoping", "Build", "Live"] }, session: owner });
    expect(f.status).toBe(201);
    const budget = await api(w("/fields"), { body: { object_type: projects, label: "Budget", type: "number" }, session: owner });
    expect(budget.status).toBe(201);
    const bogus = await api(w("/fields"), { body: { object_type: "01ARZ3NDEKTSV4RRFFQ69G5FAV", label: "X", type: "text" }, session: owner });
    expect(bogus.status).toBe(404);

    company = (await api(w("/companies"), { body: { name: "Globex", domain: "globex.example" }, session: owner })).json.id;
    person = (await api(w("/people"), { body: { first_name: "Hank", email: "hank@globex.example", company_id: company }, session: owner })).json.id;

    const bad = await api(w("/records"), { body: { object_id: projects, name: "Rollout", custom: { phase: "Nope" } }, session: owner });
    expect(bad.status).toBe(422);
    // A people field can't be set on a project.
    const wrongScope = await api(w("/records"), { body: { object_id: projects, name: "Rollout", custom: { nickname: "x" } }, session: owner });
    expect(wrongScope.status).toBe(422);
  });

  let rollout: string;
  it("creates, links, lists and searches records", async () => {
    const res = await api(w("/records"), {
      body: { object_id: projects, name: "Globex rollout", company_id: company, person_id: person, custom: { phase: "Build", budget: 25000 } },
      session: owner,
    });
    expect(res.status).toBe(201);
    expect(res.json).toMatchObject({ name: "Globex rollout", company_name: "Globex", person_name: "Hank", object_plural: "Client projects", custom: { phase: "Build", budget: 25000 } });
    rollout = res.json.id;

    // Links the object doesn't allow are refused.
    const deal = (await api(w("/deals"), { body: { name: "Globex expansion", company_id: company }, session: owner })).json.id;
    const noDeal = await api(w("/records"), { body: { object_id: projects, name: "X", deal_id: deal }, session: owner });
    expect(noDeal.status).toBe(422);
    expect(noDeal.json.detail).toMatch(/can't be linked to deals/);

    // Other object types' records stay separate.
    const other = (await api(w("/objects"), { body: { singular: "Contract", plural: "Contracts", links: { deals: true } }, session: owner })).json.id;
    const contract = await api(w("/records"), { body: { object_id: other, name: "MSA 2027", deal_id: deal }, session: owner });
    expect(contract.status).toBe(201);
    expect(contract.json.deal_name).toBe("Globex expansion");

    const list = await api(w(`/records?object_id=${projects}`), { session: viewer });
    expect(list.json.items.map((r: any) => r.name)).toEqual(["Globex rollout"]);

    const co = await api(w(`/companies/${company}`), { session: owner });
    expect(co.json.related.records.map((r: any) => r.name)).toEqual(["Globex rollout"]);
    const dealPage = await api(w(`/deals/${deal}`), { session: owner });
    expect(dealPage.json.related.records.map((r: any) => r.name)).toEqual(["MSA 2027"]);

    const search = await api(w("/search?q=rollout"), { session: owner });
    expect(search.json.items.find((i: any) => i.object_id === rollout)?.target).toBe(`records:${rollout}`);
  });

  it("supports edits with versions, notes, tasks and timeline", async () => {
    const cur = await api(w(`/records/${rollout}`), { session: owner });
    const changeType = await api(w(`/records/${rollout}`), { method: "PATCH", body: { object_id: "01ARZ3NDEKTSV4RRFFQ69G5FAV" }, session: owner });
    expect(changeType.status).toBe(422);
    const ok = await api(w(`/records/${rollout}`), { method: "PATCH", body: { custom: { phase: "Live" } }, headers: { "if-match": `"${cur.json.version}"` }, session: owner });
    expect(ok.status).toBe(200);
    expect(ok.json.custom).toEqual({ phase: "Live", budget: 25000 });
    const stale = await api(w(`/records/${rollout}`), { method: "PATCH", body: { name: "Old" }, headers: { "if-match": `"${cur.json.version}"` }, session: owner });
    expect(stale.status).toBe(409);
    const viewerEdit = await api(w(`/records/${rollout}`), { method: "PATCH", body: { name: "Nope" }, session: viewer });
    expect(viewerEdit.status).toBe(403);

    const note = await api(w("/notes"), { body: { target_type: "records", target_id: rollout, body: "Kickoff went well" }, session: owner });
    expect(note.status).toBe(201);
    const tl = await api(w(`/records/${rollout}/timeline`), { session: owner });
    expect(tl.json.items[0].body).toBe("Kickoff went well");
    // Notes roll up to the linked company.
    const coTl = await api(w(`/companies/${company}/timeline`), { session: owner });
    expect(coTl.json.items.some((a: any) => a.body === "Kickoff went well")).toBe(true);

    const task = await api(w("/tasks"), { body: { title: "Send go-live checklist", related_type: "records", related_id: rollout }, session: owner });
    expect(task.status).toBe(201);
    const full = await api(w(`/records/${rollout}`), { session: owner });
    expect(full.json.related.tasks.map((t: any) => t.title)).toEqual(["Send go-live checklist"]);
  });

  it("deletes and restores records", async () => {
    expect((await api(w(`/records/${rollout}`), { method: "DELETE", session: owner })).status).toBe(204);
    expect((await api(w(`/records?object_id=${projects}`), { session: owner })).json.items).toEqual([]);
    expect((await api(w(`/records/${rollout}/restore`), { method: "POST", session: owner })).status).toBe(200);
    expect((await api(w(`/records?object_id=${projects}`), { session: owner })).json.items).toHaveLength(1);
  });

  it("keeps links consistent when people are merged or erased", async () => {
    const dupe = (await api(w("/people"), { body: { first_name: "Hank", last_name: "Scorpio", company_id: company }, session: owner })).json.id;
    await api(w(`/records/${rollout}`), { method: "PATCH", body: { person_id: dupe }, session: owner });
    const merged = await api(w(`/people/${person}/merge`), { body: { duplicate_id: dupe }, session: owner });
    expect(merged.status).toBe(200);
    expect((await api(w(`/records/${rollout}`), { session: owner })).json.person_id).toBe(person);
    expect((await api(w(`/people/${person}/erase`), { method: "POST", session: owner })).status).toBe(200);
    const after = await api(w(`/records/${rollout}`), { session: owner });
    expect(after.json.person_id).toBeNull();
  });

  it("is readable by AI agents over MCP", async () => {
    const key = (await api(w("/api-keys"), { body: { name: "Agent", role: "viewer" }, session: owner })).json.key;
    const call = async (name: string, args: unknown) => {
      const res = await exports.default.fetch(`${ORIGIN}/api${w("/mcp")}`, {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      return (await res.json<any>()).result.structuredContent;
    };
    const defs = await call("list_custom_objects", {});
    expect(defs.items.map((o: any) => o.plural)).toContain("Client projects");
    const recs = await call("list_records", { type: "records", object_id: projects });
    expect(recs.items.map((r: any) => r.name)).toEqual(["Globex rollout"]);
    const one = await call("get_record", { type: "records", id: rollout });
    expect(one.record.name).toBe("Globex rollout");
    expect(one.timeline[0].body).toBe("Kickoff went well");
  });

  it("deleting an object type hides its records, fields and search hits", async () => {
    const del = await api(w(`/objects/${projects}`), { method: "DELETE", session: owner });
    expect(del.status).toBe(200);
    expect(del.json.records).toBe(1);
    expect((await api(w("/objects"), { session: owner })).json.items.map((o: any) => o.plural)).toEqual(["Contracts"]);
    expect((await api(w(`/records/${rollout}`), { session: owner })).json.deleted_at).toBeTruthy();
    expect((await api(w(`/companies/${company}`), { session: owner })).json.related.records).toEqual([]);
    expect((await api(w("/search?q=rollout"), { session: owner })).json.items.filter((i: any) => i.object_id === rollout)).toEqual([]);
  });

  it("caps the number of object types", async () => {
    let last = 0;
    for (let i = 0; i < 20; i++) last = (await api(w("/objects"), { body: { singular: `Thing${i}`, plural: `Things${i}` }, session: owner })).status;
    expect(last).toBe(422);
  });
});

describe("custom objects: import, automations, search labels", () => {
  let props: string;
  let other: string;
  let wid2: string;
  const w2 = (p: string) => `/w/${wid2}${p}`;
  beforeAll(async () => {
    wid2 = await createWorkspace(owner, "Custom objects 2");
    props = (await api(w2("/objects"), { body: { singular: "Property", plural: "Properties", links: { companies: true } }, session: owner })).json.id;
    other = (await api(w2("/objects"), { body: { singular: "Ticket", plural: "Tickets" }, session: owner })).json.id;
    await api(w2("/fields"), { body: { object_type: props, label: "Square feet", type: "number" }, session: owner });
    await api(w2("/fields"), { body: { object_type: props, label: "Status", type: "select", options: ["Listed", "Sold"] }, session: owner });
    await api(w2("/fields"), { body: { object_type: props, label: "Listed on", type: "date" }, session: owner });
    await api(w2("/fields"), { body: { object_type: props, label: "Pool", type: "checkbox" }, session: owner });
  });

  it("imports CSV rows into a custom object, converting values and linking companies", async () => {
    expect((await api(w2("/import/records"), { body: { rows: [{ name: "x" }] }, session: owner })).status).toBe(422);
    const r = await api(w2(`/import/records?object_id=${props}`), {
      body: {
        rows: [
          { name: "12 Elm St", company: "Elm Holdings", "custom.square_feet": "1,200", "custom.status": "sold", "custom.listed_on": "2026-03-01", "custom.pool": "yes" },
          { name: "9 Oak Ave", "custom.square_feet": "lots" },
          { name: "", "custom.status": "Listed" },
        ],
      },
      session: owner,
    });
    expect(r.status).toBe(200);
    expect(r.json.created).toBe(1);
    expect(r.json.skipped.map((s: any) => s.index)).toEqual([1, 2]);
    const rec = (await api(w2(`/records?object_id=${props}`), { session: owner })).json.items[0];
    expect(rec).toMatchObject({ name: "12 Elm St", company_name: "Elm Holdings", custom: { square_feet: 1200, status: "Sold", listed_on: "2026-03-01", pool: true } });
  });

  it("runs automations when a record of that custom object is created", async () => {
    const auto = await api(w2("/automations"), {
      body: {
        name: "New property follow-up",
        trigger: { type: "record_created", object_type: "records", object_id: props },
        actions: [{ type: "create_task", title: "Photograph {{name}}", due_in_days: 2, assign_to: "unassigned" }],
      },
      session: owner,
    });
    expect(auto.status).toBe(201);
    const prop = (await api(w2("/records"), { body: { object_id: props, name: "77 Pine Rd" }, session: owner })).json;
    await api(w2("/records"), { body: { object_id: other, name: "Ticket that must not trigger" }, session: owner });
    let tasks: any[] = [];
    for (let i = 0; i < 50 && !tasks.length; i++) {
      await new Promise((r) => setTimeout(r, 100));
      tasks = (await api(w2(`/records/${prop.id}`), { session: owner })).json.related.tasks;
    }
    expect(tasks.map((t: any) => t.title)).toEqual(["Photograph 77 Pine Rd"]);
    const all = (await api(w2("/tasks?status=all"), { session: owner })).json.items.map((t: any) => t.title);
    expect(all.filter((t: string) => t.startsWith("Photograph"))).toEqual(["Photograph 77 Pine Rd"]);
  });

  it("labels search results with the custom object's name", async () => {
    const hits = (await api(w2("/search?q=pine"), { session: owner })).json.items;
    expect(hits.find((h: any) => h.object_type === "records")).toMatchObject({ title: "77 Pine Rd", kind: "Property" });
  });
});
