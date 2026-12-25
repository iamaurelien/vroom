/**
 * Live trip sharing: types shared by the owner API (`/api/shares`), the public
 * share page (`/share/:id`) and the web UI. See docs/share-live-tracking.md.
 *
 * A share link points at a trip that is currently in progress. The secret token
 * travels in the URL fragment (`#t=...`) so it never reaches server logs for the
 * page load; the data endpoint receives it as a Bearer token instead.
 */

/** Route paths, shared by the server mounts and the web client. */
export const SHARE_ROUTES = {
  create: '/api/shares', // POST (session + CSRF)
  list: '/api/shares', // GET (session)
  itemPattern: '/api/shares/:id', // DELETE (session + CSRF)
  item: (id: string) => `/api/shares/${id}`,
  /** Public tracking page (token in the URL fragment) and its data endpoint. */
  page: (id: string) => `/share/${id}`,
  pageData: (id: string) => `/share/${id}/data`,
} as const;

export const SHARE_PRECISIONS = ['exact', 'approx', 'city'] as const;
export type SharePrecision = (typeof SHARE_PRECISIONS)[number];

/** Hard cap for any share lifetime, in minutes (7 days). */
export const SHARE_MAX_MINUTES = 7 * 24 * 60;
/** Default lifetime when the caller does not specify one, in minutes (24 h). */
export const SHARE_DEFAULT_MINUTES = 24 * 60;

export interface ShareMeta {
  id: string;
  /** Optional owner label, usually the trip destination name at creation time. */
  label: string | null;
  precision: SharePrecision;
  /** Epoch ms. */
  createdAt: number;
  /** Epoch ms. The link dies at this instant, or earlier at the end of its bound trip. */
  expiresAt: number;
  /** True when the link also dies as soon as no trip is in progress upstream. */
  untilTripEnd: boolean;
  /** Epoch ms of the last successful public data fetch, or null. */
  lastAccessedAt: number | null;
}

export interface CreateShareRequest {
  label?: string | null;
  precision?: SharePrecision;
  /** Lifetime in minutes, 1..SHARE_MAX_MINUTES. Ignored when untilTripEnd is true. */
  expiresInMinutes?: number;
  /** End the link when the trip in progress at creation time ends (hard cap: SHARE_MAX_MINUTES). */
  untilTripEnd?: boolean;
}

export interface CreateShareResponse extends ShareMeta {
  /** Absolute URL to hand out. Contains the one-time secret token in its fragment. */
  url: string;
}

export interface ShareListResponse {
  shares: ShareMeta[];
}

export interface SharedLatLon {
  lat: number;
  lon: number;
  updatedAt: string | null;
}

/**
 * Minimal live view handed to a share holder. Deliberately separate from
 * LiveStatus: no VIN, no odometer, no firmware, no alerts, no temperatures.
 * Coordinates are already rounded to the share's precision, and unless it is `exact` the
 * destination name is the nearest city. The owner's label is never sent: it defaults to the
 * destination name.
 */
export interface LiveShareData {
  precision: SharePrecision;
  expiresAt: number;
  location: SharedLatLon | null;
  destination: { name: string | null; location: SharedLatLon | null } | null;
  batteryPercent: number | null;
  rangeKm: number | null;
  speedKmh: number | null;
  isCharging: boolean;
  chargePowerKw: number | null;
  minutesToArrival: number | null;
  distanceToArrivalKm: number | null;
  expectedArrivalPercent: number | null;
  locked: boolean | null;
  gear: string | null;
  lastUpdate: string | null;
}

export interface NormalizedShareInput {
  label: string | null;
  precision: SharePrecision;
  expiresInMinutes: number;
  untilTripEnd: boolean;
}

const PRECISION_SET = new Set<string>(SHARE_PRECISIONS);

/** Validate + normalize an untrusted create-share body. Returns null when invalid. */
export function normalizeCreateShareInput(body: Record<string, unknown>): NormalizedShareInput | null {
  let label: string | null = null;
  if (body.label !== undefined && body.label !== null) {
    if (typeof body.label !== 'string') return null;
    const trimmed = body.label.trim();
    if (trimmed.length > 80) return null;
    label = trimmed === '' ? null : trimmed;
  }

  let precision: SharePrecision = 'exact';
  if (body.precision !== undefined) {
    if (typeof body.precision !== 'string' || !PRECISION_SET.has(body.precision)) return null;
    precision = body.precision as SharePrecision;
  }

  let untilTripEnd = false;
  if (body.untilTripEnd !== undefined) {
    if (typeof body.untilTripEnd !== 'boolean') return null;
    untilTripEnd = body.untilTripEnd;
  }

  let expiresInMinutes = SHARE_DEFAULT_MINUTES;
  if (body.expiresInMinutes !== undefined) {
    if (typeof body.expiresInMinutes !== 'number' || !Number.isInteger(body.expiresInMinutes)) return null;
    if (body.expiresInMinutes < 1 || body.expiresInMinutes > SHARE_MAX_MINUTES) return null;
    expiresInMinutes = body.expiresInMinutes;
  }
  if (untilTripEnd) expiresInMinutes = SHARE_MAX_MINUTES;

  return { label, precision, expiresInMinutes, untilTripEnd };
}
