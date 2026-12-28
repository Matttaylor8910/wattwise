import assert from 'node:assert/strict';
import { test } from 'node:test';
import { docSize, valueSize } from '../src/size.ts';
import { median, pickIndices, round } from '../src/util.ts';

test('pickIndices returns everything when it fits', () => {
  assert.deepEqual(pickIndices(0, 240), []);
  assert.deepEqual(pickIndices(1, 240), [0]);
  assert.deepEqual(pickIndices(5, 240), [0, 1, 2, 3, 4]);
  assert.equal(pickIndices(240, 240).length, 240);
});

test('pickIndices downsamples to the cap, keeps both ends and never repeats', () => {
  for (const n of [241, 500, 839, 1717, 100000]) {
    const idx = pickIndices(n, 240);
    assert.equal(idx.length, 240);
    assert.equal(idx[0], 0);
    assert.equal(idx.at(-1), n - 1);
    for (let i = 1; i < idx.length; i++) assert.ok(idx[i]! > idx[i - 1]!, `n=${n} not increasing at ${i}`);
  }
  assert.deepEqual(pickIndices(10, 4), [0, 3, 6, 9]);
});

test('round and median', () => {
  assert.equal(round(1.005, 2), 1.01);
  assert.equal(round(-0.0001, 2), 0);
  assert.ok(Object.is(round(-0.0001, 2), 0));
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
});

test('document size follows the Firestore rules', () => {
  assert.equal(valueSize('abc'), 4);
  assert.equal(valueSize(1.5), 8);
  assert.equal(valueSize(true), 1);
  assert.equal(valueSize(new Date(0)), 8);
  assert.equal(valueSize([1, 2, 'a']), 18);
  assert.equal(valueSize({ ab: 1, c: undefined }), 11);
  // name: 16 + "vehicles"(9) + "V"(2) + "drives"(7) + "ts_1"(5); fields 11; plus 32
  assert.equal(docSize('vehicles/V/drives/ts_1', { ab: 1 }), 16 + 9 + 2 + 7 + 5 + 11 + 32);
});
