import { Navigate } from "@tanstack/react-router";
import { FullPageSpinner, QueryError } from "../components/ui";
import { ApiError } from "../lib/api";
import { useMe } from "../lib/hooks";

export const INVITE_KEY = "pending-invite";

/** "/" decides where you belong. Kept apart from the sign-in pages so they can load lazily. */
export function Home() {
  const me = useMe();
  if (me.isPending) return <LoadingOrOffline />;
  if (me.error) {
    // Only "not signed in" sends you to the login page; an outage shouldn't look like a logout.
    if (me.error instanceof ApiError && me.error.status === 401) return <Navigate to="/login" search={{ next: undefined, error: undefined }} />;
    if (!me.data) {
      if (!navigator.onLine) return <LoadingOrOffline />;
      return (
        <div className="mx-auto max-w-md p-8">
          <QueryError error={me.error} retry={() => me.refetch()} title="Couldn't reach the CRM" />
        </div>
      );
    }
  }
  const pending = sessionStorage.getItem(INVITE_KEY);
  if (pending) return <Navigate to="/invite" hash={`token=${pending}`} />;
  const first = me.data?.workspaces[0];
  // A copy saved for offline use can be out of date: confirm with the server before sending someone to onboarding.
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
