/**
 * Public records for a company, looked up on demand (nothing is bulk-loaded):
 *
 *  - SEC EDGAR: publicly traded companies (ticker, industry code, state of
 *    incorporation, latest annual and quarterly reports).
 *  - IRS exempt-organization records via ProPublica Nonprofit Explorer:
 *    nonprofits (EIN, category, revenue, latest Form 990).
 *  - SAM.gov: federal contractors (UEI, CAGE, registration status, NAICS).
 *    Needs a free SAM.gov API key (secret SAM_API_KEY); off without one.
 *
 * Policy: companies only. Points of contact (people) are never requested
 * from SAM.gov, and nothing from these sources lists individuals.
 */

export type RecordSource = "sec" | "nonprofit" | "sam";
export const RECORD_SOURCES: RecordSource[] = ["sec", "nonprofit", "sam"];
export const SOURCE_LABEL: Record<RecordSource, string> = { sec: "SEC EDGAR", nonprofit: "IRS nonprofit records", sam: "SAM.gov" };

export interface Candidate {
  source: RecordSource;
  id: string;
  name: string;
  detail: string;
  city: string | null;
  state: string | null;
}

export interface PublicRecord {
  source: RecordSource;
  id: string;
  name: string;
  url: string;
  facts: { label: string; value: string; href?: string }[];
  /** Values that can fill empty company fields (offered as suggestions). */
  fill: Partial<Record<"industry" | "phone" | "domain" | "street" | "city" | "state" | "postal_code", string>>;
  fetched_at: number;
}

export type SearchResult = Record<RecordSource, { items: Candidate[] } | { error: string } | { disabled: string }>;

type Fetcher = typeof fetch;
const TIMEOUT_MS = 8_000;
const MAX_CANDIDATES = 5;

/** SEC asks automated clients to name themselves with a contact address. */
function secAgent(env: Env): string {
  const contact = env.SEC_CONTACT_EMAIL || env.MAIL_FROM;
  return `CRM company lookup ${contact}`;
}

async function getJson<T>(url: string, fetcher: Fetcher, headers: Record<string, string> = {}): Promise<T | null> {
  const res = await fetcher(url, { headers: { accept: "application/json", ...headers }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${new URL(url).hostname} answered ${res.status}`);
  return (await res.json()) as T;
}

// ------------------------------------------------------------------ names

const SUFFIXES = /\b(incorporated|inc|corporation|corp|company|co|llc|l\.l\.c|ltd|limited|plc|lp|llp|pc|pllc|the|holdings?|group)\b/g;
/** "The 3M Company, Inc." -> "3m". Used to compare names across sources. */
export function normalizeName(name: string): string {
  return name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(SUFFIXES, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** 1 for the same name, lower for partial matches, 0 for unrelated. */
export function nameScore(query: string, candidate: string): number {
  const q = normalizeName(query);
  const c = normalizeName(candidate);
  if (!q || !c) return 0;
  if (q === c) return 1;
  const qw = q.split(" ");
  const cw = new Set(c.split(" "));
  const shared = qw.filter((w) => cw.has(w)).length;
  if (!shared) return c.startsWith(q) ? 0.6 : 0;
  return (shared / Math.max(qw.length, cw.size)) * 0.9;
}

/** "ST PAUL" -> "St Paul"; codes with digits ("220-9E-02", "3M") keep their case. */
const titleCase = (s: string) =>
  s
    .split(" ")
    .map((w) => (/\d/.test(w) ? w : w.toLowerCase().replace(/(^|[-'(])([a-z])/g, (_, p, c) => p + c.toUpperCase())))
    .join(" ");
const money = (n: unknown) =>
  typeof n === "number" && Number.isFinite(n) ? n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 }) : null;
const digits = (s: unknown) => String(s ?? "").replace(/\D/g, "");
function usPhone(s: unknown): string | null {
  const d = digits(s);
  if (d.length === 10) return `+1${d}`;
  if (d.length === 11 && d.startsWith("1")) return `+${d}`;
  return null;
}
function domainOf(website: unknown): string | null {
  if (typeof website !== "string" || !website.trim()) return null;
  try {
    const host = new URL(/^https?:\/\//i.test(website) ? website : `https://${website}`).hostname.toLowerCase().replace(/^www\d?\./, "");
    return /^([a-z0-9-]+\.)+[a-z]{2,}$/.test(host) ? host : null;
  } catch {
    return null;
  }
}
const clean = <T extends Record<string, unknown>>(o: T) => Object.fromEntries(Object.entries(o).filter(([, v]) => typeof v === "string" && v.trim())) as T;

// ------------------------------------------------------------------ SEC EDGAR

type Tickers = Record<string, { cik_str: number; ticker: string; title: string }>;
interface IndexedTicker {
  cik_str: number;
  ticker: string;
  tickerLower: string;
  title: string;
  norm: string;
  words: Set<string>;
}
const TICKERS_URL = "https://www.sec.gov/files/company_tickers.json";
const TICKERS_MEM_TTL_MS = 3_600_000;
let tickersMemCache: { at: number; items: IndexedTicker[] } | null = null;

function indexTickers(raw: Tickers): IndexedTicker[] {
  return Object.values(raw).map((t) => {
    const norm = normalizeName(t.title);
    return {
      cik_str: t.cik_str,
      ticker: t.ticker,
      tickerLower: t.ticker.toLowerCase(),
      title: t.title,
      norm,
      words: new Set(norm ? norm.split(" ") : []),
    };
  });
}

/** The list of listed companies (~10k rows, ~800 KB), cached in isolate memory and at the edge. */
async function secTickers(env: Env, fetcher: Fetcher): Promise<IndexedTicker[]> {
  if (fetcher === fetch && tickersMemCache && Date.now() - tickersMemCache.at < TICKERS_MEM_TTL_MS) {
    return tickersMemCache.items;
  }
  const cache = typeof caches !== "undefined" ? caches.default : null;
  const key = new Request(TICKERS_URL);
  const hit = await cache?.match(key);
  let raw: Tickers;
  if (hit) {
    raw = (await hit.json()) as Tickers;
  } else {
    const res = await fetcher(TICKERS_URL, { headers: { "user-agent": secAgent(env), accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) throw new Error(`www.sec.gov answered ${res.status}`);
    const body = await res.text();
    await cache?.put(key, new Response(body, { headers: { "content-type": "application/json", "cache-control": "max-age=86400" } }));
    raw = JSON.parse(body) as Tickers;
  }
  const items = indexTickers(raw);
  if (fetcher === fetch) tickersMemCache = { at: Date.now(), items };
  return items;
}

async function searchSec(env: Env, name: string, fetcher: Fetcher): Promise<Candidate[]> {
  const qNorm = normalizeName(name);
  const qWords = qNorm ? qNorm.split(" ") : [];
  const qLower = name.trim().toLowerCase();
  const byCik = new Map<number, { title: string; tickers: string[]; score: number }>();
  for (const t of await secTickers(env, fetcher)) {
    let score = t.tickerLower === qLower ? 1 : 0;
    if (score < 1 && qNorm && t.norm) {
      if (qNorm === t.norm) score = 1;
      else {
        let shared = 0;
        for (const w of qWords) if (t.words.has(w)) shared++;
        score = shared ? (shared / Math.max(qWords.length, t.words.size)) * 0.9 : t.norm.startsWith(qNorm) ? 0.6 : 0;
      }
    }
    if (score < 0.45) continue;
    const e = byCik.get(t.cik_str) ?? { title: t.title, tickers: [], score };
    e.tickers.push(t.ticker);
    e.score = Math.max(e.score, score);
    byCik.set(t.cik_str, e);
  }
  return [...byCik]
    .sort((a, b) => b[1].score - a[1].score || a[1].title.localeCompare(b[1].title))
    .slice(0, MAX_CANDIDATES)
    .map(([cik, e]) => ({ source: "sec", id: String(cik), name: e.title, detail: `Publicly traded · ${e.tickers.join(", ")}`, city: null, state: null }));
}

interface SecSubmissions {
  cik: string;
  name: string;
  sic?: string;
  sicDescription?: string;
  tickers?: string[];
  exchanges?: string[];
  stateOfIncorporation?: string;
  fiscalYearEnd?: string;
  website?: string;
  phone?: string;
  category?: string;
  addresses?: { business?: { street1?: string; street2?: string | null; city?: string; stateOrCountry?: string; zipCode?: string } };
  filings?: { recent?: { form: string[]; filingDate: string[]; accessionNumber: string[]; primaryDocument: string[] } };
}

async function fetchSec(env: Env, id: string, fetcher: Fetcher): Promise<PublicRecord | null> {
  if (!/^\d{1,10}$/.test(id)) return null;
  const cik = id.padStart(10, "0");
  const s = await getJson<SecSubmissions>(`https://data.sec.gov/submissions/CIK${cik}.json`, fetcher, { "user-agent": secAgent(env) });
  if (!s) return null;
  const recent = s.filings?.recent;
  const latest = (forms: string[]) => {
    const i = recent?.form.findIndex((f) => forms.includes(f)) ?? -1;
    if (!recent || i < 0) return null;
    const folder = recent.accessionNumber[i].replace(/-/g, "");
    return { date: recent.filingDate[i], url: `https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${folder}/${recent.primaryDocument[i]}` };
  };
  const annual = latest(["10-K", "20-F", "40-F"]);
  const quarterly = latest(["10-Q"]);
  const a = s.addresses?.business ?? {};
  const listing = (s.tickers ?? []).map((t, i) => (s.exchanges?.[i] ? `${t} (${s.exchanges[i]})` : t)).join(", ");
  const url = `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${cik}`;
  const facts: PublicRecord["facts"] = [
    listing && { label: "Listed as", value: listing },
    s.sicDescription && { label: "Industry (SIC)", value: `${s.sicDescription} (${s.sic})` },
    s.stateOfIncorporation && { label: "Incorporated in", value: s.stateOfIncorporation },
    s.category && { label: "Filer category", value: s.category },
    annual && { label: "Latest annual report", value: annual.date, href: annual.url },
    quarterly && { label: "Latest quarterly report", value: quarterly.date, href: quarterly.url },
    { label: "CIK", value: String(Number(cik)) },
  ].filter(Boolean) as PublicRecord["facts"];
  return {
    source: "sec",
    id: String(Number(cik)),
    name: s.name,
    url,
    facts,
    fill: clean({
      industry: s.sicDescription ? titleCase(s.sicDescription) : undefined,
      phone: usPhone(s.phone) ?? undefined,
      domain: domainOf(s.website) ?? undefined,
      street: [a.street1, a.street2].filter(Boolean).map((x) => titleCase(String(x))).join(", ") || undefined,
      city: a.city ? titleCase(a.city) : undefined,
      state: a.stateOrCountry && /^[A-Z]{2}$/.test(a.stateOrCountry) ? a.stateOrCountry : undefined,
      postal_code: a.zipCode || undefined,
    }),
    fetched_at: Date.now(),
  };
}

// ------------------------------------------------------------------ nonprofits (ProPublica)

/** Top-level NTEE groups, for a readable category. */
const NTEE: Record<string, string> = {
  A: "Arts, culture and humanities", B: "Education", C: "Environment", D: "Animal-related", E: "Health care",
  F: "Mental health and crisis intervention", G: "Diseases and medical disciplines", H: "Medical research", I: "Crime and legal-related",
  J: "Employment", K: "Food, agriculture and nutrition", L: "Housing and shelter", M: "Public safety and disaster relief",
  N: "Recreation and sports", O: "Youth development", P: "Human services", Q: "International affairs", R: "Civil rights and advocacy",
  S: "Community improvement", T: "Philanthropy and grantmaking", U: "Science and technology", V: "Social science", W: "Public and societal benefit",
  X: "Religion-related", Y: "Mutual and membership benefit", Z: "Unknown",
};
const PROPUBLICA = "https://projects.propublica.org/nonprofits";

async function searchNonprofits(name: string, state: string | null, fetcher: Fetcher): Promise<Candidate[]> {
  const q = new URLSearchParams({ q: name });
  if (state && /^[A-Z]{2}$/.test(state)) q.set("state[id]", state);
  const r = await getJson<{ organizations?: { ein: number; name: string; sub_name?: string; city?: string; state?: string; ntee_code?: string }[] }>(`${PROPUBLICA}/api/v2/search.json?${q}`, fetcher);
  return (r?.organizations ?? [])
    .map((o) => ({ o, score: Math.max(nameScore(name, o.name), o.sub_name ? nameScore(name, o.sub_name) : 0) }))
    .filter((x) => x.score >= 0.3)
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_CANDIDATES)
    .map(({ o }) => ({
      source: "nonprofit" as const,
      id: String(o.ein),
      // ProPublica repeats the parent name in sub_name ("Mayo Clinic Mayo Clinic Arizona").
      name: branchName(o.name, o.sub_name),
      detail: ["Nonprofit", o.ntee_code && NTEE[o.ntee_code[0]], `EIN ${formatEin(o.ein)}`].filter(Boolean).join(" · "),
      city: o.city ?? null,
      state: o.state ?? null,
    }));
}
function branchName(name: string, sub?: string): string {
  let rest = (sub ?? "").trim();
  while (rest.toLowerCase().startsWith(`${name.toLowerCase()} `)) rest = rest.slice(name.length).trim();
  return rest && rest.toLowerCase() !== name.toLowerCase() ? `${name}: ${rest}` : name;
}
const formatEin = (ein: number | string) => String(ein).padStart(9, "0").replace(/^(\d{2})(\d{7})$/, "$1-$2");

async function fetchNonprofit(id: string, fetcher: Fetcher): Promise<PublicRecord | null> {
  if (!/^\d{1,9}$/.test(id)) return null;
  const r = await getJson<{
    organization?: { ein: number; name: string; address?: string; city?: string; state?: string; zipcode?: string; ntee_code?: string; subsection_code?: number; ruling_date?: string; revenue_amount?: number; asset_amount?: number };
    filings_with_data?: { tax_prd_yr: number; totrevenue?: number; totfuncexpns?: number; pdf_url?: string | null }[];
  }>(`${PROPUBLICA}/api/v2/organizations/${Number(id)}.json`, fetcher);
  const o = r?.organization;
  if (!o) return null;
  const f = r.filings_with_data?.[0];
  const category = o.ntee_code ? `${NTEE[o.ntee_code[0]] ?? "Other"} (${o.ntee_code})` : null;
  const facts: PublicRecord["facts"] = [
    { label: "EIN", value: formatEin(o.ein) },
    o.subsection_code && { label: "Tax-exempt status", value: `501(c)(${o.subsection_code})` },
    category && { label: "Category (NTEE)", value: category },
    o.ruling_date && { label: "Exempt since", value: o.ruling_date.slice(0, 4) },
    money(o.revenue_amount) && { label: "Revenue (IRS record)", value: money(o.revenue_amount)! },
    money(o.asset_amount) && { label: "Assets (IRS record)", value: money(o.asset_amount)! },
    f && { label: `Form 990 (${f.tax_prd_yr})`, value: [money(f.totrevenue) && `revenue ${money(f.totrevenue)}`, money(f.totfuncexpns) && `expenses ${money(f.totfuncexpns)}`].filter(Boolean).join(", ") || "filed", ...(f.pdf_url ? { href: f.pdf_url } : {}) },
  ].filter(Boolean) as PublicRecord["facts"];
  return {
    source: "nonprofit",
    id: String(o.ein),
    name: o.name,
    url: `${PROPUBLICA}/organizations/${o.ein}`,
    facts,
    fill: clean({
      industry: o.ntee_code ? NTEE[o.ntee_code[0]] : undefined,
      street: o.address && !/^p\.?\s*o\.?\s*box/i.test(o.address) ? titleCase(o.address) : undefined,
      city: o.city ? titleCase(o.city) : undefined,
      state: o.state && /^[A-Z]{2}$/.test(o.state) ? o.state : undefined,
      postal_code: o.zipcode || undefined,
    }),
    fetched_at: Date.now(),
  };
}

// ------------------------------------------------------------------ SAM.gov

const SAM = "https://api.sam.gov/entity-information/v3/entities";
// pointsOfContact is deliberately not requested: no people.
const SAM_SECTIONS = "entityRegistration,coreData,assertions";
interface SamEntity {
  entityRegistration?: { ueiSAM?: string; cageCode?: string; legalBusinessName?: string; dbaName?: string; registrationStatus?: string; registrationExpirationDate?: string; purposeOfRegistrationDesc?: string };
  coreData?: {
    entityInformation?: { entityURL?: string; entityStartDate?: string };
    physicalAddress?: { addressLine1?: string; addressLine2?: string; city?: string; stateOrProvinceCode?: string; zipCode?: string; countryCode?: string };
    generalInformation?: { entityStructureDesc?: string; stateOfIncorporationCode?: string };
  };
  assertions?: { goodsAndServices?: { primaryNaics?: string; naicsList?: { naicsCode?: string; naicsDescription?: string }[] } };
}

async function samQuery(env: Env, params: Record<string, string>, fetcher: Fetcher): Promise<SamEntity[]> {
  // SAM.gov documents the key as a query parameter. Errors below never include the URL.
  const q = new URLSearchParams({ api_key: env.SAM_API_KEY!, ...params, includeSections: SAM_SECTIONS });
  const r = await getJson<{ entityData?: SamEntity[] }>(`${SAM}?${q}`, fetcher);
  return r?.entityData ?? [];
}

async function searchSam(env: Env, name: string, state: string | null, fetcher: Fetcher): Promise<Candidate[]> {
  const params: Record<string, string> = { legalBusinessName: name, registrationStatus: "A" };
  if (state && /^[A-Z]{2}$/.test(state)) params.physicalAddressProvinceOrStateCode = state;
  return (await samQuery(env, params, fetcher))
    .filter((e) => e.entityRegistration?.ueiSAM)
    .map((e) => ({ e, score: nameScore(name, e.entityRegistration?.legalBusinessName ?? "") }))
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_CANDIDATES)
    .map(({ e }) => {
      const r = e.entityRegistration!;
      const a = e.coreData?.physicalAddress;
      return {
        source: "sam" as const,
        id: r.ueiSAM!,
        name: r.legalBusinessName ?? r.ueiSAM!,
        detail: ["Federal contractor", r.registrationStatus, `UEI ${r.ueiSAM}`].filter(Boolean).join(" · "),
        city: a?.city ? titleCase(a.city) : null,
        state: a?.stateOrProvinceCode ?? null,
      };
    });
}

async function fetchSam(env: Env, id: string, fetcher: Fetcher): Promise<PublicRecord | null> {
  if (!/^[A-Z0-9]{12}$/.test(id)) return null;
  const e = (await samQuery(env, { ueiSAM: id }, fetcher))[0];
  const r = e?.entityRegistration;
  if (!r?.ueiSAM) return null;
  const a = e.coreData?.physicalAddress ?? {};
  const g = e.assertions?.goodsAndServices;
  const primary = g?.naicsList?.find((n) => n.naicsCode === g.primaryNaics) ?? g?.naicsList?.[0];
  const naics = (g?.naicsList ?? []).filter((n) => n.naicsCode).map((n) => n.naicsCode).slice(0, 12);
  const facts: PublicRecord["facts"] = [
    { label: "UEI", value: r.ueiSAM },
    r.cageCode && { label: "CAGE code", value: r.cageCode },
    r.registrationStatus && { label: "Registration", value: [r.registrationStatus, r.registrationExpirationDate && `expires ${r.registrationExpirationDate}`].filter(Boolean).join(", ") },
    r.purposeOfRegistrationDesc && { label: "Registered for", value: r.purposeOfRegistrationDesc },
    r.dbaName && { label: "Doing business as", value: r.dbaName },
    e.coreData?.generalInformation?.entityStructureDesc && { label: "Structure", value: e.coreData.generalInformation.entityStructureDesc },
    primary?.naicsCode && { label: "Primary NAICS", value: [primary.naicsCode, primary.naicsDescription].filter(Boolean).join(" ") },
    naics.length > 1 && { label: "All NAICS", value: naics.join(", ") },
    e.coreData?.entityInformation?.entityStartDate && { label: "Business started", value: e.coreData.entityInformation.entityStartDate },
  ].filter(Boolean) as PublicRecord["facts"];
  return {
    source: "sam",
    id: r.ueiSAM,
    name: r.legalBusinessName ?? r.ueiSAM,
    url: `https://sam.gov/entity/${r.ueiSAM}/coreData`,
    facts,
    fill: clean({
      industry: primary?.naicsDescription ? titleCase(primary.naicsDescription) : undefined,
      domain: domainOf(e.coreData?.entityInformation?.entityURL) ?? undefined,
      street: [a.addressLine1, a.addressLine2].filter(Boolean).map((x) => titleCase(String(x))).join(", ") || undefined,
      city: a.city ? titleCase(a.city) : undefined,
      state: a.stateOrProvinceCode && /^[A-Z]{2}$/.test(a.stateOrProvinceCode) && (!a.countryCode || a.countryCode === "USA") ? a.stateOrProvinceCode : undefined,
      postal_code: a.zipCode || undefined,
    }),
    fetched_at: Date.now(),
  };
}

// ------------------------------------------------------------------ public API

export const samEnabled = (env: Env) => Boolean(env.SAM_API_KEY);

/** Search every source at once. One source failing doesn't hide the others. */
export async function searchPublicRecords(env: Env, input: { name: string; state: string | null }, fetcher: Fetcher = fetch): Promise<SearchResult> {
  const run = async (f: () => Promise<Candidate[]>) => {
    try {
      return { items: await f() };
    } catch (err) {
      console.error(JSON.stringify({ level: "warn", where: "public-records", error: String(err).slice(0, 200) }));
      return { error: "This source didn't answer. Try again in a minute." };
    }
  };
  const [sec, nonprofit, sam] = await Promise.all([
    run(() => searchSec(env, input.name, fetcher)),
    run(() => searchNonprofits(input.name, input.state, fetcher)),
    samEnabled(env) ? run(() => searchSam(env, input.name, input.state, fetcher)) : Promise.resolve({ disabled: "Add a SAM.gov API key to search federal contractors." }),
  ]);
  return { sec, nonprofit, sam };
}

export async function fetchPublicRecord(env: Env, source: RecordSource, id: string, fetcher: Fetcher = fetch): Promise<PublicRecord | null> {
  if (source === "sec") return fetchSec(env, id, fetcher);
  if (source === "nonprofit") return fetchNonprofit(id, fetcher);
  if (!samEnabled(env)) return null;
  return fetchSam(env, id, fetcher);
}
