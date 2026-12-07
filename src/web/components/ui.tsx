import {
  type ButtonHTMLAttributes,
  type MouseEvent,
  type ComponentProps,
  createContext,
  type ReactNode,
  type Ref,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";

const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(" ");
export { cx };

/**
 * Makes a whole row open its main link (one marked data-row-link, else the
 * first link in it), not just the
 * link text. Links, buttons, inputs and text selections inside the row keep
 * their own behaviour; Ctrl/Cmd-click opens a new tab. Keyboard users still
 * tab to the real link, so this adds no extra tab stops.
 */
export const ROW_LINK = "cursor-pointer";
export function openRowLink(e: MouseEvent<HTMLElement>) {
  if ((e.target as HTMLElement).closest("a, button, input, select, textarea, label, summary, [role=button], [contenteditable=true]")) return;
  if (window.getSelection()?.toString()) return;
  const a = e.currentTarget.querySelector<HTMLAnchorElement>("a[data-row-link]") ?? e.currentTarget.querySelector<HTMLAnchorElement>("a[href]");
  if (!a) return;
  if (e.metaKey || e.ctrlKey) window.open(a.href, "_blank", "noopener");
  else a.click();
}

type Variant = "primary" | "secondary" | "ghost" | "danger";
const VARIANTS: Record<Variant, string> = {
  primary: "bg-accent text-accent-fg hover:opacity-90",
  secondary: "bg-surface border border-border hover:bg-surface-2",
  ghost: "hover:bg-surface-2",
  danger: "bg-danger text-white hover:opacity-90",
};

export function Button({
  variant = "secondary",
  size = "md",
  className,
  loading,
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; size?: "sm" | "md"; loading?: boolean; ref?: Ref<HTMLButtonElement> }) {
  return (
    <button
      type="button"
      {...rest}
      disabled={rest.disabled || loading}
      aria-busy={loading || undefined}
      className={cx(
        "inline-flex items-center justify-center gap-1.5 rounded-md font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed",
        size === "sm" ? "h-8 px-2.5 text-xs" : "h-9 px-3.5 text-sm",
        VARIANTS[variant],
        className,
      )}
    >
      {loading && <Spinner small />}
      {children}
    </button>
  );
}

const inputCls =
  "w-full rounded-md border border-border bg-bg px-2.5 h-9 text-base sm:text-sm placeholder:text-muted focus:border-accent focus:outline-none aria-[invalid=true]:border-danger";

/**
 * Full width and 36px tall by default. A width (w-40…) or height (h-8, h-auto…) utility in
 * className replaces the default instead of fighting it in the cascade.
 */
const sized = (className?: string) => {
  let cls = inputCls;
  if (className && /(^|\s)w-/.test(className)) cls = cls.replace("w-full ", "");
  if (className && /(^|\s)h-/.test(className)) cls = cls.replace(" h-9 ", " ");
  return cls;
};
// autoFocus also sets data-autofocus: a <dialog> opened with showModal() focuses its first
// focusable element (often a tab or close button), and Dialog then moves focus to this.
export function Input(props: ComponentProps<"input">) {
  return <input data-autofocus={props.autoFocus || undefined} {...props} className={cx(sized(props.className), props.className)} />;
}
/** The native arrow already reserves its own space, so the right padding stays small and labels aren't clipped. */
export function Select(props: ComponentProps<"select">) {
  return <select data-autofocus={props.autoFocus || undefined} {...props} className={cx(sized(props.className).replace("px-2.5", "pl-2.5 pr-1"), props.className)} />;
}
export function Textarea(props: ComponentProps<"textarea">) {
  return <textarea data-autofocus={props.autoFocus || undefined} {...props} className={cx(sized("h-auto"), "h-auto py-2 min-h-20", props.className)} />;
}

/**
 * Puts a button (or bare control) on the same line as the input of a neighbouring <Field>:
 * it reserves the label's height on top, so the row lines up whether or not a hint or error
 * is showing underneath. Use in rows aligned with items-start.
 */
export function FieldAction({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cx("flex items-center gap-2 pt-5", className)}>{children}</div>;
}

/** Label + control + error, wired up for screen readers. */
export function Field({
  label,
  error,
  hint,
  children,
}: {
  label: string;
  error?: string;
  hint?: string;
  children: (props: { id: string; "aria-invalid"?: boolean; "aria-describedby"?: string }) => ReactNode;
}) {
  const id = useId();
  const describedBy = error ? `${id}-err` : hint ? `${id}-hint` : undefined;
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="block text-xs font-medium text-muted">
        {label}
      </label>
      {children({ id, "aria-invalid": error ? true : undefined, "aria-describedby": describedBy })}
      {error ? (
        <p id={`${id}-err`} className="text-xs text-danger">
          {error}
        </p>
      ) : hint ? (
        <p id={`${id}-hint`} className="text-xs text-muted">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

export function Spinner({ small }: { small?: boolean }) {
  return (
    <span
      role="status"
      aria-label="Loading"
      className={cx(
        "inline-block animate-spin rounded-full border-2 border-current border-r-transparent",
        small ? "size-3" : "size-5",
      )}
    />
  );
}

export function FullPageSpinner() {
  return (
    <div data-loading-delayed className="flex h-full items-center justify-center text-muted">
      <Spinner />
    </div>
  );
}

export function Skeleton({ className }: { className?: string }) {
  return <div aria-hidden data-skeleton-bar className={cx("rounded bg-surface-2", className)} />;
}

/** Placeholder for a divided list (members, keys, tasks…): same row rhythm as the real rows. */
export function SkeletonList({ rows = 3, className }: { rows?: number; className?: string }) {
  return (
    <div aria-hidden data-skeleton className={cx("divide-y divide-border", className)}>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex items-center gap-3 py-2.5">
          <Skeleton className="h-4 flex-1" />
          <Skeleton className="h-4 w-16" />
        </div>
      ))}
    </div>
  );
}

/** Placeholder with the outline of a <Card>, so content doesn't jump when it arrives. */
export function SkeletonCard({ lines = 3, className }: { lines?: number; className?: string }) {
  return (
    <div aria-hidden data-skeleton className={cx("rounded-[var(--radius-card)] border border-border", className)}>
      <div className="border-b border-border px-4 py-3">
        <Skeleton className="h-4 w-32" />
      </div>
      <div className="space-y-3 p-4">
        {Array.from({ length: lines }, (_, i) => (
          <Skeleton key={i} className={cx("h-4", i % 3 === 2 ? "w-1/2" : i % 3 === 1 ? "w-3/4" : "w-full")} />
        ))}
      </div>
    </div>
  );
}

/** The one way a failed query is shown: what went wrong, and a way to try again. */
export function QueryError({ error, retry, title = "Couldn't load this", className }: { error: unknown; retry?: () => void; title?: string; className?: string }) {
  const message = error instanceof Error && error.message ? error.message : "Something went wrong.";
  return (
    <div role="alert" className={cx("rounded-[var(--radius-card)] border border-danger/30 bg-danger/5 px-4 py-3 text-sm", className)}>
      <p className="font-medium text-danger">{title}</p>
      <p className="text-muted">{message}</p>
      {retry && (
        <Button size="sm" className="mt-2" onClick={retry}>
          Try again
        </Button>
      )}
    </div>
  );
}

export function Badge({ children, tone = "neutral" }: { children: ReactNode; tone?: "neutral" | "accent" | "success" | "danger" | "warning" }) {
  const tones = {
    neutral: "bg-surface-2 text-muted",
    accent: "bg-accent-soft text-accent",
    success: "bg-success/15 text-success",
    danger: "bg-danger/15 text-danger",
    warning: "bg-warning/15 text-warning",
  };
  return <span className={cx("inline-flex items-center rounded px-1.5 py-0.5 text-xs font-medium", tones[tone])}>{children}</span>;
}

export function EmptyState({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center rounded-[var(--radius-card)] border border-dashed border-border px-6 py-12 text-center">
      <p className="font-medium">{title}</p>
      {children && <div className="mt-1 max-w-md text-sm text-muted">{children}</div>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function Card({ title, actions, children, className }: { title?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={cx("min-w-0 rounded-[var(--radius-card)] border border-border bg-bg", className)}>
      {(title || actions) && (
        <header className="flex items-center justify-between gap-2 border-b border-border px-4 py-2.5">
          <h2 className="min-w-0 text-sm font-semibold">{title}</h2>
          {actions}
        </header>
      )}
      <div className="p-4">{children}</div>
    </section>
  );
}

/**
 * Accessible modal built on the native <dialog> element (focus trap + Esc for free).
 * The close button comes last in the DOM: showModal() focuses the first focusable element,
 * which is then the first field of the content rather than the ✕.
 */
export function Dialog({
  open,
  onClose,
  title,
  children,
  wide,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  wide?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const pressedBackdrop = useRef(false);
  const titleId = useId();
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) {
      d.showModal();
      // Content that asked for focus wins over the browser's "first focusable" default.
      d.querySelector<HTMLElement>("[data-autofocus]")?.focus();
    }
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      onClose={onClose}
      // Close on a click on the backdrop only when the press also started there: a text selection
      // dragged out of a field and released outside the dialog must not throw away the form.
      onMouseDown={(e) => (pressedBackdrop.current = e.target === ref.current)}
      onClick={(e) => {
        if (e.target === ref.current && pressedBackdrop.current) onClose();
        pressedBackdrop.current = false;
      }}
      className={cx(
        "m-auto max-h-[90dvh] w-[calc(100%-2rem)] overflow-y-auto rounded-[var(--radius-card)] border border-border bg-bg p-0 text-fg shadow-2xl",
        wide ? "max-w-3xl" : "max-w-lg",
      )}
    >
      {open && (
        <div className="relative p-4 sm:p-5">
          <h2 id={titleId} className="mb-4 pr-10 text-base font-semibold">
            {title}
          </h2>
          {children}
          <Button variant="ghost" size="sm" onClick={onClose} aria-label="Close" className="absolute right-4 top-4">
            ✕
          </Button>
        </div>
      )}
    </dialog>
  );
}

// ---------------------------------------------------------------- toasts

interface Toast {
  id: number;
  message: string;
  tone: "info" | "error";
  action?: { label: string; onClick: () => void };
}
const ToastCtx = createContext<(t: Omit<Toast, "id">) => void>(() => {});
export const useToast = () => useContext(ToastCtx);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const timers = useRef<Map<number, ReturnType<typeof setTimeout>>>(new Map());

  const dismiss = useCallback((id: number) => {
    const t = timers.current.get(id);
    if (t) {
      clearTimeout(t);
      timers.current.delete(id);
    }
    setToasts((ts) => ts.filter((x) => x.id !== id));
  }, []);

  useEffect(() => {
    const map = timers.current;
    return () => {
      for (const t of map.values()) clearTimeout(t);
      map.clear();
    };
  }, []);

  const push = useCallback(
    (t: Omit<Toast, "id">) => {
      const id = Date.now() + Math.random();
      setToasts((ts) => {
        const next = [...ts, { ...t, id }];
        while (next.length > 4) {
          const dropped = next.shift()!;
          const oldTimer = timers.current.get(dropped.id);
          if (oldTimer) {
            clearTimeout(oldTimer);
            timers.current.delete(dropped.id);
          }
        }
        return next;
      });
      const ms = t.action || t.tone === "error" ? 8000 : 5000;
      const timer = setTimeout(() => {
        timers.current.delete(id);
        setToasts((ts) => ts.filter((x) => x.id !== id));
      }, ms);
      timers.current.set(id, timer);
    },
    [],
  );

  return (
    <ToastCtx.Provider value={push}>
      {children}
      <div aria-live="polite" className="pointer-events-none fixed bottom-4 left-1/2 z-50 flex w-max max-w-[calc(100vw-2rem)] -translate-x-1/2 flex-col gap-2">
        {toasts.map((t) => (
          <div
            key={t.id}
            role={t.tone === "error" ? "alert" : "status"}
            className={cx(
              "pointer-events-auto flex items-center gap-3 rounded-lg px-4 py-2.5 text-sm shadow-lg",
              t.tone === "error" ? "bg-danger text-white" : "bg-fg text-bg",
            )}
          >
            <span>{t.message}</span>
            {t.action && (
              <button
                type="button"
                className="font-semibold underline"
                onClick={() => {
                  t.action!.onClick();
                  dismiss(t.id);
                }}
              >
                {t.action.label}
              </button>
            )}
            <button
              type="button"
              onClick={() => dismiss(t.id)}
              aria-label="Dismiss notification"
              className="ml-1 inline-flex size-6 shrink-0 items-center justify-center rounded opacity-75 hover:opacity-100"
            >
              ×
            </button>
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}

/** Copy to the clipboard and say so; clipboard access can be denied, which must not throw. */
export function useCopy() {
  const toast = useToast();
  return useCallback(
    async (text: string, done: string) => {
      try {
        await navigator.clipboard.writeText(text);
        toast({ message: done, tone: "info" });
      } catch {
        toast({ message: "Couldn't copy automatically. Select the text and copy it yourself.", tone: "error" });
      }
    },
    [toast],
  );
}

// ---------------------------------------------------------------- confirm

interface ConfirmOptions {
  title: string;
  body?: ReactNode;
  /** Label of the confirming button. */
  action: string;
  danger?: boolean;
}
const ConfirmCtx = createContext<(o: ConfirmOptions) => Promise<boolean>>(async () => false);
/** In-app replacement for window.confirm(): `if (await confirm({ title, action })) …`. */
export const useConfirm = () => useContext(ConfirmCtx);

export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<{ opts: ConfirmOptions; resolve: (v: boolean) => void } | null>(null);
  const confirm = useCallback((opts: ConfirmOptions) => new Promise<boolean>((resolve) => setState({ opts, resolve })), []);
  const done = (v: boolean) => {
    state?.resolve(v);
    setState(null);
  };
  return (
    <ConfirmCtx.Provider value={confirm}>
      {children}
      <Dialog open={!!state} onClose={() => done(false)} title={state?.opts.title ?? ""}>
        {state?.opts.body && <div className="mb-4 text-sm text-muted">{state.opts.body}</div>}
        <div className="flex justify-end gap-2">
          <Button onClick={() => done(false)}>Cancel</Button>
          <Button variant={state?.opts.danger ? "danger" : "primary"} onClick={() => done(true)}>
            {state?.opts.action}
          </Button>
        </div>
      </Dialog>
    </ConfirmCtx.Provider>
  );
}

/** Destructive action confirmed by typing an exact phrase (a name or email). */
export function TypeToConfirm({
  open,
  onClose,
  title,
  description,
  phrase,
  action,
  onConfirm,
  pending,
  error,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  description: ReactNode;
  phrase: string;
  action: string;
  onConfirm: (typed: string) => void;
  pending?: boolean;
  error?: string;
}) {
  const [typed, setTyped] = useState("");
  useEffect(() => {
    if (open) setTyped("");
  }, [open]);
  return (
    <Dialog open={open} onClose={onClose} title={title}>
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (typed === phrase) onConfirm(typed);
        }}
      >
        <div className="text-sm text-muted">{description}</div>
        <Field label={`Type "${phrase}" to confirm`} error={error}>
          {(p) => <Input {...p} autoFocus value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" />}
        </Field>
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="danger" disabled={typed !== phrase} loading={pending}>
            {action}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
