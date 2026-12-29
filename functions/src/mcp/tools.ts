/**
 * What a connected assistant can ask of Wattwise. The data tools are reads of
 * documents the app already stores (docs/ARCHITECTURE.md, docs/STATS.md):
 * they never call Tesla, wake a car, send a command or write anything.
 *
 * The command tools at the end are the exception. They exist only for a
 * connection that was granted the `control` scope, they send only what
 * src/commands/allowlist.ts allows, and all of them go through CommandService.
 *
 * Results are shaped for a model: short keys with the unit in the name (Mi,
 * Kwh, Usd, Pct, F), local times in the household timezone, absent values left
 * out rather than printed as null, and only the last 4 characters of a VIN.
 */
import { Timestamp, type CollectionReference, type DocumentData, type Firestore, type Query } from 'firebase-admin/firestore';
import { ALLOWED, CommandRefused, commandsIn, type CommandGroup, type CommandSpec } from '../commands/allowlist';
import { VehicleRefused, type CommandRequest, type CommandResult, type CommandStatus } from '../commands/service';
import { COMMANDS } from '../config';
import { regionByCode } from '../stats/regions';
import type { AppConfig, Place } from '../types';
import { matchPlace } from '../util/geo';
import { decodePolyline, downsampleIndices, simplify } from '../util/polyline';
import { barToPsi, fmtDuration, round } from '../util/units';
import {
  addMonths,
  clean,
  dayRange,
  decodeCursor,
  encodeCursor,
  limitArg,
  localDay,
  localTime,
  minutes,
  modelLabel,
  ms,
  n,
  optBool,
  optDay,
  optEnum,
  optMonth,
  optNumber,
  optString,
  r,
  regionName,
  reqId,
  s,
  tempF,
  whereObject,
  whereText,
} from './format';
import { ToolError, type Args, type Principal, type ToolDef } from './types';

export interface ToolContext {
  fs: Firestore;
  now: () => number;
  config: () => Promise<AppConfig>;
  places: () => Promise<Place[]>;
  /** The command service. Without it the server has the data tools only. */
  commands?: CommandApi;
}

export interface CommandApi {
  run(req: CommandRequest): Promise<CommandResult>;
  status(vin: string, refresh?: boolean): Promise<CommandStatus>;
}

type Doc = DocumentData;

const LIST_DEFAULT = 20;
const LIST_MAX = 100;
/** Documents examined per call when a filter has to be applied in memory. */
const SCAN_MAX = 2000;
const ROUTE_POINTS_DEFAULT = 100;
const ROUTE_POINTS_MAX = 500;
const CURVE_POINTS = 24;
const TRIP_EVENTS_MAX = 200;
const MONTHS_MAX = 60;

const VEHICLE_ARG = {
  type: 'string',
  description:
    'Vehicle name or the last 4 characters of its VIN, as shown by list_vehicles (case-insensitive). ' +
    'May be omitted when the household has exactly one current vehicle. If two vehicles share a name, use the last 4.',
};
const FROM_ARG = { type: 'string', description: 'First day to include, YYYY-MM-DD, household local time.' };
const TO_ARG = { type: 'string', description: 'Last day to include, YYYY-MM-DD, household local time.' };
const CURSOR_ARG = { type: 'string', description: 'nextCursor from the previous page, to continue the list.' };
const ORDER_ARG = { type: 'string', enum: ['newest', 'oldest'], description: 'Sort by start time. Default newest.' };

const COST_SOURCE: Record<string, string> = {
  tesla: 'billed by Tesla',
  rate: 'estimated from the electricity rate',
  manual: 'entered by hand',
  teslascope: 'imported',
};

const BILL_NOTE =
  'Sessions marked rebuiltFromBill were not recorded at the time; they were rebuilt from a Tesla bill, ' +
  'so they have time, site, cost and energy but no battery levels, range or power.';

// ----------------------------------------------------------------- vehicles

interface Vehicle {
  vin: string;
  d: Doc;
}

function tail(vin: string): string {
  return vin.slice(-4).toUpperCase();
}

function vehicleStatus(d: Doc): 'current' | 'sold' | 'history-only' {
  if (d.sold === true) return 'sold';
  return d.linked === true ? 'current' : 'history-only';
}

function vehicleLabel(v: Vehicle): string {
  const status = vehicleStatus(v.d);
  return `${s(v.d.name) ?? 'Tesla'} (${modelLabel(v.d.model)}, VIN ending ${tail(v.vin)}${status === 'current' ? '' : `, ${status}`})`;
}

function vehicleRef(v: Vehicle): Record<string, unknown> {
  return clean({ name: s(v.d.name) ?? 'Tesla', model: modelLabel(v.d.model), vinLast4: tail(v.vin) });
}

const norm = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

async function loadVehicles(fs: Firestore): Promise<Vehicle[]> {
  const snap = await fs.collection('vehicles').limit(50).get();
  const order = { current: 0, 'history-only': 1, sold: 2 };
  return snap.docs
    .map((doc) => ({ vin: doc.id, d: doc.data() }))
    .sort(
      (a, b) =>
        order[vehicleStatus(a.d)] - order[vehicleStatus(b.d)] || (ms(b.d.totals?.lastAt) ?? 0) - (ms(a.d.totals?.lastAt) ?? 0),
    );
}

/**
 * The vehicle a caller means. Tried in order: the VIN or its last 4, the name
 * with its model ("Wattson Model S"), then the name. More than one match is an
 * error that lists the choices, never a guess.
 */
export function pickVehicle(vehicles: readonly Vehicle[], query: string | undefined): Vehicle {
  if (vehicles.length === 0) throw new ToolError('No vehicles yet. Link a Tesla account or import history in the Wattwise app first.');
  const choices = (): string => vehicles.map(vehicleLabel).join('; ');
  if (!query) {
    const current = vehicles.filter((v) => vehicleStatus(v.d) === 'current');
    if (current.length === 1) return current[0]!;
    if (vehicles.length === 1) return vehicles[0]!;
    throw new ToolError(`Which vehicle? Pass vehicle as a name or the last 4 of the VIN. Vehicles: ${choices()}.`);
  }
  const q = norm(query);
  const compact = q.replace(/ /g, '');
  const byVin = vehicles.filter((v) => v.vin.toLowerCase() === compact || tail(v.vin).toLowerCase() === compact);
  if (byVin.length === 1) return byVin[0]!;

  const nameOf = (v: Vehicle): string => norm(s(v.d.name) ?? '');
  const withModel = vehicles.filter((v) => norm(`${s(v.d.name) ?? ''} ${modelLabel(v.d.model)}`) === q);
  if (withModel.length === 1) return withModel[0]!;

  const byName = vehicles.filter((v) => q !== '' && (nameOf(v) === q || nameOf(v).startsWith(`${q} `)));
  if (byName.length === 1) return byName[0]!;
  const several = byVin.length > 1 ? byVin : withModel.length > 1 ? withModel : byName;
  if (several.length > 1) {
    throw new ToolError(
      `"${query}" matches ${several.length} vehicles: ${several.map(vehicleLabel).join('; ')}. ` +
        'Pass the last 4 of the VIN as vehicle to pick one.',
    );
  }
  throw new ToolError(`No vehicle matches "${query}". Vehicles: ${choices()}.`);
}

// ------------------------------------------------------------------- events

interface ScanOptions {
  fromMs?: number;
  toMs?: number;
  cursor?: Timestamp;
  newestFirst: boolean;
  limit: number;
  fields: readonly string[];
  keep?: (d: Doc) => boolean;
}

interface ScanResult {
  rows: { id: string; d: Doc }[];
  nextCursor?: string;
  /** True when the scan budget ran out before the page was full; nextCursor continues from there. */
  scanLimited?: boolean;
}

/**
 * One page of drives or charges ordered by start time. Only `startAt` is
 * queried, so no composite index is needed; other filters run in memory over
 * a bounded number of documents, and the cursor always resumes exactly after
 * the last document looked at.
 */
async function scanEvents(col: CollectionReference, o: ScanOptions): Promise<ScanResult> {
  const rows: { id: string; d: Doc }[] = [];
  let after = o.cursor;
  let scanned = 0;
  const batchSize = o.keep ? Math.min(Math.max(o.limit * 3, 60), 300) : o.limit + 1;
  for (;;) {
    let q: Query = col.orderBy('startAt', o.newestFirst ? 'desc' : 'asc');
    if (o.fromMs !== undefined) q = q.where('startAt', '>=', Timestamp.fromMillis(o.fromMs));
    if (o.toMs !== undefined) q = q.where('startAt', '<', Timestamp.fromMillis(o.toMs));
    if (after) q = q.startAfter(after);
    const snap = await q.select(...o.fields, 'startAt').limit(batchSize).get();
    for (const doc of snap.docs) {
      const d = doc.data();
      scanned++;
      if (o.keep && !o.keep(d)) {
        after = d.startAt;
        continue;
      }
      if (rows.length === o.limit) {
        // One more match exists: the page is full and there is a next one.
        return { rows, nextCursor: encodeCursor(rows[rows.length - 1]!.d.startAt) };
      }
      rows.push({ id: doc.id, d });
      after = d.startAt;
    }
    if (snap.size < batchSize) return { rows };
    if (scanned >= SCAN_MAX) return { rows, nextCursor: encodeCursor(after), scanLimited: true };
  }
}

const DRIVE_FIELDS = [
  'endAt', 'durationS', 'distanceMi', 'startBattery', 'endBattery', 'efficiencyPct', 'avgSpeedMph', 'outsideTempC',
  'startLat', 'startLng', 'endLat', 'endLng', 'startPlace', 'endPlace', 'partial',
] as const;

const CHARGE_FIELDS = [
  'endAt', 'durationS', 'startBattery', 'endBattery', 'energyAddedKwh', 'type', 'fastChargerType', 'maxPowerKw',
  'cost', 'costSource', 'lat', 'lng', 'place', 'source', 'billedKwh',
] as const;

function driveRow(id: string, d: Doc, tz: string): Record<string, unknown> {
  return clean({
    id,
    start: localTime(d.startAt, tz),
    durationMin: minutes(d.durationS),
    distanceMi: r(d.distanceMi, 1),
    batteryFromPct: r(d.startBattery),
    batteryToPct: r(d.endBattery),
    efficiencyPct: r(d.efficiencyPct),
    avgSpeedMph: r(d.avgSpeedMph),
    outsideTempF: tempF(d.outsideTempC),
    from: whereText(d.startPlace, d.startLat, d.startLng),
    to: whereText(d.endPlace, d.endLat, d.endLng),
    partial: d.partial === true ? true : undefined,
  });
}

const fromBill = (d: Doc): boolean => d.source === 'tesla';

function chargeRow(id: string, d: Doc, tz: string): Record<string, unknown> {
  const bill = fromBill(d);
  return clean({
    id,
    start: localTime(d.startAt, tz),
    durationMin: minutes(d.durationS),
    type: d.type === 'dc' ? 'dc' : 'ac',
    energyKwh: r(d.energyAddedKwh, 1),
    costUsd: r(d.cost, 2),
    costSource: d.cost === undefined ? undefined : (COST_SOURCE[d.costSource as string] ?? s(d.costSource)),
    batteryFromPct: bill ? undefined : r(d.startBattery),
    batteryToPct: bill ? undefined : r(d.endBattery),
    maxPowerKw: bill ? undefined : r(d.maxPowerKw),
    where: whereText(d.place, d.lat, d.lng),
    rebuiltFromBill: bill ? true : undefined,
  });
}

function sumOf(rows: readonly Record<string, unknown>[], key: string, digits: number): number {
  return round(rows.reduce((acc, row) => acc + (n(row[key]) ?? 0), 0), digits);
}

function pageInfo(result: ScanResult): Record<string, unknown> {
  return clean({
    nextCursor: result.nextCursor,
    note: result.scanLimited
      ? 'The filter matched few rows in the range searched so far. Call again with nextCursor to keep searching, or narrow the dates.'
      : undefined,
  });
}

// -------------------------------------------------------------------- stats

const SECTIONS = ['totals', 'efficiency', 'battery', 'charging', 'parked_loss', 'records', 'regions', 'milestones', 'patterns', 'setup'] as const;
type Section = (typeof SECTIONS)[number];
const DEFAULT_SECTIONS: readonly Section[] = ['totals', 'efficiency', 'battery', 'charging'];

function split(x: Doc | undefined): Record<string, unknown> | undefined {
  if (!x) return undefined;
  return clean({ sessions: n(x.count), energyKwh: r(x.kwh, 1), costUsd: r(x.cost, 2), time: n(x.durationS) ? fmtDuration(x.durationS) : undefined });
}

function totalsSection(st: Doc): Record<string, unknown> {
  const t: Doc = st.totals ?? {};
  const m: Doc | undefined = st.mileage;
  return clean({
    drives: n(t.driveCount),
    distanceMi: r(t.distanceMi, 1),
    drivingTime: n(t.driveDurationS) ? fmtDuration(t.driveDurationS) : undefined,
    daysDriven: n(t.daysDriven),
    daysCovered: n(t.daysCovered),
    odometerMi: r(t.odometerMi),
    odometerMiNotLogged: r(t.odometerDeltaMi),
    charges: n(t.chargeCount),
    topUpsUnder1Kwh: n(t.topUpCount),
    energyAddedKwh: r(t.energyAddedKwh, 1),
    chargingTime: n(t.chargeDurationS) ? fmtDuration(t.chargeDurationS) : undefined,
    chargingCostUsd: r(t.cost, 2),
    kwhWithKnownCost: r(t.costKnownKwh, 1),
    mileage: m
      ? clean({ miPerDayLast30: r(m.perDay30, 1), miPerDayLast365: r(m.perDay365, 1), projectedMiThisYear: r(m.projectedYearMi) })
      : undefined,
  });
}

function bucket(b: Doc | undefined): Record<string, unknown> {
  return clean({ drives: n(b?.n), distanceMi: r(b?.mi), whPerMi: r(b?.whPerMi), efficiencyPct: r(b?.effPct) });
}

function efficiencySection(st: Doc): Record<string, unknown> {
  const t: Doc = st.totals ?? {};
  const list = (v: unknown): Doc[] => (Array.isArray(v) ? (v as Doc[]) : []);
  return clean({
    netWhPerMi: r(t.netWhPerMi),
    grossWhPerMiIncludingParkedLoss: r(t.grossWhPerMi),
    efficiencyPctOfRated: r(t.effPct),
    ratedWhPerMi: r(st.k, 1),
    ratedWhPerMiSource: st.kSource === 'default' ? 'model default (not enough charges to derive it)' : undefined,
    byOutsideTemp: list(st.byTemp).map((x) => ({ tempF: `${tempF(x.tempC)} to ${tempF((n(x.tempC) ?? 0) + 5)}`, ...bucket(x.b) })),
    byAvgSpeed: list(st.bySpeed).map((x) => ({ mph: `${n(x.mph)} to ${(n(x.mph) ?? 0) + 10}`, ...bucket(x.b) })),
  });
}

/** Efficiency by setup (docs/SETUP.md): each accessory or wheel set against the miles without it, then every setup in order. */
function setupSection(su: Doc | undefined, year: number | undefined): Record<string, unknown> {
  if (year !== undefined) return { note: 'Setup figures cover the whole history: call get_stats without a year.' };
  const list = (v: unknown): Doc[] => (Array.isArray(v) ? (v as Doc[]) : []);
  if (!su) return { note: 'Not computed yet. It is rebuilt when a fitment changes and nightly.' };
  const items = list(su.byFitment);
  const periods = list(su.periods);
  if (items.length === 0 && periods.length === 0) {
    return { note: 'No roof rack, tent or wheel set has been logged for this vehicle. Fitments are added in the app, under Settings.' };
  }
  const thin = items.some((x) => x.enough !== true) || periods.some((x) => x.enough !== true);
  return clean({
    items: items.map((x) => {
      const full = x.enough === true;
      return clean({
        name: s(x.name),
        kind: s(x.kind),
        distanceMiFitted: r(x.miFitted),
        whPerMiWith: full ? r(x.withWhPerMi) : undefined,
        whPerMiWithout: full ? r(x.withoutWhPerMi) : undefined,
        changePct: full ? r(x.deltaPct, 1) : undefined,
        enoughDriving: full ? undefined : false,
      });
    }),
    periods: periods.map((x) => {
      const full = x.enough === true;
      return clean({
        setup: s(x.label),
        from: s(x.from),
        to: s(x.to) ?? 'now',
        distanceMi: r(x.mi),
        drives: n(x.drives),
        whPerMi: full ? r(x.netWhPerMi) : undefined,
        whPerMiTempAdjusted: full ? r(x.tempAdjWhPerMi) : undefined,
        avgOutsideTempF: tempF(x.avgTempC),
        enoughDriving: full ? undefined : false,
      });
    }),
    note:
      'Net consumption while driving; changePct is with against without, positive = uses more. Item figures and whPerMiTempAdjusted are evened out for ' +
      'outside temperature where the data allows.' +
      (thin ? ' Where enoughDriving is false there are too few miles to compare.' : ''),
  });
}

function batterySection(st: Doc, vehicle: Doc): Record<string, unknown> {
  const c: Doc | undefined = st.capacity;
  const p: Doc | undefined = st.projection;
  const r100: Doc = vehicle.range100 ?? {};
  const series: Doc[] = Array.isArray(c?.series) ? c.series : [];
  const picked = downsampleIndices(series.length, 12).map((i) => series[i]!);
  const out: Record<string, unknown> = clean({
    capacityNewKwh: r(c?.newKwh, 1),
    capacityNowKwh: r(c?.nowKwh, 1),
    degradationPct: r(c?.degradationPct, 1),
    degradationRangePct: c ? `${r(c.lowPct, 1)} to ${r(c.highPct, 1)}` : undefined,
    rangeAt100Pct: clean({ firstMi: r(r100.firstMi), firstMonth: s(r100.firstMonth), latestMi: r(r100.latestMi), latestMonth: s(r100.latestMonth) }),
    fullCycles: r(st.charging?.cycles),
    history: picked.map((x) => clean({ day: s(x.day), kwh: r(x.kwh, 1), rangeAt100Mi: r(x.rangeMi), odometerMi: r(x.odometerMi) })),
    projection: p
      ? clean({
          lossPctPerYear: r(p.perYearPct, 2),
          atOdometer: (Array.isArray(p.at) ? (p.at as Doc[]) : []).map((x) => ({ odometerMi: n(x.odometerMi), capacityLostPct: r(x.pct, 1) })),
        })
      : undefined,
  });
  if (!c && st.scope === 'year') out.note = 'Capacity and degradation are lifetime figures: call get_stats without a year.';
  return out;
}

function chargingSection(st: Doc): Record<string, unknown> {
  const t: Doc = st.totals ?? {};
  const c: Doc = st.charging ?? {};
  const list = (v: unknown): Doc[] => (Array.isArray(v) ? (v as Doc[]) : []);
  return clean({
    sessions: n(t.chargeCount),
    energyAddedKwh: r(t.energyAddedKwh, 1),
    costUsd: r(t.cost, 2),
    ac: split(t.ac),
    dc: split(t.dc),
    usdPerKwh: clean({ ac: r(c.costPerKwh?.ac, 3), dc: r(c.costPerKwh?.dc, 3), all: r(c.costPerKwh?.all, 3) }),
    offPeakAcKwhPct: r(st.patterns?.offPeakChargeKwhPct),
    daysEndedAbove90Pct: n(c.daysEndedAbove90),
    daysWithAKnownEndLevel: n(c.chargeDays),
    sessionsToFull: n(c.sessionsToFull),
    topPlaces: list(c.topPlaces).map((x) => clean({ name: s(x.name), sessions: n(x.count), energyKwh: r(x.kwh, 1), costUsd: r(x.cost, 2), type: s(x.type) })),
    dcPowerByBatteryPct: list(c.dcCurve)
      .filter((x) => (n(x.n) ?? 0) > 0)
      .map((x) => ({ batteryPct: n(x.soc), medianKw: r(x.medianKw), p90Kw: r(x.p90Kw) })),
  });
}

function drainSection(st: Doc): Record<string, unknown> {
  const d: Doc = st.drain ?? {};
  const months: Doc[] = Array.isArray(d.byMonth) ? d.byMonth : [];
  return clean({
    description: 'Battery lost while parked for 6 hours or more (phantom drain).',
    parkedStretches: n(d.gaps),
    hours: r(d.hours),
    ratedMiLost: r(d.ratedMiLost),
    kwhLost: r(d.kwhLost, 1),
    avgWatts: r(d.avgW),
    ratedMiPerDay: r(d.miPerDay, 1),
    pctPerDay: r(d.pctPerDay, 2),
    lastMonths: months.slice(-12).map((x) => clean({ month: s(x.month), hours: r(x.hours), ratedMiLost: r(x.ratedMiLost), avgWatts: r(x.avgW) })),
  });
}

const RECORD_SHAPE: Record<string, { name: string; unit?: string; kind?: 'duration' | 'temp'; ref?: 'drive' | 'charge' | 'trip' }> = {
  longestDriveMi: { name: 'longestDrive', unit: 'mi', ref: 'drive' },
  longestDriveDurationS: { name: 'longestDriveByTime', kind: 'duration', ref: 'drive' },
  mostMilesInDay: { name: 'mostMilesInADay', unit: 'mi' },
  mostDrivesInDay: { name: 'mostDrivesInADay', unit: 'drives' },
  topSpeedMph: { name: 'topSpeed', unit: 'mph', ref: 'drive' },
  bestEfficiencyPct: { name: 'bestEfficiency', unit: '% of rated', ref: 'drive' },
  worstEfficiencyPct: { name: 'worstEfficiency', unit: '% of rated', ref: 'drive' },
  coldestDriveC: { name: 'coldestDrive', kind: 'temp', ref: 'drive' },
  hottestDriveC: { name: 'hottestDrive', kind: 'temp', ref: 'drive' },
  biggestChargeKwh: { name: 'biggestCharge', unit: 'kWh', ref: 'charge' },
  peakChargeKw: { name: 'peakChargePower', unit: 'kW', ref: 'charge' },
  longestChargeS: { name: 'longestCharge', kind: 'duration', ref: 'charge' },
  lowestBatteryPct: { name: 'lowestBattery', unit: '%' },
  busiestMonthMi: { name: 'busiestMonth', unit: 'mi' },
  busiestWeekMi: { name: 'busiestWeek', unit: 'mi' },
  longestStreakDays: { name: 'longestStreakOfDaysDriven', unit: 'days' },
  longestTripMi: { name: 'longestTrip', unit: 'mi', ref: 'trip' },
};

function recordsSection(st: Doc, tz: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const recs: Doc = st.records ?? {};
  for (const [key, shape] of Object.entries(RECORD_SHAPE)) {
    const rec: Doc | undefined = recs[key];
    const value = n(rec?.value);
    if (!rec || value === undefined) continue;
    const shown =
      shape.kind === 'duration' ? fmtDuration(value) : shape.kind === 'temp' ? `${tempF(value)} F` : `${round(value, 1)} ${shape.unit}`;
    const id = s(rec.id);
    out[shape.name] = clean({
      value: shown,
      day: s(rec.day) ?? localDay(rec.at, tz),
      // For a streak, `day` is its last day and `label` its first.
      from: key === 'longestStreakDays' ? s(rec.label) : undefined,
      period: key === 'busiestMonthMi' || key === 'busiestWeekMi' ? s(rec.label) : undefined,
      driveId: shape.ref === 'drive' ? id : undefined,
      chargeId: shape.ref === 'charge' ? id : undefined,
      tripId: shape.ref === 'trip' ? id : undefined,
    });
  }
  return out;
}

function regionsSection(st: Doc): Record<string, unknown> {
  const v: Doc = st.visited ?? {};
  const regions: Doc[] = Array.isArray(v.regions) ? v.regions : [];
  const dest: Doc[] = Array.isArray(st.destinations) ? st.destinations : [];
  return clean({
    countries: Array.isArray(v.countries) ? v.countries : undefined,
    farthestFromHomeMi: r(v.farthestFromHomeMi),
    regions: regions.map((x) =>
      clean({ name: s(x.name), code: s(x.code), drives: n(x.drives) || undefined, chargedOnly: n(x.drives) === 0 ? true : undefined, firstDay: s(x.firstDay), lastDay: s(x.lastDay) }),
    ),
    topDestinations: dest.map((x) =>
      clean({ name: s(x.name), region: s(x.region) ? (regionByCode(x.region)?.name ?? x.region) : undefined, visits: n(x.visits), lastDay: s(x.lastDay) }),
    ),
  });
}

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

function busiest(counts: unknown, top = 5): { day: string; hour: number; count: number }[] {
  if (!Array.isArray(counts)) return [];
  return counts
    .map((count, i) => ({ day: WEEKDAYS[Math.floor(i / 24)] ?? '?', hour: i % 24, count: n(count) ?? 0 }))
    .filter((x) => x.count > 0)
    .sort((a, b) => b.count - a.count)
    .slice(0, top);
}

function patternsSection(st: Doc): Record<string, unknown> {
  const p: Doc = st.patterns ?? {};
  const byDay: unknown[] = Array.isArray(p.driveMiByWeekday) ? p.driveMiByWeekday : [];
  const lengths: Doc[] = Array.isArray(st.driveLengthHist) ? st.driveLengthHist : [];
  return clean({
    distanceMiByWeekday: Object.fromEntries(byDay.slice(0, 7).map((mi, i) => [WEEKDAYS[i]!, r(mi) ?? 0])),
    busiestDriveStartHours: busiest(p.driveStarts),
    busiestChargeStartHours: busiest(p.chargeStarts),
    drivesByLength: lengths.filter((x) => (n(x.n) ?? 0) > 0).map((x) => ({ atLeastMi: n(x.mi), drives: n(x.n) })),
  });
}

// ------------------------------------------------------------------- routes

/** A route as at most `max` [lat, lng] pairs: simplified first, then evenly thinned if still too long. */
export function routePoints(polyline: string, max: number): { points: [number, number][]; recorded: number } {
  const all = decodePolyline(polyline);
  let pts = all;
  for (const toleranceM of [25, 100, 400]) {
    if (pts.length <= max) break;
    pts = simplify(all, toleranceM);
  }
  if (pts.length > max) pts = downsampleIndices(pts.length, max).map((i) => pts[i]!);
  return { points: pts.map((p) => [round(p.lat, 5), round(p.lng, 5)]), recorded: all.length };
}

function curve(series: Doc | undefined, keys: readonly string[]): Record<string, unknown>[] {
  const t: unknown[] = Array.isArray(series?.t) ? series.t : [];
  return downsampleIndices(t.length, CURVE_POINTS).map((i) => {
    const point: Record<string, unknown> = { min: r((n(t[i]) ?? 0) / 60) };
    for (const key of keys) {
      const value = r(Array.isArray(series?.[key]) ? series[key][i] : undefined);
      if (value !== undefined) point[key] = value;
    }
    return point;
  });
}

// -------------------------------------------------------------------- tools

export const INSTRUCTIONS =
  'Wattwise is one household\'s private record of its Tesla vehicles: every drive, every charge, road trips and ' +
  'statistics computed from them. The data tools are read-only: they read what the app has stored and never contact ' +
  'a car.\n' +
  'Start with list_vehicles. A vehicle is "current" (linked to the Tesla account, with a live status), "sold" or ' +
  '"history-only" (imported history, no live status). Tools take a vehicle by name or by the last 4 characters of ' +
  'its VIN; two vehicles can share a name, so use the last 4 when told a name is ambiguous. Full VINs are never shown.\n' +
  'Units: miles, kWh, kW, US dollars, degrees Fahrenheit, percent of battery. Times and days are local to the ' +
  'household timezone, which every result names. Efficiency is a percentage of rated range (100 = rated) or Wh per mile.\n' +
  'Recorded versus estimated: drives and most charges were recorded as they happened. Charges marked ' +
  'rebuiltFromBill were reconstructed from Tesla bills and have no battery levels. A cost is either billed by Tesla, ' +
  'estimated from the electricity rate, imported, or entered by hand; costSource says which. Statistics (get_stats, ' +
  'list_trips) are recomputed nightly, so today\'s driving may not be in them yet. get_vehicle_status is the last ' +
  'reading the app took, not a fresh one; it says how old it is.\n' +
  'Location history is personal: share coordinates only when asked.\n' +
  'Commands: if, and only if, the person allowed sending commands when they connected, this server also has ' +
  'climate_command, charging_command, vehicle_command and get_command_readiness (whoami says which kind of ' +
  'connection this is). They act on a real car. Climate commands may be sent as soon as the person asks for them. ' +
  'For anything else (charging, lock, lights, horn, windows, Sentry Mode), say exactly what you are about to send and ' +
  'get a clear yes from the person first. Never send a command the person did not ask for, and never repeat one in a ' +
  'loop. A sleeping car is not woken unless you pass wake, which costs the household about 2 cents and takes up to ' +
  'a minute: ask before waking unless the person already said to. Each result says in plain words what happened; ' +
  'relay it, including the pairing link if the car does not have the Wattwise key yet. This server can never unlock ' +
  'a car, open its trunk, frunk or tonneau cover, start it or drive it, so do not offer to.';

export function buildTools(ctx: ToolContext): ToolDef[] {
  const { fs } = ctx;
  const tz = async (): Promise<string> => (await ctx.config()).timezone;
  const vehicleFor = async (args: Args): Promise<Vehicle> => pickVehicle(await loadVehicles(fs), optString(args, 'vehicle'));
  const col = (v: Vehicle, name: string): CollectionReference => fs.collection(`vehicles/${v.vin}/${name}`);

  const listVehicles: ToolDef = {
    name: 'list_vehicles',
    title: 'List vehicles',
    description:
      'Every vehicle in the household, current first: name, model, year, whether it is current, sold or history-only, ' +
      'lifetime totals, first and last dates with data, and the last 4 of the VIN to use as the vehicle argument elsewhere.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    async run() {
      const zone = await tz();
      const vehicles = await loadVehicles(fs);
      const names = vehicles.map((v) => (s(v.d.name) ?? '').toLowerCase());
      return {
        timezone: zone,
        vehicles: vehicles.map((v, i) => {
          const t: Doc = v.d.totals ?? {};
          return clean({
            ...vehicleRef(v),
            year: n(v.d.year),
            status: vehicleStatus(v.d),
            nameSharedWithAnotherVehicle: names.indexOf(names[i]!) !== names.lastIndexOf(names[i]!) ? true : undefined,
            totals: clean({
              drives: n(t.driveCount),
              distanceMi: r(t.distanceMi),
              charges: n(t.chargeCount),
              energyAddedKwh: r(t.energyAddedKwh),
              chargingCostUsd: r(t.cost, 2),
            }),
            firstDay: localDay(t.firstAt, zone),
            lastDay: localDay(t.lastAt, zone),
          });
        }),
      };
    },
  };

  const vehicleStatusTool: ToolDef = {
    name: 'get_vehicle_status',
    title: 'Vehicle status',
    description:
      'The latest reading the app holds for a current vehicle: battery, range, charging, location, climate, locks, ' +
      'odometer, software and tire pressure, with how old the reading is. It never contacts or wakes the car, so a ' +
      'sleeping car can show a reading that is hours old. Sold and history-only vehicles have no status.',
    inputSchema: { type: 'object', properties: { vehicle: VEHICLE_ARG }, additionalProperties: false },
    async run(args) {
      const [zone, v, places] = await Promise.all([tz(), vehicleFor(args), ctx.places()]);
      const status = vehicleStatus(v.d);
      const live: Doc | undefined = v.d.live && typeof v.d.live === 'object' ? v.d.live : undefined;
      const updated = ms(live?.updatedAt);
      if (status !== 'current' || !live || updated === undefined) {
        return clean({
          vehicle: vehicleRef(v),
          status,
          hasLiveStatus: false,
          reason:
            status === 'sold'
              ? 'This vehicle was sold; only its history is kept.'
              : status === 'history-only'
                ? 'This vehicle is not linked to the Tesla account; only imported history is kept.'
                : 'No reading has been recorded yet.',
          lastDayWithData: localDay(v.d.totals?.lastAt, zone),
        });
      }
      const ageS = Math.max(0, (ctx.now() - updated) / 1000);
      const tp: Doc = live.tpmsBar ?? {};
      const psi = (bar: unknown): number | undefined => (n(bar) === undefined ? undefined : round(barToPsi(bar as number), 1));
      const charging = s(live.chargingState);
      return clean({
        vehicle: vehicleRef(v),
        timezone: zone,
        readingTakenAt: localTime(updated, zone),
        readingAge: `${fmtDuration(ageS)} ago`,
        readingAgeMinutes: Math.round(ageS / 60),
        note: 'This is the last stored reading, not a live query. The car was not contacted.',
        connectivity: s(v.d.state),
        activity: s(v.d.activity),
        batteryPct: r(live.batteryLevel),
        ratedRangeMi: r(live.ratedRangeMi),
        estimatedRangeMi: r(live.estRangeMi),
        chargeLimitPct: r(live.chargeLimitSoc),
        charging: clean({
          state: charging,
          pluggedIn: typeof live.pluggedIn === 'boolean' ? live.pluggedIn : undefined,
          powerKw: charging === 'Charging' ? r(live.chargerPowerKw, 1) : undefined,
          rangeAddedMiPerHour: charging === 'Charging' ? r(live.chargeRateMph) : undefined,
          energyAddedKwh: charging === 'Charging' || charging === 'Complete' ? r(live.energyAddedKwh, 1) : undefined,
          minutesToFull: charging === 'Charging' ? n(live.minutesToFull) : undefined,
        }),
        location: whereObject(matchPlace(n(live.lat), n(live.lng), places)?.name, live.lat, live.lng),
        speedMph: r(live.speedMph) || undefined,
        insideTempF: tempF(live.insideTempC),
        outsideTempF: tempF(live.outsideTempC),
        climateOn: typeof live.isClimateOn === 'boolean' ? live.isClimateOn : undefined,
        locked: typeof live.locked === 'boolean' ? live.locked : undefined,
        sentryMode: typeof live.sentryMode === 'boolean' ? live.sentryMode : undefined,
        doorsOpen: live.doorsOpen === true ? true : undefined,
        windowsOpen: live.windowsOpen === true ? true : undefined,
        trunkOpen: live.trunkOpen === true ? true : undefined,
        odometerMi: r(live.odometerMi),
        softwareVersion: s(live.softwareVersion),
        softwareUpdate: live.softwareUpdate && s(live.softwareUpdate.status) ? clean({ status: s(live.softwareUpdate.status), version: s(live.softwareUpdate.version) }) : undefined,
        tirePressurePsi: clean({ frontLeft: psi(tp.fl), frontRight: psi(tp.fr), rearLeft: psi(tp.rl), rearRight: psi(tp.rr) }),
      });
    },
  };

  const listDrives: ToolDef = {
    name: 'list_drives',
    title: 'List drives',
    description:
      `Drives of one vehicle, newest first, ${LIST_DEFAULT} per page (up to ${LIST_MAX}). Filter by day range and minimum distance. ` +
      'Each row: id, local start time, minutes, miles, battery from and to, efficiency (% of rated range), average speed, ' +
      'outside temperature, and where it started and ended (a saved place name, else coordinates with the state or province). ' +
      'For totals over months or years use monthly_summary or get_stats instead of paging through drives.',
    inputSchema: {
      type: 'object',
      properties: {
        vehicle: VEHICLE_ARG,
        from: FROM_ARG,
        to: TO_ARG,
        min_distance_mi: { type: 'number', description: 'Only drives at least this long, in miles.' },
        order: ORDER_ARG,
        limit: { type: 'integer', minimum: 1, maximum: LIST_MAX, description: `Rows per page. Default ${LIST_DEFAULT}.` },
        cursor: CURSOR_ARG,
      },
      additionalProperties: false,
    },
    async run(args) {
      const [zone, v] = await Promise.all([tz(), vehicleFor(args)]);
      const minMi = optNumber(args, 'min_distance_mi');
      const result = await scanEvents(col(v, 'drives'), {
        ...dayRange(args, zone),
        cursor: decodeCursor(args),
        newestFirst: optEnum(args, 'order', ['newest', 'oldest'] as const) !== 'oldest',
        limit: limitArg(args, 'limit', LIST_DEFAULT, LIST_MAX),
        fields: DRIVE_FIELDS,
        keep: minMi !== undefined && minMi > 0 ? (d) => (n(d.distanceMi) ?? 0) >= minMi : undefined,
      });
      const drives = result.rows.map((row) => driveRow(row.id, row.d, zone));
      return { vehicle: vehicleRef(v), timezone: zone, count: drives.length, pageDistanceMi: sumOf(drives, 'distanceMi', 1), drives, ...pageInfo(result) };
    },
  };

  const getDrive: ToolDef = {
    name: 'get_drive',
    title: 'Drive details',
    description:
      'One drive in full by id (from list_drives, get_trip or a record in get_stats): times, distance, battery and range used, ' +
      'efficiency, speeds, temperatures, odometer, and start and end location. Set include_route for the path driven as a ' +
      'simplified list of [lat, lng] points, and include_curve for speed and battery over time.',
    inputSchema: {
      type: 'object',
      properties: {
        vehicle: VEHICLE_ARG,
        id: { type: 'string', description: 'The drive id.' },
        include_route: { type: 'boolean', description: 'Include the route as [lat, lng] points. Default false.' },
        max_route_points: { type: 'integer', minimum: 2, maximum: ROUTE_POINTS_MAX, description: `Most route points to return. Default ${ROUTE_POINTS_DEFAULT}.` },
        include_curve: { type: 'boolean', description: `Include speed (mph) and battery (%) over time, at most ${CURVE_POINTS} points. Default false.` },
      },
      required: ['id'],
      additionalProperties: false,
    },
    async run(args) {
      const [zone, v] = await Promise.all([tz(), vehicleFor(args)]);
      const id = reqId(args, 'id');
      const d = (await col(v, 'drives').doc(id).get()).data();
      if (!d) throw new ToolError(`No drive "${id}" for ${vehicleLabel(v)}. Use list_drives to find ids.`);
      const out = clean({
        vehicle: vehicleRef(v),
        timezone: zone,
        id,
        start: localTime(d.startAt, zone),
        end: localTime(d.endAt, zone),
        duration: n(d.durationS) !== undefined ? fmtDuration(d.durationS) : undefined,
        distanceMi: r(d.distanceMi, 1),
        batteryFromPct: r(d.startBattery),
        batteryToPct: r(d.endBattery),
        ratedRangeFromMi: r(d.startRangeMi),
        ratedRangeToMi: r(d.endRangeMi),
        efficiencyPctOfRated: r(d.efficiencyPct),
        avgSpeedMph: r(d.avgSpeedMph),
        maxSpeedMph: r(d.maxSpeedMph),
        outsideTempF: tempF(d.outsideTempC),
        insideTempF: tempF(d.insideTempC),
        odometerStartMi: r(d.startOdometerMi),
        odometerEndMi: r(d.endOdometerMi),
        from: whereObject(d.startPlace, d.startLat, d.startLng),
        to: whereObject(d.endPlace, d.endLat, d.endLng),
        recordedBy: d.source === 'live' ? 'Wattwise' : 'imported from Teslascope',
        partial: d.partial === true ? 'The start or end of this drive was not observed, so its figures are approximate.' : undefined,
      }) as Record<string, unknown>;
      if (optBool(args, 'include_route')) {
        if (s(d.polyline)) {
          const route = routePoints(d.polyline, limitArg(args, 'max_route_points', ROUTE_POINTS_DEFAULT, ROUTE_POINTS_MAX));
          out.route = { format: '[lat, lng]', points: route.points, simplifiedFrom: route.recorded };
        } else {
          out.route = { note: 'No route was recorded for this drive.' };
        }
      }
      if (optBool(args, 'include_curve')) out.curve = curve(d.series, ['speed', 'battery']);
      return out;
    },
  };

  const listCharges: ToolDef = {
    name: 'list_charges',
    title: 'List charging sessions',
    description:
      `Charging sessions of one vehicle, newest first, ${LIST_DEFAULT} per page (up to ${LIST_MAX}). Filter by day range, ` +
      'type (ac = home and destination charging, dc = Superchargers and other fast chargers), place name, and minimum energy. ' +
      'Each row: id, local start time, minutes, type, kWh added, cost in USD with where the cost came from, battery from and to, ' +
      'peak power and place. Sessions rebuilt from a Tesla bill are marked rebuiltFromBill and have no battery levels or power. ' +
      'For totals over months or years use monthly_summary or get_stats.',
    inputSchema: {
      type: 'object',
      properties: {
        vehicle: VEHICLE_ARG,
        from: FROM_ARG,
        to: TO_ARG,
        type: { type: 'string', enum: ['ac', 'dc'], description: 'Only AC or only DC fast charging.' },
        place: { type: 'string', description: 'Only sessions whose place name or state/province contains this text (case-insensitive).' },
        min_kwh: { type: 'number', description: 'Only sessions that added at least this many kWh.' },
        order: ORDER_ARG,
        limit: { type: 'integer', minimum: 1, maximum: LIST_MAX, description: `Rows per page. Default ${LIST_DEFAULT}.` },
        cursor: CURSOR_ARG,
      },
      additionalProperties: false,
    },
    async run(args) {
      const [zone, v] = await Promise.all([tz(), vehicleFor(args)]);
      const type = optEnum(args, 'type', ['ac', 'dc'] as const);
      const place = optString(args, 'place')?.toLowerCase();
      const minKwh = optNumber(args, 'min_kwh');
      const filtered = type !== undefined || place !== undefined || (minKwh !== undefined && minKwh > 0);
      const keep = (d: Doc): boolean => {
        if (type && (d.type === 'dc' ? 'dc' : 'ac') !== type) return false;
        if (minKwh !== undefined && (n(d.energyAddedKwh) ?? 0) < minKwh) return false;
        if (place) {
          const text = `${s(d.place) ?? ''} ${regionName(d.lat, d.lng) ?? ''}`.toLowerCase();
          if (!text.includes(place)) return false;
        }
        return true;
      };
      const result = await scanEvents(col(v, 'charges'), {
        ...dayRange(args, zone),
        cursor: decodeCursor(args),
        newestFirst: optEnum(args, 'order', ['newest', 'oldest'] as const) !== 'oldest',
        limit: limitArg(args, 'limit', LIST_DEFAULT, LIST_MAX),
        fields: CHARGE_FIELDS,
        keep: filtered ? keep : undefined,
      });
      const charges = result.rows.map((row) => chargeRow(row.id, row.d, zone));
      const info = pageInfo(result);
      const notes = [charges.some((c) => c.rebuiltFromBill) ? BILL_NOTE : undefined, s(info.note)].filter(Boolean);
      return clean({
        vehicle: vehicleRef(v),
        timezone: zone,
        count: charges.length,
        pageEnergyKwh: sumOf(charges, 'energyKwh', 1),
        pageCostUsd: sumOf(charges, 'costUsd', 2),
        charges,
        nextCursor: info.nextCursor,
        note: notes.length > 0 ? notes.join(' ') : undefined,
      });
    },
  };

  const getCharge: ToolDef = {
    name: 'get_charge',
    title: 'Charging session details',
    description:
      'One charging session in full by id (from list_charges, get_trip or a record in get_stats): times, energy, cost and its source, ' +
      'battery and range from and to, charge limit, power, charger type, odometer and location. Set include_curve for power and ' +
      'battery over time. A session rebuilt from a Tesla bill says so and has no battery, range or power figures.',
    inputSchema: {
      type: 'object',
      properties: {
        vehicle: VEHICLE_ARG,
        id: { type: 'string', description: 'The charge id.' },
        include_curve: { type: 'boolean', description: `Include power (kW) and battery (%) over time, at most ${CURVE_POINTS} points. Default false.` },
      },
      required: ['id'],
      additionalProperties: false,
    },
    async run(args) {
      const [zone, v] = await Promise.all([tz(), vehicleFor(args)]);
      const id = reqId(args, 'id');
      const d = (await col(v, 'charges').doc(id).get()).data();
      if (!d) throw new ToolError(`No charge "${id}" for ${vehicleLabel(v)}. Use list_charges to find ids.`);
      const bill = fromBill(d);
      const kwh = n(d.energyAddedKwh);
      const cost = n(d.cost);
      const out = clean({
        vehicle: vehicleRef(v),
        timezone: zone,
        id,
        start: localTime(d.startAt, zone),
        end: localTime(d.endAt, zone),
        duration: n(d.durationS) !== undefined ? fmtDuration(d.durationS) : undefined,
        type: d.type === 'dc' ? 'dc' : 'ac',
        chargerType: s(d.fastChargerType),
        energyAddedKwh: r(kwh, 1),
        billedKwh: r(d.billedKwh, 1),
        costUsd: r(cost, 2),
        costSource: cost === undefined ? undefined : (COST_SOURCE[d.costSource as string] ?? s(d.costSource)),
        usdPerKwh: cost !== undefined && kwh ? round(cost / (n(d.billedKwh) ?? kwh), 3) : undefined,
        batteryFromPct: bill ? undefined : r(d.startBattery),
        batteryToPct: bill ? undefined : r(d.endBattery),
        ratedRangeFromMi: bill ? undefined : r(d.startRangeMi),
        ratedRangeToMi: bill ? undefined : r(d.endRangeMi),
        chargeLimitPct: bill ? undefined : r(d.chargeLimitSoc),
        maxPowerKw: bill ? undefined : r(d.maxPowerKw),
        odometerMi: r(d.odometerMi),
        where: whereObject(d.place, d.lat, d.lng),
        recordedBy: bill ? undefined : d.source === 'live' ? 'Wattwise' : 'imported from Teslascope',
        rebuiltFromBill: bill ? true : undefined,
        note: bill
          ? 'Nothing recorded this session as it happened. It was rebuilt from a Tesla bill: the time, site and cost are Tesla\'s, ' +
            'the energy is the billed kWh less charging losses, and there are no battery levels, range or power figures.'
          : undefined,
      }) as Record<string, unknown>;
      if (optBool(args, 'include_curve')) {
        out.curve = bill ? { note: 'No curve: this session was rebuilt from a bill.' } : curve(d.series, ['power', 'battery']);
      }
      return out;
    },
  };

  const loadTrips = async (v: Vehicle): Promise<Doc[]> => {
    const [stats, prefs] = await Promise.all([fs.doc(`vehicles/${v.vin}/stats/trips`).get(), fs.doc(`vehicles/${v.vin}/prefs/trips`).get()]);
    const d = stats.data();
    // Names the household gave its trips replace the automatic titles.
    const names = (prefs.data()?.names ?? {}) as Record<string, unknown>;
    const trips = Array.isArray(d?.trips) ? (d.trips as Doc[]) : [];
    return trips.map((t) => {
      const own = typeof t.id === 'string' ? names[t.id] : undefined;
      return typeof own === 'string' && own.trim() ? { ...t, title: own.trim() } : t;
    });
  };
  const regionNames = (codes: unknown): string[] =>
    (Array.isArray(codes) ? codes : []).filter((c): c is string => typeof c === 'string').map((c) => regionByCode(c)?.name ?? c);
  const tripRow = (t: Doc): Record<string, unknown> =>
    clean({
      id: s(t.id),
      title: s(t.title),
      startDay: s(t.startDay),
      endDay: s(t.endDay),
      days: n(t.days),
      distanceMi: r(t.distanceMi),
      drives: n(t.driveCount),
      drivingTime: n(t.driveDurationS) ? fmtDuration(t.driveDurationS) : undefined,
      regions: regionNames(t.regions),
      farthestFromHomeMi: r(t.farthestMi),
      charges: n(t.chargeCount),
      energyKwh: r(t.kwh, 1),
      chargingCostUsd: r(t.cost, 2),
      chargingTime: n(t.chargeDurationS) ? fmtDuration(t.chargeDurationS) : undefined,
      efficiencyPctOfRated: r(t.effPct),
    });

  const listTrips: ToolDef = {
    name: 'list_trips',
    title: 'List road trips',
    description:
      'Road trips of one vehicle, newest first: times the car went 75 miles or more from home, or stayed away overnight, until it ' +
      'came back. Each row: id, title, start and end day, days, miles, number of drives, states and provinces in the order entered, ' +
      'farthest point from home, and charging stops, energy, cost and time. Filter by day range, a state or province, or minimum miles. ' +
      'Trips are recomputed nightly.',
    inputSchema: {
      type: 'object',
      properties: {
        vehicle: VEHICLE_ARG,
        from: { type: 'string', description: 'Only trips that ended on or after this day, YYYY-MM-DD.' },
        to: { type: 'string', description: 'Only trips that started on or before this day, YYYY-MM-DD.' },
        region: { type: 'string', description: 'Only trips through this state or province: a name ("Oregon") or code ("US-OR").' },
        min_distance_mi: { type: 'number', description: 'Only trips at least this long, in miles.' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: `Rows per page. Default ${LIST_DEFAULT}.` },
        cursor: CURSOR_ARG,
      },
      additionalProperties: false,
    },
    async run(args) {
      const [zone, v] = await Promise.all([tz(), vehicleFor(args)]);
      const from = optDay(args, 'from');
      const to = optDay(args, 'to');
      const region = optString(args, 'region')?.toLowerCase();
      const minMi = optNumber(args, 'min_distance_mi') ?? 0;
      const limit = limitArg(args, 'limit', LIST_DEFAULT, 50);
      const offsetText = optString(args, 'cursor');
      if (offsetText !== undefined && !/^\d{1,4}$/.test(offsetText)) {
        throw new ToolError('cursor is not valid. Pass the nextCursor value from the previous page unchanged.');
      }
      const offset = offsetText ? Number(offsetText) : 0;
      const matches = (await loadTrips(v)).filter((t) => {
        if (from && (s(t.endDay) ?? '') < from) return false;
        if (to && (s(t.startDay) ?? '9999') > to) return false;
        if ((n(t.distanceMi) ?? 0) < minMi) return false;
        if (region) {
          const codes: string[] = Array.isArray(t.regions) ? t.regions : [];
          const hit = codes.some((c) => String(c).toLowerCase() === region || (regionByCode(c)?.name ?? '').toLowerCase().includes(region));
          if (!hit) return false;
        }
        return true;
      });
      const page = matches.slice(offset, offset + limit);
      return clean({
        vehicle: vehicleRef(v),
        timezone: zone,
        matching: matches.length,
        count: page.length,
        trips: page.map(tripRow),
        nextCursor: offset + limit < matches.length ? String(offset + limit) : undefined,
      });
    },
  };

  const getTrip: ToolDef = {
    name: 'get_trip',
    title: 'Road trip details',
    description:
      'One road trip by id (from list_trips), with its summary and, in order, the drives and charging stops inside it. ' +
      'Use get_drive with include_route for the path of any one drive.',
    inputSchema: {
      type: 'object',
      properties: {
        vehicle: VEHICLE_ARG,
        id: { type: 'string', description: 'The trip id.' },
        include_drives: { type: 'boolean', description: 'List the drives. Default true.' },
        include_charges: { type: 'boolean', description: 'List the charging stops. Default true.' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    async run(args) {
      const [zone, v] = await Promise.all([tz(), vehicleFor(args)]);
      const id = reqId(args, 'id');
      const trip = (await loadTrips(v)).find((t) => String(t.id) === id);
      if (!trip) throw new ToolError(`No trip "${id}" for ${vehicleLabel(v)}. Use list_trips to find ids.`);
      const out: Record<string, unknown> = { vehicle: vehicleRef(v), timezone: zone, trip: tripRow(trip) };
      const startMs = ms(trip.startAt);
      const endMs = ms(trip.endAt);
      if (startMs === undefined || endMs === undefined) return out;
      const inside = async (name: string, fields: readonly string[]): Promise<{ id: string; d: Doc }[]> =>
        (await scanEvents(col(v, name), { fromMs: startMs, toMs: endMs + 1, newestFirst: false, limit: TRIP_EVENTS_MAX, fields })).rows;
      const notes: string[] = [];
      if (args.include_drives !== false) {
        const rows = await inside('drives', DRIVE_FIELDS);
        out.drives = rows.map((row) => driveRow(row.id, row.d, zone));
        if (rows.length === TRIP_EVENTS_MAX) notes.push(`Only the first ${TRIP_EVENTS_MAX} drives are listed.`);
      }
      if (args.include_charges !== false) {
        const rows = await inside('charges', CHARGE_FIELDS);
        const charges = rows.map((row) => chargeRow(row.id, row.d, zone));
        out.charges = charges;
        if (charges.some((c) => c.rebuiltFromBill)) notes.push(BILL_NOTE);
      }
      if (notes.length > 0) out.note = notes.join(' ');
      return out;
    },
  };

  const getStats: ToolDef = {
    name: 'get_stats',
    title: 'Statistics',
    description:
      'Pre-computed statistics for one vehicle, over its whole life or one calendar year. Pick sections to keep the answer small ' +
      `(default: ${DEFAULT_SECTIONS.join(', ')}). totals: drives, miles, energy, cost, odometer. efficiency: Wh/mi and % of rated, ` +
      'by temperature and speed. battery: capacity now and new, degradation, range at 100%, projection (lifetime only). ' +
      'charging: AC/DC split, cost per kWh, top places, fast-charge power curve. parked_loss: battery lost while parked. ' +
      'records: longest drive, top speed, biggest charge and more, with ids. regions: states, provinces and countries visited, ' +
      'top destinations. milestones: dated firsts and round numbers (lifetime only). patterns: by weekday and hour. setup: efficiency ' +
      'with and without each roof rack, tent or wheel set, and for every setup the car has had (lifetime only). Recomputed nightly.',
    inputSchema: {
      type: 'object',
      properties: {
        vehicle: VEHICLE_ARG,
        year: { type: 'integer', description: 'A calendar year such as 2023. Omit for lifetime.' },
        sections: { type: 'array', items: { type: 'string', enum: [...SECTIONS] }, description: 'Which sections to return.' },
      },
      additionalProperties: false,
    },
    async run(args) {
      const [zone, v] = await Promise.all([tz(), vehicleFor(args)]);
      const year = optNumber(args, 'year');
      if (year !== undefined && (!Number.isInteger(year) || year < 2008 || year > 2100)) throw new ToolError('year must be a year like 2023.');
      let sections: Section[] = [...DEFAULT_SECTIONS];
      if (args.sections !== undefined && args.sections !== null) {
        if (!Array.isArray(args.sections)) throw new ToolError(`sections must be a list from: ${SECTIONS.join(', ')}.`);
        const bad = args.sections.filter((x) => !SECTIONS.includes(x as Section));
        if (bad.length > 0) throw new ToolError(`Unknown section "${String(bad[0]).slice(0, 40)}". Sections: ${SECTIONS.join(', ')}.`);
        if (args.sections.length > 0) sections = [...new Set(args.sections as Section[])];
      }
      const st = (await fs.doc(`vehicles/${v.vin}/stats/${year === undefined ? 'lifetime' : `year_${year}`}`).get()).data();
      if (!st) {
        throw new ToolError(
          year === undefined
            ? `No statistics have been computed yet for ${vehicleLabel(v)}. They are built nightly.`
            : `No statistics for ${year} for ${vehicleLabel(v)}. Its data runs from ${localDay(v.d.totals?.firstAt, zone) ?? '?'} to ${localDay(v.d.totals?.lastAt, zone) ?? '?'}.`,
        );
      }
      const build: Record<Section, () => unknown | Promise<unknown>> = {
        totals: () => totalsSection(st),
        efficiency: () => efficiencySection(st),
        battery: () => batterySection(st, v.d),
        charging: () => chargingSection(st),
        parked_loss: () => drainSection(st),
        records: () => recordsSection(st, zone),
        regions: () => regionsSection(st),
        milestones: () =>
          Array.isArray(st.milestones)
            ? (st.milestones as Doc[]).map((m) => clean({ day: s(m.day), what: s(m.label) }))
            : { note: 'Milestones are lifetime figures: call get_stats without a year.' },
        patterns: () => patternsSection(st),
        setup: async () => setupSection(year === undefined ? (await fs.doc(`vehicles/${v.vin}/stats/setup`).get()).data() : undefined, year),
      };
      const out: Record<string, unknown> = {
        vehicle: vehicleRef(v),
        timezone: zone,
        period: year === undefined ? 'lifetime' : String(year),
        firstDay: localDay(st.firstAt, zone),
        lastDay: localDay(st.lastAt, zone),
        computedAt: localTime(st.computedAt, zone),
      };
      for (const section of sections) out[section] = await build[section]();
      return clean(out);
    },
  };

  const monthlySummary: ToolDef = {
    name: 'monthly_summary',
    title: 'Monthly summary',
    description:
      'Month-by-month totals for one vehicle: miles, drives, hours driven, kWh charged, charging cost, and the AC versus DC split, ' +
      `with a total row. Default: the 12 months up to the vehicle's latest data. At most ${MONTHS_MAX} months per call. ` +
      'This is the cheapest way to answer "how much did I drive or spend in a given month or year".',
    inputSchema: {
      type: 'object',
      properties: {
        vehicle: VEHICLE_ARG,
        from: { type: 'string', description: 'First month, YYYY-MM.' },
        to: { type: 'string', description: 'Last month, YYYY-MM.' },
      },
      additionalProperties: false,
    },
    async run(args) {
      const [zone, v] = await Promise.all([tz(), vehicleFor(args)]);
      const latest = localDay(v.d.totals?.lastAt, zone)?.slice(0, 7) ?? localDay(ctx.now(), zone)!.slice(0, 7);
      let from = optMonth(args, 'from');
      let to = optMonth(args, 'to');
      if (from && to && from > to) throw new ToolError('from must not be after to.');
      to ??= from ? addMonths(from, 11) : latest;
      from ??= addMonths(to, -11);
      if (addMonths(from, MONTHS_MAX - 1) < to) throw new ToolError(`Ask for at most ${MONTHS_MAX} months at a time (from ${from} that is up to ${addMonths(from, MONTHS_MAX - 1)}).`);
      const snap = await col(v, 'monthly').where('month', '>=', from).where('month', '<=', to).orderBy('month', 'asc').limit(MONTHS_MAX).get();
      const total = { drives: 0, distanceMi: 0, charges: 0, energyKwh: 0, costUsd: 0, acKwh: 0, dcKwh: 0, acCostUsd: 0, dcCostUsd: 0 };
      const months = snap.docs.map((doc) => {
        const d = doc.data();
        total.drives += n(d.driveCount) ?? 0;
        total.distanceMi += n(d.distanceMi) ?? 0;
        total.charges += n(d.chargeCount) ?? 0;
        total.energyKwh += n(d.energyAddedKwh) ?? 0;
        total.costUsd += n(d.cost) ?? 0;
        total.acKwh += n(d.ac?.kwh) ?? 0;
        total.dcKwh += n(d.dc?.kwh) ?? 0;
        total.acCostUsd += n(d.ac?.cost) ?? 0;
        total.dcCostUsd += n(d.dc?.cost) ?? 0;
        return clean({
          month: s(d.month) ?? doc.id,
          drives: n(d.driveCount),
          distanceMi: r(d.distanceMi),
          drivingHours: r((n(d.driveDurationS) ?? 0) / 3600, 1) || undefined,
          charges: n(d.chargeCount),
          energyKwh: r(d.energyAddedKwh, 1),
          costUsd: r(d.cost, 2),
          ac: clean({ sessions: n(d.ac?.count) || undefined, kwh: r(d.ac?.kwh, 1) || undefined, costUsd: r(d.ac?.cost, 2) || undefined }),
          dc: clean({ sessions: n(d.dc?.count) || undefined, kwh: r(d.dc?.kwh, 1) || undefined, costUsd: r(d.dc?.cost, 2) || undefined }),
          rangeAt100Mi: r(d.range100Mi),
        });
      });
      return clean({
        vehicle: vehicleRef(v),
        timezone: zone,
        from,
        to,
        months,
        total: {
          drives: total.drives,
          distanceMi: round(total.distanceMi),
          charges: total.charges,
          energyKwh: round(total.energyKwh, 1),
          costUsd: round(total.costUsd, 2),
          acKwh: round(total.acKwh, 1),
          dcKwh: round(total.dcKwh, 1),
          acCostUsd: round(total.acCostUsd, 2),
          dcCostUsd: round(total.dcCostUsd, 2),
        },
        note: months.length === 0 ? 'No data in these months.' : undefined,
      });
    },
  };

  const whoami: ToolDef = {
    name: 'whoami',
    title: 'Who am I',
    description: 'Who this connection acts for: the household role of the person who approved it, the connected app, what it may do, and the household timezone.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    async run(_args, who: Principal) {
      const [zone, user, vehicles] = await Promise.all([tz(), fs.doc(`users/${who.uid}`).get(), loadVehicles(fs)]);
      const phone = s(user.data()?.phone);
      return clean({
        role: who.role === 'owner' ? 'household owner' : 'household member',
        signedInWithPhoneEnding: phone ? phone.slice(-4) : undefined,
        connectedApp: who.clientName,
        access: who.scopes.includes('control')
          ? 'read, plus sending commands: climate, charging, lock, lights, horn, windows and Sentry Mode. Never unlock, trunk, frunk, tonneau, starting or driving.'
          : 'read-only: vehicles, drives, charging, trips, statistics and location history. No commands, no changes.',
        timezone: zone,
        vehicles: vehicles.map(vehicleLabel),
      });
    },
  };

  const data = [listVehicles, vehicleStatusTool, listDrives, getDrive, listCharges, getCharge, listTrips, getTrip, getStats, monthlySummary, whoami];
  return ctx.commands ? [...data, ...commandTools(ctx.commands, vehicleFor, tz)] : data;
}

// ----------------------------------------------------------------- commands

const WAKE_ARG = {
  type: 'boolean',
  description:
    'Wake the car first if it is asleep. Default false: a sleeping car is left asleep and nothing is sent. A wake costs the ' +
    'household about 2 cents and can take up to a minute. Set it only when the person asked to wake the car or agreed to.',
};

const NEVER_NOTE = 'This server cannot unlock the car, open the trunk, frunk or tonneau cover, start the car or drive it.';

const GROUPS: Record<CommandGroup, { tool: string; title: string; about: string; confirm: string; destructive: boolean; idempotent: boolean }> = {
  climate: {
    tool: 'climate_command',
    title: 'Climate command',
    about: 'Sends one climate command to a current vehicle: turn climate on or off, set the cabin temperature, max defrost, a seat heater or the steering wheel heater.',
    confirm: 'A climate command may be sent as soon as the person asks for it; no extra confirmation is needed.',
    destructive: false,
    idempotent: true,
  },
  charging: {
    tool: 'charging_command',
    title: 'Charging command',
    about: 'Sends one charging command to a current vehicle: start or stop charging, set the charge limit or the charging current, open or close the charge port.',
    confirm: 'Before calling, tell the person exactly what you will send and get a clear yes.',
    destructive: false,
    idempotent: true,
  },
  vehicle: {
    tool: 'vehicle_command',
    title: 'Vehicle command',
    about: 'Sends one command to a current vehicle: lock the doors, flash the lights, honk the horn, vent or close the windows, or turn Sentry Mode on or off.',
    confirm:
      'Before calling, tell the person exactly what you will send and get a clear yes. These act on the car where it stands: ' +
      'the horn is loud, and vented windows let weather in.',
    destructive: true,
    idempotent: false,
  },
};

function commandTools(commands: CommandApi, vehicleFor: (args: Args) => Promise<Vehicle>, tz: () => Promise<string>): ToolDef[] {
  /** The service's plain-word refusals are for the model to read. */
  const refusals = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (e) {
      if (e instanceof CommandRefused || e instanceof VehicleRefused) throw new ToolError(e.message);
      throw e;
    }
  };

  const groupTool = (group: CommandGroup): ToolDef => {
    const g = GROUPS[group];
    const names = commandsIn(group);
    const specs = names.map((name) => [name, ALLOWED[name] as CommandSpec] as const);
    // Every parameter any command of the group takes, each saying which command it belongs to.
    const users = new Map<string, { schema: object; names: string[] }>();
    for (const [name, spec] of specs) {
      for (const [key, schema] of Object.entries(spec.params)) {
        const held = users.get(key) ?? { schema, names: [] };
        held.names.push(name);
        users.set(key, held);
      }
    }
    const paramProps: Record<string, unknown> = {};
    for (const [key, { schema, names: used }] of users) {
      paramProps[key] = { ...schema, description: `For ${used.join(', ')}: ${(schema as { description: string }).description}` };
    }
    return {
      name: g.tool,
      title: g.title,
      scope: 'control',
      annotations: { readOnlyHint: false, destructiveHint: g.destructive, idempotentHint: g.idempotent, openWorldHint: true },
      description:
        `${g.about} This acts on a real car. ${g.confirm} Send only what the person asked for, once. ` +
        `Commands: ${specs.map(([name, spec]) => `${name} (${spec.label.toLowerCase()})`).join('; ')}. ` +
        'The result says in plain words what happened: sent; the car is asleep and was not woken; the car does not have the ' +
        'Wattwise key yet (with the link to pair it); the monthly Tesla allowance is used up; too many commands; or what the ' +
        `car or Tesla answered. Tell the person which. ${NEVER_NOTE}`,
      inputSchema: {
        type: 'object',
        properties: {
          vehicle: VEHICLE_ARG,
          command: { type: 'string', enum: names, description: 'The command to send.' },
          ...paramProps,
          wake: WAKE_ARG,
        },
        required: ['command'],
        additionalProperties: false,
      },
      async run(args, who) {
        const v = await vehicleFor(args);
        const params: Record<string, unknown> = {};
        for (const key of Object.keys(paramProps)) {
          if (args[key] !== undefined && args[key] !== null) params[key] = args[key];
        }
        const command = optString(args, 'command');
        // A command of another group (or none at all) never reaches the service through this tool.
        if (!command || !(names as string[]).includes(command)) {
          throw new ToolError(`command must be one of: ${names.join(', ')}. ${NEVER_NOTE}`);
        }
        const out = await refusals(() =>
          commands.run({ uid: who.uid, role: who.role, via: 'mcp', client: who.clientName, vin: v.vin, command, params, wake: args.wake === true }),
        );
        return clean({
          vehicle: vehicleRef(v),
          command: out.command,
          ok: out.ok,
          outcome: out.outcome,
          message: out.message,
          carState: out.state,
          wokeTheCar: out.woke || undefined,
          statusRefreshed: out.refreshed || undefined,
          pairingUrl: out.pairingUrl,
          retryAfterSeconds: out.retryAfterS,
        });
      },
    };
  };

  const readiness: ToolDef = {
    name: 'get_command_readiness',
    title: 'Command readiness',
    scope: 'control',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    description:
      'Whether commands can be sent to a current vehicle right now: is the Tesla account linked with permission to send commands, ' +
      'and does the car hold the Wattwise key. If the key is missing, the result has the link the owner opens on their phone to ' +
      'add it. Asks Tesla, not the car, so it never wakes the car and sends nothing to it. Also lists the commands this server can send.',
    inputSchema: {
      type: 'object',
      properties: {
        vehicle: VEHICLE_ARG,
        refresh: { type: 'boolean', description: 'Ask Tesla again instead of using the answer from the last few minutes. Use after the person says they paired the key.' },
      },
      additionalProperties: false,
    },
    async run(args) {
      const v = await vehicleFor(args);
      const st = await refusals(() => commands.status(v.vin, optBool(args, 'refresh')));
      return clean({
        vehicle: vehicleRef(v),
        ready: st.ready,
        reason: st.reason,
        teslaAccountLinked: st.linked,
        commandPermissionGranted: st.scopesOk,
        keyOnCar: st.keyPaired ?? undefined,
        pairingUrl: st.keyPaired === false ? st.pairingUrl : undefined,
        carState: st.state,
        checked: localTime(st.checkedAt ?? undefined, await tz()),
        commands: { climate_command: commandsIn('climate'), charging_command: commandsIn('charging'), vehicle_command: commandsIn('vehicle') },
        limits: `At most ${COMMANDS.rateLimit} commands per person in ${COMMANDS.rateWindowS / 60} minutes. A wake costs about 2 cents; a command about a fifth of a cent.`,
        never: NEVER_NOTE,
      });
    },
  };

  return [readiness, groupTool('climate'), groupTool('charging'), groupTool('vehicle')];
}
