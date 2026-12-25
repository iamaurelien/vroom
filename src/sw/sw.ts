/// <reference lib="webworker" />
/**
 * App-shell service worker. Strategy (ARCHITECTURE.md §PWA):
 * - install: precache the build's file list (injected by vite.config.ts), skipWaiting.
 * - activate: delete caches of older versions, clients.claim().
 * - fetch: only same-origin GETs are considered. /api/*, /auth/*, /healthz, /share/* are NEVER
 *   intercepted or cached (pass-through to network). Navigations: network first,
 *   fall back to cached "/" when offline. Precached assets: cache first.
 *   Map tiles (cross-origin) are not cached.
 * - push / notificationclick: display Web Push alerts and deep-link to the relevant screen.
 */
export {};

declare const self: ServiceWorkerGlobalScope;
declare const __PRECACHE_MANIFEST__: { version: string; urls: string[] };

const MANIFEST = __PRECACHE_MANIFEST__;
const CACHE = `shell-v5-${MANIFEST.version}`;
const NEVER_CACHE = [/^\/api(?:\/|$)/, /^\/auth(?:\/|$)/, /^\/healthz$/, /^\/share\//];

function safeDeepLink(raw: unknown): string {
  if (typeof raw !== 'string') return '/';
  const trimmed = raw.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.includes('\\')) return '/';
  return trimmed;
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      await cache.addAll(MANIFEST.urls);
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys()) if (key !== CACHE) await caches.delete(key);
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (NEVER_CACHE.some((re) => re.test(url.pathname))) return;

  if (req.mode === 'navigate') {
    event.respondWith(
      (async () => {
        try {
          return await fetch(req);
        } catch {
          return (await caches.match('/', { cacheName: CACHE })) ?? Response.error();
        }
      })(),
    );
    return;
  }

  if (MANIFEST.urls.includes(url.pathname)) {
    event.respondWith((async () => (await caches.match(req, { cacheName: CACHE })) ?? fetch(req))());
  }
});

self.addEventListener('push', (event) => {
  let title = 'Vroom';
  let body = 'New vehicle notification';
  let url = '/';
  let tag = 'vroom-notification';

  if (event.data) {
    try {
      const parsed = event.data.json() as Record<string, unknown>;
      if (typeof parsed.title === 'string' && parsed.title.trim()) title = parsed.title.trim();
      if (typeof parsed.body === 'string' && parsed.body.trim()) body = parsed.body.trim();
      url = safeDeepLink(parsed.url);
      if (typeof parsed.tag === 'string' && parsed.tag.trim()) tag = parsed.tag.trim();
    } catch {
      const text = event.data.text();
      if (text?.trim()) body = text.trim();
    }
  }

  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
      tag,
      data: { url },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification.data as { url?: unknown } | undefined;
  const targetPath = safeDeepLink(data?.url);
  const targetUrl = new URL(targetPath, self.location.origin).toString();

  event.waitUntil(
    (async () => {
      const windowClients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of windowClients) {
        if (new URL(client.url).origin === self.location.origin) {
          client.postMessage({ type: 'vroom:navigate', url: targetPath });
          if ('focus' in client) {
            await client.focus();
          }
          if ('navigate' in client && typeof client.navigate === 'function') {
            try {
              await client.navigate(targetUrl);
            } catch {
              // Some WebKit builds ignore navigate on an active PWA window; postMessage already routed it.
            }
          }
          return;
        }
      }
      if (typeof self.clients.openWindow === 'function') {
        await self.clients.openWindow(targetUrl);
      }
    })(),
  );
});
