import { Hono } from 'hono';
import { ACCOUNT_ROUTES } from '../shared/account.ts';
import { AUTH_ROUTES } from '../shared/auth-api.ts';
import { PUSH_ROUTES } from '../shared/notifications.ts';
import { PLACES_ROUTES } from '../shared/places.ts';
import { SETTINGS_ROUTES } from '../shared/settings.ts';
import { SHARE_ROUTES } from '../shared/share-api.ts';
import { TESLA_ROUTES } from '../shared/tesla-setup.ts';
import type { ChallengeStore } from './auth/challenges.ts';
import { requireSession } from './auth/middleware.ts';
import { authRoutes } from './auth/routes.ts';
import { type SessionManager, sessionCookieName } from './auth/sessions.ts';
import type { SetupPairingService } from './auth/setup-pairing.ts';
import type { AuthStore } from './auth/store.ts';
import type { WebAuthnService } from './auth/webauthn.ts';
import type { Config } from './config.ts';
import type { Gazetteer } from './geonames/gazetteer.ts';
import { type AccountDeps, accountRoutes } from './hosted/routes.ts';
import { clientIp } from './http/client-ip.ts';
import { requireJsonMutationFromOrigin, requireJsonPostFromOrigin } from './http/csrf.ts';
import type { AppEnv } from './http/env.ts';
import { rateLimit } from './http/rate-limit.ts';
import { requestLogger } from './http/request-logger.ts';
import { noStore, securityHeaders } from './http/security-headers.ts';
import { mountStatic } from './http/static.ts';
import type { Logger } from './logger.ts';
import { placesRoutes } from './places/routes.ts';
import type { PlacesStore } from './places/store.ts';
import { proxyRoutes } from './proxy/routes.ts';
import type { UpstreamClient } from './proxy/upstream.ts';
import { pushRoutes } from './push/routes.ts';
import type { PushStore } from './push/store.ts';
import type { WebPushSender } from './push/webpush.ts';
import { settingsRoutes } from './settings/routes.ts';
import type { SettingsStore } from './settings/store.ts';
import { ownerShareRoutes, publicShareRoutes } from './share/routes.ts';
import type { ShareStore } from './share/store.ts';
import { teslaRoutes } from './tesla/routes.ts';
import type { TeslaService } from './tesla/service.ts';
import { APP_VERSION } from './version.ts';

/** Everything the app needs, injected so tests can pass fakes (in-memory store, fake upstream, fixed clock). */
export interface AppDeps {
  config: Config;
  logger: Logger;
  store: AuthStore;
  /** Owner settings + manual charge costs (dashboard DB, not the ingestor). */
  settings: SettingsStore;
  /** Named places (dashboard DB, mirrored with Home settings). */
  places: PlacesStore;
  /** Push subscriptions + notification state/log (dashboard DB). */
  pushStore: PushStore;
  /** Web Push delivery implementation; null when VAPID is not configured. */
  pushSender: WebPushSender | null;
  setupPairing: SetupPairingService;
  sessions: SessionManager;
  challenges: ChallengeStore;
  webauthn: WebAuthnService;
  upstream: UpstreamClient;
  /** Offline GeoNames gazetteer for locality enrichment; optional (empty when omitted). */
  gazetteer?: Gazetteer;
  /** Live trip sharing store; optional so older test harnesses keep compiling, main.ts always provides it. */
  shares?: ShareStore;
  /** Guided Tesla connection; null or omitted when this install does not manage it. */
  tesla?: TeslaService | null;
  /** Export and deletion of the owner's data; hosted version only. */
  account?: Pick<AccountDeps, 'hosted' | 'host'> | null;
  /** Called with the owner's browser time zone when they connect their car. */
  onTimeZone?: (timeZone: string) => void;
  /** Serve the built frontend. False in dev (Vite serves it) and in most tests. */
  serveStatic: boolean;
  /** Optional clock override for tests. */
  now?: () => number;
}

export function createApp(deps: AppDeps): Hono<AppEnv> {
  const { config } = deps;
  const app = new Hono<AppEnv>();
  const cookie = {
    name: sessionCookieName(config.cookieSecure),
    secure: config.cookieSecure,
    ttlDays: config.sessionTtlDays,
  };

  app.use('*', securityHeaders({ hsts: config.cookieSecure }));
  app.use('*', clientIp(config.trustedProxies));
  app.use('*', requestLogger(deps.logger));

  // Liveness for docker/systemd. Public, reveals nothing about the car or the upstream.
  app.get('/healthz', (c) => c.json({ ok: true, version: APP_VERSION }));

  const now = deps.now ?? Date.now;
  // Auth: no-store on everything, per-IP rate limits (setup polling has its own generous but
  // bounded bucket so 2 s polls never exhaust /auth/*), and every POST goes through the CSRF guard.
  app.use('/auth/*', noStore());
  app.use(AUTH_ROUTES.setupRequest, rateLimit({ name: 'setup-request', windowMs: 5 * 60_000, max: 10, now }));
  app.use(AUTH_ROUTES.setupStatus, rateLimit({ name: 'setup-status', windowMs: 60_000, max: 60, now }));
  const authRateLimit = rateLimit({ name: 'auth', windowMs: 5 * 60_000, max: 20, now });
  app.use('/auth/*', async (c, next) => {
    if (c.req.path === AUTH_ROUTES.setupRequest || c.req.path === AUTH_ROUTES.setupStatus) {
      return next();
    }
    return authRateLimit(c, next);
  });
  app.on('POST', '/auth/*', requireJsonPostFromOrigin(config.origin));
  app.route('/', authRoutes(deps));

  // Data: no-store on everything, session required. State-changing /api endpoints (settings and
  // push subscriptions/test) go through the same CSRF guard as /auth/* (JSON + exact Origin).
  app.use('/api/*', noStore());
  app.use('/api/*', rateLimit({ name: 'api', windowMs: 60_000, max: 300, now }));
  app.use('/api/*', requireSession(deps.sessions, cookie));
  app.on('POST', SETTINGS_ROUTES.save, requireJsonPostFromOrigin(config.origin));
  app.on('POST', SETTINGS_ROUTES.chargeCost, requireJsonPostFromOrigin(config.origin));
  app.on('POST', PLACES_ROUTES.create, requireJsonPostFromOrigin(config.origin));
  app.on(
    ['PATCH', 'DELETE'],
    PLACES_ROUTES.itemPattern,
    requireJsonMutationFromOrigin(config.origin, ['PATCH', 'DELETE']),
  );
  app.on(
    ['POST', 'DELETE'],
    PUSH_ROUTES.subscription,
    requireJsonMutationFromOrigin(config.origin, ['POST', 'DELETE']),
  );
  app.on('POST', PUSH_ROUTES.test, rateLimit({ name: 'push-test', windowMs: 5 * 60_000, max: 5, now }));
  app.on('POST', PUSH_ROUTES.test, requireJsonPostFromOrigin(config.origin));
  app.route('/api', settingsRoutes({ settings: deps.settings, places: deps.places, now }));
  app.route('/api', placesRoutes({ places: deps.places, settings: deps.settings, now }));
  app.route(
    '/api',
    pushRoutes({
      publicKey: config.vapid?.publicKey ?? null,
      store: deps.pushStore,
      sender: deps.pushSender,
      logger: deps.logger,
      now,
      languagePref: () => deps.settings.get().language,
    }),
  );
  // Live trip sharing, owner side: /api/* (session above) + the same JSON/Origin CSRF guard
  // as settings and places. Public side: no session, the share token in the URL fragment is
  // the credential; its own rate-limit bucket.
  if (deps.shares) {
    const shareDeps = { shares: deps.shares, upstream: deps.upstream, origin: config.origin, now };
    app.on('POST', SHARE_ROUTES.create, requireJsonPostFromOrigin(config.origin));
    app.on('DELETE', SHARE_ROUTES.itemPattern, requireJsonMutationFromOrigin(config.origin, ['DELETE']));
    app.route('/api', ownerShareRoutes(shareDeps));
    app.use('/share/*', noStore());
    app.use('/share/*', rateLimit({ name: 'share-public', windowMs: 60_000, max: 120, now }));
    app.route('/share', publicShareRoutes(shareDeps));
  }

  app.on(
    'POST',
    [TESLA_ROUTES.consent, TESLA_ROUTES.app, TESLA_ROUTES.login, TESLA_ROUTES.callback, TESLA_ROUTES.activate],
    requireJsonPostFromOrigin(config.origin),
  );
  app.on('DELETE', TESLA_ROUTES.root, requireJsonMutationFromOrigin(config.origin, ['DELETE']));
  app.route(
    '/',
    teslaRoutes({ tesla: deps.tesla ?? null, ...(deps.onTimeZone ? { onTimeZone: deps.onTimeZone } : {}) }),
  );

  if (deps.account) {
    app.on('GET', ACCOUNT_ROUTES.export, rateLimit({ name: 'export', windowMs: 60 * 60_000, max: 5, now }));
    app.on('DELETE', ACCOUNT_ROUTES.root, requireJsonMutationFromOrigin(config.origin, ['DELETE']));
    app.route('/', accountRoutes({ ...deps.account, dataDir: config.dataDir, tesla: deps.tesla ?? null }));
  }

  app.route('/api', proxyRoutes(deps.upstream, deps.gazetteer));

  if (deps.serveStatic) mountStatic(app, config.staticDir);

  app.notFound((c) => c.json({ error: 'not_found' }, 404));
  app.onError((err, c) => {
    deps.logger.error('unhandled error', { path: c.req.path, err: err.message });
    return c.json({ error: 'internal_error' }, 500);
  });

  return app;
}
