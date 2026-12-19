import type { MiddlewareHandler } from 'hono';
import type { AppEnv } from './env.ts';

/**
 * Host of the basemap (OpenFreeMap dark style), allowed in img-src (sprites, raster) and in
 * connect-src (style JSON, TileJSON, vector tiles, glyph PBFs). Must match DARK_STYLE_URL in
 * web/lib/map.ts; test/web/map.test.ts fails on drift.
 */
export const TILE_HOSTS = ['https://tiles.openfreemap.org'] as const;

/**
 * Strict CSP: no inline scripts, no eval, everything (incl. MapLibre and its worker) bundled or
 * emitted by Vite and served from 'self', so no blob: worker either. 'unsafe-inline' is NOT
 * needed for styles because Preact and MapLibre set styles through CSSOM (element.style), which
 * CSP does not restrict.
 */
export function contentSecurityPolicy(): string {
  return [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    `img-src 'self' data: ${TILE_HOSTS.join(' ')}`,
    "font-src 'self'",
    `connect-src 'self' ${TILE_HOSTS.join(' ')}`,
    "manifest-src 'self'",
    "worker-src 'self'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
}

export function securityHeaders(options: { hsts: boolean }): MiddlewareHandler<AppEnv> {
  const csp = contentSecurityPolicy();
  return async (c, next) => {
    await next();
    // A route may set its own stricter-or-equal CSP (the public share page does);
    // only fill in the default when the handler did not set one.
    if (!c.res.headers.has('Content-Security-Policy')) c.header('Content-Security-Policy', csp);
    c.header('X-Frame-Options', 'DENY');
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'no-referrer');
    c.header('Cross-Origin-Opener-Policy', 'same-origin');
    c.header('Cross-Origin-Resource-Policy', 'same-origin');
    c.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()');
    if (options.hsts) c.header('Strict-Transport-Security', 'max-age=31536000');
  };
}

/**
 * Cache-Control: no-store on every response under the mounted path, whatever the status: 200s
 * from the proxy but also the 400/404/405/413/429/403/401 produced by middleware and routes.
 * Mounted first so it wraps the rate limiter, CSRF guard and session check.
 */
export function noStore(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    await next();
    c.header('Cache-Control', 'no-store');
  };
}
