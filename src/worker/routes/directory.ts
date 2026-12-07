/**
 * "Find companies": search the shared open-data directory and add listings to
 * the workspace as companies. The directory is read-only and holds no people.
 */
import { Hono } from "hono";
import { z } from "zod";
import { categoryLabel, DIRECTORY_ATTRIBUTION } from "../../shared/directory";
import { ftsQuery } from "../do/workspace";
import type { ViewerScope } from "../do/visibility";
import { type AppEnv, jsonBody, parse, requireRole, viewerOf, workspaceStub } from "../lib/context";
import { AppError } from "../lib/errors";

export const directory = new Hono<AppEnv>();

export const PAGE_SIZE = 50;
const MAX_PAGE = 40;
const COLUMNS = "p.id, p.name, p.category, p.website, p.domain, p.domain_shared, p.phone, p.email, p.street, p.city, p.state, p.postal_code, p.low_confidence, p.source, p.license";

export const searchQuery = z.object({
  q: z.string().trim().max(120).optional(),
  state: z.string().regex(/^[A-Z]{2}$/).default("MN"),
  city: z.string().regex(/^[a-z0-9 ]{1,80}$/).optional(),
  category: z.string().regex(/^[a-z0-9_]{1,60}$/).optional(),
  website: z.enum(["1"]).optional(),
  phone: z.enum(["1"]).optional(),
  unverified: z.enum(["1"]).optional(),
  page: z.coerce.number().int().min(0).max(MAX_PAGE).default(0),
});
export type SearchQuery = z.infer<typeof searchQuery>;

/** Parameterised SQL for a directory search. Text search uses FTS5; otherwise listings sort by name. */
export function buildSearch(q: SearchQuery): { sql: string; args: (string | number)[] } | null {
  const where = ["p.state = ?"];
  const args: (string | number)[] = [q.state];
  if (!q.unverified) where.push("p.low_confidence = 0");
  if (q.city) where.push("p.city_key = ?"), args.push(q.city);
  if (q.category) where.push("p.category = ?"), args.push(q.category);
  if (q.website) where.push("p.domain IS NOT NULL");
  if (q.phone) where.push("p.phone IS NOT NULL");
  const match = q.q ? ftsQuery(q.q) : null;
  // Text with nothing searchable in it ("*)(") finds nothing, rather than everything.
  if (q.q && !match) return null;
  const limit = PAGE_SIZE + 1;
  const offset = q.page * PAGE_SIZE;
  if (match) {
    return {
      sql: `SELECT ${COLUMNS} FROM places_fts f JOIN places p ON p.rowid = f.rowid
            WHERE places_fts MATCH ? AND ${where.join(" AND ")}
            ORDER BY bm25(places_fts, 10.0, 2.0, 1.0) LIMIT ? OFFSET ?`,
      args: [match, ...args, limit, offset],
    };
  }
  return { sql: `SELECT ${COLUMNS} FROM places p WHERE ${where.join(" AND ")} ORDER BY p.name, p.id LIMIT ? OFFSET ?`, args: [...args, limit, offset] };
}

directory.get("/directory/facets", async (c) => {
  const state = parse(z.object({ state: z.string().regex(/^[A-Z]{2}$/).default("MN") }), c.req.query()).state;
  const db = c.env.DIRECTORY;
  const [cats, cities, meta] = await db.batch([
    db.prepare(`SELECT category, n FROM facet_categories WHERE state = ? ORDER BY n DESC`).bind(state),
    db.prepare(`SELECT city_key, city, n FROM facet_cities WHERE state = ? ORDER BY n DESC LIMIT 400`).bind(state),
    db.prepare(`SELECT key, value FROM directory_meta WHERE key LIKE 'state:%'`),
  ]);
  const states = (meta.results as { key: string; value: string }[]).map((m) => ({ state: m.key.slice(6), ...JSON.parse(m.value) }));
  c.header("cache-control", "private, max-age=300");
  return c.json({
    state,
    states: states.map((s) => ({ state: s.state, places: s.places, release: s.release })),
    categories: (cats.results as { category: string; n: number }[]).map((x) => ({ ...x, label: categoryLabel(x.category) })),
    cities: (cities.results as { city_key: string; city: string; n: number }[]).sort((a, b) => a.city.localeCompare(b.city)),
    attribution: DIRECTORY_ATTRIBUTION,
  });
});

directory.get("/directory/search", async (c) => {
  const q = parse(searchQuery, c.req.query());
  const rl = await c.env.RL_SEARCH.limit({ key: `user:${c.get("user").id}` });
  if (!rl.success) throw new AppError("rate_limited", "Slow down a little");
  return c.json(await searchDirectory(c.env, c.get("membership").workspace_id, q, viewerOf(c)));
});

/** Search the directory and mark listings already in this workspace's CRM. */
export async function searchDirectory(env: Env, workspaceId: string, q: SearchQuery, viewer?: ViewerScope) {
  const built = buildSearch(q);
  if (!built) return { items: [], page: q.page, has_more: false };
  const rows = (await env.DIRECTORY.prepare(built.sql).bind(...built.args).all<Record<string, unknown> & { id: string; name: string; city: string | null; phone: string | null; domain: string | null; domain_shared: number; category: string | null }>()).results;
  const items = rows.slice(0, PAGE_SIZE);
  const matches = items.length
    ? ((await workspaceStub(env, workspaceId).directoryMatches(
        items.map((p) => ({ id: p.id, domain: p.domain_shared ? null : p.domain })),
        viewer,
      )) as Record<string, string>)
    : {};
  return {
    items: items.map((p) => ({ ...p, category_label: categoryLabel(p.category), company_id: matches[p.id] ?? null })),
    page: q.page,
    has_more: rows.length > PAGE_SIZE && q.page < MAX_PAGE,
  };
}

/** Copy listings into the workspace as companies (deduped). */
export const addInput = z.object({ ids: z.array(z.string().uuid().or(z.string().regex(/^[0-9a-f]{32}$/))).min(1).max(100) });
directory.post("/directory/add", async (c) => {
  requireRole(c, "member");
  const { ids } = parse(addInput, await jsonBody(c, 20_000));
  return c.json(await addToCrm(c.env, c.get("membership").workspace_id, ids, c.get("user").id, viewerOf(c)));
});

export async function addToCrm(env: Env, workspaceId: string, ids: string[], actorId: string, viewer?: ViewerScope) {
  const rows = (
    await env.DIRECTORY.prepare(
      `SELECT id, name, category, CASE WHEN domain_shared = 1 THEN NULL ELSE domain END AS domain, phone, street, city, state, postal_code
       FROM places WHERE id IN (${ids.map(() => "?").join(",")})`,
    )
      .bind(...ids)
      .all<{ id: string; name: string; category: string | null; domain: string | null; phone: string | null; street: string | null; city: string | null; state: string | null; postal_code: string | null }>()
  ).results;
  if (!rows.length) throw new AppError("not_found", "Those listings weren't found");
  const added = (await workspaceStub(env, workspaceId).addFromDirectory(
    rows.map((r) => ({ ...r, industry: categoryLabel(r.category) })),
    { id: actorId },
    viewer,
  )) as { place_id: string; company_id: string; created: boolean }[];
  return { added: added.filter((a) => a.created).length, linked: added.filter((a) => !a.created).length, items: added };
}
