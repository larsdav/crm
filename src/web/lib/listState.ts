import { useNavigate, useSearch } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ListFilter, SavedViewConfig } from "../../shared/extras";

/**
 * List pages keep their search, sort, filters and saved view in the URL, so Back returns to the
 * same list, and a filtered list can be bookmarked or shared.
 */
export interface ListSearch {
  q?: string;
  sort?: string;
  /** "mine", "unassigned", or (deals) a member id. */
  owner?: string;
  quiet?: "1";
  tag?: string;
  /** JSON list of ListFilter. */
  filters?: string;
  /** Active saved view id. */
  sv?: string;
}

const str = (v: unknown, max = 500) => (typeof v === "string" && v.length > 0 && v.length <= max ? v : undefined);

/** For a route's validateSearch: unknown or malformed values are dropped. */
export function validateListSearch(s: Record<string, unknown>): ListSearch {
  let filters: string | undefined;
  // Search params are parsed as JSON by the router: a filter list arrives as an array.
  const raw = Array.isArray(s.filters) ? JSON.stringify(s.filters) : str(s.filters, 4000);
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length) filters = JSON.stringify(parsed.slice(0, 10));
    } catch {
      // ignore a broken link's filters
    }
  }
  return {
    q: str(s.q, 200),
    sort: str(s.sort, 40),
    owner: str(s.owner, 64),
    quiet: s.quiet === "1" || s.quiet === 1 ? "1" : undefined,
    tag: str(s.tag, 64),
    filters,
    sv: str(s.sv, 64),
  };
}

const clean = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== "")) as ListSearch;

export function useListState(opts: { userId: string; defaultSort?: string }) {
  const search = useSearch({ strict: false }) as ListSearch & Record<string, unknown>;
  const navigate = useNavigate();
  const defaultSort = opts.defaultSort ?? "updated_desc";

  const set = useCallback(
    (patch: Partial<ListSearch>, { keepView = false } = {}) =>
      navigate({
        to: ".",
        // Changing anything by hand means the list no longer matches the saved view it came from.
        search: (prev: Record<string, unknown>) => clean({ ...prev, ...(keepView ? {} : { sv: undefined }), ...patch }),
        replace: true,
      } as never),
    [navigate],
  );

  // The search box answers every keystroke; the URL (and the query) follow after a pause.
  const [q, setQLocal] = useState(search.q ?? "");
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const lastPushed = useRef(search.q ?? "");
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    // Back/forward or a saved view changed the URL: show it in the box.
    if ((search.q ?? "") !== lastPushed.current) {
      lastPushed.current = search.q ?? "";
      setQLocal(search.q ?? "");
    }
  }, [search.q]);
  const setQ = useCallback(
    (v: string) => {
      setQLocal(v);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => {
        lastPushed.current = v.trim();
        set({ q: v.trim() || undefined });
      }, 250);
    },
    [set],
  );

  const filters = useMemo<ListFilter[]>(() => {
    try {
      return search.filters ? (JSON.parse(search.filters) as ListFilter[]) : [];
    } catch {
      return [];
    }
  }, [search.filters]);

  const owner = search.owner ?? "";
  /** What the API's owner_id means for this owner choice. */
  const ownerParam = owner === "mine" ? opts.userId : owner || undefined;
  const sort = search.sort ?? defaultSort;
  const tag = search.tag;
  const quiet = search.quiet === "1";
  const dq = search.q ?? "";

  /** Saved views store "me" rather than a user id, so a shared "Mine" view means "mine" for whoever opens it. */
  const config: SavedViewConfig = {
    q: dq || undefined,
    sort: sort as SavedViewConfig["sort"],
    owner_id: owner === "mine" ? "me" : owner || undefined,
    tag_id: tag,
    stale_days: quiet ? 14 : undefined,
    filters,
  };

  const applyView = (v: { id: string; config: SavedViewConfig }) => {
    const c = v.config;
    const ownerChoice = c.owner_id === "me" || c.owner_id === opts.userId ? "mine" : c.owner_id || undefined;
    lastPushed.current = c.q ?? "";
    setQLocal(c.q ?? "");
    set(
      {
        sv: v.id,
        q: c.q || undefined,
        sort: c.sort && c.sort !== defaultSort ? c.sort : undefined,
        owner: ownerChoice,
        tag: c.tag_id || undefined,
        quiet: c.stale_days ? "1" : undefined,
        filters: c.filters?.length ? JSON.stringify(c.filters) : undefined,
      },
      { keepView: true },
    );
  };
  const reset = () => {
    lastPushed.current = "";
    setQLocal("");
    set({ sv: undefined, q: undefined, sort: undefined, owner: undefined, tag: undefined, quiet: undefined, filters: undefined });
  };

  const apiParams = {
    q: dq || undefined,
    sort,
    owner_id: ownerParam,
    stale_days: quiet ? "14" : undefined,
    tag_id: tag,
    filters: filters.length ? JSON.stringify(filters) : undefined,
  };

  return {
    q,
    setQ,
    dq,
    sort,
    setSort: (v: string) => set({ sort: v === defaultSort ? undefined : v }),
    owner,
    setOwner: (v: string) => set({ owner: v || undefined }),
    quiet,
    setQuiet: (v: boolean) => set({ quiet: v ? "1" : undefined }),
    tag,
    setTag: (v: string | undefined) => set({ tag: v || undefined }),
    filters,
    setFilters: (f: ListFilter[]) => set({ filters: f.length ? JSON.stringify(f) : undefined }),
    activeView: search.sv ?? null,
    applyView,
    reset,
    config,
    apiParams,
    /** Anything narrowing the list (for "No matches" vs "No people yet"). */
    narrowed: Boolean(dq || owner || quiet || tag || filters.length),
  };
}

/**
 * Which columns a list shows, remembered per workspace and list on this device. `fixed` columns
 * (the name) are always shown; others start from `defaults` until the person picks their own.
 */
export function useColumnChoice<C extends { key: string }>(wid: string, list: string, all: C[], defaults: string[], fixed: string[]) {
  const storageKey = `columns:${wid}:${list}`;
  const [chosen, setChosen] = useState<string[] | null>(() => {
    try {
      const raw = localStorage.getItem(storageKey);
      return raw ? (JSON.parse(raw) as string[]) : null;
    } catch {
      return null;
    }
  });
  const shown = new Set([...fixed, ...(chosen ?? defaults)]);
  const columns = all.filter((c) => shown.has(c.key));
  const toggle = (key: string) => {
    if (fixed.includes(key)) return;
    const next = shown.has(key) ? [...shown].filter((k) => k !== key) : [...shown, key];
    const ordered = all.map((c) => c.key).filter((k) => next.includes(k) && !fixed.includes(k));
    setChosen(ordered);
    try {
      localStorage.setItem(storageKey, JSON.stringify(ordered));
    } catch {
      // Storage blocked: the choice lasts for this visit.
    }
  };
  const resetColumns = () => {
    setChosen(null);
    try {
      localStorage.removeItem(storageKey);
    } catch {
      // ignore
    }
  };
  return { columns, shown, toggle, resetColumns, customised: chosen !== null };
}
