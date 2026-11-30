import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { invalidateWorkspace } from "../lib/hooks";
import { Link } from "@tanstack/react-router";
import { useWorkspace } from "../components/Shell";
import { Badge, Button, Card, EmptyState, Skeleton } from "../components/ui";
import { api, type Rec } from "../lib/api";
import { date, money, relative } from "../lib/format";

interface TodayData {
  overdue: Rec[];
  due_today: Rec[];
  closing_soon: Rec[];
  gone_quiet: Rec[];
}

export function Today() {
  const { wid, openCreate, canEdit, inboundAddress } = useWorkspace();
  const today = useQuery({ queryKey: ["w", wid, "today"], queryFn: () => api<TodayData>(`/w/${wid}/today`) });
  const d = today.data;
  const nothing = d && !d.overdue.length && !d.due_today.length && !d.closing_soon.length && !d.gone_quiet.length;

  return (
    <div className="mx-auto max-w-5xl space-y-6 p-4 md:p-8">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">Today</h1>
          <p className="text-sm text-muted">{new Intl.DateTimeFormat(undefined, { dateStyle: "full" }).format(new Date())}</p>
        </div>
        {canEdit && (
          <div className="flex gap-2">
            <Button onClick={() => openCreate("tasks")}>New task</Button>
            <Button variant="primary" onClick={() => openCreate("deals")}>
              New deal
            </Button>
          </div>
        )}
      </header>

      {today.isLoading && (
        <div className="grid gap-4 md:grid-cols-2">
          {[0, 1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-40" />
          ))}
        </div>
      )}

      {nothing && (
        <EmptyState title="You're all caught up">
          Forward or BCC emails to <code className="rounded bg-surface-2 px-1">{inboundAddress}</code> and they'll be logged to the right
          people, companies and deals automatically.
        </EmptyState>
      )}

      {d && !nothing && (
        <div className="grid gap-4 md:grid-cols-2">
          <TaskCard title="Overdue" tone="danger" tasks={d.overdue} wid={wid} />
          <TaskCard title="Due today" tone="accent" tasks={d.due_today} wid={wid} />
          <DealCard title="Closing in the next 14 days" deals={d.closing_soon} wid={wid} hint={(x) => `closes ${date(x.close_date as string)}`} />
          <DealCard
            title="Gone quiet (14+ days)"
            deals={d.gone_quiet}
            wid={wid}
            hint={(x) => `last touch ${relative((x.last_activity_at as number) ?? x.created_at)}`}
          />
        </div>
      )}
    </div>
  );
}

function TaskCard({ title, tasks, wid, tone }: { title: string; tasks: Rec[]; wid: string; tone: "danger" | "accent" }) {
  const qc = useQueryClient();
  const { canEdit } = useWorkspace();
  const done = useMutation({
    mutationFn: (t: Rec) => api(`/w/${wid}/tasks/${t.id}`, { method: "PATCH", body: { done: true } }),
    onSuccess: () => invalidateWorkspace(qc, wid),
  });
  return (
    <Card title={<span className="flex items-center gap-2">{title} <Badge tone={tone}>{tasks.length}</Badge></span>}>
      {tasks.length === 0 ? (
        <p className="text-sm text-muted">Nothing here.</p>
      ) : (
        <ul className="space-y-2">
          {tasks.map((t) => (
            <li key={t.id} className="flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                aria-label={`Complete ${t.title}`}
                className="mt-0.5 size-4 accent-[var(--color-accent)]"
                disabled={!canEdit || done.isPending}
                onChange={() => done.mutate(t)}
              />
              <div className="min-w-0">
                <p className="truncate">{String(t.title)}</p>
                <p className="text-xs text-muted">due {relative(t.due_at as number)}</p>
              </div>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function DealCard({ title, deals, wid, hint }: { title: string; deals: Rec[]; wid: string; hint: (d: Rec) => string }) {
  return (
    <Card title={<span className="flex items-center gap-2">{title} <Badge>{deals.length}</Badge></span>}>
      {deals.length === 0 ? (
        <p className="text-sm text-muted">Nothing here.</p>
      ) : (
        <ul className="divide-y divide-border">
          {deals.map((d) => (
            <li key={d.id} className="flex items-center justify-between gap-2 py-2 text-sm">
              <div className="min-w-0">
                <Link to="/w/$wid/$type/$id" params={{ wid, type: "deals", id: d.id }} className="block truncate font-medium hover:underline">
                  {String(d.name)}
                </Link>
                <p className="truncate text-xs text-muted">
                  {[d.company_name, d.stage_name, hint(d)].filter(Boolean).join(" · ")}
                </p>
              </div>
              <span className="shrink-0 tabular-nums">{money(d.amount_minor as number, d.currency as string, true)}</span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
