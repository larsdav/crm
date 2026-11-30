import { useEffect, useRef, useState } from "react";
import { type Column, RecordTable } from "../components/RecordTable";
import { useWorkspace } from "../components/Shell";
import { Button, EmptyState, Input, Select } from "../components/ui";
import type { Rec } from "../lib/api";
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
      <div className="ml-auto flex items-center gap-2">{children}</div>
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

const SORTS = [
  { value: "updated_desc", label: "Recently updated" },
  { value: "created_desc", label: "Recently created" },
  { value: "name_asc", label: "Name A–Z" },
];

export function PeoplePage() {
  const { wid, openCreate, canEdit, userId } = useWorkspace();
  const fields = useFields(wid);
  const [q, dq, setQ] = useDebouncedState();
  const [sort, setSort] = useState("updated_desc");
  const [mine, setMine] = useState(false);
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
        {canEdit && (
          <Button variant="primary" onClick={() => openCreate("people")}>
            New person
          </Button>
        )}
      </ListHeader>
      <div className="min-h-0 flex-1">
        <RecordTable
          wid={wid}
          type="people"
          params={{ q: dq || undefined, sort, owner_id: mine ? userId : undefined }}
          columns={columns}
          linkTo={(r) => ({ type: "people", id: r.id })}
          empty={
            <EmptyState title={dq ? "No matches" : "No people yet"} action={canEdit && !dq ? <Button onClick={() => openCreate("people")}>Add a person</Button> : undefined}>
              {!dq && "Add people manually, import a CSV in Settings, or forward an email to log contacts automatically."}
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
        {canEdit && (
          <Button variant="primary" onClick={() => openCreate("companies")}>
            New company
          </Button>
        )}
      </ListHeader>
      <div className="min-h-0 flex-1">
        <RecordTable
          wid={wid}
          type="companies"
          params={{ q: dq || undefined, sort }}
          columns={columns}
          linkTo={(r) => ({ type: "companies", id: r.id })}
          empty={
            <EmptyState title={dq ? "No matches" : "No companies yet"} action={canEdit && !dq ? <Button onClick={() => openCreate("companies")}>Add a company</Button> : undefined}>
              {!dq && "Add companies manually, or import a CSV in Settings."}
            </EmptyState>
          }
        />
      </div>
    </div>
  );
}
