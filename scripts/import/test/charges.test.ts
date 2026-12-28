import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildCharge, classifyCharge, normalizeChargerType, sessionEnergy, type EnergySample } from '../src/charges.ts';
import type { Rec } from '../src/csv.ts';
import { Tally } from '../src/util.ts';
import { validateCharge } from '../src/validate.ts';

const series = (values: number[], kw = 7, stepS = 60): EnergySample[] => values.map((v, i) => ({ v, t: i * stepS, p: kw }));
const near = (a: number, b: number, eps = 0.011) => assert.ok(Math.abs(a - b) <= eps, `${a} vs ${b}`);

test('normalizeChargerType folds both export vocabularies into one', () => {
  assert.equal(normalizeChargerType('Tesla'), 'Tesla');
  assert.equal(normalizeChargerType('FastChargerSupercharger'), 'Tesla');
  assert.equal(normalizeChargerType('Combo'), 'Combo');
  assert.equal(normalizeChargerType('FastChargerCombo'), 'Combo');
  assert.equal(normalizeChargerType('FastChargerMCSingleWireCAN'), 'MCSingleWireCAN');
  assert.equal(normalizeChargerType('ACSingleWireCAN'), 'ACSingleWireCAN');
  assert.equal(normalizeChargerType('<invalid>'), null);
  assert.equal(normalizeChargerType('0'), null);
  assert.equal(normalizeChargerType(''), null);
  assert.equal(normalizeChargerType(undefined), null);
});

test('classifyCharge: home AC, whatever the label says', () => {
  const powers = Array(200).fill(7);
  const voltages = Array(200).fill(238);
  assert.equal(classifyCharge({ powers, voltages, label: 'MCSingleWireCAN', present: false }), 'ac');
  // label left over from an earlier fast charge
  assert.equal(classifyCharge({ powers, voltages, label: 'Combo', present: true }), 'ac');
});

test('classifyCharge: AC session with a few stale fast-charge readings at the start stays AC', () => {
  const powers = [82, 82, ...Array(500).fill(1)];
  const voltages = [232, 232, ...Array(500).fill(118)];
  assert.equal(classifyCharge({ powers, voltages, label: 'MCSingleWireCAN', present: true }), 'ac');
});

test('classifyCharge: DC by power even when the flag is 0 and the label is an AC one', () => {
  const powers = [250, 240, 200, 150, 110, 80, 60, 45];
  assert.equal(classifyCharge({ powers, voltages: powers.map(() => 0), label: 'MCSingleWireCAN', present: false }), 'dc');
  assert.equal(classifyCharge({ powers, voltages: powers.map(() => 440), label: null, present: null }), 'dc');
});

test('classifyCharge: DC by pack-level voltage when power stayed low', () => {
  assert.equal(classifyCharge({ powers: [7, 11, 20], voltages: [386, 440, 443], label: 'Tesla', present: true }), 'dc');
});

test('classifyCharge: long taper on a car that reports no line voltage on DC', () => {
  const powers = [180, 150, ...Array(40).fill(9)];
  assert.equal(classifyCharge({ powers, voltages: powers.map(() => 0), label: 'Combo', present: false }), 'dc');
});

test('classifyCharge: no power readings falls back to the label, then the flag', () => {
  assert.equal(classifyCharge({ powers: [], voltages: [], label: 'Tesla', present: false }), 'dc');
  assert.equal(classifyCharge({ powers: [], voltages: [], label: 'Combo', present: null }), 'dc');
  assert.equal(classifyCharge({ powers: [], voltages: [], label: 'MCSingleWireCAN', present: true }), 'ac');
  assert.equal(classifyCharge({ powers: [], voltages: [], label: null, present: true }), 'dc');
  assert.equal(classifyCharge({ powers: [], voltages: [], label: null, present: false }), 'ac');
  assert.equal(classifyCharge({ powers: [], voltages: [], label: null, present: null }), 'ac');
});

test('sessionEnergy: clean session is last minus first', () => {
  near(sessionEnergy(series([0, 0.1, 0.25, 0.4, 0.4])).kwh, 0.4);
  assert.deepEqual(sessionEnergy([]), { kwh: 0, staleRows: 0, restarts: 0, interleavedRows: 0 });
});

test('sessionEnergy: a top-up continues the running counter, so only the difference counts', () => {
  const e = sessionEnergy(series([7.06, 7.2, 7.2, 7.32]));
  near(e.kwh, 0.26);
  assert.equal(e.restarts, 0);
});

test('sessionEnergy: small wobble downward is noise, not energy', () => {
  near(sessionEnergy(series([23.17, 23.3, 23.45, 23.17])).kwh, 0.28);
  near(sessionEnergy(series([2.11, 2.09])).kwh, 0);
});

test('sessionEnergy: stale first rows from the previous session, then a restart from zero', () => {
  const e = sessionEnergy(series([97.49, 97.49, 0.75, 3.5, 6.1, 56.34], 150));
  near(e.kwh, 56.34);
  assert.equal(e.staleRows, 2);
  assert.equal(e.restarts, 1);
  // the first reading after the restart may already be well above zero on a fast charger
  near(sessionEnergy(series([72.29, 72.29, 8.19, 30, 70.62], 200)).kwh, 70.62);
});

test('sessionEnergy: restart in the middle of a recorded session adds both parts', () => {
  const e = sessionEnergy(series([0, 20, 40, 62.82, 0, 1, 1.99]));
  near(e.kwh, 64.81);
  assert.equal(e.staleRows, 0);
  assert.equal(e.restarts, 1);
});

test('sessionEnergy: two interleaved counters are not added together', () => {
  // higher: 10.0 -> 10.5; lower visits in between: 6.0 -> 6.3
  const e = sessionEnergy(series([10.0, 6.0, 10.1, 10.2, 6.1, 6.15, 10.3, 6.2, 10.4, 6.3, 10.5]));
  near(e.kwh, 0.5);
  assert.equal(e.restarts, 0);
  assert.ok(e.interleavedRows >= 4);
});

test('sessionEnergy: interleaved lower counter that starts from zero is not mistaken for a restart', () => {
  const e = sessionEnergy(series([0, 2, 4, 5.19, 0.0, 5.24, 5.26, 0.02, 5.27, 0.04, 5.3]));
  near(e.kwh, 5.3);
  assert.equal(e.restarts, 0);
});

test('sessionEnergy: session that opens on the lower counter and switches to the higher one', () => {
  // lower 1.44, 1.52, then the higher counter (about 4.9 above) takes over with visits back
  const e = sessionEnergy(series([1.44, 1.52, 6.45, 1.64, 6.57, 6.8, 7.16, 2.32, 7.27, 2.44]));
  near(e.kwh, 7.27 - 1.44 - (6.45 - 1.52));
});

test('sessionEnergy: a stale value flashing up before the restart is not counted', () => {
  const e = sessionEnergy(series([0, 0, 27.32, 0.75, 0.87, 5, 9.52], 4));
  near(e.kwh, 9.52);
  assert.equal(e.staleRows, 3);
});

// ---- buildCharge -----------------------------------------------------------

const TZ = 'America/Boise';
const chargeCsv = (over: Partial<Rec> = {}): Rec => ({
  ID: '500',
  Name: '',
  'Battery Level Start': '40',
  'Battery Range Start': '120.00',
  'Battery Level End': '80',
  'Battery Range End': '240.00',
  'Charge Energy Added': '30.00',
  'Charge Limit (SoC)': '80',
  'Connection Cable': 'SAE',
  'Fast Charger Brand': '<invalid>',
  'Fast Charger Type': 'MCSingleWireCAN',
  'Fast Charger Present?': '0',
  Latitude: '10.123456',
  Longitude: '20.654321',
  Duration: '3600',
  Cost: '0',
  Currency: '',
  'Private?': '1',
  'Created At': '2024-07-01 05:00:00',
  ...over,
});
const stamp = (s: number) => {
  const d = new Date(Date.UTC(2024, 6, 1, 5, 0, 0) + s * 1000);
  return d.toISOString().slice(0, 19).replace('T', ' ');
};
const prow = (s: number, energy: string, battery: number, power: number, over: Partial<Rec> = {}): Rec => ({
  'Charge ID': '500',
  'Battery Level': String(battery),
  'Battery Range': String(battery * 3),
  'Charge Energy Added': energy,
  'Fast Charger Type': 'MCSingleWireCAN',
  'Fast Charger Present?': '0',
  'Charger Power': String(power),
  'Charger Voltage': '238',
  'Created At': stamp(s),
  ...over,
});

test('buildCharge: plain AC session', () => {
  const rows = Array.from({ length: 61 }, (_, i) => prow(i * 60, (i * 0.5).toFixed(2), 40 + Math.floor((i * 40) / 60), i === 60 ? 0 : 7));
  const tally = new Tally();
  const { built, dropped } = buildCharge(chargeCsv(), rows, TZ, 'us', tally);
  assert.equal(dropped, undefined);
  const d = built!.doc;
  assert.equal(built!.id, 'ts_500');
  assert.equal(d.type, 'ac');
  assert.equal(d.energyAddedKwh, 30);
  assert.equal(d.durationS, 3600);
  assert.equal(d.startAt.toISOString(), '2024-07-01T05:00:00.000Z');
  assert.equal(d.endAt.toISOString(), '2024-07-01T06:00:00.000Z');
  // 05:00 UTC on 1 July is 23:00 on 30 June in Boise
  assert.equal(d.day, '2024-06-30');
  assert.equal(d.month, '2024-06');
  assert.equal(d.year, 2024);
  assert.equal(d.maxPowerKw, 7);
  assert.equal(d.fastChargerType, 'MCSingleWireCAN');
  assert.equal(d.chargeLimitSoc, 80);
  assert.equal(d.lat, 10.12346);
  assert.equal(d.lng, 20.65432);
  assert.equal(d.series!.t.length, 61);
  assert.equal(d.series!.t.at(-1), 3600);
  // a zero cost means "not known", so nothing is written
  assert.equal(d.cost, undefined);
  assert.equal(d.currency, undefined);
  assert.equal(d.costSource, undefined);
  assert.equal(d.place, undefined);
  assert.deepEqual(validateCharge(d), []);
});

test('buildCharge: positive cost is kept, currency falls back to the vehicle country', () => {
  const rows = [prow(0, '0', 40, 7), prow(1800, '15', 60, 7), prow(3600, '30', 80, 7)];
  const withCur = buildCharge(chargeCsv({ Cost: '2.55', Currency: 'USD', Name: 'Garage' }), rows, TZ, null, new Tally()).built!.doc;
  assert.equal(withCur.cost, 2.55);
  assert.equal(withCur.currency, 'USD');
  assert.equal(withCur.costSource, 'teslascope');
  assert.equal(withCur.place, 'Garage');
  const noCur = buildCharge(chargeCsv({ Cost: '2.55' }), rows, TZ, 'us', new Tally()).built!.doc;
  assert.equal(noCur.currency, 'USD');
  const unknown = buildCharge(chargeCsv({ Cost: '2.55' }), rows, TZ, null, new Tally()).built!.doc;
  assert.equal(unknown.cost, 2.55);
  assert.equal(unknown.currency, undefined);
  assert.deepEqual(validateCharge(unknown), []);
});

test('buildCharge: DC session whose first row is stale and whose export energy is negative', () => {
  const rows = [
    prow(0, '97.49', 26, 4, { 'Fast Charger Type': '<invalid>', 'Charger Voltage': '238' }),
    ...Array.from({ length: 20 }, (_, i) => prow(30 + i * 60, (0.75 + i * 2.9).toFixed(2), 27 + i * 2, 250 - i * 8, { 'Fast Charger Type': 'FastChargerCombo', 'Charger Voltage': '0' })),
  ];
  const tally = new Tally();
  const d = buildCharge(chargeCsv({ 'Charge Energy Added': '-41.15', 'Battery Level Start': '26', 'Battery Level End': '73', 'Fast Charger Type': '<invalid>', Duration: '1170' }), rows, TZ, 'us', tally).built!.doc;
  assert.equal(d.type, 'dc');
  assert.equal(d.energyAddedKwh, 55.85);
  assert.equal(d.fastChargerType, 'Combo');
  assert.equal(d.maxPowerKw, 250);
  // the stale row is not in the curve
  assert.equal(d.series!.t[0], 30);
  assert.equal(d.series!.power[0], 250);
  assert.equal(tally.get('charge: negative energy in export (recomputed)'), 1);
  assert.deepEqual(validateCharge(d), []);
});

test('buildCharge: negative duration in the export is a sign error', () => {
  const rows = [prow(0, '7.06', 80, 7), prow(60, '7.2', 80, 7), prow(118, '7.32', 80, 7)];
  const d = buildCharge(chargeCsv({ Duration: '-118', 'Charge Energy Added': '0.26', 'Battery Level Start': '80' }), rows, TZ, 'us', new Tally()).built!.doc;
  assert.equal(d.durationS, 118);
  assert.equal(d.energyAddedKwh, 0.26);
});

test('buildCharge: AC readings above the AC ceiling are leftovers and stay out of the curve', () => {
  const rows = [prow(0, '0', 40, 82), ...Array.from({ length: 10 }, (_, i) => prow(60 + i * 60, (i * 0.1).toFixed(2), 40, 6))];
  const d = buildCharge(chargeCsv({ 'Battery Level End': '42', 'Charge Energy Added': '0.9' }), rows, TZ, 'us', new Tally()).built!.doc;
  assert.equal(d.type, 'ac');
  assert.equal(d.maxPowerKw, 6);
  assert.ok(d.series!.power.every((p) => p <= 25));
});

test('buildCharge: drops sessions where nothing happened, keeps the reason', () => {
  const single = buildCharge(chargeCsv({ 'Charge Energy Added': '0.00', 'Battery Level Start': '80', Duration: '0' }), [prow(0, '3.22', 80, 0)], TZ, 'us', new Tally());
  assert.equal(single.dropped, 'charge: no energy added and no battery gain');
  const empty = buildCharge(chargeCsv({ 'Charge Energy Added': '', 'Battery Level End': '0', 'Battery Range End': '', Duration: '' }), [], TZ, 'us', new Tally());
  assert.equal(empty.dropped, 'charge: no progress rows and no energy (empty record)');
  assert.match(buildCharge(chargeCsv({ 'Created At': '' }), [], TZ, 'us', new Tally()).dropped!, /no start time/);
  assert.match(buildCharge(chargeCsv({ ID: 'x' }), [], TZ, 'us', new Tally()).dropped!, /bad id/);
});

test('buildCharge: a charge limit of 0 and <invalid> labels are left out rather than written', () => {
  const rows = [prow(0, '0', 40, 7, { 'Fast Charger Type': '<invalid>' }), prow(3600, '30', 80, 7, { 'Fast Charger Type': '0' })];
  const d = buildCharge(chargeCsv({ 'Charge Limit (SoC)': '0', 'Fast Charger Type': '<invalid>', Latitude: '0', Longitude: '0' }), rows, TZ, 'us', new Tally()).built!.doc;
  assert.equal(d.chargeLimitSoc, undefined);
  assert.equal(d.fastChargerType, undefined);
  assert.equal(d.lat, undefined);
  assert.equal(d.lng, undefined);
  assert.deepEqual(validateCharge(d), []);
});

test('buildCharge: long sessions are downsampled to 240 points, first and last kept', () => {
  const rows = Array.from({ length: 1000 }, (_, i) => prow(i * 30, (i * 0.03).toFixed(2), 40 + Math.floor(i / 25), 4));
  const d = buildCharge(chargeCsv({ Duration: String(999 * 30) }), rows, TZ, 'us', new Tally()).built!.doc;
  assert.equal(d.series!.t.length, 240);
  assert.equal(d.series!.t[0], 0);
  assert.equal(d.series!.t.at(-1), 999 * 30);
  assert.deepEqual(validateCharge(d), []);
});
