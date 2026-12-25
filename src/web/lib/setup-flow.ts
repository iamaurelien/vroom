import type { SetupRequestResponse, SetupStatusResponse } from '../../shared/auth-api.ts';
import {
  AuthClientError,
  formatAuthError,
  pollSetupStatus,
  redeemSetupLink,
  registerPasskey,
  requestSetupCode,
} from '../auth.ts';

export const SETUP_POLL_INTERVAL_MS = 2000;

export type SetupFlowState =
  | { phase: 'loading' }
  | { phase: 'waiting'; code: string; expiresAt: number }
  | { phase: 'approved'; code: string; expiresAt: number; busy: boolean; error: string | null }
  | { phase: 'expired' }
  | { phase: 'error'; message: string };

export interface SetupFlowDeps {
  /** Set when the page was opened from the installer's one-time link. */
  redeemLink?: () => Promise<SetupRequestResponse>;
  requestCode: () => Promise<SetupRequestResponse>;
  pollStatus: () => Promise<SetupStatusResponse>;
  register: () => Promise<void>;
  onState: (state: SetupFlowState) => void;
  onSuccess: () => void;
  pollIntervalMs?: number;
}

export interface SetupFlowController {
  /** Request a fresh pairing code and begin polling. */
  start(): Promise<void>;
  /** Trigger the WebAuthn passkey ceremony once approved. */
  confirmPasskey(): Promise<void>;
  /** Stop polling and ignore any in-flight responses. */
  dispose(): void;
}

/**
 * State machine driving the reverse-pairing Setup view:
 *   loading -> waiting (polls every 2 s) -> approved -> confirmPasskey() -> onSuccess
 *                                        -> expired  -> start() ("New code")
 *                                        -> error    -> start() ("New code")
 */
export function createSetupFlow(deps: SetupFlowDeps): SetupFlowController {
  const intervalMs = deps.pollIntervalMs ?? SETUP_POLL_INTERVAL_MS;
  let disposed = false;
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let current: SetupFlowState = { phase: 'loading' };

  const emit = (next: SetupFlowState) => {
    if (disposed) return;
    current = next;
    deps.onState(next);
  };

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const schedulePoll = (gen: number, code: string) => {
    clearTimer();
    if (disposed || gen !== generation) return;
    timer = setTimeout(() => {
      void pollOnce(gen, code);
    }, intervalMs);
  };

  const pollOnce = async (gen: number, code: string) => {
    if (disposed || gen !== generation) return;
    try {
      const res = await deps.pollStatus();
      if (disposed || gen !== generation) return;
      if (res.state === 'pending') {
        emit({ phase: 'waiting', code, expiresAt: res.expiresAt });
        schedulePoll(gen, code);
      } else if (res.state === 'approved') {
        clearTimer();
        emit({ phase: 'approved', code, expiresAt: res.expiresAt, busy: false, error: null });
      } else {
        clearTimer();
        emit({ phase: 'expired' });
      }
    } catch (err) {
      if (disposed || gen !== generation) return;
      clearTimer();
      emit({ phase: 'error', message: formatAuthError(err) });
    }
  };

  const start = async () => {
    generation += 1;
    const gen = generation;
    clearTimer();
    emit({ phase: 'loading' });
    if (deps.redeemLink) {
      try {
        const res = await deps.redeemLink();
        if (disposed || gen !== generation) return;
        emit({ phase: 'approved', code: res.code, expiresAt: res.expiresAt, busy: false, error: null });
        return;
      } catch {
        // Expired or already used link: fall back to a code.
        if (disposed || gen !== generation) return;
      }
    }
    try {
      const res = await deps.requestCode();
      if (disposed || gen !== generation) return;
      emit({ phase: 'waiting', code: res.code, expiresAt: res.expiresAt });
      schedulePoll(gen, res.code);
    } catch (err) {
      if (disposed || gen !== generation) return;
      emit({ phase: 'error', message: formatAuthError(err) });
    }
  };

  const confirmPasskey = async () => {
    if (disposed || current.phase !== 'approved' || current.busy) return;
    const { code, expiresAt } = current;
    emit({ phase: 'approved', code, expiresAt, busy: true, error: null });
    try {
      await deps.register();
      if (disposed) return;
      deps.onSuccess();
    } catch (err) {
      if (disposed) return;
      if (err instanceof AuthClientError && err.code === 'setup_not_approved') {
        emit({ phase: 'expired' });
        return;
      }
      emit({ phase: 'approved', code, expiresAt, busy: false, error: formatAuthError(err) });
    }
  };

  const dispose = () => {
    disposed = true;
    generation += 1;
    clearTimer();
  };

  return { start, confirmPasskey, dispose };
}

export function createBrowserSetupFlow(
  onState: (state: SetupFlowState) => void,
  onSuccess: () => void,
  linkToken: string | null = null,
): SetupFlowController {
  return createSetupFlow({
    ...(linkToken ? { redeemLink: () => redeemSetupLink(linkToken) } : {}),
    requestCode: requestSetupCode,
    pollStatus: pollSetupStatus,
    register: registerPasskey,
    onState,
    onSuccess,
  });
}
