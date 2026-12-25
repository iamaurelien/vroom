import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { createServer, request } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createSetupLink, SETUP_LINK_TTL_MS } from '../../src/server/auth/setup-link.ts';
import { runCli } from '../../src/server/cli.ts';
import { loadConfig } from '../../src/server/config.ts';
import { initInstall, isValidDomain } from '../../src/server/install/init.ts';
import { buildTestApp, TEST_ORIGIN } from '../helpers/app.ts';

const tmp = () => mkdtempSync(join(tmpdir(), 'vroom-install-'));

describe('all-in-one init', () => {
  it('creates keys and certificates the car and Tesla accept', async () => {
    const dir = tmp();
    const options = { dir, domain: 'car.example.org', vroomHost: '172.31.87.10', chown: false };
    await initInstall(options);
    const at = (p: string) => join(dir, p);

    // openssl is the reference: chain, hostname, purpose, and the public half of the Tesla key.
    execFileSync('openssl', [
      ...['verify', '-CAfile', at('trust/telemetry-ca.pem'), '-purpose', 'sslserver'],
      ...['-verify_hostname', 'car.example.org', at('telemetry/tls.crt')],
    ]);
    const derived = execFileSync('openssl', ['ec', '-in', at('signing/fleet-key.pem'), '-pubout'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const published = at('web/.well-known/appspecific/com.tesla.3p.public-key.pem');
    expect(readFileSync(published, 'utf8')).toBe(derived);
    expect(
      execFileSync('openssl', ['ec', '-in', at('signing/fleet-key.pem'), '-noout', '-text'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }),
    ).toContain('prime256v1');
    for (const secret of ['signing/fleet-key.pem', 'signing/tls.key', 'telemetry/tls.key', 'vroom/vapid.env']) {
      expect(statSync(at(secret)).mode & 0o077, secret).toBe(0);
    }
    expect(readFileSync(at('telemetry/config.json'), 'utf8')).not.toContain('logger');

    // Node must trust the signer through NODE_EXTRA_CA_CERTS, so check a real handshake.
    const server = createServer(
      { cert: readFileSync(at('signing/tls.crt')), key: readFileSync(at('signing/tls.key')) },
      (_req, res) => res.end('ok'),
    );
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const status = await new Promise((done, fail) => {
      request(
        {
          host: '127.0.0.1',
          port: (server.address() as AddressInfo).port,
          servername: 'signer',
          ca: readFileSync(at('trust/signer-ca.pem')),
        },
        (res) => done(res.statusCode),
      )
        .on('error', fail)
        .end();
    });
    server.close();
    expect(status).toBe(200);
  });

  it('keeps every key on update, and reissues only the car certificate for a new domain', async () => {
    const dir = tmp();
    const read = (p: string) => readFileSync(join(dir, p), 'utf8');
    const files = ['signing/fleet-key.pem', 'signing/tls.key', 'vroom/vapid.env', 'telemetry/tls.key'];
    const options = { dir, domain: 'car.example.org', vroomHost: '172.31.87.10', chown: false };
    await initInstall(options);
    const before = files.map(read);
    await initInstall(options);
    expect(files.map(read)).toEqual(before);
    await initInstall({ ...options, domain: 'other.example.org' });
    expect(files.slice(0, 3).map(read)).toEqual(before.slice(0, 3));
    expect(read('telemetry/tls.key')).not.toBe(before[3]);
    expect(read('config/Caddyfile')).toContain('other.example.org {');
  });

  it('only accepts a hostname, which ends up in the Caddyfile', () => {
    for (const ok of ['car.duckdns.org', 'a-b.example.co.uk']) expect(isValidDomain(ok), ok).toBe(true);
    for (const bad of [
      '',
      'localhost',
      '1.2.3.4',
      'https://a.org',
      'a.org/x',
      'a.org {',
      '-a.org',
      'a..org',
      'A.org',
    ]) {
      expect(isValidDomain(bad), bad).toBe(false);
    }
  });
});

describe('Tesla settings in the environment', () => {
  const env = { ORIGIN: 'https://car.example.org' };
  it('is off by default, and needs HTTPS and the CA file', () => {
    expect(loadConfig(env).tesla).toBeNull();
    expect(() => loadConfig({ ...env, TESLA_SIGNING_PROXY: 'http://signer', TELEMETRY_CA_FILE: 'x' })).toThrow(/https/);
    expect(() => loadConfig({ ...env, TESLA_SIGNING_PROXY: 'https://signer' })).toThrow(/TELEMETRY_CA_FILE/);
    expect(loadConfig({ ...env, TESLA_SIGNING_PROXY: 'https://signer:4443/', TELEMETRY_CA_FILE: 'x' }).tesla).toEqual({
      signingProxyUrl: 'https://signer:4443',
      telemetryCaFile: 'x',
      telemetryPort: 8443,
    });
  });
});

describe('one-time setup link', () => {
  const post = (app: ReturnType<typeof buildTestApp>['app'], token: unknown) =>
    app.request('/auth/setup/link', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: TEST_ORIGIN },
      body: JSON.stringify({ token }),
    });

  function appWithLink() {
    const dataDir = tmp();
    const built = buildTestApp({ config: loadConfig({ ORIGIN: TEST_ORIGIN, RP_ID: 'localhost', DATA_DIR: dataDir }) });
    const url = createSetupLink(dataDir, TEST_ORIGIN, built.clock.now());
    return { ...built, dataDir, token: url.split('#link=')[1] ?? '' };
  }

  it('approves the browser that opens it, and only that one', async () => {
    const { app, token } = appWithLink();
    const res = await post(app, token);
    expect(res.status).toBe(200);
    const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    const headers = { 'Content-Type': 'application/json', Origin: TEST_ORIGIN };
    const withCookie = { method: 'POST', headers: { ...headers, Cookie: cookie }, body: '{}' };
    expect((await app.request('/auth/register/options', withCookie)).status).toBe(200);
    expect((await app.request('/auth/register/options', { method: 'POST', headers, body: '{}' })).status).toBe(403);
  });

  it('refuses a wrong, missing or expired token', async () => {
    const { app, clock, token } = appWithLink();
    expect((await post(app, 'wrong')).status).toBe(403);
    expect((await post(app, undefined)).status).toBe(403);
    clock.advance(SETUP_LINK_TTL_MS);
    expect((await post(app, token)).status).toBe(403);
  });

  it('is printed by the CLI', () => {
    let out = '';
    const io = { stdout: (s: string) => (out += s), stderr: () => {} };
    const code = runCli(['setup-link'], { ORIGIN: 'https://car.example.org', DATA_DIR: tmp() }, io as never);
    expect(code).toBe(0);
    expect(out).toMatch(/^https:\/\/car\.example\.org\/setup#link=[\w-]{43}\n$/);
  });
});
