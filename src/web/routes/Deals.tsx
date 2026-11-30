import {
  DndContext,
  type DragEndEvent,
  type KeyboardCoordinateGetter,
  KeyboardSensor,
  MeasuringStrategy,
  MouseSensor,
  TouchSensor,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import { type Column, RecordTable } from "../components/RecordTable";
import { useWorkspace } from "../components/Shell";
import { Badge, Button, cx, EmptyState, QueryError, Select, Skeleton, useToast } from "../components/ui";
import { api, type Page, type Rec, type Stage } from "../lib/api";
import { date, money, relative } from "../lib/format";
import { invalidateRecords, usePipelines } from "../lib/hooks";
import { dealSignals } from "../../shared/health";
import { ListHeader, useDebouncedState } from "./ListPage";

const DAY = 86_400_000;

/** Arrow keys jump a dragged card to the next/previous stage column. */
const columnKeyboardCoordinates: KeyboardCoordinateGetter = (event, { currentCoordinates, context: { droppableRects, droppableContainers, collisionRect } }) => {
  const dir = event.code === "ArrowRight" ? 1 : event.code === "ArrowLeft" ? -1 : 0;
  if (!dir || !collisionRect) return undefined;
  event.preventDefault();
  // currentCoordinates is updated synchronously on every key press, unlike the measured rects.
  const center = currentCoordinates.x + collisionRect.width / 2;
  let best: { distance: number; rect: { left: number; top: number; width: number } } | null = null;
  for (const container of droppableContainers.getEnabled()) {
    const rect = droppableRects.get(container.id);
    if (!rect) continue;
    const delta = rect.left + rect.width / 2 - center;
    if (delta * dir > 10 && (!best || Math.abs(delta) < best.distance)) best = { distance: Math.abs(delta), rect };
  }
  if (!best) return undefined;
  return { x: best.rect.left + (best.rect.width - collisionRect.width) / 2, y: best.rect.top + 56 };
};

export function DealsPage() {
  const { wid, openCreate, canEdit } = useWorkspace();
  const search = useSearch({ from: "/w/$wid/deals" });
  const navigate = useNavigate({ from: "/w/$wid/deals" });
  const pipelines = usePipelines(wid);
  const pipeline = pipelines.data?.find((p) => p.id === search.pipeline) ?? pipelines.data?.[0];
  const [q, dq, setQ] = useDebouncedState();

  return (
    <div className="flex h-full flex-col">
      <ListHeader title="Deals" q={q} setQ={setQ}>
        {pipelines.data && pipelines.data.length > 1 && (
          <Select
            aria-label="Pipeline"
            className="w-40"
            value={pipeline?.id}
            onChange={(e) => navigate({ search: (s) => ({ ...s, pipeline: e.target.value }) })}
          >
            {pipelines.data.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </Select>
        )}
        <div role="group" aria-label="View" className="flex h-9 items-stretch rounded-md border border-border p-0.5">
          {(["board", "table"] as const).map((v) => (
            <button
              key={v}
              type="button"
              aria-pressed={search.view === v}
              onClick={() => navigate({ search: (s) => ({ ...s, view: v }) })}
              className={cx("rounded px-3 text-xs capitalize", search.view === v ? "bg-accent-soft text-accent" : "text-muted hover:text-fg")}
            >
              {v}
            </button>
          ))}
        </div>
        {canEdit && (
          <Button variant="primary" onClick={() => openCreate("deals", pipeline ? { pipeline_id: pipeline.id } : undefined)}>
            New deal
          </Button>
        )}
      </ListHeader>
      <div className="min-h-0 flex-1">
        {pipelines.error ? (
          <QueryError className="m-4" error={pipelines.error} retry={() => pipelines.refetch()} title="Couldn't load your pipelines" />
        ) : !pipeline ? (
          search.view === "board" ? <BoardSkeleton /> : <Skeleton className="m-4 h-64" />
        ) : search.view === "board" ? (
          <Board wid={wid} pipelineId={pipeline.id} stages={pipeline.stages} q={dq} />
        ) : (
          <DealsTable wid={wid} pipelineId={pipeline.id} q={dq} />
        )}
      </div>
    </div>
  );
}

function DealsTable({ wid, pipelineId, q }: { wid: string; pipelineId: string; q: string }) {
  const [sort, setSort] = useState("updated_desc");
  const columns: Column[] = [
    { key: "name", label: "Deal", width: "minmax(180px,2fr)", render: (r) => String(r.name) },
    { key: "stage", label: "Stage", width: "minmax(110px,1fr)", render: (r) => <StageBadge kind={r.stage_kind as string} name={r.stage_name as string} /> },
    { key: "amount", label: "Amount", width: "120px", render: (r) => <span className="tabular-nums">{money(r.amount_minor as number, r.currency as string)}</span> },
    { key: "company", label: "Company", width: "minmax(120px,1fr)", render: (r) => (r.company_name as string) ?? "—" },
    { key: "close", label: "Close date", width: "120px", render: (r) => date(r.close_date as string) },
    { key: "last", label: "Last activity", width: "130px", render: (r) => relative(r.last_activity_at as number) },
  ];
  return (
    <div className="flex h-full flex-col">
      <div className="flex justify-end border-b border-border px-4 py-2">
        <Select aria-label="Sort" value={sort} onChange={(e) => setSort(e.target.value)} className="w-44">
          <option value="updated_desc">Recently updated</option>
          <option value="close_date_asc">Close date</option>
          <option value="name_asc">Name A–Z</option>
        </Select>
      </div>
      <div className="min-h-0 flex-1">
        <RecordTable
          wid={wid}
          type="deals"
          params={{ pipeline_id: pipelineId, q: q || undefined, sort }}
          columns={columns}
          linkTo={(r) => ({ type: "deals", id: r.id })}
          empty={<EmptyState title={q ? "No matches" : "No deals in this pipeline"} />}
        />
      </div>
    </div>
  );
}

export function StageBadge({ kind, name }: { kind: string; name: string }) {
  return <Badge tone={kind === "won" ? "success" : kind === "lost" ? "danger" : "accent"}>{name}</Badge>;
}

/** Board-shaped placeholder: the same columns, headers and cards the board renders. */
function BoardSkeleton({ columns = 5 }: { columns?: number }) {
  return (
    <div aria-hidden data-skeleton className="flex h-full gap-3 overflow-hidden p-4">
      {Array.from({ length: columns }, (_, i) => (
        <div key={i} className="flex w-72 shrink-0 flex-col rounded-[var(--radius-card)] border border-border bg-surface">
          <div className="space-y-1.5 border-b border-border px-3 py-2">
            <Skeleton className="h-4 w-24" />
            <Skeleton className="h-3 w-16" />
          </div>
          <div className="space-y-2 p-2">
            {Array.from({ length: i % 2 ? 1 : 2 }, (_, j) => (
              <div key={j} className="space-y-2 rounded-md border border-border bg-bg p-2.5">
                <Skeleton className="h-4 w-4/5" />
                <Skeleton className="h-3 w-1/2" />
                <Skeleton className="h-3 w-full" />
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

/** The board shows at most this many deals (most recently updated first). */
const BOARD_LIMIT = 200;

function Board({ wid, pipelineId, stages, q }: { wid: string; pipelineId: string; stages: Stage[]; q: string }) {
  const qc = useQueryClient();
  const toast = useToast();
  const { canEdit } = useWorkspace();
  const key = ["w", wid, "deals", "board", pipelineId, q];
  const deals = useQuery({
    queryKey: key,
    queryFn: ({ signal }) =>
      api<Page<Rec>>(`/w/${wid}/deals?pipeline_id=${pipelineId}&limit=${BOARD_LIMIT}&sort=updated_desc${q ? `&q=${encodeURIComponent(q)}` : ""}`, { signal }),
    placeholderData: (p) => p,
  });
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    // Long-press to drag on touch screens so normal swipes still scroll the board.
    useSensor(TouchSensor, { activationConstraint: { delay: 220, tolerance: 8 } }),
    useSensor(KeyboardSensor, { coordinateGetter: columnKeyboardCoordinates }),
  );

  const patchDeal = (id: string, patch: Record<string, unknown>) =>
    qc.setQueryData<Page<Rec>>(key, (old) => old && { ...old, items: old.items.map((d) => (d.id === id ? { ...d, ...patch } : d)) });

  const move = useMutation({
    // Moves run one at a time, each with the version the previous one produced, so dragging
    // the same card twice in a row never trips the optimistic-concurrency check.
    scope: { id: `deal-moves:${wid}` },
    mutationFn: ({ deal, stageId }: { deal: Rec; stageId: string }) => {
      const current = qc.getQueryData<Page<Rec>>(key)?.items.find((d) => d.id === deal.id);
      return api<Rec>(`/w/${wid}/deals/${deal.id}`, { method: "PATCH", body: { stage_id: stageId }, version: current?.version ?? deal.version });
    },
    // Optimistic: move the card immediately, roll back on error.
    onMutate: async ({ deal, stageId }) => {
      await qc.cancelQueries({ queryKey: key });
      const before = qc.getQueryData<Page<Rec>>(key)?.items.find((d) => d.id === deal.id) ?? deal;
      const stage = stages.find((s) => s.id === stageId)!;
      patchDeal(deal.id, { stage_id: stageId, stage_name: stage.name, stage_kind: stage.kind });
      return { prev: { stage_id: before.stage_id, stage_name: before.stage_name, stage_kind: before.stage_kind } };
    },
    onSuccess: (saved, { deal }) => patchDeal(deal.id, { version: saved.version, updated_at: saved.updated_at }),
    onError: (err, { deal }, ctx) => {
      // Put back only this card, so a failure doesn't undo other moves made meanwhile.
      if (ctx?.prev) patchDeal(deal.id, ctx.prev);
      toast({ message: err.message, tone: "error" });
    },
    onSettled: () => invalidateRecords(qc, wid),
  });

  const byStage = useMemo(() => {
    const m = new Map<string, Rec[]>(stages.map((s) => [s.id, []]));
    for (const d of deals.data?.items ?? []) m.get(d.stage_id as string)?.push(d);
    return m;
  }, [deals.data, stages]);

  const onDragEnd = (e: DragEndEvent) => {
    const deal = e.active.data.current?.deal as Rec | undefined;
    const stageId = e.over?.id as string | undefined;
    if (deal && stageId && stageId !== deal.stage_id) move.mutate({ deal, stageId });
  };

  if (deals.isLoading) return <BoardSkeleton columns={Math.max(1, stages.length)} />;
  if (deals.error && !deals.data) return <QueryError className="m-4" error={deals.error} retry={() => deals.refetch()} title="Couldn't load deals" />;
  // More deals exist than the board loaded: counts and totals are lower bounds.
  const partial = !!deals.data?.next_cursor;

  return (
    <DndContext
      sensors={sensors}
      onDragEnd={onDragEnd}
      // Columns move when the board scrolls mid-drag; keep their positions fresh.
      measuring={{ droppable: { strategy: MeasuringStrategy.Always } }}
      accessibility={{
        announcements: {
          onDragStart: ({ active }) => `Picked up ${active.data.current?.deal?.name}.`,
          onDragOver: ({ over }) => (over ? `Over ${stages.find((s) => s.id === over.id)?.name}.` : "Not over a stage."),
          onDragEnd: ({ over, active }) =>
            over ? `Moved ${active.data.current?.deal?.name} to ${stages.find((s) => s.id === over.id)?.name}.` : "Cancelled.",
          onDragCancel: () => "Cancelled.",
        },
      }}
    >
      <div className={cx("flex h-full flex-col transition-opacity", deals.isPlaceholderData && "opacity-60")}>
        {partial && (
          <p role="status" className="border-b border-border bg-surface px-4 py-2 text-xs text-muted">
            Showing the {BOARD_LIMIT} most recently updated deals; this pipeline has more ({BOARD_LIMIT}+). Counts and totals below cover only the deals
            shown. Filter, or use the Table view to see every deal.
          </p>
        )}
        {deals.error && (
          <p role="alert" className="border-b border-border px-4 py-2 text-xs text-danger">
            Couldn't refresh deals: {deals.error.message}
          </p>
        )}
        <div className="flex min-h-0 flex-1 gap-3 overflow-x-auto p-4">
          {stages.map((s) => (
            <StageColumn key={s.id} stage={s} deals={byStage.get(s.id) ?? []} wid={wid} canEdit={canEdit} partial={partial} />
          ))}
        </div>
      </div>
    </DndContext>
  );
}

/** Sum per currency: money in different currencies is never added together. */
function totalsByCurrency(deals: Rec[]): string {
  const sums = new Map<string, number>();
  for (const d of deals) {
    if (d.amount_minor == null) continue;
    const c = (d.currency as string) ?? "USD";
    sums.set(c, (sums.get(c) ?? 0) + (d.amount_minor as number));
  }
  if (!sums.size) return money(0, "USD", true);
  return [...sums.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([c, v]) => money(v, c, true))
    .join(" + ");
}

function StageColumn({ stage, deals, wid, canEdit, partial }: { stage: Stage; deals: Rec[]; wid: string; canEdit: boolean; partial: boolean }) {
  const { setNodeRef, isOver } = useDroppable({ id: stage.id });
  // On a truncated board every number is "at least".
  const more = partial ? "+" : "";
  return (
    <section
      ref={setNodeRef}
      aria-label={`${stage.name}, ${deals.length}${more} deals`}
      className={cx(
        "flex w-72 shrink-0 flex-col rounded-[var(--radius-card)] border border-border bg-surface",
        isOver && "ring-2 ring-accent",
      )}
    >
      <header className="border-b border-border px-3 py-2">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold">{stage.name}</h2>
          <Badge>
            {deals.length}
            {more}
          </Badge>
        </div>
        <p className="text-xs tabular-nums text-muted">
          {totalsByCurrency(deals)}
          {more} · {stage.probability}%
        </p>
      </header>
      <ul className="flex-1 space-y-2 overflow-y-auto p-2">
        {deals.map((d) => (
          <DealCard key={d.id} deal={d} wid={wid} canEdit={canEdit} />
        ))}
      </ul>
    </section>
  );
}

function DealCard({ deal, wid, canEdit }: { deal: Rec; wid: string; canEdit: boolean }) {
  const { attributes, listeners, setNodeRef, transform, isDragging } = useDraggable({ id: deal.id, data: { deal }, disabled: !canEdit });
  const signals = dealSignals(deal);
  const daysInStage = Math.floor((Date.now() - ((deal.stage_changed_at as number) ?? deal.created_at)) / DAY);
  return (
    // The <li> stays a list item; the draggable (role="button") is the card inside it.
    <li className="list-none">
      <div
        ref={setNodeRef}
        {...attributes}
        {...listeners}
        aria-roledescription="draggable deal"
        style={transform ? { transform: `translate(${transform.x}px, ${transform.y}px)` } : undefined}
        className={cx(
          "relative select-none rounded-md border border-border bg-bg p-2.5 text-sm shadow-sm",
          canEdit && "cursor-grab",
          isDragging && "z-10 opacity-80 shadow-lg",
        )}
      >
      <Link
        to="/w/$wid/$type/$id"
        params={{ wid, type: "deals", id: deal.id }}
        className="block font-medium hover:underline"
        onPointerDown={(e) => e.stopPropagation()}
      >
        {String(deal.name)}
      </Link>
      {Boolean(deal.company_name) && <p className="truncate text-xs text-muted">{String(deal.company_name)}</p>}
      <div className="mt-2 flex items-center justify-between text-xs">
        <span className="tabular-nums font-medium">{money(deal.amount_minor as number, deal.currency as string, true)}</span>
        <span className="text-muted">{deal.close_date ? date(deal.close_date as string) : `${daysInStage}d in stage`}</span>
      </div>
      {signals.length > 0 && (
        <p className="mt-1.5 text-xs text-warning" title={signals.map((s) => s.label).join("\n")}>
          ⚠ {signals[0].label}
          {signals.length > 1 && ` +${signals.length - 1}`}
        </p>
      )}
      </div>
    </li>
  );
}
