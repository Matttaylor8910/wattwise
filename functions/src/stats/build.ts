/**
 * The stats builder: a vehicle's drives and charges in, the documents of
 * docs/STATS.md out. Pure and deterministic (no I/O, no clock: `now` is an
 * input), so it runs the same in the nightly job, the backfill script and the tests.
 *
 * Coordinates are read here but never written: the output holds counts,
 * names, region codes and distances only.
 */
import type { Place } from '../types';
import { haversineM } from '../util/geo';
import { dayKey, localParts, monthKey } from '../util/time';
import { round } from '../util/units';
import { buildCapacity, buildProjection } from './capacity';
import { clusterPoints } from './cluster';
import { dayFromNumber, dayNumber, quantile, setNum, weekStart } from './math';
import { regionAt, regionByCode } from './regions';
import {
  M_PER_MI,
  RULES,
  TOP_UP_KWH,
  buildGaps,
  chargesInside,
  deriveK,
  odometerIndex,
  prepareDrive,
  type Gap,
  type PDrive,
} from './timeline';
import { buildTrips, homeAt, type HomeSpan } from './trips';
import {
  STATS_VERSION,
  type Bucket,
  type ChargeSplit,
  type Destination,
  type DrainDoc,
  type DrainGap,
  type DrainSummary,
  type Rec,
  type ScopeStats,
  type StatCharge,
  type StatDaily,
  type StatsInput,
  type StatsOutput,
  type Trip,
  type VisitedRegion,
} from './types';

export const LIMITS = {
  /** Destination and charging-place clusters. */
  clusterM: 150,
  destinations: 10,
  topPlaces: 10,
  drainGaps: 200,
  /** Longest stretch between two series samples that still counts as time at that speed. */
  seriesMaxStepS: 120,
} as const;

/** Guards that keep one bad row from becoming a record. */
export const RECORD_GUARDS = {
  /** Efficiency records need a real drive and a real amount of range used. */
  efficiencyMinMi: 20,
  efficiencyMinRatedMi: 2,
  /** Top speed, temperature and duration records ignore drives shorter than this. */
  minDriveMi: 1,
  /** Past this a "drive" was a long descent or a bad reading, not a driving record. */
  efficiencyMaxPct: 300,
  /** A "drive" slower than this on average is a car left in gear, not the longest drive. */
  minAvgMph: 10,
  /** Above these the logger glitched. */
  maxSpeedMph: 180,
  maxChargeKwh: 250,
  maxChargeKw: 400,
  maxChargeS: 7 * 86_400,
} as const;

const LENGTH_BOUNDS = [0, 1, 2, 5, 10, 20, 50, 100, 200] as const;
const AC_POWER_BOUNDS = [0, 2, 4, 8, 12, 16] as const;

const r1 = (n: number): number => round(n, 1);
const r2 = (n: number): number => round(n, 2);

// ------------------------------------------------------------------ buckets

class Acc {
  n = 0;
  mi = 0;
  rated = 0;
  seconds = 0;
  tempSum = 0;
  tempSeconds = 0;

  add(p: PDrive): void {
    if (!p.counted) return;
    this.n++;
    this.mi += p.d.distanceMi;
    this.rated += p.used;
    this.seconds += p.d.durationS;
    if (p.d.outsideTempC !== undefined) {
      const w = Math.max(1, p.d.durationS);
      this.tempSum += p.d.outsideTempC * w;
      this.tempSeconds += w;
    }
  }

  bucket(k: number): Bucket {
    const b: Bucket = { n: this.n, mi: r1(this.mi), ratedMi: r1(this.rated) };
    if (this.mi > 0 && this.rated > 0) {
      b.whPerMi = r1((this.rated * k) / this.mi);
      b.effPct = r1((this.mi / this.rated) * 100);
    }
    if (this.mi > 0 && this.seconds > 0) b.avgSpeedMph = r1(this.mi / (this.seconds / 3600));
    if (this.tempSeconds > 0) b.avgTempC = r1(this.tempSum / this.tempSeconds);
    return b;
  }
}

function accFor<K>(map: Map<K, Acc>, key: K): Acc {
  let a = map.get(key);
  if (!a) map.set(key, (a = new Acc()));
  return a;
}

function boundIndex(bounds: readonly number[], v: number): number {
  let i = 0;
  while (i + 1 < bounds.length && v >= bounds[i + 1]!) i++;
  return i;
}

// ------------------------------------------------------------------ records

function better(cur: Rec | undefined, value: number, higher: boolean): boolean {
  return cur === undefined || (higher ? value > cur.value : value < cur.value);
}

// ------------------------------------------------------------ unique cells

/**
 * Marks the ~100 m grid cells a route passes through. `mask` is the bit of the
 * drive's year, so one map answers "how many distinct cells" for every scope.
 */
function markCells(cells: Map<number, number>, path: Float64Array, mask: number): void {
  const mark = (lat: number, lng: number): void => {
    const row = Math.floor((lat + 90) * 1111);
    // Columns shrink with latitude so a cell stays roughly square.
    const col = Math.floor((lng + 180) * 1111 * Math.cos((((row + 0.5) / 1111 - 90) * Math.PI) / 180));
    const key = row * 524_288 + col;
    const had = cells.get(key) ?? 0;
    if ((had & mask) === 0) cells.set(key, had | mask);
  };
  for (let i = 0; i + 3 < path.length; i += 2) {
    const aLat = path[i]!;
    const aLng = path[i + 1]!;
    const bLat = path[i + 2]!;
    const bLng = path[i + 3]!;
    const m = haversineM({ lat: aLat, lng: aLng }, { lat: bLat, lng: bLng });
    // A jump this long is a hole in the route, not a road: mark its ends only.
    const steps = m > 5000 ? 1 : Math.max(1, Math.ceil(m / 50));
    for (let s = 0; s <= steps; s++) mark(aLat + ((bLat - aLat) * s) / steps, aLng + ((bLng - aLng) * s) / steps);
  }
  if (path.length === 2) mark(path[0]!, path[1]!);
}

// ----------------------------------------------------------- place naming

function placeNear(lat: number, lng: number, places: readonly Place[], slackM: number): Place | undefined {
  let best: Place | undefined;
  let bestD = Infinity;
  for (const p of places) {
    const d = haversineM({ lat, lng }, p);
    if (d <= p.radiusM + slackM && d < bestD) {
      best = p;
      bestD = d;
    }
  }
  return best;
}

function mostCommon(names: readonly string[]): string | undefined {
  const counts = new Map<string, number>();
  for (const n of names) counts.set(n, (counts.get(n) ?? 0) + 1);
  let best: string | undefined;
  let bestN = 0;
  for (const [n, c] of counts) {
    if (c > bestN) {
      best = n;
      bestN = c;
    }
  }
  return best;
}

interface Named {
  lat: number;
  lng: number;
  name: string;
}

/**
 * A display name for every charge: a saved place first, then the name the
 * session came with, then the name other sessions at the same spot came with,
 * then a generic "DC fast charging, Oregon".
 */
function nameCharges(charges: readonly StatCharge[], places: readonly Place[]): { names: Map<string, string>; spots: Named[] } {
  const names = new Map<string, string>();
  const spots: Named[] = [];
  const located = charges.filter((c) => c.lat !== undefined && c.lng !== undefined);
  for (const cl of clusterPoints(located, (c) => ({ lat: c.lat!, lng: c.lng! }), LIMITS.clusterM)) {
    const saved = placeNear(cl.lat, cl.lng, places, LIMITS.clusterM)?.name;
    const common = mostCommon(cl.items.map((c) => c.place).filter((p): p is string => !!p));
    const spot = saved ?? common;
    if (spot) spots.push({ lat: cl.lat, lng: cl.lng, name: spot });
    const region = regionAt(cl.lat, cl.lng)?.name;
    for (const c of cl.items) {
      const generic = `${c.type === 'dc' ? 'DC fast charging' : 'AC charging'}${region ? `, ${region}` : ''}`;
      names.set(c.id, saved ?? c.place ?? common ?? generic);
    }
  }
  for (const c of charges) {
    if (!names.has(c.id)) names.set(c.id, c.place ?? (c.type === 'dc' ? 'DC fast charging' : 'AC charging'));
  }
  return { names, spots };
}

// ------------------------------------------------------------- daily merge

/** Share of a parked gap the car spent asleep, and whether Sentry was seen on, from the poller's daily documents. */
export function annotateGap(
  startAt: number,
  endAt: number,
  daily: ReadonlyMap<string, StatDaily>,
  tz: string,
): { asleepPct?: number; sentry?: boolean } {
  if (daily.size === 0) return {};
  const at = (ms: number): { dayN: number; min: number } => {
    const p = localParts(ms, tz);
    return { dayN: Math.round(Date.UTC(p.year, p.month - 1, p.day) / 86_400_000), min: p.hour * 60 + p.minute };
  };
  const a = at(startAt);
  const b = at(endAt);
  let total = 0;
  let covered = 0;
  let asleep = 0;
  let sentry: boolean | undefined;
  for (let n = a.dayN; n <= b.dayN; n++) {
    const from = n === a.dayN ? a.min : 0;
    const to = n === b.dayN ? b.min : 1440;
    total += Math.max(0, to - from);
    const doc = daily.get(dayFromNumber(n));
    if (!doc) continue;
    for (const st of doc.states) {
      const overlap = Math.min(to, st.to) - Math.max(from, st.from);
      if (overlap <= 0) continue;
      covered += overlap;
      if (st.s === 'asleep') asleep += overlap;
    }
    for (const s of doc.samples ?? []) {
      if (s.m < from || s.m > to || s.sentry === undefined) continue;
      sentry = sentry === true || s.sentry;
    }
  }
  const out: { asleepPct?: number; sentry?: boolean } = {};
  if (total > 0 && covered >= total * 0.8) out.asleepPct = Math.round((asleep / covered) * 100);
  if (sentry !== undefined) out.sentry = sentry;
  return out;
}

// -------------------------------------------------------------------- scope

interface Shared {
  tz: string;
  now: number;
  k: number;
  kSource: 'charges' | 'default';
  places: readonly Place[];
  cells: Map<number, number>;
  yearBit: (year: number) => number;
  homes: readonly HomeSpan[];
  farMi: Map<PDrive, number>;
  chargeNames: Map<string, string>;
  spots: readonly Named[];
  gapMonth: Map<Gap, string>;
}

function drainSummary(gaps: readonly Gap[], sh: Shared): DrainSummary {
  const parked = gaps.filter((g) => g.parked);
  let hours = 0;
  let lost = 0;
  let pct = 0;
  let pctHours = 0;
  const months = new Map<string, { gaps: number; hours: number; lost: number }>();
  for (const g of parked) {
    const drop = g.drop ?? 0;
    hours += g.hours;
    lost += drop;
    if (g.startRange !== undefined && g.startPct !== undefined && g.startPct >= 5 && g.startRange > 0) {
      pct += (drop / ((g.startRange / g.startPct) * 100)) * 100;
      pctHours += g.hours;
    }
    const month = sh.gapMonth.get(g)!;
    const m = months.get(month) ?? { gaps: 0, hours: 0, lost: 0 };
    m.gaps++;
    m.hours += g.hours;
    m.lost += drop;
    months.set(month, m);
  }
  const out: DrainSummary = {
    gaps: parked.length,
    hours: r1(hours),
    ratedMiLost: r1(lost),
    kwhLost: r1((lost * sh.k) / 1000),
    byMonth: [...months].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([month, m]) => {
      const row: DrainSummary['byMonth'][number] = { month, gaps: m.gaps, hours: r1(m.hours), ratedMiLost: r1(m.lost) };
      if (m.hours > 0) row.avgW = r1((m.lost * sh.k) / m.hours);
      return row;
    }),
  };
  if (hours > 0) {
    out.avgW = r1((lost * sh.k) / hours);
    out.miPerDay = r2((lost / hours) * 24);
  }
  if (pctHours > 0) out.pctPerDay = r2((pct / pctHours) * 24);
  return out;
}

function scopeStats(
  scope: 'lifetime' | 'year',
  year: number | undefined,
  drives: readonly PDrive[],
  charges: readonly StatCharge[],
  gaps: readonly Gap[],
  trips: readonly Trip[],
  sh: Shared,
): ScopeStats {
  const { k } = sh;
  const records: ScopeStats['records'] = {};

  // ---- drives
  const byTemp = new Map<number, Acc>();
  const bySpeed = new Map<number, Acc>();
  const byMonth = new Map<string, Acc>();
  const all = new Acc();
  const monthAll = new Map<string, { mi: number; drives: number }>();
  const days = new Map<string, { mi: number; n: number; s: number; kwh: number; cost: number; hasCost: boolean }>();
  const weeks = new Map<string, { mi: number; drives: number; kwh: number; cost: number }>();
  const speedBins = new Map<number, number>();
  const lengthHist = LENGTH_BOUNDS.map(() => 0);
  const driveStarts = new Array<number>(168).fill(0);
  const miByWeekday = new Array<number>(7).fill(0);
  const regions = new Map<string, VisitedRegion>();
  let distance = 0;
  let duration = 0;
  let ratedAll = 0;
  let firstOdo: number | undefined;
  let lastOdo: number | undefined;
  let farthest = 0;
  let firstAt = Infinity;
  let lastAt = -Infinity;

  const dayOf = (day: string): { mi: number; n: number; s: number; kwh: number; cost: number; hasCost: boolean } => {
    let v = days.get(day);
    if (!v) days.set(day, (v = { mi: 0, n: 0, s: 0, kwh: 0, cost: 0, hasCost: false }));
    return v;
  };
  const weekOf = (day: string): { mi: number; drives: number; kwh: number; cost: number } => {
    const w = weekStart(day);
    let v = weeks.get(w);
    if (!v) weeks.set(w, (v = { mi: 0, drives: 0, kwh: 0, cost: 0 }));
    return v;
  };
  const rec = (key: keyof ScopeStats['records'], value: number, higher: boolean, src: { id: string; startAt: number; day: string }): void => {
    if (better(records[key], value, higher)) records[key] = { value, id: src.id, at: src.startAt, day: src.day };
  };

  for (const p of drives) {
    const d = p.d;
    firstAt = Math.min(firstAt, d.startAt);
    lastAt = Math.max(lastAt, d.endAt);
    distance += d.distanceMi;
    duration += d.durationS;
    ratedAll += p.used;
    if (d.startOdometerMi !== undefined) firstOdo ??= d.startOdometerMi;
    if (d.endOdometerMi !== undefined) lastOdo = d.endOdometerMi;

    all.add(p);
    accFor(byMonth, d.month).add(p);
    if (d.outsideTempC !== undefined) accFor(byTemp, Math.floor(d.outsideTempC / 5) * 5).add(p);
    if (p.avgSpeed !== undefined) accFor(bySpeed, Math.floor(Math.max(0, p.avgSpeed) / 10) * 10).add(p);
    const ma = monthAll.get(d.month) ?? { mi: 0, drives: 0 };
    ma.mi += d.distanceMi;
    ma.drives++;
    monthAll.set(d.month, ma);

    const day = dayOf(d.day);
    day.mi += d.distanceMi;
    day.n++;
    day.s += d.durationS;
    const week = weekOf(d.day);
    week.mi += d.distanceMi;
    week.drives++;

    lengthHist[boundIndex(LENGTH_BOUNDS, d.distanceMi)]!++;
    driveStarts[p.weekday * 24 + p.hour]!++;
    miByWeekday[p.weekday]! += d.distanceMi;

    const t = d.series?.t;
    const sp = d.series?.speed;
    if (t && sp && t.length >= 2 && sp.length === t.length) {
      for (let i = 0; i < t.length; i++) {
        const before = i > 0 ? Math.min(LIMITS.seriesMaxStepS, Math.max(0, t[i]! - t[i - 1]!)) : 0;
        const after = i + 1 < t.length ? Math.min(LIMITS.seriesMaxStepS, Math.max(0, t[i + 1]! - t[i]!)) : 0;
        const bin = Math.floor(Math.min(199, Math.max(0, sp[i] ?? 0)) / 5) * 5;
        speedBins.set(bin, (speedBins.get(bin) ?? 0) + (before + after) / 2);
      }
    }

    for (const code of p.regions) {
      const r = regions.get(code);
      if (r) {
        r.drives++;
        if (d.day > r.lastDay) r.lastDay = d.day;
        if (d.day < r.firstDay) r.firstDay = d.day;
      } else {
        const info = regionByCode(code);
        if (info) regions.set(code, { code, name: info.name, country: info.country, drives: 1, firstDay: d.day, lastDay: d.day });
      }
    }
    farthest = Math.max(farthest, sh.farMi.get(p) ?? 0);

    // records
    const mph = d.durationS > 0 ? d.distanceMi / (d.durationS / 3600) : 0;
    const plausible = d.durationS > 0 && mph <= RULES.maxAvgMph && (d.maxSpeedMph === undefined || mph <= d.maxSpeedMph + 5);
    if (plausible && d.distanceMi > 0) rec('longestDriveMi', r1(d.distanceMi), true, d);
    if (plausible && !p.chargedInside && d.distanceMi >= RECORD_GUARDS.minDriveMi && mph >= RECORD_GUARDS.minAvgMph) {
      rec('longestDriveDurationS', d.durationS, true, d);
    }
    if (d.distanceMi >= RECORD_GUARDS.minDriveMi) {
      if (d.maxSpeedMph !== undefined && d.maxSpeedMph > 0 && d.maxSpeedMph <= RECORD_GUARDS.maxSpeedMph) {
        rec('topSpeedMph', d.maxSpeedMph, true, d);
      }
      if (d.outsideTempC !== undefined && d.outsideTempC > -60 && d.outsideTempC < 65) {
        rec('coldestDriveC', d.outsideTempC, false, d);
        rec('hottestDriveC', d.outsideTempC, true, d);
      }
    }
    if (p.counted && !p.chargedInside && d.distanceMi >= RECORD_GUARDS.efficiencyMinMi && p.used >= RECORD_GUARDS.efficiencyMinRatedMi) {
      const eff = r1((d.distanceMi / p.used) * 100);
      if (eff <= RECORD_GUARDS.efficiencyMaxPct) {
        rec('bestEfficiencyPct', eff, true, d);
        rec('worstEfficiencyPct', eff, false, d);
      }
    }
    if (d.endBattery !== undefined && d.endBattery >= 0) rec('lowestBatteryPct', d.endBattery, false, d);
  }

  // ---- charges
  const split = (): ChargeSplit => ({ count: 0, kwh: 0, cost: 0, durationS: 0 });
  const ac = split();
  const dc = split();
  let topUps = 0;
  let cost = 0;
  let costKnownKwh = 0;
  const costKnown = { ac: { kwh: 0, cost: 0 }, dc: { kwh: 0, cost: 0 } };
  const monthCharge = new Map<string, { kwh: number; cost: number; count: number }>();
  const chargeStarts = new Array<number>(168).fill(0);
  const startSoc = new Array<number>(20).fill(0);
  const endSoc = new Array<number>(20).fill(0);
  const above90 = new Set<string>();
  const chargeDays = new Set<string>();
  let toFull = 0;
  let acKwh = 0;
  let acOffPeakKwh = 0;
  const acPower = AC_POWER_BOUNDS.map(() => 0);
  const curve = new Map<number, number[]>();
  const placeAcc = new Map<string, { count: number; kwh: number; cost: number; hasCost: boolean; ac: number; dc: number }>();
  const socBin = (pct: number): number => Math.min(19, Math.max(0, Math.floor(pct / 5)));

  for (const c of charges) {
    firstAt = Math.min(firstAt, c.startAt);
    lastAt = Math.max(lastAt, c.endAt);
    const part = c.type === 'dc' ? dc : ac;
    part.count++;
    part.kwh += c.energyAddedKwh;
    part.durationS += c.durationS;
    if (c.cost !== undefined) {
      part.cost += c.cost;
      cost += c.cost;
      costKnownKwh += c.energyAddedKwh;
      const ck = costKnown[c.type === 'dc' ? 'dc' : 'ac'];
      ck.kwh += c.energyAddedKwh;
      ck.cost += c.cost;
    }
    const mc = monthCharge.get(c.month) ?? { kwh: 0, cost: 0, count: 0 };
    mc.kwh += c.energyAddedKwh;
    mc.cost += c.cost ?? 0;
    mc.count++;
    monthCharge.set(c.month, mc);
    const day = dayOf(c.day);
    day.kwh += c.energyAddedKwh;
    if (c.cost !== undefined) {
      day.cost += c.cost;
      day.hasCost = true;
    }
    const week = weekOf(c.day);
    week.kwh += c.energyAddedKwh;
    week.cost += c.cost ?? 0;

    const lp = localParts(c.startAt, sh.tz);
    if (c.type !== 'dc') {
      acKwh += c.energyAddedKwh;
      if (lp.hour >= 22 || lp.hour < 6) acOffPeakKwh += c.energyAddedKwh;
    }
    if (c.startBattery !== undefined && c.startBattery >= 0) rec('lowestBatteryPct', c.startBattery, false, c);

    // A charge is proof of a visit even where no drive was logged (sessions rebuilt from bills).
    const here = regionAt(c.lat, c.lng);
    if (here) {
      const r = regions.get(here.code);
      if (r) {
        if (c.day > r.lastDay) r.lastDay = c.day;
        if (c.day < r.firstDay) r.firstDay = c.day;
      } else {
        regions.set(here.code, { code: here.code, name: here.name, country: here.country, drives: 0, firstDay: c.day, lastDay: c.day });
      }
    }

    if (!(c.energyAddedKwh >= TOP_UP_KWH)) {
      topUps++;
      continue;
    }
    // Everything below describes charging habits, which top-ups would drown out.
    chargeStarts[((lp.weekday + 6) % 7) * 24 + lp.hour]!++;
    if (c.startBattery !== undefined) startSoc[socBin(c.startBattery)]!++;
    if (c.endBattery !== undefined) {
      endSoc[socBin(c.endBattery)]!++;
      chargeDays.add(dayKey(c.endAt, sh.tz));
      if (c.endBattery > 90) above90.add(dayKey(c.endAt, sh.tz));
      if (c.endBattery >= 99) toFull++;
    }
    if (c.energyAddedKwh <= RECORD_GUARDS.maxChargeKwh) rec('biggestChargeKwh', r1(c.energyAddedKwh), true, c);
    if (c.maxPowerKw !== undefined && c.maxPowerKw > 0 && c.maxPowerKw <= RECORD_GUARDS.maxChargeKw) {
      rec('peakChargeKw', c.maxPowerKw, true, c);
    }
    if (c.durationS <= RECORD_GUARDS.maxChargeS) rec('longestChargeS', c.durationS, true, c);

    if (c.type === 'dc') {
      const s = c.series;
      if (s && s.power.length === s.battery.length) {
        for (let i = 0; i < s.power.length; i++) {
          const kw = s.power[i]!;
          const soc = s.battery[i]!;
          if (!(kw > 0) || kw > RECORD_GUARDS.maxChargeKw || !(soc >= 0 && soc <= 100)) continue;
          const bin = socBin(soc) * 5;
          const list = curve.get(bin);
          if (list) list.push(kw);
          else curve.set(bin, [kw]);
        }
      }
    } else if (c.maxPowerKw !== undefined) {
      acPower[boundIndex(AC_POWER_BOUNDS, c.maxPowerKw)]!++;
    }

    const name = sh.chargeNames.get(c.id);
    if (name) {
      const pa = placeAcc.get(name) ?? { count: 0, kwh: 0, cost: 0, hasCost: false, ac: 0, dc: 0 };
      pa.count++;
      pa.kwh += c.energyAddedKwh;
      if (c.cost !== undefined) {
        pa.cost += c.cost;
        pa.hasCost = true;
      }
      pa[c.type === 'dc' ? 'dc' : 'ac']++;
      placeAcc.set(name, pa);
    }
  }

  // ---- gross consumption: everything the pack gave up, over every mile the odometer turned
  let grossRated = ratedAll;
  let grossMi = distance;
  for (const g of gaps) {
    grossRated += g.grossRatedMi;
    grossMi += g.grossMi;
  }

  // ---- day, week, month and streak records
  const dayKeys = [...days.keys()].sort();
  const drivenDays = dayKeys.filter((d) => days.get(d)!.n > 0);
  // Days driven is measured against the span of the drive log: charges billed before logging began, or after
  // it stopped, would stretch it over days when no drive could have been recorded.
  const span = drivenDays.length > 0 ? drivenDays : dayKeys;
  for (const d of drivenDays) {
    const v = days.get(d)!;
    if (better(records.mostMilesInDay, v.mi, true)) records.mostMilesInDay = { value: r1(v.mi), day: d };
    if (better(records.mostDrivesInDay, v.n, true)) records.mostDrivesInDay = { value: v.n, day: d };
  }
  for (const [month, m] of [...monthAll].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (m.mi > 0 && better(records.busiestMonthMi, m.mi, true)) records.busiestMonthMi = { value: r1(m.mi), label: month };
  }
  const weekKeys = [...weeks.keys()].sort();
  for (const w of weekKeys) {
    const v = weeks.get(w)!;
    if (v.mi > 0 && better(records.busiestWeekMi, v.mi, true)) records.busiestWeekMi = { value: r1(v.mi), day: w, label: w };
  }
  let streakStart: string | undefined;
  let prevN = -2;
  for (const d of drivenDays) {
    const n = dayNumber(d);
    if (n !== prevN + 1) streakStart = d;
    prevN = n;
    const len = n - dayNumber(streakStart!) + 1;
    if (better(records.longestStreakDays, len, true)) records.longestStreakDays = { value: len, day: d, label: streakStart };
  }
  for (const t of trips) {
    if (better(records.longestTripMi, t.distanceMi, true)) {
      records.longestTripMi = { value: t.distanceMi, id: t.id, day: t.startDay, label: t.title };
    }
  }

  // ---- destinations
  const ends = drives.filter((p) => p.hasEnd);
  const destinations: Destination[] = clusterPoints(ends, (p) => ({ lat: p.d.endLat!, lng: p.d.endLng! }), LIMITS.clusterM)
    .slice(0, LIMITS.destinations)
    .map((cl) => {
      const dest: Destination = {
        visits: cl.items.length,
        lastDay: cl.items.reduce((best, p) => (p.d.day > best ? p.d.day : best), ''),
      };
      const name =
        placeNear(cl.lat, cl.lng, sh.places, LIMITS.clusterM)?.name ??
        sh.spots.find((s) => haversineM(s, cl) <= LIMITS.clusterM)?.name;
      if (name) dest.name = name;
      const region = regionAt(cl.lat, cl.lng)?.code;
      if (region) dest.region = region;
      return dest;
    });

  // ---- assemble
  const kwh = ac.kwh + dc.kwh;
  const tidy = (s: ChargeSplit): ChargeSplit => ({ count: s.count, kwh: r2(s.kwh), cost: r2(s.cost), durationS: s.durationS });
  const totals: ScopeStats['totals'] = {
    driveCount: drives.length,
    distanceMi: r2(distance),
    driveDurationS: duration,
    ratedMiUsed: r2(ratedAll),
    daysDriven: drivenDays.length,
    daysCovered: span.length > 0 ? dayNumber(span[span.length - 1]!) - dayNumber(span[0]!) + 1 : 0,
    chargeCount: charges.length,
    topUpCount: topUps,
    energyAddedKwh: r2(kwh),
    chargeDurationS: ac.durationS + dc.durationS,
    cost: r2(cost),
    costKnownKwh: r2(costKnownKwh),
    ac: tidy(ac),
    dc: tidy(dc),
  };
  if (all.mi > 0 && all.rated > 0) {
    totals.netWhPerMi = r1((all.rated * k) / all.mi);
    totals.effPct = r1((all.mi / all.rated) * 100);
  }
  if (grossMi > 0 && grossRated > 0) totals.grossWhPerMi = r1((grossRated * k) / grossMi);
  if (lastOdo !== undefined) {
    totals.odometerMi = r1(lastOdo);
    if (firstOdo !== undefined) totals.odometerDeltaMi = r1(lastOdo - firstOdo);
  }
  if (drives.some((p) => p.path.length > 0)) {
    if (year === undefined) totals.uniqueCells = sh.cells.size;
    else {
      const bit = sh.yearBit(year);
      let n = 0;
      for (const mask of sh.cells.values()) if (mask & bit) n++;
      totals.uniqueCells = n;
    }
  }

  const months = [...new Set([...monthAll.keys(), ...monthCharge.keys()])].sort();
  const out: ScopeStats = {
    scope,
    v: STATS_VERSION,
    computedAt: sh.now,
    k,
    kSource: sh.kSource,
    totals,
    records,
    // A bucket that only ever saw drives too short to count says nothing.
    byTemp: [...byTemp].filter(([, a]) => a.n > 0).sort((a, b) => a[0] - b[0]).map(([tempC, a]) => ({ tempC, b: a.bucket(k) })),
    bySpeed: [...bySpeed].filter(([, a]) => a.n > 0).sort((a, b) => a[0] - b[0]).map(([mph, a]) => ({ mph, b: a.bucket(k) })),
    byMonth: months.map((month) => {
      const mc = monthCharge.get(month);
      const ma = monthAll.get(month);
      return {
        month,
        b: (byMonth.get(month) ?? new Acc()).bucket(k),
        // Every drive of the month, including the ones too short to count toward efficiency in `b`.
        mi: r1(ma?.mi ?? 0),
        drives: ma?.drives ?? 0,
        kwh: r2(mc?.kwh ?? 0),
        cost: r2(mc?.cost ?? 0),
        chargeCount: mc?.count ?? 0,
      };
    }),
    speedHist: [...speedBins].sort((a, b) => a[0] - b[0]).map(([mph, seconds]) => ({ mph, seconds: Math.round(seconds) })),
    driveLengthHist: LENGTH_BOUNDS.map((mi, i) => ({ mi, n: lengthHist[i]! })),
    patterns: { driveStarts, chargeStarts, driveMiByWeekday: miByWeekday.map(r1) },
    charging: {
      startSocHist: startSoc,
      endSocHist: endSoc,
      chargeDays: chargeDays.size,
      daysEndedAbove90: above90.size,
      sessionsToFull: toFull,
      dcCurve: [...curve].sort((a, b) => a[0] - b[0]).map(([soc, list]) => {
        list.sort((a, b) => a - b);
        return { soc, medianKw: r1(quantile(list, 0.5)), p90Kw: r1(quantile(list, 0.9)), n: list.length };
      }),
      acPowerHist: AC_POWER_BOUNDS.map((kw, i) => ({ kw, n: acPower[i]! })),
      topPlaces: [...placeAcc]
        .sort((a, b) => b[1].count - a[1].count || b[1].kwh - a[1].kwh || (a[0] < b[0] ? -1 : 1))
        .slice(0, LIMITS.topPlaces)
        .map(([name, p]) => {
          const row: ScopeStats['charging']['topPlaces'][number] = {
            name,
            count: p.count,
            kwh: r1(p.kwh),
            type: p.ac > 0 && p.dc > 0 ? 'mixed' : p.dc > 0 ? 'dc' : 'ac',
          };
          if (p.hasCost) row.cost = r2(p.cost);
          return row;
        }),
    },
    drain: drainSummary(gaps, sh),
    visited: {
      regions: [...regions.values()].sort((a, b) => b.drives - a.drives || (a.code < b.code ? -1 : 1)),
      countries: [...new Set([...regions.values()].sort((a, b) => (a.firstDay < b.firstDay ? -1 : 1)).map((r) => r.country))],
    },
    destinations,
  };
  if (year !== undefined) out.year = year;
  if (Number.isFinite(firstAt)) out.firstAt = firstAt;
  if (Number.isFinite(lastAt)) out.lastAt = lastAt;
  if (acKwh > 0) out.patterns.offPeakChargeKwhPct = r1((acOffPeakKwh / acKwh) * 100);
  if (farthest > 0 && sh.homes.length > 0) out.visited.farthestFromHomeMi = r1(farthest);
  if (costKnownKwh > 0) {
    const per: NonNullable<ScopeStats['charging']['costPerKwh']> = { all: round(cost / costKnownKwh, 3) };
    if (costKnown.ac.kwh > 0) per.ac = round(costKnown.ac.cost / costKnown.ac.kwh, 3);
    if (costKnown.dc.kwh > 0) per.dc = round(costKnown.dc.cost / costKnown.dc.kwh, 3);
    out.charging.costPerKwh = per;
  }
  if (scope === 'year') {
    out.byWeek = weekKeys.map((week) => {
      const w = weeks.get(week)!;
      return { week, mi: r1(w.mi), drives: w.drives, kwh: r2(w.kwh), cost: r2(w.cost) };
    });
    out.calendar = {};
    for (const d of dayKeys) {
      const v = days.get(d)!;
      const cell: NonNullable<ScopeStats['calendar']>[string] = { mi: r1(v.mi), n: v.n };
      if (v.kwh > 0) cell.kwh = r2(v.kwh);
      if (v.hasCost) cell.cost = r2(v.cost);
      if (v.s > 0) cell.s = v.s;
      out.calendar[d] = cell;
    }
  }
  return out;
}

// --------------------------------------------------------------- lifetime

function milestones(drives: readonly PDrive[], charges: readonly StatCharge[]): NonNullable<ScopeStats['milestones']> {
  const out: NonNullable<ScopeStats['milestones']> = [];
  const fmt = (n: number): string => n.toLocaleString('en-US');
  const nth = (n: number): string => `${fmt(n)}th`;

  let odo: number | undefined;
  const seen = new Set<string>();
  let count = 0;
  for (const p of drives) {
    const d = p.d;
    count++;
    if ([1000, 2500, 5000, 10_000, 25_000].includes(count)) out.push({ key: `drives_${count}`, label: `${nth(count)} drive`, day: d.day });
    const end = d.endOdometerMi;
    if (end !== undefined) {
      // Marks already behind the car when its history starts are not milestones.
      odo ??= d.startOdometerMi ?? end;
      for (let mark = (Math.floor(odo / 10_000) + 1) * 10_000; mark <= end; mark += 10_000) {
        out.push({ key: `odo_${mark}`, label: `${fmt(mark)} miles`, day: d.day });
      }
      odo = Math.max(odo, end);
    }
    for (const code of p.regions) {
      if (seen.has(code)) continue;
      // The region the history starts in is not a discovery.
      if (seen.size > 0) out.push({ key: `region_${code}`, label: `First drive in ${regionByCode(code)?.name ?? code}`, day: d.day });
      seen.add(code);
    }
  }

  let kwh = 0;
  let dcSessions = 0;
  for (const c of charges) {
    const before = Math.floor(kwh / 1000);
    kwh += c.energyAddedKwh;
    for (let mwh = before + 1; mwh <= Math.floor(kwh / 1000); mwh++) {
      out.push({ key: `mwh_${mwh}`, label: `${fmt(mwh)} MWh charged`, day: c.day });
    }
    if (c.type === 'dc' && c.energyAddedKwh >= TOP_UP_KWH) {
      dcSessions++;
      if ([100, 250, 500, 1000].includes(dcSessions)) {
        out.push({ key: `dc_${dcSessions}`, label: `${nth(dcSessions)} fast charge`, day: c.day });
      }
    }
  }
  return out.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
}

function mileage(drives: readonly PDrive[], odometerAt: (t: number) => number | undefined): ScopeStats['mileage'] {
  const withOdo = drives.filter((p) => p.d.endOdometerMi !== undefined);
  if (withOdo.length === 0) return undefined;
  const first = withOdo[0]!.d;
  const last = withOdo[withOdo.length - 1]!.d;
  const perDay = (days: number): number => {
    const spanDays = Math.max(1, Math.min(days, (last.endAt - first.startAt) / 86_400_000));
    const from = odometerAt(last.endAt - spanDays * 86_400_000) ?? first.startOdometerMi ?? first.endOdometerMi!;
    return Math.max(0, (last.endOdometerMi! - from) / spanDays);
  };
  const months = new Map<string, number>();
  for (const p of withOdo) months.set(p.d.month, p.d.endOdometerMi!);
  const perDay365 = perDay(365);
  return {
    perDay30: r1(perDay(30)),
    perDay365: r1(perDay365),
    projectedYearMi: Math.round(perDay365 * 365),
    series: [...months].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([month, odometerMi]) => ({ month, odometerMi: Math.round(odometerMi) })),
  };
}

// --------------------------------------------------------------------- main

export function buildStats(input: StatsInput): StatsOutput {
  const tz = input.timezone;
  const rawDrives = [...input.drives].sort((a, b) => a.startAt - b.startAt || (a.id < b.id ? -1 : 1));
  const charges = [...input.charges].sort((a, b) => a.startAt - b.startAt || (a.id < b.id ? -1 : 1));
  const { k, kSource } = deriveK(charges, input.model);

  const inside = chargesInside(rawDrives, charges);
  const drives = rawDrives.map((d) => prepareDrive(d, tz, inside.get(d)));
  const gaps = buildGaps(rawDrives, charges, input.places);
  const odometerAt = odometerIndex(rawDrives, charges);
  const regionOf = (lat: number, lng: number): string | undefined => regionAt(lat, lng)?.code;
  const tripResult = buildTrips(drives, charges, input.places, tz, regionOf);

  const years = [...new Set([...rawDrives.map((d) => d.year), ...charges.map((c) => c.year)])].sort((a, b) => a - b);
  // One bit per year; a history longer than 30 years shares the last bit.
  const yearBit = (year: number): number => 1 << Math.min(30, Math.max(0, years.indexOf(year)));
  const cells = new Map<number, number>();
  const farMi = new Map<PDrive, number>();
  for (const p of drives) {
    markCells(cells, p.path, yearBit(p.d.year));
    const home = homeAt(tripResult.homes, p.d.startAt);
    if (!home) continue;
    let far = 0;
    for (let i = 0; i < p.path.length; i += 2) far = Math.max(far, haversineM(home, { lat: p.path[i]!, lng: p.path[i + 1]! }));
    farMi.set(p, far / M_PER_MI);
  }

  const { names: chargeNames, spots } = nameCharges(charges, input.places);
  const gapMonth = new Map<Gap, string>();
  for (const g of gaps) gapMonth.set(g, monthKey(g.startAt, tz));
  const sh: Shared = { tz, now: input.now, k, kSource, places: input.places, cells, yearBit, homes: tripResult.homes, farMi, chargeNames, spots, gapMonth };

  const lifetime = scopeStats('lifetime', undefined, drives, charges, gaps, tripResult.all, sh);
  const capacity = buildCapacity(charges, k, odometerAt);
  if (capacity) {
    lifetime.capacity = capacity;
    if (capacity.newKwh > 0) setNum(lifetime.charging, 'cycles', r1(lifetime.totals.energyAddedKwh / capacity.newKwh));
  }
  const miles = mileage(drives, odometerAt);
  if (miles) lifetime.mileage = miles;
  const projection = buildProjection(capacity, miles ? miles.perDay365 * 365 : undefined);
  if (projection) lifetime.projection = projection;
  lifetime.milestones = milestones(drives, charges);

  const yearDocs = years.map((year) => {
    const doc = scopeStats(
      'year',
      year,
      drives.filter((p) => p.d.year === year),
      charges.filter((c) => c.year === year),
      gaps.filter((g) => gapMonth.get(g)!.startsWith(`${year}-`)),
      tripResult.all.filter((t) => t.startDay.startsWith(`${year}-`)),
      sh,
    );
    if (capacity && capacity.newKwh > 0) setNum(doc.charging, 'cycles', r1(doc.totals.energyAddedKwh / capacity.newKwh));
    return doc;
  });

  const daily = new Map<string, StatDaily>();
  for (const d of input.daily ?? []) daily.set(d.day, d);
  const prior = new Map((input.priorDrain ?? []).map((g) => [g.startAt, g]));
  const drainGaps: DrainGap[] = gaps
    .filter((g) => g.parked)
    .slice(-LIMITS.drainGaps)
    .reverse()
    .map((g) => {
      const lost = g.drop ?? 0;
      const row: DrainGap = {
        startAt: g.startAt,
        endAt: g.endAt,
        hours: r1(g.hours),
        startPct: g.startPct ?? 0,
        endPct: g.endPct ?? 0,
        ratedMiLost: r2(lost),
        avgW: r1((lost * k) / g.hours),
      };
      if (g.place) row.place = g.place;
      const seen = annotateGap(g.startAt, g.endAt, daily, tz);
      const before = prior.get(g.startAt);
      setNum(row, 'asleepPct', seen.asleepPct ?? before?.asleepPct);
      const sentry = seen.sentry ?? before?.sentry;
      if (sentry !== undefined) row.sentry = sentry;
      return row;
    });
  const drain: DrainDoc = { computedAt: input.now, gaps: drainGaps };

  return { lifetime, years: yearDocs, trips: { computedAt: input.now, trips: tripResult.trips }, drain };
}
