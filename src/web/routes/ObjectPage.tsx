import { useParams } from "@tanstack/react-router";
import { useState } from "react";
import { type Column, RecordTable } from "../components/RecordTable";
import { useWorkspace } from "../components/Shell";
import { Button, EmptyState, QueryError, Select, Skeleton } from "../components/ui";
import type { FieldDef, Rec } from "../lib/api";
import { date, relative } from "../lib/format";
import { useFields, useObjects } from "../lib/hooks";
import { useDocumentTitle } from "../lib/title";
import { ListHeader, useDebouncedState } from "./ListPage";

export function customValue(f: FieldDef, v: unknown): string {
  if (v === undefined || v === null || v === "") return "—";
  if (typeof v === "boolean") return v ? "Yes" : "No";
  if (f.type === "date") return date(String(v));
  return String(v);
}

/** List page for one custom object type ("Projects", "Contracts", …). */
export function ObjectListPage() {
  const { wid, oid } = useParams({ from: "/w/$wid/o/$oid" });
  const { openCreate, canEdit, isAdmin } = useWorkspace();
  const objects = useObjects(wid);
  const fields = useFields(wid);
  const [q, dq, setQ] = useDebouncedState();
  const [sort, setSort] = useState("updated_desc");
  const def = objects.data?.find((o) => o.id === oid);
  useDocumentTitle(def?.plural);

  if (objects.isLoading) {
    // The page's own header bar and table rows, so nothing jumps when the definition arrives.
    return (
      <div aria-busy className="flex h-full flex-col">
        <div className="flex items-center gap-2 border-b border-border px-4 py-3">
          <Skeleton className="h-7 w-28" />
          <Skeleton className="h-9 w-full max-w-xs" />
          <Skeleton className="ml-auto h-9 w-44" />
        </div>
        <div aria-hidden data-skeleton>
          {Array.from({ length: 8 }, (_, i) => (
            <div key={i} className="flex h-11 items-center border-b border-border px-4">
              <Skeleton className="h-3.5 w-1/3" />
            </div>
          ))}
        </div>
      </div>
    );
  }
  if (objects.error && !objects.data) return <QueryError className="m-6" error={objects.error} retry={() => objects.refetch()} />;
  if (!def) return <div className="p-6"><EmptyState title="This custom object doesn't exist">It may have been deleted by an admin.</EmptyState></div>;

  const columns: Column[] = [
    { key: "name", label: "Name", width: "minmax(180px,2fr)", render: (r) => String(r.name) },
    ...(def.link_companies ? [{ key: "company", label: "Company", width: "minmax(120px,1fr)", render: (r: Rec) => (r.company_name as string) ?? "—" }] : []),
    ...(def.link_people ? [{ key: "person", label: "Person", width: "minmax(120px,1fr)", render: (r: Rec) => (r.person_name as string) ?? "—" }] : []),
    ...(def.link_deals ? [{ key: "deal", label: "Deal", width: "minmax(120px,1fr)", render: (r: Rec) => (r.deal_name as string) ?? "—" }] : []),
    ...(fields.data ?? [])
      .filter((f) => f.object_type === oid)
      .slice(0, 4)
      .map((f) => ({ key: `custom.${f.key}`, label: f.label, width: "minmax(100px,1fr)", render: (r: Rec) => customValue(f, r.custom?.[f.key]) })),
    { key: "updated", label: "Updated", width: "120px", render: (r) => relative(r.updated_at) },
  ];
  const create = () => openCreate("records", { object_id: oid });
  return (
    <div className="flex h-full flex-col">
      <ListHeader title={def.plural} q={q} setQ={setQ}>
        <Select aria-label="Sort" value={sort} onChange={(e) => setSort(e.target.value)} className="w-44">
          <option value="updated_desc">Recently updated</option>
          <option value="created_desc">Recently created</option>
          <option value="name_asc">Name A–Z</option>
        </Select>
        {canEdit && (
          <Button variant="primary" onClick={create}>
            New {def.singular.toLowerCase()}
          </Button>
        )}
      </ListHeader>
      <div className="min-h-0 flex-1">
        <RecordTable
          wid={wid}
          type="records"
          params={{ object_id: oid, q: dq || undefined, sort }}
          columns={columns}
          linkTo={(r) => ({ type: "records", id: r.id })}
          empty={
            <EmptyState
              title={dq ? "No matches" : `No ${def.plural.toLowerCase()} yet`}
              action={canEdit && !dq ? <Button onClick={create}>Add a {def.singular.toLowerCase()}</Button> : undefined}
            >
              {!dq && isAdmin && "Add fields for this object in Settings → Custom fields."}
            </EmptyState>
          }
        />
      </div>
    </div>
  );
}
