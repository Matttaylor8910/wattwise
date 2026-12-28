import { useId, type ReactNode } from 'react';
import type { Finish, WheelStyle } from '../lib/look';
import type { Model } from '../lib/types';

/**
 * Side profiles drawn for Wattwise: Cybertruck, Model S, Model 3 and a crossover for everything else.
 * All face left on a 520 x 200 stage with the ground at y = 172, so the driver's side (and its charge
 * port) is the one shown. Paint, finish, wheels, rack and tent are props; nothing here is an image.
 */

export type CarMode = 'parked' | 'driving' | 'charging' | 'asleep' | 'muted';

export interface CarArtProps {
  model?: Model;
  color: string;
  finish: Finish;
  wheels?: WheelStyle;
  rack?: boolean;
  tent?: boolean;
  mode?: CarMode;
  /** Charging from a fast charger: the pulse is lime instead of blue. */
  dc?: boolean;
  /** 0 to 100 draws the pack along the floor; null draws it empty; undefined leaves it out. */
  battery?: number | null;
  limit?: number;
  batteryColor?: string;
  /** Sidebar and chip size: details that would turn to mush are left out. */
  thumb?: boolean;
  /** Sits on a light chip: outline in dark instead of light. */
  onLight?: boolean;
  label?: string;
  className?: string;
}

/* ---------- Color ---------- */

function rgbOf(hex: string): [number, number, number] {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  const n = parseInt(m ? m[1] : 'b4b8bc', 16);
  return [n >> 16, (n >> 8) & 255, n & 255];
}
const lum = (hex: string): number => {
  const [r, g, b] = rgbOf(hex);
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
};

/* ---------- Geometry ---------- */

const GROUND = 172;

interface Spec {
  body: string;
  glass: string;
  /** Pillars and glass dividers, drawn in black over the glass. */
  pillars: string;
  fx: number;
  rx: number;
  cy: number;
  r: number;
  /** Rim radius as a share of the tire. */
  rim: number;
  /** Arch liner radius; 0 when the body draws its own arches. */
  arch: number;
  batt: [x1: number, x2: number, y: number];
  port: [number, number];
  /** Rack rail: from and to, on the roof. */
  rail: [x1: number, y1: number, x2: number, y2: number];
  tentLen: number;
  /** Rocker height: the bottom of the body between the wheels. */
  sill: number;
  /** The shoulder line, which catches the light on gloss paint. */
  crease: string;
  /** Fine lines: door cuts and handles. */
  seams: string;
  head: string;
  tail: string;
  mirror: string;
}

/** A wheel arch: over the top of the circle from its rear point at `y1` to its front point at `y2`. */
const arch = (cx: number, cy: number, r: number, y1: number, y2: number): string => {
  const dx = (y: number) => Math.sqrt(r * r - (y - cy) ** 2);
  return `L${(cx + dx(y1)).toFixed(1)},${y1} A${r} ${r} 0 1 0 ${(cx - dx(y2)).toFixed(1)},${y2}`;
};

/**
 * Cybertruck: straight lines only. Front axle 90, rear axle 369. The upper silhouette is two straight segments
 * meeting at one peak (188, 34.5): nose to apex (hood and windshield are one plane, split only by a seam), apex to tail.
 */
const CT_ARCH = (cx: number, grow = 0): string => {
  const g = grow;
  return `${cx + 45 + g},147 ${cx + 41 + g * 0.9},${113 - g * 0.5} ${cx + 24 + g * 0.5},${99 - g} ${cx - 24 - g * 0.5},${99 - g} ${cx - 41 - g * 0.9},${113 - g * 0.5} ${cx - 45 - g},147`;
};

const SPECS: Record<'cybertruck' | 'models' | 'model3' | 'cross', Spec> = {
  cybertruck: {
    body: `M24,89 L188,34.5 L458,71 L458,120 L451,147 L${CT_ARCH(369).split(' ').join(' L')} L${CT_ARCH(90).split(' ').join(' L')} L29,147 L22,120 Z`,
    glass: 'M106,80 L108.5,72.9 L192.3,45.1 L346,65.9 L341,78 Z',
    // The B-pillar, then the edge of the windshield and glass roof lying on the two roof lines.
    pillars: 'M226,49.7 l4.5,.6 v29 h-4.5 Z M104,62.4 L188,34.5 L292,48.6 L291.6,50.4 L188.2,36.5 L104.8,64.2 Z',
    fx: 90,
    rx: 369,
    cy: 138,
    r: 34,
    rim: 0.6,
    arch: 0,
    sill: 147,
    batt: [153, 306, 127],
    port: [407, 104],
    rail: [204, 30.2, 344, 49.1],
    tentLen: 150,
    crease: 'M22.6,94 L458,87',
    seams: 'M22.6,94 L458,87 M146,80 V139 M232,79.4 V139 M314,78.6 V110 M341,78 L352,87.5',
    head: 'M24.4,90.6 L43,84.4',
    tail: 'M458,72.6 V83',
    mirror: 'M117,79.8 l-8.4,.4 l-1.8,4.8 l8,.4 Z',
  },
  // Model S: long hood, low roof, a fastback that runs almost to the tail.
  models: {
    body: `M37,154.6 C27,152.5 22.4,144 22,133 C22.4,125 25,117 32.4,112.1 C60,103.5 106,96 152.2,91.3 C178,76 202,60 226,52.2 C238,49 250,47.8 260.7,47.8 C278,47.9 294,48.8 308.4,50.5 C352,56 396,66.5 430,73.9 C440,74.5 448,75 451.7,75.7 C456,77 458,80.5 458,85.2 C458.6,100 457.4,112 456,120 C454.6,131 451,138.5 445.6,143.4 L431.7,147.7 ${arch(361, 141.5, 34, 151.5, 157.7)} ${arch(104, 141.5, 34, 157.7, 154.6)} Z`,
    glass: 'M173.9,88.7 C192,75 212,61.5 230,57 C242,53.8 252,52.7 260.7,52.7 C296,53.2 324,56.8 346,63.5 C358,67.5 367,73.5 373.5,80.9 Z',
    pillars: 'M264,53 h5.6 l.8,32.2 l-6.4,.3 Z M337,61 l3.6,1.1 l-1.2,20.2 l-3.6,.2 Z',
    fx: 104,
    rx: 361,
    cy: 141.5,
    r: 30.5,
    rim: 0.7,
    arch: 34,
    sill: 157.7,
    batt: [148, 318, 144.5],
    port: [434, 78.5],
    rail: [220, 49, 312, 47.6],
    tentLen: 130,
    crease: 'M58,107.5 C150,97.5 330,92 450,94',
    seams: 'M165,90.5 C161,112 163,140 168,157 M267.5,86 C265.5,112 266.5,140 268.5,157 M350,79.5 C354,96 348,116 330,124.5 M240,97.5 h13 M320,94.5 h13',
    head: 'M28.5,116.4 C39,110.6 51,107 64,105 C58,109 45,113.6 29.6,118.4 Z',
    tail: 'M457.6,86 C452,80.4 442,78 430,77 C439,80 449,84.6 457.2,90.6 Z',
    mirror: 'M176,88.4 c-6,-4.2 -14,-3.4 -15.5,1.2 c3.5,2.6 10.5,2.6 15.5,-1.2 Z',
  },
  // Model 3: short nose, the windshield starting over the front wheel, a tall cabin and a high, short tail.
  model3: {
    body: `M36.5,154.5 C27,152.5 22.4,143 22,132 C22.3,124 24,114 30.5,109 C46,101 90,90.5 135.7,83.3 C160,69 186,50 211.4,42.6 C226,39 240,38.6 253,38.9 C272,39.2 292,40 308.4,41.7 C345,46 384,60 410,68.5 C424,69.5 440,70 450.7,71.3 C455,72 458,75.5 458,79.6 C458.5,95 457.5,108 456.3,116.6 C455,128 452,136 447,141.5 L433.2,147 ${arch(365.4, 141.1, 34, 151, 156.3)} ${arch(99.7, 141.1, 34, 156.3, 154)} Z`,
    glass: 'M158.8,81 C176,66 196,52 214,47.5 C230,44.5 242,44 253,44 C290,44.5 318,49 340,58 C352,63 362,68 369.4,72.7 Z',
    pillars: 'M256,44.2 h5.6 l.8,32.6 l-6.4,.3 Z M338.4,57.6 l3.6,1.5 l-1.2,15 l-3.6,.2 Z',
    fx: 99.7,
    rx: 365.4,
    cy: 141.1,
    r: 31,
    rim: 0.68,
    arch: 34,
    sill: 156.3,
    batt: [144, 322, 143.5],
    port: [428, 74.6],
    rail: [214, 40.2, 306, 39.4],
    tentLen: 130,
    crease: 'M60,101 C150,90 330,85.5 450,90',
    seams: 'M153,82 C149.5,106 151.5,138 156,155.5 M259.5,77.5 C257.5,106 258.5,138 260.5,155.5 M345,74 C349,90 345,112 329,124 M233,89.5 h13 M316,87 h13',
    head: 'M28,112.6 C38,106.6 50,102.6 62,100.4 C57,104.5 45,109.4 29.2,114.6 Z',
    tail: 'M457.8,80.5 C452,75.4 442,73.6 428,73 C438,75.8 449,80.4 457.4,85.6 Z',
    mirror: 'M161,80.7 c-6,-4.2 -14,-3.4 -15.5,1.2 c3.5,2.6 10.5,2.6 15.5,-1.2 Z',
  },
  // Everything else: a crossover, tall and hatchbacked.
  cross: {
    body: `M36.5,151 C27,149 22.4,139 22,128 C22.4,116 25,106 31.2,100.4 C56,91 96,80.5 132.2,72.9 C158,56 182,36 205.6,28.8 C220,24.5 234,22.9 246.9,22.9 C268,23 288,24 306.6,26 C346,31 384,41 412.2,49.9 C428,57 444,66 453.5,75.6 C456.5,78 458,81 458,84.8 C458.6,98 457.4,109 456.2,116.9 C455,127 450,135 444.3,139.9 L430.5,145.4 ${arch(367.6, 139.3, 36, 149, 154.6)} ${arch(102.3, 139.3, 36, 154.6, 151)} Z`,
    glass: 'M155.1,70.1 C174,55 192,40 209,34.5 C222,30.5 234,28.3 246.9,28.3 C286,28.8 320,33.5 348,43 C362,48 372,54.5 380,61.8 Z',
    pillars: 'M253,28.5 h5.6 l.8,38 l-6.4,.3 Z M341,40.8 l3.8,1.4 l-1.2,21.2 l-3.8,.2 Z',
    fx: 102.3,
    rx: 367.6,
    cy: 139.3,
    r: 32.7,
    rim: 0.66,
    arch: 36,
    sill: 154.6,
    batt: [150, 320, 141],
    port: [436, 68],
    rail: [214, 23.6, 318, 24.4],
    tentLen: 134,
    crease: 'M60,93 C150,80.5 330,75 452,82',
    seams: 'M150,71.5 C146.5,98 148.5,134 153,154 M256.5,66.5 C254.5,98 255.5,134 257.5,154 M354,64 C358,84 352,108 334,121 M232,80 h13 M322,77 h13',
    head: 'M28.5,104.4 C38,98 50,93.6 63,91.2 C57,95.6 45,101 29.6,106.6 Z',
    tail: 'M457.8,85 C455,78.4 448,71.4 438,65.6 C444,71.6 451,80 457.2,90.4 Z',
    mirror: 'M157.5,69.8 c-6,-4.2 -14,-3.4 -15.5,1.2 c3.5,2.6 10.5,2.6 15.5,-1.2 Z',
  },
};

const specOf = (model: Model | undefined): Spec => (model === 'cybertruck' ? SPECS.cybertruck : model === 'models' ? SPECS.models : model === 'model3' ? SPECS.model3 : SPECS.cross);

/* ---------- Wheels ---------- */

function Wheel({ cx, cy, r, rim, style, truck, thumb }: { cx: number; cy: number; r: number; rim: number; style: WheelStyle; truck: boolean; thumb?: boolean }) {
  const R = r * (style === 'allterrain' ? rim * 0.94 : rim);
  const spokes = (n: number, a: number, b: number, fill: string, twin = 0): ReactNode =>
    Array.from({ length: n }, (_, i) => {
      const d = `M${-a},${-R * 0.16} L${-b},${-R + 0.8} L${b},${-R + 0.8} L${a},${-R * 0.16} Z`;
      const rot = (i * 360) / n;
      return twin ? (
        <g key={i}>
          <path d={d} fill={fill} transform={`rotate(${rot - twin})`} />
          <path d={d} fill={fill} transform={`rotate(${rot + twin})`} />
        </g>
      ) : (
        <path key={i} d={d} fill={fill} transform={`rotate(${rot})`} />
      );
    });

  let face: ReactNode;
  let lip = '#8f959d';
  if (thumb) {
    const disc = style === 'winter' ? '#23262b' : style === 'allterrain' ? '#30343a' : style === 'aero' ? '#5b6068' : truck ? '#4a4f57' : '#9aa0a8';
    face = <circle r={R} fill={disc} />;
    lip = 'none';
  } else if (style === 'allterrain') {
    lip = '#3b3f46';
    face = (
      <>
        <circle r={R} fill="#0b0c0e" />
        {spokes(6, R * 0.2, R * 0.3, '#2b2f35')}
        <circle r={R - 1.6} fill="none" stroke="#5a5f67" strokeWidth="1.4" strokeDasharray="0.1 3.2" strokeLinecap="round" />
        <circle r={R * 0.24} fill="#1b1e22" stroke="#3b3f46" />
      </>
    );
  } else if (style === 'winter') {
    lip = '#33373d';
    face = (
      <>
        <circle r={R} fill="#1c1f23" />
        {Array.from({ length: 8 }, (_, i) => (
          <circle key={i} r={R * 0.13} cx={0} cy={-R * 0.66} fill="#08090a" transform={`rotate(${i * 45})`} />
        ))}
        <circle r={R * 0.36} fill="#24282d" stroke="#0e0f11" />
        {Array.from({ length: 5 }, (_, i) => (
          <circle key={i} r={R * 0.05} cx={0} cy={-R * 0.22} fill="#70757d" transform={`rotate(${i * 72})`} />
        ))}
      </>
    );
  } else if (style === 'aero') {
    lip = '#5b6068';
    face = (
      <>
        <circle r={R} fill="#3a3e44" />
        {Array.from({ length: 5 }, (_, i) => (
          <path key={i} d={`M${R * 0.2},${-R * 0.3} Q${R * 0.5},${-R * 0.86} ${R * 0.04},${-R * 0.9} Q${R * 0.3},${-R * 0.7} ${R * 0.2},${-R * 0.3} Z`} fill="#101214" transform={`rotate(${i * 72})`} />
        ))}
        <circle r={R * 0.22} fill="#2b2e33" stroke="#555a62" strokeWidth=".8" />
      </>
    );
  } else if (truck) {
    lip = '#6a7078';
    face = (
      <>
        <circle r={R} fill="#0b0c0e" />
        {spokes(7, R * 0.16, R * 0.27, '#454a52')}
        {spokes(7, R * 0.05, R * 0.1, '#7c828b')}
        <circle r={R * 0.22} fill="#24272c" stroke="#5a5f67" strokeWidth=".8" />
      </>
    );
  } else {
    lip = '#aeb4bc';
    face = (
      <>
        <circle r={R} fill="#0b0c0e" />
        {spokes(5, R * 0.06, R * 0.1, '#b4bac2', 11)}
        <circle r={R * 0.2} fill="#8f959d" />
        <circle r={R * 0.09} fill="#3a3e44" />
      </>
    );
  }

  return (
    <g transform={`translate(${cx},${cy})`}>
      {style === 'allterrain' && !thumb && <circle r={r + 0.4} fill="none" stroke="#1d2024" strokeWidth="3" strokeDasharray="4.4 2.2" />}
      {style === 'winter' && !thumb && <circle r={r + 0.2} fill="none" stroke="#1d2024" strokeWidth="2" strokeDasharray="1.6 1.4" />}
      <circle r={r} fill="#17191c" />
      <circle r={r - 0.5} fill="none" stroke="rgba(255,255,255,.13)" strokeWidth="1" />
      {!thumb && <circle r={(r + R) / 2 + 1} fill="none" stroke="rgba(255,255,255,.05)" strokeWidth="1" />}
      {face}
      {lip !== 'none' && <circle r={R} fill="none" stroke={lip} strokeWidth="1.3" />}
    </g>
  );
}

/* ---------- Rack and tent ---------- */

function Roof({ s, tent, truck, thumb }: { s: Spec; tent: boolean; truck: boolean; thumb?: boolean }) {
  const [x1, y1, x2, y2] = s.rail;
  const len = Math.hypot(x2 - x1, y2 - y1);
  const deg = (Math.atan2(y2 - y1, x2 - x1) * 180) / Math.PI;
  const feet = truck ? [8, len / 2, len - 8] : [10, len - 10];
  const bars = truck ? [8, len * 0.36, len * 0.66, len - 8] : [10, len - 10];
  const tl = Math.min(s.tentLen, len + 26);
  const t0 = (len - tl) / 2;
  return (
    <g transform={`translate(${x1},${y1}) rotate(${deg})`}>
      {feet.map((f) => (
        <path key={f} d={`M${f - 3.5},0 h7 l1.5,6.5 h-10 Z`} fill="#15171a" />
      ))}
      <rect x={truck ? -4 : 4} y={-1.8} width={truck ? len + 8 : len - 8} height={3.4} rx={1.7} fill="#202328" />
      {!thumb && <rect x={truck ? -2 : 6} y={-1.8} width={truck ? len + 4 : len - 12} height={0.9} rx={0.45} fill="rgba(255,255,255,.22)" />}
      {bars.map((b) => (
        <rect key={b} x={b - 4.5} y={-5.6} width={9} height={4.2} rx={1.6} fill="#2e3238" stroke="#0c0d0f" strokeWidth=".6" />
      ))}
      {tent && (
        <g>
          {/* Hard shell, closed: a thin leading edge that thickens to the hinge at the back. */}
          <path d={`M${t0 + 5},-6 L${t0 + tl - 4},-6 Q${t0 + tl},-6 ${t0 + tl},-10 L${t0 + tl - 1},-18.5 Q${t0 + tl - 2},-22.5 ${t0 + tl - 8},-22.2 L${t0 + 20},-15.5 Q${t0 + 3},-13.5 ${t0},-9.5 Q${t0 - 1},-6 ${t0 + 5},-6 Z`} fill="#1b1e22" stroke="rgba(255,255,255,.16)" strokeWidth=".8" />
          {!thumb && (
            <>
              <path d={`M${t0 + 2},-9.6 L${t0 + tl - 0.5},-10.4`} stroke="#0a0b0c" strokeWidth="1.2" />
              <path d={`M${t0 + 22},-14.6 L${t0 + tl - 9},-21`} stroke="rgba(255,255,255,.2)" strokeWidth=".9" strokeLinecap="round" />
              <rect x={t0 + tl * 0.3} y={-11.6} width={5} height={3} rx={0.8} fill="#3b3f46" />
              <rect x={t0 + tl * 0.72} y={-11.9} width={5} height={3} rx={0.8} fill="#3b3f46" />
            </>
          )}
        </g>
      )}
    </g>
  );
}

/* ---------- The car ---------- */

export default function CarArt({ model, color, finish, wheels = 'stock', rack, tent, mode = 'parked', dc, battery, limit, batteryColor, thumb, onLight, label, className }: CarArtProps) {
  const id = useId().replace(/[^a-zA-Z0-9]/g, '');
  const s = specOf(model);
  const truck = model === 'cybertruck';
  const L = lum(color);
  const gloss = finish === 'gloss';
  const glow = mode === 'driving' ? '#C8F135' : mode === 'charging' ? (dc ? '#C8F135' : '#6FB1FF') : null;
  const [bx1, bx2, by] = s.batt;
  const bw = bx2 - bx1;
  const pct = battery === null || battery === undefined ? 0 : Math.max(0, Math.min(100, battery));
  const edge = onLight ? 'rgba(12,13,15,.55)' : `rgba(255,255,255,${L > 0.6 ? 0.5 : 0.62})`;
  const cls = ['car', `car-${mode}`, thumb ? 'car-thumb' : '', className].filter(Boolean).join(' ');

  return (
    <svg className={cls} viewBox="-20 0 520 200" role={label ? 'img' : undefined} aria-label={label} aria-hidden={label ? undefined : true} preserveAspectRatio="xMidYMax meet">
      <defs>
        {/* Sky above, road below. Gloss keeps a hard horizon; satin rolls off. */}
        <linearGradient id={`${id}s`} gradientUnits="userSpaceOnUse" x1="0" y1="24" x2="0" y2="160">
          {gloss ? (
            <>
              <stop offset="0" stopColor="#fff" stopOpacity={L > 0.7 ? 0.5 : 0.3} />
              <stop offset=".3" stopColor="#fff" stopOpacity={L > 0.7 ? 0.14 : 0.07} />
              <stop offset=".52" stopColor="#fff" stopOpacity={L < 0.15 ? 0.2 : 0.16} />
              <stop offset=".54" stopColor="#000" stopOpacity={L > 0.7 ? 0.14 : 0.2} />
              <stop offset="1" stopColor="#000" stopOpacity={0.5} />
            </>
          ) : (
            <>
              <stop offset="0" stopColor="#fff" stopOpacity={L < 0.15 ? 0.2 : 0.16} />
              <stop offset=".5" stopColor="#fff" stopOpacity={L < 0.15 ? 0.07 : 0.02} />
              <stop offset="1" stopColor="#000" stopOpacity={0.36} />
            </>
          )}
        </linearGradient>
        <linearGradient id={`${id}e`} gradientUnits="userSpaceOnUse" x1="0" y1="20" x2="0" y2="160">
          <stop offset="0" stopColor={edge} />
          <stop offset=".55" stopColor={edge} stopOpacity=".35" />
          <stop offset="1" stopColor={edge} stopOpacity=".12" />
        </linearGradient>
        <linearGradient id={`${id}g`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#2a323c" />
          <stop offset=".55" stopColor="#11151a" />
          <stop offset="1" stopColor="#090b0e" />
        </linearGradient>
        <radialGradient id={`${id}f`} cx=".5" cy=".5" r=".5">
          <stop offset="0" stopColor={glow ?? '#000'} stopOpacity={glow ? 0.34 : 0.7} />
          <stop offset=".6" stopColor={glow ?? '#000'} stopOpacity={glow ? 0.1 : 0.34} />
          <stop offset="1" stopColor={glow ?? '#000'} stopOpacity="0" />
        </radialGradient>
        <clipPath id={`${id}c`}>
          <path d={s.body} />
        </clipPath>
      </defs>

      {/* Floor: a contact shadow, tinted when the car is doing something. */}
      {!thumb && <ellipse cx="240" cy={GROUND + 3} rx={glow ? 236 : 226} ry={glow ? 13 : 9} fill={`url(#${id}f)`} />}

      {mode === 'driving' && !thumb && (
        <g stroke="#C8F135" strokeLinecap="round" strokeWidth="2">
          <path d="M468,84 h26" opacity=".5" />
          <path d="M472,108 h20" opacity=".3" />
          <path d="M466,132 h30" opacity=".4" />
        </g>
      )}

      <g className="car-body">
        {s.arch > 0 && (
          <>
            <circle cx={s.fx} cy={s.cy} r={s.arch + 1} fill="#060708" />
            <circle cx={s.rx} cy={s.cy} r={s.arch + 1} fill="#060708" />
          </>
        )}
        {truck && <path d={`M45,147 L${CT_ARCH(90).split(' ').join(' L')} Z M324,147 L${CT_ARCH(369).split(' ').join(' L')} Z`} fill="#060708" />}

        <path d={s.body} fill={color} />
        <g clipPath={`url(#${id}c)`}>
          {truck ? (
            <>
              {/* Flat panels: the plane above the crease leans to the sky, the one below stands upright. */}
              <path d="M22,94 L458,87 V160 H22 Z" fill="#000" opacity={gloss ? 0.2 : 0.13} />
              <path d="M22,120 H458 V160 H22 Z" fill="#000" opacity=".12" />
              <path d="M24,88 L99,76 L195,34.5 L458,71 V87 L22,94 Z" fill="#fff" opacity={gloss ? 0.13 : 0.07} />
              {gloss ? (
                <>
                  <path d="M300,40 L372,40 L330,96 L258,96 Z M388,50 L404,50 L362,96 L346,96 Z" fill="#fff" opacity=".16" />
                  <path d="M22.6,94 L458,87 v3.5 L22.6,97.5 Z" fill="#fff" opacity=".3" />
                  <path d="M150,97 H310 L296,139 H136 Z" fill="#fff" opacity=".06" />
                </>
              ) : (
                <path d="M22.6,94 L458,87 v9 L22.6,103 Z" fill="#fff" opacity=".07" />
              )}
            </>
          ) : (
            <>
              <rect x="0" y="0" width="480" height="200" fill={`url(#${id}s)`} />
              {!thumb && <path d={s.crease} fill="none" stroke="#fff" strokeOpacity={gloss ? 0.5 : 0.12} strokeWidth={gloss ? 1.4 : 5} strokeLinecap="round" />}
              <circle cx={s.fx} cy={s.cy} r={s.arch + 1.6} fill="none" stroke="#000" strokeOpacity=".3" strokeWidth="2.6" />
              <circle cx={s.rx} cy={s.cy} r={s.arch + 1.6} fill="none" stroke="#000" strokeOpacity=".3" strokeWidth="2.6" />
              {/* Dark lower trim: sill, front intake and rear valance. */}
              <path d={`M0,${s.sill - 4.5} H480 V200 H0 Z M18,${s.sill - 14} C36,${s.sill - 12} 52,${s.sill - 11} 70,${s.sill - 10.5} V200 H18 Z M462,${s.sill - 24} C446,${s.sill - 18} 428,${s.sill - 16} 400,${s.sill - 15} V200 H462 Z`} fill="#0b0c0e" opacity=".82" />
            </>
          )}
        </g>

        {!thumb && <path d={s.seams} fill="none" stroke="#000" strokeOpacity={truck ? 0.34 : 0.28} strokeWidth=".9" strokeLinecap="round" />}

        <path d={s.glass} fill={`url(#${id}g)`} stroke="#07080a" strokeWidth={truck ? 2 : 1.6} strokeLinejoin="round" />
        {!thumb && <path d={s.glass} fill="none" stroke="rgba(255,255,255,.16)" strokeWidth=".7" transform="translate(0,.9)" />}
        <path d={s.pillars} fill="#07080a" />
        {!thumb && <path d={s.mirror} fill="#0c0d0f" stroke="rgba(255,255,255,.2)" strokeWidth=".6" />}

        {truck && (
          <>
            {/* Black cladding: flares, rocker and both bumpers. */}
            <path d={`M143,147 L${CT_ARCH(90, 8).split(' ').slice(0, 5).join(' L')} L37,147 L${CT_ARCH(90).split(' ').reverse().join(' L')} Z`} fill="#131518" />
            <path d={`M422,147 L${CT_ARCH(369, 8).split(' ').slice(0, 5).join(' L')} L316,147 L${CT_ARCH(369).split(' ').reverse().join(' L')} Z`} fill="#131518" />
            <path d="M138,139 H321 V147 H138 Z M22.3,116 L42,116 L38,147 H29 L22,120 Z M417,116 H458 V120 L451,147 H421 Z" fill="#131518" />
            {!thumb && <path d={`M${CT_ARCH(90, 8).split(' ').slice(0, 5).join(' L')} M${CT_ARCH(369, 8).split(' ').slice(0, 5).join(' L')}`} fill="none" stroke="rgba(255,255,255,.14)" strokeWidth=".8" />}
          </>
        )}

        {/* Rim light along the silhouette keeps a black car readable on the dark ground. */}
        <path d={s.body} fill="none" stroke={`url(#${id}e)`} strokeWidth={thumb ? 1.1 : 1} vectorEffect="non-scaling-stroke" strokeLinejoin="round" />

        {truck ? (
          <>
            <path d={s.head} stroke="#fff" strokeWidth="2.2" strokeLinecap="round" />
            <path d={s.tail} stroke="#ff4d3d" strokeWidth="2.2" strokeLinecap="round" />
            {!thumb && <rect x="25" y="123.4" width="6" height="2.4" rx="1" fill="#e9edf2" opacity=".6" />}
          </>
        ) : (
          <>
            <path d={s.head} fill="#e6ecf3" stroke="#07080a" strokeOpacity=".5" strokeWidth=".6" />
            <path d={s.tail} fill="#e5392b" stroke="#07080a" strokeOpacity=".4" strokeWidth=".6" />
          </>
        )}

        {(rack || tent) && <Roof s={s} tent={!!tent} truck={truck} thumb={thumb} />}

        <Wheel cx={s.fx} cy={s.cy} r={s.r} rim={s.rim} style={wheels} truck={truck} thumb={thumb} />
        <Wheel cx={s.rx} cy={s.cy} r={s.r} rim={s.rim} style={wheels} truck={truck} thumb={thumb} />

        {battery !== undefined && !thumb && (
          <g>
            {/* The pack, where it really is: along the floor between the axles. */}
            <rect x={bx1 - 1.5} y={by - 1.5} width={bw + 3} height={9} rx={4.5} fill="#08090a" stroke="rgba(255,255,255,.2)" strokeWidth=".8" />
            {pct > 0 && <rect className="car-fill" x={bx1} y={by} width={Math.max(7, (bw * pct) / 100)} height={6} rx={3} fill={batteryColor ?? '#C8F135'} />}
            {[0.25, 0.5, 0.75].map((f) => (
              <rect key={f} x={bx1 + bw * f - 0.5} y={by} width={1} height={6} fill="#08090a" opacity=".7" />
            ))}
            {limit !== undefined && limit > 0 && limit < 100 && <rect x={bx1 + (bw * limit) / 100 - 0.8} y={by - 3} width={1.6} height={12} rx={0.8} fill="#F3F1EA" />}
          </g>
        )}
      </g>

      {mode === 'charging' && !thumb && (
        <g fill="none" strokeLinecap="round">
          <path d={`M500,${GROUND - 2} C470,${GROUND - 2} ${s.port[0] + 34},${s.port[1] + 50} ${s.port[0]},${s.port[1]}`} stroke="#2a2e33" strokeWidth="3" />
          <path className="car-pulse" pathLength="100" d={`M500,${GROUND - 2} C470,${GROUND - 2} ${s.port[0] + 34},${s.port[1] + 50} ${s.port[0]},${s.port[1]}`} stroke={glow!} strokeWidth="2.2" strokeDasharray="14 86" />
          <circle cx={s.port[0]} cy={s.port[1]} r="3.2" fill={glow!} stroke="none" />
          <circle cx={s.port[0]} cy={s.port[1]} r="6.5" stroke={glow!} strokeOpacity=".35" strokeWidth="1.2" />
        </g>
      )}
    </svg>
  );
}
