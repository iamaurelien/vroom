import {
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  startAuthentication,
  startRegistration,
} from '@simplewebauthn/browser';
import {
  AUTH_ROUTES,
  type AuthErrorCode,
  type AuthStatus,
  type SetupRequestResponse,
  type SetupStatusResponse,
} from '../shared/auth-api.ts';
import { t } from '../shared/i18n/runtime.ts';

const ERROR_KEYS: Record<
  AuthErrorCode,
  | 'auth.sessionExpired'
  | 'auth.setupNotApproved'
  | 'setup.alreadyRegistered'
  | 'auth.challengeExpired'
  | 'auth.verificationFailed'
  | 'auth.unknownCredential'
  | 'auth.badOrigin'
  | 'auth.invalidRequest'
  | 'auth.requestTooLarge'
  | 'auth.rateLimited'
  | 'auth.capacityReached'
> = {
  unauthenticated: 'auth.sessionExpired',
  setup_not_approved: 'auth.setupNotApproved',
  registration_closed: 'setup.alreadyRegistered',
  challenge_expired: 'auth.challengeExpired',
  verification_failed: 'auth.verificationFailed',
  unknown_credential: 'auth.unknownCredential',
  bad_origin: 'auth.badOrigin',
  unsupported_media_type: 'auth.invalidRequest',
  payload_too_large: 'auth.requestTooLarge',
  rate_limited: 'auth.rateLimited',
  capacity_reached: 'auth.capacityReached',
  bad_request: 'auth.invalidRequest',
};

export class AuthClientError extends Error {
  override name = 'AuthClientError';
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export function formatAuthError(err: unknown): string {
  if (err instanceof AuthClientError) return err.message;
  if (err instanceof Error) {
    if (err.name === 'NotAllowedError') return t('auth.cancelled');
    if (err.name === 'InvalidStateError') return t('auth.alreadyRegistered');
    if (err.name === 'NotSupportedError') return t('auth.passkeysUnsupported');
    if (err.name === 'AbortError') return t('auth.cancelled');
    if (err.message.toLowerCase().includes('fetch')) return t('common.serverUnreachable');
  }
  return t('auth.genericError');
}

async function parseError(res: Response): Promise<AuthClientError> {
  try {
    const body = (await res.json()) as { error?: string };
    const code = body.error ?? 'bad_request';
    const msg =
      code in ERROR_KEYS ? t(ERROR_KEYS[code as AuthErrorCode]) : t('auth.serverError', { status: res.status });
    return new AuthClientError(code, msg);
  } catch {
    return new AuthClientError('bad_request', t('auth.serverError', { status: res.status }));
  }
}

async function postJson<T>(url: string, body: unknown): Promise<T> {
  const res = await fetch(url, {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await parseError(res);
  return (await res.json()) as T;
}

/**
 * Browser side of the passkey ceremonies (uses @simplewebauthn/browser startRegistration /
 * startAuthentication). All POSTs send Content-Type: application/json (required by the CSRF guard).
 */
export async function getAuthStatus(): Promise<AuthStatus> {
  const res = await fetch(AUTH_ROUTES.status, {
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) throw await parseError(res);
  return (await res.json()) as AuthStatus;
}

/** Starts (or replaces) a reverse-pairing request; sets the HttpOnly setup cookie. */
export async function requestSetupCode(): Promise<SetupRequestResponse> {
  return postJson<SetupRequestResponse>(AUTH_ROUTES.setupRequest, {});
}

/** Redeems the installer's one-time link: the request comes back already approved. */
export async function redeemSetupLink(token: string): Promise<SetupRequestResponse> {
  return postJson<SetupRequestResponse>(AUTH_ROUTES.setupLink, { token });
}

/** Polls the state of the current browser's reverse-pairing request. */
export async function pollSetupStatus(): Promise<SetupStatusResponse> {
  return postJson<SetupStatusResponse>(AUTH_ROUTES.setupStatus, {});
}

/** First passkey (with approved reverse-pairing cookie) or backup passkey (logged in). */
export async function registerPasskey(): Promise<void> {
  const options = await postJson<PublicKeyCredentialCreationOptionsJSON>(AUTH_ROUTES.registerOptions, {});
  const response = await startRegistration({ optionsJSON: options });
  await postJson(AUTH_ROUTES.registerVerify, { response });
}

/** Usernameless login with a discoverable credential. */
export async function loginWithPasskey(): Promise<void> {
  const options = await postJson<PublicKeyCredentialRequestOptionsJSON>(AUTH_ROUTES.loginOptions, {});
  const response = await startAuthentication({ optionsJSON: options });
  await postJson(AUTH_ROUTES.loginVerify, { response });
}

export async function logout(): Promise<void> {
  await postJson(AUTH_ROUTES.logout, {});
}
