import { Link } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ListFilter } from "../../shared/extras";
import { BulkBar, FilterBar, type FilterFieldOption, type SavedView, SavedViewsBar } from "../components/ListControls";
import { type Column, RecordTable } from "../components/RecordTable";
import { useWorkspace } from "../components/Shell";
import { TagBadge, TagFilterBar } from "../components/TagBadge";
import { Button, cx, EmptyState, Input, Select } from "../components/ui";
import type { Rec } from "../lib/api";
import { personName, relative } from "../lib/format";
import { useFields } from "../lib/hooks";

function buildExportUrl(wid: string, type: string, params: Record<string, string | undefined>): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v) qs.set(k, v);
  }
  const s = qs.toString();
  return `/api/w/${wid}/export/${type}.csv${s ? `?${s}` : ""}`;
}

export function useDebouncedState(initial = "", ms = 200): [string, string, (v: string) => void] {
  const [value, setValue] = useState(initial);
  const [debounced, setDebounced] = useState(initial);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  return [
    value,
    debounced,
    (v) => {
      setValue(v);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setDebounced(v.trim()), ms);
    },
  ];
}

export function ListHeader({
  title,
  q,
  setQ,
  children,
}: {
  title: string;
  q: string;
  setQ: (v: string) => void;
  children?: React.ReactNode;
}) {
  return (
    <header className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-3">
      <h1 className="mr-2 text-lg font-semibold">{title}</h1>
      <Input
        type="search"
        aria-label={`Search ${title.toLowerCase()}`}
        placeholder="Filter…"
        autoComplete="off"
        className="w-full sm:max-w-xs"
        value={q}
        onChange={(e) => setQ(e.target.value)}
      />
      <div className="flex flex-wrap items-center gap-2 sm:ml-auto">{children}</div>
    </header>
  );
}

function customColumns(fields: ReturnType<typeof useFields>["data"], type: string): Column[] {
  return (fields ?? [])
    .filter((f) => f.object_type === type)
    .slice(0, 3)
    .map((f) => ({
      key: `custom.${f.key}`,
      label: f.label,
      width: "minmax(100px,1fr)",
      render: (r: Rec) => {
        const v = r.custom?.[f.key];
        return v === undefined ? "—" : typeof v === "boolean" ? (v ? "Yes" : "No") : String(v);
      },
    }));
}

function customFilterFields(fields: ReturnType<typeof useFields>["data"], type: string): FilterFieldOption[] {
  return (fields ?? [])
    .filter((f) => f.object_type === type)
    .map((f) => ({
      key: `custom.${f.key}`,
      label: f.label,
      kind: f.type === "number" ? "num" : f.type === "date" ? "date" : "text",
    }));
}

const SORTS = [
  { value: "updated_desc", label: "Recently updated" },
  { value: "created_desc", label: "Recently created" },
  { value: "name_asc", label: "Name A–Z" },
];

const PEOPLE_FILTER_FIELDS: FilterFieldOption[] = [
  { key: "first_name", label: "First name" },
  { key: "last_name", label: "Last name" },
  { key: "email", label: "Email" },
  { key: "title", label: "Title" },
  { key: "phone", label: "Phone" },
  { key: "company_name", label: "Company" },
];

const COMPANY_FILTER_FIELDS: FilterFieldOption[] = [
  { key: "name", label: "Name" },
  { key: "domain", label: "Domain" },
  { key: "industry", label: "Industry" },
  { key: "size", label: "Size" },
  { key: "city", label: "City" },
  { key: "state", label: "State" },
];

export function PeoplePage() {
  const { wid, openCreate, canEdit, userId } = useWorkspace();
  const fields = useFields(wid);
  const [q, dq, setQ] = useDebouncedState();
  const [sort, setSort] = useState("updated_desc");
  const [ownerFilter, setOwnerFilter] = useState<"" | "mine" | "unassigned">("");
  const [staleOnly, setStaleOnly] = useState(false);
  const [tagId, setTagId] = useState<string | undefined>(undefined);
  const [filters, setFilters] = useState<ListFilter[]>([]);
  const [activeView, setActiveView] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const rowsRef = useRef<Rec[]>([]);

  const ownerParam = ownerFilter === "mine" ? userId : ownerFilter === "unassigned" ? "unassigned" : undefined;
  const filterFields = useMemo(() => [...PEOPLE_FILTER_FIELDS, ...customFilterFields(fields.data, "people")], [fields.data]);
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

  const applyView = (v: SavedView) => {
    setActiveView(v.id);
    setQ(v.config.q ?? "");
    setSort(v.config.sort ?? "updated_desc");
    setOwnerFilter(v.config.owner_id === userId ? "mine" : v.config.owner_id === "unassigned" ? "unassigned" : "");
    setFilters(v.config.filters ?? []);
    setSelected(new Set());
  };
  const resetView = () => {
    setActiveView(null);
    setQ("");
    setSort("updated_desc");
    setOwnerFilter("");
    setStaleOnly(false);
    setTagId(undefined);
    setFilters([]);
    setSelected(new Set());
  };

  const exportCsv = () => {
    window.location.assign(
      buildExportUrl(wid, "people", {
        q: dq || undefined,
        sort,
        owner_id: ownerParam,
        stale_days: staleOnly ? "14" : undefined,
        tag_id: tagId,
        filters: filters.length ? JSON.stringify(filters) : undefined,
      }),
    );
  };

  const columns: Column[] = [
    {
      key: "name",
      label: "Name",
      width: "minmax(180px,2fr)",
      render: (r) => (
        <span className="flex flex-wrap items-center gap-1.5">
          <span>{personName(r)}</span>
          {r.tags?.slice(0, 2).map((t) => <TagBadge key={t.id} tag={t} />)}
        </span>
      ),
    },
    { key: "email", label: "Email", width: "minmax(180px,2fr)", render: (r) => (r.email as string) ?? "—" },
    { key: "title", label: "Title", width: "minmax(120px,1fr)", render: (r) => (r.title as string) ?? "—" },
    { key: "company", label: "Company", width: "minmax(120px,1fr)", render: (r) => (r.company_name as string) ?? "—" },
    ...customColumns(fields.data, "people"),
    { key: "last", label: "Last activity", width: "130px", render: (r) => relative(r.last_activity_at as number) },
  ];
  return (
    <div className="flex h-full flex-col">
      <ListHeader title="People" q={q} setQ={setQ}>
        <Select aria-label="Owner filter" value={ownerFilter} onChange={(e) => setOwnerFilter(e.target.value as "" | "mine" | "unassigned")} className="w-32">
          <option value="">All owners</option>
          <option value="mine">Mine</option>
          <option value="unassigned">Unassigned</option>
        </Select>
        <button
          type="button"
          aria-pressed={staleOnly}
          onClick={() => setStaleOnly((s) => !s)}
          className={cx(
            "h-9 rounded-md border px-2.5 text-xs font-medium transition-colors",
            staleOnly ? "border-accent bg-accent-soft text-accent" : "border-border bg-bg text-muted hover:text-fg",
          )}
        >
          Quiet 14d+
        </button>
        <Select aria-label="Sort" value={sort} onChange={(e) => setSort(e.target.value)} className="w-44">
          {SORTS.map((s) => (
            <option key={s.value} value={s.value}>
              {s.label}
            </option>
          ))}
        </Select>
        {canEdit && (
          <Link
            to="/w/$wid/settings"
            params={{ wid }}
            search={{ section: "data" }}
            className="inline-flex h-9 items-center rounded-md border border-border bg-bg px-3 text-sm font-medium text-fg hover:bg-surface-2"
          >
            Duplicates
          </Link>
        )}
        <Button onClick={exportCsv}>Export CSV</Button>
        {canEdit && (
          <Button variant="primary" onClick={() => openCreate("people")}>
            New person
          </Button>
        )}
      </ListHeader>
      <SavedViewsBar
        wid={wid}
        type="people"
        activeId={activeView}
        currentConfig={{ q: dq || undefined, sort: sort as "updated_desc", owner_id: ownerParam, filters }}
        onSelect={applyView}
        onReset={resetView}
      />
      <FilterBar fields={filterFields} filters={filters} onChange={setFilters} extra={<TagFilterBar inline wid={wid} activeTagId={tagId} onChange={setTagId} />} />
      {canEdit && <BulkBar wid={wid} type="people" selected={selected} onClear={() => setSelected(new Set())} />}
      <div className="min-h-0 flex-1">
        <RecordTable
          wid={wid}
          type="people"
          // Bulk actions only ever apply to rows the person can see.
          onQueryChange={() => setSelected(new Set())}
          params={{
            q: dq || undefined,
            sort,
            owner_id: ownerParam,
            stale_days: staleOnly ? "14" : undefined,
            tag_id: tagId,
            filters: filters.length ? JSON.stringify(filters) : undefined,
          }}
          columns={columns}
          selectable={canEdit}
          selected={selected}
          onToggle={toggleRow}
          onToggleAll={toggleAll}
          onRows={onRows}
          linkTo={(r) => ({ type: "people", id: r.id })}
          empty={
            <EmptyState title={dq || ownerFilter || staleOnly || filters.length ? "No matches" : "No people yet"} action={canEdit && !dq && !ownerFilter && !staleOnly && !filters.length ? <Button onClick={() => openCreate("people")}>Add a person</Button> : undefined}>
              {!dq && !ownerFilter && !staleOnly && !filters.length && "Add people manually, import a CSV in Settings, or forward an email to log contacts automatically."}
            </EmptyState>
          }
        />
      </div>
    </div>
  );
}

export function CompaniesPage() {
  const { wid, openCreate, canEdit, userId } = useWorkspace();
  const fields = useFields(wid);
  const [q, dq, setQ] = useDebouncedState();
  const [sort, setSort] = useState("updated_desc");
  const [ownerFilter, setOwnerFilter] = useState<"" | "mine" | "unassigned">("");
  const [staleOnly, setStaleOnly] = useState(false);
  const [tagId, setTagId] = useState<string | undefined>(undefined);
  const [filters, setFilters] = useState<ListFilter[]>([]);
  const [activeView, setActiveView] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const rowsRef = useRef<Rec[]>([]);

  const ownerParam = ownerFilter === "mine" ? userId : ownerFilter === "unassigned" ? "unassigned" : undefined;
  const filterFields = useMemo(() => [...COMPANY_FILTER_FIELDS, ...customFilterFields(fields.data, "companies")], [fields.data]);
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

  const applyView = (v: SavedView) => {
    setActiveView(v.id);
    setQ(v.config.q ?? "");
    setSort(v.config.sort ?? "updated_desc");
    setOwnerFilter(v.config.owner_id === userId ? "mine" : v.config.owner_id === "unassigned" ? "unassigned" : "");
    setFilters(v.config.filters ?? []);
    setSelected(new Set());
  };
  const resetView = () => {
    setActiveView(null);
    setQ("");
    setSort("updated_desc");
    setOwnerFilter("");
    setStaleOnly(false);
    setTagId(undefined);
    setFilters([]);
    setSelected(new Set());
  };

  const exportCsv = () => {
    window.location.assign(
      buildExportUrl(wid, "companies", {
        q: dq || undefined,
        sort,
        owner_id: ownerParam,
        stale_days: staleOnly ? "14" : undefined,
        tag_id: tagId,
        filters: filters.length ? JSON.stringify(filters) : undefined,
      }),
    );
  };

  const columns: Column[] = [
    {
      key: "name",
      label: "Name",
      width: "minmax(180px,2fr)",
      render: (r) => (
        <span className="flex flex-wrap items-center gap-1.5">
          <span>{String(r.name)}</span>
          {r.tags?.slice(0, 2).map((t) => <TagBadge key={t.id} tag={t} />)}
        </span>
      ),
    },
    { key: "domain", label: "Domain", width: "minmax(140px,1fr)", render: (r) => (r.domain as string) ?? "—" },
    { key: "industry", label: "Industry", width: "minmax(120px,1fr)", render: (r) => (r.industry as string) ?? "—" },
    { key: "people", label: "People", width: "80px", render: (r) => String(r.people_count ?? 0) },
    { key: "deals", label: "Deals", width: "80px", render: (r) => String(r.deals_count ?? 0) },
    ...customColumns(fields.data, "companies"),
    { key: "last", label: "Last activity", width: "130px", render: (r) => relative(r.last_activity_at as number) },
  ];
  return (
    <div className="flex h-full flex-col">
      <ListHeader title="Companies" q={q} setQ={setQ}>
        <Select aria-label="Owner filter" value={ownerFilter} onChange={(e) => setOwnerFilter(e.target.value as "" | "mine" | "unassigned")} className="w-32">
          <option value="">All owners</option>
          <option value="mine">Mine</option>
          <option value="unassigned">Unassigned</option>
        </Select>
        <button
          type="button"
          aria-pressed={staleOnly}
          onClick={() => setStaleOnly((s) => !s)}
          className={cx(
            "h-9 rounded-md border px-2.5 text-xs font-medium transition-colors",
            staleOnly ? "border-accent bg-accent-soft text-accent" : "border-border bg-bg text-muted hover:text-fg",
          )}
        >
          Quiet 14d+
        </button>
        <Select aria-label="Sort" value={sort} onChange={(e) => setSort(e.target.value)} className="w-44">
          {SORTS.map((s) => (
            <option key={s.value} value={s.value}>
              {s.label}
            </option>
          ))}
        </Select>
        {canEdit && (
          <Link
            to="/w/$wid/settings"
            params={{ wid }}
            search={{ section: "data" }}
            className="inline-flex h-9 items-center rounded-md border border-border bg-bg px-3 text-sm font-medium text-fg hover:bg-surface-2"
          >
            Duplicates
          </Link>
        )}
        <Button onClick={exportCsv}>Export CSV</Button>
        {canEdit && (
          <Button variant="primary" onClick={() => openCreate("companies")}>
            New company
          </Button>
        )}
      </ListHeader>
      <SavedViewsBar
        wid={wid}
        type="companies"
        activeId={activeView}
        currentConfig={{ q: dq || undefined, sort: sort as "updated_desc", owner_id: ownerParam, filters }}
        onSelect={applyView}
        onReset={resetView}
      />
      <FilterBar fields={filterFields} filters={filters} onChange={setFilters} extra={<TagFilterBar inline wid={wid} activeTagId={tagId} onChange={setTagId} />} />
      {canEdit && <BulkBar wid={wid} type="companies" selected={selected} onClear={() => setSelected(new Set())} />}
      <div className="min-h-0 flex-1">
        <RecordTable
          wid={wid}
          type="companies"
          // Bulk actions only ever apply to rows the person can see.
          onQueryChange={() => setSelected(new Set())}
          params={{
            q: dq || undefined,
            sort,
            owner_id: ownerParam,
            stale_days: staleOnly ? "14" : undefined,
            tag_id: tagId,
            filters: filters.length ? JSON.stringify(filters) : undefined,
          }}
          columns={columns}
          selectable={canEdit}
          selected={selected}
          onToggle={toggleRow}
          onToggleAll={toggleAll}
          onRows={onRows}
          linkTo={(r) => ({ type: "companies", id: r.id })}
          empty={
            <EmptyState title={dq || ownerFilter || staleOnly || filters.length ? "No matches" : "No companies yet"} action={canEdit && !dq && !ownerFilter && !staleOnly && !filters.length ? <Button onClick={() => openCreate("companies")}>Add a company</Button> : undefined}>
              {!dq && !ownerFilter && !staleOnly && !filters.length && "Add companies manually, or import a CSV in Settings."}
            </EmptyState>
          }
        />
      </div>
    </div>
  );
}
