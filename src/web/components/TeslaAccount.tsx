import { useState } from 'preact/hooks';
import type { TeslaStatus } from '../../shared/tesla-setup.ts';
import { apiTeslaDisconnect } from '../api.ts';
import { useT } from '../lib/i18n.tsx';
import { navigate, ROUTES } from '../router.ts';
import { HapticButton } from './Haptic.tsx';
import { Badge, Card } from './Ui.tsx';

const PROBLEM_KEYS = {
  login: 'tesla.problemLogin',
  key: 'tesla.problemKey',
  renewal: 'tesla.problemRenewal',
} as const;

/** Shown above every screen while the Tesla connection needs the owner. */
export function TeslaProblemBanner({ status }: { status: TeslaStatus | null }) {
  const t = useT();
  if (!status?.enabled || !status.problem) return null;
  return (
    <button type="button" class="offline-banner tesla-banner" onClick={() => navigate(ROUTES.connect)}>
      {t(PROBLEM_KEYS[status.problem])} <u>{t('tesla.fix')}</u>
    </button>
  );
}

/** Settings card. Hidden when this install does not manage the Tesla connection itself. */
export function TeslaAccountCard({ status, onChange }: { status: TeslaStatus | null; onChange: () => Promise<void> }) {
  const t = useT();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!status?.enabled) return null;
  const connected = status.step === 'done' && !status.problem;

  const disconnect = async () => {
    setBusy(true);
    setError(null);
    try {
      await apiTeslaDisconnect();
      await onChange();
      setConfirming(false);
    } catch {
      setError(t('common.serverUnreachable'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card
      title={t('tesla.account')}
      right={
        <Badge tone={connected ? 'ok' : 'warn'}>{connected ? t('tesla.connected') : t('tesla.notConnected')}</Badge>
      }
    >
      <div class="stack">
        {connected ? (
          <>
            <p class="field__hint">{confirming ? t('tesla.disconnectConfirm') : t('tesla.renews')}</p>
            <div class="settings-btn-row">
              <HapticButton
                class={confirming ? 'btn btn--danger' : 'btn'}
                disabled={busy}
                onClick={() => (confirming ? void disconnect() : setConfirming(true))}
              >
                {t('tesla.disconnect')}
              </HapticButton>
              {confirming && (
                <HapticButton class="btn btn--ghost" onClick={() => setConfirming(false)}>
                  {t('places.cancel')}
                </HapticButton>
              )}
            </div>
          </>
        ) : (
          <HapticButton class="btn btn--primary" onClick={() => navigate(ROUTES.connect)}>
            {t('tesla.connect')}
          </HapticButton>
        )}
        {error && (
          <p class="auth-error" role="alert">
            {error}
          </p>
        )}
      </div>
    </Card>
  );
}
