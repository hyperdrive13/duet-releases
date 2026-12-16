/* Duet Remote service worker: keeps the app shell (page, styles, script, icons) so the home-screen app opens to its
   own screen, with "Can't reach your PC" and Try again, even when the PC is asleep or Tailscale is off.
   Chat data (/api/) is never cached: it always comes from the PC, and needs the paired phone's sign-in. */
'use strict';
const CACHE = 'duet-remote-shell-v1';
const SHELL = ['/', '/index.html', '/app.css', '/app.js', '/manifest.json', '/icon.svg', '/icon-192.png', '/icon-512.png', '/apple-touch-icon.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;
  // Network first, so an updated Duet shows at once; the cached copy when the PC can't be reached.
  e.respondWith(
    fetch(req).then((res) => {
      if (res && res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req.mode === 'navigate' ? '/' : req, copy)).catch(() => {}); }
      return res;
    }).catch(() => caches.match(req.mode === 'navigate' ? '/' : req).then((hit) => hit || caches.match('/')).then((hit) => hit || Response.error()))
  );
});
