const SCOPE = new URL(self.registration.scope);
const CACHE_PREFIX = `ours-web-${encodeURIComponent(SCOPE.pathname)}-`;
// The build substitutes a content-derived version; direct development uses unversioned URLs.
const BUILD_VERSION = 'dev';
const BUILD_ASSETS = null;
const CACHE = `${CACHE_PREFIX}v2-${BUILD_VERSION}`;
// The build supplies the deployed files; the fallback supports the development server.
const ASSET_PATHS = BUILD_ASSETS || ['./index.html', './styles.css', './app.js', './storage.js', './sync.js', './sync-engine.js', './backup.js', './wx-import.js', './wx-prepare.js', './downloads.js', './releases.js', './manifest.webmanifest', './assets/icon.svg', './assets/icon-180.png', './assets/icon-192.png', './assets/icon-512.png', './assets/ours-cover.jpg', './assets/ours-supper.jpg', './assets/ours-street.jpg'];
const ASSETS = ASSET_PATHS.map(asset => BUILD_VERSION === 'dev' || asset === './index.html' ? asset : `${asset}?v=${BUILD_VERSION}`);
const ASSET_URLS = new Set(ASSETS.map(asset => new URL(asset, SCOPE).href));
// CSS and script-generated URLs can still refer to a precached file without ?v=.
const ASSET_ALIASES = new Map(ASSET_PATHS.map((asset, index) => [new URL(asset, SCOPE).href, new URL(ASSETS[index], SCOPE).href]));
const ASSET_DESTINATIONS = new Set(['script', 'style', 'image', 'font', 'manifest', 'worker', 'sharedworker']);
const INDEX_URL = new URL('./index.html', SCOPE).href;

self.addEventListener('install', event => {
  // Bypass the browser's HTTP cache when migrating an existing installation.
  const requests = ASSETS.map(asset => new Request(new URL(asset, SCOPE), { cache: 'reload' }));
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(requests)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(key => key.startsWith(CACHE_PREFIX) && key !== CACHE).map(key => caches.delete(key)))).then(() => self.clients.claim()));
});

const RELEASES_URL = new URL('./releases.json', SCOPE);
const NETWORK_TIMEOUT_MS = 4000;

async function match(cache, key) {
  return (await cache)?.match(key).catch(() => null);
}

function cacheInBackground(event, cache, key, response) {
  if (!response.ok) return;
  const copy = response.clone();
  event.waitUntil(cache.then(opened => opened?.put(key, copy)).catch(() => {}));
}

async function cacheFirst(event, cache, key) {
  const cached = await match(cache, key);
  if (cached) return cached;
  const response = await fetch(event.request);
  cacheInBackground(event, cache, key, response);
  return response;
}

async function networkFirst(event, cache, key, { store = true, checkBody = false } = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), NETWORK_TIMEOUT_MS);
  let response;
  try {
    response = await fetch(event.request, { cache: 'no-cache', signal: controller.signal });
    // Keep the deadline through the small HTML/JSON body in case the server stalls after headers.
    if (checkBody && response.ok) await response.clone().arrayBuffer();
  } catch (error) {
    const cached = await match(cache, key);
    if (cached) return cached;
    throw error;
  } finally {
    clearTimeout(timeout);
  }
  if (response.status >= 500) return await match(cache, key) || response;
  if (store) cacheInBackground(event, cache, key, response);
  return response;
}

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== SCOPE.origin || !url.pathname.startsWith(SCOPE.pathname)) return;

  const openCache = () => caches.open(CACHE).catch(() => null);
  const isIndex = url.pathname === SCOPE.pathname || url.pathname === new URL(INDEX_URL).pathname;
  if (request.mode === 'navigate' || isIndex) {
    event.respondWith(networkFirst(event, openCache(), INDEX_URL, { store: isIndex, checkBody: true }));
    return;
  }
  if (url.pathname === RELEASES_URL.pathname && !url.searchParams.has('v')) {
    event.respondWith(networkFirst(event, openCache(), RELEASES_URL.href, { checkBody: true }));
    return;
  }

  const alias = ASSET_ALIASES.get(url.href);
  const isStatic = ASSET_DESTINATIONS.has(request.destination) || url.pathname.startsWith(new URL('./assets/', SCOPE).pathname);
  const hasCurrentVersion = url.search === `?v=${BUILD_VERSION}`;
  if (BUILD_VERSION !== 'dev' && (alias || ASSET_URLS.has(url.href) || (isStatic && hasCurrentVersion))) {
    event.respondWith(cacheFirst(event, openCache(), alias || url.href));
  } else if (alias || ASSET_URLS.has(url.href) || ASSET_DESTINATIONS.has(request.destination)) {
    event.respondWith(networkFirst(event, openCache(), request));
  }
});
