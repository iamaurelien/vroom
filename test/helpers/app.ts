import { DatabaseSync } from 'node:sqlite';
import { type AppDeps, createApp } from '../../src/server/app.ts';
import { MemoryChallengeStore } from '../../src/server/auth/challenges.ts';
import { SessionManager } from '../../src/server/auth/sessions.ts';
import { SetupPairingService } from '../../src/server/auth/setup-pairing.ts';
import { migrate, SqliteAuthStore } from '../../src/server/auth/store.ts';
import { SimpleWebAuthnService } from '../../src/server/auth/webauthn.ts';
import { loadConfig } from '../../src/server/config.ts';
import type { Logger } from '../../src/server/logger.ts';
import { SqlitePlacesStore } from '../../src/server/places/store.ts';
import type { UpstreamClient } from '../../src/server/proxy/upstream.ts';
import { SqlitePushStore } from '../../src/server/push/store.ts';
import { SqliteSettingsStore } from '../../src/server/settings/store.ts';
import { SqliteShareStore } from '../../src/server/share/store.ts';

export const TEST_ORIGIN = 'http://localhost:5173';

/** Controllable clock for expiry / sliding-renewal tests. */
export function fakeClock(start = Date.UTC(2025, 0, 15, 8, 0, 0)) {
  let t = start;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

export const silentLogger: Logger = { debug() {}, info() {}, warn() {}, error() {} };

export function memoryStore(): SqliteAuthStore {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  migrate(db);
  return new SqliteAuthStore(db);
}

/** Upstream fake that records calls and answers with a fixed body. */
export function fakeUpstream(body: unknown = { ok: true }, status = 200): UpstreamClient & { calls: unknown[][] } {
  const calls: unknown[][] = [];
  return {
    calls,
    async get(endpoint, query) {
      calls.push([endpoint, query]);
      return { status, body: JSON.stringify(body) };
    },
    async getTripRoute(tripId) {
      calls.push(['tripRoute', tripId]);
      return { status, body: JSON.stringify(body) };
    },
  };
}

/** Full app wired with in-memory deps. Override any dependency per test. */
export function buildTestApp(overrides: Partial<AppDeps> = {}) {
  const clock = fakeClock();
  const config = loadConfig({ ORIGIN: TEST_ORIGIN, RP_ID: 'localhost', DATA_DIR: ':memory:' });
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  migrate(db);
  const store = overrides.store ?? new SqliteAuthStore(db);
  const deps: AppDeps = {
    config,
    logger: silentLogger,
    store,
    settings: overrides.settings ?? new SqliteSettingsStore(db),
    places: overrides.places ?? new SqlitePlacesStore(db),
    pushStore: overrides.pushStore ?? new SqlitePushStore(db),
    pushSender: overrides.pushSender ?? null,
    setupPairing: new SetupPairingService({ store, now: clock.now }),
    sessions: new SessionManager({
      store,
      ttlDays: config.sessionTtlDays,
      renewAfterHours: config.sessionRenewAfterHours,
      now: clock.now,
    }),
    challenges: new MemoryChallengeStore(clock.now),
    webauthn: new SimpleWebAuthnService({ rpId: config.rpId, rpName: config.rpName, origin: config.origin }),
    upstream: fakeUpstream(),
    shares: new SqliteShareStore(new DatabaseSync(':memory:')),
    serveStatic: false,
    now: clock.now,
    ...overrides,
  };
  return { app: createApp(deps), deps, clock };
}
