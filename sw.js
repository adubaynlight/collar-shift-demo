// Collar Shift demo service worker: lets the installed app open offline.
// Pages and data: network first (pages always ask the server whether they changed, so a new publish shows at once),
// cached copy when offline. Hashed build files: cache first.
const CACHE = 'collar-shift-v2';
const OFFLINE = new URL('offline/', self.registration.scope).href;
self.addEventListener('install', (e) => {
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll([self.registration.scope, OFFLINE])).catch(() => {}));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  // The live service's answers are personal: never keep them.
  if (url.pathname.startsWith('/api/')) return;
  if (req.method !== 'GET' || url.origin !== self.location.origin || !url.href.startsWith(self.registration.scope)) return;
  if (url.pathname.includes('/_next/static/')) {
    e.respondWith(caches.match(req).then((hit) => hit || fetch(req).then((res) => { if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); } return res; })));
    return;
  }
  // A navigation Request cannot be copied with new options, so pages are fetched by URL with cache: 'no-cache'.
  const fresh = req.mode === 'navigate' ? fetch(req.url, { cache: 'no-cache', credentials: 'same-origin' }) : fetch(req);
  e.respondWith(fresh.then((res) => {
    if (res.ok || res.status === 404) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); }
    return res;
  }).catch(() => caches.match(req, { ignoreSearch: req.mode === 'navigate' }).then((hit) => hit || (req.mode === 'navigate' ? caches.match(OFFLINE) : Response.error()))));
});
