import type { Place } from '../types';

export interface LatLng {
  lat: number;
  lng: number;
}

const R = 6371008.8; // mean Earth radius, metres
const rad = (d: number): number => (d * Math.PI) / 180;

export function haversineM(a: LatLng, b: LatLng): number {
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const s =
    Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

export function pathLengthM(points: LatLng[]): number {
  let total = 0;
  for (let i = 1; i < points.length; i++) total += haversineM(points[i - 1]!, points[i]!);
  return total;
}

/** The closest place whose radius contains the point. */
export function matchPlace(
  lat: number | undefined,
  lng: number | undefined,
  places: readonly Place[],
): Place | undefined {
  if (lat === undefined || lng === undefined) return undefined;
  let best: Place | undefined;
  let bestD = Infinity;
  for (const p of places) {
    const d = haversineM({ lat, lng }, p);
    if (d <= p.radiusM && d < bestD) {
      best = p;
      bestD = d;
    }
  }
  return best;
}

export function validLatLng(lat: unknown, lng: unknown): boolean {
  return (
    typeof lat === 'number' &&
    typeof lng === 'number' &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    Math.abs(lat) <= 90 &&
    Math.abs(lng) <= 180 &&
    !(lat === 0 && lng === 0)
  );
}
