import { randomBytes } from 'node:crypto';
import type { ConsentRequest, Operator, TeslaErrorCode, TeslaStatus, TeslaVehicle } from '../../shared/tesla-setup.ts';
import { TESLA_CALLBACK_PATH } from '../../shared/tesla-setup.ts';
import type { ConsentStore } from '../hosted/consent.ts';
import type { Logger } from '../logger.ts';
import { telemetryFields } from './fields.ts';
import type { TeslaRegion, TeslaState, TeslaStateStore } from './store.ts';

const AUTHORIZE_URL = 'https://auth.tesla.com/oauth2/v3/authorize';
const TOKEN_URL = 'https://fleet-auth.prd.vn.cloud.tesla.com/oauth2/v3/token';
const API_BASE: Record<TeslaRegion, string> = {
  na: 'https://fleet-api.prd.na.vn.cloud.tesla.com',
  eu: 'https://fleet-api.prd.eu.vn.cloud.tesla.com',
};
/** Read-only scopes: Vroom never sends commands to the car. */
const USER_SCOPES = 'openid offline_access vehicle_device_data vehicle_location';
const USER_SCOPES_WITHOUT_LOCATION = 'openid offline_access vehicle_device_data';

const DAY_MS = 86_400_000;
const LOGIN_TTL_MS = 15 * 60_000;
/** Tesla caps the streaming configuration at about one year. */
const CONFIG_TTL_MS = 364 * DAY_MS;
const RENEW_CONFIG_BEFORE_MS = 60 * DAY_MS;
/** Refresh tokens die after 3 months without use, so use them long before. */
const REFRESH_TOKEN_EVERY_MS = 7 * DAY_MS;
const CHECK_CONFIG_EVERY_MS = 7 * DAY_MS;
export const MAINTENANCE_INTERVAL_MS = 6 * 3_600_000;

export class TeslaError extends Error {
  override name = 'TeslaError';
  readonly code: TeslaErrorCode;
  /** Tesla's own message, shown to the owner. */
  readonly reason: string | null;
  constructor(code: TeslaErrorCode, reason: string | null = null) {
    super(reason ? `${code}: ${reason}` : code);
    this.code = code;
    this.reason = reason;
  }
}

export interface TeslaServiceDeps {
  store: TeslaStateStore;
  logger: Logger;
  /** Public origin of this Vroom, e.g. https://example.duckdns.org */
  origin: string;
  /** tesla-http-proxy base URL; it signs the streaming configuration with the private key. */
  signingProxyUrl: string;
  /** PEM of the CA that issued the telemetry server certificate. */
  telemetryCa: () => string;
  telemetryPort: number;
  /** Hosted version: one Tesla app, already registered, shared by every customer. */
  app?: { clientId: string; clientSecret: string; domain: string; operator: Operator } | null;
  /** Hosted version: nothing is collected before the owner agreed. Required with `app`. */
  consents?: ConsentStore | null;
  /** Called when the owner's car changes; null when the Tesla is disconnected. */
  onVin?: (vin: string | null) => void;
  now?: () => number;
  fetch?: typeof fetch;
}

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
}

/** Region claim of a Tesla access token. Only used to pick a base URL; Tesla validates the token. */
export function regionFromToken(token: string): TeslaRegion | null {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as {
      ou_code?: unknown;
    };
    const ou = String(payload.ou_code ?? '').toLowerCase();
    return ou === 'eu' || ou === 'na' ? ou : null;
  } catch {
    return null;
  }
}

function describe(body: unknown): string | null {
  if (typeof body !== 'object' || body === null) return null;
  const b = body as Record<string, unknown>;
  for (const value of [b.error_description, b.error, b.message]) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim().slice(0, 300);
  }
  return null;
}

export class TeslaService {
  readonly #deps: TeslaServiceDeps;
  readonly #now: () => number;
  readonly #fetch: typeof fetch;
  readonly #domain: string;
  #login: { state: string; expiresAt: number } | null = null;
  #refreshing: Promise<string> | null = null;

  constructor(deps: TeslaServiceDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? Date.now;
    this.#fetch = deps.fetch ?? fetch;
    this.#domain = deps.app?.domain ?? new URL(deps.origin).hostname;
  }

  get vin(): string | null {
    return this.#deps.store.read().vin ?? null;
  }

  status(): TeslaStatus {
    const s = this.#deps.store.read();
    const consent = this.#deps.consents?.current() ?? null;
    const step =
      this.#deps.app && !consent
        ? 'consent'
        : !this.#credentials()
          ? 'app'
          : !s.refreshToken || s.problem === 'login'
            ? 'login'
            : !s.configExpiresAt || s.problem === 'key'
              ? 'vehicle'
              : 'done';
    return {
      enabled: true,
      hosted: Boolean(this.#deps.app),
      operator: this.#deps.app?.operator ?? null,
      consent,
      step,
      problem: s.problem ?? null,
      appName: `Vroom ${this.#domain}`,
      origin: this.#deps.origin,
      redirectUri: this.#redirectUri(),
      pairUrl: `https://tesla.com/_ak/${this.#domain}`,
      vehicleName: s.vehicleName ?? null,
      configExpiresAt: s.configExpiresAt ?? null,
    };
  }

  /** Checks the owner's Tesla app credentials and registers this domain in both regions. */
  async saveApp(clientId: string, clientSecret: string): Promise<void> {
    if (this.#deps.app) throw new TeslaError('bad_request');
    const results = await Promise.allSettled(
      (['na', 'eu'] as const).map(async (region) => {
        await this.#register(region, clientId, clientSecret);
        return region;
      }),
    );
    const regions = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
    if (regions.length === 0) {
      const failed = results[0];
      throw failed?.status === 'rejected' ? failed.reason : new TeslaError('tesla_error');
    }
    // New credentials invalidate the previous login; the chosen car stays.
    const { vin, vehicleName, timeZone } = this.#deps.store.read();
    this.#deps.store.write({
      clientId,
      clientSecret,
      regions,
      ...(vin ? { vin, vehicleName: vehicleName ?? null } : {}),
      ...(timeZone ? { timeZone } : {}),
    });
  }

  /** Records the owner's choices and applies them. Location can change at any time. */
  async consent(request: ConsentRequest): Promise<void> {
    const { consents, app } = this.#deps;
    if (!app || !consents || !request.vehicle || !request.tesla) throw new TeslaError('bad_request');
    const before = consents.current();
    consents.give(request.location, this.#now());
    if (!before || before.location === request.location) return;
    const { vin, configExpiresAt } = this.#deps.store.read();
    if (request.location) {
      // Tesla must ask the owner again: the current sign-in does not cover location.
      const { refreshToken: _r, accessToken: _a, configExpiresAt: _e, ...rest } = this.#deps.store.read();
      this.#deps.store.write(rest);
    } else if (vin && configExpiresAt) {
      this.#patch({ configStale: true });
      await this.#pushConfig(vin);
    }
  }

  #location(): boolean {
    return !this.#deps.app || this.#deps.consents?.current()?.location === true;
  }

  #requireConsent(): void {
    if (this.#deps.app && !this.#deps.consents?.current()) throw new TeslaError('bad_request');
  }

  /** URL of Tesla's sign-in page. */
  startLogin(): string {
    this.#requireConsent();
    const clientId = this.#credentials()?.clientId;
    if (!clientId) throw new TeslaError('bad_request');
    // Tesla always returns to the host's shared address, which reads the customer's name from the state.
    const prefix = this.#deps.app ? `${new URL(this.#deps.origin).hostname.split('.')[0]}.` : '';
    const state = prefix + randomBytes(24).toString('base64url');
    this.#login = { state, expiresAt: this.#now() + LOGIN_TTL_MS };
    const url = new URL(AUTHORIZE_URL);
    url.search = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: this.#redirectUri(),
      scope: this.#location() ? USER_SCOPES : USER_SCOPES_WITHOUT_LOCATION,
      state,
      prompt: 'login',
      prompt_missing_scopes: 'true',
      require_requested_scopes: 'true',
    }).toString();
    return url.toString();
  }

  async finishLogin(code: string, state: string): Promise<void> {
    const login = this.#login;
    this.#login = null;
    if (!login || login.state !== state || login.expiresAt <= this.#now()) throw new TeslaError('bad_state');
    const s = this.#deps.store.read();
    const app = this.#credentials();
    if (!app) throw new TeslaError('bad_request');
    const token = await this.#token({
      grant_type: 'authorization_code',
      client_id: app.clientId,
      client_secret: app.clientSecret,
      code,
      audience: API_BASE[s.regions?.[0] ?? 'na'],
      redirect_uri: this.#redirectUri(),
    });
    if (!token.refresh_token) throw new TeslaError('tesla_error', 'Tesla returned no refresh token');
    const region = regionFromToken(token.access_token) ?? s.regions?.[0] ?? 'na';
    this.#saveToken(token, { region, problem: s.problem === 'login' ? null : (s.problem ?? null) });
    if (!this.#deps.app && !s.regions?.includes(region)) {
      await this.#register(region, app.clientId, app.clientSecret);
      this.#patch({ regions: [...(s.regions ?? []), region] });
    }
  }

  async vehicles(): Promise<TeslaVehicle[]> {
    const body = (await this.#api('GET', '/api/1/vehicles')) as { response?: unknown };
    const list = Array.isArray(body.response) ? (body.response as Record<string, unknown>[]) : [];
    return list
      .filter((v) => typeof v.vin === 'string')
      .map((v) => ({
        vin: v.vin as string,
        name: typeof v.display_name === 'string' && v.display_name !== '' ? v.display_name : null,
      }));
  }

  /** Sends the signed streaming configuration to the car. Throws 'missing_key' until the key is added. */
  async activate(vin: string, timeZone?: string): Promise<void> {
    this.#requireConsent();
    const vehicle = (await this.vehicles()).find((v) => v.vin === vin);
    if (!vehicle) throw new TeslaError('bad_request');
    await this.#pushConfig(vin);
    this.#patch({ vin, vehicleName: vehicle.name, ...(timeZone ? { timeZone } : {}) });
    this.#deps.onVin?.(vin);
  }

  /** The car was connected by someone else, a new owner for example. Leaves their stream alone. */
  release(): void {
    const { vin: _vin, vehicleName: _name, configExpiresAt: _expires, ...rest } = this.#deps.store.read();
    this.#deps.store.write({ ...rest, problem: null });
  }

  /** Stops the stream and forgets every Tesla credential. Recorded trips are kept. */
  async disconnect(): Promise<void> {
    const { vin, refreshToken } = this.#deps.store.read();
    if (vin && refreshToken) {
      try {
        await this.#api('DELETE', `/api/1/vehicles/${vin}/fleet_telemetry_config`);
      } catch (err) {
        this.#deps.logger.warn('tesla: could not remove the streaming configuration', { err: String(err) });
      }
    }
    this.#deps.store.clear();
    this.#deps.consents?.withdraw(this.#now());
    this.#deps.onVin?.(null);
  }

  /**
   * Keeps the connection alive without the owner: uses the refresh token weekly, renews the yearly
   * configuration two months ahead, and restores it if Tesla removed it (billing limit reached).
   */
  async maintain(): Promise<void> {
    const s = this.#deps.store.read();
    if (!s.refreshToken || !s.vin || !s.configExpiresAt || s.problem === 'login') return;
    const now = this.#now();
    try {
      if (now - (s.refreshedAt ?? 0) >= REFRESH_TOKEN_EVERY_MS) await this.#refresh();

      let push = s.configStale === true || s.problem === 'key' || s.configExpiresAt - now <= RENEW_CONFIG_BEFORE_MS;
      if (!push && now - (s.configCheckedAt ?? 0) >= CHECK_CONFIG_EVERY_MS) {
        const body = (await this.#api('GET', `/api/1/vehicles/${s.vin}/fleet_telemetry_config`)) as {
          response?: { config?: unknown } | null;
        };
        push = body.response?.config === null;
        this.#patch({ configCheckedAt: now });
      }
      if (push) {
        await this.#pushConfig(s.vin);
        this.#deps.logger.info('tesla: streaming configuration renewed');
      }
    } catch (err) {
      const code = err instanceof TeslaError ? err.code : 'tesla_error';
      this.#deps.logger.warn('tesla: maintenance failed, will retry', { code });
      // #refresh already recorded a lost login. Other failures only matter once time runs short.
      if (code === 'missing_key') this.#patch({ problem: 'key' });
      else if (code !== 'login_required' && s.configExpiresAt - now <= RENEW_CONFIG_BEFORE_MS / 2) {
        this.#patch({ problem: 'renewal' });
      }
    }
  }

  #credentials(): { clientId: string; clientSecret: string } | null {
    if (this.#deps.app) return this.#deps.app;
    const { clientId, clientSecret } = this.#deps.store.read();
    return clientId && clientSecret ? { clientId, clientSecret } : null;
  }

  #redirectUri(): string {
    return `${this.#deps.app ? `https://${this.#domain}` : this.#deps.origin}${TESLA_CALLBACK_PATH}`;
  }

  #patch(patch: Partial<TeslaState>): void {
    this.#deps.store.write({ ...this.#deps.store.read(), ...patch });
  }

  #saveToken(token: TokenResponse, extra: Partial<TeslaState> = {}): void {
    const now = this.#now();
    this.#patch({
      accessToken: token.access_token,
      accessExpiresAt: now + (token.expires_in ?? 3600) * 1000,
      refreshedAt: now,
      ...(token.refresh_token ? { refreshToken: token.refresh_token } : {}),
      ...extra,
    });
  }

  async #register(region: TeslaRegion, clientId: string, clientSecret: string): Promise<void> {
    const token = await this.#token({
      grant_type: 'client_credentials',
      client_id: clientId,
      client_secret: clientSecret,
      scope: USER_SCOPES.replace('offline_access ', ''),
      audience: API_BASE[region],
    });
    const res = await this.#request(`${API_BASE[region]}/api/1/partner_accounts`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token.access_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ domain: this.#domain }),
    });
    if (!res.ok) throw new TeslaError('register_failed', describe(res.body));
  }

  async #token(form: Record<string, string>): Promise<TokenResponse> {
    const res = await this.#request(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(form).toString(),
    });
    const body = res.body as Partial<TokenResponse> | null;
    if (res.ok && typeof body?.access_token === 'string') return body as TokenResponse;
    if (res.status >= 500 || res.status === 429 || res.ok) throw new TeslaError('tesla_error', describe(res.body));
    if (form.grant_type === 'refresh_token') throw new TeslaError('login_required', describe(res.body));
    throw new TeslaError(
      form.grant_type === 'client_credentials' ? 'bad_credentials' : 'tesla_error',
      describe(res.body),
    );
  }

  /** Refresh tokens are single use: concurrent callers share one refresh. */
  #refresh(): Promise<string> {
    this.#refreshing ??= this.#doRefresh().finally(() => {
      this.#refreshing = null;
    });
    return this.#refreshing;
  }

  async #doRefresh(): Promise<string> {
    const s = this.#deps.store.read();
    const app = this.#credentials();
    if (!app || !s.refreshToken) throw new TeslaError('login_required');
    try {
      const token = await this.#token({
        grant_type: 'refresh_token',
        client_id: app.clientId,
        refresh_token: s.refreshToken,
      });
      this.#saveToken(token);
      return token.access_token;
    } catch (err) {
      if (err instanceof TeslaError && err.code === 'login_required') this.#patch({ problem: 'login' });
      throw err;
    }
  }

  async #accessToken(): Promise<string> {
    const s = this.#deps.store.read();
    if (s.accessToken && (s.accessExpiresAt ?? 0) - 60_000 > this.#now()) return s.accessToken;
    return this.#refresh();
  }

  async #api(method: string, path: string, body?: unknown, base?: string): Promise<unknown> {
    const target = `${base ?? API_BASE[this.#deps.store.read().region ?? 'na']}${path}`;
    const send = (token: string) =>
      this.#request(target, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    let res = await send(await this.#accessToken());
    if (res.status === 401) res = await send(await this.#refresh());
    if (!res.ok) throw new TeslaError('tesla_error', describe(res.body) ?? `Tesla HTTP ${res.status}`);
    return res.body;
  }

  async #pushConfig(vin: string): Promise<void> {
    const expiresAt = this.#now() + CONFIG_TTL_MS;
    const body = (await this.#api(
      'POST',
      '/api/1/vehicles/fleet_telemetry_config',
      {
        vins: [vin],
        config: {
          hostname: this.#domain,
          port: this.#deps.telemetryPort,
          ca: this.#deps.telemetryCa(),
          fields: telemetryFields(this.#location()),
          alert_types: ['customer', 'service'],
          exp: Math.floor(expiresAt / 1000),
        },
      },
      this.#deps.signingProxyUrl,
    )) as { response?: { updated_vehicles?: unknown; skipped_vehicles?: Record<string, unknown> | null } };

    const skipped = Object.entries(body.response?.skipped_vehicles ?? {}).find(
      ([, vins]) => Array.isArray(vins) && vins.length > 0,
    )?.[0];
    if (skipped === 'missing_key' || skipped === 'max_configs') throw new TeslaError(skipped);
    if (skipped?.startsWith('unsupported')) throw new TeslaError('unsupported_vehicle');
    if (skipped || body.response?.updated_vehicles === 0) throw new TeslaError('tesla_error', skipped ?? null);
    this.#patch({ configExpiresAt: expiresAt, configCheckedAt: this.#now(), problem: null, configStale: false });
  }

  async #request(url: string, init: RequestInit): Promise<{ ok: boolean; status: number; body: unknown }> {
    let res: Response;
    let text: string;
    try {
      res = await this.#fetch(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(30_000) });
      text = await res.text();
    } catch (err) {
      this.#deps.logger.warn('tesla: request failed', { host: new URL(url).host, err: String(err) });
      throw new TeslaError('tesla_error', `Could not reach ${new URL(url).host}`);
    }
    let body: unknown = null;
    try {
      body = JSON.parse(text);
    } catch {
      // Non-JSON error page: the status is all we need.
    }
    return { ok: res.ok, status: res.status, body };
  }
}
