/**
 * A scripted fake car for the state machine tests. Entirely synthetic: the
 * coordinates are a made-up grid near (10, 20), the VIN is a placeholder.
 */
import type { DataResult } from '../src/tesla/client';
import { newPollState, tickVehicle, type ThrottleLevel, type TickResult } from '../src/poller/machine';
import type { Connectivity, Effect, PollState, Sample } from '../src/types';

export const FAKE_VIN = 'TESTVIN0000000001';
export const T0 = Date.UTC(2025, 5, 10, 15, 0, 0); // a Tuesday, 15:00 UTC
export const MIN = 60_000;

export interface CarFrame {
  conn: Connectivity;
  /** Full state of the car at this minute (what a paid sample would return). */
  car?: Partial<Sample>;
  /** Override the paid result (408, 429, ...). */
  paid?: DataResult;
  /** What the free cached endpoint answers; default: mirrors the car, fresh. */
  cached?: DataResult | 'stale' | 'unsupported';
  force?: boolean;
}

export const parked = (over: Partial<Sample> = {}): Partial<Sample> => ({
  batteryLevel: 70,
  usableBatteryLevel: 70,
  ratedRangeMi: 210,
  chargingState: 'Disconnected',
  chargerPowerKw: 0,
  energyAddedKwh: 0,
  chargeLimitSoc: 80,
  locked: true,
  sentryMode: false,
  doorsOpen: false,
  windowsOpen: false,
  trunkOpen: false,
  userPresent: false,
  odometerMi: 1000,
  lat: 10,
  lng: 20,
  heading: 0,
  speedMph: 0,
  shiftState: null,
  insideTempC: 20,
  outsideTempC: 15,
  name: 'Testcar',
  ...over,
});

/** Driving east along the grid: `mi` miles from the origin. */
export const driving = (mi: number, over: Partial<Sample> = {}): Partial<Sample> =>
  parked({
    shiftState: 'D',
    speedMph: 30,
    powerKw: 12,
    locked: true,
    userPresent: true,
    odometerMi: 1000 + mi,
    lng: 20 + mi / 68, // roughly 68 miles per degree of longitude at this latitude
    batteryLevel: 70 - Math.floor(mi / 3),
    ratedRangeMi: 210 - mi,
    ...over,
  });

const PARTIAL_KEYS: (keyof Sample)[] = [
  'batteryLevel', 'usableBatteryLevel', 'ratedRangeMi', 'chargingState', 'chargerPowerKw', 'energyAddedKwh',
  'chargeLimitSoc', 'locked', 'sentryMode', 'doorsOpen', 'windowsOpen', 'trunkOpen', 'userPresent',
  'insideTempC', 'outsideTempC', 'fastChargerPresent', 'fastChargerType', 'minutesToFull', 'tpmsBar',
  'softwareVersion', 'softwareUpdate', 'name',
];

export function asCached(car: Partial<Sample>, now: number, dataT = now): Sample {
  const out: Sample = { t: now, partial: true, dataT };
  for (const k of PARTIAL_KEYS) {
    if (car[k] !== undefined) (out as unknown as Record<string, unknown>)[k] = car[k];
  }
  return out;
}

export interface RunLog {
  state: PollState;
  effects: Effect[];
  paid: number;
  probes: number;
  paidAt: number[]; // minute indices of paid requests
  results: TickResult[];
  writes: number; // ticks whose state changed
}

export async function run(
  frames: (minute: number) => CarFrame,
  minutes: number,
  opts: { start?: PollState; throttle?: ThrottleLevel; from?: number; history?: { tz: string } } = {},
): Promise<RunLog> {
  let state = opts.start ?? newPollState(FAKE_VIN, T0);
  const log: RunLog = { state, effects: [], paid: 0, probes: 0, paidAt: [], results: [], writes: 0 };
  const from = opts.from ?? 0;
  for (let m = from; m < from + minutes; m++) {
    const now = T0 + m * MIN;
    const f = frames(m);
    const r = await tickVehicle(
      state,
      {
        probe: async () => {
          log.probes++;
          if (f.cached === 'unsupported') return { kind: 'unsupported', status: 412 };
          if (f.cached === 'stale') return { kind: 'ok', sample: asCached(f.car ?? parked(), now, now - 6 * 3600_000) };
          if (f.cached) return f.cached;
          if (!f.car) return { kind: 'error', status: 500, message: 'no data' };
          return { kind: 'ok', sample: asCached(f.car, now) };
        },
        sample: async () => {
          log.paid++;
          log.paidAt.push(m);
          if (f.paid) return f.paid;
          if (f.conn !== 'online' || !f.car) return { kind: 'unavailable' };
          return { kind: 'ok', sample: { t: now, ...f.car } as Sample };
        },
      },
      { now, conn: f.conn, throttle: opts.throttle ?? 0, force: f.force, history: opts.history },
    );
    if (r.changed) log.writes++;
    log.effects.push(...r.effects);
    log.results.push(r);
    state = { ...r.state, rev: state.rev + (r.changed ? 1 : 0) };
  }
  log.state = state;
  return log;
}

export const drivesOf = (log: RunLog) => log.effects.filter((e) => e.kind === 'drive').map((e) => (e as Extract<Effect, { kind: 'drive' }>).draft);
export const chargesOf = (log: RunLog) => log.effects.filter((e) => e.kind === 'charge').map((e) => (e as Extract<Effect, { kind: 'charge' }>).draft);
