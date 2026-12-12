const CACHE_NAME = "workout-pwa-shell-v4";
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
      .then((cache) => cache.addAll(PRECACHE_ASSETS))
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

  // Network-first for app shell so Chrome on iOS and Home Screen PWAs pick up updates immediately
  // when online, with instant fallback to precached assets when offline at the gym.
  event.respondWith(
    fetch(req, { cache: "no-cache" })
      .then((res) => {
        if (res && res.status === 200 && res.type === "basic") {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
        }
        return res;
      })
      .catch(() => caches.match(req))
  );
});
