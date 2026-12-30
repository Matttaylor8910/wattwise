import type { GeoJSONSource, Map as GlMap } from 'maplibre-gl';
import { boundsOf, createMap } from './mapstyle';

/**
 * Pictures of routes on the basemap, drawn by one hidden map.
 *
 * A browser allows only a handful of live maps on a page, so the small maps in lists are images:
 * each is fitted and drawn here in turn, read back from the canvas, and kept for the session.
 */
type Line = [number, number][];
interface Job {
  key: string;
  lines: Line[];
  w: number;
  h: number;
  done: (url: string | null) => void;
}

const KEEP = 120;
const IDLE_MS = 20000;
const cache = new Map<string, string>();
const pending = new Map<string, Promise<string | null>>();
const queue: Job[] = [];
let busy = false;
let host: HTMLDivElement | null = null;
let map: GlMap | null = null;
let dispose: (() => void) | null = null;
let starting: Promise<GlMap | null> | null = null;
let idleTimer: ReturnType<typeof setTimeout> | undefined;

const EMPTY = { type: 'FeatureCollection' as const, features: [] };

function start(): Promise<GlMap | null> {
  if (map) return Promise.resolve(map);
  starting ??= new Promise((resolve) => {
    host = document.createElement('div');
    host.setAttribute('aria-hidden', 'true');
    host.style.cssText = 'position:fixed;left:-10000px;top:0;width:400px;height:130px;pointer-events:none;contain:strict';
    document.body.appendChild(host);
    const timer = setTimeout(() => resolve(null), 12000);
    dispose = createMap(host, { interactive: false, attributionControl: false, fadeDuration: 0, canvasContextAttributes: { preserveDrawingBuffer: true } }, (m) => {
      m.addSource('shot', { type: 'geojson', data: EMPTY });
      m.addLayer({ id: 'shot-glow', type: 'line', source: 'shot', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#C8F135', 'line-width': 8, 'line-opacity': 0.12 } });
      m.addLayer({ id: 'shot', type: 'line', source: 'shot', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#C8F135', 'line-width': 2.5 } });
      m.addSource('shot-ends', { type: 'geojson', data: EMPTY });
      m.addLayer({
        id: 'shot-ends',
        type: 'circle',
        source: 'shot-ends',
        paint: { 'circle-radius': 4.5, 'circle-color': ['case', ['==', ['get', 'end'], 1], '#F3F1EA', '#0C0D0F'], 'circle-stroke-color': '#F3F1EA', 'circle-stroke-width': 2 },
      });
      clearTimeout(timer);
      map = m;
      resolve(m);
    });
  });
  return starting;
}

function stop() {
  dispose?.();
  host?.remove();
  map = null;
  host = null;
  dispose = null;
  starting = null;
}

async function draw(job: Job): Promise<string | null> {
  const m = await start();
  if (!m || !host) return null;
  const bounds = boundsOf(job.lines.flat());
  if (!bounds) return null;
  host.style.width = `${job.w}px`;
  host.style.height = `${job.h}px`;
  m.resize();
  const last = job.lines[job.lines.length - 1];
  (m.getSource('shot') as GeoJSONSource).setData({
    type: 'FeatureCollection',
    features: job.lines.map((coordinates) => ({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates } })),
  });
  (m.getSource('shot-ends') as GeoJSONSource).setData({
    type: 'FeatureCollection',
    features: [
      { type: 'Feature', properties: { end: 0 }, geometry: { type: 'Point', coordinates: job.lines[0][0] } },
      { type: 'Feature', properties: { end: 1 }, geometry: { type: 'Point', coordinates: last[last.length - 1] } },
    ],
  });
  m.fitBounds(bounds, { padding: 26, maxZoom: 14, duration: 0 });
  // Tiles and the new line are in once the map goes idle; do not wait forever on a slow connection.
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 8000);
    void m.once('idle').then(() => {
      clearTimeout(timer);
      resolve();
    });
    m.triggerRepaint();
  });
  return new Promise((resolve) => {
    try {
      m.getCanvas().toBlob((blob) => resolve(blob ? URL.createObjectURL(blob) : null), 'image/webp', 0.9);
    } catch {
      resolve(null);
    }
  });
}

async function pump() {
  if (busy) return;
  busy = true;
  clearTimeout(idleTimer);
  for (let job = queue.shift(); job; job = queue.shift()) {
    let url: string | null = null;
    try {
      url = await draw(job);
    } catch {
      url = null;
    }
    if (url) {
      cache.set(job.key, url);
      if (cache.size > KEEP) {
        const oldest = cache.keys().next().value as string;
        URL.revokeObjectURL(cache.get(oldest)!);
        cache.delete(oldest);
      }
    }
    pending.delete(job.key);
    job.done(url);
  }
  busy = false;
  // The hidden map is only worth its memory while pictures are being asked for.
  idleTimer = setTimeout(() => !busy && !queue.length && stop(), IDLE_MS);
}

/** A picture already made for these routes at this size, if there is one. */
export const cachedShot = (key: string): string | undefined => cache.get(key);

/** Draws the routes ([lng, lat] lines, in the order driven) at a size in CSS pixels. Resolves to an image URL, or null if it could not be drawn. */
export function mapShot(key: string, lines: Line[], w: number, h: number): Promise<string | null> {
  const hit = cache.get(key);
  if (hit) return Promise.resolve(hit);
  let p = pending.get(key);
  if (!p) {
    p = new Promise((done) => queue.push({ key, lines, w, h, done }));
    pending.set(key, p);
    void pump();
  }
  return p;
}
