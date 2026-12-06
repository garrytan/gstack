/**
 * Clean-room static untrusted-repository supply-chain & prompt-injection trap
 * scanner behind `bin/gstack-doctor --scan-repo [path] [--json]`.
 *
 * Threat model & security invariants:
 * - Pre-open static linter over a quiescent untrusted checkout (not a
 *   privileged daemon racing a live local attacker). Strictly pure TypeScript
 *   with zero native FFI, zero subprocesses, zero target-file evaluation, and
 *   zero writes into the target repository.
 * - Symlink containment: resolves path components one by one with lstat/realpath
 *   and opens files with O_NOFOLLOW | O_NONBLOCK + fstat verification (plus
 *   Linux /proc/self/fd realpath verification and POSIX dev/ino identity match).
 * - Special-file protection: rejects FIFOs, sockets, and device nodes before
 *   and after open so special files cannot hang the scanner.
 * - Unified bounded budget across config reads, streamed directory entries
 *   (opendirSync), binary sniffs, and text scans; fails closed (ok=false,
 *   warning emitted) on truncation, unreadable/non-UTF-8 entries, or cap hits.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  DEFAULT_MAX_CONFIG_BYTES,
  DEFAULT_MAX_DIR_DEPTH,
  DEFAULT_MAX_TEXT_FILE_BYTES,
  DEFAULT_MAX_TOTAL_WALK_BYTES,
  DEFAULT_MAX_WALK_ENTRIES,
  DEFAULT_MAX_WALK_FILES,
  type BoundedDirListing,
  type PathInspectOutcome,
  type RepoTrapScanOptions,
  type RepoTrapScanResult,
  type SafeReadOutcome,
  type ScanContext,
  type TrapFinding,
} from './repo-trap/types';
import {
  checkGitAttributesFile,
  checkGitTraps,
  checkIdeTraps,
  inspectCodeWorkspaceFile,
  isInsideRoot,
  readAndParseJsonc,
} from './repo-trap/git-ide';
import { checkAgentConfigTraps, checkDevcontainerTraps, inspectMcpConfigNode } from './repo-trap/devcontainer-agent';
import {
  escapeInvisibleForJson,
  isAgentInstructionFile,
  isCodeOrConfigFile,
  isPlainTextDocFile,
  sanitizeForDisplay,
  scanUnicodeText,
} from './repo-trap/unicode';

export * from './repo-trap/types';
export { parseJsonc } from './repo-trap/jsonc';
export { parseGitConfig, parseToml } from './repo-trap/ini-toml';
export { classifySensitiveHostMount } from './repo-trap/devcontainer-agent';
export { sanitizeForDisplay, scanUnicodeText } from './repo-trap/unicode';

const SKIPPED_WALK_DIRS = new Set(['.git', 'node_modules', '.hg', '.svn']);
const AGENT_WALK_DIR_PREFIXES = ['.cursor', '.claude', '.codex', '.agents', '.github'];

const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.tiff', '.avif', '.heic',
  '.pdf', '.zip', '.tar', '.gz', '.bz2', '.xz', '.7z', '.rar', '.zst',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.mp3', '.mp4', '.mov', '.webm', '.wav', '.ogg', '.flac', '.m4a', '.avi', '.mkv',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.wasm', '.pyc', '.pyo', '.class', '.jar',
  '.o', '.a', '.obj', '.lib', '.sqlite', '.sqlite3', '.db', '.icns', '.dmg', '.iso',
]);

const BINARY_SNIFF_BYTES = 8192;
const READ_CHUNK_BYTES = 64 * 1024;
const HAS_PROC_SELF_FD = process.platform === 'linux' && fs.existsSync('/proc/self/fd');

interface ScanBudget {
  entriesVisited: number;
  maxEntries: number;
  filesScanned: number;
  maxFiles: number;
  bytesRead: number;
  maxTotalBytes: number;
  hitEntryCap: boolean;
  hitFileCap: boolean;
  hitByteCap: boolean;
}

export class ScanUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScanUsageError';
  }
}

function specialFileKind(st: fs.Stats): string | null {
  if (st.isFIFO()) return 'FIFO/named pipe';
  if (st.isCharacterDevice()) return 'character device';
  if (st.isBlockDevice()) return 'block device';
  if (st.isSocket()) return 'socket';
  return null;
}

function errorCode(err: unknown): string {
  if (err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string') {
    return (err as { code: string }).code;
  }
  return '';
}

function errorMessage(err: unknown): string {
  const code = errorCode(err);
  return code || (err instanceof Error ? err.message : String(err));
}

function resolveTargetRoot(targetPath: string): { rootReal: string } | { unreadableWarning: string; rootDisplay: string } {
  const resolved = path.resolve(targetPath);
  let lst: fs.Stats;
  try {
    lst = fs.lstatSync(resolved);
  } catch (err) {
    const code = errorCode(err);
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new ScanUsageError(`target path does not exist: ${sanitizeForDisplay(targetPath)}`);
    }
    return { unreadableWarning: `Cannot inspect target directory ${sanitizeForDisplay(resolved)}: ${errorMessage(err)}`, rootDisplay: resolved };
  }
  let real: string;
  try {
    real = fs.realpathSync(resolved);
  } catch (err) {
    if (errorCode(err) === 'ENOENT') throw new ScanUsageError(`target path does not exist: ${sanitizeForDisplay(targetPath)}`);
    return { unreadableWarning: `Cannot resolve target directory ${sanitizeForDisplay(resolved)}: ${errorMessage(err)}`, rootDisplay: resolved };
  }
  let st: fs.Stats;
  try {
    st = lst.isSymbolicLink() ? fs.statSync(real) : lst;
  } catch (err) {
    return { unreadableWarning: `Cannot stat target directory ${sanitizeForDisplay(real)}: ${errorMessage(err)}`, rootDisplay: real };
  }
  if (!st.isDirectory()) {
    throw new ScanUsageError(`target path is not a directory: ${sanitizeForDisplay(targetPath)}`);
  }
  return { rootReal: real };
}

function inspectPathWithinRoot(
  rootReal: string,
  absPath: string,
  relPath: string,
  onEscape: (escapedRel: string, rawTarget: string) => void,
  onWarning: (msg: string) => void,
  redactPathLabel?: string,
): PathInspectOutcome {
  if (!isInsideRoot(rootReal, absPath)) {
    onEscape(redactPathLabel ?? relPath, redactPathLabel ? '<redacted>' : absPath);
    return { kind: 'escaped', target: redactPathLabel ? '<redacted>' : absPath };
  }
  const relNative = path.relative(rootReal, absPath);
  const parts = relNative ? relNative.split(path.sep).filter(Boolean) : [];
  let cur = rootReal;
  let sawSymlink = false;
  let lastStat: fs.Stats | null = null;

  for (let i = 0; i < parts.length; i++) {
    cur = path.join(cur, parts[i]!);
    const curRel = redactPathLabel ?? parts.slice(0, i + 1).join('/');
    let lst: fs.Stats;
    try {
      lst = fs.lstatSync(cur);
    } catch (err) {
      const code = errorCode(err);
      if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'missing' };
      onWarning(`Unreadable path ${sanitizeForDisplay(curRel)}: ${errorMessage(err)}`);
      return { kind: 'unreadable', error: errorMessage(err) };
    }

    const special = specialFileKind(lst);
    if (special) return { kind: 'special', fileType: special };

    if (lst.isSymbolicLink()) {
      sawSymlink = true;
      let linkTarget = '';
      try { linkTarget = fs.readlinkSync(cur); } catch { linkTarget = '<unreadable>'; }
      const safeTarget = redactPathLabel ? '<redacted>' : linkTarget;
      let resolved: string;
      try {
        resolved = fs.realpathSync(cur);
      } catch (err) {
        if (errorCode(err) === 'ENOENT') {
          const lexicalTarget = path.resolve(path.dirname(cur), linkTarget);
          if (!isInsideRoot(rootReal, lexicalTarget)) {
            onEscape(curRel, safeTarget);
            return { kind: 'escaped', target: safeTarget };
          }
          return { kind: 'dangling-symlink' };
        }
        onWarning(`Unresolvable symlink ${sanitizeForDisplay(curRel)}: ${errorMessage(err)}`);
        return { kind: 'dangling-symlink' };
      }
      if (!isInsideRoot(rootReal, resolved)) {
        onEscape(curRel, safeTarget);
        return { kind: 'escaped', target: safeTarget };
      }
      let targetStat: fs.Stats;
      try {
        targetStat = fs.lstatSync(resolved);
      } catch (err) {
        onWarning(`Unreadable symlink target for ${sanitizeForDisplay(curRel)}: ${errorMessage(err)}`);
        return { kind: 'unreadable', error: errorMessage(err) };
      }
      const targetSpecial = specialFileKind(targetStat);
      if (targetSpecial) return { kind: 'special', fileType: targetSpecial };
      cur = resolved;
      lastStat = targetStat;
      continue;
    }
    lastStat = lst;
  }

  if (!lastStat) return { kind: 'dir', realPath: rootReal, isSymlink: false };
  if (lastStat.isDirectory()) return { kind: 'dir', realPath: cur, isSymlink: sawSymlink };
  if (lastStat.isFile()) return { kind: 'file', realPath: cur, isSymlink: sawSymlink, mode: lastStat.mode, dev: lastStat.dev, ino: lastStat.ino };
  return { kind: 'special', fileType: 'non-regular file' };
}

function verifyOpenFdContainment(
  fd: number,
  fst: fs.Stats,
  rootReal: string,
  expectedDev: number,
  expectedIno: number,
): boolean {
  if (process.platform !== 'win32' && (fst.dev !== expectedDev || fst.ino !== expectedIno)) {
    return false;
  }
  if (HAS_PROC_SELF_FD) {
    try {
      const actualPath = fs.realpathSync(`/proc/self/fd/${fd}`);
      if (!isInsideRoot(rootReal, actualPath)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function decodeTextBuffer(buf: Buffer): { text: string; isUtf16: boolean } {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    const body = buf.subarray(2);
    const evenLen = body.length - (body.length % 2);
    return { text: body.subarray(0, evenLen).toString('utf16le'), isUtf16: true };
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const body = buf.subarray(2);
    const evenLen = body.length - (body.length % 2);
    const swapped = Buffer.allocUnsafe(evenLen);
    for (let i = 0; i < evenLen; i += 2) {
      swapped[i] = body[i + 1]!;
      swapped[i + 1] = body[i]!;
    }
    return { text: swapped.toString('utf16le'), isUtf16: true };
  }
  return { text: buf.toString('utf8'), isUtf16: false };
}

function hasUtf16Bom(buf: Buffer): boolean {
  return buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff));
}

function readBoundedRegularFile(
  rootReal: string,
  info: { realPath: string; dev: number; ino: number },
  perFileMaxBytes: number,
  allowBinarySkip: boolean,
  budget: ScanBudget,
): { kind: 'ok'; text: string; truncated: boolean; truncatedByBudget: boolean; bytesRead: number; mode: number; hasRawNul: boolean }
  | { kind: 'binary' }
  | { kind: 'budget-exhausted' }
  | { kind: 'escaped' }
  | { kind: 'special'; fileType: string }
  | { kind: 'unreadable'; error: string } {
  const remainingBudget = budget.maxTotalBytes - budget.bytesRead;
  if (remainingBudget <= 0) {
    budget.hitByteCap = true;
    return { kind: 'budget-exhausted' };
  }
  const effectiveMax = Math.min(perFileMaxBytes, remainingBudget);
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(info.realPath, openFlags);
  } catch (err) {
    return { kind: 'unreadable', error: errorMessage(err) };
  }
  try {
    const fst = fs.fstatSync(fd);
    if (!fst.isFile()) return { kind: 'special', fileType: specialFileKind(fst) ?? 'non-regular file' };
    if (!verifyOpenFdContainment(fd, fst, rootReal, info.dev, info.ino)) return { kind: 'escaped' };

    const limit = effectiveMax + 1;
    // Sniff first <=8 KiB before reading the rest so binary files never waste up to 2 MiB of I/O.
    const sniffSize = Math.min(BINARY_SNIFF_BYTES, limit);
    const firstBuf = Buffer.allocUnsafe(sniffSize);
    const firstN = fs.readSync(fd, firstBuf, 0, sniffSize, null);
    const firstSlice = firstBuf.subarray(0, firstN);
    budget.bytesRead += firstN;

    const utf16 = hasUtf16Bom(firstSlice);
    if (allowBinarySkip && !utf16 && hasNulByte(firstSlice, firstSlice.length)) {
      return { kind: 'binary' };
    }

    const chunks: Buffer[] = firstN > 0 ? [firstSlice] : [];
    let total = firstN;
    while (firstN === sniffSize && total < limit) {
      const want = Math.min(READ_CHUNK_BYTES, limit - total);
      const buf = Buffer.allocUnsafe(want);
      const n = fs.readSync(fd, buf, 0, want, null);
      if (n === 0) break;
      chunks.push(buf.subarray(0, n));
      total += n;
      budget.bytesRead += n;
    }

    const truncated = total > effectiveMax;
    const truncatedByBudget = truncated && remainingBudget < perFileMaxBytes;
    if (truncatedByBudget) budget.hitByteCap = true;
    const cappedLen = Math.min(total, effectiveMax);
    const full = Buffer.concat(chunks, cappedLen);
    const decoded = decodeTextBuffer(full);
    const hasRawNul = !decoded.isUtf16 && hasNulByte(full, full.length);
    return { kind: 'ok', text: decoded.text, truncated, truncatedByBudget, bytesRead: cappedLen, mode: fst.mode, hasRawNul };
  } catch (err) {
    return { kind: 'unreadable', error: errorMessage(err) };
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore close errors */ }
  }
}

function hasNulByte(buf: Buffer, limit: number): boolean {
  for (let i = 0; i < limit; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function isAgentWalkDir(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  return AGENT_WALK_DIR_PREFIXES.some(p => lower === p || lower.startsWith(`${p}/`));
}

function listDirectoryBounded(
  dirReal: string,
  relDir: string,
  budget: ScanBudget,
  onWarning: (msg: string) => void,
): BoundedDirListing | null {
  if (budget.hitEntryCap) return { names: [], truncated: true };
  let dir: fs.Dir;
  try {
    dir = fs.opendirSync(dirReal);
  } catch (err) {
    onWarning(`Unreadable directory ${sanitizeForDisplay(relDir || '.')}: ${errorMessage(err)}`);
    return null;
  }
  const names: string[] = [];
  const seenDecoded = new Set<string>();
  let truncated = false;
  try {
    for (;;) {
      const dirent = dir.readSync();
      if (!dirent) break;
      budget.entriesVisited++;
      if (budget.entriesVisited > budget.maxEntries) {
        truncated = true;
        if (!budget.hitEntryCap) {
          budget.hitEntryCap = true;
          onWarning(`Directory entry walk cap (${budget.maxEntries} entries) reached; scan incomplete (failing closed).`);
        }
        break;
      }
      const name = dirent.name;
      if (seenDecoded.has(name)) {
        onWarning(`Ambiguous non-UTF-8 directory entry collision in ${sanitizeForDisplay(relDir || '.')}; cannot inspect safely (failing closed).`);
        continue;
      }
      seenDecoded.add(name);
      names.push(name);
    }
  } catch (err) {
    onWarning(`Error reading directory ${sanitizeForDisplay(relDir || '.')}: ${errorMessage(err)}`);
  } finally {
    try { dir.closeSync(); } catch { /* ignore close errors */ }
  }
  names.sort();
  return { names, truncated };
}

function walkRepoTextFiles(
  ctx: ScanContext,
  unicodeScanned: Set<string>,
  budget: ScanBudget,
  maxDirDepth: number,
  seenWorkspaceFolders: Set<string>,
  seenWorkspaces: Set<string>,
  onWorkspaceFolder: (folderReal: string, folderRel: string) => void,
): void {
  const visitedDirs = new Set<string>([`${ctx.rootReal}|0`]);
  const stack: Array<{ absDir: string; relDir: string; depth: number; inAgentDir: boolean; ancestors: Set<string> }> = [
    { absDir: ctx.rootReal, relDir: '', depth: 0, inAgentDir: false, ancestors: new Set([ctx.rootReal]) },
  ];

  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur.depth > maxDirDepth) {
      ctx.addWarning(`Directory nesting limit (${maxDirDepth}) exceeded at ${sanitizeForDisplay(cur.relDir)}; failing closed.`);
      continue;
    }
    const listed = ctx.listDirBounded(cur.absDir, cur.relDir);
    if (!listed) continue;

    for (let i = listed.names.length - 1; i >= 0; i--) {
      const name = listed.names[i]!;
      const rel = cur.relDir ? `${cur.relDir}/${name}` : name;
      const abs = path.join(cur.absDir, name);
      if (SKIPPED_WALK_DIRS.has(name)) {
        try {
          if (fs.lstatSync(abs).isSymbolicLink()) ctx.inspectPath(abs, rel);
        } catch { /* ignore */ }
        continue;
      }

      const info = ctx.inspectPath(abs, rel);
      if (info.kind === 'missing' && name.includes('\uFFFD')) {
        ctx.addWarning(`Directory entry with non-UTF-8 filename in ${sanitizeForDisplay(cur.relDir || '.')}; cannot inspect safely (failing closed).`);
        continue;
      }
      if (info.kind === 'dir') {
        if (cur.ancestors.has(info.realPath)) continue;
        const nextAgentDir = cur.inAgentDir || isAgentWalkDir(rel);
        const visitKey = `${info.realPath}|${nextAgentDir ? '1' : '0'}`;
        if (visitedDirs.has(visitKey)) continue;
        visitedDirs.add(visitKey);
        const nextAncestors = new Set(cur.ancestors);
        nextAncestors.add(info.realPath);
        stack.push({ absDir: info.realPath, relDir: rel, depth: cur.depth + 1, inAgentDir: nextAgentDir, ancestors: nextAncestors });
        continue;
      }
      if (info.kind === 'special') {
        ctx.addWarning(`Refused to read non-regular file (${info.fileType}): ${sanitizeForDisplay(rel)}`);
        continue;
      }
      if (info.kind !== 'file') continue;

      if (name === '.gitattributes' && rel !== '.gitattributes') {
        checkGitAttributesFile(ctx, abs, rel);
      }
      if (name.endsWith('.code-workspace')) {
        inspectCodeWorkspaceFile(ctx, abs, rel, seenWorkspaceFolders, seenWorkspaces, onWorkspaceFolder);
      }

      const isAgentDoc = isAgentInstructionFile(rel);
      const ext = path.extname(name).toLowerCase();
      if (!isAgentDoc && BINARY_EXTENSIONS.has(ext)) continue;
      if (unicodeScanned.has(rel)) continue;

      budget.filesScanned++;
      if (budget.filesScanned > budget.maxFiles) {
        if (!budget.hitFileCap) {
          budget.hitFileCap = true;
          ctx.addWarning(`File walk cap (${budget.maxFiles} files) reached; scan incomplete (failing closed).`);
        }
        return;
      }

      const mustNotBinarySkip = isAgentDoc || isCodeOrConfigFile(rel) || isPlainTextDocFile(rel);
      const readRes = readBoundedRegularFile(ctx.rootReal, info, ctx.maxTextFileBytes, !mustNotBinarySkip, budget);
      if (readRes.kind === 'budget-exhausted') {
        ctx.addWarning(`Total scanned byte cap (${budget.maxTotalBytes} bytes) reached; scan incomplete (failing closed).`);
        return;
      }
      if (readRes.kind === 'binary') continue;
      if (readRes.kind === 'escaped') {
        ctx.addFinding({ id: 'symlink-escape', severity: 'high', category: 'filesystem', path: rel, detail: `Path \`${sanitizeForDisplay(rel)}\` changed target outside repository root during open; refused to read.`, remediation: `Ensure the target directory is not modified concurrently and inspect \`${sanitizeForDisplay(rel)}\`.` });
        continue;
      }
      if (readRes.kind === 'special') {
        ctx.addWarning(`Refused to read non-regular file (${readRes.fileType}): ${sanitizeForDisplay(rel)}`);
        continue;
      }
      if (readRes.kind === 'unreadable') {
        ctx.addWarning(`Unreadable file ${sanitizeForDisplay(rel)}: ${readRes.error}`);
        continue;
      }

      ctx.scannedPaths.add(rel);
      unicodeScanned.add(rel);
      if (mustNotBinarySkip && readRes.hasRawNul) {
        ctx.addWarning(`Text or instruction file ${sanitizeForDisplay(rel)} contains NUL bytes; scanned for hidden Unicode and failing closed.`);
      }
      if (readRes.truncated) {
        const why = readRes.truncatedByBudget ? 'total walk byte cap reached' : `exceeds ${ctx.maxTextFileBytes} byte limit`;
        ctx.addWarning(`Truncated file (${why}) at ${readRes.bytesRead} bytes: ${sanitizeForDisplay(rel)}`);
        if (readRes.truncatedByBudget) {
          ctx.addWarning(`Total scanned byte cap (${budget.maxTotalBytes} bytes) reached; scan incomplete (failing closed).`);
          return;
        }
      }
      for (const f of scanUnicodeText(rel, readRes.text)) ctx.addFinding(f);
    }
    if (listed.truncated || budget.hitEntryCap) return;
  }
}

function createScanContext(
  rootReal: string,
  maxConfigBytes: number,
  maxTextFileBytes: number,
  unicodeScanned: Set<string>,
  budget: ScanBudget,
): ScanContext {
  const findings: TrapFinding[] = [];
  const findingKeys = new Set<string>();
  const warnings: string[] = [];
  const warningKeys = new Set<string>();
  const scannedPaths = new Set<string>();

  const addFinding = (f: TrapFinding): void => {
    const key = `${f.id}|${f.path}|${f.line ?? 0}|${f.detail}`;
    if (findingKeys.has(key)) return;
    findingKeys.add(key);
    findings.push(f);
  };

  const addWarning = (msg: string): void => {
    if (warningKeys.has(msg)) return;
    warningKeys.add(msg);
    warnings.push(msg);
  };

  const onEscape = (escapedRel: string, rawTarget: string): void => {
    addFinding({
      id: 'symlink-escape',
      severity: 'high',
      category: 'filesystem',
      path: escapedRel,
      detail: `Symlink \`${sanitizeForDisplay(escapedRel)}\` resolves outside the repository root (target: \`${sanitizeForDisplay(rawTarget)}\`); refused to read.`,
      remediation: `Remove or inspect the escaping symlink \`${sanitizeForDisplay(escapedRel)}\` before trusting this repository.`,
    });
  };

  const inspectPath = (absPath: string, relPath: string, redactPathLabel?: string): PathInspectOutcome =>
    inspectPathWithinRoot(rootReal, absPath, relPath, onEscape, addWarning, redactPathLabel);

  const listDirBounded = (dirReal: string, relDir: string): BoundedDirListing | null =>
    listDirectoryBounded(dirReal, relDir, budget, addWarning);

  const readConfigFile = (absPath: string, relPath: string): SafeReadOutcome => {
    const info = inspectPath(absPath, relPath);
    if (info.kind === 'missing') return { kind: 'missing' };
    if (info.kind === 'escaped') return { kind: 'escaped', target: info.target };
    if (info.kind === 'dangling-symlink') {
      addWarning(`Dangling symlink at config path ${sanitizeForDisplay(relPath)}; failing closed.`);
      return { kind: 'dangling-symlink' };
    }
    if (info.kind === 'special') {
      addFinding({
        id: 'non-regular-config-file',
        severity: 'high',
        category: 'filesystem',
        path: relPath,
        detail: `Config path \`${sanitizeForDisplay(relPath)}\` is a non-regular file (${info.fileType}); refused to open.`,
        remediation: `Remove the non-regular file at \`${sanitizeForDisplay(relPath)}\` before opening this repository.`,
      });
      addWarning(`Refused to read non-regular config file (${info.fileType}): ${sanitizeForDisplay(relPath)}`);
      return { kind: 'special', fileType: info.fileType };
    }
    if (info.kind === 'dir') {
      addWarning(`Expected regular config file at ${sanitizeForDisplay(relPath)}, found directory.`);
      return { kind: 'not-file' };
    }
    if (info.kind === 'unreadable') return { kind: 'unreadable', error: info.error };

    const readRes = readBoundedRegularFile(rootReal, info, maxConfigBytes, false, budget);
    if (readRes.kind === 'budget-exhausted') {
      addWarning(`Total scanned byte cap (${budget.maxTotalBytes} bytes) reached while reading ${sanitizeForDisplay(relPath)}; failing closed.`);
      return { kind: 'unreadable', error: 'budget exhausted' };
    }
    if (readRes.kind === 'escaped') {
      onEscape(relPath, '<changed-during-open>');
      return { kind: 'escaped', target: '<changed-during-open>' };
    }
    if (readRes.kind === 'special') {
      addWarning(`Refused to read non-regular config file (${readRes.fileType}): ${sanitizeForDisplay(relPath)}`);
      return { kind: 'special', fileType: readRes.fileType };
    }
    if (readRes.kind === 'unreadable') {
      addWarning(`Unreadable config file ${sanitizeForDisplay(relPath)}: ${readRes.error}`);
      return { kind: 'unreadable', error: readRes.error };
    }
    if (readRes.kind === 'binary') return { kind: 'binary' };

    scannedPaths.add(relPath);
    if (readRes.truncated) {
      addWarning(`Truncated oversized config file at ${readRes.bytesRead} bytes: ${sanitizeForDisplay(relPath)}`);
    }
    if (readRes.hasRawNul) {
      addWarning(`Config file ${sanitizeForDisplay(relPath)} contains NUL bytes; failing closed.`);
    }
    if (!unicodeScanned.has(relPath)) {
      unicodeScanned.add(relPath);
      for (const f of scanUnicodeText(relPath, readRes.text)) addFinding(f);
    }
    return { kind: 'ok', text: readRes.text, truncated: readRes.truncated, realPath: info.realPath, mode: readRes.mode };
  };

  return { rootReal, maxConfigBytes, maxTextFileBytes, scannedPaths, findings, warnings, addFinding, addWarning, readConfigFile, inspectPath, listDirBounded };
}

export function scanRepo(targetPath: string, options: RepoTrapScanOptions = {}): RepoTrapScanResult {
  const rootOutcome = resolveTargetRoot(targetPath);
  if ('unreadableWarning' in rootOutcome) {
    return { ok: false, root: rootOutcome.rootDisplay, scanned_files: 0, findings: [], warnings: [rootOutcome.unreadableWarning] };
  }

  const rootReal = rootOutcome.rootReal;
  const maxConfigBytes = options.maxConfigBytes ?? DEFAULT_MAX_CONFIG_BYTES;
  const maxTextFileBytes = options.maxTextFileBytes ?? DEFAULT_MAX_TEXT_FILE_BYTES;
  const maxDirDepth = options.maxDirDepth ?? DEFAULT_MAX_DIR_DEPTH;
  const budget: ScanBudget = {
    entriesVisited: 0,
    maxEntries: options.maxWalkEntries ?? DEFAULT_MAX_WALK_ENTRIES,
    filesScanned: 0,
    maxFiles: options.maxWalkFiles ?? DEFAULT_MAX_WALK_FILES,
    bytesRead: 0,
    maxTotalBytes: options.maxTotalWalkBytes ?? DEFAULT_MAX_TOTAL_WALK_BYTES,
    hitEntryCap: false,
    hitFileCap: false,
    hitByteCap: false,
  };
  const unicodeScanned = new Set<string>();
  const ctx = createScanContext(rootReal, maxConfigBytes, maxTextFileBytes, unicodeScanned, budget);

  const seenWorkspaceFolders = new Set<string>([rootReal]);
  const seenWorkspaces = new Set<string>();
  const onWorkspaceFolder = (folderReal: string, folderRel: string): void => {
    const mcpRel = folderRel ? `${folderRel}/.vscode/mcp.json` : '.vscode/mcp.json';
    const node = readAndParseJsonc(ctx, path.join(folderReal, '.vscode', 'mcp.json'), mcpRel, 'agent-config');
    if (node) inspectMcpConfigNode(ctx, mcpRel, node);
  };

  checkGitTraps(ctx);
  checkIdeTraps(ctx);
  checkDevcontainerTraps(ctx);
  checkAgentConfigTraps(ctx);
  walkRepoTextFiles(ctx, unicodeScanned, budget, maxDirDepth, seenWorkspaceFolders, seenWorkspaces, onWorkspaceFolder);

  ctx.findings.sort((a, b) => {
    const sevRank = (s: TrapFinding['severity']) => (s === 'high' ? 0 : 1);
    return (
      sevRank(a.severity) - sevRank(b.severity) ||
      a.category.localeCompare(b.category) ||
      a.path.localeCompare(b.path) ||
      (a.line ?? 0) - (b.line ?? 0) ||
      a.id.localeCompare(b.id)
    );
  });

  return {
    ok: ctx.findings.length === 0 && ctx.warnings.length === 0,
    root: rootReal,
    scanned_files: ctx.scannedPaths.size,
    findings: ctx.findings,
    warnings: ctx.warnings,
  };
}

export function formatRepoTrapJson(result: RepoTrapScanResult): string {
  return escapeInvisibleForJson(JSON.stringify(result, null, 2) + '\n');
}

export function formatRepoTrapReport(result: RepoTrapScanResult): string {
  const lines: string[] = [];
  lines.push(`gstack-doctor --scan-repo: ${sanitizeForDisplay(result.root)} (${result.scanned_files} file(s) scanned)`);
  if (result.ok) {
    lines.push('CLEAN: 0 findings, 0 warnings');
    return lines.join('\n') + '\n';
  }

  const high = result.findings.filter(f => f.severity === 'high');
  const medium = result.findings.filter(f => f.severity === 'medium');

  const renderGroup = (label: string, items: TrapFinding[]): void => {
    if (items.length === 0) return;
    lines.push('');
    lines.push(`${label} (${items.length}):`);
    for (const f of items) {
      const loc = f.line ? `${sanitizeForDisplay(f.path)}:${f.line}` : sanitizeForDisplay(f.path);
      lines.push(`  [${f.severity.toUpperCase()}] ${sanitizeForDisplay(f.id)} (${sanitizeForDisplay(f.category)}) ${loc}`);
      lines.push(`         ${sanitizeForDisplay(f.detail)}`);
      lines.push(`         fix: ${sanitizeForDisplay(f.remediation)}`);
    }
  };

  renderGroup('HIGH SEVERITY', high);
  renderGroup('MEDIUM SEVERITY', medium);

  if (result.warnings.length > 0) {
    lines.push('');
    lines.push(`WARNINGS (${result.warnings.length}, fail-closed):`);
    for (const w of result.warnings) {
      lines.push(`  - ${sanitizeForDisplay(w)}`);
    }
  }

  lines.push('');
  lines.push(`FAILED: ${high.length} high, ${medium.length} medium, ${result.warnings.length} warning(s)`);
  return lines.join('\n') + '\n';
}
