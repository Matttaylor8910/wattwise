import { describe, expect, it } from 'vitest';
import {
  addChargeToMonthly,
  addDriveToMonthly,
  buildCharge,
  buildDrive,
  bundleId,
  fitsInBundle,
  normalizeMonthly,
  type RouteEntry,
} from '../src/poller/records';
import type { ChargeDraft, DriveDraft, Num, Place } from '../src/types';
import { decodePolyline } from '../src/util/polyline';
import { MIN, T0, chargesOf, drivesOf, driving, parked, run, type CarFrame } from './fakeCar';

const places: Place[] = [
  { id: 'h', name: 'Home', lat: 10, lng: 20, radiusM: 150, isHome: true },
  { id: 'w', name: 'Work', lat: 10, lng: 20 + 10 / 68, radiusM: 150, ratePerKwh: 0.25 },
];
const ctx = { timezone: 'America/Boise', places, homeRatePerKwh: 0.1 };
const online = (car = parked()): CarFrame => ({ conn: 'online', car });

async function recordedDrive(): Promise<DriveDraft> {
  const log = await run((m) => {
    if (m < 3) return online(parked({ userPresent: m === 2 }));
    if (m <= 22) return online(driving((m - 2) * 0.5, { outsideTempC: 12, insideTempC: 21 }));
    return online(parked({ odometerMi: 1010, lng: 20 + 10 / 68, batteryLevel: 67, ratedRangeMi: 198 }));
  }, 30);
  return drivesOf(log)[0]!;
}

describe('buildDrive', () => {
  it('fills the contract fields from a recorded drive', async () => {
    const built = buildDrive(await recordedDrive(), ctx);
    const d = built.doc;
    expect(built.id).toBe(String(Math.floor((T0 + 2 * MIN) / 1000)));
    expect(d.source).toBe('live');
    expect(d.distanceMi).toBe(10);
    expect(d.durationS).toBe(21 * 60);
    expect(d.startBattery).toBe(70);
    expect(d.endBattery).toBe(67);
    expect(d.startRangeMi).toBe(210);
    expect(d.endRangeMi).toBe(198);
    expect(built.ratedMiUsed).toBe(12);
    expect(d.efficiencyPct).toBeCloseTo(83.3, 1);
    expect(d.avgSpeedMph).toBeCloseTo(28.6, 1);
    expect(d.maxSpeedMph).toBe(30);
    expect(d.outsideTempC).toBeCloseTo(12.1, 0);
    expect(d.startOdometerMi).toBe(1000);
    expect(d.endOdometerMi).toBe(1010);
    expect(d.startPlace).toBe('Home');
    expect(d.endPlace).toBe('Work');
    expect(d.partial).toBeUndefined();
    // T0 is 15:00 UTC on 2025-06-10, 09:00 in Boise
    expect(d.day).toBe('2025-06-10');
    expect(d.month).toBe('2025-06');
    expect(d.year).toBe(2025);
  });

  it('encodes a simplified polyline that starts and ends at the right places', async () => {
    const built = buildDrive(await recordedDrive(), ctx);
    const pts = decodePolyline(built.doc.polyline!);
    // a straight road collapses to its two ends at 5 m tolerance
    expect(pts.length).toBeGreaterThanOrEqual(2);
    expect(pts.length).toBeLessThan(10);
    expect(pts[0]!.lng).toBeCloseTo(20, 4);
    expect(pts[pts.length - 1]!.lng).toBeCloseTo(20 + 10 / 68, 4);
    expect(decodePolyline(built.bundlePolyline!).length).toBeLessThanOrEqual(pts.length);
  });

  it('caps the series at 240 points with parallel arrays', () => {
    const pts: Num[] = [];
    for (let i = 0; i < 700; i++) pts.push(i * 60, 10, 20 + i * 0.001, 30 + (i % 7), i % 50 === 0 ? null : 80 - i / 20, i % 3 === 0 ? null : 15, 1000 + i * 0.5);
    const draft: DriveDraft = {
      startT: T0, endT: T0 + 700 * MIN, backfilled: false, partial: false,
      startLat: 10, startLng: 20, endLat: 10, endLng: 20.699, startOdo: 1000, endOdo: 1349.5,
      startBattery: 80, endBattery: 45, startRange: 240, endRange: 100, maxSpeed: 36, pts,
    };
    const s = buildDrive(draft, ctx).doc.series!;
    expect(s.t).toHaveLength(240);
    expect(s.speed).toHaveLength(240);
    expect(s.battery).toHaveLength(240);
    expect(s.power).toHaveLength(240);
    expect(s.t[0]).toBe(0);
    expect(s.t[239]).toBe(699 * 60);
    expect(s.battery.every((v) => typeof v === 'number' && Number.isFinite(v))).toBe(true);
    expect(s.power!.every((v) => typeof v === 'number')).toBe(true);
  });

  it('a partial drive from the odometer has distance and endpoints but no invented route, speed or series', () => {
    const draft: DriveDraft = {
      startT: T0, endT: T0 + 25 * MIN, backfilled: true, partial: true,
      startLat: 10, startLng: 20, endLat: 10, endLng: 20 + 5 / 68, startOdo: 1000, endOdo: 1005,
      startBattery: 70, endBattery: 68, startRange: 210, endRange: 204, maxSpeed: 0, pts: [],
    };
    const built = buildDrive(draft, ctx);
    expect(built.doc.distanceMi).toBe(5);
    expect(built.doc.partial).toBe(true);
    expect(built.doc.polyline).toBeUndefined();
    expect(built.bundlePolyline).toBeUndefined();
    expect(built.doc.series).toBeUndefined();
    expect(built.doc.avgSpeedMph).toBeUndefined();
    expect(built.doc.maxSpeedMph).toBeUndefined();
    expect(built.doc.startPlace).toBe('Home');
    expect('polyline' in built.doc).toBe(false); // no undefined keys reach Firestore
  });

  it('falls back to path length when the odometer is missing', () => {
    const pts: Num[] = [];
    for (let i = 0; i <= 10; i++) pts.push(i * 60, 10 + i * 0.001, 20, 20, 70, null, null);
    const draft: DriveDraft = {
      startT: T0, endT: T0 + 10 * MIN, backfilled: false, partial: false,
      startLat: 10, startLng: 20, endLat: 10.01, endLng: 20, startBattery: 70, endBattery: 70, maxSpeed: 20, pts,
    };
    // 0.01 degrees of latitude is about 1.11 km, 0.69 miles
    expect(buildDrive(draft, ctx).doc.distanceMi).toBeCloseTo(0.69, 1);
  });
});

describe('buildCharge', () => {
  const base: ChargeDraft = {
    startT: T0, endT: T0 + 120 * MIN, startBattery: 50, endBattery: 80, startRange: 150, endRange: 240,
    energyAdded: 22.04, chargeLimitSoc: 80, dc: false, maxPower: 11, lat: 10, lng: 20, odo: 1000,
    pts: [0, 11, 50, 3600, 11, 65, 7200, 0, 80], endReason: 'Complete',
  };

  it('prices a home charge with the household rate', () => {
    const b = buildCharge(base, ctx);
    expect(b.doc.type).toBe('ac');
    expect(b.doc.place).toBe('Home');
    expect(b.doc.energyAddedKwh).toBe(22.04);
    expect(b.doc.cost).toBe(2.2);
    expect(b.doc.costSource).toBe('rate');
    expect(b.doc.currency).toBe('USD');
    expect(b.doc.durationS).toBe(7200);
    expect(b.doc.series).toEqual({ t: [0, 3600, 7200], power: [11, 11, 0], battery: [50, 65, 80] });
    expect(b.range100).toBe(300); // 240 mi at 80%
  });

  it("uses the place's own rate when it has one", () => {
    const b = buildCharge({ ...base, lng: 20 + 10 / 68 }, ctx);
    expect(b.doc.place).toBe('Work');
    expect(b.doc.cost).toBe(5.51);
  });

  it('leaves cost unset away from any priced place', () => {
    const b = buildCharge({ ...base, lat: 11, dc: true, fastChargerType: 'Tesla', maxPower: 180 }, ctx);
    expect(b.doc.type).toBe('dc');
    expect(b.doc.place).toBeUndefined();
    expect(b.doc.cost).toBeUndefined();
    expect('cost' in b.doc).toBe(false);
    expect('costSource' in b.doc).toBe(false);
    expect(b.doc.maxPowerKw).toBe(180);
  });

  it('no range100 sample below 80%', () => {
    expect(buildCharge({ ...base, endBattery: 79 }, ctx).range100).toBeUndefined();
  });

  it('builds a charge recorded by the machine', async () => {
    const log = await run((m) => {
      if (m < 2) return online();
      if (m < 62) return online(parked({ chargingState: 'Charging', chargerPowerKw: 11, energyAddedKwh: (m - 2) * 0.18, batteryLevel: 60 + Math.floor((m - 2) / 3), ratedRangeMi: 180 + (m - 2) }));
      return online(parked({ chargingState: 'Complete', energyAddedKwh: 10.8, batteryLevel: 80, ratedRangeMi: 240 }));
    }, 70);
    const b = buildCharge(chargesOf(log)[0]!, ctx);
    expect(b.doc.startBattery).toBe(60);
    expect(b.doc.endBattery).toBe(80);
    expect(b.doc.energyAddedKwh).toBe(10.8);
    expect(b.doc.cost).toBe(1.08);
    expect(b.doc.series!.t.length).toBeGreaterThan(5);
    expect(b.doc.series!.t.length).toBeLessThanOrEqual(240);
  });
});

describe('aggregates', () => {
  it('adds drives and charges to a month, with AC/DC splits and the range mean', async () => {
    let m = normalizeMonthly(undefined, '2025-06');
    expect(m).toMatchObject({ month: '2025-06', year: 2025, driveCount: 0, range100Samples: 0 });
    m = addDriveToMonthly(m, buildDrive(await recordedDrive(), ctx));
    expect(m).toMatchObject({ driveCount: 1, distanceMi: 10, driveDurationS: 1260, ratedMiUsed: 12 });

    const ac = buildCharge({ startT: T0, endT: T0 + 60 * MIN, startBattery: 50, endBattery: 80, endRange: 240, energyAdded: 20, dc: false, maxPower: 11, lat: 10, lng: 20, pts: [], endReason: 'Complete' }, ctx);
    const dc = buildCharge({ startT: T0, endT: T0 + 30 * MIN, startBattery: 20, endBattery: 90, endRange: 261, energyAdded: 50, dc: true, maxPower: 150, lat: 11, lng: 20, pts: [], endReason: 'Disconnected' }, ctx);
    m = addChargeToMonthly(addChargeToMonthly(m, ac), dc);
    expect(m.chargeCount).toBe(2);
    expect(m.energyAddedKwh).toBe(70);
    expect(m.cost).toBe(2);
    expect(m.ac).toEqual({ count: 1, kwh: 20, cost: 2 });
    expect(m.dc).toEqual({ count: 1, kwh: 50, cost: 0 });
    expect(m.range100Samples).toBe(2);
    expect(m.range100Mi).toBe(295); // mean of 300 and 290
  });

  it('continues from an imported month without losing its numbers', () => {
    const m = normalizeMonthly({ driveCount: 40, distanceMi: 812.4, ac: { count: 9, kwh: 200, cost: 21 }, range100Mi: 310, range100Samples: 4 } as never, '2025-05');
    expect(m.driveCount).toBe(40);
    expect(m.dc).toEqual({ count: 0, kwh: 0, cost: 0 });
    const c = buildCharge({ startT: T0, endT: T0 + MIN, startBattery: 50, endBattery: 90, endRange: 270, energyAdded: 30, dc: false, maxPower: 11, pts: [], endReason: 'Complete' }, ctx);
    const next = addChargeToMonthly(m, c);
    expect(next.range100Samples).toBe(5);
    expect(next.range100Mi).toBe(308); // (310 * 4 + 300) / 5
    expect(next.ac.count).toBe(10);
  });

  it('splits route bundles before 900 KB', () => {
    expect(bundleId('2025-06', 1)).toBe('2025-06');
    expect(bundleId('2025-06', 2)).toBe('2025-06_2');
    const big: RouteEntry[] = Array.from({ length: 89 }, (_, i) => ({ id: String(i), p: 'x'.repeat(10_000), mi: 1 }));
    expect(fitsInBundle(big, { id: 'n', p: 'x'.repeat(5_000), mi: 1 })).toBe(true);
    expect(fitsInBundle(big, { id: 'n', p: 'x'.repeat(20_000), mi: 1 })).toBe(false);
  });
});
