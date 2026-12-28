/* Wattwise service worker. Hand-written; the build stamps the two values below. */
const BUILD = '__BUILD_ID__';
const PRECACHE = /*__PRECACHE__*/ [];

const DEV = BUILD.startsWith('__');
const SHELL = `ww-shell-${BUILD}`;
const TILES = 'ww-tiles-v1';
const TILE_LIMIT = 700;
const TILE_HOSTS = ['tiles.openfreemap.org', 'basemaps.cartocdn.com'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      if (!DEV) {
        const cache = await caches.open(SHELL);
        // Fetch around the HTTP cache so a new build never precaches stale files.
        await cache.addAll(PRECACHE.map((url) => new Request(url, { cache: 'reload' })));
      }
      // Take over promptly; the page shows an "Updated" toast when it notices.
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keep = new Set([SHELL, TILES]);
      for (const key of await caches.keys()) {
        if (key.startsWith('ww-') && !keep.has(key)) await caches.delete(key);
      }
      await self.clients.claim();
    })(),
  );
});

async function trim(cacheName, limit) {
  const cache = await caches.open(cacheName);
  const keys = await cache.keys();
  // Oldest entries come first.
  for (let i = 0; i < keys.length - limit; i++) await cache.delete(keys[i]);
}

async function shellFirst(request) {
  const cache = await caches.open(SHELL);
  const hit = await cache.match(request, { ignoreSearch: false });
  if (hit) return hit;
  const res = await fetch(request);
  if (res.ok && new URL(request.url).pathname.startsWith('/assets/')) cache.put(request, res.clone());
  return res;
}

async function appShell(request) {
  const cache = await caches.open(SHELL);
  const hit = await cache.match('/index.html');
  if (hit) return hit;
  return fetch(request);
}

let tileWrites = 0;
async function tile(request) {
  const cache = await caches.open(TILES);
  const hit = await cache.match(request);
  if (hit) return hit;
  const res = await fetch(request);
  if (res.ok || res.type === 'opaque') {
    cache.put(request, res.clone()).then(() => {
      if (++tileWrites % 40 === 0) return trim(TILES, TILE_LIMIT);
    }).catch(() => undefined);
  }
  return res;
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (DEV || request.method !== 'GET') return;
  const url = new URL(request.url);

  // Map tiles, glyphs and sprites: cache first, with a cap.
  if (TILE_HOSTS.includes(url.hostname)) {
    // The style document itself should stay fresh; everything else is immutable enough.
    if (url.pathname.startsWith('/styles/')) return;
    event.respondWith(tile(request));
    return;
  }

  // Everything else off-origin (Firestore, Functions, Auth, reCAPTCHA) goes straight to the network, never cached.
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/.well-known/') || url.pathname.startsWith('/api/') || url.pathname.startsWith('/__/') || url.pathname === '/sw.js') return;

  if (request.mode === 'navigate') {
    event.respondWith(appShell(request));
    return;
  }
  if (url.pathname.startsWith('/assets/') || url.pathname.startsWith('/icons/') || url.pathname === '/manifest.webmanifest' || url.pathname === '/favicon.svg') {
    event.respondWith(shellFirst(request));
  }
});

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { body: event.data ? event.data.text() : '' };
  }
  const title = data.title || 'Wattwise';
  event.waitUntil(
    self.registration.showNotification(title, {
      body: data.body || '',
      tag: data.tag || undefined,
      renotify: !!data.tag,
      icon: '/icons/icon-192.png',
      badge: '/icons/badge-96.png',
      data: { url: data.url || '/' },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = new URL((event.notification.data && event.notification.data.url) || '/', self.location.origin);
  // Only ever open this app.
  const url = target.origin === self.location.origin ? target.pathname + target.search + target.hash : '/';
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const open = windows.find((c) => new URL(c.url).origin === self.location.origin);
      if (open) {
        open.postMessage({ type: 'navigate', url });
        try {
          await open.focus();
        } catch {
          // focus can be refused; the message still moves the app
        }
        return;
      }
      await self.clients.openWindow(url);
    })(),
  );
});
