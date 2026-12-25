import {
  APP_NAME,
  APP_SHORT_NAME,
  DEFAULT_LOCALE,
  DEFAULT_OWNER_DISPLAY_NAME,
  DEFAULT_TIME_ZONE,
} from '../shared/brand.ts';
import { isPrivateIp } from './http/client-ip.ts';
import { type VapidConfig, validateVapidSubject, vapidPrivateKeyObject } from './push/webpush.ts';

/**
 * Environment configuration. Parsed once at startup; invalid config aborts the process
 * with a message that never echoes secret values.
 */

export interface Config {
  /**
   * Bind address. Loopback or private (RFC1918, link-local, 100.64/10) by default; never a
   * wildcard. A public address needs ALLOW_PUBLIC_BIND=1 (see ARCHITECTURE.md §Deployment).
   */
  host: string;
  /** True when ALLOW_PUBLIC_BIND=1 let HOST be a public address. Logged as a warning at startup. */
  allowPublicBind: boolean;
  port: number;
  /** Read-only telemetry ingestor base URL, no trailing slash. Always http(s) on a loopback or private host. */
  upstreamUrl: string;
  upstreamTimeoutMs: number;
  /** WebAuthn relying party ID, e.g. "example.duckdns.org" or "localhost". */
  rpId: string;
  rpName: string;
  /** Exact expected Origin, e.g. "https://example.duckdns.org" or "http://localhost:5173". */
  origin: string;
  /** Product name shown in the PWA and WebAuthn relying party. */
  appName: string;
  appShortName: string;
  /** Display name stored with the single owner account and shown by the authenticator. */
  ownerDisplayName: string;
  /** BCP 47 locale used by the UI (dates, numbers, relative time). */
  locale: string;
  /** IANA time zone used by the UI and the operator CLI. */
  timeZone: string;
  /** Directory for the dashboard's own auth database (auth.sqlite). */
  dataDir: string;
  /** Path to the offline GeoNames cities500 SQLite gazetteer (or .sqlite.gz). */
  geonamesPath: string;
  /** Directory with the built frontend (vite build output). */
  staticDir: string;
  /** Serve staticDir. scripts/dev.ts sets false because Vite serves the frontend in dev. */
  serveStatic: boolean;
  /** Secure cookie + "__Host-" prefix. Only false for http://localhost dev. */
  cookieSecure: boolean;
  /** Peers whose X-Forwarded-* headers are trusted (IPs or CIDRs). */
  trustedProxies: string[];
  sessionTtlDays: number;
  /** Sliding renewal: re-issue cookie/extend expiry when last renewal is older than this. */
  sessionRenewAfterHours: number;
  /** Let a logged-in owner register a backup passkey. */
  allowAdditionalPasskeys: boolean;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  /** Guided Tesla connection (all-in-one install). Null when TESLA_SIGNING_PROXY is unset. */
  tesla: { signingProxyUrl: string; telemetryCaFile: string; telemetryPort: number } | null;
  /** Set when this process is one customer of the hosted version (docs/HOSTED.md). */
  hosted: HostedConfig | null;
  /** VAPID config for Web Push notifications; null when all three VAPID_* env vars are unset. */
  vapid: VapidConfig | null;
  /** How often the notification rule engine polls the local ingestor (ms, default 60 s). */
  pushPollIntervalMs: number;
  /** Open-Meteo forecast API base URL (called server-side only when a window is open while parked). */
  weatherApiUrl: string;
}

export interface HostedConfig {
  /** Tesla app shared by every customer of the host. */
  clientId: string;
  clientSecret: string;
  /** Domain registered with Tesla: serves the public key and receives the cars' streams. */
  domain: string;
  /** Who runs the hosted version, named in the owner's consent. */
  operator: { name: string; contact: string; privacyUrl: string };
  /** The ingestor's database, for the owner's data export. */
  historyDb: string;
}

export class ConfigError extends Error {
  override name = 'ConfigError';
}

type Env = Record<string, string | undefined>;

const LOCALHOST_NAMES = new Set(['localhost', '127.0.0.1', '[::1]']);
const WILDCARD_HOSTS = new Set(['0.0.0.0', '::', '[::]', '']);
const HTTP_PROTOCOLS = new Set(['http:', 'https:']);

/**
 * Loopback or private host, as written in HOST or in a URL: names are not resolved, so only the
 * literal "localhost" and private IP literals count. URL hostnames keep IPv6 in brackets.
 */
function isPrivateHost(hostname: string): boolean {
  const bare = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return bare === 'localhost' || isPrivateIp(bare);
}

function str(env: Env, key: string, fallback: string): string {
  const v = env[key]?.trim();
  return v === undefined || v === '' ? fallback : v;
}

function int(env: Env, key: string, fallback: number, min: number, max: number): number {
  const raw = env[key]?.trim();
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new ConfigError(`${key} must be an integer in [${min}, ${max}]`);
  }
  return n;
}

function bool(env: Env, key: string, fallback: boolean): boolean {
  const raw = env[key]?.trim().toLowerCase();
  if (raw === undefined || raw === '') return fallback;
  if (['1', 'true', 'yes', 'on'].includes(raw)) return true;
  if (['0', 'false', 'no', 'off'].includes(raw)) return false;
  throw new ConfigError(`${key} must be a boolean`);
}

export function loadConfig(env: Env = process.env): Config {
  const host = str(env, 'HOST', '127.0.0.1');
  if (WILDCARD_HOSTS.has(host)) {
    throw new ConfigError('HOST must be a specific address (127.0.0.1 or a docker bridge IP), not a wildcard');
  }
  const allowPublicBind = bool(env, 'ALLOW_PUBLIC_BIND', false);
  if (!allowPublicBind && !isPrivateHost(host)) {
    throw new ConfigError(
      'HOST must be a loopback or private address (RFC1918, link-local, 100.64/10); set ALLOW_PUBLIC_BIND=1 to bind to a public one',
    );
  }

  const upstreamRaw = str(env, 'UPSTREAM_URL', 'http://127.0.0.1:8787');
  let upstream: URL;
  try {
    upstream = new URL(upstreamRaw);
  } catch {
    throw new ConfigError('UPSTREAM_URL must be an http(s) URL on a loopback or private host');
  }
  if (!HTTP_PROTOCOLS.has(upstream.protocol) || !isPrivateHost(upstream.hostname)) {
    throw new ConfigError('UPSTREAM_URL must be an http(s) URL on a loopback or private host');
  }

  const origin = str(env, 'ORIGIN', 'http://localhost:5173').replace(/\/+$/, '');
  let originUrl: URL;
  try {
    originUrl = new URL(origin);
  } catch {
    throw new ConfigError('ORIGIN must be an absolute URL');
  }
  const isLocalOrigin = LOCALHOST_NAMES.has(originUrl.hostname);
  if (originUrl.protocol !== 'https:' && !(originUrl.protocol === 'http:' && isLocalOrigin)) {
    throw new ConfigError('ORIGIN must be https:// (http:// is only allowed for localhost)');
  }

  const rpId = str(env, 'RP_ID', originUrl.hostname);
  if (originUrl.hostname !== rpId && !originUrl.hostname.endsWith(`.${rpId}`)) {
    throw new ConfigError('RP_ID must equal the ORIGIN hostname or be a parent domain of it');
  }

  const cookieSecure = bool(env, 'COOKIE_SECURE', !isLocalOrigin);
  if (!cookieSecure && !isLocalOrigin) {
    throw new ConfigError('COOKIE_SECURE=false is only allowed with a localhost ORIGIN');
  }

  const logLevel = str(env, 'LOG_LEVEL', 'info');
  if (!['debug', 'info', 'warn', 'error'].includes(logLevel)) {
    throw new ConfigError('LOG_LEVEL must be debug|info|warn|error');
  }

  const locale = str(env, 'LOCALE', DEFAULT_LOCALE);
  const timeZone = str(env, 'TIME_ZONE', DEFAULT_TIME_ZONE);
  try {
    new Intl.DateTimeFormat(locale, { timeZone });
  } catch {
    throw new ConfigError('LOCALE must be a valid BCP 47 tag and TIME_ZONE a valid IANA time zone');
  }

  // Web Push (VAPID): optional. All three unset -> disabled gracefully; partial/invalid -> ConfigError.
  const vapidPublicKey = str(env, 'VAPID_PUBLIC_KEY', '');
  const vapidPrivateKey = str(env, 'VAPID_PRIVATE_KEY', '');
  // The key pair alone is enough on a public HTTPS origin, which is itself a valid subject.
  const vapidSubject = str(env, 'VAPID_SUBJECT', vapidPublicKey && !isLocalOrigin ? origin : '');
  let vapid: VapidConfig | null = null;
  if (vapidPublicKey || vapidPrivateKey || vapidSubject) {
    if (!vapidPublicKey || !vapidPrivateKey || !vapidSubject) {
      throw new ConfigError('VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, and VAPID_SUBJECT must all be set together');
    }
    if (!validateVapidSubject(vapidSubject)) {
      throw new ConfigError('VAPID_SUBJECT must be a valid mailto: address or https:// URL');
    }
    try {
      vapidPrivateKeyObject(vapidPublicKey, vapidPrivateKey);
    } catch {
      throw new ConfigError('VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY are invalid or do not form a P-256 keypair');
    }
    vapid = { publicKey: vapidPublicKey, privateKey: vapidPrivateKey, subject: vapidSubject };
  }

  const signingProxy = str(env, 'TESLA_SIGNING_PROXY', '');
  let tesla: Config['tesla'] = null;
  if (signingProxy) {
    // Tesla access tokens go through this proxy, so it must be HTTPS.
    if (!URL.canParse(signingProxy) || new URL(signingProxy).protocol !== 'https:') {
      throw new ConfigError('TESLA_SIGNING_PROXY must be an https:// URL');
    }
    const telemetryCaFile = str(env, 'TELEMETRY_CA_FILE', '');
    if (!telemetryCaFile) throw new ConfigError('TELEMETRY_CA_FILE is required with TESLA_SIGNING_PROXY');
    tesla = {
      signingProxyUrl: signingProxy.replace(/\/+$/, ''),
      telemetryCaFile,
      telemetryPort: int(env, 'TELEMETRY_PORT', 8443, 1, 65535),
    };
  }

  let hosted: HostedConfig | null = null;
  const hostedDomain = str(env, 'HOSTED_DOMAIN', '');
  if (hostedDomain) {
    hosted = {
      domain: hostedDomain,
      clientId: str(env, 'TESLA_CLIENT_ID', ''),
      clientSecret: str(env, 'TESLA_CLIENT_SECRET', ''),
      historyDb: str(env, 'HISTORY_DB', ''),
      operator: {
        name: str(env, 'HOSTED_OPERATOR', ''),
        contact: str(env, 'HOSTED_CONTACT', ''),
        privacyUrl: str(env, 'HOSTED_PRIVACY_URL', ''),
      },
    };
    if (!tesla || !hosted.clientId || !hosted.clientSecret || !hosted.historyDb) {
      throw new ConfigError(
        'HOSTED_DOMAIN needs TESLA_SIGNING_PROXY, TESLA_CLIENT_ID, TESLA_CLIENT_SECRET and HISTORY_DB',
      );
    }
    const { name, contact, privacyUrl } = hosted.operator;
    if (!name || !contact || !privacyUrl.startsWith('https://')) {
      throw new ConfigError('HOSTED_OPERATOR, HOSTED_CONTACT and an https:// HOSTED_PRIVACY_URL are required');
    }
    if (!originUrl.hostname.endsWith(`.${hostedDomain}`)) {
      throw new ConfigError('ORIGIN must be a subdomain of HOSTED_DOMAIN');
    }
  }

  const weatherApiUrl = str(env, 'WEATHER_API_URL', 'https://api.open-meteo.com/v1/forecast');
  let weatherUrl: URL;
  try {
    weatherUrl = new URL(weatherApiUrl);
  } catch {
    throw new ConfigError('WEATHER_API_URL must be a valid https:// URL');
  }
  const weatherIsLocal = LOCALHOST_NAMES.has(weatherUrl.hostname);
  if (weatherUrl.protocol !== 'https:' && !(weatherUrl.protocol === 'http:' && weatherIsLocal)) {
    throw new ConfigError('WEATHER_API_URL must use https://');
  }

  return {
    host,
    allowPublicBind,
    port: int(env, 'PORT', 8790, 1, 65535),
    upstreamUrl: upstreamRaw.replace(/\/+$/, ''),
    upstreamTimeoutMs: int(env, 'UPSTREAM_TIMEOUT_MS', 5000, 100, 60000),
    rpId,
    rpName: str(env, 'RP_NAME', str(env, 'APP_NAME', APP_NAME)),
    origin,
    appName: str(env, 'APP_NAME', APP_NAME),
    appShortName: str(env, 'APP_SHORT_NAME', APP_SHORT_NAME),
    ownerDisplayName: str(env, 'OWNER_DISPLAY_NAME', DEFAULT_OWNER_DISPLAY_NAME),
    locale,
    timeZone,
    dataDir: str(env, 'DATA_DIR', './data'),
    geonamesPath: str(env, 'GEONAMES_PATH', '/app/gazetteer/cities500.sqlite'),
    staticDir: str(env, 'STATIC_DIR', './dist/web'),
    serveStatic: bool(env, 'SERVE_STATIC', true),
    cookieSecure,
    trustedProxies: str(env, 'TRUSTED_PROXIES', '127.0.0.1,::1')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    sessionTtlDays: int(env, 'SESSION_TTL_DAYS', 365, 1, 400),
    sessionRenewAfterHours: int(env, 'SESSION_RENEW_AFTER_HOURS', 24, 1, 24 * 30),
    allowAdditionalPasskeys: bool(env, 'ALLOW_ADDITIONAL_PASSKEYS', true),
    logLevel: logLevel as Config['logLevel'],
    tesla,
    hosted,
    vapid,
    pushPollIntervalMs: int(env, 'PUSH_POLL_INTERVAL_MS', 60_000, 5_000, 3_600_000),
    weatherApiUrl: weatherUrl.toString(),
  };
}
