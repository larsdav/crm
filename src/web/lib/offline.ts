/**
 * Offline support for the browser: recently viewed workspace data is kept in
 * IndexedDB (for 24 hours) so pages still open when the app starts without a
 * connection. It's
 * removed on sign-out. While offline, edits wait and are sent on reconnect.
 */
import { createAsyncStoragePersister } from "@tanstack/query-async-storage-persister";
import type { Query } from "@tanstack/react-query";
import { del, get, set } from "idb-keyval";
import { useSyncExternalStore } from "react";

const KEY = "crm-query-cache";
export const PERSIST_MAX_AGE = 24 * 60 * 60 * 1000;

const storePersister = createAsyncStoragePersister({
  storage: { getItem: (k) => get(k), setItem: (k, v) => set(k, v), removeItem: (k) => del(k) },
  key: KEY,
  throttleTime: 2000,
});

/**
 * Always saves. Saved *pages* are only restored when the app starts without a connection (online,
 * pages load fresh: no day-old data flashing up). Edits made offline that weren't sent yet are
 * restored either way, so a reload doesn't lose them; main.tsx sends them once restored.
 */
export const persister: typeof storePersister = {
  ...storePersister,
  restoreClient: async () => {
    const saved = await storePersister.restoreClient();
    if (!saved || !navigator.onLine) return saved;
    const mutations = saved.clientState.mutations ?? [];
    return mutations.length ? { ...saved, clientState: { ...saved.clientState, queries: [] } } : undefined;
  },
};

/** Only successful workspace and profile reads are kept; never search, directory or report runs. */
export function shouldPersist(query: Query): boolean {
  if (query.state.status !== "success") return false;
  const [scope, , kind] = query.queryKey as unknown[];
  if (scope === "me") return true;
  if (scope !== "w") return false;
  return !["directory", "reports", "search", "palette"].includes(String(kind));
}

/** Forget everything saved in this browser (sign-out, account deletion). */
export async function clearOfflineData(): Promise<void> {
  try {
    await del(KEY);
  } catch {
    // IndexedDB can be unavailable (private mode): nothing was saved then.
  }
  // Unsent note drafts are this person's too: they don't stay on a shared device after sign-out.
  try {
    for (const k of Object.keys(localStorage)) if (k.startsWith("clearline-draft:")) localStorage.removeItem(k);
  } catch {
    // Storage blocked: nothing was kept.
  }
}

const subscribe = (cb: () => void) => {
  window.addEventListener("online", cb);
  window.addEventListener("offline", cb);
  return () => {
    window.removeEventListener("online", cb);
    window.removeEventListener("offline", cb);
  };
};
export const useOnline = () => useSyncExternalStore(subscribe, () => navigator.onLine, () => true);

export function registerServiceWorker() {
  if (!import.meta.env.PROD || !("serviceWorker" in navigator)) return;
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => undefined);
  });
}
