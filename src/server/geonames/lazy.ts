import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { isValidCoords } from '../../shared/places.ts';
import { type Gazetteer, type GazetteerRow, GridGazetteer, MAX_LOCALITY_DISTANCE_M } from './gazetteer.ts';

const CACHE_MAX = 5_000;
/** Slightly more than the cutoff: GridGazetteer applies the exact distance. */
const LAT_SPAN = (MAX_LOCALITY_DISTANCE_M / 111_000) * 1.05;

/**
 * Same answers as GridGazetteer, read from the file when needed. The in-memory grid takes about
 * 200 MB, which one owner can afford and a host with a hundred customers cannot.
 */
export class LazyGazetteer implements Gazetteer {
  readonly size: number;
  readonly #near: StatementSync;
  readonly #cache = new Map<string, string | null>();

  constructor(path: string) {
    const db = new DatabaseSync(path, { readOnly: true });
    this.size = Number((db.prepare('SELECT COUNT(*) AS n FROM p').get() as { n: number }).n);
    this.#near = db.prepare(
      'SELECT name, lat, lon, pop FROM p WHERE lat BETWEEN ? AND ? AND lon BETWEEN ? AND ? ORDER BY id',
    );
  }

  lookupLocality(lat: number | null | undefined, lon: number | null | undefined): string | null {
    if (!isValidCoords(lat, lon) || typeof lon !== 'number') return null;
    const key = `${Math.round(lat * 10_000)},${Math.round(lon * 10_000)}`;
    const cached = this.#cache.get(key);
    if (cached !== undefined) return cached;

    const cos = Math.cos((Math.min(89.9, Math.abs(lat) + LAT_SPAN) * Math.PI) / 180);
    const span = LAT_SPAN / cos;
    // Around the 180° meridian, take the whole band rather than two ranges.
    const wraps = lon - span < -180 || lon + span > 180;
    const rows = this.#near.all(
      lat - LAT_SPAN,
      lat + LAT_SPAN,
      wraps ? -180 : lon - span,
      wraps ? 180 : lon + span,
    ) as unknown as GazetteerRow[];
    const name = new GridGazetteer(rows, 0).lookupLocality(lat, lon);

    if (this.#cache.size >= CACHE_MAX) this.#cache.delete(this.#cache.keys().next().value ?? '');
    this.#cache.set(key, name);
    return name;
  }
}
