/* ==========================================================================
   G4F Chat service worker
   Minimal precache of the app shell + runtime caching for static assets.
   Scope is limited to /chat/ because the worker lives in this directory.
   ========================================================================== */

const VERSION = 'v14';
const CORE_CACHE = `g4f-chat-core-${VERSION}`;
const STATIC_CACHE = `g4f-chat-static-${VERSION}`;
const OFFLINE_URL = new URL('/chat/', self.location.origin).href;

// Keep this list small. Everything else is cached on first use below.
const PRECACHE = [
  '/chat/',
  // Rust shell: without these, /chat/rust.html offline fell back to the
  // index shell (wrong UI) and its scripts were only runtime-cached.
  '/chat/rust.html',
  '/chat/styles.css',
  '/chat/code-blocks.css',
  '/chat/code-blocks.js',
  '/chat/app.js',
  '/chat/rust-features.js',
  '/chat/markdown.js',
  '/chat/g4f-browsing.js',
  '/chat/g4f.svg',
  '/chat/manifest.webmanifest',
  '/chat/pwa.js',
  '/dist/css/style.css',
  '/dist/css/chat-modern.css',
  '/dist/css/brand-icons.css',
  '/dist/js/framework.js',
  '/dist/js/v2.js',
  '/dist/js/providers.js',
  '/dist/img/g4f.svg',
  '/dist/img/signal.svg',
  '/dist/img/brand-icons.svg',
  '/dist/img/g4f-192x192.png',
  '/dist/img/g4f-512x512.png',
  '/dist/img/g4f-maskable-512x512.png'
];

// Static request types worth caching from same-origin and CDNs.
const STATIC_DESTINATIONS = ['style', 'script', 'font', 'image'];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CORE_CACHE);
    // Ignore individual failures so one 404 cannot block the install.
    await Promise.allSettled(
      PRECACHE.map(async (url) => {
        const response = await fetch(new Request(url, { cache: 'reload' }));
        if (response.ok) await cache.put(url, response);
      })
    );
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keep = new Set([CORE_CACHE, STATIC_CACHE]);
    const keys = await caches.keys();
    await Promise.all(
      keys
        .filter((key) => key.startsWith('g4f-chat-') && !keep.has(key))
        .map((key) => caches.delete(key))
    );
    await self.clients.claim();
  })());
});

/**
 * Version query strings (?v=123) bust the HTTP cache but should not create
 * duplicate service-worker cache entries, so drop the query for /dist/ and
 * /chat/ files — the precache list carries no query, while the pages
 * request e.g. ./app.js?v=2026.12.16.2, and the two must hit one entry.
 */
function cacheKey(request) {
  const url = new URL(request.url);
  if (url.origin === self.location.origin &&
      (url.pathname.startsWith('/dist/') || url.pathname.startsWith('/chat/'))) {
    url.search = '';
  }
  return url.href;
}

function isCacheableStatic(request) {
  return STATIC_DESTINATIONS.includes(request.destination);
}

/**
 * One copy per file is kept, but a page that asks for another ?v= than the
 * stored copy has must get the new file: it was updated.
 */
function isOtherVersion(request, cached) {
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || !url.searchParams.has('v')) return false;
  return !cached.url || new URL(cached.url).searchParams.get('v') !== url.searchParams.get('v');
}

async function staleWhileRevalidate(event, request) {
  const cache = await caches.open(STATIC_CACHE);
  const key = cacheKey(request);
  // Runtime copies (STATIC_CACHE) are newer than the precached shell.
  const cached = await cache.match(key) || await caches.match(key);

  const network = fetch(request)
    .then(async (response) => {
      if (response.ok || response.type === 'opaque') {
        await cache.put(key, response.clone());
      }
      return response;
    })
    .catch(() => null);

  if (cached && !isOtherVersion(request, cached)) {
    event.waitUntil(network);
    return cached;
  }

  const response = await network;
  // Offline or a server error: an old version is better than none.
  if (cached && !response?.ok) return cached;
  if (response) return response;

  return new Response('', { status: 504, statusText: 'Offline' });
}

async function networkFirstNavigation(request) {
  try {
    const response = await fetch(request);
    const url = new URL(request.url);
    // Cache each shell under its own URL so offline navigation returns
    // the UI the user actually opened (index vs rust), not always index.
    if (response.ok && (url.pathname === '/chat/' || url.pathname === '/chat/index.html')) {
      const cache = await caches.open(CORE_CACHE);
      await cache.put(OFFLINE_URL, response.clone());
    } else if (response.ok && url.pathname === '/chat/rust.html') {
      const cache = await caches.open(CORE_CACHE);
      await cache.put(new URL('/chat/rust.html', self.location.origin).href, response.clone());
    }
    return response;
  } catch {
    const cache = await caches.open(CORE_CACHE);
    const url = new URL(request.url);
    const shell = url.pathname === '/chat/rust.html'
      ? new URL('/chat/rust.html', self.location.origin).href
      : OFFLINE_URL;
    const cached = await cache.match(shell) || await cache.match(OFFLINE_URL);
    if (cached) return cached;
    return new Response(
      '<!doctype html><meta charset="utf-8"><title>Offline</title>' +
        '<body style="font:16px system-ui;padding:2rem">You are offline and this page is not cached yet.</body>',
      { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
    );
  }
}

self.addEventListener('fetch', (event) => {
  const { request } = event;

  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
  if (request.headers.has('range')) return;

  // Never intercept API traffic.
  if (
    url.origin === self.location.origin &&
    (url.pathname.startsWith('/api/') || url.pathname.startsWith('/v1/'))
  ) {
    return;
  }

  // App shell: network first so new builds show up, cached copy when offline.
  if (request.mode === 'navigate') {
    if (url.origin !== self.location.origin || !url.pathname.startsWith('/chat/')) return;
    event.respondWith(networkFirstNavigation(request));
    return;
  }

  if (isCacheableStatic(request)) {
    event.respondWith(staleWhileRevalidate(event, request));
  }
});
