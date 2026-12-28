import type { Timestamp } from 'firebase/firestore';

const cache = new Map<string, Intl.DateTimeFormat>();
function fmt(tz: string, opts: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = tz + JSON.stringify(opts);
  let f = cache.get(key);
  if (!f) {
    try {
      f = new Intl.DateTimeFormat('en-US', { timeZone: tz, ...opts });
    } catch {
      f = new Intl.DateTimeFormat('en-US', opts);
    }
    cache.set(key, f);
  }
  return f;
}

export const toDate = (t: Timestamp | Date | number | undefined | null): Date | null => {
  if (t === undefined || t === null) return null;
  if (t instanceof Date) return t;
  if (typeof t === 'number') return new Date(t);
  return typeof t.toDate === 'function' ? t.toDate() : null;
};

/** `YYYY-MM-DD` for a moment, in the household timezone. */
export function dayKey(d: Date, tz: string): string {
  const p = fmt(tz, { year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(d);
  const get = (t: string) => p.find((x) => x.type === t)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}
export const monthKey = (d: Date, tz: string): string => dayKey(d, tz).slice(0, 7);

/** "2:24 PM" */
export const clock = (d: Date, tz: string): string => fmt(tz, { hour: 'numeric', minute: '2-digit' }).format(d);
/** "2:24" for chart axes */
export const clockShort = (d: Date, tz: string): string => clock(d, tz).replace(/\s?[AP]M$/i, '');

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export const monthName = (m: number): string => MONTHS[m - 1] ?? '';
export const monthShort = (m: number): string => monthName(m).slice(0, 3);

/** "YYYY-MM" to "April 2026" */
export function monthLabel(key: string | undefined, withYear = true): string {
  if (!key) return '';
  const [y, m] = key.split('-').map(Number);
  return withYear ? `${monthName(m)} ${y}` : monthName(m);
}

export function addDays(key: string, n: number): string {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/** "Today", "Yesterday", or "Sun, Dec 27" (with the year once it is not this year). */
export function dayLabel(key: string, tz: string, now = new Date()): string {
  const today = dayKey(now, tz);
  if (key === today) return 'Today';
  if (key === addDays(today, -1)) return 'Yesterday';
  return dayFull(key, key.slice(0, 4) !== today.slice(0, 4));
}

/** "Sun, Dec 27" from a day key, independent of timezone. */
export function dayFull(key: string, withYear = false): string {
  const [y, m, d] = key.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'UTC',
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    ...(withYear ? { year: 'numeric' } : {}),
  }).format(date);
}

/** "Dec 31" or "Dec 31, 2024" */
export function dateShort(d: Date, tz: string, now = new Date()): string {
  const sameYear = dayKey(d, tz).slice(0, 4) === dayKey(now, tz).slice(0, 4);
  return fmt(tz, { month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }) }).format(d);
}

/** "29 min", "1 h 20 min" */
export function duration(seconds: number | undefined): string {
  if (seconds === undefined || !Number.isFinite(seconds)) return '';
  const mins = Math.max(0, Math.round(seconds / 60));
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m ? `${h} h ${m} min` : `${h} h`;
}

/** "just now", "3 min ago", "2 h ago", "Dec 3" */
export function ago(d: Date | null, tz: string, now = new Date()): string {
  if (!d) return '';
  const mins = Math.floor((now.getTime() - d.getTime()) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} h ago`;
  return dateShort(d, tz, now);
}

/** The instant a calendar year starts in a timezone. */
export function yearStart(year: number, tz: string): Date {
  // Guess UTC midnight, then correct by the zone's offset at that moment.
  const guess = Date.UTC(year, 0, 1);
  const p = fmt(tz, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(guess));
  const get = (t: string) => Number(p.find((x) => x.type === t)?.value ?? 0);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'));
  return new Date(guess - (asUtc - guess));
}

/** The instant a calendar day (`YYYY-MM-DD`) starts in a timezone. */
export function dayStart(day: string, tz: string): Date {
  const [y, m, d] = day.split('-').map(Number);
  const guess = Date.UTC(y, m - 1, d);
  const p = fmt(tz, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(guess));
  const get = (t: string) => Number(p.find((x) => x.type === t)?.value ?? 0);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'));
  return new Date(guess - (asUtc - guess));
}

/** Monday first, matching the stats documents (weekday 0 = Monday). */
export const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

/** "Dec 27" or "Dec 27, 2024" from a day key, independent of timezone. */
export function dayShort(key: string | undefined, withYear = false): string {
  if (!key || !/^\d{4}-\d{2}-\d{2}/.test(key)) return '';
  const [y, m, d] = key.split('-').map(Number);
  return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', ...(withYear ? { year: 'numeric' } : {}) }).format(new Date(Date.UTC(y, m - 1, d)));
}

export const hourLabel = (h: number): string => `${h % 12 === 0 ? 12 : h % 12} ${h < 12 ? 'AM' : 'PM'}`;
