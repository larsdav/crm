import { useInfiniteQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { useVirtualizer } from "@tanstack/react-virtual";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { Rec } from "../lib/api";
import { recordTitle } from "../lib/format";
import { listQuery } from "../lib/queries";
import { inGoSequence } from "./Shortcuts";
import { Button, cx, EmptyState, openRowLink, QueryError, ROW_LINK, Skeleton, Spinner } from "./ui";

export interface Column {
  key: string;
  label: string;
  width: string;
  render: (r: Rec) => ReactNode;
  /** Sort orders for this column: [first click, second click] (API sort keys). */
  sort?: [string, string];
}

/**
 * Virtualized, infinitely scrolling table. Renders only visible rows, so it
 * stays fast with 100k+ records. Data comes from cursor-paginated list APIs.
 */
export function RecordTable({
  wid,
  type,
  params,
  columns,
  linkTo,
  empty,
  selectable,
  selected,
  onToggle,
  onToggleAll,
  onRows,
  onQueryChange,
  sort,
  onSort,
}: {
  wid: string;
  type: string;
  params: Record<string, string | undefined>;
  columns: Column[];
  linkTo?: (r: Rec) => { type: string; id: string };
  empty: ReactNode;
  selectable?: boolean;
  selected?: Set<string>;
  onToggle?: (id: string) => void;
  onToggleAll?: (ids: string[]) => void;
  onRows?: (rows: Rec[]) => void;
  /** Called when the search, filters or sort change, e.g. to clear a selection of rows that are no longer listed. */
  onQueryChange?: () => void;
  /** Current sort, and a setter: columns with `sort` get a clickable header. */
  sort?: string;
  onSort?: (sort: string) => void;
}) {
  const query = useInfiniteQuery({ ...listQuery(wid, type, params), placeholderData: (prev) => prev });
  const paramsKey = JSON.stringify(params);
  const firstParams = useRef(paramsKey);
  const onQueryChangeRef = useRef(onQueryChange);
  onQueryChangeRef.current = onQueryChange;
  useEffect(() => {
    if (paramsKey === firstParams.current) return;
    firstParams.current = paramsKey;
    onQueryChangeRef.current?.();
  }, [paramsKey]);
  const rows = query.data?.pages.flatMap((p) => p.items) ?? [];
  const parentRef = useRef<HTMLDivElement>(null);
  const virtual = useVirtualizer({ count: rows.length, getScrollElement: () => parentRef.current, estimateSize: () => 44, overscan: 12 });
  const items = virtual.getVirtualItems();

  useEffect(() => {
    onRows?.(rows);
  }, [query.data, onRows]);

  // j/k move a highlight through the rows, Enter opens the highlighted record, x selects it.
  const [active, setActive] = useState(-1);
  const navigate = useNavigate();
  const keys = useRef({ rows, active, linkTo, onToggle, selectable });
  keys.current = { rows, active, linkTo, onToggle, selectable };
  useEffect(() => setActive(-1), [paramsKey]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (e.metaKey || e.ctrlKey || e.altKey || t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName) || document.querySelector("dialog[open]")) return;
      const { rows: list, active: at, linkTo: link, onToggle: toggle, selectable: sel } = keys.current;
      if (!list.length || inGoSequence(e)) return;
      let next = at;
      if (e.key === "j" || e.key === "ArrowDown") next = Math.min(at + 1, list.length - 1);
      else if (e.key === "k" || e.key === "ArrowUp") next = Math.max(at - 1, 0);
      else if (e.key === "Enter" && at >= 0 && !t.closest("a, button, [role=button], summary")) {
        const target = link?.(list[at]);
        if (target) navigate({ to: "/w/$wid/$type/$id", params: { wid, ...target } });
        return;
      } else if (e.key === "x" && at >= 0 && sel) {
        toggle?.(list[at].id);
        return;
      } else return;
      // Arrow keys keep scrolling the page normally unless a row is already highlighted.
      if (e.key.startsWith("Arrow") && at < 0) return;
      e.preventDefault();
      setActive(next);
      virtual.scrollToIndex(next, { align: "auto" });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [navigate, wid, virtual]);

  const lastIndex = items[items.length - 1]?.index ?? -1;
  const { hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage } = query;
  useEffect(() => {
    // Not after a failed page: that would retry in a loop. The footer offers a manual retry instead.
    if (lastIndex >= rows.length - 20 && hasNextPage && !isFetchingNextPage && !isFetchNextPageError) fetchNextPage();
  }, [lastIndex, rows.length, hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage]);

  const allSelected = selectable && rows.length > 0 && rows.every((r) => selected?.has(r.id));
  const template = `${selectable ? "36px " : ""}${columns.map((c) => c.width).join(" ")}`;
  const header = (
    <div role="rowgroup" className="sticky top-0 z-10 border-b border-border bg-surface">
      <div role="row" className="grid min-w-[720px] items-center px-4 text-xs font-medium text-muted" style={{ gridTemplateColumns: template }}>
        {selectable && (
          <div role="columnheader" className="py-2">
            <input
              type="checkbox"
              aria-label="Select all loaded rows"
              className="size-4 accent-[var(--color-accent)]"
              checked={!!allSelected}
              onChange={() => onToggleAll?.(allSelected ? [] : rows.map((r) => r.id))}
            />
          </div>
        )}
        {columns.map((c) => {
          const dir = c.sort && sort ? (sort === c.sort[0] ? 0 : sort === c.sort[1] ? 1 : -1) : -1;
          const ariaSort = dir === -1 ? undefined : (c.sort![dir].endsWith("_asc") ? "ascending" : "descending");
          return (
            <div key={c.key} role="columnheader" aria-sort={ariaSort} className="truncate py-2 pr-3">
              {c.sort && onSort ? (
                <button
                  type="button"
                  className={cx("-mx-1 inline-flex items-center gap-1 rounded px-1 hover:text-fg", dir !== -1 && "text-fg")}
                  onClick={() => onSort(dir === 0 ? c.sort![1] : c.sort![0])}
                  title={`Sort by ${c.label.toLowerCase()}`}
                >
                  {c.label}
                  <span aria-hidden className="text-[10px]">{ariaSort === "ascending" ? "▲" : ariaSort === "descending" ? "▼" : ""}</span>
                </button>
              ) : (
                c.label
              )}
            </div>
          );
        })}
      </div>
    </div>
  );

  if (query.isLoading) {
    // Same header and 44px row rhythm as the loaded table, so nothing moves when rows arrive.
    return (
      <div role="table" aria-busy className="h-full overflow-hidden">
        {header}
        <div aria-hidden data-skeleton className="min-w-[720px]">
          {Array.from({ length: 8 }, (_, i) => (
            <div key={i} className="grid h-11 items-center border-b border-border px-4" style={{ gridTemplateColumns: template }}>
              {selectable && <div />}
              {columns.map((c, j) => (
                <div key={c.key} className="pr-3">
                  <Skeleton className={cx("h-3.5", j === 0 ? "w-3/4" : "w-1/2")} />
                </div>
              ))}
            </div>
          ))}
        </div>
      </div>
    );
  }
  // A failed first load (or refresh with nothing cached) replaces the table; a failed "next page" keeps the rows.
  if (query.error && !rows.length) return <QueryError className="m-4" error={query.error} retry={() => query.refetch()} />;
  if (!rows.length) return <div className="p-4">{empty}</div>;

  return (
    <div
      ref={parentRef}
      role="table"
      aria-rowcount={rows.length + 1}
      aria-busy={query.isPlaceholderData || undefined}
      // Old rows stay up while a new filter or sort loads; dim them so it's clear they're stale.
      className={cx("h-full overflow-auto transition-opacity", query.isPlaceholderData && "opacity-60")}
    >
      {header}
      <div role="rowgroup" className="relative min-w-[720px]" style={{ height: virtual.getTotalSize() }}>
        {items.map((vi) => {
          const r = rows[vi.index];
          const target = linkTo?.(r);
          const isChecked = !!selected?.has(r.id);
          return (
            <div
              key={r.id}
              role="row"
              aria-rowindex={vi.index + 2}
              className={cx(
                "absolute left-0 grid w-full items-center border-b border-border px-4 text-sm hover:bg-surface",
                isChecked && "bg-accent-soft/30",
                vi.index === active && "outline outline-2 -outline-offset-2 outline-accent",
                target && ROW_LINK,
              )}
              onClick={target ? openRowLink : undefined}
              style={{ gridTemplateColumns: template, height: vi.size, transform: `translateY(${vi.start}px)` }}
            >
              {selectable && (
                <div role="cell" onClick={(e) => e.stopPropagation()}>
                  <input
                    type="checkbox"
                    aria-label={`Select ${recordTitle(type, r)}`}
                    className="size-4 accent-[var(--color-accent)]"
                    checked={isChecked}
                    onChange={() => onToggle?.(r.id)}
                  />
                </div>
              )}
              {columns.map((c, i) => (
                <div key={c.key} role="cell" className="truncate pr-3">
                  {i === 0 && target ? (
                    <Link to="/w/$wid/$type/$id" params={{ wid, ...target }} className="font-medium hover:underline">
                      {c.render(r)}
                    </Link>
                  ) : (
                    c.render(r)
                  )}
                </div>
              ))}
            </div>
          );
        })}
      </div>
      {query.isFetchingNextPage && (
        <div className="flex justify-center p-3 text-muted">
          <Spinner small />
        </div>
      )}
      {query.isFetchNextPageError && !query.isFetchingNextPage && (
        <div role="alert" className="flex items-center justify-center gap-3 p-3 text-sm text-danger">
          Couldn't load more rows.
          <Button size="sm" onClick={() => query.fetchNextPage()}>
            Try again
          </Button>
        </div>
      )}
    </div>
  );
}

export { EmptyState };
