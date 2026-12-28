import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ChargeDoc, DriveDoc } from '../src/types.ts';
import { validateCharge, validateDrive } from '../src/validate.ts';

const drive = (): DriveDoc => ({
  startAt: new Date('2024-01-01T03:30:00Z'),
  endAt: new Date('2024-01-01T03:40:00Z'),
  durationS: 600,
  distanceMi: 5,
  day: '2023-12-31',
  month: '2023-12',
  year: 2023,
  startBattery: 80,
  endBattery: 78,
  source: 'teslascope',
  sourceId: '1',
});
const charge = (): ChargeDoc => ({
  startAt: new Date('2024-01-01T03:30:00Z'),
  endAt: new Date('2024-01-01T04:30:00Z'),
  durationS: 3600,
  day: '2023-12-31',
  month: '2023-12',
  year: 2023,
  startBattery: 40,
  endBattery: 80,
  energyAddedKwh: 30,
  type: 'ac',
  source: 'teslascope',
  sourceId: '2',
});

test('a minimal drive and charge pass', () => {
  assert.deepEqual(validateDrive(drive()), []);
  assert.deepEqual(validateCharge(charge()), []);
});

test('the checks catch what Firestore would store without complaint', () => {
  const has = (errs: string[], re: RegExp) => assert.ok(errs.some((e) => re.test(e)), `${re} not in ${JSON.stringify(errs)}`);
  has(validateDrive({ ...drive(), distanceMi: NaN }), /not finite/);
  has(validateDrive({ ...drive(), efficiencyPct: undefined }), /undefined/);
  has(validateDrive({ ...drive(), endAt: new Date('2024-01-01T03:00:00Z') }), /endAt before startAt/);
  has(validateDrive({ ...drive(), durationS: 610 }), /durationS does not match/);
  has(validateDrive({ ...drive(), month: '2024-01' }), /month format/);
  has(validateDrive({ ...drive(), year: 2024 }), /year does not match/);
  has(validateDrive({ ...drive(), startBattery: 101 }), /startBattery/);
  has(validateDrive({ ...drive(), startLat: 10 }), /lat and lng must come together/);
  has(validateDrive({ ...drive(), startOdometerMi: 10 }), /odometer fields must come together/);
  has(validateDrive({ ...drive(), series: { t: [0, 60], speed: [1], battery: [80, 80] } }), /length differs/);
  has(validateDrive({ ...drive(), series: { t: [0, 0], speed: [1, 2], battery: [80, 80] } }), /must increase/);
  has(validateDrive({ ...drive(), series: { t: Array.from({ length: 241 }, (_, i) => i), speed: Array(241).fill(1), battery: Array(241).fill(50) } }), /series length 241/);
  has(validateDrive({ ...drive(), polyline: '??' }), /polyline/);
  has(validateCharge({ ...charge(), cost: 0, costSource: 'teslascope' }), /cost must be positive/);
  has(validateCharge({ ...charge(), cost: 1 }), /cost and costSource/);
  has(validateCharge({ ...charge(), currency: 'USD' }), /currency without cost/);
  has(validateCharge({ ...charge(), maxPowerKw: 80 }), /AC maxPowerKw/);
  has(validateCharge({ ...charge(), energyAddedKwh: -1 }), /energyAddedKwh/);
  has(validateCharge({ ...charge(), type: 'fast' as unknown as 'ac' }), /type/);
});
