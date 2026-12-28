/**
 * The per-vehicle state machine. Pure apart from the two calls on VehicleIo,
 * so it runs unchanged against the fake car in the tests.
 *
 * Inputs each tick: the connectivity state from the free vehicle list, then
 * (when online) either a free cached probe or a paid sample. Outputs: the next
 * PollState and a list of effects (finished drives and charges, charge
 * started). A Fleet Telemetry ingester can drive the same machine by building
 * Samples and calling `ingestSample` directly.
 */
import { CADENCE, LIMITS, POLL_STATE_VERSION } from '../config';
import type { DataResult } from '../tesla/client';
import { isAttended, isDcChargerType, isMoving, toLive } from '../tesla/normalize';
import {
  CHARGE_STRIDE,
  DRIVE_STRIDE,
  type Activity,
  type ChargeAcc,
  type ChargeDraft,
  type Connectivity,
  type DriveAcc,
  type DriveDraft,
  type Effect,
  type Num,
  type PollState,
  type Sample,
} from '../types';
import { haversineM } from '../util/geo';
import { advanceHistory, type HistoryResult } from './history';

export interface VehicleIo {
  /** Free cached snapshot. */
  probe(): Promise<DataResult>;
  /** Paid live sample. */
  sample(): Promise<DataResult>;
}

/** See BUDGET in config.ts. 0 = normal ... 3 = no automatic paid requests. */
export type ThrottleLevel = 0 | 1 | 2 | 3;
export const HARD_CAP: ThrottleLevel = 3;

export interface TickOptions {
  now: number;
  conn: Connectivity;
  throttle: ThrottleLevel;
  /** Manual refresh: sample now regardless of schedule. */
  force?: boolean;
  /** Record live history (daily states and samples) in this timezone. Off when absent. */
  history?: { tz: string };
  /** A wake was sent just before this tick (counted in the day's footprint). */
  woke?: boolean;
}

export interface TickResult {
  state: PollState;
  effects: Effect[];
  /** The poll state differs from the input and must be saved. */
  changed: boolean;
  /** vehicles/{vin} needs writing. */
  publish: boolean;
  /** A full (paid) sample was ingested this tick. */
  sampled: boolean;
  note?: string;
  /** Live history produced by this tick, when it is being recorded. */
  history?: HistoryResult;
}

export function newPollState(vin: string, now: number): PollState {
  return {
    v: POLL_STATE_VERSION,
    vin,
    rev: 0,
    conn: 'unknown',
    connSince: now,
    activity: 'unknown',
    activitySince: now,
    lastPaidAt: 0,
    nextPaidAt: 0,
    watchLeft: 0,
    sleepLevel: 0,
    failures: 0,
    marks: {},
  };
}

const sec = (s: number): number => s * 1000;

// ---------------------------------------------------------------- knowledge

const POSITION_KEYS: (keyof Sample)[] = ['lat', 'lng', 'heading', 'speedMph', 'shiftState', 'powerKw', 'odometerMi'];

/** Sensor noise that is not worth a write: fractions of a degree or of a mile of range. */
const NOISE: Partial<Record<keyof Sample, number>> = {
  insideTempC: 1,
  outsideTempC: 1,
  ratedRangeMi: 0.5,
  estRangeMi: 1.5,
};

function sameEnough(key: keyof Sample, a: unknown, b: unknown): boolean {
  const tol = NOISE[key];
  if (tol !== undefined && typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) < tol;
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Overlay a newer observation on what is known. A partial one never touches position fields. */
export function mergeKnown(known: Sample | undefined, x: Sample): Sample {
  if (!x.partial) {
    const merged: Sample = { ...(known ?? {}), ...x };
    delete merged.partial;
    if (x.softwareUpdate === undefined) delete merged.softwareUpdate;
    return merged;
  }
  const merged: Sample = { ...(known ?? { t: x.t }) };
  let touched = false;
  for (const key of Object.keys(x) as (keyof Sample)[]) {
    if (key === 't' || key === 'dataT' || key === 'partial' || POSITION_KEYS.includes(key)) continue;
    if (!sameEnough(key, merged[key], x[key])) {
      (merged as unknown as Record<string, unknown>)[key] = x[key];
      touched = true;
    }
  }
  if (known?.softwareUpdate !== undefined && x.softwareUpdate === undefined && x.softwareVersion !== undefined) {
    delete merged.softwareUpdate;
    touched = true;
  }
  return touched || !known ? merged : known;
}

/** Fields of a free probe whose change means the car deserves a paid look. */
export function probeSignature(p: Sample): string {
  const charging = p.chargingState === 'Charging';
  return [
    p.chargingState ?? '',
    p.locked ?? '',
    p.userPresent ?? '',
    p.doorsOpen ?? '',
    p.trunkOpen ?? '',
    charging ? '' : (p.batteryLevel ?? ''),
  ].join('|');
}

/**
 * A flapping cached value must not turn into a paid request a minute: at most
 * `probeTriggersPerHour` probe-triggered samples in any clock hour.
 */
function probeTriggerAllowed(s: PollState, now: number): boolean {
  const hour = Math.floor(now / 3_600_000);
  if (s.trigHour !== hour) {
    s.trigHour = hour;
    s.trigCount = 0;
  }
  if ((s.trigCount ?? 0) >= CADENCE.probeTriggersPerHour) return false;
  s.trigCount = (s.trigCount ?? 0) + 1;
  return true;
}

export function probeHealthy(s: PollState, now: number): boolean {
  if (s.probeUnsupportedUntil !== undefined && s.probeUnsupportedUntil > now) return false;
  if (s.probeDistrustUntil !== undefined && s.probeDistrustUntil > now) return false;
  return s.probeDataT !== undefined && now - s.probeDataT < sec(CADENCE.probeStaleS);
}

// ------------------------------------------------------------------- drives

function pushDrivePoint(d: DriveAcc, x: Sample): void {
  // Without a position (location sharing off) time, speed and battery are still tracked.
  const tSec = Math.max(0, Math.round((x.t - d.startT) / 1000));
  d.pts.push(
    tSec,
    x.lat ?? null,
    x.lng ?? null,
    x.speedMph ?? 0,
    x.batteryLevel ?? null,
    x.powerKw ?? null,
    x.odometerMi ?? null,
  );
  if (d.pts.length / DRIVE_STRIDE > LIMITS.drivePoints) d.pts = thin(d.pts, DRIVE_STRIDE);
  d.lastT = x.t;
  d.maxSpeed = Math.max(d.maxSpeed, x.speedMph ?? 0);
  if (x.lat !== undefined && x.lng !== undefined) {
    d.last.lat = x.lat;
    d.last.lng = x.lng;
  }
  if (x.odometerMi !== undefined) d.last.odo = x.odometerMi;
  if (x.batteryLevel !== undefined) d.last.battery = x.batteryLevel;
  if (x.ratedRangeMi !== undefined) d.last.range = x.ratedRangeMi;
  if (x.outsideTempC !== undefined) {
    d.outsideSum += x.outsideTempC;
    d.outsideN++;
  }
  if (x.insideTempC !== undefined) {
    d.insideSum += x.insideTempC;
    d.insideN++;
  }
}

/** Halve a flat point buffer, keeping the first and last points. */
export function thin(pts: Num[], stride: number): Num[] {
  const n = pts.length / stride;
  const out: Num[] = [];
  for (let i = 0; i < n; i++) {
    if (i % 2 === 0 || i === n - 1) out.push(...pts.slice(i * stride, (i + 1) * stride));
  }
  return out;
}

function openDrive(s: PollState, prev: Sample | undefined, x: Sample): DriveAcc {
  const advanced =
    prev?.odometerMi !== undefined && x.odometerMi !== undefined ? x.odometerMi - prev.odometerMi : 0;
  // The car was last seen parked and has already covered ground: the drive
  // began between the two samples, at the place it was parked.
  const fromPrev = prev !== undefined && !isMoving(prev) && advanced >= 0.05;
  let startT = x.t;
  let backfilled = false;
  if (fromPrev) {
    if (x.t - prev.t <= sec(2 * CADENCE.drivingS)) {
      startT = prev.t;
    } else {
      backfilled = true;
      const hint = s.hintT;
      startT = hint !== undefined && hint > prev.t && hint <= x.t ? hint : x.t;
    }
  }
  const origin = fromPrev ? prev : x;
  const d: DriveAcc = {
    startT,
    backfilled,
    startLat: origin.lat,
    startLng: origin.lng,
    startOdo: origin.odometerMi,
    startBattery: origin.batteryLevel ?? x.batteryLevel,
    startRange: origin.ratedRangeMi ?? x.ratedRangeMi,
    pts: [],
    maxSpeed: 0,
    lastT: x.t,
    last: {},
    outsideSum: 0,
    outsideN: 0,
    insideSum: 0,
    insideN: 0,
  };
  if (fromPrev) {
    pushDrivePoint(d, { ...prev, t: startT, speedMph: 0, powerKw: undefined });
  }
  return d;
}

function closeDrive(d: DriveAcc, endT: number, endGap: boolean): DriveDraft {
  return {
    startT: d.startT,
    endT: Math.max(endT, d.startT),
    backfilled: d.backfilled,
    partial: d.backfilled || endGap,
    startLat: d.startLat,
    startLng: d.startLng,
    endLat: d.last.lat,
    endLng: d.last.lng,
    startOdo: d.startOdo,
    endOdo: d.last.odo,
    startBattery: d.startBattery,
    endBattery: d.last.battery,
    startRange: d.startRange,
    endRange: d.last.range,
    maxSpeed: d.maxSpeed,
    outsideTempC: d.outsideN > 0 ? d.outsideSum / d.outsideN : undefined,
    insideTempC: d.insideN > 0 ? d.insideSum / d.insideN : undefined,
    pts: d.pts,
  };
}

/** A "drive" with no distance and no movement: a shift out of Park and back. */
export function isPhantomDrive(d: DriveDraft): boolean {
  const odo = d.startOdo !== undefined && d.endOdo !== undefined ? d.endOdo - d.startOdo : undefined;
  let displacement: number | undefined;
  if (d.startLat !== undefined && d.startLng !== undefined && d.endLat !== undefined && d.endLng !== undefined) {
    displacement = haversineM({ lat: d.startLat, lng: d.startLng }, { lat: d.endLat, lng: d.endLng });
  }
  if (odo !== undefined) return odo < LIMITS.phantomDriveMi && (displacement ?? 0) < 150;
  if (displacement !== undefined) return displacement < 150 && d.maxSpeed <= 0;
  return d.maxSpeed <= 0;
}

function finishDrive(s: PollState, endT: number, effects: Effect[], endGap = false): void {
  const d = s.drive;
  if (!d) return;
  const draft = closeDrive(d, endT, endGap);
  delete s.drive;
  if (!isPhantomDrive(draft)) effects.push({ kind: 'drive', draft });
  s.watchLeft = CADENCE.watchPolls;
  s.sleepLevel = 0;
  s.parkedSinceT = draft.endT;
}

function ingestDrive(s: PollState, prev: Sample | undefined, x: Sample, effects: Effect[]): void {
  const moving = isMoving(x);

  // Parked before, parked now, but the odometer moved: a whole drive happened unseen.
  if (
    !s.drive &&
    !moving &&
    prev?.odometerMi !== undefined &&
    x.odometerMi !== undefined &&
    x.odometerMi - prev.odometerMi >= LIMITS.missedDriveMi
  ) {
    const hint = s.hintT;
    const startT = hint !== undefined && hint > prev.t && hint <= x.t ? hint : prev.t;
    effects.push({
      kind: 'drive',
      draft: {
        startT,
        endT: x.t,
        backfilled: true,
        partial: true,
        startLat: prev.lat,
        startLng: prev.lng,
        endLat: x.lat,
        endLng: x.lng,
        startOdo: prev.odometerMi,
        endOdo: x.odometerMi,
        startBattery: prev.batteryLevel ?? x.batteryLevel,
        endBattery: x.batteryLevel,
        startRange: prev.ratedRangeMi,
        endRange: x.ratedRangeMi,
        maxSpeed: 0,
        outsideTempC: x.outsideTempC,
        insideTempC: undefined,
        pts: [],
      },
    });
    s.watchLeft = CADENCE.watchPolls;
    s.sleepLevel = 0;
    s.parkedSinceT = x.t;
  }

  if (!s.drive && moving) {
    s.drive = openDrive(s, prev, x);
    delete s.hintT;
  }
  const d = s.drive;
  if (!d) return;
  delete d.offlineSinceT;

  if (moving) {
    delete d.parkedSinceT;
    pushDrivePoint(d, x);
    return;
  }
  if (d.parkedSinceT === undefined) {
    // First parked sample: this is where and when the drive ended, unless it moves again.
    const gap = x.t - d.lastT > sec(5 * CADENCE.drivingS);
    d.parkedSinceT = x.t;
    pushDrivePoint(d, { ...x, speedMph: 0 });
    if (gap) {
      // Connectivity was lost and the car is already parked: the true end time is unknown.
      finishDrive(s, x.t, effects, true);
    }
    return;
  }
  if (x.t - d.parkedSinceT >= sec(CADENCE.driveEndDebounceS)) {
    finishDrive(s, d.parkedSinceT, effects);
  }
}

// ------------------------------------------------------------------ charges

function pushChargePoint(c: ChargeAcc, x: Sample, power: number): void {
  const tSec = Math.max(0, Math.round((x.t - c.startT) / 1000));
  c.pts.push(tSec, power, x.batteryLevel ?? c.lastBattery ?? null);
  if (c.pts.length / CHARGE_STRIDE > LIMITS.chargePoints) c.pts = thin(c.pts, CHARGE_STRIDE);
}

function closeCharge(c: ChargeAcc, endT: number, endReason: string): ChargeDraft {
  return {
    startT: c.startT,
    endT: Math.max(endT, c.startT),
    startBattery: c.startBattery,
    endBattery: c.lastBattery,
    startRange: c.startRange,
    endRange: c.lastRange,
    energyAdded: c.energyAdded,
    chargeLimitSoc: c.chargeLimitSoc,
    dc: c.dc,
    fastChargerType: c.fastChargerType,
    maxPower: c.maxPower,
    lat: c.lat,
    lng: c.lng,
    odo: c.odo,
    pts: c.pts,
    endReason,
  };
}

export function isPhantomCharge(c: ChargeDraft): boolean {
  const gained =
    c.startBattery !== undefined && c.endBattery !== undefined ? c.endBattery - c.startBattery : 0;
  return c.energyAdded < LIMITS.phantomChargeKwh && gained < 1;
}

function finishCharge(s: PollState, endT: number, reason: string, effects: Effect[]): void {
  const c = s.charge;
  if (!c) return;
  const draft = closeCharge(c, endT, reason);
  delete s.charge;
  if (!isPhantomCharge(draft)) effects.push({ kind: 'charge', draft });
  s.watchLeft = CADENCE.watchPolls;
  s.sleepLevel = 0;
}

/** Works on full samples and on free probes alike: everything it needs is in charge_state. */
function ingestCharge(s: PollState, before: Sample | undefined, x: Sample, effects: Effect[]): void {
  const st = x.chargingState;
  if (st === undefined) return;
  const dcNow = x.fastChargerPresent === true || isDcChargerType(x.fastChargerType);

  if (!s.charge) {
    if (st !== 'Charging') return;
    // Noticed late (the counter already shows energy): the level before the
    // session is the last one seen while not charging.
    const late =
      (x.energyAddedKwh ?? 0) > 0.5 &&
      before?.batteryLevel !== undefined &&
      before.chargingState !== 'Charging' &&
      (x.batteryLevel === undefined || before.batteryLevel <= x.batteryLevel);
    const c: ChargeAcc = {
      startT: x.t,
      backfilled: late,
      startBattery: late ? before.batteryLevel : x.batteryLevel,
      startRange: late ? (before.ratedRangeMi ?? x.ratedRangeMi) : x.ratedRangeMi,
      pts: [],
      maxPower: 0,
      energyAdded: 0,
      dc: dcNow,
      lastT: x.t,
      // No drive is open, so the last known position is where it is charging.
      lat: x.lat ?? before?.lat,
      lng: x.lng ?? before?.lng,
      odo: x.odometerMi ?? before?.odometerMi,
    };
    s.charge = c;
    effects.push({
      kind: 'chargeStarted',
      t: x.t,
      battery: x.batteryLevel,
      powerKw: x.chargerPowerKw,
      limit: x.chargeLimitSoc,
      minutesToFull: x.minutesToFull,
      dc: dcNow,
    });
  }

  const c = s.charge;
  const power = st === 'Charging' ? (x.chargerPowerKw ?? 0) : 0;
  const lastPower = c.pts.length >= CHARGE_STRIDE ? (c.pts[c.pts.length - 2] ?? 0) : -1;
  const lastPtT = c.pts.length >= CHARGE_STRIDE ? c.startT + sec(c.pts[c.pts.length - 3] ?? 0) : 0;
  const levelChanged = x.batteryLevel !== undefined && x.batteryLevel !== c.lastBattery;
  // Probes arrive every minute; only keep a point when it says something new.
  const worthAPoint =
    !x.partial || levelChanged || Math.abs(power - lastPower) >= 1 || x.t - lastPtT >= sec(300);

  if (dcNow) c.dc = true;
  if (x.fastChargerType !== undefined && (dcNow || c.fastChargerType === undefined)) {
    c.fastChargerType = x.fastChargerType;
  }
  if (x.chargeLimitSoc !== undefined) c.chargeLimitSoc = x.chargeLimitSoc;
  if (x.lat !== undefined && x.lng !== undefined) {
    c.lat = x.lat;
    c.lng = x.lng;
  }
  if (x.odometerMi !== undefined) c.odo = x.odometerMi;
  if (power > c.maxPower) c.maxPower = power;
  // Tesla's counter is the session total; like other loggers, the last value wins.
  if (x.energyAddedKwh !== undefined && (st === 'Charging' || x.energyAddedKwh >= c.energyAdded)) {
    c.energyAdded = x.energyAddedKwh;
  }
  if (worthAPoint || st !== 'Charging') {
    if (worthAPoint) pushChargePoint(c, x, power);
    c.lastT = x.t;
    if (x.batteryLevel !== undefined) c.lastBattery = x.batteryLevel;
    if (x.ratedRangeMi !== undefined) c.lastRange = x.ratedRangeMi;
  }

  if (st === 'Charging') {
    delete c.stoppedSinceT;
    delete c.stoppedState;
    return;
  }
  if (st === 'Disconnected' || st === 'Complete') {
    finishCharge(s, c.stoppedSinceT ?? x.t, c.stoppedSinceT !== undefined ? (c.stoppedState ?? st) : st, effects);
    return;
  }
  if (st === 'Starting') return;
  // Stopped or NoPower: may resume (scheduled charging, a breaker, a Supercharger hiccup).
  if (c.stoppedSinceT === undefined) {
    c.stoppedSinceT = x.t;
    c.stoppedState = st;
  } else if (x.t - c.stoppedSinceT >= sec(CADENCE.chargeResumeGraceS)) {
    finishCharge(s, c.stoppedSinceT, c.stoppedState ?? st, effects);
  }
}

// ------------------------------------------------------------ sample intake

/**
 * Feed one observation (paid sample, free probe, or a telemetry-derived
 * Sample) into the machine. Mutates `s`.
 */
export function ingestSample(s: PollState, x: Sample, effects: Effect[]): void {
  const before = s.known;
  if (x.partial) {
    ingestCharge(s, before, x, effects);
    s.known = mergeKnown(s.known, x);
    return;
  }
  const prev = s.lastSample;
  if (s.charge && isMoving(x)) finishCharge(s, s.charge.lastT, 'drove', effects);
  ingestDrive(s, prev, x, effects);
  if (!s.drive || s.drive.parkedSinceT !== undefined) ingestCharge(s, before, x, effects);
  s.lastSample = x;
  s.known = mergeKnown(s.known, x);
}

// --------------------------------------------------------------- scheduling

/**
 * Someone is in the car, a door is open, or it was unlocked moments ago: a
 * drive is likely. A car that has simply been sitting unlocked does not count.
 */
function attended(s: PollState, x: Sample, now: number): boolean {
  if (isAttended(x)) return true;
  return x.locked === false && (s.unlockedSinceT === undefined || now - s.unlockedSinceT < sec(CADENCE.attentiveMaxS));
}

/** Decide when the next paid sample is due after one was just taken. */
export function scheduleNext(s: PollState, x: Sample, now: number, throttle: ThrottleLevel): number {
  const factor = throttle >= 2 ? 4 : throttle >= 1 ? 2 : 1;
  const healthy = probeHealthy(s, now);
  let interval: number;
  if (s.drive) {
    // Driving keeps its cadence until the budget is nearly gone.
    interval = (CADENCE.drivingS * (throttle >= 2 ? 2 : 1)) / factor;
    delete s.attentiveSinceT;
  } else if (s.charge) {
    interval = s.charge.stoppedSinceT !== undefined
      ? CADENCE.chargeStoppedS
      : s.charge.dc
        ? CADENCE.chargingDcS
        : healthy
          ? CADENCE.chargingAcS
          : CADENCE.chargingAcNoProbeS;
    delete s.attentiveSinceT;
  } else if (attended(s, x, now) && now - (s.attentiveSinceT ?? now) < sec(6 * CADENCE.attentiveMaxS)) {
    // Someone is at the car: a drive is likely to start. After half an hour
    // of an open door going nowhere, treat it as parked.
    s.attentiveSinceT ??= now;
    interval = now - s.attentiveSinceT < sec(CADENCE.attentiveMaxS) ? CADENCE.attentiveS : CADENCE.occupiedS;
    s.sleepLevel = 0;
    s.watchLeft = Math.max(s.watchLeft, 1);
  } else {
    if (!attended(s, x, now)) delete s.attentiveSinceT;
    if (s.watchLeft > 0) {
      s.watchLeft--;
      interval = CADENCE.watchS;
    } else {
      const windows: readonly number[] = healthy ? CADENCE.sleepWindowsS : CADENCE.sleepWindowsNoProbeS;
      interval = windows[Math.min(s.sleepLevel, windows.length - 1)] ?? 1800;
      if (!healthy && x.sentryMode === true) interval = CADENCE.awakeNoProbeS;
      s.sleepLevel = Math.min(s.sleepLevel + 1, 10);
    }
  }
  return now + sec(interval * factor);
}

function deriveActivity(s: PollState): Activity {
  if (s.drive && (s.conn !== 'asleep')) return 'driving';
  if (s.conn === 'asleep') return 'asleep';
  if (s.charge && s.charge.stoppedSinceT === undefined) return 'charging';
  if (s.known) return 'parked';
  return 'unknown';
}

/** Signature of what the app shows; vehicles/{vin} is rewritten only when it changes. */
export function publishSignature(s: PollState): string {
  const k = s.known;
  const live = k ? toLive(k) : undefined;
  if (!live) return `${s.conn}|${s.activity}`;
  const r = (n: number | undefined, step: number): number | '' =>
    n === undefined ? '' : Math.round(n / step) * step;
  return [
    s.conn,
    s.activity,
    live.batteryLevel,
    r(live.ratedRangeMi, 1),
    live.chargeLimitSoc ?? '',
    live.chargingState ?? '',
    r(live.chargerPowerKw, 1),
    r(live.energyAddedKwh, 0.5),
    r(live.minutesToFull, 5),
    r(live.insideTempC, 2),
    r(live.outsideTempC, 2),
    live.isClimateOn ?? '',
    live.locked ?? '',
    live.sentryMode ?? '',
    live.doorsOpen ?? '',
    live.windowsOpen ?? '',
    live.trunkOpen ?? '',
    r(live.odometerMi, 0.1),
    live.softwareVersion ?? '',
    live.softwareUpdate ? `${live.softwareUpdate.status}:${live.softwareUpdate.version ?? ''}` : '',
    live.tpmsBar ? [live.tpmsBar.fl, live.tpmsBar.fr, live.tpmsBar.rl, live.tpmsBar.rr].map((v) => r(v, 0.05)).join(',') : '',
    live.lat === undefined ? '' : live.lat.toFixed(4),
    live.lng === undefined ? '' : live.lng.toFixed(4),
    live.speedMph ?? '',
    live.shiftState ?? '',
  ].join('|');
}

function updateTimers(s: PollState, now: number): void {
  const activity = deriveActivity(s);
  if (activity !== s.activity) {
    s.activity = activity;
    s.activitySince = now;
  }
  if (activity === 'driving') {
    delete s.parkedSinceT;
    delete s.unlockedSinceT;
    delete s.openSinceT;
    return;
  }
  if (activity !== 'unknown') s.parkedSinceT ??= now;
  const k = s.known;
  if (k?.locked === false) s.unlockedSinceT ??= now;
  else if (k?.locked === true) delete s.unlockedSinceT;
  const open = k?.doorsOpen === true || k?.windowsOpen === true || k?.trunkOpen === true;
  const closedKnown = k?.doorsOpen !== undefined || k?.windowsOpen !== undefined || k?.trunkOpen !== undefined;
  if (open) s.openSinceT ??= now;
  else if (closedKnown) delete s.openSinceT;
}

function comparable(s: PollState): string {
  const { leaseUntil: _l, leaseBy: _b, rev: _r, ...rest } = s;
  return JSON.stringify(rest);
}

// --------------------------------------------------------------------- tick

export async function tickVehicle(prev: PollState, io: VehicleIo, opts: TickOptions): Promise<TickResult> {
  const { now, conn, throttle } = opts;
  const s: PollState = structuredClone(prev);
  s.marks ??= {};
  const effects: Effect[] = [];
  let sampled = false;
  let note: string | undefined;
  // For live history: was a billed request made, and what was observed.
  let paid = false;
  let seen: Sample | undefined;

  if (conn !== 'unknown' && conn !== s.conn) {
    if (conn === 'online') {
      // It woke up, or came back into coverage: look at it as soon as allowed.
      s.trigger = 'online';
      if (!s.drive) s.hintT ??= now;
    }
    s.conn = conn;
    s.connSince = now;
  }

  if (conn === 'asleep') {
    // A sleeping car is parked. Close whatever was open with the last data seen.
    if (s.drive) finishDrive(s, s.drive.parkedSinceT ?? s.drive.lastT, effects, s.drive.parkedSinceT === undefined);
    if (s.charge) {
      // The free cached snapshot still answers while asleep: use it for the final numbers.
      let reason = 'asleep';
      if (!(s.probeUnsupportedUntil !== undefined && s.probeUnsupportedUntil > now)) {
        const p = await io.probe();
        if (p.kind === 'ok' && (p.sample.dataT ?? 0) >= s.charge.lastT - sec(60)) {
          const c = s.charge;
          const x = p.sample;
          if (x.batteryLevel !== undefined) c.lastBattery = x.batteryLevel;
          if (x.ratedRangeMi !== undefined) c.lastRange = x.ratedRangeMi;
          if (x.energyAddedKwh !== undefined && x.energyAddedKwh >= c.energyAdded) c.energyAdded = x.energyAddedKwh;
          if (x.chargingState && x.chargingState !== 'Charging') reason = x.chargingState;
          const endT = Math.min(now, Math.max(c.lastT, x.dataT ?? c.lastT));
          c.lastT = endT;
          s.known = mergeKnown(s.known, x);
        }
      }
      if (s.charge) finishCharge(s, s.charge.stoppedSinceT ?? s.charge.lastT, s.charge.stoppedState ?? reason, effects);
    }
    if (!s.known && !(s.probeUnsupportedUntil !== undefined && s.probeUnsupportedUntil > now)) {
      // Nothing is known yet (first run with the car asleep): the free snapshot
      // fills the dashboard without waking it.
      const p = await io.probe();
      if (p.kind === 'ok') s.known = mergeKnown(undefined, { ...p.sample, t: Math.min(now, p.sample.dataT ?? now) });
      else s.probeUnsupportedUntil = now + sec(p.kind === 'unsupported' ? CADENCE.probeRetryS : 3600);
    }
    if (s.known && (s.known.speedMph || s.known.shiftState)) {
      s.known = { ...s.known, speedMph: 0, shiftState: null };
      delete s.known.powerKw;
    }
    s.watchLeft = 0;
    s.sleepLevel = 0;
    delete s.trigger;
    delete s.hintT;
    delete s.attentiveSinceT;
  } else if (conn === 'offline') {
    // Out of coverage. Keep an open drive or charge for a while: it usually comes back.
    if (s.drive) {
      s.drive.offlineSinceT ??= now;
      if (now - s.drive.offlineSinceT >= sec(CADENCE.offlineDriveGraceS)) {
        finishDrive(s, s.drive.parkedSinceT ?? s.drive.lastT, effects, true);
      }
    }
    if (s.charge && now - s.charge.lastT >= sec(CADENCE.offlineDriveGraceS)) {
      finishCharge(s, s.charge.stoppedSinceT ?? s.charge.lastT, s.charge.stoppedState ?? 'offline', effects);
    }
    delete s.trigger;
  } else if (conn === 'online') {
    const limited = s.rateLimitedUntil !== undefined && s.rateLimitedUntil > now;
    let wantPaid =
      opts.force === true || s.trigger !== undefined || now >= s.nextPaidAt - sec(CADENCE.slackS);

    const probeAllowed =
      !limited && !(s.probeUnsupportedUntil !== undefined && s.probeUnsupportedUntil > now);
    if ((!wantPaid || (throttle === HARD_CAP && !opts.force)) && probeAllowed) {
      const p = await io.probe();
      if (p.kind === 'ok') {
        const x = p.sample;
        delete s.probeUnsupportedUntil;
        const dataT = x.dataT ?? now;
        // Ignore a snapshot older than what a paid sample already told us.
        const newer = s.lastSample === undefined || dataT > s.lastSample.t - sec(5);
        if (newer) {
          const sig = probeSignature(x);
          // An open drive is already sampled on its own clock.
          if (s.probeSig !== undefined && sig !== s.probeSig && !s.drive && probeTriggerAllowed(s, now)) {
            s.trigger = 'probe';
            if (!s.drive) s.hintT ??= now;
            wantPaid = true;
          }
          const advanced = s.probeDataT === undefined || dataT - s.probeDataT >= sec(CADENCE.probeStaleS / 2);
          if (sig !== s.probeSig || advanced) s.probeDataT = dataT;
          s.probeSig = sig;
          const stamped = { ...x, t: Math.min(now, Math.max(dataT, s.known?.t ?? 0)) };
          if (now - dataT <= sec(CADENCE.probeFreshS)) {
            ingestSample(s, stamped, effects);
            seen = stamped;
          } else {
            // Old news (for example the first answer after a long sleep): good enough to
            // show, not good enough to open or close a charge on.
            s.known = mergeKnown(s.known, stamped);
          }
        }
      } else if (p.kind === 'unsupported') {
        s.probeUnsupportedUntil = now + sec(CADENCE.probeRetryS);
      } else if (p.kind === 'rateLimited') {
        s.rateLimitedUntil = now + sec(Math.min(p.retryAfterS ?? CADENCE.rateLimitDefaultS, CADENCE.rateLimitMaxS));
      }
    }

    const stillLimited = s.rateLimitedUntil !== undefined && s.rateLimitedUntil > now;
    if (wantPaid && stillLimited) {
      note = 'rate limited';
    } else if (wantPaid && throttle === HARD_CAP && !opts.force) {
      note = 'budget cap';
    } else if (wantPaid && !opts.force && now - s.lastPaidAt < sec(CADENCE.minPaidGapS)) {
      note = 'min gap';
    } else if (wantPaid) {
      const r = await io.sample();
      s.lastPaidAt = now;
      // Tesla bills every answer below 500, so a 408 or a 429 counts too.
      paid = r.kind !== 'error' || (r.status > 0 && r.status < 500);
      if (r.kind === 'ok') {
        sampled = true;
        seen = { ...r.sample, t: now };
        const hadTrigger = s.trigger;
        delete s.trigger;
        delete s.rateLimitedUntil;
        s.failures = 0;
        if (hadTrigger !== undefined) {
          // Something happened: take a second look soon, then start the sleep windows afresh.
          s.sleepLevel = 0;
          if (hadTrigger === 'probe') s.watchLeft = Math.max(s.watchLeft, 1);
        }
        const wasHealthy = probeHealthy(s, now);
        const before = effects.length;
        ingestSample(s, { ...r.sample, t: now }, effects);
        // A drive began (or came and went) and the probe said nothing: stop trusting it.
        const missed = s.drive?.backfilled === true || effects.slice(before).some((e) => e.kind === 'drive' && e.draft.pts.length === 0);
        if (missed && wasHealthy && hadTrigger === undefined) s.probeDistrustUntil = now + sec(CADENCE.probeDistrustS);
        s.nextPaidAt = scheduleNext(s, r.sample, now, throttle);
        if (!s.drive) delete s.hintT;
      } else if (r.kind === 'rateLimited') {
        s.failures++;
        const wait = r.retryAfterS ?? CADENCE.rateLimitDefaultS * 2 ** Math.min(s.failures - 1, 3);
        s.rateLimitedUntil = now + sec(Math.min(Math.max(wait, 30), CADENCE.rateLimitMaxS));
        s.nextPaidAt = s.rateLimitedUntil;
        note = '429';
      } else if (r.kind === 'unavailable') {
        // 408 is billed: back off rather than pay for a car that is not answering.
        s.failures++;
        const cap = s.drive ? 120 : 900;
        s.nextPaidAt = now + sec(Math.min(60 * 2 ** Math.min(s.failures - 1, 4), cap));
        delete s.trigger;
        note = '408';
      } else if (r.kind === 'unsupported') {
        s.failures++;
        s.nextPaidAt = now + sec(3600);
        delete s.trigger;
        note = `vehicle_data ${r.status}`;
      } else {
        s.failures++;
        s.nextPaidAt = now + sec(Math.min(60 * 2 ** Math.min(s.failures - 1, 3), 300));
        note = `error ${r.status}`;
      }
    }
  }

  updateTimers(s, now);
  const history = opts.history
    ? advanceHistory(s, { now, tz: opts.history.tz, paid, woke: opts.woke, seen })
    : undefined;

  let publish = false;
  const sig = publishSignature(s);
  if (sig !== s.pubSig || (sampled && now - (s.pubAt ?? 0) >= sec(CADENCE.liveHeartbeatS))) {
    s.pubSig = sig;
    s.pubAt = now;
    publish = true;
  }

  const changed = comparable(s) !== comparable(prev);
  return { state: s, effects, changed, publish, sampled, note, history };
}
