import { useEffect, useMemo, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { chartHeight } from '../lib/layout';

/**
 * Chart primitives for Insights, hand-rolled in the same style as components/charts.tsx.
 * Every chart can be tapped (or hovered) to read a value, and carries a text summary for screen readers.
 */

export function useWidth(initial = 310): [(el: HTMLElement | null) => void, number] {
  const [el, setEl] = useState<HTMLElement | null>(null);
  const [w, setW] = useState(initial);
  useEffect(() => {
    if (!el) return;
    setW(el.clientWidth || initial);
    if (!('ResizeObserver' in window)) return;
    const ro = new ResizeObserver(() => setW(el.clientWidth || initial));
    ro.observe(el);
    return () => ro.disconnect();
  }, [el, initial]);
  return [setEl, w];
}

/** The line above a chart: what is selected, or a summary when nothing is. */
function Readout({ children }: { children: ReactNode }) {
  return (
    <div className="readout sub" aria-live="polite">
      {children || '\u00a0'}
    </div>
  );
}

/* ---------- Columns: bars, histograms, with thin and empty buckets told apart ---------- */

export interface Col {
  key: string;
  /** Axis label; leave empty to skip. */
  label?: string;
  /** null = no data for this slot (never drawn as zero). */
  value: number | null;
  /** Too few samples to trust: drawn hatched and gray. */
  thin?: boolean;
  /** Full sentence for the readout and for screen readers, e.g. "40 to 50 mph: 312 Wh/mi over 41 drives". */
  title: string;
  color?: string;
  /** Value for the optional overlay line. */
  over?: number | null;
  /** Something changed in this slot (the car's setup, say): a small marker above the column, and this text in the readout. */
  mark?: string;
}

export function Columns({
  cols,
  height: designed = 104,
  color = 'var(--bar)',
  label,
  summary,
  gap,
  overlay,
  min = 0,
}: {
  cols: Col[];
  height?: number;
  color?: string;
  /** What the chart shows, for screen readers. */
  label: string;
  summary?: ReactNode;
  gap?: number;
  overlay?: { color: string; label: string };
  /** Floor of the value axis. Bars are drawn from here, so say so in the summary when it is not zero. */
  min?: number;
}) {
  const [sel, setSel] = useState<string | null>(null);
  const [ref, w] = useWidth();
  const height = chartHeight(designed, w);
  const vals = cols.map((c) => c.value).filter((v): v is number => v !== null);
  const max = Math.max(min + 1e-9, ...vals);
  const g = gap ?? (cols.length > 16 ? 3 : cols.length > 10 ? 5 : 8);
  const grid = `repeat(${Math.max(1, cols.length)}, minmax(0, 1fr))`;
  const picked = cols.find((c) => c.key === sel);

  const overs = cols.map((c) => c.over).filter((v): v is number => v !== null && v !== undefined);
  const oLo = Math.min(...overs);
  const oHi = Math.max(...overs);
  const overPts = overlay
    ? cols
        .map((c, i) => (c.over === null || c.over === undefined ? null : `${i + 0.5},${(92 - ((c.over - oLo) / Math.max(1e-9, oHi - oLo)) * 84).toFixed(1)}`))
        .filter(Boolean)
        .join(' ')
    : '';

  return (
    <div ref={ref}>
      <Readout>{picked ? `${picked.title}${picked.mark ? `. ${picked.mark}` : ''}` : summary}</Readout>
      <div className="cols" role="group" aria-label={label} style={{ gridTemplateColumns: grid, gap: g, height }} onPointerLeave={(e) => e.pointerType === 'mouse' && setSel(null)}>
        {cols.map((c) => {
          const h = c.value === null ? 0 : Math.max(3, Math.round(((c.value - min) / (max - min)) * height));
          return (
            <button
              type="button"
              key={c.key}
              className={`${c.value === null ? 'none' : c.thin ? 'thin' : ''}${sel === c.key ? ' on' : ''}`}
              aria-label={c.mark ? `${c.title}. ${c.mark}` : c.title}
              aria-pressed={sel === c.key}
              onClick={() => setSel((s) => (s === c.key ? null : c.key))}
              onPointerEnter={(e) => e.pointerType === 'mouse' && setSel(c.key)}
            >
              <span style={{ height: h, background: c.value === null || c.thin ? undefined : (c.color ?? color) }} />
              {c.mark && <i className="mk" />}
            </button>
          );
        })}
        {overlay && overPts.includes(' ') && (
          <svg className="over" viewBox={`0 0 ${cols.length} 100`} preserveAspectRatio="none" aria-hidden="true">
            <polyline className="fadein" points={overPts} fill="none" stroke={overlay.color} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
          </svg>
        )}
      </div>
      {cols.some((c) => c.label) && (
        <div className="barlabels collabels sub" aria-hidden="true" style={{ gridTemplateColumns: grid, gap: g }}>
          {cols.map((c) => (
            <span key={c.key} className={sel === c.key ? 'on' : undefined}>
              {c.label ?? ''}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

/** Key for hatched and missing columns, shown only when a chart has any. */
export function ColumnKey({ cols, thinText = 'few samples', overlay, markText = 'setup changed' }: { cols: Col[]; thinText?: string; overlay?: { color: string; label: string }; markText?: string }) {
  const thin = cols.some((c) => c.thin && c.value !== null);
  const none = cols.some((c) => c.value === null);
  const marked = cols.some((c) => c.mark);
  if (!thin && !none && !overlay && !marked) return null;
  return (
    <div className="legend sub">
      {overlay && (
        <span>
          <i className="ln" style={{ background: overlay.color }} />
          {overlay.label}
        </span>
      )}
      {thin && (
        <span>
          <i className="sw thin" />
          {thinText}
        </span>
      )}
      {none && (
        <span>
          <i className="sw none" />
          no data
        </span>
      )}
      {marked && (
        <span>
          <i className="mk" />
          {markText}
        </span>
      )}
    </div>
  );
}

/* ---------- Horizontal bars: ranked lists ---------- */

export interface HBar {
  key: string;
  label: ReactNode;
  value: number;
  text: ReactNode;
  color?: string;
  thin?: boolean;
  sub?: ReactNode;
}

export function HBars({ rows, color = 'var(--lime)', labelWidth = 96, valueWidth = 76 }: { rows: HBar[]; color?: string; labelWidth?: number; valueWidth?: number }) {
  const max = Math.max(1e-9, ...rows.map((r) => r.value));
  return (
    <div className="col" style={{ gap: 12 }}>
      {rows.map((r) => (
        <div key={r.key} className="hbar" style={{ gridTemplateColumns: `${labelWidth}px 1fr ${valueWidth}px`, opacity: r.thin ? 0.55 : 1 }}>
          <span className="trunc">
            {r.label}
            {r.sub && <span className="sub trunc" style={{ display: 'block', fontSize: 12 }}>{r.sub}</span>}
          </span>
          <span className="track" aria-hidden="true">
            <i style={{ width: `${Math.max(0, Math.min(100, (r.value / max) * 100))}%`, background: r.thin ? 'var(--bar)' : (r.color ?? color) }} />
          </span>
          <span className="n" style={{ textAlign: 'right' }}>
            {r.text}
          </span>
        </div>
      ))}
    </div>
  );
}

/* ---------- Heat grid: weekday by hour ---------- */

/** Fill for a share of the maximum, on a square-root scale so quiet cells still show. */
export function heatFill(rgb: string, t: number): string {
  if (!(t > 0)) return 'var(--surface-2)';
  return `rgba(${rgb}, ${(0.16 + 0.84 * Math.sqrt(Math.min(1, t))).toFixed(3)})`;
}
export const RGB = { lime: '200, 241, 53', blue: '111, 177, 255', amber: '255, 180, 84', text: '243, 241, 234' };

export function HeatGrid({
  rows,
  rowLabels,
  colLabels,
  rgb = RGB.lime,
  title,
  label,
  summary,
  rowHeight = 20,
}: {
  rows: number[][];
  rowLabels: string[];
  /** One per column; empty strings are skipped. */
  colLabels: string[];
  rgb?: string;
  title: (row: number, col: number, value: number) => string;
  label: string;
  summary?: ReactNode;
  rowHeight?: number;
}) {
  const [sel, setSel] = useState<[number, number] | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const nCols = Math.max(1, ...rows.map((r) => r.length));
  const max = Math.max(1e-9, ...rows.flat());
  const gap = 2;
  const pick = (e: PointerEvent<HTMLDivElement>) => {
    const r = box.current?.getBoundingClientRect();
    if (!r) return;
    const c = Math.floor(((e.clientX - r.left) / r.width) * nCols);
    const row = Math.floor(((e.clientY - r.top) / r.height) * rows.length);
    if (c < 0 || c >= nCols || row < 0 || row >= rows.length) return;
    setSel([row, c]);
  };
  return (
    <div>
      <Readout>{sel ? title(sel[0], sel[1], rows[sel[0]]?.[sel[1]] ?? 0) : summary}</Readout>
      <div className="heat" style={{ gridTemplateColumns: '18px 1fr' }}>
        <div className="sub heat-rows" aria-hidden="true" style={{ gridAutoRows: rowHeight, gap }}>
          {rowLabels.map((l, i) => (
            <span key={i}>{l}</span>
          ))}
        </div>
        <div
          ref={box}
          role="img"
          aria-label={label}
          className="heat-cells"
          style={{ gridTemplateColumns: `repeat(${nCols}, minmax(0, 1fr))`, gridAutoRows: rowHeight, gap }}
          onPointerDown={pick}
          onPointerMove={(e) => (e.pointerType === 'mouse' || e.buttons || e.pressure > 0) && pick(e)}
          onPointerLeave={(e) => e.pointerType === 'mouse' && setSel(null)}
        >
          {rows.map((r, i) =>
            Array.from({ length: nCols }, (_, c) => (
              <i key={`${i}-${c}`} className={sel && sel[0] === i && sel[1] === c ? 'on' : undefined} style={{ background: heatFill(rgb, (r[c] ?? 0) / max) }} />
            )),
          )}
        </div>
        <span />
        <div className="sub heat-cols" aria-hidden="true" style={{ gridTemplateColumns: `repeat(${nCols}, minmax(0, 1fr))`, gap }}>
          {colLabels.map((l, i) => (
            <span key={i}>{l}</span>
          ))}
        </div>
      </div>
    </div>
  );
}

/** "Less ... more" key for any heat map. */
export function HeatKey({ rgb = RGB.lime, low = 'less', high = 'more', empty = 'nothing recorded' }: { rgb?: string; low?: string; high?: string; empty?: string }) {
  return (
    <div className="legend sub">
      <span>
        <i className="sw" style={{ background: 'var(--surface-2)' }} />
        {empty}
      </span>
      <span>
        {low}
        {[0.08, 0.3, 0.6, 1].map((t) => (
          <i key={t} className="sw" style={{ background: heatFill(rgb, t), marginRight: 0 }} />
        ))}
        {high}
      </span>
    </div>
  );
}

/* ---------- A year of days ---------- */

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad = (n: number) => String(n).padStart(2, '0');
const mondayIndex = (y: number, m: number, d: number) => (new Date(Date.UTC(y, m, d)).getUTCDay() + 6) % 7;

/**
 * Twelve small month calendars, Monday first. `values` holds a number for days that have data;
 * a missing day is drawn empty, never as zero. Days after `lastDay` are left blank.
 */
export function YearMonths({
  year,
  values,
  rgb = RGB.lime,
  selected,
  onSelect,
  lastDay,
  label,
}: {
  year: number;
  values: Record<string, number | undefined>;
  rgb?: string;
  selected?: string | null;
  onSelect?: (day: string) => void;
  lastDay?: string;
  label: string;
}) {
  const max = Math.max(1e-9, ...Object.values(values).map((v) => v ?? 0));
  return (
    <div className="yearmonths" role="group" aria-label={label}>
      {MONTHS.map((name, m) => {
        const days = new Date(Date.UTC(year, m + 1, 0)).getUTCDate();
        const lead = mondayIndex(year, m, 1);
        return (
          <div key={name}>
            <div className="sub" style={{ fontSize: 12, marginBottom: 6 }}>
              {name}
            </div>
            <div className="mgrid">
              {Array.from({ length: lead }, (_, i) => (
                <span key={`b${i}`} />
              ))}
              {Array.from({ length: days }, (_, i) => {
                const day = `${year}-${pad(m + 1)}-${pad(i + 1)}`;
                if (lastDay && day > lastDay) return <span key={day} className="future" />;
                const v = values[day];
                return (
                  <button
                    type="button"
                    key={day}
                    className={selected === day ? 'on' : undefined}
                    aria-label={`${name} ${i + 1}`}
                    aria-pressed={selected === day}
                    style={{ background: heatFill(rgb, (v ?? 0) / max) }}
                    onClick={() => onSelect?.(day)}
                  />
                );
              })}
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** The whole year as one strip of week columns, for a glance rather than for tapping. */
export function YearStrip({ year, values, rgb = RGB.lime, label }: { year: number; values: Record<string, number | undefined>; rgb?: string; label: string }) {
  const max = Math.max(1e-9, ...Object.values(values).map((v) => v ?? 0));
  const cells: { x: number; y: number; fill: string }[] = [];
  const marks: { x: number; label: string }[] = [];
  const offset = mondayIndex(year, 0, 1);
  let n = 0;
  for (let m = 0; m < 12; m++) {
    const days = new Date(Date.UTC(year, m + 1, 0)).getUTCDate();
    marks.push({ x: Math.floor((n + offset) / 7), label: MONTHS[m][0] });
    for (let d = 1; d <= days; d++, n++) {
      const slot = n + offset;
      cells.push({ x: Math.floor(slot / 7), y: slot % 7, fill: heatFill(rgb, (values[`${year}-${pad(m + 1)}-${pad(d)}`] ?? 0) / max) });
    }
  }
  const weeks = Math.ceil((n + offset) / 7);
  return (
    <svg className="chart" role="img" aria-label={label} viewBox={`0 0 ${weeks * 10} 84`} style={{ height: 'auto' }}>
      {cells.map((c, i) => (
        <rect key={i} x={c.x * 10} y={c.y * 10} width="8" height="8" rx="2" fill={c.fill} />
      ))}
      {marks.map((t, i) => (
        <text key={i} x={t.x * 10} y="82" fontSize="9" fill="var(--muted)">
          {t.label}
        </text>
      ))}
    </svg>
  );
}

/* ---------- Lines, bands and scatter ---------- */

export interface LinePoint {
  x: number;
  y: number;
  /** Built on few samples: drawn fainter. */
  faded?: boolean;
}
export interface LineSeries {
  key: string;
  label: string;
  color: string;
  points: LinePoint[];
  dashed?: boolean;
  width?: number;
  /** true = line with dots, 'only' = scatter. */
  dots?: boolean | 'only';
  area?: boolean;
  /** Leave out of the tap readout (for fitted lines and the like). */
  quiet?: boolean;
}

function niceStep(span: number, target = 3): number {
  const raw = span / target;
  const pow = Math.pow(10, Math.floor(Math.log10(Math.max(1e-9, raw))));
  for (const m of [1, 2, 2.5, 5, 10]) if (raw <= m * pow) return m * pow;
  return 10 * pow;
}

export function LineChart({
  series,
  band,
  height: designed = 150,
  yMin,
  yMax,
  xMin,
  xMax,
  xTicks,
  yFormat,
  xFormat,
  aria,
  summary,
  refs,
  legend = true,
}: {
  series: LineSeries[];
  /** A shaded range, e.g. the uncertainty around an estimate. */
  band?: { points: { x: number; lo: number; hi: number }[]; color: string; label?: string };
  height?: number;
  yMin?: number;
  yMax?: number;
  xMin?: number;
  xMax?: number;
  xTicks?: { x: number; label: string }[];
  yFormat: (y: number) => string;
  xFormat: (x: number) => string;
  aria: string;
  summary?: ReactNode;
  /** Horizontal reference lines. */
  refs?: { y: number; label: string; color?: string }[];
  legend?: boolean;
}) {
  const [ref, w] = useWidth();
  const height = chartHeight(designed, w);
  const [at, setAt] = useState<number | null>(null);
  const svg = useRef<SVGSVGElement>(null);
  const top = 12;
  const bottom = height - 20;

  const geo = useMemo(() => {
    const all = series.flatMap((s) => s.points);
    if (!all.length) return null;
    const ys = [...all.map((p) => p.y), ...(band?.points.flatMap((p) => [p.lo, p.hi]) ?? []), ...(refs?.map((r) => r.y) ?? [])];
    const xs = [...all.map((p) => p.x), ...(band?.points.map((p) => p.x) ?? [])];
    const rawLo = yMin ?? Math.min(...ys);
    const rawHi = yMax ?? Math.max(...ys);
    const step = niceStep(Math.max(1e-9, rawHi - rawLo) || Math.abs(rawHi) || 1);
    const lo = yMin ?? Math.floor(rawLo / step) * step;
    const hi = yMax ?? Math.max(lo + step, Math.ceil(rawHi / step) * step);
    const x0 = xMin ?? Math.min(...xs);
    const x1 = Math.max(x0 + 1e-9, xMax ?? Math.max(...xs));
    const padR = 6;
    const x = (v: number) => ((v - x0) / (x1 - x0)) * (w - padR - 4) + 4;
    const y = (v: number) => top + ((hi - v) / (hi - lo)) * (bottom - top);
    const grid: number[] = [];
    for (let g = lo; g <= hi + step * 0.001; g += step) grid.push(g);
    const stops = [...new Set(series.filter((s) => !s.quiet).flatMap((s) => s.points.map((p) => p.x)))].sort((a, b) => a - b);
    return { x, y, grid, lo, hi, stops };
  }, [series, band, refs, w, yMin, yMax, xMin, xMax, bottom]);

  if (!geo) return null;
  const move = (e: PointerEvent<SVGSVGElement>) => {
    const box = svg.current?.getBoundingClientRect();
    if (!box || !geo.stops.length) return;
    const px = ((e.clientX - box.left) / box.width) * w;
    let best = geo.stops[0];
    for (const s of geo.stops) if (Math.abs(geo.x(s) - px) < Math.abs(geo.x(best) - px)) best = s;
    setAt(best);
  };
  const near = (s: LineSeries, xv: number): LinePoint | undefined => s.points.find((p) => p.x === xv);
  const readout =
    at !== null
      ? `${xFormat(at)}: ${series
          .filter((s) => !s.quiet && near(s, at))
          .map((s) => (series.filter((q) => !q.quiet).length > 1 ? `${s.label} ${yFormat(near(s, at)!.y)}` : yFormat(near(s, at)!.y)))
          .join(', ')}`
      : null;
  const ticks = (xTicks ?? []).map((t) => ({ ...t, px: geo.x(t.x) })).filter((t, k, a) => k === 0 || t.px - a[k - 1].px >= 34);

  return (
    <div ref={ref}>
      <Readout>{readout ?? summary}</Readout>
      <svg
        ref={svg}
        className="chart"
        role="img"
        aria-label={aria}
        viewBox={`0 0 ${w} ${height}`}
        style={{ height }}
        onPointerDown={move}
        onPointerMove={(e) => (e.pointerType === 'mouse' || e.buttons || e.pressure > 0) && move(e)}
        onPointerLeave={() => setAt(null)}
        onPointerUp={(e) => e.pointerType !== 'mouse' && setAt(null)}
        onPointerCancel={() => setAt(null)}
      >
        {geo.grid.map((g) => (
          <line key={g} x1="0" y1={geo.y(g)} x2={w} y2={geo.y(g)} stroke="var(--line)" />
        ))}
        {refs?.map((r) => (
          <line key={r.label} x1="0" y1={geo.y(r.y)} x2={w} y2={geo.y(r.y)} stroke={r.color ?? 'var(--muted)'} strokeDasharray="2 4" />
        ))}
        {band && band.points.length > 1 && (
          <polygon
            points={[...band.points.map((p) => `${geo.x(p.x).toFixed(1)},${geo.y(p.hi).toFixed(1)}`), ...[...band.points].reverse().map((p) => `${geo.x(p.x).toFixed(1)},${geo.y(p.lo).toFixed(1)}`)].join(' ')}
            fill={band.color}
            fillOpacity="0.14"
          />
        )}
        {series.map((s) => {
          const pts = s.points.map((p) => `${geo.x(p.x).toFixed(1)},${geo.y(p.y).toFixed(1)}`).join(' ');
          return (
            <g key={s.key}>
              {s.area && s.points.length > 1 && (
                <polygon points={`${geo.x(s.points[0].x).toFixed(1)},${bottom} ${pts} ${geo.x(s.points[s.points.length - 1].x).toFixed(1)},${bottom}`} fill={s.color} fillOpacity="0.1" />
              )}
              {s.dots !== 'only' && s.points.length > 1 && (
                <polyline className={s.dashed ? 'fadein' : 'draw'} pathLength={s.dashed ? undefined : 1} points={pts} fill="none" stroke={s.color} strokeWidth={s.width ?? 2.5} strokeDasharray={s.dashed ? '4 5' : undefined} strokeLinejoin="round" strokeLinecap="round" />
              )}
              {(s.dots || s.points.length === 1) &&
                s.points.map((p, i) => <circle key={i} cx={geo.x(p.x)} cy={geo.y(p.y)} r={s.dots === 'only' ? 3 : 2.5} fill={s.color} fillOpacity={p.faded ? 0.3 : s.dots === 'only' ? 0.75 : 1} />)}
            </g>
          );
        })}
        {/* Labels go on top of the data, with a halo in the card color so a line passing behind stays readable. */}
        {geo.grid.map((g, i) => (
          <text key={g} x={i === 0 ? 0 : w} y={geo.y(g) - 4} fontSize="11" fill="var(--muted)" textAnchor={i === 0 ? 'start' : 'end'} stroke="var(--surface)" strokeWidth="4" strokeLinejoin="round" paintOrder="stroke">
            {yFormat(g)}
          </text>
        ))}
        {refs?.map((r) => (
          <text key={r.label} x={w / 2} y={geo.y(r.y) - 4} fontSize="11" fill={r.color ?? 'var(--muted)'} textAnchor="middle" stroke="var(--surface)" strokeWidth="4" strokeLinejoin="round" paintOrder="stroke">
            {r.label}
          </text>
        ))}
        {at !== null && (
          <>
            <line x1={geo.x(at)} y1={top} x2={geo.x(at)} y2={bottom} stroke="var(--muted)" strokeDasharray="2 3" />
            {series
              .filter((s) => !s.quiet && near(s, at))
              .map((s) => (
                <circle key={s.key} cx={geo.x(at)} cy={geo.y(near(s, at)!.y)} r="4.5" fill={s.color} stroke="var(--surface)" strokeWidth="2" />
              ))}
          </>
        )}
        {ticks.map((t) => (
          <text key={`${t.x}-${t.label}`} x={t.px} y={height - 4} fontSize="11" fill="var(--muted)" textAnchor={t.px < 18 ? 'start' : t.px > w - 22 ? 'end' : 'middle'}>
            {t.label}
          </text>
        ))}
      </svg>
      {legend && (series.length > 1 || band?.label) && (
        <div className="legend sub">
          {series.map((s) => (
            <span key={s.key}>
              <i className={s.dots === 'only' ? 'dot' : 'ln'} style={s.dashed ? { background: `repeating-linear-gradient(90deg, ${s.color} 0 4px, transparent 4px 7px)` } : { background: s.color }} />
              {s.label}
            </span>
          ))}
          {band?.label && (
            <span>
              <i className="sw" style={{ background: band.color, opacity: 0.3 }} />
              {band.label}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

/** Least-squares line through points; null when there are too few or they share one x. */
export function fitLine(points: { x: number; y: number }[]): { slope: number; intercept: number; resid: number } | null {
  const n = points.length;
  if (n < 3) return null;
  const mx = points.reduce((s, p) => s + p.x, 0) / n;
  const my = points.reduce((s, p) => s + p.y, 0) / n;
  const sxx = points.reduce((s, p) => s + (p.x - mx) ** 2, 0);
  if (sxx <= 0) return null;
  const slope = points.reduce((s, p) => s + (p.x - mx) * (p.y - my), 0) / sxx;
  const intercept = my - slope * mx;
  const resid = Math.sqrt(points.reduce((s, p) => s + (p.y - (slope * p.x + intercept)) ** 2, 0) / Math.max(1, n - 2));
  return { slope, intercept, resid };
}

/* ---------- Sparkline ---------- */

export function Spark({ values, color = 'var(--lime)', width = 72, height = 24, label }: { values: number[]; color?: string; width?: number; height?: number; label?: string }) {
  if (values.length < 2) return null;
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  const pts = values.map((v, i) => `${((i / (values.length - 1)) * (width - 4) + 2).toFixed(1)},${(height - 3 - ((v - lo) / Math.max(1e-9, hi - lo)) * (height - 6)).toFixed(1)}`);
  const last = pts[pts.length - 1].split(',');
  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} role={label ? 'img' : undefined} aria-label={label} aria-hidden={label ? undefined : true} style={{ flex: 'none' }}>
      <polyline className="draw" pathLength={1} points={pts.join(' ')} fill="none" stroke={color} strokeWidth="1.8" strokeLinejoin="round" strokeLinecap="round" opacity="0.8" />
      <circle cx={last[0]} cy={last[1]} r="2.2" fill={color} />
    </svg>
  );
}

/* ---------- Bands over a day (or any span) ---------- */

export interface BandSeg {
  from: number;
  to: number;
  color: string;
  /** e.g. "Asleep, 1:10 AM to 6:42 AM" */
  title: string;
  hatched?: boolean;
}

export function BandBar({ segs, span = 1440, height = 16, label, onPick }: { segs: BandSeg[]; span?: number; height?: number; label: string; onPick?: (seg: BandSeg | null) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const pick = (e: PointerEvent<HTMLDivElement>) => {
    const r = box.current?.getBoundingClientRect();
    if (!r || !onPick) return;
    const m = ((e.clientX - r.left) / r.width) * span;
    onPick(segs.find((s) => m >= s.from && m < s.to) ?? null);
  };
  return (
    <div ref={box} className="bandbar" role="img" aria-label={label} style={{ height }} onPointerDown={pick} onPointerMove={(e) => (e.pointerType === 'mouse' || e.buttons || e.pressure > 0) && pick(e)}>
      {segs.map((s, i) => (
        <i
          key={i}
          style={{
            left: `${(s.from / span) * 100}%`,
            width: `${Math.max(0.3, ((s.to - s.from) / span) * 100)}%`,
            background: s.hatched ? `repeating-linear-gradient(135deg, ${s.color} 0 3px, transparent 3px 6px)` : s.color,
          }}
        />
      ))}
    </div>
  );
}

/** A table only screen readers see, for charts whose numbers are worth reading one by one. */
export function SrTable({ caption, head, rows }: { caption: string; head: string[]; rows: (string | number)[][] }) {
  return (
    // A table ignores the 1px box of .sr-only and widens the page, so the wrapper carries it.
    <div className="sr-only">
    <table>
      <caption>{caption}</caption>
      <thead>
        <tr>
          {head.map((h) => (
            <th key={h} scope="col">
              {h}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((r, i) => (
          <tr key={i}>
            {r.map((c, j) => (
              <td key={j}>{c}</td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
    </div>
  );
}
