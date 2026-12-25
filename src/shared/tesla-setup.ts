/** Contract between the "Connect your Tesla" screen and /api/tesla/*. */

export const TESLA_ROUTES = {
  /** GET: TeslaStatus. DELETE: disconnect. */
  root: '/api/tesla',
  app: '/api/tesla/app', // POST
  login: '/api/tesla/login', // POST
  callback: '/api/tesla/callback', // POST
  vehicles: '/api/tesla/vehicles', // GET
  activate: '/api/tesla/activate', // POST
} as const;

/** Browser path Tesla redirects to after sign-in. Registered as the redirect URI, so never rename it. */
export const TESLA_CALLBACK_PATH = '/tesla/callback';

/** What the owner has to do next. 'done' means the car accepted the streaming configuration. */
export type TeslaStep = 'app' | 'login' | 'vehicle' | 'done';

/** Why a finished setup needs the owner again. */
export type TeslaProblem = 'login' | 'key' | 'renewal';

export type TeslaStatus =
  | { enabled: false }
  | {
      enabled: true;
      step: TeslaStep;
      problem: TeslaProblem | null;
      appName: string;
      origin: string;
      redirectUri: string;
      /** Opens the Tesla app to add the virtual key. */
      pairUrl: string;
      vehicleName: string | null;
      /** Epoch ms. Renewed automatically well before. */
      configExpiresAt: number | null;
    };

export interface TeslaVehicle {
  vin: string;
  name: string | null;
}

export interface TeslaAppRequest {
  clientId: string;
  clientSecret: string;
}

export interface TeslaCallbackRequest {
  code: string;
  state: string;
}

export interface TeslaActivateRequest {
  vin: string;
  /** Browser time zone, used for quiet hours when TIME_ZONE is not set on the server. */
  timeZone?: string;
}

export type TeslaErrorCode =
  /** Tesla refused the client ID / secret. */
  | 'bad_credentials'
  /** Tesla refused the domain registration (`reason` carries its message). */
  | 'register_failed'
  | 'bad_state'
  | 'login_required'
  | 'missing_key'
  | 'unsupported_vehicle'
  | 'max_configs'
  /** Any other Tesla or network failure. */
  | 'tesla_error'
  | 'bad_request';
