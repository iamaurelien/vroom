import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type { UpstreamClient } from '../../src/server/proxy/upstream.ts';
import { SqliteShareStore } from '../../src/server/share/store.ts';
import { buildTestApp, TEST_ORIGIN } from '../helpers/app.ts';

function createSession(deps: ReturnType<typeof buildTestApp>['deps']): string {
  deps.store.addPasskey({
    id: 'cred-test',
    publicKey: new Uint8Array([1, 2, 3]),
    counter: 0,
    transports: ['internal'],
    deviceType: 'multiDevice',
    backedUp: true,
    label: 'iPhone',
    createdAt: 1000,
    lastUsedAt: null,
  });
  return deps.sessions.create('cred-test', 'iPhone').cookieValue;
}

const LATEST_BODY = {
  vin: '5YJ3E1EA7KF000001',
  latest: [
    { signal_name: 'Soc', value_text: null, value_num: 80, updated_at: '2025-01-15T08:00:00Z' },
    { signal_name: 'VehicleSpeed', value_text: null, value_num: 60, updated_at: '2025-01-15T08:00:00Z' },
    {
      signal_name: 'Location',
      value_text: '{"latitude":48.8566,"longitude":2.3522}',
      value_num: null,
      updated_at: '2025-01-15T08:00:00Z',
    },
    { signal_name: 'DestinationName', value_text: 'Home', value_num: null, updated_at: '2025-01-15T08:00:00Z' },
    {
      signal_name: 'DestinationLocation',
      value_text: '{"latitude":48.9,"longitude":2.4}',
      value_num: null,
      updated_at: '2025-01-15T08:00:00Z',
    },
    { signal_name: 'Odometer', value_text: null, value_num: 12345, updated_at: '2025-01-15T08:00:00Z' },
  ],
};

function fakeLiveUpstream(state: { openTrips: number }): UpstreamClient {
  return {
    async get(endpoint) {
      if (endpoint === 'latest') return { status: 200, body: JSON.stringify(LATEST_BODY) };
      if (endpoint === 'stats') {
        return { status: 200, body: JSON.stringify({ events: 1, open_trips: state.openTrips, open_charges: 0 }) };
      }
      return { status: 200, body: '{}' };
    },
    async getTripRoute() {
      return { status: 200, body: '{}' };
    },
  };
}

function setup(openTrips = 1) {
  const state = { openTrips };
  const shares = new SqliteShareStore(new DatabaseSync(':memory:'));
  const built = buildTestApp({ upstream: fakeLiveUpstream(state), shares });
  const tsid = createSession(built.deps);
  return { ...built, state, shares, tsid };
}

function postShare(tsid: string, body: unknown, origin = TEST_ORIGIN) {
  return {
    method: 'POST',
    headers: { Cookie: `tsid=${tsid}`, Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}

async function createShare(app: ReturnType<typeof buildTestApp>['app'], tsid: string, body: unknown) {
  const res = await app.request('/api/shares', postShare(tsid, body));
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; url: string };
}

function tokenOf(url: string): string {
  return url.split('#t=')[1] ?? '';
}

describe('live trip sharing', () => {
  it('POST /api/shares without session -> 401', async () => {
    const { app } = setup();
    const res = await app.request('/api/shares', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: TEST_ORIGIN },
      body: '{}',
    });
    expect(res.status).toBe(401);
  });

  it('POST /api/shares with a foreign Origin -> 403', async () => {
    const { app, tsid } = setup();
    const res = await app.request('/api/shares', postShare(tsid, {}, 'http://evil.example'));
    expect(res.status).toBe(403);
  });

  it('create returns a one-time URL; the list never exposes the token', async () => {
    const { app, tsid } = setup();
    const created = await createShare(app, tsid, { label: 'Home', precision: 'approx', expiresInMinutes: 60 });
    expect(created.url).toMatch(new RegExp(`^${TEST_ORIGIN.replaceAll('.', '\\.')}/share/[A-Za-z0-9_-]+#t=.+`));
    const token = tokenOf(created.url);
    expect(token.length).toBeGreaterThanOrEqual(32);

    const listRes = await app.request('/api/shares', { headers: { Cookie: `tsid=${tsid}` } });
    expect(listRes.status).toBe(200);
    const list = (await listRes.json()) as { shares: Record<string, unknown>[] };
    expect(list.shares).toHaveLength(1);
    expect(list.shares[0]?.id).toBe(created.id);
    expect(JSON.stringify(list)).not.toContain(token);
    expect(JSON.stringify(list)).not.toContain('token_hash');
  });

  it('public data needs the bearer token and only exposes the minimal DTO, coordinates rounded', async () => {
    const { app, tsid } = setup();
    const created = await createShare(app, tsid, { precision: 'approx', expiresInMinutes: 60 });
    const token = tokenOf(created.url);

    expect((await app.request(`/share/${created.id}/data`)).status).toBe(401);
    expect(
      (await app.request(`/share/${created.id}/data`, { headers: { Authorization: 'Bearer wrong' } })).status,
    ).toBe(401);

    const res = await app.request(`/share/${created.id}/data`, { headers: { Authorization: `Bearer ${token}` } });
    expect(res.status).toBe(200);
    const data = (await res.json()) as Record<string, unknown>;
    expect(data.location).toEqual({ lat: 48.86, lon: 2.35, updatedAt: '2025-01-15T08:00:00Z' });
    expect(data.batteryPercent).toBe(80);
    expect(data.speedKmh).toBeCloseTo(96.57, 1);
    expect((data.destination as { name: string }).name).toBe('Home');
    expect(data).not.toHaveProperty('vin');
    expect(data).not.toHaveProperty('odometerKm');
  });

  it('revoke kills the link immediately (and DELETE needs the exact Origin)', async () => {
    const { app, tsid } = setup();
    const created = await createShare(app, tsid, { expiresInMinutes: 60 });
    const token = tokenOf(created.url);

    const noOrigin = await app.request(`/api/shares/${created.id}`, {
      method: 'DELETE',
      headers: { Cookie: `tsid=${tsid}`, 'Content-Type': 'application/json' },
    });
    expect(noOrigin.status).toBe(403);

    const del = await app.request(`/api/shares/${created.id}`, {
      method: 'DELETE',
      headers: { Cookie: `tsid=${tsid}`, Origin: TEST_ORIGIN, 'Content-Type': 'application/json' },
    });
    expect(del.status).toBe(200);

    const res = await app.request(`/share/${created.id}/data`, { headers: { Authorization: `Bearer ${token}` } });
    expect(res.status).toBe(401);
  });

  it('an expired link stops resolving', async () => {
    const { app, tsid, clock } = setup();
    const created = await createShare(app, tsid, { expiresInMinutes: 60 });
    clock.advance(61 * 60_000);
    const res = await app.request(`/share/${created.id}/data`, {
      headers: { Authorization: `Bearer ${tokenOf(created.url)}` },
    });
    expect(res.status).toBe(401);
  });

  it('untilTripEnd requires an open trip, then dies with 410 when the trip ends', async () => {
    const noTrip = setup(0);
    const refused = await noTrip.app.request('/api/shares', postShare(noTrip.tsid, { untilTripEnd: true }));
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ error: 'no_trip_in_progress' });

    const { app, tsid, state } = setup(1);
    const created = await createShare(app, tsid, { untilTripEnd: true });
    const token = tokenOf(created.url);
    const alive = await app.request(`/share/${created.id}/data`, { headers: { Authorization: `Bearer ${token}` } });
    expect(alive.status).toBe(200);

    state.openTrips = 0;
    const ended = await app.request(`/share/${created.id}/data`, { headers: { Authorization: `Bearer ${token}` } });
    expect(ended.status).toBe(410);
    expect(await ended.json()).toEqual({ error: 'trip_ended' });

    const after = await app.request(`/share/${created.id}/data`, { headers: { Authorization: `Bearer ${token}` } });
    expect(after.status).toBe(401);
  });

  it('the public page is served with its own CSP while the app CSP stays strict', async () => {
    const { app, tsid } = setup();
    const created = await createShare(app, tsid, { expiresInMinutes: 60 });

    const page = await app.request(`/share/${created.id}`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('Live trip tracking');
    expect(page.headers.get('content-security-policy')).toContain('unsafe-inline');
    expect(page.headers.get('x-robots-tag')).toContain('noindex');

    const health = await app.request('/healthz');
    expect(health.headers.get('content-security-policy') ?? '').not.toContain('unsafe-inline');
  });
});
