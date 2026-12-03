import { unavailableReason } from "../lib/publicErrors";
export { publicRetry } from "../lib/publicErrors";

export function PublicUnavailable({ error, what, goneText, onRetry }: { error: unknown; what: string; goneText: string; onRetry: () => void }) {
  const reason = unavailableReason(error);
  return (
    <main className="flex min-h-full items-center justify-center bg-surface p-6">
      <div role="alert" data-reason={reason} className="max-w-md rounded-xl border border-border bg-bg p-6 text-center shadow-sm">
        <h1 className="text-lg font-semibold">{reason === "gone" ? `${what} unavailable` : `Couldn't load this ${what.toLowerCase()}`}</h1>
        <p className="mt-2 text-sm text-muted">
          {reason === "gone"
            ? goneText
            : reason === "busy"
              ? "Too many requests just now. Wait a minute, then try again."
              : typeof navigator !== "undefined" && !navigator.onLine
                ? "You appear to be offline. Check your connection, then try again."
                : "Something went wrong on our side, not with your link. Try again in a moment."}
        </p>
        {reason !== "gone" && (
          <button type="button" onClick={onRetry} className="mt-4 rounded-md bg-accent px-4 py-2 text-sm font-medium text-white">
            Try again
          </button>
        )}
      </div>
    </main>
  );
}
