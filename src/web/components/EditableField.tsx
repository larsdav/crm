import { useEffect, useRef, useState } from "react";
import { Input, Select, cx } from "./ui";

export type FieldKind = "text" | "email" | "url" | "number" | "money" | "date" | "select" | "checkbox" | "textarea";

/**
 * Click-to-edit field. Enter or blur saves, Escape cancels. Shows the
 * formatted value until focused, so record pages read like documents.
 */
export function EditableField({
  label,
  value,
  display,
  kind = "text",
  options,
  disabled,
  onSave,
}: {
  label: string;
  value: string | number | boolean | null | undefined;
  display?: React.ReactNode;
  kind?: FieldKind;
  options?: { value: string; label: string }[];
  disabled?: boolean;
  onSave: (v: string | number | boolean | null) => Promise<unknown>;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const ref = useRef<HTMLInputElement & HTMLSelectElement & HTMLTextAreaElement>(null);

  useEffect(() => {
    if (editing) ref.current?.focus();
  }, [editing]);

  const toDraft = () => {
    if (value == null) return "";
    if (kind === "money") return String((value as number) / 100);
    return String(value);
  };
  const parse = (): string | number | null => {
    const v = draft.trim();
    if (v === "") return null;
    if (kind === "number") return Number(v);
    if (kind === "money") return Math.round(parseFloat(v) * 100);
    return v;
  };

  // Enter blurs the input, and blur commits: one save per edit, never two.
  const committing = useRef(false);
  const cancelled = useRef(false);
  const cancel = () => {
    cancelled.current = true;
    setEditing(false);
  };
  const commit = async () => {
    if (cancelled.current) {
      cancelled.current = false;
      return setEditing(false);
    }
    if (committing.current) return;
    committing.current = true;
    const next = parse();
    const changed = next !== (value ?? null);
    try {
      if (changed && !(typeof next === "number" && Number.isNaN(next))) {
        setSaving(true);
        await onSave(next);
      }
    } catch {
      // The caller already surfaced the error (toast); keep the old value.
    } finally {
      setSaving(false);
      setEditing(false);
      committing.current = false;
    }
  };

  if (kind === "checkbox") {
    return (
      <label className="flex items-center justify-between gap-3 py-1.5 text-sm">
        <span className="text-muted">{label}</span>
        <input type="checkbox" disabled={disabled} checked={Boolean(value)} onChange={(e) => onSave(e.target.checked)} />
      </label>
    );
  }

  return (
    <div className="grid grid-cols-[110px_1fr] items-start gap-2 py-1.5 text-sm">
      <span className="pt-1 text-muted">{label}</span>
      {editing ? (
        kind === "select" ? (
          <Select
            ref={ref}
            aria-label={label}
            value={draft}
            onChange={async (e) => {
              setDraft(e.target.value);
              setSaving(true);
              try {
                await onSave(e.target.value || null);
              } catch {
                // Surfaced by the caller.
              } finally {
                setSaving(false);
                setEditing(false);
              }
            }}
            onBlur={() => setEditing(false)}
            onKeyDown={(e) => e.key === "Escape" && cancel()}
          >
            <option value="">—</option>
            {options?.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </Select>
        ) : kind === "textarea" ? (
          <textarea
            ref={ref}
            aria-label={label}
            className="min-h-24 w-full rounded-md border border-accent bg-bg px-2 py-1.5 text-sm focus:outline-none"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === "Escape") cancel();
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) e.currentTarget.blur();
            }}
          />
        ) : (
          <Input
            ref={ref}
            aria-label={label}
            className="h-8"
            type={kind === "money" ? "number" : kind === "date" ? "date" : kind === "number" ? "number" : kind === "email" ? "email" : kind === "url" ? "url" : "text"}
            step={kind === "money" ? "0.01" : undefined}
            value={draft}
            disabled={saving}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur();
              if (e.key === "Escape") cancel();
            }}
          />
        )
      ) : (
        <button
          type="button"
          disabled={disabled}
          onClick={() => {
            cancelled.current = false;
            setDraft(toDraft());
            setEditing(true);
          }}
          className={cx(
            "min-h-8 w-full rounded-md px-2 py-1 text-left",
            !disabled && "hover:bg-surface-2",
            value == null || value === "" ? "text-muted" : "",
            saving && "opacity-50",
          )}
          aria-label={`Edit ${label}`}
        >
          {value == null || value === "" ? (disabled ? "—" : "Add…") : (display ?? String(value))}
        </button>
      )}
    </div>
  );
}
