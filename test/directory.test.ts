import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { categoryLabel, cityKey, domainFromWebsite, formatPhone, normalizePlace, sharedInbox, stateCode } from "../src/shared/directory";
import { buildSearch, searchQuery } from "../src/worker/routes/directory";
import { api, createWorkspace, type Session, signIn, uniqueEmail } from "./helpers";

describe("directory cleaning rules", () => {
  it("keeps a company's own domain and drops profile pages", () => {
    expect(domainFromWebsite("http://www.FBTSawmill.com/about")).toBe("fbtsawmill.com");
    expect(domainFromWebsite("acme.co.uk")).toBe("acme.co.uk");
    expect(domainFromWebsite("https://www.facebook.com/joesdiner")).toBeNull();
    expect(domainFromWebsite("https://joes.business.site/")).toBeNull();
    expect(domainFromWebsite("https://linktr.ee/joe")).toBeNull();
    expect(domainFromWebsite("https://box.com")).toBe("box.com"); // not mistaken for x.com
    expect(domainFromWebsite("https://www.eventbrite.com/o/rochester-endo")).toBeNull(); // a platform, not the business
    expect(domainFromWebsite("https://www.vagaro.com/salon")).toBeNull();
    expect(domainFromWebsite("not a url")).toBeNull();
  });
  it("keeps only shared inboxes, never a person's address", () => {
    expect(sharedInbox("Info@Acme.com")).toBe("info@acme.com");
    expect(sharedInbox("sales@acme.com")).toBe("sales@acme.com");
    expect(sharedInbox("fbt.steen@yahoo.com")).toBeNull();
    expect(sharedInbox("jane@acme.com")).toBeNull();
    expect(sharedInbox("")).toBeNull();
  });
  it("normalises cities, states, categories and phones", () => {
    expect(cityKey("St Paul")).toBe("saint paul");
    expect(cityKey("Saint Paul")).toBe("saint paul");
    expect(cityKey("St. Cloud")).toBe("saint cloud");
    expect(cityKey("Mt. Iron")).toBe("mount iron");
    expect(stateCode("US-MN")).toBe("MN");
    expect(stateCode("mn")).toBe("MN");
    expect(stateCode("Minnesota")).toBeNull();
    expect(categoryLabel("b2b_service")).toBe("B2B service");
    expect(categoryLabel(null)).toBe("Other");
    expect(formatPhone("+16125550100")).toBe("(612) 555-0100");
  });
  it("skips closed places and things that aren't businesses", () => {
    const base = { id: "a", name: "Acme", source_license: "CDLA-Permissive-2.0", overture_release: "2026-11-18.0", state: "US-MN" };
    expect(normalizePlace({ ...base, operating_status: "permanently_closed" })).toEqual({ skip: "closed" });
    expect(normalizePlace({ ...base, category: "lake" })).toEqual({ skip: "not a business" });
    expect(normalizePlace({ ...base, source_license: "ODbL-1.0" })).toEqual({ skip: "unknown license" });
    const r = normalizePlace({ ...base, website: "https://facebook.com/acme", email: "owner@gmail.com", low_confidence: "TRUE", phone: "+1 (612) 555-0100", city: "St Paul" });
    expect(r).toMatchObject({ place: { website: null, domain: null, email: null, low_confidence: 1, phone: "+16125550100", city_key: "saint paul", state: "MN", release: "2026-11-18" } });
    expect(normalizePlace({ ...base, state: "", inclusion_reason: "in_state_boundary" }, "MN")).toMatchObject({ place: { state: "MN" } });
  });
  it("never puts search text into the SQL", () => {
    const q = searchQuery.parse({ q: "pizza'); DROP TABLE places; --", city: "saint paul", category: "restaurant", website: "1" });
    const { sql, args } = buildSearch(q)!;
    expect(sql).not.toContain("DROP");
    expect(sql).not.toContain("pizza");
    expect(args).toContain("saint paul");
    expect(sql).toContain("p.low_confidence = 0");
  });
});

describe("Find companies", () => {
  let owner: Session;
  let viewer: Session;
  let wid: string;
  const w = (p: string) => `/w/${wid}${p}`;
  const P = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

  beforeAll(async () => {
    owner = await signIn(uniqueEmail("dir"));
    wid = await createWorkspace(owner, "Directory Co");
    const vEmail = uniqueEmail("dirviewer");
    const inv = await api(w("/invites"), { body: { email: vEmail, role: "viewer" }, session: owner });
    viewer = await signIn(vEmail);
    await api("/invites/accept", { body: { token: new URL(inv.json.dev_link).hash.replace("#token=", "") }, session: viewer });

    const db = env.DIRECTORY;
    const rows: [number, string, string | null, string | null, string | null, string, string, number][] = [
      [1, "Rochester Dental Clinic", "dental_clinic", "rochesterdental.example", "+15075550101", "Rochester", "rochester", 0],
      [2, "Park Dental Rochester", "dental_clinic", "parkdental.example", "+15075550102", "Rochester", "rochester", 0],
      [3, "Sketchy Dental", "dental_clinic", null, null, "Rochester", "rochester", 1],
      [4, "Twin Cities Plumbing", "home_service", "tcplumbing.example", "+16125550104", "Saint Paul", "saint paul", 0],
      [5, "Grand Ave Diner", "restaurant", null, "+16515550105", "Saint Paul", "saint paul", 0],
      [6, "Northwind Traders", "wholesaler", "northwind.example", null, "Minneapolis", "minneapolis", 0],
    ];
    for (let i = 7; i <= 60; i++) rows.push([i, `Lakes Accounting ${String(i).padStart(2, "0")}`, "financial_service", null, null, "Duluth", "duluth", 0]);
    await db.batch(
      rows.map(([n, name, category, domain, phone, city, key, low]) =>
        db
          .prepare(
            `INSERT INTO places (id, name, category, website, domain, phone, street, city, city_key, state, postal_code, low_confidence, source, license, release)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'MN', '55901', ?, 'meta', 'CDLA-Permissive-2.0', '2026-11-18')`,
          )
          .bind(P(n), name, category, domain ? `https://${domain}/` : null, domain, phone, `${n} Main St`, city, key, low),
      ),
    );
    await db.batch([
      db.prepare(`INSERT OR REPLACE INTO facet_categories (state, category, n) VALUES ('MN', 'dental_clinic', 3), ('MN', 'financial_service', 54)`),
      db.prepare(`INSERT OR REPLACE INTO facet_cities (state, city_key, city, n) VALUES ('MN', 'rochester', 'Rochester', 3), ('MN', 'saint paul', 'Saint Paul', 2)`),
      db.prepare(`INSERT OR REPLACE INTO directory_meta (key, value) VALUES ('state:MN', ?)`).bind(JSON.stringify({ release: "2026-11-18", places: 60 })),
    ]);
  });

  it("lists filters, states and the attribution", async () => {
    const f = await api(w("/directory/facets?state=MN"), { session: viewer });
    expect(f.status).toBe(200);
    expect(f.json.categories[0]).toMatchObject({ category: "financial_service", label: "Financial service", n: 54 });
    expect(f.json.cities.map((c: any) => c.city)).toEqual(["Rochester", "Saint Paul"]);
    expect(f.json.states).toEqual([{ state: "MN", places: 60, release: "2026-11-18" }]);
    expect(f.json.attribution).toMatch(/Overture Maps Foundation/);
  });

  it("searches by name and filters by city, category, website and confidence", async () => {
    const s = async (qs: string) => (await api(w(`/directory/search?${qs}`), { session: viewer })).json;
    const dental = await s("q=dental%20rochester");
    expect(dental.items.map((x: any) => x.name)).toEqual(expect.arrayContaining(["Rochester Dental Clinic", "Park Dental Rochester"]));
    expect(dental.items.map((x: any) => x.name)).not.toContain("Sketchy Dental"); // low confidence hidden by default
    expect((await s("q=sketchy&unverified=1")).items.map((x: any) => x.name)).toEqual(["Sketchy Dental"]);
    expect((await s("city=saint%20paul")).items.map((x: any) => x.name)).toEqual(["Grand Ave Diner", "Twin Cities Plumbing"]);
    expect((await s("city=saint%20paul&website=1")).items.map((x: any) => x.name)).toEqual(["Twin Cities Plumbing"]);
    expect((await s("category=restaurant")).items[0]).toMatchObject({ name: "Grand Ave Diner", category_label: "Restaurant", company_id: null });
    const page0 = await s("category=financial_service");
    expect(page0.items).toHaveLength(50);
    expect(page0.has_more).toBe(true);
    const page1 = await s("category=financial_service&page=1");
    expect(page1.items).toHaveLength(4);
    expect(page1.has_more).toBe(false);
    expect((await api(w("/directory/search?city=Robert');--"), { session: viewer })).status).toBe(422);
    expect((await s("q=%22%2A%29%28")).items).toEqual([]); // FTS syntax characters are neutralised
  });

  it("adds listings as companies, and never duplicates them", async () => {
    expect((await api(w("/directory/add"), { body: { ids: [P(1)] }, session: viewer })).status).toBe(403);
    // Northwind already exists by domain, with an empty phone and city.
    const existing = (await api(w("/companies"), { body: { name: "Northwind (ours)", domain: "northwind.example", industry: "Food" }, session: owner })).json;
    // The diner has no website: it matches an existing company by name + city.
    const diner = (await api(w("/companies"), { body: { name: "grand ave diner", city: "Saint Paul" }, session: owner })).json;

    const r = await api(w("/directory/add"), { body: { ids: [P(1), P(6), P(5)] }, session: owner });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ added: 1, linked: 2 });
    const created = r.json.items.find((x: any) => x.place_id === P(1)).company_id;
    const co = (await api(w(`/companies/${created}`), { session: owner })).json;
    expect(co).toMatchObject({ name: "Rochester Dental Clinic", domain: "rochesterdental.example", industry: "Dental clinic", phone: "+15075550101", street: "1 Main St", city: "Rochester", state: "MN", postal_code: "55901" });

    const nw = (await api(w(`/companies/${existing.id}`), { session: owner })).json;
    expect(nw).toMatchObject({ name: "Northwind (ours)", industry: "Food", city: "Minneapolis", street: "6 Main St" }); // only empty fields filled
    expect(r.json.items.find((x: any) => x.place_id === P(5)).company_id).toBe(diner.id);

    // Adding again links to the same companies.
    const again = await api(w("/directory/add"), { body: { ids: [P(1), P(6)] }, session: owner });
    expect(again.json).toMatchObject({ added: 0, linked: 2 });
    expect((await api(w("/companies?q=rochester"), { session: owner })).json.items).toHaveLength(1);

    // Search results now show what's already in the CRM.
    const found = (await api(w("/directory/search?q=rochester%20dental%20clinic"), { session: owner })).json.items;
    expect(found.find((x: any) => x.id === P(1)).company_id).toBe(created);
    // Companies are searchable and reportable by city.
    const rep = await api(w("/reports/run"), { body: { spec: { object: "companies", group_by: { field: "city" } } }, session: owner });
    expect(rep.json.rows.find((x: any) => x.label === "Rochester").value).toBe(1);
  });

  it("never merges different businesses that share a franchise or agent domain", async () => {
    const db = env.DIRECTORY;
    await db.batch(
      [
        [101, "Jane Doe - Ameriprise Advisor"],
        [102, "Bob Roe - Ameriprise Advisor"],
      ].map(([n, name]) =>
        db
          .prepare(
            `INSERT INTO places (id, name, category, website, domain, domain_shared, city, city_key, state, low_confidence, source, license, release)
             VALUES (?, ?, 'financial_service', 'https://ameripriseadvisors.example/x', 'ameripriseadvisors.example', 1, 'Edina', 'edina', 'MN', 0, 'meta', 'CDLA-Permissive-2.0', '2026-11-18')`,
          )
          .bind(P(n as number), name),
      ),
    );
    const r = await api(w("/directory/add"), { body: { ids: [P(101), P(102)] }, session: owner });
    expect(r.json).toMatchObject({ added: 2, linked: 0 });
    const [a, b] = r.json.items.map((x: any) => x.company_id);
    expect(a).not.toBe(b);
    expect((await api(w(`/companies/${a}`), { session: owner })).json.domain).toBeNull();
    // Search shows each as its own match, not one shared company.
    const found = (await api(w("/directory/search?q=ameriprise"), { session: owner })).json.items;
    expect(new Set(found.map((x: any) => x.company_id)).size).toBe(2);
  });

  it("refuses bad input", async () => {
    expect((await api(w("/directory/add"), { body: { ids: [] }, session: owner })).status).toBe(422);
    expect((await api(w("/directory/add"), { body: { ids: ["not-an-id"] }, session: owner })).status).toBe(422);
    expect((await api(w("/directory/add"), { body: { ids: [P(999)] }, session: owner })).status).toBe(404);
  });
});
