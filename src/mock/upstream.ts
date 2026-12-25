/**
 * Mock of the telemetry ingestor API for local dev (npm run dev:mock) and tests.
 * Serves fixtures with timestamps shifted so the newest one is "now", plus generated
 * /events, /battery (~12 months), relative /alerts, and 6-month historical trips/charges behind
 * the fixture rows. Fixture coordinates are generic central Madrid points (around Puerta del Sol),
 * not real car data.
 *
 * Env:
 *   MOCK_PORT (default 8797)
 *   MOCK_EMPTY=1 (empty trips/charges/events/alerts/battery for empty states)
 *   MOCK_SCENARIO=parked|driving (default parked, no active route; driving adds speed + active nav)
 */
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type {
  AlertsResponse,
  BatteryDay,
  BatteryResponse,
  Charge,
  ChargesResponse,
  EventsResponse,
  LatestResponse,
  LatestSignal,
  ParkingCause,
  ParkingResponse,
  ParkingSession,
  SentryEvent,
  SentryResponse,
  TelemetryEvent,
  TeslaUsage,
  Trip,
  TripRoute,
  TripsResponse,
  VehicleAlert,
} from '../shared/upstream-types.ts';

const fixture = <T>(name: string): T =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8')) as T;

const latestFixture = fixture<LatestResponse>('latest');
const tripsFixture = fixture<TripsResponse>('trips');
const chargesFixture = fixture<ChargesResponse>('charges');
const alertsFixture = fixture<AlertsResponse>('alerts');
const VIN = latestFixture.vin;
const newest = Math.max(...latestFixture.latest.map((s) => Date.parse(s.updated_at)));

export type MockScenario = 'parked' | 'driving';

/** Shift every ISO timestamp field by `deltaMs` (deep, only known timestamp keys). */
function shift<T>(value: T, deltaMs: number): T {
  const keys = new Set(['updated_at', 'started_at', 'ended_at', 'ts']);
  return JSON.parse(JSON.stringify(value), (k, v) =>
    keys.has(k) && typeof v === 'string' ? new Date(Date.parse(v) + deltaMs).toISOString() : v,
  ) as T;
}

/** Tomorrow at 02:00 UTC relative to `now`, so the scheduled software update is always upcoming. */
function upcomingUpdateIso(now: number): string {
  const d = new Date(now + 86_400_000);
  d.setUTCHours(2, 0, 0, 0);
  return d.toISOString();
}

function buildLatest(deltaMs: number, now: number, scenario: MockScenario): LatestResponse {
  const shifted = shift(latestFixture, deltaMs);
  const recentIso = new Date(now - 30_000).toISOString();
  const scheduledIso = upcomingUpdateIso(now);

  const overrides = new Map<string, Partial<LatestSignal>>([
    ['SoftwareUpdateScheduledStartTime', { value_text: scheduledIso }],
  ]);

  if (scenario === 'driving') {
    overrides.set('Gear', { value_text: 'ShiftStateD', value_num: null, updated_at: recentIso });
    overrides.set('VehicleSpeed', { value_text: null, value_num: 48, updated_at: recentIso });
    overrides.set('DestinationName', { value_text: 'Plaza Mayor', value_num: null, updated_at: recentIso });
    overrides.set('DestinationLocation', {
      value_text: '{"latitude":40.4153,"longitude":-3.7088}',
      value_num: null,
      updated_at: recentIso,
    });
    overrides.set('MinutesToArrival', { value_text: null, value_num: 9, updated_at: recentIso });
    overrides.set('MilesToArrival', { value_text: null, value_num: 2.6, updated_at: recentIso });
    overrides.set('ExpectedEnergyPercentAtTripArrival', { value_text: null, value_num: 76, updated_at: recentIso });
    overrides.set('RouteTrafficMinutesDelay', { value_text: null, value_num: 2, updated_at: recentIso });
  }

  return {
    vin: shifted.vin,
    latest: shifted.latest.map((row) => {
      const patch = overrides.get(row.signal_name);
      return patch ? { ...row, ...patch } : row;
    }),
  };
}

/** Generate alert timestamps relative to `now` so ages and history never show stale dates. */
function buildAlerts(now: number): VehicleAlert[] {
  const minMs = 60_000;
  const hourMs = 3_600_000;
  const dayMs = 86_400_000;
  const offsets: { startedAgoMs: number; endedAgoMs: number | null }[] = [
    { startedAgoMs: 50 * minMs, endedAgoMs: null },
    { startedAgoMs: 4 * dayMs, endedAgoMs: 2 * dayMs },
    { startedAgoMs: 9 * dayMs, endedAgoMs: 9 * dayMs - 7 * hourMs },
    { startedAgoMs: 18 * dayMs, endedAgoMs: 16 * dayMs },
  ];
  return alertsFixture.alerts.map((alert, idx) => {
    const spec = offsets[idx] ?? { startedAgoMs: (idx + 20) * dayMs, endedAgoMs: (idx + 19) * dayMs };
    const startedAt = new Date(now - spec.startedAgoMs).toISOString();
    const endedAt = spec.endedAgoMs !== null ? new Date(now - spec.endedAgoMs).toISOString() : null;
    return {
      ...alert,
      started_at: startedAt,
      ended_at: endedAt,
      status: endedAt ? 'ended' : 'active',
    };
  });
}

/** Newest-first SOC/BatteryLevel series: 7 days, one point per 30 min, daily drive dips and a night charge. */
function generateEvents(signal: string, limit: number, now: number): TelemetryEvent[] {
  if (signal !== 'Soc' && signal !== 'BatteryLevel') return [];
  const out: TelemetryEvent[] = [];
  const step = 30 * 60_000;
  for (let i = 0; i < limit; i++) {
    const ts = now - i * step;
    const hour = new Date(ts).getUTCHours();
    const soc = Math.round((65 + 20 * Math.sin(ts / (24 * 3600_000)) + (hour < 6 ? 8 : 0)) * 10) / 10;
    out.push({ ts: new Date(ts).toISOString(), signal_name: signal, value_text: null, value_num: soc });
  }
  return out;
}

/**
 * Newest-first ~12-month daily battery health series (365 days, SOC >= 50%).
 * Shows realistic gentle pack settling (~75.5 -> 74.7 kWh) and ~522 -> 514 km rated range at 100%.
 */
function generateBatteryDays(limit: number, now: number): BatteryDay[] {
  const count = Math.min(limit, 365);
  const out: BatteryDay[] = [];
  const dayMs = 86_400_000;
  for (let i = 0; i < count; i++) {
    const progress = (count - 1 - i) / Math.max(1, count - 1);
    const ts = now - i * dayMs;
    const wave = Math.sin(i * 0.25) * 1.4 + Math.cos(i * 0.05) * 1.8;
    const soc = Math.round((72 + 12 * Math.sin(i * 0.6)) * 10) / 10;
    const rangeAt100 = Math.round((522 - progress * 8 + wave) * 10) / 10;
    const ratedRange = Math.round(((rangeAt100 * soc) / 100) * 10) / 10;
    const estRange = Math.round(ratedRange * 0.96 * 10) / 10;
    const nominalPack = Math.round((75.6 - progress * 0.7 + Math.sin(i * 0.15) * 0.12) * 100) / 100;
    const energyRem = Math.round(((nominalPack * soc) / 100) * 10) / 10;
    const seasonalTemp = 16 + 7 * Math.sin(((i + 40) / 365) * 2 * Math.PI);
    const minTemp = Math.round((seasonalTemp - 1.2) * 10) / 10;
    const maxTemp = Math.round((seasonalTemp + 1.4) * 10) / 10;
    out.push({
      ts: new Date(ts).toISOString(),
      soc,
      range_km: estRange,
      rated_range_km: ratedRange,
      range_at_100_km: rangeAt100,
      energy_remaining_kwh: energyRem,
      nominal_full_pack_kwh: nominalPack,
      module_temp_min_c: minTemp,
      module_temp_max_c: maxTemp,
      battery_heater_on: minTemp < 10 ? 1 : 0,
    });
  }
  return out;
}

/**
 * Deterministic 6-month trip history appended after the fixture rows so monthly stats have 6 full months.
 * All coordinates are generic central Madrid points.
 */
function buildTrips(deltaMs: number): Trip[] {
  const base = shift(tripsFixture.trips, deltaMs);
  const oldestMs = base.length > 0 ? Math.min(...base.map((t) => Date.parse(t.started_at))) : Date.now();
  const extra: Trip[] = [];
  const dayMs = 86_400_000;
  let odo = 11_780;
  for (let i = 1; i <= 60; i++) {
    const startMs = oldestMs - i * 3 * dayMs;
    const isWeekendTrip = i % 5 === 0;
    const isShopTrip = !isWeekendTrip && i % 4 === 0;
    const isFrequentUnnamed = !isWeekendTrip && !isShopTrip && i % 7 === 0;
    const dist = isWeekendTrip ? 74 + (i % 7) * 8 : isShopTrip ? 8 + (i % 4) * 2 : 22 + (i % 6) * 5;
    const durationMin = isWeekendTrip ? Math.round((dist / 78) * 60) : Math.round((dist / 42) * 60);
    const endMs = startMs + durationMin * 60_000;
    const whPerKm = Math.round((isWeekendTrip ? 168 + (i % 5) * 4 : 152 + (i % 4) * 5) * 10) / 10;
    const energyUsed = Math.round(((dist * whPerKm) / 1000) * 100) / 100;
    const socDrop = Math.round((energyUsed / 75) * 100);
    const startSoc = 82;
    const endSoc = Math.max(20, startSoc - socDrop);
    const endOdo = Math.round(odo * 10) / 10;
    const startOdo = Math.round((odo - dist) * 10) / 10;
    odo = startOdo;
    const assistedRatio = isWeekendTrip ? 0.78 - (i % 3) * 0.05 : 0.56 + (i % 4) * 0.06;
    const assistedKm = Math.round(dist * assistedRatio * 10) / 10;
    const assistedPct = Math.round((assistedKm / dist) * 1000) / 10;
    const endLat = isWeekendTrip ? 40.631 : isShopTrip ? 40.4253 : isFrequentUnnamed ? 40.4722 : 40.4388;
    const endLon = isWeekendTrip ? -3.998 : isShopTrip ? -3.6908 : isFrequentUnnamed ? -3.6825 : -3.677;
    extra.push({
      id: 1000 - i,
      started_at: new Date(startMs).toISOString(),
      ended_at: new Date(endMs).toISOString(),
      start_lat: 40.415,
      start_lon: -3.71,
      end_lat: endLat,
      end_lon: endLon,
      start_odometer_km: startOdo,
      end_odometer_km: endOdo,
      distance_km: Math.round(dist * 10) / 10,
      start_soc: startSoc,
      end_soc: endSoc,
      max_speed_kmh: isWeekendTrip ? 122 : 94,
      avg_speed_kmh: Math.round((dist / (durationMin / 60)) * 10) / 10,
      energy_used_kwh: energyUsed,
      wh_per_km: whPerKm,
      avg_outside_temp_c: Math.round((14 + 6 * Math.sin(i * 0.25)) * 10) / 10,
      dest_name: isWeekendTrip ? 'Sierra de Guadarrama' : null,
      dest_lat: isWeekendTrip ? 40.631 : null,
      dest_lon: isWeekendTrip ? -3.998 : null,
      assisted_km: assistedKm,
      assisted_pct: assistedPct,
      assisted_reset_detected: 0,
      status: 'closed',
    });
  }
  return [...base, ...extra];
}

/**
 * Deterministic 6-month charging history appended after the fixture rows so monthly charging costs
 * and charger-type shares span 6 months (Home AC, Supercharger, CCS DC, and other AC).
 */
function buildCharges(deltaMs: number): Charge[] {
  const base = shift(chargesFixture.charges, deltaMs);
  const oldestMs = base.length > 0 ? Math.min(...base.map((c) => Date.parse(c.started_at))) : Date.now();
  const extra: Charge[] = [];
  const dayMs = 86_400_000;
  for (let i = 1; i <= 40; i++) {
    const startMs = oldestMs - Math.round(i * 4.5 * dayMs);
    const kind = i % 5 === 0 ? 'supercharger' : i % 7 === 0 ? 'dc' : i % 6 === 0 ? 'ac_away' : 'home';
    const isDc = kind === 'supercharger' || kind === 'dc';
    const energy =
      kind === 'supercharger'
        ? 42 + (i % 4) * 5
        : kind === 'dc'
          ? 32 + (i % 3) * 4
          : kind === 'ac_away'
            ? 14 + (i % 4) * 3
            : 22 + (i % 5) * 4;
    const durationMin = isDc ? 24 + (i % 4) * 6 : Math.round((energy / 9.2) * 60);
    const endMs = startMs + durationMin * 60_000;
    const startSoc = isDc ? 18 + (i % 12) : 42 + (i % 14);
    const endSoc = Math.min(90, Math.round(startSoc + (energy / 75) * 100));
    extra.push({
      id: 2000 - i,
      started_at: new Date(startMs).toISOString(),
      ended_at: new Date(endMs).toISOString(),
      start_soc: startSoc,
      end_soc: endSoc,
      energy_added_kwh: Math.round(energy * 10) / 10,
      max_power_kw: kind === 'supercharger' ? 165 : kind === 'dc' ? 108 : 11.0,
      avg_power_kw: kind === 'supercharger' ? 92.4 : kind === 'dc' ? 61.5 : 8.2,
      charger_type: isDc ? 'dc' : 'ac',
      charger_class: kind === 'supercharger' ? 'supercharger' : kind === 'dc' ? 'dc' : 'ac',
      fast_charger_type: kind === 'supercharger' ? 'Supercharger' : kind === 'dc' ? 'Combo' : null,
      cable_type: 'IEC',
      peak_voltage_v: isDc ? null : 232.4,
      pack_voltage_v: isDc ? 384.2 : 371.8,
      pack_current_a: isDc ? 132.0 : -16.1,
      charge_amps: isDc ? null : 16,
      phases: isDc ? 0 : 3,
      lat: kind === 'home' ? 40.415 : kind === 'ac_away' ? 40.4253 : 40.4531,
      lon: kind === 'home' ? -3.71 : kind === 'ac_away' ? -3.6908 : -3.69,
      status: 'closed',
    });
  }
  return [...base, ...extra];
}

/**
 * Deterministic mock parking sessions (including recent featured sessions + 6-month history)
 * with generic central Madrid coordinates so Parking drain & Stats breakdowns are fully populated.
 */
function buildParking(now: number): ParkingSession[] {
  const hourMs = 3_600_000;
  const dayMs = 86_400_000;

  const recent: ParkingSession[] = [
    {
      id: 501,
      started_at: new Date(now - 6.5 * hourMs).toISOString(),
      ended_at: null,
      lat: 40.415,
      lon: -3.71,
      place_name: 'Centro',
      start_soc: 79.7,
      end_soc: 77.6,
      start_energy_kwh: 53.9,
      end_energy_kwh: 52.3,
      energy_lost_kwh: 1.6,
      start_rated_range_km: 413.5,
      end_rated_range_km: 402.5,
      range_lost_km: 11.0,
      duration_s: Math.round(6.5 * 3600),
      drain_pct_per_day: 7.8,
      sentry_minutes: 390,
      hvac_minutes: 0,
      overheat_protect_active: false,
      low_confidence: false,
      likely_cause: 'sentry',
      status: 'open',
      sentry_events_count: 2,
    },
    {
      id: 500,
      started_at: new Date(now - 1.2 * dayMs).toISOString(),
      ended_at: new Date(now - 1.2 * dayMs + 8.4 * hourMs).toISOString(),
      lat: 40.4388,
      lon: -3.677,
      place_name: 'Work',
      start_soc: 84.1,
      end_soc: 80.6,
      start_energy_kwh: 62.6,
      end_energy_kwh: 60.0,
      energy_lost_kwh: 2.6,
      start_rated_range_km: 432.4,
      end_rated_range_km: 414.5,
      range_lost_km: 17.9,
      duration_s: Math.round(8.4 * 3600),
      drain_pct_per_day: 10.0,
      sentry_minutes: 504,
      hvac_minutes: 12,
      overheat_protect_active: false,
      low_confidence: false,
      likely_cause: 'sentry',
      status: 'closed',
      sentry_events_count: 3,
    },
    {
      id: 499,
      started_at: new Date(now - 2.6 * dayMs).toISOString(),
      ended_at: new Date(now - 2.6 * dayMs + 4.2 * hourMs).toISOString(),
      lat: 40.4295,
      lon: -3.6838,
      place_name: 'Salamanca',
      start_soc: 69.4,
      end_soc: 66.2,
      start_energy_kwh: 51.8,
      end_energy_kwh: 49.4,
      energy_lost_kwh: 2.4,
      start_rated_range_km: 357.5,
      end_rated_range_km: 341.0,
      range_lost_km: 16.5,
      duration_s: Math.round(4.2 * 3600),
      drain_pct_per_day: 18.3,
      sentry_minutes: 60,
      hvac_minutes: 55,
      overheat_protect_active: false,
      low_confidence: false,
      likely_cause: 'climate',
      status: 'closed',
      sentry_events_count: 1,
    },
    {
      id: 498,
      started_at: new Date(now - 4.1 * dayMs).toISOString(),
      ended_at: new Date(now - 4.1 * dayMs + 5.0 * hourMs).toISOString(),
      lat: 40.4153,
      lon: -3.6844,
      place_name: 'Retiro',
      start_soc: 74.0,
      end_soc: 72.1,
      start_energy_kwh: 55.2,
      end_energy_kwh: 53.8,
      energy_lost_kwh: 1.4,
      start_rated_range_km: 381.0,
      end_rated_range_km: 371.4,
      range_lost_km: 9.6,
      duration_s: Math.round(5.0 * 3600),
      drain_pct_per_day: 9.1,
      sentry_minutes: 0,
      hvac_minutes: 34,
      overheat_protect_active: true,
      low_confidence: false,
      likely_cause: 'overheat_protection',
      status: 'closed',
      sentry_events_count: 0,
    },
    {
      id: 497,
      started_at: new Date(now - 6.0 * dayMs).toISOString(),
      ended_at: new Date(now - 6.0 * dayMs + 18.5 * hourMs).toISOString(),
      lat: 40.415,
      lon: -3.71,
      place_name: 'Home',
      start_soc: 80.0,
      end_soc: 79.4,
      start_energy_kwh: 59.55,
      end_energy_kwh: 59.1,
      energy_lost_kwh: 0.45,
      start_rated_range_km: 412.0,
      end_rated_range_km: 408.9,
      range_lost_km: 3.1,
      duration_s: Math.round(18.5 * 3600),
      drain_pct_per_day: 0.8,
      sentry_minutes: 0,
      hvac_minutes: 0,
      overheat_protect_active: false,
      low_confidence: true,
      likely_cause: 'standby',
      status: 'closed',
      sentry_events_count: 0,
    },
  ];

  const causes: ParkingCause[] = ['sentry', 'standby', 'climate', 'sentry', 'overheat_protection', 'standby'];
  const places: { name: string; lat: number; lon: number }[] = [
    { name: 'Work', lat: 40.4388, lon: -3.677 },
    { name: 'Home', lat: 40.415, lon: -3.71 },
    { name: 'Salamanca', lat: 40.4295, lon: -3.6838 },
    { name: 'Chamartin', lat: 40.4722, lon: -3.6825 },
  ];

  const history: ParkingSession[] = [];
  for (let i = 1; i <= 45; i++) {
    const startMs = now - (8 + i * 3.5) * dayMs;
    const cause = causes[i % causes.length] ?? 'standby';
    const place = places[i % places.length] ?? { name: 'Work', lat: 40.4388, lon: -3.677 };
    const hours = cause === 'standby' ? 14 + (i % 10) : cause === 'sentry' ? 6 + (i % 5) : 3 + (i % 4);
    const durS = Math.round(hours * 3600);
    const kwh =
      cause === 'sentry'
        ? Math.round(hours * 0.27 * 10) / 10
        : cause === 'climate'
          ? Math.round((1.2 + (i % 3) * 0.6) * 10) / 10
          : cause === 'overheat_protection'
            ? Math.round((0.9 + (i % 3) * 0.4) * 10) / 10
            : Math.round((0.25 + (i % 3) * 0.15) * 10) / 10;
    const socDrop = Math.round((kwh / 75) * 1000) / 10;
    const startSoc = 78;
    const endSoc = Math.round((startSoc - socDrop) * 10) / 10;
    const rangeLost = Math.round(kwh * 6.85 * 10) / 10;
    const rate = Math.round((socDrop / (hours / 24)) * 10) / 10;
    history.push({
      id: 497 - i,
      started_at: new Date(startMs).toISOString(),
      ended_at: new Date(startMs + durS * 1000).toISOString(),
      lat: place.lat,
      lon: place.lon,
      place_name: place.name,
      start_soc: startSoc,
      end_soc: endSoc,
      start_energy_kwh: 58.1,
      end_energy_kwh: Math.round((58.1 - kwh) * 10) / 10,
      energy_lost_kwh: kwh,
      start_rated_range_km: 400.0,
      end_rated_range_km: Math.round((400.0 - rangeLost) * 10) / 10,
      range_lost_km: rangeLost,
      duration_s: durS,
      drain_pct_per_day: rate,
      sentry_minutes: cause === 'sentry' ? Math.round(hours * 60) : 0,
      hvac_minutes: cause === 'climate' ? 35 : cause === 'overheat_protection' ? 24 : 0,
      overheat_protect_active: cause === 'overheat_protection',
      low_confidence: cause === 'standby' && i % 2 === 0,
      likely_cause: cause,
      status: 'closed',
      sentry_events_count: cause === 'sentry' && i % 3 === 0 ? 1 : 0,
    });
  }
  return [...recent, ...history];
}

/** Deterministic mock Sentry Aware / Panic events linked to recent parking sessions. */
function buildSentry(now: number): SentryEvent[] {
  const minMs = 60_000;
  const hourMs = 3_600_000;
  const dayMs = 86_400_000;
  return [
    {
      id: 906,
      ts: new Date(now - 38 * minMs).toISOString(),
      kind: 'panic',
      prev_state: 'Aware',
      state: 'Panic',
      lat: 40.415,
      lon: -3.71,
      parking_session_id: 501,
    },
    {
      id: 905,
      ts: new Date(now - 2.4 * hourMs).toISOString(),
      kind: 'aware',
      prev_state: 'Armed',
      state: 'Aware',
      lat: 40.415,
      lon: -3.71,
      parking_session_id: 501,
    },
    {
      id: 904,
      ts: new Date(now - 1.05 * dayMs).toISOString(),
      kind: 'aware',
      prev_state: 'Armed',
      state: 'Aware',
      lat: 40.4388,
      lon: -3.677,
      parking_session_id: 500,
    },
    {
      id: 903,
      ts: new Date(now - 1.12 * dayMs).toISOString(),
      kind: 'aware',
      prev_state: 'Armed',
      state: 'Aware',
      lat: 40.4388,
      lon: -3.677,
      parking_session_id: 500,
    },
    {
      id: 902,
      ts: new Date(now - 1.18 * dayMs).toISOString(),
      kind: 'panic',
      prev_state: 'Aware',
      state: 'Panic',
      lat: 40.4388,
      lon: -3.677,
      parking_session_id: 500,
    },
    {
      id: 901,
      ts: new Date(now - 2.55 * dayMs).toISOString(),
      kind: 'aware',
      prev_state: 'Armed',
      state: 'Aware',
      lat: 40.4295,
      lon: -3.6838,
      parking_session_id: 499,
    },
  ];
}

/** Deterministic PRNG (mulberry32) so mock trip routes stay reproducible for screenshots. */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Generate a realistic, deterministic street-like route between a mock trip's start and end
 * coordinates (40..120 points, smooth turns + curves, starting at start and ending at exact end).
 */
function generateMockTripRoute(trip: Trip): TripRoute {
  if (trip.start_lat === null || trip.start_lon === null || trip.end_lat === null || trip.end_lon === null) {
    return { trip_id: trip.id, points: [] };
  }

  const rand = seededRandom(trip.id * 2654435761 + 17);
  const startLon = trip.start_lon;
  const startLat = trip.start_lat;
  const endLon = trip.end_lon;
  const endLat = trip.end_lat;
  const dLon = endLon - startLon;
  const dLat = endLat - startLat;
  const span = Math.hypot(dLon, dLat) || 0.02;
  // Perpendicular unit vector for natural road offsets (capped to stay within a few km).
  const perpLon = -dLat / span;
  const perpLat = dLon / span;
  const lateralCap = Math.min(span * 0.28, 0.022);

  // Create 4 intermediate road waypoints with deliberate street-style bends and turns.
  const turnSign = rand() > 0.5 ? 1 : -1;
  const waypointFracs = [0.18, 0.42, 0.68, 0.86];
  const waypointOffsets = [
    turnSign * lateralCap * (0.45 + rand() * 0.35),
    turnSign * lateralCap * (0.85 + rand() * 0.25),
    -turnSign * lateralCap * (0.2 + rand() * 0.35),
    -turnSign * lateralCap * (0.1 + rand() * 0.2),
  ];

  const anchors: [number, number][] = [[startLon, startLat]];
  for (let i = 0; i < waypointFracs.length; i++) {
    const f = waypointFracs[i] ?? 0.5;
    const off = waypointOffsets[i] ?? 0;
    anchors.push([startLon + dLon * f + perpLon * off, startLat + dLat * f + perpLat * off]);
  }
  anchors.push([endLon, endLat]);

  // Target 48..108 total points depending on trip distance (within 40..120).
  const distKm = trip.distance_km ?? 20;
  const totalPoints = Math.max(48, Math.min(108, Math.round(44 + distKm * 0.9)));
  const startSec = Math.floor(Date.parse(trip.started_at) / 1000);
  const endSec = trip.ended_at ? Math.floor(Date.parse(trip.ended_at) / 1000) : startSec + totalPoints * 10;
  const durSec = Math.max(totalPoints, endSec - startSec);

  const segments = anchors.length - 1;
  const points: [number, number, number][] = [];

  // Catmull-Rom interpolation across anchor waypoints for smooth street curves with clear turns.
  for (let i = 0; i < totalPoints; i++) {
    const u = i / (totalPoints - 1);
    const ts = startSec + Math.round(u * durSec);
    if (i === 0) {
      points.push([Number(startLon.toFixed(6)), Number(startLat.toFixed(6)), ts]);
      continue;
    }
    if (i === totalPoints - 1) {
      points.push([Number(endLon.toFixed(6)), Number(endLat.toFixed(6)), ts]);
      continue;
    }
    const scaled = u * segments;
    const seg = Math.min(segments - 1, Math.floor(scaled));
    const t = scaled - seg;
    const firstAnchor: [number, number] = [startLon, startLat];
    const lastAnchor: [number, number] = [endLon, endLat];
    const p0 = anchors[Math.max(0, seg - 1)] ?? firstAnchor;
    const p1 = anchors[seg] ?? firstAnchor;
    const p2 = anchors[seg + 1] ?? lastAnchor;
    const p3 = anchors[Math.min(anchors.length - 1, seg + 2)] ?? p2;

    const t2 = t * t;
    const t3 = t2 * t;
    const lon =
      0.5 *
      (2 * p1[0] +
        (-p0[0] + p2[0]) * t +
        (2 * p0[0] - 5 * p1[0] + 4 * p2[0] - p3[0]) * t2 +
        (-p0[0] + 3 * p1[0] - 3 * p2[0] + p3[0]) * t3);
    const lat =
      0.5 *
      (2 * p1[1] +
        (-p0[1] + p2[1]) * t +
        (2 * p0[1] - 5 * p1[1] + 4 * p2[1] - p3[1]) * t2 +
        (-p0[1] + 3 * p1[1] - 3 * p2[1] + p3[1]) * t3);
    points.push([Number(lon.toFixed(6)), Number(lat.toFixed(6)), ts]);
  }

  return { trip_id: trip.id, points };
}

/** Deterministic mock Tesla Fleet API monthly usage (~$0.60 = 6% of the $10 credit). */
function buildUsage(now: number, empty: boolean): TeslaUsage {
  const d = new Date(now);
  const month = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  if (empty) {
    return {
      month,
      streaming_signals: 0,
      commands: 0,
      data_requests: 0,
      wakes: 0,
      as_of: d.toISOString(),
    };
  }
  return {
    month,
    streaming_signals: 81_000, // $0.54
    commands: 10, // $0.01
    data_requests: 5, // $0.01
    wakes: 2, // $0.04 -> total $0.60 = 6%
    as_of: d.toISOString(),
  };
}

const MOCK_ROUTE_PATH_RE = /^\/trips\/([^/]+)\/route$/;

export function createMockUpstream(options: { empty?: boolean; scenario?: MockScenario } = {}): Server {
  const scenario: MockScenario = options.scenario ?? 'parked';
  return createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://mock');
    const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 100, 1), 1000);
    const now = Date.now();
    const delta = now - 60_000 - newest; // newest signal = 1 min ago

    // The driving scenario needs a trip in progress, e.g. to share it "until this trip ends".
    const mockTrips = (): Trip[] => {
      const trips = buildTrips(delta);
      const last = trips[0];
      if (scenario !== 'driving' || !last) return trips;
      const started_at = new Date(now - 20 * 60_000).toISOString();
      return [{ ...last, id: 1000, started_at, ended_at: null, status: 'open' }, ...trips];
    };

    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method !== 'GET') return send(405, { error: 'method not allowed' });

    const routeMatch = MOCK_ROUTE_PATH_RE.exec(url.pathname);
    if (routeMatch) {
      const rawId = routeMatch[1] ?? '';
      if (!/^[1-9]\d*$/.test(rawId)) return send(400, { error: 'bad_request' });
      const id = Number(rawId);
      if (!Number.isSafeInteger(id) || id <= 0) return send(400, { error: 'bad_request' });
      if (options.empty) return send(404, { error: 'not_found' });
      const trip = mockTrips().find((t) => t.id === id);
      if (!trip) return send(404, { error: 'not_found' });
      return send(200, generateMockTripRoute(trip));
    }

    switch (url.pathname) {
      case '/health':
        return send(200, {
          ok: true,
          events: 12345,
          trips: options.empty ? 0 : tripsFixture.trips.length,
          charges: options.empty ? 0 : chargesFixture.charges.length,
          latest_event_ts: new Date(now - 60_000).toISOString(),
          expected_vin: VIN,
        });
      case '/latest':
        return send(200, buildLatest(delta, now, scenario));
      case '/trips':
        return send(200, { vin: VIN, trips: options.empty ? [] : mockTrips().slice(0, limit) });
      case '/charges':
        return send(200, { vin: VIN, charges: options.empty ? [] : buildCharges(delta).slice(0, limit) });
      case '/alerts': {
        const body: AlertsResponse = {
          vin: VIN,
          alerts: options.empty ? [] : buildAlerts(now).slice(0, limit),
        };
        return send(200, body);
      }
      case '/battery': {
        const body: BatteryResponse = {
          vin: VIN,
          days: options.empty ? [] : generateBatteryDays(limit, now),
        };
        return send(200, body);
      }
      case '/parking': {
        const body: ParkingResponse = {
          vin: VIN,
          sessions: options.empty ? [] : buildParking(now).slice(0, limit),
        };
        return send(200, body);
      }
      case '/sentry': {
        const body: SentryResponse = {
          vin: VIN,
          events: options.empty ? [] : buildSentry(now).slice(0, limit),
        };
        return send(200, body);
      }
      case '/events': {
        const signal = url.searchParams.get('signal') ?? '';
        const body: EventsResponse = { vin: VIN, events: options.empty ? [] : generateEvents(signal, limit, now) };
        return send(200, body);
      }
      case '/stats':
        return send(200, { events: 12345, open_trips: scenario === 'driving' ? 1 : 0, open_charges: 0 });
      case '/usage':
        return send(200, buildUsage(now, Boolean(options.empty)));
      default:
        return send(404, { error: 'not found' });
    }
  });
}

if (import.meta.main) {
  const port = Number(process.env.MOCK_PORT ?? 8797);
  const empty = process.env.MOCK_EMPTY === '1';
  const scenario: MockScenario = process.env.MOCK_SCENARIO === 'driving' ? 'driving' : 'parked';
  createMockUpstream({ empty, scenario }).listen(port, '127.0.0.1', () => {
    process.stdout.write(
      `mock upstream on http://127.0.0.1:${port}${empty ? ' (empty)' : ''} [scenario=${scenario}]\n`,
    );
  });
}
