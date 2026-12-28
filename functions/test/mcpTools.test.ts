/**
 * Every MCP tool against synthetic data. Runs on the in-memory Firestore
 * always, and again on the Firestore emulator when FIRESTORE_EMULATOR_HOST is
 * set, so the queries are also checked against the real query engine.
 * VINs, places, coordinates and figures are all invented.
 */
import { Timestamp, type Firestore } from 'firebase-admin/firestore';
import { beforeAll, describe, expect, it } from 'vitest';
import { db } from '../src/firebase';
import { buildTools, pickVehicle, routePoints } from '../src/mcp/tools';
import { ToolError, type Principal, type ToolDef } from '../src/mcp/types';
import type { Place } from '../src/types';
import { encodePolyline } from '../src/util/polyline';
import { localTimeToMs } from '../src/util/time';
import { FakeFirestore } from './mcpHelpers';

const TZ = 'America/Boise';
const VIN_S = 'TESTVIN00000S0001';
const VIN_3 = 'TESTVIN00000M0003';
const VIN_Y = 'TESTVIN00000Y0007';
const NOW = localTimeToMs('2024-07-01', 12, TZ);
const HOME = { lat: 44, lng: -115 };
const AWAY = { lat: 44.5, lng: -120.5 };
const WHO: Principal = { uid: 'owner', role: 'owner', scopes: ['read'], clientId: 'c1', clientName: 'Test Client' };
const PLACES: Place[] = [{ id: 'home', name: 'Home', lat: HOME.lat, lng: HOME.lng, radiusM: 150, isHome: true }];

const at = (day: string, hour: number): Timestamp => Timestamp.fromMillis(localTimeToMs(day, hour, TZ));
const day = (d: number): string => `2024-06-${String(d).padStart(2, '0')}`;
const idOf = (t: Timestamp): string => String(t.seconds);

const LONG_ROUTE = encodePolyline(Array.from({ length: 800 }, (_, i) => ({ lat: 44 + i * 0.0006 + Math.sin(i / 7) * 0.002, lng: -115 - i * 0.007 })));
const BILL_CHARGE = idOf(at(day(11), 15));
const DC_CHARGE = idOf(at(day(10), 13));
const AC_CHARGE = idOf(at(day(2), 22));
const LONG_DRIVE = idOf(at(day(15), 8));
const TRIP_ID = idOf(at(day(10), 8));

async function seed(fs: Firestore): Promise<void> {
  await fs.doc('config/app').set({ timezone: TZ, currency: 'USD' });
  await fs.doc('users/owner').set({ phone: '+10000000042', createdAt: at('2024-01-01', 0) });
  await fs.doc(`vehicles/${VIN_S}`).set({
    vin: VIN_S, name: 'Wattson', model: 'models', year: 2019, linked: false, sold: true, state: 'unknown', activity: 'unknown',
    totals: { driveCount: 3, distanceMi: 120.4, chargeCount: 2, energyAddedKwh: 80, cost: 12.5, firstAt: at('2019-12-20', 9), lastAt: at('2021-12-01', 9) },
    range100: {},
  });
  await fs.doc(`vehicles/${VIN_3}`).set({
    vin: VIN_3, name: 'Wattson', model: 'model3', year: 2022, linked: true, state: 'asleep', activity: 'asleep',
    live: {
      updatedAt: Timestamp.fromMillis(NOW - 95 * 60_000), batteryLevel: 72, ratedRangeMi: 201.4, chargeLimitSoc: 80, chargingState: 'Disconnected', pluggedIn: false,
      chargerPowerKw: 0, insideTempC: 20, outsideTempC: 0, locked: true, sentryMode: false, doorsOpen: false, odometerMi: 30123.4,
      softwareVersion: '2026.2.1', tpmsBar: { fl: 2.9, fr: 2.9, rl: 2.85, rr: 2.9 }, lat: HOME.lat, lng: HOME.lng, speedMph: 0,
    },
    totals: { driveCount: 25, distanceMi: 670, chargeCount: 4, energyAddedKwh: 115.76, cost: 37.93, firstAt: at(day(1), 8), lastAt: at(day(25), 8) },
    range100: { firstMi: 272, firstMonth: '2022-03', latestMi: 259, latestMonth: '2024-06' },
  });
  await fs.doc(`vehicles/${VIN_Y}`).set({
    vin: VIN_Y, name: 'Sparky', model: 'modely', linked: false, state: 'unknown', activity: 'unknown',
    totals: { driveCount: 0, distanceMi: 0, chargeCount: 0, energyAddedKwh: 0, cost: 0 }, range100: {},
  });

  // 25 drives, one a day at 08:00. The 15th is long and has a route; the 20th is partial.
  for (let i = 1; i <= 25; i++) {
    const startAt = at(day(i), 8);
    const long = i === 15;
    await fs.doc(`vehicles/${VIN_3}/drives/${idOf(startAt)}`).set({
      startAt, endAt: Timestamp.fromMillis(startAt.toMillis() + (long ? 4 * 3600_000 : 1800_000)), durationS: long ? 4 * 3600 : 1800,
      distanceMi: long ? 250.26 : 4 + i, day: day(i), month: '2024-06', year: 2024,
      startBattery: 80, endBattery: long ? 12 : 74, startRangeMi: 220, endRangeMi: long ? 33 : 204, efficiencyPct: 95.4,
      avgSpeedMph: long ? 62.6 : 30, maxSpeedMph: 81, outsideTempC: 20, insideTempC: 21, startOdometerMi: 29000 + i, endOdometerMi: 29000 + i + 5,
      startLat: HOME.lat, startLng: HOME.lng, endLat: AWAY.lat, endLng: AWAY.lng, startPlace: 'Home',
      ...(long ? { polyline: LONG_ROUTE } : {}),
      ...(i === 20 ? { partial: true } : {}),
      series: { t: Array.from({ length: 100 }, (_, k) => k * 18), speed: Array.from({ length: 100 }, (_, k) => 20 + (k % 40)), battery: Array.from({ length: 100 }, (_, k) => 80 - k * 0.06) },
      source: 'live',
    });
  }

  const charges: Record<string, Record<string, unknown>> = {
    [AC_CHARGE]: {
      startAt: at(day(2), 22), endAt: at(day(3), 1), durationS: 3 * 3600, startBattery: 40, endBattery: 80, startRangeMi: 110, endRangeMi: 220,
      energyAddedKwh: 30.26, chargeLimitSoc: 80, type: 'ac', maxPowerKw: 11.2, cost: 3.03, currency: 'USD', costSource: 'rate',
      lat: HOME.lat, lng: HOME.lng, place: 'Home', odometerMi: 29010, source: 'live',
      series: { t: [0, 3600, 7200, 10800], power: [11, 11, 11, 2], battery: [40, 54, 68, 80] },
    },
    [DC_CHARGE]: {
      startAt: at(day(10), 13), endAt: Timestamp.fromMillis(at(day(10), 13).toMillis() + 25 * 60_000), durationS: 1500, startBattery: 15, endBattery: 75,
      energyAddedKwh: 45, type: 'dc', fastChargerType: 'Tesla', maxPowerKw: 250, cost: 18.9, currency: 'USD', costSource: 'tesla', billedKwh: 47.25,
      teslaSessionId: 'synthetic-session', lat: AWAY.lat, lng: AWAY.lng, source: 'teslascope',
    },
    // Rebuilt from a bill: no battery levels worth showing, no power, no series.
    [BILL_CHARGE]: {
      startAt: at(day(11), 15), endAt: Timestamp.fromMillis(at(day(11), 15).toMillis() + 20 * 60_000), durationS: 1200, startBattery: 0, endBattery: 0,
      energyAddedKwh: 40, type: 'dc', cost: 16, currency: 'USD', costSource: 'tesla', billedKwh: 42, teslaSessionId: 'synthetic-session-2',
      lat: AWAY.lat, lng: AWAY.lng, place: 'Testville Supercharger', source: 'tesla',
    },
    [idOf(at(day(20), 19))]: {
      startAt: at(day(20), 19), endAt: Timestamp.fromMillis(at(day(20), 19).toMillis() + 5 * 60_000), durationS: 300, startBattery: 79, endBattery: 80,
      energyAddedKwh: 0.5, type: 'ac', maxPowerKw: 7, lat: HOME.lat, lng: HOME.lng, place: 'Home', source: 'live',
    },
  };
  for (const [id, c] of Object.entries(charges)) {
    const d = (c.startAt as Timestamp).toDate().toISOString().slice(0, 10);
    await fs.doc(`vehicles/${VIN_3}/charges/${id}`).set({ day: d, month: '2024-06', year: 2024, ...c });
  }

  for (let m = 1; m <= 6; m++) {
    const month = `2024-0${m}`;
    await fs.doc(`vehicles/${VIN_3}/monthly/${month}`).set({
      month, year: 2024, driveCount: 10 * m, distanceMi: 100 * m, driveDurationS: 3600 * m, ratedMiUsed: 105 * m,
      chargeCount: 4, energyAddedKwh: 30 * m, cost: 5 * m, ac: { count: 3, kwh: 20 * m, cost: 2 * m }, dc: { count: 1, kwh: 10 * m, cost: 3 * m },
      range100Mi: 260, range100Samples: 2,
    });
  }

  const hours = Array.from({ length: 168 }, () => 0);
  hours[8] = 20; // Monday 08:00
  hours[4 * 24 + 17] = 12; // Friday 17:00
  await fs.doc(`vehicles/${VIN_3}/stats/lifetime`).set({
    scope: 'lifetime', computedAt: at('2024-07-01', 3), v: 1, firstAt: at(day(1), 8), lastAt: at(day(25), 8), k: 245.123, kSource: 'charges',
    totals: {
      driveCount: 25, distanceMi: 670.4, driveDurationS: 57600, ratedMiUsed: 700, daysDriven: 25, daysCovered: 25, chargeCount: 4, topUpCount: 1,
      energyAddedKwh: 115.76, chargeDurationS: 13800, cost: 37.93, costKnownKwh: 115.26,
      ac: { count: 2, kwh: 30.76, cost: 3.03, durationS: 11100 }, dc: { count: 2, kwh: 85, cost: 34.9, durationS: 2700 },
      netWhPerMi: 255.6, grossWhPerMi: 281.2, effPct: 95.8, odometerMi: 30123.4, odometerDeltaMi: 12.2, uniqueCells: 900,
    },
    records: {
      longestDriveMi: { value: 250.26, id: LONG_DRIVE, at: at(day(15), 8), day: day(15) },
      longestDriveDurationS: { value: 14400, id: LONG_DRIVE, day: day(15) },
      coldestDriveC: { value: -10, id: idOf(at(day(1), 8)), day: day(1) },
      biggestChargeKwh: { value: 45, id: DC_CHARGE, day: day(10) },
      busiestMonthMi: { value: 670.4, label: '2024-06' },
      longestStreakDays: { value: 25, day: day(25), label: day(1) },
      longestTripMi: { value: 300.2, id: TRIP_ID, day: day(10) },
    },
    byTemp: [{ tempC: 0, b: { n: 4, mi: 80, ratedMi: 100, whPerMi: 306.4, effPct: 80 } }, { tempC: 20, b: { n: 21, mi: 590, ratedMi: 600, whPerMi: 249.2, effPct: 98.3 } }],
    bySpeed: [{ mph: 30, b: { n: 24, mi: 420, ratedMi: 430, whPerMi: 250, effPct: 97.7 } }, { mph: 60, b: { n: 1, mi: 250, ratedMi: 270, whPerMi: 264.7, effPct: 92.6 } }],
    byMonth: [], speedHist: [],
    driveLengthHist: [{ mi: 0, n: 0 }, { mi: 5, n: 6 }, { mi: 10, n: 10 }, { mi: 20, n: 8 }, { mi: 200, n: 1 }],
    patterns: { driveStarts: hours, chargeStarts: Array.from({ length: 168 }, () => 0), driveMiByWeekday: [100, 90, 80, 70, 60, 150, 120.4], offPeakChargeKwhPct: 98.4 },
    charging: {
      startSocHist: [], endSocHist: [], chargeDays: 3, daysEndedAbove90: 0, sessionsToFull: 0,
      dcCurve: [{ soc: 10, medianKw: 240.2, p90Kw: 250, n: 2 }, { soc: 50, medianKw: 120.4, p90Kw: 131, n: 2 }, { soc: 95, medianKw: 0, p90Kw: 0, n: 0 }],
      acPowerHist: [], costPerKwh: { ac: 0.1001, dc: 0.4106, all: 0.3291 }, cycles: 1.52,
      topPlaces: [{ name: 'Home', count: 2, kwh: 30.76, cost: 3.03, type: 'ac' }, { name: 'DC fast charging, Oregon', count: 2, kwh: 85, cost: 34.9, type: 'dc' }],
    },
    drain: { gaps: 12, hours: 190.4, ratedMiLost: 21.3, kwhLost: 5.22, avgW: 27.4, miPerDay: 2.68, pctPerDay: 1.034, byMonth: [{ month: '2024-06', gaps: 12, hours: 190.4, ratedMiLost: 21.3, avgW: 27.4 }] },
    visited: {
      regions: [
        { code: 'US-ID', name: 'Idaho', country: 'US', drives: 25, firstDay: day(1), lastDay: day(25) },
        { code: 'US-OR', name: 'Oregon', country: 'US', drives: 3, firstDay: day(10), lastDay: day(12) },
        { code: 'US-WA', name: 'Washington', country: 'US', drives: 0, firstDay: day(11), lastDay: day(11) },
      ],
      countries: ['US'], farthestFromHomeMi: 280.6,
    },
    destinations: [{ name: 'Home', visits: 25, lastDay: day(25), region: 'US-ID' }, { visits: 3, lastDay: day(12), region: 'US-OR' }],
    capacity: {
      newKwh: 75.04, nowKwh: 70.11, degradationPct: 6.57, lowPct: 5.9, highPct: 7.2,
      series: Array.from({ length: 30 }, (_, i) => ({ day: `2023-${String(1 + (i % 12)).padStart(2, '0')}-01`, kwh: 75 - i * 0.16, rangeMi: 272 - i * 0.4, odometerMi: 1000 * i, n: 3 })),
    },
    projection: { method: 'linear-after-20k', perYearPct: 1.234, at: [{ odometerMi: 50000, pct: 8.12, lowPct: 7, highPct: 9 }] },
    mileage: { perDay30: 22.34, perDay365: 18.2, projectedYearMi: 6643, series: [] },
    milestones: [{ key: 'odo_30000', label: '30,000 miles', day: day(24) }, { key: 'region_US-OR', label: 'First drive in Oregon', day: day(10) }],
  });
  await fs.doc(`vehicles/${VIN_3}/stats/setup`).set({
    v: 1, updatedAt: at('2024-07-01', 3), key: 'synthetic',
    periods: [
      { key: '2024-06-01', label: 'No accessories', from: '2024-06-01', to: '2024-06-10', fitmentIds: [], mi: 310.4, drives: 9, netWhPerMi: 248.2, tempAdjWhPerMi: 251.6, avgTempC: 20, enough: true },
      { key: '2024-06-10', label: 'Roof rack, Winter set', from: '2024-06-10', fitmentIds: ['f1', 'f2'], mi: 60, drives: 4, netWhPerMi: 301.3, avgTempC: 5, enough: false },
    ],
    byFitment: [
      { id: 'f1', name: 'Roof rack', kind: 'rack', miFitted: 360.2, withWhPerMi: 281.4, withoutWhPerMi: 249.6, deltaPct: 12.7, enough: true },
      { id: 'f2', name: 'Winter set', kind: 'wheels', miFitted: 60, withWhPerMi: 301.3, enough: false },
    ],
  });
  await fs.doc(`vehicles/${VIN_3}/stats/year_2024`).set({
    scope: 'year', year: 2024, computedAt: at('2024-07-01', 3), v: 1, firstAt: at(day(1), 8), lastAt: at(day(25), 8), k: 245.123, kSource: 'default',
    totals: { driveCount: 25, distanceMi: 670.4, driveDurationS: 57600, chargeCount: 4, energyAddedKwh: 115.76, cost: 37.93, netWhPerMi: 255.6 },
    records: {}, byTemp: [], bySpeed: [], charging: {}, drain: { gaps: 0, byMonth: [] }, visited: { regions: [], countries: [] }, destinations: [],
    patterns: {},
  });
  await fs.doc(`vehicles/${VIN_3}/stats/trips`).set({
    computedAt: at('2024-07-01', 3),
    trips: [
      {
        id: TRIP_ID, startDay: day(10), endDay: day(12), days: 3, distanceMi: 300.2, driveCount: 3, driveDurationS: 5400, chargeCount: 2, kwh: 85, cost: 34.9,
        chargeDurationS: 2700, effPct: 93.2, farthestMi: 280.6, regions: ['US-ID', 'US-OR'], title: 'Oregon, 3 days',
        startAt: at(day(10), 8), endAt: at(day(12), 9), firstDriveId: TRIP_ID, lastDriveId: idOf(at(day(12), 8)), firstChargeId: DC_CHARGE, lastChargeId: BILL_CHARGE,
      },
      {
        id: '1680000000', startDay: '2023-03-28', endDay: '2023-03-29', days: 2, distanceMi: 612.9, driveCount: 6, driveDurationS: 36000, chargeCount: 4, kwh: 160,
        chargeDurationS: 6000, farthestMi: 310, regions: ['US-ID', 'US-UT'], title: 'Utah, 2 days', startAt: at('2023-03-28', 7), endAt: at('2023-03-29', 20),
        firstDriveId: '1680000000', lastDriveId: '1680090000',
      },
    ],
  });
}

const backends: { name: string; enabled: boolean; make: () => Promise<Firestore> }[] = [
  { name: 'in-memory Firestore', enabled: true, make: async () => new FakeFirestore().asFirestore() },
  {
    name: 'Firestore emulator',
    enabled: !!process.env.FIRESTORE_EMULATOR_HOST,
    make: async () => {
      if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error('refusing to wipe: not an emulator');
      // Each test file gets its own emulator project so parallel files cannot wipe each other.
      process.env.GCLOUD_PROJECT = 'demo-wattwise-mcp';
      const fs = db();
      for (const col of await fs.listCollections()) await fs.recursiveDelete(col);
      return fs;
    },
  },
];

describe('pickVehicle', () => {
  const v = (vin: string, name: string, model: string, extra: Record<string, unknown> = {}) => ({ vin, d: { name, model, linked: true, ...extra } });
  const modelS = v(VIN_S, 'Wattson', 'models', { linked: false, sold: true });
  const model3 = v(VIN_3, 'Wattson Model 3', 'model3');
  const sparky = v(VIN_Y, 'Sparky', 'modely', { linked: false });
  const all = [model3, modelS, sparky];

  it('finds a vehicle by the last 4 of its VIN, its full VIN or its name, in any case', () => {
    expect(pickVehicle(all, '0001')).toBe(modelS);
    expect(pickVehicle(all, VIN_3.toLowerCase())).toBe(model3);
    expect(pickVehicle(all, 'sparky')).toBe(sparky);
    expect(pickVehicle(all, '  SPARKY ')).toBe(sparky);
    expect(pickVehicle(all, 'wattson model 3')).toBe(model3);
    expect(pickVehicle(all, 'Wattson Model S')).toBe(modelS);
  });

  it('refuses to guess between "Wattson" and "Wattson Model 3"', () => {
    let message = '';
    try {
      pickVehicle(all, 'wattson');
    } catch (e) {
      expect(e).toBeInstanceOf(ToolError);
      message = (e as Error).message;
    }
    expect(message).toContain('matches 2 vehicles');
    expect(message).toContain('Model S, VIN ending 0001, sold');
    expect(message).toContain('Model 3, VIN ending 0003');
    expect(message).toContain('last 4');
    expect(message).not.toContain(VIN_S);
    expect(message).not.toContain(VIN_3);
  });

  it('refuses to guess between two vehicles with the very same name', () => {
    const same = [v(VIN_3, 'Wattson', 'model3'), modelS];
    expect(() => pickVehicle(same, 'Wattson')).toThrow(/matches 2 vehicles/);
    expect(pickVehicle(same, 'Wattson Model 3')).toBe(same[0]);
    expect(pickVehicle(same, 'wattson model s')).toBe(modelS);
    expect(pickVehicle(same, '0003')).toBe(same[0]);
  });

  it('defaults to the only current vehicle and asks when there is a choice', () => {
    expect(pickVehicle(all, undefined)).toBe(model3);
    expect(pickVehicle([modelS], undefined)).toBe(modelS);
    expect(() => pickVehicle([modelS, sparky], undefined)).toThrow(/Which vehicle/);
    expect(() => pickVehicle([model3, v('TESTVIN00000X0009', 'Other', 'modelx')], undefined)).toThrow(/Which vehicle/);
  });

  it('says what exists when nothing matches', () => {
    expect(() => pickVehicle(all, 'Roadster')).toThrow(/No vehicle matches "Roadster"\. Vehicles: .*Sparky/);
    expect(() => pickVehicle([], 'x')).toThrow(/No vehicles yet/);
  });
});

describe('routePoints', () => {
  it('caps a route and keeps its ends', () => {
    const full = routePoints(LONG_ROUTE, 5000);
    expect(full.recorded).toBe(800);
    const capped = routePoints(LONG_ROUTE, 50);
    expect(capped.points.length).toBeLessThanOrEqual(50);
    expect(capped.points.length).toBeGreaterThan(2);
    expect(capped.points[0]).toEqual(full.points[0]);
    expect(capped.points.at(-1)).toEqual(full.points.at(-1));
  });
});

describe.each(backends.filter((b) => b.enabled))('mcp tools on the $name', (backend) => {
  let tools: ToolDef[];

  /** Runs a tool and checks that no full VIN ever appears in what it returns. */
  const run = async (name: string, args: Record<string, unknown> = {}): Promise<Record<string, any>> => {
    const result = await tools.find((t) => t.name === name)!.run(args, WHO);
    const text = JSON.stringify(result);
    for (const vin of [VIN_S, VIN_3, VIN_Y]) expect(text).not.toContain(vin);
    expect(text).not.toContain('null');
    return result as Record<string, any>;
  };
  const refusal = async (name: string, args: Record<string, unknown>): Promise<string> => {
    try {
      await tools.find((t) => t.name === name)!.run(args, WHO);
    } catch (e) {
      expect(e).toBeInstanceOf(ToolError);
      return (e as Error).message;
    }
    throw new Error('expected a ToolError');
  };

  beforeAll(async () => {
    const fs = await backend.make();
    await seed(fs);
    tools = buildTools({ fs, now: () => NOW, config: async () => ({ timezone: TZ, currency: 'USD' as const }), places: async () => PLACES });
  }, 60_000);

  describe('list_vehicles', () => {
    it('lists every vehicle, current first, by name, model, status and last 4', async () => {
      const out = await run('list_vehicles');
      expect(out.timezone).toBe(TZ);
      expect(out.vehicles.map((v: any) => [v.name, v.model, v.vinLast4, v.status])).toEqual([
        ['Wattson', 'Model 3', '0003', 'current'],
        ['Sparky', 'Model Y', '0007', 'history-only'],
        ['Wattson', 'Model S', '0001', 'sold'],
      ]);
      expect(out.vehicles[0]).toMatchObject({
        year: 2022, nameSharedWithAnotherVehicle: true, firstDay: day(1), lastDay: day(25),
        totals: { drives: 25, distanceMi: 670, charges: 4, energyAddedKwh: 116, chargingCostUsd: 37.93 },
      });
      expect(out.vehicles[2]).toMatchObject({ year: 2019, firstDay: '2019-12-20', lastDay: '2021-12-01', nameSharedWithAnotherVehicle: true });
      expect(out.vehicles[1].nameSharedWithAnotherVehicle).toBeUndefined();
    });
  });

  describe('choosing a vehicle', () => {
    it('gives a clear error for the shared name and accepts the last 4 or name with model', async () => {
      const message = await refusal('list_drives', { vehicle: 'wattson' });
      expect(message).toContain('"wattson" matches 2 vehicles');
      expect(message).toContain('VIN ending 0003');
      expect(message).toContain('VIN ending 0001, sold');
      expect((await run('list_drives', { vehicle: '0003', limit: 1 })).vehicle).toEqual({ name: 'Wattson', model: 'Model 3', vinLast4: '0003' });
      expect((await run('list_drives', { vehicle: 'WATTSON model s', limit: 1 })).vehicle.vinLast4).toBe('0001');
    });

    it('uses the one current vehicle when none is named', async () => {
      expect((await run('list_drives', { limit: 1 })).vehicle.vinLast4).toBe('0003');
    });
  });

  describe('get_vehicle_status', () => {
    it('returns the stored reading with its age, in friendly units', async () => {
      const out = await run('get_vehicle_status', { vehicle: '0003' });
      expect(out).toMatchObject({
        vehicle: { name: 'Wattson', model: 'Model 3', vinLast4: '0003' },
        readingTakenAt: '2024-07-01 10:25', readingAge: '1 h 35 min ago', readingAgeMinutes: 95,
        connectivity: 'asleep', batteryPct: 72, ratedRangeMi: 201, chargeLimitPct: 80,
        charging: { state: 'Disconnected', pluggedIn: false },
        location: { place: 'Home', lat: 44, lng: -115, region: 'Idaho' },
        insideTempF: 68, outsideTempF: 32, locked: true, sentryMode: false, odometerMi: 30123, softwareVersion: '2026.2.1',
        tirePressurePsi: { frontLeft: 42.1, rearLeft: 41.3 },
      });
      expect(out.note).toContain('not a live query');
      // Not charging: no stale power figure, and closed doors are not listed.
      expect(out.charging.powerKw).toBeUndefined();
      expect(out.doorsOpen).toBeUndefined();
    });

    it('explains that a sold or history-only vehicle has no status', async () => {
      const sold = await run('get_vehicle_status', { vehicle: '0001' });
      expect(sold).toMatchObject({ status: 'sold', hasLiveStatus: false, lastDayWithData: '2021-12-01' });
      expect(sold.reason).toContain('sold');
      const history = await run('get_vehicle_status', { vehicle: 'Sparky' });
      expect(history).toMatchObject({ status: 'history-only', hasLiveStatus: false });
      expect(history.batteryPct).toBeUndefined();
    });
  });

  describe('list_drives', () => {
    it('lists newest first with a default page of 20 and a cursor', async () => {
      const first = await run('list_drives', { vehicle: '0003' });
      expect(first.count).toBe(20);
      expect(first.drives[0]).toEqual({
        id: idOf(at(day(25), 8)), start: `${day(25)} 08:00`, durationMin: 30, distanceMi: 29, batteryFromPct: 80, batteryToPct: 74,
        efficiencyPct: 95, avgSpeedMph: 30, outsideTempF: 68, from: 'Home', to: '44.5000,-120.5000 (Oregon)',
      });
      expect(first.drives[19].start).toBe(`${day(6)} 08:00`);
      expect(first.nextCursor).toBeDefined();
      const second = await run('list_drives', { vehicle: '0003', cursor: first.nextCursor });
      expect(second.count).toBe(5);
      expect(second.drives.map((d: any) => d.start.slice(8, 10))).toEqual(['05', '04', '03', '02', '01']);
      expect(second.nextCursor).toBeUndefined();
    });

    it('filters by local day range, inclusive, and can sort oldest first', async () => {
      const out = await run('list_drives', { vehicle: '0003', from: day(10), to: day(12), order: 'oldest' });
      expect(out.drives.map((d: any) => d.start)).toEqual([`${day(10)} 08:00`, `${day(11)} 08:00`, `${day(12)} 08:00`]);
      expect(out.pageDistanceMi).toBe(14 + 15 + 16);
      expect(out.nextCursor).toBeUndefined();
      expect((await run('list_drives', { vehicle: '0003', from: '2025-01-01' })).count).toBe(0);
    });

    it('filters by minimum distance and pages through the matches exactly once', async () => {
      const seen: string[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 10; page++) {
        const out = await run('list_drives', { vehicle: '0003', min_distance_mi: 20, limit: 4, ...(cursor ? { cursor } : {}) });
        expect(out.count).toBeLessThanOrEqual(4);
        seen.push(...out.drives.map((d: any) => d.id));
        cursor = out.nextCursor;
        if (!cursor) break;
      }
      // Days 16 to 25 (20 mi and up) plus the long drive on the 15th.
      expect(seen).toHaveLength(11);
      expect(new Set(seen).size).toBe(11);
      expect(seen.at(-1)).toBe(LONG_DRIVE);
    });

    it('marks a partial drive and caps the limit', async () => {
      const out = await run('list_drives', { vehicle: '0003', from: day(20), to: day(20) });
      expect(out.drives[0].partial).toBe(true);
      expect((await run('list_drives', { vehicle: '0003', limit: 5000 })).count).toBe(25);
    });

    it('rejects bad arguments in plain words', async () => {
      expect(await refusal('list_drives', { vehicle: '0003', from: 'June 1' })).toContain('from must be a day like');
      expect(await refusal('list_drives', { vehicle: '0003', from: day(5), to: day(1) })).toContain('from must not be after to');
      expect(await refusal('list_drives', { vehicle: '0003', cursor: 'abc' })).toContain('cursor is not valid');
      expect(await refusal('list_drives', { vehicle: '0003', order: 'sideways' })).toContain('order must be one of');
      expect(await refusal('list_drives', { vehicle: '0003', min_distance_mi: 'far' })).toContain('must be a number');
      expect(await refusal('list_drives', { vehicle: 42 })).toContain('vehicle must be text');
    });

    it('has nothing for a vehicle without drives', async () => {
      expect(await run('list_drives', { vehicle: 'Sparky' })).toMatchObject({ count: 0, drives: [] });
    });
  });

  describe('get_drive', () => {
    it('returns one drive in full, without the route unless asked', async () => {
      const out = await run('get_drive', { vehicle: '0003', id: LONG_DRIVE });
      expect(out).toMatchObject({
        id: LONG_DRIVE, start: `${day(15)} 08:00`, end: `${day(15)} 12:00`, duration: '4 h', distanceMi: 250.3,
        batteryFromPct: 80, batteryToPct: 12, ratedRangeFromMi: 220, ratedRangeToMi: 33, efficiencyPctOfRated: 95,
        avgSpeedMph: 63, maxSpeedMph: 81, outsideTempF: 68, insideTempF: 70, odometerStartMi: 29015, odometerEndMi: 29020,
        from: { place: 'Home', lat: 44, lng: -115, region: 'Idaho' }, to: { lat: 44.5, lng: -120.5, region: 'Oregon' }, recordedBy: 'Wattwise',
      });
      expect(out.route).toBeUndefined();
      expect(out.curve).toBeUndefined();
      expect(JSON.stringify(out)).not.toContain(LONG_ROUTE.slice(0, 30));
    });

    it('includes a capped, simplified route and a short curve on request', async () => {
      const out = await run('get_drive', { vehicle: '0003', id: LONG_DRIVE, include_route: true, include_curve: true });
      expect(out.route.simplifiedFrom).toBe(800);
      expect(out.route.points.length).toBeLessThanOrEqual(100);
      expect(out.route.points[0]).toEqual([44, -115]);
      const small = await run('get_drive', { vehicle: '0003', id: LONG_DRIVE, include_route: true, max_route_points: 10 });
      expect(small.route.points.length).toBeLessThanOrEqual(10);
      const huge = await run('get_drive', { vehicle: '0003', id: LONG_DRIVE, include_route: true, max_route_points: 100000 });
      expect(huge.route.points.length).toBeLessThanOrEqual(500);
      expect(out.curve.length).toBeLessThanOrEqual(24);
      expect(out.curve[0]).toEqual({ min: 0, speed: 20, battery: 80 });
    });

    it('says when there is no route, no such drive, or a bad id', async () => {
      const out = await run('get_drive', { vehicle: '0003', id: idOf(at(day(1), 8)), include_route: true });
      expect(out.route.note).toContain('No route');
      expect(await refusal('get_drive', { vehicle: '0003', id: '123' })).toContain('No drive "123"');
      expect(await refusal('get_drive', { vehicle: '0003', id: '../charges/x' })).toContain('not a valid id');
      expect(await refusal('get_drive', { vehicle: '0003' })).toContain('id is required');
    });
  });

  describe('list_charges', () => {
    it('lists sessions with energy, cost and its source, and flags the ones rebuilt from a bill', async () => {
      const out = await run('list_charges', { vehicle: '0003' });
      expect(out.count).toBe(4);
      expect(out.pageEnergyKwh).toBe(115.8);
      expect(out.pageCostUsd).toBe(37.93);
      const byId = Object.fromEntries(out.charges.map((c: any) => [c.id, c]));
      expect(byId[AC_CHARGE]).toEqual({
        id: AC_CHARGE, start: `${day(2)} 22:00`, durationMin: 180, type: 'ac', energyKwh: 30.3, costUsd: 3.03,
        costSource: 'estimated from the electricity rate', batteryFromPct: 40, batteryToPct: 80, maxPowerKw: 11, where: 'Home',
      });
      expect(byId[DC_CHARGE]).toMatchObject({ type: 'dc', energyKwh: 45, costUsd: 18.9, costSource: 'billed by Tesla', batteryFromPct: 15, batteryToPct: 75, maxPowerKw: 250, where: '44.5000,-120.5000 (Oregon)' });
      expect(byId[BILL_CHARGE]).toEqual({
        id: BILL_CHARGE, start: `${day(11)} 15:00`, durationMin: 20, type: 'dc', energyKwh: 40, costUsd: 16, costSource: 'billed by Tesla',
        where: 'Testville Supercharger', rebuiltFromBill: true,
      });
      expect(out.note).toContain('rebuilt from a Tesla bill');
      // The top-up has no cost: no cost fields rather than zeros.
      const topUp = out.charges[0];
      expect(topUp.energyKwh).toBe(0.5);
      expect(topUp.costUsd).toBeUndefined();
      expect(topUp.costSource).toBeUndefined();
    });

    it('filters by type, place, energy and dates', async () => {
      const dc = await run('list_charges', { vehicle: '0003', type: 'dc' });
      expect(dc.charges.map((c: any) => c.id)).toEqual([BILL_CHARGE, DC_CHARGE]);
      const ac = await run('list_charges', { vehicle: '0003', type: 'AC', min_kwh: 1 });
      expect(ac.charges.map((c: any) => c.id)).toEqual([AC_CHARGE]);
      expect(ac.note).toBeUndefined();
      expect((await run('list_charges', { vehicle: '0003', place: 'testville' })).charges.map((c: any) => c.id)).toEqual([BILL_CHARGE]);
      expect((await run('list_charges', { vehicle: '0003', place: 'oregon' })).count).toBe(2);
      expect((await run('list_charges', { vehicle: '0003', place: 'home', from: day(3) })).count).toBe(1);
      expect((await run('list_charges', { vehicle: '0003', from: day(10), to: day(10) })).charges.map((c: any) => c.id)).toEqual([DC_CHARGE]);
      expect(await refusal('list_charges', { vehicle: '0003', type: 'solar' })).toContain('type must be one of: ac, dc');
    });

    it('pages with a filter', async () => {
      const first = await run('list_charges', { vehicle: '0003', type: 'dc', limit: 1 });
      expect(first.charges.map((c: any) => c.id)).toEqual([BILL_CHARGE]);
      const second = await run('list_charges', { vehicle: '0003', type: 'dc', limit: 1, cursor: first.nextCursor });
      expect(second.charges.map((c: any) => c.id)).toEqual([DC_CHARGE]);
      expect(second.nextCursor).toBeUndefined();
    });
  });

  describe('get_charge', () => {
    it('returns a recorded session in full', async () => {
      const out = await run('get_charge', { vehicle: '0003', id: DC_CHARGE, include_curve: true });
      expect(out).toMatchObject({
        id: DC_CHARGE, start: `${day(10)} 13:00`, end: `${day(10)} 13:25`, duration: '25 min', type: 'dc', chargerType: 'Tesla',
        energyAddedKwh: 45, billedKwh: 47.3, costUsd: 18.9, costSource: 'billed by Tesla', usdPerKwh: 0.4,
        batteryFromPct: 15, batteryToPct: 75, maxPowerKw: 250, where: { lat: 44.5, lng: -120.5, region: 'Oregon' }, recordedBy: 'imported from Teslascope',
      });
      expect(out.rebuiltFromBill).toBeUndefined();
      expect(JSON.stringify(out)).not.toContain('synthetic-session');
      const ac = await run('get_charge', { vehicle: '0003', id: AC_CHARGE, include_curve: true });
      expect(ac.curve).toEqual([{ min: 0, power: 11, battery: 40 }, { min: 60, power: 11, battery: 54 }, { min: 120, power: 11, battery: 68 }, { min: 180, power: 2, battery: 80 }]);
      expect(ac).toMatchObject({ costSource: 'estimated from the electricity rate', chargeLimitPct: 80, ratedRangeFromMi: 110, ratedRangeToMi: 220, where: { place: 'Home' } });
    });

    it('says a session was rebuilt from a bill instead of printing empty battery figures', async () => {
      const out = await run('get_charge', { vehicle: '0003', id: BILL_CHARGE, include_curve: true });
      expect(out).toMatchObject({ rebuiltFromBill: true, energyAddedKwh: 40, billedKwh: 42, costUsd: 16, costSource: 'billed by Tesla', where: { place: 'Testville Supercharger' } });
      expect(out.note).toContain('rebuilt from a Tesla bill');
      for (const key of ['batteryFromPct', 'batteryToPct', 'ratedRangeFromMi', 'maxPowerKw', 'chargeLimitPct', 'recordedBy']) expect(out[key]).toBeUndefined();
      expect(out.curve.note).toContain('No curve');
    });

    it('refuses an unknown id', async () => {
      expect(await refusal('get_charge', { vehicle: '0003', id: '1' })).toContain('No charge "1"');
    });
  });

  describe('list_trips and get_trip', () => {
    it('lists trips with region names, charging cost and time', async () => {
      const out = await run('list_trips', { vehicle: '0003' });
      expect(out.matching).toBe(2);
      expect(out.trips[0]).toEqual({
        id: TRIP_ID, title: 'Oregon, 3 days', startDay: day(10), endDay: day(12), days: 3, distanceMi: 300, drives: 3, drivingTime: '1 h 30 min',
        regions: ['Idaho', 'Oregon'], farthestFromHomeMi: 281, charges: 2, energyKwh: 85, chargingCostUsd: 34.9, chargingTime: '45 min', efficiencyPctOfRated: 93,
      });
      expect(out.trips[1].chargingCostUsd).toBeUndefined();
    });

    it('filters and pages trips', async () => {
      expect((await run('list_trips', { vehicle: '0003', region: 'utah' })).trips.map((t: any) => t.title)).toEqual(['Utah, 2 days']);
      expect((await run('list_trips', { vehicle: '0003', region: 'US-OR' })).count).toBe(1);
      expect((await run('list_trips', { vehicle: '0003', from: '2024-01-01' })).count).toBe(1);
      expect((await run('list_trips', { vehicle: '0003', to: '2023-12-31' })).trips[0].id).toBe('1680000000');
      expect((await run('list_trips', { vehicle: '0003', min_distance_mi: 500 })).count).toBe(1);
      const first = await run('list_trips', { vehicle: '0003', limit: 1 });
      expect(first.nextCursor).toBe('1');
      const second = await run('list_trips', { vehicle: '0003', limit: 1, cursor: first.nextCursor });
      expect(second.trips[0].title).toBe('Utah, 2 days');
      expect(second.nextCursor).toBeUndefined();
      expect(await refusal('list_trips', { vehicle: '0003', cursor: 'x' })).toContain('cursor is not valid');
      expect(await run('list_trips', { vehicle: 'Sparky' })).toMatchObject({ matching: 0, count: 0 });
    });

    it('returns a trip with the drives and charges inside it, in order', async () => {
      const out = await run('get_trip', { vehicle: '0003', id: TRIP_ID });
      expect(out.trip.title).toBe('Oregon, 3 days');
      expect(out.drives.map((d: any) => d.start)).toEqual([`${day(10)} 08:00`, `${day(11)} 08:00`, `${day(12)} 08:00`]);
      expect(out.charges.map((c: any) => c.id)).toEqual([DC_CHARGE, BILL_CHARGE]);
      expect(out.charges[1].rebuiltFromBill).toBe(true);
      expect(out.note).toContain('rebuilt from a Tesla bill');
      const bare = await run('get_trip', { vehicle: '0003', id: TRIP_ID, include_drives: false, include_charges: false });
      expect(bare.drives).toBeUndefined();
      expect(bare.charges).toBeUndefined();
      expect(await refusal('get_trip', { vehicle: '0003', id: '5' })).toContain('No trip "5"');
    });
  });

  describe('get_stats', () => {
    it('returns the default sections for the lifetime', async () => {
      const out = await run('get_stats', { vehicle: '0003' });
      expect(Object.keys(out)).toEqual(['vehicle', 'timezone', 'period', 'firstDay', 'lastDay', 'computedAt', 'totals', 'efficiency', 'battery', 'charging']);
      expect(out).toMatchObject({ period: 'lifetime', firstDay: day(1), lastDay: day(25), computedAt: '2024-07-01 03:00' });
      expect(out.totals).toMatchObject({
        drives: 25, distanceMi: 670.4, drivingTime: '16 h', daysDriven: 25, odometerMi: 30123, charges: 4, topUpsUnder1Kwh: 1, energyAddedKwh: 115.8,
        chargingCostUsd: 37.93, mileage: { miPerDayLast30: 22.3, projectedMiThisYear: 6643 },
      });
      expect(out.efficiency).toMatchObject({ netWhPerMi: 256, grossWhPerMiIncludingParkedLoss: 281, efficiencyPctOfRated: 96, ratedWhPerMi: 245.1 });
      expect(out.efficiency.byOutsideTemp).toEqual([
        { tempF: '32 to 41', drives: 4, distanceMi: 80, whPerMi: 306, efficiencyPct: 80 },
        { tempF: '68 to 77', drives: 21, distanceMi: 590, whPerMi: 249, efficiencyPct: 98 },
      ]);
      expect(out.efficiency.byAvgSpeed[1]).toMatchObject({ mph: '60 to 70', drives: 1 });
      expect(out.battery).toMatchObject({
        capacityNewKwh: 75, capacityNowKwh: 70.1, degradationPct: 6.6, degradationRangePct: '5.9 to 7.2', fullCycles: 2,
        rangeAt100Pct: { firstMi: 272, latestMi: 259, latestMonth: '2024-06' },
        projection: { lossPctPerYear: 1.23, atOdometer: [{ odometerMi: 50000, capacityLostPct: 8.1 }] },
      });
      expect(out.battery.history).toHaveLength(12);
      expect(out.charging).toMatchObject({
        sessions: 4, costUsd: 37.93, ac: { sessions: 2, energyKwh: 30.8, costUsd: 3.03, time: '3 h 5 min' }, dc: { sessions: 2, energyKwh: 85, costUsd: 34.9 },
        usdPerKwh: { ac: 0.1, dc: 0.411, all: 0.329 }, offPeakAcKwhPct: 98,
      });
      expect(out.charging.topPlaces[1]).toEqual({ name: 'DC fast charging, Oregon', sessions: 2, energyKwh: 85, costUsd: 34.9, type: 'dc' });
      // Buckets with no samples are left out of the power curve.
      expect(out.charging.dcPowerByBatteryPct).toEqual([{ batteryPct: 10, medianKw: 240, p90Kw: 250 }, { batteryPct: 50, medianKw: 120, p90Kw: 131 }]);
    });

    it('returns only the sections asked for', async () => {
      const out = await run('get_stats', { vehicle: '0003', sections: ['records', 'regions', 'milestones', 'parked_loss', 'patterns'] });
      expect(out.totals).toBeUndefined();
      expect(out.records).toEqual({
        longestDrive: { value: '250.3 mi', day: day(15), driveId: LONG_DRIVE },
        longestDriveByTime: { value: '4 h', day: day(15), driveId: LONG_DRIVE },
        coldestDrive: { value: '14 F', day: day(1), driveId: idOf(at(day(1), 8)) },
        biggestCharge: { value: '45 kWh', day: day(10), chargeId: DC_CHARGE },
        busiestMonth: { value: '670.4 mi', period: '2024-06' },
        longestStreakOfDaysDriven: { value: '25 days', day: day(25), from: day(1) },
        longestTrip: { value: '300.2 mi', day: day(10), tripId: TRIP_ID },
      });
      expect(out.regions).toMatchObject({ countries: ['US'], farthestFromHomeMi: 281 });
      expect(out.regions.regions).toEqual([
        { name: 'Idaho', code: 'US-ID', drives: 25, firstDay: day(1), lastDay: day(25) },
        { name: 'Oregon', code: 'US-OR', drives: 3, firstDay: day(10), lastDay: day(12) },
        { name: 'Washington', code: 'US-WA', chargedOnly: true, firstDay: day(11), lastDay: day(11) },
      ]);
      expect(out.regions.topDestinations).toEqual([{ name: 'Home', region: 'Idaho', visits: 25, lastDay: day(25) }, { region: 'Oregon', visits: 3, lastDay: day(12) }]);
      expect(out.milestones).toEqual([{ day: day(24), what: '30,000 miles' }, { day: day(10), what: 'First drive in Oregon' }]);
      expect(out.parked_loss).toMatchObject({ parkedStretches: 12, hours: 190, kwhLost: 5.2, avgWatts: 27, ratedMiPerDay: 2.7, pctPerDay: 1.03 });
      expect(out.patterns.busiestDriveStartHours).toEqual([{ day: 'Mon', hour: 8, count: 20 }, { day: 'Fri', hour: 17, count: 12 }]);
      expect(out.patterns.distanceMiByWeekday).toMatchObject({ Mon: 100, Sat: 150, Sun: 120 });
      expect(out.patterns.drivesByLength).toEqual([{ atLeastMi: 5, drives: 6 }, { atLeastMi: 10, drives: 10 }, { atLeastMi: 20, drives: 8 }, { atLeastMi: 200, drives: 1 }]);
    });

    it('returns a year, and points lifetime-only sections at the lifetime call', async () => {
      const out = await run('get_stats', { vehicle: '0003', year: 2024, sections: ['totals', 'efficiency', 'battery', 'milestones'] });
      expect(out.period).toBe('2024');
      expect(out.totals).toMatchObject({ drives: 25, distanceMi: 670.4 });
      expect(out.efficiency.ratedWhPerMiSource).toContain('model default');
      expect(out.battery.note).toContain('without a year');
      expect(out.milestones.note).toContain('without a year');
    });

    it('returns efficiency by setup, compact, and holds back figures with too little driving behind them', async () => {
      const out = await run('get_stats', { vehicle: '0003', sections: ['setup'] });
      expect(out.setup.items).toEqual([
        { name: 'Roof rack', kind: 'rack', distanceMiFitted: 360, whPerMiWith: 281, whPerMiWithout: 250, changePct: 12.7 },
        { name: 'Winter set', kind: 'wheels', distanceMiFitted: 60, enoughDriving: false },
      ]);
      expect(out.setup.periods).toEqual([
        { setup: 'No accessories', from: '2024-06-01', to: '2024-06-10', distanceMi: 310, drives: 9, whPerMi: 248, whPerMiTempAdjusted: 252, avgOutsideTempF: 68 },
        { setup: 'Roof rack, Winter set', from: '2024-06-10', to: 'now', distanceMi: 60, drives: 4, avgOutsideTempF: 41, enoughDriving: false },
      ]);
      expect(out.setup.note).toContain('positive = uses more');
      expect(JSON.stringify(out.setup)).not.toContain('f1');
      // Not part of the default answer, and lifetime only.
      expect((await run('get_stats', { vehicle: '0003' })).setup).toBeUndefined();
      expect((await run('get_stats', { vehicle: '0003', year: 2024, sections: ['setup'] })).setup.note).toContain('without a year');
    });

    it('explains missing statistics and bad arguments', async () => {
      expect(await refusal('get_stats', { vehicle: '0003', year: 2020 })).toContain(`Its data runs from ${day(1)} to ${day(25)}`);
      expect(await refusal('get_stats', { vehicle: 'Sparky' })).toContain('No statistics have been computed yet');
      expect(await refusal('get_stats', { vehicle: '0003', sections: ['everything'] })).toContain('Unknown section "everything"');
      expect(await refusal('get_stats', { vehicle: '0003', sections: 'totals' })).toContain('sections must be a list');
      expect(await refusal('get_stats', { vehicle: '0003', year: 24 })).toContain('year must be a year');
    });
  });

  describe('monthly_summary', () => {
    it('defaults to the 12 months up to the latest data, with a total', async () => {
      const out = await run('monthly_summary', { vehicle: '0003' });
      expect(out).toMatchObject({ from: '2023-07', to: '2024-06' });
      expect(out.months).toHaveLength(6);
      expect(out.months[0]).toEqual({
        month: '2024-01', drives: 10, distanceMi: 100, drivingHours: 1, charges: 4, energyKwh: 30, costUsd: 5,
        ac: { sessions: 3, kwh: 20, costUsd: 2 }, dc: { sessions: 1, kwh: 10, costUsd: 3 }, rangeAt100Mi: 260,
      });
      expect(out.total).toEqual({ drives: 210, distanceMi: 2100, charges: 24, energyKwh: 630, costUsd: 105, acKwh: 420, dcKwh: 210, acCostUsd: 42, dcCostUsd: 63 });
    });

    it('takes a month range and limits its size', async () => {
      const out = await run('monthly_summary', { vehicle: '0003', from: '2024-02', to: '2024-03' });
      expect(out.months.map((m: any) => m.month)).toEqual(['2024-02', '2024-03']);
      expect(out.total.distanceMi).toBe(500);
      expect((await run('monthly_summary', { vehicle: '0003', from: '2024-05' })).to).toBe('2025-04');
      const none = await run('monthly_summary', { vehicle: '0003', from: '2020-01', to: '2020-12' });
      expect(none.note).toBe('No data in these months.');
      expect(await refusal('monthly_summary', { vehicle: '0003', from: '2015-01', to: '2024-06' })).toContain('at most 60 months');
      expect(await refusal('monthly_summary', { vehicle: '0003', from: '2024-13' })).toContain('from must be a month like');
      expect(await refusal('monthly_summary', { vehicle: '0003', from: '2024-06', to: '2024-01' })).toContain('from must not be after to');
    });
  });

  describe('whoami', () => {
    it('says who the connection acts for without the full phone number', async () => {
      const out = await run('whoami');
      expect(out).toMatchObject({ role: 'household owner', signedInWithPhoneEnding: '0042', connectedApp: 'Test Client', timezone: TZ });
      expect(out.access).toContain('read-only');
      expect(out.vehicles).toHaveLength(3);
      expect(JSON.stringify(out)).not.toContain('+1000000');
    });
  });
});
