/**
 * Zero-dependency PNG icon generator for PWA icons (180, 192, 512, maskable 192/512).
 * Renders the slanted v of the wordmark, 4x supersampled, white on trail red. Same drawing as icon.svg.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = (CRC_TABLE[(c ^ (buf[i] as number)) & 0xff] as number) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const combined = Buffer.concat([typeBuf, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(combined), 0);
  return Buffer.concat([len, combined, crc]);
}

function encodePng(width: number, height: number, rgba: Uint8Array): Buffer {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const rowOff = y * (stride + 1);
    raw[rowOff] = 0; // filter: None
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), rowOff + 1);
  }

  const compressed = deflateSync(raw, { level: 9 });
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', compressed), pngChunk('IEND', Buffer.alloc(0))]);
}

type Rgba = readonly [number, number, number, number];
const CLEAR: Rgba = [0, 0, 0, 0];
const TRAIL: Rgba = [240, 67, 31, 255]; // #f0431f
const WHITE: Rgba = [255, 255, 255, 255];

/** Outline of the v in its own units, from the path in icon.svg. */
const MARK: readonly (readonly [number, number])[] = [
  [30.4, 100],
  [9.2, 0],
  [44.5, 0],
  [53.3, 58.3],
  [55, 72.4],
  [56.5, 72.4],
  [63.5, 58.4],
  [96.6, 0],
  [134.2, 0],
  [72, 100],
];
const MARK_CENTER = [71.7, 50] as const;
const MARK_WIDTH = 125;

function inRoundedSquare(x: number, y: number, r: number): boolean {
  const dx = Math.max(r - x, x - (1 - r), 0);
  const dy = Math.max(r - y, y - (1 - r), 0);
  return dx * dx + dy * dy <= r * r;
}

function inMark(x: number, y: number): boolean {
  let inside = false;
  let prev = MARK[MARK.length - 1] as readonly [number, number];
  for (const cur of MARK) {
    if (cur[1] > y !== prev[1] > y && x < ((prev[0] - cur[0]) * (y - cur[1])) / (prev[1] - cur[1]) + cur[0]) {
      inside = !inside;
    }
    prev = cur;
  }
  return inside;
}

/** Sample normalized coordinate (u, v) in [-1, 1] x [-1, 1]. */
function sample(u: number, v: number, maskable: boolean): Rgba {
  // Maskable icons fill the whole square and keep the mark inside the central safe zone.
  const width = maskable ? 0.5 : 0.56;
  const units = MARK_WIDTH / width / 2;
  if (inMark(MARK_CENTER[0] + u * units, MARK_CENTER[1] + v * units)) return WHITE;
  if (maskable || inRoundedSquare((u + 1) / 2, (v + 1) / 2, 114 / 512)) return TRAIL;
  return CLEAR;
}

function renderIcon(size: number, maskable: boolean): Buffer {
  const rgba = new Uint8Array(size * size * 4);
  const ss = 4; // 4x4 supersampling
  const invSs2 = 1 / (ss * ss);

  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const u = ((px + (sx + 0.5) / ss) / size) * 2 - 1;
          const v = ((py + (sy + 0.5) / ss) / size) * 2 - 1;
          const c = sample(u, v, maskable);
          const alpha = c[3] / 255;
          r += c[0] * alpha;
          g += c[1] * alpha;
          b += c[2] * alpha;
          a += c[3];
        }
      }
      const idx = (py * size + px) * 4;
      const cover = a / 255 || 1;
      rgba[idx] = Math.round(r / cover);
      rgba[idx + 1] = Math.round(g / cover);
      rgba[idx + 2] = Math.round(b / cover);
      rgba[idx + 3] = Math.round(a * invSs2);
    }
  }
  return encodePng(size, size, rgba);
}

const outDir = join(process.cwd(), 'src', 'web', 'public', 'icons');
mkdirSync(outDir, { recursive: true });

const targets = [
  { file: 'apple-touch-icon.png', size: 180, maskable: true },
  { file: 'icon-192.png', size: 192, maskable: false },
  { file: 'icon-512.png', size: 512, maskable: false },
  { file: 'icon-maskable-192.png', size: 192, maskable: true },
  { file: 'icon-maskable-512.png', size: 512, maskable: true },
] as const;

for (const t of targets) {
  const buf = renderIcon(t.size, t.maskable);
  writeFileSync(join(outDir, t.file), buf);
  process.stdout.write(`generated ${t.file} (${t.size}x${t.size}, ${buf.length} bytes)\n`);
}
