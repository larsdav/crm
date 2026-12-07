import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type FormEvent, useState } from "react";
import { dealSignals } from "../../shared/health";
import { BarChart } from "../components/BarChart";
import { IconAlertTriangle } from "../components/Icons";
import { useWorkspace } from "../components/Shell";
import { Badge, Button, Card, cx, Dialog, EmptyState, Field, Input, openRowLink, QueryError, ROW_LINK, Select, Skeleton, SkeletonCard, useToast } from "../components/ui";
import { api, type Rec } from "../lib/api";
import { money } from "../lib/format";
import { useMembers, usePipelines } from "../lib/hooks";

interface GoalProgress {
  id: string;
  period: string;
  owner_id: string | null;
  currency: string;
  target_minor: number;
  won_minor: number;
  weighted_open_minor: number;
}

interface DashboardData {
  currency: string;
  currencies: string[];
  by_stage: { id: string; name: string; kind: string; probability: number; count: number; amount: number; weighted: number }[];
  forecast: { month: string; count: number; amount: number; weighted: number }[];
  won_by_month: { month: string; count: number; amount: number }[];
  win_rate: { won: number; lost: number; rate: number | null; avg_won: number | null; avg_cycle_days: number | null };
  activity: { day: string; type: string; count: number }[];
  open_deals: Rec[];
  lost_reasons?: { reason: string; count: number; amount: number }[];
  goals?: GoalProgress[];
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
    // Live updates refresh it whenever data changes; recomputing on every tab switch is wasted work.
    refetchOnWindowFocus: false,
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

          <RevenueGoalsCard wid={wid} currency={cur} goals={d.goals ?? []} members={members.data?.members ?? []} />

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

          <TeamLeaderboardCard wid={wid} pipelineId={pipeline || undefined} currency={cur} />

          <LostReasonsCard reasons={d.lost_reasons ?? []} currency={cur} />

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
                          <IconAlertTriangle size={11} className="mr-1 inline-block" />
                          {s.label}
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

function RevenueGoalsCard({
  wid,
  currency,
  goals,
  members,
}: {
  wid: string;
  currency: string;
  goals: GoalProgress[];
  members: { id: string; name: string | null; email: string }[];
}) {
  const { isAdmin } = useWorkspace();
  const qc = useQueryClient();
  const toast = useToast();
  const [open, setOpen] = useState(false);

  const now = new Date();
  const curMonth = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
  const curQuarter = `${now.getUTCFullYear()}-Q${Math.floor(now.getUTCMonth() / 3) + 1}`;
  const [period, setPeriod] = useState(curMonth);
  const [ownerId, setOwnerId] = useState("");
  const [targetMajor, setTargetMajor] = useState("50000");

  const save = useMutation({
    mutationFn: () =>
      api(`/w/${wid}/goals`, {
        body: {
          period,
          owner_id: ownerId || null,
          currency,
          target_minor: Math.round((Number(targetMajor) || 0) * 100),
        },
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["w", wid, "dashboard"] });
      setOpen(false);
      toast({ message: "Revenue target saved", tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  const remove = useMutation({
    mutationFn: (id: string) => api(`/w/${wid}/goals/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["w", wid, "dashboard"] });
      toast({ message: "Target removed", tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  if (!goals.length && !isAdmin) return null;

  const memberName = (id: string | null) => {
    if (!id) return "Whole workspace";
    const m = members.find((x) => x.id === id);
    return m ? (m.name ?? m.email) : "Rep";
  };

  return (
    <Card
      title="Revenue targets"
      actions={
        isAdmin && (
          <Button size="sm" onClick={() => setOpen(true)}>
            Set target
          </Button>
        )
      }
    >
      {!goals.length ? (
        <p className="text-sm text-muted">
          Set a monthly ({curMonth}) or quarterly ({curQuarter}) revenue target to track attainment against won deals and weighted pipeline.
        </p>
      ) : (
        <div className="space-y-4">
          {goals.map((g) => {
            const wonPct = g.target_minor > 0 ? Math.min(100, Math.round((g.won_minor / g.target_minor) * 100)) : 0;
            const projPct = g.target_minor > 0 ? Math.min(100, Math.round(((g.won_minor + g.weighted_open_minor) / g.target_minor) * 100)) : 0;
            return (
              <div key={g.id} className="space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                  <div className="flex items-center gap-2">
                    <span className="font-medium">{g.period}</span>
                    <span className="text-xs text-muted">{memberName(g.owner_id)}</span>
                    <Badge tone={wonPct >= 100 ? "success" : wonPct >= 60 ? "accent" : "neutral"}>{wonPct}% won</Badge>
                  </div>
                  <div className="flex items-center gap-2 text-xs tabular-nums">
                    <span className="font-medium text-fg">{money(g.won_minor, g.currency, true)}</span>
                    <span className="text-muted">/ {money(g.target_minor, g.currency, true)}</span>
                    {g.weighted_open_minor > 0 && (
                      <span className="text-muted">(+{money(g.weighted_open_minor, g.currency, true)} weighted)</span>
                    )}
                    {isAdmin && (
                      <button type="button" className="text-muted hover:text-danger" onClick={() => remove.mutate(g.id)} aria-label="Delete target">
                        ×
                      </button>
                    )}
                  </div>
                </div>
                <div className="relative h-2.5 overflow-hidden rounded-full bg-surface-2">
                  <div className="absolute inset-y-0 left-0 rounded-full bg-accent/30" style={{ width: `${projPct}%` }} />
                  <div className="absolute inset-y-0 left-0 rounded-full bg-accent" style={{ width: `${wonPct}%` }} />
                </div>
              </div>
            );
          })}
        </div>
      )}

      <Dialog open={open} onClose={() => setOpen(false)} title="Set revenue target">
        <form
          className="space-y-3"
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            if ((Number(targetMajor) || 0) > 0 && !save.isPending) save.mutate();
          }}
        >
          <Field label="Period">
            {(p) => (
              <Select {...p} value={period} onChange={(e) => setPeriod(e.target.value)}>
                <option value={curMonth}>This month ({curMonth})</option>
                <option value={curQuarter}>This quarter ({curQuarter})</option>
              </Select>
            )}
          </Field>
          <Field label="Scope">
            {(p) => (
              <Select {...p} value={ownerId} onChange={(e) => setOwnerId(e.target.value)}>
                <option value="">Whole workspace</option>
                {members.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name ?? m.email}
                  </option>
                ))}
              </Select>
            )}
          </Field>
          <Field label={`Target amount (${currency})`}>
            {(p) => <Input {...p} type="number" min={1} step="100" required value={targetMajor} onChange={(e) => setTargetMajor(e.target.value)} />}
          </Field>
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={save.isPending} disabled={(Number(targetMajor) || 0) <= 0}>
              Save target
            </Button>
          </div>
        </form>
      </Dialog>
    </Card>
  );
}

function LostReasonsCard({ reasons, currency }: { reasons: { reason: string; count: number; amount: number }[]; currency: string }) {
  const totalCount = reasons.reduce((a, r) => a + r.count, 0);
  return (
    <Card title="Lost reasons (90 days)">
      {!reasons.length ? (
        <p className="text-sm text-muted">No closed-lost deals in the last 90 days.</p>
      ) : (
        <div className="space-y-2.5">
          {reasons.map((r) => {
            const pct = totalCount > 0 ? Math.round((r.count / totalCount) * 100) : 0;
            return (
              <div key={r.reason} className="space-y-1">
                <div className="flex items-center justify-between gap-2 text-sm">
                  <span className="truncate font-medium">{r.reason}</span>
                  <span className="shrink-0 text-xs tabular-nums text-muted">
                    {r.count} deal{r.count === 1 ? "" : "s"} ({pct}%) · {money(r.amount, currency, true)}
                  </span>
                </div>
                <div className="h-2 overflow-hidden rounded-full bg-surface-2">
                  <div className="h-full rounded-full bg-rose-500/80" style={{ width: `${Math.max(pct, 3)}%` }} />
                </div>
              </div>
            );
          })}
        </div>
      )}
    </Card>
  );
}

interface LeaderboardRep {
  user_id: string;
  name: string;
  email: string;
  role: string;
  won_count: number;
  won_minor: number;
  lost_count: number;
  win_rate: number | null;
  open_count: number;
  open_minor: number;
  weighted_open_minor: number;
  avg_cycle_days: number | null;
  activities_count: number;
  tasks_completed: number;
  target_minor: number | null;
  attainment_pct: number | null;
}

function TeamLeaderboardCard({ wid, pipelineId, currency }: { wid: string; pipelineId?: string; currency: string }) {
  const [days, setDays] = useState(30);
  const q = useQuery({
    queryKey: ["w", wid, "leaderboard", days, pipelineId ?? "", currency],
    refetchOnWindowFocus: false, // refreshed by live updates
    queryFn: () => {
      const sp = new URLSearchParams({ days: String(days) });
      if (pipelineId) sp.set("pipeline_id", pipelineId);
      if (currency) sp.set("currency", currency);
      return api<{ currency: string; days: number; reps: LeaderboardRep[] }>(`/w/${wid}/leaderboard?${sp}`);
    },
    placeholderData: keepPreviousData,
  });

  const cur = q.data?.currency ?? currency;

  return (
    <Card
      title="Team leaderboard"
      actions={
        <div className="flex items-center gap-1">
          {[30, 90, 365].map((d) => (
            <Button key={d} size="sm" variant={days === d ? "primary" : "ghost"} onClick={() => setDays(d)}>
              {d === 365 ? "1y" : `${d}d`}
            </Button>
          ))}
        </div>
      }
    >
      {q.error ? (
        <QueryError error={q.error} retry={() => q.refetch()} title="Couldn't load leaderboard" />
      ) : !q.data?.reps.length ? (
        <p className="text-sm text-muted">No team activity recorded yet.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-sm">
            <thead>
              <tr className="border-b border-border text-xs uppercase tracking-wider text-muted">
                <th className="py-2 pr-3">Rep</th>
                <th className="px-2 py-2 text-right">Won</th>
                <th className="px-2 py-2 text-right">Win rate</th>
                <th className="px-2 py-2 text-right">Weighted pipe</th>
                <th className="px-2 py-2 text-right">Avg cycle</th>
                <th className="px-2 py-2 text-right">Activities</th>
                <th className="py-2 pl-2 text-right">Quota</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/70">
              {q.data.reps.map((rep, i) => (
                <tr key={rep.user_id} className="hover:bg-surface-2/40">
                  <td className="py-2.5 pr-3">
                    <div className="flex items-center gap-2">
                      <span className="inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-surface-2 text-[11px] font-semibold text-muted">
                        {i + 1}
                      </span>
                      <div className="min-w-0">
                        <div className="truncate font-medium">{rep.name}</div>
                        <div className="text-xs text-muted">
                          {rep.won_count} won · {rep.open_count} open
                        </div>
                      </div>
                    </div>
                  </td>
                  <td className="px-2 py-2.5 text-right font-mono font-medium tabular-nums">{money(rep.won_minor, cur, true)}</td>
                  <td className="px-2 py-2.5 text-right tabular-nums text-muted">
                    {rep.win_rate == null ? "—" : `${Math.round(rep.win_rate * 100)}%`}
                  </td>
                  <td className="px-2 py-2.5 text-right font-mono tabular-nums text-muted">{money(rep.weighted_open_minor, cur, true)}</td>
                  <td className="px-2 py-2.5 text-right tabular-nums text-muted">
                    {rep.avg_cycle_days == null ? "—" : `${Math.max(1, Math.round(rep.avg_cycle_days))}d`}
                  </td>
                  <td className="px-2 py-2.5 text-right tabular-nums text-muted">
                    {rep.activities_count}
                    {rep.tasks_completed > 0 && <span className="ml-1 text-xs">({rep.tasks_completed} tasks)</span>}
                  </td>
                  <td className="py-2.5 pl-2 text-right">
                    {rep.attainment_pct == null ? (
                      <span className="text-xs text-muted">—</span>
                    ) : (
                      <Badge tone={rep.attainment_pct >= 100 ? "success" : rep.attainment_pct >= 70 ? "accent" : "warning"}>
                        {rep.attainment_pct}%
                      </Badge>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}
