import type { ErrorComponentProps } from "@tanstack/react-router";
import { useEffect } from "react";
import { reportClientError } from "../lib/errorReporting";
import { Button } from "./ui";

/** A chunk that no longer exists (an older build's file after a deploy) or couldn't download offline. */
const isChunkError = (e: unknown) =>
  e instanceof Error && /dynamically imported module|Importing a module script failed|Failed to fetch|error loading dynamically imported/i.test(e.message);

/**
 * Shown when a page fails to render or load, instead of the router's bare "Something went
 * wrong!". The rest of the app (sidebar, other pages) keeps working, and there is a way out.
 */
export function RouteError({ error, reset }: ErrorComponentProps) {
  const chunk = isChunkError(error);
  const offline = typeof navigator !== "undefined" && !navigator.onLine;
  // A missing chunk after a deploy is expected and fixed by reloading; anything else is a bug.
  useEffect(() => {
    if (!chunk) reportClientError(error, "route");
  }, [error, chunk]);
  return (
    <div role="alert" className="mx-auto max-w-md p-8 text-center">
      <h1 className="text-lg font-semibold">{chunk ? (offline ? "This page isn't saved on this device" : "A new version is available") : "Something went wrong on this page"}</h1>
      <p className="mt-2 text-sm text-muted">
        {chunk
          ? offline
            ? "Connect to the internet to open it. Pages you've visited recently still work offline."
            : "Reload to get the latest version of Clearline."
          : "Try again. If it keeps happening, reload the page."}
      </p>
      <div className="mt-4 flex justify-center gap-2">
        {!chunk && <Button onClick={reset}>Try again</Button>}
        <Button variant="primary" onClick={() => window.location.reload()}>
          Reload
        </Button>
      </div>
    </div>
  );
}
