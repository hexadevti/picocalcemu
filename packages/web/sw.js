// Service worker: makes the emulator work offline once it has been opened online.
// `vite build` copies this file to dist/sw.js, filling in the two placeholders below (see vite.config.ts).
//
//  - The app shell (pages, scripts, firmware, icons) is cached when the worker installs.
//  - /assets/* have a content hash in their name: served from the cache, fetched once.
//  - Everything else is network first, so a new deploy shows up on the next load; the cache answers
//    only when the network does not. SD card seed files are cached as they are fetched.
//  - /api/* (the file relay) is never touched.
//
// Cached responses keep their headers, so the page stays cross-origin isolated (COOP/COEP) offline.

const VERSION = '__SW_VERSION__';
const PRECACHE = self.__SW_PRECACHE__;

const CACHE = `picocalc-${VERSION}`;

// A response that followed a redirect cannot answer a navigation: store a plain copy.
async function clean(res) {
  if (!res.redirected) return res;
  return new Response(await res.blob(), { status: res.status, statusText: res.statusText, headers: res.headers });
}

async function precache() {
  const cache = await caches.open(CACHE);
  await Promise.all(
    PRECACHE.map(async (url) => {
      const res = await fetch(url, { cache: 'reload' });
      if (!res.ok) throw new Error(`${url}: ${res.status}`);
      // Some hosts redirect /send.html to /send: keep the copy under both names.
      if (res.redirected) await cache.put(res.url, await clean(res.clone()));
      await cache.put(url, await clean(res));
    }),
  );
}

self.addEventListener('install', (e) => {
  e.waitUntil(precache().then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    (async () => {
      for (const key of await caches.keys()) {
        if (key.startsWith('picocalc-') && key !== CACHE) await caches.delete(key);
      }
      await self.clients.claim();
    })(),
  );
});

async function fromCache(request) {
  const cache = await caches.open(CACHE);
  return (await cache.match(request)) ?? (await cache.match(request, { ignoreSearch: true }));
}

async function fromNetwork(request) {
  const res = await fetch(request);
  if (res.ok && res.status === 200) {
    const copy = await clean(res.clone());
    const cache = await caches.open(CACHE);
    await cache.put(request, copy).catch(() => {}); // a full disk must not break the page
  }
  return res;
}

async function cacheFirst(request) {
  return (await fromCache(request)) ?? fromNetwork(request);
}

async function networkFirst(request) {
  try {
    return await fromNetwork(request);
  } catch (err) {
    const hit = await fromCache(request);
    if (hit) return hit;
    throw err;
  }
}

self.addEventListener('fetch', (e) => {
  const { request } = e;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;
  if (request.headers.has('range')) return;
  e.respondWith(url.pathname.startsWith('/assets/') ? cacheFirst(request) : networkFirst(request));
});
