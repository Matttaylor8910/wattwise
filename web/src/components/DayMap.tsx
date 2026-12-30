import { useEffect, useMemo, useRef, useState } from 'react';
import { decodePolyline } from '../lib/polyline';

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
 * `polylines` are in the order driven. The basemap is a picture made by one shared hidden map (lib/mapshot),
 * asked for when the card nears the screen, so a long list costs no live maps at all.
 */
export default function DayMap({ polylines, label }: { polylines: string[]; label: string }) {
  const lines = useMemo(() => polylines.map((p) => decodePolyline(p)).filter((c) => c.length >= 2), [polylines]);
  const sk = useMemo(() => (lines.length ? sketch(lines) : null), [lines]);
  const host = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);

  useEffect(() => {
    const el = host.current;
    if (!el || !('IntersectionObserver' in window)) return;
    const io = new IntersectionObserver((entries) => entries.some((x) => x.isIntersecting) && setNear(true), { rootMargin: '400px' });
    io.observe(el);
    return () => io.disconnect();
  }, [sk]);

  const key = useMemo(() => polylines.join('|'), [polylines]);
  const [shot, setShot] = useState<{ key: string; url: string } | null>(null);

  useEffect(() => {
    const el = host.current;
    if (!near || !el || !lines.length) return;
    const w = Math.round(el.clientWidth);
    const h = Math.round(el.clientHeight);
    if (w < 40 || h < 40) return;
    const k = `${w}x${h}|${key}`;
    let gone = false;
    // The map library is a large chunk: load it only once a picture is wanted.
    void import('../lib/mapshot').then((m) => m.mapShot(k, lines, w, h)).then((url) => !gone && url && setShot({ key, url }));
    return () => {
      gone = true;
    };
  }, [near, key, lines]);
  const url = shot?.key === key ? shot.url : null;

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
      {url && <img className="live" src={url} alt="" decoding="async" />}
      {url && <span className="credit">&copy; OpenStreetMap</span>}
    </div>
  );
}
