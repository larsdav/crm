import { keepPreviousData, useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { useWorkspace } from "../components/Shell";
import { Button, cx, EmptyState, QueryError, Select, Skeleton, useToast } from "../components/ui";
import { api, type Page, type Rec } from "../lib/api";
import { relative } from "../lib/format";
import { invalidateRecords, useMembers } from "../lib/hooks";

export function TasksPage() {
  const { wid, openCreate, canEdit, userId } = useWorkspace();
  const [status, setStatus] = useState<"open" | "done">("open");
  const [owner, setOwner] = useState<string>(userId);
  const members = useMembers(wid);
  const params = new URLSearchParams({ status, sort: status === "open" ? "due_asc" : "updated_desc", limit: "100" });
  if (owner) params.set("owner_id", owner);
  const tasks = useInfiniteQuery({
    queryKey: ["w", wid, "tasks", "list", params.toString()],
    queryFn: ({ pageParam, signal }) => api<Page<Rec>>(`/w/${wid}/tasks?${params}${pageParam ? `&cursor=${encodeURIComponent(pageParam)}` : ""}`, { signal }),
    initialPageParam: "",
    getNextPageParam: (l) => l.next_cursor ?? undefined,
    // Changing a filter keeps the current list on screen (dimmed) instead of flashing a skeleton.
    placeholderData: keepPreviousData,
  });
  const rows = tasks.data?.pages.flatMap((p) => p.items) ?? [];

  return (
    <div className="mx-auto max-w-4xl p-4 md:p-8">
      <header className="mb-4 flex flex-wrap items-center gap-2">
        <h1 className="mr-2 w-full text-xl font-semibold sm:w-auto">Tasks</h1>
        <Select aria-label="Status" className="w-32" value={status} onChange={(e) => setStatus(e.target.value as "open" | "done")}>
          <option value="open">Open</option>
          <option value="done">Done</option>
        </Select>
        <Select aria-label="Assignee" className="w-44" value={owner} onChange={(e) => setOwner(e.target.value)}>
          <option value="">Everyone</option>
          {members.data?.members.map((m) => (
            <option key={m.id} value={m.id}>
              {m.id === userId ? "Me" : (m.name ?? m.email)}
            </option>
          ))}
        </Select>
        {canEdit && (
          <Button variant="primary" className="ml-auto" onClick={() => openCreate("tasks", { assignee_id: userId })}>
            New task
          </Button>
        )}
      </header>
      {tasks.isLoading ? (
        // Same bordered list and row height as the loaded tasks.
        <div aria-hidden data-skeleton className="divide-y divide-border rounded-[var(--radius-card)] border border-border">
          {Array.from({ length: 6 }, (_, i) => (
            <div key={i} className="flex items-start gap-3 px-4 py-3">
              <Skeleton className="mt-0.5 size-4" />
              <div className="flex-1 space-y-2">
                <Skeleton className="h-4 w-2/3" />
                <Skeleton className="h-3 w-1/3" />
              </div>
              <Skeleton className="h-3 w-16" />
            </div>
          ))}
        </div>
      ) : tasks.error && rows.length === 0 ? (
        <QueryError error={tasks.error} retry={() => tasks.refetch()} title="Couldn't load tasks" />
      ) : rows.length === 0 ? (
        <EmptyState
          title={status === "open" ? "No open tasks" : "Nothing completed yet"}
          action={canEdit && status === "open" ? <Button onClick={() => openCreate("tasks", { assignee_id: userId })}>Add a task</Button> : undefined}
        >
          {owner && "Showing one person's tasks. Choose Everyone to see the whole team's."}
        </EmptyState>
      ) : (
        <ul className={cx("divide-y divide-border rounded-[var(--radius-card)] border border-border transition-opacity", tasks.isPlaceholderData && "opacity-60")}>
          {rows.map((t) => (
            <TaskRow key={t.id} task={t} wid={wid} />
          ))}
        </ul>
      )}
      {tasks.error && rows.length > 0 && <QueryError className="mt-3" error={tasks.error} retry={() => (tasks.isFetchNextPageError ? tasks.fetchNextPage() : tasks.refetch())} title="Couldn't load more tasks" />}
      {tasks.hasNextPage && !tasks.isPlaceholderData && (
        <Button className="mt-3" onClick={() => tasks.fetchNextPage()} loading={tasks.isFetchingNextPage}>
          Load more
        </Button>
      )}
    </div>
  );
}

export function TaskRow({ task, wid }: { task: Rec; wid: string }) {
  const qc = useQueryClient();
  const toast = useToast();
  const { canEdit } = useWorkspace();
  const toggle = useMutation({
    mutationFn: (done: boolean) => api(`/w/${wid}/tasks/${task.id}`, { method: "PATCH", body: { done } }),
    onSuccess: (_d, done) => {
      invalidateRecords(qc, wid);
      if (done) toast({ message: "Task completed", tone: "info", action: { label: "Undo", onClick: () => toggle.mutate(false) } });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });
  const done = Boolean(task.done_at);
  const overdue = !done && task.due_at && (task.due_at as number) < Date.now();
  return (
    <li className="flex min-w-0 items-start gap-3 px-4 py-3 text-sm">
      <input
        type="checkbox"
        className="mt-0.5 size-4 accent-[var(--color-accent)]"
        aria-label={`Mark "${task.title}" ${done ? "not done" : "done"}`}
        checked={done}
        disabled={!canEdit || toggle.isPending}
        onChange={(e) => toggle.mutate(e.target.checked)}
      />
      <div className="min-w-0 flex-1">
        <p className={cx("truncate", done && "text-muted line-through")}>{String(task.title)}</p>
        {Boolean(task.notes) && <p className="truncate text-xs text-muted">{String(task.notes)}</p>}
        {Boolean(task.related_type && task.related_id) && (
          <Link
            to="/w/$wid/$type/$id"
            params={{ wid, type: task.related_type as string, id: task.related_id as string }}
            className="text-xs text-accent hover:underline"
          >
            View related record
          </Link>
        )}
      </div>
      {Boolean(task.due_at) && <span className={cx("shrink-0 text-xs", overdue ? "text-danger" : "text-muted")}>{relative(task.due_at as number)}</span>}
    </li>
  );
}
