/**
 * Road trips: the car left home and went 75 miles or more away, or stayed away
 * overnight, until it came back.
 *
 * "Home" follows the car. It is wherever the car spent most nights in the two
 * months around a date, so a household that moves, or a car that spends a
 * season somewhere else, does not turn half a year into one endless trip.
 * The place flagged `isHome` is the fallback when the nights cannot decide.
 */
import type { Place } from '../types';
import { haversineM, type LatLng } from '../util/geo';
import { encodePolyline, simplify } from '../util/polyline';
import { localTimeToMs } from '../util/time';
import { round } from '../util/units';
import { clusterPoints } from './cluster';
import { dayFromNumber, dayNumber, sum } from './math';
import { regionByCode } from './regions';
import { M_PER_MI, TOP_UP_KWH, type PDrive } from './timeline';
import type { StatCharge, Trip } from './types';

export const TRIP_RULES = {
  /** Farthest point from home that makes an outing a trip on its own. */
  farMi: 75,
  /**
   * A night away only counts once the car has gone at least this far: a night
   * parked across town is not a road trip. (Stricter than "stayed away overnight".)
   */
  overnightMinMi: 20,
  /** Within this distance of home the car is at home. */
  homeRadiusM: 500,
  /** Home is judged over this many days either side of a night... */
  windowDays: 30,
  /** ...and needs this many nights there, and this share of the nights seen. */
  minNights: 14,
  minShare: 0.5,
  /** A parked gap longer than this is missing data, not nights at that spot. */
  maxGapDays: 45,
  maxTrips: 200,
} as const;

export interface HomeSpan {
  /** Home from this instant until the next span starts. */
  from: number;
  lat: number;
  lng: number;
}

interface Night {
  dayN: number;
  /** When the car arrived where it spent this night. */
  arrivedAt: number;
  lat: number;
  lng: number;
  c?: LatLng;
}

/** Where the car was parked at 03:00 local on each night of its history. */
function nightsOf(drives: readonly PDrive[], tz: string): Night[] {
  const ds = drives.filter((p) => p.hasEnd);
  const out: Night[] = [];
  if (ds.length < 2) return out;
  const firstN = dayNumber(ds[0]!.d.day);
  const lastN = dayNumber(ds[ds.length - 1]!.d.day) + 1;
  let i = 0;
  for (let n = firstN; n <= lastN; n++) {
    const t = localTimeToMs(dayFromNumber(n), 3, tz);
    while (i + 1 < ds.length && ds[i + 1]!.d.startAt <= t) i++;
    const cur = ds[i]!.d;
    const next = ds[i + 1]?.d;
    if (cur.endAt > t || !next || next.startAt <= t) continue; // before the first drive, mid-drive, or after the last
    if (next.startAt - cur.endAt > TRIP_RULES.maxGapDays * 86_400_000) continue;
    out.push({ dayN: n, arrivedAt: cur.endAt, lat: cur.endLat!, lng: cur.endLng! });
  }
  return out;
}

/** The home timeline. Empty when there is nothing to go on. */
export function inferHomes(drives: readonly PDrive[], places: readonly Place[], tz: string): HomeSpan[] {
  const nights = nightsOf(drives, tz);
  const clusters = clusterPoints(nights, (n) => n, 150, TRIP_RULES.homeRadiusM);
  for (const c of clusters) for (const n of c.items) n.c = c;

  const flagged = places.find((p) => p.isHome);
  const fallback: LatLng | undefined = flagged ? { lat: flagged.lat, lng: flagged.lng } : clusters[0];
  if (!fallback) return [];

  // The majority cluster in the window around each night, if there is one.
  const picks: (LatLng | undefined)[] = [];
  const counts = new Map<LatLng, number>();
  let lo = 0;
  let hi = 0;
  for (const night of nights) {
    while (hi < nights.length && nights[hi]!.dayN <= night.dayN + TRIP_RULES.windowDays) {
      const c = nights[hi++]!.c!;
      counts.set(c, (counts.get(c) ?? 0) + 1);
    }
    while (nights[lo]!.dayN < night.dayN - TRIP_RULES.windowDays) {
      const c = nights[lo++]!.c!;
      counts.set(c, counts.get(c)! - 1);
    }
    let top: LatLng | undefined;
    let topN = 0;
    for (const [c, n] of counts) {
      if (n > topN) {
        top = c;
        topN = n;
      }
    }
    picks.push(topN >= TRIP_RULES.minNights && topN >= (hi - lo) * TRIP_RULES.minShare ? top : undefined);
  }

  const same = (a: LatLng, b: LatLng): boolean => haversineM(a, b) <= TRIP_RULES.homeRadiusM;
  // With a flagged home that was never a majority anywhere, an undecided start belongs to the first decided home.
  let home: LatLng = picks.find((p) => p !== undefined) ?? fallback;
  const spans: HomeSpan[] = [{ from: -Infinity, lat: home.lat, lng: home.lng }];
  for (let i = 0; i < nights.length; i++) {
    const pick = picks[i];
    if (!pick || same(pick, home)) continue;
    // The move happened when the car first arrived at the new home after its last night at the old one.
    let j = i;
    while (j > 0 && !same(nights[j - 1]!, home)) j--;
    while (j < i && !same(nights[j]!, pick)) j++;
    const from = nights[j]!.arrivedAt - 1;
    const last = spans[spans.length - 1]!;
    if (from <= last.from) spans.pop();
    spans.push({ from, lat: pick.lat, lng: pick.lng });
    home = pick;
  }
  return spans;
}

export function homeAt(spans: readonly HomeSpan[], t: number): HomeSpan | undefined {
  let cur: HomeSpan | undefined;
  for (const s of spans) {
    if (s.from <= t) cur = s;
    else break;
  }
  return cur ?? spans[0];
}

function joinNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  if (names.length <= 3) return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  return `${names[0]}, ${names[1]} and ${names.length - 2} more`;
}

/** "Oregon and Washington, 4 days". The home region is left out when the trip went beyond it. */
export function tripTitle(regions: readonly string[], days: number, homeRegion?: string, endRegion?: string, oneWay = false): string {
  const name = (code: string): string => regionByCode(code)?.name ?? code;
  const length = days <= 1 ? 'day trip' : `${days} days`;
  if (regions.length === 0) return days <= 1 ? 'Day trip' : `${days} days away`;
  if (oneWay && homeRegion && endRegion && homeRegion !== endRegion) {
    return `${name(homeRegion)} to ${name(endRegion)}, ${days <= 1 ? '1 day' : `${days} days`}`;
  }
  const beyond = regions.filter((r) => r !== homeRegion);
  return `${joinNames((beyond.length > 0 ? beyond : regions).map(name))}, ${length}`;
}

/** One line through every drive of a trip, simplified until it is small enough to keep on the trip itself. */
export function tripPath(leg: readonly PDrive[], maxPoints = 120): string | undefined {
  const pts: LatLng[] = [];
  for (const p of leg) for (let i = 0; i + 1 < p.path.length; i += 2) pts.push({ lat: p.path[i]!, lng: p.path[i + 1]! });
  if (pts.length < 2) return undefined;
  let out = pts;
  for (let tol = 150; out.length > maxPoints && tol <= 40000; tol *= 2) out = simplify(pts, tol);
  if (out.length > maxPoints) return undefined;
  return encodePolyline(out);
}

function maxDistanceMi(path: Float64Array, from: LatLng): number {
  let best = 0;
  for (let i = 0; i < path.length; i += 2) {
    const d = haversineM(from, { lat: path[i]!, lng: path[i + 1]! });
    if (d > best) best = d;
  }
  return best / M_PER_MI;
}

function nightBetween(startAt: number, endAt: number, startDay: string, tz: string): boolean {
  const first = dayNumber(startDay);
  for (let n = first; ; n++) {
    const t = localTimeToMs(dayFromNumber(n), 3, tz);
    if (t >= endAt) return false;
    if (t > startAt) return true;
  }
}

export interface TripResult {
  trips: Trip[];
  /** Every qualifying trip, oldest first (the document keeps the newest `maxTrips`). */
  all: Trip[];
  homes: HomeSpan[];
}

export function buildTrips(
  drives: readonly PDrive[],
  charges: readonly StatCharge[],
  places: readonly Place[],
  tz: string,
  regionOf: (lat: number, lng: number) => string | undefined,
): TripResult {
  const homes = inferHomes(drives, places, tz);
  const all: Trip[] = [];
  if (homes.length === 0) return { trips: [], all, homes };

  const sortedCharges = [...charges].sort((a, b) => a.startAt - b.startAt);
  let ci = 0;

  const finish = (leg: PDrive[], returned: boolean): void => {
    const first = leg[0]!.d;
    const last = leg[leg.length - 1]!.d;
    const origin = homeAt(homes, first.startAt)!;
    const farthestMi = Math.max(0, ...leg.map((p) => maxDistanceMi(p.path, origin)));
    const overnight = nightBetween(first.startAt, last.endAt, first.day, tz);
    if (!(farthestMi >= TRIP_RULES.farMi || (overnight && farthestMi >= TRIP_RULES.overnightMinMi))) return;

    while (ci < sortedCharges.length && sortedCharges[ci]!.startAt < first.startAt) ci++;
    const on: StatCharge[] = [];
    for (let j = ci; j < sortedCharges.length && sortedCharges[j]!.startAt <= last.endAt; j++) on.push(sortedCharges[j]!);
    const withCost = on.filter((c) => c.cost !== undefined);
    // Sessions worth the name: a plugged-in car topping itself up every few hours is not a charging stop.
    const stops = on.filter((c) => c.energyAddedKwh >= TOP_UP_KWH);

    const regions: string[] = [];
    for (const p of leg) for (const r of p.regions) if (!regions.includes(r)) regions.push(r);
    const counted = leg.filter((p) => p.counted);
    const ratedMi = sum(counted, (p) => p.used);
    const days = dayNumber(last.day) - dayNumber(first.day) + 1;
    const endHome = homeAt(homes, last.endAt)!;
    const oneWay = returned && haversineM(origin, endHome) > TRIP_RULES.homeRadiusM;

    const trip: Trip = {
      id: String(Math.floor(first.startAt / 1000)),
      startDay: first.day,
      endDay: last.day,
      days,
      distanceMi: round(sum(leg, (p) => p.d.distanceMi), 1),
      driveCount: leg.length,
      driveDurationS: sum(leg, (p) => p.d.durationS),
      chargeCount: stops.length,
      kwh: round(sum(on, (c) => c.energyAddedKwh), 1),
      chargeDurationS: sum(stops, (c) => c.durationS),
      farthestMi: round(farthestMi, 1),
      regions,
      title: tripTitle(regions, days, regionOf(origin.lat, origin.lng), regionOf(endHome.lat, endHome.lng), oneWay),
      startAt: first.startAt,
      endAt: last.endAt,
      firstDriveId: first.id,
      lastDriveId: last.id,
    };
    if (on.length > 0) {
      trip.firstChargeId = on[0]!.id;
      trip.lastChargeId = on[on.length - 1]!.id;
    }
    const path = tripPath(leg);
    if (path) trip.path = path;
    if (withCost.length > 0) trip.cost = round(sum(withCost, (c) => c.cost!), 2);
    // Only when the drives that can be measured make up most of the trip.
    const countedMi = sum(counted, (p) => p.d.distanceMi);
    if (ratedMi > 0 && countedMi >= trip.distanceMi * 0.8) trip.effPct = round((countedMi / ratedMi) * 100, 1);
    all.push(trip);
  };

  let leg: PDrive[] = [];
  for (const p of drives) {
    const home = homeAt(homes, p.d.endAt)!;
    // Without an end position the car is assumed to still be wherever it was.
    const atHome = p.hasEnd ? haversineM(home, { lat: p.d.endLat!, lng: p.d.endLng! }) <= TRIP_RULES.homeRadiusM : leg.length === 0;
    leg.push(p);
    if (atHome) {
      // Home to home in one drive can still be a long loop.
      finish(leg, true);
      leg = [];
    }
  }
  if (leg.length > 0) finish(leg, false); // still away when the data ends

  return { trips: all.slice(-TRIP_RULES.maxTrips).reverse(), all, homes };
}
