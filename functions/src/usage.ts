/**
 * Running-cost meter (usage/{YYYY-MM}) and the budget guard.
 *
 * Paid requests are written as soon as the tick that made them ends. Free
 * requests (the per-minute list check and cached probes) are only counted in
 * memory and written with the next paid flush or every half hour, so an idle
 * car costs no Firestore writes.
 */
import { FieldValue, Timestamp, type Firestore } from 'firebase-admin/firestore';
import { BUDGET, TESLA_MONTHLY_CREDIT_USD, TESLA_PRICE_USD, type TeslaRequestKind } from './config';
import type { ThrottleLevel } from './poller/machine';
import { dayKey, monthFraction, monthKey } from './util/time';

/** Pure: how hard to throttle given this month's estimated Tesla spend. */
export function throttleLevel(spendUsd: number, now: number, tz: string): ThrottleLevel {
  if (spendUsd >= BUDGET.hardCapUsd) return 3;
  if (spendUsd >= BUDGET.slowDrivingAtUsd) return 2;
  if (spendUsd >= BUDGET.slowParkedAtUsd) return 1;
  const pace = TESLA_MONTHLY_CREDIT_USD * monthFraction(now, tz) + BUDGET.paceHeadroomUsd;
  return spendUsd > pace ? 1 : 0;
}

export function estimateUsd(c: { data: number; wakes: number; commands: number }): number {
  return c.data * TESLA_PRICE_USD.data + c.wakes * TESLA_PRICE_USD.wake + c.commands * TESLA_PRICE_USD.command;
}

interface Counts {
  data: number;
  wakes: number;
  commands: number;
  list: number;
}

const zero = (): Counts => ({ data: 0, wakes: 0, commands: 0, list: 0 });
const FREE_FLUSH_MS = 30 * 60_000;
const RESEED_MS = 6 * 3600_000;

export class UsageMeter {
  private pending = zero();
  private month?: string;
  private spend = 0;
  private lastFlush = 0;
  private seededAt = 0;
  private writtenLevel?: ThrottleLevel;

  /** Meter callback for TeslaClient. */
  readonly record = (kind: TeslaRequestKind, billable: boolean): void => {
    if (kind === 'list' || kind === 'cached') {
      this.pending.list++;
      return;
    }
    if (!billable) return;
    if (kind === 'data') this.pending.data++;
    else if (kind === 'wake') this.pending.wakes++;
    else this.pending.commands++;
  };

  /** Month-to-date estimate including requests not yet written. Reads the usage doc once per month per instance. */
  async spendUsd(fs: Firestore, now: number, tz: string): Promise<number> {
    const month = monthKey(now, tz);
    // Other instances (manual refreshes) spend too: re-read a few times a day.
    if (this.month !== month || now - this.seededAt > RESEED_MS) {
      const carry = this.month === month ? this.writtenLevel : undefined;
      const snap = await fs.doc(`usage/${month}`).get();
      const v = snap.data()?.estTeslaUsd;
      this.spend = typeof v === 'number' && Number.isFinite(v) ? v : 0;
      this.month = month;
      this.seededAt = now;
      this.writtenLevel = carry;
    }
    return this.spend + estimateUsd(this.pending);
  }

  async level(fs: Firestore, now: number, tz: string): Promise<ThrottleLevel> {
    return throttleLevel(await this.spendUsd(fs, now, tz), now, tz);
  }

  async flush(fs: Firestore, now: number, tz: string, force = false): Promise<void> {
    if (this.lastFlush === 0) this.lastFlush = now; // start the half-hour clock on first use
    const p = this.pending;
    const paid = p.data + p.wakes + p.commands;
    const spend = await this.spendUsd(fs, now, tz);
    const level = throttleLevel(spend, now, tz);
    const levelChanged = this.writtenLevel !== undefined && this.writtenLevel !== level;
    const freeDue = p.list > 0 && now - this.lastFlush >= FREE_FLUSH_MS;
    if (!(paid > 0 || levelChanged || freeDue || (force && paid + p.list > 0))) {
      if (this.writtenLevel === undefined) this.writtenLevel = level;
      return;
    }
    const month = monthKey(now, tz);
    const day = dayKey(now, tz);
    const usd = estimateUsd(p);
    this.pending = zero();
    this.lastFlush = now;
    try {
      await fs.doc(`usage/${month}`).set(
        {
          month,
          teslaDataRequests: FieldValue.increment(p.data),
          teslaWakes: FieldValue.increment(p.wakes),
          teslaCommands: FieldValue.increment(p.commands),
          teslaListRequests: FieldValue.increment(p.list),
          estTeslaUsd: FieldValue.increment(usd),
          days: {
            [day]: {
              data: FieldValue.increment(p.data),
              wakes: FieldValue.increment(p.wakes),
              list: FieldValue.increment(p.list),
            },
          },
          throttled: level >= 1,
          throttleLevel: level,
          creditUsd: TESLA_MONTHLY_CREDIT_USD,
          updatedAt: Timestamp.fromMillis(now),
        },
        { merge: true },
      );
      this.spend += usd;
      this.writtenLevel = level;
    } catch (err) {
      // Put the counts back so they are written next time.
      this.pending.data += p.data;
      this.pending.wakes += p.wakes;
      this.pending.commands += p.commands;
      this.pending.list += p.list;
      throw err;
    }
  }
}
