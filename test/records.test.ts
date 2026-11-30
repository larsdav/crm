import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { fetchPublicRecord, nameScore, normalizeName, searchPublicRecords } from "../src/worker/records";
import fx from "./fixtures/public-records.json";
import { api, createWorkspace, type Session, signIn, uniqueEmail } from "./helpers";

// Trimmed copies of real SEC EDGAR and ProPublica responses (November 2026).
const json = (body: unknown, status = 200) => () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const SAM_ENTITY = {
  entityRegistration: { ueiSAM: "ABCDEFGH1234", cageCode: "1ABC2", legalBusinessName: "NORTHWIND TRADERS LLC", registrationStatus: "Active", registrationExpirationDate: "2027-05-01", purposeOfRegistrationDesc: "All Awards" },
  coreData: {
    entityInformation: { entityURL: "www.northwind.example", entityStartDate: "2004-03-01" },
    physicalAddress: { addressLine1: "100 MAIN ST", city: "SAINT PAUL", stateOrProvinceCode: "MN", zipCode: "55101", countryCode: "USA" },
    generalInformation: { entityStructureDesc: "Limited Liability Company" },
  },
  assertions: { goodsAndServices: { primaryNaics: "424410", naicsList: [{ naicsCode: "424410", naicsDescription: "GENERAL LINE GROCERY MERCHANT WHOLESALERS" }, { naicsCode: "424490" }] } },
};
function fakeApis(extra: Record<string, () => Response> = {}) {
  const seen: string[] = [];
  const routes: [RegExp, () => Response][] = [
    ...Object.entries(extra).map(([u, r]) => [new RegExp(`^${u.replace(/[.?]/g, "\\$&")}`), r] as [RegExp, () => Response]),
    [/^https:\/\/www\.sec\.gov\/files\/company_tickers\.json$/, json(fx.tickers)],
    [/^https:\/\/data\.sec\.gov\/submissions\/CIK0000066740\.json$/, json(fx.submissions_66740)],
    [/^https:\/\/data\.sec\.gov\/submissions\//, json({}, 404)],
    [/^https:\/\/projects\.propublica\.org\/nonprofits\/api\/v2\/search\.json\?/, json(fx.propublica_search)],
    [/^https:\/\/projects\.propublica\.org\/nonprofits\/api\/v2\/organizations\/416011702\.json$/, json(fx.propublica_org)],
    [/^https:\/\/projects\.propublica\.org\/nonprofits\/api\/v2\/organizations\//, json({}, 404)],
    [/^https:\/\/api\.sam\.gov\/entity-information\/v3\/entities\?/, json({ totalRecords: 1, entityData: [SAM_ENTITY] })],
  ];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    seen.push(url + (init?.headers ? ` ${JSON.stringify(init.headers)}` : ""));
    const hit = routes.find(([re]) => re.test(url));
    if (!hit) throw new TypeError(`unexpected fetch ${url}`);
    return hit[1]();
  }) as typeof fetch;
  return { fetcher, seen };
}
const ENV = { ...env, MAIL_FROM: "no-reply@crm.test" } as Env;

describe("matching names across registries", () => {
  it("ignores case, punctuation and company suffixes", () => {
    expect(normalizeName("The 3M Company, Inc.")).toBe("3m");
    expect(normalizeName("Best Buy Co., Inc.")).toBe("best buy");
    expect(nameScore("Best Buy", "BEST BUY CO INC")).toBe(1);
    expect(nameScore("Target", "TARGET CORP")).toBe(1);
    expect(nameScore("Target", "Target Hospitality Corp.")).toBeGreaterThan(0.4);
    expect(nameScore("Target", "Apple Inc.")).toBe(0);
  });
});

describe("public record sources", () => {
  it("finds a listed company and reads its filings", async () => {
    const web = fakeApis();
    const r = await searchPublicRecords(ENV, { name: "3M Company", state: "MN" }, web.fetcher);
    expect(r.sec).toEqual({ items: [{ source: "sec", id: "66740", name: "3M CO", detail: "Publicly traded · MMM", city: null, state: null }] });
    expect(r.sam).toEqual({ disabled: expect.stringMatching(/SAM\.gov API key/) });
    // The SEC asks for a contact in the user agent.
    expect(web.seen.find((u) => u.includes("company_tickers"))).toMatch(/no-reply@crm\.test/);

    const rec = await fetchPublicRecord(ENV, "sec", "66740", web.fetcher);
    expect(rec).toMatchObject({
      name: "3M CO",
      fill: { industry: "Surgical & Medical Instruments & Apparatus", phone: "+16517331110", street: "3M Center, Bldg. 220-9E-02", city: "St Paul", state: "MN", postal_code: "55144-1000" },
    });
    expect(rec!.facts).toEqual(
      expect.arrayContaining([
        { label: "Listed as", value: "MMM (NYSE)" },
        { label: "Latest annual report", value: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), href: expect.stringMatching(/^https:\/\/www\.sec\.gov\/Archives\/edgar\/data\/66740\//) },
      ]),
    );
    expect(await fetchPublicRecord(ENV, "sec", "999", web.fetcher)).toBeNull();
    expect(await fetchPublicRecord(ENV, "sec", "../etc", web.fetcher)).toBeNull();
  });

  it("finds nonprofits, naming branches readably", async () => {
    const web = fakeApis();
    const r = await searchPublicRecords(ENV, { name: "Mayo Clinic", state: "MN" }, web.fetcher);
    const items = "items" in r.nonprofit ? r.nonprofit.items : [];
    expect(items.map((x) => x.name)).toContain("Mayo Clinic");
    expect(items.map((x) => x.name)).toContain("Mayo Clinic: Arizona");
    expect(web.seen.find((u) => u.includes("search.json"))).toMatch(/state%5Bid%5D=MN/);
    const rec = await fetchPublicRecord(ENV, "nonprofit", "416011702", web.fetcher);
    expect(rec).toMatchObject({ name: "Mayo Clinic", url: "https://projects.propublica.org/nonprofits/organizations/416011702", fill: { industry: "Health care", city: "Rochester", state: "MN" } });
    expect(rec!.fill.street).toBeUndefined(); // a PO box isn't a street address
    expect(rec!.facts).toEqual(expect.arrayContaining([{ label: "EIN", value: "41-6011702" }, { label: "Tax-exempt status", value: "501(c)(3)" }]));
  });

  it("searches SAM.gov only with a key, and never asks for points of contact", async () => {
    const web = fakeApis();
    const withKey = { ...ENV, SAM_API_KEY: "test-key" } as Env;
    const r = await searchPublicRecords(withKey, { name: "Northwind Traders", state: "MN" }, web.fetcher);
    expect(r.sam).toEqual({ items: [expect.objectContaining({ id: "ABCDEFGH1234", name: "NORTHWIND TRADERS LLC", city: "Saint Paul", state: "MN" })] });
    const samCall = web.seen.find((u) => u.includes("api.sam.gov"))!;
    expect(samCall).toMatch(/includeSections=entityRegistration%2CcoreData%2Cassertions/);
    expect(samCall).not.toMatch(/pointsOfContact/);
    const rec = await fetchPublicRecord(withKey, "sam", "ABCDEFGH1234", web.fetcher);
    expect(rec).toMatchObject({ fill: { industry: "General Line Grocery Merchant Wholesalers", domain: "northwind.example", street: "100 Main St", city: "Saint Paul", state: "MN" } });
    expect(rec!.facts).toEqual(expect.arrayContaining([{ label: "CAGE code", value: "1ABC2" }, { label: "Primary NAICS", value: "424410 GENERAL LINE GROCERY MERCHANT WHOLESALERS" }]));
    expect(await fetchPublicRecord(ENV, "sam", "ABCDEFGH1234", web.fetcher)).toBeNull(); // no key
  });

  it("one source failing doesn't hide the others", async () => {
    const web = fakeApis({ "https://projects.propublica.org/": json({}, 503) });
    const r = await searchPublicRecords(ENV, { name: "Mayo Clinic", state: "MN" }, web.fetcher);
    expect(r.nonprofit).toEqual({ error: expect.stringMatching(/didn't answer/) });
    expect("items" in r.sec).toBe(true);
  });
});

describe("public records on a company", () => {
  let s: Session;
  let viewer: Session;
  let wid: string;
  const w = (p: string) => `/w/${wid}${p}`;
  beforeAll(async () => {
    s = await signIn(uniqueEmail("records"));
    wid = await createWorkspace(s, "Records Co");
    const email = uniqueEmail("recview");
    const inv = await api(w("/invites"), { body: { email, role: "viewer" }, session: s });
    viewer = await signIn(email);
    await api("/invites/accept", { body: { token: new URL(inv.json.dev_link).hash.replace("#token=", "") }, session: viewer });
  });
  afterEach(() => vi.restoreAllMocks());

  it("searches with the company's name and state, links a record and suggests only empty fields", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(fakeApis().fetcher);
    const co = (await api(w("/companies"), { body: { name: "3M", state: "MN", phone: "+16125550100" }, session: s })).json;
    const found = await api(w(`/companies/${co.id}/public-records/search`), { session: s });
    expect(found.status).toBe(200);
    expect(found.json.query).toEqual({ name: "3M", state: "MN" });
    expect(found.json.sources.sec.items[0]).toMatchObject({ id: "66740" });

    const linked = await api(w(`/companies/${co.id}/public-records`), { body: { source: "sec", id: "66740" }, session: s });
    expect(linked.status).toBe(200);
    expect(linked.json.company.public_records.sec).toMatchObject({ id: "66740", name: "3M CO" });
    const sugg = (await api(w(`/companies/${co.id}/suggestions`), { session: s })).json.items;
    const fields = Object.fromEntries(sugg.map((x: any) => [x.payload.field, x.payload.value]));
    expect(fields).toEqual({ industry: "Surgical & Medical Instruments & Apparatus", street: "3M Center, Bldg. 220-9E-02", city: "St Paul", postal_code: "55144-1000" });
    expect(sugg.every((x: any) => x.payload.source === "sec")).toBe(true); // phone and state were already set

    // Unlinking removes the record and its open suggestions.
    expect((await api(w(`/companies/${co.id}/public-records/sec`), { method: "DELETE", session: s })).status).toBe(200);
    expect((await api(w(`/companies/${co.id}`), { session: s })).json.public_records).toBeNull();
    expect((await api(w(`/companies/${co.id}/suggestions`), { session: s })).json.items).toEqual([]);
  });

  it("refuses viewers, unknown sources and SAM.gov without a key", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(fakeApis().fetcher);
    const co = (await api(w("/companies"), { body: { name: "Mayo Clinic" }, session: s })).json;
    expect((await api(w(`/companies/${co.id}/public-records/search`), { session: viewer })).status).toBe(403);
    expect((await api(w(`/companies/${co.id}/public-records`), { body: { source: "irs", id: "1" }, session: s })).status).toBe(422);
    const sam = await api(w(`/companies/${co.id}/public-records`), { body: { source: "sam", id: "ABCDEFGH1234" }, session: s });
    expect(sam.status).toBe(422);
    expect(sam.json.detail).toMatch(/SAM\.gov API key/);
    expect((await api(w(`/companies/${co.id}/public-records`), { body: { source: "nonprofit", id: "123" }, session: s })).status).toBe(404);
    expect((await api(w("/public-records/sources"), { session: viewer })).json).toEqual({ sec: true, nonprofit: true, sam: false });
  });
});
