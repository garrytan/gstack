/**
 * Pure-TypeScript ZIP archive reader with zero external `unzip` dependency.
 *
 * Supports stored (method 0) and raw-deflate (method 8) entries, data descriptors
 * (sizes and CRCs read from the Central Directory), UTF-8 and CP437 filenames, and
 * ZIP64. Operates over either an in-memory Buffer or a positioned file descriptor
 * so large artifact archives can be validated and sliced without loading the whole
 * file into memory first.
 */
import * as fs from 'node:fs';
import * as zlib from 'node:zlib';

export const ZIP_SIG_LOCAL = 0x04034b50;
export const ZIP_SIG_CENTRAL = 0x02014b50;
export const ZIP_SIG_EOCD = 0x06054b50;
export const ZIP_SIG_ZIP64_EOCD = 0x06064b50;
export const ZIP_SIG_ZIP64_LOCATOR = 0x07064b50;

const DEFAULT_MAX_ENTRY_BYTES = 64 * 1024 * 1024;
const MAX_INFLATE_OUTPUT = 0x100000000;
const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true });
const CP437_HIGH =
  'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒ' +
  'áíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐' +
  '└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀' +
  'αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0';

export interface ZipSource {
  readonly size: number;
  read(offset: number, length: number): Buffer;
}

export interface ZipCentralEntry {
  name: string;
  rawNameBytes: Buffer;
  versionMadeBy: number;
  flags: number;
  method: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  externalAttr: number;
  localHeaderOffset: number;
}

export interface ZipDirectoryOptions {
  maxEntries?: number;
  maxCdBytes?: number;
}

function assertSafeRange(offset: number, length: number, size: number): void {
  if (
    !Number.isSafeInteger(offset) ||
    !Number.isSafeInteger(length) ||
    offset < 0 ||
    length < 0 ||
    offset + length > size
  ) {
    throw new Error('corrupt zip: unexpected end of file');
  }
}

function assertValidLimit(value: number, label: string): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative finite number`);
  }
}

export function bufferZipSource(buf: Buffer): ZipSource {
  return {
    size: buf.length,
    read(offset: number, length: number): Buffer {
      assertSafeRange(offset, length, buf.length);
      return buf.subarray(offset, offset + length);
    },
  };
}

export function fdZipSource(fd: number, size = fs.fstatSync(fd).size): ZipSource {
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new RangeError('zip source size must be a non-negative safe integer');
  }
  return {
    size,
    read(offset: number, length: number): Buffer {
      assertSafeRange(offset, length, size);
      if (length === 0) return Buffer.alloc(0);
      const out = Buffer.allocUnsafe(length);
      let done = 0;
      while (done < length) {
        const n = fs.readSync(fd, out, done, length - done, offset + done);
        if (n <= 0) throw new Error('corrupt zip: unexpected end of file');
        done += n;
      }
      return out;
    },
  };
}

function readBigUInt64Safe(buf: Buffer, offset: number, label: string): number {
  const value = buf.readBigUInt64LE(offset);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`corrupt zip: ${label} exceeds safe integer range`);
  }
  return Number(value);
}

export function decodeZipFileName(rawNameBytes: Buffer, flags: number): string {
  if ((flags & 0x0800) !== 0) {
    try {
      return UTF8_FATAL.decode(rawNameBytes);
    } catch {
      throw new Error('corrupt zip: invalid UTF-8 entry name');
    }
  }
  let ascii = true;
  for (let i = 0; i < rawNameBytes.length; i++) {
    if (rawNameBytes[i]! >= 0x80) {
      ascii = false;
      break;
    }
  }
  if (ascii) return rawNameBytes.toString('ascii');
  let out = '';
  for (let i = 0; i < rawNameBytes.length; i++) {
    const b = rawNameBytes[i]!;
    out += b < 0x80 ? String.fromCharCode(b) : CP437_HIGH[b - 0x80]!;
  }
  return out;
}

export function findZipCentralDirectory(
  source: ZipSource,
  opts: ZipDirectoryOptions = {},
): { cdOffset: number; cdSize: number; totalEntries: number } {
  if (source.size < 22) throw new Error('corrupt zip: archive truncated');
  const tailLen = Math.min(source.size, 22 + 0xffff);
  const tailStart = source.size - tailLen;
  const tail = source.read(tailStart, tailLen);
  let relEocd = -1;
  for (let i = tailLen - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === ZIP_SIG_EOCD && i + 22 + tail.readUInt16LE(i + 20) === tailLen) {
      relEocd = i;
      break;
    }
  }
  if (relEocd < 0) throw new Error('corrupt zip: missing end of central directory');
  const eocdOffset = tailStart + relEocd;

  let disk = tail.readUInt16LE(relEocd + 4);
  let cdDisk = tail.readUInt16LE(relEocd + 6);
  let diskEntries = tail.readUInt16LE(relEocd + 8);
  let totalEntries = tail.readUInt16LE(relEocd + 10);
  let cdSize = tail.readUInt32LE(relEocd + 12);
  let cdOffset = tail.readUInt32LE(relEocd + 16);
  let cdLimit = eocdOffset;

  if (
    disk === 0xffff || cdDisk === 0xffff || diskEntries === 0xffff ||
    totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff
  ) {
    const loc = eocdOffset - 20;
    if (loc < 0) throw new Error('corrupt zip: missing ZIP64 locator');
    const locBuf = source.read(loc, 20);
    if (locBuf.readUInt32LE(0) !== ZIP_SIG_ZIP64_LOCATOR) throw new Error('corrupt zip: missing ZIP64 locator');
    const zip64Disk = locBuf.readUInt32LE(4);
    const zip64Offset = readBigUInt64Safe(locBuf, 8, 'ZIP64 EOCD offset');
    const totalDisks = locBuf.readUInt32LE(16);
    if (zip64Disk !== 0 || totalDisks > 1) throw new Error('unsupported multi-disk zip');
    if (zip64Offset > loc - 56) throw new Error('corrupt zip: invalid ZIP64 EOCD');
    const z64 = source.read(zip64Offset, 56);
    if (z64.readUInt32LE(0) !== ZIP_SIG_ZIP64_EOCD) throw new Error('corrupt zip: invalid ZIP64 EOCD');
    disk = z64.readUInt32LE(16);
    cdDisk = z64.readUInt32LE(20);
    diskEntries = readBigUInt64Safe(z64, 24, 'ZIP64 entry count');
    totalEntries = readBigUInt64Safe(z64, 32, 'ZIP64 total entries');
    cdSize = readBigUInt64Safe(z64, 40, 'ZIP64 central directory size');
    cdOffset = readBigUInt64Safe(z64, 48, 'ZIP64 central directory offset');
    cdLimit = zip64Offset;
  }

  if (disk !== 0 || cdDisk !== 0 || diskEntries !== totalEntries) throw new Error('unsupported multi-disk zip');
  if (opts.maxEntries !== undefined) {
    assertValidLimit(opts.maxEntries, 'maxEntries');
    if (totalEntries > opts.maxEntries) {
      throw new Error(`zip exceeds maximum entry count (${totalEntries} > ${opts.maxEntries})`);
    }
  }
  if (opts.maxCdBytes !== undefined) {
    assertValidLimit(opts.maxCdBytes, 'maxCdBytes');
    if (cdSize > opts.maxCdBytes) {
      throw new Error(`zip central directory exceeds limit (${cdSize} > ${opts.maxCdBytes} bytes)`);
    }
  }
  if (cdOffset > cdLimit || cdSize > cdLimit - cdOffset) throw new Error('corrupt zip: central directory out of bounds');
  return { cdOffset, cdSize, totalEntries };
}

export function parseZipCentralEntries(cdBuf: Buffer, totalEntries: number): ZipCentralEntry[] {
  const entries: ZipCentralEntry[] = [];
  const cdEnd = cdBuf.length;
  let pos = 0;
  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > cdEnd || cdBuf.readUInt32LE(pos) !== ZIP_SIG_CENTRAL) {
      throw new Error('corrupt zip: invalid central directory header');
    }
    const versionMadeBy = cdBuf.readUInt16LE(pos + 4);
    const flags = cdBuf.readUInt16LE(pos + 8);
    const method = cdBuf.readUInt16LE(pos + 10);
    const crc32 = cdBuf.readUInt32LE(pos + 16);
    let compressedSize = cdBuf.readUInt32LE(pos + 20);
    let uncompressedSize = cdBuf.readUInt32LE(pos + 24);
    const nameLen = cdBuf.readUInt16LE(pos + 28);
    const extraLen = cdBuf.readUInt16LE(pos + 30);
    const commentLen = cdBuf.readUInt16LE(pos + 32);
    let diskStart = cdBuf.readUInt16LE(pos + 34);
    const externalAttr = cdBuf.readUInt32LE(pos + 38);
    let localHeaderOffset = cdBuf.readUInt32LE(pos + 42);
    const nextPos = pos + 46 + nameLen + extraLen + commentLen;
    if (nextPos > cdEnd) throw new Error('corrupt zip: central directory entry truncated');

    const rawNameBytes = cdBuf.subarray(pos + 46, pos + 46 + nameLen);
    const name = decodeZipFileName(rawNameBytes, flags);
    if (uncompressedSize === 0xffffffff || compressedSize === 0xffffffff || localHeaderOffset === 0xffffffff || diskStart === 0xffff) {
      let ep = pos + 46 + nameLen;
      const extraEnd = ep + extraLen;
      let foundZip64 = false;
      while (ep + 4 <= extraEnd) {
        const tag = cdBuf.readUInt16LE(ep);
        const len = cdBuf.readUInt16LE(ep + 2);
        if (ep + 4 + len > extraEnd) throw new Error('corrupt zip: truncated extra field');
        if (tag === 0x0001) {
          let p = ep + 4;
          const fieldEnd = p + len;
          if (uncompressedSize === 0xffffffff) {
            if (p + 8 > fieldEnd) throw new Error('corrupt zip: truncated ZIP64 uncompressed size');
            uncompressedSize = readBigUInt64Safe(cdBuf, p, 'uncompressed size');
            p += 8;
          }
          if (compressedSize === 0xffffffff) {
            if (p + 8 > fieldEnd) throw new Error('corrupt zip: truncated ZIP64 compressed size');
            compressedSize = readBigUInt64Safe(cdBuf, p, 'compressed size');
            p += 8;
          }
          if (localHeaderOffset === 0xffffffff) {
            if (p + 8 > fieldEnd) throw new Error('corrupt zip: truncated ZIP64 local header offset');
            localHeaderOffset = readBigUInt64Safe(cdBuf, p, 'local header offset');
            p += 8;
          }
          if (diskStart === 0xffff) {
            if (p + 4 > fieldEnd) throw new Error('corrupt zip: truncated ZIP64 disk start');
            diskStart = cdBuf.readUInt32LE(p);
          }
          foundZip64 = true;
          break;
        }
        ep += 4 + len;
      }
      if (!foundZip64) throw new Error(`corrupt zip: missing ZIP64 extra field for ${name}`);
    }
    if (diskStart !== 0) throw new Error('unsupported multi-disk zip');
    entries.push({ name, rawNameBytes, versionMadeBy, flags, method, crc32, compressedSize, uncompressedSize, externalAttr, localHeaderOffset });
    pos = nextPos;
  }
  if (pos !== cdEnd) throw new Error('corrupt zip: central directory size mismatch');
  return entries;
}

export function readZipCentralDirectory(
  source: ZipSource,
  opts: ZipDirectoryOptions = {},
): { cdOffset: number; entries: ZipCentralEntry[] } {
  const { cdOffset, cdSize, totalEntries } = findZipCentralDirectory(source, opts);
  const cdBuf = cdSize === 0 ? Buffer.alloc(0) : source.read(cdOffset, cdSize);
  return { cdOffset, entries: parseZipCentralEntries(cdBuf, totalEntries) };
}

export function readZipLocalPayload(source: ZipSource, entry: ZipCentralEntry, cdOffset: number): Buffer {
  const loc = entry.localHeaderOffset;
  if (loc < 0 || loc > cdOffset - 30) throw new Error(`corrupt zip: invalid local header for ${entry.name}`);
  const lh = source.read(loc, 30);
  if (lh.readUInt32LE(0) !== ZIP_SIG_LOCAL) throw new Error(`corrupt zip: invalid local header for ${entry.name}`);
  if ((lh.readUInt16LE(6) & 0x0041) !== 0) throw new Error(`encrypted zip entry not supported: ${entry.name}`);
  if (lh.readUInt16LE(8) !== entry.method) throw new Error(`corrupt zip: method mismatch for ${entry.name}`);
  const localNameLen = lh.readUInt16LE(26);
  const localExtraLen = lh.readUInt16LE(28);
  const dataStart = loc + 30 + localNameLen + localExtraLen;
  if (dataStart > cdOffset || entry.compressedSize > cdOffset - dataStart) {
    throw new Error(`corrupt zip: entry data out of bounds for ${entry.name}`);
  }
  if (!source.read(loc + 30, localNameLen).equals(entry.rawNameBytes)) {
    throw new Error(`corrupt zip: local/central filename mismatch for ${entry.name}`);
  }
  return entry.compressedSize === 0 ? Buffer.alloc(0) : source.read(dataStart, entry.compressedSize);
}

export function decodeZipEntryPayload(
  compressed: Buffer,
  entry: ZipCentralEntry,
  opts: { maxOutputBytes?: number; limitErrorMessage?: string } = {},
): Buffer {
  if (entry.method !== 0 && entry.method !== 8) {
    throw new Error(`unsupported zip compression method ${entry.method} for ${entry.name}`);
  }
  const cap = opts.maxOutputBytes;
  if (cap !== undefined) assertValidLimit(cap, 'maxOutputBytes');
  const limitErr = () => new Error(opts.limitErrorMessage ?? `zip entry exceeds size limit (${cap} bytes): ${entry.name}`);
  let data: Buffer;
  if (entry.method === 0) {
    if (entry.compressedSize !== entry.uncompressedSize) {
      throw new Error(`corrupt zip: stored entry size mismatch for ${entry.name}`);
    }
    if (cap !== undefined && compressed.length > cap) throw limitErr();
    data = Buffer.from(compressed);
  } else {
    const maxOutputLength = Math.max(1, Math.min(Math.floor(cap ?? entry.uncompressedSize), MAX_INFLATE_OUTPUT));
    try {
      data = zlib.inflateRawSync(compressed, { maxOutputLength });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ERR_BUFFER_TOO_LARGE') {
        if (cap !== undefined) throw limitErr();
        throw new Error(`corrupt zip: uncompressed size mismatch for ${entry.name}`);
      }
      throw error;
    }
    if (cap !== undefined && data.length > cap) throw limitErr();
  }
  if (data.length !== entry.uncompressedSize) {
    throw new Error(`corrupt zip: uncompressed size mismatch for ${entry.name}`);
  }
  if ((zlib.crc32(data) >>> 0) !== entry.crc32) {
    throw new Error(`corrupt zip: CRC mismatch for ${entry.name}`);
  }
  return data;
}

function toBuffer(source: string | Buffer): Buffer {
  return typeof source === 'string' ? fs.readFileSync(source) : source;
}

export function listZipEntries(source: string | Buffer): string[] {
  const { entries } = readZipCentralDirectory(bufferZipSource(toBuffer(source)));
  return entries.map(e => e.name);
}

export function readZipEntry(source: string | Buffer, entryName: string, maxEntryBytes = DEFAULT_MAX_ENTRY_BYTES): Buffer {
  assertValidLimit(maxEntryBytes, 'maxEntryBytes');
  const src = bufferZipSource(toBuffer(source));
  const { cdOffset, entries } = readZipCentralDirectory(src);
  const matches = entries.filter(e => e.name === entryName);
  if (matches.length === 0) throw new Error(`zip entry not found: ${entryName}`);
  if (matches.length > 1) throw new Error(`duplicate zip entry: ${entryName}`);
  const entry = matches[0]!;
  if ((entry.flags & 0x0041) !== 0) throw new Error(`encrypted zip entry not supported: ${entryName}`);
  if (entry.method !== 0 && entry.method !== 8) {
    throw new Error(`unsupported zip compression method ${entry.method} for ${entryName}`);
  }
  if (entry.uncompressedSize > maxEntryBytes) {
    throw new Error(`zip entry exceeds size limit (${entry.uncompressedSize} > ${maxEntryBytes}): ${entryName}`);
  }
  const compressed = readZipLocalPayload(src, entry, cdOffset);
  return decodeZipEntryPayload(compressed, entry);
}
