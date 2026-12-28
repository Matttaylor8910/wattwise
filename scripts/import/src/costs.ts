/**
 * Backfills charging costs.
 *
 * 1. Home rate: AC charges inside a place that has `ratePerKwh` and no recorded cost get
 *    `energyAddedKwh * rate` (`costSource: 'rate'`).
 * 2. Tesla billing: Supercharger sessions from the Fleet API charging history are matched
 *    to DC charges by vehicle and start time, and the billed total replaces whatever cost
 *    was there (`costSource: 'tesla'`).
 *
 * Then the `cost` fields of the monthly docs and the vehicle totals are recomputed from
 * the charges. Dry run by default; pass --commit to write.
 *
 *   npm run costs -- [--commit] [--no-tesla] [--no-home]
 */
import type { Firestore } from '@google-cloud/firestore';
import { openFirestore } from './firestore.ts';

const PROJECT = 'wattwise-tesla-4821';
const FLEET = 'https://fleet-api.prd.na.vn.cloud.tesla.com';
const MATCH_WINDOW_S = 25 * 60;

const args = new Set(process.argv.slice(2));
const commit = args.has('--commit');

type Place = { name: string; lat: number; lng: number; radiusM: number; ratePerKwh?: number };
export type Session = { vin: string; startS: number; stopS: number; total: number; currency: string; site?: string; id: string; kwh?: number };

function metres(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const r = Math.PI / 180;
  const x = (bLng - aLng) * r * Math.cos(((aLat + bLat) / 2) * r);
  const y = (bLat - aLat) * r;
  return Math.sqrt(x * x + y * y) * 6_371_000;
}

export async function teslaSessions(db: Firestore): Promise<Session[]> {
  const auth = (await db.doc('private/teslaAuth').get()).data();
  const token = auth?.accessToken as string | undefined;
  if (!token) throw new Error('No Tesla access token stored; link Tesla in the app first.');
  const out: Session[] = [];
  for (let page = 1; page < 200; page++) {
    const res = await fetch(`${FLEET}/api/1/dx/charging/history?pageSize=50&pageNo=${page}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) throw new Error(`Tesla charging history: HTTP ${res.status}`);
    const body = (await res.json()) as { data?: Record<string, unknown>[]; totalResults?: number };
    const rows = body.data ?? [];
    for (const r of rows) {
      const fees = (r.fees as Record<string, unknown>[] | undefined) ?? [];
      const start = Date.parse(String(r.chargeStartDateTime));
      if (!Number.isFinite(start) || typeof r.vin !== 'string') continue;
      const energy = fees.find((f) => f.feeType === 'CHARGING' && f.uom === 'kwh');
      out.push({
        vin: r.vin,
        startS: start / 1000,
        stopS: (Date.parse(String(r.chargeStopDateTime)) || start) / 1000,
        total: Math.round(fees.reduce((s, f) => s + (Number(f.totalDue) || 0), 0) * 100) / 100,
        currency: String(fees.find((f) => f.currencyCode)?.currencyCode ?? 'USD'),
        site: typeof r.siteLocationName === 'string' ? r.siteLocationName : undefined,
        id: String(r.sessionId ?? ''),
        kwh: energy ? Number(energy.usageBase) || undefined : undefined,
      });
    }
    if (rows.length < 50 || out.length >= (body.totalResults ?? Infinity)) break;
  }
  return out;
}

async function main() {
  const db = openFirestore(PROJECT, process.env.GCLOUD_BIN ?? 'gcloud');
  const places = (await db.collection('places').get()).docs.map((d) => d.data() as Place).filter((p) => p.ratePerKwh && p.ratePerKwh > 0);
  const sessions = args.has('--no-tesla') ? [] : await teslaSessions(db);
  console.log(`rated places: ${places.length}; Tesla billed sessions: ${sessions.length}`);

  const vehicles = await db.collection('vehicles').get();
  for (const v of vehicles.docs) {
    const vin = v.id;
    const tail = vin.slice(-4);
    const mine = sessions.filter((s) => s.vin === vin);
    const charges = await v.ref.collection('charges').get();
    const writes: { ref: FirebaseFirestore.DocumentReference; data: Record<string, unknown> }[] = [];
    const stat = { home: 0, homeUsd: 0, tesla: 0, teslaUsd: 0, teslaFree: 0, replaced: 0, replacedOldUsd: 0 };
    const final = new Map<string, { month: string; type: string; cost: number }>();

    // Match from Tesla's side: each billed session takes the nearest unclaimed charge.
    const cands = charges.docs.map((d) => {
      const c = d.data();
      return { id: d.id, startS: c.startAt.toMillis() / 1000, endS: (c.endAt?.toMillis?.() ?? c.startAt.toMillis()) / 1000, dc: c.type === 'dc', kwh: (c.energyAddedKwh as number | undefined) ?? 0 };
    });
    const matchOf = new Map<string, Session>();
    const gaps: number[] = [];
    const ratios: number[] = [];
    const unmatched: Session[] = [];
    // Charges that already carry several bills (see reconcile.ts) keep them.
    const settled = new Set<string>();
    for (const d of charges.docs) for (const id of (d.data().teslaSessionIds as string[] | undefined) ?? []) settled.add(id);
    const lockedCharges = new Set(charges.docs.filter((d) => d.data().teslaSessionIds).map((d) => d.id));
    for (const s of [...mine].sort((x, y) => x.startS - y.startS)) {
      if (settled.has(s.id)) continue;
      let best: (typeof cands)[number] | undefined;
      let bestScore = Infinity;
      for (const c of cands) {
        const gap = Math.abs(c.startS - s.startS);
        if (gap > MATCH_WINDOW_S || matchOf.has(c.id) || lockedCharges.has(c.id) || !(c.dc || c.kwh > 5)) continue;
        const score = gap + (c.dc ? 0 : 600);
        if (score < bestScore) {
          best = c;
          bestScore = score;
        }
      }
      if (!best) {
        unmatched.push(s);
        continue;
      }
      matchOf.set(best.id, s);
      gaps.push(Math.abs(best.startS - s.startS));
      if (s.kwh && best.kwh > 0) ratios.push(s.kwh / best.kwh);
    }
    // Second pass: the recorded charge began late (the car was not being polled when it
    // plugged in), so match fast charges whose time span overlaps the billed span.
    let overlapMatched = 0;
    for (const s of unmatched.splice(0)) {
      const c = cands
        .filter((x) => x.dc && !matchOf.has(x.id) && !lockedCharges.has(x.id) && x.startS <= s.stopS + 600 && x.endS >= s.startS - 600)
        .sort((x, y) => Math.abs(x.startS - s.startS) - Math.abs(y.startS - s.startS))[0];
      if (!c) {
        unmatched.push(s);
        continue;
      }
      matchOf.set(c.id, s);
      overlapMatched++;
    }
    console.log(`…${tail}: matched by overlapping time span: ${overlapMatched}`);
    const q = (xs: number[], f: number) => [...xs].sort((x, y) => x - y)[Math.floor((xs.length - 1) * f)] ?? 0;
    const first = Math.min(...cands.map((c) => c.startS));
    const last = Math.max(...cands.map((c) => c.startS));
    const inside = unmatched.filter((s) => s.startS >= first && s.startS <= last);
    const byYear: Record<string, number> = {};
    for (const s of inside) {
      const y = String(new Date(s.startS * 1000).getUTCFullYear());
      byYear[y] = (byYear[y] ?? 0) + 1;
    }
    const near = { claimed: 0, smallOrAc: 0, within3h: 0, none: 0 };
    for (const s of inside) {
      const c = cands.reduce((m, x) => (Math.abs(x.startS - s.startS) < Math.abs(m.startS - s.startS) ? x : m));
      const gap = Math.abs(c.startS - s.startS);
      if (gap <= MATCH_WINDOW_S) near[matchOf.has(c.id) ? 'claimed' : 'smallOrAc']++;
      else if (gap <= 3 * 3600) near.within3h++;
      else near.none++;
    }
    console.log(`…${tail}: unmatched inside tracked dates, nearest recorded charge: ${JSON.stringify(near)}`);
    console.log(
      `…${tail}: match gap median ${Math.round(q(gaps, 0.5))}s p90 ${Math.round(q(gaps, 0.9))}s; billed/recorded kWh median ${q(ratios, 0.5).toFixed(2)} (p10 ${q(ratios, 0.1).toFixed(2)}, p90 ${q(ratios, 0.9).toFixed(2)}); ` +
        `unmatched ${unmatched.length}: ${unmatched.length - inside.length} outside tracked dates, ${inside.length} inside ${JSON.stringify(byYear)} worth $${inside.reduce((t, s) => t + s.total, 0).toFixed(2)}`,
    );

    for (const doc of charges.docs) {
      const c = doc.data();
      const startS = c.startAt.toMillis() / 1000;
      let cost: number | undefined = typeof c.cost === 'number' && c.cost > 0 ? c.cost : undefined;

      // Tesla's own bill wins for fast charging.
      const s = matchOf.get(doc.id);
      if (s) {
        const data: Record<string, unknown> = { cost: s.total, currency: s.currency, costSource: 'tesla', teslaSessionId: s.id };
        if (s.kwh) data.billedKwh = s.kwh;
        if (s.site && !c.place) data.place = s.site;
        if (c.costSource !== 'tesla' || (c.cost ?? 0) !== s.total) writes.push({ ref: doc.ref, data });
        stat.tesla++;
        stat.teslaUsd += s.total;
        if (s.total === 0) stat.teslaFree++;
        if (cost !== undefined && c.costSource !== 'tesla') {
          stat.replaced++;
          stat.replacedOldUsd += cost;
        }
        cost = s.total > 0 ? s.total : undefined;
      } else if (!args.has('--no-home') && c.type === 'ac' && (cost === undefined || c.costSource === 'rate') && typeof c.lat === 'number' && typeof c.lng === 'number') {
        const place = places.find((p) => metres(c.lat, c.lng, p.lat, p.lng) <= p.radiusM);
        if (place && (c.energyAddedKwh ?? 0) > 0) {
          const amount = Math.round(c.energyAddedKwh * place.ratePerKwh! * 100) / 100;
          if (c.cost !== amount || c.costSource !== 'rate') {
            writes.push({ ref: doc.ref, data: { cost: amount, currency: 'USD', costSource: 'rate', place: c.place ?? place.name } });
          }
          stat.home++;
          stat.homeUsd += amount;
          cost = amount > 0 ? amount : undefined;
        }
      }
      final.set(doc.id, { month: c.month, type: c.type, cost: cost ?? 0 });
    }

    // Recompute the cost fields that are derived from charges.
    const byMonth = new Map<string, { cost: number; ac: number; dc: number }>();
    let total = 0;
    for (const f of final.values()) {
      const m = byMonth.get(f.month) ?? { cost: 0, ac: 0, dc: 0 };
      m.cost += f.cost;
      if (f.type === 'dc') m.dc += f.cost;
      else m.ac += f.cost;
      byMonth.set(f.month, m);
      total += f.cost;
    }
    const r2 = (n: number) => Math.round(n * 100) / 100;
    const before = (v.data().totals?.cost as number | undefined) ?? 0;
    console.log(
      `…${tail}: charges ${charges.size}; home-rate ${stat.home} ($${r2(stat.homeUsd)}); Tesla-billed matched ${stat.tesla} of ${mine.length} ($${r2(stat.teslaUsd)}, ${stat.teslaFree} free, replaced ${stat.replaced} older costs worth $${r2(stat.replacedOldUsd)}); ` +
        `total cost $${r2(before)} -> $${r2(total)}; charge docs to write ${writes.length}`,
    );

    if (!commit) continue;
    const bw = db.bulkWriter();
    for (const w of writes) void bw.update(w.ref, w.data);
    for (const [month, m] of byMonth) {
      void bw.update(v.ref.collection('monthly').doc(month), { cost: r2(m.cost), 'ac.cost': r2(m.ac), 'dc.cost': r2(m.dc) }).catch(() => undefined);
    }
    void bw.update(v.ref, { 'totals.cost': r2(total) });
    await bw.close();
    console.log(`…${tail}: written`);
  }
  if (!commit) console.log('Dry run. Pass --commit to write.');
}

if (process.argv[1]?.endsWith('costs.ts')) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
