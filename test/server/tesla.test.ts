import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { telemetryFields } from '../../src/server/tesla/fields.ts';
import { regionFromToken, TeslaService } from '../../src/server/tesla/service.ts';
import { FileTeslaStateStore, type TeslaState, type TeslaStateStore } from '../../src/server/tesla/store.ts';
import type { TeslaStatus } from '../../src/shared/tesla-setup.ts';
import { buildTestApp, fakeClock, silentLogger, TEST_ORIGIN } from '../helpers/app.ts';

const VIN = '5YJ3E1EA7KF000001';
const DAY = 86_400_000;
const PROXY = 'https://signer:4443';

function memoryState(): TeslaStateStore {
  let state: TeslaState = {};
  return {
    read: () => state,
    write: (s) => {
      state = s;
    },
    clear: () => {
      state = {};
    },
  };
}

const jwt = (ou: string, n: number) => `h.${Buffer.from(JSON.stringify({ ou_code: ou, n })).toString('base64url')}.s`;

/** Stand-in for Tesla's auth server, Fleet API and signing proxy. */
function fakeTesla() {
  const calls: { method: string; url: string; body: string; auth: string }[] = [];
  let issued = 0;
  const flags = {
    refreshToken: '',
    badCredentials: false,
    loginRevoked: false,
    keyAdded: true,
    offline: false,
    config: {} as unknown,
  };
  const fakeFetch = (async (input: unknown, init: RequestInit = {}) => {
    const url = String(input);
    const body = String(init.body ?? '');
    const method = init.method ?? 'GET';
    calls.push({ method, url, body, auth: new Headers(init.headers).get('authorization') ?? '' });
    if (flags.offline) throw new TypeError('fetch failed');
    const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
    if (url.endsWith('/oauth2/v3/token')) {
      const form = new URLSearchParams(body);
      if (form.get('grant_type') === 'client_credentials') {
        return flags.badCredentials
          ? json({ error: 'invalid_client', error_description: 'Unknown client' }, 401)
          : json({ access_token: jwt('NA', ++issued), expires_in: 28800 });
      }
      if (form.get('grant_type') === 'refresh_token') {
        if (flags.loginRevoked || form.get('refresh_token') !== flags.refreshToken) {
          return json({ error: 'login_required' }, 401);
        }
      }
      flags.refreshToken = `refresh-${++issued}`;
      return json({ access_token: jwt('EU', issued), refresh_token: flags.refreshToken, expires_in: 28800 });
    }
    if (url.endsWith('/partner_accounts')) return json({ response: {} });
    if (url === `${PROXY}/api/1/vehicles/fleet_telemetry_config`) {
      return flags.keyAdded
        ? json({ response: { updated_vehicles: 1 } })
        : json({ response: { updated_vehicles: 0, skipped_vehicles: { missing_key: [VIN], max_configs: [] } } });
    }
    if (url.endsWith('/fleet_telemetry_config')) return json({ response: { synced: true, config: flags.config } });
    if (url.endsWith('/api/1/vehicles')) return json({ response: [{ vin: VIN, display_name: 'Zoe' }] });
    return json({ error: 'not found' }, 404);
  }) as typeof fetch;
  const to = (part: string) => calls.filter((c) => c.url.includes(part));
  return Object.assign(flags, { calls, to, fetch: fakeFetch });
}

function setup() {
  const clock = fakeClock();
  const api = fakeTesla();
  const store = memoryState();
  const service = new TeslaService({
    store,
    logger: silentLogger,
    origin: 'https://car.example.org',
    signingProxyUrl: PROXY,
    telemetryCa: () => 'CA PEM',
    telemetryPort: 8443,
    now: clock.now,
    fetch: api.fetch,
  });
  const connect = async () => {
    await service.saveApp('id', 'secret');
    const state = new URL(service.startLogin()).searchParams.get('state') ?? '';
    await service.finishLogin('code', state);
    await service.activate(VIN, 'Europe/Paris');
    api.calls.length = 0;
  };
  return { clock, api, store, service, connect };
}

const enabled = (s: TeslaStatus) => {
  if (!s.enabled) throw new Error('disabled');
  return s;
};

describe('guided Tesla connection', () => {
  it('walks through app, sign-in, car and done', async () => {
    const { api, service, store } = setup();
    expect(enabled(service.status())).toMatchObject({
      step: 'app',
      redirectUri: 'https://car.example.org/tesla/callback',
      pairUrl: 'https://tesla.com/_ak/car.example.org',
    });

    await service.saveApp('id', 'secret');
    expect(api.to('/partner_accounts').map((c) => [new URL(c.url).host, c.body])).toEqual([
      ['fleet-api.prd.na.vn.cloud.tesla.com', '{"domain":"car.example.org"}'],
      ['fleet-api.prd.eu.vn.cloud.tesla.com', '{"domain":"car.example.org"}'],
    ]);
    expect(enabled(service.status()).step).toBe('login');

    const url = new URL(service.startLogin());
    expect(url.origin).toBe('https://auth.tesla.com');
    expect(url.searchParams.get('scope')).toBe('openid offline_access vehicle_device_data vehicle_location');
    await service.finishLogin('code', url.searchParams.get('state') ?? '');
    expect(store.read().region).toBe('eu');
    expect(enabled(service.status()).step).toBe('vehicle');

    await service.activate(VIN, 'Europe/Paris');
    const pushed = JSON.parse(api.to(PROXY)[0]?.body ?? '{}');
    expect(pushed.vins).toEqual([VIN]);
    expect(pushed.config).toMatchObject({ hostname: 'car.example.org', port: 8443, ca: 'CA PEM' });
    expect(enabled(service.status())).toMatchObject({ step: 'done', problem: null, vehicleName: 'Zoe' });
    expect(service.vin).toBe(VIN);
  });

  it('reports bad credentials and keeps nothing', async () => {
    const { api, service } = setup();
    api.badCredentials = true;
    await expect(service.saveApp('id', 'nope')).rejects.toMatchObject({ code: 'bad_credentials' });
    expect(enabled(service.status()).step).toBe('app');
  });

  it('rejects a sign-in it did not start, a replayed one and an old one', async () => {
    const { clock, service } = setup();
    await service.saveApp('id', 'secret');
    const start = () => new URL(service.startLogin()).searchParams.get('state') ?? '';
    await expect(service.finishLogin('code', 'forged')).rejects.toMatchObject({ code: 'bad_state' });
    const state = start();
    await service.finishLogin('code', state);
    await expect(service.finishLogin('code', state)).rejects.toMatchObject({ code: 'bad_state' });
    const old = start();
    clock.advance(16 * 60_000);
    await expect(service.finishLogin('code', old)).rejects.toMatchObject({ code: 'bad_state' });
  });

  it('asks for the key until the car has it', async () => {
    const { api, service } = setup();
    api.keyAdded = false;
    await service.saveApp('id', 'secret');
    await service.finishLogin('code', new URL(service.startLogin()).searchParams.get('state') ?? '');
    await expect(service.activate(VIN)).rejects.toMatchObject({ code: 'missing_key' });
    expect(enabled(service.status()).step).toBe('vehicle');
    api.keyAdded = true;
    await service.activate(VIN);
    expect(enabled(service.status()).step).toBe('done');
  });

  it('refuses a car that is not on the account', async () => {
    const { service, connect } = setup();
    await connect();
    await expect(service.activate('5YJ3E1EA7KF000002')).rejects.toMatchObject({ code: 'bad_request' });
  });

  it('uses the single-use refresh token once when calls overlap', async () => {
    const { api, clock, service, connect } = setup();
    await connect();
    clock.advance(9 * 3_600_000);
    await Promise.all([service.vehicles(), service.vehicles(), service.vehicles()]);
    expect(api.to('/oauth2/v3/token')).toHaveLength(1);
  });
});

describe('Tesla connection maintenance', () => {
  it('runs for years without the owner: weekly refresh, configuration renewed before it expires', async () => {
    const { api, clock, store, service, connect } = setup();
    await connect();
    for (let day = 0; day < 800; day += 1) {
      clock.advance(DAY);
      await service.maintain();
      expect((store.read().configExpiresAt ?? 0) - clock.now()).toBeGreaterThan(55 * DAY);
      expect(clock.now() - (store.read().refreshedAt ?? 0)).toBeLessThan(8 * DAY);
    }
    expect(api.to(PROXY)).toHaveLength(2);
    expect(enabled(service.status()).problem).toBeNull();
  });

  it('puts the configuration back when Tesla removed it', async () => {
    const { api, clock, service, connect } = setup();
    await connect();
    api.config = null;
    clock.advance(8 * DAY);
    await service.maintain();
    expect(api.to(PROXY)).toHaveLength(1);
  });

  it('asks the owner to sign in again only when Tesla ends the login', async () => {
    const { api, clock, service, connect } = setup();
    await connect();
    clock.advance(8 * DAY);
    api.offline = true;
    await service.maintain();
    expect(enabled(service.status()).problem).toBeNull();
    api.offline = false;
    api.loginRevoked = true;
    await service.maintain();
    expect(enabled(service.status())).toMatchObject({ step: 'login', problem: 'login' });
    api.loginRevoked = false;
    await service.finishLogin('code', new URL(service.startLogin()).searchParams.get('state') ?? '');
    expect(enabled(service.status())).toMatchObject({ step: 'done', problem: null });
  });

  it('flags a removed key, and recovers by itself once it is back', async () => {
    const { api, clock, service, connect } = setup();
    await connect();
    api.keyAdded = false;
    api.config = null;
    clock.advance(8 * DAY);
    await service.maintain();
    expect(enabled(service.status())).toMatchObject({ step: 'vehicle', problem: 'key' });
    api.keyAdded = true;
    await service.maintain();
    expect(enabled(service.status())).toMatchObject({ step: 'done', problem: null });
  });
});

describe('/api/tesla', () => {
  const headers = { 'Content-Type': 'application/json', Origin: TEST_ORIGIN };

  it('requires a session', async () => {
    const { service } = setup();
    const { app } = buildTestApp({ tesla: service });
    expect((await app.request('/api/tesla')).status).toBe(401);
    const res = await app.request('/api/tesla/app', { method: 'POST', headers, body: '{}' });
    expect(res.status).toBe(401);
  });

  it('never returns the secret or a token, and refuses other origins', async () => {
    const { service, connect } = setup();
    await connect();
    const { app, deps } = buildTestApp({ tesla: service });
    const now = deps.now?.() ?? 0;
    deps.store.ensureOwner('Owner', now);
    deps.store.addPasskey({
      id: 'cred',
      publicKey: new Uint8Array([1]),
      counter: 0,
      transports: [],
      deviceType: 'multiDevice',
      backedUp: true,
      label: 'x',
      createdAt: now,
      lastUsedAt: null,
    } as never);
    const cookie = `tsid=${deps.sessions.create('cred', null).cookieValue}`;
    const res = await app.request('/api/tesla', { headers: { Cookie: cookie } });
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(text).toContain('"step":"done"');
    expect(text).not.toMatch(/secret|refresh-|accessToken/);

    const evil = await app.request('/api/tesla', {
      method: 'DELETE',
      headers: { ...headers, Cookie: cookie, Origin: 'https://evil.example' },
    });
    expect(evil.status).toBe(403);
    const gone = await app.request('/api/tesla', { method: 'DELETE', headers: { ...headers, Cookie: cookie } });
    expect(await gone.json()).toMatchObject({ enabled: true, step: 'app' });
  });
});

describe('Tesla helpers', () => {
  it('streams the same fields as push_telemetry_config.py', () => {
    const out = execFileSync(
      'python3',
      ['-c', 'import json, push_telemetry_config as p; print(json.dumps(p.build_fields()))'],
      { cwd: 'telemetry/scripts', encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } },
    );
    expect(telemetryFields()).toEqual(JSON.parse(out));
  });

  it('reads the region from a token and ignores junk', () => {
    expect(regionFromToken(jwt('EU', 1))).toBe('eu');
    expect(regionFromToken(jwt('CN', 1))).toBeNull();
    expect(regionFromToken('junk')).toBeNull();
  });

  it('stores the state in a private file that survives a restart', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vroom-tesla-'));
    new FileTeslaStateStore(dir).write({ clientId: 'id', refreshToken: 'r' });
    expect(statSync(join(dir, 'tesla.json')).mode & 0o777).toBe(0o600);
    expect(new FileTeslaStateStore(dir).read()).toEqual({ clientId: 'id', refreshToken: 'r' });
    expect(readFileSync(join(dir, 'tesla.json'), 'utf8')).toContain('"r"');
  });
});
