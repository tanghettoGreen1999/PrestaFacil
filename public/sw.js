const CACHE_NAME = 'prestafacil-saas-v6.1';
const APP_SHELL = [
  './',
  './index.html',
  './manifest.json',
  './icons/icon.svg',
  './css/tokens.css',
  './css/components.css',
  './css/views.css',
  './js/utils.js',
  './js/db.js',
  './js/api.js',
  './js/ui.js',
  './js/ticket.js',
  './js/map.js',
  './js/views/dossier.js',
  './js/views/collector.js',
  './js/views/admin.js',
  './js/views/superadmin.js',
  './js/app.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  // Never cache authenticated API calls or private R2 media in Service Worker cache
  if (url.pathname.startsWith('/api/') || event.request.method !== 'GET') return;

  // Network-first with offline shell fallback for same-origin static assets
  if (url.origin === self.location.origin) {
    event.respondWith(
      fetch(event.request)
        .then((res) => {
          if (res && res.status === 200) {
            const clone = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(event.request, clone));
          }
          return res;
        })
        .catch(() => caches.match(event.request).then((hit) => hit || caches.match('./index.html')))
    );
  }
});
