/**
 * Minimal pure-TypeScript ZIP reader for make-pdf tests (no external `unzip` CLI).
 * Supports stored (method 0) and raw-deflate (method 8) entries, data descriptors
 * (sizes/CRCs read from the Central Directory), UTF-8 and CP437 names, and ZIP64.
 */
import * as fs from "node:fs";
import * as zlib from "node:zlib";

const ZIP_SIG_LOCAL = 0x04034b50;
const ZIP_SIG_CENTRAL = 0x02014b50;
const ZIP_SIG_EOCD = 0x06054b50;
const ZIP_SIG_ZIP64_EOCD = 0x06064b50;
const ZIP_SIG_ZIP64_LOCATOR = 0x07064b50;
const MAX_ENTRY_BYTES = 64 * 1024 * 1024;
const UTF8_FATAL = new TextDecoder("utf-8", { fatal: true });
const CP437_HIGH =
  "ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒ" +
  "áíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐" +
  "└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀" +
  "αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0";

interface ZipEntry {
  name: string;
  rawNameBytes: Buffer;
  flags: number;
  method: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

function toBuffer(source: string | Buffer): Buffer {
  return typeof source === "string" ? fs.readFileSync(source) : source;
}

function readBigUInt64Safe(buf: Buffer, offset: number, label: string): number {
  const value = buf.readBigUInt64LE(offset);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`corrupt zip: ${label} exceeds safe integer range`);
  }
  return Number(value);
}

function decodeName(rawNameBytes: Buffer, flags: number): string {
  if ((flags & 0x0800) !== 0) {
    try {
      return UTF8_FATAL.decode(rawNameBytes);
    } catch {
      throw new Error("corrupt zip: invalid UTF-8 entry name");
    }
  }
  let ascii = true;
  for (let i = 0; i < rawNameBytes.length; i++) {
    if (rawNameBytes[i]! >= 0x80) {
      ascii = false;
      break;
    }
  }
  if (ascii) return rawNameBytes.toString("ascii");
  let out = "";
  for (let i = 0; i < rawNameBytes.length; i++) {
    const b = rawNameBytes[i]!;
    out += b < 0x80 ? String.fromCharCode(b) : CP437_HIGH[b - 0x80]!;
  }
  return out;
}

function findCentralDirectory(buf: Buffer): { cdOffset: number; cdSize: number; totalEntries: number } {
  if (buf.length < 22) throw new Error("corrupt zip: archive truncated");
  const minPos = Math.max(0, buf.length - 22 - 0xffff);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === ZIP_SIG_EOCD && i + 22 + buf.readUInt16LE(i + 20) === buf.length) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error("corrupt zip: missing end of central directory");

  let disk = buf.readUInt16LE(eocdOffset + 4);
  let cdDisk = buf.readUInt16LE(eocdOffset + 6);
  let diskEntries = buf.readUInt16LE(eocdOffset + 8);
  let totalEntries = buf.readUInt16LE(eocdOffset + 10);
  let cdSize = buf.readUInt32LE(eocdOffset + 12);
  let cdOffset = buf.readUInt32LE(eocdOffset + 16);
  let cdLimit = eocdOffset;

  if (
    disk === 0xffff ||
    cdDisk === 0xffff ||
    diskEntries === 0xffff ||
    totalEntries === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff
  ) {
    const loc = eocdOffset - 20;
    if (loc < 0 || buf.readUInt32LE(loc) !== ZIP_SIG_ZIP64_LOCATOR) {
      throw new Error("corrupt zip: missing ZIP64 locator");
    }
    const zip64Disk = buf.readUInt32LE(loc + 4);
    const zip64Offset = readBigUInt64Safe(buf, loc + 8, "ZIP64 EOCD offset");
    const totalDisks = buf.readUInt32LE(loc + 16);
    if (zip64Disk !== 0 || totalDisks > 1) throw new Error("unsupported multi-disk zip");
    if (zip64Offset > loc - 56 || buf.readUInt32LE(zip64Offset) !== ZIP_SIG_ZIP64_EOCD) {
      throw new Error("corrupt zip: invalid ZIP64 EOCD");
    }
    disk = buf.readUInt32LE(zip64Offset + 16);
    cdDisk = buf.readUInt32LE(zip64Offset + 20);
    diskEntries = readBigUInt64Safe(buf, zip64Offset + 24, "ZIP64 entry count");
    totalEntries = readBigUInt64Safe(buf, zip64Offset + 32, "ZIP64 total entries");
    cdSize = readBigUInt64Safe(buf, zip64Offset + 40, "ZIP64 central directory size");
    cdOffset = readBigUInt64Safe(buf, zip64Offset + 48, "ZIP64 central directory offset");
    cdLimit = zip64Offset;
  }

  if (disk !== 0 || cdDisk !== 0 || diskEntries !== totalEntries) {
    throw new Error("unsupported multi-disk zip");
  }
  if (cdOffset > cdLimit || cdSize > cdLimit - cdOffset) {
    throw new Error("corrupt zip: central directory out of bounds");
  }
  return { cdOffset, cdSize, totalEntries };
}

function parseCentralDirectory(buf: Buffer): { cdOffset: number; entries: ZipEntry[] } {
  const { cdOffset, cdSize, totalEntries } = findCentralDirectory(buf);
  const cdEnd = cdOffset + cdSize;
  const entries: ZipEntry[] = [];
  let pos = cdOffset;

  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > cdEnd || buf.readUInt32LE(pos) !== ZIP_SIG_CENTRAL) {
      throw new Error("corrupt zip: invalid central directory header");
    }
    const flags = buf.readUInt16LE(pos + 8);
    const method = buf.readUInt16LE(pos + 10);
    const crc32 = buf.readUInt32LE(pos + 16);
    let compressedSize = buf.readUInt32LE(pos + 20);
    let uncompressedSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    let diskStart = buf.readUInt16LE(pos + 34);
    let localHeaderOffset = buf.readUInt32LE(pos + 42);
    const nextPos = pos + 46 + nameLen + extraLen + commentLen;
    if (nextPos > cdEnd) throw new Error("corrupt zip: central directory entry truncated");

    const rawNameBytes = buf.subarray(pos + 46, pos + 46 + nameLen);
    const name = decodeName(rawNameBytes, flags);

    if (
      uncompressedSize === 0xffffffff ||
      compressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff ||
      diskStart === 0xffff
    ) {
      let ep = pos + 46 + nameLen;
      const extraEnd = ep + extraLen;
      let foundZip64 = false;
      while (ep + 4 <= extraEnd) {
        const tag = buf.readUInt16LE(ep);
        const len = buf.readUInt16LE(ep + 2);
        if (ep + 4 + len > extraEnd) throw new Error("corrupt zip: truncated extra field");
        if (tag === 0x0001) {
          let p = ep + 4;
          const fieldEnd = p + len;
          if (uncompressedSize === 0xffffffff) {
            if (p + 8 > fieldEnd) throw new Error("corrupt zip: truncated ZIP64 uncompressed size");
            uncompressedSize = readBigUInt64Safe(buf, p, "uncompressed size");
            p += 8;
          }
          if (compressedSize === 0xffffffff) {
            if (p + 8 > fieldEnd) throw new Error("corrupt zip: truncated ZIP64 compressed size");
            compressedSize = readBigUInt64Safe(buf, p, "compressed size");
            p += 8;
          }
          if (localHeaderOffset === 0xffffffff) {
            if (p + 8 > fieldEnd) throw new Error("corrupt zip: truncated ZIP64 local header offset");
            localHeaderOffset = readBigUInt64Safe(buf, p, "local header offset");
            p += 8;
          }
          if (diskStart === 0xffff) {
            if (p + 4 > fieldEnd) throw new Error("corrupt zip: truncated ZIP64 disk start");
            diskStart = buf.readUInt32LE(p);
          }
          foundZip64 = true;
          break;
        }
        ep += 4 + len;
      }
      if (!foundZip64) throw new Error(`corrupt zip: missing ZIP64 extra field for ${name}`);
    }

    if (diskStart !== 0) throw new Error("unsupported multi-disk zip");
    entries.push({ name, rawNameBytes, flags, method, crc32, compressedSize, uncompressedSize, localHeaderOffset });
    pos = nextPos;
  }

  if (pos !== cdEnd) throw new Error("corrupt zip: central directory size mismatch");
  return { cdOffset, entries };
}

export function listZipEntries(source: string | Buffer): string[] {
  const { entries } = parseCentralDirectory(toBuffer(source));
  return entries.map(e => e.name);
}

export function readZipEntry(source: string | Buffer, entryName: string): Buffer {
  const buf = toBuffer(source);
  const { cdOffset, entries } = parseCentralDirectory(buf);
  const matches = entries.filter(e => e.name === entryName);
  if (matches.length === 0) throw new Error(`zip entry not found: ${entryName}`);
  if (matches.length > 1) throw new Error(`duplicate zip entry: ${entryName}`);
  const entry = matches[0]!;

  if ((entry.flags & 0x0041) !== 0) throw new Error(`encrypted zip entry not supported: ${entryName}`);
  if (entry.method !== 0 && entry.method !== 8) {
    throw new Error(`unsupported zip compression method ${entry.method} for ${entryName}`);
  }
  if (entry.uncompressedSize > MAX_ENTRY_BYTES) {
    throw new Error(`zip entry exceeds size limit (${entry.uncompressedSize} > ${MAX_ENTRY_BYTES}): ${entryName}`);
  }

  const loc = entry.localHeaderOffset;
  if (loc > cdOffset - 30 || buf.readUInt32LE(loc) !== ZIP_SIG_LOCAL) {
    throw new Error(`corrupt zip: invalid local header for ${entryName}`);
  }
  if ((buf.readUInt16LE(loc + 6) & 0x0041) !== 0) {
    throw new Error(`encrypted zip entry not supported: ${entryName}`);
  }
  if (buf.readUInt16LE(loc + 8) !== entry.method) {
    throw new Error(`corrupt zip: method mismatch for ${entryName}`);
  }
  const localNameLen = buf.readUInt16LE(loc + 26);
  const localExtraLen = buf.readUInt16LE(loc + 28);
  const dataStart = loc + 30 + localNameLen + localExtraLen;
  if (dataStart > cdOffset || entry.compressedSize > cdOffset - dataStart) {
    throw new Error(`corrupt zip: entry data out of bounds for ${entryName}`);
  }
  if (!buf.subarray(loc + 30, loc + 30 + localNameLen).equals(entry.rawNameBytes)) {
    throw new Error(`corrupt zip: local/central filename mismatch for ${entryName}`);
  }

  const compressed = buf.subarray(dataStart, dataStart + entry.compressedSize);
  let data: Buffer;
  if (entry.method === 0) {
    if (entry.compressedSize !== entry.uncompressedSize) {
      throw new Error(`corrupt zip: stored entry size mismatch for ${entryName}`);
    }
    data = Buffer.from(compressed);
  } else {
    data = zlib.inflateRawSync(compressed, { maxOutputLength: Math.max(1, entry.uncompressedSize) });
  }

  if (data.length !== entry.uncompressedSize) {
    throw new Error(`corrupt zip: uncompressed size mismatch for ${entryName}`);
  }
  if ((zlib.crc32(data) >>> 0) !== entry.crc32) {
    throw new Error(`corrupt zip: CRC mismatch for ${entryName}`);
  }
  return data;
}
