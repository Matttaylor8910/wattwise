import assert from 'node:assert/strict';
import { test } from 'node:test';
import { localBucket } from '../src/time.ts';

const TZ = 'America/Boise';

test('an evening drive stamped after midnight UTC belongs to the previous local day', () => {
  // 03:30 UTC on 1 Jan is 20:30 on 31 Dec in Mountain Standard Time (UTC-7).
  const b = localBucket(Date.UTC(2024, 0, 1, 3, 30), TZ);
  assert.deepEqual(b, { day: '2023-12-31', month: '2023-12', year: 2023, hour: 20 });
});

test('daylight saving shifts the boundary by an hour', () => {
  // Summer is UTC-6: 05:59 UTC is still the previous day, 06:00 UTC is the new one.
  assert.equal(localBucket(Date.UTC(2024, 6, 1, 5, 59), TZ).day, '2024-06-30');
  assert.equal(localBucket(Date.UTC(2024, 6, 1, 6, 0), TZ).day, '2024-07-01');
  // Winter is UTC-7.
  assert.equal(localBucket(Date.UTC(2024, 1, 1, 6, 59), TZ).day, '2024-01-31');
  assert.equal(localBucket(Date.UTC(2024, 1, 1, 7, 0), TZ).day, '2024-02-01');
});

test('midnight is hour 0, not 24', () => {
  assert.equal(localBucket(Date.UTC(2024, 1, 1, 7, 0), TZ).hour, 0);
});

test('other zones bucket independently', () => {
  const ms = Date.UTC(2024, 0, 1, 3, 30);
  assert.equal(localBucket(ms, 'UTC').day, '2024-01-01');
  assert.equal(localBucket(ms, 'Pacific/Auckland').day, '2024-01-01');
  assert.equal(localBucket(ms, 'Pacific/Honolulu').day, '2023-12-31');
});
