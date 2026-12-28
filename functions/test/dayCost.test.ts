/**
 * A whole synthetic day, to keep the cost model honest: about 1.5 hours of
 * driving in four trips and one four-hour AC charge, asleep otherwise.
 */
import { describe, expect, it } from 'vitest';
import { TESLA_MONTHLY_CREDIT_USD, TESLA_PRICE_USD } from '../src/config';
import { chargesOf, drivesOf, driving, parked, run, type CarFrame } from './fakeCar';

const online = (car = parked()): CarFrame => ({ conn: 'online', car });

interface Trip {
  start: number;
  minutes: number;
  from: number;
}
const TRIPS: Trip[] = [
  { start: 7 * 60 + 30, minutes: 25, from: 0 },
  { start: 12 * 60, minutes: 20, from: 12.5 },
  { start: 13 * 60, minutes: 20, from: 22.5 },
  { start: 17 * 60 + 30, minutes: 25, from: 32.5 },
];
const CHARGE_START = 22 * 60;
const CHARGE_END = 26 * 60; // 02:00 the next day
const MINUTES = 28 * 60;

function day(sentry: boolean, cached?: 'unsupported') {
  const at = (mi: number) => ({ odometerMi: 1000 + mi, lng: 20 + mi / 68 });
  const frameAt = (m: number): CarFrame => {
    for (const t of TRIPS) {
      const end = t.start + t.minutes;
      const after = t.from + t.minutes * 0.5;
      if (m < t.start - 1) {
        return sentry ? online(parked({ ...at(t.from), sentryMode: true })) : { conn: 'asleep' };
      }
      if (m === t.start - 1) return online(parked({ ...at(t.from), userPresent: true, locked: false, sentryMode: sentry }));
      if (m < end) return online(driving(t.from + (m - t.start) * 0.5));
      // stays awake for 15 minutes after parking, then sleeps (unless Sentry keeps it up)
      if (m < end + 15) return online(parked({ ...at(after), sentryMode: sentry }));
    }
    const home = at(45);
    if (m >= CHARGE_START && m < CHARGE_END) {
      const k = m - CHARGE_START;
      return online(
        parked({
          ...home,
          chargingState: 'Charging',
          chargerPowerKw: 11,
          energyAddedKwh: Math.round(k * 0.183 * 100) / 100,
          batteryLevel: 40 + Math.floor(k / 6),
          ratedRangeMi: 120 + k * 0.5,
        }),
      );
    }
    const done = m >= CHARGE_END;
    const rest = parked({
      ...home,
      sentryMode: sentry,
      chargingState: done ? 'Complete' : 'Disconnected',
      energyAddedKwh: done ? 43.9 : 0,
      batteryLevel: done ? 80 : 40,
      ratedRangeMi: done ? 240 : 120,
    });
    if (done && m < CHARGE_END + 15) return online(rest);
    return sentry ? online(rest) : { conn: 'asleep', car: rest };
  };
  return (m: number): CarFrame => (cached ? { ...frameAt(m), cached } : frameAt(m));
}

const perDay = (paid: number): number => (paid * 24 * 60) / MINUTES;
const monthly = (paid: number): number => perDay(paid) * 30 * TESLA_PRICE_USD.data;

describe('a day in the life', () => {
  it('records four drives and one charge, and fits inside the monthly credit', async () => {
    const log = await run(day(false), MINUTES);
    expect(drivesOf(log)).toHaveLength(4);
    expect(drivesOf(log).reduce((s, d) => s + (d.endOdo! - d.startOdo!), 0)).toBeCloseTo(45, 1);
    expect(chargesOf(log)).toHaveLength(1);
    expect(chargesOf(log)[0]!.energyAdded).toBe(43.9);
    // about 90 driving samples plus charge and transition overhead
    expect(perDay(log.paid)).toBeGreaterThan(85);
    expect(monthly(log.paid)).toBeLessThan(TESLA_MONTHLY_CREDIT_USD);
  });

  it('with Sentry Mode keeping the car awake all day it still fits', async () => {
    const log = await run(day(true), MINUTES);
    expect(drivesOf(log)).toHaveLength(4);
    expect(chargesOf(log)).toHaveLength(1);
    expect(monthly(log.paid)).toBeLessThan(TESLA_MONTHLY_CREDIT_USD);
  });

  it('without the cached endpoint a normally sleeping car still fits', async () => {
    const log = await run(day(false, 'unsupported'), MINUTES);
    expect(drivesOf(log)).toHaveLength(4);
    expect(chargesOf(log)).toHaveLength(1);
    expect(monthly(log.paid)).toBeLessThan(TESLA_MONTHLY_CREDIT_USD);
  });

  it('worst case (no cached endpoint and Sentry always on) is over the credit unthrottled, and fits once the guard stretches parked polling', async () => {
    const free = await run(day(true, 'unsupported'), MINUTES);
    expect(drivesOf(free)).toHaveLength(4);
    expect(monthly(free.paid)).toBeGreaterThan(TESLA_MONTHLY_CREDIT_USD);
    const guarded = await run(day(true, 'unsupported'), MINUTES, { throttle: 1 });
    expect(drivesOf(guarded)).toHaveLength(4);
    expect(chargesOf(guarded)).toHaveLength(1);
    expect(monthly(guarded.paid)).toBeLessThan(TESLA_MONTHLY_CREDIT_USD);
  });

  it('prints the numbers used in the cost table', async () => {
    const rows: string[] = [];
    const cases: Array<[string, boolean, 'unsupported' | undefined]> = [
      ['sleeps normally', false, undefined],
      ['sentry always on', true, undefined],
      ['sleeps, no cached endpoint', false, 'unsupported'],
      ['sentry on, no cached endpoint', true, 'unsupported'],
    ];
    for (const [label, sentry, cached] of cases) {
      const log = await run(day(sentry, cached), MINUTES);
      const moving = drivesOf(log).filter((d) => !d.partial).length;
      rows.push(
        `${label}: ${perDay(log.paid).toFixed(0)} paid/day, $${monthly(log.paid).toFixed(2)}/month, ` +
          `${Math.round(perDay(log.writes))} state writes/day, ${Math.round(perDay(log.probes))} probes/day, ` +
          `${drivesOf(log).length} drives (${moving} with full route), ${chargesOf(log).length} charges`,
      );
    }
    process.stderr.write(`\n[day cost] ${rows.join('\n[day cost] ')}\n`);
    expect(rows).toHaveLength(4);
  });
});
