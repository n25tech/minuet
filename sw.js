/*
 * Self-contained Service Worker (zero third-party CDN imports).
 * - Never intercepts or caches /api/*, /.well-known/*, or non-GET requests (keeps OAuth consent pages
 *   and authenticated API responses strictly out of CacheStorage).
 * - Network-first (3s timeout) for same-origin navigations, scripts, and styles.
 * - Stale-while-revalidate for same-origin images.
 */
const HTML_CACHE = 'html-cache';
const CODE_CACHE = 'code-cache';
const ASSET_CACHE = 'asset-cache';
const VALID_CACHES = new Set([HTML_CACHE, CODE_CACHE, ASSET_CACHE]);
const NETWORK_TIMEOUT_MS = 3000;

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter(name => !VALID_CACHES.has(name)).map(name => caches.delete(name)));
    await self.clients.claim();
  })());
});

function isCacheable(response) {
  if (!response || !response.ok || response.type !== 'basic') return false;
  const cc = (response.headers.get('Cache-Control') || '').toLowerCase();
  return !cc.includes('no-store');
}

function fetchWithTimeout(request, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Network timeout')), timeoutMs);
    fetch(request).then(
      (res) => { clearTimeout(timer); resolve(res); },
      (err) => { clearTimeout(timer); reject(err); }
    );
  });
}

async function networkFirst(request, cacheName, cacheIfNoStore = false) {
  const cache = await caches.open(cacheName);
  try {
    const response = await fetchWithTimeout(request, NETWORK_TIMEOUT_MS);
    if (response && response.ok && response.type === 'basic' && (cacheIfNoStore || isCacheable(response))) {
      cache.put(request, response.clone()).catch(() => {});
    }
    return response;
  } catch {
    const cached = await cache.match(request);
    if (cached) return cached;
    return fetch(request);
  }
}

async function staleWhileRevalidate(request, cacheName) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(request);
  const fetched = fetch(request).then((response) => {
    if (isCacheable(response)) cache.put(request, response.clone()).catch(() => {});
    return response;
  }).catch(() => cached);
  return cached || fetched;
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/.well-known/')) return;

  if (request.mode === 'navigate') {
    // Allow caching the static shell (index.html uses Cache-Control: no-store for HTTP revalidation),
    // while /api/* and /.well-known/* are excluded above so OAuth consent pages are never cached.
    event.respondWith(networkFirst(request, HTML_CACHE, true));
    return;
  }
  if (request.destination === 'script' || request.destination === 'style') {
    event.respondWith(networkFirst(request, CODE_CACHE));
    return;
  }
  if (request.destination === 'image') {
    event.respondWith(staleWhileRevalidate(request, ASSET_CACHE));
  }
});
