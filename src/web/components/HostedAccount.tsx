import { useState } from 'preact/hooks';
import { ACCOUNT_ROUTES } from '../../shared/account.ts';
import type { TeslaStatus } from '../../shared/tesla-setup.ts';
import { apiDeleteAccount, apiTeslaConsent } from '../api.ts';
import { formatDate } from '../lib/format.ts';
import { useT } from '../lib/i18n.tsx';
import { navigate, ROUTES } from '../router.ts';
import { HapticButton } from './Haptic.tsx';
import { Card } from './Ui.tsx';

/** Always in sight while the hosted version records where the car is. */
export function LocationIndicator({ status }: { status: TeslaStatus | null }) {
  const t = useT();
  if (!status?.enabled || status.step !== 'done' || !status.consent?.location) return null;
  return (
    <button type="button" class="location-indicator" onClick={() => navigate(ROUTES.settings)}>
      {t('consent.indicator')}
    </button>
  );
}

/** Hosted version only: what the owner agreed to, their data to take away, or everything to erase. */
export function HostedAccountCard({ status, onChange }: { status: TeslaStatus | null; onChange: () => Promise<void> }) {
  const t = useT();
  const [step, setStep] = useState<'idle' | 'confirm' | 'busy' | 'done'>('idle');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!status?.enabled || !status.hosted) return null;

  const erase = async () => {
    setStep('busy');
    setError(null);
    try {
      await apiDeleteAccount();
      setStep('done');
    } catch {
      setError(t('common.serverUnreachable'));
      setStep('confirm');
    }
  };

  const { consent } = status;
  const setLocation = async (location: boolean) => {
    setSaving(true);
    setError(null);
    try {
      await apiTeslaConsent({ vehicle: true, tesla: true, location });
      if (location) navigate(ROUTES.connect);
    } catch {
      setError(t('common.serverUnreachable'));
    } finally {
      // The choice is recorded even when the car could not be told yet.
      await onChange().catch(() => {});
      setSaving(false);
    }
  };

  if (step === 'done') {
    return (
      <Card title={t('account.title')}>
        <output class="field__hint">{t('account.deleted')}</output>
      </Card>
    );
  }

  const confirming = step !== 'idle';
  return (
    <Card title={t('account.title')}>
      <div class="stack">
        {consent && (
          <dl class="connect-facts">
            <dt>{t('consent.vehicle')}</dt>
            <dd>{t('consent.allowed', { date: formatDate(new Date(consent.at).toISOString()) })}</dd>
            <dt>{t('consent.location')}</dt>
            <dd>
              {consent.location
                ? t('consent.allowed', { date: formatDate(new Date(consent.at).toISOString()) })
                : t('consent.refused')}
            </dd>
          </dl>
        )}
        {confirming && <p class="field__hint">{t('account.deleteConfirm')}</p>}
        <div class="settings-btn-row">
          {consent && (
            <HapticButton class="btn" disabled={saving} onClick={() => void setLocation(!consent.location)}>
              {consent.location ? t('consent.stop') : t('consent.allow')}
            </HapticButton>
          )}
          <a class="btn" href={ACCOUNT_ROUTES.export} download>
            {t('account.export')}
          </a>
          <HapticButton
            class={confirming ? 'btn btn--danger' : 'btn'}
            disabled={step === 'busy'}
            onClick={() => (confirming ? void erase() : setStep('confirm'))}
          >
            {t('account.delete')}
          </HapticButton>
          {confirming && (
            <HapticButton class="btn btn--ghost" disabled={step === 'busy'} onClick={() => setStep('idle')}>
              {t('places.cancel')}
            </HapticButton>
          )}
        </div>
        {error && (
          <p class="auth-error" role="alert">
            {error}
          </p>
        )}
      </div>
    </Card>
  );
}
