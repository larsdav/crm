import { useInfiniteQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useVirtualizer } from "@tanstack/react-virtual";
import { type ReactNode, useEffect, useRef } from "react";
import { api, type Page, type Rec } from "../lib/api";
import { EmptyState, Skeleton, Spinner } from "./ui";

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

  useEffect(() => {
    const last = items[items.length - 1];
    if (last && last.index >= rows.length - 20 && query.hasNextPage && !query.isFetchingNextPage) query.fetchNextPage();
  }, [items, rows.length, query]);

  if (query.isLoading) {
    return (
      <div className="space-y-2 p-4">
        {Array.from({ length: 8 }, (_, i) => (
          <Skeleton key={i} className="h-9" />
        ))}
      </div>
    );
  }
  if (query.error) return <p className="p-4 text-sm text-danger">{query.error.message}</p>;
  if (!rows.length) return <div className="p-4">{empty}</div>;

  const template = columns.map((c) => c.width).join(" ");
  return (
    <div ref={parentRef} role="table" aria-rowcount={rows.length + 1} className="h-full overflow-auto">
      <div role="rowgroup" className="sticky top-0 z-10 border-b border-border bg-surface">
        <div role="row" className="grid min-w-[720px] px-4 text-xs font-medium text-muted" style={{ gridTemplateColumns: template }}>
          {columns.map((c) => (
            <div key={c.key} role="columnheader" className="truncate py-2 pr-3">
              {c.label}
            </div>
          ))}
        </div>
      </div>
      <div role="rowgroup" className="relative min-w-[720px]" style={{ height: virtual.getTotalSize() }}>
        {items.map((vi) => {
          const r = rows[vi.index];
          const target = linkTo?.(r);
          return (
            <div
              key={r.id}
              role="row"
              aria-rowindex={vi.index + 2}
              className="absolute left-0 grid w-full items-center border-b border-border px-4 text-sm hover:bg-surface"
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
    </div>
  );
}

export { EmptyState };
