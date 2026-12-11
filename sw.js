// Offline support for Aqua Pals Adventure.
// Bump VERSION whenever you want every installed copy to drop its old cache.
const VERSION = 'v3';
const PREFIX = 'aqua-pals-';
const PRECACHE = `${PREFIX}precache-${VERSION}`;
const RUNTIME = `${PREFIX}runtime-${VERSION}`;
const PRECACHE_URLS = ['./', './manifest.webmanifest', './icon.svg', './icon-192.png', './apple-touch-icon.png'];
const PAGE_KEY = './';
const PAGE_TIMEOUT_MS = 3500;

// Install caches the page AND the game bundle it links to, so offline play
// never depends on the first visit staying open long enough.
self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const pre = await caches.open(PRECACHE);
    await pre.addAll(PRECACHE_URLS);
    try {
      const page = await pre.match(PAGE_KEY);
      const html = page ? await page.text() : '';
      const assets = [...html.matchAll(/(?:src|href)="(\.\/assets\/[^"]+)"/g)].map((m) => m[1]);
      if (assets.length) await (await caches.open(RUNTIME)).addAll(assets);
    } catch { /* the page's message below still fills the cache */ }
    await self.skipWaiting();
  })());
});

// Only remove THIS app's old caches: other apps on the same domain keep theirs.
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith(PREFIX) && k !== PRECACHE && k !== RUNTIME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// The page sends the files it loaded before this worker took control (game bundle, CSS, fonts).
self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || data.type !== 'cache' || !Array.isArray(data.urls)) return;
  const urls = data.urls.filter((u) => typeof u === 'string' && u.startsWith(self.location.origin));
  event.waitUntil(
    caches.open(RUNTIME).then((cache) =>
      Promise.all(urls.map((u) => cache.match(u).then((hit) => hit || cache.add(u).catch(() => undefined)))),
    ),
  );
});

// Keep the runtime cache small: drop hashed assets that the newest page no longer uses.
// NOTE: if code-splitting (import()/React.lazy) is ever added, those chunks are not named in
// index.html and would be pruned here; switch to Vite's build manifest before doing that.
async function pruneRuntime(html) {
  const cache = await caches.open(RUNTIME);
  const keys = await cache.keys();
  await Promise.all(keys.map((req) => {
    const path = new URL(req.url).pathname;
    if (!path.includes('/assets/')) return undefined;
    const file = path.split('/').pop();
    if (file && (file.endsWith('.js') || file.endsWith('.css'))) {
      if (!html.includes(file)) return cache.delete(req);
    }
    return undefined;
  }));
}

function offlinePage() {
  return caches.match(PAGE_KEY).then((r) => r || new Response('Offline', { status: 503, headers: { 'Content-Type': 'text/plain' } }));
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Pages: network first so updates arrive, but don't wait forever on weak Wi-Fi.
  if (req.mode === 'navigate') {
    const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), PAGE_TIMEOUT_MS));
    event.respondWith(
      Promise.race([fetch(req), timeout])
        .then((res) => {
          // only save good, non-redirected pages (iOS refuses redirected responses for navigations)
          if (res.ok && !res.redirected && res.type === 'basic') {
            const copy = res.clone();
            const forPrune = res.clone();
            event.waitUntil(
              caches.open(PRECACHE).then((c) => c.put(PAGE_KEY, copy))
                .then(() => forPrune.text())
                .then((html) => pruneRuntime(html))
                .catch(() => undefined),
            );
          }
          return res;
        })
        .catch(() => offlinePage()),
    );
    return;
  }

  // Hashed build files never change: cache first, no background re-download (saves mobile data).
  if (url.pathname.includes('/assets/')) {
    event.respondWith(
      caches.match(req).then((hit) => hit || fetch(req).then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open(RUNTIME).then((c) => c.put(req, copy)); }
        return res;
      })).catch(() => Response.error()),
    );
    return;
  }

  // Icons, manifest and other files: serve from cache instantly, refresh in the background.
  event.respondWith(
    caches.open(RUNTIME).then(async (cache) => {
      const cached = (await cache.match(req)) || (await caches.match(req));
      const network = fetch(req)
        .then((res) => {
          if (res && res.ok && !res.redirected) cache.put(req, res.clone());
          return res;
        })
        .catch(() => cached || Response.error());
      return cached || network;
    }),
  );
});
