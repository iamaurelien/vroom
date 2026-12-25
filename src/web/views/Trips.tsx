import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  matchParkingPlace,
  matchPlace,
  matchSentryPlace,
  placeDisplayName,
  resolvePlaceLabel,
  resolveTripPlaceLabels,
} from '../../shared/places.ts';
import type { ParkingCause, ParkingSession, SentryEvent, SentryEventKind, Trip } from '../../shared/upstream-types.ts';
import { apiGet, apiGetTripRoute } from '../api.ts';
import { HapticButton } from '../components/Haptic.tsx';
import { PlaceFormSheet } from '../components/PlaceFormSheet.tsx';
import { PlaceIcon } from '../components/PlaceIcon.tsx';
import { PullToRefresh } from '../components/PullToRefresh.tsx';
import { TripFiltersSheet } from '../components/TripFiltersSheet.tsx';
import {
  Badge,
  type BadgeTone,
  EmptyState,
  ErrorState,
  FiltersButton,
  RefreshButton,
  RelativeTime,
  SegmentedControl,
  Skeleton,
} from '../components/Ui.tsx';
import { hasAnyAssistedDriving, parkingCauseLabel } from '../lib/aggregate.ts';
import { formatCrossBorderLabel, indexTripCountries } from '../lib/country.ts';
import {
  durationMs,
  formatDate,
  formatDateTime,
  formatDuration,
  formatMinutes,
  formatNumber,
  formatTime,
  MISSING,
} from '../lib/format.ts';
import { useT } from '../lib/i18n.tsx';
import { DARK_STYLE_URL, TRAIL_COLOR } from '../lib/map.ts';
import maplibregl, { markerElement } from '../lib/maplibre.ts';
import { useSettings } from '../lib/settings-context.tsx';
import {
  activeFilterCount,
  DEFAULT_TRIP_FILTERS,
  filterAndSortTrips,
  hasActiveFilters,
  parseTripFilters,
  serializeTripFilters,
  type TripFilters,
} from '../lib/trip-filters.ts';
import { buildTripRouteGeometry, type LngLat, parseRoutePoints, type TripRouteGeometry } from '../lib/trip-route.ts';
import { usePolling } from '../lib/use-polling.ts';
import { navigate, ROUTES, type RoutePath, useLocationSearch } from '../router.ts';

type ActivitySegment = 'drives' | 'parking' | 'sentry';
type SentryFilter = 'all' | SentryEventKind;

const SEGMENT_OPTIONS: { value: ActivitySegment; labelKey: 'trips.drives' | 'trips.parking' | 'trips.sentry' }[] = [
  { value: 'drives', labelKey: 'trips.drives' as const },
  { value: 'parking', labelKey: 'trips.parking' as const },
  { value: 'sentry', labelKey: 'trips.sentry' as const },
];

const SENTRY_FILTER_OPTIONS: {
  value: SentryFilter;
  labelKey: 'trips.sentryAll' | 'trips.sentryPanic' | 'trips.sentryAware';
}[] = [
  { value: 'all', labelKey: 'trips.sentryAll' as const },
  { value: 'panic', labelKey: 'trips.sentryPanic' as const },
  { value: 'aware', labelKey: 'trips.sentryAware' as const },
];

function segmentForRoute(route: RoutePath): ActivitySegment {
  if (route === ROUTES.parking) return 'parking';
  if (route === ROUTES.sentry) return 'sentry';
  return 'drives';
}

function routeForSegment(seg: ActivitySegment): RoutePath {
  if (seg === 'parking') return ROUTES.parking;
  if (seg === 'sentry') return ROUTES.sentry;
  return ROUTES.trips;
}

function causeTone(cause: ParkingCause | null): BadgeTone {
  switch (cause) {
    case 'sentry':
      return 'warn';
    case 'climate':
      return 'info';
    case 'overheat_protection':
      return 'danger';
    default:
      return 'neutral';
  }
}

const TRIP_ROUTE_CACHE_MAX = 100;
const tripRouteCache = new Map<number, LngLat[]>();

function setCachedRoute(tripId: number, coords: LngLat[]): void {
  if (tripRouteCache.has(tripId)) tripRouteCache.delete(tripId);
  tripRouteCache.set(tripId, coords);
  if (tripRouteCache.size > TRIP_ROUTE_CACHE_MAX) {
    const oldest = tripRouteCache.keys().next().value;
    if (oldest !== undefined) tripRouteCache.delete(oldest);
  }
}

const EMPTY_FEATURE_COLLECTION = {
  type: 'FeatureCollection' as const,
  features: [],
};

function TripMiniMap({ trip }: { trip: Trip }) {
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = ref.current;
    const { start_lat: startLat, start_lon: startLon, end_lat: endLat, end_lon: endLon } = trip;
    if (!el || startLat === null || startLon === null) return;

    // MapLibre order is [lng, lat].
    const start: LngLat = [startLon, startLat];
    const end: LngLat | null = endLat !== null && endLon !== null ? [endLon, endLat] : null;
    const destLat = trip.dest_lat ?? null;
    const destLon = trip.dest_lon ?? null;
    const dest: LngLat | null = destLat !== null && destLon !== null ? [destLon, destLat] : null;
    const isOpen = trip.status === 'open';

    const cached = !isOpen ? (tripRouteCache.get(trip.id) ?? null) : null;
    let geometry: TripRouteGeometry = buildTripRouteGeometry({
      start,
      end,
      dest,
      routeCoords: cached,
      isOpen,
    });

    const map = new maplibregl.Map({
      container: el,
      style: DARK_STYLE_URL,
      center: start,
      zoom: 13,
      interactive: false,
      attributionControl: false,
    });

    new maplibregl.Marker({ element: markerElement('trip-marker trip-marker--start') }).setLngLat(start).addTo(map);
    if (end) {
      new maplibregl.Marker({ element: markerElement('trip-marker trip-marker--end') }).setLngLat(end).addTo(map);
    }
    if (dest) {
      new maplibregl.Marker({ element: markerElement('trip-marker trip-marker--dest') }).setLngLat(dest).addTo(map);
    }

    let loaded = false;
    let cancelled = false;

    const frameTrip = () => {
      if (!loaded || !geometry.bounds) return;
      const [[minLon, minLat], [maxLon, maxLat]] = geometry.bounds;
      if (minLon === maxLon && minLat === maxLat) return;
      const bounds = new maplibregl.LngLatBounds([minLon, minLat], [maxLon, maxLat]);
      const camera = map.cameraForBounds(bounds, { padding: 22, maxZoom: 16 });
      if (camera) map.jumpTo(camera);
    };

    const syncLayers = () => {
      if (!loaded) return;
      const data = geometry.feature ?? EMPTY_FEATURE_COLLECTION;
      const existing = map.getSource('trip') as maplibregl.GeoJSONSource | undefined;
      if (existing) {
        existing.setData(data);
      } else {
        map.addSource('trip', { type: 'geojson', data });
        map.addLayer({
          id: 'trip-route-casing',
          type: 'line',
          source: 'trip',
          layout: { 'line-join': 'round', 'line-cap': 'round', visibility: 'none' },
          paint: { 'line-color': '#061312', 'line-width': 5.5, 'line-opacity': 0.85 },
        });
        map.addLayer({
          id: 'trip-route-line',
          type: 'line',
          source: 'trip',
          layout: { 'line-join': 'round', 'line-cap': 'round', visibility: 'none' },
          paint: { 'line-color': TRAIL_COLOR, 'line-width': 3, 'line-opacity': 0.95 },
        });
        map.addLayer({
          id: 'trip-fallback-line',
          type: 'line',
          source: 'trip',
          layout: { 'line-join': 'round', 'line-cap': 'round', visibility: 'none' },
          paint: { 'line-color': TRAIL_COLOR, 'line-width': 2.5, 'line-opacity': 0.85, 'line-dasharray': [5, 5] },
        });
      }

      const showRoute = geometry.mode === 'route' ? 'visible' : 'none';
      const showFallback = geometry.mode === 'fallback' ? 'visible' : 'none';
      map.setLayoutProperty('trip-route-casing', 'visibility', showRoute);
      map.setLayoutProperty('trip-route-line', 'visibility', showRoute);
      map.setLayoutProperty('trip-fallback-line', 'visibility', showFallback);
      frameTrip();
    };

    map.on('load', () => {
      loaded = true;
      syncLayers();
      map.on('resize', frameTrip);
    });

    let controller: AbortController | null = null;
    if (!isOpen && cached === null) {
      controller = new AbortController();
      apiGetTripRoute(trip.id, controller.signal)
        .then((res) => {
          if (cancelled) return;
          const coords = parseRoutePoints(res.points);
          setCachedRoute(trip.id, coords);
          geometry = buildTripRouteGeometry({ start, end, dest, routeCoords: coords, isOpen: false });
          syncLayers();
        })
        .catch(() => {
          // Quietly keep the dashed straight-line fallback on fetch failure or abort.
        });
    }

    const raf = requestAnimationFrame(() => map.resize());
    return () => {
      cancelled = true;
      controller?.abort();
      cancelAnimationFrame(raf);
      map.remove();
    };
  }, [trip]);

  return <div ref={ref} class="mini-map" />;
}

function SentryMiniMap({ event }: { event: SentryEvent }) {
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el || event.lat === null || event.lon === null) return;
    const center: [number, number] = [event.lon, event.lat];
    const map = new maplibregl.Map({
      container: el,
      style: DARK_STYLE_URL,
      center,
      zoom: 15,
      interactive: false,
      attributionControl: false,
    });
    const cls = event.kind === 'panic' ? 'sentry-marker sentry-marker--panic' : 'sentry-marker sentry-marker--aware';
    const pinEl = markerElement(cls, 'sentry-marker__halo', 'sentry-marker__dot');
    const dot = pinEl.querySelector('.sentry-marker__dot');
    if (dot) dot.textContent = '!';
    new maplibregl.Marker({ element: pinEl }).setLngLat(center).addTo(map);
    const raf = requestAnimationFrame(() => map.resize());
    return () => {
      cancelAnimationFrame(raf);
      map.remove();
    };
  }, [event]);

  return <div ref={ref} class="mini-map" />;
}

interface ActivityBundle {
  trips: Trip[];
  parking: ParkingSession[];
  sentry: SentryEvent[];
}

async function fetchActivityBundle(signal: AbortSignal): Promise<ActivityBundle> {
  const [tripsRes, parkingRes, sentryRes] = await Promise.all([
    apiGet('trips', { limit: 1000 }, signal),
    apiGet('parking', { limit: 200 }, signal).catch(() => ({ vin: '', sessions: [] })),
    apiGet('sentry', { limit: 200 }, signal).catch(() => ({ vin: '', events: [] })),
  ]);
  return {
    trips: tripsRes.trips,
    parking: parkingRes.sessions,
    sentry: sentryRes.events,
  };
}

export function TripsView({ route = ROUTES.trips }: { route?: RoutePath }) {
  const t = useT();
  const { settings, places } = useSettings();
  const search = useLocationSearch();
  const { data, error, loading, refresh } = usePolling(fetchActivityBundle, 0);

  const segment = segmentForRoute(route);
  const queryParams = useMemo(() => new URLSearchParams(search), [search]);
  const highlightedEventId = useMemo(() => {
    const raw = queryParams.get('event');
    const n = raw ? Number(raw) : Number.NaN;
    return Number.isInteger(n) && n > 0 ? n : null;
  }, [queryParams]);
  const parkingFilterId = useMemo(() => {
    const raw = queryParams.get('parking');
    const n = raw ? Number(raw) : Number.NaN;
    return Number.isInteger(n) && n > 0 ? n : null;
  }, [queryParams]);

  // undefined = initial load (auto-expand newest trip with coordinates); null = user collapsed all.
  const [expandedTripId, setExpandedTripId] = useState<number | null | undefined>(undefined);
  const [expandedSentryId, setExpandedSentryId] = useState<number | null>(null);
  const [sentryFilter, setSentryFilter] = useState<SentryFilter>('all');
  const [activityPlaceFilter, setActivityPlaceFilter] = useState<number | 'all'>('all');
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [placeFormCoords, setPlaceFormCoords] = useState<{ lat: number; lon: number } | null>(null);

  useEffect(() => {
    if (highlightedEventId !== null) {
      setExpandedSentryId(highlightedEventId);
      setSentryFilter('all');
      setActivityPlaceFilter('all');
    }
  }, [highlightedEventId]);

  useEffect(() => {
    if (activityPlaceFilter !== 'all' && !places.some((p) => p.id === activityPlaceFilter)) {
      setActivityPlaceFilter('all');
    }
  }, [activityPlaceFilter, places]);

  const trips = data?.trips ?? [];
  const parking = data?.parking ?? [];
  const sentryEvents = data?.sentry ?? [];
  const showAssisted = useMemo(() => hasAnyAssistedDriving(trips), [trips]);
  const homeLabel = t('common.home');

  const filters = useMemo(
    () => (segment === 'drives' ? parseTripFilters(search) : DEFAULT_TRIP_FILTERS),
    [segment, search],
  );
  const countryIndex = useMemo(() => indexTripCountries(trips), [trips]);
  const visibleTrips = useMemo(
    () => (segment === 'drives' ? filterAndSortTrips(trips, filters, { settings, places, countryIndex }) : trips),
    [segment, trips, filters, settings, places, countryIndex],
  );
  const filterCount = useMemo(() => activeFilterCount(filters), [filters]);
  const filtersActive = hasActiveFilters(filters);
  const canClearFilters = filtersActive || filters.sort !== 'newest';

  const updateFilters = (next: TripFilters) => {
    const qs = serializeTripFilters(next, segment === 'drives' ? search : '');
    navigate(`${ROUTES.trips}${qs}`, true, false);
  };

  const parkingById = useMemo(() => {
    const m = new Map<number, ParkingSession>();
    for (const p of parking) m.set(p.id, p);
    return m;
  }, [parking]);

  const defaultExpandedTripId = visibleTrips.find((tr) => tr.start_lat !== null && tr.start_lon !== null)?.id ?? null;
  const activeExpandedTripId = expandedTripId === undefined ? defaultExpandedTripId : expandedTripId;

  const filteredParking = useMemo(() => {
    if (activityPlaceFilter === 'all') return parking;
    return parking.filter((session) => matchParkingPlace(session, places)?.id === activityPlaceFilter);
  }, [parking, places, activityPlaceFilter]);

  const filteredSentry = useMemo(() => {
    return sentryEvents.filter((ev) => {
      if (sentryFilter !== 'all' && ev.kind !== sentryFilter) return false;
      if (parkingFilterId !== null && ev.parking_session_id !== parkingFilterId) return false;
      if (activityPlaceFilter !== 'all' && matchSentryPlace(ev, places)?.id !== activityPlaceFilter) return false;
      return true;
    });
  }, [sentryEvents, sentryFilter, parkingFilterId, activityPlaceFilter, places]);

  const parkingSummary = useMemo(() => {
    let kwh = 0;
    let rangeKm = 0;
    for (const s of filteredParking) {
      if (typeof s.energy_lost_kwh === 'number') kwh += s.energy_lost_kwh;
      if (typeof s.range_lost_km === 'number') rangeKm += s.range_lost_km;
    }
    return {
      count: filteredParking.length,
      kwh: Math.round(kwh * 10) / 10,
      rangeKm: Math.round(rangeKm),
    };
  }, [filteredParking]);

  const placeLabelFor = (
    lat: number | null,
    lon: number | null,
    locality: string | null | undefined,
    fallbackName: string | null,
  ): string => {
    return (
      resolvePlaceLabel(matchPlace(lat, lon, places), homeLabel, locality, fallbackName) ?? t('trips.parkedLocation')
    );
  };

  const title =
    segment === 'parking' ? t('trips.parking') : segment === 'sentry' ? t('trips.sentry') : t('trips.title');
  const drivesSubtitle =
    filtersActive || visibleTrips.length !== trips.length
      ? t('trips.countOf', { shown: visibleTrips.length, total: trips.length })
      : t('trips.countAll', { total: trips.length });
  const parkingKwh = formatNumber(parkingSummary.kwh, 'kWh', 1);
  const subtitle = !data
    ? t('trips.history')
    : segment === 'drives'
      ? drivesSubtitle
      : segment === 'parking'
        ? parkingSummary.count === 1
          ? t('trips.parkingSubtitleOne', { kwh: parkingKwh })
          : t('trips.parkingSubtitle', { count: parkingSummary.count, kwh: parkingKwh })
        : filteredSentry.length === 1
          ? t('trips.sentrySubtitleOne')
          : t('trips.sentrySubtitle', { count: filteredSentry.length });

  return (
    <PullToRefresh onRefresh={refresh} refreshing={loading && Boolean(data)}>
      <div class="view view--enter">
        <header class="view-header">
          <div class="view-header__main">
            <h1>{title}</h1>
            <div class="view-subtitle num">
              <span>{subtitle}</span>
              {segment === 'drives' && canClearFilters && (
                <>
                  <span class="view-subtitle__dot" aria-hidden="true">
                    ·
                  </span>
                  <HapticButton
                    class="link-btn"
                    onClick={() => updateFilters(DEFAULT_TRIP_FILTERS)}
                    aria-label={t('trips.clearFilters')}
                  >
                    {t('common.clear')}
                  </HapticButton>
                </>
              )}
            </div>
          </div>
          <div class="header-actions">
            {segment === 'drives' && (
              <FiltersButton onClick={() => setFiltersOpen(true)} count={filterCount} expanded={filtersOpen} />
            )}
            <RefreshButton onClick={refresh} spinning={loading} />
          </div>
        </header>

        <div class="activity-toolbar stack-sm">
          <SegmentedControl
            options={SEGMENT_OPTIONS.map((o) => ({ value: o.value, label: t(o.labelKey) }))}
            value={segment}
            onChange={(next) => navigate(routeForSegment(next), true)}
            ariaLabel={t('trips.activitySection')}
          />

          {segment === 'sentry' && data && sentryEvents.length > 0 && (
            <SegmentedControl
              options={SENTRY_FILTER_OPTIONS.map((o) => ({ value: o.value, label: t(o.labelKey) }))}
              value={sentryFilter}
              onChange={setSentryFilter}
              ariaLabel={t('trips.filterSentry')}
            />
          )}

          {data &&
            places.length > 0 &&
            ((segment === 'parking' && parking.length > 0) || (segment === 'sentry' && sentryEvents.length > 0)) && (
              <fieldset class="filter-bar" aria-label={t('places.filterByPlace')}>
                <HapticButton
                  class={
                    activityPlaceFilter === 'all' ? 'chip-btn filter-chip filter-chip--active' : 'chip-btn filter-chip'
                  }
                  aria-pressed={activityPlaceFilter === 'all'}
                  onClick={() => setActivityPlaceFilter('all')}
                >
                  {t('places.allPlaces')}
                </HapticButton>
                {places.map((p) => {
                  const active = activityPlaceFilter === p.id;
                  return (
                    <HapticButton
                      key={p.id}
                      class={active ? 'chip-btn filter-chip filter-chip--active' : 'chip-btn filter-chip'}
                      aria-pressed={active}
                      onClick={() => setActivityPlaceFilter(active ? 'all' : p.id)}
                    >
                      <PlaceIcon icon={p.icon} size={14} />
                      <span>{placeDisplayName(p, homeLabel)}</span>
                    </HapticButton>
                  );
                })}
              </fieldset>
            )}

          {segment === 'sentry' && parkingFilterId !== null && (
            <div class="hint-banner">
              <span>{t('trips.showingParkingSentry')}</span>
              <HapticButton class="hint-banner__cta" onClick={() => navigate(ROUTES.sentry, true)}>
                {t('common.any')}
              </HapticButton>
            </div>
          )}
        </div>

        {loading && !data && (
          <div class="stack">
            <Skeleton height={116} />
            <Skeleton height={116} />
            <Skeleton height={116} />
          </div>
        )}

        {error && !data && <ErrorState message={t('trips.loadError')} onRetry={refresh} />}

        {/* Drives segment */}
        {data && segment === 'drives' && trips.length === 0 && (
          <EmptyState title={t('trips.noTrips')} description={t('trips.noTripsDesc')} />
        )}

        {data && segment === 'drives' && trips.length > 0 && visibleTrips.length === 0 && (
          <div class="stack-sm">
            <EmptyState title={t('trips.noMatching')} description={t('trips.noMatchingDesc')} />
            {(filtersActive || filters.sort !== 'newest') && (
              <div class="filter-empty-reset">
                <HapticButton class="btn" onClick={() => updateFilters(DEFAULT_TRIP_FILTERS)}>
                  {t('trips.clearFilters')}
                </HapticButton>
              </div>
            )}
          </div>
        )}

        {data && segment === 'drives' && visibleTrips.length > 0 && (
          <div class="stack">
            {visibleTrips.map((trip) => {
              const dur = durationMs(trip.started_at, trip.ended_at);
              const socUsed =
                trip.start_soc !== null && trip.end_soc !== null
                  ? Math.round((trip.start_soc - trip.end_soc) * 10) / 10
                  : null;
              const hasCoords = trip.start_lat !== null && trip.start_lon !== null;
              const hasEndCoords = trip.end_lat !== null && trip.end_lon !== null;
              const isOpen = activeExpandedTripId === trip.id;
              const hasAssisted = typeof trip.assisted_km === 'number' && Number.isFinite(trip.assisted_km);
              const crossBorder = formatCrossBorderLabel(countryIndex.get(trip.id));

              const {
                startPlace,
                endPlace,
                startLabel: startName,
                endLabel: endName,
              } = resolveTripPlaceLabels(trip, places, homeLabel);

              let primaryTitle: string;
              let showDateInTimeRow = false;
              let destSubtitle: string | null = null;
              if (startName && endName) {
                primaryTitle = `${startName} → ${endName}`;
                showDateInTimeRow = true;
                if (trip.dest_name && trip.dest_name.toLowerCase() !== endName.toLowerCase()) {
                  destSubtitle = trip.dest_name;
                }
              } else if (startName) {
                primaryTitle = t('trips.fromPlace', { place: startName });
                showDateInTimeRow = true;
                if (trip.dest_name) destSubtitle = trip.dest_name;
              } else if (endName) {
                primaryTitle = t('trips.toPlace', { place: endName });
                showDateInTimeRow = true;
                if (trip.dest_name && trip.dest_name.toLowerCase() !== endName.toLowerCase()) {
                  destSubtitle = trip.dest_name;
                }
              } else if (trip.dest_name) {
                primaryTitle = trip.dest_name;
                showDateInTimeRow = true;
              } else {
                primaryTitle = formatDate(trip.started_at);
              }

              const canSaveStart = hasCoords && !startPlace;
              const canSaveArrival = hasEndCoords && !endPlace;

              return (
                <article key={trip.id} class="card list-card">
                  <button
                    type="button"
                    class="list-card__btn"
                    disabled={!hasCoords}
                    aria-expanded={hasCoords ? isOpen : undefined}
                    onClick={() => hasCoords && setExpandedTripId(isOpen ? null : trip.id)}
                  >
                    <div class="list-card__top">
                      <div>
                        <div class="list-card__date">{primaryTitle}</div>
                        <div class="list-card__time">
                          {showDateInTimeRow ? `${formatDate(trip.started_at)} · ` : ''}
                          {formatTime(trip.started_at)} →{' '}
                          {trip.ended_at ? formatTime(trip.ended_at) : t('trips.inProgress')}
                        </div>
                        {destSubtitle && <div class="list-card__dest-sub">{destSubtitle}</div>}
                      </div>
                      <div class="list-card__right">
                        <span class="list-card__primary num">{formatNumber(trip.distance_km, 'km', 1)}</span>
                        <div class="list-card__badges">
                          {crossBorder && <Badge tone="info">{crossBorder}</Badge>}
                          {typeof trip.wh_per_km === 'number' && (
                            <Badge tone="neutral">{formatNumber(trip.wh_per_km, t('trips.whKm'), 0)}</Badge>
                          )}
                          {showAssisted && hasAssisted && typeof trip.assisted_pct === 'number' && (
                            <Badge tone="accent">
                              {t('trips.assistedPct', { pct: formatNumber(trip.assisted_pct, '%', 0) })}
                            </Badge>
                          )}
                          {trip.status === 'open' && <Badge tone="ok">{t('trips.inProgress')}</Badge>}
                        </div>
                      </div>
                    </div>

                    <div class="list-card__metrics num">
                      <span>
                        {t('trips.duration')} {formatDuration(dur)}
                      </span>
                      <span>
                        {t('trips.battery')}{' '}
                        {trip.start_soc !== null && trip.end_soc !== null
                          ? `${formatNumber(trip.start_soc, '%', 0)}→${formatNumber(trip.end_soc, '%', 0)}${socUsed !== null ? ` (-${formatNumber(socUsed, '%', 0)})` : ''}`
                          : MISSING}
                      </span>
                      {typeof trip.energy_used_kwh === 'number' && (
                        <span>
                          {t('trips.energy')} {formatNumber(trip.energy_used_kwh, 'kWh', 1)}
                        </span>
                      )}
                      {showAssisted && hasAssisted && (
                        <span>
                          {t('trips.assisted')} {formatNumber(trip.assisted_km, 'km', 1)}
                          {typeof trip.assisted_pct === 'number' ? ` (${formatNumber(trip.assisted_pct, '%', 0)})` : ''}
                        </span>
                      )}
                      {showAssisted && !hasAssisted && trip.assisted_reset_detected === 1 && (
                        <span>{t('trips.assistedUnknown')}</span>
                      )}
                      <span>
                        {t('trips.speed')}{' '}
                        {typeof trip.avg_speed_kmh === 'number'
                          ? `${t('trips.avgShort')} ${formatNumber(trip.avg_speed_kmh, 'km/h', 0)} · ${t('trips.maxShort')} ${formatNumber(trip.max_speed_kmh, 'km/h', 0)}`
                          : `${t('trips.maxShort')} ${formatNumber(trip.max_speed_kmh, 'km/h', 0)}`}
                      </span>
                      {typeof trip.avg_outside_temp_c === 'number' && (
                        <span>
                          {t('trips.outside')} {formatNumber(trip.avg_outside_temp_c, '°C', 1)}
                        </span>
                      )}
                    </div>

                    {hasCoords && (
                      <div class="trip-map-toggle">
                        <span>{isOpen ? t('trips.hideRoute') : t('trips.showRoute')}</span>
                        <svg
                          class={isOpen ? 'trip-map-toggle__icon trip-map-toggle__icon--open' : 'trip-map-toggle__icon'}
                          width="14"
                          height="14"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          stroke-width="2.2"
                          stroke-linecap="round"
                          stroke-linejoin="round"
                          aria-hidden="true"
                        >
                          <polyline points="6 9 12 15 18 9" />
                        </svg>
                      </div>
                    )}
                  </button>
                  {isOpen && hasCoords && (
                    <>
                      <TripMiniMap trip={trip} />
                      {(canSaveStart || canSaveArrival) && (
                        <div class="trip-place-actions">
                          {canSaveStart && trip.start_lat !== null && trip.start_lon !== null && (
                            <HapticButton
                              class="chip-btn"
                              onClick={() =>
                                setPlaceFormCoords({
                                  lat: trip.start_lat as number,
                                  lon: trip.start_lon as number,
                                })
                              }
                            >
                              {t('places.saveStart')}
                            </HapticButton>
                          )}
                          {canSaveArrival && trip.end_lat !== null && trip.end_lon !== null && (
                            <HapticButton
                              class="chip-btn"
                              onClick={() =>
                                setPlaceFormCoords({
                                  lat: trip.end_lat as number,
                                  lon: trip.end_lon as number,
                                })
                              }
                            >
                              {t('places.saveArrival')}
                            </HapticButton>
                          )}
                        </div>
                      )}
                    </>
                  )}
                </article>
              );
            })}
          </div>
        )}

        {/* Parking drain segment */}
        {data && segment === 'parking' && parking.length === 0 && (
          <EmptyState title={t('trips.noParking')} description={t('trips.noParkingDesc')} />
        )}

        {data && segment === 'parking' && parking.length > 0 && filteredParking.length === 0 && (
          <EmptyState title={t('trips.noMatchingParking')} description={t('trips.noMatchingParkingDesc')} />
        )}

        {data && segment === 'parking' && filteredParking.length > 0 && (
          <div class="stack">
            {filteredParking.map((session) => {
              const durMs =
                typeof session.duration_s === 'number'
                  ? session.duration_s * 1000
                  : durationMs(session.started_at, session.ended_at);
              const place = placeLabelFor(session.lat, session.lon, session.locality, session.place_name);
              const cause = session.likely_cause ?? 'standby';

              return (
                <article key={session.id} class="card list-card">
                  <div class="list-card__top">
                    <div>
                      <div class="list-card__date">{place}</div>
                      <div class="list-card__time">
                        {formatDate(session.started_at)} · {formatTime(session.started_at)} →{' '}
                        {session.ended_at ? formatTime(session.ended_at) : t('trips.parkedNow')}
                      </div>
                    </div>
                    <div class="list-card__right">
                      <span class="list-card__primary num">
                        {typeof session.energy_lost_kwh === 'number'
                          ? `-${formatNumber(session.energy_lost_kwh, 'kWh', 1)}`
                          : MISSING}
                      </span>
                      <div class="list-card__badges">
                        <Badge tone={causeTone(cause)}>{parkingCauseLabel(cause)}</Badge>
                        {session.status === 'open' && <Badge tone="ok">{t('trips.parkedNow')}</Badge>}
                        {session.low_confidence && <Badge tone="neutral">{t('trips.estimated')}</Badge>}
                      </div>
                    </div>
                  </div>

                  <div class="list-card__metrics num">
                    <span>
                      {t('trips.duration')} {formatDuration(durMs)}
                    </span>
                    {typeof session.range_lost_km === 'number' && (
                      <span>
                        {t('trips.range')} -{formatNumber(session.range_lost_km, 'km', 1)}
                      </span>
                    )}
                    {typeof session.drain_pct_per_day === 'number' && (
                      <span>
                        {t('trips.rate')} {formatNumber(session.drain_pct_per_day, t('trips.ratePerDay'), 1)}
                      </span>
                    )}
                    {session.start_soc !== null && session.end_soc !== null && (
                      <span>
                        {t('trips.battery')} {formatNumber(session.start_soc, '%', 0)}→
                        {formatNumber(session.end_soc, '%', 0)}
                      </span>
                    )}
                    {session.sentry_minutes >= 1 && (
                      <span>
                        {t('trips.sentry')} {formatMinutes(session.sentry_minutes)}
                      </span>
                    )}
                    {session.hvac_minutes >= 1 && (
                      <span>
                        {session.overheat_protect_active ? t('trips.overheatProtect') : t('trips.climate')}{' '}
                        {formatMinutes(session.hvac_minutes)}
                      </span>
                    )}
                  </div>

                  {session.sentry_events_count > 0 && (
                    <div class="parking-footer">
                      <HapticButton
                        class="chip-btn chip-btn--warn"
                        onClick={() => navigate(`${ROUTES.sentry}?parking=${session.id}`)}
                      >
                        {session.sentry_events_count === 1
                          ? t('trips.sentryEventsOne')
                          : t('trips.sentryEventsOther', { count: session.sentry_events_count })}{' '}
                        →
                      </HapticButton>
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}

        {/* Sentry event log segment */}
        {data && segment === 'sentry' && sentryEvents.length === 0 && (
          <EmptyState title={t('trips.noSentry')} description={t('trips.noSentryDesc')} />
        )}

        {data && segment === 'sentry' && sentryEvents.length > 0 && filteredSentry.length === 0 && (
          <EmptyState title={t('trips.noMatchingSentry')} description={t('trips.noMatchingSentryDesc')} />
        )}

        {data && segment === 'sentry' && filteredSentry.length > 0 && (
          <div class="stack">
            {filteredSentry.map((ev) => {
              const linkedParking = ev.parking_session_id ? parkingById.get(ev.parking_session_id) : undefined;
              const place = placeLabelFor(
                ev.lat,
                ev.lon,
                ev.locality ?? linkedParking?.locality,
                linkedParking?.place_name ?? null,
              );
              const hasCoords = ev.lat !== null && ev.lon !== null;
              const isExpanded = expandedSentryId === ev.id;
              const isHighlighted = highlightedEventId === ev.id;

              return (
                <article key={ev.id} class={`card list-card${isHighlighted ? ' list-card--highlight' : ''}`}>
                  <div class="list-card__top">
                    <div>
                      <div class="list-card__date">{place}</div>
                      <div class="list-card__time">{formatDateTime(ev.ts)}</div>
                    </div>
                    <div class="list-card__right">
                      <div class="list-card__badges">
                        <Badge tone={ev.kind === 'panic' ? 'danger' : 'warn'}>
                          {ev.kind === 'panic' ? t('trips.sentryPanic') : t('trips.sentryAware')}
                        </Badge>
                      </div>
                    </div>
                  </div>

                  <div class="list-card__metrics">
                    <span>
                      <RelativeTime iso={ev.ts} />
                    </span>
                    {ev.prev_state && (
                      <span>
                        {ev.prev_state} → {ev.state}
                      </span>
                    )}
                  </div>

                  {hasCoords && (
                    <div class="sentry-actions">
                      <HapticButton class="link-btn" onClick={() => setExpandedSentryId(isExpanded ? null : ev.id)}>
                        {isExpanded ? t('trips.hideMiniMap') : t('trips.previewLocation')}
                      </HapticButton>
                      <HapticButton class="link-btn" onClick={() => navigate(`${ROUTES.map}?sentry=${ev.id}`)}>
                        {t('trips.jumpToMap')} →
                      </HapticButton>
                    </div>
                  )}

                  {isExpanded && hasCoords && <SentryMiniMap event={ev} />}
                </article>
              );
            })}
          </div>
        )}

        {segment === 'drives' && (
          <TripFiltersSheet
            open={filtersOpen}
            filters={filters}
            trips={trips}
            countryIndex={countryIndex}
            settings={settings}
            places={places}
            showAssisted={showAssisted}
            onApply={(next) => {
              updateFilters(next);
              setFiltersOpen(false);
            }}
            onReset={() => updateFilters(DEFAULT_TRIP_FILTERS)}
            onClose={() => setFiltersOpen(false)}
          />
        )}

        <PlaceFormSheet
          open={Boolean(placeFormCoords)}
          mode="create"
          initialCoords={placeFormCoords}
          onClose={() => setPlaceFormCoords(null)}
        />
      </div>
    </PullToRefresh>
  );
}
