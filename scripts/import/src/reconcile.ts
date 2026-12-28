/**
 * Tidies up after the Tesla-bill backfills.
 *
 * 1. A bill-only charge (`source: 'tesla'`) whose time span overlaps a recorded charge is a
 *    second bill for a stop that was already logged. Its cost and billed energy are folded
 *    into the recorded charge (`teslaSessionIds` lists every bill) and the bill-only doc is
 *    deleted. A recorded charge typed `ac` that Tesla billed as a Supercharger session
 *    becomes `dc`.
 * 2. The charge-derived fields of every monthly doc and of the vehicle totals are recomputed
 *    from the charge docs.
 *
 *   npm run reconcile -- [--commit]
 */
import { FieldValue } from '@google-cloud/firestore';
import { openFirestore } from './firestore.ts';

const commit = process.argv.includes('--commit');
const r2 = (n: number) => Math.round(n * 100) / 100;
const SLACK_S = 600;

async function main() {
  const db = openFirestore('wattwise-tesla-4821', process.env.GCLOUD_BIN ?? 'gcloud');
  for (const v of (await db.collection('vehicles').get()).docs) {
    const tail = v.id.slice(-4);
    const snap = await v.ref.collection('charges').get();
    const docs = snap.docs.map((d) => ({ ref: d.ref, id: d.id, c: { ...d.data() } as FirebaseFirestore.DocumentData, gone: false }));
    const sec = (t: { toMillis(): number }) => t.toMillis() / 1000;
    const logged = docs.filter((d) => d.c.source !== 'tesla');
    const bw = commit ? db.bulkWriter() : undefined;
    const merged = { count: 0, kwh: 0, cost: 0, retyped: 0 };
    // One write per recorded charge, however many bills fold into it.
    const pending = new Map<string, { ref: FirebaseFirestore.DocumentReference; update: Record<string, unknown> }>();

    for (const t of docs.filter((d) => d.c.source === 'tesla')) {
      const ts = sec(t.c.startAt);
      const te = sec(t.c.endAt);
      const host = logged
        .filter((l) => (l.c.type === 'dc' || (l.c.energyAddedKwh ?? 0) > 5) && sec(l.c.startAt) <= te + SLACK_S && sec(l.c.endAt) >= ts - SLACK_S)
        .sort((a, b) => Math.abs(sec(a.c.startAt) - ts) - Math.abs(sec(b.c.startAt) - ts))[0];
      if (!host) continue;
      const h = host.c;
      const prior = h.costSource === 'tesla' ? (h.cost ?? 0) : 0;
      const ids = [...new Set([...(h.teslaSessionIds ?? (h.teslaSessionId ? [h.teslaSessionId] : [])), t.c.teslaSessionId])];
      const update: Record<string, unknown> = {
        cost: r2(prior + (t.c.cost ?? 0)),
        currency: t.c.currency ?? h.currency ?? 'USD',
        costSource: 'tesla',
        teslaSessionIds: ids,
        billedKwh: r2((h.costSource === 'tesla' ? (h.billedKwh ?? 0) : 0) + (t.c.billedKwh ?? 0)),
      };
      if (!h.teslaSessionId) update.teslaSessionId = t.c.teslaSessionId;
      if (!h.place && t.c.place) update.place = t.c.place;
      if (h.type !== 'dc') {
        update.type = 'dc';
        merged.retyped++;
      }
      if (update.cost === 0) update.cost = FieldValue.delete();
      Object.assign(h, update, update.cost === 0 || typeof update.cost !== 'number' ? { cost: undefined } : {});
      t.gone = true;
      merged.count++;
      merged.kwh += t.c.energyAddedKwh ?? 0;
      merged.cost += t.c.cost ?? 0;
      pending.set(host.id, { ref: host.ref, update: { ...(pending.get(host.id)?.update ?? {}), ...update } });
      bw?.delete(t.ref).catch(() => undefined);
    }
    for (const p of pending.values()) bw?.update(p.ref, p.update).catch((e) => console.error('update failed', e instanceof Error ? e.message : e));

    // Recompute what the monthly docs and totals derive from charges.
    type M = { chargeCount: number; energyAddedKwh: number; cost: number; ac: { count: number; kwh: number; cost: number }; dc: { count: number; kwh: number; cost: number } };
    const months = new Map<string, M>();
    const tot = { chargeCount: 0, energyAddedKwh: 0, cost: 0 };
    for (const d of docs) {
      if (d.gone) continue;
      const c = d.c;
      const m = months.get(c.month) ?? { chargeCount: 0, energyAddedKwh: 0, cost: 0, ac: { count: 0, kwh: 0, cost: 0 }, dc: { count: 0, kwh: 0, cost: 0 } };
      const kwh = c.energyAddedKwh ?? 0;
      const cost = typeof c.cost === 'number' ? c.cost : 0;
      const side = c.type === 'dc' ? m.dc : m.ac;
      m.chargeCount++;
      m.energyAddedKwh += kwh;
      m.cost += cost;
      side.count++;
      side.kwh += kwh;
      side.cost += cost;
      months.set(c.month, m);
      tot.chargeCount++;
      tot.energyAddedKwh += kwh;
      tot.cost += cost;
    }
    const stored = new Map((await v.ref.collection('monthly').get()).docs.map((d) => [d.id, d.data()]));
    let changed = 0;
    let maxKwhDrift = 0;
    for (const [month, m] of months) {
      const s = stored.get(month);
      if (!s) continue;
      const drift = Math.abs((s.energyAddedKwh ?? 0) - m.energyAddedKwh);
      maxKwhDrift = Math.max(maxKwhDrift, drift);
      if (s.chargeCount !== m.chargeCount || drift > 0.05 || Math.abs((s.cost ?? 0) - m.cost) > 0.005 || s.dc?.count !== m.dc.count) changed++;
      bw
        ?.update(v.ref.collection('monthly').doc(month), {
          chargeCount: m.chargeCount,
          energyAddedKwh: r2(m.energyAddedKwh),
          cost: r2(m.cost),
          ac: { count: m.ac.count, kwh: r2(m.ac.kwh), cost: r2(m.ac.cost) },
          dc: { count: m.dc.count, kwh: r2(m.dc.kwh), cost: r2(m.dc.cost) },
        })
        .catch(() => undefined);
    }
    bw?.update(v.ref, { 'totals.chargeCount': tot.chargeCount, 'totals.energyAddedKwh': r2(tot.energyAddedKwh), 'totals.cost': r2(tot.cost) }).catch(() => undefined);
    await bw?.close();
    const before = v.data().totals ?? {};
    console.log(
      `…${tail}: folded ${merged.count} bill-only sessions into recorded charges (${r2(merged.kwh)} kWh no longer double-counted, $${r2(merged.cost)} moved, ${merged.retyped} retyped to dc); ` +
        `months differing from stored ${changed} (largest kWh gap ${r2(maxKwhDrift)}); totals ${before.chargeCount} charges / ${r2(before.energyAddedKwh ?? 0)} kWh / $${r2(before.cost ?? 0)} -> ${tot.chargeCount} / ${r2(tot.energyAddedKwh)} / $${r2(tot.cost)}${commit ? '; written' : ''}`,
    );
  }
  if (!commit) console.log('Dry run. Pass --commit to write.');
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
