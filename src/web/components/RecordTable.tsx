import { useInfiniteQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { useVirtualizer } from "@tanstack/react-virtual";
import { type ReactNode, useEffect, useRef } from "react";
import { api, type Page, type Rec } from "../lib/api";
import { Button, cx, EmptyState, QueryError, Skeleton, Spinner } from "./ui";

export interface Column {
  key: string;
  label: string;
  width: string;
  render: (r: Rec) => ReactNode;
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
}: {
  wid: string;
  type: string;
  params: Record<string, string | undefined>;
  columns: Column[];
  linkTo?: (r: Rec) => { type: string; id: string };
  empty: ReactNode;
}) {
  const navigate = useNavigate();
  const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v) as [string, string][]);
  const query = useInfiniteQuery({
    queryKey: ["w", wid, type, "list", qs.toString()],
    queryFn: ({ pageParam, signal }) =>
      api<Page<Rec>>(`/w/${wid}/${type}?limit=100&${qs}${pageParam ? `&cursor=${encodeURIComponent(pageParam)}` : ""}`, { signal }),
    initialPageParam: "",
    getNextPageParam: (last) => last.next_cursor ?? undefined,
    placeholderData: (prev) => prev,
  });
  const rows = query.data?.pages.flatMap((p) => p.items) ?? [];
  const parentRef = useRef<HTMLDivElement>(null);
  const virtual = useVirtualizer({ count: rows.length, getScrollElement: () => parentRef.current, estimateSize: () => 44, overscan: 12 });
  const items = virtual.getVirtualItems();

  const lastIndex = items[items.length - 1]?.index ?? -1;
  const { hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage } = query;
  useEffect(() => {
    // Not after a failed page: that would retry in a loop. The footer offers a manual retry instead.
    if (lastIndex >= rows.length - 20 && hasNextPage && !isFetchingNextPage && !isFetchNextPageError) fetchNextPage();
  }, [lastIndex, rows.length, hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage]);

  const template = columns.map((c) => c.width).join(" ");
  const header = (
    <div role="rowgroup" className="sticky top-0 z-10 border-b border-border bg-surface">
      <div role="row" className="grid min-w-[720px] px-4 text-xs font-medium text-muted" style={{ gridTemplateColumns: template }}>
        {columns.map((c) => (
          <div key={c.key} role="columnheader" className="truncate py-2 pr-3">
            {c.label}
          </div>
        ))}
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
          return (
            <div
              key={r.id}
              role="row"
              aria-rowindex={vi.index + 2}
              className={cx("absolute left-0 grid w-full items-center border-b border-border px-4 text-sm hover:bg-surface", target && "cursor-pointer")}
              // The whole row opens the record, not just the name. Links, buttons and
              // text selections inside the row keep their own behaviour.
              onClick={(e) => {
                if (!target || (e.target as HTMLElement).closest("a, button, input, select, textarea, label")) return;
                if (window.getSelection()?.toString()) return;
                if (e.metaKey || e.ctrlKey) window.open(`/w/${wid}/${target.type}/${target.id}`, "_blank");
                else navigate({ to: "/w/$wid/$type/$id", params: { wid, ...target } });
              }}
              style={{ gridTemplateColumns: template, height: vi.size, transform: `translateY(${vi.start}px)` }}
            >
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
