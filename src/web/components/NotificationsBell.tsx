import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import { relative } from "../lib/format";
import { cx, useToast } from "./ui";

interface NotificationItem {
  id: string;
  type: string;
  title: string;
  body: string;
  link: string | null;
  read_at: number | null;
  created_at: number;
}

export function NotificationsBell({ wid, align = "left" }: { wid: string; align?: "left" | "right" }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const key = ["w", wid, "notifications"];
  const q = useQuery({
    queryKey: key,
    queryFn: () => api<{ items: NotificationItem[]; unread_count: number }>(`/w/${wid}/notifications`),
    // Live WebSocket pushes "notifications" events immediately; poll only as a quiet fallback.
    staleTime: 30_000,
    refetchInterval: 5 * 60_000,
  });

  const markRead = useMutation({
    mutationFn: (id?: string) =>
      api(id ? `/w/${wid}/notifications/${id}/read` : `/w/${wid}/notifications/read`, { method: "POST" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: key }),
    onError: (e) => toast({ message: `Couldn't mark as read: ${e.message}`, tone: "error" }),
  });

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", onDoc);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const unread = q.data?.unread_count ?? 0;
  const items = q.data?.items ?? [];

  const handleOpen = (item: NotificationItem) => {
    if (!item.read_at) markRead.mutate(item.id);
    setOpen(false);
    if (item.link) {
      navigate({ to: item.link });
    }
  };

  return (
    <div ref={wrapRef} className="relative">
      <button
        ref={triggerRef}
        type="button"
        aria-label={unread ? `Notifications (${unread > 99 ? "99+" : unread} unread)` : "Notifications"}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="relative flex size-8 items-center justify-center rounded-md text-muted hover:bg-surface-2 hover:text-fg"
      >
        <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" className="size-4" aria-hidden>
          <path d="M10 3a5 5 0 0 0-5 5v2.6c0 .7-.3 1.4-.8 1.9L3 13.7h14l-1.2-1.2a2.7 2.7 0 0 1-.8-1.9V8a5 5 0 0 0-5-5Z" />
          <path d="M8.3 15.8a2 2 0 0 0 3.4 0" strokeLinecap="round" />
        </svg>
        {unread > 0 && (
          <span className="absolute -right-0.5 -top-0.5 flex h-4 min-w-[16px] items-center justify-center rounded-full bg-accent px-1 text-[10px] font-semibold text-white">
            {unread > 99 ? "99+" : unread}
          </span>
        )}
      </button>

      {open && (
        <div
          className={cx(
            "fixed inset-x-3 top-14 z-50 overflow-hidden rounded-xl border border-border bg-bg shadow-lg md:absolute md:inset-x-auto md:top-full md:mt-1.5 md:w-80 md:max-w-[calc(100vw-2rem)]",
            align === "right" ? "md:right-0" : "md:left-0",
          )}
        >
          <div className="flex items-center justify-between border-b border-border px-3.5 py-2.5">
            <span className="text-xs font-semibold">Notifications</span>
            {unread > 0 && (
              <button
                type="button"
                className="text-xs font-medium text-accent hover:underline"
                disabled={markRead.isPending}
                onClick={() => markRead.mutate(undefined)}
              >
                Mark all read
              </button>
            )}
          </div>
          <div className="max-h-96 overflow-y-auto">
            {q.isPending ? (
              <p className="px-4 py-8 text-center text-xs text-muted">Loading…</p>
            ) : q.error && !q.data ? (
              <div role="alert" className="px-4 py-6 text-center text-xs">
                <p className="text-danger">Couldn&rsquo;t load notifications.</p>
                <button type="button" className="mt-2 font-medium text-accent hover:underline" onClick={() => q.refetch()}>
                  Try again
                </button>
              </div>
            ) : !items.length ? (
              <p className="px-4 py-8 text-center text-xs text-muted">You&rsquo;re all caught up.</p>
            ) : (
              <ul className="divide-y divide-border">
                {items.map((n) => (
                  <li key={n.id}>
                    <button
                      type="button"
                      onClick={() => handleOpen(n)}
                      className={cx(
                        "flex w-full items-start gap-2.5 px-3.5 py-2.5 text-left transition-colors hover:bg-surface",
                        !n.read_at && "bg-accent-soft/25",
                      )}
                    >
                      <span
                        className={cx("mt-1.5 size-2 shrink-0 rounded-full", !n.read_at ? "bg-accent" : "bg-transparent")}
                        aria-hidden
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-baseline justify-between gap-2">
                          <span className="truncate text-xs font-semibold text-fg">{n.title}</span>
                          <span className="shrink-0 text-[10px] text-muted">{relative(n.created_at)}</span>
                        </div>
                        {n.body && <p className="mt-0.5 line-clamp-2 text-xs text-muted">{n.body}</p>}
                      </div>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
