import { useMemo, useState } from 'react';
import { RangeLine, type RangePoint } from '../components/charts';
import { LineChart, SrTable, fitLine, type LineSeries } from '../components/insightCharts';
import { How, KV, Panel, kFact, round2 } from '../components/insights';
import { Empty, FilterButton, Segmented, Sk } from '../components/ui';
import { int, one } from '../lib/format';
import { useDoc, useMonthly } from '../lib/hooks';
import { HISTORY_ONLY } from '../lib/layout';
import { useFitments } from '../lib/look';
import { setupChanges } from '../lib/setup';
import { arr, num, type StatsDoc } from '../lib/statsTypes';
import { dayShort, monthLabel, monthName } from '../lib/time';
import type { Vehicle } from '../lib/types';
import { useData, vehicleLabel } from '../state/data';
import { BackLink } from './DriveDetail';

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

const dayNumber = (day: string): number => {
  const [y, m, d] = day.split('-').map(Number);
  return Date.UTC(y, m - 1, d) / 864e5;
};
const dayOfNumber = (n: number): string => new Date(n * 864e5).toISOString().slice(0, 10);
/** "about 3%" from 3.2; "under 1%" for anything that rounds to nothing. */
const aboutPct = (p: number): string => (p < 0.5 ? 'under 1%' : `about ${Math.round(p)}%`);

/** Capacity, degradation, projection and cycles from the lifetime stats document. Renders nothing it has no data for. */
function Capacity({ stats, vehicle }: { stats: StatsDoc; vehicle: Vehicle }) {
  const { fmt } = useData();
  const [view, setView] = useState<'kwh' | 'range'>('kwh');
  const cap = stats.capacity;
  const k = kFact(stats);
  const nowWord = vehicle.sold ? 'at the end' : 'now';

  const series = useMemo(
    () =>
      arr(cap?.series)
        .filter((p) => /^\d{4}-\d{2}-\d{2}$/.test(p.day ?? '') && num(p.kwh) !== undefined)
        .sort((a, b) => a.day!.localeCompare(b.day!)),
    [cap],
  );
  const readings = series.reduce((s, p) => s + (p.n ?? 1), 0);
  const newKwh = num(cap?.newKwh);
  const nowKwh = num(cap?.nowKwh) ?? series[series.length - 1]?.kwh;
  const deg = num(cap?.degradationPct) ?? (newKwh && nowKwh ? ((newKwh - nowKwh) / newKwh) * 100 : undefined);
  const low = num(cap?.lowPct);
  const high = num(cap?.highPct);
  const hasBand = low !== undefined && high !== undefined && high >= low;
  // The spread of recent readings, carried along the line as its band.
  const below = hasBand && newKwh && nowKwh ? Math.max(0, nowKwh - newKwh * (1 - high / 100)) : 0;
  const above = hasBand && newKwh && nowKwh ? Math.max(0, newKwh * (1 - low / 100) - nowKwh) : 0;

  const timeChart = useMemo(() => {
    const pts = series.filter((p) => view === 'kwh' || num(p.rangeMi) !== undefined);
    if (pts.length < 2) return null;
    const scale = (p: (typeof pts)[number]) => (view === 'kwh' ? 1 : fmt.conv(p.rangeMi!) / p.kwh!);
    const val = (p: (typeof pts)[number]) => (view === 'kwh' ? p.kwh! : fmt.conv(p.rangeMi!));
    const line: LineSeries = { key: 'cap', label: view === 'kwh' ? 'Capacity' : 'Rated range at 100%', color: 'var(--lime)', dots: pts.length <= 40, points: pts.map((p) => ({ x: dayNumber(p.day!), y: val(p), faded: (p.n ?? 1) < 2 })) };
    const band = below + above > 0 ? { color: 'var(--lime)', label: 'spread of recent readings', points: pts.map((p) => ({ x: dayNumber(p.day!), lo: val(p) - below * scale(p), hi: val(p) + above * scale(p) })) } : undefined;
    const y0 = Number(pts[0].day!.slice(0, 4));
    const y1 = Number(pts[pts.length - 1].day!.slice(0, 4));
    const ticks: { x: number; label: string }[] = [];
    for (let y = y0 + 1; y <= y1; y++) ticks.push({ x: Date.UTC(y, 0, 1) / 864e5, label: String(y) });
    if (ticks.length < 2) {
      ticks.length = 0;
      ticks.push({ x: dayNumber(pts[0].day!), label: dayShort(pts[0].day, true) }, { x: dayNumber(pts[pts.length - 1].day!), label: dayShort(pts[pts.length - 1].day, true) });
    }
    return { line, band, ticks, pts };
  }, [series, view, fmt, below, above]);

  const scatter = useMemo(() => {
    const pts = series.filter((p) => num(p.odometerMi) !== undefined).map((p) => ({ x: fmt.conv(p.odometerMi!), y: p.kwh! }));
    if (pts.length < 3) return null;
    const fit = fitLine(pts);
    const x0 = Math.min(...pts.map((p) => p.x));
    const x1 = Math.max(...pts.map((p) => p.x));
    const s: LineSeries[] = [{ key: 'pts', label: 'Two-week estimate', color: 'var(--lime)', dots: 'only', points: pts }];
    let band;
    if (fit && x1 > x0) {
      const at = (x: number) => fit.slope * x + fit.intercept;
      s.push({ key: 'fit', label: 'Trend', color: 'var(--text)', width: 2, quiet: true, points: [{ x: x0, y: at(x0) }, { x: x1, y: at(x1) }] });
      band = { color: 'var(--text)', label: 'usual scatter', points: [x0, x1].map((x) => ({ x, lo: at(x) - fit.resid, hi: at(x) + fit.resid })) };
    }
    const per10k = fit ? -fit.slope * 10000 : null;
    return { s, band, per10k, x0, x1, n: pts.length };
  }, [series, fmt]);

  const proj = stats.projection;
  const rows = arr(proj?.at).filter((r) => num(r.odometerMi) !== undefined && num(r.pct) !== undefined);
  const cycles = num(stats.charging?.cycles);
  if (nowKwh === undefined && !rows.length && cycles === undefined) return null;
  const scale = Math.max(10, (high ?? deg ?? 0) * 1.4);

  return (
    <>
      {nowKwh !== undefined && (
        <Panel k="Usable capacity" note="estimated">
          <div className="grid2">
            <div>
              <div className="n" style={{ fontSize: 28 }}>
                {one(nowKwh)}
                <span style={{ fontSize: 15, color: 'var(--muted)' }}> kWh</span>
              </div>
              <div className="sub">{nowWord}</div>
            </div>
            {newKwh !== undefined && (
              <div>
                <div className="n" style={{ fontSize: 28 }}>
                  {one(newKwh)}
                  <span style={{ fontSize: 15, color: 'var(--muted)' }}> kWh</span>
                </div>
                <div className="sub">at its best</div>
              </div>
            )}
          </div>
          {deg !== undefined && (
            <div className="col" style={{ gap: 8 }}>
              <div className="between baseline">
                <span style={{ fontSize: 15, fontWeight: 500, color: deg >= 10 ? 'var(--amber)' : undefined }}>{deg < 0.5 ? 'About as good as its best' : `${aboutPct(deg)[0].toUpperCase()}${aboutPct(deg).slice(1)} below its best`}</span>
                {hasBand && <span className="sub">likely {Math.round(low)} to {Math.round(high)}%</span>}
              </div>
              <div
                role="img"
                aria-label={`Capacity lost: ${aboutPct(deg)}${hasBand ? `, likely between ${Math.round(low)} and ${Math.round(high)} percent` : ''}`}
                style={{ position: 'relative', height: 8, borderRadius: 4, background: 'var(--line)' }}
              >
                {hasBand && <span style={{ position: 'absolute', top: 0, bottom: 0, left: `${Math.min(100, (low / scale) * 100)}%`, width: `${Math.max(2, Math.min(100, ((high - low) / scale) * 100))}%`, borderRadius: 4, background: deg >= 10 ? 'var(--amber)' : 'var(--lime)', opacity: 0.4 }} />}
                <span style={{ position: 'absolute', top: -3, width: 3, height: 14, borderRadius: 2, left: `calc(${Math.min(100, (Math.max(0, deg) / scale) * 100)}% - 1px)`, background: deg >= 10 ? 'var(--amber)' : 'var(--lime)' }} />
              </div>
              <div className="between sub" style={{ fontSize: 12 }} aria-hidden="true">
                <span>0%</span>
                <span>{Math.round(scale)}% lost</span>
              </div>
            </div>
          )}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0 18px' }}>
            <How id="capacity" n={readings || undefined} unit="charge readings" facts={[k]} label="How capacity is estimated" />
            {deg !== undefined && <How id="degradation" n={series.length || undefined} unit="two-week estimates" label="How the loss is worked out" />}
          </div>
        </Panel>
      )}

      {timeChart && (
        <Panel k="Over time" note={<Segmented label="Show capacity or rated range" value={view} onChange={setView} options={[{ value: 'kwh', label: 'kWh' }, { value: 'range', label: fmt.dU }]} />}>
          <LineChart
            series={[timeChart.line]}
            band={timeChart.band}
            xTicks={timeChart.ticks}
            xFormat={(x) => dayShort(dayOfNumber(x), true)}
            yFormat={(y) => (view === 'kwh' ? `${one(y).replace(/\.0$/, '')} kWh` : `${int(y)} ${fmt.dU}`)}
            refs={view === 'kwh' && newKwh !== undefined ? [{ y: newKwh, label: 'best' }] : undefined}
            summary={`${timeChart.pts.length} two-week estimates`}
            aria={`${view === 'kwh' ? 'Estimated usable capacity in kilowatt hours' : `Rated range at 100 percent in ${fmt.dU}`} over time, from ${dayShort(timeChart.pts[0].day, true)} to ${dayShort(timeChart.pts[timeChart.pts.length - 1].day, true)}`}
          />
          <SrTable caption="Capacity estimates" head={['Period', 'kWh', `Rated range, ${fmt.dU}`, 'Readings']} rows={series.map((p) => [dayShort(p.day, true), one(p.kwh), p.rangeMi !== undefined ? fmt.dist(p.rangeMi) : '', p.n ?? ''])} />
          <div className="sub" style={{ fontSize: 12 }}>
            Each point is the middle reading of a two-week period{timeChart.pts.length <= 40 ? '. Faded points rest on a single charge' : ''}; periods with no suitable charge are skipped.
          </div>
        </Panel>
      )}

      {scatter && (
        <Panel k={`Against the odometer, ${fmt.dU}`} how={{ id: 'projection', n: scatter.n, unit: 'two-week estimates', label: 'How the trend is fitted' }}>
          <LineChart
            series={scatter.s}
            band={scatter.band}
            xTicks={[
              { x: scatter.x0, label: int(scatter.x0) },
              { x: (scatter.x0 + scatter.x1) / 2, label: int(round2((scatter.x0 + scatter.x1) / 2)) },
              { x: scatter.x1, label: int(scatter.x1) },
            ]}
            xFormat={(x) => `At ${int(x)} ${fmt.dU}`}
            yFormat={(y) => `${one(y).replace(/\.0$/, '')} kWh`}
            summary={scatter.per10k !== null ? (scatter.per10k > 0.05 ? `about ${one(round2(scatter.per10k))} kWh lost per 10,000 ${fmt.dU}` : 'no clear loss with distance yet') : undefined}
            aria={`Estimated capacity against odometer${scatter.per10k !== null && scatter.per10k > 0.05 ? `, falling by about ${one(round2(scatter.per10k))} kilowatt hours per 10,000 ${fmt.dU}` : ''}`}
          />
        </Panel>
      )}

      {(rows.length > 0 || num(proj?.perYearPct) !== undefined) && (
        <Panel k="Where it is heading" note="a rough guide" how={{ id: 'projection', n: series.length || undefined, unit: 'two-week estimates', facts: [proj?.method ? `Method: ${proj.method}` : null] }}>
          {num(proj?.perYearPct) !== undefined && (
            <div className="between baseline">
              <span className="n" style={{ fontSize: 24, whiteSpace: 'nowrap' }}>
                <span className="sub" style={{ fontWeight: 400 }}>{proj!.perYearPct! < 0.5 ? '' : 'about '}</span>
                {proj!.perYearPct! < 0.5 ? 'under 1%' : `${Math.round(proj!.perYearPct!)}%`}
              </span>
              <span className="sub">lost a year at the pace so far</span>
            </div>
          )}
          {rows.length > 0 && (
            <div>
              {rows.map((r) => {
                const left = 100 - r.pct!;
                const lo = num(r.highPct) !== undefined ? 100 - r.highPct! : undefined;
                const hi = num(r.lowPct) !== undefined ? 100 - r.lowPct! : undefined;
                return (
                  <KV key={r.odometerMi} k={`At ${fmt.dist(r.odometerMi)} ${fmt.dU}`}>
                    <span className="n">about {Math.round(left)}% left</span>
                    {lo !== undefined && hi !== undefined && <span className="sub" style={{ display: 'block' }}>{`${Math.round(lo)} to ${Math.round(hi)}%${newKwh ? `, ${int((newKwh * lo) / 100)} to ${int((newKwh * hi) / 100)} kWh` : ''}`}</span>}
                  </KV>
                );
              })}
            </div>
          )}
        </Panel>
      )}

      {cycles !== undefined && (
        <Panel k="Charge cycles" how={{ id: 'cycles', n: stats.totals?.chargeCount, unit: 'charges', facts: [stats.totals?.energyAddedKwh !== undefined ? `${int(stats.totals.energyAddedKwh)} kWh added in all` : null, newKwh !== undefined ? `Capacity at its best: ${one(newKwh)} kWh` : null] }}>
          <div className="between baseline">
            <span className="n" style={{ fontSize: 28, whiteSpace: 'nowrap' }}>
              <span className="sub" style={{ fontWeight: 400 }}>about </span>
              {int(cycles < 20 ? Math.round(cycles) : round2(cycles))}
            </span>
            <span className="sub">full charges' worth of energy</span>
          </div>
        </Panel>
      )}
    </>
  );
}

export default function Battery() {
  const { vehicle, vehicles, vehiclesLoading, setVin, fmt } = useData();
  const { fitments } = useFitments(vehicle?.vin);
  const setupMarks = useMemo(() => {
    const by = new Map<string, string[]>();
    for (const ch of setupChanges(fitments)) by.set(ch.day.slice(0, 7), [...(by.get(ch.day.slice(0, 7)) ?? []), ch.label]);
    return [...by.entries()].map(([month, labels]) => ({ month, label: labels.join(', ') }));
  }, [fitments]);
  const { months, loading } = useMonthly(vehicle?.vin);
  // Capacity, projection and cycles come from the nightly stats; the page works without them.
  const { data: stats } = useDoc<StatsDoc>(vehicle ? `vehicles/${vehicle.vin}/stats/lifetime` : null);
  const hasCapacity = !!stats && (stats.capacity?.nowKwh !== undefined || arr(stats.capacity?.series).length > 0 || arr(stats.projection?.at).length > 0 || stats.charging?.cycles !== undefined);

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
    const samples = readings.reduce((n, m) => n + (m.range100Samples ?? 0), 0);
    return { points, first, latest, years, samples };
  }, [months, fmt]);

  const others = vehicles.filter((v) => v.vin !== vehicle?.vin);

  return (
    <div className="page fade">
      <div className="col" style={{ gap: 4 }}>
        <div className="between">
          <BackLink to={vehicle ? `/insights?v=${encodeURIComponent(vehicle.vin)}` : '/insights'} label="Insights" />
          <FilterButton withYear={false} />
        </div>
        <h1 className="h1">Battery health</h1>
      </div>

      <div className="ins">
      {vehiclesLoading || loading ? (
        <>
          <Sk h={80} r={10} />
          <Sk h={190} r={14} />
          <Sk h={150} r={14} />
        </>
      ) : !vehicle ? (
        <Empty title="No cars yet">Connect Tesla in Settings, or wait for the import to finish.</Empty>
      ) : !model ? (
        hasCapacity && !vehicle.historyOnly ? null : vehicle.historyOnly ? (
          <Empty title="No battery readings">
            {HISTORY_ONLY}. Tesla's bills carry no battery level or range, so there is nothing to chart for {vehicle.name}.
          </Empty>
        ) : (
          <Empty title="No readings yet">
            Range at 100% is worked out each time {vehicle.name} finishes a charge at 80% or higher. The first one will show up here.
          </Empty>
        )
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
                    marks={setupMarks}
                    aria={`Rated range at 100 percent, from ${fmt.dist(firstMi)} ${fmt.dU} in ${monthLabel(model.first.month)} to ${fmt.dist(latestMi)} ${fmt.dU} in ${monthLabel(model.latest.month)}`}
                  />
                  {setupMarks.length > 0 && (
                    <div className="legend sub" style={{ marginTop: 0 }}>
                      <span>
                        <i className="mk" />
                        setup changed
                      </span>
                    </div>
                  )}
                  <How id="range100" n={model.samples || undefined} unit="charges that reached 80% or more" />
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

      {!vehiclesLoading && !loading && vehicle && stats && hasCapacity && <Capacity stats={stats} vehicle={vehicle} />}

      {!vehiclesLoading && others.map((v) => <OtherVehicle key={v.vin} v={v} onPick={() => setVin(v.vin)} />)}
      </div>

      {model && <div className="sub" style={{ lineHeight: 1.45 }}>Worked out from charges that ended at 80% or higher. Cold weather and software updates move it a little from month to month.</div>}
    </div>
  );
}
