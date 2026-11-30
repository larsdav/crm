import { useQueryClient } from "@tanstack/react-query";
import { Link, Navigate, Outlet, useNavigate, useParams } from "@tanstack/react-router";
import { createContext, lazy, Suspense, useCallback, useContext, useEffect, useMemo, useState } from "react";
import type { Role } from "../lib/api";
import { api, ApiError } from "../lib/api";
import { useHotkey, useLiveUpdates, useMe, useObjects } from "../lib/hooks";
import { clearOfflineData, useOnline } from "../lib/offline";
import { FullPageSpinner, LoadingOrOffline } from "../routes/Auth";
import { CreateDialog, type CreateType } from "./RecordForms";
import { Button, cx } from "./ui";

const CommandPalette = lazy(() => import("./CommandPalette").then((m) => ({ default: m.CommandPalette })));

interface WorkspaceCtx {
  wid: string;
  role: Role;
  canEdit: boolean;
  isAdmin: boolean;
  userId: string;
  inboundAddress: string;
  openCreate: (type: CreateType, defaults?: Record<string, unknown>) => void;
  openPalette: () => void;
}
const Ctx = createContext<WorkspaceCtx | null>(null);
export function useWorkspace() {
  const v = useContext(Ctx);
  if (!v) throw new Error("useWorkspace outside Shell");
  return v;
}

const isPalette = (e: KeyboardEvent) => (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k";
const isCreate = (e: KeyboardEvent) => e.key === "c" && !e.metaKey && !e.ctrlKey && !e.altKey;

const NAV = [
  { to: "/w/$wid", label: "Today", icon: "☀", exact: true },
  { to: "/w/$wid/people", label: "People", icon: "👤" },
  { to: "/w/$wid/companies", label: "Companies", icon: "🏢" },
  { to: "/w/$wid/find", label: "Find companies", icon: "⌕" },
  { to: "/w/$wid/deals", label: "Deals", icon: "◆" },
  { to: "/w/$wid/tasks", label: "Tasks", icon: "✓" },
  { to: "/w/$wid/dashboard", label: "Dashboard", icon: "▤" },
  { to: "/w/$wid/reports", label: "Reports", icon: "▦" },
  { to: "/w/$wid/settings", label: "Settings", icon: "⚙" },
] as const;

export function Shell() {
  const { wid } = useParams({ from: "/w/$wid" });
  const me = useMe();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [create, setCreate] = useState<{ type: CreateType; defaults?: Record<string, unknown> } | null>(null);
  const [palette, setPalette] = useState(false);
  const [navOpen, setNavOpen] = useState(false);

  useLiveUpdates(wid);
  const online = useOnline();
  // Keep the user's timezone current so the daily summary arrives at 7am their time.
  const browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  useEffect(() => {
    if (me.data && browserTz && me.data.user.timezone !== browserTz) {
      api("/me/preferences", { method: "PATCH", body: { timezone: browserTz } })
        .then(() => qc.invalidateQueries({ queryKey: ["me"] }))
        .catch(() => undefined);
    }
  }, [me.data, browserTz, qc]);
  const objects = useObjects(wid);
  useEffect(() => localStorage.setItem("last-workspace", wid), [wid]);
  useHotkey(isPalette, () => setPalette(true));
  useHotkey(isCreate, () => setCreate({ type: "people" }));

  const ws = me.data?.workspaces.find((w) => w.id === wid);
  const openCreate = useCallback((type: CreateType, defaults?: Record<string, unknown>) => setCreate({ type, defaults }), []);
  const ctx = useMemo<WorkspaceCtx | null>(
    () =>
      ws && me.data
        ? {
            wid,
            role: ws.role,
            canEdit: ws.role !== "viewer",
            isAdmin: ws.role === "owner" || ws.role === "admin",
            userId: me.data.user.id,
            inboundAddress: ws.inbound_address,
            openCreate,
            openPalette: () => setPalette(true),
          }
        : null,
    [ws, me.data, wid, openCreate],
  );

  if (me.isPending) return <LoadingOrOffline />;
  // Only a real "signed out" answer sends people to sign in; a network failure keeps them here.
  if (me.error && me.error instanceof ApiError && me.error.status === 401) return <Navigate to="/login" search={{ next: location.pathname }} />;
  if (me.error && !me.data) return <LoadingOrOffline />;
  // The workspace may be missing only from an out-of-date saved copy: wait for the fresh list.
  if ((!ctx || !ws) && me.isFetching) return <FullPageSpinner />;
  if (!ctx || !ws) return <Navigate to="/" />;

  const logout = async () => {
    await api("/auth/logout", { method: "POST" });
    qc.clear();
    await clearOfflineData();
    navigate({ to: "/login", search: { next: undefined } });
  };

  return (
    <Ctx.Provider value={ctx}>
      <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:left-2 focus:top-2 focus:z-50 focus:rounded focus:bg-bg focus:p-2">
        Skip to content
      </a>
      <div className="flex h-full">
        <aside
          className={cx(
            "fixed inset-y-0 left-0 z-30 flex w-60 flex-col border-r border-border bg-surface transition-transform md:static md:translate-x-0",
            navOpen ? "translate-x-0" : "-translate-x-full",
          )}
        >
          <div className="border-b border-border p-3">
            <label className="sr-only" htmlFor="ws-switch">
              Workspace
            </label>
            <select
              id="ws-switch"
              className="w-full truncate rounded-md bg-transparent px-1 py-1 text-sm font-semibold hover:bg-surface-2"
              value={wid}
              onChange={(e) => (e.target.value === "__new" ? navigate({ to: "/onboarding" }) : navigate({ to: "/w/$wid", params: { wid: e.target.value } }))}
            >
              {me.data!.workspaces.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
              <option value="__new">+ New workspace</option>
            </select>
          </div>
          <div className="p-3">
            <button
              type="button"
              onClick={() => setPalette(true)}
              className="flex w-full items-center justify-between rounded-md border border-border bg-bg px-2.5 py-1.5 text-sm text-muted hover:border-accent"
            >
              Search or jump to…
              <kbd className="rounded bg-surface-2 px-1 text-xs">⌘K</kbd>
            </button>
          </div>
          <nav aria-label="Main" className="flex-1 space-y-0.5 px-3">
            {NAV.map((n) => (
              <Link
                key={n.to}
                to={n.to}
                params={{ wid }}
                activeOptions={{ exact: "exact" in n }}
                onClick={() => setNavOpen(false)}
                className="flex items-center gap-2 rounded-md px-2 py-1.5 text-sm text-muted hover:bg-surface-2 hover:text-fg [&.active]:bg-accent-soft [&.active]:font-medium [&.active]:text-accent"
              >
                <span aria-hidden className="w-4 text-center">
                  {n.icon}
                </span>
                {n.label}
              </Link>
            ))}
            {objects.data?.length ? (
              <>
                <p className="px-2 pb-1 pt-3 text-xs font-medium uppercase tracking-wide text-muted">Custom</p>
                {objects.data.map((o) => (
                  <Link
                    key={o.id}
                    to="/w/$wid/o/$oid"
                    params={{ wid, oid: o.id }}
                    onClick={() => setNavOpen(false)}
                    className="flex items-center gap-2 rounded-md px-2 py-1.5 text-sm text-muted hover:bg-surface-2 hover:text-fg [&.active]:bg-accent-soft [&.active]:font-medium [&.active]:text-accent"
                  >
                    <span aria-hidden className="w-4 text-center">
                      {o.icon}
                    </span>
                    <span className="truncate">{o.plural}</span>
                  </Link>
                ))}
              </>
            ) : null}
          </nav>
          <div className="border-t border-border p-3 text-xs text-muted">
            <p className="truncate" title={me.data!.user.email}>
              {me.data!.user.name ?? me.data!.user.email}
            </p>
            <button type="button" onClick={logout} className="mt-1 underline hover:text-fg">
              Sign out
            </button>
          </div>
        </aside>
        {navOpen && <div className="fixed inset-0 z-20 bg-black/30 md:hidden" onClick={() => setNavOpen(false)} aria-hidden />}

        <div className="flex min-w-0 flex-1 flex-col">
          <header className="flex items-center gap-2 border-b border-border px-3 py-2 md:hidden">
            <Button variant="ghost" size="sm" onClick={() => setNavOpen(true)} aria-label="Open navigation">
              ☰
            </Button>
            <span className="truncate font-semibold">{ws.name}</span>
            <Button variant="ghost" size="sm" className="ml-auto" onClick={() => setPalette(true)} aria-label="Search">
              🔍
            </Button>
          </header>
          {!online && (
            <div role="status" className="border-b border-border bg-surface-2 px-4 py-2 text-sm">
              You're offline. Showing data saved on this device; changes will be sent when you reconnect (keep this tab open).
            </div>
          )}
          <main id="main" className="min-h-0 flex-1 overflow-auto">
            <Suspense fallback={<FullPageSpinner />}>
              <Outlet />
            </Suspense>
          </main>
        </div>
      </div>

      {ctx.canEdit && (
        <CreateDialog
          wid={wid}
          state={create}
          onClose={() => setCreate(null)}
          onCreated={(type, id) => {
            setCreate(null);
            if (type !== "tasks") navigate({ to: "/w/$wid/$type/$id", params: { wid, type, id } });
          }}
        />
      )}
      {palette && (
        <Suspense fallback={null}>
          <CommandPalette open={palette} onClose={() => setPalette(false)} />
        </Suspense>
      )}
    </Ctx.Provider>
  );
}
