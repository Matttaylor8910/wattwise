import type { Settings } from './types';

export type Units = Settings['units'];

const KM = 1.609344;

const nf = (digits: number) => new Intl.NumberFormat('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
const nf0 = nf(0);
const nf1 = nf(1);
const nf2 = nf(2);

export const int = (n: number | undefined): string => (n === undefined || !Number.isFinite(n) ? '--' : nf0.format(Math.round(n)));
export const one = (n: number | undefined): string => (n === undefined || !Number.isFinite(n) ? '--' : nf1.format(n));

export function money(n: number | undefined): string {
  if (n === undefined || !Number.isFinite(n)) return '--';
  return '$' + nf2.format(n);
}
/** Whole dollars for axis notes: "$114" */
export const moneyRound = (n: number): string => '$' + nf0.format(Math.round(n));

/** Everything that depends on the person's unit settings. Data is stored in miles and Celsius. */
export function formatters(u: Units) {
  const km = u.distance === 'km';
  const dU = km ? 'km' : 'mi';
  const conv = (mi: number) => (km ? mi * KM : mi);
  const defined = (n: number | undefined): n is number => n !== undefined && n !== null && Number.isFinite(n);
  return {
    km,
    dU,
    speedU: km ? 'km/h' : 'mph',
    conv,
    /** Whole distance: "16,907" */
    dist: (mi: number | undefined) => (defined(mi) ? nf0.format(Math.round(conv(mi))) : '--'),
    /** A drive's distance with its unit. Odometers are coarse, so a zero means a short shuffle, not nothing. */
    trip: (mi: number | undefined) => (!defined(mi) ? '--' : mi <= 0 ? `under ${km ? '1 km' : '0.5 mi'}` : `${nf1.format(conv(mi))} ${dU}`),
    /** One decimal: "19.8" */
    dist1: (mi: number | undefined) => (defined(mi) ? nf1.format(conv(mi)) : '--'),
    speed: (mph: number | undefined) => (defined(mph) ? nf0.format(Math.round(conv(mph))) : '--'),
    /** "36°F" */
    temp: (c: number | undefined) =>
      defined(c) ? `${Math.round(u.temperature === 'F' ? (c * 9) / 5 + 32 : c)}°${u.temperature}` : '--',
    /** Tire pressure follows the distance unit: psi with miles, bar with kilometers. */
    pressure: (bar: number | undefined) => (defined(bar) ? (km ? nf1.format(bar) : nf0.format(Math.round(bar * 14.5038))) : '--'),
    pressureU: km ? 'bar' : 'psi',
    /** Cost per distance in cents: "3.2¢" */
    centsPer: (cost: number, mi: number) => (mi > 0 && cost > 0 ? nf1.format((cost / conv(mi)) * 100) + '¢' : '--'),
  };
}
export type Fmt = ReturnType<typeof formatters>;

export const MODEL_NAMES: Record<string, string> = {
  models: 'Model S',
  model3: 'Model 3',
  modelx: 'Model X',
  modely: 'Model Y',
  cybertruck: 'Cybertruck',
  unknown: 'Tesla',
};

/** "Home to Work", "from Home", "to Work", or null when neither end has a name. */
export function placeLine(start?: string, end?: string): string | null {
  if (start && end) return start === end ? `around ${start}` : `${start} to ${end}`;
  if (start) return `from ${start}`;
  if (end) return `to ${end}`;
  return null;
}
