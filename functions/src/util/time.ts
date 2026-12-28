/** Household-timezone bucketing. Uses Intl so DST and offsets come from ICU. */

export interface LocalParts {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number; // 0-23
  minute: number;
  /** 0 = Sunday */
  weekday: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
    });
    formatters.set(tz, f);
  }
  return f;
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function isValidTimeZone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || tz === '') return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function localParts(ms: number, tz: string): LocalParts {
  const out: Record<string, string> = {};
  for (const p of formatter(tz).formatToParts(new Date(ms))) out[p.type] = p.value;
  return {
    year: Number(out.year),
    month: Number(out.month),
    day: Number(out.day),
    hour: Number(out.hour) % 24,
    minute: Number(out.minute),
    weekday: WEEKDAYS.indexOf(out.weekday ?? 'Sun'),
  };
}

const p2 = (n: number): string => String(n).padStart(2, '0');

export interface Buckets {
  day: string;
  month: string;
  year: number;
}

export function buckets(ms: number, tz: string): Buckets {
  const p = localParts(ms, tz);
  return {
    day: `${p.year}-${p2(p.month)}-${p2(p.day)}`,
    month: `${p.year}-${p2(p.month)}`,
    year: p.year,
  };
}

export function dayKey(ms: number, tz: string): string {
  return buckets(ms, tz).day;
}

export function monthKey(ms: number, tz: string): string {
  return buckets(ms, tz).month;
}

/** Days in the local month that contains `ms`. */
export function daysInMonth(ms: number, tz: string): number {
  const p = localParts(ms, tz);
  return new Date(Date.UTC(p.year, p.month, 0)).getUTCDate();
}

/** Fraction of the local month elapsed at `ms`, 0..1. */
export function monthFraction(ms: number, tz: string): number {
  const p = localParts(ms, tz);
  const total = daysInMonth(ms, tz);
  return Math.min(1, (p.day - 1 + (p.hour + p.minute / 60) / 24) / total);
}

/**
 * True when `hour` falls inside quiet hours [start, end). The window may wrap
 * midnight (22 to 7). Equal start and end means no quiet time.
 */
export function inQuietHours(hour: number, startHour: number, endHour: number): boolean {
  if (startHour === endHour) return false;
  return startHour < endHour
    ? hour >= startHour && hour < endHour
    : hour >= startHour || hour < endHour;
}

/**
 * Epoch ms of `hour`:00 local time on a `YYYY-MM-DD` day. For an hour skipped by
 * a DST change the result lands just after the jump; for a repeated hour, on one of the two.
 */
export function localTimeToMs(day: string, hour: number, tz: string): number {
  const y = Number(day.slice(0, 4));
  const m = Number(day.slice(5, 7));
  const d = Number(day.slice(8, 10));
  const want = Date.UTC(y, m - 1, d, hour);
  let t = want;
  for (let i = 0; i < 3; i++) {
    const p = localParts(t, tz);
    const diff = want - Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
    if (diff === 0) break;
    t += diff;
  }
  return t;
}
