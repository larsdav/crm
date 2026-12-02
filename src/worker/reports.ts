/**
 * Compile a validated report spec into one parameterized SQL query.
 *
 * Every SQL fragment comes from the fixed field catalog (src/shared/reports.ts);
 * values from the spec are always bound parameters. checkSpec() must have
 * accepted the spec against the same catalog first.
 */
import { BASE_WHERE, type FieldType, FROM, type ReportField, type ReportObjectInfo, type ReportSpec, checkSpec, dateBounds } from "../shared/reports";

export interface CompiledReport {
  grouped: { sql: string; args: (string | number)[] } | null;
  total: { sql: string; args: (string | number)[] };
  value_type: "count" | "number" | "money";
  label_type: FieldType | null;
  currency: string | null;
}

const DAY_FMT = { day: "%Y-%m-%d", week: "%Y-W%W", month: "%Y-%m", year: "%Y" } as const;

function bucketExpr(f: ReportField, bucket: "day" | "week" | "month" | "quarter" | "year"): string {
  const x = f.type === "time" ? `(${f.sql}) / 1000, 'unixepoch'` : f.sql;
  if (bucket === "quarter") return `(strftime('%Y', ${x}) || '-Q' || ((CAST(strftime('%m', ${x}) AS INTEGER) + 2) / 3))`;
  return `strftime('${DAY_FMT[bucket]}', ${x})`;
}

const toDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export function compileReport(
  spec: ReportSpec,
  catalog: ReportObjectInfo[],
  ctx: { now: number; userId: string; defaultCurrency: string; ownerOnly?: boolean },
): CompiledReport {
  const { obj, field } = checkSpec(spec, catalog);
  const where: string[] = [BASE_WHERE[spec.object]];
  const args: (string | number)[] = [];
  // Owner-only workspaces: a member's reports count only what they own (tasks: assigned to them; activities: theirs).
  if (ctx.ownerOnly) {
    where.push(`t.${spec.object === "tasks" ? "assignee_id" : spec.object === "activities" ? "actor_id" : "owner_id"} = ?`);
    args.push(ctx.userId);
  }
  if (spec.object === "records") {
    where.push("t.object_id = ?");
    args.push(obj.object_id!);
  }

  // Comparable value for a field: money in minor units, dates as strings, times as ms, "me" as the caller.
  const value = (f: ReportField, v: unknown): string | number => {
    if (f.type === "money") return Math.round(Number(v) * 100);
    if (f.type === "number") return Number(v);
    if (f.type === "user" && v === "me") return ctx.userId;
    if (f.type === "bool") return v === true || v === "true" || v === 1 ? 1 : 0;
    if (f.type === "time") return typeof v === "number" ? v : Date.parse(`${String(v).slice(0, 10)}T00:00:00Z`);
    if (f.type === "date") return String(v).slice(0, 10);
    return String(v);
  };
  const ci = (f: ReportField) => f.type === "text" || f.type === "enum";
  const DAY_MS = 86_400_000;
  const isDateString = (v: unknown) => typeof v === "string";
  const dayStart = (v: unknown) => Date.parse(`${String(v).slice(0, 10)}T00:00:00Z`);
  for (const flt of spec.filters) {
    const f = field(flt.field);
    const e = f.sql;
    const lower = ci(f) ? (s: string) => `lower(${s})` : (s: string) => s;
    switch (flt.op) {
      case "empty":
        where.push(`(${e} IS NULL OR ${e} = '')`);
        break;
      case "not_empty":
        where.push(`(${e} IS NOT NULL AND ${e} <> '')`);
        break;
      case "contains":
        where.push(`${e} LIKE ? ESCAPE '\\'`);
        args.push(`%${String(flt.value).replace(/[\\%_]/g, (m) => `\\${m}`)}%`);
        break;
      case "in": {
        const list = (Array.isArray(flt.value) ? flt.value : [flt.value]).slice(0, 50);
        if (f.type === "time" && list.some(isDateString)) {
          const clauses = list.map((v) => {
            if (isDateString(v)) {
              const start = dayStart(v);
              args.push(start, start + DAY_MS);
              return `(${e} >= ? AND ${e} < ?)`;
            }
            args.push(value(f, v));
            return `${e} = ?`;
          });
          where.push(`(${clauses.join(" OR ")})`);
        } else {
          where.push(`${lower(e)} IN (${list.map(() => lower("?")).join(", ")})`);
          args.push(...list.map((v) => value(f, v)));
        }
        break;
      }
      case "eq":
        if (f.type === "time" && isDateString(flt.value)) {
          const start = dayStart(flt.value);
          where.push(`(${e} >= ? AND ${e} < ?)`);
          args.push(start, start + DAY_MS);
        } else {
          where.push(`${lower(e)} = ${lower("?")}`);
          args.push(value(f, flt.value));
        }
        break;
      case "neq":
        if (f.type === "time" && isDateString(flt.value)) {
          const start = dayStart(flt.value);
          where.push(`(${e} IS NULL OR ${e} < ? OR ${e} >= ?)`);
          args.push(start, start + DAY_MS);
        } else {
          where.push(`(${e} IS NULL OR ${lower(e)} <> ${lower("?")})`);
          args.push(value(f, flt.value));
        }
        break;
      default: {
        if (f.type === "time" && isDateString(flt.value)) {
          const start = dayStart(flt.value);
          if (flt.op === "lte") {
            where.push(`${e} < ?`);
            args.push(start + DAY_MS);
          } else if (flt.op === "gt") {
            where.push(`${e} >= ?`);
            args.push(start + DAY_MS);
          } else {
            const op = flt.op === "gte" ? ">=" : "<";
            where.push(`${e} ${op} ?`);
            args.push(start);
          }
        } else {
          const op = { gt: ">", gte: ">=", lt: "<", lte: "<=" }[flt.op];
          where.push(`${e} ${op} ?`);
          args.push(value(f, flt.value));
        }
      }
    }
  }
  if (spec.date) {
    const f = field(spec.date.field);
    const { from, to } = dateBounds(spec.date.range, ctx.now);
    if (from !== null) where.push(`${f.sql} >= ?`), args.push(f.type === "date" ? toDay(from) : from);
    if (to !== null) where.push(`${f.sql} < ?`), args.push(f.type === "date" ? toDay(to) : to);
  }

  // Money is never added up across currencies.
  const moneyInvolved =
    spec.object === "deals" &&
    ((spec.measure.field && field(spec.measure.field).type === "money") || spec.filters.some((x) => field(x.field).type === "money"));
  const currency = moneyInvolved ? (spec.currency ?? ctx.defaultCurrency) : null;
  if (currency) where.push("t.currency = ?"), args.push(currency);

  const m = spec.measure.fn === "count" ? null : field(spec.measure.field!);
  const agg = m ? `${spec.measure.fn}(${m.sql})` : "count(*)";
  const from = `FROM ${FROM[spec.object]} WHERE ${where.join(" AND ")}`;
  const value_type = m ? (m.type === "money" ? "money" : "number") : "count";

  let grouped: CompiledReport["grouped"] = null;
  let label_type: FieldType | null = null;
  if (spec.group_by) {
    const g = field(spec.group_by.field);
    label_type = g.type;
    const label = spec.group_by.bucket ? bucketExpr(g, spec.group_by.bucket) : g.type === "bool" ? `CASE WHEN ${g.sql} THEN 'Yes' ELSE 'No' END` : g.sql;
    const ord = g.order ?? "NULL";
    const sort =
      spec.sort ??
      (spec.group_by.bucket ? "label_asc" : g.order ? "ord" : "value_desc");
    const orderBy = {
      value_desc: "value DESC, label",
      value_asc: "value ASC, label",
      label_asc: "label IS NULL, label ASC",
      label_desc: "label IS NULL, label DESC",
      ord: "ord, label",
    }[sort];
    grouped = {
      sql: `SELECT label, value, n FROM (SELECT ${label} AS label, ${agg} AS value, count(*) AS n, ${ord} AS ord ${from} GROUP BY 1) ORDER BY ${orderBy} LIMIT ?`,
      args: [...args, spec.limit + 1],
    };
  }
  return { grouped, total: { sql: `SELECT ${agg} AS value, count(*) AS n ${from}`, args }, value_type, label_type, currency };
}
