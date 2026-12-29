/**
 * Lazy-loaded MapLibre GL bundle + unified raster fallback style matching offline tile cache 100%.
 */

let maplibreglPromise = null;

export async function loadMapLibre() {
  if (typeof window !== 'undefined' && window.maplibregl) return window.maplibregl;
  if (!maplibreglPromise) {
    maplibreglPromise = Promise.all([
      import('maplibre-gl'),
      import('maplibre-gl/dist/maplibre-gl.css'),
    ]).then(([mod]) => {
      const lib = mod.default || mod;
      if (typeof window !== 'undefined') window.maplibregl = lib;
      return lib;
    });
  }
  return maplibreglPromise;
}

export function getUnifiedTileUrl(isDark) {
  const stylePath = isDark ? 'dark_all' : 'light_all';
  return `https://a.basemaps.cartocdn.com/${stylePath}/{z}/{x}/{y}@2x.png`;
}

export function getPrimaryMapStyleUrl(isDark) {
  return isDark
    ? 'https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json'
    : 'https://basemaps.cartocdn.com/gl/positron-gl-style/style.json';
}

export function getUnifiedFallbackRasterStyle(isDark) {
  return {
    version: 8,
    sources: {
      'carto-raster': {
        type: 'raster',
        tiles: [getUnifiedTileUrl(isDark)],
        tileSize: 256,
        attribution: '© OpenStreetMap © CARTO',
      },
    },
    layers: [
      {
        id: 'carto-raster-layer',
        type: 'raster',
        source: 'carto-raster',
        minzoom: 0,
        maxzoom: 20,
      },
    ],
  };
}
