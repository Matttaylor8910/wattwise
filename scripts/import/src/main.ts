import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { buildVehicle, type VehicleBuild } from './build.ts';
import { commitVehicle, findStale, plannedDocs, pruneStale, verifyVehicle } from './commit.ts';
import { openFirestore } from './firestore.ts';
import { loadExports, type ExportYear } from './load.ts';
import { printSummary } from './report.ts';

const HELP = `Teslascope CSV export -> Firestore (docs/ARCHITECTURE.md)

  npm run import                      dry run: parse, build, validate, summarise (writes nothing)
  npm run import -- --commit          write to Firestore, then read everything back and compare
  npm run import -- --verify          only read back and compare with what a run would write

Options
  --root <dir>        export root, <root>/<vehicle>/<year>/*.csv   (default ../../imports/teslascope)
  --project <id>      Firebase project                             (default wattwise-tesla-4821)
  --timezone <iana>   household timezone for day/month/year        (default America/Boise)
  --vehicle <folder>  only this vehicle folder (repeatable)
  --sold <folder>     mark this vehicle as sold (repeatable)
  --gcloud <path>     gcloud binary used for the access token      (default $GCLOUD_BIN or "gcloud")
  --prune             with --commit: delete importer-owned documents this run no longer produces
  --dump <dir>        write the built documents as JSON lines (private data: keep it out of the repo)
`;

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      'dry-run': { type: 'boolean', default: false },
      commit: { type: 'boolean', default: false },
      verify: { type: 'boolean', default: false },
      prune: { type: 'boolean', default: false },
      root: { type: 'string' },
      project: { type: 'string', default: 'wattwise-tesla-4821' },
      timezone: { type: 'string', default: 'America/Boise' },
      vehicle: { type: 'string', multiple: true, default: [] },
      sold: { type: 'string', multiple: true, default: [] },
      gcloud: { type: 'string' },
      dump: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (values.help) {
    console.log(HELP);
    return 0;
  }
  if (values.commit && values['dry-run']) {
    console.error('Choose one of --dry-run and --commit.');
    return 2;
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const root = resolve(values.root ?? join(here, '..', '..', '..', 'imports', 'teslascope'));
  const timeZone = values.timezone!;
  new Intl.DateTimeFormat('en-US', { timeZone }); // throws on an unknown zone

  console.log(`Reading ${values.root ? root : 'imports/teslascope'} (timezone ${timeZone})`);
  const exports = loadExports(root);
  const byFolder = new Map<string, ExportYear[]>();
  for (const e of exports) {
    if (values.vehicle!.length && !values.vehicle!.includes(e.folder)) continue;
    let list = byFolder.get(e.folder);
    if (!list) byFolder.set(e.folder, (list = []));
    list.push(e);
  }
  if (byFolder.size === 0) {
    console.error('No exports found.');
    return 1;
  }
  for (const s of values.sold!) if (!byFolder.has(s)) throw new Error(`--sold ${s}: no such vehicle folder`);

  const builds: VehicleBuild[] = [];
  for (const [folder, years] of byFolder) {
    console.log(`Building ${folder}: ${years.map((y) => y.year).join(', ')}`);
    builds.push(buildVehicle(folder, years, { timeZone, sold: values.sold!.includes(folder) }));
  }
  const vins = new Set(builds.map((b) => b.vin));
  if (vins.size !== builds.length) throw new Error('two vehicle folders hold the same VIN');

  let errors = 0;
  let total = 0;
  for (const b of builds) {
    printSummary(b);
    errors += b.errors.length;
    total += plannedDocs(b).length + 1;
  }
  console.log(`\nDocuments to write: ${total.toLocaleString('en-US')} across ${builds.length} vehicle(s)`);

  if (values.dump) {
    const dir = resolve(values.dump);
    mkdirSync(dir, { recursive: true });
    for (const b of builds) {
      const lines = plannedDocs(b).map((d) => JSON.stringify({ path: d.path, data: d.data }));
      lines.unshift(JSON.stringify({ path: `vehicles/${b.vin}`, data: b.fields }));
      writeFileSync(join(dir, `${b.folder}.jsonl`), lines.join('\n') + '\n');
    }
    console.log(`Dumped built documents to ${dir}`);
  }

  if (errors > 0) {
    console.error(`\n${errors} validation error(s): nothing will be written.`);
    return 1;
  }
  if (!values.commit && !values.verify) {
    console.log('\nDry run only. Re-run with --commit to write.');
    return 0;
  }

  const db = openFirestore(values.project!, values.gcloud ?? process.env['GCLOUD_BIN'] ?? 'gcloud');
  let failed = 0;
  if (values.commit) {
    console.log(`\nWriting to project ${values.project}`);
    for (const b of builds) {
      const r = await commitVehicle(db, b, console.log);
      failed += r.failed;
      const stale = await findStale(db, b);
      if (stale.length) {
        console.log(`  ${b.fields.name}: ${stale.length} importer-owned document(s) in Firestore are no longer produced${values.prune ? ', deleting' : ' (use --prune to delete)'}`);
        if (values.prune) await pruneStale(db, stale);
      }
    }
    if (failed) {
      console.error(`${failed} write(s) failed. Re-run --commit; it is safe to repeat.`);
      return 1;
    }
  }

  console.log('\nReading back from Firestore');
  let bad = 0;
  for (const b of builds) {
    const r = await verifyVehicle(db, b);
    const counts = Object.entries(r.counts)
      .map(([k, c]) => `${k} ${c.found}/${c.expected}${c.found === c.expected ? '' : ' MISMATCH'}`)
      .join(', ');
    console.log(`  ${b.fields.name}: ${counts}; ${r.compared} documents compared field by field, ${r.mismatched.length} differ, ${r.missing.length} missing; vehicle document ${r.vehicleProblems.length ? r.vehicleProblems.join('; ') : 'ok'}`);
    for (const m of [...r.mismatched, ...r.missing].slice(0, 10)) console.log(`    problem: ${m}`);
    bad += r.mismatched.length + r.missing.length + r.vehicleProblems.length;
    for (const c of Object.values(r.counts)) if (c.found !== c.expected) bad++;
  }
  if (bad) {
    console.error('Verification found differences.');
    return 1;
  }
  console.log('Verified: Firestore matches this build exactly.');
  return 0;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  },
);
