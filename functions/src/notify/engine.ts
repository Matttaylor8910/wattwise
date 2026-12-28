/**
 * Notification decisions. Pure: given what the poller just learned and each
 * member's settings, decide what to send and record markers so nothing is
 * sent twice. Sending lives in notify/send.ts.
 */
import {
  DEFAULT_SETTINGS,
  type BuiltCharge,
  type BuiltDrive,
  type Effect,
  type NotificationSettings,
  type NotificationType,
  type Place,
  type PollState,
  type PushPayload,
  type Sample,
  type UserSettings,
} from '../types';
import { matchPlace } from '../util/geo';
import { inQuietHours, localParts } from '../util/time';
import { barToPsi, fmtDistance, fmtDuration, fmtUsd, round } from '../util/units';

export interface Member {
  uid: string;
  settings: UserSettings;
}

export interface Outgoing {
  uid: string;
  type: NotificationType;
  vin?: string;
  payload: PushPayload;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === 'object' && !Array.isArray(v);

function mergeDefaults<T>(defaults: T, raw: unknown): T {
  if (!isObj(defaults)) {
    return typeof raw === typeof defaults && raw !== null && !(typeof raw === 'number' && !Number.isFinite(raw))
      ? (raw as T)
      : defaults;
  }
  const out: Obj = {};
  const src = isObj(raw) ? raw : {};
  for (const [k, v] of Object.entries(defaults)) out[k] = mergeDefaults(v, src[k]);
  return out as T;
}

/** Stored settings with every missing or malformed key replaced by its default. */
export function resolveSettings(raw: unknown): UserSettings {
  const merged = mergeDefaults(DEFAULT_SETTINGS, raw);
  const src = isObj(raw) ? raw : {};
  if (typeof src.defaultVin === 'string') merged.defaultVin = src.defaultVin;
  if (merged.units.distance !== 'mi' && merged.units.distance !== 'km') merged.units.distance = 'mi';
  if (merged.units.temperature !== 'F' && merged.units.temperature !== 'C') merged.units.temperature = 'F';
  return merged;
}

function typeEnabled(n: NotificationSettings, type: NotificationType): boolean {
  switch (type) {
    case 'test':
    case 'linkExpired':
      return true;
    case 'chargeComplete':
    case 'chargeStarted':
    case 'chargeInterrupted':
    case 'driveSummary':
    case 'sentryOffAway':
    case 'softwareUpdate':
    case 'weeklySummary':
    case 'monthlyCost':
      return n[type];
    case 'lowBattery':
    case 'pluginReminder':
    case 'leftUnlocked':
    case 'leftOpen':
    case 'tirePressure':
      return n[type].enabled;
  }
}

/** Master switch, the type's own switch, and quiet hours in the household timezone. */
export function allowed(settings: UserSettings, type: NotificationType, now: number, tz: string): boolean {
  const n = settings.notifications;
  if (type === 'test') return true;
  if (!n.enabled || !typeEnabled(n, type)) return false;
  if (n.quietHours.enabled) {
    const hour = localParts(now, tz).hour;
    if (inQuietHours(hour, n.quietHours.startHour, n.quietHours.endHour)) return false;
  }
  return true;
}

/**
 * De-duplication. Returns true (and records the marker) when `key` has not
 * been notified for this user, vehicle and type, and the cooldown has passed.
 */
export function claim(
  s: PollState,
  uid: string,
  type: NotificationType,
  key: string,
  now: number,
  cooldownMs = 0,
): boolean {
  const mine = (s.marks[uid] ??= {});
  const m = mine[type];
  if (m && (m.k === key || now - m.at < cooldownMs)) return false;
  mine[type] = { k: key, at: now };
  return true;
}

function release(s: PollState, uid: string, type: NotificationType): void {
  const mine = s.marks[uid];
  if (mine && mine[type]) delete mine[type];
}

const HOUR = 3600_000;

export interface VehicleNotifyInput {
  vin: string;
  name: string;
  now: number;
  timezone: string;
  /** State after this tick. Markers are written into it. */
  state: PollState;
  prevKnown?: Sample;
  places: readonly Place[];
  effects: readonly Effect[];
  drives: readonly BuiltDrive[];
  charges: readonly BuiltCharge[];
}

function pct(v: number | undefined): string {
  return v === undefined ? '?' : `${Math.round(v)}%`;
}

function pressure(bar: number, settings: UserSettings): string {
  return settings.units.distance === 'mi' ? `${Math.round(barToPsi(bar))} psi` : `${round(bar, 1)} bar`;
}

export function chargeCompleteCopy(name: string, vin: string, c: BuiltCharge, st: UserSettings): PushPayload {
  const d = c.doc;
  const bits = [`Added ${round(d.energyAddedKwh, 1)} kWh in ${fmtDuration(d.durationS)}`];
  if (d.cost !== undefined) bits.push(fmtUsd(d.cost));
  const range = d.endRangeMi !== undefined ? ` (${fmtDistance(d.endRangeMi, st.units.distance)})` : '';
  return {
    title: `${name} finished charging`,
    body: `Now at ${pct(d.endBattery)}${range}. ${bits.join(' · ')}.`,
    tag: `charge-${vin}`,
    url: `/charging/${vin}/${c.id}`,
  };
}

export function driveSummaryCopy(name: string, vin: string, b: BuiltDrive, st: UserSettings): PushPayload {
  const d = b.doc;
  const bits = [`${fmtDistance(d.distanceMi, st.units.distance)} in ${fmtDuration(d.durationS)}`];
  if (d.efficiencyPct !== undefined) bits.push(`${Math.round(d.efficiencyPct)}% efficiency`);
  bits.push(`${pct(d.startBattery)} → ${pct(d.endBattery)}`);
  return {
    title: d.endPlace ? `${name} arrived at ${d.endPlace}` : `${name} finished a drive`,
    body: bits.join(' · '),
    tag: `drive-${vin}`,
    url: `/drives/${vin}/${b.id}`,
  };
}

/**
 * Everything tied to one vehicle's tick. Mutates `input.state.marks`.
 */
export function evaluateVehicle(input: VehicleNotifyInput, members: readonly Member[]): Outgoing[] {
  const { vin, name, now, timezone: tz, state: s, places } = input;
  const k = s.known;
  const out: Outgoing[] = [];
  const parked = s.activity === 'parked' || s.activity === 'asleep';
  const here = k ? matchPlace(k.lat, k.lng, places) : undefined;
  const atHome = here?.isHome === true;

  for (const m of members) {
    const st = m.settings;
    const n = st.notifications;
    const send = (type: NotificationType, payload: PushPayload): void => {
      out.push({ uid: m.uid, type, vin, payload });
    };
    const ok = (type: NotificationType): boolean => allowed(st, type, now, tz);

    // ---- events
    for (const e of input.effects) {
      if (e.kind !== 'chargeStarted' || !ok('chargeStarted')) continue;
      if (!claim(s, m.uid, 'chargeStarted', String(e.t), now)) continue;
      const bits: string[] = [];
      if (e.powerKw) bits.push(`${Math.round(e.powerKw)} kW`);
      if (e.minutesToFull && e.limit) bits.push(`about ${fmtDuration(e.minutesToFull * 60)} to ${e.limit}%`);
      send('chargeStarted', {
        title: `${name} started ${e.dc ? 'fast charging' : 'charging'}`,
        body: `At ${pct(e.battery)}${bits.length ? ` · ${bits.join(' · ')}` : ''}.`,
        tag: `charge-${vin}`,
        url: '/',
      });
    }

    for (const c of input.charges) {
      const d = c.doc;
      const limit = d.chargeLimitSoc ?? 100;
      const reachedLimit = d.endBattery >= limit - 1;
      const complete = c.endReason === 'Complete' || (c.endReason === 'asleep' && reachedLimit);
      const interrupted = (c.endReason === 'Stopped' || c.endReason === 'NoPower') && d.endBattery < limit - 2;
      if (complete && ok('chargeComplete') && claim(s, m.uid, 'chargeComplete', c.id, now)) {
        send('chargeComplete', chargeCompleteCopy(name, vin, c, st));
      } else if (interrupted && ok('chargeInterrupted') && claim(s, m.uid, 'chargeInterrupted', c.id, now)) {
        const why = c.endReason === 'NoPower' ? 'The charger lost power' : 'Charging stopped';
        send('chargeInterrupted', {
          title: `${name} stopped charging early`,
          body: `${why} at ${pct(d.endBattery)}, short of the ${limit}% limit. Added ${round(d.energyAddedKwh, 1)} kWh.`,
          tag: `charge-${vin}`,
          url: `/charging/${vin}/${c.id}`,
        });
      }
    }

    for (const b of input.drives) {
      if (ok('driveSummary') && claim(s, m.uid, 'driveSummary', b.id, now)) {
        send('driveSummary', driveSummaryCopy(name, vin, b, st));
      }
    }

    if (!k) continue;

    // ---- conditions
    const battery = k.batteryLevel;
    const unplugged = k.chargingState === 'Disconnected';
    if (battery !== undefined) {
      const low = parked && unplugged && battery < n.lowBattery.thresholdPct;
      if (low) {
        if (ok('lowBattery') && claim(s, m.uid, 'lowBattery', 'low', now, 12 * HOUR)) {
          const range = k.ratedRangeMi !== undefined ? ` (${fmtDistance(k.ratedRangeMi, st.units.distance)})` : '';
          send('lowBattery', {
            title: `${name} battery is low`,
            body: `${pct(battery)}${range} and not plugged in.`,
            tag: `battery-${vin}`,
            url: '/',
          });
        }
      } else if (!unplugged || battery >= n.lowBattery.thresholdPct + 2) {
        release(s, m.uid, 'lowBattery');
      }
    }

    if (
      parked &&
      s.unlockedSinceT !== undefined &&
      k.userPresent !== true &&
      !atHome &&
      now - s.unlockedSinceT >= n.leftUnlocked.minutes * 60_000 &&
      ok('leftUnlocked') &&
      claim(s, m.uid, 'leftUnlocked', String(s.unlockedSinceT), now)
    ) {
      const mins = Math.round((now - s.unlockedSinceT) / 60_000);
      send('leftUnlocked', {
        title: `${name} is unlocked`,
        body: `Unlocked for ${mins} min${here ? ` at ${here.name}` : ''}.`,
        tag: `unlocked-${vin}`,
        url: '/',
      });
    }

    if (
      parked &&
      s.openSinceT !== undefined &&
      k.userPresent !== true &&
      now - s.openSinceT >= n.leftOpen.minutes * 60_000 &&
      ok('leftOpen') &&
      claim(s, m.uid, 'leftOpen', String(s.openSinceT), now)
    ) {
      const what = [k.doorsOpen ? 'a door' : '', k.windowsOpen ? 'a window' : '', k.trunkOpen ? 'a trunk' : ''].filter(Boolean);
      const mins = Math.round((now - s.openSinceT) / 60_000);
      send('leftOpen', {
        title: `${name} was left open`,
        body: `${capitalize(joinList(what))} ${what.length > 1 ? 'have' : 'has'} been open for ${mins} min${here ? ` at ${here.name}` : ''}.`,
        tag: `open-${vin}`,
        url: '/',
      });
    }

    if (
      parked &&
      k.sentryMode === false &&
      k.userPresent !== true &&
      k.lat !== undefined &&
      k.lng !== undefined &&
      !atHome &&
      s.parkedSinceT !== undefined &&
      now - s.parkedSinceT >= 5 * 60_000 &&
      ok('sentryOffAway') &&
      claim(s, m.uid, 'sentryOffAway', String(s.parkedSinceT), now)
    ) {
      send('sentryOffAway', {
        title: `Sentry Mode is off on ${name}`,
        body: `Parked ${here ? `at ${here.name}` : 'away from home'} without Sentry Mode.`,
        tag: `sentry-${vin}`,
        url: '/',
      });
    }

    const su = k.softwareUpdate;
    if (su?.status === 'available' && ok('softwareUpdate')) {
      if (claim(s, m.uid, 'softwareUpdate', `available:${su.version ?? ''}`, now)) {
        send('softwareUpdate', {
          title: `Software update for ${name}`,
          body: su.version ? `Version ${su.version} is ready to install.` : 'An update is ready to install.',
          tag: `software-${vin}`,
          url: '/',
        });
      }
    } else if (
      k.softwareVersion !== undefined &&
      input.prevKnown?.softwareVersion !== undefined &&
      input.prevKnown.softwareVersion !== k.softwareVersion &&
      ok('softwareUpdate') &&
      claim(s, m.uid, 'softwareUpdate', `installed:${k.softwareVersion}`, now)
    ) {
      send('softwareUpdate', {
        title: `${name} was updated`,
        body: `Now running ${k.softwareVersion} (was ${input.prevKnown.softwareVersion}).`,
        tag: `software-${vin}`,
        url: '/',
      });
    }

    if (k.tpmsBar) {
      const names: Record<string, string> = { fl: 'front left', fr: 'front right', rl: 'rear left', rr: 'rear right' };
      const entries = Object.entries(k.tpmsBar).filter((e): e is [string, number] => typeof e[1] === 'number');
      const lows = entries.filter(([, v]) => v < n.tirePressure.lowBar);
      if (lows.length > 0) {
        if (ok('tirePressure') && claim(s, m.uid, 'tirePressure', 'low', now, 24 * HOUR)) {
          send('tirePressure', {
            title: `Low tire pressure on ${name}`,
            body: `${capitalize(joinList(lows.map(([key, v]) => `${names[key] ?? key} ${pressure(v, st)}`)))}. Alert level is ${pressure(n.tirePressure.lowBar, st)}.`,
            tag: `tires-${vin}`,
            url: '/',
          });
        }
      } else if (entries.length > 0 && entries.every(([, v]) => v >= n.tirePressure.lowBar + 0.1)) {
        release(s, m.uid, 'tirePressure');
      }
    }
  }
  return out;
}

export function joinList(items: string[]): string {
  if (items.length <= 1) return items[0] ?? '';
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** True when timed conditions are pending, so the engine must run even on a quiet tick. */
export function hasPendingConditions(s: PollState): boolean {
  return s.unlockedSinceT !== undefined || s.openSinceT !== undefined;
}

// ------------------------------------------------------------ scheduled types

export interface PluginCandidate {
  vin: string;
  name: string;
  batteryLevel?: number;
  ratedRangeMi?: number;
  pluggedIn?: boolean;
  activity?: string;
  lat?: number;
  lng?: number;
}

/**
 * Plug-in reminder, checked hourly: at the user's chosen hour, a car that is
 * parked at home (or anywhere, when no place is marked home), unplugged and
 * below the threshold.
 */
export function pluginReminderDue(
  v: PluginCandidate,
  st: UserSettings,
  places: readonly Place[],
  now: number,
  tz: string,
): PushPayload | undefined {
  const cfg = st.notifications.pluginReminder;
  if (!allowed(st, 'pluginReminder', now, tz)) return undefined;
  if (localParts(now, tz).hour !== cfg.hour) return undefined;
  if (v.batteryLevel === undefined || v.batteryLevel >= cfg.thresholdPct) return undefined;
  if (v.pluggedIn !== false) return undefined;
  if (v.activity === 'driving' || v.activity === 'charging') return undefined;
  const homes = places.filter((p) => p.isHome);
  if (homes.length > 0) {
    const here = matchPlace(v.lat, v.lng, homes);
    if (!here) return undefined;
  }
  const range = v.ratedRangeMi !== undefined ? ` (${fmtDistance(v.ratedRangeMi, st.units.distance)})` : '';
  return {
    title: `Plug in ${v.name}`,
    body: `${pct(v.batteryLevel)}${range} and not plugged in.`,
    tag: `plugin-${v.vin}`,
    url: '/',
  };
}

export interface WeekTotals {
  miles: number;
  drives: number;
  kwh: number;
  cost: number;
  charges: number;
}

export function weeklySummaryCopy(t: WeekTotals, st: UserSettings, vehicleCount: number): PushPayload {
  const bits = [
    `${fmtDistance(t.miles, st.units.distance)} over ${t.drives} ${t.drives === 1 ? 'drive' : 'drives'}`,
    `${round(t.kwh, 1)} kWh added in ${t.charges} ${t.charges === 1 ? 'charge' : 'charges'}`,
  ];
  if (t.cost > 0) bits.push(`${fmtUsd(t.cost)} charging cost`);
  return {
    title: vehicleCount > 1 ? 'Your week, all vehicles' : 'Your week in the car',
    body: `${bits.join(' · ')}.`,
    tag: 'weekly-summary',
    url: '/',
  };
}

/** Sunday 18:00 local. */
export function weeklySummaryDue(now: number, tz: string): boolean {
  const p = localParts(now, tz);
  return p.weekday === 0 && p.hour === 18;
}
