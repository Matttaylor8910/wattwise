/** Unit conversions. The contract stores miles, Celsius, kW, kWh and bar. */

export const KM_PER_MI = 1.609344;
export const PSI_PER_BAR = 14.5037738;

export const fToC = (f: number): number => ((f - 32) * 5) / 9;
export const cToF = (c: number): number => (c * 9) / 5 + 32;
export const psiToBar = (psi: number): number => psi / PSI_PER_BAR;
export const barToPsi = (bar: number): number => bar * PSI_PER_BAR;
export const kmToMi = (km: number): number => km / KM_PER_MI;
export const miToKm = (mi: number): number => mi * KM_PER_MI;

export function round(n: number, digits = 0): number {
  const f = 10 ** digits;
  return Math.round((n + Number.EPSILON) * f) / f;
}

/** A finite number, or undefined for null / NaN / non-numbers / Tesla's "<invalid>". */
export function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

export function str(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const s = v.trim();
  return s === '' || s === '<invalid>' ? undefined : s;
}

export function bool(v: unknown): boolean | undefined {
  return typeof v === 'boolean' ? v : undefined;
}

export function fmtDistance(mi: number, unit: 'mi' | 'km'): string {
  const v = unit === 'km' ? miToKm(mi) : mi;
  return `${v >= 100 ? Math.round(v) : round(v, 1)} ${unit}`;
}

export function fmtTemp(c: number, unit: 'F' | 'C'): string {
  return `${Math.round(unit === 'F' ? cToF(c) : c)}°${unit}`;
}

export function fmtUsd(n: number): string {
  return `$${n.toFixed(2)}`;
}

export function fmtDuration(seconds: number): string {
  const m = Math.max(0, Math.round(seconds / 60));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  const r = m % 60;
  return r === 0 ? `${h} h` : `${h} h ${r} min`;
}

/** Only the last four characters of a VIN ever reach the logs. */
export function vinTail(vin: string): string {
  return `…${vin.slice(-4)}`;
}
