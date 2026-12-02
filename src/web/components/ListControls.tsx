import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { ListFilter, ListFilterOp, SavedViewConfig } from "../../shared/extras";
import { api } from "../lib/api";
import { invalidateRecords, useMembers } from "../lib/hooks";
import { useWorkspace } from "./Shell";
import { useTags } from "./TagBadge";
import { Button, cx, Dialog, Field, Input, Select, useConfirm, useToast } from "./ui";

export interface SavedView {
  id: string;
  object_type: "people" | "companies" | "deals" | "tasks" | "records";
  object_id: string | null;
  name: string;
  config: SavedViewConfig;
  shared: boolean;
  created_by: string;
}

export interface FilterFieldOption {
  key: string;
  label: string;
  kind?: "text" | "num" | "date";
}

const OP_LABELS: Record<ListFilterOp, string> = {
  contains: "contains",
  eq: "is",
  neq: "is not",
  empty: "is empty",
  not_empty: "has value",
  gte: "≥",
  lte: "≤",
};

export function SavedViewsBar({
  wid,
  type,
  objectId,
  activeId,
  currentConfig,
  onSelect,
  onReset,
}: {
  wid: string;
  type: "people" | "companies" | "deals" | "tasks" | "records";
  objectId?: string;
  activeId: string | null;
  currentConfig: SavedViewConfig;
  onSelect: (view: SavedView) => void;
  onReset: () => void;
}) {
  const { canEdit, isAdmin, userId } = useWorkspace();
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const [saving, setSaving] = useState(false);
  const [name, setName] = useState("");
  const [shared, setShared] = useState(true);

  const viewsKey = ["w", wid, "views", type, objectId ?? ""];
  const views = useQuery({
    queryKey: viewsKey,
    queryFn: () =>
      api<{ items: SavedView[] }>(`/w/${wid}/views?object_type=${type}${objectId ? `&object_id=${objectId}` : ""}`).then((r) => r.items),
  });

  const create = useMutation({
    mutationFn: () =>
      api<SavedView>(`/w/${wid}/views`, {
        body: { object_type: type, object_id: objectId ?? null, name: name.trim(), config: currentConfig, shared },
      }),
    onSuccess: (v) => {
      qc.invalidateQueries({ queryKey: viewsKey });
      setSaving(false);
      setName("");
      onSelect(v);
      toast({ message: `Saved view "${v.name}"`, tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  const remove = useMutation({
    mutationFn: (id: string) => api(`/w/${wid}/views/${id}`, { method: "DELETE" }),
    onSuccess: (_d, id) => {
      qc.invalidateQueries({ queryKey: viewsKey });
      if (activeId === id) onReset();
      toast({ message: "View deleted", tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  return (
    <div className="flex flex-wrap items-center gap-1.5 border-b border-border bg-surface/60 px-4 py-2 text-xs">
      <button
        type="button"
        onClick={onReset}
        className={cx(
          "rounded-full border px-2.5 py-1 font-medium transition",
          activeId === null ? "border-accent bg-accent-soft text-accent" : "border-border bg-bg text-muted hover:text-fg",
        )}
      >
        All
      </button>
      {(views.data ?? []).map((v) => {
        const canDelete = canEdit && (v.created_by === userId || isAdmin);
        return (
          <div
            key={v.id}
            className={cx(
              "inline-flex items-center rounded-full border transition",
              activeId === v.id ? "border-accent bg-accent-soft text-accent" : "border-border bg-bg text-muted hover:text-fg",
            )}
          >
            <button type="button" onClick={() => onSelect(v)} className="px-2.5 py-1 font-medium">
              {v.name}
              {!v.shared && <span className="ml-1 opacity-70">(private)</span>}
            </button>
            {canDelete && (
              <button
                type="button"
                aria-label={`Delete view ${v.name}`}
                onClick={async () =>
                  (await confirm({ title: `Delete view "${v.name}"?`, body: "This only removes the saved filter preset.", action: "Delete view", danger: true })) &&
                  remove.mutate(v.id)
                }
                className="pr-2 text-[11px] opacity-60 hover:text-danger hover:opacity-100"
              >
                ×
              </button>
            )}
          </div>
        );
      })}
      {canEdit && (
        <button
          type="button"
          onClick={() => setSaving(true)}
          className="ml-auto rounded-md px-2 py-1 font-medium text-accent hover:bg-accent-soft"
        >
          + Save view
        </button>
      )}
      <Dialog open={saving} onClose={() => setSaving(false)} title="Save current view">
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (name.trim() && !create.isPending) create.mutate();
          }}
        >
          <Field label="View name">
            {(p) => <Input {...p} autoFocus required maxLength={80} value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Enterprise prospects" />}
          </Field>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" className="accent-accent" checked={shared} onChange={(e) => setShared(e.target.checked)} />
            Share with everyone in this workspace
          </label>
          <div className="flex justify-end gap-2">
            <Button type="button" onClick={() => setSaving(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={create.isPending} disabled={!name.trim()}>
              Save view
            </Button>
          </div>
        </form>
      </Dialog>
    </div>
  );
}

export function FilterBar({
  fields,
  filters,
  onChange,
  extra,
}: {
  fields: FilterFieldOption[];
  filters: ListFilter[];
  onChange: (next: ListFilter[]) => void;
  /** Shown at the end of the same row (e.g. tag chips), so loading them doesn't add a row and shift the list. */
  extra?: ReactNode;
}) {
  const [adding, setAdding] = useState(false);
  const [field, setField] = useState(fields[0]?.key ?? "");
  const [op, setOp] = useState<ListFilterOp>("contains");
  const [value, setValue] = useState("");

  const fieldMeta = fields.find((f) => f.key === field) ?? fields[0];
  const needsValue = op !== "empty" && op !== "not_empty";

  const addFilter = () => {
    const targetField = field || fields[0]?.key;
    if (!targetField) return;
    if (needsValue && !value.trim()) return;
    onChange([...filters, { field: targetField, op, value: needsValue ? value.trim() : undefined }]);
    setValue("");
    setAdding(false);
  };

  return (
    <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2 text-xs">
      {filters.map((f, idx) => {
        const label = fields.find((x) => x.key === f.field)?.label ?? f.field;
        return (
          <span key={idx} className="inline-flex items-center gap-1.5 rounded-md border border-border bg-surface px-2 py-1">
            <span className="font-medium text-fg">{label}</span>
            <span className="text-muted">{OP_LABELS[f.op]}</span>
            {f.value !== undefined && f.value !== "" && <span className="font-medium text-accent">{f.value}</span>}
            <button
              type="button"
              aria-label="Remove filter"
              className="ml-0.5 text-muted hover:text-danger"
              onClick={() => onChange(filters.filter((_, i) => i !== idx))}
            >
              ×
            </button>
          </span>
        );
      })}
      {adding ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <Select aria-label="Filter field" className="h-8 w-36 text-xs" value={field || fields[0]?.key || ""} onChange={(e) => setField(e.target.value)}>
            {fields.map((f) => (
              <option key={f.key} value={f.key}>
                {f.label}
              </option>
            ))}
          </Select>
          <Select aria-label="Filter operator" className="h-8 w-28 text-xs" value={op} onChange={(e) => setOp(e.target.value as ListFilterOp)}>
            {(Object.keys(OP_LABELS) as ListFilterOp[]).map((k) => (
              <option key={k} value={k}>
                {OP_LABELS[k]}
              </option>
            ))}
          </Select>
          {needsValue && (
            <Input
              aria-label="Filter value"
              type={fieldMeta?.kind === "date" ? "date" : fieldMeta?.kind === "num" ? "number" : "text"}
              className="h-8 w-36 text-xs"
              placeholder="Value…"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), addFilter())}
            />
          )}
          <Button size="sm" variant="primary" onClick={addFilter} disabled={needsValue && !value.trim()}>
            Apply
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setAdding(false)}>
            Cancel
          </Button>
        </div>
      ) : (
        <button
          type="button"
          disabled={filters.length >= 10}
          onClick={() => {
            if (!field && fields[0]) setField(fields[0].key);
            setAdding(true);
          }}
          className="rounded-md border border-dashed border-border px-2.5 py-1 font-medium text-muted hover:border-accent hover:text-fg disabled:opacity-40"
        >
          + Filter
        </button>
      )}
      {filters.length > 0 && (
        <button type="button" onClick={() => onChange([])} className="text-muted underline hover:text-fg">
          Clear filters
        </button>
      )}
      {extra}
    </div>
  );
}

export function BulkBar({
  wid,
  type,
  selected,
  onClear,
}: {
  wid: string;
  type: "people" | "companies" | "deals" | "tasks" | "records";
  selected: Set<string>;
  onClear: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const members = useMembers(wid);
  const supportsTags = type === "people" || type === "companies" || type === "deals";
  const tags = useTags(wid);
  const [owner, setOwner] = useState("");
  const [tagId, setTagId] = useState("");

  const bulk = useMutation({
    mutationFn: (body: Record<string, unknown>) => api<{ updated?: number; deleted?: number; failed: number }>(`/w/${wid}/bulk/${type}`, { body }),
    onSuccess: (res) => {
      invalidateRecords(qc, wid);
      onClear();
      setOwner("");
      setTagId("");
      const msg = res.deleted !== undefined ? `Deleted ${res.deleted} record(s)` : `Updated ${res.updated ?? 0} record(s)`;
      toast({ message: res.failed ? `${msg} (${res.failed} skipped)` : msg, tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  if (selected.size === 0) return null;
  const ids = [...selected];

  return (
    <div role="region" aria-label="Bulk actions" className="flex flex-wrap items-center gap-2 border-b border-accent/30 bg-accent-soft/60 px-4 py-2 text-sm">
      <span className="font-medium text-accent">{selected.size} selected</span>
      <div className="flex items-center gap-1.5">
        <Select aria-label="Reassign owner" className="h-8 w-44 text-xs" value={owner} onChange={(e) => setOwner(e.target.value)}>
          <option value="">Reassign owner…</option>
          <option value="__none">Unassigned</option>
          {(members.data?.members ?? []).map((m) => (
            <option key={m.id} value={m.id}>
              {m.name ?? m.email}
            </option>
          ))}
        </Select>
        <Button
          size="sm"
          disabled={!owner}
          loading={bulk.isPending}
          onClick={() => bulk.mutate({ action: "update", ids, patch: { owner_id: owner === "__none" ? null : owner } })}
        >
          Apply
        </Button>
      </div>
      {supportsTags && (tags.data?.length ?? 0) > 0 && (
        <div className="flex items-center gap-1.5">
          <Select aria-label="Bulk tag" className="h-8 w-36 text-xs" value={tagId} onChange={(e) => setTagId(e.target.value)}>
            <option value="">Tag…</option>
            {tags.data!.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </Select>
          <Button
            size="sm"
            disabled={!tagId}
            loading={bulk.isPending}
            onClick={() => bulk.mutate({ action: "tag", ids, tag_id: tagId, mode: "add" })}
          >
            + Tag
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={!tagId}
            loading={bulk.isPending}
            onClick={() => bulk.mutate({ action: "tag", ids, tag_id: tagId, mode: "remove" })}
          >
            Remove
          </Button>
        </div>
      )}
      <Button
        size="sm"
        variant="ghost"
        className="text-danger"
        loading={bulk.isPending}
        onClick={async () =>
          (await confirm({
            title: `Delete ${ids.length} selected ${type}?`,
            body: "Selected records will be removed from the workspace.",
            action: `Delete ${ids.length}`,
            danger: true,
          })) && bulk.mutate({ action: "delete", ids })
        }
      >
        Delete selected
      </Button>
      <Button size="sm" variant="ghost" className="ml-auto" onClick={onClear}>
        Clear
      </Button>
    </div>
  );
}

/** "Columns" menu: choose which columns a list shows (remembered on this device). */
export function ColumnPicker({
  all,
  shown,
  fixed,
  onToggle,
  onReset,
  customised,
}: {
  all: { key: string; label: string }[];
  shown: Set<string>;
  fixed: string[];
  onToggle: (key: string) => void;
  onReset: () => void;
  customised: boolean;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
  return (
    <div ref={ref} className="relative">
      <Button aria-expanded={open} aria-haspopup="true" onClick={() => setOpen((o) => !o)}>
        Columns
      </Button>
      {open && (
        <div role="group" aria-label="Columns to show" className="absolute right-0 top-full z-30 mt-1 w-56 rounded-[var(--radius-card)] border border-border bg-bg p-2 shadow-lg">
          <ul className="max-h-72 space-y-0.5 overflow-auto">
            {all.map((c) => (
              <li key={c.key}>
                <label className={cx("flex items-center gap-2 rounded px-2 py-1.5 text-sm", fixed.includes(c.key) ? "text-muted" : "hover:bg-surface-2")}>
                  <input type="checkbox" checked={shown.has(c.key)} disabled={fixed.includes(c.key)} onChange={() => onToggle(c.key)} />
                  {c.label}
                </label>
              </li>
            ))}
          </ul>
          {customised && (
            <button type="button" className="mt-1 w-full rounded px-2 py-1.5 text-left text-xs text-muted hover:bg-surface-2 hover:text-fg" onClick={onReset}>
              Reset to default columns
            </button>
          )}
        </div>
      )}
    </div>
  );
}
