import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type CSSProperties, type FormEvent, type Ref, useEffect, useState } from "react";
import { RECURRENCE_LABELS, TASK_RECURRENCES, type TaskRecurrence } from "../../shared/task-recurrence";
import { api, type Rec } from "../lib/api";
import { OFFLINE_MUTATIONS, type TaskDoneVars } from "../lib/offlineMutations";
import { relative } from "../lib/format";
import { invalidateRecords, useMembers } from "../lib/hooks";
import { useWorkspace } from "./Shell";
import { Badge, Button, cx, Dialog, Field, Input, Select, Textarea, useConfirm, useToast } from "./ui";

/**
 * A task row and the edit dialog, shared by the Tasks page, Today and record pages. Kept apart
 * from the Tasks page (and zod) so record pages and Today don't download the whole task list.
 */
const RELATED_LINK_LABEL: Record<string, string> = {
  deals: "View deal",
  people: "View person",
  companies: "View company",
  records: "View related record",
};

const DAY_MS = 86_400_000;

/** Format epoch ms as local YYYY-MM-DDTHH:MM for <input type="datetime-local">. */
function toLocalDateTimeInput(ms: number | null | undefined): string {
  if (!ms) return "";
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Tomorrow (or +days) at 9:00 AM local time. */
export function morningInDays(days: number): number {
  const d = new Date();
  d.setDate(d.getDate() + days);
  d.setHours(9, 0, 0, 0);
  return d.getTime();
}

/** Snooze a task by 1 day: keeps its time-of-day if future, otherwise bumps to tomorrow at 9am. */
export function snoozeDueAt(currentDue: number | null | undefined, days = 1): number {
  const now = Date.now();
  if (typeof currentDue === "number" && currentDue > now) return currentDue + days * DAY_MS;
  return morningInDays(days);
}

export function EditTaskDialog({
  open,
  onClose,
  wid,
  task,
}: {
  open: boolean;
  onClose: () => void;
  wid: string;
  task: Rec;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const members = useMembers(wid);
  const [title, setTitle] = useState(String(task.title ?? ""));
  const [notes, setNotes] = useState(String(task.notes ?? ""));
  const [dueLocal, setDueLocal] = useState(() => toLocalDateTimeInput(task.due_at as number | null | undefined));
  const [assigneeId, setAssigneeId] = useState(String(task.assignee_id ?? ""));
  const [recurrence, setRecurrence] = useState<string>(typeof task.recurrence === "string" ? task.recurrence : "");

  useEffect(() => {
    if (!open) return;
    setTitle(String(task.title ?? ""));
    setNotes(String(task.notes ?? ""));
    setDueLocal(toLocalDateTimeInput(task.due_at as number | null | undefined));
    setAssigneeId(String(task.assignee_id ?? ""));
    setRecurrence(typeof task.recurrence === "string" ? task.recurrence : "");
  }, [open, task]);

  const save = useMutation({
    mutationFn: () => {
      const parsedDue = dueLocal ? new Date(dueLocal).getTime() : null;
      return api(`/w/${wid}/tasks/${task.id}`, {
        method: "PATCH",
        version: task.version,
        body: {
          title: title.trim(),
          notes: notes.trim() || null,
          due_at: parsedDue && Number.isFinite(parsedDue) ? parsedDue : null,
          assignee_id: assigneeId || null,
          recurrence: (recurrence || null) as TaskRecurrence | null,
        },
      });
    },
    onSuccess: () => {
      invalidateRecords(qc, wid, "tasks");
      toast({ message: "Task updated", tone: "info" });
      onClose();
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  const remove = useMutation({
    mutationFn: () => api(`/w/${wid}/tasks/${task.id}`, { method: "DELETE" }),
    onSuccess: () => {
      invalidateRecords(qc, wid, "tasks");
      onClose();
      toast({
        message: "Task deleted",
        tone: "info",
        action: {
          label: "Undo",
          onClick: async () => {
            try {
              await api(`/w/${wid}/tasks/${task.id}/restore`, { method: "POST" });
              invalidateRecords(qc, wid, "tasks");
            } catch (e) {
              toast({ message: e instanceof Error ? e.message : "Couldn't restore task", tone: "error" });
            }
          },
        },
      });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!title.trim() || save.isPending) return;
    save.mutate();
  };

  return (
    <Dialog open={open} onClose={onClose} title="Edit task">
      <form className="space-y-3" onSubmit={submit}>
        <Field label="Title">
          {(p) => <Input {...p} autoFocus required maxLength={300} value={title} onChange={(e) => setTitle(e.target.value)} />}
        </Field>
        <Field label="Notes">
          {(p) => <Textarea {...p} rows={3} maxLength={5000} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Optional details…" />}
        </Field>
        <Field label="Due date & time">
          {(p) => (
            <div className="space-y-1.5">
              <Input {...p} type="datetime-local" value={dueLocal} onChange={(e) => setDueLocal(e.target.value)} />
              <div className="flex flex-wrap gap-1.5 text-xs">
                <button
                  type="button"
                  className="rounded border border-border bg-surface px-2 py-1 text-muted hover:text-fg"
                  onClick={() => setDueLocal(toLocalDateTimeInput(morningInDays(1)))}
                >
                  Tomorrow 9am
                </button>
                <button
                  type="button"
                  className="rounded border border-border bg-surface px-2 py-1 text-muted hover:text-fg"
                  onClick={() => setDueLocal(toLocalDateTimeInput(morningInDays(3)))}
                >
                  +3 days
                </button>
                <button
                  type="button"
                  className="rounded border border-border bg-surface px-2 py-1 text-muted hover:text-fg"
                  onClick={() => setDueLocal(toLocalDateTimeInput(morningInDays(7)))}
                >
                  Next week
                </button>
                {dueLocal && (
                  <button
                    type="button"
                    className="rounded border border-border bg-surface px-2 py-1 text-muted hover:text-danger"
                    onClick={() => setDueLocal("")}
                  >
                    Clear
                  </button>
                )}
              </div>
            </div>
          )}
        </Field>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="Assignee">
            {(p) => (
              <Select {...p} value={assigneeId} onChange={(e) => setAssigneeId(e.target.value)}>
                <option value="">Unassigned</option>
                {members.data?.members.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name ?? m.email}
                  </option>
                ))}
              </Select>
            )}
          </Field>
          <Field label="Repeat">
            {(p) => (
              <Select {...p} value={recurrence} onChange={(e) => setRecurrence(e.target.value)}>
                <option value="">Does not repeat</option>
                {TASK_RECURRENCES.map((r) => (
                  <option key={r} value={r}>
                    {RECURRENCE_LABELS[r] ?? r}
                  </option>
                ))}
              </Select>
            )}
          </Field>
        </div>
        {save.error && <p role="alert" className="text-sm text-danger">{save.error.message}</p>}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <Button
            variant="ghost"
            className="text-danger"
            loading={remove.isPending}
            onClick={async () => {
              if (await confirm({ title: `Delete "${task.title}"?`, body: "You can restore it later from Settings → Data → Trash.", action: "Delete", danger: true })) {
                remove.mutate();
              }
            }}
          >
            Delete
          </Button>
          <div className="flex gap-2">
            <Button onClick={onClose}>Cancel</Button>
            <Button type="submit" variant="primary" loading={save.isPending} disabled={!title.trim()}>
              Save changes
            </Button>
          </div>
        </div>
      </form>
    </Dialog>
  );
}

export function TaskRow({
  task,
  wid,
  currentRecord,
  highlighted,
  selected,
  onToggleSelect,
  rowRef,
  index,
  setSize,
  style,
}: {
  task: Rec;
  wid: string;
  /** Set when rendered on a record page so tasks link to Tasks instead of back to the same record. */
  currentRecord?: { type: string; id: string };
  highlighted?: boolean;
  selected?: boolean;
  onToggleSelect?: (id: string) => void;
  /** Set when the row is part of a virtualised list. */
  rowRef?: Ref<HTMLLIElement>;
  index?: number;
  setSize?: number;
  style?: CSSProperties;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const { canEdit } = useWorkspace();
  const [editing, setEditing] = useState(false);
  const toggle = useMutation({
    // Keyed so ticking a task off offline still counts after a reload (see lib/offlineMutations).
    mutationKey: OFFLINE_MUTATIONS.setTaskDone,
    mutationFn: (v: TaskDoneVars) => api(`/w/${v.wid}/tasks/${v.taskId}`, { method: "PATCH", body: { done: v.done } }),
    onSuccess: (_d, { done }) => {
      invalidateRecords(qc, wid, "tasks");
      if (done) {
        toast({
          message: task.recurrence ? "Task completed — next occurrence scheduled" : "Task completed",
          tone: "info",
          action: { label: "Undo", onClick: () => toggle.mutate({ wid, taskId: task.id, done: false }) },
        });
      }
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });
  const snooze = useMutation({
    mutationFn: () => api(`/w/${wid}/tasks/${task.id}`, { method: "PATCH", body: { due_at: snoozeDueAt(task.due_at as number | null | undefined, 1) } }),
    onSuccess: () => {
      invalidateRecords(qc, wid, "tasks");
      toast({ message: "Snoozed by 1 day", tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });
  const done = Boolean(task.done_at);
  const overdue = !done && task.due_at && (task.due_at as number) < Date.now();
  const recLabel = typeof task.recurrence === "string" ? RECURRENCE_LABELS[task.recurrence] : null;
  const isSameRecord =
    Boolean(currentRecord) &&
    currentRecord?.type === task.related_type &&
    currentRecord?.id === task.related_id;
  const relatedLabel = RELATED_LINK_LABEL[String(task.related_type ?? "")] ?? "View related record";
  return (
    <li
      ref={rowRef}
      data-index={index}
      aria-setsize={setSize}
      aria-posinset={index === undefined ? undefined : index + 1}
      style={style}
      className={cx(
        "flex min-w-0 items-start gap-3 px-4 py-3 text-sm transition-colors",
        index !== undefined && index > 0 && "border-t border-border",
        highlighted && "bg-accent-soft/60 ring-1 ring-inset ring-accent/40",
        selected && !highlighted && "bg-accent-soft/25",
      )}
    >
      {onToggleSelect && (
        <input
          type="checkbox"
          className="mt-0.5 size-4 accent-[var(--color-accent)]"
          aria-label={`Select "${task.title}"`}
          checked={Boolean(selected)}
          onChange={() => onToggleSelect(task.id)}
        />
      )}
      <button
        type="button"
        role="checkbox"
        aria-checked={done}
        aria-label={`Mark "${task.title}" ${done ? "not done" : "done"}`}
        disabled={!canEdit || toggle.isPending}
        onClick={() => toggle.mutate({ wid, taskId: task.id, done: !done })}
        className={cx(
          "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border text-[10px] transition-colors",
          done ? "border-accent bg-accent text-white" : "border-border bg-bg text-transparent hover:border-accent",
        )}
      >
        ✓
      </button>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <p className={cx("truncate", done && "text-muted line-through")}>{String(task.title)}</p>
          {recLabel && <Badge tone="accent">↻ {recLabel}</Badge>}
        </div>
        {Boolean(task.notes) && <p className="truncate text-xs text-muted">{String(task.notes)}</p>}
        <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-1">
          {isSameRecord ? (
            <Link
              to="/w/$wid/tasks"
              params={{ wid }}
              search={{ status: done ? "done" : "open", owner: "", task: task.id }}
              className="text-xs text-accent hover:underline"
            >
              View task
            </Link>
          ) : Boolean(task.related_type && task.related_id) ? (
            <Link
              to="/w/$wid/$type/$id"
              params={{ wid, type: task.related_type as string, id: task.related_id as string }}
              className="text-xs text-accent hover:underline"
            >
              {relatedLabel}
            </Link>
          ) : null}
          {canEdit && (
            <>
              {!done && (
                <button
                  type="button"
                  className="text-xs text-muted hover:text-accent"
                  disabled={snooze.isPending}
                  onClick={() => snooze.mutate()}
                  title="Reschedule due date +1 day"
                >
                  +1d
                </button>
              )}
              <button
                type="button"
                className="text-xs text-muted hover:text-accent"
                onClick={() => setEditing(true)}
              >
                Edit
              </button>
            </>
          )}
        </div>
      </div>
      {Boolean(task.due_at) && <span className={cx("shrink-0 text-xs", overdue ? "text-danger" : "text-muted")}>{relative(task.due_at as number)}</span>}
      {editing && <EditTaskDialog open={editing} onClose={() => setEditing(false)} wid={wid} task={task} />}
    </li>
  );
}
