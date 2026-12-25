/**
 * Build check for the generated service worker, run by `npm test` right after `build:web`.
 * Loads dist/web/sw.js in a sandbox with a fake ServiceWorkerGlobalScope and asserts:
 * 1. Requests to /api, /auth and /healthz are never intercepted (straight to network, nothing cached).
 * 2. The precache list holds only the static shell.
 * 3. `push` shows a notification and `notificationclick` deep-links only to same-origin paths.
 *
 *   npm run build:web && node scripts/check-sw.ts
 */
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const ORIGIN = 'https://dashboard.test';
const code = readFileSync(new URL('../dist/web/sw.js', import.meta.url), 'utf8');

interface SwEvent {
  request?: SwRequest;
  data?: { json: () => unknown; text: () => string };
  notification?: { close: () => void; data?: unknown };
  waitUntil?: (promise: Promise<unknown>) => void;
  respondWith?: (response: Response | Promise<Response>) => void;
}

/** What the fetch handler reads from event.request; a real Request cannot carry mode "navigate" outside a browser. */
interface SwRequest {
  method: string;
  url: string;
  mode: string;
}

type Handler = (event: SwEvent) => void;

function fail(message: string): never {
  console.error(`sw.js check failed: ${message}`);
  process.exit(1);
}

if (code.includes('__PRECACHE_MANIFEST__')) fail('__PRECACHE_MANIFEST__ placeholder was not replaced');

let precacheUrls: string[] | undefined;
const shownNotifications: { title: string; options: Record<string, unknown> }[] = [];
const openedWindows: string[] = [];
const listeners = new Map<string, Handler[]>();

const sandbox = {
  self: {
    location: { origin: ORIGIN },
    addEventListener: (type: string, handler: Handler) => {
      listeners.set(type, [...(listeners.get(type) ?? []), handler]);
    },
    skipWaiting: async () => {},
    registration: {
      showNotification: async (title: string, options: Record<string, unknown>) => {
        shownNotifications.push({ title, options });
      },
    },
    clients: {
      claim: async () => {},
      matchAll: async () => [],
      openWindow: async (url: string) => {
        openedWindows.push(url);
        return null;
      },
    },
  },
  caches: {
    open: async () => ({
      addAll: async (urls: string[]) => {
        precacheUrls = urls;
      },
    }),
    keys: async () => [],
    delete: async () => true,
    match: async () => new Response('cached'),
  },
  URL,
  Response,
  fetch: async () => {
    throw new Error('the network must not be reached by this check');
  },
};
runInNewContext(code, sandbox);

const install = listeners.get('install') ?? [];
if (install.length !== 1) fail('expected exactly one install handler');
const pending: Promise<unknown>[] = [];
for (const handler of install)
  handler({ request: { method: 'GET', url: '/', mode: 'cors' }, waitUntil: (p) => void pending.push(p) });
await Promise.all(pending);

if (!precacheUrls?.length) fail('precache manifest is empty or was not injected');
const forbidden = precacheUrls.filter((u) => /^\/(api|auth)(\/|$)/.test(u) || u === '/healthz');
if (forbidden.length > 0) fail(`precache list contains API paths: ${forbidden.join(', ')}`);
if (precacheUrls.includes('/share.html')) fail('/share.html is not served, precaching it would break the install');
if (!precacheUrls.includes('/')) fail(`precache list must contain "/" (index.html)`);

const fetchHandlers = listeners.get('fetch') ?? [];
if (fetchHandlers.length !== 1) fail('expected exactly one fetch handler');

/** Dispatches a synthetic fetch event; true when the worker called respondWith (i.e. intercepted). */
function intercepts(path: string, mode = 'cors'): boolean {
  let intercepted = false;
  const event: SwEvent = {
    request: { method: 'GET', url: `${ORIGIN}${path}`, mode },
    respondWith: () => {
      intercepted = true;
    },
  };
  for (const handler of fetchHandlers) handler(event);
  return intercepted;
}

// Both a script fetch and a browser navigation to these paths must go to the network untouched.
for (const path of [
  '/api',
  '/api/latest',
  '/api/parking',
  '/api/sentry',
  '/api/push/subscription',
  '/api/events?signal=Soc',
  '/auth/status',
  '/auth/login/options',
  '/healthz',
  '/share/abcdefgh',
  '/share/abcdefgh/data',
]) {
  if (intercepts(path) || intercepts(path, 'navigate')) {
    fail(`the service worker intercepts ${path}; it must pass through to the network`);
  }
}

// Controls: the handler is alive and still serves the shell.
const asset = precacheUrls.find((u) => u !== '/');
if (!asset || !intercepts(asset)) fail('the service worker no longer serves precached assets from the cache');
if (!intercepts('/', 'navigate')) fail('the service worker no longer handles navigations');

// Push handler check
const pushHandlers = listeners.get('push') ?? [];
if (pushHandlers.length !== 1) fail('expected exactly one push handler');
const pushPending: Promise<unknown>[] = [];
pushHandlers[0]?.({
  data: {
    json: () => ({ title: 'Sentry alarm triggered', body: 'Tap to inspect.', url: '/sentry?event=42', tag: 'sentry' }),
    text: () => 'fallback',
  },
  waitUntil: (p) => void pushPending.push(p),
});
await Promise.all(pushPending);
if (shownNotifications.length !== 1 || shownNotifications[0]?.title !== 'Sentry alarm triggered') {
  fail('push handler did not display the notification');
}

// notificationclick deep-link + open-redirect protection check
const clickHandlers = listeners.get('notificationclick') ?? [];
if (clickHandlers.length !== 1) fail('expected exactly one notificationclick handler');
const clickPending: Promise<unknown>[] = [];
clickHandlers[0]?.({
  notification: { close: () => {}, data: { url: '/sentry?event=42' } },
  waitUntil: (p) => void clickPending.push(p),
});
clickHandlers[0]?.({
  notification: { close: () => {}, data: { url: 'https://evil.example/phish' } },
  waitUntil: (p) => void clickPending.push(p),
});
await Promise.all(clickPending);
if (openedWindows[0] !== `${ORIGIN}/sentry?event=42`) {
  fail(`expected deep-link ${ORIGIN}/sentry?event=42, got ${openedWindows[0]}`);
}
if (openedWindows[1] !== `${ORIGIN}/`) {
  fail(`cross-origin notification URL was not sanitized to ${ORIGIN}/, got ${openedWindows[1]}`);
}

console.log(`sw.js OK: ${precacheUrls.length} precached shell URLs, /api /auth /healthz pass through, push/click OK`);
