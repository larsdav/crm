import { beforeAll, describe, expect, it } from "vitest";
import { api, createWorkspace, type Session, signIn, uniqueEmail } from "./helpers";

let s: Session;
let wid: string;
const w = (p: string) => `/w/${wid}${p}`;

beforeAll(async () => {
  s = await signIn(uniqueEmail("rep"));
  wid = await createWorkspace(s);
});

describe("records", () => {
  it("creates a company and person, links them, and returns joined data", async () => {
    const co = await api(w("/companies"), { body: { name: "Globex", domain: "Globex.com" }, session: s });
    expect(co.status).toBe(201);
    expect(co.json.domain).toBe("globex.com");

    const p = await api(w("/people"), {
      body: { first_name: "Hank", last_name: "Scorpio", email: "HANK@globex.com", company_id: co.json.id },
      session: s,
    });
    expect(p.status).toBe(201);
    expect(p.json.email).toBe("hank@globex.com");
    expect(p.json.company_name).toBe("Globex");

    const company = await api(w(`/companies/${co.json.id}`), { session: s });
    expect(company.json.related.people).toHaveLength(1);
  });

  it("rejects duplicates at the door (same email / same domain)", async () => {
    await api(w("/people"), { body: { first_name: "A", email: "dup@initech.com" }, session: s });
    const dup = await api(w("/people"), { body: { first_name: "B", email: "DUP@initech.com" }, session: s });
    expect(dup.status).toBe(409);
    await api(w("/companies"), { body: { name: "Initech", domain: "initech.com" }, session: s });
    expect((await api(w("/companies"), { body: { name: "Initech 2", domain: "initech.com" }, session: s })).status).toBe(409);
  });

  it("validates input with clear messages", async () => {
    const bad = await api(w("/people"), { body: { first_name: "", email: "not-an-email" }, session: s });
    expect(bad.status).toBe(422);
    expect(bad.json.errors.length).toBeGreaterThan(0);
    const badRef = await api(w("/people"), { body: { first_name: "X", company_id: "01ARZ3NDEKTSV4RRFFQ69G5FAV" }, session: s });
    expect(badRef.status).toBe(422);
  });

  it("uses optimistic concurrency to prevent lost updates", async () => {
    const p = await api(w("/people"), { body: { first_name: "Version" }, session: s });
    const ok = await api(w(`/people/${p.json.id}`), {
      method: "PATCH",
      body: { title: "CEO" },
      headers: { "if-match": `"${p.json.version}"` },
      session: s,
    });
    expect(ok.status).toBe(200);
    expect(ok.json.version).toBe(p.json.version + 1);
    const stale = await api(w(`/people/${p.json.id}`), {
      method: "PATCH",
      body: { title: "CTO" },
      headers: { "if-match": `"${p.json.version}"` },
      session: s,
    });
    expect(stale.status).toBe(409);
  });

  it("soft-deletes and restores", async () => {
    const c = await api(w("/companies"), { body: { name: "Temp Co" }, session: s });
    expect((await api(w(`/companies/${c.json.id}`), { method: "DELETE", session: s })).status).toBe(204);
    const list = await api(w("/companies?q=temp"), { session: s });
    expect(list.json.items.find((i: any) => i.id === c.json.id)).toBeUndefined();
    expect((await api(w(`/companies/${c.json.id}/restore`), { method: "POST", session: s })).status).toBe(200);
  });

  it("paginates with stable cursors", async () => {
    const fresh = await createWorkspace(s, "Paging");
    for (let i = 0; i < 7; i++) await api(`/w/${fresh}/companies`, { body: { name: `Co ${i}` }, session: s });
    const seen = new Set<string>();
    let cursor: string | null = null;
    do {
      const qs: string = `?limit=3&sort=name_asc${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
      const page = await api(`/w/${fresh}/companies${qs}`, { session: s });
      for (const item of page.json.items) seen.add(item.id);
      cursor = page.json.next_cursor;
    } while (cursor);
    expect(seen.size).toBe(7);
  });
});

describe("deals and pipeline", () => {
  it("seeds a default pipeline and logs stage changes on the timeline", async () => {
    const pipes = await api(w("/pipelines"), { session: s });
    const pipeline = pipes.json.items[0];
    expect(pipeline.stages.map((x: any) => x.name)).toContain("Won");

    const deal = await api(w("/deals"), { body: { name: "Big deal", amount_minor: 500000, currency: "USD" }, session: s });
    expect(deal.status).toBe(201);
    expect(deal.json.stage_name).toBe("Lead");

    const won = pipeline.stages.find((x: any) => x.kind === "won");
    const moved = await api(w(`/deals/${deal.json.id}`), { method: "PATCH", body: { stage_id: won.id }, session: s });
    expect(moved.json.stage_kind).toBe("won");
    expect(moved.json.closed_at).toBeTypeOf("number");

    const tl = await api(w(`/deals/${deal.json.id}/timeline`), { session: s });
    expect(tl.json.items[0].subject).toBe("Stage changed from Lead to Won");
  });

  it("rejects a stage from another pipeline", async () => {
    const created = await api(w("/pipelines"), {
      body: { name: "Renewals", stages: [{ name: "Upcoming" }, { name: "Renewed", kind: "won", probability: 100 }] },
      session: s,
    });
    expect(created.status).toBe(201);
    const pipes = await api(w("/pipelines"), { session: s });
    const renewalStage = pipes.json.items.find((p: any) => p.name === "Renewals").stages[0];
    const deal = await api(w("/deals"), { body: { name: "Mismatch" }, session: s });
    const bad = await api(w(`/deals/${deal.json.id}`), { method: "PATCH", body: { stage_id: renewalStage.id }, session: s });
    expect(bad.status).toBe(422);
  });
});

describe("notes, tasks, search, today", () => {
  it("adds a note to a person and rolls it up to the company timeline", async () => {
    const co = await api(w("/companies"), { body: { name: "Umbrella", domain: "umbrella.example" }, session: s });
    const p = await api(w("/people"), { body: { first_name: "Alice", company_id: co.json.id }, session: s });
    const note = await api(w("/notes"), {
      body: { target_type: "people", target_id: p.json.id, body: "Discussed the quarterly renewal", type: "call" },
      session: s,
    });
    expect(note.status).toBe(201);
    const tl = await api(w(`/companies/${co.json.id}/timeline`), { session: s });
    expect(tl.json.items.some((a: any) => a.id === note.json.id)).toBe(true);
  });

  it("finds records and notes with full-text prefix search", async () => {
    await api(w("/people"), { body: { first_name: "Zebulon", last_name: "Quixote", email: "zq@lamancha.example" }, session: s });
    const r = await api(w("/search?q=zebu"), { session: s });
    expect(r.json.items[0].title).toBe("Zebulon Quixote");
    const byEmail = await api(w("/search?q=lamancha"), { session: s });
    expect(byEmail.json.items.length).toBeGreaterThan(0);
    const notes = await api(w("/search?q=quarterly renew"), { session: s });
    const noteHit = notes.json.items.find((i: any) => i.object_type === "activities");
    expect(noteHit.target).toMatch(/^people:/);
    // Hostile FTS syntax is neutralised.
    expect((await api(w(`/search?q=${encodeURIComponent('"a" OR NEAR(b')}`), { session: s })).status).toBe(200);
  });

  it("puts overdue tasks on the Today view and completes them", async () => {
    const t = await api(w("/tasks"), { body: { title: "Call back Hank", due_at: Date.now() - 3 * 86_400_000 }, session: s });
    const today = await api(w("/today"), { session: s });
    expect(today.json.overdue.some((x: any) => x.id === t.json.id)).toBe(true);
    const done = await api(w(`/tasks/${t.json.id}`), { method: "PATCH", body: { done: true }, session: s });
    expect(done.json.done_at).toBeTypeOf("number");
    const after = await api(w("/today"), { session: s });
    expect(after.json.overdue.some((x: any) => x.id === t.json.id)).toBe(false);
  });
});

describe("custom fields", () => {
  it("defines typed custom fields and validates values", async () => {
    const f = await api(w("/fields"), {
      body: { object_type: "deals", label: "Lead source", type: "select", options: ["Inbound", "Referral"] },
      session: s,
    });
    expect(f.status).toBe(201);
    expect(f.json.key).toBe("lead_source");
    const ok = await api(w("/deals"), { body: { name: "Custom", custom: { lead_source: "Referral" } }, session: s });
    expect(ok.json.custom.lead_source).toBe("Referral");
    const bad = await api(w("/deals"), { body: { name: "Custom", custom: { lead_source: "Billboard" } }, session: s });
    expect(bad.status).toBe(422);
    const unknown = await api(w("/deals"), { body: { name: "Custom", custom: { nope: "x" } }, session: s });
    expect(unknown.status).toBe(422);
  });
});

describe("import and export", () => {
  it("imports people with company names, skipping duplicates and bad rows", async () => {
    const res = await api(w("/import/people"), {
      body: {
        rows: [
          { first_name: "Imp", last_name: "One", email: "imp1@wayne.example", company: "Wayne Enterprises" },
          { first_name: "Imp", last_name: "Two", email: "imp2@wayne.example", company: "wayne enterprises" },
          { first_name: "Dup", email: "imp1@wayne.example" },
          { first_name: "", email: "bad" },
        ],
      },
      session: s,
    });
    expect(res.status).toBe(200);
    expect(res.json.created).toBe(2);
    // The repeated email matches the person just imported: nothing blank to fill, so no duplicate and no change.
    expect(res.json.skipped.map((x: any) => x.index)).toEqual([3]);
    expect(res.json.updated).toBe(0);
    const cos = await api(w("/companies?q=wayne"), { session: s });
    expect(cos.json.items).toHaveLength(1);
  });

  it("re-importing updates people already in the CRM instead of duplicating them", async () => {
    const first = await api(w("/import/people"), { body: { rows: [{ first_name: "Re", email: "reimport@wayne.example" }] }, session: s });
    expect(first.json.created).toBe(1);
    // Default: fill in blank fields only.
    const fill = await api(w("/import/people"), { body: { rows: [{ first_name: "Changed", title: "CTO", email: "REIMPORT@wayne.example" }] }, session: s });
    expect(fill.json).toMatchObject({ created: 0, updated: 1 });
    let p = (await api(w("/people?q=reimport"), { session: s })).json.items;
    expect(p).toHaveLength(1);
    expect(p[0]).toMatchObject({ first_name: "Re", title: "CTO" });
    // Overwrite takes the file's values; skip leaves the record alone.
    expect((await api(w("/import/people?on_match=overwrite"), { body: { rows: [{ first_name: "Changed", email: "reimport@wayne.example" }] }, session: s })).json.updated).toBe(1);
    const skip = await api(w("/import/people?on_match=skip"), { body: { rows: [{ first_name: "Other", email: "reimport@wayne.example" }] }, session: s });
    expect(skip.json.skipped).toEqual([{ index: 0, reason: "Already in the CRM" }]);
    p = (await api(w("/people?q=reimport"), { session: s })).json.items;
    expect(p[0].first_name).toBe("Changed");
    // Companies match by domain, then by exact name.
    await api(w("/import/companies"), { body: { rows: [{ name: "Matchco", domain: "matchco.example" }] }, session: s });
    const co = await api(w("/import/companies"), { body: { rows: [{ name: "MatchCo Inc", domain: "matchco.example", industry: "Steel" }, { name: "matchco" }] }, session: s });
    expect(co.json).toMatchObject({ created: 0, updated: 1 });
  });

});
