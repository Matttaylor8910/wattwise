import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildMonthly, buildRouteBundles, buildVehicleFields, displayName, modelFromVin, modelYearFromVin } from '../src/aggregate.ts';
import { decodePolyline } from '../src/geo.ts';
import { docSize } from '../src/size.ts';
import type { BuiltCharge, BuiltDrive, ChargeDoc, DriveDoc } from '../src/types.ts';
import { validateBundle, validateMonthly, validateVehicle } from '../src/validate.ts';

let seq = 1;
function drive(month: string, over: Partial<DriveDoc> = {}, points = 3): BuiltDrive {
  const id = `ts_${seq++}`;
  const start = new Date(`${month}-15T18:00:00Z`);
  const doc: DriveDoc = {
    startAt: start,
    endAt: new Date(start.getTime() + 600_000),
    durationS: 600,
    distanceMi: 5,
    day: `${month}-15`,
    month,
    year: Number(month.slice(0, 4)),
    startBattery: 80,
    endBattery: 78,
    startRangeMi: 240,
    endRangeMi: 233,
    source: 'teslascope',
    sourceId: id.slice(3),
    ...over,
  };
  const track = Array.from({ length: points }, (_, i) => ({ lat: 10 + i * 0.01, lng: 20 + (i % 2) * 0.01 }));
  return { id, doc, track };
}
function charge(month: string, over: Partial<ChargeDoc> = {}): BuiltCharge {
  const id = `ts_${seq++}`;
  const start = new Date(`${month}-16T04:00:00Z`);
  const doc: ChargeDoc = {
    startAt: start,
    endAt: new Date(start.getTime() + 3600_000),
    durationS: 3600,
    day: `${month}-15`,
    month,
    year: Number(month.slice(0, 4)),
    startBattery: 40,
    endBattery: 80,
    startRangeMi: 120,
    endRangeMi: 240,
    energyAddedKwh: 30,
    type: 'ac',
    source: 'teslascope',
    sourceId: id.slice(3),
    ...over,
  };
  return { id, doc };
}

test('buildMonthly: exact sums, AC/DC split, rated miles and range at 100%', () => {
  const drives = [
    drive('2024-01'),
    drive('2024-01', { distanceMi: 10.1, durationS: 1200, startRangeMi: 200, endRangeMi: 185.5 }),
    drive('2024-01', { distanceMi: 0.2, durationS: 60, startRangeMi: undefined, endRangeMi: undefined }), // no ranges: not in ratedMiUsed
    drive('2024-01', { distanceMi: 3, durationS: 300, startRangeMi: 100, endRangeMi: 101 }), // regen downhill: negative use counts
    drive('2024-02', { distanceMi: 7 }),
  ];
  const charges = [
    charge('2024-01', { cost: 2.55, currency: 'USD', costSource: 'teslascope' }), // ends at 80 with 240 mi -> 300
    charge('2024-01', { type: 'dc', energyAddedKwh: 50.25, endBattery: 90, endRangeMi: 279, cost: 18.1, costSource: 'teslascope' }), // -> 310
    charge('2024-01', { energyAddedKwh: 0.26, endBattery: 79, endRangeMi: 237 }), // below 80: not a sample
    charge('2024-01', { energyAddedKwh: 1, endBattery: 100, endRangeMi: undefined }), // no range: not a sample
    charge('2024-03', { type: 'dc', energyAddedKwh: 20, endBattery: 60, endRangeMi: 180 }),
  ];
  const m = buildMonthly(drives, charges);
  assert.deepEqual([...m.keys()], ['2024-01', '2024-02', '2024-03']);
  assert.deepEqual(m.get('2024-01'), {
    month: '2024-01',
    year: 2024,
    driveCount: 4,
    distanceMi: 18.3,
    driveDurationS: 2160,
    ratedMiUsed: 20.5, // 7 + 14.5 - 1
    chargeCount: 4,
    energyAddedKwh: 81.51,
    cost: 20.65,
    ac: { count: 3, kwh: 31.26, cost: 2.55 },
    dc: { count: 1, kwh: 50.25, cost: 18.1 },
    range100Samples: 2,
    range100Mi: 305,
  });
  const feb = m.get('2024-02')!;
  assert.deepEqual([feb.driveCount, feb.chargeCount, feb.range100Samples, feb.range100Mi], [1, 0, 0, undefined]);
  const mar = m.get('2024-03')!;
  assert.deepEqual([mar.driveCount, mar.distanceMi, mar.dc.count, mar.range100Samples], [0, 0, 1, 0]);
  for (const doc of m.values()) assert.deepEqual(validateMonthly(doc), []);
});

test('buildMonthly: floating point sums are rounded to cents', () => {
  const charges = Array.from({ length: 10 }, () => charge('2024-05', { energyAddedKwh: 0.1, cost: 0.1, costSource: 'teslascope', endBattery: 50 }));
  const m = buildMonthly([], charges).get('2024-05')!;
  assert.equal(m.energyAddedKwh, 1);
  assert.equal(m.cost, 1);
  assert.equal(m.ac.kwh, 1);
});

const pathFor = (id: string) => `vehicles/TESTVIN0000000000/routeBundles/${id}`;

test('buildRouteBundles: one document per month, drives without a track are skipped', () => {
  const drives = [drive('2024-01'), drive('2024-01', {}, 0), drive('2024-01', { distanceMi: 9 }, 40), drive('2024-02')];
  const b = buildRouteBundles(drives, pathFor);
  assert.deepEqual([...b.keys()], ['2024-01', '2024-02']);
  const jan = b.get('2024-01')!;
  assert.equal(jan.month, '2024-01');
  assert.equal(jan.year, 2024);
  assert.equal(jan.routes.length, 2);
  assert.deepEqual(jan.routes.map((r) => r.mi), [5, 9]);
  assert.deepEqual(jan.routes.map((r) => r.id), [drives[0]!.id, drives[2]!.id]);
  for (const r of jan.routes) assert.ok(decodePolyline(r.p).length >= 2);
  for (const doc of b.values()) assert.deepEqual(validateBundle(doc), []);
});

test('buildRouteBundles: splits into _2, _3 when a month passes the size limit, losing nothing', () => {
  const drives = Array.from({ length: 30 }, () => drive('2024-06', {}, 60));
  const whole = buildRouteBundles(drives, pathFor);
  assert.deepEqual([...whole.keys()], ['2024-06']);
  const size = docSize(pathFor('2024-06'), whole.get('2024-06') as unknown as Record<string, unknown>);
  const limit = Math.ceil(size / 2.5);
  const parts = buildRouteBundles(drives, pathFor, limit);
  assert.deepEqual([...parts.keys()], ['2024-06', '2024-06_2', '2024-06_3']);
  const ids: string[] = [];
  for (const [id, doc] of parts) {
    assert.ok(docSize(pathFor(id), doc as unknown as Record<string, unknown>) <= limit, `${id} too big`);
    assert.equal(doc.month, '2024-06');
    ids.push(...doc.routes.map((r) => r.id));
    assert.deepEqual(validateBundle(doc), []);
  }
  assert.deepEqual(ids, drives.map((d) => d.id));
});

test('VIN helpers work on made-up VINs', () => {
  assert.equal(modelFromVin('5YJSA1E60MF000001'), 'models');
  assert.equal(modelFromVin('5YJ3E1EA0KF000001'), 'model3');
  assert.equal(modelFromVin('7SAXCDE50PF000001'), 'modelx');
  assert.equal(modelFromVin('7SAYGDEE0NF000001'), 'modely');
  assert.equal(modelFromVin('7G2CEHED0RA000001'), 'cybertruck');
  assert.equal(modelFromVin('1HGCM82633A000001'), 'unknown');
  assert.equal(modelYearFromVin('5YJSA1E60MF000001'), 2021);
  assert.equal(modelYearFromVin('7G2CEHED0RA000001'), 2024);
  assert.equal(modelYearFromVin('7G2CEHED0TA000001'), 2026);
  assert.equal(modelYearFromVin('SHORT'), undefined);
});

test('displayName fixes shouting, leaves chosen capitalisation alone', () => {
  assert.equal(displayName('ROVER'), 'Rover');
  assert.equal(displayName('BIG RED-ONE'), 'Big Red-One');
  assert.equal(displayName('Sparky'), 'Sparky');
  assert.equal(displayName('eGolf'), 'eGolf');
  assert.equal(displayName('  Sparky '), 'Sparky');
});

test('buildVehicleFields: totals, first and last instants, range trend, sold flag', () => {
  const drives = [drive('2024-01'), drive('2024-03', { distanceMi: 7.25 })];
  const charges = [
    charge('2024-01', { cost: 2.5, costSource: 'teslascope' }),
    charge('2024-02', { endBattery: 50 }),
    charge('2024-04', { endBattery: 100, endRangeMi: 280, energyAddedKwh: 12.34 }),
  ];
  const monthly = buildMonthly(drives, charges);
  const v = buildVehicleFields({ vin: '5YJSA1E60MF000001', name: 'ROVER', sold: true }, drives, charges, monthly);
  assert.equal(v.name, 'Rover');
  assert.equal(v.model, 'models');
  assert.equal(v.year, 2021);
  assert.equal(v.sold, true);
  assert.deepEqual(v.totals, {
    driveCount: 2,
    distanceMi: 12.25,
    chargeCount: 3,
    energyAddedKwh: 72.34,
    cost: 2.5,
    firstAt: new Date('2024-01-15T18:00:00Z'),
    lastAt: new Date('2024-04-16T05:00:00Z'),
  });
  assert.deepEqual(v.range100, { firstMi: 300, firstMonth: '2024-01', latestMi: 280, latestMonth: '2024-04' });
  assert.deepEqual(validateVehicle(v), []);
  const kept = buildVehicleFields({ vin: '5YJSA1E60MF000001', name: 'Rover', sold: false }, [], [], new Map());
  assert.equal('sold' in kept, false);
  assert.deepEqual(kept.range100, {});
  assert.equal(kept.totals.firstAt, undefined);
});
