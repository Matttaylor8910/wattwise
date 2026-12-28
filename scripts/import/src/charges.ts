import { num, parseUtc, text, type Rec } from './csv.ts';
import { validCoord } from './geo.ts';
import { SERIES_MAX_POINTS } from './drives.ts';
import { localBucket } from './time.ts';
import type { BuiltCharge, ChargeDoc } from './types.ts';
import { median, pickIndices, round, type Tally } from './util.ts';

/** No AC connection in North America delivers more than 19.2 kW; leave headroom. */
export const AC_MAX_KW = 25;
const DC_MIN_VOLTS = 300;

export interface ChargeRow {
  /** epoch seconds */
  t: number;
  battery: number | null;
  energy: number | null;
  power: number | null;
  voltage: number | null;
  present: boolean | null;
  /** Normalised connector label, see `normalizeChargerType`. */
  label: string | null;
}

/**
 * The export uses two vocabularies (REST until 2024, streaming telemetry after):
 * `Tesla` and `FastChargerSupercharger`, `Combo` and `FastChargerCombo`, and so on.
 * Both map onto the REST names, which is also what the live poller reports.
 */
export function normalizeChargerType(raw: string | undefined): string | null {
  const s = (raw ?? '').trim().replace(/^FastCharger/, '');
  if (s === '' || s === '0' || s.startsWith('<')) return null;
  if (s === 'Supercharger' || s === 'Tesla') return 'Tesla';
  return s;
}

const DC_LABELS = new Set(['Tesla', 'Combo', 'CHAdeMO', 'GB', 'GB_DC', 'CCS']);
const AC_LABELS = new Set(['MCSingleWireCAN', 'ACSingleWireCAN', 'SAE', 'GB_AC', 'SNA']);
export const isDcLabel = (l: string | null) => l !== null && DC_LABELS.has(l);
export const isAcLabel = (l: string | null) => l !== null && AC_LABELS.has(l);

export function parseChargeRow(r: Rec): ChargeRow | null {
  const ms = parseUtc(r['Created At']);
  if (ms === null) return null;
  let battery = num(r['Battery Level']);
  const range = num(r['Battery Range']);
  if (battery === 0 && (range === null || range === 0)) battery = null;
  if (battery !== null && (battery < 0 || battery > 100)) battery = null;
  let power = num(r['Charger Power']);
  if (power !== null && power < 0) power = null;
  let energy = num(r['Charge Energy Added']);
  if (energy !== null && energy < 0) energy = null;
  const present = text(r['Fast Charger Present?']);
  return {
    t: Math.round(ms / 1000),
    battery,
    energy,
    power,
    voltage: num(r['Charger Voltage']),
    present: present === '1' ? true : present === '0' ? false : null,
    label: normalizeChargerType(r['Fast Charger Type']),
  };
}

export interface EnergyResult {
  kwh: number;
  /** Leading rows that still show the previous session's counter. */
  staleRows: number;
  /** Times the counter restarted from zero inside the recorded rows. */
  restarts: number;
  /** Rows that belong to a second, lower counter interleaved with the one followed. */
  interleavedRows: number;
}

export interface EnergySample {
  /** Counter value, kWh. */
  v: number;
  /** Epoch seconds. */
  t: number;
  /** Charger power on the row, kW (0 when unknown). */
  p: number;
}

const COUNTER_NOISE_KWH = 0.3;
/** How many rows ahead to look for the main counter coming back after a dip. */
const DIP_LOOKAHEAD_ROWS = 30;

const isRestart = (prev: number, cur: number) => prev - cur > 2 && cur < prev * 0.5;

/** A single-step rise above this on AC-sized power that is wiped out by a restart within three rows is a stale flash. */
const STALE_FLASH_KWH = 3;

/**
 * Energy added in a session from the car's running "charge energy added" counter.
 *
 * The counter restarts at zero when a new session begins and carries on when
 * charging resumes without unplugging (top-ups at the limit), so the honest figure
 * for a clean session is last minus first, which is also what the export reports.
 * Real exports break that in four ways, handled in this order:
 *
 * 1. Two counters interleaved in the one column (streaming telemetry reports two
 *    energy signals, a few percent apart on 240 V and further apart on 120 V). A
 *    fall that is undone by a single jump back up within a few rows is a visit to
 *    the lower counter; those rows are set aside and the higher counter, which is
 *    the one that tracks the battery gain across the data, is followed.
 * 2. The first rows still hold the previous session's total, then the counter
 *    drops to about zero (the export's own figure comes out negative).
 * 3. The counter restarts in the middle of a recorded session.
 *    For 2 and 3: a remaining fall of more than 2 kWh to under half is a restart;
 *    what follows counts from zero and the parts are added.
 * 4. A stale value flashes up for a row or two just before such a restart: a
 *    single-step rise of more than 3 kWh on AC-sized power that the restart wipes
 *    out within three rows, and that is all the rows before the restart gained,
 *    is not counted.
 */
export function sessionEnergy(samples: readonly EnergySample[]): EnergyResult {
  const n = samples.length;
  if (n === 0) return { kwh: 0, staleRows: 0, restarts: 0, interleavedRows: 0 };

  // 1. follow the higher counter
  const kept: number[] = [];
  let upper = -Infinity;
  let interleavedRows = 0;
  let firstDip: { idx: number; drop: number; value: number } | null = null;
  let lastDip: { value: number; upper: number } | null = null;
  for (let i = 0; i < n; ) {
    const v = samples[i]!.v;
    if (kept.length > 0 && v < upper - COUNTER_NOISE_KWH) {
      const drop = upper - v;
      let back = -1;
      for (let j = i + 1; j <= Math.min(n - 1, i + DIP_LOOKAHEAD_ROWS); j++) {
        const cur = samples[j]!.v;
        if (cur >= upper - COUNTER_NOISE_KWH) {
          if (cur - samples[j - 1]!.v >= 0.8 * drop) back = j;
          break;
        }
      }
      if (back >= 0) {
        firstDip ??= { idx: i, drop, value: v };
        lastDip = { value: samples[back - 1]!.v, upper };
        interleavedRows += back - i;
        i = back;
        continue;
      }
      // No way back up, but the row carries on from the last visit to the lower
      // counter (allowing for what the higher one has gained since): the rows simply
      // end, or pause, on the lower counter.
      if (lastDip && v >= lastDip.value - COUNTER_NOISE_KWH && v - lastDip.value <= (upper - lastDip.upper) * 1.2 + 0.5) {
        lastDip = { value: v, upper };
        interleavedRows++;
        i++;
        continue;
      }
    }
    kept.push(i);
    upper = v;
    i++;
  }

  // 1b. A session can open on the lower counter and then switch to the higher one.
  // The switch is a single rise the size of the gap between the counters. The gap is
  // known from the first visit back to the lower counter (or from the rows ending on
  // it), and that visit lands where the opening rows left off. Such a rise is a
  // change of counter, not energy.
  let counterSwitch = 0;
  let gapEvent = firstDip;
  if (!gapEvent) {
    for (let m = Math.max(1, n - 3); m < n; m++) {
      const fall = samples[m - 1]!.v - samples[m]!.v;
      if (fall > 2 && !isRestart(samples[m - 1]!.v, samples[m]!.v)) gapEvent = { idx: m, drop: fall, value: samples[m]!.v };
    }
  }
  if (gapEvent && gapEvent.drop > 2) {
    for (let j = 1; j < gapEvent.idx; j++) {
      const before = samples[j - 1]!.v;
      const rise = samples[j]!.v - before;
      if (rise >= 0.8 * gapEvent.drop && rise <= 1.25 * gapEvent.drop && Math.abs(gapEvent.value - before) <= 0.2 * gapEvent.drop + COUNTER_NOISE_KWH) {
        counterSwitch = rise;
        break;
      }
    }
  }

  // 2-4. split at restarts, add the parts
  let kwh = 0;
  let restarts = 0;
  let staleRows = 0;
  let segFirst = samples[kept[0]!]!.v;
  let segMax = segFirst;
  let flash: { rise: number; k: number } | null = null;
  let firstSegment = true;
  const close = (nextStartIdx: number | null, k: number) => {
    // Only when that one rise is all the segment gained.
    const wiped = nextStartIdx !== null && flash !== null && k - flash.k <= 3 && flash.rise >= 0.9 * (segMax - segFirst) ? flash.rise : 0;
    const gain = Math.max(0, (firstSegment ? segMax - segFirst - counterSwitch : segMax) - wiped);
    if (firstSegment && nextStartIdx !== null && gain <= 0.05) staleRows = nextStartIdx;
    else kwh += gain;
  };
  for (let k = 1; k < kept.length; k++) {
    const prev = samples[kept[k - 1]!]!;
    const cur = samples[kept[k]!]!;
    if (isRestart(prev.v, cur.v)) {
      close(kept[k]!, k);
      restarts++;
      firstSegment = false;
      segFirst = cur.v;
      segMax = cur.v;
      flash = null;
      continue;
    }
    const rise = cur.v - prev.v;
    if (rise > STALE_FLASH_KWH && cur.p <= AC_MAX_KW && prev.p <= AC_MAX_KW) flash = { rise, k };
    if (cur.v > segMax) segMax = cur.v;
  }
  close(null, kept.length);
  return { kwh, staleRows, restarts, interleavedRows };
}

export interface ChargeSignals {
  /** Charger power of every row that was drawing power, kW. */
  powers: readonly number[];
  /** Charger voltage of the same rows. */
  voltages: readonly number[];
  /** Most common connector label, normalised. */
  label: string | null;
  /** "Fast Charger Present?" on the session row. */
  present: boolean | null;
}

/**
 * AC or DC. The labels in the export cannot be trusted on their own (the first rows
 * of a session often repeat the previous session's connector, and the flag is 0 on
 * many DC sessions), so measured power and voltage decide and the labels are only
 * the fallback for sessions that never drew power.
 */
export function classifyCharge(s: ChargeSignals): 'ac' | 'dc' {
  const n = s.powers.length;
  if (n > 0) {
    const medP = median(s.powers);
    const medV = s.voltages.length ? median(s.voltages) : NaN;
    let high = 0;
    for (const p of s.powers) if (p > AC_MAX_KW) high++;
    if (medP > 20) return 'dc';
    if (medV >= DC_MIN_VOLTS) return 'dc';
    if (high >= Math.max(3, 0.3 * n)) return 'dc';
    // Some cars report no AC line voltage at all on DC.
    if (medV < 60 && high >= 2) return 'dc';
    return 'ac';
  }
  if (isDcLabel(s.label)) return 'dc';
  if (isAcLabel(s.label)) return 'ac';
  return s.present ? 'dc' : 'ac';
}

function mostCommon(xs: readonly string[]): string | null {
  const c = new Map<string, number>();
  let best: string | null = null;
  let bestN = 0;
  for (const x of xs) {
    const k = (c.get(x) ?? 0) + 1;
    c.set(x, k);
    if (k > bestN || (k === bestN && best !== null && x < best)) {
      best = x;
      bestN = k;
    }
  }
  return best;
}

const CURRENCY_BY_COUNTRY: Record<string, string> = { us: 'USD', ca: 'CAD', gb: 'GBP', au: 'AUD', nz: 'NZD', no: 'NOK', se: 'SEK', dk: 'DKK', ch: 'CHF' };

export interface ChargeBuildResult {
  built?: BuiltCharge;
  dropped?: string;
}

export function buildCharge(csv: Rec, progress: readonly Rec[], timeZone: string, country: string | null, tally: Tally): ChargeBuildResult {
  const sourceId = (csv['ID'] ?? '').trim();
  if (!/^\d+$/.test(sourceId)) return { dropped: 'charge: bad id' };
  const startMs = parseUtc(csv['Created At']);
  if (startMs === null) return { dropped: 'charge: no start time' };

  const parsed: Array<ChargeRow & { i: number }> = [];
  let bad = 0;
  progress.forEach((p, i) => {
    const row = parseChargeRow(p);
    if (row) parsed.push({ ...row, i });
    else bad++;
  });
  tally.add('charge rows: no timestamp (skipped)', bad);
  const rows = parsed.sort((a, b) => a.t - b.t || a.i - b.i);

  const csvEnergy = num(csv['Charge Energy Added']);
  const startBattery = num(csv['Battery Level Start']);
  let endBattery = num(csv['Battery Level End']);
  const startRange = num(csv['Battery Range Start']);
  const endRange = num(csv['Battery Range End']);
  if (endBattery === 0 && !endRange) endBattery = null;
  if (rows.length === 0 && (csvEnergy === null || csvEnergy <= 0)) return { dropped: 'charge: no progress rows and no energy (empty record)' };
  if (startBattery === null || endBattery === null) return { dropped: 'charge: battery level missing' };
  if (startBattery < 0 || startBattery > 100 || endBattery < 0 || endBattery > 100) return { dropped: 'charge: battery level out of range' };

  // ---- energy -------------------------------------------------------------
  const energies = rows.map((r) => r.energy).filter((e): e is number => e !== null);
  let energy: number;
  let staleRows = 0;
  if (energies.length > 0) {
    const e = sessionEnergy(rows.filter((r) => r.energy !== null).map((r) => ({ v: r.energy!, t: r.t, p: r.power ?? 0 })));
    energy = e.kwh;
    // Stale rows are counted over rows that have an energy value; in practice every row does.
    staleRows = energies.length === rows.length ? e.staleRows : 0;
    if (e.staleRows > 0) tally.add('charge: stale first rows, energy counted from the counter restart');
    if (e.restarts > (e.staleRows > 0 ? 1 : 0)) tally.add('charge: counter restarted mid-session, parts added');
    if (e.interleavedRows > 0) tally.add('charge: two energy counters interleaved, higher one followed');
  } else energy = Math.max(0, csvEnergy ?? 0);
  energy = round(energy, 2);
  if (csvEnergy !== null && csvEnergy < 0) tally.add('charge: negative energy in export (recomputed)');

  if (energy <= 0 && endBattery - startBattery < 2) return { dropped: 'charge: no energy added and no battery gain' };
  if (energy <= 0) tally.add('charge: kept with 0 kWh (battery rose but the counter did not)');

  // ---- timing -------------------------------------------------------------
  const csvDurRaw = num(csv['Duration']);
  if (csvDurRaw !== null && csvDurRaw < 0) tally.add('charge: negative duration in export (sign fixed)');
  const span = rows.length >= 2 ? rows[rows.length - 1]!.t - rows[0]!.t : 0;
  const durationS = Math.max(0, Math.round(span > 0 ? span : Math.abs(csvDurRaw ?? 0)));

  // ---- type, power --------------------------------------------------------
  const live = rows.slice(staleRows);
  tally.add('charge rows: stale leading rows ignored', staleRows);
  const powered = live.filter((r) => r.power !== null && r.power > 0);
  const label = mostCommon(live.map((r) => r.label).filter((l): l is string => l !== null)) ?? normalizeChargerType(csv['Fast Charger Type']);
  const presentRaw = text(csv['Fast Charger Present?']);
  const type = classifyCharge({
    powers: powered.map((r) => r.power!),
    voltages: powered.map((r) => r.voltage).filter((v): v is number => v !== null),
    label,
    present: presentRaw === '1' ? true : presentRaw === '0' ? false : null,
  });
  if (powered.length === 0) tally.add('charge: type from labels only (no power readings)');

  // On AC a reading above the AC ceiling is a leftover from an earlier DC session.
  const usable = live.filter((r) => r.power !== null && r.battery !== null && (type === 'dc' || r.power <= AC_MAX_KW));
  tally.add('charge rows: impossible AC power ignored', type === 'ac' ? live.filter((r) => r.power !== null && r.power > AC_MAX_KW).length : 0);

  const b = localBucket(startMs, timeZone);
  const doc: ChargeDoc = {
    startAt: new Date(startMs),
    endAt: new Date(startMs + durationS * 1000),
    durationS,
    day: b.day,
    month: b.month,
    year: b.year,
    startBattery,
    endBattery,
    energyAddedKwh: energy,
    type,
    source: 'teslascope',
    sourceId,
  };
  if (startRange !== null && startRange > 0) doc.startRangeMi = round(startRange, 2);
  if (endRange !== null && endRange > 0) doc.endRangeMi = round(endRange, 2);
  const limit = num(csv['Charge Limit (SoC)']);
  if (limit !== null && limit > 0 && limit <= 100) doc.chargeLimitSoc = limit;

  const labels = live.map((r) => r.label).filter((l): l is string => l !== null);
  const fitting = mostCommon(labels.filter((l) => (type === 'dc' ? isDcLabel(l) : isAcLabel(l))));
  if (fitting) doc.fastChargerType = fitting;

  if (usable.length) doc.maxPowerKw = round(Math.max(...usable.map((r) => r.power!)), 1);

  const cost = num(csv['Cost']);
  if (cost !== null && cost > 0) {
    doc.cost = round(cost, 2);
    const currency = text(csv['Currency']) ?? (country ? CURRENCY_BY_COUNTRY[country.toLowerCase()] : undefined);
    if (currency) doc.currency = currency;
    doc.costSource = 'teslascope';
  }

  const lat = num(csv['Latitude']);
  const lng = num(csv['Longitude']);
  if (validCoord(lat, lng)) {
    doc.lat = round(lat!, 5);
    doc.lng = round(lng!, 5);
  }
  const place = text(csv['Name']);
  if (place) doc.place = place;

  // ---- series -------------------------------------------------------------
  const startS = Math.round(startMs / 1000);
  const pts: ChargeRow[] = [];
  let lastT = -Infinity;
  for (const r of usable) {
    if (r.t <= lastT) continue;
    lastT = r.t;
    pts.push(r);
  }
  if (pts.length >= 2) {
    const series: NonNullable<ChargeDoc['series']> = { t: [], power: [], battery: [] };
    for (const i of pickIndices(pts.length, SERIES_MAX_POINTS)) {
      const r = pts[i]!;
      series.t.push(Math.max(0, r.t - startS));
      series.power.push(round(r.power!, 1));
      series.battery.push(r.battery!);
    }
    doc.series = series;
  }

  return { built: { id: `ts_${sourceId}`, doc } };
}
