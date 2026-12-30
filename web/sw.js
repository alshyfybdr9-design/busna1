// Service worker: caches ONLY the static app shell (same origin). Never caches Supabase
// (REST, RPC, Auth, Realtime), map tiles, positions, medical notes or any personal data:
// cross-origin requests and non-GET requests are not touched at all (docs/security.md R-92).
// Strategy: network first (always fresh when online), cached shell when offline.

const VERSION = 'busna-shell-v8';

const SHELL = [
  './',
  'index.html',
  'manifest.webmanifest',
  'config.js',
  'css/tokens.css',
  'css/base.css',
  'css/components.css',
  'js/app.js',
  'js/copy.js',
  'js/util.js',
  'js/supabase.js',
  'js/ui.js',
  'js/parent.js',
  'js/map.js',
  'js/crew.js',
  'js/queue.js',
  'js/owner.js',
  'js/platform.js',
  'js/qr.js',
  'js/pay.js',
  'js/chat.js',
  'js/push.js',
  'js/chart.js',
  'js/start.js',
  'vendor/supabase.js',
  'vendor/leaflet/leaflet.js',
  'vendor/leaflet/leaflet.css',
  'assets/logo.svg',
  'assets/logo-lockup.svg',
  'assets/app-icon.svg',
  'assets/icons.svg',
  'assets/chevron-down.svg',
  'assets/icon-192.png',
  'assets/icon-512.png',
  'assets/apple-touch-icon.png',
];

// Only these same-origin paths are ever stored (relative to the SW scope).
const CACHEABLE = /^(index\.html|manifest\.webmanifest|config\.js|(css|js|assets)\/[\w.-]+|vendor\/([\w-]+\/)?[\w.-]+)?$/;

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(VERSION);
    // one by one: a missing optional file (e.g. config.js in dev) must not fail the install
    await Promise.all(SHELL.map((path) => cache.add(new Request(path, { cache: 'reload' })).catch(() => {})));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

function relativePath(url) {
  const scope = new URL(self.registration.scope);
  return url.pathname.startsWith(scope.pathname) ? url.pathname.slice(scope.pathname.length) : null;
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;          // Supabase, tiles, Tap: never
  const path = relativePath(url);
  if (path === null || !CACHEABLE.test(path)) return;
  if (/^js\/demo[\w-]*\.js$/.test(path)) return;           // dev-only, never stored

  event.respondWith((async () => {
    const cache = await caches.open(VERSION);
    try {
      const res = await fetch(req);
      if (res.ok && res.type === 'basic') {
        // store without the query string (?demo=1 etc.) so nothing from the URL is kept
        await cache.put(url.origin + url.pathname, res.clone());
      }
      return res;
    } catch (err) {
      const hit = await cache.match(url.origin + url.pathname)
        || (req.mode === 'navigate' ? await cache.match(new URL('index.html', self.registration.scope).href) : undefined);
      if (hit) return hit;
      throw err;
    }
  })());
});

// ---------------------------------------------------------------- Web Push
// Payload from push-send: { title, body, url, tag }. Minimal by design (R-44): the child's first name
// at most, never medical data. Only an in-app hash link is opened (same origin, never another site).
function safeHash(url) {
  return typeof url === 'string' && /^#\/[\w\/-]{0,200}$/.test(url) ? url : '#/home';
}

self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { data = {}; }
  const title = typeof data.title === 'string' && data.title ? data.title.slice(0, 120) : 'باصنا';
  const body = typeof data.body === 'string' ? data.body.slice(0, 240) : '';
  event.waitUntil(self.registration.showNotification(title, {
    body,
    tag: typeof data.tag === 'string' ? data.tag.slice(0, 100) : undefined,
    icon: 'assets/icon-192.png',
    badge: 'assets/icon-192.png',
    lang: 'ar',
    dir: 'rtl',
    data: { url: safeHash(data.url) },
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = new URL('index.html' + safeHash(event.notification.data && event.notification.data.url), self.registration.scope).href;
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of wins) {
      if (new URL(w.url).origin !== self.location.origin) continue;
      await w.focus();
      if ('navigate' in w) { try { await w.navigate(target); } catch { /* not controlled yet */ } }
      return;
    }
    await self.clients.openWindow(target);
  })());
});

// The browser replaced the subscription (key rotation, expiry): nothing to do here; the app saves the
// new one the next time it opens (push.js syncs on start).
