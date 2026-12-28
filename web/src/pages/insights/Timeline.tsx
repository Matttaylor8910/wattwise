import { documentId, limit, where } from 'firebase/firestore';
import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import { BandBar, LineChart, SrTable, type BandSeg, type LineSeries } from '../../components/insightCharts';
import { HISTORY_ONLY } from '../../lib/layout';
import { InsightHead, Panel, RowIcon, Tag, useScope } from '../../components/insights';
import { Empty, Sk } from '../../components/ui';
import { int } from '../../lib/format';
import { useCollection } from '../../lib/hooks';
import { arr, num, type CarState, type DailyDoc, type SoftwareDoc } from '../../lib/statsTypes';
import { addDays, dateShort, dayFull, dayKey, dayShort, toDate } from '../../lib/time';
import { useData } from '../../state/data';

/** How far back the day-by-day history goes. */
const DAYS = 30;

const STATES: Record<CarState, { label: string; color: string; hatched?: boolean }> = {
  asleep: { label: 'Asleep', color: 'var(--bar)' },
  online: { label: 'Awake', color: 'var(--muted)' },
  driving: { label: 'Driving', color: 'var(--lime)' },
  charging: { label: 'Charging', color: 'var(--blue)' },
  offline: { label: 'Offline', color: 'var(--muted)', hatched: true },
};
const ORDER: CarState[] = ['asleep', 'online', 'driving', 'charging', 'offline'];

function minuteClock(m: number): string {
  const h = Math.floor(m / 60) % 24;
  const mm = Math.round(m % 60);
  return `${h % 12 === 0 ? 12 : h % 12}:${String(mm).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}
const HOUR_TICKS = [
  { x: 0, label: '12 AM' },
  { x: 360, label: '6 AM' },
  { x: 720, label: '12 PM' },
  { x: 1080, label: '6 PM' },
  { x: 1440, label: '12 AM' },
];

interface DayRow {
  day: string;
  doc: DailyDoc | null;
  segs: BandSeg[];
  /** Share of the observed minutes spent asleep, or null when the day has no states. */
  asleepPct: number | null;
}

function toRow(day: string, doc: DailyDoc | null): DayRow {
  const segs: BandSeg[] = [];
  let observed = 0;
  let asleep = 0;
  for (const s of arr(doc?.states)) {
    const from = num(s.from);
    const to = num(s.to);
    const meta = s.s ? STATES[s.s] : undefined;
    if (from === undefined || to === undefined || to <= from || !meta) continue;
    observed += to - from;
    if (s.s === 'asleep') asleep += to - from;
    segs.push({ from, to, color: meta.color, hatched: meta.hatched, title: `${meta.label}, ${minuteClock(from)} to ${minuteClock(to)}` });
  }
  let asleepPct: number | null = observed > 0 ? (asleep / observed) * 100 : null;
  if (asleepPct === null && doc?.asleepMin !== undefined) {
    const total = (doc.asleepMin ?? 0) + (doc.onlineMin ?? 0) + (doc.drivingMin ?? 0) + (doc.chargingMin ?? 0);
    asleepPct = total > 0 ? (doc.asleepMin / total) * 100 : null;
  }
  return { day, doc, segs, asleepPct };
}

export default function Timeline() {
  const scope = useScope('lifetime');
  const { fmt, tz, settings } = useData();
  const { vehicle } = scope;
  const vin = vehicle?.vin;
  const today = dayKey(new Date(), tz);
  const since = addDays(today, -(DAYS - 1));
  // Day documents are named by date, so a range on the document id reads the last month with no index
  // (Firestore cannot scan ids newest-first).
  const daily = useCollection<DailyDoc>(vin ? `vehicles/${vin}/daily` : null, [where(documentId(), '>=', since), limit(DAYS + 2)], since);
  const software = useCollection<SoftwareDoc>(vin ? `vehicles/${vin}/software` : null);
  const [picked, setPicked] = useState<string | null>(null);
  const [band, setBand] = useState<{ day: string; title: string } | null>(null);
  const [shown, setShown] = useState(14);

  const rows = useMemo(() => {
    const byDay = new Map<string, DailyDoc>();
    for (const d of daily.items) {
      const day = d.day ?? d.id;
      if (/^\d{4}-\d{2}-\d{2}$/.test(day)) byDay.set(day, d);
    }
    const days = [...byDay.keys()].sort();
    if (!days.length) return [];
    const out: DayRow[] = [];
    // Newest first, with the days that have no document kept in as gaps.
    for (let day = days[days.length - 1]; day >= days[0] && out.length < 45; day = addDays(day, -1)) out.push(toRow(day, byDay.get(day) ?? null));
    return out;
  }, [daily.items]);

  const versions = useMemo(
    () =>
      software.items
        .map((s) => ({ version: s.version ?? s.id, first: toDate(s.firstSeenAt), last: toDate(s.lastSeenAt) }))
        .filter((s) => s.version)
        .sort((a, b) => (b.first?.getTime() ?? 0) - (a.first?.getTime() ?? 0)),
    [software.items],
  );

  const sel = rows.find((r) => r.day === picked && r.doc) ?? rows.find((r) => r.doc) ?? null;
  const toTemp = (cDeg: number) => (settings.units.temperature === 'F' ? (cDeg * 9) / 5 + 32 : cDeg);
  const toPressure = (bar: number) => (fmt.km ? bar : bar * 14.5038);

  const dayCharts = useMemo(() => {
    const samples = arr(sel?.doc?.samples)
      .filter((s) => num(s.m) !== undefined)
      .sort((a, b) => a.m! - b.m!);
    const soc = samples.filter((s) => num(s.soc) !== undefined).map((s) => ({ x: s.m!, y: s.soc! }));
    const inside = samples.filter((s) => num(s.inC) !== undefined).map((s) => ({ x: s.m!, y: Math.round(toTemp(s.inC!)) }));
    const outside = samples.filter((s) => num(s.outC) !== undefined).map((s) => ({ x: s.m!, y: Math.round(toTemp(s.outC!)) }));
    return { soc, inside, outside, n: samples.length };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sel, settings.units.temperature]);

  const tires = useMemo(() => {
    const chrono = [...rows].reverse();
    const names = ['Front left', 'Front right', 'Rear left', 'Rear right'];
    const colors = ['var(--text)', 'var(--blue)', 'var(--amber)', 'var(--lime)'];
    const series: LineSeries[] = names.map((label, i) => ({ key: label, label, color: colors[i], points: [], width: 2 }));
    let readings = 0;
    chrono.forEach((r, x) => {
      const sums = [0, 0, 0, 0];
      const counts = [0, 0, 0, 0];
      for (const s of arr(r.doc?.samples)) {
        const t = s.tpms;
        if (!Array.isArray(t)) continue;
        for (let i = 0; i < 4; i++) {
          const v = num(t[i]);
          if (v !== undefined && v > 0) {
            sums[i] += v;
            counts[i]++;
            readings++;
          }
        }
      }
      for (let i = 0; i < 4; i++) if (counts[i]) series[i].points.push({ x, y: Math.round(toPressure(sums[i] / counts[i]) * 10) / 10 });
    });
    const withData = series.filter((s) => s.points.length);
    const lowest = withData.length ? Math.min(...withData.flatMap((s) => s.points.map((p) => p.y))) : null;
    return { series: withData, days: chrono.map((r) => r.day), readings, lowest };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, fmt.km]);

  const loading = scope.vehiclesLoading || (!!vehicle && (daily.loading || software.loading));
  const lowBar = settings.notifications.tirePressure.lowBar;
  const lowShown = Math.round(toPressure(lowBar) * 10) / 10;
  const pressureText = (v: number) => (fmt.km ? v.toFixed(1) : String(Math.round(v)));
  const selLabel = sel ? (sel.day === today ? 'Today' : dayFull(sel.day)) : '';

  let body;
  if (loading) {
    body = (
      <div className="col" style={{ gap: 16 }} aria-busy="true" aria-label="Loading">
        <Sk h={260} r={14} />
        <Sk h={190} r={14} />
        <Sk h={150} r={14} />
      </div>
    );
  } else if (!vehicle) {
    body = <Empty title="No cars yet">Connect Tesla in Settings, or wait for the import to finish.</Empty>;
  } else if (!rows.length && !versions.length) {
    body = vehicle.sold ? (
      <Empty title="No live history for this car">
        The day-by-day timeline is recorded from the car itself, so it only exists for cars in the garage. {vehicle.historyOnly ? `${HISTORY_ONLY}, so there was never anything live to record for ${vehicle.name}.` : `${vehicle.name} was sold before that started; its drives, charges and the rest of Insights are all still here.`}
      </Empty>
    ) : (
      <Empty
        title="Starts once Tesla is connected"
        action={
          !vehicle.linked ? (
            <Link to="/settings#tesla" className="btn primary">
              Connect Tesla
            </Link>
          ) : undefined
        }
      >
        {vehicle.linked
          ? `Wattwise has started watching ${vehicle.name}. The first day of sleep, temperature and tire history appears here within a day.`
          : `From the day ${vehicle.name} is linked, this page fills in by itself: when it sleeps and wakes, battery and temperature through each day, tire pressures and every software update. Nothing here can be rebuilt from imported history.`}
      </Empty>
    );
  } else {
    body = (
      <>
        {rows.length > 0 && (
          <Panel wide k="Awake and asleep" note={`last ${rows.length} days`} how={{ id: 'timeline', n: rows.filter((r) => r.doc).length, unit: 'days with readings' }}>
            <div className="sub" aria-live="polite" style={{ minHeight: 36, lineHeight: 1.4 }}>
              {band ? (
                <>
                  <span style={{ color: 'var(--text)' }}>{band.day === today ? 'Today' : dayFull(band.day)}</span>: {band.title}
                </>
              ) : sel ? (
                <>
                  <span style={{ color: 'var(--text)' }}>{selLabel}</span>
                  {': '}
                  {[
                    sel.asleepPct !== null ? `asleep ${Math.round(sel.asleepPct)}% of the time` : null,
                    sel.doc?.paidRequests !== undefined ? `${int(sel.doc.paidRequests)} paid ${sel.doc.paidRequests === 1 ? 'request' : 'requests'}` : null,
                    sel.doc?.wakes !== undefined ? (sel.doc.wakes ? `${int(sel.doc.wakes)} ${sel.doc.wakes === 1 ? 'wake' : 'wakes'}` : 'never woken by this app') : null,
                  ]
                    .filter(Boolean)
                    .join(', ') || 'no summary recorded'}
                </>
              ) : (
                'Tap a day to see its detail.'
              )}
            </div>
            <div className="col" style={{ gap: 2 }}>
              {rows.slice(0, shown).map((r) => {
                const on = sel?.day === r.day;
                const label = r.day === today ? 'Today' : dayShort(r.day);
                return (
                  <div key={r.day} style={{ display: 'grid', gridTemplateColumns: '52px minmax(0, 1fr) 40px', alignItems: 'center', gap: 10, minHeight: 30 }}>
                    <button
                      type="button"
                      disabled={!r.doc}
                      aria-pressed={on}
                      aria-label={`${dayFull(r.day)}${r.doc ? '' : ', no data'}`}
                      onClick={() => {
                        setPicked(r.day);
                        setBand(null);
                      }}
                      style={{ border: 0, background: 'none', padding: 0, minHeight: 30, textAlign: 'left', fontSize: 12, fontWeight: on ? 600 : 400, color: on ? 'var(--text)' : 'var(--muted)', opacity: 1 }}
                    >
                      {label}
                    </button>
                    {r.doc && r.segs.length ? (
                      <div style={{ outline: on ? '1px solid var(--muted)' : undefined, outlineOffset: 3, borderRadius: 4 }}>
                        <BandBar
                          segs={r.segs}
                          height={14}
                          label={`${dayFull(r.day)}: ${r.asleepPct !== null ? `asleep ${Math.round(r.asleepPct)}% of the time` : 'states through the day'}`}
                          onPick={(seg) => {
                            setPicked(r.day);
                            setBand(seg ? { day: r.day, title: seg.title } : null);
                          }}
                        />
                      </div>
                    ) : (
                      <span className="sub" style={{ fontSize: 12, height: 14, display: 'flex', alignItems: 'center', gap: 8 }}>
                        <span style={{ flex: 1, height: 2, background: 'repeating-linear-gradient(90deg, var(--bar) 0 3px, transparent 3px 6px)' }} />
                        no data
                        <span style={{ flex: 1, height: 2, background: 'repeating-linear-gradient(90deg, var(--bar) 0 3px, transparent 3px 6px)' }} />
                      </span>
                    )}
                    <span className="n" style={{ fontSize: 12, textAlign: 'right', color: r.asleepPct === null ? 'var(--muted)' : undefined }}>
                      {r.asleepPct !== null ? `${Math.round(r.asleepPct)}%` : ''}
                    </span>
                  </div>
                );
              })}
              <div className="sub" aria-hidden="true" style={{ display: 'grid', gridTemplateColumns: '52px minmax(0, 1fr) 40px', gap: 10, fontSize: 11, marginTop: 4 }}>
                <span />
                <span className="between">
                  <span>12 AM</span>
                  <span>6 AM</span>
                  <span>12 PM</span>
                  <span>6 PM</span>
                  <span>12 AM</span>
                </span>
                <span style={{ textAlign: 'right' }}>asleep</span>
              </div>
            </div>
            {rows.length > shown && (
              <button className="btn small block" onClick={() => setShown(rows.length)}>
                Show all {rows.length} days
              </button>
            )}
            <div className="legend sub">
              {ORDER.map((s) => (
                <span key={s}>
                  <i className="sw" style={{ background: STATES[s].hatched ? `repeating-linear-gradient(135deg, ${STATES[s].color} 0 3px, transparent 3px 6px)` : STATES[s].color }} />
                  {STATES[s].label}
                </span>
              ))}
              <span>
                <i className="sw" style={{ background: 'var(--line)' }} />
                not observed
              </span>
            </div>
            <SrTable
              caption="Share of each day spent asleep"
              head={['Day', 'Asleep', 'Paid requests']}
              rows={rows.map((r) => [dayFull(r.day), r.asleepPct !== null ? `${Math.round(r.asleepPct)}%` : 'no data', r.doc?.paidRequests ?? 'no data'])}
            />
          </Panel>
        )}

        {sel && dayCharts.soc.length > 1 && (
          <Panel k="Battery through the day" note={selLabel}>
            <LineChart
              series={[{ key: 'soc', label: 'Battery', color: 'var(--text)', points: dayCharts.soc, area: true }]}
              height={130}
              yMin={0}
              yMax={100}
              xMin={0}
              xMax={1440}
              xTicks={HOUR_TICKS}
              yFormat={(v) => `${Math.round(v)}%`}
              xFormat={minuteClock}
              aria={`Battery level through ${selLabel}, from ${Math.round(dayCharts.soc[0].y)}% to ${Math.round(dayCharts.soc[dayCharts.soc.length - 1].y)}%`}
              summary={`${Math.round(dayCharts.soc[0].y)}% to ${Math.round(dayCharts.soc[dayCharts.soc.length - 1].y)}%, ${int(dayCharts.n)} readings`}
            />
            <p className="sub" style={{ lineHeight: 1.45 }}>
              Readings are only taken while the car is awake, so flat stretches with no dots are sleep, not missing data.
            </p>
          </Panel>
        )}

        {sel && (dayCharts.inside.length > 1 || dayCharts.outside.length > 1) && (
          <Panel k={`Temperature, °${settings.units.temperature}`} note={selLabel}>
            <LineChart
              series={[
                ...(dayCharts.inside.length > 1 ? [{ key: 'in', label: 'Inside', color: 'var(--amber)', points: dayCharts.inside }] : []),
                ...(dayCharts.outside.length > 1 ? [{ key: 'out', label: 'Outside', color: 'var(--blue)', points: dayCharts.outside }] : []),
              ]}
              height={130}
              xMin={0}
              xMax={1440}
              xTicks={HOUR_TICKS}
              yFormat={(v) => `${Math.round(v)}°`}
              xFormat={minuteClock}
              aria={`Inside and outside temperature through ${selLabel}`}
            />
          </Panel>
        )}

        {tires.series.length > 0 && tires.days.length > 1 && (
          <Panel
            k={`Tire pressure, ${fmt.pressureU}`}
            note={tires.lowest !== null && tires.lowest < lowShown ? <span className="amber">below your {pressureText(lowShown)} alert</span> : `last ${tires.days.length} days`}
            how={{ id: 'tires', n: tires.readings, unit: 'readings', facts: [`Your low-pressure alert is set at ${pressureText(lowShown)} ${fmt.pressureU}`] }}
          >
            <LineChart
              series={tires.series}
              height={150}
              xMin={0}
              xMax={tires.days.length - 1}
              xTicks={[0, Math.floor((tires.days.length - 1) / 2), tires.days.length - 1].map((x) => ({ x, label: dayShort(tires.days[x]) }))}
              yFormat={pressureText}
              xFormat={(x) => dayShort(tires.days[Math.round(x)])}
              refs={[{ y: lowShown, label: 'alert', color: 'var(--amber)' }]}
              aria={`Average tire pressure per day for each tire over the last ${tires.days.length} days`}
            />
          </Panel>
        )}

        {versions.length > 0 && (
          <section className="col rows2" aria-label="Software updates">
            <div className="between" style={{ paddingBottom: 8, minHeight: 44 }}>
              <h2 className="k">Software updates</h2>
              <span className="sub">since Wattwise started watching</span>
            </div>
            {versions.map((s, i) => {
              const current = i === 0;
              const days = s.first && s.last ? Math.max(1, Math.round((s.last.getTime() - s.first.getTime()) / 864e5)) : null;
              return (
                <div className="row" key={s.version}>
                  <RowIcon icon="download" tone={current ? 'lime' : 'plain'} />
                  <span style={{ minWidth: 0, flex: 1 }}>
                    <span className="t trunc" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span className="n trunc">{s.version.split(' ')[0]}</span>
                      {current && <Tag tone="lime">Current</Tag>}
                    </span>
                    <span className="sub trunc" style={{ display: 'block' }}>
                      {s.first ? `first seen ${dateShort(s.first, tz)}` : 'date not recorded'}
                    </span>
                  </span>
                  <span style={{ textAlign: 'right', flex: 'none' }}>
                    <span className="n v">{days !== null ? `${int(days)} ${days === 1 ? 'day' : 'days'}` : '--'}</span>
                    <span className="sub">{current ? 'so far' : 'in use'}</span>
                  </span>
                </div>
              );
            })}
          </section>
        )}

        {!rows.length && (
          <p className="sub" style={{ lineHeight: 1.45 }}>
            The day-by-day timeline appears once the first full day has been recorded.
          </p>
        )}
      </>
    );
  }

  return (
    <div className="page fade">
      <InsightHead title="Timeline" scope={scope} need="lifetime" />
      <div className="ins">{body}</div>
    </div>
  );
}
