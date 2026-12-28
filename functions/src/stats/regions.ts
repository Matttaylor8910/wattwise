/**
 * Offline reverse geocoding to a US state, Canadian province or Mexican state.
 * Point-in-polygon (even-odd over every ring of a region, so holes need no
 * special case) against the simplified Natural Earth boundaries in regionData.ts.
 * Coordinates go in; only a region code and name ever come out.
 */
import { decodePolyline } from '../util/polyline';
import { REGION_DATA } from './regionData';

export interface Region {
  /** ISO 3166-2, for example US-ID. */
  code: string;
  name: string;
  /** ISO 3166-1 alpha-2: US, CA or MX. */
  country: string;
}

interface Ring {
  lat: Float64Array;
  lng: Float64Array;
  minLat: number;
  maxLat: number;
  minLng: number;
  maxLng: number;
}

interface Shape extends Region {
  rings: Ring[];
  minLat: number;
  maxLat: number;
  minLng: number;
  maxLng: number;
}

/** A point this close to a border but inside no polygon (a pier, a simplified coast) takes the nearest region. */
const NEAR_DEG = 0.15;

let shapes: Shape[] | undefined;
let lastHit: Shape | undefined;
const cache = new Map<number, Region | null>();

function load(): Shape[] {
  if (shapes) return shapes;
  shapes = REGION_DATA.map(([code, name, encoded]) => {
    const rings: Ring[] = encoded.map((e) => {
      const pts = decodePolyline(e, 3);
      const lat = new Float64Array(pts.length);
      const lng = new Float64Array(pts.length);
      let minLat = 90;
      let maxLat = -90;
      let minLng = 180;
      let maxLng = -180;
      pts.forEach((p, i) => {
        lat[i] = p.lat;
        lng[i] = p.lng;
        if (p.lat < minLat) minLat = p.lat;
        if (p.lat > maxLat) maxLat = p.lat;
        if (p.lng < minLng) minLng = p.lng;
        if (p.lng > maxLng) maxLng = p.lng;
      });
      return { lat, lng, minLat, maxLat, minLng, maxLng };
    });
    return {
      code,
      name,
      country: code.slice(0, 2),
      rings,
      minLat: Math.min(...rings.map((r) => r.minLat)),
      maxLat: Math.max(...rings.map((r) => r.maxLat)),
      minLng: Math.min(...rings.map((r) => r.minLng)),
      maxLng: Math.max(...rings.map((r) => r.maxLng)),
    };
  });
  return shapes;
}

function inside(s: Shape, lat: number, lng: number): boolean {
  if (lat < s.minLat || lat > s.maxLat || lng < s.minLng || lng > s.maxLng) return false;
  let odd = false;
  for (const r of s.rings) {
    if (lat < r.minLat || lat > r.maxLat || lng < r.minLng || lng > r.maxLng) continue;
    const n = r.lat.length;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const yi = r.lat[i]!;
      const yj = r.lat[j]!;
      if (yi > lat !== yj > lat && lng < ((r.lng[j]! - r.lng[i]!) * (lat - yi)) / (yj - yi) + r.lng[i]!) odd = !odd;
    }
  }
  return odd;
}

/** Squared distance in degrees (longitude scaled to the latitude) from a point to the nearest edge of a shape. */
function edgeDistance2(s: Shape, lat: number, lng: number): number {
  const kx = Math.cos((lat * Math.PI) / 180);
  let best = Infinity;
  for (const r of s.rings) {
    if (lat < r.minLat - NEAR_DEG || lat > r.maxLat + NEAR_DEG || lng < r.minLng - NEAR_DEG / kx || lng > r.maxLng + NEAR_DEG / kx) continue;
    const n = r.lat.length;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const ax = (r.lng[j]! - lng) * kx;
      const ay = r.lat[j]! - lat;
      const bx = (r.lng[i]! - lng) * kx;
      const by = r.lat[i]! - lat;
      const dx = bx - ax;
      const dy = by - ay;
      const len2 = dx * dx + dy * dy;
      const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2));
      const ex = ax + t * dx;
      const ey = ay + t * dy;
      const d2 = ex * ex + ey * ey;
      if (d2 < best) best = d2;
    }
  }
  return best;
}

function lookup(lat: number, lng: number): Region | null {
  const all = load();
  if (lastHit && inside(lastHit, lat, lng)) return lastHit;
  for (const s of all) {
    if (s !== lastHit && inside(s, lat, lng)) {
      lastHit = s;
      return s;
    }
  }
  let best: Shape | undefined;
  let bestD = NEAR_DEG * NEAR_DEG;
  for (const s of all) {
    const d = edgeDistance2(s, lat, lng);
    if (d < bestD) {
      bestD = d;
      best = s;
    }
  }
  return best ?? null;
}

/**
 * The region containing a point, or undefined outside North America. Results
 * are memoised on a grid of about 50 m, which is finer than the data itself.
 */
export function regionAt(lat: number | undefined, lng: number | undefined): Region | undefined {
  if (lat === undefined || lng === undefined || !Number.isFinite(lat) || !Number.isFinite(lng)) return undefined;
  if (lat < 14 || lat > 84 || lng < -180 || lng > -52) return undefined;
  const key = Math.round((lat + 90) * 2000) * 1_000_000 + Math.round((lng + 180) * 2000);
  let hit = cache.get(key);
  if (hit === undefined) {
    hit = lookup(lat, lng);
    if (cache.size > 400_000) cache.clear();
    cache.set(key, hit);
  }
  if (!hit) return undefined;
  return { code: hit.code, name: hit.name, country: hit.country };
}

const byCode = new Map<string, Region>();

export function regionByCode(code: string): Region | undefined {
  if (byCode.size === 0) for (const [c, name] of REGION_DATA) byCode.set(c, { code: c, name, country: c.slice(0, 2) });
  return byCode.get(code);
}
