import { crc32 } from 'node:zlib';

export const W = 12;
export const H = 8;
export const N = W * H; // 96 个物理字节/像素
export const ROW_BYTES = 12;

// 线性板（panel.mjs）：左板读者坐标即物理顺序；右板新接线仅列反排（行号不变）
export function linearReaderIndex(side, r, c) {
  const col = side === 'right' ? W - 1 - c : c;
  return r * W + col;
}

// 公共电极波板（wave-board.mjs）：R-301 物理相对读者上下+左右全翻转；L-301 直通
export function waveReaderIndex(unit, r, c) {
  if (unit === 'R-301') return (H - 1 - r) * W + (W - 1 - c);
  return r * W + c;
}

export function blank(fill = 0) {
  return Array(N).fill(fill);
}

// 程序化合成一张标牌灰度图：不依赖 fixtures 里的预置展签，任意班次可重复生成
export function synthImage(seed, salt = 0) {
  const img = blank();
  let x = (seed * 2654435761 + salt * 40503) >>> 0;
  const next = () => { x = (Math.imul(x, 1664525) + 1013904223) >>> 0; return x; };
  for (let i = 0; i < N; i++) img[i] = 16 + (next() % 224);
  return img;
}

export function leftStageBytes(row, readerImage) {
  return Buffer.from(readerImage.slice(row * W, row * W + W));
}

export function toHex(buf) {
  return Buffer.from(buf).toString('hex');
}

// 每点保守误差 |a-b|，半开区间 maxErr 内视为一致
export function perPixelError(a, b) {
  return a.map((v, i) => Math.abs(v - b[i]));
}

export function maxAbsError(a, b) {
  return Math.max(...perPixelError(a, b));
}

// 身份相关系数：两张真实影像的归一化相关；阈值 0.95 才允许指认为同一图
export function correlation(a, b) {
  const mean = (v) => v.reduce((s, x) => s + x, 0) / v.length;
  const ma = mean(a), mb = mean(b);
  let num = 0, da = 0, db = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] - ma, y = b[i] - mb;
    num += x * y; da += x * x; db += y * y;
  }
  if (da === 0 || db === 0) return da === db ? 1 : 0;
  return num / Math.sqrt(da * db);
}

// 两位灰阶解包：每字节 4 个两位像素，高位优先；按字节顺序展开
export function decodePacked2(buf) {
  const out = [];
  for (const byte of buf) for (const j of [6, 4, 2, 0]) out.push((byte >> j) & 3);
  return out;
}

// 两位灰阶打包：每像素 2 bit，高位优先；每 3 字节一行（12 像素）
export function encodePacked2(classes) {
  if (classes.length % 12 !== 0) throw new Error('packed2 classes must cover whole rows of 12');
  const buf = Buffer.alloc((classes.length / 12) * 3);
  classes.forEach((cls, i) => {
    const byte = (i / 4) | 0;            // 每字节 4 个像素
    const j = 6 - (i % 4) * 2;
    buf[byte] |= (cls & 3) << j;
  });
  return buf;
}

// 旧光学读头回读帧（optical-read）：0x4a91 小端
export function parseOpticalFrame(buf) {
  assertLen(buf, 16);
  if (buf.readUInt16LE(0) !== 0x4a91) throw new Error('bad optical magic');
  const first = buf[4], last = buf[5];
  const expected = 16 + (last - first) * 12;
  if (buf.length < expected) throw new Error('short optical frame');
  const crc = buf.readUInt32LE(expected - 4);
  if (crc32(buf.subarray(0, expected - 4)) !== crc) throw new Error('optical crc mismatch');
  const pixels = [...buf.subarray(12, expected - 4)];
  return {
    magic: 0x4a91,
    boot: buf[2],
    side: buf[3] === 2 ? 'right' : 'left',
    first,
    last,
    residue: buf.readUInt16LE(6),
    clock: buf.readUInt32LE(8),
    pixels,
    crc,
  };
}

// 新光学读头回读帧（sticker-optic）：0xf891 大端，含实体码与贴码
export function parseStickerFrame(buf) {
  assertLen(buf, 13);
  if (buf.readUInt16BE(0) !== 0xf891) throw new Error('bad sticker magic');
  const boot = buf[2], lut = buf[3], first = buf[4], last = buf[5];
  const nameLen = buf[6], tagLen = buf[7];
  const orientation = buf.readUInt16BE(8);
  const clock = buf.readUIntBE(10, 3);
  let p = 13;
  const unit = buf.subarray(p, p + nameLen).toString('utf8'); p += nameLen;
  const sticker = buf.subarray(p, p + tagLen).toString('utf8'); p += tagLen;
  const pixels = [...buf.subarray(p, p + (last - first) * 12)];
  p += (last - first) * 12;
  const expected = p + 4;
  if (buf.length < expected) throw new Error('short sticker frame');
  const crc = buf.readUInt32BE(p);
  if (crc32(buf.subarray(0, p)) !== crc) throw new Error('sticker crc mismatch');
  return { magic: 0xf891, boot, lut, first, last, orientation, clock, unit, sticker, pixels, crc };
}

// 旧接件端 legacy 帧：0x791f 小端，3 字节/行，每字节 4 个两位灰阶
export function parseLegacyRanges(buf) {
  const frames = [];
  let i = 0;
  while (i < buf.length) {
    if (buf.readUInt16LE(i) !== 0x791f) throw new Error('bad legacy magic');
    const station = buf[i + 2], body = buf[i + 3], label = buf.readUInt16LE(i + 4);
    const first = buf[i + 6], last = buf[i + 7];
    const end = i + 12 + (last - first) * 3;
    if (crc32(buf.subarray(i, end - 4)) !== buf.readUInt32LE(end - 4)) throw new Error('legacy crc mismatch');
    const pixels = decodePacked2(buf.subarray(i + 8, end - 4));
    frames.push({ station, body, label, first, last, pixels });
    i = end;
  }
  return frames;
}

function assertLen(buf, n) {
  if (buf.length < n) throw new Error('frame too short');
}
