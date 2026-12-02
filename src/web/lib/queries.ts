/**
 * Query definitions shared by components and route loaders. A loader that warms a query
 * (on hover, via the router's "intent" preloading) must use exactly the key and fetcher
 * the page uses, or the page would fetch again; keeping both here keeps them in step.
 */
import { infiniteQueryOptions, type QueryClient, queryOptions } from "@tanstack/react-query";
import { api, type FieldDef, type Me, type Member, type ObjectDef, type Page, type Pipeline, type Rec } from "./api";

export const meQuery = () => queryOptions({ queryKey: ["me"], queryFn: () => api<Me>("/me"), staleTime: 60_000, retry: false });

export const pipelinesQuery = (wid: string) =>
  queryOptions({
    queryKey: ["w", wid, "pipelines"],
    queryFn: () => api<{ items: Pipeline[] }>(`/w/${wid}/pipelines`).then((r) => r.items),
    staleTime: 5 * 60_000,
  });

export const fieldsQuery = (wid: string) =>
  queryOptions({
    queryKey: ["w", wid, "fields"],
    queryFn: () => api<{ items: FieldDef[] }>(`/w/${wid}/fields`).then((r) => r.items),
    staleTime: 5 * 60_000,
  });

export const objectsQuery = (wid: string) =>
  queryOptions({
    queryKey: ["w", wid, "objects"],
    queryFn: () => api<{ items: ObjectDef[] }>(`/w/${wid}/objects`).then((r) => r.items),
    staleTime: 5 * 60_000,
  });

export const membersQuery = (wid: string) =>
  queryOptions({
    queryKey: ["w", wid, "members"],
    queryFn: () =>
      api<{ members: Member[]; invites: { id: string; email: string; role: string; expires_at: number }[] }>(`/w/${wid}/members`),
    staleTime: 5 * 60_000,
  });

/** Query string for a list request: empty values dropped, in the order given. */
export const listParams = (params: Record<string, string | undefined>) =>
  new URLSearchParams(Object.entries(params).filter(([, v]) => v) as [string, string][]).toString();

/** A cursor-paginated record list (People, Companies, Deals table, a custom object's list). */
export const listQuery = (wid: string, type: string, params: Record<string, string | undefined>) => {
  const qs = listParams(params);
  return infiniteQueryOptions({
    queryKey: ["w", wid, type, "list", qs],
    queryFn: ({ pageParam, signal }) =>
      api<Page<Rec>>(`/w/${wid}/${type}?limit=100&${qs}${pageParam ? `&cursor=${encodeURIComponent(pageParam)}` : ""}`, { signal }),
    initialPageParam: "",
    getNextPageParam: (last: Page<Rec>) => last.next_cursor ?? undefined,
  });
};

/** The board shows at most this many deals (most recently updated first). */
export const BOARD_LIMIT = 200;
export const boardQuery = (wid: string, pipelineId: string, q: string, ownerId = "", tagId = "", staleDays?: number) => {
  const qs = new URLSearchParams({ pipeline_id: pipelineId, limit: String(BOARD_LIMIT), sort: "updated_desc" });
  if (q) qs.set("q", q);
  if (ownerId) qs.set("owner_id", ownerId);
  if (tagId) qs.set("tag_id", tagId);
  if (staleDays) qs.set("stale_days", String(staleDays));
  return queryOptions({
    queryKey: ["w", wid, "deals", "board", pipelineId, q, ownerId, tagId, staleDays ?? 0],
    queryFn: ({ signal }) => api<Page<Rec>>(`/w/${wid}/deals?${qs.toString()}`, { signal }),
  });
};

/** The Tasks page's list for one status and assignee ("" = everyone). */
export const tasksQuery = (wid: string, status: "open" | "done", owner: string) => {
  const params = new URLSearchParams({ status, sort: status === "open" ? "due_asc" : "updated_desc", limit: "100" });
  if (owner) params.set("owner_id", owner);
  return infiniteQueryOptions({
    queryKey: ["w", wid, "tasks", "list", params.toString()],
    queryFn: ({ pageParam, signal }) => api<Page<Rec>>(`/w/${wid}/tasks?${params}${pageParam ? `&cursor=${encodeURIComponent(pageParam)}` : ""}`, { signal }),
    initialPageParam: "",
    getNextPageParam: (l: Page<Rec>) => l.next_cursor ?? undefined,
  });
};

export type FullRecord = Rec & {
  related: { people?: Rec[]; deals?: Rec[]; tasks?: Rec[]; records?: Rec[]; quotes?: Rec[]; contacts?: Rec[]; attachments?: Rec[] };
};
export const RECORD_TYPES = ["people", "companies", "deals", "records"] as const;
export const recordQuery = (wid: string, type: string, id: string) =>
  queryOptions({ queryKey: ["w", wid, type, id], queryFn: () => api<FullRecord>(`/w/${wid}/${type}/${id}`) });

export interface TodayData {
  overdue: Rec[];
  due_today: Rec[];
  closing_soon: Rec[];
  gone_quiet: Rec[];
}
/** "Today" and "overdue" are worked out on the user's local day, not UTC's. */
export const todayQuery = (wid: string, tzOffset = new Date().getTimezoneOffset()) =>
  queryOptions({
    queryKey: ["w", wid, "today", tzOffset],
    queryFn: ({ signal }) => api<TodayData>(`/w/${wid}/today?tz_offset=${tzOffset}`, { signal }),
  });

/**
 * Start loading data for a route without making navigation wait for it: loaders call this
 * and return straight away. Failures are left in the query cache for the page to show.
 */
export function warm(work: () => Promise<unknown>) {
  try {
    void work().catch(() => undefined);
  } catch {
    // Warming is best effort.
  }
}

/** The signed-in user's id, if their profile is already cached (it is inside a workspace). */
export const cachedUserId = (qc: QueryClient) => qc.getQueryData<Me>(["me"])?.user.id;
