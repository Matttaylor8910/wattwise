// Draws the Wattwise mark (a lime gauge arc around a bolt on the dark ground) and writes the PNG icon set.
// No dependencies: a tiny supersampled rasteriser and a minimal PNG encoder.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'icons');
const GROUND = [0x0c, 0x0d, 0x0f];
const LIME = [0xc8, 0xf1, 0x35];

// The mark in a 64 x 64 box, matching public/favicon.svg.
const BOLT = [[35, 17], [22, 35], [30.5, 35], [28, 49], [42, 30], [33, 30]];
const ARC = { cx: 32, cy: 33, r: 21, w: 5, gap: 38.7 }; // gap: degrees either side of straight down left open

function inPoly(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function inArc(x, y) {
  const dx = x - ARC.cx;
  const dy = y - ARC.cy;
  const half = ARC.w / 2;
  const fromDown = Math.abs((Math.atan2(dx, dy) * 180) / Math.PI); // 0 = straight down
  if (fromDown >= ARC.gap) return Math.abs(Math.hypot(dx, dy) - ARC.r) <= half;
  // round caps at both ends
  const a = (ARC.gap * Math.PI) / 180;
  for (const s of [-1, 1]) {
    const ex = ARC.cx + s * Math.sin(a) * ARC.r;
    const ey = ARC.cy + Math.cos(a) * ARC.r;
    if (Math.hypot(x - ex, y - ey) <= half) return true;
  }
  return false;
}

function inRounded(x, y, size, radius) {
  const cx = Math.min(Math.max(x, radius), size - radius);
  const cy = Math.min(Math.max(y, radius), size - radius);
  return Math.hypot(x - cx, y - cy) <= radius;
}

/** scale: how much of the canvas the 64-box mark fills. radius: corner radius as a share of size (0 = full bleed). */
function draw(size, scale, radius) {
  const SS = 4;
  const px = Buffer.alloc(size * size * 4);
  const k = 64 / (size * scale);
  const off = (64 - size * k) / 2;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let mark = 0;
      let ground = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const fx = x + (sx + 0.5) / SS;
          const fy = y + (sy + 0.5) / SS;
          if (radius && !inRounded(fx, fy, size, radius * size)) continue;
          ground++;
          const mx = fx * k + off;
          const my = fy * k + off;
          if (inPoly(mx, my, BOLT) || inArc(mx, my)) mark++;
        }
      }
      const n = SS * SS;
      const i = (y * size + x) * 4;
      const m = ground ? mark / ground : 0;
      for (let c = 0; c < 3; c++) px[i + c] = Math.round(GROUND[c] * (1 - m) + LIME[c] * m);
      px[i + 3] = Math.round((ground / n) * 255);
    }
  }
  return px;
}

const CRC = new Int32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});
function crc(buf) {
  let c = -1;
  for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const sum = Buffer.alloc(4);
  sum.writeUInt32BE(crc(body));
  return Buffer.concat([len, body, sum]);
}
function png(size, rgba) {
  const head = Buffer.alloc(13);
  head.writeUInt32BE(size, 0);
  head.writeUInt32BE(size, 4);
  head.set([8, 6, 0, 0, 0], 8);
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', head),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

mkdirSync(OUT, { recursive: true });
const set = [
  ['icon-192.png', 192, 1, 0.22],
  ['icon-512.png', 512, 1, 0.22],
  ['maskable-192.png', 192, 0.66, 0],
  ['maskable-512.png', 512, 0.66, 0],
  ['apple-touch-icon.png', 180, 0.82, 0],
  ['badge-96.png', 96, 1, 0],
];
for (const [name, size, scale, radius] of set) {
  let rgba = draw(size, scale, radius);
  if (name.startsWith('badge')) {
    // Android notification badges are alpha masks: keep only the mark, in white.
    for (let i = 0; i < rgba.length; i += 4) {
      const lime = rgba[i + 1] > 60 ? (rgba[i + 1] - GROUND[1]) / (LIME[1] - GROUND[1]) : 0;
      rgba[i] = rgba[i + 1] = rgba[i + 2] = 255;
      rgba[i + 3] = Math.round(Math.min(1, Math.max(0, lime)) * 255);
    }
  }
  writeFileSync(join(OUT, name), png(size, rgba));
  console.log(name);
}
