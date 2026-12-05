import { deflateSync } from 'node:zlib';

/**
 * Placeholder "photos" for demo and test data: a plain silhouette (circle for
 * a head, half-ellipse for shoulders) on a coloured background, encoded as a
 * PNG by hand. Never a real face, never personal data.
 *
 * Variant n always gives the same bytes, so generated data is repeatable.
 */

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

/** Encode an RGB image as PNG. pixel(x, y) returns [r, g, b]. */
export function encodePng(width: number, height: number, pixel: (x: number, y: number) => [number, number, number]): Buffer {
  const rowBytes = 1 + width * 3;
  const raw = Buffer.alloc(rowBytes * height);
  for (let y = 0; y < height; y++) {
    raw[y * rowBytes] = 0; // filter: none
    for (let x = 0; x < width; x++) {
      const [r, g, b] = pixel(x, y);
      const o = y * rowBytes + 1 + x * 3;
      raw[o] = r;
      raw[o + 1] = g;
      raw[o + 2] = b;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type: RGB
  return Buffer.concat([PNG_SIGNATURE, pngChunk('IHDR', ihdr), pngChunk('IDAT', deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))]);
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * Structural PNG check: signature, a complete chunk sequence with valid CRCs,
 * ending in IEND. Catches truncated and garbled files (a broken upload, a
 * corrupt scan) without decoding the pixels.
 */
export function isWellFormedPng(buf: Buffer): boolean {
  if (buf.length < 8 + 12 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) return false;
  let off = 8;
  while (off + 12 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const end = off + 12 + len;
    if (end > buf.length) return false;
    const typeAndData = buf.subarray(off + 4, off + 8 + len);
    if (crc32(typeAndData) !== buf.readUInt32BE(off + 8 + len)) return false;
    if (buf.toString('ascii', off + 4, off + 8) === 'IEND') return end === buf.length;
    off = end;
  }
  return false;
}

export function placeholderPhotoPng(variant: number, width = 120, height = 150): Buffer {
  // Background colour from the variant; silhouette always a neutral grey-blue.
  const hue = (variant * 47) % 360;
  const bg = hslToRgb(hue, 0.45, 0.82);
  const fg: [number, number, number] = [92, 104, 122];

  const headX = width / 2;
  const headY = height * 0.38;
  const headR = width * 0.2;
  const bodyX = width / 2;
  const bodyY = height * 1.02;
  const bodyRx = width * 0.42;
  const bodyRy = height * 0.4;

  return encodePng(width, height, (x, y) => {
    const inHead = (x - headX) ** 2 + (y - headY) ** 2 <= headR ** 2;
    const inBody = ((x - bodyX) / bodyRx) ** 2 + ((y - bodyY) / bodyRy) ** 2 <= 1;
    const border = x < 2 || y < 2 || x >= width - 2 || y >= height - 2;
    return border ? [60, 60, 60] : inHead || inBody ? fg : bg;
  });
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const k = (n: number) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return [Math.round(f(0) * 255), Math.round(f(8) * 255), Math.round(f(4) * 255)];
}
