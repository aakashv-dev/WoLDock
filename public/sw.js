'use strict';

/**
 * WoLDock service worker.
 *
 * Network-first for the app shell so an updated UI is picked up as soon as the
 * server is reachable, with the cached copy as an offline fallback. API calls
 * are never cached — stale machine status would be worse than no status.
 */

const CACHE = 'woldock-shell-v2';

const SHELL = [
  './styles.css',
  './app.js',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting())
      .catch(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  // Never cache API responses, and never cache the login screen or a request
  // that was redirected to it.
  if (url.pathname.startsWith('/api/')) return;
  if (url.pathname.startsWith('/login')) return;

  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response.ok && !response.redirected) {
          const copy = response.clone();
          caches.open(CACHE).then((cache) => cache.put(request, copy)).catch(() => {});
        }
        return response;
      })
      .catch(async () => {
        const cached = await caches.match(request);
        if (cached) return cached;
        return (await caches.match('./index.html')) || Response.error();
      }),
  );
});
