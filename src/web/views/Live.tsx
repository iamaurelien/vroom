import { useCallback, useEffect, useMemo, useState } from 'preact/hooks';
import { alertLabel, audienceRank, sortAlerts } from '../../shared/alerts.ts';
import { type MessageKey, t } from '../../shared/i18n/runtime.ts';
import {
  type CabinOverheatProtection,
  type ClimateKeeperMode,
  type DefrostMode,
  destinationLabel,
  type Gear,
  type HvacPower,
  isActiveNavigation,
  type LiveStatus,
  parseLatest,
  type SentryState,
  type WindowState,
} from '../../shared/signals.ts';
import type { AlertsResponse, BatteryResponse, LatestResponse, VehicleAlert } from '../../shared/upstream-types.ts';
import { apiGet } from '../api.ts';
import { LineChart } from '../components/Charts.tsx';
import { HapticButton } from '../components/Haptic.tsx';
import { PullToRefresh } from '../components/PullToRefresh.tsx';
import { ShareTripCard } from '../components/ShareTrip.tsx';
import { Sheet } from '../components/Sheet.tsx';
import { TireDiagram } from '../components/TireDiagram.tsx';
import {
  Badge,
  type BadgeTone,
  Card,
  ChevronRight,
  ErrorState,
  RefreshButton,
  RelativeTime,
  SettingsButton,
  Skeleton,
} from '../components/Ui.tsx';
import { batteryHealthSeries } from '../lib/aggregate.ts';
import { formatDateTime, formatMinutes, formatNumber, formatTeslaTimestamp, MISSING } from '../lib/format.ts';
import { useT } from '../lib/i18n.tsx';
import { useSettings } from '../lib/settings-context.tsx';
import { summarizeTires, TIRE_STALE_MS, tiresEmptyCopy } from '../lib/tires.ts';
import { usePolling } from '../lib/use-polling.ts';
import { navigate, ROUTES, useLocationSearch } from '../router.ts';

const POLL_MS = 30_000;
const STALE_MS = TIRE_STALE_MS;

type DetailSheet = 'security' | 'climate' | 'tires' | 'battery' | 'software' | null;

const SENTRY_META: Record<SentryState, { key: MessageKey; tone: BadgeTone }> = {
  Off: { key: 'car.sentryOff', tone: 'neutral' },
  Idle: { key: 'car.sentryIdle', tone: 'neutral' },
  Armed: { key: 'car.sentryArmed', tone: 'ok' },
  Aware: { key: 'car.sentryAware', tone: 'warn' },
  Panic: { key: 'car.sentryAlarm', tone: 'danger' },
  Quiet: { key: 'car.sentryQuiet', tone: 'info' },
};

const GEAR_KEYS: Record<Gear, MessageKey> = {
  P: 'car.gearPark',
  R: 'car.gearReverse',
  N: 'car.gearNeutral',
  D: 'car.gearDrive',
};

const CHARGE_STATE_KEYS: Record<string, MessageKey> = {
  Disconnected: 'car.unplugged',
  NoPower: 'car.pluggedNoPower',
  Starting: 'car.startingCharge',
  Charging: 'car.charging',
  Complete: 'car.chargeComplete',
  Stopped: 'car.chargeStopped',
  Idle: 'car.idle',
};

const HVAC_META: Record<HvacPower, { key: MessageKey; tone: BadgeTone }> = {
  Off: { key: 'car.climateOff', tone: 'neutral' },
  On: { key: 'car.climateOn', tone: 'info' },
  Precondition: { key: 'car.preconditioning', tone: 'info' },
  OverheatProtect: { key: 'car.overheatProtect', tone: 'warn' },
};

const KEEPER_KEYS: Record<ClimateKeeperMode, MessageKey> = {
  Off: 'common.off',
  On: 'car.keepClimate',
  Dog: 'car.dogMode',
  Party: 'car.campMode',
};

const OVERHEAT_KEYS: Record<CabinOverheatProtection, MessageKey> = {
  Off: 'common.off',
  On: 'car.ac',
  FanOnly: 'car.fanOnly',
};

const DEFROST_KEYS: Record<DefrostMode, MessageKey> = {
  Off: 'common.off',
  Normal: 'common.on',
  Max: 'car.maxDefrost',
  AutoDefog: 'car.autoDefog',
};

const WINDOW_META: Record<WindowState, { key: MessageKey; tone: BadgeTone }> = {
  Closed: { key: 'common.closed', tone: 'ok' },
  PartiallyOpen: { key: 'common.partlyOpen', tone: 'warn' },
  Opened: { key: 'common.open', tone: 'danger' },
};

function tx(key: string, vars?: Parameters<typeof t>[1]): string {
  return t(key as MessageKey, vars);
}

interface CarBundle {
  latest: LatestResponse;
  alerts: AlertsResponse | null;
  battery: BatteryResponse | null;
}

async function fetchCarBundle(signal: AbortSignal): Promise<CarBundle> {
  const latest = await apiGet('latest', {}, signal);
  const [alertsRes, batteryRes] = await Promise.allSettled([
    apiGet('alerts', { limit: 50 }, signal),
    apiGet('battery', { limit: 365 }, signal),
  ]);
  return {
    latest,
    alerts: alertsRes.status === 'fulfilled' ? alertsRes.value : null,
    battery: batteryRes.status === 'fulfilled' ? batteryRes.value : null,
  };
}

function chargeStateLabel(detailed: string | null, raw: string | null, isCharging: boolean): string {
  if (isCharging) return t('car.charging');
  if (detailed && detailed in CHARGE_STATE_KEYS) return t(CHARGE_STATE_KEYS[detailed] as MessageKey);
  if (raw && raw in CHARGE_STATE_KEYS) return t(CHARGE_STATE_KEYS[raw] as MessageKey);
  return detailed ?? raw ?? MISSING;
}

function vehicleStatusPill(status: LiveStatus): { label: string; tone: BadgeTone } {
  if (status.isCharging) return { label: t('car.charging'), tone: 'ok' };
  const gear = status.gear?.value;
  const speed = status.speedKmh?.value ?? 0;
  if ((gear && gear !== 'P') || speed > 1) {
    return {
      label:
        speed > 1
          ? `${t('car.driving')} · ${formatNumber(speed, 'km/h', 0)}`
          : t('car.drivingGear', { gear: gear ?? '' }),
      tone: 'info',
    };
  }
  return { label: t('car.parked'), tone: 'neutral' };
}

function audienceBadge(audiences: string[] | null): { label: string; tone: BadgeTone } | null {
  const rank = audienceRank(audiences);
  if (rank === 0) return { label: t('car.customer'), tone: 'warn' };
  if (rank === 1) return { label: t('car.service'), tone: 'info' };
  if (rank === 2) return { label: t('car.serviceFix'), tone: 'neutral' };
  return null;
}

function securitySummary(status: LiveStatus): { title: string; subtitle: string; tone: BadgeTone } {
  const { security } = status;
  if (security.secure === true) {
    return {
      title: t('car.carSecure'),
      subtitle: t('car.carSecureSub'),
      tone: 'ok',
    };
  }
  if (security.secure === false) {
    const preview = security.issues
      .slice(0, 2)
      .map((k) => tx(k))
      .join(' · ');
    const more = security.issues.length > 2 ? t('car.moreIssues', { count: security.issues.length - 2 }) : '';
    return {
      title: t('car.attentionNeeded'),
      subtitle: `${preview}${more ? ` ${more}` : ''}`,
      tone: security.locked?.value === false ? 'danger' : 'warn',
    };
  }
  const missingList = security.missing
    .slice(0, 3)
    .map((k) => tx(k))
    .join(', ');
  const more = security.missing.length > 3 ? t('car.moreIssues', { count: security.missing.length - 3 }) : '';
  return {
    title: t('car.statusIncomplete'),
    subtitle: missingList
      ? t('car.waitingFor', { list: `${missingList}${more ? ` ${more}` : ''}` })
      : t('car.waitingSecuritySignals'),
    tone: 'neutral',
  };
}

function softwareSummary(status: LiveStatus): { label: string; tone: BadgeTone; detail: string | null } {
  const sw = status.software;
  if (sw.updateInProgress?.value) {
    const pct = sw.installPercent?.value;
    return {
      label:
        pct !== null && pct !== undefined
          ? t('car.installingPct', { pct: Math.round(pct) })
          : t('car.installingUpdate'),
      tone: 'info',
      detail: sw.updateVersion?.value ? t('car.versionLabel', { version: sw.updateVersion.value }) : null,
    };
  }
  if (sw.updateAvailable?.value || sw.updateVersion?.value) {
    const dl = sw.downloadPercent?.value;
    const label =
      dl !== null && dl !== undefined && dl < 100
        ? t('car.downloadingPct', { pct: Math.round(dl) })
        : sw.updateVersion?.value
          ? t('car.updateVersion', { version: sw.updateVersion.value })
          : t('car.updateAvailable');
    return {
      label,
      tone: 'info',
      detail: sw.scheduledStart?.value
        ? t('car.scheduled', { when: formatTeslaTimestamp(sw.scheduledStart.value) })
        : t('car.readyToInstall'),
    };
  }
  return { label: t('car.upToDate'), tone: 'ok', detail: null };
}

export function LiveView({ appName }: { appName: string }) {
  const t = useT();
  const { settings } = useSettings();
  const search = useLocationSearch();
  const { data, error, loading, refresh } = usePolling(fetchCarBundle, POLL_MS);
  const [sheet, setSheet] = useState<DetailSheet>(null);

  useEffect(() => {
    const param = new URLSearchParams(search).get('sheet');
    if (
      param === 'security' ||
      param === 'climate' ||
      param === 'tires' ||
      param === 'battery' ||
      param === 'software'
    ) {
      setSheet(param);
    }
  }, [search]);

  const status = useMemo(
    () => (data?.latest ? parseLatest(data.latest.vin, data.latest.latest) : null),
    [data?.latest],
  );
  const sortedAlerts = useMemo<VehicleAlert[]>(
    () => (data?.alerts ? sortAlerts(data.alerts.alerts) : []),
    [data?.alerts],
  );
  const activeAlerts = useMemo(() => sortedAlerts.filter((a) => a.ended_at === null), [sortedAlerts]);
  const endedAlerts = useMemo(() => sortedAlerts.filter((a) => a.ended_at !== null).slice(0, 12), [sortedAlerts]);

  const batterySeries = useMemo(() => batteryHealthSeries(data?.battery?.days ?? []), [data?.battery]);

  const isStale = useMemo(() => {
    if (!status?.lastUpdate) return false;
    const ms = Date.parse(status.lastUpdate);
    return Number.isFinite(ms) && Date.now() - ms > STALE_MS;
  }, [status?.lastUpdate]);

  const closeSheet = useCallback(() => setSheet(null), []);

  const soc = status?.batteryPercent?.value ?? null;
  const limit = status?.chargeLimitPercent?.value ?? null;
  const clampedSoc = soc !== null ? Math.min(100, Math.max(0, soc)) : 0;
  const clampedLimit = limit !== null ? Math.min(100, Math.max(0, limit)) : null;

  const batteryTone =
    soc === null ? 'neutral' : status?.isCharging ? 'ok' : soc <= 20 ? 'danger' : soc <= 35 ? 'warn' : 'ok';

  const navMeta = [
    status?.distanceToArrivalKm && status.distanceToArrivalKm.value > 0
      ? `${formatNumber(status.distanceToArrivalKm.value, 'km', 0)} to go`
      : null,
    status?.expectedArrivalPercent
      ? t('car.onArrival', { soc: formatNumber(status.expectedArrivalPercent.value, '%', 0) })
      : null,
    status?.trafficDelayMinutes && status.trafficDelayMinutes.value > 0
      ? `+${formatMinutes(status.trafficDelayMinutes.value)} traffic`
      : null,
  ]
    .filter(Boolean)
    .join(' · ');

  const tireSummary = useMemo(
    () => (status ? summarizeTires(status.tires, settings.tireLowPressureBar) : null),
    [status, settings.tireLowPressureBar],
  );
  const tireEval = tireSummary?.corners ?? [];
  const hasTires = tireSummary?.hasData ?? false;

  const hasClimate = Boolean(
    status &&
      (status.climate.insideTempC || status.climate.outsideTempC || status.climate.hvacPower || status.climate.keeper),
  );
  const hasBatteryDetails = Boolean(
    status &&
      (status.battery.energyRemainingKwh ||
        status.battery.nominalFullPackKwh ||
        status.battery.ratedRangeKm ||
        status.battery.moduleTempMinC ||
        status.battery.moduleTempMaxC),
  );

  const carTitle = status?.vehicleName?.value ?? appName;
  const statusPill = status ? vehicleStatusPill(status) : null;
  const sec = status ? securitySummary(status) : null;
  const sw = status ? softwareSummary(status) : null;

  // Live charging electrical readout when actively charging.
  const liveChargeSpecs = useMemo(() => {
    if (!status?.isCharging) return null;
    const parts: string[] = [];
    if (status.charging.fastChargerType?.value && status.charging.fastChargerType.value !== 'Unknown') {
      parts.push(status.charging.fastChargerType.value === 'Combo' ? 'CCS' : status.charging.fastChargerType.value);
    }
    if (status.chargeKind === 'DC') {
      if (status.charging.packVoltageV) parts.push(formatNumber(status.charging.packVoltageV.value, 'V', 0));
      if (status.charging.packCurrentA) parts.push(formatNumber(Math.abs(status.charging.packCurrentA.value), 'A', 0));
    } else {
      if (status.charging.chargerVoltageV) parts.push(formatNumber(status.charging.chargerVoltageV.value, 'V', 0));
      if (status.charging.chargeAmps) parts.push(formatNumber(status.charging.chargeAmps.value, 'A', 0));
      if (status.charging.phases?.value) parts.push(t('car.nPhase', { count: status.charging.phases.value }));
    }
    return parts.length > 0 ? parts.join(' · ') : null;
  }, [status]);

  return (
    <PullToRefresh onRefresh={refresh} refreshing={loading && Boolean(status)}>
      <div class="view view--enter">
        <header class="view-header">
          <div class="view-header__main">
            <div class="car-title-row">
              <h1>{carTitle}</h1>
              {statusPill && <Badge tone={statusPill.tone}>{statusPill.label}</Badge>}
            </div>
            <div class="view-subtitle">
              {status?.lastUpdate ? (
                <RelativeTime iso={status.lastUpdate} prefix={t('car.updated')} />
              ) : (
                <span>{t('car.waitingTelemetry')}</span>
              )}
              {isStale && <Badge tone="warn">{t('car.stale')}</Badge>}
            </div>
          </div>
          <div class="header-actions">
            <RefreshButton onClick={refresh} spinning={loading} />
            <SettingsButton onClick={() => navigate(ROUTES.settings)} />
          </div>
        </header>

        {loading && !status && (
          <div class="stack">
            <Skeleton height={164} />
            <Skeleton height={86} />
            <Skeleton height={100} />
            <Skeleton height={196} />
            <Skeleton height={108} />
          </div>
        )}

        {error && !status && <ErrorState message={t('car.loadError')} onRetry={refresh} />}

        {status && (
          <div class="stack">
            {/* Battery Hero */}
            <Card className="battery-card">
              <div class="battery-hero">
                <div class="battery-hero__pct">
                  <span class="battery-hero__num num">{soc !== null ? formatNumber(soc, undefined, 0) : MISSING}</span>
                  {soc !== null && <span class="battery-hero__unit">%</span>}
                </div>
                <div class="battery-hero__meta">
                  <div class="battery-hero__range num">
                    {status.rangeKm ? formatNumber(status.rangeKm.value, 'km', 0) : MISSING}
                  </div>
                  <Badge tone={status.isCharging ? 'ok' : 'neutral'}>
                    {chargeStateLabel(
                      status.detailedChargeState?.value ?? null,
                      status.chargeState?.value ?? null,
                      status.isCharging,
                    )}
                  </Badge>
                </div>
              </div>

              <div
                class="battery-bar"
                role="progressbar"
                aria-valuenow={soc ?? 0}
                aria-valuemin={0}
                aria-valuemax={100}
              >
                <div
                  class={`battery-bar__fill battery-bar__fill--${batteryTone}`}
                  style={{ width: `${clampedSoc}%` }}
                />
                {clampedLimit !== null && (
                  <div
                    class="battery-bar__limit"
                    style={{ left: `${clampedLimit}%` }}
                    title={t('car.chargeLimit', { value: formatNumber(clampedLimit, '%', 0) })}
                  />
                )}
              </div>

              <div class="battery-footer">
                <span class="num">
                  {t('car.limit', { value: limit !== null ? formatNumber(limit, '%', 0) : MISSING })}
                </span>
                {status.isCharging ? (
                  <span class="battery-charging-info num">
                    {status.chargeKind && (
                      <Badge tone={status.chargeKind === 'DC' ? 'suc' : 'info'}>{status.chargeKind}</Badge>
                    )}
                    <strong>{formatNumber(status.chargePowerKw?.value, 'kW', 1)}</strong>
                    {status.minutesToFull && (
                      <span>· {t('car.timeLeft', { time: formatMinutes(status.minutesToFull.value) })}</span>
                    )}
                  </span>
                ) : (
                  <span class="num">{status.odometerKm ? formatNumber(status.odometerKm.value, 'km', 0) : ''}</span>
                )}
              </div>
              {liveChargeSpecs && <div class="battery-charge-specs num">{liveChargeSpecs}</div>}
            </Card>

            {/* Active Navigation (only while driving with a current, fresh route) */}
            {isActiveNavigation(status) && !isStale && (
              <Card title={t('car.navigation')} right={<Badge tone="info">{t('car.activeRoute')}</Badge>}>
                <div class="nav-dest">
                  <span class="nav-dest__name">{destinationLabel(status.destination)}</span>
                  {status.minutesToArrival && status.minutesToArrival.value > 0 && (
                    <span class="nav-dest__eta">
                      {t('car.eta')} <strong class="num">{formatMinutes(status.minutesToArrival.value)}</strong>
                    </span>
                  )}
                </div>
                {navMeta && <div class="nav-meta num">{navMeta}</div>}
              </Card>
            )}

            {/* Share this trip (live-tracking links for the trip in progress) */}
            {isActiveNavigation(status) && !isStale && (
              <ShareTripCard destinationName={status.destination?.name ?? null} />
            )}

            {/* Security Card */}
            {sec && (
              <HapticButton wrapClassName="card-tap-wrap" class="card card--tap" onClick={() => setSheet('security')}>
                <div class="card__header">
                  <span class="card__title">{t('car.security')}</span>
                  <div class="card__right-inline">
                    {status.sentry && (
                      <Badge tone={SENTRY_META[status.sentry.value].tone}>
                        {t(SENTRY_META[status.sentry.value].key)}
                      </Badge>
                    )}
                    <ChevronRight />
                  </div>
                </div>
                <div class="security-banner">
                  <span class={`status-dot status-dot--${sec.tone}`} aria-hidden="true" />
                  <div class="security-banner__copy">
                    <div class="security-banner__title">{sec.title}</div>
                    <div class="security-banner__sub">{sec.subtitle}</div>
                  </div>
                </div>
              </HapticButton>
            )}

            {/* Climate Card */}
            <HapticButton wrapClassName="card-tap-wrap" class="card card--tap" onClick={() => setSheet('climate')}>
              <div class="card__header">
                <span class="card__title">{t('car.climate')}</span>
                <div class="card__right-inline">
                  {status.climate.hvacPower && (
                    <Badge tone={HVAC_META[status.climate.hvacPower.value].tone}>
                      {t(HVAC_META[status.climate.hvacPower.value].key)}
                    </Badge>
                  )}
                  <ChevronRight />
                </div>
              </div>
              {hasClimate ? (
                <>
                  <div class="climate-temps">
                    <div class="climate-temp">
                      <span class="climate-temp__label">{t('car.cabin')}</span>
                      <span class="climate-temp__val num">
                        {formatNumber(status.climate.insideTempC?.value, '°C', 1)}
                      </span>
                    </div>
                    <div class="climate-temp">
                      <span class="climate-temp__label">{t('car.outside')}</span>
                      <span class="climate-temp__val num">
                        {formatNumber(status.climate.outsideTempC?.value, '°C', 1)}
                      </span>
                    </div>
                  </div>
                  <div class="pills-row">
                    {status.climate.acEnabled?.value && <Badge tone="info">{t('car.acOn')}</Badge>}
                    {status.climate.keeper && status.climate.keeper.value !== 'Off' && (
                      <Badge tone="info">{t(KEEPER_KEYS[status.climate.keeper.value])}</Badge>
                    )}
                    {status.climate.defrost && status.climate.defrost.value !== 'Off' && (
                      <Badge tone="warn">{t(DEFROST_KEYS[status.climate.defrost.value])}</Badge>
                    )}
                    {status.climate.cabinOverheatProtection &&
                      status.climate.cabinOverheatProtection.value !== 'Off' && (
                        <Badge tone="neutral">
                          Overheat: {t(OVERHEAT_KEYS[status.climate.cabinOverheatProtection.value])}
                        </Badge>
                      )}
                  </div>
                </>
              ) : (
                <p class="card-empty">{t('car.noClimateYet')}</p>
              )}
            </HapticButton>

            {/* Tires Card */}
            <HapticButton wrapClassName="card-tap-wrap" class="card card--tap" onClick={() => setSheet('tires')}>
              <div class="card__header">
                <span class="card__title">{t('car.tires')}</span>
                <div class="card__right-inline">
                  {tireSummary?.badge && (
                    <Badge tone={tireSummary.badge.tone}>
                      {tireSummary.badge.kind === 'stale' && tireSummary.latestUpdatedAt ? (
                        <RelativeTime iso={tireSummary.latestUpdatedAt} prefix={t('common.lastSeen')} />
                      ) : (
                        tireSummary.badge.label
                      )}
                    </Badge>
                  )}
                  <ChevronRight />
                </div>
              </div>
              {hasTires ? (
                <>
                  <TireDiagram tires={status.tires} lowThresholdBar={settings.tireLowPressureBar} />
                  {tireSummary?.showLastSeen && tireSummary.badge?.kind !== 'stale' && tireSummary.latestUpdatedAt && (
                    <div class="tire-last-seen">
                      <RelativeTime iso={tireSummary.latestUpdatedAt} prefix={t('common.lastSeen')} />
                    </div>
                  )}
                </>
              ) : (
                <p class="card-empty">{tiresEmptyCopy()}</p>
              )}
            </HapticButton>

            {/* Battery & Health Card */}
            <HapticButton wrapClassName="card-tap-wrap" class="card card--tap" onClick={() => setSheet('battery')}>
              <div class="card__header">
                <span class="card__title">{t('car.battery')}</span>
                <div class="card__right-inline">
                  {status.battery.heaterOn?.value && <Badge tone="warn">{t('car.heaterOn')}</Badge>}
                  <ChevronRight />
                </div>
              </div>
              {hasBatteryDetails ? (
                <div class="metric-strip">
                  <div class="metric-strip__item">
                    <span class="metric-strip__label">{t('car.energy')}</span>
                    <span class="metric-strip__val num">
                      {status.battery.energyRemainingKwh
                        ? formatNumber(status.battery.energyRemainingKwh.value, 'kWh', 1)
                        : MISSING}
                    </span>
                    {status.battery.nominalFullPackKwh && (
                      <span class="metric-strip__sub num">
                        of {formatNumber(status.battery.nominalFullPackKwh.value, 'kWh', 1)}
                      </span>
                    )}
                  </div>
                  <div class="metric-strip__item">
                    <span class="metric-strip__label">{t('car.ratedRange')}</span>
                    <span class="metric-strip__val num">
                      {status.battery.ratedRangeKm ? formatNumber(status.battery.ratedRangeKm.value, 'km', 0) : MISSING}
                    </span>
                    <span class="metric-strip__sub">
                      {batterySeries.rangeAt100.length >= 2
                        ? `~${formatNumber(batterySeries.rangeAt100.at(-1)?.value, 'km', 0)} at 100%`
                        : t('car.healthTrend')}
                    </span>
                  </div>
                  <div class="metric-strip__item">
                    <span class="metric-strip__label">{t('car.packTemp')}</span>
                    <span class="metric-strip__val num">
                      {status.battery.moduleTempMinC && status.battery.moduleTempMaxC
                        ? `${formatNumber(status.battery.moduleTempMinC.value, undefined, 0)}–${formatNumber(status.battery.moduleTempMaxC.value, '°C', 0)}`
                        : MISSING}
                    </span>
                    <span class="metric-strip__sub">
                      {status.battery.heaterOn?.value ? t('car.heaterOn') : t('car.idle')}
                    </span>
                  </div>
                </div>
              ) : (
                <p class="card-empty">{t('car.noBatteryYet')}</p>
              )}
            </HapticButton>

            {/* Software & Alerts Card */}
            <HapticButton wrapClassName="card-tap-wrap" class="card card--tap" onClick={() => setSheet('software')}>
              <div class="card__header">
                <span class="card__title">{t('car.softwareAlerts')}</span>
                <div class="card__right-inline">
                  {activeAlerts.length > 0 && (
                    <Badge tone="warn">
                      {activeAlerts.length} alert{activeAlerts.length === 1 ? '' : 's'}
                    </Badge>
                  )}
                  {sw && <Badge tone={sw.tone}>{sw.label}</Badge>}
                  <ChevronRight />
                </div>
              </div>
              <div class="kv-list">
                <div class="kv-row">
                  <span class="kv-row__k">{t('car.firmware')}</span>
                  <span class="kv-row__v kv-row__v--mono">{status.firmware?.value ?? MISSING}</span>
                </div>
                {sw?.detail && (
                  <div class="kv-row">
                    <span class="kv-row__k">{t('car.update')}</span>
                    <span class="kv-row__v">{sw.detail}</span>
                  </div>
                )}
              </div>
              {activeAlerts.length > 0 && (
                <div class="inline-alerts">
                  {activeAlerts.slice(0, 2).map((a) => (
                    <div key={a.id} class="inline-alert">
                      <span class="status-dot status-dot--warn" aria-hidden="true" />
                      <span class="inline-alert__name">{alertLabel(a.name)}</span>
                      <span class="inline-alert__time">
                        <RelativeTime iso={a.started_at} />
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </HapticButton>
          </div>
        )}

        {/* Security Detail Sheet */}
        <Sheet
          open={sheet === 'security' && Boolean(status)}
          title={t('car.security')}
          subtitle={sec?.title}
          onClose={closeSheet}
        >
          {status && (
            <div class="stack">
              <div class="inset-group">
                <div class="kv-row">
                  <span class="kv-row__k">{t('car.doorsLock')}</span>
                  <Badge
                    tone={
                      status.security.locked?.value === true
                        ? 'ok'
                        : status.security.locked?.value === false
                          ? 'danger'
                          : 'neutral'
                    }
                  >
                    {status.security.locked === null
                      ? MISSING
                      : status.security.locked.value
                        ? t('car.locked')
                        : t('car.unlocked')}
                  </Badge>
                </div>
                <div class="kv-row">
                  <span class="kv-row__k">{t('car.sentryMode')}</span>
                  {status.security.sentry ? (
                    <Badge tone={SENTRY_META[status.security.sentry.value].tone}>{status.security.sentry.value}</Badge>
                  ) : (
                    <span class="kv-row__v">{MISSING}</span>
                  )}
                </div>
                <div class="kv-row">
                  <span class="kv-row__k">{t('car.chargePortDoor')}</span>
                  <span class="kv-row__v">
                    {status.security.chargePortOpen === null
                      ? MISSING
                      : status.security.chargePortOpen.value
                        ? t('common.open')
                        : t('common.closed')}
                  </span>
                </div>
              </div>

              <div class="sheet-section-label">{t('car.doorsTrunks')}</div>
              {status.security.doors ? (
                <div class="inset-group">
                  {(
                    [
                      [t('car.driverFront'), status.security.doors.value.driverFront],
                      [t('car.passengerFront'), status.security.doors.value.passengerFront],
                      [t('car.driverRear'), status.security.doors.value.driverRear],
                      [t('car.passengerRear'), status.security.doors.value.passengerRear],
                      [t('car.frunk'), status.security.doors.value.frunk],
                      [t('car.trunk'), status.security.doors.value.trunk],
                    ] as const
                  ).map(([label, isOpen]) => (
                    <div key={label} class="kv-row">
                      <span class="kv-row__k">{label}</span>
                      <Badge tone={isOpen ? 'danger' : 'ok'}>{isOpen ? t('common.open') : t('common.closed')}</Badge>
                    </div>
                  ))}
                </div>
              ) : (
                <p class="card-empty">{t('car.noDoorStatus')}</p>
              )}

              <div class="sheet-section-label">{t('car.windows')}</div>
              <div class="inset-group">
                {(
                  [
                    [t('car.frontLeft'), status.security.windows.fd?.value ?? null],
                    [t('car.frontRight'), status.security.windows.fp?.value ?? null],
                    [t('car.rearLeft'), status.security.windows.rd?.value ?? null],
                    [t('car.rearRight'), status.security.windows.rp?.value ?? null],
                  ] as const
                ).map(([label, state]) => (
                  <div key={label} class="kv-row">
                    <span class="kv-row__k">{label}</span>
                    {state ? (
                      <Badge tone={WINDOW_META[state].tone}>{t(WINDOW_META[state].key)}</Badge>
                    ) : (
                      <span class="kv-row__v">{MISSING}</span>
                    )}
                  </div>
                ))}
              </div>

              <HapticButton
                class="btn btn--full"
                onClick={() => {
                  closeSheet();
                  navigate(ROUTES.sentry);
                }}
              >
                {t('car.viewSentryLog')}
              </HapticButton>
            </div>
          )}
        </Sheet>

        {/* Climate Detail Sheet */}
        <Sheet open={sheet === 'climate' && Boolean(status)} title={t('car.climate')} onClose={closeSheet}>
          {status && (
            <div class="inset-group">
              <div class="kv-row">
                <span class="kv-row__k">{t('car.cabinTemp')}</span>
                <span class="kv-row__v num">{formatNumber(status.climate.insideTempC?.value, '°C', 1)}</span>
              </div>
              <div class="kv-row">
                <span class="kv-row__k">{t('car.outsideTemp')}</span>
                <span class="kv-row__v num">{formatNumber(status.climate.outsideTempC?.value, '°C', 1)}</span>
              </div>
              <div class="kv-row">
                <span class="kv-row__k">{t('car.hvacPower')}</span>
                <span class="kv-row__v">
                  {status.climate.hvacPower ? t(HVAC_META[status.climate.hvacPower.value].key) : MISSING}
                </span>
              </div>
              <div class="kv-row">
                <span class="kv-row__k">{t('car.ac')}</span>
                <span class="kv-row__v">
                  {status.climate.acEnabled === null
                    ? MISSING
                    : status.climate.acEnabled.value
                      ? t('common.on')
                      : t('common.off')}
                </span>
              </div>
              <div class="kv-row">
                <span class="kv-row__k">{t('car.climateKeeper')}</span>
                <span class="kv-row__v">
                  {status.climate.keeper ? t(KEEPER_KEYS[status.climate.keeper.value]) : MISSING}
                </span>
              </div>
              <div class="kv-row">
                <span class="kv-row__k">{t('car.defrost')}</span>
                <span class="kv-row__v">
                  {status.climate.defrost ? t(DEFROST_KEYS[status.climate.defrost.value]) : MISSING}
                </span>
              </div>
              <div class="kv-row">
                <span class="kv-row__k">{t('car.cabinOverheat')}</span>
                <span class="kv-row__v">
                  {status.climate.cabinOverheatProtection
                    ? t(OVERHEAT_KEYS[status.climate.cabinOverheatProtection.value])
                    : MISSING}
                </span>
              </div>
            </div>
          )}
        </Sheet>

        {/* Tires Detail Sheet */}
        <Sheet
          open={sheet === 'tires' && Boolean(status)}
          title={t('car.tires')}
          subtitle={`Low-pressure warning below ${formatNumber(settings.tireLowPressureBar, 'bar', 2)}`}
          onClose={closeSheet}
        >
          {status && (
            <div class="stack">
              {hasTires ? (
                <>
                  <TireDiagram tires={status.tires} lowThresholdBar={settings.tireLowPressureBar} />
                  {tireSummary?.showLastSeen && tireSummary.latestUpdatedAt && (
                    <div class="tire-last-seen">
                      <RelativeTime iso={tireSummary.latestUpdatedAt} prefix={t('common.lastSeen')} /> ·{' '}
                      {formatDateTime(tireSummary.latestUpdatedAt)}
                    </div>
                  )}
                  <div class="inset-group">
                    {tireEval.map((item) => (
                      <div key={item.corner} class="kv-row">
                        <span class="kv-row__k">{item.label}</span>
                        <div class="card__right-inline">
                          <span class="kv-row__v num">
                            {item.pressureBar !== null ? formatNumber(item.pressureBar, 'bar', 2) : MISSING}
                          </span>
                          {item.hard && <Badge tone="danger">{t('car.hardWarning')}</Badge>}
                          {!item.hard && item.soft && <Badge tone="warn">{t('car.softWarning')}</Badge>}
                          {!item.hard && !item.soft && item.low && <Badge tone="warn">{t('car.low')}</Badge>}
                        </div>
                      </div>
                    ))}
                  </div>
                </>
              ) : (
                <p class="card-empty">{tiresEmptyCopy()}</p>
              )}
              <HapticButton
                class="btn btn--full"
                onClick={() => {
                  closeSheet();
                  navigate(ROUTES.settings);
                }}
              >
                Adjust warning threshold in Settings
              </HapticButton>
            </div>
          )}
        </Sheet>

        {/* Battery & Health Detail Sheet */}
        <Sheet open={sheet === 'battery' && Boolean(status)} title={t('car.batteryHealth')} onClose={closeSheet}>
          {status && (
            <div class="stack">
              <div class="inset-group">
                <div class="kv-row">
                  <span class="kv-row__k">{t('car.stateOfCharge')}</span>
                  <span class="kv-row__v num">{formatNumber(status.battery.percent?.value, '%', 1)}</span>
                </div>
                <div class="kv-row">
                  <span class="kv-row__k">{t('car.estimatedRange')}</span>
                  <span class="kv-row__v num">{formatNumber(status.battery.rangeKm?.value, 'km', 0)}</span>
                </div>
                <div class="kv-row">
                  <span class="kv-row__k">{t('car.ratedRange')}</span>
                  <span class="kv-row__v num">{formatNumber(status.battery.ratedRangeKm?.value, 'km', 0)}</span>
                </div>
                <div class="kv-row">
                  <span class="kv-row__k">{t('car.energyRemaining')}</span>
                  <span class="kv-row__v num">{formatNumber(status.battery.energyRemainingKwh?.value, 'kWh', 1)}</span>
                </div>
                <div class="kv-row">
                  <span class="kv-row__k">{t('car.nominalFullPack')}</span>
                  <span class="kv-row__v num">{formatNumber(status.battery.nominalFullPackKwh?.value, 'kWh', 2)}</span>
                </div>
                <div class="kv-row">
                  <span class="kv-row__k">{t('car.moduleTemp')}</span>
                  <span class="kv-row__v num">
                    {status.battery.moduleTempMinC && status.battery.moduleTempMaxC
                      ? `${formatNumber(status.battery.moduleTempMinC.value, '°C', 1)} / ${formatNumber(status.battery.moduleTempMaxC.value, '°C', 1)}`
                      : MISSING}
                  </span>
                </div>
                <div class="kv-row">
                  <span class="kv-row__k">{t('car.batteryHeater')}</span>
                  <span class="kv-row__v">
                    {status.battery.heaterOn === null
                      ? MISSING
                      : status.battery.heaterOn.value
                        ? t('common.on')
                        : t('common.off')}
                  </span>
                </div>
              </div>

              <div class="sheet-section-label">{t('car.rangeAtFull')}</div>
              <div class="inset-group">
                <LineChart
                  points={batterySeries.rangeAt100}
                  unit="km"
                  color="var(--accent)"
                  emptyLabel={t('car.rangeAtFullEmpty')}
                />
              </div>

              {batterySeries.nominalPack.length >= 2 && (
                <>
                  <div class="sheet-section-label">{t('car.nominalFullPackKwh')}</div>
                  <div class="inset-group">
                    <LineChart points={batterySeries.nominalPack} unit="kWh" color="var(--ok)" />
                  </div>
                </>
              )}
            </div>
          )}
        </Sheet>

        {/* Software & Alerts Detail Sheet */}
        <Sheet open={sheet === 'software' && Boolean(status)} title={t('car.softwareAlerts')} onClose={closeSheet}>
          {status && (
            <div class="stack">
              <div class="sheet-section-label">{t('car.software')}</div>
              <div class="inset-group">
                <div class="kv-row">
                  <span class="kv-row__k">{t('car.installedVersion')}</span>
                  <span class="kv-row__v kv-row__v--mono">{status.software.version?.value ?? MISSING}</span>
                </div>
                {status.software.updateVersion?.value && (
                  <div class="kv-row">
                    <span class="kv-row__k">{t('car.availableVersion')}</span>
                    <span class="kv-row__v kv-row__v--mono">{status.software.updateVersion.value}</span>
                  </div>
                )}
                {status.software.downloadPercent !== null && (
                  <div class="kv-row">
                    <span class="kv-row__k">{t('car.downloadProgress')}</span>
                    <span class="kv-row__v num">{formatNumber(status.software.downloadPercent.value, '%', 0)}</span>
                  </div>
                )}
                {status.software.updateInProgress?.value && status.software.installPercent !== null && (
                  <div class="kv-row">
                    <span class="kv-row__k">{t('car.installProgress')}</span>
                    <span class="kv-row__v num">{formatNumber(status.software.installPercent.value, '%', 0)}</span>
                  </div>
                )}
                {status.software.scheduledStart?.value && (
                  <div class="kv-row">
                    <span class="kv-row__k">{t('car.scheduledStart')}</span>
                    <span class="kv-row__v">{formatTeslaTimestamp(status.software.scheduledStart.value)}</span>
                  </div>
                )}
                {status.software.expectedDurationMinutes !== null && (
                  <div class="kv-row">
                    <span class="kv-row__k">{t('car.expectedDuration')}</span>
                    <span class="kv-row__v num">{formatMinutes(status.software.expectedDurationMinutes.value)}</span>
                  </div>
                )}
                {status.gear && (
                  <div class="kv-row">
                    <span class="kv-row__k">{t('car.gear')}</span>
                    <span class="kv-row__v">{t(GEAR_KEYS[status.gear.value])}</span>
                  </div>
                )}
              </div>

              <div class="sheet-section-label">{t('car.activeAlerts', { count: activeAlerts.length })}</div>
              {activeAlerts.length > 0 ? (
                <div class="inset-group">
                  {activeAlerts.map((a) => {
                    const aud = audienceBadge(a.audiences);
                    return (
                      <div key={a.id} class="alert-row">
                        <div class="alert-row__top">
                          <span class="alert-row__title">{alertLabel(a.name)}</span>
                          {aud && <Badge tone={aud.tone}>{aud.label}</Badge>}
                        </div>
                        <div class="alert-row__meta">
                          <span>{t('car.started', { when: formatDateTime(a.started_at) })}</span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <p class="card-empty">{t('car.noActiveAlerts')}</p>
              )}

              <div class="sheet-section-label">{t('car.recentHistory')}</div>
              {endedAlerts.length > 0 ? (
                <div class="inset-group">
                  {endedAlerts.map((a) => {
                    const aud = audienceBadge(a.audiences);
                    return (
                      <div key={a.id} class="alert-row alert-row--ended">
                        <div class="alert-row__top">
                          <span class="alert-row__title">{alertLabel(a.name)}</span>
                          {aud && <Badge tone="neutral">{aud.label}</Badge>}
                        </div>
                        <div class="alert-row__meta">
                          <span>{formatDateTime(a.started_at)}</span>
                          {a.ended_at && <span>→ {formatDateTime(a.ended_at)}</span>}
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <p class="card-empty">{t('car.noAlerts')}</p>
              )}
            </div>
          )}
        </Sheet>
      </div>
    </PullToRefresh>
  );
}
