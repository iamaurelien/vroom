import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import type { MessageKey } from '../../shared/i18n/runtime.ts';
import type { CreateShareRequest, ShareMeta, SharePrecision } from '../../shared/share-api.ts';
import { ApiError, apiCreateShare, apiListShares, apiRevokeShare } from '../api.ts';
import { useT } from '../lib/i18n.tsx';
import { Badge, Card, RelativeTime } from './Ui.tsx';

const EXPIRY_OPTIONS: { value: string; key: MessageKey }[] = [
  { value: '60', key: 'share.oneHour' },
  { value: '1440', key: 'share.oneDay' },
  { value: '10080', key: 'share.sevenDays' },
  { value: 'trip_end', key: 'share.untilTripEnd' },
];

const PRECISION_OPTIONS: { value: SharePrecision; key: MessageKey }[] = [
  { value: 'exact', key: 'share.precisionExact' },
  { value: 'approx', key: 'share.precisionApprox' },
  { value: 'city', key: 'share.precisionCity' },
];

function errorMessage(err: unknown, t: ReturnType<typeof useT>): string {
  if (err instanceof ApiError) {
    if (err.reason === 'no_trip_in_progress') return t('share.noTrip');
    if (err.reason === 'upstream_unavailable') return t('common.serverUnreachable');
    return t('share.createFailed');
  }
  return t('share.createFailed');
}

/**
 * "Share this trip" card on the Live screen. Creates public live-tracking links
 * for the trip in progress: chosen lifetime (or until the trip ends), chosen
 * location precision, revoke anytime. The token is shown once at creation.
 */
export function ShareTripCard({ destinationName }: { destinationName: string | null }) {
  const t = useT();
  const [expiry, setExpiry] = useState(EXPIRY_OPTIONS[0]?.value ?? '60');
  const [precision, setPrecision] = useState<SharePrecision>('approx');
  const [shares, setShares] = useState<ShareMeta[]>([]);
  const [createdUrl, setCreatedUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const linkInput = useRef<HTMLInputElement>(null);

  const reload = useCallback(async () => {
    try {
      setShares(await apiListShares());
    } catch {
      // Listing is best-effort; creation errors are surfaced separately.
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  const create = async () => {
    setBusy(true);
    setError(null);
    setCopied(false);
    try {
      const input: CreateShareRequest = {
        label: destinationName,
        precision,
        ...(expiry === 'trip_end' ? { untilTripEnd: true } : { expiresInMinutes: Number(expiry) }),
      };
      const res = await apiCreateShare(input);
      setCreatedUrl(res.url);
      await reload();
    } catch (err) {
      setCreatedUrl(null);
      setError(errorMessage(err, t));
    } finally {
      setBusy(false);
    }
  };

  const copy = async () => {
    if (!createdUrl) return;
    try {
      await navigator.clipboard.writeText(createdUrl);
      setCopied(true);
    } catch {
      linkInput.current?.select();
    }
  };

  const revoke = async (id: string) => {
    setError(null);
    try {
      await apiRevokeShare(id);
      setCreatedUrl((u) => (u?.includes(`/share/${id}`) ? null : u));
      await reload();
    } catch {
      setError(t('share.revokeFailed'));
    }
  };

  return (
    <Card
      title={t('share.title')}
      right={shares.length > 0 ? <Badge tone="info">{t('share.active', { count: shares.length })}</Badge> : null}
    >
      <div class="share-form">
        <label class="field">
          <span class="field__label">{t('share.linkEnds')}</span>
          <select
            class="field__select"
            value={expiry}
            onChange={(e) => setExpiry((e.target as HTMLSelectElement).value)}
          >
            {EXPIRY_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {t(o.key)}
              </option>
            ))}
          </select>
        </label>
        <label class="field">
          <span class="field__label">{t('share.precision')}</span>
          <select
            class="field__select"
            value={precision}
            onChange={(e) => setPrecision((e.target as HTMLSelectElement).value as SharePrecision)}
          >
            {PRECISION_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {t(o.key)}
              </option>
            ))}
          </select>
        </label>
        <button type="button" class="btn btn--primary" disabled={busy} onClick={() => void create()}>
          {busy ? t('share.creating') : t('share.create')}
        </button>
      </div>

      {error && (
        <p class="auth-error" role="alert">
          {error}
        </p>
      )}

      {createdUrl && (
        <div class="share-created">
          <input ref={linkInput} class="share-link" readOnly value={createdUrl} aria-label={t('share.linkLabel')} />
          <button type="button" class="btn" onClick={() => void copy()}>
            {copied ? t('share.copied') : t('share.copy')}
          </button>
        </div>
      )}

      {shares.length === 0 ? (
        <p class="share-hint">{t('share.hint')}</p>
      ) : (
        <ul class="share-list">
          {shares.map((s) => (
            <li key={s.id} class="share-row">
              <div class="share-row__meta">
                <span class="share-row__label">{s.label ?? t('share.liveTrip')}</span>
                <span class="share-row__sub">
                  {s.untilTripEnd ? `${t('share.endsWithTrip')} · ` : ''}
                  <RelativeTime iso={new Date(s.expiresAt).toISOString()} prefix={t('share.expires')} />
                </span>
              </div>
              <button type="button" class="btn btn--danger" onClick={() => void revoke(s.id)}>
                {t('share.revoke')}
              </button>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
