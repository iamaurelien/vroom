import type { ComponentChildren } from 'preact';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import type { MessageKey } from '../../shared/i18n/runtime.ts';
import {
  TESLA_CALLBACK_PATH,
  type TeslaErrorCode,
  type TeslaStatus,
  type TeslaVehicle,
} from '../../shared/tesla-setup.ts';
import {
  ApiError,
  apiTeslaActivate,
  apiTeslaCallback,
  apiTeslaConsent,
  apiTeslaLogin,
  apiTeslaSaveApp,
  apiTeslaStatus,
  apiTeslaVehicles,
} from '../api.ts';
import { AppMark } from '../components/AppMark.tsx';
import { ConsentForm } from '../components/ConsentForm.tsx';
import { useT } from '../lib/i18n.tsx';
import { navigate, ROUTES } from '../router.ts';

type Enabled = Extract<TeslaStatus, { enabled: true }>;

const ERROR_KEYS: Partial<Record<TeslaErrorCode, MessageKey>> = {
  bad_credentials: 'tesla.errCredentials',
  register_failed: 'tesla.errRegister',
  bad_state: 'tesla.errSession',
  login_required: 'tesla.errSession',
  missing_key: 'tesla.errKey',
  unsupported_vehicle: 'tesla.errVehicle',
  max_configs: 'tesla.errConfigs',
};

const STEP_NUMBER = { consent: 1, app: 1, login: 2, vehicle: 3 } as const;

function CopyRow({ label, value }: { label: string; value: string }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      input.current?.select();
    }
  };
  return (
    <div class="connect-row">
      <label class="field">
        <span class="field__label">{label}</span>
        <input ref={input} readOnly value={value} />
      </label>
      <button type="button" class="btn" onClick={() => void copy()} aria-label={`${t('share.copy')} ${label}`}>
        {copied ? t('share.copied') : t('share.copy')}
      </button>
    </div>
  );
}

/** Guided connection to the owner's Tesla: app credentials, sign-in, key. One step on screen at a time. */
export function ConnectView() {
  const t = useT();
  const [status, setStatus] = useState<Enabled | null>(null);
  const [vehicles, setVehicles] = useState<TeslaVehicle[] | null>(null);
  const [vin, setVin] = useState('');
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const run = useCallback(
    async (action: () => Promise<void>) => {
      setBusy(true);
      setError(null);
      try {
        await action();
      } catch (err) {
        if (err instanceof ApiError) {
          const key = ERROR_KEYS[err.code as TeslaErrorCode] ?? 'tesla.errGeneric';
          setError(t(key, { reason: err.reason ?? String(err.status) }));
        } else {
          setError(t('common.serverUnreachable'));
        }
      } finally {
        setBusy(false);
      }
    },
    [t],
  );

  const show = useCallback((next: TeslaStatus) => {
    if (next.enabled) setStatus(next);
    else navigate(ROUTES.car, true);
  }, []);

  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void run(async () => {
      const params = new URLSearchParams(location.search);
      const code = params.get('code');
      const state = params.get('state');
      if (location.pathname === TESLA_CALLBACK_PATH) {
        // The code is single use: drop it from the address bar before anything else.
        history.replaceState(null, '', ROUTES.connect);
        show(await apiTeslaStatus());
        if (code && state) show(await apiTeslaCallback({ code, state }));
        return;
      }
      show(await apiTeslaStatus());
    });
  }, [run, show]);

  const step = status?.step;
  useEffect(() => {
    if (step !== 'vehicle') return;
    void run(async () => {
      const list = await apiTeslaVehicles();
      setVehicles(list);
      setVin((prev) => prev || (list[0]?.vin ?? ''));
    });
  }, [step, run]);

  const saveApp = (ev: Event) => {
    ev.preventDefault();
    void run(async () => {
      show(await apiTeslaSaveApp({ clientId: clientId.trim(), clientSecret: clientSecret.trim() }));
      setClientSecret('');
    });
  };
  const login = () => run(async () => location.assign(await apiTeslaLogin()));
  const activate = () =>
    run(async () => {
      const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      show(await apiTeslaActivate({ vin, ...(timeZone ? { timeZone } : {}) }));
    });

  const feedback = error && (
    <p class="auth-error" role="alert">
      {error}
    </p>
  );
  const frame = (title: string, body: string | null, children: ComponentChildren) => (
    <div class="view view--center auth-screen connect">
      <div class="auth-mark" aria-hidden="true">
        <AppMark size={48} />
      </div>
      {step && step !== 'done' && <p class="connect-step">{t('tesla.step', { n: STEP_NUMBER[step] })}</p>}
      <h1 class="auth-title">{title}</h1>
      {body && <p class="auth-subtitle">{body}</p>}
      {children}
      {feedback}
      {step !== 'done' && (
        <button type="button" class="btn btn--ghost" onClick={() => navigate(ROUTES.car, true)}>
          {t('tesla.later')}
        </button>
      )}
    </div>
  );

  if (!status) {
    return (
      <div class="view view--center">
        {error ? feedback : <output class="boot-spinner" aria-label={t('common.loading')} />}
      </div>
    );
  }

  if (status.step === 'consent' && status.operator) {
    return frame(
      t('consent.title'),
      null,
      <ConsentForm
        operator={status.operator}
        busy={busy}
        onAgree={(request) => void run(async () => show(await apiTeslaConsent(request)))}
      />,
    );
  }

  if (status.step === 'app') {
    return frame(
      t('tesla.appTitle'),
      t('tesla.appBody'),
      <>
        <a
          class="btn btn--full connect-link"
          href="https://developer.tesla.com/dashboard"
          target="_blank"
          rel="noopener noreferrer"
        >
          {t('tesla.openTesla')}
        </a>
        <div class="connect-values">
          <CopyRow label={t('tesla.appName')} value={status.appName} />
          <CopyRow label={t('tesla.origin')} value={status.origin} />
          <CopyRow label={t('tesla.redirect')} value={status.redirectUri} />
          <dl class="connect-facts">
            <dt>{t('tesla.grantType')}</dt>
            <dd>Authorization Code and Machine-to-Machine</dd>
            <dt>{t('tesla.permissions')}</dt>
            <dd>Vehicle Information, Vehicle Location</dd>
          </dl>
          <p class="field__hint">{t('tesla.billing')}</p>
        </div>
        <form class="auth-form" onSubmit={saveApp}>
          <label class="field">
            <span class="field__label">Client ID</span>
            <input
              required
              autocomplete="off"
              autocapitalize="none"
              spellcheck={false}
              value={clientId}
              onInput={(e) => setClientId((e.target as HTMLInputElement).value)}
            />
          </label>
          <label class="field">
            <span class="field__label">Client Secret</span>
            <input
              required
              type="password"
              autocomplete="off"
              value={clientSecret}
              onInput={(e) => setClientSecret((e.target as HTMLInputElement).value)}
            />
          </label>
          <button type="submit" class="btn btn--primary btn--full" disabled={busy}>
            {busy ? t('tesla.checking') : t('tesla.continue')}
          </button>
        </form>
      </>,
    );
  }

  if (status.step === 'login') {
    return frame(
      t('tesla.loginTitle'),
      t('tesla.loginBody'),
      <button type="button" class="btn btn--primary btn--full" disabled={busy} onClick={() => void login()}>
        {busy ? t('tesla.checking') : t('tesla.loginButton')}
      </button>,
    );
  }

  if (status.step === 'vehicle') {
    return frame(
      t('tesla.carTitle'),
      t('tesla.carBody'),
      <>
        {vehicles?.length === 0 && (
          <p class="auth-error" role="alert">
            {t('tesla.errNoCar')}
          </p>
        )}
        {vehicles && vehicles.length > 1 && (
          <label class="field connect-field">
            <span class="field__label">{t('tesla.pickCar')}</span>
            <select class="field__select" value={vin} onChange={(e) => setVin((e.target as HTMLSelectElement).value)}>
              {vehicles.map((v) => (
                <option key={v.vin} value={v.vin}>
                  {v.name ? `${v.name} (${v.vin.slice(-6)})` : v.vin}
                </option>
              ))}
            </select>
          </label>
        )}
        <a class="connect-pair" href={status.pairUrl} target="_blank" rel="noopener noreferrer">
          {status.pairUrl.replace('https://', '')}
        </a>
        <a class="btn btn--full connect-link" href={status.pairUrl} target="_blank" rel="noopener noreferrer">
          {t('tesla.addKey')}
        </a>
        <button
          type="button"
          class="btn btn--primary btn--full"
          disabled={busy || !vin}
          onClick={() => void activate()}
        >
          {busy ? t('tesla.checking') : t('tesla.start')}
        </button>
      </>,
    );
  }

  return frame(
    t('tesla.doneTitle'),
    t('tesla.doneBody'),
    <>
      <button type="button" class="btn btn--primary btn--full" onClick={() => navigate(ROUTES.car, true)}>
        {t('tesla.openVroom')}
      </button>
      {!status.hosted && <p class="field__hint connect-hint">{t('tesla.doneHint')}</p>}
    </>,
  );
}
