import { keepPreviousData, useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useSearch } from "@tanstack/react-router";
import { useVirtualizer } from "@tanstack/react-virtual";
import { type CSSProperties, type Ref, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useWorkspace } from "../components/Shell";
import { Badge, Button, cx, EmptyState, QueryError, Select, Skeleton, useToast } from "../components/ui";
import { RECURRENCE_LABELS } from "../../shared/extras";
import { api, type Rec } from "../lib/api";
import { relative } from "../lib/format";
import { invalidateRecords, useMembers } from "../lib/hooks";
import { tasksQuery } from "../lib/queries";

const RELATED_LINK_LABEL: Record<string, string> = {
  deals: "View deal",
  people: "View person",
  companies: "View company",
  records: "View related record",
};

export function TasksPage() {
  const { wid, openCreate, canEdit, userId } = useWorkspace();
  const search = useSearch({ from: "/w/$wid/tasks" });
  const [status, setStatus] = useState<"open" | "done">(search.status ?? "open");
  const [owner, setOwner] = useState<string>(search.owner !== undefined ? search.owner : search.task ? "" : userId);
  const [highlightedId, setHighlightedId] = useState<string | null>(search.task ?? null);
  useEffect(() => {
    if (search.status) setStatus(search.status);
    if (search.owner !== undefined) setOwner(search.owner);
    else if (search.task) setOwner("");
    if (search.task) setHighlightedId(search.task);
  }, [search.status, search.owner, search.task]);
  const members = useMembers(wid);
  const tasks = useInfiniteQuery({
    ...tasksQuery(wid, status, owner),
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
        <VirtualTaskList rows={rows} wid={wid} stale={tasks.isPlaceholderData} highlightedId={highlightedId} />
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
function VirtualTaskList({ rows, wid, stale, highlightedId }: { rows: Rec[]; wid: string; stale: boolean; highlightedId: string | null }) {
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
    estimateSize: () => 64,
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
          rowRef={virtual.measureElement}
          index={vi.index}
          setSize={rows.length}
          style={{ position: "absolute", top: 0, left: 0, width: "100%", transform: `translateY(${vi.start - virtual.options.scrollMargin}px)` }}
        />
      ))}
    </ul>
  );
}

export function TaskRow({
  task,
  wid,
  currentRecord,
  highlighted,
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
  /** Set when the row is part of a virtualised list. */
  rowRef?: Ref<HTMLLIElement>;
  index?: number;
  setSize?: number;
  style?: CSSProperties;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const { canEdit } = useWorkspace();
  const toggle = useMutation({
    mutationFn: (done: boolean) => api(`/w/${wid}/tasks/${task.id}`, { method: "PATCH", body: { done } }),
    onSuccess: (_d, done) => {
      invalidateRecords(qc, wid);
      if (done) {
        toast({
          message: task.recurrence ? "Task completed — next occurrence scheduled" : "Task completed",
          tone: "info",
          action: { label: "Undo", onClick: () => toggle.mutate(false) },
        });
      }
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
      )}
    >
      <input
        type="checkbox"
        className="mt-0.5 size-4 accent-[var(--color-accent)]"
        aria-label={`Mark "${task.title}" ${done ? "not done" : "done"}`}
        checked={done}
        disabled={!canEdit || toggle.isPending}
        onChange={(e) => toggle.mutate(e.target.checked)}
      />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <p className={cx("truncate", done && "text-muted line-through")}>{String(task.title)}</p>
          {recLabel && <Badge tone="accent">↻ {recLabel}</Badge>}
        </div>
        {Boolean(task.notes) && <p className="truncate text-xs text-muted">{String(task.notes)}</p>}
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
      </div>
      {Boolean(task.due_at) && <span className={cx("shrink-0 text-xs", overdue ? "text-danger" : "text-muted")}>{relative(task.due_at as number)}</span>}
    </li>
  );
}
