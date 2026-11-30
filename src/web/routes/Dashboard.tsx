import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { dealSignals } from "../../shared/health";
import { BarChart } from "../components/BarChart";
import { useWorkspace } from "../components/Shell";
import { Badge, Card, cx, EmptyState, openRowLink, QueryError, ROW_LINK, Select, Skeleton, SkeletonCard } from "../components/ui";
import { api, type Rec } from "../lib/api";
import { money } from "../lib/format";
import { useMembers, usePipelines } from "../lib/hooks";

interface DashboardData {
  currency: string;
  currencies: string[];
  by_stage: { id: string; name: string; kind: string; probability: number; count: number; amount: number; weighted: number }[];
  forecast: { month: string; count: number; amount: number; weighted: number }[];
  won_by_month: { month: string; count: number; amount: number }[];
  win_rate: { won: number; lost: number; rate: number | null; avg_won: number | null; avg_cycle_days: number | null };
  activity: { day: string; type: string; count: number }[];
  open_deals: Rec[];
}

const monthLabel = (m: string) => new Date(`${m}-01T00:00:00Z`).toLocaleDateString(undefined, { month: "short", timeZone: "UTC" });

export function DashboardPage() {
  const { wid, userId } = useWorkspace();
  const pipelines = usePipelines(wid);
  const members = useMembers(wid);
  const [pipeline, setPipeline] = useState<string>("");
  const [owner, setOwner] = useState<string>("");
  const [currency, setCurrency] = useState<string>("");
  const params = new URLSearchParams(Object.entries({ pipeline_id: pipeline, owner_id: owner, currency }).filter(([, v]) => v) as [string, string][]);
  const q = useQuery({
    queryKey: ["w", wid, "dashboard", params.toString()],
    queryFn: ({ signal }) => api<DashboardData>(`/w/${wid}/dashboard?${params}`, { signal }),
    // Changing a filter keeps the current numbers on screen (dimmed) until the new ones arrive.
    placeholderData: keepPreviousData,
  });
  const d = q.data;
  const cur = d?.currency ?? "USD";
  const fmt = (minor: number) => money(minor, cur, true);

  const open = d?.by_stage.filter((s) => s.kind === "open") ?? [];
  const openAmount = open.reduce((a, s) => a + s.amount, 0);
  const openWeighted = open.reduce((a, s) => a + s.weighted, 0);
  const openCount = open.reduce((a, s) => a + s.count, 0);
  const attention = (d?.open_deals ?? []).map((x) => ({ deal: x, signals: dealSignals(x) })).filter((x) => x.signals.length);
  const activityByDay = Object.values(
    (d?.activity ?? []).reduce<Record<string, { day: string; count: number }>>((acc, a) => {
      acc[a.day] ??= { day: a.day.slice(5), count: 0 };
      acc[a.day].count += a.count;
      return acc;
    }, {}),
  );

  return (
    <div className="mx-auto max-w-6xl space-y-6 p-4 md:p-8">
      <header className="flex flex-wrap items-center gap-2">
        <h1 className="mr-auto text-xl font-semibold">Dashboard</h1>
        {/* One row of filters above the charts. */}
        {pipelines.data && pipelines.data.length > 1 && (
          <Select aria-label="Pipeline" className="w-40" value={pipeline} onChange={(e) => setPipeline(e.target.value)}>
            <option value="">All pipelines</option>
            {pipelines.data.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </Select>
        )}
        <Select aria-label="Owner" className="w-40" value={owner} onChange={(e) => setOwner(e.target.value)}>
          <option value="">Whole team</option>
          <option value={userId}>Just me</option>
          {members.data?.members.filter((m) => m.id !== userId).map((m) => (
            <option key={m.id} value={m.id}>
              {m.name ?? m.email}
            </option>
          ))}
        </Select>
        {d && d.currencies.length > 1 && (
          <Select aria-label="Currency" className="w-24" value={cur} onChange={(e) => setCurrency(e.target.value)}>
            {d.currencies.map((c) => (
              <option key={c}>{c}</option>
            ))}
          </Select>
        )}
      </header>

      {q.isLoading && <DashboardSkeleton />}
      {q.error && <QueryError error={q.error} retry={() => q.refetch()} title="Couldn't load the dashboard" />}
      {d && (
        <div aria-busy={q.isPlaceholderData || undefined} className={cx("space-y-6 transition-opacity", q.isPlaceholderData && "opacity-60")}>
          <section aria-label="Headline numbers" className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <Stat label="Open pipeline" value={money(openAmount, cur, true)} sub={`${openCount} deals`} />
            <Stat label="Weighted pipeline" value={money(openWeighted, cur, true)} sub="by stage probability" />
            <Stat
              label="Win rate (90 days)"
              value={d.win_rate.rate == null ? "—" : `${Math.round(d.win_rate.rate * 100)}%`}
              sub={`${d.win_rate.won} won · ${d.win_rate.lost} lost`}
            />
            <Stat
              label="Avg. deal won"
              value={d.win_rate.avg_won == null ? "—" : money(d.win_rate.avg_won, cur, true)}
              sub={d.win_rate.avg_cycle_days == null ? "no wins yet" : `${Math.round(d.win_rate.avg_cycle_days)}-day sales cycle`}
            />
          </section>

          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <Card>
              <BarChart
                title="Open pipeline by stage"
                data={open.map((s) => ({ ...s }))}
                xKey="name"
                series={[{ key: "amount", label: "Amount", color: "var(--color-series-1)" }]}
                format={fmt}
              />
            </Card>
            <Card>
              <BarChart
                title="Forecast by expected close month"
                data={d.forecast.map((f) => ({ ...f, month: monthLabel(f.month) }))}
                xKey="month"
                series={[
                  { key: "amount", label: "Total", color: "var(--color-series-1)" },
                  { key: "weighted", label: "Weighted", color: "var(--color-series-2)" },
                ]}
                format={fmt}
              />
            </Card>
            <Card>
              <BarChart
                title="Won, last 6 months"
                data={d.won_by_month.map((f) => ({ ...f, month: monthLabel(f.month) }))}
                xKey="month"
                series={[{ key: "amount", label: "Won", color: "var(--color-series-1)" }]}
                format={fmt}
              />
            </Card>
            <Card>
              <BarChart
                title="Activities logged, last 30 days"
                data={activityByDay}
                xKey="day"
                series={[{ key: "count", label: "Activities", color: "var(--color-series-1)" }]}
                format={(n) => String(Math.round(n))}
              />
            </Card>
          </div>

          <Card title={<span className="flex items-center gap-2">Deals needing attention <Badge tone={attention.length ? "warning" : "neutral"}>{attention.length}</Badge></span>}>
            {attention.length === 0 ? (
              <EmptyState title="Every open deal looks healthy" />
            ) : (
              <ul className="divide-y divide-border">
                {attention.slice(0, 25).map(({ deal, signals }) => (
                  <li key={deal.id} onClick={openRowLink} className={cx("flex flex-wrap items-center gap-2 py-2 text-sm hover:bg-surface-2/50", ROW_LINK)}>
                    <Link to="/w/$wid/$type/$id" params={{ wid, type: "deals", id: deal.id }} className="min-w-0 flex-1 truncate font-medium hover:underline">
                      {String(deal.name)}
                    </Link>
                    <span className="text-xs text-muted">{String(deal.stage_name)}</span>
                    <span className="tabular-nums">{money(deal.amount_minor as number, deal.currency as string, true)}</span>
                    <span className="flex w-full flex-wrap gap-1 md:w-auto">
                      {signals.map((s) => (
                        <Badge key={s.code} tone={s.severity === "high" ? "danger" : "warning"}>
                          ⚠ {s.label}
                        </Badge>
                      ))}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>
      )}
    </div>
  );
}

/** Four stat tiles, four chart cards and the attention list: the loaded page's outline. */
function DashboardSkeleton() {
  return (
    <div aria-hidden data-skeleton className="space-y-6">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="space-y-2 rounded-[var(--radius-card)] border border-border p-4">
            <Skeleton className="h-3 w-20" />
            <Skeleton className="h-8 w-24" />
            <Skeleton className="h-3 w-16" />
          </div>
        ))}
      </div>
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="space-y-3 rounded-[var(--radius-card)] border border-border p-4">
            <Skeleton className="h-4 w-40" />
            <Skeleton className="h-[196px] w-full" />
          </div>
        ))}
      </div>
      <SkeletonCard lines={3} />
    </div>
  );
}

function Stat({ label, value, sub }: { label: string; value: string; sub: string }) {
  return (
    <div className="rounded-[var(--radius-card)] border border-border p-4">
      <p className="text-xs text-muted">{label}</p>
      <p className="mt-1 text-2xl font-semibold tabular-nums">{value}</p>
      <p className="text-xs text-muted">{sub}</p>
    </div>
  );
}
