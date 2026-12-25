import { readFileSync } from 'node:fs';
import { serve } from '@hono/node-server';
import { createApp } from './app.ts';
import { MemoryChallengeStore } from './auth/challenges.ts';
import { SessionManager } from './auth/sessions.ts';
import { SetupPairingService } from './auth/setup-pairing.ts';
import { openAuthDatabase, SqliteAuthStore } from './auth/store.ts';
import { SimpleWebAuthnService } from './auth/webauthn.ts';
import { type Config, ConfigError, loadConfig } from './config.ts';
import { loadGazetteerFromFile } from './geonames/gazetteer.ts';
import { LazyGazetteer } from './geonames/lazy.ts';
import { FileConsentStore } from './hosted/consent.ts';
import { connectHost } from './hosted/link.ts';
import { createLogger } from './logger.ts';
import { SqlitePlacesStore } from './places/store.ts';
import { FetchUpstreamClient } from './proxy/upstream.ts';
import { NotificationEngine } from './push/engine.ts';
import { SqlitePushStore } from './push/store.ts';
import { OpenMeteoClient } from './push/weather.ts';
import { NativeWebPushSender } from './push/webpush.ts';
import { SqliteSettingsStore } from './settings/store.ts';
import { openShareDatabase, SqliteShareStore } from './share/store.ts';
import { MAINTENANCE_INTERVAL_MS, TeslaService } from './tesla/service.ts';
import { FileTeslaStateStore } from './tesla/store.ts';

function main(): void {
  let config: Config;
  try {
    config = loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(`Configuration error: ${err.message}\n`);
      process.exit(1);
    }
    throw err;
  }

  const logger = createLogger(config.logLevel);
  if (config.allowPublicBind) {
    logger.warn('ALLOW_PUBLIC_BIND=1: listening on a non-private address', { host: config.host });
  }
  const now = Date.now;
  const db = openAuthDatabase(config.dataDir);
  const store = new SqliteAuthStore(db);
  const settings = new SqliteSettingsStore(db);
  const places = new SqlitePlacesStore(db);
  const pushStore = new SqlitePushStore(db);
  const shares = new SqliteShareStore(openShareDatabase(config.dataDir));
  const pushSender = config.vapid ? new NativeWebPushSender(config.vapid) : null;
  const host = config.hosted ? connectHost() : null;
  let tesla: TeslaService | null = null;
  if (config.tesla) {
    const { signingProxyUrl, telemetryCaFile, telemetryPort } = config.tesla;
    const teslaStore = new FileTeslaStateStore(config.dataDir);
    const savedTimeZone = teslaStore.read().timeZone;
    if (savedTimeZone && !process.env.TIME_ZONE) config.timeZone = savedTimeZone;
    tesla = new TeslaService({
      store: teslaStore,
      logger,
      origin: config.origin,
      signingProxyUrl,
      telemetryCa: () => readFileSync(telemetryCaFile, 'utf8'),
      telemetryPort,
      app: config.hosted,
      consents: config.hosted ? new FileConsentStore(config.dataDir) : null,
      onVin: (vin) => host?.send({ type: 'vin', vin }),
      now,
    });
    const service = tesla;
    host?.listen({
      release: () => service.release(),
      close: () => service.disconnect(),
    });
    host?.send({ type: 'hello', vin: service.vin });
    void service.maintain();
    setInterval(() => void service.maintain(), MAINTENANCE_INTERVAL_MS).unref();
  }
  const upstream = new FetchUpstreamClient(
    config.upstreamUrl,
    config.upstreamTimeoutMs,
    undefined,
    () => tesla?.vin ?? null,
  );
  const gazetteer = config.hosted
    ? new LazyGazetteer(config.geonamesPath)
    : loadGazetteerFromFile(config.geonamesPath, logger);

  const app = createApp({
    config,
    logger,
    store,
    settings,
    places,
    pushStore,
    pushSender,
    setupPairing: new SetupPairingService({ store, now }),
    sessions: new SessionManager({
      store,
      ttlDays: config.sessionTtlDays,
      renewAfterHours: config.sessionRenewAfterHours,
      now,
    }),
    challenges: new MemoryChallengeStore(now),
    webauthn: new SimpleWebAuthnService({ rpId: config.rpId, rpName: config.rpName, origin: config.origin }),
    upstream,
    gazetteer,
    shares,
    tesla,
    account: config.hosted && host ? { hosted: config.hosted, host } : null,
    onTimeZone: (timeZone) => {
      if (!process.env.TIME_ZONE) config.timeZone = timeZone;
    },
    serveStatic: config.serveStatic,
  });

  let notificationEngine: NotificationEngine | null = null;
  if (pushSender) {
    notificationEngine = new NotificationEngine({
      upstream,
      settings,
      pushStore,
      sender: pushSender,
      weather: new OpenMeteoClient({ baseUrl: config.weatherApiUrl, now }),
      logger,
      // Read on each use: the guided Tesla setup can set it while the server runs.
      get timeZone() {
        return config.timeZone;
      },
      pollIntervalMs: config.pushPollIntervalMs,
      now,
    });
    notificationEngine.start();
    logger.info('push notification engine started', { pollIntervalMs: config.pushPollIntervalMs });
  } else {
    logger.info('push notifications disabled (VAPID_* env vars not set)');
  }

  store.purgeExpired(now());
  shares.purgeExpired(now());
  const purgeInterval = setInterval(() => {
    store.purgeExpired(now());
    shares.purgeExpired(now());
  }, 60 * 60_000);
  purgeInterval.unref();

  const server = serve({ fetch: app.fetch, hostname: config.host, port: config.port }, (info) => {
    logger.info('listening', { host: info.address, port: info.port, origin: config.origin, rpId: config.rpId });
    if (store.countPasskeys() === 0) {
      logger.warn(
        'no passkey registered yet: open /setup on the owner device and approve the code via `approve-setup`',
      );
    }
  });

  const shutdown = () => {
    notificationEngine?.stop();
    server.close(() => {
      store.close();
      shares.close();
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main();
