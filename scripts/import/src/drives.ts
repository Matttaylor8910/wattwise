import { num, parseUtc, type Rec } from './csv.ts';
import { countSuspectSteps, dropTeleports, encodePolyline, simplify, validCoord, type TrackPoint } from './geo.ts';
import { localBucket } from './time.ts';
import type { BuiltDrive, DriveDoc } from './types.ts';
import { mean, pickIndices, round, type Tally } from './util.ts';

export const SERIES_MAX_POINTS = 240;
export const DRIVE_SIMPLIFY_M = 5;
/** Parked time at the start or end of a "drive" longer than this is cut off. */
export const PARKED_TRIM_S = 300;
/** A whole-drive average above this means the recorded duration is wrong. */
export const MAX_PLAUSIBLE_AVG_MPH = 100;
const MIN_RATED_MI_FOR_EFFICIENCY = 0.5;
const MAX_EFFICIENCY_PCT = 500;

export interface DriveRow {
  /** epoch seconds */
  t: number;
  lat: number | null;
  lng: number | null;
  odo: number | null;
  shift: 'D' | 'R' | 'N' | 'P' | null;
  speed: number | null;
  power: number | null;
  battery: number | null;
  range: number | null;
  inside: number | null;
  outside: number | null;
}

export function normalizeShift(raw: string | undefined): DriveRow['shift'] {
  const s = (raw ?? '').replace(/^ShiftState/, '').trim().toUpperCase();
  return s === 'D' || s === 'R' || s === 'N' || s === 'P' ? s : null;
}

/** One drive-progress.csv row, or null when it has no usable timestamp. */
export function parseDriveRow(r: Rec): DriveRow | null {
  const ms = parseUtc(r['Created At']);
  if (ms === null) return null;
  const shift = normalizeShift(r['Shift State']);
  let lat = num(r['Latitude']);
  let lng = num(r['Longitude']);
  if (!validCoord(lat, lng)) {
    lat = null;
    lng = null;
  }
  let battery = num(r['Battery Level']);
  let range = num(r['Battery Range']);
  // A zero level together with a zero range is an unfilled row, not an empty pack.
  if (battery === 0 && (range === null || range === 0)) {
    battery = null;
    range = null;
  }
  if (battery !== null && (battery < 0 || battery > 100)) battery = null;
  if (range !== null && range < 0) range = null;
  let inside = num(r['Inside Temperature']);
  let outside = num(r['Outside Temperature']);
  // Same for temperatures: exactly 0 and 0 on a row without a gear is a placeholder.
  if (shift === null && inside === 0 && outside === 0) {
    inside = null;
    outside = null;
  }
  let odo = num(r['Odometer']);
  if (odo !== null && odo <= 0) odo = null;
  let speed = num(r['Speed']);
  if (speed !== null && speed < 0) speed = null;
  return { t: Math.round(ms / 1000), lat, lng, odo, shift, speed, power: num(r['Power']), battery, range, inside, outside };
}

/** Chronological; rows that share a timestamp (batched uploads) are ordered by odometer. Stable. */
export function sortDriveRows(rows: DriveRow[]): DriveRow[] {
  return rows
    .map((r, i) => ({ r, i }))
    .sort((a, b) => a.r.t - b.r.t || (a.r.odo ?? 0) - (b.r.odo ?? 0) || a.i - b.i)
    .map((x) => x.r);
}

const stationary = (r: DriveRow) => (r.shift === 'P' || r.shift === null) && (r.speed ?? 0) === 0;

/**
 * Index range [start, end] of the rows that belong to the drive once long parked
 * stretches at either end are removed. The last parked row before moving off and
 * the first parked row after stopping are kept as the drive's end points.
 */
export function trimParked(rows: readonly DriveRow[], thresholdS = PARKED_TRIM_S): { start: number; end: number } {
  const n = rows.length;
  let start = 0;
  let end = n - 1;
  if (n < 3) return { start, end };
  let i = 0;
  while (i < n - 1 && stationary(rows[i]!) && stationary(rows[i + 1]!) && rows[i + 1]!.odo === rows[0]!.odo) i++;
  if (i < n - 1 && rows[i]!.t - rows[0]!.t > thresholdS) start = i;
  let j = n - 1;
  while (j > start && stationary(rows[j]!) && stationary(rows[j - 1]!) && rows[j - 1]!.odo === rows[n - 1]!.odo) j--;
  if (j > start && rows[n - 1]!.t - rows[j]!.t > thresholdS) end = j;
  return { start, end };
}

export interface DriveBuildResult {
  built?: BuiltDrive;
  dropped?: string;
}

export function buildDrive(csv: Rec, progress: readonly Rec[], timeZone: string, tally: Tally): DriveBuildResult {
  const sourceId = (csv['ID'] ?? '').trim();
  if (!/^\d+$/.test(sourceId)) return { dropped: 'drive: bad id' };
  const startMsCsv = parseUtc(csv['Date']);
  if (startMsCsv === null) return { dropped: 'drive: no start time' };
  const distance = num(csv['Distance']);
  if (distance === null || distance < 0 || distance > 1500) return { dropped: 'drive: distance missing or absurd' };

  const parsed: DriveRow[] = [];
  let badRows = 0;
  for (const p of progress) {
    const row = parseDriveRow(p);
    if (row) parsed.push(row);
    else badRows++;
  }
  tally.add('drive rows: no timestamp (skipped)', badRows);
  const all = sortDriveRows(parsed);

  const speeds = all.map((r) => r.speed).filter((s): s is number => s !== null);
  if (distance === 0 && (speeds.length === 0 || Math.max(...speeds) < 1)) {
    return { dropped: 'drive: zero distance and never moved (parked session)' };
  }

  // ---- timing -------------------------------------------------------------
  const csvDurRaw = num(csv['Duration']);
  if (csvDurRaw !== null && csvDurRaw < 0) tally.add('drive: negative duration in export (sign fixed)');
  const csvDur = csvDurRaw === null ? 0 : Math.abs(csvDurRaw);
  const span = all.length >= 2 ? all[all.length - 1]!.t - all[0]!.t : 0;
  let durationS = csvDur > 0 ? csvDur : span;
  let startMs = startMsCsv;
  const uniqueT = new Set(all.map((r) => r.t)).size;
  let timingOk = all.length < 2 || uniqueT / all.length >= 0.8;
  if (distance > 0 && (durationS <= 0 || distance / (durationS / 3600) > MAX_PLAUSIBLE_AVG_MPH)) timingOk = false;

  let rows = all;
  let trimmedHead = false;
  let trimmedTail = false;
  if (timingOk && all.length >= 3) {
    const { start, end } = trimParked(all);
    trimmedHead = start > 0;
    trimmedTail = end < all.length - 1;
    if (trimmedHead || trimmedTail) {
      rows = all.slice(start, end + 1);
      if (trimmedHead) startMs = rows[0]!.t * 1000;
      const endS = trimmedTail ? rows[rows.length - 1]!.t : Math.round(startMsCsv / 1000) + durationS;
      const cut = durationS - (endS - Math.round(startMs / 1000));
      durationS = endS - Math.round(startMs / 1000);
      tally.add('drive: parked time trimmed (drives)');
      tally.add('drive: parked time trimmed (seconds)', cut);
    }
  }
  if (!timingOk) {
    const avg = num(csv['Average Speed']);
    if (distance > 0 && avg !== null && avg > 0) {
      durationS = Math.round((distance / avg) * 3600);
      tally.add('drive: duration unusable, estimated from distance and average speed');
    } else if (distance > 0) {
      durationS = Math.max(0, durationS);
      tally.add('drive: duration unusable, kept as exported');
    }
  }
  durationS = Math.max(0, Math.round(durationS));

  // ---- battery ------------------------------------------------------------
  const firstWith = <K extends keyof DriveRow>(k: K, list: readonly DriveRow[]) => list.find((r) => r[k] !== null)?.[k] ?? null;
  const lastWith = <K extends keyof DriveRow>(k: K, list: readonly DriveRow[]) => list.findLast((r) => r[k] !== null)?.[k] ?? null;
  let startBattery = num(csv['Battery Level Start']);
  let startRange = num(csv['Battery Range Start']);
  let endBattery = num(csv['Battery Level End']);
  let endRange = num(csv['Battery Range End']);
  if (startBattery === 0 && !startRange) startBattery = startRange = null;
  if (endBattery === 0 && !endRange) endBattery = endRange = null;
  if (trimmedHead || startBattery === null) {
    startBattery = (firstWith('battery', rows) as number | null) ?? startBattery;
    startRange = (firstWith('range', rows) as number | null) ?? startRange;
    if (!trimmedHead) tally.add('drive: start battery taken from progress rows');
  }
  if (trimmedTail || endBattery === null) {
    endBattery = (lastWith('battery', rows) as number | null) ?? endBattery;
    endRange = (lastWith('range', rows) as number | null) ?? endRange;
    if (!trimmedTail) tally.add('drive: end battery taken from progress rows');
  }
  if (startBattery === null || endBattery === null) return { dropped: 'drive: no battery level anywhere' };
  if (startBattery < 0 || startBattery > 100 || endBattery < 0 || endBattery > 100) return { dropped: 'drive: battery level out of range' };

  const b = localBucket(startMs, timeZone);
  const doc: DriveDoc = {
    startAt: new Date(startMs),
    endAt: new Date(startMs + durationS * 1000),
    durationS,
    distanceMi: round(distance, 2),
    day: b.day,
    month: b.month,
    year: b.year,
    startBattery,
    endBattery,
    source: 'teslascope',
    sourceId,
  };
  if (startRange !== null && startRange > 0) doc.startRangeMi = round(startRange, 2);
  if (endRange !== null && endRange > 0) doc.endRangeMi = round(endRange, 2);

  if (doc.startRangeMi !== undefined && doc.endRangeMi !== undefined && distance > 0) {
    const used = doc.startRangeMi - doc.endRangeMi;
    if (used >= MIN_RATED_MI_FOR_EFFICIENCY) {
      const eff = (distance / used) * 100;
      if (eff <= MAX_EFFICIENCY_PCT) doc.efficiencyPct = round(eff, 1);
      else tally.add('drive: efficiency above 500% not written');
    }
  }
  if (distance > 0 && durationS > 0) doc.avgSpeedMph = round(distance / (durationS / 3600), 1);
  const keptSpeeds = rows.map((r) => r.speed).filter((s): s is number => s !== null);
  if (keptSpeeds.length) doc.maxSpeedMph = round(Math.max(...keptSpeeds), 1);

  const outs = rows.map((r) => r.outside).filter((x): x is number => x !== null);
  const ins = rows.map((r) => r.inside).filter((x): x is number => x !== null);
  if (outs.length) doc.outsideTempC = round(mean(outs), 1);
  if (ins.length) doc.insideTempC = round(mean(ins), 1);

  // ---- odometer -----------------------------------------------------------
  const o0 = firstWith('odo', rows) as number | null;
  const o1 = lastWith('odo', rows) as number | null;
  if (o0 !== null && o1 !== null) {
    if (Math.abs(o1 - o0 - distance) <= 0.1) {
      doc.startOdometerMi = round(o0, 2);
      doc.endOdometerMi = round(o1, 2);
    } else tally.add('drive: odometer rows disagree with distance (odometer not written)');
  }

  // ---- geometry -----------------------------------------------------------
  const fixes: TrackPoint[] = [];
  for (const r of rows) if (r.lat !== null && r.lng !== null) fixes.push({ lat: r.lat, lng: r.lng, t: r.t, odo: r.odo });
  tally.add('drive rows: no GPS fix', rows.length - fixes.length);
  const { kept, dropped } = dropTeleports(fixes);
  tally.add('drive rows: GPS spike removed', dropped);
  // Anything still unreachable after that is not a spike: the rows are out of order
  // (batched uploads with collapsed timestamps) or the fix jumped for several rows.
  // A line through them would be fiction, so the drive goes without geometry.
  const routeOk = countSuspectSteps(kept) === 0;
  if (!routeOk) tally.add('drive: route unusable (rows out of order or GPS jumps), no geometry written');
  const track: Array<{ lat: number; lng: number }> = [];
  if (routeOk) {
    for (const p of kept) {
      const lat = round(p.lat, 5);
      const lng = round(p.lng, 5);
      const prev = track[track.length - 1];
      if (!prev || prev.lat !== lat || prev.lng !== lng) track.push({ lat, lng });
    }
    if (kept.length) {
      const first = kept[0]!;
      const last = kept[kept.length - 1]!;
      doc.startLat = round(first.lat, 5);
      doc.startLng = round(first.lng, 5);
      doc.endLat = round(last.lat, 5);
      doc.endLng = round(last.lng, 5);
    }
    if (track.length >= 2) doc.polyline = encodePolyline(simplify(track, DRIVE_SIMPLIFY_M), 5);
  }

  // ---- series -------------------------------------------------------------
  if (timingOk) {
    const startS = Math.round(startMs / 1000);
    const pts: DriveRow[] = [];
    let lastT = -Infinity;
    for (const r of rows) {
      if (r.speed === null || r.battery === null) continue;
      if (r.t <= lastT) continue;
      lastT = r.t;
      pts.push(r);
    }
    if (pts.length >= 2) {
      const idx = pickIndices(pts.length, SERIES_MAX_POINTS);
      const hasPower = pts.some((r) => r.power !== null && r.power !== 0);
      const series: NonNullable<DriveDoc['series']> = { t: [], speed: [], battery: [] };
      if (hasPower) series.power = [];
      for (const i of idx) {
        const r = pts[i]!;
        series.t.push(Math.max(0, r.t - startS));
        series.speed.push(round(r.speed!, 1));
        series.battery.push(r.battery!);
        if (hasPower) series.power!.push(round(r.power ?? 0, 1));
      }
      doc.series = series;
    }
  }

  return { built: { id: `ts_${sourceId}`, doc, track: track.length >= 2 ? track : [] } };
}
