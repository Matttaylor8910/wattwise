/** Argument parsing and output shaping shared by the MCP tools. */
import { Timestamp } from 'firebase-admin/firestore';
import { dayFromNumber, dayNumber } from '../stats/math';
import { regionAt } from '../stats/regions';
import type { VehicleModel } from '../types';
import { validLatLng } from '../util/geo';
import { localParts, localTimeToMs } from '../util/time';
import { round } from '../util/units';
import { ToolError, type Args } from './types';

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const p2 = (n: number): string => String(n).padStart(2, '0');

// ---------------------------------------------------------------- arguments

export function optString(args: Args, key: string, max = 120): string | undefined {
  const value = args[key];
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') throw new ToolError(`${key} must be text.`);
  const s = value.trim();
  if (s.length > max) throw new ToolError(`${key} is too long.`);
  return s === '' ? undefined : s;
}

export function reqString(args: Args, key: string, max = 120): string {
  const value = optString(args, key, max);
  if (!value) throw new ToolError(`${key} is required.`);
  return value;
}

export function optNumber(args: Args, key: string): number | undefined {
  const value = args[key];
  if (value === undefined || value === null || value === '') return undefined;
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) throw new ToolError(`${key} must be a number.`);
  return n;
}

export function optBool(args: Args, key: string): boolean {
  const value = args[key];
  return value === true || value === 'true';
}

/** A whole number from 1 to max; anything unusable falls back. */
export function limitArg(args: Args, key: string, fallback: number, max: number): number {
  const value = args[key];
  const n = typeof value === 'number' ? value : parseInt(String(value), 10);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.floor(n), max);
}

export function optDay(args: Args, key: string): string | undefined {
  const value = optString(args, key);
  if (value === undefined) return undefined;
  if (!DAY.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) {
    throw new ToolError(`${key} must be a day like 2024-06-30.`);
  }
  return value;
}

export function optMonth(args: Args, key: string): string | undefined {
  const value = optString(args, key);
  if (value === undefined) return undefined;
  if (!MONTH.test(value)) throw new ToolError(`${key} must be a month like 2024-06.`);
  return value;
}

export function optEnum<T extends string>(args: Args, key: string, allowed: readonly T[]): T | undefined {
  const value = optString(args, key);
  if (value === undefined) return undefined;
  const hit = allowed.find((a) => a === value.toLowerCase());
  if (!hit) throw new ToolError(`${key} must be one of: ${allowed.join(', ')}.`);
  return hit;
}

/** `from` and `to` (inclusive local days) as a half-open range of epoch ms. */
export function dayRange(args: Args, tz: string): { fromMs?: number; toMs?: number } {
  const from = optDay(args, 'from');
  const to = optDay(args, 'to');
  if (from && to && from > to) throw new ToolError('from must not be after to.');
  return {
    fromMs: from ? localTimeToMs(from, 0, tz) : undefined,
    toMs: to ? localTimeToMs(dayFromNumber(dayNumber(to) + 1), 0, tz) : undefined,
  };
}

export function addMonths(month: string, n: number): string {
  const total = Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7)) - 1 + n;
  return `${Math.floor(total / 12)}-${p2((total % 12) + 1)}`;
}

/** A document id as this app writes them; anything else cannot be used in a path. */
export function reqId(args: Args, key: string): string {
  const value = reqString(args, key, 64);
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new ToolError(`${key} is not a valid id.`);
  return value;
}

// ------------------------------------------------------------------ cursors

/** A position in a list ordered by start time: the exact Firestore timestamp of the last row. */
export function encodeCursor(at: unknown): string | undefined {
  if (at instanceof Timestamp) return `${at.seconds}.${at.nanoseconds}`;
  return undefined;
}

export function decodeCursor(args: Args, key = 'cursor'): Timestamp | undefined {
  const value = optString(args, key);
  if (value === undefined) return undefined;
  const m = /^(\d{1,12})\.(\d{1,9})$/.exec(value);
  if (!m) throw new ToolError('cursor is not valid. Pass the nextCursor value from the previous page unchanged.');
  return new Timestamp(Number(m[1]), Number(m[2]));
}

// ------------------------------------------------------------------- output

export function ms(v: unknown): number | undefined {
  if (v instanceof Timestamp) return v.toMillis();
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  return undefined;
}

export function n(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

export function s(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v : undefined;
}

/** Rounded, or undefined when the value is missing. */
export function r(v: unknown, digits = 0): number | undefined {
  const x = n(v);
  return x === undefined ? undefined : round(x, digits);
}

export function tempF(c: unknown): number | undefined {
  const x = n(c);
  return x === undefined ? undefined : Math.round((x * 9) / 5 + 32);
}

export function minutes(seconds: unknown): number | undefined {
  const x = n(seconds);
  return x === undefined ? undefined : Math.round(x / 60);
}

/** "2024-06-30 14:05" in the household timezone. */
export function localTime(at: unknown, tz: string): string | undefined {
  const t = ms(at);
  if (t === undefined) return undefined;
  const p = localParts(t, tz);
  return `${p.year}-${p2(p.month)}-${p2(p.day)} ${p2(p.hour)}:${p2(p.minute)}`;
}

export function localDay(at: unknown, tz: string): string | undefined {
  return localTime(at, tz)?.slice(0, 10);
}

/** Drops undefined, null and empty objects and arrays, so results carry no noise. */
export function clean<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v) && v.length === 0) continue;
    if (typeof v === 'object' && !Array.isArray(v) && Object.keys(v as object).length === 0) continue;
    out[k] = v;
  }
  return out as Partial<T>;
}

const MODEL_LABEL: Record<VehicleModel, string> = {
  models: 'Model S',
  model3: 'Model 3',
  modelx: 'Model X',
  modely: 'Model Y',
  cybertruck: 'Cybertruck',
  unknown: 'Tesla',
};

export function modelLabel(model: unknown): string {
  return MODEL_LABEL[model as VehicleModel] ?? 'Tesla';
}

export function regionName(lat: unknown, lng: unknown): string | undefined {
  if (!validLatLng(lat, lng)) return undefined;
  return regionAt(lat as number, lng as number)?.name;
}

/** One short string for where something happened: a saved place name, else coordinates with the region. */
export function whereText(place: unknown, lat: unknown, lng: unknown): string | undefined {
  const name = s(place);
  if (name) return name;
  if (!validLatLng(lat, lng)) return undefined;
  const region = regionName(lat, lng);
  const coords = `${(lat as number).toFixed(4)},${(lng as number).toFixed(4)}`;
  return region ? `${coords} (${region})` : coords;
}

/** The same, structured, for single-item results. */
export function whereObject(place: unknown, lat: unknown, lng: unknown): Record<string, unknown> | undefined {
  const out = clean({
    place: s(place),
    lat: validLatLng(lat, lng) ? round(lat as number, 5) : undefined,
    lng: validLatLng(lat, lng) ? round(lng as number, 5) : undefined,
    region: regionName(lat, lng),
  });
  return Object.keys(out).length > 0 ? out : undefined;
}
