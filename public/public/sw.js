const CACHE = 'clipkeep-v1';
const SHELL = ['/', '/index.html', '/manifest.webmanifest'];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE)
      .then(c => c.addAll(SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then(ks => Promise.all(
        ks.filter(k => k !== CACHE).map(k => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);

  // Never cache API calls or binary file downloads.
  // Caching /api/* would serve stale progress, stale health data, or cached
  // file-download responses to future requests — all of which must be live.
  if (u.pathname.startsWith('/api/')) return;

  // Only intercept same-origin GET requests
  if (u.origin !== location.origin || e.request.method !== 'GET') return;

  e.respondWith(
    caches.match(e.request).then(cached => {
      if (cached) return cached;
      return fetch(e.request).then(resp => {
        // Only cache successful responses for cacheable shell resources
        if (resp.status === 200 && SHELL.includes(u.pathname)) {
          const clone = resp.clone();
          caches.open(CACHE).then(cache => cache.put(e.request, clone));
        }
        return resp;
      });
    })
  );
});