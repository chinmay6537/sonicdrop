// Renders the app icon (same design as web/public/icon.svg) to PNGs, no dependencies.
import { writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc = (b: Buffer) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const chunk = (type: string, data: Buffer) => {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
  return Buffer.concat([len, td, c]);
};

function render(size: number, rounded: boolean): Buffer {
  const s = size / 512;
  const bars = [[96, 216, 80], [166, 160, 192], [236, 104, 304], [306, 160, 192], [376, 216, 80]];
  const inRound = (x: number, y: number, rx: number, ry: number, w: number, h: number, r: number) => {
    if (x < rx || x > rx + w || y < ry || y > ry + h) return false;
    const cx = Math.min(Math.max(x, rx + r), rx + w - r), cy = Math.min(Math.max(y, ry + r), ry + h - r);
    return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
  };
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      // 4× supersampling for smooth edges
      let bg = 0, fg = 0;
      for (let sy = 0; sy < 2; sy++) for (let sx = 0; sx < 2; sx++) {
        const px = (x + (sx + 0.5) / 2) / s, py = (y + (sy + 0.5) / 2) / s;
        const inBg = rounded ? inRound(px, py, 0, 0, 512, 512, 112) : true;
        if (!inBg) continue;
        bg++;
        if (bars.some(([bx, by, h]) => inRound(px, py, bx, by, 40, h, 20))) fg++;
      }
      const o = y * (size * 4 + 1) + 1 + x * 4;
      const f = fg / 4, b = (bg - fg) / 4;
      raw[o] = Math.round(255 * f + 0x2f * b) / Math.max(f + b, 1e-9) | 0;
      raw[o + 1] = Math.round(255 * f + 0x6f * b) / Math.max(f + b, 1e-9) | 0;
      raw[o + 2] = Math.round(255 * f + 0xde * b) / Math.max(f + b, 1e-9) | 0;
      raw[o + 3] = Math.round(255 * (f + b));
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

// iOS rounds the corners itself, so the touch icon is square.
writeFileSync('web/public/icon-180.png', render(180, false));
writeFileSync('web/public/icon-192.png', render(192, true));
writeFileSync('web/public/icon-512.png', render(512, true));
console.log('icons written');
