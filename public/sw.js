/*
 * Offline support: caches the app shell and hashed assets, never API responses.
 * Recently viewed workspace data is kept in IndexedDB and cleared on sign-out.
 */
const SHELL = "clearline-shell-v3";
const ASSETS = "clearline-assets-v2";
const MAX_ASSETS = 140;

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(SHELL).then((c) => c.addAll(["/", "/app", "/theme.js", "/favicon.svg", "/manifest.webmanifest"])));
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== SHELL && k !== ASSETS).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith("/api/")) return;

  // Page loads: network first (fresh deploys), fall back to the cached shell offline.
  if (req.mode === "navigate") {
    const shellKey = url.pathname.startsWith("/w/") || url.pathname === "/app" ? "/app" : "/";
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) caches.open(SHELL).then((c) => c.put(shellKey, res.clone()));
          return res;
        })
        .catch(() =>
          caches
            .match(shellKey)
            .then((r) => r || caches.match("/"))
            .then((r) => r || new Response("Offline", { status: 503 })),
        ),
    );
    return;
  }

  // Hashed build files never change: cache first.
  if (url.pathname.startsWith("/assets/")) {
    event.respondWith(
      caches.match(req).then(
        (hit) =>
          hit ||
          fetch(req).then((res) => {
            if (res.ok) {
              const copy = res.clone();
              caches.open(ASSETS).then(async (c) => {
                await c.put(req, copy);
                const keys = await c.keys();
                for (const k of keys.slice(0, Math.max(0, keys.length - MAX_ASSETS))) await c.delete(k);
              });
            }
            return res;
          }),
      ),
    );
  }
});
