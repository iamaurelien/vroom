import { createHmac } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gunzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { type CloudDeps, createCloudApp, PURGE_AFTER_MS } from '../../src/server/cloud/app.ts';
import { type CloudConfig, loadCloudConfig } from '../../src/server/cloud/config.ts';
import { createCloudServer, tenantOf } from '../../src/server/cloud/server.ts';
import { newSlug, SLUG_PATTERN, TenantStore } from '../../src/server/cloud/store.ts';
import { StripeClient, verifyEvent } from '../../src/server/cloud/stripe.ts';
import { Supervisor } from '../../src/server/cloud/supervisor.ts';
import { loadConfig } from '../../src/server/config.ts';
import { FileConsentStore } from '../../src/server/hosted/consent.ts';
import type { ToHost } from '../../src/server/hosted/link.ts';
import { TeslaService } from '../../src/server/tesla/service.ts';
import type { TeslaState } from '../../src/server/tesla/store.ts';
import { buildTestApp, silentLogger, TEST_ORIGIN } from '../helpers/app.ts';

const VIN = '5YJ3E1EA7KF000001';
const NOW = Date.UTC(2026, 11, 25);
const SECRET = 'whsec_test';
const ENV = {
  DOMAIN: 'cloud.example.org',
  TESLA_CLIENT_ID: 'id',
  TESLA_CLIENT_SECRET: 'tesla-secret',
  STRIPE_SECRET_KEY: 'sk_test_1',
  STRIPE_WEBHOOK_SECRET: SECRET,
  HOSTED_SALES: 'open',
  HOSTED_OPERATOR: 'Vroom Host',
  HOSTED_CONTACT: 'privacy@example.org',
  HOSTED_PRIVACY_URL: 'https://example.org/privacy',
};

const operator = { name: 'Vroom Host', contact: 'privacy@example.org', privacyUrl: 'https://example.org/privacy' };

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
});
function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'vroom-cloud-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const vapid = { publicKey: 'p', privateKey: 'k' };
const sale = (n: number) => ({
  slug: newSlug(),
  checkoutId: `cs_test_${String(n).padStart(12, '0')}`,
  paymentIntent: `pi_${n}`,
  email: `buyer${n}@example.org`,
  vapid,
  now: NOW,
});

function sign(body: string, at = NOW, secret = SECRET): string {
  const t = Math.floor(at / 1000);
  return `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;
}

function setup(env: Record<string, string> = {}) {
  const config = loadCloudConfig({ ...ENV, ...env });
  const store = new TenantStore(new DatabaseSync(':memory:'));
  const stripeCalls: { url: string; form: URLSearchParams }[] = [];
  const checkouts: Record<string, unknown> = {};
  const stripe = new StripeClient('sk_test_1', (async (input: unknown, init: RequestInit = {}) => {
    const url = String(input);
    stripeCalls.push({ url, form: new URLSearchParams(String(init.body ?? '')) });
    if (init.method === 'POST') {
      return Response.json({ id: 'cs_test_new', url: 'https://checkout.stripe.com/c/pay/cs_test_new' });
    }
    const found = checkouts[url.split('/').pop() ?? ''];
    return found ? Response.json(found) : Response.json({ error: { message: 'No such session' } }, { status: 404 });
  }) as typeof fetch);
  const started: number[] = [];
  const closed: [number, number][] = [];
  const supervisor: CloudDeps['supervisor'] = {
    start: async (id) => void started.push(id),
    close: async (id, purgeAt) => {
      closed.push([id, purgeAt]);
      store.close(id, purgeAt);
    },
    ready: async () => true,
    setupLink: (t) => `https://${t.slug}.${config.domain}/setup#link=token`,
    origin: (t) => `https://${t.slug}.${config.domain}`,
  };
  const app = createCloudApp({ config, store, stripe, supervisor, logger: silentLogger, now: () => NOW });
  const hook = (event: unknown, signature?: string) => {
    const body = JSON.stringify(event);
    return app.request('/stripe/webhook', {
      method: 'POST',
      headers: { 'stripe-signature': signature ?? sign(body), 'content-length': String(body.length) },
      body,
    });
  };
  return { app, config, store, stripeCalls, checkouts, started, closed, hook };
}

const paid = (slug: string, extra: Record<string, unknown> = {}) => ({
  id: 'cs_test_000000000001',
  payment_status: 'paid',
  payment_intent: 'pi_1',
  customer_details: { email: 'buyer@example.org' },
  metadata: { product: 'vroom-hosted', slug },
  ...extra,
});

describe('buying a hosted Vroom', () => {
  it('sends the buyer to Stripe with the price and their future address', async () => {
    const { app, stripeCalls } = setup();
    const res = await app.request('/buy');
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('https://checkout.stripe.com/c/pay/cs_test_new');
    const form = stripeCalls[0]?.form;
    expect(form?.get('mode')).toBe('payment');
    expect(form?.get('line_items[0][price_data][unit_amount]')).toBe('14900');
    expect(form?.get('line_items[0][price_data][currency]')).toBe('eur');
    expect(form?.get('consent_collection[terms_of_service]')).toBe('required');
    const slug = form?.get('metadata[slug]') ?? '';
    expect(slug).toMatch(SLUG_PATTERN);
    expect(form?.get('payment_intent_data[description]')).toBe(`Vroom: https://${slug}.cloud.example.org`);
  });

  it('sells nothing until sales are open, or once every place is taken', async () => {
    const shut = setup({ HOSTED_SALES: 'closed' });
    expect(await (await shut.app.request('/buy')).text()).toContain('Not open yet');
    expect(shut.stripeCalls).toHaveLength(0);

    const full = setup({ HOSTED_MAX_CARS: '1' });
    const tenant = full.store.create(sale(1));
    const res = await full.app.request('/buy', { headers: { 'accept-language': 'fr-FR,fr;q=0.9' } });
    expect(await res.text()).toContain('Toutes les places sont prises');
    full.store.close(tenant.id, NOW);
    expect((await full.app.request('/buy')).status).toBe(303);
  });

  it('creates one Vroom per payment, whichever of the webhook and the buyer comes first', async () => {
    const { app, store, started, checkouts, hook } = setup();
    const session = paid(newSlug());
    checkouts[session.id] = session;
    const welcome = await app.request(`/welcome?session=${session.id}`);
    expect(await welcome.text()).toContain(`https://${session.metadata.slug}.cloud.example.org/setup#link=token`);
    expect(welcome.headers.get('referrer-policy')).toBe('no-referrer');
    expect((await hook({ type: 'checkout.session.completed', data: { object: session } })).status).toBe(200);
    expect(store.list()).toHaveLength(1);
    expect(store.list()[0]).toMatchObject({ email: 'buyer@example.org', status: 'active' });
    expect(new Set(started)).toEqual(new Set([1]));
  });

  it('ignores unpaid checkouts, other products and forged events', async () => {
    const { app, store, checkouts, hook } = setup();
    const unpaid = paid(newSlug(), { payment_status: 'unpaid' });
    checkouts[unpaid.id] = unpaid;
    expect(await (await app.request(`/welcome?session=${unpaid.id}`)).text()).toContain('Waiting for your payment');
    await hook({ type: 'checkout.session.completed', data: { object: unpaid } });
    await hook({ type: 'checkout.session.completed', data: { object: paid(newSlug(), { metadata: {} }) } });
    await hook({ type: 'checkout.session.completed', data: { object: paid('../../etc') } });
    const good = { type: 'checkout.session.completed', data: { object: paid(newSlug()) } };
    expect((await hook(good, sign(JSON.stringify(good), NOW, 'other'))).status).toBe(400);
    expect((await hook(good, sign(JSON.stringify(good), NOW - 600_000))).status).toBe(400);
    expect((await hook(good, 'nonsense')).status).toBe(400);
    expect(store.list()).toHaveLength(0);
  });

  it('refuses every event when no webhook secret is set', () => {
    expect(verifyEvent('{}', sign('{}', NOW, ''), '', NOW)).toBeNull();
  });

  it('closes on a full refund only, and frees the place', async () => {
    const { store, closed, hook } = setup();
    const tenant = store.create(sale(1));
    await hook({ type: 'charge.refunded', data: { object: { refunded: false, payment_intent: 'pi_1' } } });
    expect(closed).toEqual([]);
    await hook({ type: 'charge.refunded', data: { object: { refunded: true, payment_intent: 'pi_1' } } });
    expect(closed).toEqual([[tenant.id, NOW + PURGE_AFTER_MS]]);
    expect(store.sold()).toBe(0);
  });

  it('sends the return from Tesla to the right customer only', async () => {
    const { app, store } = setup();
    const { slug } = store.create(sale(1));
    const res = await app.request(`/tesla/callback?code=abc&state=${slug}.xyz`);
    expect(res.headers.get('location')).toBe(
      `https://${slug}.cloud.example.org/tesla/callback?code=abc&state=${slug}.xyz`,
    );
    for (const state of ['nobody2345.x', 'evil.com/.x', '']) {
      expect((await app.request(`/tesla/callback?code=abc&state=${state}`)).status).toBe(404);
    }
  });
});

describe('customers', () => {
  it('gives a car to one customer at a time', () => {
    const store = new TenantStore(new DatabaseSync(':memory:'));
    const a = store.create(sale(1));
    const b = store.create(sale(2));
    expect(store.claimVin(a.id, VIN)).toBeNull();
    expect(store.claimVin(a.id, VIN)).toBeNull();
    expect(store.claimVin(b.id, VIN)?.id).toBe(a.id);
    expect(store.byId(a.id)).toMatchObject({ vin: null, lastVin: VIN });
    expect(store.byId(b.id)).toMatchObject({ vin: VIN });
  });

  it('forgets the person once deleted, and does not resell the place', () => {
    const store = new TenantStore(new DatabaseSync(':memory:'));
    const a = store.create(sale(1));
    store.claimVin(a.id, VIN);
    store.markDeleted(a.id);
    expect(store.byId(a.id)).toMatchObject({ status: 'deleted', email: null, vin: null, lastVin: null });
    expect(store.sold()).toBe(1);
  });

  it('routes an address only to an active customer', () => {
    const { config, store } = setup();
    const routing = { config, store, supervisor: { port: () => 0 } };
    const { slug, id } = store.create(sale(1));
    expect(tenantOf(`${slug}.cloud.example.org:443`, routing)?.id).toBe(id);
    for (const host of [`x.${slug}.cloud.example.org`, `${slug}.example.org`, 'cloud.example.org', undefined]) {
      expect(tenantOf(host, routing)).toBeNull();
    }
    store.close(id, NOW);
    expect(tenantOf(`${slug}.cloud.example.org`, routing)).toBeNull();
  });
});

describe('the shared Tesla app', () => {
  function hostedService() {
    let state: TeslaState = {};
    const vins: (string | null)[] = [];
    const calls: { url: string; method: string; body: string }[] = [];
    const service = new TeslaService({
      store: {
        read: () => state,
        write: (s) => {
          state = s;
        },
        clear: () => {
          state = {};
        },
      },
      logger: silentLogger,
      origin: 'https://abc2345678.cloud.example.org',
      signingProxyUrl: 'https://signer:4443',
      telemetryCa: () => 'CA',
      telemetryPort: 8443,
      app: { clientId: 'id', clientSecret: 'secret', domain: 'cloud.example.org', operator },
      consents: new FileConsentStore(tmp()),
      onVin: (vin) => vins.push(vin),
      fetch: (async (input: unknown, init: RequestInit = {}) => {
        const url = String(input);
        calls.push({ url, method: init.method ?? 'GET', body: String(init.body ?? '') });
        if (url.endsWith('/token')) return Response.json({ access_token: 'a.b.c', refresh_token: 'r' });
        if (url.endsWith('/vehicles')) return Response.json({ response: [{ vin: VIN }] });
        return Response.json({ response: { updated_vehicles: 1 } });
      }) as typeof fetch,
    });
    return { service, vins, calls, state: () => state };
  }

  it('skips the developer app step and never stores its secret with the customer', async () => {
    const { service, vins, calls, state } = hostedService();
    expect(service.status()).toMatchObject({
      hosted: true,
      step: 'consent',
      operator,
      redirectUri: 'https://cloud.example.org/tesla/callback',
      pairUrl: 'https://tesla.com/_ak/cloud.example.org',
    });
    expect(() => service.startLogin()).toThrow('bad_request');
    await expect(service.consent({ vehicle: true, tesla: false, location: true })).rejects.toThrow('bad_request');
    await service.consent({ vehicle: true, tesla: true, location: true });
    await expect(service.saveApp('other', 'app')).rejects.toThrow('bad_request');
    const oauthState = new URL(service.startLogin()).searchParams.get('state') ?? '';
    expect(oauthState).toMatch(/^abc2345678\.[\w-]{32}$/);
    await service.finishLogin('code', oauthState);
    await service.activate(VIN);
    expect(vins).toEqual([VIN]);
    expect(service.status()).toMatchObject({ step: 'done' });
    expect(JSON.parse(calls.at(-1)?.body ?? '').config.hostname).toBe('cloud.example.org');
    expect(calls.some((c) => c.url.includes('partner_accounts'))).toBe(false);
    expect(JSON.stringify(state())).not.toContain('secret');
  });

  it('leaves the new owner’s stream alone after losing the car', async () => {
    const { service, vins, calls } = hostedService();
    await service.consent({ vehicle: true, tesla: true, location: true });
    const oauthState = new URL(service.startLogin()).searchParams.get('state') ?? '';
    await service.finishLogin('code', oauthState);
    await service.activate(VIN);
    service.release();
    expect(service.status()).toMatchObject({ step: 'vehicle' });
    await service.disconnect();
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    expect(vins).toEqual([VIN, null]);
  });

  it('collects no location without its own consent, and stops when it is withdrawn', async () => {
    const { service, calls, state } = hostedService();
    const connect = async () => {
      const url = new URL(service.startLogin());
      await service.finishLogin('code', url.searchParams.get('state') ?? '');
      await service.activate(VIN);
      return url.searchParams.get('scope');
    };
    const sent = () => Object.keys(JSON.parse(calls.at(-1)?.body ?? '').config.fields);
    const places = ['Location', 'DestinationLocation', 'DestinationName'];

    await service.consent({ vehicle: true, tesla: true, location: false });
    expect(await connect()).not.toContain('vehicle_location');
    expect(sent()).not.toEqual(expect.arrayContaining(places.slice(0, 1)));
    expect(sent()).toContain('Soc');

    // Allowing it later goes through Tesla again.
    await service.consent({ vehicle: true, tesla: true, location: true });
    expect(service.status()).toMatchObject({ step: 'login' });
    expect(await connect()).toContain('vehicle_location');
    expect(sent()).toEqual(expect.arrayContaining(places));

    await service.consent({ vehicle: true, tesla: true, location: false });
    expect(sent().filter((name) => places.includes(name))).toEqual([]);
    expect(service.status()).toMatchObject({ step: 'done', consent: { location: false } });
    expect(state().configStale).toBe(false);

    await service.disconnect();
    expect(service.status()).toMatchObject({ step: 'consent', consent: null });
  });

  it('needs its whole configuration', () => {
    expect(() => loadConfig({ HOSTED_DOMAIN: 'cloud.example.org', ORIGIN: 'https://a.cloud.example.org' })).toThrow(
      'HOSTED_DOMAIN needs',
    );
  });
});

describe('the customer’s data', () => {
  const hosted = (historyDb: string) => ({
    clientId: 'i',
    clientSecret: 's',
    domain: 'cloud.example.org',
    operator,
    historyDb,
  });

  it('needs a session and the right origin', async () => {
    const sent: ToHost[] = [];
    const host = { send: (m: ToHost) => void sent.push(m), listen: () => {} };
    const { app } = buildTestApp({ account: { hosted: hosted('/none'), host } });
    expect((await app.request('/api/account/export')).status).toBe(401);
    const headers = { Origin: TEST_ORIGIN, 'Content-Type': 'application/json' };
    expect((await app.request('/api/account', { method: 'DELETE', headers })).status).toBe(401);
    expect(sent).toEqual([]);
  });

  it('exports both databases as a readable archive and cleans up', async () => {
    const { exportArchive } = await import('../../src/server/hosted/export.ts');
    const dataDir = tmp();
    const historyDb = join(dataDir, 'vehicle.db');
    for (const [path, value] of [
      [historyDb, 'trip'],
      [join(dataDir, 'auth.sqlite'), 'place'],
    ] as const) {
      const db = new DatabaseSync(path);
      db.exec(`PRAGMA journal_mode = WAL; CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('${value}')`);
      db.close();
    }
    const chunks: Buffer[] = [];
    const archive = exportArchive({ dataDir, historyDb, now: NOW });
    for await (const chunk of archive) chunks.push(chunk as Buffer);
    const tar = gunzipSync(Buffer.concat(chunks));
    const out = tmp();
    writeFileSync(join(out, 'x.tar'), tar);
    const { execFileSync } = await import('node:child_process');
    execFileSync('tar', ['xf', join(out, 'x.tar'), '-C', out]);
    const read = (path: string) => new DatabaseSync(join(out, path)).prepare('SELECT v FROM t').get();
    expect(read('data/history/vehicle.db')).toEqual({ v: 'trip' });
    expect(read('data/vroom/auth.sqlite')).toEqual({ v: 'place' });
    await new Promise((r) => setTimeout(r, 50));
    const { readdirSync } = await import('node:fs');
    expect(readdirSync(dataDir).filter((f) => f.startsWith('export-'))).toEqual([]);
  });
});

/** Real processes: the actual Vroom server, and a stand-in ingestor that writes down its settings. */
describe('running customers', () => {
  async function until(check: () => unknown, ms = 15_000): Promise<void> {
    const end = Date.now() + ms;
    while (!(await check())) {
      if (Date.now() > end) throw new Error(`timed out: ${check}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  function fleet() {
    const dataDir = tmp();
    const config: CloudConfig = { ...loadCloudConfig(ENV), dataDir };
    const store = new TenantStore(new DatabaseSync(':memory:'));
    const ca = join(dataDir, 'ca.pem');
    writeFileSync(ca, 'CA', { mode: 0o644 });
    const ingestor = join(dataDir, 'ingestor.mjs');
    writeFileSync(
      ingestor,
      `import { writeFileSync } from 'node:fs';
       writeFileSync('history/env.json', JSON.stringify(process.env));
       setInterval(() => {}, 1000);`,
      { mode: 0o644 },
    );
    const main = resolve('src/server/main.ts');
    const supervisor = new Supervisor(
      config,
      store,
      {
        vroom: [process.execPath, main],
        cli: [process.execPath, resolve('src/server/cli.ts')],
        ingestor: [process.execPath, ingestor],
        env: {
          TESLA_SIGNING_PROXY: 'https://signer:4443',
          TELEMETRY_CA_FILE: ca,
          LOG_LEVEL: 'error',
          SERVE_STATIC: '0',
        },
      },
      silentLogger,
    );
    cleanups.push(() => supervisor.stopAll());
    const dir = (slug: string, ...parts: string[]) => join(dataDir, 'tenants', slug, ...parts);
    const ingestorEnv = (slug: string) => {
      const path = dir(slug, 'history', 'env.json');
      return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8') || '{}') as Record<string, string>) : {};
    };
    return { config, store, supervisor, dir, ingestorEnv };
  }

  // As root, customers run under their own user id, which cannot read a checkout in a private home.
  const canRun = process.getuid?.() !== 0;

  it.runIf(canRun)(
    'starts, serves, erases, and never passes on the Stripe keys',
    async () => {
      process.env.STRIPE_SECRET_KEY = 'sk_live_never';
      cleanups.push(() => delete process.env.STRIPE_SECRET_KEY);
      const { config, store, supervisor, dir, ingestorEnv } = fleet();
      const a = store.create({
        ...sale(1),
        vapid: (await import('../../src/server/push/webpush.ts')).generateVapidKeyPair(),
      });
      await supervisor.start(a.id);
      await until(() => supervisor.ready(a));

      const server = createCloudServer({ config, store, supervisor }, { fetch: () => new Response('host') });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      cleanups.push(() => server.close());
      const { port } = server.address() as AddressInfo;
      const { request } = await import('node:http');
      const get = (host: string, path: string) =>
        new Promise<{ status: number; body: string }>((done, fail) => {
          request({ host: '127.0.0.1', port, path, headers: { host } }, (res) => {
            let body = '';
            res.on('data', (d) => (body += d));
            res.on('end', () => done({ status: res.statusCode ?? 0, body }));
          })
            .on('error', fail)
            .end();
        });
      expect((await get(`${a.slug}.cloud.example.org`, '/healthz')).body).toContain('version');
      expect((await get(`${a.slug}.cloud.example.org`, '/api/latest')).status).toBe(401);
      expect((await get('cloud.example.org', '/healthz')).body).toBe('host');
      expect((await get('bcdfgh2345.cloud.example.org', '/')).status).toBe(404);

      await until(() => ingestorEnv(a.slug).MQTT_ONLY_VIN === '');
      expect(JSON.stringify(ingestorEnv(a.slug))).not.toMatch(/sk_live|tesla-secret/);

      expect(supervisor.setupLink(a, Date.now())).toContain(`https://${a.slug}.cloud.example.org/setup#link=`);
      expect(supervisor.resetPasskeys(a, Date.now())).toContain('#link=');

      await supervisor.erase(a.id);
      expect(existsSync(dir(a.slug))).toBe(false);
      expect(store.byId(a.id)?.status).toBe('deleted');
    },
    30_000,
  );

  it.runIf(canRun)(
    'closes a refunded customer, then erases the data when due',
    async () => {
      const { store, supervisor, dir } = fleet();
      const a = store.create({
        ...sale(1),
        vapid: (await import('../../src/server/push/webpush.ts')).generateVapidKeyPair(),
      });
      await supervisor.start(a.id);
      await until(() => supervisor.ready(a));
      await supervisor.close(a.id, NOW);
      expect(await supervisor.ready(a)).toBe(false);
      expect(existsSync(dir(a.slug))).toBe(true);
      await supervisor.purge(NOW - 1);
      expect(existsSync(dir(a.slug))).toBe(true);
      await supervisor.purge(NOW);
      expect(existsSync(dir(a.slug))).toBe(false);
    },
    30_000,
  );
});
