/** Greedy point clustering on a hash grid. Deterministic for a given input order. */
import { haversineM } from '../util/geo';

export interface Cluster<T> {
  /** Anchor: the first point that fell here. */
  lat: number;
  lng: number;
  items: T[];
}

/**
 * Each item joins the nearest existing anchor within `radiusM`, else starts a
 * new cluster. With `absorbM`, smaller clusters whose anchor lies within that
 * distance of a larger one are then folded into it.
 */
export function clusterPoints<T>(
  items: readonly T[],
  pos: (item: T) => { lat: number; lng: number } | undefined,
  radiusM: number,
  absorbM = 0,
): Cluster<T>[] {
  const cellDeg = radiusM / 111_320;
  const grid = new Map<string, Cluster<T>[]>();
  const clusters: Cluster<T>[] = [];
  for (const item of items) {
    const p = pos(item);
    if (!p) continue;
    const kx = Math.max(0.05, Math.cos((p.lat * Math.PI) / 180));
    const cy = Math.floor(p.lat / cellDeg);
    const cx = Math.floor((p.lng * kx) / cellDeg);
    let best: Cluster<T> | undefined;
    let bestD = radiusM;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        for (const c of grid.get(`${cy + dy}:${cx + dx}`) ?? []) {
          const d = haversineM(p, c);
          if (d <= bestD) {
            best = c;
            bestD = d;
          }
        }
      }
    }
    if (!best) {
      best = { lat: p.lat, lng: p.lng, items: [] };
      clusters.push(best);
      const key = `${cy}:${cx}`;
      const cell = grid.get(key);
      if (cell) cell.push(best);
      else grid.set(key, [best]);
    }
    best.items.push(item);
  }
  // Stable: ties keep first-seen order.
  const sorted = clusters.map((c, i) => ({ c, i })).sort((a, b) => b.c.items.length - a.c.items.length || a.i - b.i).map((x) => x.c);
  if (absorbM <= 0) return sorted;
  const kept: Cluster<T>[] = [];
  for (const c of sorted) {
    const host = kept.find((k) => haversineM(k, c) <= absorbM);
    if (host) host.items.push(...c.items);
    else kept.push(c);
  }
  return kept.sort((a, b) => b.items.length - a.items.length);
}
