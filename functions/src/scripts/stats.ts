/**
 * Backfill or recompute the insights documents (docs/STATS.md), `stats/setup` included (docs/SETUP.md).
 *
 *   npm run stats -- --all                 dry run for every vehicle: compute and summarise, write nothing
 *   npm run stats -- --vin 1234            one vehicle, by the last characters of its VIN or by its name
 *   npm run stats -- --all --commit        write vehicles/{vin}/stats/*, then read back and compare
 *
 * Sold vehicles are included here (the nightly job never touches them).
 * Authenticates with your gcloud login (`gcloud auth login`); no key files.
 * Options: --project <id>, --gcloud <path to gcloud> (default $GCLOUD_BIN or "gcloud").
 * Prints counts and headline numbers only: no coordinates, place names or full VINs.
 */
import { execFile } from 'node:child_process';
import { parseArgs, promisify } from 'node:util';
import { Firestore } from 'firebase-admin/firestore';
import { GoogleAuth, OAuth2Client } from 'google-auth-library';
import { loadAppConfig, loadPlaces } from '../firebase';
import { buildStats } from '../stats/build';
import { loadFitments, loadStatsInput, setupDocument, setupKey, toDocuments, writeStats } from '../stats/run';
import { buildSetup, type SetupStats } from '../stats/setup';
import type { StatsOutput } from '../stats/types';
import type { VehicleModel } from '../types';
import { vinTail } from '../util/units';

const execFileP = promisify(execFile);

/** Firestore with the caller's gcloud access token, refreshed the same way before it expires. */
function openFirestore(projectId: string, gcloudBin: string): Firestore {
  const client = new OAuth2Client();
  client.refreshHandler = async () => {
    const { stdout } = await execFileP(gcloudBin, ['auth', 'print-access-token'], { timeout: 60_000 });
    const token = stdout.trim();
    if (!token) throw new Error('gcloud returned an empty access token');
    return { access_token: token, expiry_date: Date.now() + 40 * 60_000 };
  };
  client.setCredentials({ access_token: 'pending', expiry_date: 1 }); // forces the first request through refreshHandler
  const auth = new GoogleAuth({ authClient: client, projectId });
  // gax accepts a ready GoogleAuth instance; the typings do not list it.
  return new Firestore({ projectId, ignoreUndefinedProperties: true, ...({ auth } as object) });
}

function summarise(tail: string, name: string, sold: boolean, out: StatsOutput, sizes: { id: string; bytes: number }[]): void {
  const l = out.lifetime;
  const t = l.totals;
  const line = (label: string, value: unknown): void => console.log(`  ${label.padEnd(22)} ${String(value)}`);
  console.log(`\n${name} (${tail})${sold ? ' [sold]' : ''}`);
  line('drives', `${t.driveCount} over ${t.distanceMi} mi, ${t.daysDriven} days driven of ${t.daysCovered}`);
  line('charges', `${t.chargeCount} (${t.topUpCount} top-ups), ${t.energyAddedKwh} kWh, cost ${t.cost} on ${t.costKnownKwh} kWh`);
  line('ac / dc', `${t.ac.count} / ${t.dc.count} sessions, ${t.ac.kwh} / ${t.dc.kwh} kWh`);
  line('k', `${l.k} Wh per rated mile (${l.kSource})`);
  line('consumption', `net ${t.netWhPerMi ?? '-'} Wh/mi, gross ${t.grossWhPerMi ?? '-'} Wh/mi, efficiency ${t.effPct ?? '-'}%`);
  line('odometer', `${t.odometerMi ?? '-'} mi, moved ${t.odometerDeltaMi ?? '-'} mi (logged ${t.distanceMi})`);
  line('unique cells', t.uniqueCells ?? '-');
  if (l.capacity) {
    const c = l.capacity;
    const first = c.series[0];
    const last = c.series[c.series.length - 1];
    line('capacity', `${c.newKwh} kWh new, ${c.nowKwh} now: ${c.degradationPct}% lost (band ${c.lowPct} to ${c.highPct}), ${c.series.length} fortnights`);
    line('range at 100%', `${first?.rangeMi} mi (${first?.day}) to ${last?.rangeMi} mi (${last?.day}), best ${Math.max(...c.series.map((p) => p.rangeMi))}`);
  }
  if (l.projection) {
    line('projection', `${l.projection.method}, ${l.projection.perYearPct}% a year; ${l.projection.at.map((a) => `${a.odometerMi / 1000}k: ${a.pct}% (${a.lowPct}-${a.highPct})`).join(', ')}`);
  }
  line('cycles', l.charging.cycles ?? '-');
  line('drain', `${l.drain.gaps} gaps, ${l.drain.hours} h, ${l.drain.avgW ?? '-'} W, ${l.drain.miPerDay ?? '-'} mi/day, ${l.drain.pctPerDay ?? '-'} %/day`);
  if (l.mileage) line('mileage', `${l.mileage.perDay30} mi/day (30 d), ${l.mileage.perDay365} mi/day (365 d), ${l.mileage.projectedYearMi} mi/year`);
  line('regions', `${l.visited.regions.length} in ${l.visited.countries.join(', ') || '-'}: ${l.visited.regions.map((r) => `${r.code.slice(3)} ${r.drives}`).join(', ')}`);
  line('farthest from home', `${l.visited.farthestFromHomeMi ?? '-'} mi`);
  line('destinations', `${l.destinations.length} (${l.destinations.filter((d) => d.name).length} named), visits ${l.destinations.map((d) => d.visits).join(', ')}`);
  line('charging places', `${l.charging.topPlaces.length}, sessions ${l.charging.topPlaces.map((p) => p.count).join(', ')}`);
  line('trips', `${out.trips.trips.length} kept`);
  for (const trip of out.trips.trips.slice(0, 8)) {
    console.log(`      ${trip.startDay}  ${trip.title}  (${trip.distanceMi} mi, ${trip.driveCount} drives, farthest ${trip.farthestMi} mi)`);
  }
  line('milestones', l.milestones?.length ?? 0);
  line('records', Object.entries(l.records).map(([key, r]) => `${key} ${r.value}${r.day ? ` (${r.day})` : r.label ? ` (${r.label})` : ''}`).join('; '));
  line('years', out.years.map((y) => `${y.year}: ${y.totals.distanceMi} mi, ${y.totals.netWhPerMi ?? '-'} Wh/mi`).join('; '));
  line('documents', sizes.map((s) => `${s.id} ${(s.bytes / 1024).toFixed(1)} KB`).join(', '));
}

/** Efficiency by setup: figures only, with a count in place of each accessory's name. */
function summariseSetup(setup: SetupStats, fitments: number): void {
  const line = (label: string, value: unknown): void => console.log(`  ${label.padEnd(22)} ${String(value)}`);
  line('setup', `${fitments} fitment(s), ${setup.periods.length} period(s), ${setup.byFitment.length} item(s)`);
  for (const p of setup.periods) {
    console.log(
      `      ${p.from} to ${p.to ?? 'now'}  ${p.fitmentIds.length} fitted, ${p.mi} mi, ${p.drives} drives, ${p.netWhPerMi ?? '-'} Wh/mi, adjusted ${p.tempAdjWhPerMi ?? '-'}${p.enough ? '' : ' (not enough)'}`,
    );
  }
  for (const [i, f] of setup.byFitment.entries()) {
    console.log(
      `      ${f.kind} ${i + 1}: ${f.miFitted} mi fitted, with ${f.withWhPerMi ?? '-'}, without ${f.withoutWhPerMi ?? '-'} Wh/mi, ${f.deltaPct ?? '-'}%${f.enough ? '' : ' (not enough)'}`,
    );
  }
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      all: { type: 'boolean', default: false },
      vin: { type: 'string', multiple: true, default: [] },
      'dry-run': { type: 'boolean', default: false },
      commit: { type: 'boolean', default: false },
      project: { type: 'string', default: process.env.GCLOUD_PROJECT ?? 'wattwise-tesla-4821' },
      gcloud: { type: 'string', default: process.env.GCLOUD_BIN ?? 'gcloud' },
    },
  });
  if (values.all === (values.vin.length > 0)) {
    console.error('Choose --all or --vin <last characters of the VIN, or the vehicle name>.');
    return 2;
  }
  if (values.commit && values['dry-run']) {
    console.error('Choose one of --dry-run and --commit.');
    return 2;
  }

  const fs = openFirestore(values.project, values.gcloud);
  const [config, places, vehicles] = await Promise.all([loadAppConfig(fs), loadPlaces(fs), fs.collection('vehicles').get()]);
  const wanted = vehicles.docs.filter((doc) => {
    if (values.all) return true;
    const name = String(doc.data().name ?? '').toLowerCase();
    return values.vin.some((v) => doc.id.toLowerCase().endsWith(v.toLowerCase()) || name === v.toLowerCase());
  });
  if (wanted.length === 0) {
    console.error('No vehicle matches.');
    return 1;
  }
  console.log(`${values.commit ? 'Commit' : 'Dry run'}: ${wanted.length} vehicle(s), timezone ${config.timezone}, ${places.length} saved place(s)`);

  let ok = true;
  for (const doc of wanted) {
    const v = doc.data();
    const tail = vinTail(doc.id);
    const now = Date.now();
    const model = v.model as VehicleModel | undefined;
    const [input, fitments] = await Promise.all([loadStatsInput(fs, doc.id, { timezone: config.timezone, places, model, now }), loadFitments(fs, doc.id)]);
    const out = buildStats(input);
    const docs = toDocuments(out);
    const setup = buildSetup({ drives: input.drives, charges: input.charges, fitments, timezone: config.timezone, model, now });
    docs.push(setupDocument(setup, setupKey(fitments, v, config.timezone)));
    summarise(tail, String(v.name ?? 'Tesla'), v.sold === true, out, docs);
    summariseSetup(setup, fitments.length);

    const totals = v.totals ?? {};
    const drift =
      Math.abs((totals.distanceMi ?? 0) - out.lifetime.totals.distanceMi) > 1 ||
      totals.driveCount !== out.lifetime.totals.driveCount ||
      totals.chargeCount !== out.lifetime.totals.chargeCount ||
      Math.abs((totals.energyAddedKwh ?? 0) - out.lifetime.totals.energyAddedKwh) > 1;
    console.log(
      `  vehicle totals         ${totals.driveCount} drives, ${totals.distanceMi} mi, ${totals.chargeCount} charges, ${totals.energyAddedKwh} kWh: ${drift ? 'DIFFERENT' : 'agree'}`,
    );
    if (drift) ok = false;

    if (!values.commit) continue;
    await writeStats(fs, doc.id, docs);
    const back = await fs.collection(`vehicles/${doc.id}/stats`).get();
    const stored = new Map(back.docs.map((d) => [d.id, d.data()]));
    const missing = docs.filter((d) => !stored.has(d.id)).map((d) => d.id);
    const life = stored.get('lifetime');
    const same =
      missing.length === 0 &&
      life?.totals?.distanceMi === out.lifetime.totals.distanceMi &&
      life?.totals?.driveCount === out.lifetime.totals.driveCount &&
      Array.isArray(stored.get('trips')?.trips) &&
      stored.get('trips')!.trips.length === out.trips.trips.length &&
      Array.isArray(stored.get('setup')?.periods) &&
      stored.get('setup')!.periods.length === setup.periods.length;
    console.log(`  written                ${docs.length} documents; read back ${back.size}: ${same ? 'match' : `MISMATCH ${missing.join(' ')}`}`);
    const stale = back.docs.map((d) => d.id).filter((id) => !docs.some((d) => d.id === id));
    if (stale.length > 0) console.log(`  not produced this run  ${stale.join(', ')} (left in place)`);
    if (!same) ok = false;
  }
  if (!values.commit) console.log('\nDry run: nothing was written. Add --commit to write.');
  return ok ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  },
);
