import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { enrichProxyBody } from '../../src/server/geonames/enrich.ts';
import {
  GridGazetteer,
  loadGazetteerFromDatabase,
  loadGazetteerFromFile,
  MAX_LOCALITY_DISTANCE_M,
} from '../../src/server/geonames/gazetteer.ts';
import { LazyGazetteer } from '../../src/server/geonames/lazy.ts';
import { haversineM } from '../../src/shared/places.ts';
import { buildTestApp, fakeUpstream } from '../helpers/app.ts';

function createFixtureSqlite(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE p (
      id INTEGER PRIMARY KEY,
      name TEXT,
      lat REAL,
      lon REAL,
      fcode TEXT,
      cc TEXT,
      pop INTEGER
    );
    CREATE INDEX p_cc ON p(cc);
  `);
  const insert = db.prepare('INSERT INTO p (id, name, lat, lon, fcode, cc, pop) VALUES (?, ?, ?, ?, ?, ?, ?)');
  insert.run(2509954, 'Valencia', 39.47391, -0.37966, 'PPLA', 'ES', 824340);
  insert.run(3117735, 'Madrid', 40.4165, -3.70256, 'PPLC', 'ES', 3255944);
  insert.run(3128760, 'Barcelona', 41.38879, 2.15899, 'PPLA', 'ES', 1686208);
  insert.run(2988507, 'Paris', 48.85341, 2.3488, 'PPLC', 'FR', 2138551);
  insert.run(2513674, 'Monserrat', 39.36667, -0.6, 'PPL', 'ES', 7583);
  db.close();
}

function createAuthenticatedSession(deps: ReturnType<typeof buildTestApp>['deps']): string {
  deps.store.addPasskey({
    id: 'cred-geo',
    publicKey: new Uint8Array([1, 2, 3]),
    counter: 0,
    transports: ['internal'],
    deviceType: 'multiDevice',
    backedUp: true,
    label: 'iPhone',
    createdAt: 1000,
    lastUsedAt: null,
  });
  return deps.sessions.create('cred-geo', 'iPhone').cookieValue;
}

describe('GridGazetteer lookup', () => {
  it('resolves public European landmarks and returns null in mid-Mediterranean', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE p (id INTEGER PRIMARY KEY, name TEXT, lat REAL, lon REAL, fcode TEXT, cc TEXT, pop INTEGER)');
    const insert = db.prepare('INSERT INTO p (id, name, lat, lon, fcode, cc, pop) VALUES (?, ?, ?, ?, ?, ?, ?)');
    insert.run(2509954, 'Valencia', 39.47391, -0.37966, 'PPLA', 'ES', 824340);
    insert.run(3117735, 'Madrid', 40.4165, -3.70256, 'PPLC', 'ES', 3255944);
    insert.run(3128760, 'Barcelona', 41.38879, 2.15899, 'PPLA', 'ES', 1686208);
    insert.run(2988507, 'Paris', 48.85341, 2.3488, 'PPLC', 'FR', 2138551);

    const gazetteer = loadGazetteerFromDatabase(db);
    db.close();

    expect(gazetteer.size).toBe(4);
    expect(gazetteer.lookupLocality(39.47, -0.377)).toBe('Valencia');
    expect(gazetteer.lookupLocality(40.4168, -3.7038)).toBe('Madrid');
    expect(gazetteer.lookupLocality(41.3874, 2.1686)).toBe('Barcelona');
    expect(gazetteer.lookupLocality(48.8566, 2.3522)).toBe('Paris');
    expect(gazetteer.lookupLocality(38.0, 2.0)).toBeNull();
  });

  it('enforces the 15 km haversine cutoff', () => {
    const originLat = 39.47;
    const originLon = -0.377;
    const gazetteer = new GridGazetteer([{ name: 'Valencia', lat: originLat, lon: originLon, pop: 800_000 }]);

    // ~14.9 km north of origin (1 deg lat ~ 111.195 km)
    const insideLat = originLat + 0.134;
    expect(haversineM(originLat, originLon, insideLat, originLon)).toBeLessThan(MAX_LOCALITY_DISTANCE_M);
    expect(gazetteer.lookupLocality(insideLat, originLon)).toBe('Valencia');

    // ~15.1 km north of origin
    const outsideLat = originLat + 0.136;
    expect(haversineM(originLat, originLon, outsideLat, originLon)).toBeGreaterThan(MAX_LOCALITY_DISTANCE_M);
    expect(gazetteer.lookupLocality(outsideLat, originLon)).toBeNull();
  });

  it('tie-breaks equal distance by higher population, then lexicographical name', () => {
    const byPop = new GridGazetteer([
      { name: 'Alpha', lat: 40.0, lon: 0.0, pop: 1000 },
      { name: 'Beta', lat: 40.0, lon: 0.0, pop: 5000 },
    ]);
    expect(byPop.lookupLocality(40.0, 0.0)).toBe('Beta');

    const byName = new GridGazetteer([
      { name: 'Zeta', lat: 40.0, lon: 0.0, pop: 5000 },
      { name: 'Alpha', lat: 40.0, lon: 0.0, pop: 5000 },
    ]);
    expect(byName.lookupLocality(40.0, 0.0)).toBe('Alpha');
  });

  it('returns null for invalid, null, or out-of-range coordinates', () => {
    const gazetteer = new GridGazetteer([{ name: 'Valencia', lat: 39.47, lon: -0.377, pop: 800_000 }]);
    expect(gazetteer.lookupLocality(null, null)).toBeNull();
    expect(gazetteer.lookupLocality(undefined, -0.377)).toBeNull();
    expect(gazetteer.lookupLocality(Number.NaN, -0.377)).toBeNull();
    expect(gazetteer.lookupLocality(91, 0)).toBeNull();
    expect(gazetteer.lookupLocality(0, 181)).toBeNull();
    expect(gazetteer.computeCount).toBe(0);
  });

  it('caches both hits and null misses keyed by 4-decimal rounded coordinates', () => {
    const gazetteer = new GridGazetteer([{ name: 'Valencia', lat: 39.47391, lon: -0.37966, pop: 824340 }]);

    expect(gazetteer.lookupLocality(39.47001, -0.37701)).toBe('Valencia');
    expect(gazetteer.computeCount).toBe(1);
    // Rounds to the exact same 4-decimal key (39.4700, -0.3770) -> cache hit
    expect(gazetteer.lookupLocality(39.47004, -0.37704)).toBe('Valencia');
    expect(gazetteer.computeCount).toBe(1);

    // Null miss is cached as well
    expect(gazetteer.lookupLocality(38.00001, 2.00001)).toBeNull();
    expect(gazetteer.computeCount).toBe(2);
    expect(gazetteer.lookupLocality(38.00004, 2.00004)).toBeNull();
    expect(gazetteer.computeCount).toBe(2);
    expect(gazetteer.cacheSize).toBe(2);
  });

  it('handles high-latitude longitude scaling and antimeridian wrap-around', () => {
    // High latitude: Tromsø area (~69.65° N), 12 km east spans > 0.3° longitude
    const arctic = new GridGazetteer([{ name: 'Tromsø', lat: 69.6492, lon: 18.9553, pop: 77_000 }]);
    const eastLon = 19.26; // ~11.8 km east at 69.65° N
    expect(haversineM(69.6492, 18.9553, 69.6492, eastLon)).toBeLessThan(MAX_LOCALITY_DISTANCE_M);
    expect(arctic.lookupLocality(69.6492, eastLon)).toBe('Tromsø');

    // Antimeridian: point at +179.98° should find place at -179.98° (~4.4 km apart on equator)
    const dateline = new GridGazetteer([{ name: 'Dateline Atoll', lat: 0.0, lon: -179.98, pop: 1200 }]);
    expect(dateline.lookupLocality(0.0, 179.98)).toBe('Dateline Atoll');
  });
});

describe('loadGazetteerFromFile', () => {
  it('loads a read-only SQLite file and warns gracefully when missing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vroom-geo-test-'));
    try {
      const dbPath = join(dir, 'cities.sqlite');
      createFixtureSqlite(dbPath);

      const logs: string[] = [];
      const logger = {
        info: (msg: string) => logs.push(`info:${msg}`),
        warn: (msg: string) => logs.push(`warn:${msg}`),
      };

      const loaded = loadGazetteerFromFile(dbPath, logger);
      expect(loaded.size).toBe(5);
      expect(loaded.lookupLocality(39.47, -0.377)).toBe('Valencia');
      expect(loaded.lookupLocality(39.36667, -0.6)).toBe('Monserrat');
      expect(logs).toContain('info:gazetteer loaded');

      const missing = loadGazetteerFromFile(join(dir, 'does-not-exist.sqlite'), logger);
      expect(missing.size).toBe(0);
      expect(missing.lookupLocality(39.47, -0.377)).toBeNull();
      expect(logs.some((l) => l.startsWith('warn:'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('loads the bundled GeoNames cities500.sqlite.gz when present', () => {
    const bundledPath = join(process.cwd(), 'data', 'geonames', 'cities500.sqlite.gz');
    if (!existsSync(bundledPath)) return;

    const gazetteer = loadGazetteerFromFile(bundledPath);
    expect(gazetteer.size).toBe(237_572);
    expect(gazetteer.lookupLocality(39.47, -0.377)).toBe('Valencia');
    expect(gazetteer.lookupLocality(39.36667, -0.6)).toBe('Monserrat');
    expect(gazetteer.lookupLocality(40.4165, -3.70256)).toBe('Madrid');
    expect(gazetteer.lookupLocality(41.38879, 2.15899)).toBe('Barcelona');
    expect(gazetteer.lookupLocality(48.85341, 2.3488)).toBe('Paris');
    expect(gazetteer.lookupLocality(38.0, 2.0)).toBeNull();
  });
});

describe('proxy locality enrichment', () => {
  const fixture = new GridGazetteer([
    { name: 'Valencia', lat: 39.47391, lon: -0.37966, pop: 824340 },
    { name: 'Madrid', lat: 40.4165, lon: -3.70256, pop: 3255944 },
    { name: 'Barcelona', lat: 41.38879, lon: 2.15899, pop: 1686208 },
    { name: 'Paris', lat: 48.85341, lon: 2.3488, pop: 2138551 },
  ]);

  it('enriches trips, charges, parking, and sentry without overwriting dest_name or place_name', async () => {
    const bodies: Record<string, unknown> = {
      trips: {
        vin: '5YJ0000000M0CK000',
        trips: [
          {
            id: 1,
            start_lat: 39.47,
            start_lon: -0.377,
            end_lat: 40.4168,
            end_lon: -3.7038,
            dest_name: 'Puerta del Sol',
          },
          {
            id: 2,
            start_lat: 38.0,
            start_lon: 2.0,
            end_lat: null,
            end_lon: null,
            dest_name: null,
          },
        ],
      },
      charges: {
        vin: '5YJ0000000M0CK000',
        charges: [
          { id: 10, lat: 41.3874, lon: 2.1686 },
          { id: 11, lat: 38.0, lon: 2.0 },
        ],
      },
      parking: {
        vin: '5YJ0000000M0CK000',
        sessions: [{ id: 20, lat: 48.8566, lon: 2.3522, place_name: 'Existing' }],
      },
      sentry: {
        vin: '5YJ0000000M0CK000',
        events: [{ id: 30, lat: 39.47, lon: -0.377 }],
      },
    };

    const { app, deps } = buildTestApp({
      gazetteer: fixture,
      upstream: {
        async get(endpoint) {
          return { status: 200, body: JSON.stringify(bodies[endpoint] ?? { ok: true }) };
        },
        async getTripRoute() {
          return { status: 200, body: '{}' };
        },
      },
    });
    const tsid = createAuthenticatedSession(deps);
    const headers = { Cookie: `tsid=${tsid}` };

    const tripsRes = await app.request('/api/trips', { headers });
    expect(tripsRes.status).toBe(200);
    const tripsJson = (await tripsRes.json()) as {
      trips: { start_locality: string | null; end_locality: string | null; dest_name: string | null }[];
    };
    expect(tripsJson.trips[0]?.start_locality).toBe('Valencia');
    expect(tripsJson.trips[0]?.end_locality).toBe('Madrid');
    expect(tripsJson.trips[0]?.dest_name).toBe('Puerta del Sol');
    expect(tripsJson.trips[1]?.start_locality).toBeNull();
    expect(tripsJson.trips[1]?.end_locality).toBeNull();

    const chargesJson = (await (await app.request('/api/charges', { headers })).json()) as {
      charges: { locality: string | null }[];
    };
    expect(chargesJson.charges[0]?.locality).toBe('Barcelona');
    expect(chargesJson.charges[1]?.locality).toBeNull();

    const parkingJson = (await (await app.request('/api/parking', { headers })).json()) as {
      sessions: { locality: string | null; place_name: string | null }[];
    };
    expect(parkingJson.sessions[0]?.locality).toBe('Paris');
    expect(parkingJson.sessions[0]?.place_name).toBe('Existing');

    const sentryJson = (await (await app.request('/api/sentry', { headers })).json()) as {
      events: { locality: string | null }[];
    };
    expect(sentryJson.events[0]?.locality).toBe('Valencia');
  });

  it('leaves non-enriched endpoints, non-200 bodies, and invalid JSON untouched', async () => {
    const lookup = (lat: number | null | undefined, lon: number | null | undefined) => fixture.lookupLocality(lat, lon);
    expect(enrichProxyBody('latest', '{"vin":"X","latest":[]}', lookup)).toBe('{"vin":"X","latest":[]}');
    expect(enrichProxyBody('trips', 'not-json', lookup)).toBe('not-json');

    const { app, deps } = buildTestApp({
      gazetteer: fixture,
      upstream: fakeUpstream({ error: 'upstream_err' }, 500),
    });
    const tsid = createAuthenticatedSession(deps);
    const res = await app.request('/api/trips', { headers: { Cookie: `tsid=${tsid}` } });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'upstream_err' });
  });
});

describe('LazyGazetteer', () => {
  it('answers exactly like the in-memory grid, on the real data', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vroom-lazy-'));
    try {
      const path = join(dir, 'cities500.sqlite');
      writeFileSync(path, gunzipSync(readFileSync('data/geonames/cities500.sqlite.gz')));
      const db = new DatabaseSync(path);
      db.exec('CREATE INDEX p_lat ON p (lat, lon)');
      const grid = loadGazetteerFromDatabase(db);
      const spots = db.prepare('SELECT lat, lon FROM p WHERE id % 97 = 0').all() as { lat: number; lon: number }[];
      db.close();
      const lazy = new LazyGazetteer(path);
      expect(lazy.size).toBeGreaterThan(200_000);
      const points = [
        ...spots.flatMap(({ lat, lon }, i) => [
          { lat, lon },
          { lat: Math.min(90, lat + ((i % 7) - 3) * 0.04), lon: Math.min(180, lon + ((i % 5) - 2) * 0.05) },
        ]),
        ...[-17.8, -16.5, 52, 65, 71].flatMap((lat) => [179.99, -179.99, 180, -180].map((lon) => ({ lat, lon }))),
        { lat: 78.22, lon: 15.6 },
        { lat: 89.95, lon: 10 },
      ];
      const different = points.filter((p) => lazy.lookupLocality(p.lat, p.lon) !== grid.lookupLocality(p.lat, p.lon));
      expect(different).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
