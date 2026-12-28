/**
 * Hourly housekeeping: roster sync (so a vehicle marked sold stops being
 * polled), expired OAuth states, and the notifications that run on the clock
 * rather than on vehicle events (plug-in reminder, weekly summary, monthly
 * cost, expired Tesla link). Once a night it also recomputes the insights
 * documents (docs/STATS.md) for the vehicles being polled.
 */
import { FieldPath, Timestamp, type Firestore } from 'firebase-admin/firestore';
import { logger } from 'firebase-functions/v2';
import { loadMembers } from './access';
import { TESLA_MONTHLY_CREDIT_USD } from './config';
import { loadAppConfig, loadPlaces } from './firebase';
import {
  allowed,
  pluginReminderDue,
  weeklySummaryCopy,
  weeklySummaryDue,
  type Member,
  type WeekTotals,
} from './notify/engine';
import { sendToUser, type PushSender } from './notify/send';
import { syncRoster } from './poller/run';
import { computeActiveVehicleStats } from './stats/run';
import { syncTeslaBilling, type BillingApi } from './tesla/billing';
import { NotLinkedError } from './tesla/tokens';
import type { Place } from './types';
import { dayKey, localParts, monthKey } from './util/time';
import { fmtUsd } from './util/units';

const MARKS_DOC = 'private/notifyMarks';
const OAUTH_STATE_TTL_MS = 10 * 60_000;
/** Local hour of the nightly stats run: the household is asleep and yesterday is complete. */
export const STATS_HOUR = 3;

interface Marks {
  plugin?: Record<string, string>;
  weekly?: Record<string, string>;
  monthlyCost?: Record<string, string>;
  throttled?: Record<string, string>;
  linkExpired?: number;
}

interface VehicleRow {
  vin: string;
  name: string;
  linked: boolean;
  activity?: string;
  live?: Record<string, unknown>;
}

async function loadActiveVehicles(fs: Firestore): Promise<VehicleRow[]> {
  const snap = await fs.collection('vehicles').get();
  const out: VehicleRow[] = [];
  for (const doc of snap.docs) {
    const d = doc.data();
    if (d.sold === true) continue; // sold: history only, never notified about
    out.push({
      vin: doc.id,
      name: typeof d.name === 'string' && d.name ? d.name : 'Your Tesla',
      linked: d.linked === true,
      activity: typeof d.activity === 'string' ? d.activity : undefined,
      live: d.live && typeof d.live === 'object' ? (d.live as Record<string, unknown>) : undefined,
    });
  }
  return out;
}

export async function cleanupOauthStates(fs: Firestore, now: number): Promise<number> {
  const snap = await fs
    .collection('private')
    .where(FieldPath.documentId(), '>=', 'oauthState_')
    .where(FieldPath.documentId(), '<', 'oauthState`')
    .limit(50)
    .get();
  let removed = 0;
  for (const doc of snap.docs) {
    const created = doc.data().createdAt;
    const at = created instanceof Timestamp ? created.toMillis() : 0;
    if (now - at > OAUTH_STATE_TTL_MS) {
      await doc.ref.delete();
      removed++;
    }
  }
  return removed;
}

async function weekTotals(fs: Firestore, vehicles: readonly VehicleRow[], now: number): Promise<WeekTotals> {
  const since = Timestamp.fromMillis(now - 7 * 24 * 3600_000);
  const t: WeekTotals = { miles: 0, drives: 0, kwh: 0, cost: 0, charges: 0 };
  for (const v of vehicles) {
    const [drives, charges] = await Promise.all([
      fs.collection(`vehicles/${v.vin}/drives`).where('startAt', '>=', since).select('distanceMi').get(),
      fs.collection(`vehicles/${v.vin}/charges`).where('startAt', '>=', since).select('energyAddedKwh', 'cost').get(),
    ]);
    for (const d of drives.docs) {
      t.drives++;
      t.miles += Number(d.get('distanceMi')) || 0;
    }
    for (const c of charges.docs) {
      t.charges++;
      t.kwh += Number(c.get('energyAddedKwh')) || 0;
      t.cost += Number(c.get('cost')) || 0;
    }
  }
  return t;
}

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/**
 * The 03:00 hour of the household's day: first Tesla's charging bills become
 * the cost of the matching fast charges, then the insights are recomputed for
 * every linked, unsold vehicle (sold vehicles are never recomputed here),
 * `stats/setup` with them (docs/SETUP.md). A vehicle with nothing new since
 * its last run costs two reads, and a few more to see that its fitments are
 * the ones `stats/setup` was built from; otherwise one read per drive and
 * charge. Never throws.
 */
export async function runNightly(fs: Firestore, now: number, timezone: string, billing?: BillingApi): Promise<void> {
  if (localParts(now, timezone).hour !== STATS_HOUR) return;
  const log = (message: string, data: Record<string, unknown>): void => logger.info(message, data);
  let costsChanged: string[] = [];
  if (billing) {
    try {
      costsChanged = (await syncTeslaBilling(fs, billing, now, log)).changed;
    } catch (err) {
      if (!(err instanceof NotLinkedError)) {
        logger.warn('tesla billing sync failed', { error: err instanceof Error ? err.message : String(err) });
      }
    }
  }
  try {
    await computeActiveVehicleStats(fs, now, log, costsChanged);
  } catch (err) {
    logger.error('nightly stats failed', { error: err instanceof Error ? err.message : String(err) });
  }
}

export async function runHourly(fs: Firestore, sender: PushSender, now: number, billing?: BillingApi): Promise<void> {
  try {
    await runHourlyNotifications(fs, sender, now);
  } finally {
    // After everything else, and whatever happened to it.
    const tz = await loadAppConfig(fs).then((c) => c.timezone, () => undefined);
    if (tz) await runNightly(fs, now, tz, billing);
  }
}

async function runHourlyNotifications(fs: Firestore, sender: PushSender, now: number): Promise<void> {
  await syncRoster(fs, now).catch((err) => logger.warn('roster sync failed', { error: String(err) }));
  await cleanupOauthStates(fs, now).catch((err) => logger.warn('oauth state cleanup failed', { error: String(err) }));

  const [{ members, ownerUid }, config, marksSnap] = await Promise.all([
    loadMembers(fs),
    loadAppConfig(fs),
    fs.doc(MARKS_DOC).get(),
  ]);
  if (members.length === 0) return;
  const tz = config.timezone;
  const marks = (marksSnap.data() ?? {}) as Marks;
  const update: Record<string, unknown> = {};
  const today = dayKey(now, tz);
  const month = monthKey(now, tz);

  const send = async (m: Member, type: Parameters<typeof sendToUser>[3], payload: Parameters<typeof sendToUser>[4], vin?: string): Promise<void> => {
    try {
      await sendToUser(fs, sender, m.uid, type, payload, vin, now);
    } catch (err) {
      logger.error('scheduled notification failed', { type, error: err instanceof Error ? err.message : String(err) });
    }
  };

  // ---- plug-in reminder
  const wantsPlugin = members.some((m) => m.settings.notifications.enabled && m.settings.notifications.pluginReminder.enabled);
  const wantsWeekly = weeklySummaryDue(now, tz);
  let vehicles: VehicleRow[] = [];
  let places: Place[] = [];
  if (wantsPlugin || wantsWeekly) {
    [vehicles, places] = await Promise.all([loadActiveVehicles(fs), loadPlaces(fs)]);
  }
  for (const m of members) {
    for (const v of vehicles) {
      if (!v.linked || !v.live) continue;
      const key = `${m.uid}_${v.vin}`;
      if (marks.plugin?.[key] === today) continue;
      const payload = pluginReminderDue(
        {
          vin: v.vin,
          name: v.name,
          batteryLevel: num(v.live.batteryLevel),
          ratedRangeMi: num(v.live.ratedRangeMi),
          pluggedIn: typeof v.live.pluggedIn === 'boolean' ? v.live.pluggedIn : undefined,
          activity: v.activity,
          lat: num(v.live.lat),
          lng: num(v.live.lng),
        },
        m.settings,
        places,
        now,
        tz,
      );
      if (!payload) continue;
      await send(m, 'pluginReminder', payload, v.vin);
      update[`plugin.${key}`] = today;
    }
  }

  // ---- weekly summary (Sunday evening)
  if (wantsWeekly) {
    let totals: WeekTotals | undefined;
    for (const m of members) {
      if (marks.weekly?.[m.uid] === today || !allowed(m.settings, 'weeklySummary', now, tz)) continue;
      totals ??= await weekTotals(fs, vehicles, now);
      update[`weekly.${m.uid}`] = today;
      if (totals.drives + totals.charges === 0) continue;
      await send(m, 'weeklySummary', weeklySummaryCopy(totals, m.settings, vehicles.length));
    }
  }

  // ---- monthly cost
  const usage = (await fs.doc(`usage/${month}`).get()).data();
  const spend = num(usage?.estTeslaUsd) ?? 0;
  const outOfPocket = Math.max(0, spend - TESLA_MONTHLY_CREDIT_USD);
  for (const m of members) {
    if (!allowed(m.settings, 'monthlyCost', now, tz)) continue;
    if (outOfPocket >= m.settings.budgetUsd && m.settings.budgetUsd >= 0 && outOfPocket > 0 && marks.monthlyCost?.[m.uid] !== month) {
      await send(m, 'monthlyCost', {
        title: 'Running cost passed your budget',
        body: `Tesla API usage is ${fmtUsd(spend)} this month: ${fmtUsd(outOfPocket)} beyond the ${fmtUsd(TESLA_MONTHLY_CREDIT_USD)} credit, past your ${fmtUsd(m.settings.budgetUsd)} budget.`,
        tag: 'monthly-cost',
        url: '/settings',
      });
      update[`monthlyCost.${m.uid}`] = month;
    } else if (usage?.throttled === true && marks.throttled?.[m.uid] !== month) {
      await send(m, 'monthlyCost', {
        title: 'Polling slowed to protect your budget',
        body: `Tesla API usage is ${fmtUsd(spend)} of the ${fmtUsd(TESLA_MONTHLY_CREDIT_USD)} monthly credit, ahead of pace. Updates are less frequent until it evens out.`,
        tag: 'monthly-cost',
        url: '/settings',
      });
      update[`throttled.${m.uid}`] = month;
    }
  }

  // ---- expired Tesla link: tell the owner once, or nothing gets recorded silently
  const auth = (await fs.doc('private/teslaAuth').get()).data();
  if (auth?.invalid === true) {
    const at = auth.invalidAt instanceof Timestamp ? auth.invalidAt.toMillis() : 1;
    const owner = members.find((m) => m.uid === ownerUid) ?? members[0];
    if (owner && marks.linkExpired !== at && allowed(owner.settings, 'linkExpired', now, tz)) {
      await send(owner, 'linkExpired', {
        title: 'Tesla link expired',
        body: 'Wattwise can no longer reach your Tesla account, so drives and charges are not being recorded. Link it again in Settings.',
        tag: 'tesla-link',
        url: '/settings',
      });
      update.linkExpired = at;
    }
  }

  if (Object.keys(update).length > 0) {
    // Dotted keys address nested fields in update(); create the document first if needed.
    if (!marksSnap.exists) await fs.doc(MARKS_DOC).set({});
    await fs.doc(MARKS_DOC).update(update);
  }
}
