/**
 * Basemap contract of the Map tab and the trip mini-maps.
 *
 * MapLibre GL JS is bundled from npm (no CDN script, so CSP stays `script-src 'self'` and
 * `style-src 'self'`). The style and everything it references (TileJSON, vector tiles, glyph
 * PBFs, sprites) live on a single host, which must also be listed in
 * server/http/security-headers.ts TILE_HOSTS (img-src + connect-src); test/web/map.test.ts
 * fails on drift.
 */
export const DARK_STYLE_URL = 'https://tiles.openfreemap.org/styles/dark';

/**
 * Attribution (OpenFreeMap / OpenMapTiles / OpenStreetMap) comes from the style's TileJSON and is
 * shown by MapLibre's attribution control; nothing to declare here.
 */

/** Brand red for driven routes. MapLibre paint needs a literal; keep in step with --trail in app.css. */
export const TRAIL_COLOR = '#f0431f';

/** Default view when the car position is unknown: Valencia. MapLibre order is [lng, lat], unlike Leaflet. */
export const DEFAULT_CENTER: [number, number] = [-0.3763, 39.4699];
export const DEFAULT_ZOOM = 12;
