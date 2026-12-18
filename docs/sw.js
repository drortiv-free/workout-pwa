const CACHE_NAME = "workout-pwa-shell-v10";
const NETWORK_TIMEOUT_MS = 1800;
const PRECACHE_ASSETS = [
  "./",
  "./index.html",
  "./styles.css",
  "./manifest.json",
  "./starter-plan.json",
  "./icons/icon-180.png",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./src/app.js",
  "./src/store.js",
  "./src/day-view.js",
  "./src/logging.js",
  "./src/timer.js",
  "./src/providers/provider-interface.js",
  "./src/providers/provider-registry.js",
  "./src/providers/google-sheets-gas.js",
  "./src/providers/local-demo.js",
  "./src/hr/hr-interface.js",
  "./src/hr/hr-registry.js",
  "./src/hr/google-health-v4.js",
  "./src/hr/hr-segments.js",
  "./src/hr/hr-view.js",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      // cache:"reload" bypasses the browser HTTP cache so a stale GitHub Pages copy is never precached
      .then((cache) => cache.addAll(PRECACHE_ASSETS.map((u) => new Request(u, { cache: "reload" }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

async function cacheFallback(req) {
  const hit = await caches.match(req, { ignoreSearch: true });
  if (hit) return hit;
  if (req.mode === "navigate") {
    const shell = (await caches.match("./index.html")) || (await caches.match("./"));
    if (shell) return shell;
  }
  return null;
}

async function networkFirst(req) {
  let timeoutId = null;
  const network = fetch(req, { cache: "no-cache" }).then((res) => {
    if (res && res.status === 200 && res.type === "basic") {
      const copy = res.clone();
      caches
        .open(CACHE_NAME)
        .then((cache) => cache.put(req, copy))
        .catch(() => {});
    }
    return res;
  });
  network.catch(() => {}); // avoid unhandled rejection when the timeout wins and cache answers
  const timeout = new Promise((resolve) => {
    timeoutId = setTimeout(() => resolve("timeout"), NETWORK_TIMEOUT_MS);
  });

  try {
    const winner = await Promise.race([network, timeout]);
    if (winner !== "timeout") return winner;
    // Lie-fi at the gym: serve the cached shell now, keep the network fetch updating the cache.
    const cached = await cacheFallback(req);
    if (cached) return cached;
    return await network;
  } catch {
    const cached = await cacheFallback(req);
    if (cached) return cached;
    return Response.error();
  } finally {
    clearTimeout(timeoutId);
  }
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  // NEVER intercept POST requests or cross-origin backend/HR API sync calls
  if (req.method !== "GET") {
    return;
  }
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) {
    return;
  }

  // Network-first (raced against a short timeout) so Chrome on iOS and Home Screen PWAs pick up updates
  // immediately when online, with fast fallback to precached assets when offline or on flaky gym Wi-Fi.
  event.respondWith(networkFirst(req).catch(() => Response.error()));
});
