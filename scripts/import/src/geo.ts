export interface LatLng {
  lat: number;
  lng: number;
}

const EARTH_M = 6371008.8;
export const M_PER_MI = 1609.344;
const rad = (d: number) => (d * Math.PI) / 180;

export function haversineM(a: LatLng, b: LatLng): number {
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function validCoord(lat: number | null, lng: number | null): boolean {
  if (lat === null || lng === null) return false;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return false;
  // Null Island: the export writes zeros when the car had no fix.
  if (Math.abs(lat) < 1e-6 && Math.abs(lng) < 1e-6) return false;
  return true;
}

/** Distance in metres from p to the segment a-b, on a local flat projection. */
function segmentDistanceM(p: LatLng, a: LatLng, b: LatLng): number {
  const cos = Math.cos(rad((a.lat + b.lat + p.lat) / 3));
  const k = (Math.PI / 180) * EARTH_M;
  const ax = a.lng * cos * k;
  const ay = a.lat * k;
  const bx = b.lng * cos * k;
  const by = b.lat * k;
  const px = p.lng * cos * k;
  const py = p.lat * k;
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

/** Douglas-Peucker. Keeps both end points; tolerance in metres. Iterative, so long tracks are fine. */
export function simplify<T extends LatLng>(points: readonly T[], toleranceM: number): T[] {
  const n = points.length;
  if (n <= 2) return points.slice();
  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;
  const stack: Array<[number, number]> = [[0, n - 1]];
  while (stack.length) {
    const [s, e] = stack.pop()!;
    let maxD = -1;
    let idx = -1;
    for (let i = s + 1; i < e; i++) {
      const d = segmentDistanceM(points[i]!, points[s]!, points[e]!);
      if (d > maxD) {
        maxD = d;
        idx = i;
      }
    }
    if (idx !== -1 && maxD > toleranceM) {
      keep[idx] = 1;
      stack.push([s, idx], [idx, e]);
    }
  }
  const out: T[] = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(points[i]!);
  return out;
}

/** Google encoded polyline algorithm. */
export function encodePolyline(points: readonly LatLng[], precision = 5): string {
  const f = 10 ** precision;
  let out = '';
  let pLat = 0;
  let pLng = 0;
  const enc = (v: number) => {
    let x = v < 0 ? ~(v << 1) : v << 1;
    while (x >= 0x20) {
      out += String.fromCharCode((0x20 | (x & 0x1f)) + 63);
      x >>>= 5;
    }
    out += String.fromCharCode(x + 63);
  };
  for (const p of points) {
    const lat = Math.round(p.lat * f);
    const lng = Math.round(p.lng * f);
    enc(lat - pLat);
    enc(lng - pLng);
    pLat = lat;
    pLng = lng;
  }
  return out;
}

export function decodePolyline(s: string, precision = 5): LatLng[] {
  const f = 10 ** precision;
  const out: LatLng[] = [];
  let i = 0;
  let lat = 0;
  let lng = 0;
  const next = () => {
    let result = 0;
    let shift = 0;
    let b: number;
    do {
      b = s.charCodeAt(i++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    return result & 1 ? ~(result >> 1) : result >> 1;
  };
  while (i < s.length) {
    lat += next();
    lng += next();
    out.push({ lat: lat / f, lng: lng / f });
  }
  return out;
}

export interface TrackPoint extends LatLng {
  /** epoch seconds */
  t: number;
  /** miles, or null when the row had none */
  odo: number | null;
}

const TELEPORT_BASE_MI = 0.3;
const TELEPORT_MAX_MPH = 150;

function reachable(a: TrackPoint, b: TrackPoint): boolean {
  const dt = Math.abs(b.t - a.t);
  const dOdo = a.odo !== null && b.odo !== null ? Math.abs(b.odo - a.odo) : 0;
  const allowMi = TELEPORT_BASE_MI + Math.max((TELEPORT_MAX_MPH * dt) / 3600, 1.5 * dOdo);
  return haversineM(a, b) <= allowMi * M_PER_MI;
}

/**
 * Removes GPS spikes: a fix that cannot be reached from either neighbour (given the
 * time and odometer between them) while the neighbours can reach each other.
 * A genuine jump (signal lost, then found further on) is kept because only one
 * side is unreachable.
 */
export function dropTeleports<T extends TrackPoint>(points: readonly T[]): { kept: T[]; dropped: number } {
  let pts = points.slice();
  let dropped = 0;
  for (let pass = 0; pass < 6; pass++) {
    const n = pts.length;
    if (n < 3) break;
    const remove = new Uint8Array(n);
    let any = false;
    for (let i = 0; i < n; i++) {
      if (i > 0 && remove[i - 1]) continue;
      const cur = pts[i]!;
      if (i === 0) {
        if (!reachable(cur, pts[1]!) && reachable(pts[1]!, pts[2]!)) remove[i] = 1;
      } else if (i === n - 1) {
        if (!reachable(pts[n - 2]!, cur) && reachable(pts[n - 3]!, pts[n - 2]!)) remove[i] = 1;
      } else if (!reachable(pts[i - 1]!, cur) && !reachable(cur, pts[i + 1]!) && reachable(pts[i - 1]!, pts[i + 1]!)) {
        remove[i] = 1;
      }
      if (remove[i]) any = true;
    }
    if (!any) break;
    const next: T[] = [];
    for (let i = 0; i < n; i++) {
      if (remove[i]) dropped++;
      else next.push(pts[i]!);
    }
    pts = next;
  }
  return { kept: pts, dropped };
}

/** Number of consecutive steps that still look unreachable (reported, not removed). */
export function countSuspectSteps(points: readonly TrackPoint[]): number {
  let c = 0;
  for (let i = 1; i < points.length; i++) if (!reachable(points[i - 1]!, points[i]!)) c++;
  return c;
}
