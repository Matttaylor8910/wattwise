import { decodePolyline } from './geo.ts';
import type { ChargeDoc, DriveDoc, MonthlyDoc, RouteBundleDoc, VehicleImportFields } from './types.ts';

// Runtime checks against docs/ARCHITECTURE.md. Each returns a list of problems
// (empty when the document is fine); the importer refuses to write if any exist.

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MONTH = /^\d{4}-\d{2}$/;
const fin = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const optFin = (x: unknown) => x === undefined || fin(x);

function noBadValues(v: unknown, path: string, errs: string[]): void {
  if (v === undefined) errs.push(`${path} is undefined`);
  else if (typeof v === 'number' && !Number.isFinite(v)) errs.push(`${path} is not finite`);
  else if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) errs.push(`${path} is an invalid date`);
  } else if (Array.isArray(v)) v.forEach((x, i) => noBadValues(x, `${path}[${i}]`, errs));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) noBadValues(x, `${path}.${k}`, errs);
}

function checkCommon(d: DriveDoc | ChargeDoc, errs: string[]): void {
  if (!(d.startAt instanceof Date) || !(d.endAt instanceof Date)) errs.push('startAt/endAt must be dates');
  else {
    if (d.endAt.getTime() < d.startAt.getTime()) errs.push('endAt before startAt');
    if (Math.abs(d.endAt.getTime() - d.startAt.getTime() - d.durationS * 1000) > 1000) errs.push('durationS does not match startAt/endAt');
    const y = d.startAt.getUTCFullYear();
    if (y < 2012 || y > 2100) errs.push('startAt year out of range');
  }
  if (!Number.isInteger(d.durationS) || d.durationS < 0 || d.durationS > 14 * 86400) errs.push('durationS out of range');
  if (!DAY.test(d.day)) errs.push('day format');
  if (!MONTH.test(d.month) || !d.day.startsWith(d.month)) errs.push('month format');
  if (d.year !== Number(d.month.slice(0, 4))) errs.push('year does not match month');
  for (const k of ['startBattery', 'endBattery'] as const) if (!fin(d[k]) || d[k] < 0 || d[k] > 100) errs.push(`${k} out of range`);
  for (const k of ['startRangeMi', 'endRangeMi'] as const) if (!optFin(d[k]) || (d[k] !== undefined && (d[k]! <= 0 || d[k]! > 1000))) errs.push(`${k} out of range`);
  if (d.source !== 'teslascope' || !/^\d+$/.test(d.sourceId)) errs.push('source/sourceId');
}

function checkLatLng(lat: number | undefined, lng: number | undefined, name: string, errs: string[]): void {
  if ((lat === undefined) !== (lng === undefined)) errs.push(`${name}: lat and lng must come together`);
  if (lat !== undefined && (!fin(lat) || Math.abs(lat) > 90)) errs.push(`${name}: lat out of range`);
  if (lng !== undefined && (!fin(lng) || Math.abs(lng) > 180)) errs.push(`${name}: lng out of range`);
}

function checkSeries(s: Record<string, number[]> | undefined, required: string[], durationS: number, errs: string[]): void {
  if (!s) return;
  const n = s['t']?.length ?? 0;
  if (n < 2 || n > 240) errs.push(`series length ${n}`);
  for (const k of Object.keys(s)) {
    const a = s[k]!;
    if (!Array.isArray(a) || a.length !== n) errs.push(`series.${k} length differs`);
    else if (!a.every(fin)) errs.push(`series.${k} has non-numbers`);
  }
  for (const k of required) if (!s[k]) errs.push(`series.${k} missing`);
  const t = s['t'] ?? [];
  for (let i = 0; i < t.length; i++) {
    if (!Number.isInteger(t[i]) || t[i]! < 0) errs.push('series.t must be non-negative whole seconds');
    if (i > 0 && t[i]! <= t[i - 1]!) {
      errs.push('series.t must increase');
      break;
    }
  }
  if (t.length && t[t.length - 1]! > durationS + 5) errs.push('series.t runs past the end');
  if (s['battery'] && !s['battery'].every((b) => b >= 0 && b <= 100)) errs.push('series.battery out of range');
}

export function validateDrive(d: DriveDoc): string[] {
  const errs: string[] = [];
  noBadValues(d, 'drive', errs);
  checkCommon(d, errs);
  if (!fin(d.distanceMi) || d.distanceMi < 0 || d.distanceMi > 1500) errs.push('distanceMi out of range');
  if (!optFin(d.efficiencyPct) || (d.efficiencyPct !== undefined && (d.efficiencyPct <= 0 || d.efficiencyPct > 500))) errs.push('efficiencyPct out of range');
  if (d.avgSpeedMph !== undefined && (d.avgSpeedMph < 0 || d.avgSpeedMph > 100.05)) errs.push('avgSpeedMph out of range');
  if (d.maxSpeedMph !== undefined && (d.maxSpeedMph < 0 || d.maxSpeedMph > 220)) errs.push('maxSpeedMph out of range');
  for (const k of ['outsideTempC', 'insideTempC'] as const) if (d[k] !== undefined && (d[k]! < -60 || d[k]! > 90)) errs.push(`${k} out of range`);
  if ((d.startOdometerMi === undefined) !== (d.endOdometerMi === undefined)) errs.push('odometer fields must come together');
  if (d.startOdometerMi !== undefined && d.endOdometerMi! < d.startOdometerMi - 0.01) errs.push('odometer runs backwards');
  checkLatLng(d.startLat, d.startLng, 'start', errs);
  checkLatLng(d.endLat, d.endLng, 'end', errs);
  if (d.polyline !== undefined) {
    const pts = decodePolyline(d.polyline);
    if (pts.length < 2) errs.push('polyline has fewer than 2 points');
    if (pts.some((p) => Math.abs(p.lat) > 90 || Math.abs(p.lng) > 180)) errs.push('polyline decodes out of range');
    if (d.startLat === undefined) errs.push('polyline without start/end');
  }
  checkSeries(d.series as Record<string, number[]> | undefined, ['t', 'speed', 'battery'], d.durationS, errs);
  return errs;
}

export function validateCharge(c: ChargeDoc): string[] {
  const errs: string[] = [];
  noBadValues(c, 'charge', errs);
  checkCommon(c, errs);
  if (!fin(c.energyAddedKwh) || c.energyAddedKwh < 0 || c.energyAddedKwh > 250) errs.push('energyAddedKwh out of range');
  if (c.type !== 'ac' && c.type !== 'dc') errs.push('type');
  if (c.chargeLimitSoc !== undefined && (c.chargeLimitSoc <= 0 || c.chargeLimitSoc > 100)) errs.push('chargeLimitSoc out of range');
  if (c.maxPowerKw !== undefined && (c.maxPowerKw < 0 || c.maxPowerKw > 400)) errs.push('maxPowerKw out of range');
  if (c.type === 'ac' && c.maxPowerKw !== undefined && c.maxPowerKw > 25) errs.push('AC maxPowerKw above the AC ceiling');
  if ((c.cost === undefined) !== (c.costSource === undefined)) errs.push('cost and costSource must come together');
  if (c.cost !== undefined && (!fin(c.cost) || c.cost <= 0)) errs.push('cost must be positive when present');
  if (c.currency !== undefined && c.cost === undefined) errs.push('currency without cost');
  if (c.currency !== undefined && !/^[A-Z]{3}$/.test(c.currency)) errs.push('currency format');
  checkLatLng(c.lat, c.lng, 'charge', errs);
  checkSeries(c.series as Record<string, number[]> | undefined, ['t', 'power', 'battery'], c.durationS, errs);
  return errs;
}

export function validateMonthly(m: MonthlyDoc): string[] {
  const errs: string[] = [];
  noBadValues(m, 'monthly', errs);
  if (!MONTH.test(m.month) || m.year !== Number(m.month.slice(0, 4))) errs.push('month/year');
  for (const k of ['driveCount', 'chargeCount', 'range100Samples', 'driveDurationS'] as const) if (!Number.isInteger(m[k]) || m[k] < 0) errs.push(`${k} must be a whole number`);
  for (const k of ['distanceMi', 'energyAddedKwh', 'cost'] as const) if (!fin(m[k]) || m[k] < 0) errs.push(`${k} out of range`);
  if (!fin(m.ratedMiUsed)) errs.push('ratedMiUsed');
  if (m.ac.count + m.dc.count !== m.chargeCount) errs.push('ac + dc count differs from chargeCount');
  if (Math.abs(m.ac.kwh + m.dc.kwh - m.energyAddedKwh) > 0.02) errs.push('ac + dc kWh differs from energyAddedKwh');
  if (Math.abs(m.ac.cost + m.dc.cost - m.cost) > 0.02) errs.push('ac + dc cost differs from cost');
  if ((m.range100Mi === undefined) !== (m.range100Samples === 0)) errs.push('range100Mi and range100Samples disagree');
  if (m.range100Mi !== undefined && (m.range100Mi < 50 || m.range100Mi > 700)) errs.push('range100Mi out of range');
  return errs;
}

export function validateBundle(b: RouteBundleDoc): string[] {
  const errs: string[] = [];
  noBadValues(b, 'bundle', errs);
  if (!MONTH.test(b.month) || b.year !== Number(b.month.slice(0, 4))) errs.push('month/year');
  if (!Array.isArray(b.routes) || b.routes.length === 0) errs.push('routes empty');
  const seen = new Set<string>();
  for (const r of b.routes) {
    if (!/^ts_\d+$/.test(r.id)) errs.push(`route id ${r.id}`);
    if (seen.has(r.id)) errs.push(`route ${r.id} twice`);
    seen.add(r.id);
    if (typeof r.p !== 'string' || decodePolyline(r.p).length < 2) errs.push(`route ${r.id} has fewer than 2 points`);
    if (!fin(r.mi) || r.mi < 0) errs.push(`route ${r.id} mi`);
  }
  return errs;
}

export function validateVehicle(v: VehicleImportFields): string[] {
  const errs: string[] = [];
  noBadValues(v, 'vehicle', errs);
  if (!/^[A-HJ-NPR-Z0-9]{17}$/.test(v.vin)) errs.push('vin format');
  if (!v.name) errs.push('name empty');
  if (!['models', 'model3', 'modelx', 'modely', 'cybertruck', 'unknown'].includes(v.model)) errs.push('model');
  if (v.year !== undefined && (v.year < 2012 || v.year > 2039)) errs.push('year out of range');
  const t = v.totals;
  for (const k of ['driveCount', 'chargeCount'] as const) if (!Number.isInteger(t[k]) || t[k] < 0) errs.push(`totals.${k}`);
  for (const k of ['distanceMi', 'energyAddedKwh', 'cost'] as const) if (!fin(t[k]) || t[k] < 0) errs.push(`totals.${k}`);
  if (t.firstAt && t.lastAt && t.lastAt < t.firstAt) errs.push('totals.lastAt before firstAt');
  return errs;
}
