import { describe, expect, it } from 'vitest';
import { haversineM, matchPlace, validLatLng } from '../src/util/geo';
import { decodePolyline, downsampleIndices, encodePolyline, simplify } from '../src/util/polyline';
import { buckets, daysInMonth, inQuietHours, isValidTimeZone, localParts, monthFraction } from '../src/util/time';
import { barToPsi, cToF, fToC, fmtDistance, fmtDuration, fmtTemp, kmToMi, miToKm, num, psiToBar, round, str, vinTail } from '../src/util/units';

describe('units', () => {
  it('converts temperature both ways', () => {
    expect(fToC(32)).toBe(0);
    expect(fToC(212)).toBe(100);
    expect(fToC(-40)).toBe(-40);
    expect(cToF(20)).toBeCloseTo(68, 10);
    expect(fToC(cToF(37.5))).toBeCloseTo(37.5, 10);
  });

  it('converts pressure both ways', () => {
    expect(psiToBar(42)).toBeCloseTo(2.8958, 3);
    expect(barToPsi(2.9)).toBeCloseTo(42.06, 2);
    expect(barToPsi(psiToBar(36))).toBeCloseTo(36, 10);
  });

  it('converts distance both ways', () => {
    expect(miToKm(100)).toBeCloseTo(160.9344, 4);
    expect(kmToMi(160.9344)).toBeCloseTo(100, 6);
  });

  it('rounds half up without float noise', () => {
    expect(round(1.005, 2)).toBe(1.01);
    expect(round(2.675, 2)).toBe(2.68);
    expect(round(12.34)).toBe(12);
  });

  it('treats Tesla placeholders as missing', () => {
    expect(str('<invalid>')).toBeUndefined();
    expect(str('  ')).toBeUndefined();
    expect(str('Tesla')).toBe('Tesla');
    expect(num(null)).toBeUndefined();
    expect(num(Number.NaN)).toBeUndefined();
    expect(num(0)).toBe(0);
  });

  it('formats for people', () => {
    expect(fmtDistance(12.34, 'mi')).toBe('12.3 mi');
    expect(fmtDistance(100, 'km')).toBe('161 km');
    expect(fmtTemp(20, 'F')).toBe('68°F');
    expect(fmtTemp(20.4, 'C')).toBe('20°C');
    expect(fmtDuration(59)).toBe('1 min');
    expect(fmtDuration(3600)).toBe('1 h');
    expect(fmtDuration(5400)).toBe('1 h 30 min');
  });

  it('never logs a whole VIN', () => {
    expect(vinTail('TESTVIN0000000001')).toBe('…0001');
  });
});

describe('polyline', () => {
  // The reference example from the encoded polyline algorithm documentation.
  const reference = [
    { lat: 38.5, lng: -120.2 },
    { lat: 40.7, lng: -120.95 },
    { lat: 43.252, lng: -126.453 },
  ];

  it('encodes the reference example', () => {
    expect(encodePolyline(reference)).toBe('_p~iF~ps|U_ulLnnqC_mqNvxq`@');
  });

  it('round-trips at precision 5', () => {
    const pts = [
      { lat: 10, lng: 20 },
      { lat: 10.00012, lng: 20.00034 },
      { lat: -0.5, lng: -179.99999 },
      { lat: 89.99999, lng: 179.99999 },
    ];
    const back = decodePolyline(encodePolyline(pts));
    expect(back).toHaveLength(pts.length);
    back.forEach((p, i) => {
      expect(p.lat).toBeCloseTo(pts[i]!.lat, 5);
      expect(p.lng).toBeCloseTo(pts[i]!.lng, 5);
    });
    expect(encodePolyline([])).toBe('');
  });

  it('simplify drops points on a straight line and keeps corners', () => {
    const line = Array.from({ length: 50 }, (_, i) => ({ lat: 10, lng: 20 + i * 0.0001 }));
    expect(simplify(line, 5)).toHaveLength(2);
    // an L shape: east 1 km, then north 1 km
    const east = Array.from({ length: 20 }, (_, i) => ({ lat: 10, lng: 20 + i * 0.0005 }));
    const north = Array.from({ length: 20 }, (_, i) => ({ lat: 10 + (i + 1) * 0.0005, lng: 20 + 19 * 0.0005 }));
    const out = simplify([...east, ...north], 5);
    expect(out).toHaveLength(3);
    expect(out[1]).toEqual({ lat: 10, lng: 20 + 19 * 0.0005 });
  });

  it('simplify respects the tolerance: a 20 m wiggle survives 5 m but not 40 m', () => {
    const wiggle = [
      { lat: 10, lng: 20 },
      { lat: 10.00018, lng: 20.001 }, // about 20 m off the line
      { lat: 10, lng: 20.002 },
    ];
    expect(simplify(wiggle, 5)).toHaveLength(3);
    expect(simplify(wiggle, 40)).toHaveLength(2);
  });

  it('simplify removes consecutive duplicates and handles tiny inputs', () => {
    expect(simplify([], 5)).toEqual([]);
    expect(simplify([{ lat: 1, lng: 2 }], 5)).toHaveLength(1);
    expect(simplify([{ lat: 1, lng: 2 }, { lat: 1, lng: 2 }, { lat: 1, lng: 2 }], 5)).toHaveLength(1);
  });

  it('simplify copes with a very long track', () => {
    const long = Array.from({ length: 20_000 }, (_, i) => ({ lat: 10 + Math.sin(i / 50) * 0.01, lng: 20 + i * 0.0001 }));
    const out = simplify(long, 5);
    expect(out.length).toBeGreaterThan(10);
    expect(out.length).toBeLessThan(long.length);
  });

  it('downsampleIndices keeps both ends and the cap', () => {
    expect(downsampleIndices(5, 240)).toEqual([0, 1, 2, 3, 4]);
    const idx = downsampleIndices(1000, 240);
    expect(idx).toHaveLength(240);
    expect(idx[0]).toBe(0);
    expect(idx[239]).toBe(999);
    expect(new Set(idx).size).toBe(240);
  });
});

describe('geo', () => {
  it('measures distance', () => {
    // one degree of latitude is about 111.2 km
    expect(haversineM({ lat: 10, lng: 20 }, { lat: 11, lng: 20 })).toBeGreaterThan(111_000);
    expect(haversineM({ lat: 10, lng: 20 }, { lat: 11, lng: 20 })).toBeLessThan(111_400);
    expect(haversineM({ lat: 10, lng: 20 }, { lat: 10, lng: 20 })).toBe(0);
  });

  it('matches the nearest place within its radius', () => {
    const places = [
      { id: 'a', name: 'Alpha', lat: 10, lng: 20, radiusM: 100 },
      { id: 'b', name: 'Beta', lat: 10.0005, lng: 20, radiusM: 100 },
    ];
    expect(matchPlace(10.0001, 20, places)?.name).toBe('Alpha');
    expect(matchPlace(10.0004, 20, places)?.name).toBe('Beta');
    expect(matchPlace(10.01, 20, places)).toBeUndefined();
    expect(matchPlace(undefined, 20, places)).toBeUndefined();
  });

  it('rejects impossible coordinates', () => {
    expect(validLatLng(0, 0)).toBe(false);
    expect(validLatLng(91, 0)).toBe(false);
    expect(validLatLng(10, 20)).toBe(true);
    expect(validLatLng(null, 20)).toBe(false);
  });
});

describe('time buckets', () => {
  const tz = 'America/Boise';

  it('buckets by local day, not UTC day', () => {
    // 05:30 UTC on Jan 1 is still Dec 31 in Mountain time (UTC-7)
    const b = buckets(Date.UTC(2025, 0, 1, 5, 30), tz);
    expect(b).toEqual({ day: '2024-12-31', month: '2024-12', year: 2024 });
    expect(buckets(Date.UTC(2025, 0, 1, 7, 0), tz)).toEqual({ day: '2025-01-01', month: '2025-01', year: 2025 });
  });

  it('follows daylight saving: spring forward', () => {
    // 2025-03-09: 01:59 MST (UTC-7) is followed by 03:00 MDT (UTC-6)
    expect(localParts(Date.UTC(2025, 2, 9, 8, 59), tz).hour).toBe(1);
    expect(localParts(Date.UTC(2025, 2, 9, 9, 0), tz).hour).toBe(3);
    // 23:30 local on the 9th is 05:30 UTC on the 10th under MDT
    expect(buckets(Date.UTC(2025, 2, 10, 5, 30), tz).day).toBe('2025-03-09');
    expect(buckets(Date.UTC(2025, 2, 10, 6, 0), tz).day).toBe('2025-03-10');
  });

  it('follows daylight saving: fall back', () => {
    // 2025-11-02: 01:59 MDT then 01:00 MST again
    expect(localParts(Date.UTC(2025, 10, 2, 7, 59), tz).hour).toBe(1);
    expect(localParts(Date.UTC(2025, 10, 2, 8, 0), tz).hour).toBe(1);
    expect(localParts(Date.UTC(2025, 10, 2, 9, 0), tz).hour).toBe(2);
    // midnight MST on Nov 3 is 07:00 UTC
    expect(buckets(Date.UTC(2025, 10, 3, 6, 59), tz).day).toBe('2025-11-02');
    expect(buckets(Date.UTC(2025, 10, 3, 7, 0), tz).day).toBe('2025-11-03');
  });

  it('month boundaries across timezones', () => {
    const t = Date.UTC(2025, 6, 1, 3, 0); // 03:00 UTC on Jul 1
    expect(buckets(t, 'America/Boise').month).toBe('2025-06');
    expect(buckets(t, 'UTC').month).toBe('2025-07');
    expect(buckets(t, 'Asia/Tokyo').day).toBe('2025-07-01');
    expect(buckets(Date.UTC(2024, 1, 29, 12), 'UTC').day).toBe('2024-02-29');
  });

  it('midnight is hour 0, and weekdays are right', () => {
    const midnight = Date.UTC(2025, 5, 15, 6, 0); // 00:00 MDT, a Sunday
    const p = localParts(midnight, tz);
    expect(p.hour).toBe(0);
    expect(p.weekday).toBe(0);
    expect(localParts(midnight - 60_000, tz).weekday).toBe(6);
  });

  it('knows month lengths and progress', () => {
    expect(daysInMonth(Date.UTC(2024, 1, 10, 12), 'UTC')).toBe(29);
    expect(daysInMonth(Date.UTC(2025, 1, 10, 12), 'UTC')).toBe(28);
    expect(monthFraction(Date.UTC(2025, 3, 1, 0, 0), 'UTC')).toBe(0);
    expect(monthFraction(Date.UTC(2025, 3, 16, 0, 0), 'UTC')).toBeCloseTo(0.5, 5);
    expect(monthFraction(Date.UTC(2025, 3, 30, 23, 59), 'UTC')).toBeGreaterThan(0.99);
  });

  it('validates timezones', () => {
    expect(isValidTimeZone('America/Boise')).toBe(true);
    expect(isValidTimeZone('Not/AZone')).toBe(false);
    expect(isValidTimeZone(undefined)).toBe(false);
  });

  it('quiet hours wrap midnight', () => {
    expect(inQuietHours(23, 22, 7)).toBe(true);
    expect(inQuietHours(3, 22, 7)).toBe(true);
    expect(inQuietHours(7, 22, 7)).toBe(false);
    expect(inQuietHours(21, 22, 7)).toBe(false);
    expect(inQuietHours(13, 12, 14)).toBe(true);
    expect(inQuietHours(14, 12, 14)).toBe(false);
    expect(inQuietHours(5, 8, 8)).toBe(false);
  });
});
