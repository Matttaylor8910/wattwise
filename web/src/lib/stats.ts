import { monthName, monthShort } from './time';
import type { Monthly } from './types';

export interface Sum {
  driveCount: number;
  distanceMi: number;
  ratedMiUsed: number;
  chargeCount: number;
  energyAddedKwh: number;
  cost: number;
  ac: { count: number; kwh: number; cost: number };
  dc: { count: number; kwh: number; cost: number };
}

export function sum(months: Monthly[]): Sum {
  const s: Sum = { driveCount: 0, distanceMi: 0, ratedMiUsed: 0, chargeCount: 0, energyAddedKwh: 0, cost: 0, ac: { count: 0, kwh: 0, cost: 0 }, dc: { count: 0, kwh: 0, cost: 0 } };
  for (const m of months) {
    s.driveCount += m.driveCount ?? 0;
    s.distanceMi += m.distanceMi ?? 0;
    s.ratedMiUsed += m.ratedMiUsed ?? 0;
    s.chargeCount += m.chargeCount ?? 0;
    s.energyAddedKwh += m.energyAddedKwh ?? 0;
    s.cost += m.cost ?? 0;
    for (const k of ['ac', 'dc'] as const) {
      s[k].count += m[k]?.count ?? 0;
      s[k].kwh += m[k]?.kwh ?? 0;
      s[k].cost += m[k]?.cost ?? 0;
    }
  }
  return s;
}

export const inYear = (months: Monthly[], year: number | 'all' | null): Monthly[] => (year === 'all' || year === null ? months : months.filter((m) => m.year === year));

/** Average efficiency for a set of months: miles driven per rated mile used. */
export function efficiency(months: Monthly[]): number | null {
  const s = sum(months);
  return s.ratedMiUsed > 0 && s.distanceMi > 0 ? (s.distanceMi / s.ratedMiUsed) * 100 : null;
}

export interface Slot {
  key: string;
  /** Axis letter or short year. */
  label: string;
  /** "October" or "2025" */
  name: string;
  months: Monthly[];
  current: boolean;
}

/**
 * The bars of a by-month chart for one year (first month with any data through the last, or through
 * the current month this year), or one bar per year for "all time". Months with no data stay in as empty slots.
 */
export function slots(months: Monthly[], year: number | 'all', currentMonth: string): Slot[] {
  if (year === 'all') {
    const years = [...new Set(months.map((m) => m.year))].sort((a, b) => a - b);
    if (!years.length) return [];
    const out: Slot[] = [];
    for (let y = years[0]; y <= years[years.length - 1]; y++) {
      out.push({ key: String(y), label: years.length > 6 ? `'${String(y).slice(2)}` : String(y), name: String(y), months: months.filter((m) => m.year === y), current: String(y) === currentMonth.slice(0, 4) });
    }
    return out;
  }
  const mine = months.filter((m) => m.year === year);
  if (!mine.length) return [];
  const firstM = Number(mine[0].month.slice(5));
  let lastM = Number(mine[mine.length - 1].month.slice(5));
  if (String(year) === currentMonth.slice(0, 4)) lastM = Math.max(lastM, Number(currentMonth.slice(5)));
  const from = firstM;
  const out: Slot[] = [];
  for (let m = from; m <= lastM; m++) {
    const key = `${year}-${String(m).padStart(2, '0')}`;
    out.push({ key, label: monthShort(m)[0], name: monthName(m), months: mine.filter((x) => x.month === key), current: key === currentMonth });
  }
  return out;
}

/** "Nothing was recorded from March to May." for runs of empty slots between slots that have data. */
export function gapNote(all: Slot[], has: (s: Slot) => boolean): string | null {
  const first = all.findIndex(has);
  const last = all.length - 1 - [...all].reverse().findIndex(has);
  if (first < 0) return null;
  const runs: string[] = [];
  let start = -1;
  for (let i = first; i <= last; i++) {
    const empty = !has(all[i]);
    if (empty && start < 0) start = i;
    if (!empty && start >= 0) {
      runs.push(start === i - 1 ? `in ${all[start].name}` : `from ${all[start].name} to ${all[i - 1].name}`);
      start = -1;
    }
  }
  if (!runs.length) return null;
  return `Nothing was recorded ${runs.join(' or ').replace(/ or (?=.* or )/g, ', ')}.`;
}
