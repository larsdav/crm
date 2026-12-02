/**
 * Warehouse feed for BI tools (BigQuery, Snowflake, Fivetran/Airbyte HTTP
 * sources, spreadsheets):
 *
 *   GET /api/w/:wid/warehouse/tables          which tables exist
 *   GET /api/w/:wid/warehouse/<table>.csv     the whole table, streamed
 *   GET /api/w/:wid/changes?after=<seq>       every change since a cursor
 *
 * Use an API key (Settings → API keys) or an admin session. Secrets (webhook
 * signing keys) and internal bookkeeping tables are never included.
 */
import { Hono } from "hono";
import { neutralizeFormula } from "../../shared/csv-safe";
import { z } from "zod";
import { type AppEnv, type Ctx, hasRole, parse, workspaceStub } from "../lib/context";
import { AppError } from "../lib/errors";

export const warehouse = new Hono<AppEnv>();

export const WAREHOUSE_TABLES = [
  "people", "companies", "deals", "tasks", "activities", "activity_links", "pipelines", "stages",
  "field_defs", "object_defs", "records", "products", "quotes", "quote_lines", "events",
] as const;

const stub = (c: Ctx) => workspaceStub(c.env, c.get("membership").workspace_id);
/** API keys (any role) or admins: the same people who can already read everything or export it. */
function requireWarehouseAccess(c: Ctx) {
  if (c.get("apiKey")) return;
  if (!hasRole(c.get("membership").role, "admin")) throw new AppError("forbidden", "Only admins (or API keys) can use the warehouse feed");
}

/** RFC 4180 field: quote when needed; objects become JSON text. */
export function csvField(v: unknown): string {
  if (v === null || v === undefined) return "";
  // Text can come from public forms; numbers are written as they are.
  const s = typeof v === "object" ? JSON.stringify(v) : typeof v === "string" ? neutralizeFormula(v) : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

warehouse.get("/warehouse/tables", (c) => {
  requireWarehouseAccess(c);
  const base = new URL(c.req.url).origin;
  return c.json({
    tables: WAREHOUSE_TABLES.map((t) => ({ name: t, csv: `${base}/api/w/${c.get("membership").workspace_id}/warehouse/${t}.csv` })),
    changes: `${base}/api/w/${c.get("membership").workspace_id}/changes?after=0`,
    notes: "Money columns are minor units (cents). Timestamps are Unix milliseconds. Soft-deleted rows have deleted_at set.",
  });
});

warehouse.get("/warehouse/:file{[a-z_]+\\.csv}", async (c) => {
  requireWarehouseAccess(c);
  const table = c.req.param("file").replace(/\.csv$/, "");
  if (!(WAREHOUSE_TABLES as readonly string[]).includes(table)) throw new AppError("not_found", "Unknown table");
  const s = stub(c);
  const enc = new TextEncoder();
  let after: unknown[] | null = null;
  let header: string[] | null = null;
  let done = false;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (done) return controller.close();
      const page = (await s.exportPage(table, after as never, 2000)) as unknown as { rows: Record<string, unknown>[]; next: unknown[] | null };
      let out = "";
      if (!header) {
        header = page.rows[0] ? Object.keys(page.rows[0]) : ((await s.tableColumns(table)) as string[]);
        out += `${header.map(csvField).join(",")}\r\n`;
      }
      for (const r of page.rows) out += `${header.map((k) => csvField(r[k])).join(",")}\r\n`;
      if (out) controller.enqueue(enc.encode(out));
      after = page.next;
      if (!after) done = true;
    },
  });
  return new Response(body, {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="${table}.csv"`,
      "cache-control": "private, no-store",
    },
  });
});

warehouse.get("/changes", async (c) => {
  requireWarehouseAccess(c);
  const q = parse(z.object({ after: z.coerce.number().int().min(0).default(0), limit: z.coerce.number().int().min(1).max(5000).default(1000) }), c.req.query());
  return c.json(await stub(c).changesSince(q.after, q.limit));
});
