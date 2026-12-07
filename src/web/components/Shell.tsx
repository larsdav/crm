import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, Navigate, Outlet, useNavigate, useParams } from "@tanstack/react-router";
import { createContext, lazy, Suspense, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { Role } from "../lib/api";
import { api, ApiError } from "../lib/api";
import { invalidateRecords, useFeatures, useHotkey, useLiveUpdates, useMe, useObjects } from "../lib/hooks";
import { clearOfflineData, useOnline } from "../lib/offline";
import { LoadingOrOffline } from "../routes/Home";
import { LegalLinks } from "./LegalFooter";
import { NotificationsBell } from "./NotificationsBell";
import type { CreateType } from "./RecordForms";
import { WorkspaceShortcuts } from "./Shortcuts";
import {
  IconBarChart,
  IconBuilding,
  IconCheckSquare,
  IconCompass,
  IconLayers,
  IconMenu,
  IconSearch,
  IconSettings,
  IconSun,
  IconTable,
  IconUsers,
  IconX,
} from "./Icons";
import { NoWorkspaceAccess } from "./NotFound";
import { Button, cx, FullPageSpinner, QueryError, useToast } from "./ui";

const DESKTOP = "(min-width: 768px)";
/** True from Tailwind's md breakpoint up, where the sidebar is always visible. */
function useIsDesktop() {
  return useSyncExternalStore(
    (cb) => {
      const m = window.matchMedia(DESKTOP);
      m.addEventListener("change", cb);
      return () => m.removeEventListener("change", cb);
    },
    () => window.matchMedia(DESKTOP).matches,
  );
}

const CommandPalette = lazy(() => import("./CommandPalette").then((m) => ({ default: m.CommandPalette })));
const CreateDialog = lazy(() => import("./RecordForms").then((m) => ({ default: m.CreateDialog })));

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

const NAV = [
  { to: "/w/$wid", label: "Today", Icon: IconSun, exact: true },
  { to: "/w/$wid/people", label: "People", Icon: IconUsers },
  { to: "/w/$wid/companies", label: "Companies", Icon: IconBuilding },
  { to: "/w/$wid/find", label: "Find companies", Icon: IconCompass },
  { to: "/w/$wid/deals", label: "Deals", Icon: IconLayers },
  { to: "/w/$wid/tasks", label: "Tasks", Icon: IconCheckSquare },
  { to: "/w/$wid/dashboard", label: "Dashboard", Icon: IconBarChart },
  { to: "/w/$wid/reports", label: "Reports", Icon: IconTable },
  { to: "/w/$wid/settings", label: "Settings", Icon: IconSettings },
] as const;

export function Shell() {
  const { wid } = useParams({ from: "/w/$wid" });
  const me = useMe();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [create, setCreate] = useState<{ type: CreateType; defaults?: Record<string, unknown> } | null>(null);
  const [palette, setPalette] = useState(false);
  const [navOpen, setNavOpen] = useState(false);
  const toast = useToast();
  const isDesktop = useIsDesktop();
  const drawerHidden = !isDesktop && !navOpen;
  const navRef = useRef<HTMLElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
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

  const ws = me.data?.workspaces.find((w) => w.id === wid);
  useLiveUpdates(wid, me.data?.user.id, Boolean(ws && online));
  const objects = useObjects(wid);
  // Warm the feature flags once per workspace so AI panels don't pop in after their page has rendered.
  useFeatures(wid);
  const sampleQ = useQuery({
    queryKey: ["w", wid, "sample-data"],
    queryFn: () => api<{ has_sample_data: boolean }>(`/w/${wid}/sample-data`),
    enabled: Boolean(ws),
    staleTime: Infinity,
  });
  const [bannerDismissed, setBannerDismissed] = useState(false);
  const clearSample = useMutation({
    mutationFn: () => api<{ removed: number }>(`/w/${wid}/sample-data`, { method: "DELETE" }),
    onSuccess: (r) => {
      qc.invalidateQueries({ queryKey: ["w", wid, "sample-data"] });
      invalidateRecords(qc, wid);
      toast({ message: `Cleared ${r.removed} sample records`, tone: "info" });
    },
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });
  useEffect(() => {
    try {
      localStorage.setItem("last-workspace", wid);
    } catch {
      // Storage can be unavailable (private mode, quota); remembering the workspace is optional.
    }
  }, [wid]);
  const openPalette = useCallback(() => setPalette(true), []);
  useHotkey(isPalette, openPalette);
  const canCreate = !!ws && ws.role !== "viewer";
  const openCreatePerson = useCallback(() => setCreate({ type: "people" }), []);

  // Mobile drawer: Escape closes it, focus moves in when it opens and back to the menu button when it closes.
  const closeNav = useCallback(() => {
    setNavOpen(false);
    menuButton.current?.focus();
  }, []);
  useEffect(() => {
    if (!navOpen || isDesktop) return;
    navRef.current?.querySelector<HTMLElement>("a")?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !document.querySelector("dialog[open]")) closeNav();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [navOpen, isDesktop, closeNav]);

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

  useEffect(() => {
    if (me.error instanceof ApiError && me.error.status === 401) {
      qc.clear();
      void clearOfflineData();
    }
  }, [me.error, qc]);

  if (me.isPending) return <LoadingOrOffline />;
  if (me.error) {
    // Only a 401 means "signed out". Anything else is an outage: keep using a saved copy if there is one.
    if (me.error instanceof ApiError && me.error.status === 401) return <Navigate to="/login" search={{ next: location.pathname + location.search, error: undefined }} />;
    if (!me.data) {
      if (!navigator.onLine) return <LoadingOrOffline />;
      return (
        <div className="mx-auto max-w-md p-8">
          <QueryError error={me.error} retry={() => me.refetch()} title="Couldn't reach the CRM" />
        </div>
      );
    }
  }
  // The workspace may be missing only from an out-of-date saved copy: wait for the fresh list.
  if ((!ctx || !ws) && me.isFetching) return <FullPageSpinner />;
  if (!ctx || !ws) return <NoWorkspaceAccess workspaces={me.data?.workspaces ?? []} />;

  const logout = async () => {
    try {
      await api("/auth/logout", { method: "POST" });
    } catch (e) {
      toast({ message: e instanceof ApiError ? e.message : "Couldn't sign out. Check your connection and try again.", tone: "error" });
      return;
    }
    qc.clear();
    await clearOfflineData();
    navigate({ to: "/login", search: { next: undefined, error: undefined } });
  };

  return (
    <Ctx.Provider value={ctx}>
      <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:left-2 focus:top-2 focus:z-50 focus:rounded focus:bg-bg focus:p-2">
        Skip to content
      </a>
      <div className="flex h-full min-h-0 h-dvh overflow-x-clip">
        <aside
          id="app-nav"
          // Off-screen on small screens: keep it out of the tab order and the accessibility tree.
          inert={drawerHidden}
          className={cx(
            "fixed inset-y-0 left-0 z-30 flex w-60 flex-col border-r border-border bg-surface transition-transform md:static md:translate-x-0",
            navOpen ? "translate-x-0" : "-translate-x-full",
          )}
        >
          <div className="flex items-center gap-1 border-b border-border p-3">
            <label className="sr-only" htmlFor="ws-switch">
              Workspace
            </label>
            <select
              id="ws-switch"
              className="h-9 min-w-0 flex-1 truncate rounded-md bg-transparent px-1 text-sm font-semibold hover:bg-surface-2"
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
            {isDesktop && <NotificationsBell wid={wid} align="left" />}
            <Button variant="ghost" className="w-9 shrink-0 px-0 md:hidden" onClick={closeNav} aria-label="Close navigation">
              <IconX size={16} />
            </Button>
          </div>
          <div className="flex items-center gap-1.5 p-3">
            <button
              type="button"
              onClick={() => setPalette(true)}
              className="flex h-9 min-w-0 flex-1 items-center justify-between rounded-md border border-border bg-bg px-2.5 text-sm text-muted hover:border-accent"
            >
              <span className="truncate">Search…</span>
              <kbd className="rounded bg-surface-2 px-1 text-xs">⌘K</kbd>
            </button>
            {ctx.canEdit && (
              <Button
                variant="primary"
                className="h-9 shrink-0 px-2.5"
                title="Quick add (C)"
                aria-label="Quick add"
                onClick={() => setCreate({ type: "people" })}
              >
                +
              </Button>
            )}
          </div>
          <nav ref={navRef} aria-label="Main" className="min-h-0 flex-1 space-y-0.5 overflow-y-auto px-3">
            {NAV.map((n) => (
              <Link
                key={n.to}
                to={n.to}
                params={{ wid }}
                activeOptions={{ exact: "exact" in n }}
                onClick={() => setNavOpen(false)}
                className="flex items-center gap-2 rounded-md px-2 py-1.5 text-sm text-muted hover:bg-surface-2 hover:text-fg [&.active]:bg-accent-soft [&.active]:font-medium [&.active]:text-accent"
              >
                <n.Icon size={15} />
                {n.label}
              </Link>
            ))}
            {objects.data?.length ? (
              // Arrives after the fixed links (it's last, so nothing below it moves): fade it in rather than pop.
              <div data-nav-custom className="space-y-0.5 motion-safe:animate-fade-in">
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
              </div>
            ) : null}
          </nav>
          <div className="border-t border-border p-3 text-xs text-muted">
            <p className="truncate" title={me.data!.user.email}>
              {me.data!.user.name ?? me.data!.user.email}
            </p>
            <div className="mt-1 flex items-center justify-between gap-2">
              <button type="button" onClick={logout} className="-mx-1 rounded px-1 py-1 underline hover:text-fg">
                Sign out
              </button>
              <Link to="/" search={{ landing: "1" }} className="text-[11px] text-muted hover:text-fg">
                Clearline
              </Link>
            </div>
          </div>
        </aside>
        {navOpen && <div className="fixed inset-0 z-20 bg-black/30 md:hidden" onClick={closeNav} aria-hidden />}

        <div className="flex min-w-0 flex-1 flex-col">
          <header className="flex items-center gap-2 border-b border-border px-3 py-2 md:hidden">
            <Button ref={menuButton} variant="ghost" className="w-10 px-0" onClick={() => setNavOpen(true)} aria-label="Open navigation" aria-expanded={navOpen} aria-controls="app-nav">
              <IconMenu size={18} />
            </Button>
            <span className="truncate font-semibold">{ws.name}</span>
            <div className="ml-auto flex items-center gap-1">
              {!isDesktop && <NotificationsBell wid={wid} align="right" />}
              <Button variant="ghost" className="w-10 px-0" onClick={() => setPalette(true)} aria-label="Search">
                <IconSearch size={17} />
              </Button>
            </div>
          </header>
          {!online && (
            <div role="status" className="flex items-center gap-2 border-b border-amber-500/30 bg-amber-500/10 px-4 py-2 text-xs text-amber-950 dark:text-amber-200">
              <span className="inline-block h-2 w-2 shrink-0 rounded-full bg-amber-500" aria-hidden />
              <span>
                You're offline — browsing saved data on this device. Field edits, notes and completed tasks are kept here and sent when you reconnect.
              </span>
            </div>
          )}
          {sampleQ.data?.has_sample_data && !bannerDismissed && (
            // Floats over the page rather than pushing it down: it appears after the page has drawn.
            <div
              role="status"
              className="fixed bottom-4 left-1/2 z-30 flex w-[min(calc(100%-2rem),36rem)] -translate-x-1/2 flex-wrap items-center gap-2 rounded-[var(--radius-card)] border border-accent/25 bg-bg px-4 py-2 text-xs shadow-lg md:left-[calc(50%+120px)]"
            >
              <span>Exploring with sample companies, deals, quotes &amp; tasks.</span>
              {ctx.isAdmin && (
                <Button size="sm" loading={clearSample.isPending} onClick={() => clearSample.mutate()}>
                  Clear sample data
                </Button>
              )}
              <button type="button" className="ml-auto text-muted hover:text-fg" onClick={() => setBannerDismissed(true)} aria-label="Dismiss banner">
                ✕
              </button>
            </div>
          )}
          <main id="main" className="min-h-0 flex-1 overflow-auto">
            <Suspense fallback={<FullPageSpinner />}>
              <Outlet />
            </Suspense>
          </main>
          <footer className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-t border-border bg-bg px-4 py-2 text-[11px] text-muted print:hidden">
            <span>© {new Date().getFullYear()} Clearline</span>
            <LegalLinks compact />
          </footer>
        </div>
      </div>

      {ctx.canEdit && create && (
        <Suspense fallback={null}>
          <CreateDialog
            wid={wid}
            state={create}
            onClose={() => setCreate(null)}
            onCreated={(type, id) => {
              setCreate(null);
              if (type !== "tasks") navigate({ to: "/w/$wid/$type/$id", params: { wid, type, id } });
            }}
          />
        </Suspense>
      )}
      <WorkspaceShortcuts wid={wid} onSearch={openPalette} onCreate={canCreate ? openCreatePerson : undefined} />
      {palette && (
        <Suspense fallback={null}>
          <CommandPalette open={palette} onClose={() => setPalette(false)} />
        </Suspense>
      )}
    </Ctx.Provider>
  );
}
