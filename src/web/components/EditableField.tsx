import { useEffect, useRef, useState } from "react";
import { MoneyInput } from "./MoneyInput";
import { Input, Select, cx } from "./ui";

export type FieldKind = "text" | "email" | "tel" | "url" | "number" | "money" | "date" | "select" | "checkbox" | "textarea";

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
  action,
  currency,
  onSave,
}: {
  label: string;
  value: string | number | boolean | null | undefined;
  display?: React.ReactNode;
  kind?: FieldKind;
  options?: { value: string; label: string }[];
  disabled?: boolean;
  /** A link or button shown beside the value (e.g. "send email"): kept outside the edit button, since interactive elements can't nest. */
  action?: React.ReactNode;
  /** For kind "money": the currency whose symbol the editor shows (default USD). */
  currency?: string;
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
    let failed = false;
    try {
      if (changed && !(typeof next === "number" && Number.isNaN(next))) {
        setSaving(true);
        await onSave(next);
      }
    } catch {
      // The caller already showed why (toast). Stay in the editor with what was typed, so it
      // can be fixed and saved again (Esc discards it) instead of having to retype it.
      failed = true;
    } finally {
      setSaving(false);
      if (!failed) setEditing(false);
      committing.current = false;
    }
  };

  /** Inline selects save one chosen value, not every option the keyboard passes over. */
  const keyNav = useRef(false);
  const commitSelect = async (v: string) => {
    if (cancelled.current) {
      cancelled.current = false;
      return setEditing(false);
    }
    if (committing.current) return;
    committing.current = true;
    try {
      if ((v || null) !== (value == null ? null : String(value))) {
        setSaving(true);
        await onSave(v || null);
      }
    } catch {
      // Surfaced by the caller.
    } finally {
      setSaving(false);
      setEditing(false);
      committing.current = false;
      keyNav.current = false;
    }
  };

  if (kind === "checkbox") {
    return (
      <label className="flex min-h-8 items-center justify-between gap-3 py-1.5 text-sm">
        <span className="text-muted">{label}</span>
        <input
          type="checkbox"
          className="size-4 accent-[var(--color-accent)]"
          disabled={disabled || saving}
          checked={Boolean(value)}
          onChange={async (e) => {
            setSaving(true);
            try {
              await onSave(e.target.checked);
            } catch {
              // The caller already surfaced the error (toast); the box follows the saved value.
            } finally {
              setSaving(false);
            }
          }}
        />
      </label>
    );
  }

  return (
    <div className="grid grid-cols-[100px_minmax(0,1fr)] items-start gap-2 py-1.5 text-sm sm:grid-cols-[110px_minmax(0,1fr)]">
      <span className="pt-[6px] text-muted">{label}</span>
      {editing ? (
        kind === "select" ? (
          <Select
            ref={ref}
            aria-label={label}
            className="h-8"
            value={draft}
            disabled={saving}
            // A pick from the open list (mouse, touch, or Enter in the list) saves at once. Arrow keys on
            // the closed select only move the choice; it's saved on Enter or when focus leaves.
            onPointerDown={() => (keyNav.current = false)}
            onChange={(e) => {
              setDraft(e.target.value);
              if (!keyNav.current) commitSelect(e.target.value);
            }}
            onBlur={() => commitSelect(draft)}
            onKeyDown={(e) => {
              if (e.key === "Escape") return cancel();
              if (e.key === "Enter") {
                e.preventDefault();
                return commitSelect(draft);
              }
              // Arrows, Home/End, Page keys and type-to-select change the value without opening the list.
              if (!e.altKey && !e.metaKey && (/^(Arrow|Page|Home|End)/.test(e.key) || e.key.length === 1)) keyNav.current = e.key !== " ";
            }}
          >
            <option value="">—</option>
            {options?.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </Select>
        ) : kind === "money" ? (
          <MoneyInput
            ref={ref}
            aria-label={label}
            className="h-8"
            currency={currency}
            value={draft}
            disabled={saving}
            onValueChange={setDraft}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur();
              if (e.key === "Escape") cancel();
            }}
          />
                ) : kind === "textarea" ? (
          <textarea
            ref={ref}
            aria-label={label}
            className="min-h-24 w-full rounded-md border border-accent bg-bg px-2.5 py-[5px] text-sm focus:outline-none"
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
            type={kind === "date" ? "date" : kind === "number" ? "number" : kind === "email" ? "email" : kind === "tel" ? "tel" : kind === "url" ? "url" : "text"}
            inputMode={kind === "number" ? "decimal" : kind === "email" ? "email" : kind === "tel" ? "tel" : kind === "url" ? "url" : undefined}
            autoComplete="off"
            autoCapitalize={kind === "email" || kind === "url" ? "none" : undefined}
            spellCheck={kind === "email" || kind === "url" || kind === "tel" ? false : undefined}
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
        <div className="flex min-w-0 items-start gap-1">
          <button
            type="button"
            disabled={disabled}
            onClick={() => {
              cancelled.current = false;
              keyNav.current = false;
              setDraft(toDraft());
              setEditing(true);
            }}
            // Same box as the input it turns into (1px border, 10px padding), so text doesn't move on click.
            className={cx(
              "min-h-8 min-w-0 flex-1 break-words rounded-md border border-transparent px-2.5 py-[5px] text-left",
              !disabled && "hover:bg-surface-2",
              value == null || value === "" ? "text-muted" : "",
              saving && "opacity-50",
            )}
          >
            {/* Screen readers hear the action and the current value: "Edit Title: CEO". */}
            {!disabled && <span className="sr-only">Edit {label}: </span>}
            {value == null || value === "" ? (disabled ? "—" : "Add…") : (display ?? String(value))}
          </button>
          {action}
        </div>
      )}
    </div>
  );
}
