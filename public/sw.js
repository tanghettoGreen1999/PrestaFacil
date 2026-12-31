const CACHE_NAME = 'prestafacil-saas-v1.0.0.13';
const CDN_CACHE_NAME = 'prestafacil-cdn-v1';
const MAP_TILE_CACHE = 'prestafacil-map-tiles-v1';

const APP_SHELL = [
  './',
  './index.html',
  './version.json',
  './manifest.json',
  './icon-192.png',
  './icon-512.png',
  './icons/icon.svg',
  './js/platform-adapter.js',
  './js/cf-bridge.js',
  './js/cf-roles.js',
];

const CACHEABLE_CDN_HOSTS = [
  'cdn.tailwindcss.com',
  'unpkg.com',
  'cdn.jsdelivr.net',
  'fonts.googleapis.com',
  'fonts.gstatic.com',
];

const CDN_WARM_URLS = [
  'https://cdn.tailwindcss.com',
  'https://unpkg.com/lucide@latest',
  'https://unpkg.com/maplibre-gl@3.6.2/dist/maplibre-gl.css',
  'https://unpkg.com/maplibre-gl@3.6.2/dist/maplibre-gl.js',
  'https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800;900&display=swap',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    Promise.all([
      caches.open(CACHE_NAME).then((cache) =>
        Promise.allSettled(
          APP_SHELL.map((asset) =>
            cache.add(new Request(asset, { cache: 'reload' })).catch(() => null)
          )
        )
      ),
      caches.open(CDN_CACHE_NAME).then((cache) =>
        Promise.allSettled(
          CDN_WARM_URLS.map((u) =>
            fetch(new Request(u, { mode: 'cors' }))
              .catch(() => fetch(new Request(u, { mode: 'no-cors' })))
              .then((res) => (res && (res.ok || res.type === 'opaque') ? cache.put(u, res) : null))
              .catch(() => null)
          )
        )
      ),
    ]).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k !== CACHE_NAME && k !== MAP_TILE_CACHE && k !== CDN_CACHE_NAME)
            .map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);

  // Never intercept Worker API endpoints
  if (url.pathname.startsWith('/api/')) return;

  // 0. version.json & sw.js — Always Network-first so app updater checks authoritative remote version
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

  // 1. Offline Map Tiles (CARTO / OSM) — Cache-first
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
              if (res && res.ok) cache.put(event.request, res.clone());
              return res;
            })
            .catch(() => new Response('', { status: 503 }));
        })
      )
    );
    return;
  }

  // 2. Critical UI CDN dependencies (Tailwind, Lucide, MapLibre, Fonts) — Cache-first + background refresh
  if (CACHEABLE_CDN_HOSTS.some((h) => url.hostname === h || url.hostname.endsWith('.' + h))) {
    event.respondWith(
      caches.open(CDN_CACHE_NAME).then((cache) =>
        cache.match(event.request).then((hit) => {
          const networkPromise = fetch(event.request)
            .then((res) => {
              if (res && (res.ok || res.type === 'opaque')) {
                cache.put(event.request, res.clone());
              }
              return res;
            })
            .catch(() => null);
          return hit || networkPromise.then((res) => res || new Response('', { status: 503 }));
        })
      )
    );
    return;
  }

  // 3. Same-Origin App Shell (Safari iOS offline-first launch!)
  // Serves cached shell immediately (0 network wait when offline!) and updates in background when online.
  if (url.origin === self.location.origin) {
    const isNav = event.request.mode === 'navigate' || url.pathname === '/' || url.pathname.endsWith('/index.html');

    event.respondWith(
      caches.open(CACHE_NAME).then((cache) =>
        cache.match(isNav ? './index.html' : event.request, { ignoreSearch: true }).then((hit) => {
          const networkUpdate = fetch(event.request)
            .then((res) => {
              if (res && res.status === 200) {
                cache.put(isNav ? './index.html' : event.request, res.clone());
              }
              return res;
            })
            .catch(() => null);

          if (hit) {
            event.waitUntil(networkUpdate);
            return hit;
          }

          return networkUpdate.then(
            (res) => res || cache.match('./index.html', { ignoreSearch: true }) || new Response('Sin conexión', { status: 503 })
          );
        })
      )
    );
  }
});
