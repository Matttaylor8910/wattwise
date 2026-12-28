import { useMemo, useState } from 'react';
import { ColumnKey, Columns, SrTable, type Col } from '../../components/insightCharts';
import { Headline, InsightPage, KV, Panel, RowIcon, Tag, How, kFact, periodPhrase, round2, type Ctx } from '../../components/insights';
import { ListSkeleton } from '../../components/ui';
import { int, one } from '../../lib/format';
import { useDoc } from '../../lib/hooks';
import { arr, type DrainDoc, type DrainGap, type DrainMonth } from '../../lib/statsTypes';
import { clock, dateShort, monthLabel, monthShort, toDate } from '../../lib/time';

/** A month needs at least this much parked time before its bar is trusted. */
const MIN_GAPS = 3;
const MIN_HOURS = 48;

function parkedFor(hours: number | undefined): string {
  if (hours === undefined || !Number.isFinite(hours)) return '';
  if (hours >= 48) return `${one(hours / 24)} days`;
  const h = Math.floor(hours);
  const m = Math.round((hours - h) * 60);
  return m && h < 24 ? `${h} h ${m} min` : `${Math.round(hours)} h`;
}

function monthsBetween(first: string, last: string): string[] {
  const out: string[] = [];
  let [y, m] = first.split('-').map(Number);
  const [ly, lm] = last.split('-').map(Number);
  while ((y < ly || (y === ly && m <= lm)) && out.length < 240) {
    out.push(`${y}-${String(m).padStart(2, '0')}`);
    if (++m > 12) {
      m = 1;
      y++;
    }
  }
  return out;
}

function Body({ c }: { c: Ctx }) {
  const { stats, fmt, tz, vin, year } = c;
  const drain = stats.drain;
  const gapsDoc = useDoc<DrainDoc>(`vehicles/${vin}/stats/drain`);
  const [shown, setShown] = useState(20);

  const chart = useMemo(() => {
    const byMonth = new Map<string, DrainMonth>();
    for (const m of arr(drain?.byMonth)) if (m.month && /^\d{4}-\d{2}$/.test(m.month)) byMonth.set(m.month, m);
    const keys = [...byMonth.keys()].sort();
    if (!keys.length) return null;
    const all = monthsBetween(keys[0], keys[keys.length - 1]);
    const many = all.length > 14;
    const cols: Col[] = all.map((key) => {
      const m = byMonth.get(key);
      const mo = Number(key.slice(5));
      const label = many ? (mo === 1 ? `'${key.slice(2, 4)}` : '') : monthShort(mo)[0];
      const name = monthLabel(key, many);
      const hours = m?.hours ?? 0;
      if (!m || !(hours > 0) || m.ratedMiLost === undefined) return { key, label, value: null, title: `${name}: no data` };
      const perDay = fmt.conv(m.ratedMiLost / (hours / 24));
      const thin = (m.gaps ?? 0) < MIN_GAPS || hours < MIN_HOURS;
      const w = m.avgW !== undefined ? `, ${int(m.avgW)} W` : '';
      return {
        key,
        label,
        value: perDay,
        thin,
        title: `${name}: ${thin ? 'about ' : ''}${one(perDay)} ${fmt.dU} a day${w}, over ${int(m.gaps ?? 0)} ${m.gaps === 1 ? 'stretch' : 'stretches'}${thin ? ' (too few to trust)' : ''}`,
      };
    });
    const solid = cols.filter((x) => x.value !== null && !x.thin);
    const worst = solid.reduce<Col | null>((a, b) => ((b.value ?? 0) > (a?.value ?? 0) ? b : a), null);
    return { cols, worst, rows: cols.map((x) => [x.title]) };
  }, [drain, fmt]);

  const gaps = arr(gapsDoc.data?.gaps).filter((g) => toDate(g.startAt));
  const typicalW = drain?.avgW ?? (gaps.length ? gaps.reduce((s, g) => s + (g.avgW ?? 0), 0) / gaps.length : 0);
  const high = (g: DrainGap) => g.avgW !== undefined && g.avgW >= Math.max(60, typicalW * 1.8);
  const now = new Date();

  const hasHeadline = drain?.miPerDay !== undefined || drain?.avgW !== undefined;
  const how = { id: 'drain' as const, n: drain?.gaps, unit: 'parked stretches', facts: [kFact(stats), drain?.hours ? `${int(drain.hours)} hours parked in total` : null] };

  return (
    <>
      {hasHeadline ? (
        <Headline
          value={drain?.miPerDay !== undefined ? fmt.dist1(drain.miPerDay) : '--'}
          unit={`${fmt.dU} a day`}
          label={`lost while parked, on average ${periodPhrase(year)}`}
          right={drain?.avgW !== undefined ? { value: `${int(drain.avgW)} W`, label: 'average draw' } : undefined}
        />
      ) : (
        <div className="card col" style={{ gap: 8, padding: 20 }}>
          <h2 className="n" style={{ fontSize: 18 }}>
            No parked stretches yet
          </h2>
          <p className="sub" style={{ lineHeight: 1.5 }}>
            Parked loss needs the car to sit for 6 hours or more between two recorded events. None {year === 'all' ? 'have been' : `were`} recorded {periodPhrase(year)}.
          </p>
        </div>
      )}

      {hasHeadline && (
        <div className="card">
          <KV k="Battery lost per day">{drain?.pctPerDay !== undefined ? `about ${one(drain.pctPerDay)}%` : 'no data'}</KV>
          <KV k="Energy lost in total">{drain?.kwhLost !== undefined ? `about ${int(round2(drain.kwhLost))} kWh` : 'no data'}</KV>
          <KV k="Rated range lost">{drain?.ratedMiLost !== undefined ? `${fmt.dist(drain.ratedMiLost)} ${fmt.dU}` : 'no data'}</KV>
          <KV k="Parked time counted">
            {drain?.hours !== undefined ? `${int(drain.hours)} h in ${int(drain.gaps ?? 0)} ${drain.gaps === 1 ? 'stretch' : 'stretches'}` : 'no data'}
          </KV>
        </div>
      )}

      {chart && chart.cols.length > 1 && (
        <Panel k={`${fmt.km ? 'Kilometers' : 'Miles'} lost a day, by month`} how={how}>
          <Columns
            cols={chart.cols}
            color="var(--amber)"
            label={`Parked loss in ${fmt.dU} per day for each month`}
            summary={chart.worst ? `Highest in ${chart.worst.title.split(':')[0]}` : undefined}
          />
          <ColumnKey cols={chart.cols} thinText={`under ${MIN_GAPS} stretches or ${MIN_HOURS} hours`} />
          <SrTable caption="Parked loss by month" head={['Month and loss']} rows={chart.rows} />
        </Panel>
      )}
      {(!chart || chart.cols.length <= 1) && hasHeadline && <How {...how} />}

      <section className="col rows2" aria-label="Recent parked stretches">
        <div className="between" style={{ paddingBottom: 8, minHeight: 44 }}>
          <h2 className="k">Recent parked stretches</h2>
          {gaps.length > 0 && <span className="sub">latest {int(gaps.length)}, any year</span>}
        </div>
        {gapsDoc.loading ? (
          <ListSkeleton rows={5} />
        ) : !gaps.length ? (
          <p className="sub" style={{ padding: '14px 0', borderTop: '1px solid var(--line)', lineHeight: 1.45 }}>
            {gapsDoc.error ? "Couldn't load the list. Check your connection." : 'No parked stretches of 6 hours or more have been recorded yet.'}
          </p>
        ) : (
          <>
            {gaps.slice(0, shown).map((g, i) => {
              const start = toDate(g.startAt)!;
              const hot = high(g);
              const sub = [parkedFor(g.hours), g.avgW !== undefined ? `${int(g.avgW)} W` : null, g.place ?? null, g.asleepPct !== undefined ? `asleep ${Math.round(g.asleepPct)}%` : null].filter(Boolean).join(', ');
              return (
                <div className="row" key={`${start.getTime()}-${i}`}>
                  <RowIcon icon="moon" tone={hot ? 'amber' : 'plain'} />
                  <span style={{ minWidth: 0, flex: 1 }}>
                    <span className="t trunc">
                      {dateShort(start, tz, now)}, {clock(start, tz)}
                    </span>
                    <span className="sub trunc" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span className="trunc">{sub}</span>
                      {g.sentry && <Tag tone="amber">Sentry</Tag>}
                    </span>
                  </span>
                  <span style={{ textAlign: 'right', flex: 'none' }}>
                    <span className="n v" style={{ color: hot ? 'var(--amber)' : undefined }}>
                      {g.ratedMiLost !== undefined ? `${g.ratedMiLost > 0 ? '-' : ''}${fmt.dist1(g.ratedMiLost)} ${fmt.dU}` : '--'}
                    </span>
                    {g.startPct !== undefined && g.endPct !== undefined && (
                      <span className="sub soc">
                        <span className="socbar" aria-hidden="true">
                          <i style={{ left: 0, width: `${Math.max(0, Math.min(100, g.endPct))}%`, background: 'var(--bar)' }} />
                          <i style={{ left: `${Math.max(0, Math.min(100, g.endPct))}%`, width: `${Math.max(3, Math.min(100, g.startPct - g.endPct))}%`, background: hot ? 'var(--amber)' : 'var(--text)' }} />
                        </span>
                        {Math.round(g.startPct)} to {Math.round(g.endPct)}%
                      </span>
                    )}
                  </span>
                </div>
              );
            })}
            {gaps.length > shown && (
              <button className="btn block" style={{ marginTop: 16 }} onClick={() => setShown((n) => n + 40)}>
                Show more
              </button>
            )}
            <p className="sub" style={{ padding: '14px 0 0', borderTop: '1px solid var(--line)', lineHeight: 1.45 }}>
              Amber marks a stretch that drew well above this car's usual {typicalW ? `${int(typicalW)} W` : 'level'}. Sleep share and Sentry appear once live history covers the stretch.
            </p>
          </>
        )}
      </section>
    </>
  );
}

export default function Parked() {
  return <InsightPage title="Parked loss" tracked>{(c) => <Body c={c} />}</InsightPage>;
}
