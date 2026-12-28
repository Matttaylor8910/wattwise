import { useId, type ReactNode } from 'react';
import type { Finish, WheelStyle } from '../lib/look';
import type { Model } from '../lib/types';

/**
 * Side profiles drawn for Wattwise: Cybertruck, Model S, Model 3, Model Y and a crossover for everything else.
 * All face left on a 520 x 200 stage with the ground at y = 172, so the driver's side (and its charge
 * port) is the one shown. Paint, finish, wheels, rack and tent are props; nothing here is an image.
 *
 * The S, 3 and Y are laid out from published dimensions (length, wheelbase, overhangs, height, tire size),
 * each at its own scale so it fills the stage, with the curves checked against side-on photographs.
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
  /** Dark lower trim, clipped to the body. Left out, a generic sill, intake and valance are drawn. */
  trim?: string;
  /** Flush door handles. */
  handles?: string;
  /** Bright window surround and handles instead of black ones. */
  chrome?: boolean;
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

/** A full circle as a path, for the arch flares. */
const ring = (cx: number, cy: number, r: number): string => `M${cx - r},${cy} a${r} ${r} 0 1 0 ${2 * r} 0 a${r} ${r} 0 1 0 ${-2 * r} 0 Z`;

const SPECS: Record<'cybertruck' | 'models' | 'model3' | 'modely' | 'cross', Spec> = {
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
  // Model S, 2021 on: 5021 long on a 2960 wheelbase, 1431 tall (0.0868 units per mm). A long hood, a low roof
  // that peaks over the front seats and falls in one arc to a short, high tail; slim glass tapering to a point.
  models: {
    body: `M32,156 C26.5,155 23,151.5 22.6,146.5 C22.2,139 22,130 22.4,124.5 C22.7,121 23.8,118.6 26.2,117 C44,107 76,97.4 107,89.6 C121,86.2 134,84.4 145.6,83.6 C162,75 186,62 216,52.7 C234,47.4 254,46.5 274,46.6 C302,46.8 334,53.5 373,63.6 C401,71 428,78.5 446,85.5 C450,87.2 453.5,89 456.4,89.6 L457.3,91.6 C456.2,93.6 456.2,97 457,101 C458,112 458.4,122 457.4,131 C456,140 451,148 442,153 L430,154.5 ${arch(362.4, 141.2, 34, 154.5, 157.5)} ${arch(105.4, 141.2, 34, 157.5, 157.5)} Z`,
    glass: 'M168,89.6 C180,78 196,66.5 214,61.2 C232,56 254,53.6 276,53.6 C302,53.6 330,60 350,66.2 C357,68.4 363,70 367.5,71.4 C362,75.6 352,78.4 340,79.6 C300,83.4 240,87.6 177,91.2 C172,91.4 169,90.8 168,89.6 Z',
    // B-pillar, quarter glass divider, then the windshield, glass roof and liftback glass seen edge on.
    pillars:
      'M262.5,53.8 L272.3,53.9 L267.4,85.9 L257.8,86.5 Z M321.5,58.6 l2.6,.7 l17.5,20 l-3,.3 Z M148,82.4 C162,75 186,62 216,52.7 C234,47.4 254,46.5 274,46.6 C302,46.8 334,53.5 373,63.6 C394,69.2 414,74.8 430,79.8 L427,81 C412,77 394,71.6 372.4,65.9 C334,56 302,49.2 274,49 C254,48.9 235,49.8 217,55 C188,64 165,76.4 150.5,84 Z',
    fx: 105.4,
    rx: 362.4,
    cy: 141.2,
    r: 30.8,
    rim: 0.78,
    arch: 34,
    sill: 157.5,
    batt: [152, 316, 144.5],
    port: [410, 98.4],
    rail: [236, 46, 312, 47.2],
    tentLen: 130,
    crease: 'M84,104.2 C170,100.5 290,93.5 400,94.4',
    seams: 'M165.5,92 C162.5,104 162.5,130 165,151 M260,86.5 C259,108 258.5,135 259.5,151.5 M341.5,79.5 C340,100 328,124 312,140 C308,144 305,148 304,151.5 M165,151 L304,151.5',
    handles: 'M232.8,99.4 L249.7,97 M321,94.6 L340.5,92.2',
    head: 'M33,116.6 C46,110.5 62,106.6 79,104.8 C72,110.4 56,115.6 40,118.2 C36.5,118.7 34,118 33,116.6 Z',
    tail: 'M403,96.6 C420,96 440,97 456.5,98.6 L457.1,105.6 C440,105.6 420,102.6 403,96.6 Z',
    mirror: 'M204.5,89.6 C206,85.4 203.5,81 196.5,80.2 C189.5,79.6 183.5,82.4 182,86.6 C181.4,88.6 182.4,90 184.4,90.4 Z M135,106.4 L149.5,105.4 L141.5,110.6 Z',
    trim: 'M0,153.6 H480 V200 H0 Z M18,143 C32,146 48,148.5 66,149.5 V200 H18 Z M462,139 C448,143.5 428,146 400,146.5 V200 H462 Z',
  },
  // Model 3, 2017 to 2023: 4694 long on a 2875 wheelbase, 1443 tall (0.0929 units per mm). A stub nose with no grille,
  // the windshield starting over the front wheel, a roof that peaks behind the B-pillar and a short deck with a lip.
  model3: {
    body: `M31,154.5 C26,153.5 22.6,150 22.4,145 C22.2,138 22,128 22.6,121 C23,117 24.6,113.9 28,111.7 C42,103.6 70,96.5 107,86.6 C118,83.6 127,82 134,80.5 C150,71 174,58 204,50 C226,44.2 256,38.6 288,38.4 C318,38.2 348,43 373,50.3 C393,57.5 411,66 425,71.5 C434,74.8 443,77.4 452.6,76.6 L453.2,78.8 C451.2,80.4 450.2,82 450.6,85 C452.5,92 455,104 457.2,114 C458.4,119 458.4,126 457,131 C455,139 450,146 441,151.5 L430,153 ${arch(367.1, 141, 34.3, 153, 156)} ${arch(100.1, 141, 34.3, 156, 156)} Z`,
    glass: 'M159,87.6 C170,76 186,63 204,57 C222,51.2 246,47.6 270,47.4 C298,47.2 326,51 348,57.5 C362,61.5 374,65 384,67.2 C381,71.5 370,75.5 354,77 C320,79.5 250,84.5 168,89.2 C163,89.4 160,88.8 159,87.6 Z',
    pillars:
      'M268,47 L276.6,47.2 L272.2,83.4 L257.4,84.6 Z M343.6,55.8 L346.4,56.7 L344,77.6 L341.2,77.9 Z M134,80.5 C150,71 174,58 204,50 C226,44.2 256,38.6 288,38.4 C318,38.2 348,43 373,50.3 C393,57.5 411,66 425,71.5 L422,72.6 C409,67.6 392,59.6 372,53 C348,45.6 318,40.9 288,41 C257,41.2 227,46.6 205.5,52.4 C176,60.5 152,73 137,81.6 Z',
    fx: 100.1,
    rx: 367.1,
    cy: 141,
    r: 31,
    rim: 0.72,
    arch: 34.3,
    sill: 156,
    batt: [146, 321, 142.5],
    port: [418, 86],
    rail: [236, 39.4, 314, 37.4],
    tentLen: 130,
    crease: 'M84,97.5 C170,100 300,95 404,84.5',
    seams: 'M150.5,90 C149.5,106 151,128 155,148.5 M260.5,84.5 C259,105 258,130 257.5,148 M155,148.5 L300,147.6 C322,145 340,124 352,100 C356,92 358.5,84 355,77.5',
    handles: 'M232,97.6 L251,95.6 M325,92.6 L344,90.6',
    chrome: true,
    head: 'M33,113.2 C45,107 62,101 80,97.2 C74,103.5 58,110.5 40,114.6 C37,115.3 34,114.6 33,113.2 Z',
    tail: 'M406,83.4 C420,82.2 436,82.4 450.3,84 L453.3,99 C440,97.5 424,92 406,83.4 Z',
    mirror: 'M190.5,87.4 C192,83 189.5,78.4 182.5,77.4 C175.5,76.6 169.5,79.6 168,84 C167.4,86 168.4,87.6 170.4,88 Z M131,105.4 L146.5,104.2 L138.2,109.2 Z',
    trim: 'M0,152.6 H480 V200 H0 Z M18,141 C30,143.5 44,146 62,147.5 V200 H18 Z M462,143 C448,146.5 430,148 404,148.5 V200 H462 Z',
  },
  // Model Y, 2020 to 2024: 4751 long on a 2890 wheelbase, 1624 tall (0.0905 units per mm, a touch smaller so a tent
  // still fits the stage). The 3's face and arch on a much deeper body: high beltline, black flares and rocker,
  // more air over the tires, and a hatch that ends in a lip above a tall tail.
  modely: {
    body: `M34,153 C29,152 26,148.5 25.6,144 C25.2,134 25,118 25.4,109.5 C25.6,106 26.6,103.6 29,101.6 C44,90.5 74,79 107,70.4 C117,67.8 126,66.4 133.5,65.4 C150,56 170,43.5 194,35.4 C214,28.6 238,25 262,24.9 C290,24.8 318,29 344,35.4 C372,42.5 402,52.5 428,57 C436,58.3 443,59.4 449.4,60 C450.4,60.2 450.4,61.5 449.4,61.8 C446,62.8 444.5,64.2 444.6,66.5 C446,76 450,90 452.6,100 C454.6,108 455.2,118 454.8,128 C454.4,138 450,146 442,150.5 L432,152 ${arch(365.7, 140.2, 38.5, 152, 154.5)} ${arch(104.1, 140.2, 38.5, 154.5, 153)} Z`,
    glass: 'M156.5,70.6 C166,61 180,50 196,44.4 C214,38 236,33.6 262,33.4 C292,33.2 322,38 348,44.4 C360,47.4 371,50.2 380,52.4 C376,57.5 364,62.5 348,65 C320,67.6 240,70.8 166,72.8 C161,73 157.5,72.2 156.5,70.6 Z',
    pillars:
      'M266.5,33.4 L276,33.6 L268.5,69 L259.5,69.4 Z M339.6,41 l2.8,.7 l.2,23.6 l-2.8,.3 Z M136,64 C150,56 170,43.5 194,35.4 C214,28.6 238,25 262,24.9 C290,24.8 318,29 344,35.4 C366,41 390,48.6 410,53.4 L407.5,54.9 C389,50.6 366,43.4 343.4,37.7 C318,31.4 290,27.2 262,27.3 C238,27.4 215,30.9 195,37.6 C171,45.8 152,57.2 138.5,65.4 Z',
    fx: 104.1,
    rx: 365.7,
    cy: 140.2,
    r: 31.8,
    rim: 0.72,
    arch: 38.5,
    sill: 154.5,
    batt: [152, 318, 135.5],
    port: [412, 73.6],
    rail: [230, 24.6, 318, 27.2],
    tentLen: 134,
    crease: 'M78,87 C150,86 300,80 400,71.5',
    seams: 'M153,73 C149.5,88 150,120 155.5,146.5 M263.5,70 C262,95 258.5,125 256,147 M348,65.5 C353,68 356,70 355.6,74 C355,86 352,96 344,104 C334,114 327,126 325,146',
    handles: 'M234,84.4 L253.3,82.4 M324.8,79.5 L344,77.5',
    head: 'M35.5,99.6 C45,93.5 58,88.6 74,85.4 C69,91.4 56,97.2 42,101 C39,101.7 36.5,101 35.5,99.6 Z',
    tail: 'M402,70.6 C416,69.8 432,71 446,73.4 L448.7,86 C436,85 420,79.6 402,70.6 Z',
    mirror: 'M185.5,73.6 C187,69 184.5,64 178,63.2 C172.5,62.6 168.8,65.6 168.6,70 C168.6,72.4 170,73.8 172,74 Z M132.5,92.6 L146,91.6 L138.5,97 Z',
    trim: `M0,147.5 H480 V200 H0 Z M18,134 C34,137.5 50,141 68,147.5 H18 Z M462,127 C448,131 434,137 410,147.5 H462 Z ${ring(104.1, 140.2, 43)} ${ring(365.7, 140.2, 43)}`,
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

const specOf = (model: Model | undefined): Spec => (model === 'cybertruck' || model === 'models' || model === 'model3' || model === 'modely' ? SPECS[model] : SPECS.cross);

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
        {/* Lamps: bright at the corner of the car, fading along the fender. */}
        <linearGradient id={`${id}h`}>
          <stop offset="0" stopColor="#f4f8fc" />
          <stop offset=".45" stopColor="#c3ccd6" />
          <stop offset="1" stopColor="#4d545d" />
        </linearGradient>
        <linearGradient id={`${id}t`}>
          <stop offset="0" stopColor="#4a100d" />
          <stop offset=".6" stopColor="#c42f23" />
          <stop offset="1" stopColor="#ff4d3d" />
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
              <path d={s.trim ?? `M0,${s.sill - 4.5} H480 V200 H0 Z M18,${s.sill - 14} C36,${s.sill - 12} 52,${s.sill - 11} 70,${s.sill - 10.5} V200 H18 Z M462,${s.sill - 24} C446,${s.sill - 18} 428,${s.sill - 16} 400,${s.sill - 15} V200 H462 Z`} fill="#0b0c0e" opacity=".82" />
            </>
          )}
        </g>

        {!thumb && <path d={s.seams} fill="none" stroke="#000" strokeOpacity={truck ? 0.34 : 0.28} strokeWidth=".9" strokeLinecap="round" />}
        {!thumb && s.handles && <path d={s.handles} fill="none" stroke={s.chrome ? '#d3d8de' : '#0a0b0d'} strokeOpacity={s.chrome ? 0.9 : 0.6} strokeWidth="1.5" strokeLinecap="round" />}

        <path d={s.glass} fill={`url(#${id}g)`} stroke="#07080a" strokeWidth={truck ? 2 : 1.6} strokeLinejoin="round" />
        {!thumb && <path d={s.glass} fill="none" stroke={s.chrome ? 'rgba(214,219,225,.8)' : 'rgba(255,255,255,.16)'} strokeWidth=".7" transform={s.chrome ? undefined : 'translate(0,.9)'} />}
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
            <path d={s.head} fill={`url(#${id}h)`} stroke="#07080a" strokeOpacity=".5" strokeWidth=".6" />
            <path d={s.tail} fill={`url(#${id}t)`} stroke="#07080a" strokeOpacity=".4" strokeWidth=".6" />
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
