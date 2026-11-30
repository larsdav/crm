/**
 * Reports: a small, safe query language.
 *
 * A report is a JSON spec ("sum of amount of deals, grouped by stage, closed
 * this quarter"). The server compiles it to SQL using only the fixed
 * expressions in the field catalog below; user input and AI output only ever
 * pick from the catalog or become bound parameters. Plain-English questions are
 * turned into a spec by the AI, validated exactly like a hand-built one, and the
 * spec is shown back to the user as a sentence so they can see what was counted.
 */
import { z } from "zod";

export const REPORT_OBJECTS = ["deals", "people", "companies", "tasks", "activities", "records"] as const;
export type ReportObject = (typeof REPORT_OBJECTS)[number];

/** text: free text · enum: fixed values · number · money (minor units) · date: 'YYYY-MM-DD' · time: epoch ms · user: member id · bool */
export type FieldType = "text" | "enum" | "number" | "money" | "date" | "time" | "user" | "bool";

export interface ReportField {
  key: string;
  label: string;
  type: FieldType;
  /** SQL expression over the object's FROM clause. Fixed strings only, never user input. */
  sql: string;
  /** Sort expression when grouping by this field (aggregate), e.g. pipeline order for stages. */
  order?: string;
  values?: string[];
}

export interface ReportObjectInfo {
  key: ReportObject;
  /** Custom-object id when key is "records". */
  object_id?: string;
  label: string;
  fields: ReportField[];
}

const t = (key: string, label: string, type: FieldType, sql: string, extra: Partial<ReportField> = {}): ReportField => ({ key, label, type, sql, ...extra });

const BASE: Record<Exclude<ReportObject, "records">, { label: string; fields: ReportField[] }> = {
  deals: {
    label: "Deals",
    fields: [
      t("name", "Name", "text", "t.name"),
      t("stage", "Stage", "text", "s.name", { order: "min(pl.position * 1000 + s.position)" }),
      t("pipeline", "Pipeline", "text", "pl.name", { order: "min(pl.position)" }),
      t("status", "Status", "enum", "s.kind", { values: ["open", "won", "lost"] }),
      t("owner", "Owner", "user", "t.owner_id"),
      t("company", "Company", "text", "c.name"),
      t("amount", "Amount", "money", "t.amount_minor"),
      t("weighted_amount", "Weighted amount", "money", "(t.amount_minor * s.probability / 100)"),
      t("probability", "Stage probability (%)", "number", "s.probability"),
      t("currency", "Currency", "text", "t.currency"),
      t("close_date", "Expected close date", "date", "t.close_date"),
      t("created_at", "Created", "time", "t.created_at"),
      t("closed_at", "Closed (won or lost)", "time", "t.closed_at"),
      t("cycle_days", "Sales cycle (days)", "number", "((t.closed_at - t.created_at) / 86400000.0)"),
      t("last_activity_at", "Last activity", "time", "t.last_activity_at"),
    ],
  },
  people: {
    label: "People",
    fields: [
      t("name", "Name", "text", "(t.first_name || coalesce(' ' || t.last_name, ''))"),
      t("title", "Job title", "text", "t.title"),
      t("company", "Company", "text", "c.name"),
      t("email_domain", "Email domain", "text", "lower(substr(t.email, instr(t.email, '@') + 1))"),
      t("owner", "Owner", "user", "t.owner_id"),
      t("created_at", "Created", "time", "t.created_at"),
      t("last_activity_at", "Last activity", "time", "t.last_activity_at"),
    ],
  },
  companies: {
    label: "Companies",
    fields: [
      t("name", "Name", "text", "t.name"),
      t("industry", "Industry", "text", "t.industry"),
      t("size", "Size", "text", "t.size"),
      t("domain", "Domain", "text", "t.domain"),
      t("city", "City", "text", "t.city"),
      t("state", "State", "text", "t.state"),
      t("owner", "Owner", "user", "t.owner_id"),
      t("created_at", "Created", "time", "t.created_at"),
      t("last_activity_at", "Last activity", "time", "t.last_activity_at"),
    ],
  },
  tasks: {
    label: "Tasks",
    fields: [
      t("title", "Title", "text", "t.title"),
      t("status", "Status", "enum", "CASE WHEN t.done_at IS NULL THEN 'open' ELSE 'done' END", { values: ["open", "done"] }),
      t("assignee", "Assignee", "user", "t.assignee_id"),
      t("related_type", "Related to", "enum", "t.related_type", { values: ["people", "companies", "deals", "records"] }),
      t("due_at", "Due", "time", "t.due_at"),
      t("done_at", "Completed", "time", "t.done_at"),
      t("created_at", "Created", "time", "t.created_at"),
    ],
  },
  activities: {
    label: "Activities (emails, notes, calls, meetings)",
    fields: [
      t("type", "Type", "enum", "t.type", { values: ["email", "note", "call", "meeting"] }),
      t("direction", "Direction", "enum", "t.direction", { values: ["inbound", "outbound"] }),
      t("actor", "Logged by", "user", "t.actor_id"),
      t("source", "Source", "text", "t.source"),
      t("occurred_at", "Date", "time", "t.occurred_at"),
    ],
  },
};

const RECORD_FIELDS: ReportField[] = [
  t("name", "Name", "text", "t.name"),
  t("company", "Company", "text", "c.name"),
  t("owner", "Owner", "user", "t.owner_id"),
  t("created_at", "Created", "time", "t.created_at"),
  t("updated_at", "Updated", "time", "t.updated_at"),
  t("last_activity_at", "Last activity", "time", "t.last_activity_at"),
];

export const FROM: Record<ReportObject, string> = {
  deals: `deals t JOIN stages s ON s.id = t.stage_id JOIN pipelines pl ON pl.id = t.pipeline_id LEFT JOIN companies c ON c.id = t.company_id`,
  people: `people t LEFT JOIN companies c ON c.id = t.company_id`,
  companies: `companies t`,
  tasks: `tasks t`,
  activities: `activities t`,
  records: `records t LEFT JOIN companies c ON c.id = t.company_id`,
};
/** Always-on conditions: live rows only; system entries aren't activities. */
export const BASE_WHERE: Record<ReportObject, string> = {
  deals: "t.deleted_at IS NULL",
  people: "t.deleted_at IS NULL",
  companies: "t.deleted_at IS NULL",
  tasks: "t.deleted_at IS NULL",
  activities: "t.deleted_at IS NULL AND t.type <> 'system'",
  records: "t.deleted_at IS NULL",
};

export interface CatalogInput {
  fieldDefs: { object_type: string; key: string; label: string; type: string; options: string[] }[];
  objects: { id: string; plural: string }[];
}

const SAFE_KEY = /^[a-z0-9_]{1,64}$/;

/** Every reportable object with its fields, including custom fields and custom objects. */
export function buildCatalog(input: CatalogInput): ReportObjectInfo[] {
  const custom = (scope: string): ReportField[] =>
    input.fieldDefs
      .filter((f) => f.object_type === scope && SAFE_KEY.test(f.key))
      .map((f) => {
        const type: FieldType = f.type === "number" ? "number" : f.type === "date" ? "date" : f.type === "checkbox" ? "bool" : f.type === "select" ? "enum" : "text";
        return t(`custom.${f.key}`, f.label, type, `json_extract(t.custom, '$.${f.key}')`, f.type === "select" ? { values: f.options } : {});
      });
  const out: ReportObjectInfo[] = (["deals", "people", "companies", "tasks", "activities"] as const).map((k) => ({
    key: k,
    label: BASE[k].label,
    fields: [...BASE[k].fields, ...(k === "deals" || k === "people" || k === "companies" ? custom(k) : [])],
  }));
  for (const o of input.objects) out.push({ key: "records", object_id: o.id, label: o.plural, fields: [...RECORD_FIELDS, ...custom(o.id)] });
  return out;
}

// ------------------------------------------------------------------ spec

const ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
export const DATE_PRESETS = [
  "today", "yesterday", "last_7_days", "last_30_days", "last_90_days", "last_12_months",
  "this_week", "this_month", "last_month", "this_quarter", "last_quarter", "this_year", "last_year",
  "next_30_days", "next_90_days", "next_quarter",
] as const;
export const BUCKETS = ["day", "week", "month", "quarter", "year"] as const;
export const MEASURES = ["count", "sum", "avg", "min", "max"] as const;
export const OPS = ["eq", "neq", "in", "contains", "gt", "gte", "lt", "lte", "empty", "not_empty"] as const;

const filterValue = z.union([z.string().max(200), z.number().finite(), z.boolean(), z.array(z.string().max(200)).max(50)]);
export const reportSpec = z.object({
  object: z.enum(REPORT_OBJECTS),
  object_id: z.string().regex(ID).optional(),
  measure: z.object({ fn: z.enum(MEASURES), field: z.string().max(80).optional() }).default({ fn: "count" }),
  group_by: z.object({ field: z.string().max(80), bucket: z.enum(BUCKETS).optional() }).nullable().optional(),
  filters: z
    .array(z.object({ field: z.string().max(80), op: z.enum(OPS), value: filterValue.optional() }))
    .max(10)
    .default([]),
  date: z
    .object({
      field: z.string().max(80),
      range: z.union([z.enum(DATE_PRESETS), z.object({ from: z.iso.date().optional(), to: z.iso.date().optional() })]),
    })
    .nullable()
    .optional(),
  sort: z.enum(["value_desc", "value_asc", "label_asc", "label_desc"]).optional(),
  limit: z.number().int().min(1).max(100).default(25),
  chart: z.enum(["bar", "table", "number"]).optional(),
  /** Money is never summed across currencies; defaults to the workspace's most common one. */
  currency: z.string().regex(/^[A-Z]{3}$/).optional(),
});
export type ReportSpec = z.infer<typeof reportSpec>;

export function findObject(catalog: ReportObjectInfo[], spec: Pick<ReportSpec, "object" | "object_id">): ReportObjectInfo | undefined {
  return catalog.find((o) => o.key === spec.object && (spec.object !== "records" || o.object_id === spec.object_id));
}

/** Throws a readable message if the spec references anything outside the catalog. */
export function checkSpec(spec: ReportSpec, catalog: ReportObjectInfo[]): { obj: ReportObjectInfo; field: (k: string) => ReportField } {
  const obj = findObject(catalog, spec);
  if (!obj) throw new Error(spec.object === "records" ? "Pick which custom object to report on" : `Unknown object "${spec.object}"`);
  const field = (k: string) => {
    const f = obj.fields.find((x) => x.key === k);
    if (!f) throw new Error(`${obj.label} have no field "${k}"`);
    return f;
  };
  if (spec.measure.fn !== "count") {
    if (!spec.measure.field) throw new Error(`Pick a field to ${spec.measure.fn === "avg" ? "average" : spec.measure.fn}`);
    const f = field(spec.measure.field);
    if (!["number", "money"].includes(f.type)) throw new Error(`Can't ${spec.measure.fn} "${f.label}": it isn't a number`);
  }
  if (spec.group_by) {
    const g = field(spec.group_by.field);
    if (spec.group_by.bucket && !["date", "time"].includes(g.type)) throw new Error(`"${g.label}" isn't a date, so it can't be grouped by ${spec.group_by.bucket}`);
    if (["date", "time"].includes(g.type) && !spec.group_by.bucket) spec.group_by.bucket = "month";
    if (["number", "money"].includes(g.type)) throw new Error(`Grouping by a number ("${g.label}") isn't supported`);
  }
  for (const f of spec.filters) {
    const d = field(f.field);
    if (!["empty", "not_empty"].includes(f.op) && f.value === undefined) throw new Error(`Filter on "${d.label}" needs a value`);
    if (["gt", "gte", "lt", "lte"].includes(f.op) && !["number", "money", "date", "time"].includes(d.type)) throw new Error(`"${d.label}" can't be compared with greater/less than`);
    const isValue = !["empty", "not_empty"].includes(f.op);
    const vals = Array.isArray(f.value) ? f.value : [f.value];
    if (isValue && (d.type === "date" || d.type === "time") && !vals.every((v) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)))) {
      throw new Error(`"${d.label}" needs a date like 2026-01-31`);
    }
    if (isValue && (d.type === "number" || d.type === "money") && !vals.every((v) => typeof v === "number" || (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))))) {
      throw new Error(`"${d.label}" needs a number`);
    }
  }
  if (spec.date) {
    const d = field(spec.date.field);
    if (!["date", "time"].includes(d.type)) throw new Error(`"${d.label}" isn't a date`);
  }
  return { obj, field };
}

/** [from, to) in UTC for a preset or explicit range, as ms timestamps. */
export function dateBounds(range: NonNullable<ReportSpec["date"]>["range"], now: number): { from: number | null; to: number | null } {
  if (typeof range === "object") {
    return { from: range.from ? Date.parse(`${range.from}T00:00:00Z`) : null, to: range.to ? Date.parse(`${range.to}T00:00:00Z`) + 86_400_000 : null };
  }
  const d = new Date(now);
  const Y = d.getUTCFullYear();
  const M = d.getUTCMonth();
  const day = Date.UTC(Y, M, d.getUTCDate());
  const DAYMS = 86_400_000;
  const q = Math.floor(M / 3) * 3;
  const dow = (d.getUTCDay() + 6) % 7; // Monday = 0
  switch (range) {
    case "today": return { from: day, to: day + DAYMS };
    case "yesterday": return { from: day - DAYMS, to: day };
    case "last_7_days": return { from: day - 6 * DAYMS, to: day + DAYMS };
    case "last_30_days": return { from: day - 29 * DAYMS, to: day + DAYMS };
    case "last_90_days": return { from: day - 89 * DAYMS, to: day + DAYMS };
    case "last_12_months": return { from: Date.UTC(Y, M - 11, 1), to: Date.UTC(Y, M + 1, 1) };
    case "this_week": return { from: day - dow * DAYMS, to: day + (7 - dow) * DAYMS };
    case "this_month": return { from: Date.UTC(Y, M, 1), to: Date.UTC(Y, M + 1, 1) };
    case "last_month": return { from: Date.UTC(Y, M - 1, 1), to: Date.UTC(Y, M, 1) };
    case "this_quarter": return { from: Date.UTC(Y, q, 1), to: Date.UTC(Y, q + 3, 1) };
    case "last_quarter": return { from: Date.UTC(Y, q - 3, 1), to: Date.UTC(Y, q, 1) };
    case "next_quarter": return { from: Date.UTC(Y, q + 3, 1), to: Date.UTC(Y, q + 6, 1) };
    case "this_year": return { from: Date.UTC(Y, 0, 1), to: Date.UTC(Y + 1, 0, 1) };
    case "last_year": return { from: Date.UTC(Y - 1, 0, 1), to: Date.UTC(Y, 0, 1) };
    case "next_30_days": return { from: day, to: day + 30 * DAYMS };
    case "next_90_days": return { from: day, to: day + 90 * DAYMS };
  }
}

const PRESET_TEXT: Record<(typeof DATE_PRESETS)[number], string> = {
  today: "today", yesterday: "yesterday", last_7_days: "in the last 7 days", last_30_days: "in the last 30 days",
  last_90_days: "in the last 90 days", last_12_months: "in the last 12 months", this_week: "this week", this_month: "this month",
  last_month: "last month", this_quarter: "this quarter", last_quarter: "last quarter", this_year: "this year", last_year: "last year",
  next_30_days: "in the next 30 days", next_90_days: "in the next 90 days", next_quarter: "next quarter",
};
const OP_TEXT: Record<(typeof OPS)[number], string> = {
  eq: "is", neq: "is not", in: "is one of", contains: "contains", gt: "is more than", gte: "is at least", lt: "is less than", lte: "is at most",
  empty: "is empty", not_empty: "is not empty",
};

/** The spec as one plain sentence, so people can check what a report actually counts. */
export function describeSpec(spec: ReportSpec, catalog: ReportObjectInfo[], userName: (id: string) => string = (id) => id): string {
  const obj = findObject(catalog, spec);
  if (!obj) return "Unknown report";
  const label = (k: string) => obj.fields.find((f) => f.key === k)?.label.toLowerCase() ?? k;
  const what = obj.label.split(" (")[0].toLowerCase();
  const measure =
    spec.measure.fn === "count"
      ? `Number of ${what}`
      : `${{ sum: "Total", avg: "Average", min: "Lowest", max: "Highest" }[spec.measure.fn]} ${label(spec.measure.field ?? "")} of ${what}`;
  const parts = [measure];
  if (spec.group_by) parts.push(`by ${label(spec.group_by.field)}${spec.group_by.bucket ? ` (per ${spec.group_by.bucket})` : ""}`);
  const conds = spec.filters.map((f) => {
    const d = obj.fields.find((x) => x.key === f.field);
    let v = Array.isArray(f.value) ? f.value.join(", ") : String(f.value ?? "");
    if (d?.type === "user") v = Array.isArray(f.value) ? f.value.map((x) => (x === "me" ? "me" : userName(x))).join(", ") : f.value === "me" ? "me" : userName(v);
    if (d?.type === "money" && typeof f.value === "number") v = f.value.toLocaleString("en-US");
    return `${label(f.field)} ${OP_TEXT[f.op]}${["empty", "not_empty"].includes(f.op) ? "" : ` ${v}`}`;
  });
  if (conds.length) parts.push(`where ${conds.join(" and ")}`);
  if (spec.date) {
    const r = spec.date.range;
    parts.push(
      `with ${label(spec.date.field)} ${typeof r === "string" ? PRESET_TEXT[r] : `${r.from ? `from ${r.from}` : ""}${r.from && r.to ? " " : ""}${r.to ? `to ${r.to}` : ""}`}`,
    );
  }
  return parts.join(", ") + ".";
}
