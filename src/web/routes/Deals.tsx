import {
  DndContext,
  type DragEndEvent,
  DragOverlay,
  type DragStartEvent,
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
import { defaultRangeExtractor, type Range, useVirtualizer } from "@tanstack/react-virtual";
import { memo, useCallback, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { IconAlertTriangle } from "../components/Icons";
import { type Column, RecordTable } from "../components/RecordTable";
import { BulkBar, ColumnPicker, FilterBar, type FilterFieldOption, SavedViewsBar } from "../components/ListControls";
import { useWorkspace } from "../components/Shell";
import { TagBadge, TagFilterBar, useTags } from "../components/TagBadge";
import { Badge, Button, cx, Dialog, EmptyState, Field, Input, QueryError, Select, Skeleton, useToast } from "../components/ui";
import { api, type Page, type Rec, type Stage } from "../lib/api";
import { date, money, relative } from "../lib/format";
import { invalidateRecords, useCan, useFields, useMembers, usePipelines } from "../lib/hooks";
import { BOARD_LIMIT, boardQuery } from "../lib/queries";
import { dealSignals } from "../../shared/health";
import { StageBadge } from "../components/StageBadge";
import { useColumnChoice, useListState } from "../lib/listState";
import { ListHeader } from "./ListPage";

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
  const { wid, openCreate, canEdit, userId } = useWorkspace();
  const search = useSearch({ from: "/w/$wid/deals" });
  const navigate = useNavigate({ from: "/w/$wid/deals" });
  const pipelines = usePipelines(wid);
  const members = useMembers(wid);
  const tags = useTags(wid);
  const pipeline = pipelines.data?.find((p) => p.id === search.pipeline) ?? pipelines.data?.[0];
  // Search, owner, tag and "quiet" live in the URL (shared with the table view), so Back restores them.
  const list = useListState({ userId });
  const { q, setQ, dq } = list;
  const ownerId = list.owner === "mine" ? userId : list.owner;
  const tagId = list.tag ?? "";
  const staleOnly = list.quiet;
  const hasFilters = Boolean(ownerId || tagId || staleOnly);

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
        <Select aria-label="Owner" className="w-36" value={ownerId} onChange={(e) => list.setOwner(e.target.value === userId ? "mine" : e.target.value)}>
          <option value="">All owners</option>
          <option value="unassigned">Unassigned</option>
          {members.data?.members.map((m) => (
            <option key={m.id} value={m.id}>
              {m.id === userId ? "Me" : (m.name ?? m.email)}
            </option>
          ))}
        </Select>
        {(tags.data?.length ?? 0) > 0 && (
          <Select aria-label="Tag" className="w-36" value={tagId} onChange={(e) => list.setTag(e.target.value || undefined)}>
            <option value="">All tags</option>
            {tags.data!.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </Select>
        )}
        <button
          type="button"
          aria-pressed={staleOnly}
          onClick={() => list.setQuiet(!staleOnly)}
          className={cx(
            "h-9 rounded-md border px-2.5 text-xs font-medium transition-colors",
            staleOnly ? "border-accent bg-accent-soft text-accent" : "border-border bg-bg text-muted hover:text-fg",
          )}
        >
          Quiet 14d+
        </button>
        {hasFilters && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              list.setOwner("");
              list.setTag(undefined);
              list.setQuiet(false);
            }}
          >
            Clear
          </Button>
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
        ) : !pipeline && pipelines.data ? (
          <div className="p-4">
            <EmptyState
              title="No pipeline yet"
              action={
                <Link to="/w/$wid/settings" params={{ wid }} search={{ section: "customise" }} className="text-sm font-medium text-accent hover:underline">
                  Set up a pipeline in Settings →
                </Link>
              }
            >
              Deals move through the stages of a pipeline. An admin can add one in Settings.
            </EmptyState>
          </div>
        ) : !pipeline ? (
          search.view === "board" ? <BoardSkeleton /> : <Skeleton className="m-4 h-64" />
        ) : search.view === "board" ? (
          <Board wid={wid} pipelineId={pipeline.id} stages={pipeline.stages} q={dq} ownerId={ownerId} tagId={tagId} staleOnly={staleOnly} />
        ) : (
          <DealsTable wid={wid} pipelineId={pipeline.id} />
        )}
      </div>
    </div>
  );
}

const DEAL_FILTER_FIELDS: FilterFieldOption[] = [
  { key: "name", label: "Deal name" },
  { key: "company_name", label: "Company" },
  { key: "stage_kind", label: "Status (open/won/lost)" },
  { key: "currency", label: "Currency" },
  { key: "close_date", label: "Close date", kind: "date" },
];

function DealsTable({ wid, pipelineId }: { wid: string; pipelineId: string }) {
  const { canEdit, userId, role } = useWorkspace();
  const canExport = useCan(wid, role, "export");
  const canBulk = useCan(wid, role, "bulk_edit") && canEdit;
  const fields = useFields(wid);
  const list = useListState({ userId });
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const rowsRef = useRef<Rec[]>([]);

  const filterFields = useMemo<FilterFieldOption[]>(
    () => [
      ...DEAL_FILTER_FIELDS,
      ...(fields.data ?? [])
        .filter((f) => f.object_type === "deals")
        .map((f) => ({ key: `custom.${f.key}`, label: f.label, kind: (f.type === "number" ? "num" : f.type === "date" ? "date" : "text") as "text" | "num" | "date" })),
    ],
    [fields.data],
  );
  const toggleRow = useCallback((id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);
  const toggleAll = useCallback((ids: string[]) => setSelected(new Set(ids)), []);
  const onRows = useCallback((rows: Rec[]) => {
    rowsRef.current = rows;
  }, []);

  const apiParams = { ...list.apiParams, pipeline_id: pipelineId };
  const exportCsv = () => window.location.assign(`/api/w/${wid}/export/deals.csv?${new URLSearchParams(Object.entries(apiParams).filter(([, v]) => v) as [string, string][])}`);

  const columns: Column[] = [
    {
      key: "name",
      label: "Deal",
      width: "minmax(180px,2fr)",
      sort: ["name_asc", "name_desc"],
      render: (r) => (
        <span className="flex flex-wrap items-center gap-1.5">
          <span>{String(r.name)}</span>
          {r.tags?.slice(0, 2).map((t) => <TagBadge key={t.id} tag={t} />)}
        </span>
      ),
    },
    { key: "stage", label: "Stage", width: "minmax(110px,1fr)", render: (r) => <StageBadge kind={r.stage_kind as string} name={r.stage_name as string} /> },
    { key: "amount", label: "Amount", width: "120px", sort: ["amount_desc", "amount_asc"], render: (r) => <span className="tabular-nums">{money(r.amount_minor as number, r.currency as string)}</span> },
    { key: "company", label: "Company", width: "minmax(120px,1fr)", render: (r) => (r.company_name as string) ?? "—" },
    { key: "contact", label: "Contact", width: "minmax(120px,1fr)", render: (r) => (r.person_name as string) ?? "—" },
    { key: "close", label: "Close date", width: "120px", sort: ["close_date_asc", "close_date_desc"], render: (r) => date(r.close_date as string) },
    ...(fields.data ?? [])
      .filter((f) => f.object_type === "deals")
      .map((f) => ({
        key: `custom.${f.key}`,
        label: f.label,
        width: "minmax(100px,1fr)",
        render: (r: Rec) => {
          const v = r.custom?.[f.key];
          return v === undefined ? "—" : typeof v === "boolean" ? (v ? "Yes" : "No") : String(v);
        },
      })),
    { key: "last", label: "Last activity", width: "130px", sort: ["activity_desc", "activity_asc"], render: (r) => relative(r.last_activity_at as number) },
  ];
  const cols = useColumnChoice(wid, "deals", columns, ["stage", "amount", "company", "close", "last"], ["name"]);
  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap items-center justify-end gap-2 border-b border-border px-4 py-2">
        {canExport && (
          <Button size="sm" onClick={exportCsv}>
            Export CSV
          </Button>
        )}
        <Select aria-label="Sort" value={list.sort} onChange={(e) => list.setSort(e.target.value)} className="w-44">
          <option value="updated_desc">Recently updated</option>
          <option value="close_date_asc">Close date</option>
          <option value="amount_desc">Largest first</option>
          <option value="name_asc">Name A–Z</option>
          <option value="activity_asc">Quietest first</option>
        </Select>
        <ColumnPicker all={columns} shown={cols.shown} fixed={["name"]} onToggle={cols.toggle} onReset={cols.resetColumns} customised={cols.customised} />
      </div>
      <SavedViewsBar
        wid={wid}
        type="deals"
        activeId={list.activeView}
        currentConfig={{ ...list.config, pipeline_id: pipelineId }}
        onSelect={list.applyView}
        onReset={list.reset}
      />
      <FilterBar fields={filterFields} filters={list.filters} onChange={list.setFilters} extra={<TagFilterBar inline wid={wid} activeTagId={list.tag} onChange={list.setTag} />} />
      {canBulk && <BulkBar wid={wid} type="deals" selected={selected} onClear={() => setSelected(new Set())} />}
      <div className="min-h-0 flex-1">
        <RecordTable
          wid={wid}
          type="deals"
          // Bulk actions only ever apply to rows the person can see.
          onQueryChange={() => setSelected(new Set())}
          params={apiParams}
          columns={cols.columns}
          sort={list.sort}
          onSort={list.setSort}
          selectable={canBulk}
          selected={selected}
          onToggle={toggleRow}
          onToggleAll={toggleAll}
          onRows={onRows}
          linkTo={(r) => ({ type: "deals", id: r.id })}
          empty={<EmptyState title={list.narrowed ? "No matches" : "No deals in this pipeline"} />}
        />
      </div>
    </div>
  );
}


/** Board-shaped placeholder: the same columns, headers and cards the board renders. */
function BoardSkeleton({ columns = 5 }: { columns?: number }) {
  return (
    <div aria-hidden data-skeleton className="flex h-full gap-3 overflow-hidden p-4">
      {Array.from({ length: columns }, (_, i) => (
        <div key={i} className="flex w-[min(18rem,calc(100vw-3.5rem))] shrink-0 flex-col rounded-[var(--radius-card)] border border-border bg-surface">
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

function Board({
  wid,
  pipelineId,
  stages,
  q,
  ownerId,
  tagId,
  staleOnly,
}: {
  wid: string;
  pipelineId: string;
  stages: Stage[];
  q: string;
  ownerId: string;
  tagId: string;
  staleOnly: boolean;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const { canEdit } = useWorkspace();
  const board = boardQuery(wid, pipelineId, q, ownerId, tagId, staleOnly ? 14 : undefined);
  const key = board.queryKey;
  const deals = useQuery({ ...board, placeholderData: (p) => p });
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
    mutationFn: ({ deal, stageId, lostReason }: { deal: Rec; stageId: string; lostReason?: string }) => {
      const current = qc.getQueryData<Page<Rec>>(key)?.items.find((d) => d.id === deal.id);
      const body: Record<string, unknown> = { stage_id: stageId };
      if (lostReason !== undefined) body.lost_reason = lostReason.trim() || null;
      return api<Rec>(`/w/${wid}/deals/${deal.id}`, { method: "PATCH", body, version: current?.version ?? deal.version });
    },
    // Optimistic: move the card immediately, roll back on error.
    onMutate: async ({ deal, stageId, lostReason }) => {
      await qc.cancelQueries({ queryKey: key });
      const before = qc.getQueryData<Page<Rec>>(key)?.items.find((d) => d.id === deal.id) ?? deal;
      const stage = stages.find((s) => s.id === stageId)!;
      patchDeal(deal.id, {
        stage_id: stageId,
        stage_name: stage.name,
        stage_kind: stage.kind,
        ...(lostReason !== undefined ? { lost_reason: lostReason.trim() || null } : {}),
      });
      return { prev: { stage_id: before.stage_id, stage_name: before.stage_name, stage_kind: before.stage_kind, lost_reason: before.lost_reason } };
    },
    onSuccess: (saved, { deal }) => patchDeal(deal.id, { version: saved.version, updated_at: saved.updated_at }),
    onError: (err, { deal }, ctx) => {
      // Put back only this card, so a failure doesn't undo other moves made meanwhile.
      if (ctx?.prev) patchDeal(deal.id, ctx.prev);
      toast({ message: err.message, tone: "error" });
    },
    onSettled: () => invalidateRecords(qc, wid, "deals"),
  });

  // React Query shares unchanged data between refetches by array position, so when a move
  // re-sorts the list every deal after it would arrive as a new object and its card would
  // re-render. Keep each unchanged deal's previous object, so memoised cards stay put.
  const stable = useRef(new Map<string, Rec>());
  const byStage = useMemo(() => {
    const m = new Map<string, Rec[]>(stages.map((s) => [s.id, []]));
    const next = new Map<string, Rec>();
    for (const d of deals.data?.items ?? []) {
      const prev = stable.current.get(d.id);
      const kept = prev && sameDeal(prev, d) ? prev : d;
      next.set(d.id, kept);
      m.get(d.stage_id as string)?.push(kept);
    }
    stable.current = next;
    return m;
  }, [deals.data, stages]);

  // The card being dragged stays rendered even if its column scrolls it out of view.
  const [activeDeal, setActiveDeal] = useState<Rec | null>(null);
  const activeId = activeDeal?.id ?? null;
  const [lostPrompt, setLostPrompt] = useState<{ deal: Rec; stageId: string } | null>(null);
  const [lostReason, setLostReason] = useState("");
  const pickedUp = useRef(false);
  const onDragStart = (e: DragStartEvent) => {
    const deal = (e.active.data.current?.deal as Rec | undefined) ?? deals.data?.items.find((d) => d.id === String(e.active.id)) ?? null;
    setActiveDeal(deal);
  };
  const onDragEnd = (e: DragEndEvent) => {
    setActiveDeal(null);
    const deal = e.active.data.current?.deal as Rec | undefined;
    const stageId = e.over?.id as string | undefined;
    if (!deal || !stageId || stageId === deal.stage_id) return;
    const targetStage = stages.find((s) => s.id === stageId);
    if (targetStage?.kind === "lost") {
      setLostReason((deal.lost_reason as string) ?? "");
      setLostPrompt({ deal, stageId });
      return;
    }
    move.mutate({ deal, stageId });
  };

  if (deals.isLoading) return <BoardSkeleton columns={Math.max(1, stages.length)} />;
  if (deals.error && !deals.data) return <QueryError className="m-4" error={deals.error} retry={() => deals.refetch()} title="Couldn't load deals" />;
  // More deals exist than the board loaded: counts and totals are lower bounds.
  const partial = !!deals.data?.next_cursor;

  return (
    <DndContext
      sensors={sensors}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      onDragCancel={() => setActiveDeal(null)}
      // Columns move when the board scrolls mid-drag; keep their positions fresh.
      measuring={{ droppable: { strategy: MeasuringStrategy.Always } }}
      accessibility={{
        announcements: {
          // dnd-kit reports "over" in the same tick as the pick-up, and only the last message is spoken,
          // so the first "over" message carries the pick-up too.
          onDragStart: ({ active }) => {
            pickedUp.current = true;
            return `Picked up ${active.data.current?.deal?.name}.`;
          },
          onDragOver: ({ active, over }) => {
            const where = over ? `Over ${stages.find((s) => s.id === over.id)?.name}.` : "Not over a stage.";
            if (!pickedUp.current) return where;
            pickedUp.current = false;
            return `Picked up ${active.data.current?.deal?.name}. ${where} Use the left and right arrow keys to move it, Space to drop, Escape to cancel.`;
          },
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
        {deals.data && deals.data.items.length === 0 && (
          <p role="status" data-testid="board-empty" className="border-b border-border bg-surface px-4 py-2 text-sm text-muted">
            {q || ownerId || tagId || staleOnly
              ? "No deals match these filters."
              : canEdit
                ? "No deals in this pipeline yet. Use New deal to add your first one, then drag it between stages as it progresses."
                : "No deals in this pipeline yet."}
          </p>
        )}
        {deals.error && (
          <p role="alert" className="border-b border-border px-4 py-2 text-xs text-danger">
            Couldn't refresh deals: {deals.error.message}
          </p>
        )}
        <div className="flex min-h-0 flex-1 gap-3 overflow-x-auto p-4">
          {stages.map((s) => (
            <StageColumn key={s.id} stage={s} deals={byStage.get(s.id) ?? EMPTY} wid={wid} canEdit={canEdit} partial={partial} activeId={activeId} />
          ))}
        </div>
      </div>
      <Dialog open={!!lostPrompt} onClose={() => setLostPrompt(null)} title={`Mark "${String(lostPrompt?.deal.name ?? "deal")}" lost`}>
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (!lostPrompt) return;
            const target = lostPrompt;
            setLostPrompt(null);
            move.mutate({ deal: target.deal, stageId: target.stageId, lostReason });
          }}
        >
          <p className="text-xs text-muted">Optional: capture why this deal didn&apos;t close so your team can spot patterns in reports.</p>
          <div className="flex flex-wrap gap-1.5">
            {["Price / Budget", "Timing", "Competitor", "Missing feature", "No decision"].map((preset) => (
              <button
                key={preset}
                type="button"
                onClick={() => setLostReason(preset)}
                className={cx(
                  "rounded-full border px-2.5 py-1 text-xs",
                  lostReason === preset ? "border-accent bg-accent-soft text-accent" : "border-border bg-surface text-muted hover:text-fg",
                )}
              >
                {preset}
              </button>
            ))}
          </div>
          <Field label="Lost reason">
            {(p) => <Input {...p} autoFocus maxLength={200} placeholder="e.g. Chose competitor on price" value={lostReason} onChange={(e) => setLostReason(e.target.value)} />}
          </Field>
          <div className="flex justify-end gap-2 pt-1">
            <Button type="button" onClick={() => setLostPrompt(null)}>
              Cancel
            </Button>
            <Button type="submit" variant="danger">
              Mark lost
            </Button>
          </div>
        </form>
      </Dialog>
      {typeof document !== "undefined" &&
        createPortal(
          <DragOverlay dropAnimation={null} zIndex={50}>
            {activeDeal ? (
              <div className="pointer-events-none select-none rounded-md border border-accent/60 bg-bg p-2.5 text-sm shadow-xl ring-2 ring-accent/20">
                <DealCardBody deal={activeDeal} wid={wid} />
              </div>
            ) : null}
          </DragOverlay>,
          document.body,
        )}
    </DndContext>
  );
}

/** Same field values (nested values such as custom fields compared by content). */
function sameDeal(a: Rec, b: Rec): boolean {
  const keys = Object.keys(b);
  if (keys.length !== Object.keys(a).length) return false;
  return keys.every((k) => a[k] === b[k] || (typeof a[k] === "object" && typeof b[k] === "object" && JSON.stringify(a[k]) === JSON.stringify(b[k])));
}

/** Sum per currency: money in different currencies is never added together. */
function totalsByCurrency(deals: Rec[], weight = 1): string {
  const sums = new Map<string, number>();
  for (const d of deals) {
    if (d.amount_minor == null) continue;
    const c = (d.currency as string) ?? "USD";
    sums.set(c, (sums.get(c) ?? 0) + Math.round((d.amount_minor as number) * weight));
  }
  if (!sums.size) return money(0, "USD", true);
  return [...sums.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([c, v]) => money(v, c, true))
    .join(" + ");
}

const EMPTY: Rec[] = [];
/** Gap between cards, and the column's inner padding, in px (the virtualizer positions cards itself). */
const GAP = 8;

/**
 * One stage. Its cards are virtualised: only those in (or near) view are rendered, so a stage
 * with hundreds of deals stays quick to render and to drag over.
 */
function StageColumn({
  stage,
  deals,
  wid,
  canEdit,
  partial,
  activeId,
}: {
  stage: Stage;
  deals: Rec[];
  wid: string;
  canEdit: boolean;
  partial: boolean;
  activeId: string | null;
}) {
  const { setNodeRef, isOver } = useDroppable({ id: stage.id });
  const scrollRef = useRef<HTMLDivElement>(null);
  const activeIndex = activeId ? deals.findIndex((d) => d.id === activeId) : -1;
  const rangeExtractor = useCallback(
    (range: Range) => {
      const items = defaultRangeExtractor(range);
      // Unmounting the dragged card would end the drag: keep it in the rendered range.
      if (activeIndex >= 0 && !items.includes(activeIndex)) items.push(activeIndex), items.sort((a, b) => a - b);
      return items;
    },
    [activeIndex],
  );
  const virtual = useVirtualizer({
    count: deals.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 92,
    getItemKey: (i) => deals[i].id,
    gap: GAP,
    paddingStart: GAP,
    paddingEnd: GAP,
    overscan: 4,
    rangeExtractor,
  });
  // On a truncated board every number is "at least".
  const more = partial ? "+" : "";
  return (
    <section
      ref={setNodeRef}
      aria-label={`${stage.name}, ${deals.length}${more} deals`}
      className={cx(
        "flex w-[min(18rem,calc(100vw-3.5rem))] shrink-0 flex-col rounded-[var(--radius-card)] border border-border bg-surface",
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
          {stage.kind === "open" && stage.probability > 0 && stage.probability < 100 && deals.some((d) => d.amount_minor != null) && (
            <> · wtd {totalsByCurrency(deals, stage.probability / 100)}</>
          )}
        </p>
      </header>
      <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto">
        <ul className="relative" style={{ height: virtual.getTotalSize() }}>
          {virtual.getVirtualItems().map((vi) => {
            const d = deals[vi.index];
            return (
              <li
                key={vi.key}
                ref={virtual.measureElement}
                data-index={vi.index}
                // Only some cards are in the page at a time; tell assistive tech where this one sits.
                aria-setsize={deals.length}
                aria-posinset={vi.index + 1}
                className="absolute inset-x-2 top-0 list-none"
                style={{ transform: `translateY(${vi.start}px)` }}
              >
                <DealCard deal={d} wid={wid} canEdit={canEdit} />
              </li>
            );
          })}
        </ul>
      </div>
    </section>
  );
}

/**
 * The draggable shell. dnd-kit re-renders every draggable when a drag starts, crosses a column
 * or ends; this part is cheap, and the card's content (DealCardBody) is memoised so it only
 * re-renders when its own deal changes.
 */
const DealCard = memo(function DealCard({ deal, wid, canEdit }: { deal: Rec; wid: string; canEdit: boolean }) {
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({ id: deal.id, data: { deal }, disabled: !canEdit });
  return (
    // The <li> around this stays a list item; the draggable (role="button") is the card inside it.
    <div
      ref={setNodeRef}
      {...attributes}
      {...listeners}
      aria-roledescription="draggable deal"
      style={{ WebkitTouchCallout: "none" }}
      className={cx(
        "relative select-none touch-manipulation rounded-md border border-border bg-bg p-2.5 text-sm shadow-sm",
        canEdit && "cursor-grab",
        isDragging && "border-dashed opacity-35 shadow-none",
      )}
    >
      <DealCardBody deal={deal} wid={wid} />
    </div>
  );
});

const DealCardBody = memo(function DealCardBody({ deal, wid }: { deal: Rec; wid: string }) {
  const signals = dealSignals(deal);
  const daysInStage = Math.floor((Date.now() - ((deal.stage_changed_at as number) ?? deal.created_at)) / DAY);
  const rottingDays = typeof deal.stage_rotting_days === "number" ? deal.stage_rotting_days : 14;
  const rotting = deal.stage_kind === "open" && rottingDays > 0 && daysInStage >= rottingDays;
  return (
    <div data-deal-body={deal.id}>
      <div className="flex items-start justify-between gap-1.5">
        <Link
          to="/w/$wid/$type/$id"
          params={{ wid, type: "deals", id: deal.id }}
          className="block font-medium hover:underline"
          onPointerDown={(e) => e.stopPropagation()}
        >
          {String(deal.name)}
        </Link>
        {rotting && (
          <Badge tone={daysInStage >= rottingDays * 2 ? "danger" : "warning"}>Idle {daysInStage}d</Badge>
        )}
      </div>
      {Boolean(deal.company_name) && <p className="truncate text-xs text-muted">{String(deal.company_name)}</p>}
      <div className="mt-2 flex items-center justify-between text-xs">
        <span className="tabular-nums font-medium">{money(deal.amount_minor as number, deal.currency as string, true)}</span>
        <span className="text-muted">{deal.close_date ? date(deal.close_date as string) : `${daysInStage}d in stage`}</span>
      </div>
      {signals.length > 0 && (
        <p className="mt-1.5 flex items-center gap-1 text-xs text-warning" title={signals.map((s) => s.label).join("\n")}>
          <IconAlertTriangle size={12} />
          <span className="truncate">
            {signals[0].label}
            {signals.length > 1 && ` +${signals.length - 1}`}
          </span>
        </p>
      )}
    </div>
  );
});

export { StageBadge };
