/** Tesla billing sync: parsing, matching and what may be overwritten. All sessions here are invented. */
import { describe, expect, it } from 'vitest';
import { BILLING, matchSessions, parseChargingHistory, planCostUpdate, type BillableCharge, type BilledSession } from '../src/tesla/billing';

const T = Date.UTC(2025, 5, 10, 18, 0, 0) / 1000;

const session = (over: Partial<BilledSession> = {}): BilledSession => ({
  id: 's1', vin: 'TESTVIN0000000001', startS: T, stopS: T + 1800, total: 18.4, currency: 'USD', site: 'Testville, ID', kwh: 46, ...over,
});
const charge = (over: Partial<BillableCharge> = {}): BillableCharge => ({ id: 'c1', startS: T + 120, endS: T + 1700, type: 'dc', month: '2025-06', ...over });

describe('parseChargingHistory', () => {
  it('sums every fee, reads billed energy from the per-kWh charging fee, and tolerates junk', () => {
    const body = {
      totalResults: 3,
      data: [
        {
          sessionId: 123, vin: 'TESTVIN0000000001', siteLocationName: 'Testville, ID',
          chargeStartDateTime: '2025-06-10T18:00:00Z', chargeStopDateTime: '2025-06-10T18:30:00Z',
          fees: [
            { feeType: 'CHARGING', uom: 'kwh', usageBase: 46, totalDue: 17.4, currencyCode: 'USD' },
            { feeType: 'PARKING', uom: 'min', usageBase: 2, totalDue: 1, currencyCode: 'USD' },
          ],
        },
        { sessionId: 124, vin: 'TESTVIN0000000001', chargeStartDateTime: '2025-06-11T18:00:00Z', fees: [{ feeType: 'CHARGING', uom: 'min', usageBase: 20, totalDue: 0 }] },
        { sessionId: 125, chargeStartDateTime: '2025-06-12T18:00:00Z' }, // no VIN
        { sessionId: 126, vin: 'TESTVIN0000000001', chargeStartDateTime: 'not a date' },
        null,
      ],
    };
    const out = parseChargingHistory(body);
    expect(out).toMatchObject({ rows: 5, total: 3 });
    expect(out.sessions).toEqual([
      { id: '123', vin: 'TESTVIN0000000001', startS: T, stopS: T + 1800, total: 18.4, currency: 'USD', site: 'Testville, ID', kwh: 46 },
      { id: '124', vin: 'TESTVIN0000000001', startS: T + 86_400, stopS: T + 86_400, total: 0, currency: 'USD' },
    ]);
    expect(parseChargingHistory(undefined)).toEqual({ sessions: [], rows: 0, total: undefined });
    expect(parseChargingHistory({ data: 'nope' }).sessions).toEqual([]);
  });
});

describe('matchSessions', () => {
  it('matches a fast charge that started within 25 minutes, the nearest one first', () => {
    const charges = [charge({ id: 'far', startS: T + 20 * 60 }), charge({ id: 'near', startS: T + 60 }), charge({ id: 'ac', startS: T, type: 'ac' })];
    expect([...matchSessions([session()], charges)]).toEqual([['near', session()]]);
    expect(matchSessions([session()], [charge({ startS: T + BILLING.matchWindowS + 1, endS: T + 3 * 3600 })]).size).toBe(1); // spans overlap
    expect(matchSessions([session()], [charge({ startS: T + 2 * 3600, endS: T + 3 * 3600 })]).size).toBe(0);
    expect(matchSessions([session()], [charge({ type: 'ac' })]).size).toBe(0);
  });

  it('gives each charge to one session only', () => {
    const a = session({ id: 'a', startS: T });
    const b = session({ id: 'b', startS: T + 10 * 60, stopS: T + 40 * 60 });
    const m = matchSessions([b, a], [charge({ id: 'c1', startS: T + 60 }), charge({ id: 'c2', startS: T + 11 * 60, endS: T + 40 * 60 })]);
    expect(m.get('c1')!.id).toBe('a');
    expect(m.get('c2')!.id).toBe('b');
    expect(matchSessions([a, b], [charge({ id: 'only', startS: T + 60 })]).size).toBe(1);
  });

  it('falls back to overlapping time spans when the recorded charge began late', () => {
    const late = charge({ id: 'late', startS: T + 40 * 60, endS: T + 70 * 60 });
    const long = session({ stopS: T + 75 * 60 });
    expect([...matchSessions([long], [late]).keys()]).toEqual(['late']);
  });
});

describe('planCostUpdate', () => {
  it('sets the billed total and says how far the aggregates must move', () => {
    expect(planCostUpdate(charge(), session())).toEqual({
      id: 'c1', month: '2025-06', type: 'dc', delta: 18.4,
      data: { cost: 18.4, currency: 'USD', costSource: 'tesla', teslaSessionId: 's1', billedKwh: 46, place: 'Testville, ID' },
    });
  });

  it('replaces a rate-based estimate by the difference and keeps an existing place name', () => {
    const u = planCostUpdate(charge({ cost: 5.52, costSource: 'rate', place: 'Home' }), session())!;
    expect(u.delta).toBe(12.88);
    expect(u.data.place).toBeUndefined();
    expect(u.data.costSource).toBe('tesla');
  });

  it('never overwrites a cost entered by hand', () => {
    expect(planCostUpdate(charge({ cost: 20, costSource: 'manual' }), session())).toBeUndefined();
  });

  it('does nothing when the bill is already recorded, and follows a bill that changed', () => {
    const done = charge({ cost: 18.4, costSource: 'tesla', teslaSessionId: 's1' });
    expect(planCostUpdate(done, session())).toBeUndefined();
    expect(planCostUpdate(done, session({ total: 21.4 }))!.delta).toBe(3);
    // A free session still marks the charge as billed by Tesla, at zero.
    expect(planCostUpdate(charge(), session({ total: 0, kwh: undefined }))).toMatchObject({ delta: 0, data: { cost: 0, costSource: 'tesla' } });
  });
});
