import { useEffect, useRef } from 'preact/hooks';
import { isValidCoords, placeCircleGeoJson } from '../../shared/places.ts';
import { DARK_STYLE_URL, DEFAULT_CENTER, DEFAULT_ZOOM, TRAIL_COLOR } from '../lib/map.ts';
import maplibregl, { markerElement } from '../lib/maplibre.ts';

const EMPTY_FC = {
  type: 'FeatureCollection' as const,
  features: [],
};

/**
 * Interactive MapLibre picker for placing a pin and previewing the place radius circle.
 * Reuses the existing OpenFreeMap dark vector style (no new network hosts or CSP changes).
 */
export function PlacePickerMap({
  lat,
  lon,
  radiusM,
  recenterSeq = 0,
  onPick,
}: {
  lat: number | null;
  lon: number | null;
  radiusM: number;
  /** Increment to recenter/fit the camera to the current pin + radius. */
  recenterSeq?: number;
  onPick: (lat: number, lon: number) => void;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const markerRef = useRef<maplibregl.Marker | null>(null);
  const loadedRef = useRef(false);
  const onPickRef = useRef(onPick);
  onPickRef.current = onPick;

  const latestRef = useRef({ lat, lon, radiusM });
  latestRef.current = { lat, lon, radiusM };

  useEffect(() => {
    const el = containerRef.current;
    if (!el || mapRef.current) return;

    const initial = latestRef.current;
    const hasInitial = isValidCoords(initial.lat, initial.lon);
    const center: [number, number] =
      hasInitial && initial.lon !== null && initial.lat !== null ? [initial.lon, initial.lat] : DEFAULT_CENTER;

    const map = new maplibregl.Map({
      container: el,
      style: DARK_STYLE_URL,
      center,
      zoom: hasInitial ? 15 : DEFAULT_ZOOM,
      attributionControl: false,
    });
    map.addControl(new maplibregl.AttributionControl({ compact: true }), 'top-left');
    mapRef.current = map;

    const ensureLayersAndSync = (fitCamera: boolean) => {
      const cur = latestRef.current;
      const valid = isValidCoords(cur.lat, cur.lon) && cur.lat !== null && cur.lon !== null;
      const clampedRadius = Math.max(10, Math.min(10_000, Math.round(cur.radiusM || 150)));

      if (valid) {
        const lngLat: [number, number] = [cur.lon as number, cur.lat as number];
        if (!markerRef.current) {
          markerRef.current = new maplibregl.Marker({
            element: markerElement('place-picker-marker', 'place-picker-marker__dot'),
          })
            .setLngLat(lngLat)
            .addTo(map);
        } else {
          markerRef.current.setLngLat(lngLat);
        }
      } else if (markerRef.current) {
        markerRef.current.remove();
        markerRef.current = null;
      }

      if (!loadedRef.current) return;

      const circle = valid ? placeCircleGeoJson(cur.lat as number, cur.lon as number, clampedRadius) : null;
      const data = circle ? { type: 'FeatureCollection' as const, features: [circle] } : EMPTY_FC;
      const existing = map.getSource('place-radius') as maplibregl.GeoJSONSource | undefined;
      if (existing) {
        existing.setData(data);
      } else {
        map.addSource('place-radius', { type: 'geojson', data });
        map.addLayer({
          id: 'place-radius-fill',
          type: 'fill',
          source: 'place-radius',
          paint: { 'fill-color': TRAIL_COLOR, 'fill-opacity': 0.18 },
        });
        map.addLayer({
          id: 'place-radius-stroke',
          type: 'line',
          source: 'place-radius',
          paint: { 'line-color': TRAIL_COLOR, 'line-width': 2, 'line-opacity': 0.9 },
        });
      }

      if (fitCamera && circle) {
        const ring = circle.geometry.coordinates[0] ?? [];
        if (ring.length > 1) {
          const bounds = new maplibregl.LngLatBounds();
          for (const pt of ring) bounds.extend(pt);
          const camera = map.cameraForBounds(bounds, { padding: 36, maxZoom: 16 });
          if (camera) map.jumpTo(camera);
        }
      }
    };

    map.on('load', () => {
      loadedRef.current = true;
      ensureLayersAndSync(true);
    });

    map.on('click', (e) => {
      const pickedLat = Math.round(e.lngLat.lat * 100_000) / 100_000;
      const pickedLon = Math.round(e.lngLat.lng * 100_000) / 100_000;
      onPickRef.current(pickedLat, pickedLon);
    });

    const raf = requestAnimationFrame(() => map.resize());
    return () => {
      cancelAnimationFrame(raf);
      loadedRef.current = false;
      markerRef.current?.remove();
      markerRef.current = null;
      map.remove();
      mapRef.current = null;
    };
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    const valid = isValidCoords(lat, lon) && lat !== null && lon !== null;
    const clampedRadius = Math.max(10, Math.min(10_000, Math.round(radiusM || 150)));

    if (valid) {
      const lngLat: [number, number] = [lon as number, lat as number];
      if (!markerRef.current) {
        markerRef.current = new maplibregl.Marker({
          element: markerElement('place-picker-marker', 'place-picker-marker__dot'),
        })
          .setLngLat(lngLat)
          .addTo(map);
      } else {
        markerRef.current.setLngLat(lngLat);
      }
    } else if (markerRef.current) {
      markerRef.current.remove();
      markerRef.current = null;
    }

    if (!loadedRef.current) return;
    const circle = valid ? placeCircleGeoJson(lat as number, lon as number, clampedRadius) : null;
    const data = circle ? { type: 'FeatureCollection' as const, features: [circle] } : EMPTY_FC;
    const existing = map.getSource('place-radius') as maplibregl.GeoJSONSource | undefined;
    if (existing) existing.setData(data);
  }, [lat, lon, radiusM]);

  useEffect(() => {
    if (recenterSeq <= 0) return;
    const map = mapRef.current;
    if (!map || !isValidCoords(lat, lon) || lat === null || lon === null) return;
    const clampedRadius = Math.max(10, Math.min(10_000, Math.round(radiusM || 150)));
    const circle = placeCircleGeoJson(lat, lon, clampedRadius);
    const ring = circle.geometry.coordinates[0] ?? [];
    if (ring.length > 1) {
      const bounds = new maplibregl.LngLatBounds();
      for (const pt of ring) bounds.extend(pt);
      const camera = map.cameraForBounds(bounds, { padding: 36, maxZoom: 16 });
      if (camera) {
        map.jumpTo(camera);
        return;
      }
    }
    map.jumpTo({ center: [lon, lat], zoom: 15 });
  }, [recenterSeq]);

  return <div ref={containerRef} class="place-picker-map" />;
}
