import { useMemo } from 'react';
import { RangeLine, type RangePoint } from '../components/charts';
import { Empty, FilterButton, Sk } from '../components/ui';
import { useMonthly } from '../lib/hooks';
import { monthLabel, monthName } from '../lib/time';
import type { Vehicle } from '../lib/types';
import { useData, vehicleLabel } from '../state/data';

const monthIndex = (key: string): number => {
  const [y, m] = key.split('-').map(Number);
  return y * 12 + (m - 1);
};

function OtherVehicle({ v, onPick }: { v: Vehicle; onPick: () => void }) {
  const { fmt } = useData();
  const r = v.range100 ?? {};
  if (!r.latestMi) return null;
  const pct = r.firstMi ? Math.round(((r.latestMi - r.firstMi) / r.firstMi) * 100) : null;
  const firstLabel = r.firstMonth ? (r.firstMonth.slice(0, 4) === r.latestMonth?.slice(0, 4) ? monthName(Number(r.firstMonth.slice(5))) : r.firstMonth.slice(0, 4)) : '';
  return (
    <button className="row" style={{ borderTop: 0, background: 'var(--surface)', borderRadius: 14, padding: '8px 14px' }} onClick={onPick} aria-label={`Show ${v.name}`}>
      <span>
        <span className="t">{vehicleLabel(v)}</span>
        <span className="sub">
          {r.firstMi && r.firstMonth !== r.latestMonth ? `${fmt.dist(r.firstMi)} in ${firstLabel}, ${fmt.dist(r.latestMi)} ${v.sold ? 'at the end' : 'now'}` : `${fmt.dist(r.latestMi)} ${fmt.dU} ${v.sold ? 'at the end' : 'now'}`}
        </span>
      </span>
      <span className="n" style={{ fontSize: 17 }}>
        {pct === null ? '' : `${pct > 0 ? '+' : ''}${pct}%`}
      </span>
    </button>
  );
}

export default function Battery() {
  const { vehicle, vehicles, vehiclesLoading, setVin, fmt } = useData();
  const { months, loading } = useMonthly(vehicle?.vin);

  const model = useMemo(() => {
    const readings = months.filter((m) => typeof m.range100Mi === 'number' && m.range100Mi > 0);
    if (!readings.length) return null;
    const base = monthIndex(readings[0].month);
    const points: RangePoint[] = readings.map((m) => ({ i: monthIndex(m.month) - base, month: m.month, value: fmt.conv(m.range100Mi!) }));
    const first = readings[0];
    const latest = readings[readings.length - 1];
    // Loss per calendar year: the year's last reading against the previous year's last (or the very first reading).
    const byYear = new Map<number, number>();
    for (const m of readings) byYear.set(m.year, m.range100Mi!);
    const years: { year: number; lost: number }[] = [];
    let prev = first.range100Mi!;
    for (const [year, last] of [...byYear.entries()].sort((a, b) => a[0] - b[0])) {
      years.push({ year, lost: prev - last });
      prev = last;
    }
    return { points, first, latest, years };
  }, [months, fmt]);

  const others = vehicles.filter((v) => v.vin !== vehicle?.vin);

  return (
    <div className="page fade">
      <div className="between">
        <h1 className="h1">Battery health</h1>
        <FilterButton withYear={false} />
      </div>

      {vehiclesLoading || loading ? (
        <>
          <Sk h={80} r={10} />
          <Sk h={190} r={14} />
          <Sk h={150} r={14} />
        </>
      ) : !vehicle ? (
        <Empty title="No cars yet">Connect Tesla in Settings, or wait for the import to finish.</Empty>
      ) : !model ? (
        <Empty title="No readings yet">
          Range at 100% is worked out each time {vehicle.name} finishes a charge at 80% or higher. The first one will show up here.
        </Empty>
      ) : (
        (() => {
          const firstMi = model.first.range100Mi!;
          const latestMi = model.latest.range100Mi!;
          const pct = Math.round(((latestMi - firstMi) / firstMi) * 100);
          const single = model.points.length === 1;
          const maxLoss = Math.max(1, ...model.years.map((y) => y.lost));
          const now = vehicle.sold ? 'at the end' : 'now';
          return (
            <>
              <div className="between clear-rail" style={{ alignItems: 'flex-end' }}>
                <div>
                  <div className="n" style={{ fontSize: 64, lineHeight: 1, letterSpacing: '-0.03em' }}>
                    {fmt.dist(latestMi)}
                    <span style={{ fontSize: 24, color: 'var(--muted)', letterSpacing: 0 }}> {fmt.dU}</span>
                  </div>
                  <div className="sub" style={{ paddingTop: 6 }}>
                    rated range at 100%{vehicle.sold ? `, ${monthLabel(model.latest.month)}` : ''}
                  </div>
                </div>
                {!single && (
                  <div style={{ textAlign: 'right' }}>
                    <div className="n" style={{ fontSize: 24, color: pct <= -10 ? 'var(--amber)' : undefined }}>
                      {pct > 0 ? '+' : ''}
                      {pct}%
                    </div>
                    <div className="sub">since {monthLabel(model.first.month)}</div>
                  </div>
                )}
              </div>

              {!single && (
                <div className="card col" style={{ gap: 10 }}>
                  <div className="between baseline">
                    <span className="k">Range at 100%</span>
                    <span className="sub">
                      {fmt.dist(firstMi)} then, {fmt.dist(latestMi)} {now}
                    </span>
                  </div>
                  <RangeLine
                    points={model.points}
                    format={(v) => String(Math.round(v))}
                    monthText={(m) => monthLabel(m)}
                    aria={`Rated range at 100 percent, from ${fmt.dist(firstMi)} ${fmt.dU} in ${monthLabel(model.first.month)} to ${fmt.dist(latestMi)} ${fmt.dU} in ${monthLabel(model.latest.month)}`}
                  />
                </div>
              )}

              {model.years.length > 1 && (
                <div className="card col" style={{ gap: 12 }}>
                  <div className="k">Range lost each year</div>
                  {model.years.map((y) => {
                    const lost = Math.round(fmt.conv(y.lost));
                    return (
                      <div key={y.year} style={{ display: 'grid', gridTemplateColumns: '44px 1fr 64px', alignItems: 'center', gap: 10, fontSize: 14 }}>
                        <span>{y.year}</span>
                        <span style={{ height: 8, borderRadius: 4, background: 'var(--line)' }} aria-hidden="true">
                          <span style={{ display: 'block', width: `${Math.max(0, (y.lost / maxLoss) * 100)}%`, height: 8, borderRadius: 4, background: 'var(--amber)' }} />
                        </span>
                        <span className="n" style={{ textAlign: 'right' }}>
                          {lost > 0 ? `-${lost}` : lost < 0 ? `+${-lost}` : '0'} {fmt.dU}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          );
        })()
      )}

      {!vehiclesLoading && others.map((v) => <OtherVehicle key={v.vin} v={v} onPick={() => setVin(v.vin)} />)}

      {model && <div className="sub" style={{ lineHeight: 1.45 }}>Worked out from charges that ended at 80% or higher. Cold weather and software updates move it a little from month to month.</div>}
    </div>
  );
}
