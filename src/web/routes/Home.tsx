import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Navigate, useSearch } from "@tanstack/react-router";
import { lazy, Suspense, useEffect } from "react";
import { FullPageSpinner, QueryError } from "../components/ui";
import { api, ApiError, type Me } from "../lib/api";
import { useMe } from "../lib/hooks";

const LandingPage = lazy(() => import("./Landing").then((m) => ({ default: m.LandingPage })));

export const INVITE_KEY = "pending-invite";

type SessionProbe = ({ signed_in: true } & Me) | { signed_in: false };

/**
 * "/" renders the public Clearline landing page immediately for signed-out
 * visitors using a non-401 session probe (no console error, no spinner flash),
 * and lazy-loads LandingPage so signed-in users don't download it on /w/* boot.
 */
export function Home() {
  const { landing } = useSearch({ from: "/" });
  const qc = useQueryClient();
  const session = useQuery({
    queryKey: ["session-probe"],
    queryFn: ({ signal }) => api<SessionProbe>("/auth/session", { signal }),
    staleTime: 60_000,
    retry: false,
  });

  useEffect(() => {
    // Only when it's newer than what we have: an old probe would bring back a workspace
    // that was just deleted or left.
    const meAt = qc.getQueryState(["me"])?.dataUpdatedAt ?? 0;
    if (session.data?.signed_in && session.dataUpdatedAt > meAt) {
      qc.setQueryData<Me>(["me"], { user: session.data.user, workspaces: session.data.workspaces });
    }
  }, [session.data, session.dataUpdatedAt, qc]);

  const signedIn = Boolean(session.data?.signed_in);

  if (landing === "1") {
    return (
      <Suspense fallback={<FullPageSpinner />}>
        <LandingPage signedIn={signedIn} />
      </Suspense>
    );
  }

  if (session.data?.signed_in) {
    const pending = sessionStorage.getItem(INVITE_KEY);
    if (pending) return <Navigate to="/invite" hash={`token=${pending}`} />;
    const first = session.data.workspaces[0];
    if (!first) return <Navigate to="/onboarding" />;
    const last = localStorage.getItem("last-workspace");
    const target = session.data.workspaces.find((w) => w.id === last) ?? first;
    return <Navigate to="/w/$wid" params={{ wid: target.id }} />;
  }

  return (
    <Suspense fallback={<FullPageSpinner />}>
      <LandingPage signedIn={false} />
    </Suspense>
  );
}

/** "/app" always launches the workspace (or sends signed-out users to /login). */
export function AppLauncher() {
  const me = useMe();
  if (me.isPending) return <LoadingOrOffline />;
  if (me.error) {
    if (me.error instanceof ApiError && me.error.status === 401) return <Navigate to="/login" search={{ next: undefined, error: undefined }} />;
    if (!me.data) {
      if (!navigator.onLine) return <LoadingOrOffline />;
      return (
        <div className="mx-auto max-w-md p-8">
          <QueryError error={me.error} retry={() => me.refetch()} title="Couldn't reach Clearline" />
        </div>
      );
    }
  }
  const pending = sessionStorage.getItem(INVITE_KEY);
  if (pending) return <Navigate to="/invite" hash={`token=${pending}`} />;
  const first = me.data?.workspaces[0];
  if (!first && me.isFetching) return <FullPageSpinner />;
  if (!first) return <Navigate to="/onboarding" />;
  const last = localStorage.getItem("last-workspace");
  const target = me.data!.workspaces.find((w) => w.id === last) ?? first;
  return <Navigate to="/w/$wid" params={{ wid: target.id }} />;
}

/**
 * "Pending" (no data yet) rather than "loading": while saved offline data is
 * being restored nothing is fetching yet, and that must not look like "no
 * workspaces". Offline with nothing saved, say so instead of spinning forever.
 */
export function LoadingOrOffline() {
  if (typeof navigator !== "undefined" && !navigator.onLine) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-center text-sm text-muted">
        You're offline, and nothing from this workspace is saved on this device yet. Connect once and recently viewed pages will open offline.
      </div>
    );
  }
  return <FullPageSpinner />;
}
