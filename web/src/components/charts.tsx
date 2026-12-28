import { useEffect, useMemo, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { chartHeight } from '../lib/layout';

function useWidth(): [(el: HTMLElement | null) => void, number] {
  const [el, setEl] = useState<HTMLElement | null>(null);
  const [w, setW] = useState(310);
  useEffect(() => {
    if (!el) return;
    setW(el.clientWidth || 310);
    if (!('ResizeObserver' in window)) return;
    const ro = new ResizeObserver(() => setW(el.clientWidth || 310));
    ro.observe(el);
    return () => ro.disconnect();
  }, [el]);
  return [setEl, w];
}

/* ---------- Bars ---------- */

export interface Bar {
  key: string;
  label: string;
  value: number;
  /** Screen-reader text for this bar, e.g. "October: 3,477 miles". */
  title: string;
  highlight?: boolean;
}

export function Bars({ bars, height: designed = 96, color = 'var(--bar)', highlight = 'var(--lime)', label }: { bars: Bar[]; height?: number; color?: string; highlight?: string; label: string }) {
  const [ref, w] = useWidth();
  const height = chartHeight(designed, w);
  const max = Math.max(1, ...bars.map((b) => b.value));
  const gap = bars.length > 10 ? 6 : 8;
  const cols = `repeat(${bars.length}, minmax(0, 1fr))`;
  return (
    <div ref={ref} role="img" aria-label={`${label}. ${bars.map((b) => b.title).join('. ')}`}>
      <div className="bars" style={{ gridTemplateColumns: cols, gap, height }}>
        {bars.map((b) => (
          <div key={b.key} title={b.title}>
            <span style={{ height: b.value > 0 ? Math.max(3, Math.round((b.value / max) * height)) : 2, background: b.value > 0 ? (b.highlight ? highlight : color) : 'var(--bar)' }} />
          </div>
        ))}
      </div>
      <div className="barlabels sub" aria-hidden="true" style={{ gridTemplateColumns: cols, gap, marginTop: 12 }}>
        {bars.map((b) => (
          <span key={b.key} style={b.highlight ? { color: highlight } : undefined}>
            {b.label}
          </span>
        ))}
      </div>
    </div>
  );
}

/* ---------- Time series with scrubbing ---------- */

interface SeriesProps {
  title: string;
  /** Shown top right when not scrubbing. */
  summary?: ReactNode;
  t: number[];
  v: number[];
  color: string;
  height?: number;
  /** Fixed floor/ceiling; defaults to 0 and the data's max. */
  min?: number;
  max?: number;
  value: (v: number) => string;
  time: (t: number) => string;
  aria: string;
}

export function SeriesChart({ title, summary, t, v, color, height: designed = 72, min, max, value, time, aria }: SeriesProps) {
  const [ref, w] = useWidth();
  const height = chartHeight(designed, w);
  const [at, setAt] = useState<number | null>(null);
  const svg = useRef<SVGSVGElement>(null);
  const n = Math.min(t.length, v.length);

  const geo = useMemo(() => {
    if (n < 2) return null;
    const t0 = t[0];
    const span = Math.max(1, t[n - 1] - t0);
    const lo = min ?? 0;
    const hi = Math.max(lo + 1, max ?? Math.max(...v.slice(0, n)) * 1.04);
    const h = height - 1;
    const xs: number[] = [];
    const ys: number[] = [];
    for (let i = 0; i < n; i++) {
      xs.push(((t[i] - t0) / span) * w);
      ys.push(h - ((Math.min(hi, Math.max(lo, v[i])) - lo) / (hi - lo)) * (h - 3));
    }
    const pts = xs.map((x, i) => `${x.toFixed(1)},${ys[i].toFixed(1)}`).join(' ');
    return { xs, ys, pts, t0, span };
  }, [t, v, n, w, height, min, max]);

  if (!geo) return null;

  const move = (e: PointerEvent<SVGSVGElement>) => {
    const box = svg.current?.getBoundingClientRect();
    if (!box) return;
    const x = ((e.clientX - box.left) / box.width) * w;
    // nearest sample
    let best = 0;
    for (let i = 1; i < n; i++) if (Math.abs(geo.xs[i] - x) < Math.abs(geo.xs[best] - x)) best = i;
    setAt(best);
  };

  return (
    <div className="card col" style={{ gap: 10 }}>
      <div className="between baseline">
        <span className="k">{title}</span>
        <span className="sub" aria-live="off">
          {at !== null ? `${value(v[at])} at ${time(t[at])}` : summary}
        </span>
      </div>
      <div ref={ref}>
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
          <line x1="0" y1={height - 1} x2={w} y2={height - 1} stroke="var(--line)" />
          <polygon className="fadein" points={`0,${height - 1} ${geo.pts} ${w},${height - 1}`} fill={color} fillOpacity="0.12" />
          <polyline className="draw" pathLength={1} points={geo.pts} fill="none" stroke={color} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
          {at !== null && (
            <>
              <line x1={geo.xs[at]} y1="0" x2={geo.xs[at]} y2={height - 1} stroke="var(--muted)" strokeDasharray="2 3" />
              <circle cx={geo.xs[at]} cy={geo.ys[at]} r="4" fill={color} stroke="var(--surface)" strokeWidth="2" />
            </>
          )}
        </svg>
      </div>
      <div className="between sub" aria-hidden="true">
        <span>{time(geo.t0)}</span>
        <span>{time(geo.t0 + geo.span / 2)}</span>
        <span>{time(geo.t0 + geo.span)}</span>
      </div>
    </div>
  );
}

/* ---------- Range-at-100% line ---------- */

export interface RangePoint {
  /** Months since the first reading. */
  i: number;
  month: string;
  value: number;
}

function niceStep(span: number): number {
  for (const s of [5, 10, 20, 25, 50, 100, 200]) if (span / s <= 4) return s;
  return 500;
}

export function RangeLine({ points, aria, format, monthText, marks }: { points: RangePoint[]; aria: string; format: (v: number) => string; monthText: (m: string) => string; /** Months (`YYYY-MM`) when something changed, drawn as small ticks on the baseline. */ marks?: { month: string; label: string }[] }) {
  const [ref, w] = useWidth();
  const [at, setAt] = useState<number | null>(null);
  const svg = useRef<SVGSVGElement>(null);
  const H = chartHeight(146, w);
  const top = 16;
  const bottom = H - 20;

  const geo = useMemo(() => {
    if (!points.length) return null;
    const vals = points.map((p) => p.value);
    const rawLo = Math.min(...vals);
    const rawHi = Math.max(...vals);
    const step = niceStep(Math.max(10, rawHi - rawLo));
    const lo = Math.floor(rawLo / step) * step;
    const hi = Math.max(lo + step, Math.ceil(rawHi / step) * step);
    const last = Math.max(1, points[points.length - 1].i);
    const padR = 6;
    const x = (i: number) => (i / last) * (w - padR);
    const y = (v: number) => top + ((hi - v) / (hi - lo)) * (bottom - top);
    // Consecutive months join with a solid line; a gap in readings is bridged with a dashed one, so nothing is invented.
    const solid: string[] = [];
    const dashed: string[] = [];
    let run: string[] = [];
    points.forEach((p, k) => {
      const pt = `${x(p.i).toFixed(1)},${y(p.value).toFixed(1)}`;
      const prev = points[k - 1];
      if (prev && p.i - prev.i > 1) {
        if (run.length) solid.push(run.join(' '));
        dashed.push(`${x(prev.i).toFixed(1)},${y(prev.value).toFixed(1)} ${pt}`);
        run = [];
      }
      run.push(pt);
    });
    if (run.length) solid.push(run.join(' '));
    const grid: number[] = [];
    for (let g = lo; g <= hi; g += step) grid.push(g);
    // Year ticks at each January.
    const [y0, m0] = points[0].month.split('-').map(Number);
    const years: { x: number; label: string }[] = [];
    for (let i = (13 - m0) % 12; i <= last; i += 12) {
      const yr = y0 + Math.floor((m0 - 1 + i) / 12);
      years.push({ x: x(i), label: String(yr) });
    }
    // Less than a year of readings has no January to mark: label the first and last month instead.
    if (years.length < 2) {
      years.length = 0;
      const short = (k: string) => new Intl.DateTimeFormat('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${k}-01T00:00:00Z`));
      years.push({ x: 0, label: short(points[0].month) });
      if (last > 0 && points.length > 1) years.push({ x: x(last), label: short(points[points.length - 1].month) });
    }
    return { x, y, solid, dashed, grid, years, lo, hi };
  }, [points, w, bottom]);

  if (!geo) return null;
  const lastPt = points[points.length - 1];
  const move = (e: PointerEvent<SVGSVGElement>) => {
    const box = svg.current?.getBoundingClientRect();
    if (!box) return;
    const px = ((e.clientX - box.left) / box.width) * w;
    let best = 0;
    points.forEach((p, k) => {
      if (Math.abs(geo.x(p.i) - px) < Math.abs(geo.x(points[best].i) - px)) best = k;
    });
    setAt(best);
  };
  const shown = at !== null ? points[at] : null;
  // Where each marked month falls on the axis; months outside the readings are dropped.
  const [fy, fm] = points[0].month.split('-').map(Number);
  const span = Math.max(1, lastPt.i);
  const ticks = (marks ?? [])
    .map((m) => ({ ...m, i: (Number(m.month.slice(0, 4)) - fy) * 12 + Number(m.month.slice(5, 7)) - fm + points[0].i }))
    .filter((m) => m.i >= 0 && m.i <= span);
  const shownMark = shown ? ticks.filter((m) => m.month === shown.month).map((m) => m.label).join(', ') : '';
  // Thin the year labels when they would collide.
  const minGap = 38;
  const yearTicks = geo.years.filter((t, k, a) => k === 0 || t.x - a[k - 1].x >= minGap || a.length < 2);

  return (
    <div ref={ref}>
      <div className="sub" style={{ minHeight: 18, textAlign: 'right', marginTop: -4 }}>
        {shown ? `${format(shown.value)} in ${monthText(shown.month)}${shownMark ? `. ${shownMark}` : ''}` : '\u00a0'}
      </div>
      <svg
        ref={svg}
        className="chart"
        role="img"
        aria-label={aria}
        viewBox={`0 0 ${w} ${H}`}
        style={{ height: H }}
        onPointerDown={move}
        onPointerMove={(e) => (e.pointerType === 'mouse' || e.buttons || e.pressure > 0) && move(e)}
        onPointerLeave={() => setAt(null)}
        onPointerUp={(e) => e.pointerType !== 'mouse' && setAt(null)}
        onPointerCancel={() => setAt(null)}
      >
        {geo.grid.map((g) => (
          <g key={g}>
            <line x1="0" y1={geo.y(g)} x2={w} y2={geo.y(g)} stroke="var(--line)" />
            <text x={w} y={geo.y(g) - 4} fontSize="11" fill="var(--muted)" textAnchor="end" opacity={g === geo.lo ? 0 : 1}>
              {format(g)}
            </text>
          </g>
        ))}
        <text x="0" y={geo.y(geo.lo) - 4} fontSize="11" fill="var(--muted)">
          {format(geo.lo)}
        </text>
        {geo.dashed.map((d) => (
          <polyline key={d} points={d} fill="none" stroke="var(--lime)" strokeOpacity="0.45" strokeWidth="2" strokeDasharray="3 5" strokeLinecap="round" />
        ))}
        {geo.solid.map((d, k) =>
          d.includes(' ') ? (
            <polyline key={k} className="draw" pathLength={1} points={d} fill="none" stroke="var(--lime)" strokeWidth="2.5" strokeLinejoin="round" strokeLinecap="round" />
          ) : (
            <circle key={d} cx={d.split(',')[0]} cy={d.split(',')[1]} r="2" fill="var(--lime)" />
          ),
        )}
        {ticks.map((m) => (
          <path key={m.month} d={`M${geo.x(m.i).toFixed(1)} ${bottom + 6.5}l-3 -5h6z`} fill="var(--muted)" />
        ))}
        <circle cx={geo.x(lastPt.i)} cy={geo.y(lastPt.value)} r="4" fill="var(--lime)" />
        {shown && (
          <>
            <line x1={geo.x(shown.i)} y1={top} x2={geo.x(shown.i)} y2={bottom} stroke="var(--muted)" strokeDasharray="2 3" />
            <circle cx={geo.x(shown.i)} cy={geo.y(shown.value)} r="4.5" fill="var(--lime)" stroke="var(--surface)" strokeWidth="2" />
          </>
        )}
        {yearTicks.map((t, k) => (
          <text key={t.label} x={t.x} y={H - 4} fontSize="11" fill="var(--muted)" textAnchor={t.x < 16 ? 'start' : t.x > w - 20 ? 'end' : 'middle'} opacity={k >= 0 ? 1 : 0}>
            {t.label}
          </text>
        ))}
      </svg>
    </div>
  );
}
