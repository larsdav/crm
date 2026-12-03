import { Link } from "@tanstack/react-router";
import { useDocumentTitle } from "../lib/title";

/** A real "not found" page for addresses that match nothing, instead of a blank screen. */
export function NotFound() {
  useDocumentTitle("Page not found");
  return (
    <main className="mx-auto max-w-md p-8 text-center">
      <p className="text-sm font-medium text-muted">404</p>
      <h1 className="mt-1 text-lg font-semibold">We couldn't find that page</h1>
      <p className="mt-2 text-sm text-muted">The link may be mistyped, or the page may have moved.</p>
      <Link to="/" className="mt-4 inline-block rounded-md bg-accent px-4 py-2 text-sm font-medium text-white">
        Go to Clearline
      </Link>
    </main>
  );
}

/** A workspace address you aren't (or are no longer) a member of. */
export function NoWorkspaceAccess({ workspaces }: { workspaces: { id: string; name: string }[] }) {
  useDocumentTitle("No access");
  return (
    <main className="mx-auto max-w-md p-8 text-center" data-testid="no-access">
      <h1 className="text-lg font-semibold">You don't have access to this workspace</h1>
      <p className="mt-2 text-sm text-muted">It may have been deleted, or you may have been removed from it. Ask an admin of the workspace to invite you.</p>
      {workspaces.length > 0 ? (
        <ul className="mt-4 space-y-2">
          {workspaces.map((w) => (
            <li key={w.id}>
              <Link to="/w/$wid" params={{ wid: w.id }} className="block rounded-md border border-border px-4 py-2 text-sm hover:border-accent">
                Open {w.name}
              </Link>
            </li>
          ))}
        </ul>
      ) : (
        <Link to="/onboarding" className="mt-4 inline-block rounded-md bg-accent px-4 py-2 text-sm font-medium text-white">
          Create a workspace
        </Link>
      )}
    </main>
  );
}
