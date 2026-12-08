/**
 * first-use-image — Zero-dependency bounded image structure, payload, and
 * dimension verifier for pre-handoff visual-gate screenshots
 * (PNG, JPEG, GIF, WebP, HEIC).
 */
import * as zlib from 'node:zlib';

export const VISUAL_IMAGE_EXTS = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.heic', '.heif'] as const;
export type VisualImageFormat = 'png' | 'jpeg' | 'gif' | 'webp' | 'heic';

export const MIN_SCREENSHOT_DIMENSION = 64;
export const MAX_IMAGE_DIMENSION = 32768;
const MAX_PNG_IDAT_BYTES = 32 * 1024 * 1024;
const MAX_PNG_RAW_BYTES = 64 * 1024 * 1024;

export interface ImageInfo {
  format: VisualImageFormat;
  width: number;
  height: number;
}

const HEIC_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs', 'mif1', 'msf1']);
const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PNG_CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const validDim = (w: number, h: number) =>
  Number.isInteger(w) && Number.isInteger(h) && w >= 1 && h >= 1 && w <= MAX_IMAGE_DIMENSION && h <= MAX_IMAGE_DIMENSION;

function verifyPngPayload(idats: Buffer[], width: number, height: number, bitDepth: number, colorType: number, interlace: number): boolean {
  const channels = PNG_CHANNELS[colorType];
  if (!channels) return false;
  const rowBytes = 1 + Math.ceil((width * channels * bitDepth) / 8);
  const expectedRaw = height * rowBytes;
  const compressed = Buffer.concat(idats);
  if (expectedRaw <= MAX_PNG_RAW_BYTES) {
    try {
      const raw = zlib.inflateSync(compressed, { maxOutputLength: MAX_PNG_RAW_BYTES });
      return interlace === 0 ? raw.length === expectedRaw : raw.length >= height;
    } catch {
      return false;
    }
  }
  try {
    const raw = zlib.inflateSync(compressed, { maxOutputLength: MAX_PNG_RAW_BYTES });
    return raw.length > 0;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE';
  }
}

function parsePng(bytes: Buffer): ImageInfo | undefined {
  if (bytes.length < 33 || !PNG_SIG.every((b, i) => bytes[i] === b)) return undefined;
  let offset = 8;
  let width = 0, height = 0, bitDepth = 0, colorType = -1, interlace = 0;
  let sawIhdr = false, sawPlte = false, sawIend = false;
  let idatTotal = 0;
  const idats: Buffer[] = [];
  let chunks = 0;
  while (offset + 12 <= bytes.length && chunks < 4096) {
    chunks++;
    const len = bytes.readUInt32BE(offset);
    const type = bytes.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const crcOffset = dataStart + len;
    const nextOffset = crcOffset + 4;
    if (nextOffset > bytes.length || len > 0x7fffffff) return undefined;
    if (crc32(bytes.subarray(offset + 4, crcOffset)) !== bytes.readUInt32BE(crcOffset)) return undefined;
    if (!sawIhdr) {
      if (type !== 'IHDR' || len !== 13) return undefined;
      width = bytes.readUInt32BE(dataStart);
      height = bytes.readUInt32BE(dataStart + 4);
      bitDepth = bytes[dataStart + 8]!;
      colorType = bytes[dataStart + 9]!;
      const compression = bytes[dataStart + 10]!;
      const filter = bytes[dataStart + 11]!;
      interlace = bytes[dataStart + 12]!;
      if (![1, 2, 4, 8, 16].includes(bitDepth) || !(colorType in PNG_CHANNELS)) return undefined;
      if (compression !== 0 || filter !== 0 || (interlace !== 0 && interlace !== 1)) return undefined;
      sawIhdr = true;
    } else if (type === 'PLTE') {
      if (len > 0 && len % 3 === 0) sawPlte = true;
    } else if (type === 'IDAT') {
      if (len > 0) {
        idatTotal += len;
        if (idatTotal > MAX_PNG_IDAT_BYTES) return undefined;
        idats.push(bytes.subarray(dataStart, crcOffset));
      }
    } else if (type === 'IEND') {
      if (len !== 0) return undefined;
      sawIend = true;
      break;
    }
    offset = nextOffset;
  }
  if (!sawIhdr || !sawIend || idats.length === 0 || !validDim(width, height)) return undefined;
  if (colorType === 3 && !sawPlte) return undefined;
  if (!verifyPngPayload(idats, width, height, bitDepth, colorType, interlace)) return undefined;
  return { format: 'png', width, height };
}

function parseJpeg(bytes: Buffer): ImageInfo | undefined {
  if (bytes.length < 16 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined;
  let offset = 2;
  let width = 0, height = 0, sawSos = false, steps = 0;
  while (offset + 2 <= bytes.length && steps < 4096) {
    steps++;
    if (bytes[offset] !== 0xff) return undefined;
    while (offset < bytes.length && bytes[offset] === 0xff) offset++;
    if (offset >= bytes.length) return undefined;
    const marker = bytes[offset++]!;
    if (marker === 0xd9) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (offset + 2 > bytes.length) return undefined;
    const segLen = bytes.readUInt16BE(offset);
    if (segLen < 2 || offset + segLen > bytes.length) return undefined;
    const isSof = (marker >= 0xc0 && marker <= 0xc3)
      || (marker >= 0xc5 && marker <= 0xc7)
      || (marker >= 0xc9 && marker <= 0xcb)
      || (marker >= 0xcd && marker <= 0xcf);
    if (isSof && segLen >= 7) {
      height = bytes.readUInt16BE(offset + 3);
      width = bytes.readUInt16BE(offset + 5);
    }
    if (marker === 0xda) {
      offset += segLen;
      sawSos = true;
      break;
    }
    offset += segLen;
  }
  const hasEoi = bytes.length >= 2 && bytes.lastIndexOf(Buffer.from([0xff, 0xd9])) >= offset;
  return sawSos && hasEoi && validDim(width, height) ? { format: 'jpeg', width, height } : undefined;
}

function parseGif(bytes: Buffer): ImageInfo | undefined {
  if (bytes.length < 14) return undefined;
  const hdr = bytes.subarray(0, 6).toString('ascii');
  if (hdr !== 'GIF87a' && hdr !== 'GIF89a') return undefined;
  const width = bytes.readUInt16LE(6);
  const height = bytes.readUInt16LE(8);
  if (bytes[bytes.length - 1] !== 0x3b) return undefined;
  return validDim(width, height) ? { format: 'gif', width, height } : undefined;
}

function hasValidWebpFrameChunk(bytes: Buffer, start: number, riffEnd: number): boolean {
  let offset = start;
  let chunks = 0;
  while (offset + 8 <= riffEnd && chunks < 256) {
    chunks++;
    const tag = bytes.subarray(offset, offset + 4).toString('ascii');
    const size = bytes.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    const dataEnd = dataStart + size;
    if (dataEnd > riffEnd) return false;
    if (tag === 'VP8 ' && size >= 10 && bytes[dataStart + 3] === 0x9d && bytes[dataStart + 4] === 0x01 && bytes[dataStart + 5] === 0x2a) {
      return true;
    }
    if (tag === 'VP8L' && size >= 5 && bytes[dataStart] === 0x2f) {
      return true;
    }
    if (tag === 'ANMF' && size >= 24) {
      if (hasValidWebpFrameChunk(bytes, dataStart + 16, dataEnd)) return true;
    }
    offset = dataEnd + (size & 1);
  }
  return false;
}

function parseWebp(bytes: Buffer): ImageInfo | undefined {
  if (bytes.length < 24) return undefined;
  if (bytes.subarray(0, 4).toString('ascii') !== 'RIFF' || bytes.subarray(8, 12).toString('ascii') !== 'WEBP') return undefined;
  const riffSize = bytes.readUInt32LE(4);
  const riffEnd = riffSize + 8;
  if (riffSize < 12 || riffEnd > bytes.length) return undefined;
  const chunk = bytes.subarray(12, 16).toString('ascii');
  const chunkSize = bytes.readUInt32LE(16);
  const nextChunk = 20 + chunkSize + (chunkSize & 1);
  if (20 + chunkSize > riffEnd) return undefined;
  if (chunk === 'VP8 ' && chunkSize >= 10 && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
    const width = bytes.readUInt16LE(26) & 0x3fff;
    const height = bytes.readUInt16LE(28) & 0x3fff;
    return validDim(width, height) ? { format: 'webp', width, height } : undefined;
  }
  if (chunk === 'VP8L' && chunkSize >= 5 && bytes[20] === 0x2f) {
    const b0 = bytes[21]!, b1 = bytes[22]!, b2 = bytes[23]!, b3 = bytes[24]!;
    const width = (b0 | ((b1 & 0x3f) << 8)) + 1;
    const height = (((b1 & 0xc0) >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10)) + 1;
    return validDim(width, height) ? { format: 'webp', width, height } : undefined;
  }
  if (chunk === 'VP8X' && chunkSize >= 10) {
    const width = (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16)) + 1;
    const height = (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16)) + 1;
    if (!validDim(width, height)) return undefined;
    return hasValidWebpFrameChunk(bytes, nextChunk, riffEnd) ? { format: 'webp', width, height } : undefined;
  }
  return undefined;
}

function findIspeDimensions(bytes: Buffer, start: number, end: number, depth: number): { width: number; height: number } | undefined {
  if (depth > 5) return undefined;
  let offset = start;
  let boxes = 0;
  while (offset + 8 <= end && boxes < 256) {
    boxes++;
    const size = bytes.readUInt32BE(offset);
    const type = bytes.subarray(offset + 4, offset + 8).toString('ascii');
    const boxEnd = size === 0 ? end : offset + size;
    if ((size !== 0 && size < 8) || boxEnd > end) return undefined;
    if (type === 'ispe' && boxEnd - offset >= 20) {
      return { width: bytes.readUInt32BE(offset + 12), height: bytes.readUInt32BE(offset + 16) };
    }
    if (type === 'meta' && boxEnd - offset >= 12) {
      const hit = findIspeDimensions(bytes, offset + 12, boxEnd, depth + 1);
      if (hit) return hit;
    } else if (type === 'iprp' || type === 'ipco') {
      const hit = findIspeDimensions(bytes, offset + 8, boxEnd, depth + 1);
      if (hit) return hit;
    }
    offset = boxEnd;
  }
  return undefined;
}

function parseHeic(bytes: Buffer): ImageInfo | undefined {
  if (bytes.length < 32) return undefined;
  const ftypSize = bytes.readUInt32BE(0);
  if (ftypSize < 16 || ftypSize > bytes.length || bytes.subarray(4, 8).toString('ascii') !== 'ftyp') return undefined;
  const major = bytes.subarray(8, 12).toString('ascii');
  if (!HEIC_BRANDS.has(major)) return undefined;
  const dims = findIspeDimensions(bytes, ftypSize, bytes.length, 0);
  return dims && validDim(dims.width, dims.height) ? { format: 'heic', width: dims.width, height: dims.height } : undefined;
}

/** Validates image container structure, payload, and positive dimensions matching the declared extension. */
export function inspectImage(bytes: Buffer, ext: string): ImageInfo | undefined {
  const lower = ext.toLowerCase();
  if (lower === '.png') return parsePng(bytes);
  if (lower === '.jpg' || lower === '.jpeg') return parseJpeg(bytes);
  if (lower === '.gif') return parseGif(bytes);
  if (lower === '.webp') return parseWebp(bytes);
  if (lower === '.heic' || lower === '.heif') return parseHeic(bytes);
  return undefined;
}

export function detectImageFormat(bytes: Buffer, ext: string): VisualImageFormat | undefined {
  return inspectImage(bytes, ext)?.format;
}
