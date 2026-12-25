import { ACCOUNT_ROUTES } from '../shared/account.ts';
import {
  PUSH_ROUTES,
  type PushDeleteRequest,
  type PushStatusResponse,
  type PushSubscribeRequest,
  type PushTestResponse,
} from '../shared/notifications.ts';
import {
  type CreatePlaceRequest,
  type DeletePlaceRequest,
  PLACES_ROUTES,
  type Place,
  type PlacesListResponse,
  type UpdatePlaceRequest,
} from '../shared/places.ts';
import {
  type AppSettings,
  type ChargeCostRequest,
  SETTINGS_ROUTES,
  type SettingsPatch,
  type SettingsResponse,
} from '../shared/settings.ts';
import {
  type CreateShareRequest,
  type CreateShareResponse,
  SHARE_ROUTES,
  type ShareListResponse,
  type ShareMeta,
} from '../shared/share-api.ts';
import {
  type ConsentRequest,
  TESLA_ROUTES,
  type TeslaActivateRequest,
  type TeslaAppRequest,
  type TeslaCallbackRequest,
  type TeslaStatus,
  type TeslaVehicle,
} from '../shared/tesla-setup.ts';
import type { TripRoute, UpstreamEndpoint, UpstreamQuery, UpstreamResponseMap } from '../shared/upstream-types.ts';

export class UnauthenticatedError extends Error {
  override name = 'UnauthenticatedError';
}

export class ApiError extends Error {
  override name = 'ApiError';
  readonly status: number;
  readonly reason?: string;
  readonly code?: string;
  constructor(status: number, message: string, reason?: string, code?: string) {
    super(message);
    this.status = status;
    if (reason !== undefined) this.reason = reason;
    if (code !== undefined) this.code = code;
  }
}

/** Listeners notified on any 401, so the app can drop to the login screen. */
const unauthListeners = new Set<() => void>();
export function onUnauthenticated(listener: () => void): () => void {
  unauthListeners.add(listener);
  return () => unauthListeners.delete(listener);
}

function handleUnauthorized(): never {
  for (const l of unauthListeners) l();
  throw new UnauthenticatedError();
}

async function readErrorBody(res: Response): Promise<{ reason?: string; code?: string }> {
  try {
    const body = (await res.json()) as { reason?: string; error?: string };
    return {
      ...(body.reason !== undefined || body.error !== undefined ? { reason: body.reason ?? body.error } : {}),
      ...(body.error !== undefined ? { code: body.error } : {}),
    };
  } catch {
    return {};
  }
}

async function readErrorReason(res: Response): Promise<string | undefined> {
  return (await readErrorBody(res)).reason;
}

/** Typed GET to the session-protected proxy: /api/<endpoint>?<query>. */
export async function apiGet<E extends UpstreamEndpoint>(
  endpoint: E,
  query: UpstreamQuery = {},
  signal?: AbortSignal,
): Promise<UpstreamResponseMap[E]> {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) if (v !== undefined) params.set(k, String(v));
  const qs = params.size > 0 ? `?${params}` : '';
  const res = await fetch(`/api/${endpoint}${qs}`, {
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
    ...(signal ? { signal } : {}),
  });
  if (res.status === 401) handleUnauthorized();
  if (!res.ok) throw new ApiError(res.status, `GET /api/${endpoint} -> ${res.status}`);
  return (await res.json()) as UpstreamResponseMap[E];
}

/** Lazy GET for one trip's recorded route polyline: /api/trips/:id/route. */
export async function apiGetTripRoute(tripId: number, signal?: AbortSignal): Promise<TripRoute> {
  const res = await fetch(`/api/trips/${tripId}/route`, {
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
    ...(signal ? { signal } : {}),
  });
  if (res.status === 401) handleUnauthorized();
  if (!res.ok) throw new ApiError(res.status, `GET /api/trips/${tripId}/route -> ${res.status}`);
  return (await res.json()) as TripRoute;
}

/** Read owner settings and per-session manual charge cost overrides. */
export async function apiGetSettings(signal?: AbortSignal): Promise<SettingsResponse> {
  const res = await fetch(SETTINGS_ROUTES.get, {
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
    ...(signal ? { signal } : {}),
  });
  if (res.status === 401) handleUnauthorized();
  if (!res.ok) throw new ApiError(res.status, `GET ${SETTINGS_ROUTES.get} -> ${res.status}`);
  return (await res.json()) as SettingsResponse;
}

/** Persist a partial settings patch (CSRF-protected JSON POST). */
export async function apiSaveSettings(patch: SettingsPatch): Promise<SettingsResponse> {
  const res = await fetch(SETTINGS_ROUTES.save, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(patch),
  });
  if (res.status === 401) handleUnauthorized();
  if (!res.ok) {
    throw new ApiError(res.status, `POST ${SETTINGS_ROUTES.save} -> ${res.status}`, await readErrorReason(res));
  }
  return (await res.json()) as SettingsResponse;
}

/** Upsert or delete (cost: null) a per-session manual charging cost override. */
export async function apiSaveChargeCost(req: ChargeCostRequest): Promise<SettingsResponse> {
  const res = await fetch(SETTINGS_ROUTES.chargeCost, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(req),
  });
  if (res.status === 401) handleUnauthorized();
  if (!res.ok) {
    throw new ApiError(res.status, `POST ${SETTINGS_ROUTES.chargeCost} -> ${res.status}`, await readErrorReason(res));
  }
  return (await res.json()) as SettingsResponse;
}

/** Read server push configuration status (VAPID public key) and active subscriptions. */
export async function apiGetPushStatus(signal?: AbortSignal): Promise<PushStatusResponse> {
  const res = await fetch(PUSH_ROUTES.subscription, {
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
    ...(signal ? { signal } : {}),
  });
  if (res.status === 401) handleUnauthorized();
  if (!res.ok) throw new ApiError(res.status, `GET ${PUSH_ROUTES.subscription} -> ${res.status}`);
  return (await res.json()) as PushStatusResponse;
}

/** Register a Web Push subscription on the server (CSRF-protected JSON POST). */
export async function apiSubscribePush(req: PushSubscribeRequest): Promise<{ ok: boolean; id: string; count: number }> {
  const res = await fetch(PUSH_ROUTES.subscription, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(req),
  });
  if (res.status === 401) handleUnauthorized();
  if (!res.ok) {
    throw new ApiError(res.status, `POST ${PUSH_ROUTES.subscription} -> ${res.status}`, await readErrorReason(res));
  }
  return (await res.json()) as { ok: boolean; id: string; count: number };
}

/** Remove a Web Push subscription from the server (CSRF-protected JSON DELETE). */
export async function apiDeletePushSubscription(
  req: PushDeleteRequest,
): Promise<{ ok: boolean; deleted: boolean; count: number }> {
  const res = await fetch(PUSH_ROUTES.subscription, {
    method: 'DELETE',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(req),
  });
  if (res.status === 401) handleUnauthorized();
  if (!res.ok) {
    throw new ApiError(res.status, `DELETE ${PUSH_ROUTES.subscription} -> ${res.status}`, await readErrorReason(res));
  }
  return (await res.json()) as { ok: boolean; deleted: boolean; count: number };
}

/** Trigger a rate-limited test Web Push notification. */
export async function apiSendTestPush(endpoint?: string): Promise<PushTestResponse> {
  const res = await fetch(PUSH_ROUTES.test, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(endpoint ? { endpoint } : {}),
  });
  if (res.status === 401) handleUnauthorized();
  if (!res.ok) {
    throw new ApiError(res.status, `POST ${PUSH_ROUTES.test} -> ${res.status}`, await readErrorReason(res));
  }
  return (await res.json()) as PushTestResponse;
}

export interface PlaceMutationResponse {
  place: Place;
  places: Place[];
  settings: AppSettings;
}

export interface PlaceDeleteResponse {
  deleted: boolean;
  places: Place[];
  settings: AppSettings;
}

/** List named places. */
export async function apiListPlaces(signal?: AbortSignal): Promise<PlacesListResponse> {
  const res = await fetch(PLACES_ROUTES.list, {
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
    ...(signal ? { signal } : {}),
  });
  if (res.status === 401) handleUnauthorized();
  if (!res.ok) throw new ApiError(res.status, `GET ${PLACES_ROUTES.list} -> ${res.status}`);
  return (await res.json()) as PlacesListResponse;
}

/** Create a user named place (CSRF-protected JSON POST). */
export async function apiCreatePlace(req: CreatePlaceRequest): Promise<PlaceMutationResponse> {
  const res = await fetch(PLACES_ROUTES.create, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(req),
  });
  if (res.status === 401) handleUnauthorized();
  if (!res.ok) {
    const err = await readErrorBody(res);
    throw new ApiError(res.status, `POST ${PLACES_ROUTES.create} -> ${res.status}`, err.reason, err.code);
  }
  return (await res.json()) as PlaceMutationResponse;
}

/** Update an existing place (including Home; updates the settings mirror atomically). */
export async function apiUpdatePlace(id: number, patch: UpdatePlaceRequest): Promise<PlaceMutationResponse> {
  const url = PLACES_ROUTES.item(id);
  const res = await fetch(url, {
    method: 'PATCH',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(patch),
  });
  if (res.status === 401) handleUnauthorized();
  if (!res.ok) {
    const err = await readErrorBody(res);
    throw new ApiError(res.status, `PATCH ${url} -> ${res.status}`, err.reason, err.code);
  }
  return (await res.json()) as PlaceMutationResponse;
}

/** Delete a place (deleting Home requires { confirm: true }). */
export async function apiDeletePlace(id: number, body: DeletePlaceRequest = {}): Promise<PlaceDeleteResponse> {
  const url = PLACES_ROUTES.item(id);
  const res = await fetch(url, {
    method: 'DELETE',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
  });
  if (res.status === 401) handleUnauthorized();
  if (!res.ok) {
    const err = await readErrorBody(res);
    throw new ApiError(res.status, `DELETE ${url} -> ${res.status}`, err.reason, err.code);
  }
  return (await res.json()) as PlaceDeleteResponse;
}

/** List active live trip share links (metadata only; never tokens). */
export async function apiListShares(signal?: AbortSignal): Promise<ShareMeta[]> {
  const res = await fetch(SHARE_ROUTES.list, {
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
    ...(signal ? { signal } : {}),
  });
  if (res.status === 401) handleUnauthorized();
  if (!res.ok) throw new ApiError(res.status, `GET ${SHARE_ROUTES.list} -> ${res.status}`);
  return ((await res.json()) as ShareListResponse).shares;
}

/** Create a live trip share link (CSRF-protected JSON POST). The returned url carries the one-time token. */
export async function apiCreateShare(input: CreateShareRequest): Promise<CreateShareResponse> {
  const res = await fetch(SHARE_ROUTES.create, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(input),
  });
  if (res.status === 401) handleUnauthorized();
  if (!res.ok) {
    throw new ApiError(res.status, `POST ${SHARE_ROUTES.create} -> ${res.status}`, await readErrorReason(res));
  }
  return (await res.json()) as CreateShareResponse;
}

/** Revoke a share link immediately (CSRF-protected JSON DELETE). */
export async function apiRevokeShare(id: string): Promise<void> {
  const res = await fetch(SHARE_ROUTES.item(id), {
    method: 'DELETE',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
  });
  if (res.status === 401) handleUnauthorized();
  if (!res.ok) {
    throw new ApiError(res.status, `DELETE ${SHARE_ROUTES.item(id)} -> ${res.status}`, await readErrorReason(res));
  }
}

async function teslaRequest<T>(method: 'GET' | 'POST' | 'DELETE', url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    credentials: 'same-origin',
    headers: { Accept: 'application/json', ...(method === 'GET' ? {} : { 'Content-Type': 'application/json' }) },
    ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
  });
  if (res.status === 401) handleUnauthorized();
  if (!res.ok) {
    const err = await readErrorBody(res);
    throw new ApiError(res.status, `${method} ${url} -> ${res.status}`, err.reason, err.code);
  }
  return (await res.json()) as T;
}

/** Hosted version: erases the account. The server goes away right after. */
export const apiDeleteAccount = () => teslaRequest<{ ok: boolean }>('DELETE', ACCOUNT_ROUTES.root);

/** Guided Tesla connection. Every call answers with the up-to-date status unless noted. */
export const apiTeslaStatus = () => teslaRequest<TeslaStatus>('GET', TESLA_ROUTES.root);
export const apiTeslaConsent = (req: ConsentRequest) => teslaRequest<TeslaStatus>('POST', TESLA_ROUTES.consent, req);
export const apiTeslaSaveApp = (req: TeslaAppRequest) => teslaRequest<TeslaStatus>('POST', TESLA_ROUTES.app, req);
export const apiTeslaCallback = (req: TeslaCallbackRequest) =>
  teslaRequest<TeslaStatus>('POST', TESLA_ROUTES.callback, req);
export const apiTeslaActivate = (req: TeslaActivateRequest) =>
  teslaRequest<TeslaStatus>('POST', TESLA_ROUTES.activate, req);
export const apiTeslaDisconnect = () => teslaRequest<TeslaStatus>('DELETE', TESLA_ROUTES.root);
/** Tesla sign-in URL to send the browser to. */
export const apiTeslaLogin = async () => (await teslaRequest<{ url: string }>('POST', TESLA_ROUTES.login)).url;
export const apiTeslaVehicles = async () =>
  (await teslaRequest<{ vehicles: TeslaVehicle[] }>('GET', TESLA_ROUTES.vehicles)).vehicles;
