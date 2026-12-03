import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { useWorkspace } from "../components/Shell";
import { Badge, Button, Card, cx, EmptyState, openRowLink, QueryError, ROW_LINK, SkeletonCard, useToast } from "../components/ui";
import { api, type Rec } from "../lib/api";
import { date, money, relative } from "../lib/format";
import { invalidateRecords } from "../lib/hooks";
import { todayQuery } from "../lib/queries";
import { EditTaskDialog, snoozeDueAt } from "../components/TaskRow";


export function Today() {
  const { wid, openCreate, canEdit, inboundAddress } = useWorkspace();
  // The server works out "today" and "overdue" on the user's local day, not UTC's.
  const today = useQuery(todayQuery(wid));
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

      <OnboardingChecklist wid={wid} canEdit={canEdit} openCreate={openCreate} />

      {today.isLoading && (
        <div aria-hidden data-skeleton className="grid grid-cols-1 gap-4 md:grid-cols-2">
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
  const [editingTask, setEditingTask] = useState<Rec | null>(null);
  const done = useMutation({
    mutationFn: ({ t, done }: { t: Rec; done: boolean }) => api(`/w/${wid}/tasks/${t.id}`, { method: "PATCH", body: { done } }),
    onSuccess: (_r, { t, done: nowDone }) => {
      invalidateRecords(qc, wid);
      if (nowDone) toast({ message: "Task completed", tone: "info", action: { label: "Undo", onClick: () => done.mutate({ t, done: false }) } });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });
  const snooze = useMutation({
    mutationFn: (t: Rec) => api(`/w/${wid}/tasks/${t.id}`, { method: "PATCH", body: { due_at: snoozeDueAt(t.due_at as number | null | undefined, 1) } }),
    onSuccess: () => {
      invalidateRecords(qc, wid);
      toast({ message: "Snoozed by 1 day", tone: "info" });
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
                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs text-muted">
                  <span>due {relative(t.due_at as number)}</span>
                  {Boolean(t.related_type && t.related_id) && (
                    <Link
                      to="/w/$wid/$type/$id"
                      params={{ wid, type: String(t.related_type), id: String(t.related_id) }}
                      className="text-accent hover:underline"
                    >
                      Open record
                    </Link>
                  )}
                  {canEdit && (
                    <>
                      <button
                        type="button"
                        className="hover:text-accent"
                        disabled={snooze.isPending}
                        onClick={() => snooze.mutate(t)}
                        title="Snooze 1 day"
                      >
                        +1d
                      </button>
                      <button
                        type="button"
                        className="hover:text-accent"
                        onClick={() => setEditingTask(t)}
                      >
                        Edit
                      </button>
                    </>
                  )}
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
      {editingTask && <EditTaskDialog open={!!editingTask} onClose={() => setEditingTask(null)} wid={wid} task={editingTask} />}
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
            <li key={d.id} onClick={openRowLink} className={cx("flex items-center justify-between gap-2 py-2 text-sm hover:bg-surface-2/50", ROW_LINK)}>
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

interface OnboardingStatus {
  dismissed: boolean;
  has_contacts: boolean;
  has_deals: boolean;
  has_forms_or_quotes: boolean;
  has_automation: boolean;
  capture_replies: boolean;
}

function OnboardingChecklist({
  wid,
  canEdit,
  openCreate,
}: {
  wid: string;
  canEdit: boolean;
  openCreate: (type: "people" | "companies" | "deals" | "tasks") => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const key = ["w", wid, "onboarding-status"];
  const q = useQuery({
    queryKey: key,
    queryFn: () => api<OnboardingStatus>(`/w/${wid}/onboarding-status`),
  });
  const dismiss = useMutation({
    mutationFn: () => api(`/w/${wid}/onboarding-status/dismiss`, { method: "POST" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: key }),
    onError: (e) => toast({ message: `Couldn't hide the checklist: ${e.message}`, tone: "error" }),
  });

  const s = q.data;
  if (!s || s.dismissed) return null;

  const items = [
    {
      key: "contacts",
      done: s.has_contacts,
      label: "Add or import your first contact",
      action: canEdit ? (
        <Button size="sm" onClick={() => openCreate("people")}>
          Add person
        </Button>
      ) : null,
    },
    {
      key: "deals",
      done: s.has_deals,
      label: "Create your first deal in the pipeline",
      action: canEdit ? (
        <Button size="sm" onClick={() => openCreate("deals")}>
          New deal
        </Button>
      ) : null,
    },
    {
      key: "capture",
      done: s.has_forms_or_quotes || s.capture_replies,
      label: "Set up email reply capture, a booking link, or a lead form",
      action: (
        <Link
          to="/w/$wid/settings"
          params={{ wid }}
          search={{ section: "integrations" }}
          className="text-xs font-medium text-accent hover:underline"
        >
          Configure →
        </Link>
      ),
    },
    {
      key: "automation",
      done: s.has_automation,
      label: "Add a tag, follow-up sequence, or Slack/Teams alert",
      action: (
        <Link
          to="/w/$wid/settings"
          params={{ wid }}
          search={{ section: "customise" }}
          className="text-xs font-medium text-accent hover:underline"
        >
          Customise →
        </Link>
      ),
    },
  ];

  const doneCount = items.filter((i) => i.done).length;
  if (doneCount === items.length) return null;

  return (
    <Card
      title={
        <span className="flex items-center gap-2">
          Getting started <Badge tone="accent">{doneCount}/{items.length}</Badge>
        </span>
      }
      actions={
        <Button size="sm" variant="ghost" loading={dismiss.isPending} onClick={() => dismiss.mutate()}>
          Dismiss
        </Button>
      }
    >
      <div className="mb-3 h-1.5 overflow-hidden rounded-full bg-surface-2">
        <div className="h-full rounded-full bg-accent transition-all" style={{ width: `${Math.round((doneCount / items.length) * 100)}%` }} />
      </div>
      <ul className="divide-y divide-border">
        {items.map((item) => (
          <li key={item.key} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
            <span className={cx("flex items-center gap-2", item.done && "text-muted line-through")}>
              <span
                className={cx(
                  "flex size-5 items-center justify-center rounded-full border text-[11px] font-semibold",
                  item.done ? "border-emerald-500 bg-emerald-500 text-white" : "border-border text-muted",
                )}
              >
                {item.done ? "✓" : ""}
              </span>
              {item.label}
            </span>
            {!item.done && item.action}
          </li>
        ))}
      </ul>
    </Card>
  );
}
