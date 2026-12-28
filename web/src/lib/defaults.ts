import type { AppConfig, Settings } from './types';

/** Must stay identical to DEFAULT_SETTINGS in functions (see docs/ARCHITECTURE.md). */
export const DEFAULT_SETTINGS: Settings = {
  units: { distance: 'mi', temperature: 'F' },
  notifications: {
    enabled: true,
    chargeComplete: true,
    chargeStarted: false,
    chargeInterrupted: true,
    lowBattery: { enabled: true, thresholdPct: 20 },
    pluginReminder: { enabled: true, thresholdPct: 30, hour: 21 },
    driveSummary: false,
    leftUnlocked: { enabled: true, minutes: 10 },
    leftOpen: { enabled: true, minutes: 10 },
    sentryOffAway: false,
    softwareUpdate: true,
    tirePressure: { enabled: true, lowBar: 2.6 },
    weeklySummary: true,
    monthlyCost: true,
    quietHours: { enabled: false, startHour: 22, endHour: 7 },
  },
  budgetUsd: 4,
  comparison: { mpg: 27.2, gasPricePerGal: 3.32, gridKgPerKwh: 0.348, chargeLossPct: 10 },
};

export const DEFAULT_CONFIG: AppConfig = { timezone: 'America/Boise', currency: 'USD' };

export const VAPID_PUBLIC_KEY =
  'BPvJk8KeNS5ODlcR4U0geZlRUytaACIlfTIdpKP46JJi9ywYNWl_XlNrUCKEjDrjq8PZl7xyKjW55kjQmnpCpp4';

type Plain = Record<string, unknown>;
const isPlain = (v: unknown): v is Plain => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Deep-merges stored settings over the defaults, so a missing key always means the default. */
export function withDefaults<T>(defaults: T, stored: unknown): T {
  if (!isPlain(defaults) || !isPlain(stored)) return (stored === undefined || stored === null ? defaults : stored) as T;
  const out: Plain = { ...defaults };
  for (const [k, v] of Object.entries(stored)) {
    if (v === undefined || v === null) continue;
    const d = (defaults as Plain)[k];
    if (isPlain(d)) out[k] = isPlain(v) ? withDefaults(d, v) : d;
    else if (d === undefined || typeof d === typeof v) out[k] = v;
  }
  return out as T;
}
