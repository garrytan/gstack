import { PortError, type TreeEntry } from './types';

export interface GitBufRunResult {
  ok: boolean;
  status: number | null;
  stderr: string;
  stdoutBuf?: Buffer;
}

export type RunGitBufFn = (
  cwd: string,
  args: readonly string[],
  opts?: { timeout?: number; input?: string; maxBuffer?: number },
) => GitBufRunResult;

export const DEFAULT_CAT_FILE_CHUNK_COUNT = 128;
export const DEFAULT_CAT_FILE_CHUNK_BYTES = 16 * 1024 * 1024;
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

function validUtf8SeqLen(buf: Buffer, i: number): number {
  const b0 = buf[i]!;
  if (b0 < 0x80) return 1;
  if (b0 >= 0xc2 && b0 <= 0xdf) {
    if (i + 1 < buf.length && (buf[i + 1]! & 0xc0) === 0x80) return 2;
    return 0;
  }
  if (b0 >= 0xe0 && b0 <= 0xef) {
    if (i + 2 >= buf.length) return 0;
    const b1 = buf[i + 1]!;
    const b2 = buf[i + 2]!;
    if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) return 0;
    if (b0 === 0xe0 && b1 < 0xa0) return 0;
    if (b0 === 0xed && b1 >= 0xa0) return 0;
    return 3;
  }
  if (b0 >= 0xf0 && b0 <= 0xf4) {
    if (i + 3 >= buf.length) return 0;
    const b1 = buf[i + 1]!;
    const b2 = buf[i + 2]!;
    const b3 = buf[i + 3]!;
    if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) return 0;
    if (b0 === 0xf0 && b1 < 0x90) return 0;
    if (b0 === 0xf4 && b1 > 0x8f) return 0;
    return 4;
  }
  return 0;
}

export function decodeGitPathBytes(buf: Buffer): string {
  if (!buf.includes(0)) {
    const utf8 = buf.toString('utf8');
    if (Buffer.from(utf8, 'utf8').equals(buf)) return utf8;
  }
  let out = '';
  for (let i = 0; i < buf.length; ) {
    const seqLen = validUtf8SeqLen(buf, i);
    if (seqLen === 1) {
      const b = buf[i]!;
      out += b === 0 ? '\x0000' : String.fromCharCode(b);
      i += 1;
    } else if (seqLen > 1) {
      out += buf.subarray(i, i + seqLen).toString('utf8');
      i += seqLen;
    } else {
      out += '\x00' + buf[i]!.toString(16).padStart(2, '0');
      i += 1;
    }
  }
  return out;
}

export function encodeGitPathBytes(decoded: string): Buffer {
  if (!decoded.includes('\0')) return Buffer.from(decoded, 'utf8');
  const chunks: Buffer[] = [];
  let start = 0;
  for (let i = 0; i < decoded.length; ) {
    if (decoded.charCodeAt(i) === 0 && i + 2 < decoded.length) {
      const hex = decoded.slice(i + 1, i + 3);
      if (/^[0-9a-f]{2}$/.test(hex)) {
        if (i > start) chunks.push(Buffer.from(decoded.slice(start, i), 'utf8'));
        chunks.push(Buffer.from([Number.parseInt(hex, 16)]));
        i += 3;
        start = i;
        continue;
      }
    }
    i += 1;
  }
  if (start < decoded.length) chunks.push(Buffer.from(decoded.slice(start), 'utf8'));
  return Buffer.concat(chunks);
}

export function encodeGitPathspecsZ(paths: readonly string[]): Buffer {
  return Buffer.concat(paths.flatMap((p) => [encodeGitPathBytes(p), Buffer.from([0])]));
}

export function splitBufferOnNul(buf: Buffer): Buffer[] {
  const parts: Buffer[] = [];
  let start = 0;
  while (start <= buf.length) {
    const idx = buf.indexOf(0, start);
    if (idx < 0) {
      parts.push(buf.subarray(start));
      break;
    }
    parts.push(buf.subarray(start, idx));
    start = idx + 1;
  }
  return parts;
}

export function parseTreeEntriesZBuffer(buf: Buffer): Map<string, TreeEntry> {
  const out = new Map<string, TreeEntry>();
  for (const rec of splitBufferOnNul(buf)) {
    if (rec.length === 0) continue;
    const tab = rec.indexOf(9);
    if (tab < 0) continue;
    const header = rec.subarray(0, tab).toString('utf8').trim().split(/\s+/);
    const filePath = decodeGitPathBytes(rec.subarray(tab + 1));
    if (header.length >= 3 && filePath) {
      out.set(filePath, {
        mode: header[0]!,
        type: header[1]!,
        oid: header[2]!,
        path: filePath,
      });
    }
  }
  return out;
}

export interface RawDiffRecord {
  oldMode: string;
  newMode: string;
  oldOid: string;
  newOid: string;
  status: string;
  oldPath?: string;
}

export function parseRawDiffZBuffer(buf: Buffer): Map<string, RawDiffRecord> {
  const tokens = splitBufferOnNul(buf);
  const map = new Map<string, RawDiffRecord>();
  let i = 0;
  while (i < tokens.length) {
    const hdrBuf = tokens[i]!;
    if (hdrBuf.length === 0 || hdrBuf[0] !== 0x3a) {
      i++;
      continue;
    }
    const parts = hdrBuf.subarray(1).toString('utf8').split(/\s+/);
    const oldMode = parts[0] ?? '000000';
    const newMode = parts[1] ?? '000000';
    const oldOid = parts[2] ?? '';
    const newOid = parts[3] ?? '';
    const status = parts[4] ?? 'M';
    if (status.startsWith('R') || status.startsWith('C')) {
      const oldPath = tokens[i + 1] ? decodeGitPathBytes(tokens[i + 1]!) : '';
      const newPath = tokens[i + 2] ? decodeGitPathBytes(tokens[i + 2]!) : '';
      if (newPath) map.set(newPath, { oldMode, newMode, oldOid, newOid, status, oldPath });
      i += 3;
    } else {
      const filePath = tokens[i + 1] ? decodeGitPathBytes(tokens[i + 1]!) : '';
      if (filePath) map.set(filePath, { oldMode, newMode, oldOid, newOid, status });
      i += 2;
    }
  }
  return map;
}

export interface NumstatRecord {
  added: number;
  deleted: number;
  binary: boolean;
  oldPath?: string;
}

export function parseNumstatZBuffer(buf: Buffer): Map<string, NumstatRecord> {
  const tokens = splitBufferOnNul(buf);
  const map = new Map<string, NumstatRecord>();
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (tok.length === 0) {
      i++;
      continue;
    }
    const firstTab = tok.indexOf(9);
    const secondTab = firstTab >= 0 ? tok.indexOf(9, firstTab + 1) : -1;
    if (firstTab < 0 || secondTab < 0) {
      i++;
      continue;
    }
    const addStr = tok.subarray(0, firstTab).toString('utf8');
    const delStr = tok.subarray(firstTab + 1, secondTab).toString('utf8');
    const restBuf = tok.subarray(secondTab + 1);
    const binary = addStr === '-' && delStr === '-';
    const added = binary ? 0 : Number.parseInt(addStr, 10) || 0;
    const deleted = binary ? 0 : Number.parseInt(delStr, 10) || 0;
    if (restBuf.length === 0) {
      const oldPath = tokens[i + 1] ? decodeGitPathBytes(tokens[i + 1]!) : '';
      const newPath = tokens[i + 2] ? decodeGitPathBytes(tokens[i + 2]!) : '';
      if (newPath) map.set(newPath, { added, deleted, binary, oldPath });
      i += 3;
    } else {
      map.set(decodeGitPathBytes(restBuf), { added, deleted, binary });
      i += 1;
    }
  }
  return map;
}

function isZeroOid(oid: string): boolean {
  return !oid || /^0+$/.test(oid);
}

export function readBlobsBatchChunked(
  runGitBuf: RunGitBufFn,
  repoRoot: string,
  oids: readonly string[],
  opts: { maxChunkCount?: number; maxChunkBytes?: number; maxBuffer?: number } = {},
): Map<string, Buffer> {
  const unique = [...new Set(oids.filter((o) => !isZeroOid(o)))];
  const out = new Map<string, Buffer>();
  if (unique.length === 0) return out;
  const maxChunkCount = Math.max(1, opts.maxChunkCount ?? DEFAULT_CAT_FILE_CHUNK_COUNT);
  const maxChunkBytes = Math.max(1024, opts.maxChunkBytes ?? DEFAULT_CAT_FILE_CHUNK_BYTES);
  const maxBuffer = opts.maxBuffer ?? GIT_MAX_BUFFER;

  const sizeByOid = new Map<string, number>();
  const checkBatchSize = 1000;
  for (let i = 0; i < unique.length; i += checkBatchSize) {
    const slice = unique.slice(i, i + checkBatchSize);
    const chk = runGitBuf(repoRoot, ['cat-file', '--batch-check'], {
      input: slice.join('\n') + '\n',
      timeout: 30_000,
      maxBuffer,
    });
    if (!chk.ok || !chk.stdoutBuf) {
      throw new PortError('PORT_ADAPTER_FAILED', `git cat-file --batch-check failed: ${chk.stderr.trim() || 'truncated output'}`);
    }
    const lines = chk.stdoutBuf.toString('utf8').split(/\r?\n/).filter((l) => l.length > 0);
    for (const line of lines) {
      const parts = line.split(' ');
      if (parts.length < 3 || parts[1] === 'missing') {
        throw new PortError('PORT_ADAPTER_FAILED', `git cat-file --batch-check missing blob: ${line}`);
      }
      const size = Number.parseInt(parts[2]!, 10);
      if (!Number.isFinite(size) || size < 0) {
        throw new PortError('PORT_ADAPTER_FAILED', `git cat-file --batch-check invalid size: ${line}`);
      }
      sizeByOid.set(parts[0]!, size);
    }
  }

  const chunks: string[][] = [];
  let cur: string[] = [];
  let curBytes = 0;
  for (const oid of unique) {
    const sz = (sizeByOid.get(oid) ?? 0) + 128;
    if (cur.length > 0 && (cur.length >= maxChunkCount || curBytes + sz > maxChunkBytes)) {
      chunks.push(cur);
      cur = [];
      curBytes = 0;
    }
    cur.push(oid);
    curBytes += sz;
  }
  if (cur.length > 0) chunks.push(cur);

  for (const chunk of chunks) {
    const r = runGitBuf(repoRoot, ['cat-file', '--batch'], {
      input: chunk.join('\n') + '\n',
      timeout: 60_000,
      maxBuffer,
    });
    if (!r.ok || !r.stdoutBuf) {
      throw new PortError('PORT_ADAPTER_FAILED', `git cat-file --batch failed during binary fallback: ${r.stderr.trim() || 'truncated output'}`);
    }
    const buf = r.stdoutBuf;
    let offset = 0;
    let seenInChunk = 0;
    while (offset < buf.length) {
      const nl = buf.indexOf(10, offset);
      if (nl < 0) throw new PortError('PORT_ADAPTER_FAILED', 'git cat-file --batch returned truncated header');
      const hdr = buf.subarray(offset, nl).toString('utf8');
      offset = nl + 1;
      const parts = hdr.split(' ');
      if (parts.length < 3 || parts[1] === 'missing') {
        throw new PortError('PORT_ADAPTER_FAILED', `git cat-file --batch missing blob: ${hdr}`);
      }
      const oid = parts[0]!;
      const size = Number.parseInt(parts[2]!, 10);
      if (!Number.isFinite(size) || size < 0 || offset + size > buf.length) {
        throw new PortError('PORT_ADAPTER_FAILED', `git cat-file --batch truncated blob ${oid}`);
      }
      out.set(oid, buf.subarray(offset, offset + size));
      offset += size + 1;
      seenInChunk++;
    }
    if (seenInChunk !== chunk.length) {
      throw new PortError('PORT_ADAPTER_FAILED', `git cat-file --batch returned ${seenInChunk}/${chunk.length} blobs in chunk`);
    }
  }
  if (out.size !== unique.length) {
    throw new PortError('PORT_ADAPTER_FAILED', `git cat-file --batch returned ${out.size}/${unique.length} blobs`);
  }
  return out;
}

function globBodyToRegex(norm: string): string {
  let re = '';
  for (let i = 0; i < norm.length; ) {
    const ch = norm[i]!;
    if (ch === '*') {
      if (norm[i + 1] === '*') {
        re += norm[i + 2] === '/' ? '(?:[\\s\\S]*/)?' : '[\\s\\S]*';
        i += norm[i + 2] === '/' ? 3 : 2;
      } else {
        re += '[^/]*';
        i += 1;
      }
    } else if (ch === '?') {
      re += '[^/]';
      i += 1;
    } else if (ch === '{') {
      let depth = 1;
      let j = i + 1;
      const parts: string[] = [];
      let segStart = j;
      while (j < norm.length && depth > 0) {
        if (norm[j] === '{') depth++;
        else if (norm[j] === '}') {
          depth--;
          if (depth === 0) parts.push(norm.slice(segStart, j));
        } else if (norm[j] === ',' && depth === 1) {
          parts.push(norm.slice(segStart, j));
          segStart = j + 1;
        }
        j++;
      }
      if (depth === 0) {
        re += `(?:${parts.map(globBodyToRegex).join('|')})`;
        i = j;
      } else {
        re += '\\{';
        i += 1;
      }
    } else if (ch === '[') {
      const close = norm.indexOf(']', i + 1);
      if (close > i) {
        const inner = norm.slice(i + 1, close);
        re += inner.startsWith('!') ? `[^${inner.slice(1)}]` : `[${inner}]`;
        i = close + 1;
      } else {
        re += '\\[';
        i += 1;
      }
    } else {
      re += ch.replace(/[.+^$|()\\]/g, '\\$&');
      i += 1;
    }
  }
  return re;
}

function globToRegExp(pattern: string): RegExp {
  const norm = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
  return new RegExp(`^${globBodyToRegex(norm)}$`);
}

export function validateGlobPattern(pattern: string): string | null {
  try {
    globToRegExp(pattern);
    return null;
  } catch (err) {
    return (err as Error).message;
  }
}

const globCache = new Map<string, RegExp>();

export function globMatch(filePath: string, pattern: string): boolean {
  const normFile = filePath.replace(/\\/g, '/').replace(/^\.\//, '');
  const normPat = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
  if (normPat.endsWith('/')) {
    if (!/[*?[{]/.test(normPat)) return normFile.startsWith(normPat);
    const expanded = `${normPat}**`;
    let re = globCache.get(expanded);
    if (!re) {
      re = globToRegExp(expanded);
      globCache.set(expanded, re);
    }
    return re.test(normFile);
  }
  let re = globCache.get(normPat);
  if (!re) {
    re = globToRegExp(normPat);
    globCache.set(normPat, re);
  }
  return re.test(normFile);
}

export function matchesAnyGlob(filePath: string, globs: readonly string[] | undefined): boolean {
  if (!globs || globs.length === 0) return false;
  return globs.some((g) => globMatch(filePath, g));
}
