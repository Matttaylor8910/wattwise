/**
 * Stats builder. Every fixture is synthetic: made-up cars driving between
 * well-known public points (state capitols), never anyone's real history.
 */
import { describe, expect, it } from 'vitest';
import { annotateGap, buildStats } from '../src/stats/build';
import { buildCapacity, buildProjection } from '../src/stats/capacity';
import { clusterPoints } from '../src/stats/cluster';
import { dayNumber, linearFit, median, weekStart, weekdayOf } from '../src/stats/math';
import { regionAt } from '../src/stats/regions';
import { toDocuments } from '../src/stats/run';
import { buildGaps, chargesInside, deriveK, prepareDrive } from '../src/stats/timeline';
import { inferHomes, tripTitle } from '../src/stats/trips';
import type { StatCharge, StatDrive, StatsInput } from '../src/stats/types';
import type { Place } from '../src/types';
import { encodePolyline } from '../src/util/polyline';
import { dayKey, localTimeToMs } from '../src/util/time';

const TZ = 'America/Boise';
const H = 3_600_000;
const DAY = 24 * H;
const NOW = Date.UTC(2025, 0, 1);

// Public points: the Idaho, Oregon and Washington capitol buildings.
const BOISE = { lat: 43.6178, lng: -116.1996 };
const SALEM = { lat: 44.9387, lng: -123.0301 };
const OLYMPIA = { lat: 47.0358, lng: -122.9049 };
/** About five miles east of the Boise point. */
const WORK = { lat: 43.6178, lng: -116.1 };

const at = (day: string, hour: number, minute = 0): number => localTimeToMs(day, hour, TZ) + minute * 60_000;
const dayPlus = (day: string, n: number): string => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);

let seq = 0;
function drive(startAt: number, o: Partial<StatDrive> & { minutes?: number } = {}): StatDrive {
  const { minutes = 20, ...rest } = o;
  const day = dayKey(startAt, TZ);
  return {
    id: `d${++seq}`,
    startAt,
    endAt: startAt + minutes * 60_000,
    durationS: minutes * 60,
    distanceMi: 10,
    day,
    month: day.slice(0, 7),
    year: Number(day.slice(0, 4)),
    startBattery: 80,
    endBattery: 76,
    startRangeMi: 240,
    endRangeMi: 228,
    ...rest,
  };
}
function charge(startAt: number, o: Partial<StatCharge> & { minutes?: number } = {}): StatCharge {
  const { minutes = 60, ...rest } = o;
  const day = dayKey(startAt, TZ);
  return {
    id: `c${++seq}`,
    startAt,
    endAt: startAt + minutes * 60_000,
    durationS: minutes * 60,
    day,
    month: day.slice(0, 7),
    year: Number(day.slice(0, 4)),
    startBattery: 50,
    endBattery: 80,
    startRangeMi: 150,
    endRangeMi: 240,
    energyAddedKwh: 22.5,
    type: 'ac',
    ...rest,
  };
}
const input = (drives: StatDrive[], charges: StatCharge[] = [], places: Place[] = [], extra: Partial<StatsInput> = {}): StatsInput => ({
  drives,
  charges,
  places,
  timezone: TZ,
  now: NOW,
  ...extra,
});

describe('rated efficiency factor k', () => {
  it('takes the most common Wh per rated mile over qualifying charges', () => {
    const charges = [
      ...Array.from({ length: 6 }, (_, i) => charge(at('2024-03-01', 8) + i * DAY)), // 22.5 kWh over 90 mi = 250
      charge(at('2024-03-10', 8), { energyAddedKwh: 27 }), // 300: preconditioning
      charge(at('2024-03-11', 8), { energyAddedKwh: 26 }),
    ];
    expect(deriveK(charges, 'model3')).toMatchObject({ k: 250, kSource: 'charges', samples: 8, agreeing: 6 });
  });

  it('ignores short sessions, sessions ending above 95% and top-ups', () => {
    const noise = [
      ...Array.from({ length: 5 }, (_, i) => charge(at('2024-03-01', 8) + i * DAY, { minutes: 9, energyAddedKwh: 40 })),
      ...Array.from({ length: 5 }, (_, i) => charge(at('2024-04-01', 8) + i * DAY, { endBattery: 100, energyAddedKwh: 40 })),
      ...Array.from({ length: 5 }, (_, i) => charge(at('2024-05-01', 8) + i * DAY, { energyAddedKwh: 0.6, startRangeMi: 238, endRangeMi: 240 })),
    ];
    const good = Array.from({ length: 5 }, (_, i) => charge(at('2024-06-01', 8) + i * DAY));
    expect(deriveK([...noise, ...good]).k).toBe(250);
  });

  it('falls back to a per-model constant and says so', () => {
    expect(deriveK([charge(at('2024-03-01', 8))], 'cybertruck')).toMatchObject({ k: 373, kSource: 'default' });
    expect(deriveK([]).kSource).toBe('default');
  });
});

describe('net and gross consumption', () => {
  // Five charges fix k at 250. Each day: 10 mi using 12 rated miles, then 2 more lost overnight.
  const charges = Array.from({ length: 5 }, (_, i) => charge(at('2024-02-01', 2) + i * DAY, { startRangeMi: 150, endRangeMi: 240 }));
  const drives = Array.from({ length: 5 }, (_, i) =>
    drive(at('2024-02-01', 12) + i * DAY, { startRangeMi: 238, endRangeMi: 226, startOdometerMi: 1000 + i * 10, endOdometerMi: 1010 + i * 10 }),
  );
  const out = buildStats(input(drives, charges));

  it('net is sum over sum of rated miles used, times k', () => {
    expect(out.lifetime.k).toBe(250);
    expect(out.lifetime.totals.ratedMiUsed).toBe(60);
    expect(out.lifetime.totals.netWhPerMi).toBe(300); // 60 * 250 / 50
    expect(out.lifetime.totals.effPct).toBe(83.3);
  });

  it('gross adds what the pack lost while parked', () => {
    // After each drive 226 -> 150 at the next charge would be an unlogged loss, so make it explicit:
    // gaps are drive end (226) to next charge start (150): 76 lost each of 4 nights, plus 240 -> 238 after each charge.
    const lost = 4 * 76 + 5 * 2;
    expect(out.lifetime.totals.grossWhPerMi).toBe(Math.round(((60 + lost) * 250) / 50 * 10) / 10);
    expect(out.lifetime.totals.grossWhPerMi!).toBeGreaterThan(out.lifetime.totals.netWhPerMi!);
  });

  it('leaves out drives that used under 0.1 rated mile, from both sides of the ratio', () => {
    const extra = drive(at('2024-02-03', 18), { distanceMi: 3, startRangeMi: 226, endRangeMi: 226 });
    const withIdle = buildStats(input([...drives, extra], charges));
    expect(withIdle.lifetime.totals.netWhPerMi).toBe(300);
    expect(withIdle.lifetime.totals.distanceMi).toBe(53);
  });

  it('adds back the range a charge put in during a drive the logger never closed', () => {
    const long = drive(at('2024-03-01', 8), { minutes: 240, distanceMi: 200, startRangeMi: 240, endRangeMi: 100 });
    const stop = charge(at('2024-03-01', 10), { minutes: 20, type: 'dc', startRangeMi: 60, endRangeMi: 180, energyAddedKwh: 30 });
    const inside = chargesInside([long], [stop]);
    expect(inside.get(long)).toEqual({ addedMi: 120, unknown: false });
    const p = prepareDrive(long, TZ, inside.get(long));
    expect(p.used).toBe(260); // 140 by the gauge plus the 120 charged on the way
    expect(p.counted).toBe(true);
    expect(p.chargedInside).toBe(true);
  });

  it('does not trust a drive whose battery rose with no charge logged', () => {
    const d = drive(at('2024-03-01', 8), { series: { t: [0, 600, 1200], speed: [60, 0, 60], battery: [50, 40, 70] } });
    expect(prepareDrive(d, TZ).counted).toBe(false);
  });
});

describe('capacity and degradation', () => {
  // A pack that fades from 300 to 270 rated miles at 100% over two years, read at 80%.
  const charges: StatCharge[] = [];
  for (let i = 0; i < 100; i++) {
    const full = 300 - (30 * i) / 99;
    charges.push(charge(at('2022-01-03', 2) + i * 7 * DAY, { endBattery: 80, endRangeMi: full * 0.8, startRangeMi: full * 0.5, odometerMi: 1000 + i * 500 }));
  }
  const cap = buildCapacity(charges, 250, () => undefined)!;

  it('uses fortnightly medians, the best one as new and the latest as now', () => {
    expect(cap.series.length).toBeGreaterThanOrEqual(49);
    expect(cap.series.every((p) => p.n >= 1 && p.n <= 2)).toBe(true);
    expect(cap.newKwh).toBeCloseTo(75, 0); // 300 mi * 250 Wh
    expect(cap.nowKwh).toBeCloseTo(67.8, 0);
    expect(cap.degradationPct).toBeGreaterThan(8.5);
    expect(cap.degradationPct).toBeLessThan(10);
    expect(cap.lowPct).toBeLessThanOrEqual(cap.degradationPct);
    expect(cap.highPct).toBeGreaterThanOrEqual(cap.degradationPct);
  });

  it('ignores charges that end below 50%', () => {
    const low = charge(at('2023-06-01', 2), { endBattery: 40, endRangeMi: 400 });
    expect(buildCapacity([...charges, low], 250, () => undefined)!.newKwh).toBe(cap.newKwh);
  });

  it('projects along the trend after 20,000 miles, as capacity lost with a band', () => {
    const p = buildProjection(cap, 26_000)!;
    expect(p.method).toBe('linear-after-20k');
    expect(p.at.map((a) => a.odometerMi)).toEqual([75_000, 100_000, 125_000, 150_000]);
    // 30 mi of 300 over 49,500 mi is 0.2% per 1,000 mi.
    expect(p.at[0]!.pct).toBeCloseTo(15, 0);
    expect(p.perYearPct).toBeCloseTo(5.25, 0);
    for (const a of p.at) expect(a.lowPct <= a.pct && a.pct <= a.highPct).toBe(true);
  });

  it('says when the car is too young to leave the early drop out, and stays silent with too little data', () => {
    const young = charges.slice(0, 30); // odometer 1,000 to 15,500
    expect(buildProjection(buildCapacity(young, 250, () => undefined), 20_000)!.method).toBe('linear-all');
    expect(buildProjection(buildCapacity(charges.slice(0, 4), 250, () => undefined), 20_000)).toBeUndefined();
  });
});

describe('parked loss gaps', () => {
  const end = (o: Partial<StatDrive> & { minutes?: number } = {}): Partial<StatDrive> & { minutes?: number } => ({ endLat: BOISE.lat, endLng: BOISE.lng, startLat: BOISE.lat, startLng: BOISE.lng, ...o });

  it('keeps a gap of 6 hours or more where the car did not move and range did not rise', () => {
    const a = drive(at('2024-05-01', 18), end({ startOdometerMi: 100, endOdometerMi: 110, endRangeMi: 200 }));
    const b = drive(at('2024-05-02', 8), end({ startOdometerMi: 110.3, endOdometerMi: 120, startRangeMi: 196 }));
    const [g] = buildGaps([a, b], [], []);
    expect(g).toMatchObject({ parked: true, moved: false, drop: 4 });
    expect(g!.hours).toBeCloseTo(13.67, 1);
  });

  it('drops short gaps, gaps where range rose, and gaps longer than a month', () => {
    const a = drive(at('2024-05-01', 18), end({ endOdometerMi: 110, endRangeMi: 200 }));
    const soon = drive(at('2024-05-01', 20), end({ startOdometerMi: 110, endOdometerMi: 120, startRangeMi: 199, endRangeMi: 190 }));
    const rose = drive(at('2024-05-02', 9), end({ startOdometerMi: 120, endOdometerMi: 130, startRangeMi: 230, endRangeMi: 220 }));
    const later = drive(at('2024-07-10', 9), end({ startOdometerMi: 130, endOdometerMi: 140, startRangeMi: 200 }));
    const gaps = buildGaps([a, soon, rose, later], [], []);
    expect(gaps.map((g) => g.parked)).toEqual([false, false, false]);
    expect(gaps[2]!.hours).toBeGreaterThan(30 * 24);
  });

  it('does not count an unlogged drive as drain: the odometer jumped', () => {
    const a = drive(at('2024-05-01', 18), end({ endOdometerMi: 110, endRangeMi: 200 }));
    const b = drive(at('2024-05-02', 8), end({ startOdometerMi: 150, endOdometerMi: 160, startRangeMi: 150 }));
    const [g] = buildGaps([a, b], [], []);
    expect(g).toMatchObject({ parked: false, moved: true });
    // The energy and the miles still belong to gross consumption.
    expect(g).toMatchObject({ grossRatedMi: 50, grossMi: 40 });
  });

  it('blames the gap where the position changed when charges carry no odometer', () => {
    const a = drive(at('2024-05-01', 8), end({ endOdometerMi: 110, endRangeMi: 200 }));
    // The car turns up charging somewhere else without a drive in between, then sits there overnight.
    const c = charge(at('2024-05-01', 16), { ...WORK, startRangeMi: 185, endRangeMi: 240 });
    const b = drive(at('2024-05-02', 8), { startLat: WORK.lat, startLng: WORK.lng, endLat: BOISE.lat, endLng: BOISE.lng, startOdometerMi: 115, endOdometerMi: 120, startRangeMi: 236 });
    const gaps = buildGaps([a, b], [c], []);
    expect(gaps.map((g) => [g.moved, g.parked])).toEqual([[true, false], [false, true]]);
  });

  it('an unlogged round trip looks parked by position, so every gap in the run is dropped', () => {
    const a = drive(at('2024-05-01', 8), end({ endOdometerMi: 110, endRangeMi: 200 }));
    const c = charge(at('2024-05-01', 20), { ...BOISE, startRangeMi: 150, endRangeMi: 240 });
    const b = drive(at('2024-05-02', 8), end({ startOdometerMi: 140, endOdometerMi: 150, startRangeMi: 238 }));
    expect(buildGaps([a, b], [c], []).map((g) => g.parked)).toEqual([false, false]);
  });

  it('a charge logged inside a drive does not turn the rest of that drive into a parked loss', () => {
    const long = drive(at('2024-05-01', 8), end({ minutes: 240, endOdometerMi: 300, startRangeMi: 240, endRangeMi: 100 }));
    const stop = charge(at('2024-05-01', 10), { minutes: 20, type: 'dc', startRangeMi: 60, endRangeMi: 180 });
    const next = drive(at('2024-05-02', 8), end({ startOdometerMi: 300, endOdometerMi: 310, startRangeMi: 97 }));
    const gaps = buildGaps([long, next], [stop], []);
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toMatchObject({ parked: true, drop: 3 });
  });

  it('summarises watts, miles a day and percent a day, and lists the gaps newest first', () => {
    const drives: StatDrive[] = [];
    for (let i = 0; i < 6; i++) {
      drives.push(drive(at('2024-05-01', 18) + i * DAY, end({ startOdometerMi: 100 + i * 10, endOdometerMi: 110 + i * 10, startRangeMi: 212, endRangeMi: 200, endBattery: 80 })));
    }
    // 22 h parked between drives, 200 -> 212 would be a rise, so start each drive at 197.8 instead: 2.2 mi lost.
    for (const d of drives) d.startRangeMi = 197.8;
    const charges = Array.from({ length: 5 }, (_, i) => charge(at('2023-01-01', 2) + i * DAY));
    const out = buildStats(input(drives, charges, [{ id: 'h', name: 'Home', ...BOISE, radiusM: 100, isHome: true }]));
    const d = out.lifetime.drain;
    expect(d.gaps).toBe(5);
    expect(d.ratedMiLost).toBe(11);
    expect(d.avgW).toBeCloseTo((2.2 * 250) / (23 + 40 / 60), 0);
    expect(d.miPerDay).toBeCloseTo(2.23, 1);
    expect(d.pctPerDay).toBeCloseTo(0.89, 1); // 2.2 of a 250-mile pack per 23.7 h
    expect(d.byMonth).toEqual([expect.objectContaining({ month: '2024-05', gaps: 5 })]);
    expect(out.drain.gaps).toHaveLength(5);
    expect(out.drain.gaps[0]!.startAt).toBeGreaterThan(out.drain.gaps[4]!.startAt);
    expect(out.drain.gaps[0]).toMatchObject({ startPct: 80, endPct: 80, ratedMiLost: 2.2, place: 'Home' });
  });

  it('fills asleepPct and sentry from the daily history, and keeps what an earlier run found', () => {
    const start = at('2024-05-01', 20);
    const endAt = at('2024-05-02', 8);
    const daily = new Map([
      ['2024-05-01', { day: '2024-05-01', states: [{ s: 'online', from: 1200, to: 1260 }, { s: 'asleep', from: 1260, to: 1440 }], samples: [{ m: 1210, sentry: false }] }],
      ['2024-05-02', { day: '2024-05-02', states: [{ s: 'asleep', from: 0, to: 420 }, { s: 'online', from: 420, to: 480 }] }],
    ]);
    expect(annotateGap(start, endAt, daily, TZ)).toEqual({ asleepPct: 83, sentry: false });
    // Too little of the gap covered: say nothing rather than guess.
    expect(annotateGap(start, endAt, new Map([['2024-05-01', daily.get('2024-05-01')!]]), TZ)).toEqual({ sentry: false });

    const a = drive(start - 20 * 60_000, end({ endOdometerMi: 110, endRangeMi: 200 }));
    const b = drive(endAt, end({ startOdometerMi: 110, endOdometerMi: 120, startRangeMi: 198 }));
    const out = buildStats(input([a, b], [], [], { priorDrain: [{ startAt: a.endAt, asleepPct: 77, sentry: true }] }));
    expect(out.drain.gaps[0]).toMatchObject({ asleepPct: 77, sentry: true });
  });
});

describe('buckets and histograms', () => {
  const drives = [
    drive(at('2024-01-10', 8), { outsideTempC: -3, distanceMi: 10, startRangeMi: 200, endRangeMi: 180, avgSpeedMph: 30 }),
    drive(at('2024-01-11', 8), { outsideTempC: -1, distanceMi: 30, startRangeMi: 200, endRangeMi: 160, avgSpeedMph: 34 }),
    drive(at('2024-07-10', 8), { outsideTempC: 22, distanceMi: 40, startRangeMi: 200, endRangeMi: 160, avgSpeedMph: 61, minutes: 40 }),
    drive(at('2024-07-11', 8), { outsideTempC: 24, distanceMi: 0.4, startRangeMi: 200, endRangeMi: 200, avgSpeedMph: 12 }),
  ];
  drives[2]!.series = { t: [0, 60, 120, 180, 2400], speed: [0, 62, 64, 62, 0] };
  const out = buildStats(input(drives)).lifetime;

  it('buckets by 5 C of outside temperature with sample sizes, sum over sum', () => {
    expect(out.byTemp.map((b) => b.tempC)).toEqual([-5, 20]);
    const cold = out.byTemp[0]!.b;
    expect(cold).toMatchObject({ n: 2, mi: 40, ratedMi: 60 });
    expect(cold.whPerMi).toBe(Math.round(((60 * out.k) / 40) * 10) / 10);
    expect(cold.effPct).toBe(66.7);
    // The summer bucket holds one counted drive: the 0.4 mi one used no range.
    expect(out.byTemp[1]!.b.n).toBe(1);
  });

  it('buckets by 10 mph of average speed', () => {
    expect(out.bySpeed.map((b) => [b.mph, b.b.n])).toEqual([[30, 2], [60, 1]]);
  });

  it('weights the speed histogram by the time between samples and caps long holes', () => {
    const bins = Object.fromEntries(out.speedHist.map((b) => [b.mph, b.seconds]));
    expect(bins[60]).toBe(60 + 60 + 90); // 62, 64, then 62 with a capped 120 s after it
    expect(bins[0]).toBe(30 + 60);
    expect(out.speedHist.reduce((s, b) => s + b.seconds, 0)).toBe(300);
  });

  it('counts every drive in the length histogram and the month rows', () => {
    expect(out.driveLengthHist.map((b) => b.n)).toEqual([1, 0, 0, 0, 1, 2, 0, 0, 0]);
    expect(out.byMonth.map((m) => [m.month, m.drives, m.b.n, m.mi])).toEqual([['2024-01', 2, 2, 40], ['2024-07', 2, 1, 40.4]]);
  });
});

describe('patterns in local time', () => {
  it('uses the household clock on both sides of a DST change, weekday 0 = Monday', () => {
    // 15:00 UTC is 08:00 in Boise in winter (MST) and 09:00 in summer (MDT).
    const winter = drive(Date.UTC(2024, 2, 8, 15), {}); // Friday 8 March 2024
    const summer = drive(Date.UTC(2024, 2, 11, 15), {}); // Monday 11 March 2024, after the change
    const p = buildStats(input([winter, summer])).lifetime.patterns;
    expect(p.driveStarts).toHaveLength(168);
    expect(p.driveStarts[4 * 24 + 8]).toBe(1);
    expect(p.driveStarts[0 * 24 + 9]).toBe(1);
    expect(p.driveStarts.reduce((a, b) => a + b, 0)).toBe(2);
    expect(p.driveMiByWeekday).toEqual([10, 0, 0, 0, 10, 0, 0]);
  });

  it('counts charging starts without top-ups and the off-peak share of AC energy', () => {
    const charges = [
      charge(at('2024-06-03', 23), { energyAddedKwh: 30 }), // Monday night
      charge(at('2024-06-04', 14), { energyAddedKwh: 10 }),
      charge(at('2024-06-04', 15), { energyAddedKwh: 0.3 }), // top-up
      charge(at('2024-06-05', 23), { energyAddedKwh: 50, type: 'dc' }), // DC is not part of the share
    ];
    const out = buildStats(input([], charges)).lifetime;
    expect(out.patterns.chargeStarts.reduce((a, b) => a + b, 0)).toBe(3);
    expect(out.patterns.chargeStarts[0 * 24 + 23]).toBe(1);
    expect(out.patterns.offPeakChargeKwhPct).toBeCloseTo((30 / 40.3) * 100, 1);
    expect(out.totals).toMatchObject({ chargeCount: 4, topUpCount: 1 });
  });

  it('week keys start on Monday', () => {
    expect(weekStart('2024-03-10')).toBe('2024-03-04'); // a Sunday
    expect(weekStart('2024-03-11')).toBe('2024-03-11');
    expect(weekdayOf('2024-03-11')).toBe(0);
    expect(dayNumber('1970-01-02')).toBe(1);
  });
});

describe('charging habits', () => {
  const dc = (day: string, power: number[], battery: number[], o: Partial<StatCharge> = {}): StatCharge =>
    charge(at(day, 12), { type: 'dc', energyAddedKwh: 40, startBattery: battery[0], maxPowerKw: Math.max(...power), series: { t: power.map((_, i) => i * 60), power, battery }, ...o });
  const charges = [
    dc('2024-06-01', [150, 148, 90, 40], [12, 14, 52, 81]),
    dc('2024-06-08', [250, 140, 100, 0], [11, 13, 54, 80]),
    dc('2024-06-15', [120, 130, 80, 30], [13, 14, 51, 82]),
    charge(at('2024-06-02', 22), { startBattery: 41, endBattery: 92, maxPowerKw: 11, cost: 3, energyAddedKwh: 30 }),
    charge(at('2024-06-03', 22), { startBattery: 60, endBattery: 100, maxPowerKw: 7, cost: 2, energyAddedKwh: 20 }),
    charge(at('2024-06-03', 9), { startBattery: 99, endBattery: 100, maxPowerKw: 1, energyAddedKwh: 0.4 }),
  ];
  const out = buildStats(input([], charges)).lifetime;

  it('builds state-of-charge histograms without top-ups', () => {
    expect(out.charging.startSocHist).toHaveLength(20);
    expect(out.charging.startSocHist[2]).toBe(3); // 10-15%
    expect(out.charging.endSocHist[19]).toBe(1); // 95-100%: the full charge, not the top-up
    expect(out.charging.startSocHist.reduce((a, b) => a + b, 0)).toBe(5);
    expect(out.charging).toMatchObject({ chargeDays: 5, daysEndedAbove90: 2, sessionsToFull: 1 });
  });

  it('takes the median and 90th percentile of DC power per 5% of battery', () => {
    const at10 = out.charging.dcCurve.find((p) => p.soc === 10)!;
    expect(at10).toMatchObject({ n: 6, medianKw: 144 });
    expect(at10.p90Kw).toBe(200);
    expect(out.charging.dcCurve.find((p) => p.soc === 80)!.n).toBe(2); // the zero-power sample is not part of the curve
  });

  it('splits AC sessions by peak power and prices each kind', () => {
    expect(out.charging.acPowerHist).toEqual([{ kw: 0, n: 0 }, { kw: 2, n: 0 }, { kw: 4, n: 1 }, { kw: 8, n: 1 }, { kw: 12, n: 0 }, { kw: 16, n: 0 }]);
    expect(out.charging.costPerKwh).toEqual({ all: 0.1, ac: 0.1 });
    expect(out.totals).toMatchObject({ cost: 5, costKnownKwh: 50 });
    expect(out.totals.dc).toMatchObject({ count: 3, kwh: 120 });
  });

  it('names charging places: saved place, then the session name, then its neighbours, then a generic label', () => {
    const places: Place[] = [{ id: 'h', name: 'Home', ...BOISE, radiusM: 100, isHome: true }];
    const list = [
      charge(at('2024-06-02', 22), { ...BOISE, place: 'Garage' }),
      charge(at('2024-06-03', 22), { ...BOISE }),
      charge(at('2024-06-04', 12), { ...SALEM, type: 'dc', place: 'Capitol chargers' }),
      charge(at('2024-06-05', 12), { ...SALEM, type: 'dc' }),
      charge(at('2024-06-06', 12), { ...OLYMPIA, type: 'dc' }),
      charge(at('2024-06-07', 12), { ...OLYMPIA, type: 'dc', energyAddedKwh: 0.5 }),
    ];
    const top = buildStats(input([], list, places)).lifetime.charging.topPlaces;
    expect(top).toEqual([
      { name: 'Capitol chargers', count: 2, kwh: 45, type: 'dc' },
      { name: 'Home', count: 2, kwh: 45, type: 'ac' },
      { name: 'DC fast charging, Washington', count: 1, kwh: 22.5, type: 'dc' },
    ]);
  });
});

describe('regions', () => {
  it('finds states, provinces and Mexican states at well-known points', () => {
    const code = (lat: number, lng: number): string | undefined => regionAt(lat, lng)?.code;
    expect(regionAt(BOISE.lat, BOISE.lng)).toEqual({ code: 'US-ID', name: 'Idaho', country: 'US' });
    expect(code(SALEM.lat, SALEM.lng)).toBe('US-OR');
    expect(code(OLYMPIA.lat, OLYMPIA.lng)).toBe('US-WA');
    expect(code(38.5767, -121.4934)).toBe('US-CA'); // Sacramento
    expect(code(39.7392, -104.9849)).toBe('US-CO'); // Denver
    expect(code(38.8899, -77.0091)).toBe('US-DC'); // US Capitol
    expect(code(21.3073, -157.8573)).toBe('US-HI'); // Honolulu
    expect(code(58.3019, -134.4197)).toBe('US-AK'); // Juneau
    expect(code(48.4284, -123.3656)).toBe('CA-BC'); // Victoria
    expect(code(45.4236, -75.7009)).toBe('CA-ON'); // Ottawa
    expect(code(46.8139, -71.208)).toBe('CA-QC'); // Quebec City
    expect(code(19.4326, -99.1332)).toBe('MX-CMX'); // Mexico City
    expect(code(32.5149, -117.0382)).toBe('MX-BCN'); // Tijuana
  });

  it('tells neighbours apart close to a border', () => {
    expect(regionAt(45.5152, -122.6784)?.code).toBe('US-OR'); // Portland
    expect(regionAt(45.6387, -122.6615)?.code).toBe('US-WA'); // Vancouver, Washington
    expect(regionAt(39.0997, -94.5786)?.code).toBe('US-MO'); // Kansas City, Missouri
    expect(regionAt(39.1155, -94.6268)?.code).toBe('US-KS'); // Kansas City, Kansas
  });

  it('returns nothing at sea or on another continent', () => {
    expect(regionAt(40, -140)).toBeUndefined();
    expect(regionAt(51.5007, -0.1246)).toBeUndefined();
    expect(regionAt(undefined, 3)).toBeUndefined();
  });

  it('lists visited regions from routes, not only where drives ended, and never stores coordinates', () => {
    const through = drive(at('2024-06-01', 8), {
      startLat: BOISE.lat, startLng: BOISE.lng, endLat: OLYMPIA.lat, endLng: OLYMPIA.lng, distanceMi: 500, minutes: 480,
      polyline: encodePolyline([BOISE, SALEM, OLYMPIA]),
    });
    const back = drive(at('2024-06-03', 8), { startLat: OLYMPIA.lat, startLng: OLYMPIA.lng, endLat: BOISE.lat, endLng: BOISE.lng, distanceMi: 500, minutes: 480 });
    const out = buildStats(input([through, back]));
    expect(out.lifetime.visited.regions.map((r) => [r.code, r.drives])).toEqual([['US-ID', 2], ['US-WA', 2], ['US-OR', 1]]);
    expect(out.lifetime.visited.regions[2]).toMatchObject({ name: 'Oregon', country: 'US', firstDay: '2024-06-01', lastDay: '2024-06-01' });
    expect(out.lifetime.visited.countries).toEqual(['US']);
    expect(out.lifetime.milestones!.map((m) => m.key)).toEqual(['region_US-OR', 'region_US-WA']);
    // Hops of hundreds of miles between points are holes in a route, not road: only the points count.
    expect(out.lifetime.totals.uniqueCells).toBe(3);
    // A real route is walked: one kilometre due north crosses about ten 100 m cells.
    const street = drive(at('2024-06-05', 8), { polyline: encodePolyline([BOISE, { lat: BOISE.lat + 0.009, lng: BOISE.lng }]) });
    const cells = buildStats(input([street])).lifetime.totals.uniqueCells!;
    expect(cells).toBeGreaterThanOrEqual(10);
    expect(cells).toBeLessThanOrEqual(12);

    const stored = JSON.stringify(toDocuments(out));
    for (const p of [BOISE, SALEM, OLYMPIA]) {
      expect(stored).not.toContain(String(p.lat));
      expect(stored).not.toContain(String(p.lng));
    }
    expect(stored).not.toMatch(/"(lat|lng|startLat|endLat|polyline)"/);
  });
});

describe('destinations', () => {
  it('clusters drive ends within about 150 m and names them from places, then charging names', () => {
    const near = (p: { lat: number; lng: number }, m: number): { endLat: number; endLng: number } => ({ endLat: p.lat + m / 111_320, endLng: p.lng });
    const drives = [
      ...Array.from({ length: 5 }, (_, i) => drive(at('2024-04-01', 18) + i * DAY, near(BOISE, i * 20))),
      ...Array.from({ length: 3 }, (_, i) => drive(at('2024-04-01', 9) + i * DAY, near(WORK, i * 40))),
      drive(at('2024-04-09', 9), near(WORK, 400)), // across the road: its own cluster
      drive(at('2024-04-10', 12), near(SALEM, 0)),
    ];
    const places: Place[] = [{ id: 'h', name: 'Home', ...BOISE, radiusM: 100, isHome: true }];
    const charges = [charge(at('2024-04-10', 13), { ...SALEM, place: 'Capitol chargers' })];
    const out = buildStats(input(drives, charges, places)).lifetime.destinations;
    expect(out).toEqual([
      { name: 'Home', visits: 5, lastDay: '2024-04-05', region: 'US-ID' },
      { visits: 3, lastDay: '2024-04-03', region: 'US-ID' },
      { visits: 1, lastDay: '2024-04-09', region: 'US-ID' },
      { name: 'Capitol chargers', visits: 1, lastDay: '2024-04-10', region: 'US-OR' },
    ]);
  });

  it('keeps the ten busiest', () => {
    const drives = Array.from({ length: 14 }, (_, i) => drive(at('2024-04-01', 9) + i * DAY, { endLat: 43 + i * 0.01, endLng: -116 }));
    expect(buildStats(input(drives)).lifetime.destinations).toHaveLength(10);
  });

  it('clusters deterministically and folds near neighbours into the bigger cluster on request', () => {
    const pts = [{ lat: 43, lng: -116 }, { lat: 43.001, lng: -116 }, { lat: 43.0031, lng: -116 }, { lat: 43.0032, lng: -116 }];
    expect(clusterPoints(pts, (p) => p, 150).map((c) => c.items.length)).toEqual([2, 2]);
    expect(clusterPoints(pts, (p) => p, 150, 500).map((c) => c.items.length)).toEqual([4]);
  });
});

describe('trips', () => {
  const leg = (startAt: number, from: { lat: number; lng: number }, to: { lat: number; lng: number }, o: Partial<StatDrive> & { minutes?: number } = {}): StatDrive =>
    drive(startAt, { startLat: from.lat, startLng: from.lng, endLat: to.lat, endLng: to.lng, ...o });
  /** Out to work in the morning and home in the evening, every day. */
  const commutes = (first: string, days: number, home = BOISE, work = WORK): StatDrive[] =>
    Array.from({ length: days }, (_, i) => [leg(at(dayPlus(first, i), 8), home, work, { distanceMi: 5 }), leg(at(dayPlus(first, i), 17), work, home, { distanceMi: 5 })]).flat();

  it('finds a road trip among weeks of commuting, with home inferred from where the car sleeps', () => {
    const drives = [
      ...commutes('2024-04-01', 30),
      leg(at('2024-05-01', 7), BOISE, SALEM, { distanceMi: 430, minutes: 420, polyline: encodePolyline([BOISE, SALEM]) }),
      leg(at('2024-05-02', 9), SALEM, OLYMPIA, { distanceMi: 160, minutes: 170 }),
      leg(at('2024-05-04', 7), OLYMPIA, BOISE, { distanceMi: 500, minutes: 480 }),
      ...commutes('2024-05-05', 30),
    ];
    const charges = [
      charge(at('2024-05-01', 11), { ...SALEM, type: 'dc', energyAddedKwh: 50, cost: 18, minutes: 30 }),
      charge(at('2024-05-03', 1), { ...OLYMPIA, energyAddedKwh: 0.4, minutes: 5 }), // a top-up is not a charging stop
      charge(at('2024-05-10', 22), { ...BOISE, energyAddedKwh: 30 }),
    ];
    const out = buildStats(input(drives, charges));
    expect(out.trips.trips).toHaveLength(1);
    const t = out.trips.trips[0]!;
    expect(t).toMatchObject({
      startDay: '2024-05-01', endDay: '2024-05-04', days: 4, distanceMi: 1090, driveCount: 3,
      chargeCount: 1, kwh: 50.4, cost: 18, chargeDurationS: 1800,
      regions: ['US-ID', 'US-OR', 'US-WA'], title: 'Oregon and Washington, 4 days',
    });
    expect(t.farthestMi).toBeGreaterThan(380);
    expect(t.id).toBe(String(Math.floor(at('2024-05-01', 7) / 1000)));
    expect(t.startAt).toBe(at('2024-05-01', 7));
    expect(t.endAt).toBe(at('2024-05-04', 7) + 480 * 60_000);
    expect(t.firstChargeId).toBe(charges[0]!.id);
    expect(t.lastChargeId).toBe(charges[1]!.id);
    expect([t.firstDriveId, t.lastDriveId]).toEqual([drives[60]!.id, drives[62]!.id]);
    expect(out.lifetime.records.longestTripMi).toMatchObject({ value: 1090, id: t.id, label: t.title });
    expect(out.lifetime.visited.farthestFromHomeMi).toBe(t.farthestMi);
  });

  it('a commute is never a trip, nor is a night parked across town', () => {
    const drives = [
      ...commutes('2024-04-01', 20),
      leg(at('2024-04-21', 19), BOISE, WORK, { distanceMi: 5 }),
      leg(at('2024-04-22', 9), WORK, BOISE, { distanceMi: 5 }),
      ...commutes('2024-04-23', 20),
    ];
    expect(buildStats(input(drives)).trips.trips).toEqual([]);
  });

  it('a long day out and back is a day trip', () => {
    const far = { lat: 44.9, lng: -116.1 }; // about 90 miles north
    const drives = [...commutes('2024-04-01', 20), leg(at('2024-04-21', 8), BOISE, far, { distanceMi: 110 }), leg(at('2024-04-21', 16), far, BOISE, { distanceMi: 110 }), ...commutes('2024-04-22', 20)];
    const trips = buildStats(input(drives)).trips.trips;
    expect(trips.map((t) => [t.title, t.days, t.driveCount])).toEqual([['Idaho, day trip', 1, 2]]);
  });

  it('follows the household when it moves: the move is one trip, life at the new home is not', () => {
    const salemWork = { lat: SALEM.lat, lng: SALEM.lng + 0.1 };
    const drives = [
      ...commutes('2024-04-01', 40),
      leg(at('2024-05-11', 7), BOISE, SALEM, { distanceMi: 430, minutes: 420 }),
      ...commutes('2024-05-12', 60, SALEM, salemWork),
    ];
    const flagged: Place[] = [{ id: 'h', name: 'Home', ...BOISE, radiusM: 100, isHome: true }];
    const out = buildStats(input(drives, [], flagged));
    expect(out.trips.trips.map((t) => [t.title, t.startDay, t.driveCount])).toEqual([['Idaho to Oregon, 1 day', '2024-05-11', 1]]);
    const homes = inferHomes(drives.map((d) => prepareDrive(d, TZ)), flagged, TZ);
    expect(homes).toHaveLength(2);
    expect(homes[1]!.from).toBe(drives[80]!.endAt - 1);
  });

  it('uses the flagged home when the nights cannot decide, and reports a trip still under way', () => {
    const flagged: Place[] = [{ id: 'h', name: 'Home', ...BOISE, radiusM: 100, isHome: true }];
    const drives = [
      leg(at('2024-04-01', 8), BOISE, WORK, { distanceMi: 5 }),
      leg(at('2024-04-01', 17), WORK, BOISE, { distanceMi: 5 }),
      leg(at('2024-04-02', 7), BOISE, SALEM, { distanceMi: 430, minutes: 420 }),
      leg(at('2024-04-03', 9), SALEM, OLYMPIA, { distanceMi: 160, minutes: 170 }),
    ];
    const trips = buildStats(input(drives, [], flagged)).trips.trips;
    expect(trips.map((t) => [t.title, t.endDay])).toEqual([['Oregon and Washington, 2 days', '2024-04-03']]);
  });

  it('writes titles from regions and length', () => {
    expect(tripTitle(['US-ID', 'US-OR', 'US-WA'], 4, 'US-ID')).toBe('Oregon and Washington, 4 days');
    expect(tripTitle(['US-ID'], 2, 'US-ID')).toBe('Idaho, 2 days');
    expect(tripTitle(['US-ID', 'US-UT', 'US-CO', 'US-NE', 'US-IA', 'US-IL'], 9, 'US-ID')).toBe('Utah, Colorado and 3 more, 9 days');
    expect(tripTitle(['US-ID', 'US-OR'], 2, 'US-ID', 'US-OR', true)).toBe('Idaho to Oregon, 2 days');
    expect(tripTitle([], 1)).toBe('Day trip');
  });

  it('keeps at most 200, newest first', () => {
    const far = { lat: 44.9, lng: -116.1 };
    const drives = Array.from({ length: 230 }, (_, i) => [
      leg(at(dayPlus('2023-01-01', i), 8), BOISE, far, { distanceMi: 110 }),
      leg(at(dayPlus('2023-01-01', i), 16), far, BOISE, { distanceMi: 110 }),
    ]).flat();
    const trips = buildStats(input(drives)).trips.trips;
    expect(trips).toHaveLength(200);
    expect(trips[0]!.startDay).toBe(dayPlus('2023-01-01', 229));
  });
});

describe('records, streaks and milestones', () => {
  it('ignores rows that could not have happened', () => {
    const drives = [
      drive(at('2024-04-01', 8), { distanceMi: 60, minutes: 60, maxSpeedMph: 78, startRangeMi: 240, endRangeMi: 170, outsideTempC: 12 }),
      // A 0.3 mi shuffle must not hold the speed or temperature records.
      drive(at('2024-04-02', 8), { distanceMi: 0.3, minutes: 2, maxSpeedMph: 160, outsideTempC: -30, startRangeMi: 240, endRangeMi: 239.5 }),
      // 400 miles in ten minutes: a logging error, not the longest drive.
      drive(at('2024-04-03', 8), { distanceMi: 400, minutes: 10, startRangeMi: 240, endRangeMi: 239 }),
      // Left in gear for nine hours going nowhere much.
      drive(at('2024-04-04', 8), { distanceMi: 12, minutes: 540, startRangeMi: 240, endRangeMi: 225 }),
      // A long descent: 25 miles on one rated mile is under the 2 mile floor.
      drive(at('2024-04-05', 8), { distanceMi: 25, minutes: 40, startRangeMi: 240, endRangeMi: 239 }),
      // Short drives are not efficiency records either way.
      drive(at('2024-04-06', 8), { distanceMi: 8, minutes: 20, startRangeMi: 240, endRangeMi: 205 }),
      drive(at('2024-04-07', 8), { distanceMi: 30, minutes: 40, maxSpeedMph: 70, startRangeMi: 240, endRangeMi: 214, endBattery: 9, outsideTempC: 31 }),
    ];
    const r = buildStats(input(drives)).lifetime.records;
    expect(r.longestDriveMi).toMatchObject({ value: 60, id: drives[0]!.id, day: '2024-04-01' });
    expect(r.longestDriveDurationS!.value).toBe(3600);
    expect(r.topSpeedMph!.value).toBe(78);
    expect(r.coldestDriveC!.value).toBe(12);
    expect(r.hottestDriveC!.value).toBe(31);
    expect(r.bestEfficiencyPct).toMatchObject({ value: 115.4, id: drives[6]!.id });
    expect(r.worstEfficiencyPct).toMatchObject({ value: 85.7, id: drives[0]!.id });
    expect(r.lowestBatteryPct).toMatchObject({ value: 9, id: drives[6]!.id });
    expect(r.longestDriveMi!.at).toBe(drives[0]!.startAt);
  });

  it('guards charging records and skips top-ups', () => {
    const charges = [
      charge(at('2024-04-01', 8), { energyAddedKwh: 60, maxPowerKw: 180, minutes: 40, type: 'dc' }),
      charge(at('2024-04-02', 8), { energyAddedKwh: 900, maxPowerKw: 2000, minutes: 30 }),
      charge(at('2024-04-03', 8), { energyAddedKwh: 0.5, minutes: 60 * 24 * 3 }),
      charge(at('2024-04-08', 8), { energyAddedKwh: 30, maxPowerKw: 7, minutes: 300, startBattery: 4 }),
    ];
    const r = buildStats(input([], charges)).lifetime.records;
    expect(r.biggestChargeKwh!.value).toBe(60);
    expect(r.peakChargeKw!.value).toBe(180);
    expect(r.longestChargeS!.value).toBe(300 * 60);
    expect(r.lowestBatteryPct).toMatchObject({ value: 4, id: charges[3]!.id });
  });

  it('finds the busiest day, week and month and the longest run of days driven', () => {
    const days = ['2024-04-01', '2024-04-02', '2024-04-03', '2024-04-05', '2024-04-06', '2024-05-20'];
    const drives = days.flatMap((d, i) => [drive(at(d, 8), { distanceMi: 10 + i }), ...(d === '2024-04-05' ? [drive(at(d, 12)), drive(at(d, 18))] : [])]);
    const out = buildStats(input(drives));
    const r = out.lifetime.records;
    expect(r.mostMilesInDay).toEqual({ value: 33, day: '2024-04-05' });
    expect(r.mostDrivesInDay).toEqual({ value: 3, day: '2024-04-05' });
    expect(r.busiestMonthMi).toEqual({ value: 80, label: '2024-04' });
    expect(r.busiestWeekMi).toEqual({ value: 80, day: '2024-04-01', label: '2024-04-01' });
    expect(r.longestStreakDays).toEqual({ value: 3, day: '2024-04-03', label: '2024-04-01' });
    expect(out.lifetime.totals).toMatchObject({ daysDriven: 6, daysCovered: 50, driveCount: 8 });
  });

  it('marks odometer, energy and session milestones on the day they were passed', () => {
    const drives = [
      drive(at('2024-04-01', 8), { startOdometerMi: 18_500, endOdometerMi: 19_990 }),
      drive(at('2024-04-02', 8), { startOdometerMi: 19_990, endOdometerMi: 20_010 }),
      drive(at('2024-06-01', 8), { startOdometerMi: 29_000, endOdometerMi: 40_200 }), // a hole in the log crosses two marks
    ];
    const charges = Array.from({ length: 101 }, (_, i) => charge(at('2024-01-01', 12) + i * DAY, { type: 'dc', energyAddedKwh: 25 }));
    const out = buildStats(input(drives, charges)).lifetime;
    const m = Object.fromEntries(out.milestones!.map((x) => [x.key, x]));
    expect(m.odo_10000).toBeUndefined(); // already behind the car when its history starts
    expect(m.odo_20000).toEqual({ key: 'odo_20000', label: '20,000 miles', day: '2024-04-02' });
    expect(m.odo_40000!.day).toBe('2024-06-01');
    expect(m.mwh_1).toEqual({ key: 'mwh_1', label: '1 MWh charged', day: dayPlus('2024-01-01', 39) });
    expect(m.mwh_2!.day).toBe(dayPlus('2024-01-01', 79));
    expect(m.dc_100).toEqual({ key: 'dc_100', label: '100th fast charge', day: dayPlus('2024-01-01', 99) });
    expect(out.milestones!.map((x) => x.day)).toEqual([...out.milestones!.map((x) => x.day)].sort());
    expect(out.mileage!.series).toEqual([{ month: '2024-04', odometerMi: 20_010 }, { month: '2024-06', odometerMi: 40_200 }]);
    expect(out.totals).toMatchObject({ odometerMi: 40_200, odometerDeltaMi: 21_700 });
    expect(out.charging.cycles).toBeGreaterThan(0);
  });
});

describe('documents', () => {
  const drives = [
    drive(at('2023-12-31', 23), { distanceMi: 7 }),
    drive(at('2024-01-01', 9), { distanceMi: 11 }),
    drive(at('2024-01-02', 9), { distanceMi: 13 }),
  ];
  const charges = [charge(at('2024-01-01', 20), { cost: 2.5 })];
  const out = buildStats(input(drives, charges));

  it('writes one document per calendar year with a calendar and weeks, and keeps lifetime-only sections off them', () => {
    expect(out.years.map((y) => [y.scope, y.year, y.totals.distanceMi])).toEqual([['year', 2023, 7], ['year', 2024, 24]]);
    const y = out.years[1]!;
    expect(y.calendar).toEqual({ '2024-01-01': { mi: 11, n: 1, kwh: 22.5, cost: 2.5, s: 1200 }, '2024-01-02': { mi: 13, n: 1, s: 1200 } });
    expect(y.byWeek).toEqual([{ week: '2024-01-01', mi: 24, drives: 2, kwh: 22.5, cost: 2.5 }]);
    expect(y.capacity ?? y.projection ?? y.mileage ?? y.milestones).toBeUndefined();
    expect(out.lifetime.calendar ?? out.lifetime.byWeek).toBeUndefined();
    expect(out.lifetime).toMatchObject({ scope: 'lifetime', computedAt: NOW, firstAt: drives[0]!.startAt, lastAt: drives[2]!.endAt });
  });

  it('is deterministic and has no nested arrays or undefined values (Firestore refuses both)', () => {
    const again = buildStats(input([...drives].reverse(), charges));
    expect(JSON.stringify(again)).toBe(JSON.stringify(out));
    const walk = (v: unknown, inArray: boolean): void => {
      if (Array.isArray(v)) {
        expect(inArray).toBe(false);
        for (const x of v) walk(x, true);
      } else if (v && typeof v === 'object' && v.constructor === Object) {
        for (const x of Object.values(v)) {
          expect(x).not.toBeUndefined();
          walk(x, false);
        }
      }
    };
    for (const d of toDocuments(out)) walk(d.data, false);
    expect(toDocuments(out).map((d) => d.id)).toEqual(['lifetime', 'year_2023', 'year_2024', 'trips', 'drain']);
  });

  it('copes with an empty history', () => {
    const empty = buildStats(input([], []));
    expect(empty.lifetime.totals).toMatchObject({ driveCount: 0, distanceMi: 0, chargeCount: 0, daysCovered: 0 });
    expect(empty.lifetime.kSource).toBe('default');
    expect(empty.years).toEqual([]);
    expect(empty.trips.trips).toEqual([]);
    expect(empty.lifetime.capacity).toBeUndefined();
  });
});

describe('helpers', () => {
  it('median and least squares', () => {
    expect(median([5, 1, 3])).toBe(3);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    const fit = linearFit([0, 1, 2, 3], [1, 3, 5, 7])!;
    expect(fit.slope).toBeCloseTo(2);
    expect(fit.intercept).toBeCloseTo(1);
    expect(linearFit([1, 1, 1], [1, 2, 3])).toBeUndefined();
  });

  it('local time to epoch ms across DST', () => {
    expect(localTimeToMs('2024-01-15', 3, TZ)).toBe(Date.UTC(2024, 0, 15, 10));
    expect(localTimeToMs('2024-07-15', 3, TZ)).toBe(Date.UTC(2024, 6, 15, 9));
  });
});

describe('sessions known only from a bill', () => {
  /** What the billing history gives: time, energy, cost, place and position, and nothing about the battery. */
  const billed = (startAt: number, o: Partial<StatCharge> & { minutes?: number } = {}): StatCharge =>
    charge(startAt, {
      type: 'dc', energyAddedKwh: 40, cost: 16, minutes: 25, place: 'Testville Supercharger',
      startBattery: undefined, endBattery: undefined, startRangeMi: undefined, endRangeMi: undefined, ...o,
    });

  it('count in energy, cost, places and regions, and in nothing that needs a battery reading', () => {
    const logged = [1, 2, 3, 4, 5, 6].map((i) => charge(at(`2024-06-0${i}`, 22), { ...BOISE, energyAddedKwh: 22.5, cost: 2 }));
    const out = buildStats(input(
      [drive(at('2024-06-03', 8), { startLat: BOISE.lat, startLng: BOISE.lng, endLat: BOISE.lat, endLng: BOISE.lng })],
      [billed(at('2024-01-10', 12), { ...SALEM }), billed(at('2024-06-04', 12), { ...OLYMPIA }), ...logged],
    ));
    const life = out.lifetime;
    expect(life.totals).toMatchObject({ chargeCount: 8, energyAddedKwh: 215, cost: 44, dc: { count: 2, kwh: 80, cost: 32 } });
    expect(life.k).toBe(250); // 22.5 kWh over 90 rated miles, from the logged sessions alone
    expect(life.kSource).toBe('charges');
    expect(life.charging.startSocHist.reduce((a, b) => a + b, 0)).toBe(6);
    expect(life.charging.endSocHist.reduce((a, b) => a + b, 0)).toBe(6);
    expect(life.charging.chargeDays).toBe(6);
    expect(life.charging.dcCurve).toEqual([]);
    expect(life.records.peakChargeKw).toBeUndefined();
    expect(life.records.lowestBatteryPct?.value).toBe(50);
    expect(life.charging.topPlaces.find((p) => p.name === 'Testville Supercharger')).toMatchObject({ count: 2, kwh: 80, cost: 32, type: 'dc' });
    expect(life.capacity?.series.every((p) => Number.isFinite(p.kwh))).not.toBe(false);

    // Regions: a charge proves the visit, with no drive to count.
    const byCode = new Map(life.visited.regions.map((r) => [r.code, r]));
    expect(byCode.get('US-OR')).toMatchObject({ drives: 0, firstDay: '2024-01-10', lastDay: '2024-01-10' });
    expect(byCode.get('US-WA')).toMatchObject({ drives: 0 });
    expect(byCode.get('US-ID')).toMatchObject({ drives: 1, firstDay: '2024-06-01', lastDay: '2024-06-06' });

    // Days driven is measured against the drive log, not against bills from months before it.
    expect(life.totals).toMatchObject({ daysDriven: 1, daysCovered: 1 });
    expect(out.years.map((y) => y.year)).toEqual([2024]);
  });

  it('a year with bills and no drives still gets its document', () => {
    const out = buildStats(input([drive(at('2024-06-03', 8))], [billed(at('2023-12-20', 12), { ...SALEM })]));
    const y = out.years.find((x) => x.year === 2023)!;
    expect(y.totals).toMatchObject({ driveCount: 0, distanceMi: 0, chargeCount: 1, energyAddedKwh: 40, cost: 16, daysDriven: 0 });
    expect(y.totals.netWhPerMi).toBeUndefined();
  });

  it('inside a drive they make it unmeasurable, unless the logger saw the same stop', () => {
    const long = (day: string): StatDrive => drive(at(day, 8), { minutes: 240, distanceMi: 200, startRangeMi: 240, endRangeMi: 100 });
    const alone = buildStats(input([long('2024-05-01')], [billed(at('2024-05-01', 10))])).lifetime;
    expect(alone.totals.netWhPerMi).toBeUndefined();
    expect(alone.records.bestEfficiencyPct).toBeUndefined();

    const stop = charge(at('2024-05-01', 10), { minutes: 20, type: 'dc', startRangeMi: 60, endRangeMi: 180, energyAddedKwh: 30 });
    const both = buildStats(input([long('2024-05-01')], [stop, billed(at('2024-05-01', 10, 3), { minutes: 15 })])).lifetime;
    // 140 used by the readings plus the 120 the stop put back.
    expect(both.totals.ratedMiUsed).toBe(260);
    expect(both.totals.netWhPerMi).toBeGreaterThan(0);
  });

  it('no parked loss is measured across one', () => {
    const spot = { startLat: BOISE.lat, startLng: BOISE.lng, endLat: BOISE.lat, endLng: BOISE.lng };
    const drives = [
      drive(at('2024-05-01', 8), { ...spot, startOdometerMi: 100, endOdometerMi: 110, endRangeMi: 200 }),
      drive(at('2024-05-02', 8), { ...spot, startOdometerMi: 110, endOdometerMi: 120, startRangeMi: 196, endRangeMi: 180 }),
    ];
    expect(buildStats(input(drives)).drain.gaps).toHaveLength(1);
    expect(buildStats(input(drives, [billed(at('2024-05-01', 20), { ...BOISE })])).drain.gaps).toHaveLength(0);
  });
});
