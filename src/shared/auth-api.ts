/**
 * Contract between the browser and /auth/*. Shared so server routes and web/auth.ts agree.
 * WebAuthn option/response payloads are the @simplewebauthn JSON types; they are typed as
 * `unknown` here to keep shared/ free of library imports.
 */

export const AUTH_ROUTES = {
  status: '/auth/status', // GET
  setupRequest: '/auth/setup/request', // POST
  setupStatus: '/auth/setup/status', // POST
  setupLink: '/auth/setup/link', // POST, one-time link printed by the installer
  registerOptions: '/auth/register/options', // POST
  registerVerify: '/auth/register/verify', // POST
  loginOptions: '/auth/login/options', // POST
  loginVerify: '/auth/login/verify', // POST
  logout: '/auth/logout', // POST
} as const;

export interface AuthStatus {
  authenticated: boolean;
  /** True only while no passkey exists (setup requires reverse pairing). */
  setupRequired: boolean;
  /** Logged in and ALLOW_ADDITIONAL_PASSKEYS: may register a backup passkey. */
  canAddPasskey: boolean;
  appName: string;
  appShortName: string;
  locale: string;
  timeZone: string;
}

export interface SetupRequestResponse {
  /** Human-readable pairing code formatted as XXXX-XXXX. */
  code: string;
  /** Epoch milliseconds UTC when the pending request expires. */
  expiresAt: number;
}

export type SetupRequestState = 'pending' | 'approved' | 'expired';

export type SetupStatusResponse = { state: 'pending' | 'approved'; expiresAt: number } | { state: 'expired' };

export interface RegisterVerifyRequest {
  response: unknown; // RegistrationResponseJSON
}

export interface LoginVerifyRequest {
  response: unknown; // AuthenticationResponseJSON
}

export interface OkResponse {
  ok: true;
}

export type AuthErrorCode =
  | 'unauthenticated' // 401
  | 'setup_not_approved' // 403: missing, unapproved or expired reverse-pairing request
  | 'registration_closed' // 403: a passkey exists and caller may not add one
  | 'challenge_expired' // 400: no/expired flow cookie, restart the ceremony
  | 'verification_failed' // 400: WebAuthn verification rejected
  | 'unknown_credential' // 400: login with a passkey this server doesn't know
  | 'bad_origin' // 403: CSRF check
  | 'unsupported_media_type' // 415
  | 'payload_too_large' // 413: JSON body over the size cap
  | 'rate_limited' // 429: too many requests from this IP
  | 'capacity_reached' // 429: too many active setup requests (per IP or globally)
  | 'bad_request'; // 400

export interface ErrorResponse {
  error: AuthErrorCode | 'upstream_unavailable' | 'not_found';
}
