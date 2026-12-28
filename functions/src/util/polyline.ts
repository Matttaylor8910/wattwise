import type { LatLng } from './geo';

/** Google encoded polyline algorithm, precision 5 by default. */
export function encodePolyline(points: readonly LatLng[], precision = 5): string {
  const factor = 10 ** precision;
  let out = '';
  let prevLat = 0;
  let prevLng = 0;
  for (const p of points) {
    const lat = Math.round(p.lat * factor);
    const lng = Math.round(p.lng * factor);
    out += encodeSigned(lat - prevLat) + encodeSigned(lng - prevLng);
    prevLat = lat;
    prevLng = lng;
  }
  return out;
}

function encodeSigned(value: number): string {
  // Zig-zag without 32-bit bit operators so large deltas stay exact.
  let v = value < 0 ? -2 * value - 1 : 2 * value;
  let out = '';
  while (v >= 0x20) {
    out += String.fromCharCode((0x20 | (v % 0x20)) + 63);
    v = Math.floor(v / 0x20);
  }
  return out + String.fromCharCode(v + 63);
}

export function decodePolyline(encoded: string, precision = 5): LatLng[] {
  const factor = 10 ** precision;
  const out: LatLng[] = [];
  let i = 0;
  let lat = 0;
  let lng = 0;
  const next = (): number => {
    let result = 0;
    let mult = 1;
    let b: number;
    do {
      b = encoded.charCodeAt(i++) - 63;
      result += (b % 0x20) * mult;
      mult *= 0x20;
    } while (b >= 0x20);
    return result % 2 === 1 ? -(result + 1) / 2 : result / 2;
  };
  while (i < encoded.length) {
    lat += next();
    lng += next();
    out.push({ lat: lat / factor, lng: lng / factor });
  }
  return out;
}

/**
 * Ramer-Douglas-Peucker with a tolerance in metres. Points are projected to a
 * local flat plane (fine at the scale of a single drive). Iterative, so a long
 * drive cannot overflow the stack.
 */
export function simplify(points: readonly LatLng[], toleranceM: number): LatLng[] {
  const deduped: LatLng[] = [];
  for (const p of points) {
    const last = deduped[deduped.length - 1];
    if (!last || last.lat !== p.lat || last.lng !== p.lng) deduped.push(p);
  }
  if (deduped.length <= 2 || toleranceM <= 0) return deduped;

  const lat0 = (deduped[0]!.lat * Math.PI) / 180;
  const mPerDegLat = 111_320;
  const mPerDegLng = 111_320 * Math.cos(lat0);
  const xs = deduped.map((p) => p.lng * mPerDegLng);
  const ys = deduped.map((p) => p.lat * mPerDegLat);

  const keep = new Uint8Array(deduped.length);
  keep[0] = 1;
  keep[deduped.length - 1] = 1;
  const stack: Array<[number, number]> = [[0, deduped.length - 1]];
  const tol2 = toleranceM * toleranceM;
  while (stack.length > 0) {
    const [a, b] = stack.pop()!;
    let maxD = 0;
    let idx = -1;
    const ax = xs[a]!;
    const ay = ys[a]!;
    const dx = xs[b]! - ax;
    const dy = ys[b]! - ay;
    const len2 = dx * dx + dy * dy;
    for (let i = a + 1; i < b; i++) {
      const px = xs[i]! - ax;
      const py = ys[i]! - ay;
      let d2: number;
      if (len2 === 0) {
        d2 = px * px + py * py;
      } else {
        const t = Math.max(0, Math.min(1, (px * dx + py * dy) / len2));
        const ex = px - t * dx;
        const ey = py - t * dy;
        d2 = ex * ex + ey * ey;
      }
      if (d2 > maxD) {
        maxD = d2;
        idx = i;
      }
    }
    if (idx !== -1 && maxD > tol2) {
      keep[idx] = 1;
      stack.push([a, idx], [idx, b]);
    }
  }
  return deduped.filter((_, i) => keep[i] === 1);
}

/** Evenly pick at most `max` indices from 0..n-1, always keeping first and last. */
export function downsampleIndices(n: number, max: number): number[] {
  if (n <= max) return Array.from({ length: n }, (_, i) => i);
  if (max <= 1) return [0];
  const out: number[] = [];
  for (let i = 0; i < max; i++) out.push(Math.round((i * (n - 1)) / (max - 1)));
  return out;
}
