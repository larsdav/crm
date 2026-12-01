/**
 * Load an Overture places extract (CSV) into the shared company directory.
 *
 *   node scripts/directory/load.ts <places.csv> --state MN --remote
 *   node scripts/directory/load.ts <places.csv> --state MN --sql out.sql   # for `wrangler d1 execute --local --file out.sql`
 *
 * Remote loads use the D1 REST API and need CLOUDFLARE_ACCOUNT_ID, DIRECTORY_DB_ID
 * and CLOUDFLARE_API_TOKEN (D1 edit permission). Re-running with a newer release
 * upserts changed rows, then prunes rows for that state that the release dropped.
 *
 * Expected CSV columns (Overture places export): id, name, category, website, phone,
 * email, street, city, state, zip, lat, lon, confidence, low_confidence,
 * operating_status, source, source_license, inclusion_reason, overture_release.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { normalizePlace, type OvertureRow, type Place, SHARED_DOMAIN_THRESHOLD } from "../../src/shared/directory.ts";

const args = process.argv.slice(2);
const input = args.find((a) => !a.startsWith("--"));
const flag = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? (args[i + 1] ?? "") : undefined;
};
const state = (flag("state") ?? "").toUpperCase();
const sqlOut = flag("sql");
const remote = args.includes("--remote");
if (!input || !/^[A-Z]{2}$/.test(state) || (!sqlOut && !remote)) {
  console.error("usage: node scripts/directory/load.ts <places.csv> --state MN (--remote | --sql out.sql)");
  process.exit(2);
}

// ------------------------------------------------------------------ CSV
function* parseCsv(text: string): Generator<string[]> {
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') (field += '"'), i++;
        else quoted = false;
      } else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") row.push(field), (field = "");
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      if (row.length > 1 || row[0] !== "") yield row;
      row = [];
    } else field += ch;
  }
  if (field || row.length) {
    row.push(field);
    yield row;
  }
}

// ------------------------------------------------------------------ clean
const places: Place[] = [];
const skipped = new Map<string, number>();
let header: string[] | null = null;
for (const cells of parseCsv(readFileSync(input, "utf8"))) {
  if (!header) {
    header = cells.map((h) => h.trim().toLowerCase());
    for (const need of ["id", "name", "source_license"]) if (!header.includes(need)) throw new Error(`CSV is missing the "${need}" column`);
    continue;
  }
  const row = Object.fromEntries(header.map((h, i) => [h, cells[i] ?? ""])) as unknown as OvertureRow;
  const r = normalizePlace(row, state);
  if ("skip" in r) skipped.set(r.skip, (skipped.get(r.skip) ?? 0) + 1);
  else places.push(r.place);
}
// Domains used by many listings (agents, franchises, platforms) don't identify one company.
const domainCounts = new Map<string, number>();
for (const p of places) if (p.domain) domainCounts.set(p.domain, (domainCounts.get(p.domain) ?? 0) + 1);
for (const p of places) p.domain_shared = p.domain && (domainCounts.get(p.domain) ?? 0) > SHARED_DOMAIN_THRESHOLD ? 1 : 0;
console.log(`${[...domainCounts.values()].filter((n) => n > SHARED_DOMAIN_THRESHOLD).length} shared domains`);
const releases = new Set(places.map((p) => p.release));
if (releases.size !== 1) throw new Error(`Expected one Overture release per load, found: ${[...releases].join(", ")}`);
const release = [...releases][0];
console.log(`${places.length} places to load (release ${release}); skipped:`, Object.fromEntries(skipped));

// ------------------------------------------------------------------ SQL
const lit = (v: unknown): string =>
  v === null || v === undefined ? "NULL" : typeof v === "number" ? (Number.isFinite(v) ? String(v) : "NULL") : `'${String(v).replace(/\u0000/g, "").replace(/'/g, "''")}'`;
const COLS = ["id", "name", "category", "website", "domain", "phone", "email", "street", "city", "city_key", "state", "postal_code", "lat", "lon", "confidence", "low_confidence", "domain_shared", "source", "license", "release"] as const;
const MAX_STATEMENT = 90_000; // D1 allows 100 KB per statement
const statements: string[] = [];
const head = `INSERT INTO places (${COLS.join(", ")}) VALUES `;
const tail = ` ON CONFLICT(id) DO UPDATE SET ${COLS.filter((c) => c !== "id").map((c) => `${c} = excluded.${c}`).join(", ")}`;
let values: string[] = [];
let size = 0;
const flush = () => {
  if (values.length) statements.push(head + values.join(",") + tail);
  values = [];
  size = 0;
};
for (const p of places) {
  const v = `(${COLS.map((c) => lit(p[c])).join(",")})`;
  if (size + v.length > MAX_STATEMENT - head.length - tail.length) flush();
  values.push(v);
  size += v.length + 1;
}
flush();

// Facets for the filter menus.
const cats = new Map<string, number>();
const cities = new Map<string, { names: Map<string, number>; n: number }>();
for (const p of places) {
  if (p.state !== state) continue;
  if (p.category) cats.set(p.category, (cats.get(p.category) ?? 0) + 1);
  if (p.city_key && p.city) {
    const c = cities.get(p.city_key) ?? { names: new Map(), n: 0 };
    c.n++;
    c.names.set(p.city, (c.names.get(p.city) ?? 0) + 1);
    cities.set(p.city_key, c);
  }
}
const facetSql: string[] = [`DELETE FROM facet_categories WHERE state = ${lit(state)}`, `DELETE FROM facet_cities WHERE state = ${lit(state)}`];
const rowsToStatements = (prefix: string, rows: string[]) => {
  for (let i = 0; i < rows.length; i += 400) facetSql.push(prefix + rows.slice(i, i + 400).join(","));
};
rowsToStatements("INSERT INTO facet_categories (state, category, n) VALUES ", [...cats].map(([c, n]) => `(${lit(state)},${lit(c)},${n})`));
rowsToStatements(
  "INSERT INTO facet_cities (state, city_key, city, n) VALUES ",
  [...cities].map(([k, c]) => {
    // Display the most common spelling ("Saint Paul" vs "St Paul").
    const name = [...c.names].sort((a, b) => b[1] - a[1])[0][0];
    return `(${lit(state)},${lit(k)},${lit(name)},${c.n})`;
  }),
);
const bySource: Record<string, number> = {};
for (const p of places) bySource[`${p.source} (${p.license})`] = (bySource[`${p.source} (${p.license})`] ?? 0) + 1;
const meta = {
  [`state:${state}`]: JSON.stringify({ release, places: places.filter((p) => p.state === state).length, loaded_at: new Date().toISOString(), sources: bySource }),
};
const metaSql = Object.entries(meta).map(([k, v]) => `INSERT INTO directory_meta (key, value) VALUES (${lit(k)}, ${lit(v)}) ON CONFLICT(key) DO UPDATE SET value = excluded.value`);
// Rows of this state that the new release no longer has (run repeatedly until nothing is left).
const prune = `DELETE FROM places WHERE rowid IN (SELECT rowid FROM places WHERE state = ${lit(state)} AND release <> ${lit(release)} LIMIT 2000)`;

// ------------------------------------------------------------------ run
if (sqlOut) {
  writeFileSync(sqlOut, [...statements, prune, ...facetSql, ...metaSql].map((s) => `${s};`).join("\n"));
  console.log(`wrote ${statements.length} insert statements to ${sqlOut}`);
}

if (remote) {
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  const db = process.env.DIRECTORY_DB_ID;
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!account || !db || !token) throw new Error("Set CLOUDFLARE_ACCOUNT_ID, DIRECTORY_DB_ID and CLOUDFLARE_API_TOKEN");
  const url = `https://api.cloudflare.com/client/v4/accounts/${account}/d1/database/${db}/query`;
  class FatalD1Error extends Error {}
  const run = async (sql: string): Promise<{ changes: number }[]> => {
    for (let attempt = 1; ; attempt++) {
      try {
        const res = await fetch(url, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ sql }) });
        const body = (await res.json()) as { success: boolean; errors?: unknown; result?: { meta?: { changes?: number } }[] };
        if (res.ok && body.success) return (body.result ?? []).map((r) => ({ changes: r.meta?.changes ?? 0 }));
        const msg = `D1 ${res.status}: ${JSON.stringify(body.errors).slice(0, 500)}`;
        if (res.status < 500 && res.status !== 429) throw new FatalD1Error(msg);
        if (attempt >= 5) throw new Error(msg);
      } catch (err) {
        if (err instanceof FatalD1Error || attempt >= 5) throw err;
      }
      await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
    }
  };
  const started = Date.now();
  // A few statements per request keeps each request well under the API body limit.
  for (let i = 0; i < statements.length; i += 4) {
    await run(statements.slice(i, i + 4).join(";\n"));
    if ((i / 4) % 10 === 0) console.log(`  ${Math.min(i + 4, statements.length)}/${statements.length} statements (${Math.round((Date.now() - started) / 1000)}s)`);
  }
  let pruned = 0;
  for (;;) {
    const [r] = await run(prune);
    pruned += r?.changes ?? 0;
    if (!r?.changes) break;
  }
  for (let i = 0; i < facetSql.length; i += 4) await run(facetSql.slice(i, i + 4).join(";\n"));
  for (const s of metaSql) await run(s);
  console.log(`done: ${places.length} upserted, ${pruned} pruned, ${cats.size} categories, ${cities.size} cities, ${Math.round((Date.now() - started) / 1000)}s`);
}
