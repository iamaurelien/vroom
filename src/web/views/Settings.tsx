import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { AuthStatus } from '../../shared/auth-api.ts';
import { type LanguagePref, LOCALE_NATIVE_NAME, LOCALES } from '../../shared/i18n/locales.ts';
import { type MessageKey, t as translate } from '../../shared/i18n/runtime.ts';
import {
  DEFAULT_NOTIFICATION_PREFS,
  type NotificationPrefs,
  type NotificationType,
  type PushStatusResponse,
  TIME_HHMM_PATTERN,
} from '../../shared/notifications.ts';
import { findHomePlace, MAX_PLACES, type Place, placeDisplayName } from '../../shared/places.ts';
import { CURRENCY_PATTERN, DEFAULT_TIRE_LOW_PRESSURE_BAR, type SettingsPatch } from '../../shared/settings.ts';
import { parseLatest } from '../../shared/signals.ts';
import type { TeslaStatus } from '../../shared/tesla-setup.ts';
import { ApiError, apiGet, apiGetPushStatus, apiSendTestPush } from '../api.ts';
import { formatAuthError, logout, registerPasskey } from '../auth.ts';
import { HapticButton } from '../components/Haptic.tsx';
import { HostedAccountCard } from '../components/HostedAccount.tsx';
import { type PlaceFormMode, PlaceFormSheet } from '../components/PlaceFormSheet.tsx';
import { PlaceIcon } from '../components/PlaceIcon.tsx';
import { TeslaAccountCard } from '../components/TeslaAccount.tsx';
import { Badge, type BadgeTone, Card, ChevronRight } from '../components/Ui.tsx';
import { getTimeZone } from '../lib/format.ts';
import { NATIVE_SWITCH_PROPS, setHapticsEnabled, triggerHaptic } from '../lib/haptics.ts';
import { useI18n } from '../lib/i18n.tsx';
import {
  detectPushSupport,
  getCurrentPushSubscription,
  getNotificationPermission,
  type PushSupportState,
  subscribeThisDevice,
  unsubscribeThisDevice,
} from '../lib/push.ts';
import { useSettings } from '../lib/settings-context.tsx';
import { navigate, ROUTES } from '../router.ts';

const COMMON_CURRENCIES = ['EUR', 'USD', 'GBP', 'CHF', 'SEK', 'NOK', 'DKK', 'CAD', 'AUD'] as const;

const NOTIFICATION_TYPE_META: readonly { key: NotificationType; titleKey: MessageKey; descKey: MessageKey }[] = [
  { key: 'car_unlocked', titleKey: 'settings.typeCarUnlocked', descKey: 'settings.typeCarUnlockedDesc' },
  { key: 'not_plugged_in', titleKey: 'settings.typeNotPlugged', descKey: 'settings.typeNotPluggedDesc' },
  { key: 'charge_finished', titleKey: 'settings.typeChargeFinished', descKey: 'settings.typeChargeFinishedDesc' },
  { key: 'tire_low', titleKey: 'settings.typeTireLow', descKey: 'settings.typeTireLowDesc' },
  { key: 'windows_rain', titleKey: 'settings.typeWindowsRain', descKey: 'settings.typeWindowsRainDesc' },
  { key: 'low_battery', titleKey: 'settings.typeLowBattery', descKey: 'settings.typeLowBatteryDesc' },
  { key: 'sentry', titleKey: 'settings.typeSentry', descKey: 'settings.typeSentryDesc' },
  { key: 'vehicle_alert', titleKey: 'settings.typeVehicleAlert', descKey: 'settings.typeVehicleAlertDesc' },
];

function numToInput(n: number | null): string {
  return n === null ? '' : String(n);
}

function parseOptionalPrice(
  raw: string,
  label: string,
): { ok: true; value: number | null } | { ok: false; error: string } {
  const trimmed = raw.trim().replace(',', '.');
  if (!trimmed) return { ok: true, value: null };
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n < 0 || n > 10) {
    return { ok: false, error: `${label} must be between 0 and 10.` };
  }
  return { ok: true, value: Math.round(n * 10000) / 10000 };
}

function pushStatusBadge(
  pushStatus: PushStatusResponse | null,
  support: PushSupportState,
  permission: NotificationPermission | 'unsupported',
  thisDeviceSubscribed: boolean,
): { label: string; tone: BadgeTone } {
  if (pushStatus && !pushStatus.configured) return { label: translate('settings.pushUnsupported'), tone: 'neutral' };
  if (support === 'ios_not_installed') return { label: translate('settings.pushInstall'), tone: 'warn' };
  if (support === 'unsupported') return { label: translate('settings.pushUnsupported'), tone: 'neutral' };
  if (permission === 'denied') return { label: translate('settings.pushBlocked'), tone: 'danger' };
  if (thisDeviceSubscribed) return { label: translate('settings.pushSubscribed'), tone: 'ok' };
  return { label: translate('settings.pushOffDevice'), tone: 'neutral' };
}

export function SettingsView({
  authStatus,
  tesla,
  onTeslaChange,
  onLogout,
}: {
  authStatus: AuthStatus;
  tesla: TeslaStatus | null;
  onTeslaChange: () => Promise<void>;
  onLogout: () => void;
}) {
  const { t, setPref } = useI18n();
  const { settings, places, loaded, saveSettings } = useSettings();
  const notificationsRef = useRef<HTMLDivElement | null>(null);
  const placesRef = useRef<HTMLDivElement | null>(null);

  const [currency, setCurrency] = useState(settings.currency);
  const [homePrice, setHomePrice] = useState(numToInput(settings.homePricePerKwh));
  const [sucPrice, setSucPrice] = useState(numToInput(settings.superchargerPricePerKwh));
  const [otherPrice, setOtherPrice] = useState(numToInput(settings.otherPricePerKwh));
  const [tireThreshold, setTireThreshold] = useState(String(settings.tireLowPressureBar));
  const [haptics, setHaptics] = useState(settings.haptics);

  // Place manager state
  const [placeSheet, setPlaceSheet] = useState<{
    open: boolean;
    mode: PlaceFormMode;
    place: Place | null;
    coords: { lat: number; lon: number } | null;
  }>({ open: false, mode: 'create', place: null, coords: null });
  const [placeFeedback, setPlaceFeedback] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);
  const [locatingHome, setLocatingHome] = useState(false);

  // Notification preference inputs
  const [notifTypes, setNotifTypes] = useState<Record<NotificationType, boolean>>({
    ...DEFAULT_NOTIFICATION_PREFS.types,
    ...settings.notifications.types,
  });
  const [unlockedMin, setUnlockedMin] = useState(String(settings.notifications.unlockedAfterMinutes));
  const [eveningTime, setEveningTime] = useState(settings.notifications.notPluggedInTime);
  const [eveningBelowSoc, setEveningBelowSoc] = useState(numToInput(settings.notifications.notPluggedInBelowSoc));
  const [lowBatteryPct, setLowBatteryPct] = useState(String(settings.notifications.lowBatteryPercent));
  const [rainProbPct, setRainProbPct] = useState(String(settings.notifications.rainProbabilityPercent));
  const [quietEnabled, setQuietEnabled] = useState(settings.notifications.quietHoursEnabled);
  const [quietStart, setQuietStart] = useState(settings.notifications.quietHoursStart);
  const [quietEnd, setQuietEnd] = useState(settings.notifications.quietHoursEnd);
  const [bypassPanic, setBypassPanic] = useState(settings.notifications.bypassQuietSentryPanic);
  const [bypassUnlocked, setBypassUnlocked] = useState(settings.notifications.bypassQuietCarUnlocked);

  // Web Push device state
  const [pushStatus, setPushStatus] = useState<PushStatusResponse | null>(null);
  const [deviceEndpoint, setDeviceEndpoint] = useState<string | null>(null);
  const [pushSupport] = useState<PushSupportState>(() => detectPushSupport());
  const [permission, setPermission] = useState<NotificationPermission | 'unsupported'>(() =>
    getNotificationPermission(),
  );
  const [pushBusy, setPushBusy] = useState(false);
  const [testBusy, setTestBusy] = useState(false);
  const [pushMessage, setPushMessage] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);

  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);

  const [addingKey, setAddingKey] = useState(false);
  const [keyMessage, setKeyMessage] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);
  const [loggingOut, setLoggingOut] = useState(false);

  const refreshPushState = useCallback(async (signal?: AbortSignal) => {
    try {
      const [status, currentSub] = await Promise.all([
        apiGetPushStatus(signal),
        getCurrentPushSubscription().catch(() => null),
      ]);
      if (signal?.aborted) return;
      setPushStatus(status);
      setDeviceEndpoint(currentSub?.endpoint ?? null);
      setPermission(getNotificationPermission());
    } catch {
      // Non-fatal: keep UI interactive even if push status fails temporarily.
    }
  }, []);

  useEffect(() => {
    const ctrl = new AbortController();
    void refreshPushState(ctrl.signal);
    return () => ctrl.abort();
  }, [refreshPushState]);

  useEffect(() => {
    if (typeof location === 'undefined') return;
    const section = new URLSearchParams(location.search).get('section');
    if ((location.hash === '#notifications' || section === 'notifications') && notificationsRef.current) {
      notificationsRef.current.scrollIntoView({ behavior: 'auto', block: 'start' });
    } else if ((location.hash === '#places' || section === 'places') && placesRef.current) {
      placesRef.current.scrollIntoView({ behavior: 'auto', block: 'start' });
    }
  }, []);

  // Hydrate inputs once settings load from the server.
  useEffect(() => {
    if (!loaded) return;
    setCurrency(settings.currency);
    setHomePrice(numToInput(settings.homePricePerKwh));
    setSucPrice(numToInput(settings.superchargerPricePerKwh));
    setOtherPrice(numToInput(settings.otherPricePerKwh));
    setTireThreshold(String(settings.tireLowPressureBar));
    setHaptics(settings.haptics);

    const n = settings.notifications;
    setNotifTypes({ ...DEFAULT_NOTIFICATION_PREFS.types, ...n.types });
    setUnlockedMin(String(n.unlockedAfterMinutes));
    setEveningTime(n.notPluggedInTime);
    setEveningBelowSoc(numToInput(n.notPluggedInBelowSoc));
    setLowBatteryPct(String(n.lowBatteryPercent));
    setRainProbPct(String(n.rainProbabilityPercent));
    setQuietEnabled(n.quietHoursEnabled);
    setQuietStart(n.quietHoursStart);
    setQuietEnd(n.quietHoursEnd);
    setBypassPanic(n.bypassQuietSentryPanic);
    setBypassUnlocked(n.bypassQuietCarUnlocked);
  }, [loaded, settings]);

  const thisDeviceSubscribed = Boolean(
    deviceEndpoint && pushStatus?.subscriptions.some((s) => s.endpoint === deviceEndpoint),
  );
  const totalSubscriptions = pushStatus?.subscriptions.length ?? 0;
  const badge = pushStatusBadge(pushStatus, pushSupport, permission, thisDeviceSubscribed);

  const handleTogglePushDevice = async () => {
    if (!pushStatus?.configured || !pushStatus.publicKey) return;
    setPushBusy(true);
    setPushMessage(null);
    try {
      if (thisDeviceSubscribed) {
        await unsubscribeThisDevice();
        setPushMessage({ tone: 'ok', text: t('settings.pushDisabled') });
      } else {
        await subscribeThisDevice(pushStatus.publicKey);
        setPushMessage({ tone: 'ok', text: t('settings.pushEnabled') });
      }
      await refreshPushState();
    } catch (err) {
      const msg =
        err instanceof ApiError && err.reason
          ? err.reason
          : err instanceof Error
            ? err.message
            : t('settings.pushUpdateFailed');
      setPushMessage({ tone: 'err', text: msg });
      setPermission(getNotificationPermission());
    } finally {
      setPushBusy(false);
    }
  };

  const handleSendTest = async () => {
    setTestBusy(true);
    setPushMessage(null);
    try {
      const res = await apiSendTestPush(thisDeviceSubscribed && deviceEndpoint ? deviceEndpoint : undefined);
      if (res.sent > 0) {
        setPushMessage({
          tone: 'ok',
          text: `Test notification sent (${res.sent} device${res.sent === 1 ? '' : 's'}).`,
        });
      } else {
        setPushMessage({ tone: 'err', text: t('settings.pushTestRejected') });
      }
      if (res.removed > 0) await refreshPushState();
    } catch (err) {
      const msg =
        err instanceof ApiError && err.status === 429
          ? t('settings.pushTestRate')
          : err instanceof ApiError && err.reason
            ? err.reason
            : t('settings.pushTestFailed');
      setPushMessage({ tone: 'err', text: msg });
    } finally {
      setTestBusy(false);
    }
  };

  const homePlace = useMemo(() => findHomePlace(places), [places]);

  const handleUseCarForHome = async () => {
    setLocatingHome(true);
    setPlaceFeedback(null);
    try {
      const latest = await apiGet('latest');
      const parsed = parseLatest(latest.vin, latest.latest);
      if (!parsed.location) {
        setPlaceFeedback({ tone: 'err', text: t('settings.carLocationMissing') });
        return;
      }
      setPlaceSheet({
        open: true,
        mode: homePlace ? 'edit' : 'set-home',
        place: homePlace
          ? {
              ...homePlace,
              lat: parsed.location.value.lat,
              lon: parsed.location.value.lon,
            }
          : null,
        coords: { lat: parsed.location.value.lat, lon: parsed.location.value.lon },
      });
    } catch {
      setPlaceFeedback({ tone: 'err', text: t('settings.carLocationFailed') });
    } finally {
      setLocatingHome(false);
    }
  };

  const handleHapticsToggle = async (next: boolean) => {
    setHaptics(next);
    setHapticsEnabled(next);
    if (next) triggerHaptic(10);
    try {
      await saveSettings({ haptics: next });
    } catch {
      setHaptics(!next);
      setHapticsEnabled(!next);
      setFeedback({ tone: 'err', text: t('settings.hapticsFailed') });
    }
  };

  const handleLanguageChange = async (next: LanguagePref) => {
    setPref(next);
    try {
      await saveSettings({ language: next });
      if (thisDeviceSubscribed && pushStatus?.publicKey) {
        await subscribeThisDevice(pushStatus.publicKey);
      }
    } catch {
      setFeedback({ tone: 'err', text: t('settings.languageFailed') });
    }
  };

  const handleSave = async () => {
    setFeedback(null);
    const cur = currency.trim().toUpperCase();
    if (!CURRENCY_PATTERN.test(cur)) {
      setFeedback({ tone: 'err', text: t('settings.currencyInvalid') });
      return;
    }

    const hp = parseOptionalPrice(homePrice, 'Home price');
    if (!hp.ok) return setFeedback({ tone: 'err', text: hp.error });
    const sp = parseOptionalPrice(sucPrice, 'Supercharger price');
    if (!sp.ok) return setFeedback({ tone: 'err', text: sp.error });
    const op = parseOptionalPrice(otherPrice, 'Other AC/DC price');
    if (!op.ok) return setFeedback({ tone: 'err', text: op.error });

    const tireNum = Number((tireThreshold.trim() || String(DEFAULT_TIRE_LOW_PRESSURE_BAR)).replace(',', '.'));
    if (!Number.isFinite(tireNum) || tireNum < 1.0 || tireNum > 5.0) {
      setFeedback({ tone: 'err', text: t('settings.tireRange') });
      return;
    }

    // Validate notification thresholds & times
    const unlockedNum = Math.round(Number(unlockedMin.trim() || DEFAULT_NOTIFICATION_PREFS.unlockedAfterMinutes));
    if (!Number.isInteger(unlockedNum) || unlockedNum < 1 || unlockedNum > 180) {
      setFeedback({ tone: 'err', text: t('settings.unlockedRange') });
      return;
    }
    if (!TIME_HHMM_PATTERN.test(eveningTime)) {
      setFeedback({ tone: 'err', text: t('settings.eveningTimeInvalid') });
      return;
    }
    let eveningSocVal: number | null = null;
    if (eveningBelowSoc.trim() !== '') {
      const parsed = Math.round(Number(eveningBelowSoc.trim()));
      if (!Number.isInteger(parsed) || parsed < 5 || parsed > 100) {
        setFeedback({ tone: 'err', text: t('settings.eveningSocRange') });
        return;
      }
      eveningSocVal = parsed;
    }
    const lowBatNum = Math.round(Number(lowBatteryPct.trim() || DEFAULT_NOTIFICATION_PREFS.lowBatteryPercent));
    if (!Number.isInteger(lowBatNum) || lowBatNum < 5 || lowBatNum > 50) {
      setFeedback({ tone: 'err', text: t('settings.lowBatteryRange') });
      return;
    }
    const rainNum = Math.round(Number(rainProbPct.trim() || DEFAULT_NOTIFICATION_PREFS.rainProbabilityPercent));
    if (!Number.isInteger(rainNum) || rainNum < 10 || rainNum > 100) {
      setFeedback({ tone: 'err', text: t('settings.rainRange') });
      return;
    }
    if (!TIME_HHMM_PATTERN.test(quietStart) || !TIME_HHMM_PATTERN.test(quietEnd)) {
      setFeedback({ tone: 'err', text: t('settings.quietTimeInvalid') });
      return;
    }

    const notificationsPatch: NotificationPrefs = {
      types: { ...notifTypes },
      unlockedAfterMinutes: unlockedNum,
      notPluggedInTime: eveningTime,
      notPluggedInBelowSoc: eveningSocVal,
      lowBatteryPercent: lowBatNum,
      rainProbabilityPercent: rainNum,
      quietHoursEnabled: quietEnabled,
      quietHoursStart: quietStart,
      quietHoursEnd: quietEnd,
      bypassQuietSentryPanic: bypassPanic,
      bypassQuietCarUnlocked: bypassUnlocked,
    };

    const patch: SettingsPatch = {
      currency: cur,
      homePricePerKwh: hp.value,
      superchargerPricePerKwh: sp.value,
      otherPricePerKwh: op.value,
      tireLowPressureBar: Math.round(tireNum * 100) / 100,
      haptics,
      language: settings.language,
      notifications: notificationsPatch,
    };

    setSaving(true);
    try {
      await saveSettings(patch);
      setFeedback({ tone: 'ok', text: t('settings.saved') });
    } catch (err) {
      const msg = err instanceof ApiError && err.reason ? err.reason : t('common.serverUnreachable');
      setFeedback({ tone: 'err', text: msg });
    } finally {
      setSaving(false);
    }
  };

  const handleAddPasskey = async () => {
    setAddingKey(true);
    setKeyMessage(null);
    try {
      await registerPasskey();
      setKeyMessage({ tone: 'ok', text: t('settings.passkeyAdded') });
    } catch (err) {
      setKeyMessage({ tone: 'err', text: formatAuthError(err) });
    } finally {
      setAddingKey(false);
    }
  };

  const handleLogout = async () => {
    setLoggingOut(true);
    try {
      await logout();
      onLogout();
    } finally {
      setLoggingOut(false);
    }
  };

  return (
    <div class="view view--enter">
      <header class="view-header settings-header">
        <HapticButton class="back-btn" onClick={() => navigate(ROUTES.car)} aria-label={t('settings.backToCar')}>
          <svg
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2.4"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <polyline points="15 18 9 12 15 6" />
          </svg>
          <span>{t('settings.backToCar')}</span>
        </HapticButton>
        <h1>{t('settings.title')}</h1>
      </header>

      <form
        class="stack"
        onSubmit={(e) => {
          e.preventDefault();
          void handleSave();
        }}
      >
        <TeslaAccountCard status={tesla} onChange={onTeslaChange} />

        <Card title={t('settings.language')}>
          <div class="stack-sm">
            <p class="field__hint">{t('settings.languageHint')}</p>
            <label class="field">
              <span class="field__label">{t('settings.language')}</span>
              <select
                class="field__select"
                value={settings.language}
                onChange={(e) => void handleLanguageChange((e.target as HTMLSelectElement).value as LanguagePref)}
              >
                <option value="auto">{t('settings.languageAuto')}</option>
                {LOCALES.map((id) => (
                  <option key={id} value={id}>
                    {LOCALE_NATIVE_NAME[id]}
                  </option>
                ))}
              </select>
            </label>
          </div>
        </Card>

        <Card title={t('settings.chargingPrices')}>
          <div class="stack-sm">
            <label class="field">
              <span class="field__label">{t('settings.currency')}</span>
              <select
                class="field__select"
                value={COMMON_CURRENCIES.includes(currency as (typeof COMMON_CURRENCIES)[number]) ? currency : 'EUR'}
                onChange={(e) => setCurrency((e.target as HTMLSelectElement).value)}
              >
                {COMMON_CURRENCIES.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </label>

            <div class="grid-2">
              <label class="field">
                <span class="field__label">{t('settings.homePrice', { currency })}</span>
                <input
                  type="number"
                  inputMode="decimal"
                  step="0.001"
                  min="0"
                  max="10"
                  placeholder="0.16"
                  value={homePrice}
                  onInput={(e) => setHomePrice((e.target as HTMLInputElement).value)}
                />
              </label>

              <label class="field">
                <span class="field__label">{t('settings.superchargerPrice', { currency })}</span>
                <input
                  type="number"
                  inputMode="decimal"
                  step="0.001"
                  min="0"
                  max="10"
                  placeholder={t('charging.setPrice')}
                  value={sucPrice}
                  onInput={(e) => setSucPrice((e.target as HTMLInputElement).value)}
                />
              </label>
            </div>

            <label class="field">
              <span class="field__label">{t('settings.otherPrice', { currency })}</span>
              <input
                type="number"
                inputMode="decimal"
                step="0.001"
                min="0"
                max="10"
                placeholder={t('charging.setPrice')}
                value={otherPrice}
                onInput={(e) => setOtherPrice((e.target as HTMLInputElement).value)}
              />
            </label>
          </div>
        </Card>

        <div id="places" ref={placesRef}>
          <Card
            title={t('places.title')}
            right={
              <HapticButton
                class="chip-btn"
                disabled={places.length >= MAX_PLACES}
                onClick={() => {
                  setPlaceFeedback(null);
                  setPlaceSheet({ open: true, mode: 'create', place: null, coords: null });
                }}
              >
                + {t('places.add')}
              </HapticButton>
            }
          >
            <div class="stack-sm">
              <p class="field__hint">{t('places.help')}</p>

              {!homePlace && (
                <div class="place-home-unset">
                  <div class="place-home-unset__top">
                    <span class="place-row__icon">
                      <PlaceIcon icon="home" size={16} />
                    </span>
                    <div class="place-row__text">
                      <span class="place-row__name">{t('common.home')}</span>
                      <span class="place-row__meta">{t('settings.notSet')}</span>
                    </div>
                  </div>
                  <div class="settings-btn-row">
                    <HapticButton
                      class="btn btn--primary"
                      onClick={() => {
                        setPlaceFeedback(null);
                        setPlaceSheet({ open: true, mode: 'set-home', place: null, coords: null });
                      }}
                    >
                      {t('places.setHome')}
                    </HapticButton>
                    <HapticButton class="btn" disabled={locatingHome} onClick={() => void handleUseCarForHome()}>
                      {locatingHome ? t('settings.locating') : t('settings.useCarLocation')}
                    </HapticButton>
                  </div>
                </div>
              )}

              {places.length > 0 && (
                <div class="place-list">
                  {places.map((p) => {
                    const display = placeDisplayName(p, t('common.home'));
                    return (
                      <HapticButton
                        key={p.id}
                        wrapClassName="place-row-wrap"
                        class="place-row"
                        onClick={() => {
                          setPlaceFeedback(null);
                          setPlaceSheet({ open: true, mode: 'edit', place: p, coords: null });
                        }}
                      >
                        <span class="place-row__left">
                          <span class="place-row__icon">
                            <PlaceIcon icon={p.icon} size={16} />
                          </span>
                          <span class="place-row__text">
                            <span class="place-row__name">
                              <span>{display}</span>
                              {p.kind === 'home' && p.name !== null && <Badge tone="ok">{t('places.homeBadge')}</Badge>}
                            </span>
                            <span class="place-row__meta num">{t('places.radiusValue', { meters: p.radiusM })}</span>
                          </span>
                        </span>
                        <ChevronRight />
                      </HapticButton>
                    );
                  })}
                </div>
              )}

              {places.length >= MAX_PLACES && <p class="field__hint">{t('places.limitReached')}</p>}

              {placeFeedback && (
                <p class={placeFeedback.tone === 'ok' ? 'msg-ok' : 'auth-error'} role="status">
                  {placeFeedback.text}
                </p>
              )}
            </div>
          </Card>
        </div>

        <Card title={t('settings.tires')}>
          <label class="field">
            <span class="field__label">{t('settings.tireThreshold')}</span>
            <input
              type="number"
              inputMode="decimal"
              step="0.05"
              min="1.0"
              max="5.0"
              value={tireThreshold}
              onInput={(e) => setTireThreshold((e.target as HTMLInputElement).value)}
            />
            <span class="field__hint">{t('settings.tireHint')}</span>
          </label>
        </Card>

        {/* Smart Push Notifications */}
        <div id="notifications" ref={notificationsRef}>
          <Card title={t('settings.notifications')} right={<Badge tone={badge.tone}>{badge.label}</Badge>}>
            <div class="stack-sm">
              {pushStatus && !pushStatus.configured && (
                <p class="field__hint">
                  {t('settings.vapidMissing')} <code>cli vapid-generate .env</code> {t('settings.vapidMissing2')}
                </p>
              )}

              {pushSupport === 'ios_not_installed' && <p class="field__hint">{t('settings.iosInstallHelp')}</p>}

              {pushSupport === 'supported' && permission === 'denied' && (
                <p class="field__hint">{t('settings.permissionBlocked')}</p>
              )}

              {pushStatus?.configured && pushSupport === 'supported' && permission !== 'denied' && (
                <div class="settings-btn-row">
                  <HapticButton
                    class={thisDeviceSubscribed ? 'btn' : 'btn btn--primary'}
                    disabled={pushBusy}
                    onClick={() => void handleTogglePushDevice()}
                  >
                    {pushBusy
                      ? t('settings.updating')
                      : thisDeviceSubscribed
                        ? t('settings.disablePush')
                        : t('settings.enablePush')}
                  </HapticButton>
                  {totalSubscriptions > 0 && (
                    <HapticButton class="btn" disabled={testBusy} onClick={() => void handleSendTest()}>
                      {testBusy ? t('settings.testingPush') : t('settings.testPush')}
                    </HapticButton>
                  )}
                </div>
              )}

              {totalSubscriptions > 0 && (
                <p class="field__hint num">
                  {totalSubscriptions === 1
                    ? t('settings.devicesOne')
                    : t('settings.devicesOther', { count: totalSubscriptions })}
                </p>
              )}

              {pushMessage && (
                <p class={pushMessage.tone === 'ok' ? 'msg-ok' : 'auth-error'} role="status">
                  {pushMessage.text}
                </p>
              )}

              <div class="notif-divider">{t('settings.alertTypes')}</div>

              <div class="notif-list">
                {NOTIFICATION_TYPE_META.map((item) => (
                  <label key={item.key} class="toggle-row">
                    <span class="toggle-row__copy">
                      <span class="toggle-row__title">{t(item.titleKey)}</span>
                      <span class="toggle-row__desc">{t(item.descKey)}</span>
                    </span>
                    <input
                      type="checkbox"
                      class="ios-switch"
                      checked={notifTypes[item.key]}
                      {...NATIVE_SWITCH_PROPS}
                      onChange={(e) => {
                        const checked = (e.target as HTMLInputElement).checked;
                        setNotifTypes((prev) => ({ ...prev, [item.key]: checked }));
                      }}
                    />
                  </label>
                ))}
              </div>

              <div class="notif-divider">{t('settings.thresholds')}</div>

              <div class="grid-2">
                <label class="field">
                  <span class="field__label">{t('settings.unlockedDelay')}</span>
                  <input
                    type="number"
                    inputMode="numeric"
                    min="1"
                    max="180"
                    value={unlockedMin}
                    onInput={(e) => setUnlockedMin((e.target as HTMLInputElement).value)}
                  />
                </label>

                <label class="field">
                  <span class="field__label">{t('settings.lowBatteryPct')}</span>
                  <input
                    type="number"
                    inputMode="numeric"
                    min="5"
                    max="50"
                    value={lowBatteryPct}
                    onInput={(e) => setLowBatteryPct((e.target as HTMLInputElement).value)}
                  />
                </label>

                <label class="field">
                  <span class="field__label">{t('settings.unpluggedTime', { tz: getTimeZone() })}</span>
                  <input
                    type="time"
                    value={eveningTime}
                    onInput={(e) => setEveningTime((e.target as HTMLInputElement).value)}
                  />
                </label>

                <label class="field">
                  <span class="field__label">{t('settings.unpluggedBelowSoc')}</span>
                  <input
                    type="number"
                    inputMode="numeric"
                    min="5"
                    max="100"
                    placeholder={t('settings.always')}
                    value={eveningBelowSoc}
                    onInput={(e) => setEveningBelowSoc((e.target as HTMLInputElement).value)}
                  />
                </label>
              </div>

              <label class="field">
                <span class="field__label">{t('settings.rainThreshold')}</span>
                <input
                  type="number"
                  inputMode="numeric"
                  min="10"
                  max="100"
                  step="5"
                  value={rainProbPct}
                  onInput={(e) => setRainProbPct((e.target as HTMLInputElement).value)}
                />
              </label>

              <div class="notif-divider">{t('settings.quietHoursTz', { tz: getTimeZone() })}</div>

              <label class="toggle-row">
                <span class="toggle-row__copy">
                  <span class="toggle-row__title">{t('settings.enableQuiet')}</span>
                  <span class="toggle-row__desc">{t('settings.enableQuietDesc')}</span>
                </span>
                <input
                  type="checkbox"
                  class="ios-switch"
                  checked={quietEnabled}
                  {...NATIVE_SWITCH_PROPS}
                  onChange={(e) => setQuietEnabled((e.target as HTMLInputElement).checked)}
                />
              </label>

              {quietEnabled && (
                <div class="stack-sm">
                  <div class="grid-2">
                    <label class="field">
                      <span class="field__label">{t('settings.quietStart')}</span>
                      <input
                        type="time"
                        value={quietStart}
                        onInput={(e) => setQuietStart((e.target as HTMLInputElement).value)}
                      />
                    </label>
                    <label class="field">
                      <span class="field__label">{t('settings.quietEnd')}</span>
                      <input
                        type="time"
                        value={quietEnd}
                        onInput={(e) => setQuietEnd((e.target as HTMLInputElement).value)}
                      />
                    </label>
                  </div>

                  <label class="toggle-row">
                    <span class="toggle-row__copy">
                      <span class="toggle-row__title">{t('settings.bypassSentry')}</span>
                      <span class="toggle-row__desc">{t('settings.bypassSentryDesc')}</span>
                    </span>
                    <input
                      type="checkbox"
                      class="ios-switch"
                      checked={bypassPanic}
                      {...NATIVE_SWITCH_PROPS}
                      onChange={(e) => setBypassPanic((e.target as HTMLInputElement).checked)}
                    />
                  </label>

                  <label class="toggle-row">
                    <span class="toggle-row__copy">
                      <span class="toggle-row__title">{t('settings.bypassUnlocked')}</span>
                      <span class="toggle-row__desc">{t('settings.bypassUnlockedDesc')}</span>
                    </span>
                    <input
                      type="checkbox"
                      class="ios-switch"
                      checked={bypassUnlocked}
                      {...NATIVE_SWITCH_PROPS}
                      onChange={(e) => setBypassUnlocked((e.target as HTMLInputElement).checked)}
                    />
                  </label>
                </div>
              )}
            </div>
          </Card>
        </div>

        <Card title={t('settings.feedback')}>
          <label class="toggle-row">
            <span class="toggle-row__copy">
              <span class="toggle-row__title">{t('settings.haptics')}</span>
              <span class="toggle-row__desc">{t('settings.hapticsDesc')}</span>
            </span>
            <input
              type="checkbox"
              class="ios-switch"
              checked={haptics}
              {...NATIVE_SWITCH_PROPS}
              onChange={(e) => void handleHapticsToggle((e.target as HTMLInputElement).checked)}
            />
          </label>
        </Card>

        {feedback && (
          <p class={feedback.tone === 'ok' ? 'msg-ok' : 'auth-error'} role="status">
            {feedback.text}
          </p>
        )}

        <HapticButton type="submit" class="btn btn--primary btn--full settings-save" disabled={saving}>
          {saving ? t('common.saving') : t('common.save')}
        </HapticButton>
      </form>

      <Card title={t('settings.account')} className="account-card">
        <div class="stack-sm">
          {authStatus.canAddPasskey && (
            <HapticButton class="btn btn--full" disabled={addingKey} onClick={() => void handleAddPasskey()}>
              {addingKey ? t('settings.registering') : t('settings.addPasskey')}
            </HapticButton>
          )}
          {keyMessage && (
            <p class={keyMessage.tone === 'ok' ? 'msg-ok' : 'auth-error'} role="status">
              {keyMessage.text}
            </p>
          )}
          <HapticButton class="btn btn--danger btn--full" disabled={loggingOut} onClick={() => void handleLogout()}>
            {loggingOut ? t('settings.signingOut') : t('settings.signOut')}
          </HapticButton>
        </div>
      </Card>

      <HostedAccountCard status={tesla} onChange={onTeslaChange} />

      <footer class="app-version">
        <div>Vroom v{__APP_VERSION__} · Tesla vehicles only</div>
        <div class="app-version__credit">
          {t('settings.geonamesCredit')
            .split('{source}')
            .map((part, idx) =>
              idx === 0 ? (
                part
              ) : (
                <span key={idx}>
                  <a
                    class="app-version__link"
                    href="https://www.geonames.org/"
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    GeoNames
                  </a>
                  {part}
                </span>
              ),
            )}
        </div>
      </footer>

      <PlaceFormSheet
        open={placeSheet.open}
        mode={placeSheet.mode}
        initialPlace={placeSheet.place}
        initialCoords={placeSheet.coords}
        onClose={() => setPlaceSheet((prev) => ({ ...prev, open: false }))}
        onSaved={() => setPlaceFeedback({ tone: 'ok', text: t('places.saved') })}
        onDeleted={() => setPlaceFeedback({ tone: 'ok', text: t('places.deleted') })}
      />
    </div>
  );
}
