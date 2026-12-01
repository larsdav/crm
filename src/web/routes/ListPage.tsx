import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ListFilter } from "../../shared/extras";
import { BulkBar, FilterBar, type FilterFieldOption, type SavedView, SavedViewsBar } from "../components/ListControls";
import { type Column, RecordTable } from "../components/RecordTable";
import { useWorkspace } from "../components/Shell";
import { Button, EmptyState, Input, Select } from "../components/ui";
import type { Rec } from "../lib/api";
import { downloadCsv } from "../lib/exportCsv";
import { personName, relative } from "../lib/format";
import { useFields } from "../lib/hooks";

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
        className="max-w-xs"
        value={q}
        onChange={(e) => setQ(e.target.value)}
      />
      <div className="ml-auto flex flex-wrap items-center gap-2">{children}</div>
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
  const [mine, setMine] = useState(false);
  const [filters, setFilters] = useState<ListFilter[]>([]);
  const [activeView, setActiveView] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const rowsRef = useRef<Rec[]>([]);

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
    setMine(v.config.owner_id === userId);
    setFilters(v.config.filters ?? []);
    setSelected(new Set());
  };
  const resetView = () => {
    setActiveView(null);
    setQ("");
    setSort("updated_desc");
    setMine(false);
    setFilters([]);
    setSelected(new Set());
  };

  const exportCsv = () => {
    const customDefs = (fields.data ?? []).filter((f) => f.object_type === "people");
    const headers = ["First name", "Last name", "Email", "Phone", "Title", "Company", ...customDefs.map((f) => f.label)];
    const data = rowsRef.current.map((r) => [
      r.first_name ?? "",
      r.last_name ?? "",
      r.email ?? "",
      r.phone ?? "",
      r.title ?? "",
      r.company_name ?? "",
      ...customDefs.map((f) => r.custom?.[f.key] ?? ""),
    ]);
    downloadCsv(`people-${new Date().toISOString().slice(0, 10)}.csv`, headers, data);
  };

  const columns: Column[] = [
    { key: "name", label: "Name", width: "minmax(180px,2fr)", render: (r) => personName(r) },
    { key: "email", label: "Email", width: "minmax(180px,2fr)", render: (r) => (r.email as string) ?? "—" },
    { key: "title", label: "Title", width: "minmax(120px,1fr)", render: (r) => (r.title as string) ?? "—" },
    { key: "company", label: "Company", width: "minmax(120px,1fr)", render: (r) => (r.company_name as string) ?? "—" },
    ...customColumns(fields.data, "people"),
    { key: "last", label: "Last activity", width: "130px", render: (r) => relative(r.last_activity_at as number) },
  ];
  return (
    <div className="flex h-full flex-col">
      <ListHeader title="People" q={q} setQ={setQ}>
        <label className="flex h-9 items-center gap-1.5 text-sm text-muted">
          <input type="checkbox" className="size-4 accent-[var(--color-accent)]" checked={mine} onChange={(e) => setMine(e.target.checked)} /> Mine
        </label>
        <Select aria-label="Sort" value={sort} onChange={(e) => setSort(e.target.value)} className="w-44">
          {SORTS.map((s) => (
            <option key={s.value} value={s.value}>
              {s.label}
            </option>
          ))}
        </Select>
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
        currentConfig={{ q: dq || undefined, sort: sort as "updated_desc", owner_id: mine ? userId : undefined, filters }}
        onSelect={applyView}
        onReset={resetView}
      />
      <FilterBar fields={filterFields} filters={filters} onChange={setFilters} />
      {canEdit && <BulkBar wid={wid} type="people" selected={selected} onClear={() => setSelected(new Set())} />}
      <div className="min-h-0 flex-1">
        <RecordTable
          wid={wid}
          type="people"
          params={{
            q: dq || undefined,
            sort,
            owner_id: mine ? userId : undefined,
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
            <EmptyState title={dq || filters.length ? "No matches" : "No people yet"} action={canEdit && !dq && !filters.length ? <Button onClick={() => openCreate("people")}>Add a person</Button> : undefined}>
              {!dq && !filters.length && "Add people manually, import a CSV in Settings, or forward an email to log contacts automatically."}
            </EmptyState>
          }
        />
      </div>
    </div>
  );
}

export function CompaniesPage() {
  const { wid, openCreate, canEdit } = useWorkspace();
  const fields = useFields(wid);
  const [q, dq, setQ] = useDebouncedState();
  const [sort, setSort] = useState("updated_desc");
  const [filters, setFilters] = useState<ListFilter[]>([]);
  const [activeView, setActiveView] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const rowsRef = useRef<Rec[]>([]);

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
    setFilters(v.config.filters ?? []);
    setSelected(new Set());
  };
  const resetView = () => {
    setActiveView(null);
    setQ("");
    setSort("updated_desc");
    setFilters([]);
    setSelected(new Set());
  };

  const exportCsv = () => {
    const customDefs = (fields.data ?? []).filter((f) => f.object_type === "companies");
    const headers = ["Name", "Domain", "Industry", "Size", "City", "State", "People", "Deals", ...customDefs.map((f) => f.label)];
    const data = rowsRef.current.map((r) => [
      r.name ?? "",
      r.domain ?? "",
      r.industry ?? "",
      r.size ?? "",
      r.city ?? "",
      r.state ?? "",
      r.people_count ?? 0,
      r.deals_count ?? 0,
      ...customDefs.map((f) => r.custom?.[f.key] ?? ""),
    ]);
    downloadCsv(`companies-${new Date().toISOString().slice(0, 10)}.csv`, headers, data);
  };

  const columns: Column[] = [
    { key: "name", label: "Name", width: "minmax(180px,2fr)", render: (r) => String(r.name) },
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
        <Select aria-label="Sort" value={sort} onChange={(e) => setSort(e.target.value)} className="w-44">
          {SORTS.map((s) => (
            <option key={s.value} value={s.value}>
              {s.label}
            </option>
          ))}
        </Select>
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
        currentConfig={{ q: dq || undefined, sort: sort as "updated_desc", filters }}
        onSelect={applyView}
        onReset={resetView}
      />
      <FilterBar fields={filterFields} filters={filters} onChange={setFilters} />
      {canEdit && <BulkBar wid={wid} type="companies" selected={selected} onClear={() => setSelected(new Set())} />}
      <div className="min-h-0 flex-1">
        <RecordTable
          wid={wid}
          type="companies"
          params={{
            q: dq || undefined,
            sort,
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
            <EmptyState title={dq || filters.length ? "No matches" : "No companies yet"} action={canEdit && !dq && !filters.length ? <Button onClick={() => openCreate("companies")}>Add a company</Button> : undefined}>
              {!dq && !filters.length && "Add companies manually, or import a CSV in Settings."}
            </EmptyState>
          }
        />
      </div>
    </div>
  );
}
