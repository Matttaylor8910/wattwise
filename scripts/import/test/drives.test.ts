import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Rec } from '../src/csv.ts';
import { buildDrive, normalizeShift, parseDriveRow, sortDriveRows, trimParked, type DriveRow } from '../src/drives.ts';
import { decodePolyline } from '../src/geo.ts';
import { Tally } from '../src/util.ts';
import { validateDrive } from '../src/validate.ts';

// Synthetic fixtures: a car heading north from lat 10, lng 20 (open ocean).

const TZ = 'America/Boise';
const T0 = Date.UTC(2024, 0, 1, 3, 30, 0); // 20:30 on 31 Dec 2023 in Boise
const stamp = (s: number) => new Date(T0 + s * 1000).toISOString().slice(0, 19).replace('T', ' ');

const driveCsv = (over: Partial<Rec> = {}): Rec => ({
  ID: '900',
  Name: '',
  Distance: '5.000000',
  Duration: '600',
  'Average Speed': '30',
  Efficiency: '',
  'Battery Level Start': '80',
  'Battery Range Start': '240.00',
  'Battery Level End': '78',
  'Battery Range End': '233.00',
  'Private?': '1',
  Type: 'personal',
  'Hide Speeding?': '1',
  Date: stamp(0),
  ...over,
});

const prow = (s: number, miles: number, over: Partial<Rec> = {}): Rec => ({
  'Drive ID': '900',
  Heading: '0',
  Latitude: (10 + miles / 69.09).toFixed(6),
  Longitude: '20.000000',
  Odometer: (1000 + miles).toFixed(2),
  'Shift State': 'D',
  Power: '20',
  Speed: '30',
  'Battery Level': String(80 - Math.round(miles / 2.5)),
  'Battery Range': (240 - miles * 1.4).toFixed(2),
  'Inside Temperature': '21.0',
  'Outside Temperature': '5.0',
  'Created At': stamp(s),
  ...over,
});

const moving = (n = 11, stepS = 60, stepMi = 0.5) => Array.from({ length: n }, (_, i) => prow(i * stepS, i * stepMi));

test('normalizeShift accepts both vocabularies and nothing else', () => {
  assert.equal(normalizeShift('D'), 'D');
  assert.equal(normalizeShift('ShiftStateR'), 'R');
  assert.equal(normalizeShift('ShiftStateP'), 'P');
  assert.equal(normalizeShift('N'), 'N');
  assert.equal(normalizeShift('0'), null);
  assert.equal(normalizeShift(''), null);
  assert.equal(normalizeShift('<invalid>'), null);
});

test('parseDriveRow blanks out placeholders instead of trusting zeros', () => {
  const r = parseDriveRow(prow(0, 0, { 'Shift State': '0', 'Battery Level': '0', 'Battery Range': '0', 'Inside Temperature': '0', 'Outside Temperature': '0', Speed: '', Latitude: '0', Longitude: '0' }))!;
  assert.equal(r.shift, null);
  assert.equal(r.battery, null);
  assert.equal(r.range, null);
  assert.equal(r.inside, null);
  assert.equal(r.outside, null);
  assert.equal(r.speed, null);
  assert.equal(r.lat, null);
  assert.equal(r.lng, null);
  // a genuinely empty pack still has a little rated range left
  const empty = parseDriveRow(prow(0, 0, { 'Battery Level': '0', 'Battery Range': '0.64' }))!;
  assert.equal(empty.battery, 0);
  // freezing outside with a gear engaged is a real reading
  assert.equal(parseDriveRow(prow(0, 0, { 'Outside Temperature': '0', 'Inside Temperature': '0' }))!.outside, 0);
  assert.equal(parseDriveRow(prow(0, 0, { 'Created At': '<invalid>' })), null);
});

test('sortDriveRows orders by time, then odometer, and is stable', () => {
  const mk = (t: number, odo: number | null, speed: number): DriveRow => ({ t, lat: 10, lng: 20, odo, shift: 'D', speed, power: 0, battery: 50, range: 100, inside: null, outside: null });
  const rows = [mk(10, 5, 1), mk(0, 3, 2), mk(0, 1, 3), mk(10, 5, 4), mk(5, null, 5)];
  assert.deepEqual(sortDriveRows(rows).map((r) => r.speed), [3, 2, 5, 1, 4]);
});

test('trimParked cuts long parked stretches at either end and keeps one parked row as the end point', () => {
  const mk = (t: number, shift: DriveRow['shift'], speed: number, odo: number): DriveRow => ({ t, lat: 10, lng: 20, odo, shift, speed, power: 0, battery: 50, range: 100, inside: null, outside: null });
  const rows = [mk(0, 'P', 0, 100), mk(200, 'P', 0, 100), mk(400, 'P', 0, 100), mk(460, 'D', 20, 100.2), mk(520, 'D', 25, 100.6), mk(580, 'P', 0, 100.8), mk(900, 'P', 0, 100.8), mk(1200, 'P', 0, 100.8)];
  assert.deepEqual(trimParked(rows), { start: 2, end: 5 });
  // short waits are part of the drive
  const short = [mk(0, 'P', 0, 100), mk(60, 'P', 0, 100), mk(120, 'D', 20, 100.2), mk(180, 'P', 0, 100.4), mk(240, 'P', 0, 100.4)];
  assert.deepEqual(trimParked(short), { start: 0, end: 4 });
  // never trims to nothing
  const still = [mk(0, 'P', 0, 100), mk(600, 'P', 0, 100), mk(1200, 'P', 0, 100)];
  const t = trimParked(still);
  assert.ok(t.end >= t.start);
});

test('buildDrive: ordinary drive, every field', () => {
  const tally = new Tally();
  const { built, dropped } = buildDrive(driveCsv(), moving(), TZ, tally);
  assert.equal(dropped, undefined);
  const d = built!.doc;
  assert.equal(built!.id, 'ts_900');
  assert.equal(d.source, 'teslascope');
  assert.equal(d.sourceId, '900');
  assert.equal(d.startAt.toISOString(), '2024-01-01T03:30:00.000Z');
  assert.equal(d.endAt.toISOString(), '2024-01-01T03:40:00.000Z');
  assert.equal(d.durationS, 600);
  assert.equal(d.distanceMi, 5);
  assert.deepEqual([d.day, d.month, d.year], ['2023-12-31', '2023-12', 2023]);
  assert.deepEqual([d.startBattery, d.endBattery, d.startRangeMi, d.endRangeMi], [80, 78, 240, 233]);
  assert.equal(d.efficiencyPct, 71.4); // 5 / 7 rated miles
  assert.equal(d.avgSpeedMph, 30);
  assert.equal(d.maxSpeedMph, 30);
  assert.equal(d.outsideTempC, 5);
  assert.equal(d.insideTempC, 21);
  assert.equal(d.startOdometerMi, 1000);
  assert.equal(d.endOdometerMi, 1005);
  assert.equal(d.startLat, 10);
  assert.equal(d.startLng, 20);
  assert.equal(d.endLat, 10.07237);
  // a dead straight line simplifies to its two ends
  const line = decodePolyline(d.polyline!);
  assert.equal(line.length, 2);
  assert.deepEqual(line[0], { lat: 10, lng: 20 });
  assert.deepEqual(line[1], { lat: 10.07237, lng: 20 });
  assert.equal(built!.track.length, 11);
  assert.deepEqual(d.series!.t, [0, 60, 120, 180, 240, 300, 360, 420, 480, 540, 600]);
  assert.equal(d.series!.speed.length, 11);
  assert.equal(d.series!.battery[0], 80);
  assert.deepEqual(d.series!.power, Array(11).fill(20));
  assert.deepEqual(validateDrive(d), []);
});

test('buildDrive: power is left out when it is zero for the whole drive', () => {
  const rows = moving().map((r) => ({ ...r, Power: '0' }));
  const d = buildDrive(driveCsv(), rows, TZ, new Tally()).built!.doc;
  assert.equal(d.series!.power, undefined);
  assert.equal(d.series!.speed.length, 11);
});

test('buildDrive: more than 240 samples are thinned, ends kept', () => {
  const rows = Array.from({ length: 800 }, (_, i) => prow(i * 30, i * 0.25));
  const d = buildDrive(driveCsv({ Distance: '199.75', Duration: String(799 * 30), 'Battery Range End': '20.00', 'Battery Level End': '7' }), rows, TZ, new Tally()).built!.doc;
  assert.equal(d.series!.t.length, 240);
  assert.equal(d.series!.t[0], 0);
  assert.equal(d.series!.t.at(-1), 799 * 30);
  assert.deepEqual(validateDrive(d), []);
});

test('buildDrive: a parked session that never moved is dropped, a short shuffle is kept', () => {
  const parked = [0, 600, 1200].map((s) => prow(s, 0, { 'Shift State': 'ShiftStateP', Speed: '0' }));
  assert.equal(buildDrive(driveCsv({ Distance: '0.000000', Duration: '1200' }), parked, TZ, new Tally()).dropped, 'drive: zero distance and never moved (parked session)');
  const shuffle = [prow(0, 0, { Speed: '0' }), prow(30, 0.02, { Speed: '4', Odometer: '1000.00' }), prow(60, 0.04, { Speed: '0', Odometer: '1000.00' })];
  const kept = buildDrive(driveCsv({ Distance: '0.000000', Duration: '60', 'Battery Range End': '240.00', 'Battery Level End': '80' }), shuffle, TZ, new Tally()).built!.doc;
  assert.equal(kept.distanceMi, 0);
  assert.equal(kept.efficiencyPct, undefined);
  assert.equal(kept.avgSpeedMph, undefined);
  assert.deepEqual(validateDrive(kept), []);
});

test('buildDrive: long parked time before and after is trimmed; start, end and battery follow', () => {
  const rows = [
    prow(0, 0, { 'Shift State': 'P', Speed: '0', 'Battery Level': '82' }),
    prow(1800, 0, { 'Shift State': 'P', Speed: '0', 'Battery Level': '81' }),
    prow(3600, 0, { 'Shift State': 'P', Speed: '0', 'Battery Level': '80', 'Battery Range': '240.00' }),
    ...Array.from({ length: 10 }, (_, i) => prow(3660 + i * 60, (i + 1) * 0.5)),
    prow(4260, 5, { 'Shift State': 'P', Speed: '0', 'Battery Level': '78', 'Battery Range': '233.00' }),
    // plugged in after arriving: the level climbs while the "drive" is still open
    prow(5000, 5, { 'Shift State': 'P', Speed: '0', 'Battery Level': '85', 'Battery Range': '255.00' }),
    prow(6000, 5, { 'Shift State': 'P', Speed: '0', 'Battery Level': '95', 'Battery Range': '285.00' }),
  ];
  const tally = new Tally();
  const d = buildDrive(driveCsv({ Duration: '6000', 'Battery Level Start': '82', 'Battery Range Start': '246.00', 'Battery Level End': '95', 'Battery Range End': '285.00', 'Average Speed': '3' }), rows, TZ, tally).built!.doc;
  assert.equal(d.startAt.getTime(), T0 + 3600_000);
  assert.equal(d.durationS, 660);
  assert.equal(d.endAt.getTime(), T0 + 4260_000);
  assert.deepEqual([d.startBattery, d.endBattery, d.startRangeMi, d.endRangeMi], [80, 78, 240, 233]);
  assert.equal(d.avgSpeedMph, 27.3);
  assert.equal(d.series!.t[0], 0);
  assert.equal(d.series!.t.at(-1), 660);
  assert.equal(tally.get('drive: parked time trimmed (drives)'), 1);
  assert.equal(tally.get('drive: parked time trimmed (seconds)'), 6000 - 660);
  assert.deepEqual(validateDrive(d), []);
});

test('buildDrive: negative duration is a sign error', () => {
  const tally = new Tally();
  const d = buildDrive(driveCsv({ Duration: '-600' }), moving(), TZ, tally).built!.doc;
  assert.equal(d.durationS, 600);
  assert.equal(tally.get('drive: negative duration in export (sign fixed)'), 1);
});

test('buildDrive: collapsed timestamps: duration from distance and average speed, no series, rows ordered by odometer', () => {
  const order = [0, 4, 1, 3, 2, 5, 6, 8, 7, 9, 10];
  const rows = order.map((i) => prow(0, i * 0.5));
  const tally = new Tally();
  const d = buildDrive(driveCsv({ Duration: '0', 'Average Speed': '30' }), rows, TZ, tally).built!.doc;
  assert.equal(d.durationS, 600);
  assert.equal(d.series, undefined);
  assert.equal(d.startOdometerMi, 1000);
  assert.equal(d.endOdometerMi, 1005);
  assert.equal(decodePolyline(d.polyline!).length, 2);
  assert.equal(tally.get('drive: duration unusable, estimated from distance and average speed'), 1);
  assert.deepEqual(validateDrive(d), []);
});

test('buildDrive: a GPS spike is removed from the line', () => {
  const rows = moving();
  rows[5] = prow(300, 2.5, { Latitude: '14.000000', Longitude: '25.000000' });
  const built = buildDrive(driveCsv(), rows, TZ, new Tally()).built!;
  assert.equal(built.track.length, 10);
  assert.ok(decodePolyline(built.doc.polyline!).every((p) => p.lat < 10.1 && p.lng === 20));
});

test('buildDrive: a route that still jumps after cleaning gets no geometry at all', () => {
  const rows = moving();
  for (const i of [4, 5, 6]) rows[i] = prow(i * 60, i * 0.5, { Latitude: (14 + i * 0.001).toFixed(6), Longitude: '25.000000' });
  const tally = new Tally();
  const built = buildDrive(driveCsv(), rows, TZ, tally).built!;
  assert.equal(built.doc.polyline, undefined);
  assert.equal(built.doc.startLat, undefined);
  assert.equal(built.track.length, 0);
  assert.equal(tally.get('drive: route unusable (rows out of order or GPS jumps), no geometry written'), 1);
  assert.deepEqual(validateDrive(built.doc), []);
});

test('buildDrive: no progress rows still yields the summary document', () => {
  const d = buildDrive(driveCsv(), [], TZ, new Tally()).built!;
  assert.equal(d.doc.polyline, undefined);
  assert.equal(d.doc.series, undefined);
  assert.equal(d.doc.maxSpeedMph, undefined);
  assert.equal(d.doc.distanceMi, 5);
  assert.deepEqual(validateDrive(d.doc), []);
});

test('buildDrive: efficiency needs a meaningful amount of rated range used', () => {
  const tiny = buildDrive(driveCsv({ 'Battery Range End': '239.90' }), moving(), TZ, new Tally()).built!.doc;
  assert.equal(tiny.efficiencyPct, undefined);
  const gained = buildDrive(driveCsv({ 'Battery Range End': '241.00' }), moving(), TZ, new Tally()).built!.doc;
  assert.equal(gained.efficiencyPct, undefined);
  const tally = new Tally();
  const absurd = buildDrive(driveCsv({ 'Battery Range End': '239.40' }), moving(), TZ, tally).built!.doc;
  assert.equal(absurd.efficiencyPct, undefined); // 5 mi on 0.6 rated mi = 833%
  assert.equal(tally.get('drive: efficiency above 500% not written'), 1);
});

test('buildDrive: placeholder start battery comes from the first real row', () => {
  const d = buildDrive(driveCsv({ 'Battery Level Start': '0', 'Battery Range Start': '0' }), moving(), TZ, new Tally()).built!.doc;
  assert.equal(d.startBattery, 80);
  assert.equal(d.startRangeMi, 240);
});

test('buildDrive: rejects rows it cannot place', () => {
  assert.match(buildDrive(driveCsv({ Date: '' }), [], TZ, new Tally()).dropped!, /no start time/);
  assert.match(buildDrive(driveCsv({ Distance: '<invalid>' }), [], TZ, new Tally()).dropped!, /distance/);
  assert.match(buildDrive(driveCsv({ Distance: '-3' }), [], TZ, new Tally()).dropped!, /distance/);
  assert.match(buildDrive(driveCsv({ ID: '' }), [], TZ, new Tally()).dropped!, /bad id/);
});
