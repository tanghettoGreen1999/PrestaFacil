const CACHE_NAME = 'prestafacil-saas-v1.1.2';
const FONT_CACHE_NAME = 'prestafacil-fonts-v1';
const MAP_TILE_CACHE = 'prestafacil-map-tiles-v1';
const MAX_MAP_TILES = 600;

const APP_SHELL = [
  './',
  './index.html',
  './version.json',
  './manifest.json',
  './icon-192.png',
  './icon-512.png',
  './icons/icon.svg',
];

async function trimCache(cacheName, maxEntries) {
  try {
    const cache = await caches.open(cacheName);
    const keys = await cache.keys();
    if (keys.length > maxEntries) {
      const excess = keys.length - maxEntries;
      await Promise.all(keys.slice(0, excess).map((k) => cache.delete(k)));
    }
  } catch {}
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) =>
        Promise.allSettled(
          APP_SHELL.map((asset) => cache.add(new Request(asset, { cache: 'reload' })).catch(() => null))
        )
      )
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k !== CACHE_NAME && k !== MAP_TILE_CACHE && k !== FONT_CACHE_NAME)
            .map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);

  // Never intercept Worker API endpoints
  if (url.pathname.startsWith('/api/')) return;

  // 0. version.json & sw.js — Always Network-first
  if (url.origin === self.location.origin && (url.pathname.endsWith('/version.json') || url.pathname.endsWith('/sw.js'))) {
    event.respondWith(
      fetch(event.request, { cache: 'no-store' })
        .then((res) => {
          if (res && res.ok && url.pathname.endsWith('/version.json')) {
            caches.open(CACHE_NAME).then((c) => c.put('./version.json', res.clone())).catch(() => {});
          }
          return res;
        })
        .catch(() => caches.match(event.request, { ignoreSearch: true }).then((h) => h || new Response('{}', { status: 503 })))
    );
    return;
  }

  // 1. Offline Map Tiles (CARTO / OSM) — Cache-first with LRU eviction cap (prevents iOS QuotaExceededError)
  if (
    url.hostname.endsWith('basemaps.cartocdn.com') ||
    url.hostname.endsWith('tile.openstreetmap.org')
  ) {
    event.respondWith(
      caches.open(MAP_TILE_CACHE).then((cache) =>
        cache.match(event.request).then((hit) => {
          if (hit) return hit;
          return fetch(event.request)
            .then((res) => {
              if (res && res.ok) {
                cache.put(event.request, res.clone()).then(() => trimCache(MAP_TILE_CACHE, MAX_MAP_TILES));
              }
              return res;
            })
            .catch(() => new Response('', { status: 503 }));
        })
      )
    );
    return;
  }

  // 2. Google Fonts only (all JS/CSS/Lucide/MapLibre are self-hosted via Vite!)
  if (url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com') {
    event.respondWith(
      caches.open(FONT_CACHE_NAME).then((cache) =>
        cache.match(event.request).then((hit) => {
          const networkPromise = fetch(event.request)
            .then((res) => {
              if (res && (res.ok || res.type === 'opaque')) cache.put(event.request, res.clone());
              return res;
            })
            .catch(() => null);
          return hit || networkPromise.then((res) => res || new Response('', { status: 503 }));
        })
      )
    );
    return;
  }

  // 3. Same-origin Vite hashed assets (/assets/*) — Cache-first (immutable)
  if (url.origin === self.location.origin && url.pathname.startsWith('/assets/')) {
    event.respondWith(
      caches.open(CACHE_NAME).then((cache) =>
        cache.match(event.request).then((hit) => {
          if (hit) return hit;
          return fetch(event.request)
            .then((res) => {
              if (res && res.status === 200) cache.put(event.request, res.clone());
              return res;
            })
            .catch(() => new Response('', { status: 503 }));
        })
      )
    );
    return;
  }

  // 4. Same-origin Navigation / index.html — Network-first with fast offline cache fallback (prevents HTML/JS version skew)
  if (url.origin === self.location.origin) {
    const isNav = event.request.mode === 'navigate' || url.pathname === '/' || url.pathname.endsWith('/index.html');
    event.respondWith(
      fetch(event.request)
        .then((res) => {
          if (res && res.status === 200) {
            caches.open(CACHE_NAME).then((c) => c.put(isNav ? './index.html' : event.request, res.clone())).catch(() => {});
          }
          return res;
        })
        .catch(() =>
          caches
            .match(isNav ? './index.html' : event.request, { ignoreSearch: true })
            .then((hit) => hit || caches.match('./index.html', { ignoreSearch: true }) || new Response('Sin conexión', { status: 503 }))
        )
    );
  }
});
