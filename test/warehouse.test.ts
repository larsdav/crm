import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { parseCsv } from "../src/web/lib/csv";
import { api, createWorkspace, ORIGIN, type Session, signIn, uniqueEmail } from "./helpers";

let owner: Session;
let member: Session;
let wid: string;
let key: string;
const w = (p: string) => `/w/${wid}${p}`;
const get = (path: string, auth: { key?: string; s?: Session }) =>
  exports.default.fetch(`${ORIGIN}/api${path}`, { headers: auth.key ? { authorization: `Bearer ${auth.key}` } : { cookie: auth.s!.cookie } });

beforeAll(async () => {
  owner = await signIn(uniqueEmail("wh"));
  wid = await createWorkspace(owner, "Warehouse Co");
  const memberEmail = uniqueEmail("whmember");
  const inv = await api(w("/invites"), { body: { email: memberEmail, role: "member" }, session: owner });
  member = await signIn(memberEmail);
  await api("/invites/accept", { body: { token: new URL(inv.json.dev_link).hash.replace("#token=", "") }, session: member });
  key = (await api(w("/api-keys"), { body: { name: "BigQuery", role: "viewer" }, session: owner })).json.key;
});

describe("warehouse feed", () => {
  it("is for API keys and admins", async () => {
    expect((await get(w("/warehouse/tables"), { s: member })).status).toBe(403);
    expect((await get(w("/warehouse/tables"), { s: owner })).status).toBe(200);
    const t = await (await get(w("/warehouse/tables"), { key })).json<any>();
    expect(t.tables.map((x: any) => x.name)).toEqual(expect.arrayContaining(["people", "deals", "quotes", "records", "events"]));
    expect(t.tables.map((x: any) => x.name)).not.toContain("webhooks");
    expect((await get(w("/warehouse/webhooks.csv"), { key })).status).toBe(404); // signing secrets never leave
    expect((await get(w("/warehouse/meta.csv"), { key })).status).toBe(404);
  });

  it("streams tables as CSV that round-trips awkward values", async () => {
    const tricky = 'Acme, "Global"\nWidgets';
    await api(w("/companies"), { body: { name: tricky, domain: "acme-global.example", description: "Line 1\r\nLine 2" }, session: owner });
    const res = await get(w("/warehouse/companies.csv"), { key });
    expect(res.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    const rows = parseCsv(await res.text());
    const head = rows[0];
    const row = rows.find((r) => r[head.indexOf("domain")] === "acme-global.example")!;
    expect(row[head.indexOf("name")]).toBe(tricky);
    expect(row[head.indexOf("custom")]).toBe("{}");
    // Empty tables still get a header row.
    const empty = parseCsv(await (await get(w("/warehouse/quotes.csv"), { key })).text());
    expect(empty).toHaveLength(1);
    expect(empty[0]).toEqual(expect.arrayContaining(["id", "number", "total_minor"]));
  });

  it("streams every row of a table larger than one page", async () => {
    for (let b = 0; b < 3; b++) {
      const rows = Array.from({ length: 1000 }, (_, i) => ({ first_name: `Bulk${b}-${i}` }));
      expect((await api(w("/import/people"), { body: { rows }, session: owner })).json.created).toBe(1000);
    }
    const csv = parseCsv(await (await get(w("/warehouse/people.csv"), { key })).text());
    expect(csv.length - 1).toBe(3000);
    expect(new Set(csv.slice(1).map((r) => r[0])).size).toBe(3000);
  });

  it("gives an incremental change feed", async () => {
    const first = await (await get(w("/changes?after=0&limit=2"), { key })).json<any>();
    expect(first.items).toHaveLength(2);
    expect(first.has_more).toBe(true);
    expect(first.items[0].seq).toBeLessThan(first.items[1].seq);
    const deal = (await api(w("/deals"), { body: { name: "Feed deal" }, session: owner })).json;
    let after = first.next_after;
    const seen: any[] = [];
    for (;;) {
      const page = await (await get(w(`/changes?after=${after}&limit=1000`), { key })).json<any>();
      seen.push(...page.items);
      after = page.next_after;
      if (!page.has_more) break;
    }
    expect(seen.find((e) => e.object_type === "deals" && e.type === "created" && e.object_id === deal.id)).toBeTruthy();
    const end = await (await get(w(`/changes?after=${after}`), { key })).json<any>();
    expect(end).toEqual({ items: [], next_after: after, has_more: false });
  });
});
