import { Link } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BulkBar, ColumnPicker, FilterBar, type FilterFieldOption, SavedViewsBar } from "../components/ListControls";
import { type Column, RecordTable } from "../components/RecordTable";
import { useWorkspace } from "../components/Shell";
import { TagBadge, TagFilterBar } from "../components/TagBadge";
import { Button, cx, EmptyState, Input, Select } from "../components/ui";
import type { Rec } from "../lib/api";
import { personName, relative } from "../lib/format";
import { useCan, useFields } from "../lib/hooks";
import { useColumnChoice, useListState } from "../lib/listState";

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

/** Every custom field can be a column (the column picker chooses which are shown). */
function customColumns(fields: ReturnType<typeof useFields>["data"], type: string): Column[] {
  return (fields ?? [])
    .filter((f) => f.object_type === type)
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
  { value: "name_desc", label: "Name Z–A" },
  { value: "activity_desc", label: "Latest activity" },
  { value: "activity_asc", label: "Quietest first" },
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

type ListType = "people" | "companies";

const LIST_CONFIG: Record<
  ListType,
  { title: string; one: string; filterFields: FilterFieldOption[]; columns: Column[]; defaults: string[]; emptyHint: string }
> = {
  people: {
    title: "People",
    one: "person",
    filterFields: PEOPLE_FILTER_FIELDS,
    columns: [
      {
        key: "name",
        label: "Name",
        width: "minmax(180px,2fr)",
        sort: ["name_asc", "name_desc"],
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
      { key: "phone", label: "Phone", width: "minmax(120px,1fr)", render: (r) => (r.phone as string) ?? "—" },
      { key: "created", label: "Added", width: "110px", sort: ["created_desc", "created_desc"], render: (r) => relative(r.created_at as number) },
      { key: "last", label: "Last activity", width: "130px", sort: ["activity_desc", "activity_asc"], render: (r) => relative(r.last_activity_at as number) },
    ],
    defaults: ["email", "title", "company", "last"],
    emptyHint: "Add people manually, import a CSV in Settings, or forward an email to log contacts automatically.",
  },
  companies: {
    title: "Companies",
    one: "company",
    filterFields: COMPANY_FILTER_FIELDS,
    columns: [
      {
        key: "name",
        label: "Name",
        width: "minmax(180px,2fr)",
        sort: ["name_asc", "name_desc"],
        render: (r) => (
          <span className="flex flex-wrap items-center gap-1.5">
            <span>{String(r.name)}</span>
            {r.tags?.slice(0, 2).map((t) => <TagBadge key={t.id} tag={t} />)}
          </span>
        ),
      },
      { key: "domain", label: "Domain", width: "minmax(140px,1fr)", render: (r) => (r.domain as string) ?? "—" },
      { key: "industry", label: "Industry", width: "minmax(120px,1fr)", render: (r) => (r.industry as string) ?? "—" },
      { key: "city", label: "City", width: "minmax(110px,1fr)", render: (r) => [r.city, r.state].filter(Boolean).join(", ") || "—" },
      { key: "people", label: "People", width: "80px", render: (r) => String(r.people_count ?? 0) },
      { key: "deals", label: "Deals", width: "80px", render: (r) => String(r.deals_count ?? 0) },
      { key: "created", label: "Added", width: "110px", sort: ["created_desc", "created_desc"], render: (r) => relative(r.created_at as number) },
      { key: "last", label: "Last activity", width: "130px", sort: ["activity_desc", "activity_asc"], render: (r) => relative(r.last_activity_at as number) },
    ],
    defaults: ["domain", "industry", "people", "deals", "last"],
    emptyHint: "Add companies manually, or import a CSV in Settings.",
  },
};

export function PeoplePage() {
  return <RecordList type="people" />;
}
export function CompaniesPage() {
  return <RecordList type="companies" />;
}

/** People and Companies lists: search, filters, saved views, columns and sort all live in the URL or on this device. */
function RecordList({ type }: { type: ListType }) {
  const cfg = LIST_CONFIG[type];
  const { wid, openCreate, canEdit, userId, role } = useWorkspace();
  const canExport = useCan(wid, role, "export");
  const canBulk = useCan(wid, role, "bulk_edit") && canEdit;
  const fields = useFields(wid);
  const list = useListState({ userId });
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const rowsRef = useRef<Rec[]>([]);

  const filterFields = useMemo(() => [...cfg.filterFields, ...customFilterFields(fields.data, type)], [cfg.filterFields, fields.data, type]);
  const allColumns = useMemo(() => {
    const custom = customColumns(fields.data, type);
    const last = cfg.columns[cfg.columns.length - 1];
    return [...cfg.columns.slice(0, -1), ...custom, last];
  }, [cfg.columns, fields.data, type]);
  const defaultCols = useMemo(() => [...cfg.defaults, ...customColumns(fields.data, type).slice(0, 3).map((c) => c.key)], [cfg.defaults, fields.data, type]);
  const cols = useColumnChoice(wid, type, allColumns, defaultCols, ["name"]);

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

  return (
    <div className="flex h-full flex-col">
      <ListHeader title={cfg.title} q={list.q} setQ={list.setQ}>
        <Select aria-label="Owner filter" value={list.owner} onChange={(e) => list.setOwner(e.target.value)} className="w-32">
          <option value="">All owners</option>
          <option value="mine">Mine</option>
          <option value="unassigned">Unassigned</option>
        </Select>
        <button
          type="button"
          aria-pressed={list.quiet}
          onClick={() => list.setQuiet(!list.quiet)}
          className={cx(
            "h-9 rounded-md border px-2.5 text-xs font-medium transition-colors",
            list.quiet ? "border-accent bg-accent-soft text-accent" : "border-border bg-bg text-muted hover:text-fg",
          )}
        >
          Quiet 14d+
        </button>
        <Select aria-label="Sort" value={list.sort} onChange={(e) => list.setSort(e.target.value)} className="w-44">
          {SORTS.map((s) => (
            <option key={s.value} value={s.value}>
              {s.label}
            </option>
          ))}
        </Select>
        <ColumnPicker all={allColumns} shown={cols.shown} fixed={["name"]} onToggle={cols.toggle} onReset={cols.resetColumns} customised={cols.customised} />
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
        {canExport && <Button onClick={() => window.location.assign(buildExportUrl(wid, type, list.apiParams))}>Export CSV</Button>}
        {canEdit && (
          <Button variant="primary" onClick={() => openCreate(type)}>
            New {cfg.one}
          </Button>
        )}
      </ListHeader>
      <SavedViewsBar wid={wid} type={type} activeId={list.activeView} currentConfig={list.config} onSelect={list.applyView} onReset={list.reset} />
      <FilterBar
        fields={filterFields}
        filters={list.filters}
        onChange={list.setFilters}
        extra={<TagFilterBar inline wid={wid} activeTagId={list.tag} onChange={list.setTag} />}
      />
      {canBulk && <BulkBar wid={wid} type={type} selected={selected} onClear={() => setSelected(new Set())} />}
      <div className="min-h-0 flex-1">
        <RecordTable
          wid={wid}
          type={type}
          // Bulk actions only ever apply to rows the person can see.
          onQueryChange={() => setSelected(new Set())}
          params={list.apiParams}
          columns={cols.columns}
          sort={list.sort}
          onSort={list.setSort}
          selectable={canBulk}
          selected={selected}
          onToggle={toggleRow}
          onToggleAll={toggleAll}
          onRows={onRows}
          linkTo={(r) => ({ type, id: r.id })}
          empty={
            <EmptyState
              title={list.narrowed ? "No matches" : `No ${cfg.title.toLowerCase()} yet`}
              action={canEdit && !list.narrowed ? <Button onClick={() => openCreate(type)}>Add a {cfg.one}</Button> : undefined}
            >
              {list.narrowed ? <Button variant="ghost" onClick={list.reset}>Clear search and filters</Button> : cfg.emptyHint}
            </EmptyState>
          }
        />
      </div>
    </div>
  );
}
