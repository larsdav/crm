import { keepPreviousData, useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useSearch } from "@tanstack/react-router";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useWorkspace } from "../components/Shell";
import { Button, cx, EmptyState, QueryError, Select, Skeleton, useConfirm, useToast } from "../components/ui";
import { api, type Rec } from "../lib/api";
import { invalidateRecords, useMembers } from "../lib/hooks";
import { tasksQuery } from "../lib/queries";

import { EditTaskDialog, morningInDays, snoozeDueAt, TaskRow } from "../components/TaskRow";

export { EditTaskDialog, snoozeDueAt, TaskRow };

export function TasksPage() {
  const { wid, openCreate, canEdit, userId } = useWorkspace();
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const search = useSearch({ from: "/w/$wid/tasks" });
  const [status, setStatus] = useState<"open" | "done">(search.status ?? "open");
  const [owner, setOwner] = useState<string>(search.owner !== undefined ? search.owner : search.task ? "" : userId);
  const [highlightedId, setHighlightedId] = useState<string | null>(search.task ?? null);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    if (search.status) setStatus(search.status);
    if (search.owner !== undefined) setOwner(search.owner);
    else if (search.task) setOwner("");
    if (search.task) setHighlightedId(search.task);
  }, [search.status, search.owner, search.task]);
  useEffect(() => {
    setSelected(new Set());
  }, [status, owner]);
  const members = useMembers(wid);
  const tasks = useInfiniteQuery({
    ...tasksQuery(wid, status, owner),
    // Changing a filter keeps the current list on screen (dimmed) instead of flashing a skeleton.
    placeholderData: keepPreviousData,
  });
  const rows = tasks.data?.pages.flatMap((p) => p.items) ?? [];
  const now = Date.now();
  const overdueIds = status === "open" ? rows.filter((r) => !r.done_at && typeof r.due_at === "number" && r.due_at < now).map((r) => r.id) : [];

  const bulkMut = useMutation({
    mutationFn: (body: { action: "update" | "delete"; ids: string[]; patch?: Record<string, unknown> }) =>
      api<{ updated?: number; deleted?: number }>(`/w/${wid}/bulk/tasks`, { body }),
    onSuccess: (_res, vars) => {
      setSelected(new Set());
      invalidateRecords(qc, wid, "tasks");
      const n = vars.ids.length;
      if (vars.action === "delete") toast({ message: `Deleted ${n} task${n === 1 ? "" : "s"}`, tone: "info" });
      else if (vars.patch?.done === true) toast({ message: `Marked ${n} task${n === 1 ? "" : "s"} done`, tone: "info" });
      else if (vars.patch?.done === false) toast({ message: `Reopened ${n} task${n === 1 ? "" : "s"}`, tone: "info" });
      else if (vars.patch?.due_at) toast({ message: `Rescheduled ${n} task${n === 1 ? "" : "s"} to tomorrow`, tone: "info" });
      else toast({ message: `Updated ${n} task${n === 1 ? "" : "s"}`, tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  const toggleSelect = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  const allSelected = rows.length > 0 && selected.size === rows.length;
  const toggleSelectAll = () => setSelected(allSelected ? new Set() : new Set(rows.map((r) => r.id)));
  const selectedIds = [...selected];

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
          <option value="unassigned">Unassigned</option>
          {members.data?.members.map((m) => (
            <option key={m.id} value={m.id}>
              {m.id === userId ? "Me" : (m.name ?? m.email)}
            </option>
          ))}
        </Select>
        {canEdit && overdueIds.length > 0 && (
          <Button
            size="sm"
            loading={bulkMut.isPending}
            onClick={() => bulkMut.mutate({ action: "update", ids: overdueIds.slice(0, 200), patch: { due_at: morningInDays(1) } })}
            title="Move all overdue tasks to tomorrow at 9:00 AM"
          >
            Snooze overdue ({overdueIds.length})
          </Button>
        )}
        {canEdit && (
          <Button variant="primary" className="ml-auto" onClick={() => openCreate("tasks", { assignee_id: userId })}>
            New task
          </Button>
        )}
      </header>
      {canEdit && rows.length > 0 && (
        <div className="mb-2 flex flex-wrap items-center gap-2 rounded-md border border-border bg-surface px-3 py-2 text-xs">
          <label className="flex items-center gap-2 text-muted">
            <input
              type="checkbox"
              className="size-4 accent-[var(--color-accent)]"
              checked={allSelected}
              onChange={toggleSelectAll}
              aria-label="Select all loaded tasks"
            />
            {selected.size > 0 ? `${selected.size} selected` : "Select tasks"}
          </label>
          {selected.size > 0 && (
            <>
              <Button
                size="sm"
                loading={bulkMut.isPending}
                onClick={() => bulkMut.mutate({ action: "update", ids: selectedIds.slice(0, 200), patch: { done: status === "open" } })}
              >
                {status === "open" ? "Mark done" : "Reopen"}
              </Button>
              {status === "open" && (
                <Button
                  size="sm"
                  loading={bulkMut.isPending}
                  onClick={() => bulkMut.mutate({ action: "update", ids: selectedIds.slice(0, 200), patch: { due_at: morningInDays(1) } })}
                >
                  Snooze +1d
                </Button>
              )}
              <Select
                aria-label="Bulk reassign tasks"
                className="h-8 w-40 text-xs"
                value=""
                disabled={bulkMut.isPending}
                onChange={(e) => {
                  const v = e.target.value;
                  if (!v) return;
                  bulkMut.mutate({
                    action: "update",
                    ids: selectedIds.slice(0, 200),
                    patch: { assignee_id: v === "__clear" ? null : v },
                  });
                }}
              >
                <option value="">Reassign…</option>
                <option value="__clear">Unassign</option>
                {members.data?.members.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name ?? m.email}
                  </option>
                ))}
              </Select>
              <Button
                size="sm"
                variant="danger"
                loading={bulkMut.isPending}
                onClick={async () => {
                  if (
                    await confirm({
                      title: `Delete ${selected.size} task${selected.size === 1 ? "" : "s"}?`,
                      body: "You can restore deleted tasks from Settings → Data → Trash.",
                      action: "Delete",
                      danger: true,
                    })
                  ) {
                    bulkMut.mutate({ action: "delete", ids: selectedIds.slice(0, 200) });
                  }
                }}
              >
                Delete
              </Button>
              <button type="button" className="ml-auto text-muted hover:text-fg" onClick={() => setSelected(new Set())}>
                Clear
              </button>
            </>
          )}
        </div>
      )}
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
          {owner && "Showing a filtered assignee. Choose Everyone to see the whole team's tasks."}
        </EmptyState>
      ) : (
        <VirtualTaskList
          rows={rows}
          wid={wid}
          stale={tasks.isPlaceholderData}
          highlightedId={highlightedId}
          selected={canEdit ? selected : undefined}
          onToggleSelect={canEdit ? toggleSelect : undefined}
        />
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

/**
 * The task list, virtualised: only rows in (or near) view are rendered. The page itself
 * scrolls (inside <main>), so rows are positioned relative to where the list starts.
 */
function VirtualTaskList({
  rows,
  wid,
  stale,
  highlightedId,
  selected,
  onToggleSelect,
}: {
  rows: Rec[];
  wid: string;
  stale: boolean;
  highlightedId: string | null;
  selected?: Set<string>;
  onToggleSelect?: (id: string) => void;
}) {
  const listRef = useRef<HTMLUListElement>(null);
  const scrolledRef = useRef<string | null>(null);
  const [offset, setOffset] = useState(0);
  const scroller = () => listRef.current?.closest("main") ?? null;
  // Where the list starts inside the scrolling <main>; the header above it can wrap on small screens.
  useLayoutEffect(() => {
    const list = listRef.current;
    const main = list?.closest("main");
    if (!list || !main) return;
    const measure = () => setOffset(list.getBoundingClientRect().top - main.getBoundingClientRect().top + main.scrollTop);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(main);
    return () => ro.disconnect();
  }, []);
  const virtual = useVirtualizer({
    count: rows.length,
    getScrollElement: scroller,
    estimateSize: () => 68,
    getItemKey: (i) => rows[i].id,
    overscan: 8,
    scrollMargin: offset,
  });
  useEffect(() => {
    if (!highlightedId || scrolledRef.current === highlightedId) return;
    const idx = rows.findIndex((r) => r.id === highlightedId);
    if (idx < 0) return;
    scrolledRef.current = highlightedId;
    virtual.scrollToIndex(idx, { align: "center" });
  }, [highlightedId, rows, virtual]);
  return (
    <ul
      ref={listRef}
      aria-busy={stale || undefined}
      className={cx("relative rounded-[var(--radius-card)] border border-border transition-opacity", stale && "opacity-60")}
      style={{ height: virtual.getTotalSize() }}
    >
      {virtual.getVirtualItems().map((vi) => (
        <TaskRow
          key={vi.key}
          task={rows[vi.index]}
          wid={wid}
          highlighted={rows[vi.index].id === highlightedId}
          selected={selected?.has(rows[vi.index].id)}
          onToggleSelect={onToggleSelect}
          rowRef={virtual.measureElement}
          index={vi.index}
          setSize={rows.length}
          style={{ position: "absolute", top: 0, left: 0, width: "100%", transform: `translateY(${vi.start - virtual.options.scrollMargin}px)` }}
        />
      ))}
    </ul>
  );
}
