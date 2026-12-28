/**
 * Firestore side of the stats engine: load one vehicle's history, run the
 * pure builder, overwrite vehicles/{vin}/stats/*.
 *
 * Cost of one run: one read per drive and per charge (field masks keep the
 * payload small, not the count), plus about twenty small reads, and one write
 * per stats document (lifetime, one per year, trips, drain).
 */
import { Timestamp, type DocumentData, type Firestore, type Query } from 'firebase-admin/firestore';
import { loadAppConfig, loadPlaces } from '../firebase';
import type { Place, VehicleModel } from '../types';
import { dayKey } from '../util/time';
import { vinTail } from '../util/units';
import { buildStats } from './build';
import { STATS_VERSION, type ScopeStats, type StatCharge, type StatDaily, type StatDrive, type StatsInput, type StatsOutput } from './types';

const DRIVE_FIELDS = [
  'startAt', 'endAt', 'durationS', 'distanceMi', 'day', 'month', 'year', 'startBattery', 'endBattery',
  'startRangeMi', 'endRangeMi', 'avgSpeedMph', 'maxSpeedMph', 'outsideTempC', 'startOdometerMi', 'endOdometerMi',
  'startLat', 'startLng', 'endLat', 'endLng', 'polyline', 'series.t', 'series.speed', 'series.battery',
];
const CHARGE_FIELDS = [
  'startAt', 'endAt', 'durationS', 'day', 'month', 'year', 'startBattery', 'endBattery', 'startRangeMi', 'endRangeMi',
  'energyAddedKwh', 'type', 'maxPowerKw', 'cost', 'lat', 'lng', 'place', 'odometerMi', 'series',
];
const PAGE = 1000;
/** Daily documents re-read each run; older gaps keep the annotation they were given. */
const DAILY_LOOKBACK_DAYS = 14;

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
const ms = (v: unknown): number | undefined => (v instanceof Timestamp ? v.toMillis() : undefined);
const nums = (v: unknown): number[] | undefined =>
  Array.isArray(v) ? v.map((x) => (typeof x === 'number' && Number.isFinite(x) ? x : 0)) : undefined;

async function readAll(query: Query): Promise<{ id: string; data: DocumentData }[]> {
  const out: { id: string; data: DocumentData }[] = [];
  let q = query.orderBy('startAt').limit(PAGE);
  for (;;) {
    const snap = await q.get();
    for (const doc of snap.docs) out.push({ id: doc.id, data: doc.data() });
    const last = snap.docs[snap.docs.length - 1];
    if (snap.size < PAGE || !last) return out;
    q = query.orderBy('startAt').startAfter(last).limit(PAGE);
  }
}

/** Tolerant of anything the importer or an older poller wrote: a row missing its times is skipped. */
export function toStatDrive(id: string, d: DocumentData): StatDrive | undefined {
  const startAt = ms(d.startAt);
  const endAt = ms(d.endAt);
  const day = str(d.day);
  if (startAt === undefined || endAt === undefined || !day) return undefined;
  const t = nums(d.series?.t);
  const speed = nums(d.series?.speed);
  return {
    id,
    startAt,
    endAt,
    durationS: num(d.durationS) ?? Math.max(0, Math.round((endAt - startAt) / 1000)),
    distanceMi: Math.max(0, num(d.distanceMi) ?? 0),
    day,
    month: str(d.month) ?? day.slice(0, 7),
    year: num(d.year) ?? Number(day.slice(0, 4)),
    startBattery: num(d.startBattery),
    endBattery: num(d.endBattery),
    startRangeMi: num(d.startRangeMi),
    endRangeMi: num(d.endRangeMi),
    avgSpeedMph: num(d.avgSpeedMph),
    maxSpeedMph: num(d.maxSpeedMph),
    outsideTempC: num(d.outsideTempC),
    startOdometerMi: num(d.startOdometerMi),
    endOdometerMi: num(d.endOdometerMi),
    startLat: num(d.startLat),
    startLng: num(d.startLng),
    endLat: num(d.endLat),
    endLng: num(d.endLng),
    polyline: str(d.polyline),
    series: t && speed ? { t, speed, battery: nums(d.series?.battery) } : undefined,
  };
}

export function toStatCharge(id: string, d: DocumentData): StatCharge | undefined {
  const startAt = ms(d.startAt);
  const endAt = ms(d.endAt);
  const day = str(d.day);
  if (startAt === undefined || endAt === undefined || !day) return undefined;
  const t = nums(d.series?.t);
  const power = nums(d.series?.power);
  const battery = nums(d.series?.battery);
  return {
    id,
    startAt,
    endAt,
    durationS: num(d.durationS) ?? Math.max(0, Math.round((endAt - startAt) / 1000)),
    day,
    month: str(d.month) ?? day.slice(0, 7),
    year: num(d.year) ?? Number(day.slice(0, 4)),
    startBattery: num(d.startBattery),
    endBattery: num(d.endBattery),
    startRangeMi: num(d.startRangeMi),
    endRangeMi: num(d.endRangeMi),
    energyAddedKwh: Math.max(0, num(d.energyAddedKwh) ?? 0),
    type: d.type === 'dc' ? 'dc' : 'ac',
    maxPowerKw: num(d.maxPowerKw),
    cost: num(d.cost),
    lat: num(d.lat),
    lng: num(d.lng),
    place: str(d.place),
    odometerMi: num(d.odometerMi),
    series: t && power && battery ? { t, power, battery } : undefined,
  };
}

export interface LoadOptions {
  timezone: string;
  places: readonly Place[];
  model?: VehicleModel;
  now: number;
}

export async function loadStatsInput(fs: Firestore, vin: string, opts: LoadOptions): Promise<StatsInput> {
  const base = fs.doc(`vehicles/${vin}`);
  const since = dayKey(opts.now - DAILY_LOOKBACK_DAYS * 86_400_000, opts.timezone);
  const [driveRows, chargeRows, dailySnap, drainSnap] = await Promise.all([
    readAll(base.collection('drives').select(...DRIVE_FIELDS)),
    readAll(base.collection('charges').select(...CHARGE_FIELDS)),
    base.collection('daily').where('day', '>=', since).select('day', 'states', 'samples').get(),
    base.collection('stats').doc('drain').get(),
  ]);

  const daily: StatDaily[] = [];
  for (const doc of dailySnap.docs) {
    const d = doc.data();
    if (typeof d.day !== 'string' || !Array.isArray(d.states)) continue;
    daily.push({ day: d.day, states: d.states as StatDaily['states'], samples: Array.isArray(d.samples) ? (d.samples as StatDaily['samples']) : undefined });
  }
  const priorDrain: NonNullable<StatsInput['priorDrain']>[number][] = [];
  const priorGaps: unknown = drainSnap.data()?.gaps;
  if (Array.isArray(priorGaps)) {
    for (const g of priorGaps as DocumentData[]) {
      const startAt = ms(g.startAt);
      if (startAt === undefined || (g.asleepPct === undefined && g.sentry === undefined)) continue;
      priorDrain.push({ startAt, asleepPct: num(g.asleepPct), sentry: typeof g.sentry === 'boolean' ? g.sentry : undefined });
    }
  }

  return {
    drives: driveRows.map((r) => toStatDrive(r.id, r.data)).filter((d): d is StatDrive => d !== undefined),
    charges: chargeRows.map((r) => toStatCharge(r.id, r.data)).filter((c): c is StatCharge => c !== undefined),
    places: opts.places,
    timezone: opts.timezone,
    model: opts.model,
    now: opts.now,
    daily,
    priorDrain,
  };
}

// ------------------------------------------------------------------- output

const ts = (v: number): Timestamp => Timestamp.fromMillis(v);

function scopeDoc(s: ScopeStats): DocumentData {
  const records: DocumentData = {};
  for (const [key, r] of Object.entries(s.records)) records[key] = r.at !== undefined ? { ...r, at: ts(r.at) } : r;
  return {
    ...s,
    computedAt: ts(s.computedAt),
    ...(s.firstAt !== undefined ? { firstAt: ts(s.firstAt) } : {}),
    ...(s.lastAt !== undefined ? { lastAt: ts(s.lastAt) } : {}),
    records,
  };
}

export interface StatsDocument {
  id: string;
  data: DocumentData;
  /** JSON length, a fair stand-in for the stored size (limit 1,048,576 bytes). */
  bytes: number;
}

/** The documents of one vehicle, as they are stored under vehicles/{vin}/stats. */
export function toDocuments(out: StatsOutput): StatsDocument[] {
  const docs: { id: string; data: DocumentData }[] = [
    { id: 'lifetime', data: scopeDoc(out.lifetime) },
    ...out.years.map((y) => ({ id: `year_${y.year}`, data: scopeDoc(y) })),
    { id: 'trips', data: { computedAt: ts(out.trips.computedAt), trips: out.trips.trips.map((t) => ({ ...t, startAt: ts(t.startAt), endAt: ts(t.endAt) })) } },
    {
      id: 'drain',
      data: {
        computedAt: ts(out.drain.computedAt),
        gaps: out.drain.gaps.map((g) => ({ ...g, startAt: ts(g.startAt), endAt: ts(g.endAt) })),
      },
    },
  ];
  return docs.map((d) => ({ ...d, bytes: JSON.stringify(d.data).length }));
}

/** Full overwrite, in one batch. Refuses a document that would not fit. */
export async function writeStats(fs: Firestore, vin: string, docs: readonly StatsDocument[]): Promise<void> {
  const tooBig = docs.find((d) => d.bytes > 900_000);
  if (tooBig) throw new Error(`stats/${tooBig.id} would be ${tooBig.bytes} bytes`);
  const batch = fs.batch();
  for (const d of docs) batch.set(fs.doc(`vehicles/${vin}/stats/${d.id}`), d.data);
  await batch.commit();
}

// ------------------------------------------------------------------- runner

export interface StatsRun {
  vin: string;
  outcome: 'written' | 'unchanged' | 'skipped';
  reason?: string;
  drives?: number;
  charges?: number;
  docs?: number;
  ms?: number;
}

export interface RunOptions {
  /** Recompute even when nothing was recorded since the last run. */
  force?: boolean;
  /** Recompute a sold vehicle (the backfill script; never the nightly job). */
  includeSold?: boolean;
  timezone?: string;
  places?: readonly Place[];
}

const MODELS: readonly string[] = ['models', 'model3', 'modelx', 'modely', 'cybertruck', 'unknown'];

/**
 * Recompute one vehicle. Two reads decide whether there is anything to do:
 * with no drive or charge recorded since the last run, the documents on disk
 * are already right and the history is not read at all.
 */
export async function computeVehicleStats(fs: Firestore, vin: string, now: number, opts: RunOptions = {}): Promise<StatsRun> {
  const started = Date.now();
  const [vSnap, lifeSnap] = await Promise.all([fs.doc(`vehicles/${vin}`).get(), fs.doc(`vehicles/${vin}/stats/lifetime`).get()]);
  const v = vSnap.data();
  if (!v) return { vin, outcome: 'skipped', reason: 'unknown vehicle' };
  if (v.sold === true && !opts.includeSold) return { vin, outcome: 'skipped', reason: 'sold' };

  const life = lifeSnap.data();
  if (!opts.force && life && life.v === STATS_VERSION) {
    const lastRecorded = ms(v.totals?.lastAt) ?? 0;
    const sameCounts =
      life.totals?.driveCount === v.totals?.driveCount && life.totals?.chargeCount === v.totals?.chargeCount;
    if (sameCounts && (ms(life.lastAt) ?? 0) >= lastRecorded) return { vin, outcome: 'unchanged' };
  }

  const timezone = opts.timezone ?? (await loadAppConfig(fs)).timezone;
  const places = opts.places ?? (await loadPlaces(fs));
  const model = MODELS.includes(v.model) ? (v.model as VehicleModel) : undefined;
  const input = await loadStatsInput(fs, vin, { timezone, places, model, now });
  const docs = toDocuments(buildStats(input));
  await writeStats(fs, vin, docs);
  return { vin, outcome: 'written', drives: input.drives.length, charges: input.charges.length, docs: docs.length, ms: Date.now() - started };
}

/** Every vehicle that is linked and not sold. One failure never stops the others. */
export async function computeActiveVehicleStats(
  fs: Firestore,
  now: number,
  log: (message: string, data: Record<string, unknown>) => void,
  /** VINs to recompute even with no new drive or charge (their costs changed). */
  force: readonly string[] = [],
): Promise<StatsRun[]> {
  const snap = await fs.collection('vehicles').where('linked', '==', true).get();
  const runs: StatsRun[] = [];
  for (const doc of snap.docs) {
    if (doc.data().sold === true) continue;
    try {
      const run = await computeVehicleStats(fs, doc.id, now, { force: force.includes(doc.id) });
      runs.push(run);
      log('stats', { ...run, vin: vinTail(doc.id) });
    } catch (err) {
      runs.push({ vin: doc.id, outcome: 'skipped', reason: 'error' });
      log('stats failed', { vin: vinTail(doc.id), error: err instanceof Error ? err.message : String(err) });
    }
  }
  return runs;
}
