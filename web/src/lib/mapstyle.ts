import 'maplibre-gl/dist/maplibre-gl.css';
import * as maplibregl from 'maplibre-gl';
import type { LayerSpecification, StyleSpecification } from 'maplibre-gl';
// MapLibre looks for its worker beside its own module, which a bundler moves. Point it at the emitted file.
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';

maplibregl.setWorkerUrl(workerUrl);

export { maplibregl };

const STYLE_URL = 'https://tiles.openfreemap.org/styles/dark';

/** Keyless raster fallback if the vector style cannot be fetched. */
const FALLBACK: StyleSpecification = {
  version: 8,
  sources: {
    base: {
      type: 'raster',
      tiles: ['a', 'b', 'c', 'd'].map((s) => `https://${s}.basemaps.cartocdn.com/dark_nolabels/{z}/{x}/{y}.png`),
      tileSize: 256,
      maxzoom: 19,
      attribution: '&copy; OpenStreetMap contributors &copy; CARTO',
    },
  },
  layers: [
    { id: 'background', type: 'background', paint: { 'background-color': '#0C0D0F' } },
    { id: 'base', type: 'raster', source: 'base', paint: { 'raster-opacity': 0.55, 'raster-saturation': -1 } },
  ],
};

const DROP = /^(road_oneway|railway|aeroway|building|landcover_wood|landcover_ice|landcover_glacier|highway_path|road_pier|road_area_pier|place_other|water_name)/;

/** Quietens the basemap so it sits behind the routes: app ground colour, dimmer roads and labels, no clutter. */
function restyle(style: StyleSpecification): StyleSpecification {
  const layers: LayerSpecification[] = [];
  for (const layer of style.layers) {
    if (DROP.test(layer.id)) continue;
    const l = structuredClone(layer) as LayerSpecification & { paint?: Record<string, unknown> };
    const paint = (l.paint ??= {});
    if (l.type === 'background') paint['background-color'] = '#0C0D0F';
    else if (l.id === 'water') paint['fill-color'] = '#15181C';
    else if (l.id === 'waterway') paint['line-color'] = '#15181C';
    else if (l.id === 'landuse_park') paint['fill-color'] = '#101311';
    else if (l.id === 'landuse_residential') paint['fill-color'] = '#0F1012';
    else if (l.id === 'highway_minor') paint['line-color'] = '#1A1C1F';
    else if (l.id.endsWith('_casing')) paint['line-color'] = '#2A2D32';
    else if (l.id.endsWith('_inner')) paint['line-color'] = '#17191C';
    else if (l.id.endsWith('_subtle')) paint['line-color'] = '#24272B';
    else if (l.id.startsWith('boundary')) paint['line-color'] = '#2C3036';
    else if (l.type === 'symbol') {
      // Labels only: the place dots come from a sprite we do not need.
      const layout = ((l as { layout?: Record<string, unknown> }).layout ??= {});
      delete layout['icon-image'];
      layout['text-transform'] = 'none';
      paint['text-color'] = l.id.startsWith('highway_name') ? '#4A4E55' : '#7C8189';
      paint['text-halo-color'] = 'rgba(12,13,15,0.85)';
      paint['text-halo-width'] = 1.2;
    }
    layers.push(l);
  }
  return { ...style, layers };
}

let cached: Promise<StyleSpecification> | null = null;

export function loadStyle(): Promise<StyleSpecification> {
  cached ??= (async () => {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 7000);
      const res = await fetch(STYLE_URL, { signal: ctrl.signal });
      clearTimeout(timer);
      if (!res.ok) throw new Error(`style ${res.status}`);
      return restyle((await res.json()) as StyleSpecification);
    } catch (e) {
      console.warn('basemap style unavailable, using fallback', e);
      cached = null; // try the vector style again next time
      return FALLBACK;
    }
  })();
  return cached;
}

/** Creates a map once its container and style are ready. Returns a disposer. */
export function createMap(
  container: HTMLElement,
  options: Partial<maplibregl.MapOptions>,
  ready: (map: maplibregl.Map) => void,
): () => void {
  let map: maplibregl.Map | null = null;
  let gone = false;
  void loadStyle().then((style) => {
    if (gone) return;
    map = new maplibregl.Map({
      container,
      style,
      attributionControl: { compact: true },
      dragRotate: false,
      pitchWithRotate: false,
      touchPitch: false,
      maxPitch: 0,
      fadeDuration: 150,
      ...options,
    });
    map.touchZoomRotate.disableRotation();
    map.keyboard.disableRotation();
    const m = map;
    // Keep the attribution, folded behind its (i) button so it never covers a small map.
    const fold = () => container.querySelector('.maplibregl-ctrl-attrib')?.classList.remove('maplibregl-compact-show');
    fold();
    m.once('load', () => {
      fold();
      if (!gone) ready(m);
    });
  });
  return () => {
    gone = true;
    map?.remove();
  };
}

export function boundsOf(coords: [number, number][]): maplibregl.LngLatBounds | null {
  if (!coords.length) return null;
  const b = new maplibregl.LngLatBounds(coords[0], coords[0]);
  for (const c of coords) b.extend(c);
  return b;
}
