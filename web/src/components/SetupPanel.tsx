import { Link } from 'react-router';
import { int } from '../lib/format';
import type { Fmt } from '../lib/format';
import { useDoc } from '../lib/hooks';
import { useFitments, type Fitment } from '../lib/look';
import type { SetupByFitment, SetupPeriod, SetupStats } from '../lib/setup';
import { dayShort } from '../lib/time';
import { Icon } from './icons';
import { Panel } from './insights';
import { Sk } from './ui';

const KM = 1.609344;
const ok = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;

/** Same-name fitments are one thing fitted more than once; the server reports them once, under any of their ids. */
function dedupe(rows: SetupByFitment[]): SetupByFitment[] {
  const seen = new Set<string>();
  return rows.filter((r) => {
    const k = `${r.kind}|${(r.name ?? '').toLowerCase()}`;
    if (!r.name || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/**
 * Efficiency with and without each accessory, and per wheel set. Reads `stats/setup`, which the server works out
 * overnight (docs/SETUP.md), so there are three honest empty states: nothing logged, not computed yet, too few miles.
 */
export default function SetupPanel({ vin, fmt, historyOnly }: { vin: string; fmt: Fmt; historyOnly?: boolean }) {
  const { fitments, loading: fl } = useFitments(vin);
  const { data, loading: sl } = useDoc<SetupStats>(`vehicles/${vin}/stats/setup`);
  const eU = `Wh/${fmt.dU}`;
  const wh = (v: number) => int(fmt.km ? v / KM : v);

  if (fl || sl) {
    return (
      <Panel k="Efficiency by setup" wide>
        <Sk h={18} w="60%" />
        <Sk h={18} />
        <Sk h={18} w="80%" />
      </Panel>
    );
  }
  if (!fitments.length) {
    if (historyOnly) return null;
    return (
      <Panel k="Efficiency by setup" wide>
        <p className="sub" style={{ lineHeight: 1.5 }}>
          Tell Wattwise when a roof rack, tent or wheel set goes on and comes off, and it compares efficiency with and without each one.
        </p>
        <Link className="btn small" to="/settings#setup" style={{ alignSelf: 'flex-start' }}>
          Add your setup
        </Link>
      </Panel>
    );
  }

  const by = dedupe(Array.isArray(data?.byFitment) ? data.byFitment : []);
  const periods: SetupPeriod[] = (Array.isArray(data?.periods) ? data.periods : []).filter((p) => typeof p.from === 'string');
  if (!data || (!by.length && !periods.length)) {
    return (
      <Panel k="Efficiency by setup" wide>
        <div className="hrow" style={{ alignItems: 'flex-start' }}>
          <span className="ricon sm" aria-hidden="true">
            <Icon name="moon" size={16} />
          </span>
          <p className="sub" style={{ lineHeight: 1.5 }}>
            Computed overnight. Your setup is logged ({fitments.length === 1 ? '1 entry' : `${fitments.length} entries`}); the comparison shows up here after the next nightly run.
          </p>
        </div>
      </Panel>
    );
  }

  const extras = by.filter((r) => r.kind !== 'wheels');
  const wheels = by.filter((r) => r.kind === 'wheels');
  const wheelMax = Math.max(1, ...wheels.map((r) => (r.enough && ok(r.withWhPerMi) ? r.withWhPerMi : 0)));
  const bestWheel = wheels.filter((r) => r.enough && ok(r.withWhPerMi)).reduce<SetupByFitment | null>((a, b) => (a === null || b.withWhPerMi! < a.withWhPerMi! ? b : a), null);
  const onNow = (r: SetupByFitment) => fitments.some((f: Fitment) => !f.removedOn && f.kind === r.kind && f.name.toLowerCase() === (r.name ?? '').toLowerCase());
  const adjusted = periods.some((p) => ok(p.tempAdjWhPerMi));
  const miles = (mi: number | undefined) => `${fmt.dist(mi ?? 0)} ${fmt.dU}`;

  return (
    <Panel k="Efficiency by setup" note="all time" wide>
      {extras.length > 0 && (
        <div className="setup-cmp">
          {extras.map((r) => {
            const full = r.enough && ok(r.withWhPerMi) && ok(r.withoutWhPerMi);
            const d = full ? (r.deltaPct ?? ((r.withWhPerMi! - r.withoutWhPerMi!) / r.withoutWhPerMi!) * 100) : null;
            return (
              <div className="setup-acc" key={r.id ?? r.name}>
                <div className="between" style={{ alignItems: 'flex-start' }}>
                  <div style={{ minWidth: 0 }}>
                    <div className="t">
                      {r.name}
                      {onNow(r) && <span className="tagon">On now</span>}
                    </div>
                    <div className="sub">{miles(r.miFitted)} fitted</div>
                  </div>
                  {d !== null && (
                    <div className="n" style={{ fontSize: 22, color: d > 0.5 ? 'var(--amber)' : undefined }} title="Change in consumption with it fitted">
                      {d > 0 ? '+' : ''}
                      {Math.abs(d) < 10 ? d.toFixed(1) : Math.round(d)}%
                    </div>
                  )}
                </div>
                {full ? (
                  <div className="setup-pair" aria-label={`${r.name}: ${wh(r.withWhPerMi!)} ${eU} with, ${wh(r.withoutWhPerMi!)} ${eU} without`}>
                    <span>With</span>
                    <span className="track" aria-hidden="true">
                      <i style={{ width: `${(r.withWhPerMi! / Math.max(r.withWhPerMi!, r.withoutWhPerMi!)) * 100}%`, background: 'var(--text)' }} />
                    </span>
                    <span className="n">{wh(r.withWhPerMi!)}</span>
                    <span>Without</span>
                    <span className="track" aria-hidden="true">
                      <i style={{ width: `${(r.withoutWhPerMi! / Math.max(r.withWhPerMi!, r.withoutWhPerMi!)) * 100}%`, background: 'var(--bar)' }} />
                    </span>
                    <span className="n">{wh(r.withoutWhPerMi!)}</span>
                  </div>
                ) : (
                  <p className="sub">Not enough driving yet to compare.</p>
                )}
              </div>
            );
          })}
        </div>
      )}

      {wheels.length > 0 && (
        <div className="col" style={{ gap: 10 }}>
          <h3 className="k">Wheel sets, {eU}</h3>
          {wheels.map((r) => {
            const full = r.enough && ok(r.withWhPerMi);
            return (
              <div className="hbar setup-wheel" key={r.id ?? r.name}>
                <span style={{ minWidth: 0 }}>
                  <span className="trunc" style={{ display: 'block' }}>
                    {r.name}
                  </span>
                  <span className="sub trunc" style={{ display: 'block', fontSize: 12 }}>
                    {miles(r.miFitted)}
                    {onNow(r) ? ', on now' : ''}
                  </span>
                </span>
                {full ? (
                  <>
                    <span className="track" aria-hidden="true">
                      <i style={{ width: `${(r.withWhPerMi! / wheelMax) * 100}%`, background: r === bestWheel && wheels.length > 1 ? 'var(--lime)' : 'var(--bar)' }} />
                    </span>
                    <span className="n" style={{ textAlign: 'right' }}>
                      {wh(r.withWhPerMi!)}
                    </span>
                  </>
                ) : (
                  <span className="sub" style={{ gridColumn: 'span 2', textAlign: 'right' }}>
                    Not enough driving yet
                  </span>
                )}
              </div>
            );
          })}
        </div>
      )}

      {periods.length > 0 && (
        <details className="setup-periods">
          <summary>
            <span className="k">Every setup, in order</span>
            <Icon name="down" size={16} />
          </summary>
          <table>
            <thead>
              <tr>
                <th scope="col">Setup</th>
                <th scope="col">{fmt.dU}</th>
                <th scope="col">{eU}</th>
                {adjusted && <th scope="col">Evened</th>}
              </tr>
            </thead>
            <tbody>
              {[...periods].reverse().map((p) => (
                <tr key={p.key ?? p.from} className={p.enough ? undefined : 'thin'}>
                  <th scope="row">
                    {p.label || 'No accessories'}
                    <span className="sub">
                      {dayShort(p.from, true)} to {p.to ? dayShort(p.to, true) : 'now'}
                      {p.avgTempC !== undefined ? `, ${fmt.temp(p.avgTempC)}` : ''}
                    </span>
                  </th>
                  <td>{fmt.dist(p.mi ?? 0)}</td>
                  {p.enough && ok(p.netWhPerMi) ? (
                    <>
                      <td>{wh(p.netWhPerMi)}</td>
                      {adjusted && <td>{ok(p.tempAdjWhPerMi) ? wh(p.tempAdjWhPerMi) : ''}</td>}
                    </>
                  ) : (
                    <td colSpan={adjusted ? 2 : 1} className="sub">
                      Not enough yet
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}

      <p className="sub" style={{ lineHeight: 1.45 }}>
        Net consumption while driving, lower is better. {adjusted ? 'Evened figures take out the effect of outside temperature, so a winter setup and a summer one can be compared fairly. ' : 'Seasons differ, so compare setups that saw similar weather. '}
        <Link to="/settings#setup" style={{ color: 'var(--text)', textDecoration: 'underline' }}>
          Edit setup
        </Link>
      </p>
    </Panel>
  );
}
