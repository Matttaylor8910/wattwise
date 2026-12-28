/**
 * Efficiency by setup (docs/SETUP.md): the pure builder, then its Firestore
 * side on the in-memory stand-in. Every car, accessory and figure is made up.
 */
import { Timestamp } from 'firebase-admin/firestore';
import { beforeEach, describe, expect, it } from 'vitest';
import { buildStats } from '../src/stats/build';
import { SETUP_CLAIM_MS, computeActiveVehicleStats, computeVehicleSetup, computeVehicleStats, loadFitments, setupKey } from '../src/stats/run';
import { SETUP, SETUP_VERSION, buildSetup, toStatFitment, type SetupInput, type StatFitment } from '../src/stats/setup';
import type { StatCharge, StatDrive } from '../src/stats/types';
import { dayKey, localTimeToMs } from '../src/util/time';
import { round } from '../src/util/units';
import { FakeFirestore } from './mcpHelpers';

const TZ = 'America/Boise';
const NOW = Date.UTC(2025, 0, 1);
const DAY = 86_400_000;
/** With no charges to derive it from, an unknown model uses 250 Wh per rated mile. */
const K = 250;

const dayPlus = (day: string, n: number): string => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);

interface DriveOpts {
  mi?: number;
  /** Rated miles used. Default 12 over 10 miles: 300 Wh/mi. */
  used?: number;
  tempC?: number;
  hour?: number;
}

let seq = 0;
function driveAt(startAt: number, o: DriveOpts = {}, tz = TZ): StatDrive {
  const day = dayKey(startAt, tz);
  const d: StatDrive = {
    id: `d${String(++seq).padStart(5, '0')}`,
    startAt,
    endAt: startAt + 20 * 60_000,
    durationS: 1200,
    distanceMi: o.mi ?? 10,
    day,
    month: day.slice(0, 7),
    year: Number(day.slice(0, 4)),
    startRangeMi: 240,
    endRangeMi: 240 - (o.used ?? 12),
  };
  if (o.tempC !== undefined) d.outsideTempC = o.tempC;
  return d;
}
const drive = (day: string, o: DriveOpts = {}): StatDrive => driveAt(localTimeToMs(day, o.hour ?? 12, TZ), o);
/** One drive a day at noon for `count` days from `from`. */
const daily = (from: string, count: number, o: DriveOpts = {}): StatDrive[] => Array.from({ length: count }, (_, i) => drive(dayPlus(from, i), o));

function fit(id: string, kind: StatFitment['kind'], name: string, fittedOn: string, removedOn?: string): StatFitment {
  return { id, kind, name, fittedOn, ...(removedOn ? { removedOn } : {}) };
}
const input = (drives: StatDrive[], fitments: StatFitment[], extra: Partial<SetupInput> = {}): SetupInput => ({ drives, charges: [], fitments, timezone: TZ, now: NOW, ...extra });

describe('reading fitments', () => {
  it('keeps what the rules allow and skips the rest', () => {
    expect(toStatFitment('a', { kind: 'rack', name: ' Mars roof rack ', fittedOn: '2024-03-01', removedOn: '2024-06-01', note: 'x' })).toEqual(fit('a', 'rack', 'Mars roof rack', '2024-03-01', '2024-06-01'));
    expect(toStatFitment('a', { kind: 'wheels', name: 'Winter set', fittedOn: '2024-03-01', removedOn: 'soon' })).toEqual(fit('a', 'wheels', 'Winter set', '2024-03-01'));
    expect(toStatFitment('a', { kind: 'spoiler', name: 'x', fittedOn: '2024-03-01' })).toBeUndefined();
    expect(toStatFitment('a', { kind: 'rack', name: '  ', fittedOn: '2024-03-01' })).toBeUndefined();
    expect(toStatFitment('a', { kind: 'rack', name: 'x', fittedOn: '03/01/2024' })).toBeUndefined();
  });
});

describe('periods', () => {
  it('a car with no fitments gets empty arrays', () => {
    expect(buildSetup(input(daily('2024-01-01', 30), []))).toEqual({ v: SETUP_VERSION, updatedAt: NOW, periods: [], byFitment: [] });
  });

  it('cuts the history at every day the setup changed, backdated fitments included', () => {
    const fitments = [
      fit('t1', 'tent', 'Aeroblade tent', '2024-04-01', '2024-05-01'),
      fit('r1', 'rack', 'Mars roof rack', '2024-03-01', '2024-06-01'),
      // Logged last, dated first.
      fit('w1', 'wheels', 'Winter set', '2024-02-01'),
    ];
    const out = buildSetup(input(daily('2024-01-01', 200), fitments));
    expect(out.periods.map((p) => [p.from, p.to, p.label, p.drives, p.mi])).toEqual([
      ['2024-01-01', '2024-02-01', 'No accessories', 31, 310],
      ['2024-02-01', '2024-03-01', 'Winter set', 29, 290],
      ['2024-03-01', '2024-04-01', 'Mars roof rack, Winter set', 31, 310],
      ['2024-04-01', '2024-05-01', 'Mars roof rack + Aeroblade tent, Winter set', 30, 300],
      ['2024-05-01', '2024-06-01', 'Mars roof rack, Winter set', 31, 310],
      ['2024-06-01', undefined, 'Winter set', 48, 480],
    ]);
    expect(out.periods.map((p) => p.key)).toEqual(out.periods.map((p) => p.from));
    expect(out.periods[3]!.fitmentIds).toEqual(['w1', 'r1', 't1']);
    expect(out.periods[0]!.fitmentIds).toEqual([]);
    expect(out.periods.every((p) => p.enough && p.netWhPerMi === 300)).toBe(true);
    expect('to' in out.periods[5]!).toBe(false);

    // Per item, not per combination: the tent's miles are the rack's too, and each is set against the miles without that item.
    expect(out.byFitment.map((f) => [f.id, f.kind, f.name, f.miFitted])).toEqual([
      ['r1', 'rack', 'Mars roof rack', 920],
      ['t1', 'tent', 'Aeroblade tent', 300],
      ['w1', 'wheels', 'Winter set', 1690],
    ]);
  });

  it('starts at the first fitment when it predates every drive, and has no period before it', () => {
    const out = buildSetup(input(daily('2024-01-01', 20), [fit('r1', 'rack', 'Roof rack', '2023-06-01')]));
    expect(out.periods).toHaveLength(1);
    expect(out.periods[0]).toMatchObject({ from: '2023-06-01', label: 'Roof rack', drives: 20, mi: 200 });
  });

  it('handles overlapping accessories of one kind, a refit on the day it came off, and a fitment that never lasted a day', () => {
    const fitments = [
      fit('o1', 'other', 'Bike rack', '2024-03-01', '2024-03-20'),
      fit('o2', 'other', 'Cargo box', '2024-03-10'),
      // The same accessory under another spelling, back on the day it came off: the setup did not change.
      fit('o3', 'other', 'BIKE RACK', '2024-03-20', '2024-04-01'),
      fit('z1', 'tent', 'Rooftop tent', '2024-03-15', '2024-03-15'),
    ];
    const out = buildSetup(input(daily('2024-02-20', 60), fitments));
    expect(out.periods.map((p) => [p.from, p.to, p.label, p.fitmentIds])).toEqual([
      ['2024-02-20', '2024-03-01', 'No accessories', []],
      ['2024-03-01', '2024-03-10', 'Bike rack', ['o1']],
      ['2024-03-10', '2024-04-01', 'Bike rack + Cargo box', ['o1', 'o2', 'o3']],
      ['2024-04-01', undefined, 'Cargo box', ['o2']],
    ]);
    // Both bike rack documents are one entry, under the latest id; the tent was never on for a day.
    expect(out.byFitment.map((f) => [f.id, f.kind, f.name, f.miFitted, f.enough])).toEqual([
      ['z1', 'tent', 'Rooftop tent', 0, false],
      ['o3', 'other', 'BIKE RACK', 310, true],
      ['o2', 'other', 'Cargo box', 410, true],
    ]);
  });

  it('gives the day of a wheel swap to the set that went on', () => {
    const drives = [...daily('2024-01-01', 60, { used: 12 }), ...daily('2024-03-01', 40, { used: 14 })];
    const fitments = [fit('a', 'wheels', 'Stock wheels', '2024-01-01', '2024-03-01'), fit('b', 'wheels', 'All-terrain set', '2024-03-01')];
    const out = buildSetup(input(drives, fitments));
    expect(out.periods.map((p) => [p.from, p.to, p.label, p.drives, p.netWhPerMi])).toEqual([
      ['2024-01-01', '2024-03-01', 'Stock wheels', 60, 300],
      ['2024-03-01', undefined, 'All-terrain set', 40, 350],
    ]);
    // For wheels, "without" is the miles on the other sets.
    expect(out.byFitment).toEqual([
      { id: 'a', name: 'Stock wheels', kind: 'wheels', miFitted: 600, withWhPerMi: 300, withoutWhPerMi: 350, deltaPct: -14.3, enough: true },
      { id: 'b', name: 'All-terrain set', kind: 'wheels', miFitted: 400, withWhPerMi: 350, withoutWhPerMi: 300, deltaPct: 16.7, enough: true },
    ]);
  });
});

describe('days in the household timezone', () => {
  // Boise is seven hours behind UTC in March. A, B: either side of local midnight into March 1; C, D: into March 10.
  const times = [Date.UTC(2024, 2, 1, 5, 0), Date.UTC(2024, 2, 1, 7, 30), Date.UTC(2024, 2, 10, 6, 30), Date.UTC(2024, 2, 10, 7, 30)];
  const fitments = [fit('r1', 'rack', 'Roof rack', '2024-03-01', '2024-03-10')];

  it('a drive belongs to the local day it started on: [fittedOn, removedOn)', () => {
    const out = buildSetup(input(times.map((t) => driveAt(t)), fitments));
    expect(out.periods.map((p) => [p.from, p.to, p.drives])).toEqual([
      ['2024-02-29', '2024-03-01', 1],
      ['2024-03-01', '2024-03-10', 2],
      ['2024-03-10', undefined, 1],
    ]);
    expect(out.byFitment[0]!.miFitted).toBe(20);
  });

  it('the same instants fall on other days in another timezone', () => {
    const out = buildSetup(input(times.map((t) => driveAt(t, {}, 'UTC')), fitments, { timezone: 'UTC' }));
    expect(out.periods.map((p) => [p.from, p.to, p.drives])).toEqual([
      ['2024-03-01', '2024-03-10', 2],
      ['2024-03-10', undefined, 2],
    ]);
  });

  it('goes by when the drive started, not by a day stored under an older timezone setting', () => {
    const stale = times.map((t) => ({ ...driveAt(t), day: '2024-03-05' }));
    expect(buildSetup(input(stale, fitments)).periods.map((p) => p.drives)).toEqual([1, 2, 1]);
  });
});

describe('with and without', () => {
  it('is sum over sum on each side, and the change is relative to without', () => {
    const drives = [...daily('2024-01-01', 20, { used: 15 }), ...daily('2024-02-01', 30, { used: 12 })];
    const out = buildSetup(input(drives, [fit('r1', 'rack', 'Roof rack', '2024-01-01', '2024-02-01')]));
    expect(out.byFitment).toEqual([{ id: 'r1', name: 'Roof rack', kind: 'rack', miFitted: 200, withWhPerMi: 375, withoutWhPerMi: 300, deltaPct: 25, enough: true }]);
  });

  it(`needs ${SETUP.enoughMi} eligible miles over ${SETUP.enoughDrives} eligible drives on each side`, () => {
    const rack = [fit('r1', 'rack', 'Roof rack', '2024-01-01', '2024-02-01')];
    const rest = daily('2024-02-01', 30);
    const verdict = (withIt: StatDrive[]) => buildSetup(input([...withIt, ...rest], rack));

    const just = verdict(daily('2024-01-01', 15));
    expect(just.byFitment[0]).toMatchObject({ miFitted: 150, enough: true, deltaPct: 0 });
    expect(just.periods[0]!.enough).toBe(true);

    const short = verdict(daily('2024-01-01', 14, { mi: 10.7, used: 12.84 }));
    expect(short.byFitment[0]).toMatchObject({ miFitted: 149.8, enough: false, withWhPerMi: 300 });
    expect(short.byFitment[0]!.deltaPct).toBeUndefined();
    expect(short.periods.map((p) => p.enough)).toEqual([false, true]);

    const few = verdict(daily('2024-01-01', 9, { mi: 20, used: 24 }));
    expect(few.byFitment[0]).toMatchObject({ miFitted: 180, enough: false });

    // Miles on drives that do not count toward efficiency (here: no range used) are fitted miles, but not evidence.
    const idle = verdict([...daily('2024-01-01', 9), ...daily('2024-01-10', 6, { used: 0 })]);
    expect(idle.byFitment[0]).toMatchObject({ miFitted: 150, enough: false });

    // The other side matters as much: plenty with, too little without.
    const lopsided = buildSetup(input([...daily('2024-01-01', 30), ...daily('2024-02-01', 5)], rack));
    expect(lopsided.byFitment[0]).toMatchObject({ miFitted: 300, enough: false });
  });

  it('a wheel set is judged on its own miles, with nothing to compare against when it is the only set', () => {
    const out = buildSetup(input(daily('2024-01-01', 30), [fit('w1', 'wheels', 'Stock wheels', '2023-12-01')]));
    expect(out.byFitment).toEqual([{ id: 'w1', name: 'Stock wheels', kind: 'wheels', miFitted: 300, withWhPerMi: 300, enough: true }]);
  });
});

describe('temperature adjustment', () => {
  const rack = [fit('r1', 'rack', 'Roof rack', '2024-01-01', '2024-03-01')];

  it('reweights both sides to the miles the car drives in each bucket', () => {
    // Rack on through a cold spell, off for a warm one. Cold costs 0.3 rated mi per mile either way; the rack costs 0.2.
    const drives = [
      ...daily('2024-01-01', 40, { tempC: 2, used: 16 }),
      ...daily('2024-02-10', 10, { tempC: 22, used: 13 }),
      ...daily('2024-03-01', 10, { tempC: 2, used: 14 }),
      ...daily('2024-03-11', 40, { tempC: 22, used: 11 }),
    ];
    const out = buildSetup(input(drives, rack));
    // The car's miles are half cold and half warm: (1.6 + 1.3) / 2 and (1.4 + 1.1) / 2 rated miles per mile.
    expect(out.byFitment[0]).toEqual({ id: 'r1', name: 'Roof rack', kind: 'rack', miFitted: 500, withWhPerMi: 362.5, withoutWhPerMi: 312.5, deltaPct: 16, enough: true });
    // Unadjusted, the rack would be blamed for the cold as well: 385 against 290.
    expect(out.periods.map((p) => [p.netWhPerMi, p.tempAdjWhPerMi, p.avgTempC])).toEqual([
      [385, 362.5, 6],
      [290, 312.5, 18],
    ]);
  });

  it('leaves the adjusted figure out when the shared buckets hold too little of the mileage', () => {
    // The only bucket both sides drove in is the cold one: 250 of the car's 850 miles, under the half that is needed.
    const drives = [...daily('2024-01-01', 20, { tempC: 2, used: 16 }), ...daily('2024-03-01', 5, { tempC: 2, used: 14 }), ...daily('2024-03-06', 60, { tempC: 22, used: 11 })];
    const out = buildSetup(input(drives, rack));
    const without = ((5 * 14 + 60 * 11) * K) / 650;
    expect(out.byFitment[0]).toMatchObject({ withWhPerMi: 400, withoutWhPerMi: round(without, 1), deltaPct: round(((400 - without) / without) * 100, 1), enough: true });
    expect(out.periods[0]!.tempAdjWhPerMi).toBeUndefined();
    expect(out.periods[0]!.netWhPerMi).toBe(400);
    // The period without the rack drove enough in every bucket: (250 * 1.4 + 600 * 1.1) / 850 rated miles per mile.
    expect(out.periods[1]!.tempAdjWhPerMi).toBe(round(((250 * 1.4 + 600 * 1.1) / 850) * K, 1));
  });

  it(`ignores a bucket where a side drove under ${SETUP.tempBucketMinMi} miles`, () => {
    // One cold drive without the rack is not a comparison: no shared bucket at all.
    const drives = [...daily('2024-01-01', 20, { tempC: 2, used: 16 }), ...daily('2024-03-01', 1, { tempC: 2, used: 14 }), ...daily('2024-03-02', 20, { tempC: 22, used: 11 })];
    const out = buildSetup(input(drives, rack));
    expect(out.byFitment[0]!.withWhPerMi).toBe(400);
    expect(out.byFitment[0]!.withoutWhPerMi).toBe(round(((14 + 20 * 11) * K) / 210, 1));
  });

  it('falls back to plain figures when drives carry no temperature', () => {
    const out = buildSetup(input([...daily('2024-01-01', 20, { used: 15 }), ...daily('2024-03-01', 20)], rack));
    expect(out.byFitment[0]).toMatchObject({ withWhPerMi: 375, withoutWhPerMi: 300, deltaPct: 25 });
    expect(out.periods.every((p) => p.tempAdjWhPerMi === undefined && p.avgTempC === undefined)).toBe(true);
  });
});

describe('agreement with the Efficiency page', () => {
  it('one all-time period has the lifetime net Wh/mi, drive for drive', () => {
    const at = (day: string, hour: number): number => localTimeToMs(day, hour, TZ);
    const charge = (startAt: number, o: Partial<StatCharge> = {}): StatCharge => {
      const day = dayKey(startAt, TZ);
      return {
        id: `c${++seq}`, startAt, endAt: startAt + 3_600_000, durationS: 3600, day, month: day.slice(0, 7), year: Number(day.slice(0, 4)),
        startBattery: 50, endBattery: 80, startRangeMi: 150, endRangeMi: 240, energyAddedKwh: 23.4, type: 'ac', ...o,
      };
    };
    // Six charges fix k at 260 Wh per rated mile, so this is not the default.
    const charges = Array.from({ length: 6 }, (_, i) => charge(at(dayPlus('2024-01-01', i * 5), 2)));
    const drives = Array.from({ length: 40 }, (_, i) => drive(dayPlus('2024-01-01', i), { mi: 8 + (i % 7) * 3, used: 9 + (i % 5) * 4.3, tempC: -8 + i }));
    // Drives the Efficiency page leaves out: almost no range used, no range reading, a battery that rose with no charge logged.
    drives.push(drive('2024-02-15', { used: 0.05 }));
    drives.push({ ...drive('2024-02-16'), startRangeMi: undefined });
    drives.push({ ...drive('2024-02-17'), series: { t: [0, 600, 1200], speed: [30, 30, 30], battery: [60, 55, 62] } });
    // And one it corrects: a fast charge logged inside a long drive has its added range counted back in.
    const long = drive('2024-02-18', { mi: 200, used: 60, hour: 8 });
    long.endAt = long.startAt + 4 * 3_600_000;
    long.durationS = 4 * 3600;
    drives.push(long);
    charges.push(charge(long.startAt + 3_600_000, { endAt: long.startAt + 5_400_000, durationS: 1800, type: 'dc', startRangeMi: 60, endRangeMi: 220, startBattery: 20, endBattery: 75, energyAddedKwh: 41.6 }));

    const life = buildStats({ drives, charges, places: [], timezone: TZ, now: NOW }).lifetime;
    expect(life.k).toBe(260);
    expect(life.totals.netWhPerMi).toBeGreaterThan(0);
    const out = buildSetup({ drives, charges, timezone: TZ, now: NOW, fitments: [fit('w1', 'wheels', 'Stock wheels', '2023-01-01'), fit('o1', 'other', 'Tonneau cover', '2023-06-01')] });
    expect(out.periods).toHaveLength(2);
    expect(out.periods[1]).toMatchObject({ from: '2023-06-01', label: 'Tonneau cover, Stock wheels', drives: life.totals.driveCount, mi: round(life.totals.distanceMi, 1), netWhPerMi: life.totals.netWhPerMi });
    // Every bucket is the car's own, so the adjusted figure of the whole history is the temperature-known history itself.
    expect(out.periods[1]!.tempAdjWhPerMi).toBeCloseTo(life.totals.netWhPerMi!, -1);
    expect(out.byFitment.find((f) => f.kind === 'wheels')!.withWhPerMi).toBe(life.totals.netWhPerMi);
  });
});

// ------------------------------------------------------------- Firestore side

const VIN = 'TESTVIN00000A0001';
const SOLD = 'TESTVIN00000A0002';
const ts = (ms: number): Timestamp => Timestamp.fromMillis(ms);

async function seedCar(store: FakeFirestore, vin: string, extra: Record<string, unknown> = {}): Promise<void> {
  const fs = store.asFirestore();
  const drives = [...daily('2024-01-01', 20, { used: 15, tempC: 5 }), ...daily('2024-02-01', 30, { tempC: 5 })];
  // A drive whose battery rose with no charge logged: it must be left out on every path, which takes the battery trace.
  drives.push({ ...drive('2024-03-05', { used: 40 }), series: { t: [0, 600, 1200], speed: [30, 40, 30], battery: [60, 55, 62] } });
  for (const d of drives) {
    await fs.doc(`vehicles/${vin}/drives/${d.id}`).set({ ...d, startAt: ts(d.startAt), endAt: ts(d.endAt), series: d.series ?? { t: [0, 1200], speed: [30, 30], battery: [80, 76] } });
  }
  const last = drives[drives.length - 1]!;
  await fs.doc(`vehicles/${vin}`).set({ vin, name: 'Testla', model: 'unknown', linked: true, totals: { driveCount: drives.length, chargeCount: 0, lastAt: ts(last.endAt) }, ...extra });
}
const rackDoc = { kind: 'rack', name: 'Roof rack', fittedOn: '2024-01-01', removedOn: '2024-02-01', createdAt: ts(NOW), createdBy: 'owner' };

describe('recomputing on a fitment write', () => {
  let store: FakeFirestore;
  let fs: ReturnType<FakeFirestore['asFirestore']>;
  const setupDoc = (vin = VIN): Record<string, any> | undefined => store.docs.get(`vehicles/${vin}/stats/setup`);

  beforeEach(async () => {
    store = new FakeFirestore();
    fs = store.asFirestore();
    await fs.doc('config/app').set({ timezone: TZ });
    await seedCar(store, VIN);
  });

  it('a car with no fitments gets a document with empty arrays, without reading its history', async () => {
    const run = await computeVehicleSetup(fs, VIN, NOW);
    expect(run).toMatchObject({ outcome: 'written', fitments: 0, drives: 0, periods: 0 });
    const doc = setupDoc()!;
    expect(doc).toMatchObject({ v: SETUP_VERSION, periods: [], byFitment: [] });
    expect(doc.updatedAt).toEqual(ts(NOW));
    expect(doc.claim).toBeUndefined();
    expect((await computeVehicleSetup(fs, VIN, NOW + 1000)).outcome).toBe('unchanged');
  });

  it('computes when a fitment is added, changed and deleted, and does nothing when called again', async () => {
    await computeVehicleSetup(fs, VIN, NOW);
    await fs.doc(`vehicles/${VIN}/fitments/f1`).set(rackDoc);
    expect(await computeVehicleSetup(fs, VIN, NOW)).toMatchObject({ outcome: 'written', fitments: 1, drives: 51, periods: 2 });
    expect(setupDoc()!.byFitment).toEqual([{ id: 'f1', name: 'Roof rack', kind: 'rack', miFitted: 200, withWhPerMi: 375, withoutWhPerMi: 300, deltaPct: 25, enough: true }]);

    const before = store.reads;
    expect((await computeVehicleSetup(fs, VIN, NOW)).outcome).toBe('unchanged');
    // The vehicle, its one fitment, the timezone and the document itself: the history is not read again.
    expect(store.reads - before).toBe(4);

    await fs.doc(`vehicles/${VIN}/fitments/f1`).update({ removedOn: '2024-01-16' });
    expect((await computeVehicleSetup(fs, VIN, NOW)).outcome).toBe('written');
    expect(setupDoc()!.byFitment[0]).toMatchObject({ miFitted: 150 });

    await fs.doc(`vehicles/${VIN}/fitments/f1`).delete();
    expect((await computeVehicleSetup(fs, VIN, NOW)).outcome).toBe('written');
    expect(setupDoc()).toMatchObject({ periods: [], byFitment: [] });
  });

  it('a wheel swap is two writes and two events, and one of them does the work', async () => {
    const batch = fs.batch();
    batch.set(fs.doc(`vehicles/${VIN}/fitments/w1`), { kind: 'wheels', name: 'Stock wheels', fittedOn: '2024-01-01', removedOn: '2024-02-01' });
    batch.set(fs.doc(`vehicles/${VIN}/fitments/w2`), { kind: 'wheels', name: 'Winter set', fittedOn: '2024-02-01' });
    await batch.commit();
    const runs = await Promise.all([computeVehicleSetup(fs, VIN, NOW), computeVehicleSetup(fs, VIN, NOW)]);
    expect(runs.map((r) => r.outcome).sort()).toEqual(['in progress', 'written']);
    expect(runs.find((r) => r.outcome === 'in progress')!.drives).toBeUndefined();
    expect(setupDoc()!.periods.map((p: any) => p.label)).toEqual(['Stock wheels', 'Winter set']);
    expect(setupDoc()!.claim).toBeUndefined();
    expect((await computeVehicleSetup(fs, VIN, NOW)).outcome).toBe('unchanged');
  });

  it('takes over from a run that never finished, once its claim is old', async () => {
    await fs.doc(`vehicles/${VIN}/fitments/f1`).set(rackDoc);
    const key = setupKey(await loadFitments(fs, VIN), store.docs.get(`vehicles/${VIN}`)!, TZ);
    await fs.doc(`vehicles/${VIN}/stats/setup`).set({ claim: { key, at: ts(NOW) } });
    expect((await computeVehicleSetup(fs, VIN, NOW + SETUP_CLAIM_MS - 1)).outcome).toBe('in progress');
    expect((await computeVehicleSetup(fs, VIN, NOW + SETUP_CLAIM_MS)).outcome).toBe('written');
    expect(setupDoc()!.key).toBe(key);
  });

  it('does not overwrite the result of a later change that started while it was reading', async () => {
    await fs.doc(`vehicles/${VIN}/fitments/f1`).set(rackDoc);
    // While this run reads the drives, another fitment write claims the document for its own inputs.
    const racing = new Proxy(fs, {
      get(target, prop, receiver) {
        if (prop !== 'doc') return Reflect.get(target, prop, receiver);
        return (path: string) => {
          const ref = target.doc(path);
          if (path !== `vehicles/${VIN}`) return ref;
          return new Proxy(ref, {
            get(r, p) {
              if (p !== 'collection') return Reflect.get(r, p, r);
              return (name: string) => {
                if (name === 'drives') store.docs.set(`vehicles/${VIN}/stats/setup`, { claim: { key: 'another', at: ts(NOW) } });
                return target.collection(`${path}/${name}`);
              };
            },
          });
        };
      },
    });
    expect((await computeVehicleSetup(racing, VIN, NOW)).outcome).toBe('superseded');
    expect(setupDoc()).toEqual({ claim: { key: 'another', at: ts(NOW) } });
  });

  it('the key changes with the fitments, the history, the timezone and nothing else', () => {
    const v = { totals: { driveCount: 5, chargeCount: 2, lastAt: ts(NOW) } };
    const a = [fit('a', 'rack', 'Roof rack', '2024-01-01'), fit('b', 'wheels', 'Winter set', '2024-02-01')];
    const key = setupKey(a, v, TZ);
    expect(setupKey([a[1]!, a[0]!], v, TZ)).toBe(key);
    expect(setupKey([a[0]!, { ...a[1]!, removedOn: '2024-03-01' }], v, TZ)).not.toBe(key);
    expect(setupKey(a, { totals: { ...v.totals, driveCount: 6 } }, TZ)).not.toBe(key);
    expect(setupKey(a, v, 'UTC')).not.toBe(key);
  });

  it('unknown vehicles are skipped', async () => {
    expect(await computeVehicleSetup(fs, 'TESTVIN00000A0099', NOW)).toMatchObject({ outcome: 'skipped', reason: 'unknown vehicle' });
  });
});

describe('nightly run and backfill', () => {
  let store: FakeFirestore;
  let fs: ReturnType<FakeFirestore['asFirestore']>;
  const setupDoc = (vin = VIN): Record<string, any> | undefined => store.docs.get(`vehicles/${vin}/stats/setup`);

  beforeEach(async () => {
    store = new FakeFirestore();
    fs = store.asFirestore();
    await fs.doc('config/app').set({ timezone: TZ });
    await seedCar(store, VIN);
    await seedCar(store, SOLD, { sold: true });
    for (const vin of [VIN, SOLD]) await fs.doc(`vehicles/${vin}/fitments/f1`).set(rackDoc);
  });

  it('writes stats/setup with the other documents, the same figures as the fitment trigger', async () => {
    const run = await computeVehicleStats(fs, VIN, NOW, { timezone: TZ, places: [] });
    expect(run).toMatchObject({ outcome: 'written', setup: 'written', drives: 51 });
    const nightly = setupDoc()!;
    expect(nightly.periods).toHaveLength(2);
    expect(nightly.periods[0]).toMatchObject({ label: 'Roof rack', netWhPerMi: 375 });
    // 30 counted drives at 300 Wh/mi: the one with the unlogged charge (1,000 Wh/mi) is not among them.
    expect(nightly.periods[1]).toMatchObject({ label: 'No accessories', drives: 31, mi: 310, netWhPerMi: 300 });
    expect(nightly.periods[1].netWhPerMi).toBe(300);

    // The trigger reads a narrower slice of each drive and must still agree.
    const again = await computeVehicleSetup(fs, VIN, NOW, { force: true });
    expect(again.outcome).toBe('written');
    expect(setupDoc()).toEqual(nightly);
  });

  it('with no new drive, repairs a missing or outdated stats/setup and otherwise leaves it alone', async () => {
    await computeVehicleStats(fs, VIN, NOW, { timezone: TZ, places: [] });
    expect(await computeVehicleStats(fs, VIN, NOW, { timezone: TZ, places: [] })).toMatchObject({ outcome: 'unchanged', setup: 'unchanged' });
    store.docs.delete(`vehicles/${VIN}/stats/setup`);
    expect(await computeVehicleStats(fs, VIN, NOW, { timezone: TZ, places: [] })).toMatchObject({ outcome: 'unchanged', setup: 'written' });
    expect(await computeVehicleStats(fs, VIN, NOW, { timezone: TZ, places: [] })).toMatchObject({ outcome: 'unchanged', setup: 'unchanged' });

    // A fitment changed and the trigger never ran: the nightly run catches up.
    await fs.doc(`vehicles/${VIN}/fitments/f1`).update({ removedOn: '2024-01-16' });
    expect(await computeVehicleStats(fs, VIN, NOW, { timezone: TZ, places: [] })).toMatchObject({ outcome: 'unchanged', setup: 'written' });
    expect(setupDoc()!.byFitment[0].miFitted).toBe(150);
  });

  it('sold vehicles: not nightly, but on backfill and on a fitment change', async () => {
    const logs: string[] = [];
    const runs = await computeActiveVehicleStats(fs, NOW, (message) => logs.push(message));
    expect(runs.map((r) => r.vin)).toEqual([VIN]);
    expect(setupDoc(SOLD)).toBeUndefined();
    expect(setupDoc(VIN)!.periods).toHaveLength(2);

    expect((await computeVehicleStats(fs, SOLD, NOW, { timezone: TZ, places: [] })).outcome).toBe('skipped');
    expect((await computeVehicleStats(fs, SOLD, NOW, { timezone: TZ, places: [], includeSold: true })).setup).toBe('written');
    store.docs.delete(`vehicles/${SOLD}/stats/setup`);
    expect((await computeVehicleSetup(fs, SOLD, NOW)).outcome).toBe('written');
    expect(setupDoc(SOLD)!.byFitment[0]).toMatchObject({ name: 'Roof rack', deltaPct: 25 });
  });
});
