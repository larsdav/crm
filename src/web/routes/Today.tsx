import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useWorkspace } from "../components/Shell";
import { Badge, Button, Card, EmptyState, QueryError, SkeletonCard, useToast } from "../components/ui";
import { api, type Rec } from "../lib/api";
import { date, money, relative } from "../lib/format";
import { invalidateRecords } from "../lib/hooks";

interface TodayData {
  overdue: Rec[];
  due_today: Rec[];
  closing_soon: Rec[];
  gone_quiet: Rec[];
}

export function Today() {
  const { wid, openCreate, canEdit, inboundAddress, userId } = useWorkspace();
  // The server works out "today" and "overdue" on the user's local day, not UTC's.
  const tzOffset = new Date().getTimezoneOffset();
  const today = useQuery({
    queryKey: ["w", wid, "today", tzOffset],
    queryFn: ({ signal }) => api<TodayData>(`/w/${wid}/today?tz_offset=${tzOffset}`, { signal }),
  });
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
            <Button onClick={() => openCreate("tasks", { assignee_id: userId })}>New task</Button>
            <Button variant="primary" onClick={() => openCreate("deals")}>
              New deal
            </Button>
          </div>
        )}
      </header>

      {today.isLoading && (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          {[2, 1, 4, 1].map((lines, i) => (
            <SkeletonCard key={i} lines={lines} />
          ))}
        </div>
      )}
      {today.error && !d && <QueryError error={today.error} retry={() => today.refetch()} title="Couldn't load today's list" />}

      {nothing && (
        <EmptyState title="You're all caught up">
          Forward or BCC emails to <code className="rounded bg-surface-2 px-1">{inboundAddress}</code> and they'll be logged to the right
          people, companies and deals automatically.
        </EmptyState>
      )}

      {d && !nothing && (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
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
  const toast = useToast();
  const done = useMutation({
    mutationFn: ({ t, done }: { t: Rec; done: boolean }) => api(`/w/${wid}/tasks/${t.id}`, { method: "PATCH", body: { done } }),
    onSuccess: (_r, { t, done: nowDone }) => {
      invalidateRecords(qc, wid);
      if (nowDone) toast({ message: "Task completed", tone: "info", action: { label: "Undo", onClick: () => done.mutate({ t, done: false }) } });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });
  return (
    <Card title={<span className="flex items-center gap-2">{title} <Badge tone={tone}>{tasks.length}</Badge></span>}>
      {tasks.length === 0 ? (
        <p className="text-sm text-muted">Nothing here.</p>
      ) : (
        <ul className="space-y-2">
          {tasks.map((t) => (
            <li key={t.id} className="flex min-w-0 items-start gap-2 text-sm">
              <input
                type="checkbox"
                aria-label={`Complete ${t.title}`}
                className="mt-0.5 size-4 shrink-0 accent-[var(--color-accent)]"
                disabled={!canEdit || done.isPending}
                // Controlled: ticked only while its own save is in flight, so a failed save un-ticks it.
                checked={done.isPending && done.variables?.t.id === t.id}
                onChange={() => done.mutate({ t, done: true })}
              />
              <div className="min-w-0 flex-1">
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
