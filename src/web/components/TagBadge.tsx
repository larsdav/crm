import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { TAG_COLORS, type TagColor } from "../../shared/extras-core";
import { api } from "../lib/api";
import { invalidateConfig, invalidateRecords } from "../lib/hooks";
import { Button, cx, Input, useToast } from "./ui";

export interface TagItem {
  id: string;
  name: string;
  color: TagColor;
  usage_count?: number;
}

const COLOR_STYLES: Record<TagColor, string> = {
  indigo: "bg-indigo-100 text-indigo-800 border-indigo-200 dark:bg-indigo-950/60 dark:text-indigo-200 dark:border-indigo-800/60",
  emerald: "bg-emerald-100 text-emerald-800 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-200 dark:border-emerald-800/60",
  amber: "bg-amber-100 text-amber-800 border-amber-200 dark:bg-amber-950/60 dark:text-amber-200 dark:border-amber-800/60",
  rose: "bg-rose-100 text-rose-800 border-rose-200 dark:bg-rose-950/60 dark:text-rose-200 dark:border-rose-800/60",
  sky: "bg-sky-100 text-sky-800 border-sky-200 dark:bg-sky-950/60 dark:text-sky-200 dark:border-sky-800/60",
  violet: "bg-violet-100 text-violet-800 border-violet-200 dark:bg-violet-950/60 dark:text-violet-200 dark:border-violet-800/60",
  slate: "bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800/70 dark:text-slate-200 dark:border-slate-700",
};

const DOT_STYLES: Record<TagColor, string> = {
  indigo: "bg-indigo-500",
  emerald: "bg-emerald-500",
  amber: "bg-amber-500",
  rose: "bg-rose-500",
  sky: "bg-sky-500",
  violet: "bg-violet-500",
  slate: "bg-slate-500",
};

export function tagDotClass(color: string): string {
  return DOT_STYLES[(color as TagColor) in DOT_STYLES ? (color as TagColor) : "slate"];
}

export function useTags(wid: string) {
  return useQuery({
    queryKey: ["w", wid, "tags"],
    queryFn: () => api<{ items: TagItem[] }>(`/w/${wid}/tags`).then((r) => r.items),
    staleTime: 2 * 60_000,
  });
}

export function TagBadge({
  tag,
  onRemove,
  className,
}: {
  tag: { id: string; name: string; color: string };
  onRemove?: () => void;
  className?: string;
}) {
  const palette = COLOR_STYLES[(tag.color as TagColor) in COLOR_STYLES ? (tag.color as TagColor) : "slate"];
  return (
    <span
      className={cx(
        "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium leading-tight",
        palette,
        className,
      )}
    >
      <span className={cx("size-1.5 rounded-full", tagDotClass(tag.color))} aria-hidden />
      <span className="max-w-[140px] truncate">{tag.name}</span>
      {onRemove && (
        <button
          type="button"
          onClick={onRemove}
          aria-label={`Remove tag ${tag.name}`}
          className="ml-0.5 rounded-full px-0.5 opacity-70 hover:opacity-100"
        >
          ×
        </button>
      )}
    </span>
  );
}

/** One-click horizontal tag filter strip shown on People, Companies, and Deals lists. */
export function TagFilterBar({
  wid,
  activeTagId,
  onChange,
  inline,
}: {
  wid: string;
  activeTagId: string | undefined;
  onChange: (tagId: string | undefined) => void;
  /** Render just the chips, for a row that already exists (the filter bar), instead of a row of its own. */
  inline?: boolean;
}) {
  const tags = useTags(wid);
  if (!tags.data?.length) return null;
  return (
    <div className={inline ? "ml-auto flex flex-wrap items-center gap-1.5 text-xs" : "flex flex-wrap items-center gap-1.5 border-b border-border bg-surface/40 px-4 py-1.5 text-xs"}>
      <span className="mr-1 text-muted">Tags:</span>
      <button
        type="button"
        onClick={() => onChange(undefined)}
        className={cx(
          "rounded-full px-2.5 py-0.5 font-medium transition-colors",
          !activeTagId ? "bg-accent-soft text-accent" : "text-muted hover:bg-surface-2 hover:text-fg",
        )}
      >
        All
      </button>
      {tags.data.map((t) => {
        const active = activeTagId === t.id;
        return (
          <button
            key={t.id}
            type="button"
            onClick={() => onChange(active ? undefined : t.id)}
            className={cx(
              "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 font-medium transition-colors",
              active
                ? COLOR_STYLES[t.color]
                : "border-transparent bg-bg text-muted hover:border-border hover:text-fg",
            )}
          >
            <span className={cx("size-1.5 rounded-full", tagDotClass(t.color))} aria-hidden />
            {t.name}
          </button>
        );
      })}
    </div>
  );
}

/** Inline tag editor shown inside the Details card on People, Companies, and Deals. */
export function RecordTagsRow({
  wid,
  type,
  recordId,
  tags,
  canEdit,
}: {
  wid: string;
  type: "people" | "companies" | "deals";
  recordId: string;
  tags: TagItem[];
  canEdit: boolean;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const allTags = useTags(wid);
  const [adding, setAdding] = useState(false);
  const [newName, setNewName] = useState("");
  const [newColor, setNewColor] = useState<TagColor>("indigo");

  const saveTags = useMutation({
    mutationFn: (tagIds: string[]) => api(`/w/${wid}/${type}/${recordId}/tags`, { method: "PUT", body: { tag_ids: tagIds } }),
    onSuccess: () => {
      invalidateRecords(qc, wid);
      invalidateConfig(qc, wid, "tags");
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  const createTag = useMutation({
    mutationFn: () => api<TagItem>(`/w/${wid}/tags`, { body: { name: newName.trim(), color: newColor } }),
    onSuccess: (created) => {
      setNewName("");
      invalidateConfig(qc, wid, "tags");
      saveTags.mutate([...tags.map((t) => t.id), created.id]);
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });

  const currentIds = new Set(tags.map((t) => t.id));
  const toggleTag = (tid: string) => {
    const next = currentIds.has(tid) ? [...currentIds].filter((x) => x !== tid) : [...currentIds, tid];
    saveTags.mutate(next);
  };

  return (
    <div className="border-t border-border/60 py-2.5">
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <span className="text-xs text-muted">Tags</span>
        {canEdit && (
          <button
            type="button"
            className="-my-1 min-h-6 rounded px-1 text-xs font-medium text-accent hover:underline"
            onClick={() => setAdding((v) => !v)}
          >
            {adding ? "Done" : "+ Edit tags"}
          </button>
        )}
      </div>
      <div className="flex flex-wrap gap-1.5">
        {tags.length ? (
          tags.map((t) => (
            <TagBadge key={t.id} tag={t} onRemove={canEdit ? () => toggleTag(t.id) : undefined} />
          ))
        ) : (
          <span className="text-xs text-muted">None</span>
        )}
      </div>
      {adding && canEdit && (
        <div className="mt-2.5 space-y-2 rounded-md border border-border bg-surface p-2.5">
          {allTags.data?.length ? (
            <div className="flex flex-wrap gap-1.5">
              {allTags.data.map((t) => {
                const on = currentIds.has(t.id);
                return (
                  <button
                    key={t.id}
                    type="button"
                    disabled={saveTags.isPending}
                    onClick={() => toggleTag(t.id)}
                    className={cx(
                      "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs transition-colors",
                      on ? COLOR_STYLES[t.color] : "border-border bg-bg text-muted hover:text-fg",
                    )}
                  >
                    <span className={cx("size-1.5 rounded-full", tagDotClass(t.color))} />
                    {t.name}
                    {on && <span aria-hidden>✓</span>}
                  </button>
                );
              })}
            </div>
          ) : null}
          <form
            className="flex flex-wrap items-center gap-1.5 pt-1"
            onSubmit={(e) => {
              e.preventDefault();
              if (newName.trim() && !createTag.isPending) createTag.mutate();
            }}
          >
            <Input
              aria-label="New tag name"
              placeholder="New tag…"
              maxLength={40}
              className="h-8 min-w-[110px] flex-1 text-xs"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
            />
            <div className="flex items-center gap-1">
              {TAG_COLORS.map((c) => (
                <button
                  key={c}
                  type="button"
                  aria-label={`Color ${c}`}
                  onClick={() => setNewColor(c)}
                  className={cx(
                    "size-4 rounded-full",
                    DOT_STYLES[c],
                    newColor === c ? "ring-2 ring-accent ring-offset-1 ring-offset-surface" : "opacity-60 hover:opacity-100",
                  )}
                />
              ))}
            </div>
            <Button size="sm" type="submit" loading={createTag.isPending} disabled={!newName.trim()}>
              Add
            </Button>
          </form>
        </div>
      )}
    </div>
  );
}
