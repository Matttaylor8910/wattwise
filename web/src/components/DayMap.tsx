import { Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react';
import { decodePolyline } from '../lib/polyline';

const DayMapLive = lazy(() => import('./DayMapLive'));

/** Browsers allow only so many WebGL maps on a page. Cards beyond this keep their sketch until one frees up. */
const MAX_LIVE = 6;
let liveCount = 0;
const waiting = new Set<() => void>();

function useLiveSlot(want: boolean): boolean {
  const [has, setHas] = useState(false);
  useEffect(() => {
    if (!want) return;
    let held = false;
    const take = () => {
      if (held || liveCount >= MAX_LIVE) return;
      held = true;
      liveCount++;
      waiting.delete(take);
      setHas(true);
    };
    waiting.add(take);
    take();
    return () => {
      waiting.delete(take);
      if (held) {
        liveCount--;
        setHas(false);
        [...waiting][0]?.();
      }
    };
  }, [want]);
  return has;
}

const W = 600;
const H = 200;
const PAD = 22;

/** The routes drawn as a bare sketch, shown at once and kept under the live map while it loads. */
function sketch(lines: [number, number][][]) {
  let w = Infinity;
  let e = -Infinity;
  let s = Infinity;
  let n = -Infinity;
  for (const l of lines)
    for (const [x, y] of l) {
      if (x < w) w = x;
      if (x > e) e = x;
      if (y < s) s = y;
      if (y > n) n = y;
    }
  const k = Math.cos((((s + n) / 2) * Math.PI) / 180);
  const dx = Math.max((e - w) * k, 1e-5);
  const dy = Math.max(n - s, 1e-5);
  const scale = Math.min((W - PAD * 2) / dx, (H - PAD * 2) / dy);
  const ox = (W - dx * scale) / 2;
  const oy = (H - dy * scale) / 2;
  const pt = ([x, y]: [number, number]) => [ox + (x - w) * k * scale, oy + (n - y) * scale] as const;
  return {
    paths: lines.map((l) => l.map((c, i) => `${i ? 'L' : 'M'}${pt(c)[0].toFixed(1)} ${pt(c)[1].toFixed(1)}`).join('')),
    start: pt(lines[0][0]),
    end: pt(lines[lines.length - 1][lines[lines.length - 1].length - 1]),
  };
}

/**
 * Where the car went on one day: every drive's route on a small map.
 * `polylines` are in the order driven. The live map only exists while the card is near the screen,
 * so a long list of days never holds more than a few maps at once.
 */
export default function DayMap({ polylines, label }: { polylines: string[]; label: string }) {
  const lines = useMemo(() => polylines.map((p) => decodePolyline(p)).filter((c) => c.length >= 2), [polylines]);
  const sk = useMemo(() => (lines.length ? sketch(lines) : null), [lines]);
  const host = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);

  useEffect(() => {
    const el = host.current;
    if (!el || !('IntersectionObserver' in window)) return;
    const io = new IntersectionObserver((entries) => setNear(entries.some((x) => x.isIntersecting)), { rootMargin: '250px' });
    io.observe(el);
    return () => io.disconnect();
  }, [sk]);

  const live = useLiveSlot(near && !!sk);

  if (!sk) return null;
  return (
    <div ref={host} className="card mapbox daymap" role="img" aria-label={label}>
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="xMidYMid meet" aria-hidden="true">
        {sk.paths.map((d, i) => (
          <path key={i} d={d} fill="none" stroke="#C8F135" strokeOpacity={0.55} strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
        ))}
        <circle cx={sk.start[0]} cy={sk.start[1]} r={5} fill="#0C0D0F" stroke="#F3F1EA" strokeWidth={2} />
        <circle cx={sk.end[0]} cy={sk.end[1]} r={5} fill="#F3F1EA" stroke="#F3F1EA" strokeWidth={2} />
      </svg>
      {live && (
        <Suspense fallback={null}>
          <DayMapLive lines={lines} />
        </Suspense>
      )}
    </div>
  );
}
