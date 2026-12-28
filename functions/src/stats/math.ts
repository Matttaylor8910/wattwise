/** Small numeric and calendar helpers for the stats builder. Pure. */

export function quantile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return NaN;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

export function median(values: readonly number[]): number {
  return quantile([...values].sort((a, b) => a - b), 0.5);
}

export interface Fit {
  slope: number;
  intercept: number;
  /** Standard error of the fitted mean at x. */
  seAt(x: number): number;
  n: number;
}

/** Ordinary least squares, y = intercept + slope * x. Undefined when x has no spread. */
export function linearFit(xs: readonly number[], ys: readonly number[]): Fit | undefined {
  const n = Math.min(xs.length, ys.length);
  if (n < 3) return undefined;
  let mx = 0;
  let my = 0;
  for (let i = 0; i < n; i++) {
    mx += xs[i]!;
    my += ys[i]!;
  }
  mx /= n;
  my /= n;
  let sxx = 0;
  let sxy = 0;
  for (let i = 0; i < n; i++) {
    sxx += (xs[i]! - mx) ** 2;
    sxy += (xs[i]! - mx) * (ys[i]! - my);
  }
  if (sxx === 0) return undefined;
  const slope = sxy / sxx;
  const intercept = my - slope * mx;
  let sse = 0;
  for (let i = 0; i < n; i++) sse += (ys[i]! - intercept - slope * xs[i]!) ** 2;
  const s = Math.sqrt(sse / (n - 2));
  return { slope, intercept, n, seAt: (x) => s * Math.sqrt(1 / n + (x - mx) ** 2 / sxx) };
}

const DAY_MS = 86_400_000;

/** Days since 1970-01-01 of a `YYYY-MM-DD` key (calendar arithmetic, no timezone involved). */
export function dayNumber(day: string): number {
  return Math.round(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10))) / DAY_MS);
}

export function dayFromNumber(n: number): string {
  return new Date(n * DAY_MS).toISOString().slice(0, 10);
}

/** The Monday on or before `day`. */
export function weekStart(day: string): string {
  const n = dayNumber(day);
  // 1970-01-01 was a Thursday: day number 4 is the first Monday.
  return dayFromNumber(n - ((((n - 4) % 7) + 7) % 7));
}

/** 0 = Monday ... 6 = Sunday. */
export function weekdayOf(day: string): number {
  return (((dayNumber(day) - 4) % 7) + 7) % 7;
}

export function sum<T>(items: readonly T[], f: (item: T) => number): number {
  let total = 0;
  for (const item of items) total += f(item);
  return total;
}

/** Sets `obj[key]` unless the value is undefined, NaN or infinite. */
export function setNum<T extends object, K extends keyof T>(obj: T, key: K, value: number | undefined): void {
  if (value !== undefined && Number.isFinite(value)) obj[key] = value as T[K];
}
