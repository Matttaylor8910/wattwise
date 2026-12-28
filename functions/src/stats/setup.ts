/**
 * Efficiency by setup: a vehicle's drives cut by what was fitted to it (roof
 * rack, tent, wheel sets), as `vehicles/{vin}/stats/setup` of docs/SETUP.md.
 * Pure and deterministic, like the main builder, and built on the same drive
 * preparation so its figures agree with the Efficiency page.
 */
import type { VehicleModel } from '../types';
import { dayKey } from '../util/time';
import { round } from '../util/units';
import { chargesInside, deriveK, prepareDrive, type PDrive } from './timeline';
import type { StatCharge, StatDrive } from './types';

/** Bump when a formula or threshold changes, so the nightly job recomputes without a new drive or fitment. */
export const SETUP_VERSION = 1;

export const SETUP = {
  /** A side of a comparison (a period, the miles with an item, the miles without) needs this many eligible miles... */
  enoughMi: 150,
  /** ...over this many eligible drives before the app gives a verdict. */
  enoughDrives: 10,
  /** Width of an outside-temperature bucket, the same as `byTemp` in docs/STATS.md. */
  tempBucketC: 5,
  /** A temperature bucket is compared only when each side drove this far in it. */
  tempBucketMinMi: 20,
  /** The compared buckets must hold this share of the car's eligible miles, or there is no adjusted figure. */
  tempMinShare: 0.5,
} as const;

export const FITMENT_KINDS = ['rack', 'tent', 'wheels', 'other'] as const;
export type FitmentKind = (typeof FITMENT_KINDS)[number];

/** The fields of vehicles/{vin}/fitments/{id} the builder reads. Days are `YYYY-MM-DD` in the household timezone. */
export interface StatFitment {
  id: string;
  kind: FitmentKind;
  name: string;
  fittedOn: string;
  /** Absent = still on the car. The period is [fittedOn, removedOn). */
  removedOn?: string;
}

export interface SetupInput {
  drives: readonly StatDrive[];
  charges: readonly StatCharge[];
  fitments: readonly StatFitment[];
  timezone: string;
  model?: VehicleModel;
  now: number;
}

export interface SetupPeriod {
  key: string;
  label: string;
  from: string;
  to?: string;
  fitmentIds: string[];
  /** Every drive of the period; the Wh/mi figures use the drives that count toward efficiency. */
  mi: number;
  drives: number;
  netWhPerMi?: number;
  tempAdjWhPerMi?: number;
  avgTempC?: number;
  enough: boolean;
}

export interface SetupItem {
  id: string;
  name: string;
  kind: FitmentKind;
  miFitted: number;
  withWhPerMi?: number;
  withoutWhPerMi?: number;
  deltaPct?: number;
  enough: boolean;
}

export interface SetupStats {
  v: number;
  /** Epoch ms here, a Timestamp in Firestore. */
  updatedAt: number;
  periods: SetupPeriod[];
  byFitment: SetupItem[];
}

const DAY_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const r1 = (n: number): number => round(n, 1);

/** Tolerant reader of a fitment document: anything the security rules would have refused is skipped. */
export function toStatFitment(id: string, d: Record<string, unknown>): StatFitment | undefined {
  const kind = FITMENT_KINDS.find((k) => k === d.kind);
  const name = typeof d.name === 'string' ? d.name.trim() : '';
  if (!kind || !name || typeof d.fittedOn !== 'string' || !DAY_RE.test(d.fittedOn)) return undefined;
  const f: StatFitment = { id, kind, name, fittedOn: d.fittedOn };
  if (typeof d.removedOn === 'string' && DAY_RE.test(d.removedOn)) f.removedOn = d.removedOn;
  return f;
}

/** Fitments of one kind sharing a name (whatever its case) are the same accessory fitted more than once. */
export const itemKey = (f: Pick<StatFitment, 'kind' | 'name'>): string => `${f.kind}|${f.name.trim().toLowerCase()}`;

const fittedOnDay = (f: StatFitment, day: string): boolean => f.fittedOn <= day && (f.removedOn === undefined || day < f.removedOn);
const byFitted = (a: StatFitment, b: StatFitment): number => (a.fittedOn < b.fittedOn ? -1 : a.fittedOn > b.fittedOn ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** One side of a comparison: every drive for the miles, the eligible ones for consumption, by temperature bucket. */
class Side {
  allMi = 0;
  allN = 0;
  n = 0;
  mi = 0;
  rated = 0;
  tempSum = 0;
  tempWeight = 0;
  /** Eligible miles with a known outside temperature. */
  tempMi = 0;
  readonly buckets = new Map<number, { mi: number; rated: number }>();

  add(p: PDrive): void {
    this.allMi += p.d.distanceMi;
    this.allN++;
    if (!p.counted) return;
    this.n++;
    this.mi += p.d.distanceMi;
    this.rated += p.used;
    const t = p.d.outsideTempC;
    if (t === undefined) return;
    const w = Math.max(1, p.d.durationS);
    this.tempSum += t * w;
    this.tempWeight += w;
    this.tempMi += p.d.distanceMi;
    const lower = Math.floor(t / SETUP.tempBucketC) * SETUP.tempBucketC;
    const b = this.buckets.get(lower) ?? { mi: 0, rated: 0 };
    b.mi += p.d.distanceMi;
    b.rated += p.used;
    this.buckets.set(lower, b);
  }

  whPerMi(k: number): number | undefined {
    return this.mi > 0 && this.rated > 0 ? (this.rated * k) / this.mi : undefined;
  }

  get enough(): boolean {
    return this.mi >= SETUP.enoughMi && this.n >= SETUP.enoughDrives;
  }
}

/**
 * Both sides reweighted to the car's own spread of miles over temperature
 * buckets, using only the buckets where each side drove far enough. Undefined
 * when those buckets hold too small a share of the car's miles.
 */
function temperatureAdjusted(a: Side, b: Side, overall: Side, k: number): [number, number] | undefined {
  let weight = 0;
  let sumA = 0;
  let sumB = 0;
  for (const [lower, all] of overall.buckets) {
    const x = a.buckets.get(lower);
    const y = b.buckets.get(lower);
    if (!x || !y || x.mi < SETUP.tempBucketMinMi || y.mi < SETUP.tempBucketMinMi) continue;
    weight += all.mi;
    sumA += (all.mi * x.rated) / x.mi;
    sumB += (all.mi * y.rated) / y.mi;
  }
  if (!(overall.tempMi > 0) || weight / overall.tempMi < SETUP.tempMinShare || !(sumA > 0) || !(sumB > 0)) return undefined;
  return [(sumA / weight) * k, (sumB / weight) * k];
}

const KIND_ORDER: Record<FitmentKind, number> = { rack: 0, tent: 1, other: 2, wheels: 3 };

/** "Mars roof rack + Aeroblade tent, All-terrain set"; "No accessories" with nothing fitted. */
function periodLabel(active: readonly StatFitment[]): string {
  const names = (list: readonly StatFitment[]): string[] => {
    const seen = new Set<string>();
    return [...list]
      .sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || byFitted(a, b))
      .filter((f) => !seen.has(itemKey(f)) && !!seen.add(itemKey(f)))
      .map((f) => f.name);
  };
  const extras = names(active.filter((f) => f.kind !== 'wheels')).join(' + ');
  const wheels = names(active.filter((f) => f.kind === 'wheels')).join(' + ');
  return [extras, wheels].filter((s) => s !== '').join(', ') || 'No accessories';
}

/**
 * The drives as the main builder counts them (same order, same `k`, same
 * eligibility), without decoding routes: where a drive went does not matter here.
 */
export function prepareForSetup(input: Pick<SetupInput, 'drives' | 'charges' | 'timezone' | 'model'>): { k: number; drives: PDrive[] } {
  const raw = [...input.drives].sort((a, b) => a.startAt - b.startAt || (a.id < b.id ? -1 : 1));
  const charges = [...input.charges].sort((a, b) => a.startAt - b.startAt || (a.id < b.id ? -1 : 1));
  const { k } = deriveK(charges, input.model);
  const inside = chargesInside(raw, charges);
  const drives = raw.map((d) =>
    prepareDrive({ ...d, polyline: undefined, startLat: undefined, startLng: undefined, endLat: undefined, endLng: undefined }, input.timezone, inside.get(d)),
  );
  return { k, drives };
}

export function buildSetup(input: SetupInput): SetupStats {
  const out: SetupStats = { v: SETUP_VERSION, updatedAt: input.now, periods: [], byFitment: [] };
  const fitments = [...input.fitments].sort(byFitted);
  if (fitments.length === 0) return out;

  const { k, drives } = prepareForSetup(input);
  // The household's day a drive started on decides which setup it belongs to.
  const days = drives.map((p) => dayKey(p.d.startAt, input.timezone));
  const overall = new Side();
  for (const p of drives) overall.add(p);

  // ---- periods: the history cut at every day the set of fitted items changed
  // A fitment taken off the day it went on was never on the car for a day.
  const real = fitments.filter((f) => f.removedOn === undefined || f.removedOn > f.fittedOn);
  const cuts = new Set<string>();
  for (const f of real) {
    cuts.add(f.fittedOn);
    if (f.removedOn !== undefined) cuts.add(f.removedOn);
  }
  const firstDriveDay = days.reduce<string | undefined>((min, d) => (min === undefined || d < min ? d : min), undefined);
  const firstCut = [...cuts].sort()[0];
  if (firstCut !== undefined) {
    if (firstDriveDay !== undefined && firstDriveDay < firstCut) cuts.add(firstDriveDay);
    const starts = [...cuts].sort();
    const spans: { from: string; active: StatFitment[]; items: string }[] = [];
    for (const from of starts) {
      const active = real.filter((f) => fittedOnDay(f, from));
      const items = [...new Set(active.map(itemKey))].sort().join('\n');
      const last = spans[spans.length - 1];
      if (last && last.items === items) {
        // The same things on the car (one refitted the day it came off): still one period.
        for (const f of active) if (!last.active.includes(f)) last.active.push(f);
      } else {
        spans.push({ from, active, items });
      }
    }
    const sides = spans.map(() => new Side());
    for (let i = 0; i < drives.length; i++) {
      const day = days[i]!;
      let at = -1;
      while (at + 1 < spans.length && spans[at + 1]!.from <= day) at++;
      if (at >= 0) sides[at]!.add(drives[i]!);
    }
    out.periods = spans.map((span, i) => {
      const side = sides[i]!;
      const next = spans[i + 1];
      const p: SetupPeriod = {
        key: span.from,
        label: periodLabel(span.active),
        from: span.from,
        fitmentIds: [...span.active].sort(byFitted).map((f) => f.id),
        mi: r1(side.allMi),
        drives: side.allN,
        enough: side.enough,
      };
      if (next) p.to = next.from;
      const net = side.whPerMi(k);
      if (net !== undefined) p.netWhPerMi = r1(net);
      // A period is set against the car's whole history: the buckets it drove enough in, weighted as the car drives.
      const adj = temperatureAdjusted(side, overall, overall, k);
      if (adj) p.tempAdjWhPerMi = r1(adj[0]);
      if (side.tempWeight > 0) p.avgTempC = r1(side.tempSum / side.tempWeight);
      return p;
    });
  }

  // ---- byFitment: each accessory or wheel set against the miles without it
  const groups = new Map<string, StatFitment[]>();
  for (const f of fitments) groups.set(itemKey(f), [...(groups.get(itemKey(f)) ?? []), f]);
  out.byFitment = [...groups.values()]
    .sort((a, b) => KIND_ORDER[a[0]!.kind] - KIND_ORDER[b[0]!.kind] || byFitted(a[0]!, b[0]!))
    .map((group) => {
      const latest = group[group.length - 1]!;
      const fitted = new Side();
      // Wheels: one set is on at a time, so "not this set" is the miles on every other set (stock included).
      const without = new Side();
      for (let i = 0; i < drives.length; i++) (group.some((f) => fittedOnDay(f, days[i]!)) ? fitted : without).add(drives[i]!);
      // A wheel set is shown on its own, so its own miles decide; an accessory needs both sides to compare.
      const item: SetupItem = {
        id: latest.id,
        name: latest.name,
        kind: latest.kind,
        miFitted: r1(fitted.allMi),
        enough: latest.kind === 'wheels' ? fitted.enough : fitted.enough && without.enough,
      };
      const rawWith = fitted.whPerMi(k);
      const rawWithout = without.whPerMi(k);
      const adj = rawWith !== undefined && rawWithout !== undefined ? temperatureAdjusted(fitted, without, overall, k) : undefined;
      const withWh = adj ? adj[0] : rawWith;
      const withoutWh = adj ? adj[1] : rawWithout;
      if (withWh !== undefined) item.withWhPerMi = r1(withWh);
      if (withoutWh !== undefined) item.withoutWhPerMi = r1(withoutWh);
      if (withWh !== undefined && withoutWh !== undefined && fitted.enough && without.enough) item.deltaPct = r1(((withWh - withoutWh) / withoutWh) * 100);
      return item;
    });
  return out;
}
