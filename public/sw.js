// The production build lists every file it emitted (scripts/vite-plugins.ts), including screens
// loaded on demand and the pdf.js worker.
importScripts("/sw-assets.js");
const { cache: CACHE, assets } = self.padSyncBuild;
// Every screen is the same page, index.html, served at "/": the app's router (src/main.tsx) picks the
// screen from the address. /import and /prompt only redirect to / now, so they aren't screens.
const SCREENS = ["/", "/mac-tools", "/notebook", "/cards", "/sources", "/settings", "/review", "/pencil-test", "/pencil-lab", "/doc"];
const APP_METADATA = ["/manifest.webmanifest", "/icon.png", "/apple-icon.png"];

self.addEventListener("install", event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    try {
      // Files under /assets/ are named by their content: one an earlier build already holds is the
      // same file, so it's copied rather than downloaded again. The page and app metadata aren't
      // hashed and always come fresh, so the new page names the new files.
      const previous = await Promise.all((await caches.keys())
        .filter(key => key !== CACHE && key.startsWith("padsync-build-"))
        .map(key => caches.open(key)));
      const toFetch = ["/", ...APP_METADATA];
      for (const url of assets) {
        let copy;
        for (const old of previous) {
          const hit = await old.match(url, { ignoreVary: true });
          if (hit?.ok) { copy = hit; break; }
        }
        if (copy) await cache.put(url, copy);
        else toFetch.push(url);
      }
      // addAll rejects on any failed or non-2xx response.
      await cache.addAll(toFetch.map(url => new Request(url, { cache: "reload" })));
    } catch (err) {
      // All or nothing: a failed update leaves no half-filled cache, and the previous build in use.
      await caches.delete(CACHE);
      throw err;
    }
  })());
});

self.addEventListener("activate", event => {
  // Let open notebooks finish using their build before retiring its files.
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key !== CACHE && (key === "padsync-v2" || key.startsWith("padsync-build-"))) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

// "Reload" on the page's update bar (src/components/UpdatePrompt.tsx): take over now, without
// waiting for every tab to close. The page reloads on the new build once this worker controls it.
self.addEventListener("message", event => {
  if (event.data?.type === "SKIP_WAITING") self.skipWaiting();
});

self.addEventListener("fetch", event => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== "GET" || url.origin !== self.location.origin) return;
  const page = req.mode === "navigate" && SCREENS.includes(url.pathname);
  if (!page && !APP_METADATA.includes(url.pathname) && !url.pathname.startsWith("/assets/")) return;
  // Notebook ids and other query parameters share the same page or hashed file. Restrict the lookup
  // to this build so the page and its JavaScript change together.
  event.respondWith((async () => {
    const cached = await caches.open(CACHE)
      .then(cache => cache.match(page ? "/" : url.pathname, { ignoreVary: true }))
      .catch(() => undefined);
    return cached || fetch(req);
  })());
});
