import type { UpstreamEndpoint, UpstreamQuery } from '../../shared/upstream-types.ts';

export interface UpstreamResult {
  status: number;
  /** Raw JSON text, passed through unchanged (no re-serialisation). */
  body: string;
}

export class UpstreamError extends Error {
  override name = 'UpstreamError';
}

const MAX_RESPONSE_BYTES = 5 * 1024 * 1024; // 5 MB

/**
 * Read-only client for the telemetry ingestor. GET only, no cookies/auth headers
 * forwarded, timeout = UPSTREAM_TIMEOUT_MS, response size cap (e.g. 5 MB), redirects
 * not followed. Network errors/timeouts -> UpstreamError (mapped to 502 by the route).
 */
export interface UpstreamClient {
  get(endpoint: UpstreamEndpoint, query: UpstreamQuery): Promise<UpstreamResult>;
  getTripRoute(tripId: number): Promise<UpstreamResult>;
}

export class FetchUpstreamClient implements UpstreamClient {
  readonly #baseUrl: string;
  readonly #timeoutMs: number;
  readonly #maxBytes: number;
  readonly #defaultVin: () => string | null;

  /** `defaultVin`: the car chosen in the app, when the ingestor was started without EXPECTED_VIN. */
  constructor(
    baseUrl: string,
    timeoutMs: number,
    maxBytes = MAX_RESPONSE_BYTES,
    defaultVin: () => string | null = () => null,
  ) {
    this.#defaultVin = defaultVin;
    this.#baseUrl = baseUrl.replace(/\/+$/, '');
    this.#timeoutMs = timeoutMs;
    this.#maxBytes = maxBytes;
  }

  async get(endpoint: UpstreamEndpoint, query: UpstreamQuery): Promise<UpstreamResult> {
    const params = new URLSearchParams();
    const vin = query.vin ?? this.#defaultVin();
    if (vin) params.set('vin', vin);
    if (query.limit !== undefined) params.set('limit', String(query.limit));
    if (query.signal !== undefined) params.set('signal', query.signal);

    const qs = params.toString();
    return this.#fetchUrl(`${this.#baseUrl}/${endpoint}${qs ? `?${qs}` : ''}`);
  }

  async getTripRoute(tripId: number): Promise<UpstreamResult> {
    if (!Number.isSafeInteger(tripId) || tripId <= 0) {
      throw new UpstreamError('Invalid trip id');
    }
    return this.#fetchUrl(`${this.#baseUrl}/trips/${tripId}/route`);
  }

  async #fetchUrl(url: string): Promise<UpstreamResult> {
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(this.#timeoutMs),
        headers: { Accept: 'application/json' },
      });
    } catch (err) {
      throw new UpstreamError(err instanceof Error ? err.message : 'Upstream fetch failed');
    }

    if (res.status >= 300 && res.status < 400) {
      throw new UpstreamError(`Unexpected redirect from upstream (${res.status})`);
    }

    const contentLength = res.headers.get('content-length');
    if (contentLength !== null && Number(contentLength) > this.#maxBytes) {
      throw new UpstreamError('Upstream response exceeds size limit');
    }

    try {
      const reader = res.body?.getReader();
      if (!reader) {
        return { status: res.status, body: '' };
      }
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > this.#maxBytes) {
          await reader.cancel();
          throw new UpstreamError('Upstream response exceeds size limit');
        }
        chunks.push(value);
      }
      const combined = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        combined.set(chunk, offset);
        offset += chunk.byteLength;
      }
      const body = new TextDecoder('utf-8').decode(combined);
      return { status: res.status, body };
    } catch (err) {
      if (err instanceof UpstreamError) throw err;
      throw new UpstreamError(err instanceof Error ? err.message : 'Upstream read failed');
    }
  }
}
