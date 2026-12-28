/** Live history: daily state intervals, bounded samples, and how often the day document is written. */
import { describe, expect, it } from 'vitest';
import { HISTORY, advanceHistory, dailyDoc, dayState, flushDue, minuteOfDay } from '../src/poller/history';
import { newPollState } from '../src/poller/machine';
import { softwareDocId } from '../src/poller/store';
import type { DailyDoc, PollState, Sample } from '../src/types';
import { FAKE_VIN, MIN, T0, driving, parked, run, type CarFrame } from './fakeCar';

const TZ = 'America/Boise';
// T0 is 15:00 UTC on 10 June 2025: 09:00 in Boise, minute 540 of the day.
const M0 = 540;
const history = { tz: TZ };

const state = (over: Partial<PollState> = {}): PollState => ({ ...newPollState(FAKE_VIN, T0), conn: 'asleep', activity: 'asleep', ...over });
const full = (over: Partial<Sample> = {}): Sample => ({ t: T0, ...parked(), ...over }) as Sample;

describe('state intervals', () => {
  it('keeps the current interval open and closes it when the state changes', () => {
    const s = state();
    expect(advanceHistory(s, { now: T0, tz: TZ, paid: false })).toEqual({ transition: true });
    expect(s.hist).toMatchObject({ day: '2025-06-10', cur: 'asleep', curFrom: M0, states: [] });

    // Quiet ticks leave the buffer byte for byte the same: nothing to save.
    const before = JSON.stringify(s.hist);
    for (let m = 1; m < 90; m++) expect(advanceHistory(s, { now: T0 + m * MIN, tz: TZ, paid: false }).transition).toBe(false);
    expect(JSON.stringify(s.hist)).toBe(before);

    s.conn = 'online';
    s.activity = 'parked';
    expect(advanceHistory(s, { now: T0 + 90 * MIN, tz: TZ, paid: false }).transition).toBe(true);
    expect(s.hist!.states).toEqual([{ s: 'asleep', from: M0, to: M0 + 90 }]);
    expect(s.hist).toMatchObject({ cur: 'online', curFrom: M0 + 90 });
  });

  it('activity wins over connectivity, and an unknown state leaves a hole', () => {
    expect(dayState(state({ conn: 'online', activity: 'driving' }))).toBe('driving');
    expect(dayState(state({ conn: 'online', activity: 'charging' }))).toBe('charging');
    expect(dayState(state({ conn: 'online', activity: 'parked' }))).toBe('online');
    expect(dayState(state({ conn: 'offline', activity: 'parked' }))).toBe('offline');
    expect(dayState(state({ conn: 'unknown', activity: 'unknown' }))).toBeUndefined();

    const s = state();
    advanceHistory(s, { now: T0, tz: TZ, paid: false });
    s.conn = 'unknown';
    s.activity = 'unknown';
    advanceHistory(s, { now: T0 + 10 * MIN, tz: TZ, paid: false });
    s.conn = 'online';
    s.activity = 'parked';
    advanceHistory(s, { now: T0 + 30 * MIN, tz: TZ, paid: false });
    expect(dailyDoc(s.hist!, M0 + 40).states).toEqual([{ s: 'asleep', from: M0, to: M0 + 10 }, { s: 'online', from: M0 + 30, to: M0 + 40 }]);
  });

  it('builds the day document with the open interval closed at the time of writing, and minute totals', () => {
    const s = state();
    advanceHistory(s, { now: T0, tz: TZ, paid: false });
    s.conn = 'online';
    s.activity = 'driving';
    advanceHistory(s, { now: T0 + 60 * MIN, tz: TZ, paid: true, seen: full({ t: T0 + 60 * MIN }) });
    s.activity = 'charging';
    advanceHistory(s, { now: T0 + 85 * MIN, tz: TZ, paid: true });
    const doc = dailyDoc(s.hist!, minuteOfDay(T0 + 100 * MIN, TZ));
    expect(doc).toMatchObject({
      day: '2025-06-10',
      states: [{ s: 'asleep', from: 540, to: 600 }, { s: 'driving', from: 600, to: 625 }, { s: 'charging', from: 625, to: 640 }],
      asleepMin: 60, drivingMin: 25, chargingMin: 15, onlineMin: 0, offlineMin: 0,
      paidRequests: 2, wakes: 0,
    });
    // Writing the document does not disturb the buffer.
    expect(s.hist!.states).toHaveLength(2);
  });

  it('finishes the day at midnight and carries the state into the next one', () => {
    const s = state();
    advanceHistory(s, { now: T0, tz: TZ, paid: true, woke: true });
    const midnight = T0 + (1440 - M0) * MIN;
    expect(advanceHistory(s, { now: midnight - MIN, tz: TZ, paid: false }).closed).toBeUndefined();
    const r = advanceHistory(s, { now: midnight, tz: TZ, paid: false });
    expect(r.closed).toMatchObject({ day: '2025-06-10', states: [{ s: 'asleep', from: M0, to: 1440 }], asleepMin: 1440 - M0, paidRequests: 1, wakes: 1 });
    expect(r.transition).toBe(false);
    expect(s.hist).toMatchObject({ day: '2025-06-11', cur: 'asleep', curFrom: 0, states: [], samples: [], paid: 0, wakes: 0 });
    expect(dailyDoc(s.hist!, 30)).toMatchObject({ day: '2025-06-11', states: [{ s: 'asleep', from: 0, to: 30 }], asleepMin: 30 });
  });

  it('a car flapping in and out of coverage cannot grow the document without bound', () => {
    const s = state({ conn: 'online', activity: 'parked' });
    for (let m = 0; m < 800; m++) {
      s.conn = m % 2 === 0 ? 'online' : 'offline';
      advanceHistory(s, { now: T0 + m * MIN, tz: TZ, paid: false });
    }
    const doc = dailyDoc(s.hist!, M0 + 800);
    expect(doc.states.length).toBeLessThanOrEqual(HISTORY.maxStates + 1);
    expect(doc.onlineMin + doc.offlineMin).toBe(800);
    expect(doc.states[0]!.from).toBe(M0);
    expect(doc.states[doc.states.length - 1]!.to).toBe(M0 + 800);
  });
});

describe('samples', () => {
  it('records at most one sample every few minutes from paid samples', () => {
    const s = state({ conn: 'online', activity: 'driving' });
    for (let m = 0; m < 60; m++) {
      advanceHistory(s, { now: T0 + m * MIN, tz: TZ, paid: true, seen: full({ t: T0 + m * MIN, batteryLevel: 70 - Math.floor(m / 10), ratedRangeMi: 210.04 - m }) });
    }
    expect(s.hist!.samples.map((x) => x.m - M0)).toEqual([0, 8, 16, 24, 32, 40, 48, 56]);
    expect(s.hist!.samples[1]).toEqual({ m: M0 + 8, soc: 70, rangeMi: 202, usableSoc: 70, inC: 20, outC: 15, sentry: false });
    expect(s.hist!.paid).toBe(60);
  });

  it('carries tyre pressures and climate when the car reports them', () => {
    const s = state({ conn: 'online', activity: 'parked' });
    advanceHistory(s, { now: T0, tz: TZ, paid: true, seen: full({ tpmsBar: { fl: 2.904, fr: 2.9, rl: 2.85, rr: 2.875 }, isClimateOn: true, sentryMode: true }) });
    expect(s.hist!.samples[0]).toMatchObject({ tpms: [2.9, 2.9, 2.85, 2.88], climate: true, sentry: true });
  });

  it('takes a free probe only when the level moved or half an hour passed', () => {
    const s = state({ conn: 'online', activity: 'parked' });
    const probe = (m: number, soc: number): void => {
      advanceHistory(s, { now: T0 + m * MIN, tz: TZ, paid: false, seen: { ...full({ t: T0 + m * MIN, batteryLevel: soc }), partial: true } });
    };
    for (let m = 0; m < 120; m++) probe(m, m >= 50 ? 69 : 70);
    expect(s.hist!.samples.map((x) => [x.m - M0, x.soc])).toEqual([[0, 70], [30, 70], [50, 69], [80, 69], [110, 69]]);
  });

  it('never holds more than the cap', () => {
    const s = state({ conn: 'online', activity: 'parked' });
    advanceHistory(s, { now: T0 - M0 * MIN, tz: TZ, paid: false });
    for (let m = 0; m < 1440; m++) advanceHistory(s, { now: T0 - M0 * MIN + m * MIN, tz: TZ, paid: true, seen: full() });
    expect(s.hist!.samples.length).toBe(180);
    expect(dailyDoc(s.hist!, 1440).samples.length).toBeLessThanOrEqual(HISTORY.maxSamples);
  });
});

describe('software versions', () => {
  it('reports a version the first time it is seen and when it changes', () => {
    const s = state({ conn: 'online', activity: 'parked' });
    const r1 = advanceHistory(s, { now: T0, tz: TZ, paid: true, seen: full({ softwareVersion: '2025.20.3' }) });
    expect(r1.software).toEqual({ version: '2025.20.3', changed: true, seenAt: T0, previous: undefined });
    expect(advanceHistory(s, { now: T0 + 10 * MIN, tz: TZ, paid: true, seen: full({ softwareVersion: '2025.20.3' }) }).software).toBeUndefined();
    const r3 = advanceHistory(s, { now: T0 + 20 * MIN, tz: TZ, paid: true, seen: full({ softwareVersion: '2025.26.1' }) });
    expect(r3.software).toEqual({ version: '2025.26.1', changed: true, seenAt: T0 + 20 * MIN, previous: '2025.20.3' });
  });

  it('refreshes lastSeenAt once a day, at midnight, and ignores what a free probe says', () => {
    const s = state({ conn: 'online', activity: 'parked' });
    advanceHistory(s, { now: T0, tz: TZ, paid: true, seen: full({ softwareVersion: '2025.20.3' }) });
    advanceHistory(s, { now: T0 + 9 * MIN, tz: TZ, paid: false, seen: { ...full({ softwareVersion: '2025.99' }), partial: true } });
    expect(s.hist!.sw).toBe('2025.20.3');
    const r = advanceHistory(s, { now: T0 + 16 * 60 * MIN, tz: TZ, paid: false });
    expect(r.software).toEqual({ version: '2025.20.3', changed: false, seenAt: T0 });
  });

  it('makes a safe document id', () => {
    expect(softwareDocId('2025.44.25.1')).toBe('2025.44.25.1');
    expect(softwareDocId('2025.2 abc/def')).toBe('2025.2_abc_def');
  });
});

describe('flush cadence', () => {
  it('writes on a transition, every 20 minutes awake and hourly asleep', () => {
    const awake = state({ conn: 'online', activity: 'parked' });
    advanceHistory(awake, { now: T0, tz: TZ, paid: false });
    expect(flushDue(undefined, undefined, T0, false)).toBe(false);
    expect(flushDue(awake.hist, undefined, T0, false)).toBe(true); // nothing written by this instance yet
    expect(flushDue(awake.hist, T0, T0 + 19 * MIN, false)).toBe(false);
    expect(flushDue(awake.hist, T0, T0 + 20 * MIN, false)).toBe(true);
    expect(flushDue(awake.hist, T0, T0 + MIN, true)).toBe(true);

    const asleep = state();
    advanceHistory(asleep, { now: T0, tz: TZ, paid: false });
    expect(flushDue(asleep.hist, T0, T0 + 59 * MIN, false)).toBe(false);
    expect(flushDue(asleep.hist, T0, T0 + 60 * MIN, false)).toBe(true);
  });

  /** Replays the poller's write decisions over a scripted day and counts them. */
  async function day(frames: (m: number) => CarFrame, minutes: number): Promise<{ pollWrites: number; dayWrites: number; last: DailyDoc; closed: DailyDoc[] }> {
    const log = await run(frames, minutes, { history });
    let flushedAt: number | undefined;
    let dayWrites = 0;
    const closed: DailyDoc[] = [];
    let last: DailyDoc | undefined;
    log.results.forEach((r, m) => {
      const now = T0 + m * MIN;
      if (r.history?.closed) {
        closed.push(r.history.closed);
        dayWrites++;
      }
      if (flushDue(r.state.hist, flushedAt, now, r.history?.transition === true || r.history?.closed !== undefined)) {
        last = dailyDoc(r.state.hist!, minuteOfDay(now, TZ));
        dayWrites++;
        flushedAt = now;
      }
    });
    return { pollWrites: log.writes, dayWrites, last: last!, closed };
  }

  it('an asleep car costs one poll-state write at midnight and one day write an hour', async () => {
    const out = await day(() => ({ conn: 'asleep', car: parked() }), 24 * 60);
    // First tick (unknown -> asleep) and the day rolling over. Nothing else touches the poll state.
    expect(out.pollWrites).toBe(2);
    // One an hour, plus the first tick and the finished day at midnight.
    expect(out.dayWrites).toBeGreaterThanOrEqual(24);
    expect(out.dayWrites).toBeLessThanOrEqual(26);
    expect(out.closed).toHaveLength(1);
    expect(out.closed[0]).toMatchObject({ day: '2025-06-10', asleepMin: 1440 - M0, paidRequests: 0, wakes: 0, samples: [] });
    expect(out.last.day).toBe('2025-06-11');
  });

  it('records a drive and a charge as intervals, with the polling footprint of the day', async () => {
    const out = await day((m) => {
      if (m < 30) return { conn: 'asleep', car: parked() };
      if (m < 60) return { conn: 'online', car: driving(m - 30) };
      if (m < 120) return { conn: 'online', car: parked({ odometerMi: 1030, lng: 20 + 30 / 68, batteryLevel: 60, ratedRangeMi: 180 }) };
      if (m < 240) return { conn: 'online', car: parked({ odometerMi: 1030, lng: 20 + 30 / 68, batteryLevel: 60 + Math.floor((m - 120) / 6), ratedRangeMi: 180 + (m - 120) / 2, chargingState: 'Charging', chargerPowerKw: 11, energyAddedKwh: (m - 120) / 5.5 }) };
      return { conn: 'online', car: parked({ odometerMi: 1030, lng: 20 + 30 / 68, batteryLevel: 80, ratedRangeMi: 240, chargingState: 'Complete', energyAddedKwh: 22 }) };
    }, 300);
    const doc = out.last;
    expect(doc.states.map((s) => s.s)).toEqual(['asleep', 'driving', 'online', 'charging', 'online']);
    expect(doc.states[0]).toEqual({ s: 'asleep', from: M0, to: M0 + 30 });
    expect(doc.drivingMin).toBeGreaterThanOrEqual(28);
    expect(doc.drivingMin).toBeLessThanOrEqual(34);
    expect(doc.chargingMin).toBeGreaterThanOrEqual(115);
    expect(doc.chargingMin).toBeLessThanOrEqual(122);
    expect(doc.asleepMin + doc.drivingMin + doc.chargingMin + doc.onlineMin).toBe(doc.states[doc.states.length - 1]!.to - M0);
    expect(doc.paidRequests).toBeGreaterThan(25);
    expect(doc.samples.length).toBeGreaterThan(8);
    expect(doc.samples.length).toBeLessThan(45);
    expect(doc.samples.every((s, i, a) => i === 0 || s.m > a[i - 1]!.m)).toBe(true);
    // Far fewer day writes than ticks: transitions plus the 20-minute rewrite.
    expect(out.dayWrites).toBeLessThanOrEqual(20);
  });

  it('is off unless asked for, so the poll state stays as small as before', async () => {
    const log = await run(() => ({ conn: 'asleep', car: parked() }), 180);
    expect(log.state.hist).toBeUndefined();
    expect(log.results.every((r) => r.history === undefined)).toBe(true);
    expect(log.writes).toBe(1);
  });
});
