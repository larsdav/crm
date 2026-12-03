import { MutationCache, onlineManager, QueryCache, QueryClient } from "@tanstack/react-query";
import { PersistQueryClientProvider } from "@tanstack/react-query-persist-client";
import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ConfirmProvider, ToastProvider } from "./components/ui";
import { ApiError } from "./lib/api";
import { router } from "./router";
import { registerOfflineMutations } from "./lib/offlineMutations";
import { applyTheme } from "./lib/theme";
import { clearOfflineData, PERSIST_MAX_AGE, persister, registerServiceWorker, shouldPersist } from "./lib/offline";
import { AppErrorBoundary } from "./components/AppErrorBoundary";
import { installErrorReporting } from "./lib/errorReporting";
import "./styles.css";

installErrorReporting();

const isPublicPath = (p: string) =>
  p === "/" ||
  p.startsWith("/login") ||
  p.startsWith("/auth/") ||
  p.startsWith("/invite") ||
  p.startsWith("/q/") ||
  p.startsWith("/f/") ||
  p.startsWith("/book/") ||
  p.startsWith("/legal/") ||
  p === "/privacy" ||
  p === "/terms";

const onAuthError = (err: unknown) => {
  if (err instanceof ApiError && err.status === 401 && !isPublicPath(location.pathname)) {
    queryClient.clear();
    void clearOfflineData();
    router.navigate({ to: "/login", search: { next: location.pathname + location.search, error: undefined } });
  }
};

// TanStack Query assumes "online" at startup and only listens for changes; a page opened offline must start offline.
onlineManager.setOnline(navigator.onLine);

const queryClient = new QueryClient({
  queryCache: new QueryCache({ onError: onAuthError }),
  mutationCache: new MutationCache({ onError: onAuthError }),
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      // Saved data must outlive the default 5-minute cache to be useful offline.
      gcTime: PERSIST_MAX_AGE,
      refetchOnWindowFocus: true,
      retry: (count, err) => !(err instanceof ApiError && err.status < 500) && count < 2,
    },
  },
});
// Functions for edits saved while offline, so they can be sent after a reload.
registerOfflineMutations(queryClient);
applyTheme();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <AppErrorBoundary>
    <PersistQueryClientProvider
      client={queryClient}
      persistOptions={{ persister, maxAge: PERSIST_MAX_AGE, buster: __BUILD_ID__, dehydrateOptions: { shouldDehydrateQuery: shouldPersist } }}
      // Send edits made offline (kept across reloads), then refresh: saved data is only a stand-in.
      onSuccess={async () => {
        if (!navigator.onLine) return;
        await queryClient.resumePausedMutations().catch(() => {});
        queryClient.invalidateQueries();
      }}
    >
      <ToastProvider>
        <ConfirmProvider>
          <RouterProvider router={router} context={{ queryClient }} />
        </ConfirmProvider>
      </ToastProvider>
    </PersistQueryClientProvider>
    </AppErrorBoundary>
  </StrictMode>,
);

registerServiceWorker();

// After a deploy, an open tab can ask for a page chunk from the previous build that no longer
// exists. Vite reports it here; reload once to pick up the new build (guarded against loops).
window.addEventListener("vite:preloadError", (event) => {
  const last = Number(sessionStorage.getItem("preload-reload") ?? 0);
  if (Date.now() - last < 60_000 || !navigator.onLine) return; // let RouteError explain instead
  event.preventDefault();
  sessionStorage.setItem("preload-reload", String(Date.now()));
  window.location.reload();
});
