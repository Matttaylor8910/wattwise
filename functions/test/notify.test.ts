import { describe, expect, it } from 'vitest';
import {
  allowed,
  claim,
  evaluateVehicle,
  hasPendingConditions,
  joinList,
  pluginReminderDue,
  resolveSettings,
  weeklySummaryCopy,
  weeklySummaryDue,
  type Member,
  type VehicleNotifyInput,
} from '../src/notify/engine';
import { newPollState } from '../src/poller/machine';
import { buildCharge, buildDrive } from '../src/poller/records';
import { DEFAULT_SETTINGS, type Place, type PollState, type Sample, type UserSettings } from '../src/types';
import { FAKE_VIN, MIN, T0, parked } from './fakeCar';

const tz = 'America/Boise';
const places: Place[] = [{ id: 'h', name: 'Home', lat: 10, lng: 20, radiusM: 150, isHome: true }];
// T0 is 09:00 local. Local hour h on the same day:
const at = (hour: number, minute = 0): number => T0 + (hour - 9) * 60 * MIN + minute * MIN;

function settings(patch: (s: UserSettings) => void = () => undefined): UserSettings {
  const s = structuredClone(DEFAULT_SETTINGS);
  patch(s);
  return s;
}

function member(uid = 'u1', patch?: (s: UserSettings) => void): Member {
  return { uid, settings: settings(patch) };
}

function state(known: Partial<Sample> = {}, patch: Partial<PollState> = {}): PollState {
  return {
    ...newPollState(FAKE_VIN, T0),
    conn: 'online',
    activity: 'parked',
    known: { t: T0, ...parked(known) } as Sample,
    parkedSinceT: T0 - 30 * MIN,
    ...patch,
  };
}

function input(s: PollState, extra: Partial<VehicleNotifyInput> = {}): VehicleNotifyInput {
  return { vin: FAKE_VIN, name: 'Testcar', now: T0, timezone: tz, state: s, places, effects: [], drives: [], charges: [], ...extra };
}

describe('default settings', () => {
  it('match the contract exactly', () => {
    const n = DEFAULT_SETTINGS.notifications;
    expect(DEFAULT_SETTINGS.units).toEqual({ distance: 'mi', temperature: 'F' });
    expect(DEFAULT_SETTINGS.budgetUsd).toBe(4);
    expect(n.enabled).toBe(true);
    // everything on except these three
    expect([n.chargeStarted, n.driveSummary, n.sentryOffAway]).toEqual([false, false, false]);
    expect([n.chargeComplete, n.chargeInterrupted, n.softwareUpdate, n.weeklySummary, n.monthlyCost]).toEqual([true, true, true, true, true]);
    expect(n.lowBattery).toEqual({ enabled: true, thresholdPct: 20 });
    expect(n.pluginReminder).toEqual({ enabled: true, thresholdPct: 30, hour: 21 });
    expect(n.leftUnlocked).toEqual({ enabled: true, minutes: 10 });
    expect(n.leftOpen).toEqual({ enabled: true, minutes: 10 });
    expect(n.tirePressure).toEqual({ enabled: true, lowBar: 2.6 });
    expect(n.quietHours).toEqual({ enabled: false, startHour: 22, endHour: 7 });
  });

  it('missing keys mean the default; present keys win; junk is ignored', () => {
    expect(resolveSettings(undefined)).toEqual(DEFAULT_SETTINGS);
    expect(resolveSettings({})).toEqual(DEFAULT_SETTINGS);
    const s = resolveSettings({
      units: { distance: 'km' },
      defaultVin: FAKE_VIN,
      budgetUsd: 2,
      notifications: { chargeStarted: true, lowBattery: { thresholdPct: 35 }, leftOpen: 'yes', quietHours: { enabled: true } },
    });
    expect(s.units).toEqual({ distance: 'km', temperature: 'F' });
    expect(s.defaultVin).toBe(FAKE_VIN);
    expect(s.budgetUsd).toBe(2);
    expect(s.notifications.chargeStarted).toBe(true);
    expect(s.notifications.lowBattery).toEqual({ enabled: true, thresholdPct: 35 });
    expect(s.notifications.leftOpen).toEqual({ enabled: true, minutes: 10 });
    expect(s.notifications.quietHours).toEqual({ enabled: true, startHour: 22, endHour: 7 });
    expect(s.notifications.chargeComplete).toBe(true);
    // the defaults object itself is never mutated
    expect(DEFAULT_SETTINGS.units.distance).toBe('mi');
  });
});

describe('gating', () => {
  it('master switch beats everything', () => {
    const s = settings((x) => { x.notifications.enabled = false; });
    expect(allowed(s, 'chargeComplete', T0, tz)).toBe(false);
    expect(allowed(s, 'lowBattery', T0, tz)).toBe(false);
    expect(allowed(s, 'test', T0, tz)).toBe(true);
  });

  it('per-type switches, including the object-shaped ones', () => {
    const s = settings((x) => { x.notifications.lowBattery.enabled = false; });
    expect(allowed(s, 'lowBattery', T0, tz)).toBe(false);
    expect(allowed(s, 'chargeComplete', T0, tz)).toBe(true);
    expect(allowed(s, 'chargeStarted', T0, tz)).toBe(false); // off by default
    expect(allowed(s, 'driveSummary', T0, tz)).toBe(false);
  });

  it('quiet hours use the household timezone and wrap midnight', () => {
    const s = settings((x) => { x.notifications.quietHours.enabled = true; });
    expect(allowed(s, 'chargeComplete', at(21, 59), tz)).toBe(true);
    expect(allowed(s, 'chargeComplete', at(22, 0), tz)).toBe(false);
    expect(allowed(s, 'chargeComplete', at(27, 30), tz)).toBe(false); // 03:30 next day
    expect(allowed(s, 'chargeComplete', at(31, 0), tz)).toBe(true); // 07:00 next day
    // the same instant is not quiet in a timezone where it is mid-afternoon
    expect(allowed(s, 'chargeComplete', at(23, 0), 'Asia/Tokyo')).toBe(true);
    // off: never quiet
    expect(allowed(settings(), 'chargeComplete', at(23, 0), tz)).toBe(true);
  });

  it('claim de-duplicates by key and enforces a cooldown', () => {
    const s = state();
    expect(claim(s, 'u1', 'leftUnlocked', 'a', T0)).toBe(true);
    expect(claim(s, 'u1', 'leftUnlocked', 'a', T0 + MIN)).toBe(false);
    expect(claim(s, 'u1', 'leftUnlocked', 'b', T0 + MIN)).toBe(true);
    expect(claim(s, 'u2', 'leftUnlocked', 'b', T0 + MIN)).toBe(true); // per user
    expect(claim(s, 'u1', 'tirePressure', 'low', T0, 24 * 60 * MIN)).toBe(true);
    expect(claim(s, 'u1', 'tirePressure', 'low2', T0 + 60 * MIN, 24 * 60 * MIN)).toBe(false);
    expect(claim(s, 'u1', 'tirePressure', 'low2', T0 + 25 * 60 * MIN, 24 * 60 * MIN)).toBe(true);
  });
});

describe('vehicle notifications', () => {
  const chargeDraft = { startT: T0 - 120 * MIN, endT: T0, startBattery: 50, endBattery: 80, endRange: 240, energyAdded: 22, chargeLimitSoc: 80, dc: false, maxPower: 11, lat: 10, lng: 20, pts: [], endReason: 'Complete' };
  const ctx = { timezone: tz, places, homeRatePerKwh: 0.1 };

  it('charge complete: real numbers, deep link, sent once', () => {
    const s = state();
    const charge = buildCharge(chargeDraft, ctx);
    const out = evaluateVehicle(input(s, { charges: [charge] }), [member()]);
    expect(out).toHaveLength(1);
    expect(out[0]!.type).toBe('chargeComplete');
    expect(out[0]!.payload.title).toBe('Testcar finished charging');
    expect(out[0]!.payload.body).toBe('Now at 80% (240 mi). Added 22 kWh in 2 h · $2.20.');
    expect(out[0]!.payload.url).toBe(`/charging/${FAKE_VIN}/${charge.id}`);
    expect(out[0]!.payload.tag).toContain(FAKE_VIN);
    // a replay of the same tick does not send again
    expect(evaluateVehicle(input(s, { charges: [charge] }), [member()])).toHaveLength(0);
  });

  it('each member gets their own copy in their own units, and their own switches', () => {
    const s = state();
    const charge = buildCharge(chargeDraft, ctx);
    const metric = member('u2', (x) => { x.units.distance = 'km'; });
    const muted = member('u3', (x) => { x.notifications.chargeComplete = false; });
    const out = evaluateVehicle(input(s, { charges: [charge] }), [member('u1'), metric, muted]);
    expect(out.map((o) => o.uid)).toEqual(['u1', 'u2']);
    expect(out[1]!.payload.body).toContain('386 km');
  });

  it('charge interrupted only when it stopped short of the limit', () => {
    const short = buildCharge({ ...chargeDraft, endBattery: 61, endReason: 'Stopped' }, ctx);
    const out = evaluateVehicle(input(state(), { charges: [short] }), [member()]);
    expect(out.map((o) => o.type)).toEqual(['chargeInterrupted']);
    expect(out[0]!.payload.body).toContain('61%');
    expect(out[0]!.payload.body).toContain('80% limit');
    const atLimit = buildCharge({ ...chargeDraft, endBattery: 79, endReason: 'Stopped' }, ctx);
    expect(evaluateVehicle(input(state(), { charges: [atLimit] }), [member()])).toHaveLength(0);
    // unplugging early is the owner's own doing: no alert
    const unplugged = buildCharge({ ...chargeDraft, endBattery: 61, endReason: 'Disconnected' }, ctx);
    expect(evaluateVehicle(input(state(), { charges: [unplugged] }), [member()])).toHaveLength(0);
  });

  it('charge started and drive summary are opt-in', () => {
    const effects = [{ kind: 'chargeStarted' as const, t: T0, battery: 42, powerKw: 11, limit: 80, minutesToFull: 210, dc: false }];
    expect(evaluateVehicle(input(state(), { effects }), [member()])).toHaveLength(0);
    const on = member('u1', (x) => { x.notifications.chargeStarted = true; x.notifications.driveSummary = true; });
    const out = evaluateVehicle(input(state(), { effects }), [on]);
    expect(out[0]!.payload.body).toBe('At 42% · 11 kW · about 3 h 30 min to 80%.');

    const drive = buildDrive({ startT: T0 - 20 * MIN, endT: T0, backfilled: false, partial: false, startLat: 11, startLng: 20, endLat: 10, endLng: 20, startOdo: 1000, endOdo: 1012.3, startBattery: 70, endBattery: 66, startRange: 210, endRange: 196, maxSpeed: 60, pts: [] }, ctx);
    const d = evaluateVehicle(input(state(), { drives: [drive] }), [on]);
    expect(d[0]!.payload.title).toBe('Testcar arrived at Home');
    expect(d[0]!.payload.body).toBe('12.3 mi in 20 min · 88% efficiency · 70% → 66%');
    expect(d[0]!.payload.url).toBe(`/drives/${FAKE_VIN}/${drive.id}`);
  });

  it('low battery: parked, unplugged, below the threshold; once until it recovers', () => {
    const s = state({ batteryLevel: 18, ratedRangeMi: 54 });
    const out = evaluateVehicle(input(s), [member()]);
    expect(out.map((o) => o.type)).toEqual(['lowBattery']);
    expect(out[0]!.payload.body).toBe('18% (54 mi) and not plugged in.');
    expect(evaluateVehicle(input(s, { now: T0 + 60 * MIN }), [member()])).toHaveLength(0);
    // plugged in: marker released; later low again: notified again after the cooldown
    s.known = { ...s.known!, chargingState: 'Charging' };
    evaluateVehicle(input(s, { now: T0 + 2 * 60 * MIN }), [member()]);
    s.known = { ...s.known!, chargingState: 'Disconnected', batteryLevel: 15 };
    expect(evaluateVehicle(input(s, { now: T0 + 20 * 60 * MIN }), [member()])).toHaveLength(1);
  });

  it('low battery is silent while plugged in, while driving, or above the threshold', () => {
    expect(evaluateVehicle(input(state({ batteryLevel: 18, chargingState: 'Stopped' })), [member()])).toHaveLength(0);
    expect(evaluateVehicle(input(state({ batteryLevel: 18 }, { activity: 'driving' })), [member()])).toHaveLength(0);
    expect(evaluateVehicle(input(state({ batteryLevel: 20 })), [member()])).toHaveLength(0);
    const strict = member('u1', (x) => { x.notifications.lowBattery.thresholdPct = 50; });
    expect(evaluateVehicle(input(state({ batteryLevel: 45 })), [strict])).toHaveLength(1);
  });

  it('left unlocked: after the configured minutes, away from home, once per episode', () => {
    const away = { lat: 11, lng: 21, locked: false };
    const s = state(away, { unlockedSinceT: T0 - 5 * MIN });
    expect(hasPendingConditions(s)).toBe(true);
    expect(evaluateVehicle(input(s), [member()])).toHaveLength(0); // only 5 minutes
    const out = evaluateVehicle(input(s, { now: T0 + 6 * MIN }), [member()]);
    expect(out.map((o) => o.type)).toEqual(['leftUnlocked']);
    expect(out[0]!.payload.body).toBe('Unlocked for 11 min.');
    expect(evaluateVehicle(input(s, { now: T0 + 30 * MIN }), [member()])).toHaveLength(0);
    // a new episode notifies again
    s.unlockedSinceT = T0 + 60 * MIN;
    expect(evaluateVehicle(input(s, { now: T0 + 75 * MIN }), [member()])).toHaveLength(1);
  });

  it('left unlocked stays quiet at home and while someone is in the car', () => {
    const home = state({ locked: false }, { unlockedSinceT: T0 - 60 * MIN });
    expect(evaluateVehicle(input(home), [member()])).toHaveLength(0);
    const occupied = state({ lat: 11, lng: 21, locked: false, userPresent: true }, { unlockedSinceT: T0 - 60 * MIN });
    expect(evaluateVehicle(input(occupied), [member()])).toHaveLength(0);
  });

  it('left open names what is open', () => {
    const s = state({ windowsOpen: true, trunkOpen: true }, { openSinceT: T0 - 12 * MIN });
    const out = evaluateVehicle(input(s), [member()]);
    expect(out.map((o) => o.type)).toEqual(['leftOpen']);
    expect(out[0]!.payload.body).toBe('A window and a trunk have been open for 12 min at Home.');
  });

  it('a notification held back by quiet hours is sent when they end', () => {
    const quiet = member('u1', (x) => { x.notifications.quietHours.enabled = true; });
    const s = state({ lat: 11, lng: 21, locked: false }, { unlockedSinceT: at(22, 30) });
    expect(evaluateVehicle(input(s, { now: at(23, 0) }), [quiet])).toHaveLength(0);
    expect(evaluateVehicle(input(s, { now: at(30, 59) }), [quiet])).toHaveLength(0);
    expect(evaluateVehicle(input(s, { now: at(31, 0) }), [quiet])).toHaveLength(1);
  });

  it('sentry off away from home is opt-in and once per stop', () => {
    const on = member('u1', (x) => { x.notifications.sentryOffAway = true; });
    const s = state({ lat: 11, lng: 21, sentryMode: false });
    expect(evaluateVehicle(input(s), [member()])).toHaveLength(0);
    const out = evaluateVehicle(input(s), [on]);
    expect(out.map((o) => o.type)).toEqual(['sentryOffAway']);
    expect(evaluateVehicle(input(s, { now: T0 + 60 * MIN }), [on])).toHaveLength(0);
    expect(evaluateVehicle(input(state({ sentryMode: false })), [on])).toHaveLength(0); // at home
    expect(evaluateVehicle(input(state({ lat: 11, lng: 21, sentryMode: true })), [on])).toHaveLength(0);
    // just parked: give the owner five minutes
    expect(evaluateVehicle(input(state({ lat: 11, lng: 21, sentryMode: false }, { parkedSinceT: T0 - 2 * MIN })), [on])).toHaveLength(0);
  });

  it('software update: available once per version, then installed', () => {
    const s = state({ softwareVersion: '2025.20.1', softwareUpdate: { status: 'available', version: '2025.26.3' } });
    const out = evaluateVehicle(input(s), [member()]);
    expect(out[0]!.payload.body).toBe('Version 2025.26.3 is ready to install.');
    expect(evaluateVehicle(input(s), [member()])).toHaveLength(0);
    const prev = s.known;
    s.known = { ...prev!, softwareVersion: '2025.26.3', softwareUpdate: undefined };
    const done = evaluateVehicle(input(s, { prevKnown: prev }), [member()]);
    expect(done[0]!.payload.title).toBe('Testcar was updated');
    expect(done[0]!.payload.body).toContain('2025.26.3');
  });

  it('tire pressure: below the user threshold, in psi for mile users, once a day', () => {
    const s = state({ tpmsBar: { fl: 2.9, fr: 2.45, rl: 2.9, rr: 2.9 } });
    const out = evaluateVehicle(input(s), [member()]);
    expect(out.map((o) => o.type)).toEqual(['tirePressure']);
    expect(out[0]!.payload.body).toBe('Front right 36 psi. Alert level is 38 psi.');
    expect(evaluateVehicle(input(s, { now: T0 + 3 * 60 * MIN }), [member()])).toHaveLength(0);
    const metric = member('u2', (x) => { x.units.distance = 'km'; });
    expect(evaluateVehicle(input(state({ tpmsBar: { fl: 2.4 } })), [metric])[0]!.payload.body).toContain('2.4 bar');
    expect(evaluateVehicle(input(state({ tpmsBar: { fl: 2.7, fr: 2.7, rl: 2.7, rr: 2.7 } })), [member()])).toHaveLength(0);
  });

  it('nothing at all when the master switch is off', () => {
    const off = member('u1', (x) => { x.notifications.enabled = false; });
    const s = state({ batteryLevel: 5, lat: 11, lng: 21, locked: false, tpmsBar: { fl: 1.5 } }, { unlockedSinceT: T0 - 60 * MIN });
    expect(evaluateVehicle(input(s, { charges: [buildCharge(chargeDraft, ctx)] }), [off])).toHaveLength(0);
  });
});

describe('scheduled notifications', () => {
  const car = { vin: FAKE_VIN, name: 'Testcar', batteryLevel: 25, ratedRangeMi: 75, pluggedIn: false, activity: 'parked', lat: 10, lng: 20 };

  it('plug-in reminder fires only at the chosen local hour', () => {
    const s = settings();
    expect(pluginReminderDue(car, s, places, at(21, 0), tz)?.body).toBe('25% (75 mi) and not plugged in.');
    expect(pluginReminderDue(car, s, places, at(20, 0), tz)).toBeUndefined();
    expect(pluginReminderDue(car, s, places, at(22, 0), tz)).toBeUndefined();
  });

  it('plug-in reminder needs: below threshold, unplugged, at home', () => {
    const s = settings();
    const t = at(21, 0);
    expect(pluginReminderDue({ ...car, batteryLevel: 30 }, s, places, t, tz)).toBeUndefined();
    expect(pluginReminderDue({ ...car, pluggedIn: true }, s, places, t, tz)).toBeUndefined();
    expect(pluginReminderDue({ ...car, pluggedIn: undefined }, s, places, t, tz)).toBeUndefined();
    expect(pluginReminderDue({ ...car, lat: 11 }, s, places, t, tz)).toBeUndefined();
    expect(pluginReminderDue({ ...car, activity: 'driving' }, s, places, t, tz)).toBeUndefined();
    // with no place marked home, anywhere counts
    expect(pluginReminderDue({ ...car, lat: 11 }, s, [], t, tz)).toBeDefined();
    const off = settings((x) => { x.notifications.pluginReminder.enabled = false; });
    expect(pluginReminderDue(car, off, places, t, tz)).toBeUndefined();
  });

  it('weekly summary is due on Sunday at 18:00 local', () => {
    // 2025-06-15 is a Sunday; 18:00 MDT is 00:00 UTC on the 16th
    expect(weeklySummaryDue(Date.UTC(2025, 5, 16, 0, 5), tz)).toBe(true);
    expect(weeklySummaryDue(Date.UTC(2025, 5, 15, 23, 5), tz)).toBe(false);
    expect(weeklySummaryDue(Date.UTC(2025, 5, 17, 0, 5), tz)).toBe(false);
  });

  it('weekly summary copy carries miles, drives, kWh and cost', () => {
    const p = weeklySummaryCopy({ miles: 212.4, drives: 23, kwh: 71.26, cost: 8.4, charges: 5 }, settings(), 1);
    expect(p.body).toBe('212 mi over 23 drives · 71.3 kWh added in 5 charges · $8.40 charging cost.');
    const one = weeklySummaryCopy({ miles: 3, drives: 1, kwh: 2, cost: 0, charges: 1 }, settings(), 2);
    expect(one.body).toBe('3 mi over 1 drive · 2 kWh added in 1 charge.');
    expect(one.title).toBe('Your week, all vehicles');
  });

  it('joinList reads naturally', () => {
    expect(joinList(['a'])).toBe('a');
    expect(joinList(['a', 'b'])).toBe('a and b');
    expect(joinList(['a', 'b', 'c'])).toBe('a, b and c');
  });
});
