const scope = self.registration.scope;
const prefix = 'powr-shell:' + scope + ':';
const cacheName = prefix + 'BUILD_ID';
const urls = ['./', 'style.css', 'CLIENT_NAME', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png']
  .map(name => new URL(name, scope).href);
const allowed = new Set(urls);
const index = urls[0];

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(cacheName);
    await cache.addAll(urls.map(url => new Request(url, { cache: 'reload', credentials: 'omit' })));
  })());
});
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const owned = (await caches.keys()).filter(key => key.startsWith(prefix) && key !== cacheName);
    await Promise.all(owned.map(key => caches.delete(key)));
    await self.clients.claim();
  })());
});
self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  // A QR navigation can include a fragment. Never use it as a cache key.
  url.hash = '';
  const key = url.href === new URL('index.html', scope).href ? index : url.href;
  if (!allowed.has(key)) return;
  event.respondWith((async () => {
    const cached = await (await caches.open(cacheName)).match(key);
    return cached || fetch(event.request);
  })());
});
