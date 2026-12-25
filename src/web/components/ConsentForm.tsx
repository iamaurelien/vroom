import { useState } from 'preact/hooks';
import type { ConsentRequest, Operator } from '../../shared/tesla-setup.ts';
import { useT } from '../lib/i18n.tsx';

const TESLA_PRIVACY_URL = 'https://www.tesla.com/legal/privacy';

/** Hosted version: one box per category of data, none ticked in advance. */
export function ConsentForm({
  operator,
  busy,
  onAgree,
}: {
  operator: Operator;
  busy: boolean;
  onAgree: (request: ConsentRequest) => void;
}) {
  const t = useT();
  const [choice, setChoice] = useState<ConsentRequest>({ vehicle: false, tesla: false, location: false });
  const box = (key: keyof ConsentRequest, title: string, body: string, required: boolean) => (
    <label class="consent-item">
      <input
        type="checkbox"
        required={required}
        checked={choice[key]}
        onChange={(e) => {
          const { checked } = e.target as HTMLInputElement;
          setChoice((prev) => ({ ...prev, [key]: checked }));
        }}
      />
      <span>
        <strong>{title}</strong>
        <span class="field__hint">{body}</span>
      </span>
    </label>
  );
  return (
    <form
      class="auth-form consent"
      onSubmit={(ev) => {
        ev.preventDefault();
        onAgree(choice);
      }}
    >
      <p class="field__hint">{t('consent.by', { name: operator.name, contact: operator.contact })}</p>
      {box('vehicle', t('consent.vehicle'), t('consent.vehicleBody'), true)}
      {box('location', t('consent.location'), t('consent.locationBody'), false)}
      {box('tesla', t('consent.tesla'), t('consent.teslaBody'), true)}
      <p class="field__hint consent-links">
        <a href={operator.privacyUrl} target="_blank" rel="noopener noreferrer">
          {t('consent.policy')}
        </a>
        <a href={TESLA_PRIVACY_URL} target="_blank" rel="noopener noreferrer">
          {t('consent.teslaPolicy')}
        </a>
      </p>
      <button type="submit" class="btn btn--primary btn--full" disabled={busy}>
        {t('consent.agree')}
      </button>
      <p class="field__hint">{t('consent.withdraw')}</p>
    </form>
  );
}
