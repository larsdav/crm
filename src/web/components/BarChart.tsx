import { useId, useState } from "react";
import { cx } from "./ui";

export interface Series {
  key: string;
  label: string;
  /** CSS colour token, e.g. var(--color-series-1). */
  color: string;
}

/**
 * Small, dependency-free bar chart (one or two series, grouped).
 * - Thin bars with 4px rounded tops anchored to the baseline, 2px gaps.
 * - One y-scale only; recessive grid; values in text ink, never series colour.
 * - Hover/focus tooltip on every bar (keyboard reachable), legend for 2 series,
 *   and a table view so nothing depends on hover or colour.
 */
export function BarChart({
  title,
  data,
  series,
  xKey,
  xLabel,
  format,
  height = 180,
}: {
  title: string;
  data: Record<string, unknown>[];
  series: Series[];
  xKey: string;
  /** Header for the x column in table view. */
  xLabel?: string;
  format: (v: number) => string;
  height?: number;
}) {
  const [hover, setHover] = useState<{ i: number; x: number } | null>(null);
  const [table, setTable] = useState(false);
  const titleId = useId();
  const rawMax = Math.max(0, ...data.flatMap((d) => series.map((s) => Number(d[s.key]) || 0)));
  const max = Math.max(1, rawMax);
  const empty = rawMax === 0;
  // Thin x labels so long ranges (30 days) stay legible.
  const labelEvery = data.length > 12 ? Math.ceil(data.length / 8) : 1;
  const ticks = [0, 0.5, 1].map((f) => f * max);

  return (
    <figure aria-labelledby={titleId} className="min-w-0">
      <figcaption className="mb-2 flex items-center justify-between gap-2">
        <span id={titleId} className="text-sm font-semibold">
          {title}
        </span>
        <span className="flex items-center gap-3">
          {series.length > 1 &&
            series.map((s) => (
              <span key={s.key} className="flex items-center gap-1 text-xs text-muted">
                <span aria-hidden className="inline-block size-2.5 rounded-sm" style={{ background: s.color }} />
                {s.label}
              </span>
            ))}
          <button type="button" className="-my-1 h-7 rounded px-2 text-xs text-accent hover:bg-surface-2 hover:underline" onClick={() => setTable((t) => !t)} aria-pressed={table}>
            {table ? "Chart" : "Table"}
          </button>
        </span>
      </figcaption>

      {table ? (
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-xs text-muted">
              <th className="py-1 font-medium">{xLabel ?? (xKey === "month" ? "Month" : xKey === "day" ? "Day" : "Stage")}</th>
              {series.map((s) => (
                <th key={s.key} className="py-1 text-right font-medium">
                  {s.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {data.map((d, i) => (
              <tr key={i} className="border-t border-border">
                <td className="py-1">{String(d[xKey])}</td>
                {series.map((s) => (
                  <td key={s.key} className="py-1 text-right tabular-nums">
                    {format(Number(d[s.key]) || 0)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      ) : empty ? (
        <div className="flex items-center justify-center rounded-md border border-dashed border-border text-sm text-muted" style={{ height }}>
          Nothing in this period yet
        </div>
      ) : (
        <div className="relative" onPointerLeave={() => setHover(null)}>
          <div className="grid grid-cols-[auto_minmax(0,1fr)] gap-2">
            {/* y axis */}
            <div className="relative text-right text-[10px] tabular-nums text-muted" style={{ height }} aria-hidden>
              {ticks.map((t) => (
                <span key={t} className="absolute right-0 -translate-y-1/2" style={{ top: height - (t / max) * height }}>
                  {format(t)}
                </span>
              ))}
            </div>
            <div className="relative" style={{ height }}>
              {ticks.map((t) => (
                <div key={t} aria-hidden className="absolute inset-x-0 border-t border-[var(--color-grid)]" style={{ top: height - (t / max) * height }} />
              ))}
              <div className="absolute inset-0 flex items-end gap-1.5" role="list">
                {data.map((d, i) => (
                  <div
                    key={i}
                    role="listitem"
                    tabIndex={0}
                    aria-label={`${d[xKey]}: ${series.map((s) => `${s.label} ${format(Number(d[s.key]) || 0)}`).join(", ")}`}
                    className="group flex h-full min-w-0 flex-1 items-end justify-center gap-[2px] rounded-sm outline-offset-2 hover:bg-surface-2/60 focus-visible:bg-surface-2/60"
                    onPointerEnter={(e) => setHover({ i, x: e.currentTarget.offsetLeft + e.currentTarget.offsetWidth / 2 })}
                    onFocus={(e) => setHover({ i, x: e.currentTarget.offsetLeft + e.currentTarget.offsetWidth / 2 })}
                    onBlur={() => setHover(null)}
                  >
                    {series.map((s) => {
                      const v = Number(d[s.key]) || 0;
                      return (
                        <div
                          key={s.key}
                          className="w-full max-w-6 rounded-t-[4px]"
                          style={{ height: `${(v / max) * 100}%`, minHeight: v > 0 ? 2 : 0, background: s.color }}
                        />
                      );
                    })}
                  </div>
                ))}
              </div>
              {hover && (
                <div
                  role="tooltip"
                  className="pointer-events-none absolute z-10 -translate-x-1/2 rounded-md border border-border bg-bg px-2.5 py-1.5 text-xs shadow-lg"
                  style={{ left: `clamp(64px, ${hover.x}px, calc(100% - 64px))`, top: 4 }}
                >
                  <p className="mb-0.5 text-muted">{String(data[hover.i][xKey])}</p>
                  {series.map((s) => (
                    <p key={s.key} className="flex items-center gap-1.5 whitespace-nowrap">
                      <span aria-hidden className="inline-block size-2 rounded-sm" style={{ background: s.color }} />
                      <strong className="tabular-nums">{format(Number(data[hover.i][s.key]) || 0)}</strong>
                      <span className="text-muted">{s.label}</span>
                    </p>
                  ))}
                </div>
              )}
            </div>
            <div />
            <div className="flex gap-1.5 text-[10px] text-muted" aria-hidden>
              {data.map((d, i) => (
                <span key={i} className={cx("min-w-0 flex-1 truncate text-center")}>
                  {i % labelEvery === 0 ? String(d[xKey]) : ""}
                </span>
              ))}
            </div>
          </div>
        </div>
      )}
    </figure>
  );
}
