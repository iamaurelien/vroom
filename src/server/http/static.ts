import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { serveStatic } from '@hono/node-server/serve-static';
import type { Hono } from 'hono';
import type { AppEnv } from './env.ts';

/** Client-side routes that must return index.html (history routing). Keep in sync with web/router.ts. */
export const SPA_ROUTES = [
  '/',
  '/map',
  '/trips',
  '/parking',
  '/sentry',
  '/charges',
  '/charging',
  '/stats',
  '/settings',
  '/login',
  '/setup',
  '/connect',
  '/tesla/callback',
] as const;

const NO_CACHE_FILES = new Set(['/sw.js', '/index.html', '/manifest.webmanifest']);

function hasTraversal(rawUrl: string): boolean {
  let decoded = rawUrl;
  try {
    decoded = decodeURIComponent(rawUrl);
  } catch {
    return true;
  }
  return decoded.includes('..') || decoded.includes('\\') || decoded.includes('\0');
}

/** The public tracking page, served by share/routes.ts at /share/:id. Null when it was not built. */
export function readSharePage(staticDir: string): string | null {
  try {
    return readFileSync(join(resolve(staticDir), 'share.html'), 'utf8');
  } catch {
    return null;
  }
}

/**
 * Public static shell from STATIC_DIR:
 * - /assets/* (hashed): Cache-Control "public, max-age=31536000, immutable".
 * - /sw.js, /index.html, /manifest.webmanifest: "no-cache" so updates roll out.
 * - SPA_ROUTES -> index.html. Anything else unknown -> 404.
 * Static files are public by design: they contain no data, and the shell shows the login.
 */
export function mountStatic(app: Hono<AppEnv>, staticDir: string): void {
  const root = resolve(staticDir);

  const staticMiddleware = serveStatic({ root });
  const indexHandler = serveStatic({ root, path: 'index.html' });

  app.get('/assets/*', async (c, next) => {
    if (hasTraversal(c.req.url)) return c.json({ error: 'not_found' }, 404);
    const res = await staticMiddleware(c, next);
    if (res?.ok) {
      res.headers.set('Cache-Control', 'public, max-age=31536000, immutable');
    }
    return res;
  });

  app.get('/icons/*', async (c, next) => {
    if (hasTraversal(c.req.url)) return c.json({ error: 'not_found' }, 404);
    const res = await staticMiddleware(c, next);
    if (res?.ok) {
      res.headers.set('Cache-Control', 'public, max-age=86400');
    }
    return res;
  });

  for (const file of ['/sw.js', '/manifest.webmanifest', '/index.html', '/favicon.ico']) {
    app.get(file, async (c, next) => {
      const res = await staticMiddleware(c, next);
      if (res?.ok && NO_CACHE_FILES.has(file)) {
        res.headers.set('Cache-Control', 'no-cache');
      }
      return res;
    });
  }

  for (const route of SPA_ROUTES) {
    app.get(route, async (c, next) => {
      const res = await indexHandler(c, next);
      if (res?.ok) {
        res.headers.set('Cache-Control', 'no-cache');
      }
      return res;
    });
  }
}
