import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodePolyline, dropTeleports, encodePolyline, haversineM, simplify, validCoord, type TrackPoint } from '../src/geo.ts';

// Synthetic coordinates only (open ocean).

test('encodePolyline matches the reference vector from the algorithm description', () => {
  const pts = [
    { lat: 38.5, lng: -120.2 },
    { lat: 40.7, lng: -120.95 },
    { lat: 43.252, lng: -126.453 },
  ];
  assert.equal(encodePolyline(pts), '_p~iF~ps|U_ulLnnqC_mqNvxq`@');
  assert.deepEqual(decodePolyline('_p~iF~ps|U_ulLnnqC_mqNvxq`@'), pts);
});

test('polyline round trip keeps five decimals, including negative and tiny deltas', () => {
  const pts = [
    { lat: -10.12345, lng: 20.54321 },
    { lat: -10.12346, lng: 20.54321 },
    { lat: -10.0, lng: 19.99999 },
    { lat: 0.00001, lng: -0.00001 },
  ];
  assert.deepEqual(decodePolyline(encodePolyline(pts)), pts);
  assert.equal(encodePolyline([]), '');
  assert.deepEqual(decodePolyline(''), []);
});

test('haversine: one degree of latitude is about 111.2 km', () => {
  const d = haversineM({ lat: 10, lng: 20 }, { lat: 11, lng: 20 });
  assert.ok(Math.abs(d - 111195) < 100, String(d));
});

test('simplify drops points within tolerance of the line and keeps real corners', () => {
  // About 1.1 m of sideways wobble on a straight west-east run, then a 90 degree turn.
  const pts = [
    { lat: 10, lng: 20 },
    { lat: 10.00001, lng: 20.001 },
    { lat: 10, lng: 20.002 },
    { lat: 9.99999, lng: 20.003 },
    { lat: 10, lng: 20.004 },
    { lat: 10.004, lng: 20.004 },
  ];
  const out = simplify(pts, 5);
  assert.deepEqual(out, [pts[0], pts[4], pts[5]]);
  // A coarser tolerance can only remove more.
  assert.ok(simplify(pts, 40).length <= out.length);
  // End points always survive; short inputs come back unchanged.
  assert.deepEqual(simplify(pts.slice(0, 2), 5), pts.slice(0, 2));
  assert.deepEqual(simplify([], 5), []);
});

test('simplified line stays within tolerance of every original point', () => {
  const pts = Array.from({ length: 200 }, (_, i) => ({ lat: 10 + Math.sin(i / 9) * 0.002, lng: 20 + i * 0.0005 }));
  const out = simplify(pts, 40);
  assert.ok(out.length < pts.length / 2);
  for (const p of pts) {
    let best = Infinity;
    for (let i = 1; i < out.length; i++) {
      // distance to the nearer end is an upper bound that is good enough here
      const a = out[i - 1]!;
      const b = out[i]!;
      const steps = 20;
      for (let s = 0; s <= steps; s++) {
        const q = { lat: a.lat + ((b.lat - a.lat) * s) / steps, lng: a.lng + ((b.lng - a.lng) * s) / steps };
        best = Math.min(best, haversineM(p, q));
      }
    }
    assert.ok(best <= 45, `point strays ${best} m`);
  }
});

test('validCoord rejects blanks, out of range values and 0,0', () => {
  assert.equal(validCoord(null, 20), false);
  assert.equal(validCoord(0, 0), false);
  assert.equal(validCoord(91, 0), false);
  assert.equal(validCoord(10, 181), false);
  assert.equal(validCoord(10, 20), true);
  assert.equal(validCoord(0, 20), true);
});

const pt = (i: number, lat: number, lng: number, odo: number | null = null): TrackPoint => ({ lat, lng, t: i * 30, odo });

test('dropTeleports removes a spike that neither neighbour can reach', () => {
  const pts = [pt(0, 10, 20), pt(1, 10.003, 20), pt(2, 12, 23), pt(3, 10.009, 20), pt(4, 10.012, 20)];
  const { kept, dropped } = dropTeleports(pts);
  assert.equal(dropped, 1);
  assert.deepEqual(kept, [pts[0], pts[1], pts[3], pts[4]]);
});

test('dropTeleports removes a bad first or last fix', () => {
  const first = dropTeleports([pt(0, 15, 25), pt(1, 10, 20), pt(2, 10.003, 20), pt(3, 10.006, 20)]);
  assert.equal(first.dropped, 1);
  assert.equal(first.kept[0]!.lat, 10);
  const last = dropTeleports([pt(0, 10, 20), pt(1, 10.003, 20), pt(2, 10.006, 20), pt(3, 15, 25)]);
  assert.equal(last.dropped, 1);
  assert.equal(last.kept.at(-1)!.lat, 10.006);
});

test('dropTeleports keeps a real gap: far apart but the odometer or the clock explains it', () => {
  // 0.1 degrees of latitude is about 6.9 miles.
  const byOdometer = [pt(0, 10, 20, 100), pt(1, 10.003, 20, 100.2), pt(2, 10.1, 20, 107.2), pt(3, 10.103, 20, 107.4)];
  assert.equal(dropTeleports(byOdometer).dropped, 0);
  const byClock: TrackPoint[] = [
    { lat: 10, lng: 20, t: 0, odo: null },
    { lat: 10.003, lng: 20, t: 30, odo: null },
    { lat: 10.1, lng: 20, t: 630, odo: null },
    { lat: 10.103, lng: 20, t: 660, odo: null },
  ];
  assert.equal(dropTeleports(byClock).dropped, 0);
});

test('dropTeleports leaves short and clean tracks alone', () => {
  assert.equal(dropTeleports([pt(0, 10, 20), pt(1, 15, 25)]).dropped, 0);
  const clean = [pt(0, 10, 20), pt(1, 10.003, 20), pt(2, 10.006, 20)];
  assert.deepEqual(dropTeleports(clean).kept, clean);
});
