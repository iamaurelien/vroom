import { Hono } from 'hono';
import {
  type LiveShareData,
  normalizeCreateShareInput,
  type SharedLatLon,
  type SharePrecision,
} from '../../shared/share-api.ts';
import { type LiveStatus, parseLatest } from '../../shared/signals.ts';
import type { LatestResponse, TripsResponse } from '../../shared/upstream-types.ts';
import type { Gazetteer } from '../geonames/gazetteer.ts';
import { readJsonBody } from '../http/body.ts';
import type { AppEnv } from '../http/env.ts';
import { type UpstreamClient, UpstreamError } from '../proxy/upstream.ts';
import type { ShareStore } from './store.ts';

/**
 * Live trip sharing routes. See docs/share-live-tracking.md.
 *
 * Owner side (session + CSRF, mounted by app.ts under /api/shares):
 *   POST   /api/shares        create a link (token returned once)
 *   GET    /api/shares        list active links (never includes tokens)
 *   DELETE /api/shares/:id    revoke a link
 *
 * Public side (no session, rate-limited by app.ts under /share/*):
 *   GET    /share/:id         tracking page (token in the URL fragment)
 *   GET    /share/:id/data    minimal live DTO, Bearer token required
 */

export interface ShareDeps {
  shares: ShareStore;
  upstream: UpstreamClient;
  /** Absolute origin used to build the URL handed to the owner. */
  origin: string;
  /** Built tracking page (dist/web/share.html); null when the frontend is not served from here. */
  page: () => string | null;
  /** Names the destination's city when the share hides the exact destination. */
  gazetteer?: Gazetteer | undefined;
  now?: () => number;
}

const ID_PATTERN = /^[A-Za-z0-9_-]{8,32}$/;

function roundCoord(lat: number, lon: number, precision: SharePrecision): { lat: number; lon: number } {
  const digits = precision === 'exact' ? null : precision === 'approx' ? 2 : 1;
  if (digits === null) return { lat, lon };
  const factor = 10 ** digits;
  return { lat: Math.round(lat * factor) / factor, lon: Math.round(lon * factor) / factor };
}

function toShared(
  status: LiveStatus,
  precision: SharePrecision,
  gazetteer: Gazetteer | undefined,
): Omit<LiveShareData, 'precision' | 'expiresAt'> {
  const loc = status.location
    ? {
        ...roundCoord(status.location.value.lat, status.location.value.lon, precision),
        updatedAt: status.location.updatedAt,
      }
    : null;
  const destLoc: SharedLatLon | null = status.destination?.location
    ? {
        ...roundCoord(status.destination.location.lat, status.destination.location.lon, precision),
        updatedAt: null,
      }
    : null;
  // A destination name is often a street address or "Home", so it is as precise as exact
  // coordinates. Rounded shares only get the nearest city, looked up from the rounded point.
  const destName =
    precision === 'exact'
      ? (status.destination?.name ?? null)
      : destLoc
        ? (gazetteer?.lookupLocality(destLoc.lat, destLoc.lon) ?? null)
        : null;
  return {
    location: loc,
    destination: status.destination ? { name: destName, location: destLoc } : null,
    batteryPercent: status.batteryPercent?.value ?? null,
    rangeKm: status.rangeKm?.value ?? null,
    speedKmh: status.speedKmh?.value ?? null,
    isCharging: status.isCharging,
    chargePowerKw: status.chargePowerKw?.value ?? null,
    minutesToArrival: status.minutesToArrival?.value ?? null,
    distanceToArrivalKm: status.distanceToArrivalKm?.value ?? null,
    expectedArrivalPercent: status.expectedArrivalPercent?.value ?? null,
    locked: status.locked?.value ?? null,
    gear: status.gear?.value ?? null,
    lastUpdate: status.lastUpdate,
  };
}

/** Trips are returned newest first; the open one, if any, is among the latest few. */
const RECENT_TRIPS = 5;

/** Id of the trip in progress, null when there is none, undefined when the ingestor is unreachable. */
async function openTripId(upstream: UpstreamClient): Promise<number | null | undefined> {
  const res = await fetchJson<TripsResponse>(upstream, 'trips');
  if (!Array.isArray(res?.trips)) return undefined;
  return res.trips.find((trip) => trip.status === 'open')?.id ?? null;
}

async function fetchJson<T>(upstream: UpstreamClient, endpoint: 'latest' | 'trips'): Promise<T | null> {
  try {
    const res = await upstream.get(endpoint, endpoint === 'trips' ? { limit: RECENT_TRIPS } : {});
    if (res.status < 200 || res.status >= 300) return null;
    return JSON.parse(res.body) as T;
  } catch (err) {
    if (err instanceof UpstreamError) return null;
    throw err;
  }
}

function bearerToken(header: string | undefined): string {
  if (!header?.startsWith('Bearer ')) return '';
  return header.slice('Bearer '.length).trim();
}

/** Owner management routes, mounted at /api/shares behind requireSession. */
export function ownerShareRoutes(deps: ShareDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const now = deps.now ?? Date.now;

  app.post('/shares', async (c) => {
    const read = await readJsonBody(c);
    if (!read.ok) return read.response;
    const input = normalizeCreateShareInput(read.body);
    if (!input) return c.json({ error: 'bad_request' }, 400);

    const createdAt = now();
    let tripId: number | null = null;
    if (input.untilTripEnd) {
      const open = await openTripId(deps.upstream);
      if (open === undefined) return c.json({ error: 'upstream_unavailable' }, 502);
      if (open === null) return c.json({ error: 'no_trip_in_progress' }, 400);
      tripId = open;
    }

    const expiresAt = createdAt + input.expiresInMinutes * 60_000;
    const { record, token } = deps.shares.create({
      label: input.label,
      precision: input.precision,
      createdAt,
      expiresAt,
      tripId,
    });
    return c.json(
      {
        id: record.id,
        label: record.label,
        precision: record.precision,
        createdAt: record.createdAt,
        expiresAt: record.expiresAt,
        untilTripEnd: record.untilTripEnd,
        lastAccessedAt: record.lastAccessedAt,
        url: `${deps.origin}/share/${record.id}#t=${token}`,
      },
      201,
    );
  });

  app.get('/shares', (c) => c.json({ shares: deps.shares.listActive(now()) }));

  app.delete('/shares/:id', (c) => {
    // State-changing: app.ts mounts the same JSON + exact-Origin CSRF guard as
    // every other mutating /api endpoint.
    const id = c.req.param('id');
    if (!ID_PATTERN.test(id)) return c.json({ error: 'not_found' }, 404);
    if (!deps.shares.revoke(id)) return c.json({ error: 'not_found' }, 404);
    return c.json({ ok: true });
  });

  return app;
}

/** Public tracking page + data, mounted at /share. No session: the token is the credential. */
export function publicShareRoutes(deps: ShareDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const now = deps.now ?? Date.now;

  app.get('/:id', (c) => {
    const id = c.req.param('id');
    if (!ID_PATTERN.test(id)) return c.json({ error: 'not_found' }, 404);
    const page = deps.page();
    if (page === null) return c.json({ error: 'not_found' }, 404);
    c.header('X-Robots-Tag', 'noindex, nofollow');
    return c.html(page);
  });

  app.get('/:id/data', async (c) => {
    const id = c.req.param('id');
    const record = ID_PATTERN.test(id)
      ? deps.shares.resolve(id, bearerToken(c.req.header('authorization')), now())
      : null;
    if (!record) return c.json({ error: 'unauthorized' }, 401);

    // Compare trip ids, not just "is a trip open": nobody may have polled between two trips.
    // When the ingestor cannot confirm the trip is still running, no position is sent.
    if (record.untilTripEnd) {
      const open = await openTripId(deps.upstream);
      if (open === undefined) return c.json({ error: 'upstream_unavailable' }, 502);
      if (open === null || open !== record.tripId) {
        deps.shares.revoke(id);
        return c.json({ error: 'trip_ended' }, 410);
      }
    }

    const latest = await fetchJson<LatestResponse>(deps.upstream, 'latest');
    if (latest === null) return c.json({ error: 'upstream_unavailable' }, 502);

    deps.shares.touch(id, now());
    const status = parseLatest(latest.vin ?? '', latest.latest ?? []);
    const data: LiveShareData = {
      precision: record.precision,
      expiresAt: record.expiresAt,
      ...toShared(status, record.precision, deps.gazetteer),
    };
    return c.json(data);
  });

  return app;
}
