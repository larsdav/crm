import { useMemo, useState } from "react";
import type { FieldType, ReportSpec } from "../../../shared/report-core";
import { BarChart } from "../BarChart";
import { Badge, EmptyState } from "../ui";
import { money } from "../../lib/format";

export interface ReportResult {
  rows: { label: string | null; value: number; count: number }[];
  total: { value: number; count: number };
  truncated: boolean;
  value_type: "count" | "number" | "money";
  label_type: FieldType | null;
  currency: string | null;
  currencies: string[];
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function labelText(label: string | null, type: FieldType | null, spec: ReportSpec, memberName: (id: string) => string): string {
  if (label === null || label === "") return type === "user" ? "Unassigned" : "(empty)";
  if (type === "user") return memberName(label);
  if (spec.group_by?.bucket === "month") {
    const [y, m] = label.split("-");
    return `${MONTHS[Number(m) - 1]} ${y}`;
  }
  if (type === "enum") return label[0].toUpperCase() + label.slice(1);
  return label;
}

export function ResultView({ spec, r, labelOf }: { spec: ReportSpec; r: ReportResult; labelOf: (l: string | null) => string }) {
  const fmt = useMemo(() => {
    if (r.value_type === "money") return (v: number) => money(Math.round(v), r.currency ?? "USD", true);
    if (r.value_type === "number") return (v: number) => v.toLocaleString(undefined, { maximumFractionDigits: 1 });
    return (v: number) => Math.round(v).toLocaleString();
  }, [r]);
  const fullFmt = r.value_type === "money" ? (v: number) => money(Math.round(v), r.currency ?? "USD") : fmt;
  const totalLabel =
    spec.measure.fn === "count" ? "Total"
    : spec.measure.fn === "sum" ? "Total"
    : spec.measure.fn === "avg" ? "Overall average"
    : spec.measure.fn === "min" ? "Lowest"
    : "Highest";

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
        <p className="text-3xl font-semibold tabular-nums">{fullFmt(r.total.value)}</p>
        <p className="text-sm text-muted">
          {totalLabel}
          {spec.measure.fn !== "count" && ` across ${r.total.count.toLocaleString()} records`}
          {r.currency && <span className="ml-2"><Badge>{r.currency} only</Badge></span>}
        </p>
      </div>
      {spec.group_by &&
        (r.rows.length === 0 ? (
          <EmptyState title="No matching records" />
        ) : spec.group_by.bucket ? (
          <BarChart
            title="Over time"
            xKey="label"
            xLabel={spec.group_by.bucket[0].toUpperCase() + spec.group_by.bucket.slice(1)}
            data={r.rows.map((x) => ({ label: labelOf(x.label), value: x.value }))}
            series={[{ key: "value", label: "Value", color: "var(--color-series-1)" }]}
            format={fmt}
          />
        ) : (
          <HBars rows={r.rows.map((x) => ({ label: labelOf(x.label), value: x.value, count: x.count }))} format={fmt} full={fullFmt} showCount={spec.measure.fn !== "count"} />
        ))}
      {r.truncated && <p className="text-xs text-muted">Showing the top {spec.limit} groups.</p>}
    </div>
  );
}

/**
 * Horizontal bars for categories (long labels read left to right). One series:
 * thin bars from a shared baseline, values in text ink, a tooltip on hover/focus,
 * and a table view.
 */
function HBars({ rows, format, full, showCount }: { rows: { label: string; value: number; count: number }[]; format: (v: number) => string; full: (v: number) => string; showCount: boolean }) {
  const [table, setTable] = useState(false);
  const [hover, setHover] = useState<number | null>(null);
  const max = Math.max(1, ...rows.map((r) => r.value));
  return (
    <figure className="min-w-0">
      <figcaption className="mb-2 flex justify-end">
        <button type="button" className="h-7 rounded px-2 text-xs text-accent hover:bg-surface-2 hover:underline" onClick={() => setTable((t) => !t)} aria-pressed={table}>
          {table ? "Chart" : "Table"}
        </button>
      </figcaption>
      {table ? (
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-xs text-muted">
              <th className="py-1 font-medium">Group</th>
              <th className="py-1 text-right font-medium">Value</th>
              {showCount && <th className="py-1 text-right font-medium">Records</th>}
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={i} className="border-t border-border">
                <td className="py-1">{r.label}</td>
                <td className="py-1 text-right tabular-nums">{full(r.value)}</td>
                {showCount && <td className="py-1 text-right tabular-nums">{r.count}</td>}
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <ul className="space-y-[2px]" onPointerLeave={() => setHover(null)}>
          {rows.map((r, i) => (
            <li
              key={i}
              tabIndex={0}
              aria-label={`${r.label}: ${full(r.value)}${showCount ? `, ${r.count} records` : ""}`}
              className="relative grid grid-cols-[minmax(80px,180px)_1fr_auto] items-center gap-3 rounded-sm px-1 py-1 outline-offset-2 hover:bg-surface-2/60 focus-visible:bg-surface-2/60"
              onPointerEnter={() => setHover(i)}
              onFocus={() => setHover(i)}
              onBlur={() => setHover(null)}
            >
              <span className="truncate text-sm" title={r.label}>
                {r.label}
              </span>
              <span className="h-4">
                <span
                  className="block h-full rounded-r-[4px]"
                  style={{ width: `${(r.value / max) * 100}%`, minWidth: r.value > 0 ? 2 : 0, background: "var(--color-series-1)" }}
                />
              </span>
              <span className="text-right text-sm tabular-nums">{format(r.value)}</span>
              {hover === i && (
                <span role="tooltip" className="pointer-events-none absolute right-16 top-full z-10 mt-1 whitespace-nowrap rounded-md border border-border bg-bg px-2.5 py-1.5 text-xs shadow-lg">
                  <span className="text-muted">{r.label}: </span>
                  {full(r.value)}
                  {showCount && <span className="text-muted"> · {r.count} records</span>}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </figure>
  );
}
