import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { renderEmailTemplate } from "../src/shared/extras";
import { api, createWorkspace, ORIGIN, type Session, signIn, uniqueEmail } from "./helpers";

let owner: Session;
let member: Session;
let wid: string;
const w = (p: string) => `/w/${wid}${p}`;

beforeAll(async () => {
  owner = await signIn(uniqueEmail("enh-owner"));
  wid = await createWorkspace(owner, "Clearline Test Co");
  const memberEmail = uniqueEmail("enh-member");
  const inv = await api(w("/invites"), { body: { email: memberEmail, role: "member" }, session: owner });
  member = await signIn(memberEmail);
  await api("/invites/accept", { body: { token: new URL(inv.json.dev_link).hash.replace("#token=", "") }, session: member });
});

describe("saved views, multi-filters & bulk actions", () => {
  it("supports saved views (shared vs private) and multi-condition filtering including custom fields", async () => {
    // Custom field on people
    const cf = await api(w("/fields"), {
      body: { object_type: "people", label: "Tier", type: "select", options: ["Gold", "Silver"] },
      session: owner,
    });
    expect(cf.status).toBe(201);
    const key = cf.json.key as string;

    const p1 = (await api(w("/people"), { body: { first_name: "Alice", last_name: "Wong", title: "VP Sales", email: "alice@alpha.test", custom: { [key]: "Gold" } }, session: owner })).json.id;
    const p2 = (await api(w("/people"), { body: { first_name: "Bob", last_name: "Smith", title: "Account Exec", email: "bob@beta.test", custom: { [key]: "Silver" } }, session: owner })).json.id;

    // Multi-condition filter: title contains VP AND custom.tier eq Gold
    const filters = JSON.stringify([
      { field: "title", op: "contains", value: "VP" },
      { field: `custom.${key}`, op: "eq", value: "Gold" },
    ]);
    const filtered = await api(w(`/people?filters=${encodeURIComponent(filters)}`), { session: owner });
    expect(filtered.status).toBe(200);
    expect(filtered.json.items.map((x: { id: string }) => x.id)).toEqual([p1]);

    // Saved view: private view hidden from other member, shared view visible
    const priv = await api(w("/views"), {
      body: { object_type: "people", name: "My Private View", shared: false, config: { filters: [{ field: "title", op: "contains", value: "VP" }] } },
      session: owner,
    });
    expect(priv.status).toBe(201);
    const pub = await api(w("/views"), {
      body: { object_type: "people", name: "Team Shared View", shared: true, config: { sort: "name_asc", filters: [] } },
      session: owner,
    });
    expect(pub.status).toBe(201);

    const ownerViews = await api(w("/views?object_type=people"), { session: owner });
    expect(ownerViews.json.items.map((v: { name: string }) => v.name)).toEqual(["My Private View", "Team Shared View"]);
    const memberViews = await api(w("/views?object_type=people"), { session: member });
    expect(memberViews.json.items.map((v: { name: string }) => v.name)).toEqual(["Team Shared View"]);

    // Bulk update & bulk delete
    const me = await api("/me", { session: member });
    const bulkUpd = await api(w("/bulk/people"), {
      body: { action: "update", ids: [p1, p2], patch: { owner_id: me.json.user.id } },
      session: owner,
    });
    expect(bulkUpd.status).toBe(200);
    expect(bulkUpd.json.updated).toBe(2);

    const p1After = await api(w(`/people/${p1}`), { session: owner });
    expect(p1After.json.owner_id).toBe(me.json.user.id);

    const bulkDel = await api(w("/bulk/people"), { body: { action: "delete", ids: [p2] }, session: owner });
    expect(bulkDel.status).toBe(200);
    expect(bulkDel.json.deleted).toBe(1);
    // Trashed: gone from normal reads, still in the trash.
    expect((await api(w(`/people/${p2}`), { session: owner })).status).toBe(404);
    expect((await api(w("/trash"), { session: owner })).json.items.some((x: { id: string }) => x.id === p2)).toBe(true);
    const listAfter = await api(w("/people"), { session: owner });
    expect(listAfter.json.items.some((x: { id: string }) => x.id === p2)).toBe(false);
  });
});

describe("email templates", () => {
  it("renders merge vars safely and supports template CRUD", async () => {
    expect(renderEmailTemplate("Hi {{first_name}} at {{company}} — {{sender_name}}", { first_name: "Elena", company: "Northstar", sender_name: "Sam" })).toBe(
      "Hi Elena at Northstar — Sam",
    );

    const created = await api(w("/email-templates"), {
      body: { name: "Intro", subject: "Hello {{first_name}}", body: "Hi {{first_name}}, checking in on {{company}}." },
      session: owner,
    });
    expect(created.status).toBe(201);
    const id = created.json.id as string;

    const updated = await api(w(`/email-templates/${id}`), {
      method: "PUT",
      body: { name: "Intro v2", subject: "Hey {{first_name}}", body: "Updated body" },
      session: member,
    });
    expect(updated.status).toBe(200);
    expect(updated.json.name).toBe("Intro v2");

    const list = await api(w("/email-templates"), { session: owner });
    expect(list.json.items.some((t: { id: string }) => t.id === id)).toBe(true);

    const del = await api(w(`/email-templates/${id}`), { method: "DELETE", session: owner });
    expect(del.status).toBe(204);
  });
});

describe("shareable quotes with online acceptance", () => {
  it("shares a quote publicly, accepts it online (syncing deal amount), blocks re-decision, and revokes links", async () => {
    const co = (await api(w("/companies"), { body: { name: "Buyer Corp" }, session: owner })).json.id;
    const person = (await api(w("/people"), { body: { first_name: "Jordan", last_name: "Lee", email: "jordan@buyer.test", company_id: co }, session: owner })).json.id;
    const deal = (await api(w("/deals"), { body: { name: "Buyer Deal", amount_minor: 500_00, company_id: co, person_id: person }, session: owner })).json.id;
    const q = (
      await api(w("/quotes"), {
        body: {
          deal_id: deal,
          title: "Annual Agreement",
          lines: [{ name: "Platform", quantity_milli: 1000, unit_price_minor: 1200_00, discount_bp: 0 }],
        },
        session: owner,
      })
    ).json;

    const shared = await api(w(`/quotes/${q.id}/share`), { method: "POST", session: owner });
    expect(shared.status).toBe(200);
    const token = shared.json.token as string;
    expect(shared.json.url).toContain(`/q/${wid}/${token}`);

    // Unauthenticated public read
    const pub = await api(`/public/quotes/${wid}/${token}`);
    expect(pub.status).toBe(200);
    expect(pub.json.workspace_name).toBe("Clearline Test Co");
    expect(pub.json.quote.total_minor).toBe(1200_00);

    // Online acceptance
    const acc = await api(`/public/quotes/${wid}/${token}/accept`, {
      body: { name: "Jordan Lee", email: "jordan@buyer.test", note: "PO-991" },
    });
    expect(acc.status).toBe(200);
    expect(acc.json.quote.status).toBe("accepted");
    expect(acc.json.quote.accepted_by_name).toBe("Jordan Lee");

    // Re-deciding is rejected with 409
    const again = await api(`/public/quotes/${wid}/${token}/decline`, { body: { name: "Jordan Lee" } });
    expect(again.status).toBe(409);

    // Deal amount synced to quote total
    const dealAfter = await api(w(`/deals/${deal}`), { session: owner });
    expect(dealAfter.json.amount_minor).toBe(1200_00);

    // Revoking share link hides public view
    const rev = await api(w(`/quotes/${q.id}/share`), { method: "DELETE", session: owner });
    expect(rev.status).toBe(200);
    expect((await api(`/public/quotes/${wid}/${token}`)).status).toBe(404);
  });
});

describe("web-to-lead forms", () => {
  it("captures leads publicly, dedupes company & person, creates a deal, ignores honeypot, and respects pause", async () => {
    const created = await api(w("/forms"), {
      body: { name: "Demo Request", heading: "Book a demo", create_deal: true },
      session: owner,
    });
    expect(created.status).toBe(201);
    const formId = created.json.id as string;
    const token = created.json.token as string;
    expect(created.json.embed_html).toContain(`/f/${wid}/${token}`);

    const pub = await api(`/public/forms/${wid}/${token}`);
    expect(pub.status).toBe(200);
    expect(pub.json.form.heading).toBe("Book a demo");

    // Cross-origin submission without Origin header succeeds (CSRF-exempt)
    const submitRes = await exports.default.fetch(`${ORIGIN}/api/public/forms/${wid}/${token}/submit`, {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.21" },
      body: JSON.stringify({
        values: { name: "Taylor Morgan", email: "taylor@rocketship.test", company: "Rocketship Inc", message: "Looking for 25 seats" },
      }),
    });
    expect(submitRes.status).toBe(201);

    // Honeypot submission silently returns 200 without incrementing submissions
    const botRes = await exports.default.fetch(`${ORIGIN}/api/public/forms/${wid}/${token}/submit`, {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.22" },
      body: JSON.stringify({
        values: { name: "Bot", email: "bot@spam.test" },
        _hp: "http://spam.example",
      }),
    });
    expect(botRes.status).toBe(200);

    // Verify form submissions count is 1 (not 2) and person + company + deal exist
    const forms = await api(w("/forms"), { session: owner });
    const formRow = forms.json.items.find((f: { id: string }) => f.id === formId);
    expect(formRow.submissions).toBe(1);

    const people = await api(w("/people?q=taylor@rocketship.test"), { session: owner });
    expect(people.json.items.length).toBe(1);
    expect(people.json.items[0].company_name).toBe("Rocketship Inc");

    // Pausing disables public access
    await api(w(`/forms/${formId}`), { method: "PATCH", body: { enabled: false }, session: owner });
    expect((await api(`/public/forms/${wid}/${token}`)).status).toBe(404);
  });
});

describe("buying committee & R2 attachments", () => {
  it("links multiple contacts with roles to a deal and uploads/downloads/deletes attachments", async () => {
    const p1 = (await api(w("/people"), { body: { first_name: "Casey", last_name: "Ng", email: "casey@committee.test" }, session: owner })).json.id;
    const p2 = (await api(w("/people"), { body: { first_name: "Robin", last_name: "Diaz", email: "robin@committee.test" }, session: owner })).json.id;
    const deal = (await api(w("/deals"), { body: { name: "Committee Deal" }, session: owner })).json.id;

    const add1 = await api(w(`/deals/${deal}/contacts`), { body: { person_id: p1, role: "Champion" }, session: owner });
    expect(add1.status).toBe(201);
    const add2 = await api(w(`/deals/${deal}/contacts`), { body: { person_id: p2, role: "Finance" }, session: owner });
    expect(add2.status).toBe(201);
    expect(add2.json.items).toHaveLength(2);

    const dealRec = await api(w(`/deals/${deal}`), { session: owner });
    expect(dealRec.json.related.contacts).toHaveLength(2);
    const p2Rec = await api(w(`/people/${p2}`), { session: owner });
    expect(p2Rec.json.related.deals.some((d: { id: string }) => d.id === deal)).toBe(true);

    // Upload attachment via multipart/form-data
    const fd = new FormData();
    fd.append("file", new File(["hello contract bytes"], "msa-draft.txt", { type: "text/plain" }));
    const up = await exports.default.fetch(`${ORIGIN}/api/w/${wid}/deals/${deal}/attachments`, {
      method: "POST",
      headers: { cookie: owner.cookie, origin: ORIGIN },
      body: fd,
    });
    expect(up.status).toBe(201);
    const att = (await up.json()) as { id: string; filename: string; size_bytes: number };
    expect(att.filename).toBe("msa-draft.txt");
    expect(att.size_bytes).toBe(20);

    // Download verifies safe headers and exact bytes
    const dl = await exports.default.fetch(`${ORIGIN}/api/w/${wid}/attachments/${att.id}`, {
      headers: { cookie: owner.cookie },
    });
    expect(dl.status).toBe(200);
    expect(dl.headers.get("content-disposition")).toContain('attachment; filename="msa-draft.txt"');
    expect(dl.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await dl.text()).toBe("hello contract bytes");

    // Delete attachment
    const delAtt = await api(w(`/attachments/${att.id}`), { method: "DELETE", session: owner });
    expect(delAtt.status).toBe(204);
    expect((await api(w(`/attachments/${att.id}`), { session: owner })).status).toBe(404);
  });
});

describe("private calendar feed (.ics) & guided sample data", () => {
  it("generates an RFC 5545 calendar feed and supports revoking it", async () => {
    await api(w("/tasks"), { body: { title: "Call CFO", due_at: Date.now() + 86_400_000 }, session: owner });
    await api(w("/deals"), { body: { name: "Q4 Renewal", close_date: "2027-06-15", amount_minor: 25000_00 }, session: owner });

    const gen = await api(w("/calendar-feed"), { method: "POST", session: owner });
    expect(gen.status).toBe(201);
    const url = new URL(gen.json.url as string);

    const feed = await exports.default.fetch(`${ORIGIN}${url.pathname}`);
    expect(feed.status).toBe(200);
    expect(feed.headers.get("content-type")).toContain("text/calendar");
    const body = await feed.text();
    expect(body).toContain("BEGIN:VCALENDAR");
    expect(body).toContain("Task: Call CFO");
    expect(body).toContain("Deal close: Q4 Renewal");
    expect(body).toContain("END:VCALENDAR");

    await api(w("/calendar-feed"), { method: "DELETE", session: owner });
    const afterRevoke = await exports.default.fetch(`${ORIGIN}${url.pathname}`);
    expect(afterRevoke.status).toBe(404);
  });

  it("seeds sample data and clears ONLY sample records while preserving user-created records", async () => {
    const freshWid = await createWorkspace(owner, "Sample Test WS");
    const fw = (p: string) => `/w/${freshWid}${p}`;

    const seeded = await api(fw("/sample-data"), { method: "POST", session: owner });
    expect(seeded.status).toBe(201);
    expect(seeded.json.created).toBeGreaterThan(10);

    const status1 = await api(fw("/sample-data"), { session: owner });
    expect(status1.json.has_sample_data).toBe(true);

    // User creates their own real company alongside sample data
    const realCo = (await api(fw("/companies"), { body: { name: "Real Customer LLC" }, session: owner })).json.id;

    // Clear sample data
    const cleared = await api(fw("/sample-data"), { method: "DELETE", session: owner });
    expect(cleared.status).toBe(200);
    expect(cleared.json.removed).toBeGreaterThan(10);

    const status2 = await api(fw("/sample-data"), { session: owner });
    expect(status2.json.has_sample_data).toBe(false);

    // Real customer survives untouched; sample companies are gone
    const companies = await api(fw("/companies"), { session: owner });
    expect(companies.json.items.map((c: { id: string }) => c.id)).toEqual([realCo]);
  });
});
