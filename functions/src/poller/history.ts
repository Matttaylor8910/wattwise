/**
 * Live history (docs/STATS.md): what the car was doing through each day, a
 * bounded set of samples, and this app's own polling footprint.
 *
 * Built for low write volume. The buffer lives in the poll state and only
 * changes when something happens (a state transition, a recorded sample, a
 * paid request, midnight), never on a quiet tick: the current interval is
 * kept open-ended and only gets its end when the day document is written.
 * When to write that document is decided by `flushDue`.
 */
import type { DailyDoc, DaySample, DayState, HistAcc, PollState, Sample } from '../types';
import { localParts } from '../util/time';
import { round } from '../util/units';

export const HISTORY = {
  /** Recorded samples are at least this far apart: at most 180 a day. */
  sampleGapMin: 8,
  /** A free probe that says nothing new is still worth a sample this often. */
  probeSampleGapMin: 30,
  /** Day document rewrite interval while the car is awake, charging or driving. */
  flushAwakeMin: 20,
  /** And while it is asleep or out of coverage, when the only news is that the interval got longer. */
  flushIdleMin: 60,
  maxSamples: 200,
  maxStates: 160,
} as const;

export interface HistoryInput {
  now: number;
  tz: string;
  /** A paid request was made this tick (whatever it returned). */
  paid: boolean;
  /** A wake was sent just before this tick. */
  woke?: boolean;
  /** The observation ingested this tick, if any (paid sample or fresh free probe). */
  seen?: Sample;
}

export interface SoftwareSeen {
  version: string;
  /** The version changed (or was seen for the first time); otherwise this only refreshes `lastSeenAt`. */
  changed: boolean;
  seenAt: number;
  previous?: string;
}

export interface HistoryResult {
  /** The finished document of a day that just ended. */
  closed?: DailyDoc;
  /** The state changed this tick: the day document should be written now. */
  transition: boolean;
  software?: SoftwareSeen;
}

/** What the day chart shows: activity when there is one, otherwise connectivity. */
export function dayState(s: PollState): DayState | undefined {
  if (s.activity === 'driving') return 'driving';
  if (s.activity === 'charging') return 'charging';
  if (s.conn === 'online' || s.conn === 'asleep' || s.conn === 'offline') return s.conn;
  return undefined;
}

function pushInterval(h: HistAcc, st: DayState, from: number, to: number): void {
  if (to <= from) return;
  const last = h.states[h.states.length - 1];
  if (last && last.s === st && last.to === from) {
    last.to = to;
    return;
  }
  h.states.push({ s: st, from, to });
  // A car flapping in and out of coverage must not grow the document without bound:
  // fold the shortest interval into the one before it.
  while (h.states.length > HISTORY.maxStates) {
    let idx = 1;
    for (let i = 2; i < h.states.length; i++) {
      if (h.states[i]!.to - h.states[i]!.from < h.states[idx]!.to - h.states[idx]!.from) idx = i;
    }
    h.states[idx - 1]!.to = h.states[idx]!.to;
    h.states.splice(idx, 1);
  }
}

function toSample(x: Sample, m: number): DaySample | undefined {
  if (x.batteryLevel === undefined) return undefined;
  const out: DaySample = { m, soc: x.batteryLevel };
  if (x.ratedRangeMi !== undefined) out.rangeMi = round(x.ratedRangeMi, 1);
  if (x.usableBatteryLevel !== undefined) out.usableSoc = x.usableBatteryLevel;
  if (x.insideTempC !== undefined) out.inC = round(x.insideTempC, 1);
  if (x.outsideTempC !== undefined) out.outC = round(x.outsideTempC, 1);
  const t = x.tpmsBar;
  if (t && t.fl !== undefined && t.fr !== undefined && t.rl !== undefined && t.rr !== undefined) {
    out.tpms = [round(t.fl, 2), round(t.fr, 2), round(t.rl, 2), round(t.rr, 2)];
  }
  if (x.sentryMode !== undefined) out.sentry = x.sentryMode;
  if (x.isClimateOn !== undefined) out.climate = x.isClimateOn;
  return out;
}

/** The day document as of minute `upTo` (1440 for a finished day). */
export function dailyDoc(h: HistAcc, upTo: number): DailyDoc {
  const states = h.states.map((s) => ({ ...s }));
  if (h.cur !== undefined && upTo > h.curFrom) {
    const last = states[states.length - 1];
    if (last && last.s === h.cur && last.to === h.curFrom) last.to = upTo;
    else states.push({ s: h.cur, from: h.curFrom, to: upTo });
  }
  const minutes = (st: DayState): number => states.reduce((sum, s) => (s.s === st ? sum + s.to - s.from : sum), 0);
  return {
    day: h.day,
    states,
    asleepMin: minutes('asleep'),
    onlineMin: minutes('online'),
    offlineMin: minutes('offline'),
    drivingMin: minutes('driving'),
    chargingMin: minutes('charging'),
    samples: h.samples.slice(-HISTORY.maxSamples),
    paidRequests: h.paid,
    wakes: h.wakes,
  };
}

const p2 = (n: number): string => String(n).padStart(2, '0');

/**
 * Fold one tick into the buffer. Mutates `s.hist`, and leaves it untouched on
 * a tick where nothing happened, so an asleep car still costs no writes.
 */
export function advanceHistory(s: PollState, input: HistoryInput): HistoryResult {
  const lp = localParts(input.now, input.tz);
  const day = `${lp.year}-${p2(lp.month)}-${p2(lp.day)}`;
  const minute = lp.hour * 60 + lp.minute;
  const result: HistoryResult = { transition: false };

  let h = s.hist;
  if (!h) {
    h = { day, states: [], curFrom: minute, samples: [], paid: 0, wakes: 0 };
    s.hist = h;
  } else if (h.day !== day) {
    // Midnight (or the first tick after an outage): finish the old day and carry the state over.
    result.closed = dailyDoc(h, 1440);
    if (h.sw !== undefined && h.swSeenT !== undefined) {
      result.software = { version: h.sw, changed: false, seenAt: h.swSeenT };
    }
    h = { day, states: [], cur: h.cur, curFrom: 0, samples: [], paid: 0, wakes: 0, sw: h.sw, swSeenT: h.swSeenT };
    s.hist = h;
  }

  const st = dayState(s);
  if (st !== h.cur) {
    if (h.cur !== undefined) pushInterval(h, h.cur, h.curFrom, minute);
    if (st === undefined) delete h.cur;
    else h.cur = st;
    h.curFrom = minute;
    result.transition = true;
  }

  if (input.paid) h.paid++;
  if (input.woke) h.wakes++;

  const x = input.seen;
  if (x) {
    const last = h.samples[h.samples.length - 1];
    const since = last ? minute - last.m : Infinity;
    const due = x.partial
      ? since >= HISTORY.probeSampleGapMin || (since >= HISTORY.sampleGapMin && x.batteryLevel !== undefined && x.batteryLevel !== last?.soc)
      : since >= HISTORY.sampleGapMin || (result.transition && since >= 1);
    const sample = due ? toSample(x, minute) : undefined;
    if (sample) {
      h.samples.push(sample);
      if (h.samples.length > HISTORY.maxSamples) h.samples.splice(0, h.samples.length - HISTORY.maxSamples);
    }
    if (!x.partial && x.softwareVersion) {
      if (x.softwareVersion !== h.sw) {
        result.software = { version: x.softwareVersion, changed: true, seenAt: input.now, previous: h.sw };
        h.sw = x.softwareVersion;
        h.swSeenT = input.now;
      } else if (result.transition || sample) {
        // Only moved along with a change that is being saved anyway.
        h.swSeenT = input.now;
      }
    }
  }
  return result;
}

/**
 * Whether the day document should be rewritten now. `lastFlushAt` is kept in
 * memory by the caller: losing it (a cold start) costs one extra write.
 */
export function flushDue(h: HistAcc | undefined, lastFlushAt: number | undefined, now: number, transition: boolean): boolean {
  if (!h || (h.cur === undefined && h.states.length === 0)) return false;
  if (transition || lastFlushAt === undefined) return true;
  const idle = h.cur === 'asleep' || h.cur === 'offline' || h.cur === undefined;
  return now - lastFlushAt >= (idle ? HISTORY.flushIdleMin : HISTORY.flushAwakeMin) * 60_000;
}

/** Minute of the local day, for closing the open interval at write time. */
export function minuteOfDay(now: number, tz: string): number {
  const lp = localParts(now, tz);
  return lp.hour * 60 + lp.minute;
}
