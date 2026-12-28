import assert from 'node:assert/strict';
import { test } from 'node:test';
import { num, parseCsv, parseUtc, text, toRecords } from '../src/csv.ts';

test('parseCsv handles quotes, doubled quotes, embedded commas and newlines', () => {
  const rows = parseCsv('ID,Name,"Created At"\r\n1,"Smith, ""Bob""",2024-01-01 00:00:00\n2,"two\nlines",\n');
  assert.deepEqual(rows, [
    ['ID', 'Name', 'Created At'],
    ['1', 'Smith, "Bob"', '2024-01-01 00:00:00'],
    ['2', 'two\nlines', ''],
  ]);
});

test('parseCsv strips a BOM and copes with a missing final newline', () => {
  assert.deepEqual(parseCsv('\ufeffa,b\n1,2'), [
    ['a', 'b'],
    ['1', '2'],
  ]);
});

test('toRecords keys rows by header, fills short rows and skips blank lines', () => {
  const recs = toRecords(parseCsv('A,B,C\n1,2\n\n4,5,6\n'));
  assert.deepEqual(recs, [
    { A: '1', B: '2', C: '' },
    { A: '4', B: '5', C: '6' },
  ]);
  assert.deepEqual(toRecords([]), []);
});

test('num treats blanks, <invalid> and junk as null but keeps zero and negatives', () => {
  assert.equal(num(''), null);
  assert.equal(num('   '), null);
  assert.equal(num('<invalid>'), null);
  assert.equal(num('abc'), null);
  assert.equal(num(undefined), null);
  assert.equal(num('0'), 0);
  assert.equal(num('0.000000'), 0);
  assert.equal(num('-41.15'), -41.15);
  assert.equal(num(' 12.5 '), 12.5);
});

test('text treats blanks and <invalid> as null', () => {
  assert.equal(text(''), null);
  assert.equal(text('<invalid>'), null);
  assert.equal(text(' USD '), 'USD');
});

test('parseUtc reads the export timestamp as UTC and rejects anything else', () => {
  assert.equal(parseUtc('2024-03-10 09:30:00'), Date.UTC(2024, 2, 10, 9, 30, 0));
  assert.equal(parseUtc('2024-03-10T09:30:00'), Date.UTC(2024, 2, 10, 9, 30, 0));
  assert.equal(parseUtc(''), null);
  assert.equal(parseUtc('<invalid>'), null);
  assert.equal(parseUtc('2024-13-01 00:00:00'), null);
  assert.equal(parseUtc('10/03/2024'), null);
});
