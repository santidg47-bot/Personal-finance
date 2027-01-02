// Personal Finance service worker: keeps the app working without internet.
const CACHE = "pf-v5";
const CORE = ["./", "./index.html", "./manifest.webmanifest", "./icon-180.png", "./icon-192.png", "./icon-512.png"];
const EXTRA = [
  "https://cdnjs.cloudflare.com/ajax/libs/Chart.js/4.4.1/chart.umd.min.js",
  "https://fonts.googleapis.com/css2?family=Inter+Tight:wght@300;500&family=Inter:wght@400;500;600&display=swap"
];

const KEEP = [self.location.origin, "https://cdnjs.cloudflare.com", "https://fonts.googleapis.com", "https://fonts.gstatic.com"];

self.addEventListener("install", e => {
  e.waitUntil((async () => {
    const c = await caches.open(CACHE);
    await c.addAll(CORE);
    for (const u of EXTRA) {
      try { const r = await fetch(new Request(u, { mode: "no-cors" })); await c.put(u, r); } catch (err) {}
    }
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", e => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});

const timeout = (ms) => new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), ms));

self.addEventListener("fetch", e => {
  const r = e.request;
  if (r.method !== "GET") return;
  // The agenda is a separate page: never let it replace the finance app's offline copy.
  if (new URL(r.url).href.startsWith(new URL("agenda/", self.registration.scope).href)) return;
  if (r.mode === "navigate") {
    // Newest version when online (3 s max), saved copy when offline.
    e.respondWith((async () => {
      try {
        const res = await Promise.race([fetch(r), timeout(3000)]);
        const c = await caches.open(CACHE); c.put("./index.html", res.clone());
        return res;
      } catch (err) {
        return (await caches.match("./index.html")) || (await caches.match("./"));
      }
    })());
    return;
  }
  // Bank data must always be fresh and never stay in the cache: only the app's own
  // files, the chart library and the fonts are kept.
  if (!KEEP.includes(new URL(r.url).origin)) return;
  e.respondWith((async () => {
    const hit = await caches.match(r);
    if (hit) return hit;
    try {
      const res = await fetch(r);
      if (res.ok || res.type === "opaque") { const c = await caches.open(CACHE); c.put(r, res.clone()); }
      return res;
    } catch (err) { return Response.error(); }
  })());
});
