/**
 * Sends errors from this browser tab to /api/client-errors so a page that breaks for people is
 * visible in the logs. Best effort: a few reports per page load, duplicates dropped, never throws.
 */
type Kind = "error" | "unhandledrejection" | "boundary" | "route";

const MAX_PER_LOAD = 5;
const seen = new Set<string>();
let sent = 0;

function describe(error: unknown): { message: string; stack?: string } {
  if (error instanceof Error) return { message: `${error.name}: ${error.message}`.slice(0, 1000), stack: error.stack?.slice(0, 6000) };
  if (typeof error === "string") return { message: error.slice(0, 1000) };
  try {
    return { message: JSON.stringify(error).slice(0, 1000) };
  } catch {
    return { message: String(error).slice(0, 1000) };
  }
}

/** Errors that are expected and already explained on screen (offline, signed out, a 4xx answer). */
function isNoise(error: unknown): boolean {
  if (typeof navigator !== "undefined" && !navigator.onLine) return true;
  const status = (error as { status?: unknown } | null)?.status;
  if (typeof status === "number" && status < 500) return true;
  const message = error instanceof Error ? error.message : String(error ?? "");
  // Browser extensions and cross-origin scripts report as this, with nothing to act on.
  return message === "Script error." || /ResizeObserver loop/.test(message) || (error instanceof DOMException && error.name === "AbortError");
}

export function reportClientError(error: unknown, kind: Kind, componentStack?: string): void {
  try {
    if (isNoise(error) || sent >= MAX_PER_LOAD) return;
    const { message, stack: errorStack } = describe(error);
    const stack = componentStack ? `${errorStack ?? ""}\n--- components:${componentStack}`.slice(0, 6000) : errorStack;
    const key = `${kind}:${message}`;
    if (seen.has(key)) return;
    seen.add(key);
    sent++;
    const body = JSON.stringify({ kind, message, stack, url: location.pathname, build: typeof __BUILD_ID__ === "string" ? __BUILD_ID__ : undefined });
    void fetch("/api/client-errors", { method: "POST", headers: { "content-type": "application/json" }, body, keepalive: true, credentials: "same-origin" }).catch(() => {});
  } catch {
    // Reporting must never cause a second error.
  }
}

export function installErrorReporting(): void {
  window.addEventListener("error", (e) => reportClientError(e.error ?? e.message, "error"));
  window.addEventListener("unhandledrejection", (e) => reportClientError(e.reason, "unhandledrejection"));
}

/** Test hook: start a fresh page load's budget. */
export function resetErrorReporting(): void {
  seen.clear();
  sent = 0;
}
