/**
 * Fills gaps in the history from Tesla's charging bills.
 *
 * 1. Billed Supercharger sessions that no recorded charge matches become charge docs
 *    (`source: 'tesla'`): time, site, billed energy and cost, but no battery levels.
 * 2. Where two consecutive Supercharger stops (however far apart in time) have no recorded drive between them, the
 *    road route between the two sites is estimated and stored for the map in
 *    `routeBundles/{YYYY-MM}_est` (route ids start `est_`, `est: true`).
 *
 * Run `npm run costs -- --commit` first so matched sessions carry `teslaSessionId`.
 * Site coordinates come from recorded charges at the same site, then from a public
 * Supercharger list (--sites <json from supercharge.info allSites>). Routing uses the
 * public OSRM server and sends it Supercharger coordinates only.
 *
 *   npm run missing -- [--commit] [--sites file] [--cache file] [--no-routes]
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { FieldValue, Timestamp, type Firestore } from '@google-cloud/firestore';
import { openFirestore } from './firestore.ts';
import { teslaSessions, type Session } from './costs.ts';
import { decodePolyline, encodePolyline, haversineM, simplify, M_PER_MI, type LatLng } from './geo.ts';
import { localBucket } from './time.ts';

const PROJECT = 'wattwise-tesla-4821';
const argv = process.argv.slice(2);
const flag = (n: string) => argv.includes(n);
const opt = (n: string) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : undefined);
const commit = flag('--commit');
/** Battery-side energy is about 5% less than billed energy on the matched sessions. */
const BILLED_TO_BATTERY = 1.05;

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const r2 = (n: number) => Math.round(n * 100) / 100;

type PublicSite = { name: string; city: string; street: string; at: LatLng };

function loadPublicSites(path: string | undefined): PublicSite[] {
  if (!path) return [];
  const raw = JSON.parse(readFileSync(path, 'utf8')) as { name?: string; gps?: { latitude?: number; longitude?: number } }[];
  const out: PublicSite[] = [];
  for (const s of raw) {
    if (!s.name || typeof s.gps?.latitude !== 'number' || typeof s.gps?.longitude !== 'number') continue;
    const [city = '', ...rest] = s.name.split(' - ');
    out.push({ name: norm(s.name), city: norm(city), street: norm(rest.join(' ')), at: { lat: s.gps.latitude, lng: s.gps.longitude } });
  }
  return out;
}

function lookupPublic(sites: PublicSite[], raw: string): LatLng | undefined {
  const name = raw.replace(/\s*\([^)]*\)\s*/g, ' ').trim();
  const exact = sites.find((s) => s.name === norm(name));
  if (exact) return exact.at;
  const [city = '', ...rest] = name.split(' - ');
  const inCity = sites.filter((s) => s.city === norm(city));
  if (!inCity.length) return undefined;
  const want = new Set(norm(rest.join(' ')).split(' ').filter(Boolean));
  let best = inCity[0]!;
  let bestScore = -1;
  for (const s of inCity) {
    const score = s.street.split(' ').filter((t) => want.has(t)).length;
    if (score > bestScore) {
      best = s;
      bestScore = score;
    }
  }
  return best.at;
}

const zeroMonth = (month: string) => ({
  month,
  year: Number(month.slice(0, 4)),
  driveCount: 0,
  distanceMi: 0,
  driveDurationS: 0,
  ratedMiUsed: 0,
  chargeCount: 0,
  energyAddedKwh: 0,
  cost: 0,
  ac: { count: 0, kwh: 0, cost: 0 },
  dc: { count: 0, kwh: 0, cost: 0 },
  range100Samples: 0,
});

type Leg = { p: string; mi: number };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function roadLeg(a: LatLng, b: LatLng, cache: Record<string, Leg & { s: number }>): Promise<(Leg & { s: number }) | undefined> {
  const key = [a.lat, a.lng, b.lat, b.lng].map((n) => n.toFixed(4)).join(',');
  if (cache[key]) return cache[key];
  await sleep(1100);
  const url = `https://router.project-osrm.org/route/v1/driving/${a.lng.toFixed(5)},${a.lat.toFixed(5)};${b.lng.toFixed(5)},${b.lat.toFixed(5)}?overview=full&geometries=polyline`;
  try {
    const res = await fetch(url, { headers: { 'User-Agent': 'route-estimator' } });
    if (!res.ok) return undefined;
    const body = (await res.json()) as { routes?: { geometry: string; distance: number; duration: number }[] };
    const r = body.routes?.[0];
    if (!r) return undefined;
    const pts = simplify(decodePolyline(r.geometry), 40);
    const leg = { p: encodePolyline(pts), mi: Math.round((r.distance / M_PER_MI) * 10) / 10, s: r.duration };
    cache[key] = leg;
    return leg;
  } catch {
    return undefined;
  }
}

async function main() {
  const db: Firestore = openFirestore(PROJECT, process.env.GCLOUD_BIN ?? 'gcloud');
  const tz = ((await db.doc('config/app').get()).data()?.timezone as string | undefined) ?? 'America/Boise';
  const sessions = await teslaSessions(db);
  const publicSites = loadPublicSites(opt('--sites'));
  const cachePath = opt('--cache');
  const cache: Record<string, Leg & { s: number }> = cachePath && existsSync(cachePath) ? JSON.parse(readFileSync(cachePath, 'utf8')) : {};
  const sessionById = new Map(sessions.map((s) => [s.id, s]));

  type Veh = { id: string; ref: FirebaseFirestore.DocumentReference; data(): FirebaseFirestore.DocumentData | undefined };
  const vehicles: { docs: Veh[] } = { docs: (await db.collection('vehicles').get()).docs };
  // --add <vin tail>:<name>:<model> creates a history-only vehicle for a car that only Tesla's bills know.
  const add = opt('--add')?.split(':');
  if (add) {
    const [tailArg = '', name = 'Tesla', model = 'unknown'] = add;
    const vin = [...new Set(sessions.map((s) => s.vin))].find((x) => x.endsWith(tailArg));
    if (!vin) throw new Error(`No billed sessions for a VIN ending ${tailArg}`);
    if (!vehicles.docs.some((d) => d.id === vin)) {
      const own = sessions.filter((s) => s.vin === vin).map((s) => s.startS);
      const data = {
        vin,
        name,
        model,
        sold: true,
        historyOnly: true,
        totals: { driveCount: 0, distanceMi: 0, chargeCount: 0, energyAddedKwh: 0, cost: 0, firstAt: Timestamp.fromMillis(Math.min(...own) * 1000), lastAt: Timestamp.fromMillis(Math.max(...own) * 1000) },
        range100: {},
      };
      const ref = db.collection('vehicles').doc(vin);
      if (commit) await ref.set(data);
      vehicles.docs.push({ id: vin, ref, data: () => data });
      console.log(`…${vin.slice(-4)}: new history-only vehicle "${name}" (${model})`);
    }
  }
  const chargesOf = new Map<string, FirebaseFirestore.QuerySnapshot>();
  const known = new Map<string, LatLng[]>();
  for (const v of vehicles.docs) {
    const cs = await v.ref.collection('charges').get();
    chargesOf.set(v.id, cs);
    for (const d of cs.docs) {
      const c = d.data();
      const site = c.teslaSessionId ? sessionById.get(c.teslaSessionId)?.site : undefined;
      if (site && typeof c.lat === 'number' && typeof c.lng === 'number' && c.source !== 'tesla') {
        known.set(norm(site), [...(known.get(norm(site)) ?? []), { lat: c.lat, lng: c.lng }]);
      }
    }
  }
  const mid = (xs: number[]) => [...xs].sort((x, y) => x - y)[Math.floor(xs.length / 2)]!;
  const where = (site: string | undefined): { at?: LatLng; from: 'recorded' | 'public' | 'none' } => {
    if (!site) return { from: 'none' };
    const k = known.get(norm(site));
    if (k) return { at: { lat: mid(k.map((p) => p.lat)), lng: mid(k.map((p) => p.lng)) }, from: 'recorded' };
    const p = lookupPublic(publicSites, site);
    return p ? { at: p, from: 'public' } : { from: 'none' };
  };

  for (const v of vehicles.docs) {
    const vin = v.id;
    const tail = vin.slice(-4);
    const charges = chargesOf.get(vin)!;
    const have = new Map<string, FirebaseFirestore.DocumentData>();
    for (const d of charges.docs) {
      const c = d.data();
      for (const id of [c.teslaSessionId, ...((c.teslaSessionIds as string[] | undefined) ?? [])]) if (id) have.set(id, c);
    }
    const mine = sessions.filter((s) => s.vin === vin).sort((a, b) => a.startS - b.startS);

    // 1. Charges for billed sessions nothing matched.
    const missing = mine.filter((s) => !have.has(s.id));
    const located = { recorded: 0, public: 0, none: 0 };
    const unresolved = new Set<string>();
    const newDocs: { id: string; data: Record<string, unknown>; month: string; kwh: number; cost: number }[] = [];
    for (const s of missing) {
      const w = where(s.site);
      located[w.from]++;
      if (w.from === 'none' && s.site) unresolved.add(s.site);
      const b = localBucket(s.startS * 1000, tz);
      const kwh = s.kwh ? r2(s.kwh / BILLED_TO_BATTERY) : 0;
      const data: Record<string, unknown> = {
        startAt: Timestamp.fromMillis(s.startS * 1000),
        endAt: Timestamp.fromMillis(s.stopS * 1000),
        durationS: Math.max(0, Math.round(s.stopS - s.startS)),
        day: b.day,
        month: b.month,
        year: b.year,
        energyAddedKwh: kwh,
        type: 'dc',
        currency: s.currency,
        costSource: 'tesla',
        teslaSessionId: s.id,
        source: 'tesla',
      };
      if (s.total > 0) data.cost = s.total;
      if (s.kwh) data.billedKwh = s.kwh;
      if (s.site) data.place = s.site;
      if (w.at) Object.assign(data, { lat: w.at.lat, lng: w.at.lng });
      newDocs.push({ id: `tesla_${s.id.replace(/[^A-Za-z0-9_-]/g, '')}`, data, month: b.month, kwh, cost: s.total > 0 ? s.total : 0 });
    }
    const span = (xs: Session[]) => (xs.length ? `${new Date(xs[0]!.startS * 1000).toISOString().slice(0, 7)} to ${new Date(xs.at(-1)!.startS * 1000).toISOString().slice(0, 7)}` : '');
    console.log(
      `…${tail}: billed sessions ${mine.length}, already on a charge ${mine.filter((s) => have.has(s.id)).length}, to add ${newDocs.length} (${span(missing)}): ` +
        `${r2(newDocs.reduce((t, d) => t + d.kwh, 0))} kWh, $${r2(newDocs.reduce((t, d) => t + d.cost, 0))}; site located from recorded charges ${located.recorded}, public list ${located.public}, not found ${located.none}`,
    );
    if (unresolved.size) console.log(`…${tail}: sites not found: ${[...unresolved].join(' | ')}`);

    // 2. Estimated routes between consecutive stops with no recorded drive in between.
    const legsByMonth = new Map<string, { id: string; p: string; mi: number; est: true }[]>();
    const skipped = { sameSite: 0, tooLong: 0, recorded: 0, implausible: 0, noRoute: 0 };
    if (!flag('--no-routes')) {
      const drives = await v.ref.collection('drives').select('startAt').get();
      const driveStarts = drives.docs.map((d) => d.data().startAt.toMillis() / 1000).sort((a, b) => a - b);
      const driveBetween = (from: number, to: number) => driveStarts.some((t) => t >= from - 900 && t <= to);
      const stops = mine
        .map((s) => {
          const c = have.get(s.id);
          const at = c && typeof c.lat === 'number' && typeof c.lng === 'number' ? { lat: c.lat as number, lng: c.lng as number } : where(s.site).at;
          return at ? { s, at } : undefined;
        })
        .filter((x): x is { s: Session; at: LatLng } => !!x);
      for (let i = 0; i + 1 < stops.length; i++) {
        const a = stops[i]!;
        const b = stops[i + 1]!;
        const gap = b.s.startS - a.s.stopS;
        const crow = haversineM(a.at, b.at);
        if (crow < 8000) skipped.sameSite++;
        else if (gap <= 0) skipped.tooLong++;
        else if (driveBetween(a.s.stopS, b.s.startS)) skipped.recorded++;
        else if (crow / gap > 40) skipped.implausible++;
        else {
          const leg = await roadLeg(a.at, b.at, cache);
          if (!leg) skipped.noRoute++;
          else if (leg.s > gap * 1.35 + 600) skipped.implausible++;
          else {
            const month = localBucket(b.s.startS * 1000, tz).month;
            legsByMonth.set(month, [...(legsByMonth.get(month) ?? []), { id: `est_${Math.round(a.s.stopS)}`, p: leg.p, mi: leg.mi, est: true }]);
          }
        }
      }
      if (cachePath) writeFileSync(cachePath, JSON.stringify(cache));
      const all = [...legsByMonth.values()].flat();
      console.log(
        `…${tail}: estimated legs ${all.length} over ${legsByMonth.size} months, ${Math.round(all.reduce((t, l) => t + l.mi, 0))} mi; ` +
          `skipped ${JSON.stringify(skipped)}; months ${[...legsByMonth.keys()].sort().join(' ')}`,
      );
    }

    if (!commit) continue;
    const monthly = v.ref.collection('monthly');
    const touched = new Set([...newDocs.map((d) => d.month), ...legsByMonth.keys()]);
    for (const m of touched) {
      const ref = monthly.doc(m);
      if (!(await ref.get()).exists) await ref.set(zeroMonth(m));
    }
    const bw = db.bulkWriter();
    for (const d of newDocs) {
      void bw.set(v.ref.collection('charges').doc(d.id), d.data);
      void bw.update(monthly.doc(d.month), {
        chargeCount: FieldValue.increment(1),
        energyAddedKwh: FieldValue.increment(d.kwh),
        cost: FieldValue.increment(d.cost),
        'dc.count': FieldValue.increment(1),
        'dc.kwh': FieldValue.increment(d.kwh),
        'dc.cost': FieldValue.increment(d.cost),
      });
    }
    if (newDocs.length) {
      const totals = (v.data()?.totals ?? {}) as Record<string, unknown>;
      const inc: Record<string, unknown> = {};
      if ('chargeCount' in totals) inc['totals.chargeCount'] = FieldValue.increment(newDocs.length);
      if ('energyAddedKwh' in totals) inc['totals.energyAddedKwh'] = FieldValue.increment(newDocs.reduce((t, d) => t + d.kwh, 0));
      if ('cost' in totals) inc['totals.cost'] = FieldValue.increment(newDocs.reduce((t, d) => t + d.cost, 0));
      if (Object.keys(inc).length) void bw.update(v.ref, inc);
    }
    for (const [month, routes] of legsByMonth) {
      void bw.set(v.ref.collection('routeBundles').doc(`${month}_est`), { month, year: Number(month.slice(0, 4)), est: true, routes });
      void bw.update(monthly.doc(month), { estRouteCount: routes.length, estRouteMi: r2(routes.reduce((t, l) => t + l.mi, 0)) });
    }
    await bw.close();
    console.log(`…${tail}: written`);
  }
  if (!commit) console.log('Dry run. Pass --commit to write.');
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
