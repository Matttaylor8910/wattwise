import { collection, getDocs, getDocsFromCache, query, where } from 'firebase/firestore';
import { db } from './firebase';
import { decodePolyline } from './polyline';
import type { Monthly, RouteBundle } from './types';

export interface MapRoute {
  id: string;
  vin: string;
  year: number;
  month: string;
  mi: number;
  coords: [number, number][];
  /** Estimated between two Supercharger stops, not recorded. */
  est?: boolean;
}

/** Decoded routes for the session, keyed by vehicle and year. */
const memory = new Map<string, MapRoute[]>();
const stampKey = (vin: string, year: number) => `ww.routes.${vin}.${year}`;

export interface YearPlan {
  vin: string;
  year: number;
  /** Drives recorded that year. When it matches what was cached last time, the cached bundles are complete. */
  fingerprint: number;
}

/** Which years have drives for a vehicle, newest first. */
export async function planYears(vin: string): Promise<YearPlan[]> {
  const snap = await getDocs(collection(db, 'vehicles', vin, 'monthly'));
  const byYear = new Map<number, number>();
  for (const d of snap.docs) {
    const m = d.data() as Partial<Monthly>;
    const year = m.year ?? Number(d.id.slice(0, 4));
    const n = (m.driveCount ?? 0) + (m.estRouteCount ?? 0);
    if (!Number.isFinite(year) || !n) continue;
    byYear.set(year, (byYear.get(year) ?? 0) + n);
  }
  return [...byYear.entries()].sort((a, b) => b[0] - a[0]).map(([year, fingerprint]) => ({ vin, year, fingerprint }));
}

function decode(vin: string, docs: { id: string; data: RouteBundle }[]): MapRoute[] {
  const out: MapRoute[] = [];
  const seen = new Set<string>();
  for (const { id: docId, data } of docs) {
    const month = data.month ?? docId.slice(0, 7);
    const year = data.year ?? Number(month.slice(0, 4));
    for (const r of data.routes ?? []) {
      if (!r?.p || seen.has(r.id)) continue;
      const coords = decodePolyline(r.p);
      if (coords.length < 2) continue;
      seen.add(r.id);
      out.push({ id: r.id, vin, year, month, mi: r.mi ?? 0, coords, est: r.est || undefined });
    }
  }
  return out;
}

/**
 * One vehicle-year of routes. Order of preference: this session's memory, then the on-device
 * Firestore cache when it is known to be complete, then the server.
 */
export async function loadRoutes(plan: YearPlan): Promise<MapRoute[]> {
  const key = `${plan.vin}|${plan.year}|${plan.fingerprint}`;
  const hit = memory.get(key);
  if (hit) return hit;
  const q = query(collection(db, 'vehicles', plan.vin, 'routeBundles'), where('year', '==', plan.year));
  const read = (snap: Awaited<ReturnType<typeof getDocs>>) => decode(plan.vin, snap.docs.map((d) => ({ id: d.id, data: d.data() as RouteBundle })));

  let routes: MapRoute[] | null = null;
  if (localStorage.getItem(stampKey(plan.vin, plan.year)) === String(plan.fingerprint)) {
    try {
      const cached = await getDocsFromCache(q);
      if (!cached.empty) routes = read(cached);
    } catch {
      // nothing cached
    }
  }
  if (!routes) {
    const snap = await getDocs(q);
    routes = read(snap);
    if (!snap.metadata.fromCache) localStorage.setItem(stampKey(plan.vin, plan.year), String(plan.fingerprint));
  }
  memory.set(key, routes);
  return routes;
}

/**
 * Bounds of where most driving happens: the routes whose start lies closest to the median start.
 * Returns [west, south, east, north].
 */
export function usualBounds(routes: MapRoute[], keep = 0.8): [number, number, number, number] | null {
  if (!routes.length) return null;
  const starts = routes.map((r) => r.coords[0]);
  const median = (xs: number[]) => {
    const s = [...xs].sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)];
  };
  const cx = median(starts.map((p) => p[0]));
  const cy = median(starts.map((p) => p[1]));
  const kx = Math.cos((cy * Math.PI) / 180);
  const ranked = routes
    .map((r) => ({ r, d: Math.hypot((r.coords[0][0] - cx) * kx, r.coords[0][1] - cy) }))
    .sort((a, b) => a.d - b.d)
    .slice(0, Math.max(1, Math.ceil(routes.length * keep)));
  // Never let one long trip among the kept set stretch the view: clamp to a window around the center.
  const reach = Math.max(0.03, ranked[ranked.length - 1].d * 1.15);
  let w = Infinity;
  let s = Infinity;
  let e = -Infinity;
  let n = -Infinity;
  for (const { r } of ranked) {
    for (const [x, y] of r.coords) {
      if (Math.hypot((x - cx) * kx, y - cy) > reach) continue;
      if (x < w) w = x;
      if (x > e) e = x;
      if (y < s) s = y;
      if (y > n) n = y;
    }
  }
  if (!Number.isFinite(w)) return null;
  const pad = 0.004;
  return [w - pad, s - pad, e + pad, n + pad];
}

export function allBounds(routes: MapRoute[]): [number, number, number, number] | null {
  let w = Infinity;
  let s = Infinity;
  let e = -Infinity;
  let n = -Infinity;
  for (const r of routes) {
    for (const [x, y] of r.coords) {
      if (x < w) w = x;
      if (x > e) e = x;
      if (y < s) s = y;
      if (y > n) n = y;
    }
  }
  return Number.isFinite(w) ? [w, s, e, n] : null;
}
