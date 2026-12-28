export function round(x: number, dp: number): number {
  const f = 10 ** dp;
  const r = Math.round((x + Number.EPSILON * Math.sign(x)) * f) / f;
  return r === 0 ? 0 : r; // no negative zero
}

export function median(xs: readonly number[]): number {
  if (xs.length === 0) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

export function mean(xs: readonly number[]): number {
  if (xs.length === 0) return NaN;
  let t = 0;
  for (const x of xs) t += x;
  return t / xs.length;
}

/** At most `max` indices spread evenly over 0..n-1, always including the first and last. */
export function pickIndices(n: number, max: number): number[] {
  if (n <= 0) return [];
  if (max < 2) return [0];
  if (n <= max) return Array.from({ length: n }, (_, i) => i);
  const out: number[] = [];
  for (let k = 0; k < max; k++) out.push(Math.round((k * (n - 1)) / (max - 1)));
  return out;
}

export function quantiles(xs: readonly number[], ps: readonly number[]): number[] {
  const s = [...xs].sort((a, b) => a - b);
  return ps.map((p) => (s.length ? s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]! : NaN));
}

/** Per-drop-reason counters. */
export class Tally {
  readonly counts = new Map<string, number>();
  add(key: string, n = 1): void {
    if (n) this.counts.set(key, (this.counts.get(key) ?? 0) + n);
  }
  get(key: string): number {
    return this.counts.get(key) ?? 0;
  }
  entries(): Array<[string, number]> {
    return [...this.counts.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }
}
