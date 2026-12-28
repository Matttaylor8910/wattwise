import { ColumnKey, Columns, SrTable, type Col } from '../../components/insightCharts';
import SetupPanel from '../../components/SetupPanel';
import { Headline, InsightPage, KV, Panel, kFact, periodPhrase, type Ctx } from '../../components/insights';
import { Empty } from '../../components/ui';
import { int } from '../../lib/format';
import { useFitments } from '../../lib/look';
import { setupChanges } from '../../lib/setup';
import { arr, isThin, num, type Bucket } from '../../lib/statsTypes';
import { duration, monthLabel, monthShort } from '../../lib/time';
import { useData } from '../../state/data';

const KM = 1.609344;
const plural = (n: number, one: string, many = `${one}s`) => `${int(n)} ${n === 1 ? one : many}`;

/** Every month from the first to the last that has data, so gaps stay visible. */
function monthSpan(first: string, last: string): string[] {
  const out: string[] = [];
  let [y, m] = first.split('-').map(Number);
  const [ly, lm] = last.split('-').map(Number);
  while ((y < ly || (y === ly && m <= lm)) && out.length < 400) {
    out.push(`${y}-${String(m).padStart(2, '0')}`);
    if (++m > 12) {
      m = 1;
      y++;
    }
  }
  return out;
}

function Body({ c }: { c: Ctx }) {
  const { stats, fmt, year } = c;
  const { settings } = useData();
  const { fitments } = useFitments(c.vin);
  const t = stats.totals ?? {};
  const f = settings.units.temperature === 'F';
  const tU = `°${settings.units.temperature}`;
  const eU = `Wh/${fmt.dU}`;
  const wh = (v: number) => (fmt.km ? v / KM : v);
  const deg = (cel: number) => Math.round(f ? (cel * 9) / 5 + 32 : cel);
  const spd = (mph: number) => Math.round(fmt.conv(mph));
  /** A bucket's consumption: the stored figure, else worked out from its sums. */
  const whOf = (b: Bucket | undefined): number | null => {
    const v = num(b?.whPerMi) ?? (stats.k && b?.ratedMi && b?.mi ? (b.ratedMi * stats.k) / b.mi : undefined);
    return v !== undefined && v > 0 ? wh(v) : null;
  };
  const bucketTitle = (range: string, b: Bucket | undefined): string => {
    const v = whOf(b);
    const n = b?.n ?? 0;
    if (v === null) return `${range}: no data`;
    return `${range}: ${int(v)} ${eU}${b?.effPct !== undefined ? `, ${Math.round(b.effPct)}% of rated` : ''}, ${plural(n, 'drive')}${isThin(n) ? ' (too few to trust)' : ''}`;
  };

  const net = num(t.netWhPerMi);
  const gross = num(t.grossWhPerMi);
  const phrase = periodPhrase(year);
  const k = kFact(stats);
  const drives = t.driveCount;

  // Every step between the coldest and warmest bucket is drawn, so a step with no drives shows as a gap.
  const tempSeen = arr(stats.byTemp).filter((x) => num(x.tempC) !== undefined);
  const tempBy = new Map(tempSeen.map((x) => [x.tempC!, x.b]));
  const temps: { tempC: number; b?: Bucket }[] = [];
  if (tempSeen.length) {
    const lo = Math.min(...tempBy.keys());
    const hi = Math.min(Math.max(...tempBy.keys()), lo + 5 * 30);
    for (let v = lo; v <= hi; v += 5) temps.push({ tempC: v, b: tempBy.get(v) });
  }
  const tempCols: Col[] = temps.map((x, i) => ({
    key: String(x.tempC),
    label: temps.length <= 8 || i % 2 === 0 ? String(deg(x.tempC)) : '',
    value: whOf(x.b),
    thin: isThin(x.b?.n),
    title: bucketTitle(`${deg(x.tempC)} to ${deg(x.tempC + 5)}${tU}`, x.b),
  }));
  const solid = (cols: Col[]) => cols.filter((x) => x.value !== null && !x.thin);
  const bestTemp = solid(tempCols).reduce<Col | null>((a, b) => (a === null || b.value! < a.value! ? b : a), null);

  const speedSeen = arr(stats.bySpeed).filter((x) => num(x.mph) !== undefined);
  const speedBy = new Map(speedSeen.map((x) => [x.mph!, x.b]));
  const speeds: { mph: number; b?: Bucket }[] = [];
  if (speedSeen.length) {
    const lo = Math.min(...speedBy.keys());
    const hi = Math.min(Math.max(...speedBy.keys()), lo + 10 * 20);
    for (let v = lo; v <= hi; v += 10) speeds.push({ mph: v, b: speedBy.get(v) });
  }
  const speedCols: Col[] = speeds.map((x) => ({
    key: String(x.mph),
    label: String(spd(x.mph)),
    value: whOf(x.b),
    thin: isThin(x.b?.n),
    title: bucketTitle(`${spd(x.mph)} to ${spd(x.mph + 10)} ${fmt.speedU} average`, x.b),
  }));
  const bestSpeed = solid(speedCols).reduce<Col | null>((a, b) => (a === null || b.value! < a.value! ? b : a), null);
  if (bestSpeed) bestSpeed.color = 'var(--lime)';
  if (bestTemp) bestTemp.color = 'var(--lime)';

  const months = arr(stats.byMonth)
    .filter((m) => /^\d{4}-\d{2}$/.test(m.month ?? ''))
    .sort((a, b) => a.month!.localeCompare(b.month!));
  const byKey = new Map(months.map((m) => [m.month!, m]));
  const span = months.length ? monthSpan(months[0].month!, months[months.length - 1].month!) : [];
  const many = span.length > 14;
  // The months the rack, tent or wheels changed, so a step in the chart has its reason next to it.
  const changed = new Map<string, string[]>();
  for (const ch of setupChanges(fitments)) changed.set(ch.day.slice(0, 7), [...(changed.get(ch.day.slice(0, 7)) ?? []), ch.label]);
  const monthCols: Col[] = span.map((key, i) => {
    const m = byKey.get(key);
    const v = m && (m.b?.n ?? 0) > 0 ? whOf(m.b) : null;
    const mm = Number(key.slice(5));
    const temp = num(m?.b?.avgTempC);
    return {
      key,
      label: many ? (mm === 1 || i === 0 ? `'${key.slice(2, 4)}` : '') : monthShort(mm)[0],
      value: v,
      thin: v !== null && isThin(m?.b?.n),
      over: v !== null ? (temp ?? null) : null,
      mark: changed.has(key) ? changed.get(key)!.join(', ') : undefined,
      title:
        v === null
          ? `${monthLabel(key)}: no data`
          : `${monthLabel(key)}: ${int(v)} ${eU}${temp !== undefined ? `, ${deg(temp)}${tU} average` : ''}, ${plural(m?.b?.n ?? 0, 'drive')}${isThin(m?.b?.n) ? ' (too few to trust)' : ''}`,
    };
  });
  const hasTemp = monthCols.filter((x) => x.over !== null && x.over !== undefined).length > 1;
  const overlay = hasTemp ? { color: 'var(--blue)', label: `outside temperature (own scale)` } : undefined;
  const ranked = solid(monthCols);
  const bestMonth = ranked.reduce<Col | null>((a, b) => (a === null || b.value! < a.value! ? b : a), null);
  const worstMonth = ranked.reduce<Col | null>((a, b) => (a === null || b.value! > a.value! ? b : a), null);
  if (bestMonth) bestMonth.color = 'var(--lime)';

  const hist = arr(stats.speedHist)
    .filter((x) => num(x.mph) !== undefined)
    .sort((a, b) => a.mph! - b.mph!);
  const histTotal = hist.reduce((s, x) => s + (x.seconds ?? 0), 0);
  const histCols: Col[] = hist.map((x) => {
    const share = histTotal > 0 ? ((x.seconds ?? 0) / histTotal) * 100 : 0;
    return {
      key: String(x.mph),
      label: x.mph! % 20 === 0 ? String(spd(x.mph!)) : '',
      value: share,
      title: `${spd(x.mph!)} to ${spd(x.mph! + 5)} ${fmt.speedU}: ${share < 1 && share > 0 ? 'under 1' : Math.round(share)}% of driving time${x.seconds ? `, ${duration(x.seconds)}` : ''}`,
    };
  });
  const histPeak = histCols.reduce<Col | null>((a, b) => (a === null || (b.value ?? 0) > (a.value ?? 0) ? b : a), null);

  const lens = arr(stats.driveLengthHist)
    .filter((x) => num(x.mi) !== undefined)
    .sort((a, b) => a.mi! - b.mi!);
  const lenTotal = lens.reduce((s, x) => s + (x.n ?? 0), 0);
  const bound = (mi: number) => (fmt.km ? int(Math.round(mi * KM)) : int(mi));
  const lenCols: Col[] = lens.map((x, i) => {
    const next = lens[i + 1]?.mi;
    const range = next !== undefined ? `${bound(x.mi!)} to ${bound(next)} ${fmt.dU}` : `${bound(x.mi!)} ${fmt.dU} or more`;
    const n = x.n ?? 0;
    return { key: String(x.mi), label: next !== undefined ? bound(x.mi!) : `${bound(x.mi!)}+`, value: n, title: `${range}: ${plural(n, 'drive')}${lenTotal > 0 ? ` (${Math.round((n / lenTotal) * 100)}%)` : ''}` };
  });
  const lenPeak = lenCols.reduce<Col | null>((a, b) => (a === null || (b.value ?? 0) > (a.value ?? 0) ? b : a), null);
  const shortShare = lenTotal > 0 ? (lens.filter((x) => x.mi! < 5).reduce((s, x) => s + (x.n ?? 0), 0) / lenTotal) * 100 : null;

  const nothing = net === undefined && t.effPct === undefined && !tempCols.length && !speedCols.length && !monthCols.length;
  if (nothing) return <Empty title="Not enough driving yet">Efficiency needs a few drives with a rated range reading at each end. Nothing {phrase} has that yet.</Empty>;

  return (
    <>
      <Headline
        value={net !== undefined ? int(wh(net)) : t.effPct !== undefined ? `${Math.round(t.effPct)}%` : '--'}
        unit={net !== undefined ? eU : undefined}
        label={net !== undefined ? `while driving, ${phrase}` : `of rated range, ${phrase}`}
        right={net !== undefined && t.effPct !== undefined ? { value: `${Math.round(t.effPct)}%`, label: 'of rated', color: t.effPct < 70 ? 'var(--amber)' : undefined } : undefined}
      />

      {(net !== undefined || gross !== undefined) && (
        <Panel k="Driving and parked" how={{ id: 'grossWhPerMi', n: drives, unit: 'drives', facts: [k] }}>
          <div>
            <KV k="Driving only (net)">
              <span className="n" style={{ fontSize: 17 }}>
                {net !== undefined ? `${int(wh(net))} ${eU}` : 'no data'}
              </span>
            </KV>
            <KV k="Including parked losses (gross)">
              <span className="n" style={{ fontSize: 17 }}>
                {gross !== undefined ? `${int(wh(gross))} ${eU}` : 'no data'}
              </span>
            </KV>
            {t.effPct !== undefined && (
              <KV k="Of rated range">
                <span className="n" style={{ fontSize: 17 }}>
                  {Math.round(t.effPct)}%
                </span>
              </KV>
            )}
          </div>
          <p className="sub" style={{ lineHeight: 1.45 }}>
            {net !== undefined && gross !== undefined && gross > net
              ? `Net is what the car uses on the move. Gross adds what it spends standing still, which comes to about ${int(wh(gross - net))} ${eU} on top (${Math.round(((gross - net) / net) * 100)}% more) once it is spread over the ${fmt.km ? 'kilometers' : 'miles'} driven.`
              : 'Net is what the car uses on the move. Gross adds what it spends standing still: staying awake, Sentry and preconditioning.'}
            {t.effPct !== undefined ? ` At 100% of rated the car would go exactly as far as its range display says.` : ''}
          </p>
        </Panel>
      )}

      {tempCols.length > 0 && (
        <Panel k={`By outside temperature, ${tU}`} how={{ id: 'byTemp', n: temps.reduce((s, x) => s + (x.b?.n ?? 0), 0), unit: 'drives with a temperature', facts: [k] }}>
          <Columns cols={tempCols} label={`Consumption in ${eU} by outside temperature. ${tempCols.map((x) => x.title).join('. ')}`} summary={bestTemp ? `Best ${int(bestTemp.value!)} ${eU} around ${bestTemp.title.split(':')[0]}` : `${eU}, lower is better`} />
          <ColumnKey cols={tempCols} thinText="under 5 drives" />
        </Panel>
      )}

      {speedCols.length > 0 && (
        <Panel k={`By average speed, ${fmt.speedU}`} how={{ id: 'bySpeed', n: speeds.reduce((s, x) => s + (x.b?.n ?? 0), 0), unit: 'drives', facts: [k] }}>
          <Columns cols={speedCols} label={`Consumption in ${eU} by a drive's average speed. ${speedCols.map((x) => x.title).join('. ')}`} summary={bestSpeed ? `Best ${int(bestSpeed.value!)} ${eU} at ${bestSpeed.title.split(':')[0].replace(' average', '')}` : `${eU}, lower is better`} />
          <ColumnKey cols={speedCols} thinText="under 5 drives" />
        </Panel>
      )}

      {monthCols.length > 1 && (
        <Panel k="Month by month" how={{ id: 'netWhPerMi', n: drives, unit: 'drives', facts: [k] }}>
          <Columns
            cols={monthCols}
            gap={many ? (span.length > 30 ? 2 : 3) : undefined}
            overlay={overlay}
            label={`Consumption in ${eU} each month${hasTemp ? ', with average outside temperature' : ''}`}
            summary={bestMonth && worstMonth && bestMonth.key !== worstMonth.key ? `${int(bestMonth.value!)} in ${monthLabel(bestMonth.key, typeof year !== 'number')} to ${int(worstMonth.value!)} in ${monthLabel(worstMonth.key, typeof year !== 'number')}` : `${eU}, lower is better`}
          />
          <ColumnKey cols={monthCols} thinText="under 5 drives" overlay={overlay} />
          <SrTable caption={`Consumption by month, ${eU}`} head={['Month', eU, `Temperature ${tU}`, 'Drives']} rows={monthCols.map((x) => [monthLabel(x.key), x.value === null ? 'no data' : int(x.value), x.over === null || x.over === undefined ? '' : deg(x.over), byKey.get(x.key)?.b?.n ?? 0])} />
        </Panel>
      )}

      <SetupPanel vin={c.vin} fmt={fmt} historyOnly={c.vehicle.historyOnly} />

      {histCols.length > 1 && histTotal > 0 && (
        <Panel k={`Time at speed, ${fmt.speedU}`} how={{ id: 'speedHist', n: drives, unit: 'drives' }}>
          <Columns cols={histCols} gap={3} label={`Share of driving time at each speed. ${histCols.map((x) => x.title).join('. ')}`} summary={histPeak ? `Most time at ${histPeak.title.split(':')[0]}` : undefined} />
        </Panel>
      )}

      {lenCols.length > 1 && lenTotal > 0 && (
        <Panel k={`Drive length, ${fmt.dU}`} how={{ id: 'driveLength', n: lenTotal, unit: 'drives' }}>
          <Columns cols={lenCols} label={`Number of drives by distance. ${lenCols.map((x) => x.title).join('. ')}`} summary={lenPeak ? `Most often ${lenPeak.title.split(':')[0]}` : undefined} />
          {shortShare !== null && shortShare >= 20 && (
            <p className="sub" style={{ lineHeight: 1.45 }}>
              {Math.round(shortShare)}% of drives are under {bound(5)} {fmt.dU}. Short trips spend most of their energy warming the cabin and battery, which pulls the average down.
            </p>
          )}
        </Panel>
      )}
    </>
  );
}

export default function Efficiency() {
  return (
    <InsightPage title="Efficiency" need="any" tracked>
      {(c) => <Body c={c} />}
    </InsightPage>
  );
}
