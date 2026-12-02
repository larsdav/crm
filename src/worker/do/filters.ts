import type { ListQuery, ObjectType } from "../../shared/schema";
import { AppError } from "../lib/errors";

type Row = Record<string, SqlStorageValue>;
type Values = Record<string, unknown>;

export const HAS_CUSTOM: Record<ObjectType, boolean> = {
  people: true,
  companies: true,
  deals: true,
  tasks: false,
  records: true,
};

/** Explicit column allowlist per object type for multi-condition list filters. */
const FILTER_COLS: Record<ObjectType, Record<string, { expr: string; kind: "text" | "num" | "date" }>> = {
  people: {
    first_name: { expr: "t.first_name", kind: "text" },
    last_name: { expr: "t.last_name", kind: "text" },
    email: { expr: "t.email", kind: "text" },
    phone: { expr: "t.phone", kind: "text" },
    title: { expr: "t.title", kind: "text" },
    company_name: { expr: "c.name", kind: "text" },
    owner_id: { expr: "t.owner_id", kind: "text" },
  },
  companies: {
    name: { expr: "t.name", kind: "text" },
    domain: { expr: "t.domain", kind: "text" },
    industry: { expr: "t.industry", kind: "text" },
    size: { expr: "t.size", kind: "text" },
    city: { expr: "t.city", kind: "text" },
    state: { expr: "t.state", kind: "text" },
    owner_id: { expr: "t.owner_id", kind: "text" },
  },
  deals: {
    name: { expr: "t.name", kind: "text" },
    stage_id: { expr: "t.stage_id", kind: "text" },
    stage_kind: { expr: "s.kind", kind: "text" },
    currency: { expr: "t.currency", kind: "text" },
    amount_minor: { expr: "t.amount_minor", kind: "num" },
    close_date: { expr: "t.close_date", kind: "date" },
    company_name: { expr: "c.name", kind: "text" },
    owner_id: { expr: "t.owner_id", kind: "text" },
  },
  tasks: {
    title: { expr: "t.title", kind: "text" },
    assignee_id: { expr: "t.assignee_id", kind: "text" },
    related_type: { expr: "t.related_type", kind: "text" },
  },
  records: {
    name: { expr: "t.name", kind: "text" },
    owner_id: { expr: "t.owner_id", kind: "text" },
    company_name: { expr: "c.name", kind: "text" },
  },
};

export function applyListFilters(
  type: ObjectType,
  filters: NonNullable<ListQuery["filters"]>,
  where: string[],
  args: SqlStorageValue[],
) {
  for (const f of filters) {
    let expr: string | null = null;
    let kind: "text" | "num" | "date" = "text";
    if (f.field.startsWith("custom.") && HAS_CUSTOM[type]) {
      const key = f.field.slice(7);
      if (!/^[a-z][a-z0-9_]{0,40}$/.test(key)) continue;
      expr = `json_extract(t.custom, '$.${key}')`;
    } else {
      const col = FILTER_COLS[type][f.field];
      if (!col) continue;
      expr = col.expr;
      kind = col.kind;
    }
    const val = f.value ?? "";
    switch (f.op) {
      case "empty":
        where.push(`(${expr} IS NULL OR ${expr} = '')`);
        break;
      case "not_empty":
        where.push(`(${expr} IS NOT NULL AND ${expr} <> '')`);
        break;
      case "contains":
        where.push(`lower(coalesce(cast(${expr} as text), '')) LIKE ? ESCAPE '\\'`);
        args.push(`%${val.toLowerCase().replace(/[\\%_]/g, (m) => `\\${m}`)}%`);
        break;
      case "eq":
        if (kind === "num" && val !== "" && Number.isFinite(Number(val))) {
          where.push(`${expr} = ?`);
          args.push(Number(val));
        } else {
          where.push(`lower(coalesce(cast(${expr} as text), '')) = lower(?)`);
          args.push(val);
        }
        break;
      case "neq":
        where.push(`lower(coalesce(cast(${expr} as text), '')) <> lower(?)`);
        args.push(val);
        break;
      case "gte":
        if (kind === "num" && val !== "" && Number.isFinite(Number(val))) {
          where.push(`${expr} >= ?`);
          args.push(Number(val));
        } else {
          where.push(`${expr} >= ?`);
          args.push(val);
        }
        break;
      case "lte":
        if (kind === "num" && val !== "" && Number.isFinite(Number(val))) {
          where.push(`${expr} <= ?`);
          args.push(Number(val));
        } else {
          where.push(`${expr} <= ?`);
          args.push(val);
        }
        break;
    }
  }
}

/** Turn free text into a safe FTS5 prefix query: every word must match. */
export function ftsQuery(text: string): string | null {
  const words = text
    .toLowerCase()
    .split(/[^\p{L}\p{N}@.]+/u)
    .map((w) => w.replace(/["]/g, ""))
    .filter((w) => w.length > 0)
    .slice(0, 8);
  if (!words.length) return null;
  return words.map((w) => `"${w}"*`).join(" ");
}

export function parseRow(row: Row): Values {
  const out: Values = { ...row };
  for (const k of ["custom", "metadata", "options", "data", "events", "trigger", "actions", "enrichment", "public_records", "bill_to"]) {
    if (typeof out[k] === "string") {
      try {
        out[k] = JSON.parse(out[k] as string);
      } catch {
        // leave as string
      }
    }
  }
  return out;
}

export function encodeCursor(v: [SqlStorageValue, string]): string {
  const bytes = new TextEncoder().encode(JSON.stringify(v));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function decodeCursor(c: string): [SqlStorageValue, string] {
  try {
    const b64 = c.replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const bin = atob(padded);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const v = JSON.parse(new TextDecoder().decode(bytes));
    if (Array.isArray(v) && v.length === 2 && typeof v[1] === "string") return v as [SqlStorageValue, string];
  } catch {
    // fall through
  }
  throw new AppError("bad_request", "Invalid cursor");
}

export function recordTitle(type: string, r: Row): string {
  const s = (v: SqlStorageValue) => (v == null ? "" : String(v));
  if (type === "people") return `${s(r.first_name)} ${s(r.last_name)}`.trim();
  if (type === "tasks") return s(r.title);
  return s(r.name);
}

/** Template placeholders for automation text: {{name}}. */
export function fill(template: string, name: string): string {
  return template.replace(/\{\{\s*name\s*\}\}/g, name);
}

export function searchDoc(type: ObjectType, r: Row): { title: string; body: string } {
  const s = (v: SqlStorageValue) => (v == null ? "" : String(v));
  switch (type) {
    case "people":
      return { title: `${s(r.first_name)} ${s(r.last_name)}`.trim(), body: [r.email, r.title, r.phone].map(s).join(" ") };
    case "companies":
      return { title: s(r.name), body: [r.domain, r.industry, r.city, r.description].map(s).join(" ") };
    case "deals":
      return { title: s(r.name), body: "" };
    case "tasks":
      return { title: s(r.title), body: s(r.notes) };
    case "records":
      return { title: s(r.name), body: "" };
  }
}

export function splitName(name: string | null | undefined, email: string): [string, string | null] {
  const clean = (name ?? "").replace(/["']/g, "").trim();
  if (clean && !clean.includes("@")) {
    const parts = clean.split(/\s+/);
    return [parts[0], parts.slice(1).join(" ") || null];
  }
  const local = email.split("@")[0].split(/[._-]+/).filter(Boolean);
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
  return [cap(local[0] ?? email), local.length > 1 ? local.slice(1).map(cap).join(" ") : null];
}

export function slugify(s: string): string {
  return s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40);
}
