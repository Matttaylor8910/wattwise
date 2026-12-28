import { DEFAULT_SETTINGS } from '../../lib/defaults';
import { errorMessage } from '../../lib/firebase';
import type { Settings } from '../../lib/types';
import { useData } from '../../state/data';
import { Stepper, toast } from '../ui';

type Key = keyof Settings['comparison'];

const ROWS: { key: Key; t: string; d: string; min: number; max: number; step: number; format: (v: number) => string }[] = [
  { key: 'mpg', t: 'Fuel economy', d: 'What the gas car would get, in miles per gallon.', min: 10, max: 60, step: 0.5, format: (v) => `${v.toFixed(1)} mpg` },
  { key: 'gasPricePerGal', t: 'Gas price', d: 'Per gallon, averaged over the period.', min: 1, max: 9, step: 0.05, format: (v) => `$${v.toFixed(2)}` },
  { key: 'gridKgPerKwh', t: 'Grid carbon', d: 'Kilograms of CO2 for each kWh from your grid.', min: 0, max: 1.2, step: 0.01, format: (v) => `${+v.toFixed(3)} kg` },
  { key: 'chargeLossPct', t: 'Charging loss', d: 'Energy drawn from the wall that never reaches the battery.', min: 0, max: 30, step: 1, format: (v) => `${Math.round(v)}%` },
];

/** The four assumptions behind savings and CO2, as stepper rows. Used in Settings and on the Savings page. */
export function ComparisonRows() {
  const { settings, updateSettings } = useData();
  const c = settings.comparison;
  const d = DEFAULT_SETTINGS.comparison;
  const save = (patch: Partial<Settings['comparison']>) => updateSettings({ comparison: patch }).catch((e) => toast(errorMessage(e)));
  const changed = ROWS.some((r) => Math.abs(c[r.key] - d[r.key]) > 1e-9);
  return (
    <>
      {ROWS.map((r) => (
        <div className="set" key={r.key}>
          <div style={{ minWidth: 0 }}>
            <div className="t">{r.t}</div>
            <div className="d">{r.d}</div>
          </div>
          <Stepper label={r.t.toLowerCase()} value={Math.min(r.max, Math.max(r.min, c[r.key]))} min={r.min} max={r.max} step={r.step} format={r.format} onChange={(v) => save({ [r.key]: v })} />
        </div>
      ))}
      <div className="set" style={{ minHeight: 52 }}>
        <div className="d" style={{ marginTop: 0 }}>
          {changed ? 'Changed from the defaults.' : `Defaults: ${d.mpg} mpg, $${d.gasPricePerGal.toFixed(2)} a gallon, ${d.gridKgPerKwh} kg per kWh, ${d.chargeLossPct}% loss.`}
        </div>
        {changed && (
          <button className="btn small" onClick={() => save({ ...d })}>
            Reset
          </button>
        )}
      </div>
    </>
  );
}

export default function Comparison() {
  return (
    <section className="section" id="comparison" aria-labelledby="comparison-h">
      <h2 className="k" id="comparison-h">
        Comparison car
      </h2>
      <div className="card">
        <ComparisonRows />
      </div>
      <p className="sub" style={{ lineHeight: 1.45 }}>
        Savings and CO2 in Insights are measured against this gas car. The defaults are the US averages for a new car, regular gas and the grid.
      </p>
    </section>
  );
}
