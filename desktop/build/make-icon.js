// Renders build/icon.png (1024×1024) with no dependencies: a macOS-style
// rounded tile, violet→red gradient, white play mark and a soft glow.
// electron-builder turns it into .icns / .ico.  Run: npm run icon
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const S = 1024;
const SS = 3; // supersampling per axis
const tile = { x: 100, y: 100, w: 824, h: 824, r: 185 };

function inRoundRect(x, y, { x: rx, y: ry, w, h, r }) {
  if (x < rx || y < ry || x > rx + w || y > ry + h) return false;
  const cx = Math.min(Math.max(x, rx + r), rx + w - r);
  const cy = Math.min(Math.max(y, ry + r), ry + h - r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}

// Play triangle with rounded feel (slightly inset points)
const tri = [
  [410, 330],
  [410, 694],
  [720, 512],
];
function inTriangle(x, y) {
  const [a, b, c] = tri;
  const d = (p, q, r) => (p[0] - r[0]) * (q[1] - r[1]) - (q[0] - r[0]) * (p[1] - r[1]);
  const pt = [x, y];
  const d1 = d(pt, a, b);
  const d2 = d(pt, b, c);
  const d3 = d(pt, c, a);
  const neg = d1 < 0 || d2 < 0 || d3 < 0;
  const pos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(neg && pos);
}

const lerp = (a, b, t) => a + (b - a) * t;
const c1 = [139, 109, 255]; // #8b6dff
const c2 = [76, 29, 149]; // deep violet
const c3 = [229, 9, 20]; // #e50914

function bg(x, y) {
  const t = Math.min(1, Math.max(0, (x + y - 2 * tile.x) / (2 * tile.w)));
  const col = t < 0.55 ? c1.map((v, i) => lerp(v, c2[i], t / 0.55)) : c2.map((v, i) => lerp(v, c3[i], (t - 0.55) / 0.45));
  // top highlight
  const hl = Math.max(0, 1 - (y - tile.y) / 420) * 0.18;
  return col.map((v) => v + (255 - v) * hl);
}

const raw = Buffer.alloc((S * 4 + 1) * S);
for (let y = 0; y < S; y++) {
  raw[y * (S * 4 + 1)] = 0;
  for (let x = 0; x < S; x++) {
    let r = 0, g = 0, b = 0, a = 0;
    for (let sy = 0; sy < SS; sy++) {
      for (let sx = 0; sx < SS; sx++) {
        const px = x + (sx + 0.5) / SS;
        const py = y + (sy + 0.5) / SS;
        if (!inRoundRect(px, py, tile)) {
          // soft drop shadow under the tile
          const sh = inRoundRect(px, py - 18, { ...tile, x: tile.x + 10, w: tile.w - 20 }) ? 0.22 : 0;
          a += sh;
          continue;
        }
        let col = bg(px, py);
        if (inTriangle(px, py)) col = [255, 255, 255];
        else {
          // glow around the play mark
          const dx = px - 540, dy = py - 512;
          const glow = Math.max(0, 1 - Math.sqrt(dx * dx + dy * dy) / 380) * 0.25;
          col = col.map((v) => v + (255 - v) * glow);
        }
        r += col[0];
        g += col[1];
        b += col[2];
        a += 1;
      }
    }
    const n = SS * SS;
    const o = y * (S * 4 + 1) + 1 + x * 4;
    const cov = a / n;
    raw[o] = cov ? Math.round(r / Math.max(1e-6, a)) || 0 : 0;
    raw[o + 1] = cov ? Math.round(g / Math.max(1e-6, a)) || 0 : 0;
    raw[o + 2] = cov ? Math.round(b / Math.max(1e-6, a)) || 0 : 0;
    raw[o + 3] = Math.round(cov * 255);
  }
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(td) >>> 0);
  return Buffer.concat([len, td, crc]);
}
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(S, 0);
ihdr.writeUInt32BE(S, 4);
ihdr[8] = 8;
ihdr[9] = 6;
const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
fs.writeFileSync(path.join(__dirname, 'icon.png'), png);
console.log('wrote build/icon.png');
