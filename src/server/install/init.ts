import 'reflect-metadata';
import { KeyObject, randomBytes, webcrypto } from 'node:crypto';
import { chmodSync, chownSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as x509 from '@peculiar/x509';
import { generateVapidKeyPair } from '../push/webpush.ts';

/**
 * Generates everything the all-in-one install needs (keys, certificates, service configs) in one
 * directory. Runs as root in the short-lived `init` service on every `docker compose up`, and
 * never overwrites a key: only missing files are created, plain configs are rewritten.
 */

const VROOM_UID = 1000;
/** Both Tesla images run as distroless "nonroot". */
const TESLA_UID = 65532;

const EC = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' } as const;
const TEN_YEARS_MS = 3650 * 86_400_000;

export interface InitOptions {
  dir: string;
  domain: string;
  /** Fixed address of the dashboard on the compose network. */
  vroomHost: string;
  /** Address of the host program: writes the Caddyfile of the hosted version (docs/HOSTED.md). */
  hostedUpstream?: string | undefined;
  /** False in tests and when not running as root. */
  chown?: boolean;
}

export function isValidDomain(domain: string): boolean {
  return (
    domain.length <= 253 && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/.test(domain)
  );
}

type KeyPair = webcrypto.CryptoKeyPair;

async function newKeyPair(): Promise<KeyPair> {
  return (await webcrypto.subtle.generateKey(EC, true, ['sign', 'verify'])) as KeyPair;
}

function pem(label: string, der: ArrayBuffer | Buffer): string {
  const body = Buffer.from(der as ArrayBuffer)
    .toString('base64')
    .replace(/(.{64})/g, '$1\n')
    .trimEnd();
  return `-----BEGIN ${label}-----\n${body}\n-----END ${label}-----\n`;
}

/** SEC1 ("EC PRIVATE KEY"), the format `openssl ecparam -genkey` writes and Tesla's tools document. */
async function privatePem(key: webcrypto.CryptoKey): Promise<string> {
  return KeyObject.from(key).export({ type: 'sec1', format: 'pem' }) as string;
}

async function selfSignedCa(name: string, keys: KeyPair): Promise<x509.X509Certificate> {
  const now = Date.now();
  return x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: `01${randomBytes(15).toString('hex')}`,
    name,
    notBefore: new Date(now - 86_400_000),
    notAfter: new Date(now + TEN_YEARS_MS),
    signingAlgorithm: EC,
    keys,
    extensions: [
      new x509.BasicConstraintsExtension(true, undefined, true),
      new x509.KeyUsagesExtension(x509.KeyUsageFlags.keyCertSign | x509.KeyUsageFlags.cRLSign, true),
      await x509.SubjectKeyIdentifierExtension.create(keys.publicKey),
    ],
  });
}

/** CA plus a server certificate for `hostname`. The CA key is dropped: nothing else is ever signed. */
export async function issueServerCertificate(
  hostname: string,
  organization: string,
): Promise<{ ca: string; cert: string; key: string }> {
  const caKeys = await newKeyPair();
  const ca = await selfSignedCa(`CN=${organization} CA, O=${organization}`, caKeys);
  const keys = await newKeyPair();
  const now = Date.now();
  const cert = await x509.X509CertificateGenerator.create({
    serialNumber: `01${randomBytes(15).toString('hex')}`,
    subject: `CN=${hostname.length <= 64 ? hostname : organization}, O=${organization}`,
    issuer: ca.subject,
    notBefore: new Date(now - 86_400_000),
    notAfter: new Date(now + TEN_YEARS_MS - 86_400_000),
    signingAlgorithm: EC,
    publicKey: keys.publicKey,
    signingKey: caKeys.privateKey,
    extensions: [
      new x509.BasicConstraintsExtension(false, undefined, true),
      new x509.SubjectAlternativeNameExtension([{ type: 'dns', value: hostname }]),
      new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.serverAuth]),
      new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature, true),
      await x509.AuthorityKeyIdentifierExtension.create(caKeys.publicKey),
    ],
  });
  return {
    ca: pem('CERTIFICATE', ca.rawData),
    cert: pem('CERTIFICATE', cert.rawData),
    key: await privatePem(keys.privateKey),
  };
}

function caddyfile(domain: string, vroomHost: string): string {
  return `${domain} {
	handle /.well-known/appspecific/com.tesla.3p.public-key.pem {
		root * /srv
		file_server
	}

	handle {
		reverse_proxy ${vroomHost}:8790
	}
}
`;
}

/** One certificate per customer address, requested only for addresses the host program knows. */
function hostedCaddyfile(domain: string, upstream: string): string {
  return `{
	on_demand_tls {
		ask http://${upstream}:8781/ask
	}
}

${domain} {
	handle /.well-known/appspecific/com.tesla.3p.public-key.pem {
		root * /srv
		file_server
	}

	handle {
		reverse_proxy ${upstream}:8780
	}
}

*.${domain} {
	tls {
		on_demand
	}
	reverse_proxy ${upstream}:8780
}
`;
}

const MOSQUITTO_CONF = `listener 1883
allow_anonymous true
persistence false
log_dest stdout
log_type error
log_type warning
`;

/** No "logger" dispatcher: it would write the car's position to the container logs. */
const TELEMETRY_CONFIG = {
  host: '0.0.0.0',
  port: 443,
  log_level: 'info',
  json_log_enable: true,
  namespace: 'tesla_telemetry',
  transmit_decoded_records: true,
  reliable_ack_sources: { V: 'mqtt', alerts: 'mqtt', errors: 'mqtt' },
  mqtt: {
    broker: 'mosquitto:1883',
    client_id: 'fleet-telemetry',
    topic_base: 'telemetry',
    qos: 1,
    retained: false,
    connect_timeout_ms: 30000,
    publish_timeout_ms: 2500,
    keep_alive_seconds: 30,
  },
  rate_limit: { enabled: true, message_interval_time: 30, message_limit: 10000 },
  records: { alerts: ['mqtt'], errors: ['mqtt'], V: ['mqtt'], connectivity: ['mqtt'] },
  tls: { server_cert: '/etc/fleet-telemetry/tls.crt', server_key: '/etc/fleet-telemetry/tls.key' },
};

export async function initInstall(options: InitOptions): Promise<void> {
  const { dir, domain, vroomHost } = options;
  if (!isValidDomain(domain)) throw new Error('DOMAIN must be a hostname such as my-car.duckdns.org');

  const at = (...parts: string[]) => join(dir, ...parts);
  const own = (path: string, uid: number) => {
    if (options.chown !== false) chownSync(path, uid, uid);
  };
  const folder = (path: string, uid: number, mode = 0o700) => {
    mkdirSync(path, { recursive: true });
    own(path, uid);
    chmodSync(path, mode);
  };
  const file = (path: string, content: string, uid: number, mode: number) => {
    // Read-only files from a previous run must be writable again, root or not.
    if (existsSync(path)) chmodSync(path, 0o600);
    writeFileSync(path, content, { mode });
    own(path, uid);
    chmodSync(path, mode);
  };

  folder(at('vroom'), VROOM_UID);
  folder(at('history'), VROOM_UID);
  folder(at('signing'), TESLA_UID);
  folder(at('telemetry'), TESLA_UID);
  folder(at('trust'), 0, 0o755);
  folder(at('config'), 0, 0o755);
  folder(at('caddy'), 0);
  const wellKnown = at('web', '.well-known', 'appspecific');
  mkdirSync(wellKnown, { recursive: true, mode: 0o755 });

  // Tesla app key: the car trusts it, so losing it means pairing again. Never regenerated.
  const publicKeyPath = join(wellKnown, 'com.tesla.3p.public-key.pem');
  if (!existsSync(at('signing', 'fleet-key.pem'))) {
    const keys = await newKeyPair();
    file(at('signing', 'fleet-key.pem'), await privatePem(keys.privateKey), TESLA_UID, 0o400);
    const spki = await webcrypto.subtle.exportKey('spki', keys.publicKey);
    file(publicKeyPath, pem('PUBLIC KEY', spki), 0, 0o644);
  }

  // Local TLS between Vroom and Tesla's signing proxy, which has no plain HTTP mode.
  if (!existsSync(at('signing', 'tls.key'))) {
    const tls = await issueServerCertificate('signer', 'Vroom Signer');
    file(at('trust', 'signer-ca.pem'), tls.ca, 0, 0o644);
    file(at('signing', 'tls.crt'), tls.cert, TESLA_UID, 0o444);
    file(at('signing', 'tls.key'), tls.key, TESLA_UID, 0o400);
  }

  // Certificate the car checks. A new domain needs a new one.
  const domainPath = at('telemetry', 'domain');
  const previousDomain = existsSync(domainPath) ? readFileSync(domainPath, 'utf8').trim() : null;
  if (previousDomain !== domain) {
    const tls = await issueServerCertificate(domain, 'Vroom Telemetry');
    file(at('trust', 'telemetry-ca.pem'), tls.ca, 0, 0o644);
    file(at('telemetry', 'tls.crt'), tls.cert, TESLA_UID, 0o444);
    file(at('telemetry', 'tls.key'), tls.key, TESLA_UID, 0o400);
    file(domainPath, `${domain}\n`, TESLA_UID, 0o444);
  }
  file(at('telemetry', 'config.json'), `${JSON.stringify(TELEMETRY_CONFIG, null, 2)}\n`, TESLA_UID, 0o444);

  const vapidPath = at('vroom', 'vapid.env');
  if (!existsSync(vapidPath)) {
    const { publicKey, privateKey } = generateVapidKeyPair();
    file(vapidPath, `VAPID_PUBLIC_KEY=${publicKey}\nVAPID_PRIVATE_KEY=${privateKey}\n`, VROOM_UID, 0o600);
  }

  const { hostedUpstream } = options;
  const caddy = hostedUpstream ? hostedCaddyfile(domain, hostedUpstream) : caddyfile(domain, vroomHost);
  file(at('config', 'Caddyfile'), caddy, 0, 0o644);
  file(at('config', 'mosquitto.conf'), MOSQUITTO_CONF, 0, 0o644);
}

if (import.meta.main) {
  try {
    await initInstall({
      dir: process.env.INSTALL_DIR ?? '/install',
      domain: (process.env.DOMAIN ?? '').trim().toLowerCase(),
      vroomHost: process.env.VROOM_HOST ?? '',
      hostedUpstream: process.env.HOSTED_UPSTREAM,
    });
    process.stdout.write('Vroom: keys, certificates and configuration are ready.\n');
  } catch (err) {
    process.stderr.write(`Vroom init failed: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}
