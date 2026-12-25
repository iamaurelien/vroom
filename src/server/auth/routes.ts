import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import { type Context, Hono } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import { AUTH_ROUTES, type AuthStatus } from '../../shared/auth-api.ts';
import type { Config } from '../config.ts';
import { readJsonBody } from '../http/body.ts';
import type { AppEnv } from '../http/env.ts';
import { CHALLENGE_TTL_MS, type ChallengeStore, FLOW_COOKIE_DEV, FLOW_COOKIE_SECURE } from './challenges.ts';
import { hashesEqual, hashSecret } from './crypto.ts';
import { clearSessionCookie, type SessionCookieConfig, setSessionCookie } from './middleware.ts';
import { type SessionManager, sessionCookieName } from './sessions.ts';
import { clearSetupLink, verifySetupLink } from './setup-link.ts';
import { SETUP_COOKIE_MAX_AGE_SEC, type SetupPairingService, setupCookieName } from './setup-pairing.ts';
import type { AuthStore } from './store.ts';
import type { WebAuthnService } from './webauthn.ts';

export interface AuthRouteDeps {
  config: Config;
  store: AuthStore;
  setupPairing: SetupPairingService;
  sessions: SessionManager;
  challenges: ChallengeStore;
  webauthn: WebAuthnService;
  now?: () => number;
}

function flowCookieName(secure: boolean): string {
  return secure ? FLOW_COOKIE_SECURE : FLOW_COOKIE_DEV;
}

function setFlowCookie(c: Context<AppEnv>, secure: boolean, flowId: string): void {
  setCookie(c, flowCookieName(secure), flowId, {
    httpOnly: true,
    secure,
    sameSite: 'Strict',
    path: '/',
    maxAge: Math.floor(CHALLENGE_TTL_MS / 1000),
  });
}

function clearFlowCookie(c: Context<AppEnv>, secure: boolean): void {
  setCookie(c, flowCookieName(secure), '', {
    httpOnly: true,
    secure,
    sameSite: 'Strict',
    path: '/',
    maxAge: 0,
  });
}

function setSetupCookie(c: Context<AppEnv>, secure: boolean, secret: string): void {
  setCookie(c, setupCookieName(secure), secret, {
    httpOnly: true,
    secure,
    sameSite: 'Strict',
    path: '/',
    maxAge: SETUP_COOKIE_MAX_AGE_SEC,
  });
}

function clearSetupCookie(c: Context<AppEnv>, secure: boolean): void {
  setCookie(c, setupCookieName(secure), '', {
    httpOnly: true,
    secure,
    sameSite: 'Strict',
    path: '/',
    maxAge: 0,
  });
}

function labelFromUserAgent(ua: string | undefined): string {
  if (!ua) return 'Appareil';
  if (/iPhone/i.test(ua)) return 'iPhone';
  if (/iPad/i.test(ua)) return 'iPad';
  if (/Macintosh|Mac OS X/i.test(ua)) return 'Mac';
  if (/Android/i.test(ua)) return 'Android';
  if (/Windows/i.test(ua)) return 'Windows';
  if (/Linux/i.test(ua)) return 'Linux';
  return 'Appareil';
}

/**
 * /auth/* routes. Mounted at the app root (paths include the /auth prefix).
 * Middleware order (set up in app.ts): clientIp -> noStore -> rateLimit -> CSRF (POST only).
 * Bodies are read through readJsonBody (64 KB cap, enforced while streaming).
 *
 * Registration gate (both options and verify re-check it):
 *   passkeys == 0  -> approved reverse-pairing cookie (__Host-tsetup) required, else 403 setup_not_approved
 *   passkeys  > 0  -> valid session AND allowAdditionalPasskeys, else 403 registration_closed
 * First registration consumes the approved request and wipes all pending requests atomically
 * (AuthStore.registerFirstPasskey), clears the setup cookie, and logs the owner in.
 */
export function authRoutes(deps: AuthRouteDeps): Hono<AppEnv> {
  const { config, store, setupPairing, sessions, challenges, webauthn } = deps;
  const nowFn = deps.now ?? Date.now;
  const cookieCfg: SessionCookieConfig = {
    name: sessionCookieName(config.cookieSecure),
    secure: config.cookieSecure,
    ttlDays: config.sessionTtlDays,
  };

  const app = new Hono<AppEnv>();

  app.get(AUTH_ROUTES.status, (c) => {
    const raw = getCookie(c, cookieCfg.name);
    const resolved = sessions.resolve(raw);
    if (resolved?.renewed && raw) {
      setSessionCookie(c, cookieCfg, raw);
    }
    const authenticated = resolved !== null;
    const setupRequired = store.countPasskeys() === 0;
    const status: AuthStatus = {
      authenticated,
      setupRequired,
      canAddPasskey: authenticated && !setupRequired && config.allowAdditionalPasskeys,
      appName: config.appName,
      appShortName: config.appShortName,
      locale: config.locale,
      timeZone: config.timeZone,
    };
    return c.json(status);
  });

  app.post(AUTH_ROUTES.setupRequest, async (c) => {
    const parsed = await readJsonBody(c);
    if (!parsed.ok) return parsed.response;

    const existingSecret = getCookie(c, setupCookieName(config.cookieSecure));
    const result = setupPairing.request({
      clientIp: c.get('clientIp'),
      userAgent: c.req.header('user-agent'),
      existingSecret,
    });
    if (result.status === 'already_registered') {
      return c.json({ error: 'registration_closed' }, 403);
    }
    if (result.status === 'capacity_reached') {
      return c.json({ error: 'capacity_reached' }, 429);
    }

    setSetupCookie(c, config.cookieSecure, result.secret);
    return c.json({ code: result.code, expiresAt: result.expiresAt });
  });

  app.post(AUTH_ROUTES.setupLink, async (c) => {
    const parsed = await readJsonBody(c);
    if (!parsed.ok) return parsed.response;
    if (store.countPasskeys() > 0) return c.json({ error: 'registration_closed' }, 403);
    const token = parsed.body.token;
    if (typeof token !== 'string' || !verifySetupLink(config.dataDir, token, nowFn())) {
      return c.json({ error: 'setup_not_approved' }, 403);
    }
    const result = setupPairing.request({
      clientIp: c.get('clientIp'),
      userAgent: c.req.header('user-agent'),
      existingSecret: getCookie(c, setupCookieName(config.cookieSecure)),
    });
    if (result.status !== 'ok') {
      const closed = result.status === 'already_registered';
      return c.json({ error: closed ? 'registration_closed' : 'capacity_reached' }, closed ? 403 : 429);
    }
    const approved = setupPairing.approve(result.code);
    if (approved.status !== 'ok') return c.json({ error: 'setup_not_approved' }, 403);
    setSetupCookie(c, config.cookieSecure, result.secret);
    return c.json({ code: result.code, expiresAt: approved.expiresAt });
  });

  app.post(AUTH_ROUTES.setupStatus, async (c) => {
    const parsed = await readJsonBody(c);
    if (!parsed.ok) return parsed.response;

    if (store.countPasskeys() > 0) {
      return c.json({ error: 'registration_closed' }, 403);
    }
    const secret = getCookie(c, setupCookieName(config.cookieSecure));
    return c.json(setupPairing.status(secret));
  });

  app.post(AUTH_ROUTES.registerOptions, async (c) => {
    const parsed = await readJsonBody(c);
    if (!parsed.ok) return parsed.response;

    const passkeyCount = store.countPasskeys();
    let setupSecretHash: string | null = null;

    if (passkeyCount === 0) {
      const setupSecret = getCookie(c, setupCookieName(config.cookieSecure));
      setupSecretHash = setupPairing.checkApproved(setupSecret);
      if (!setupSecretHash) {
        return c.json({ error: 'setup_not_approved' }, 403);
      }
    } else {
      const raw = getCookie(c, cookieCfg.name);
      const resolved = sessions.resolve(raw);
      if (!resolved || !config.allowAdditionalPasskeys) {
        return c.json({ error: 'registration_closed' }, 403);
      }
      if (resolved.renewed && raw) {
        setSessionCookie(c, cookieCfg, raw);
      }
    }

    const owner = store.ensureOwner(config.ownerDisplayName, nowFn());
    const existing = store.listPasskeys();
    const options = await webauthn.registrationOptions(owner, existing);
    const flowId = challenges.put({
      kind: 'registration',
      challenge: options.challenge,
      setupSecretHash,
    });
    setFlowCookie(c, config.cookieSecure, flowId);
    return c.json(options);
  });

  app.post(AUTH_ROUTES.registerVerify, async (c) => {
    const parsed = await readJsonBody(c);
    if (!parsed.ok) return parsed.response;
    const body = parsed.body;
    if (!body.response || typeof body.response !== 'object') {
      return c.json({ error: 'bad_request' }, 400);
    }

    const flowId = getCookie(c, flowCookieName(config.cookieSecure));
    const pending = challenges.take(flowId, 'registration');
    clearFlowCookie(c, config.cookieSecure);
    if (!pending) {
      return c.json({ error: 'challenge_expired' }, 400);
    }

    const passkeyCount = store.countPasskeys();
    const pendingSetupHash = pending.setupSecretHash;
    const isFirstRegistration = pendingSetupHash !== null;

    if (passkeyCount === 0) {
      if (pendingSetupHash === null) {
        return c.json({ error: 'setup_not_approved' }, 403);
      }
      const setupSecret = getCookie(c, setupCookieName(config.cookieSecure));
      if (
        !setupSecret ||
        !hashesEqual(hashSecret(setupSecret), pendingSetupHash) ||
        !setupPairing.checkApproved(setupSecret)
      ) {
        return c.json({ error: 'setup_not_approved' }, 403);
      }
    } else {
      if (isFirstRegistration) {
        return c.json({ error: 'registration_closed' }, 403);
      }
      const raw = getCookie(c, cookieCfg.name);
      const resolved = sessions.resolve(raw);
      if (!resolved || !config.allowAdditionalPasskeys) {
        return c.json({ error: 'registration_closed' }, 403);
      }
    }

    const verified = await webauthn.verifyRegistration(body.response as RegistrationResponseJSON, pending.challenge);
    if (!verified) {
      return c.json({ error: 'verification_failed' }, 400);
    }

    const now = nowFn();
    const ua = c.req.header('user-agent');
    const passkey = {
      ...verified.passkey,
      label: labelFromUserAgent(ua),
      createdAt: now,
      lastUsedAt: isFirstRegistration ? now : null,
    };

    if (pendingSetupHash !== null) {
      const result = store.registerFirstPasskey(pendingSetupHash, passkey, now);
      if (result === 'already_registered') {
        return c.json({ error: 'registration_closed' }, 403);
      }
      if (result === 'setup_not_approved') {
        return c.json({ error: 'setup_not_approved' }, 403);
      }
      clearSetupCookie(c, config.cookieSecure);
      clearSetupLink(config.dataDir);
      const created = sessions.create(passkey.id, ua ?? null);
      setSessionCookie(c, cookieCfg, created.cookieValue);
      return c.json({ ok: true });
    }

    store.addPasskey(passkey);
    return c.json({ ok: true });
  });

  app.post(AUTH_ROUTES.loginOptions, async (c) => {
    const options = await webauthn.authenticationOptions();
    const flowId = challenges.put({
      kind: 'authentication',
      challenge: options.challenge,
      setupSecretHash: null,
    });
    setFlowCookie(c, config.cookieSecure, flowId);
    return c.json(options);
  });

  app.post(AUTH_ROUTES.loginVerify, async (c) => {
    const parsed = await readJsonBody(c);
    if (!parsed.ok) return parsed.response;
    const body = parsed.body;
    if (!body.response || typeof body.response !== 'object') {
      return c.json({ error: 'bad_request' }, 400);
    }

    const flowId = getCookie(c, flowCookieName(config.cookieSecure));
    const pending = challenges.take(flowId, 'authentication');
    clearFlowCookie(c, config.cookieSecure);
    if (!pending) {
      return c.json({ error: 'challenge_expired' }, 400);
    }

    const response = body.response as AuthenticationResponseJSON;
    if (typeof response.id !== 'string' || response.id.length === 0) {
      return c.json({ error: 'bad_request' }, 400);
    }

    const passkey = store.getPasskey(response.id);
    if (!passkey) {
      return c.json({ error: 'unknown_credential' }, 400);
    }

    const verified = await webauthn.verifyAuthentication(response, pending.challenge, passkey);
    if (!verified) {
      return c.json({ error: 'verification_failed' }, 400);
    }

    const now = nowFn();
    store.updatePasskeyUsage(passkey.id, verified.newCounter, now);
    const created = sessions.create(passkey.id, c.req.header('user-agent') ?? null);
    setSessionCookie(c, cookieCfg, created.cookieValue);
    return c.json({ ok: true });
  });

  app.post(AUTH_ROUTES.logout, (c) => {
    const raw = getCookie(c, cookieCfg.name);
    sessions.destroy(raw);
    clearSessionCookie(c, cookieCfg);
    return c.json({ ok: true });
  });

  return app;
}
