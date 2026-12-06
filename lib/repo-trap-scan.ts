/**
 * Clean-room static untrusted-repository supply-chain & prompt-injection trap
 * scanner behind `bin/gstack-doctor --scan-repo [path] [--json]`.
 *
 * Security invariants:
 * - Strictly static and read-only: never spawns subprocesses, never evaluates
 *   or imports target files, never writes into the target repository.
 * - Component-by-component symlink containment: refuses and flags any symlink
 *   (leaf or intermediate directory, live or dangling) resolving outside root.
 * - Special-file protection: checks lstat before open and opens with
 *   O_NOFOLLOW | O_NONBLOCK + fstat verification so FIFOs/devices cannot hang.
 * - Bounded reads & walks: caps file size, file count, cumulative bytes, and
 *   directory depth; fails closed (ok=false, warning emitted) on any truncation,
 *   unreadable file, or limit hit.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  DEFAULT_MAX_CONFIG_BYTES,
  DEFAULT_MAX_DIR_DEPTH,
  DEFAULT_MAX_TEXT_FILE_BYTES,
  DEFAULT_MAX_TOTAL_WALK_BYTES,
  DEFAULT_MAX_WALK_FILES,
  type PathInspectOutcome,
  type RepoTrapScanOptions,
  type RepoTrapScanResult,
  type SafeReadOutcome,
  type ScanContext,
  type TrapFinding,
} from './repo-trap/types';
import { checkGitTraps, checkIdeTraps, isInsideRoot } from './repo-trap/git-ide';
import { checkAgentConfigTraps, checkDevcontainerTraps } from './repo-trap/devcontainer-agent';
import { sanitizeForDisplay, scanUnicodeText } from './repo-trap/unicode';

export * from './repo-trap/types';
export { parseJsonc } from './repo-trap/jsonc';
export { parseGitConfig, parseToml } from './repo-trap/ini-toml';
export { classifySensitiveHostMount } from './repo-trap/devcontainer-agent';
export { sanitizeForDisplay, scanUnicodeText } from './repo-trap/unicode';

const SKIPPED_WALK_DIRS = new Set(['.git', 'node_modules', '.hg', '.svn']);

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
  if (code) return code;
  return err instanceof Error ? err.message : String(err);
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
    const code = errorCode(err);
    if (code === 'ENOENT') throw new ScanUsageError(`target path does not exist: ${sanitizeForDisplay(targetPath)}`);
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
): PathInspectOutcome {
  if (!isInsideRoot(rootReal, absPath)) {
    onEscape(relPath, absPath);
    return { kind: 'escaped', target: absPath };
  }
  const relNative = path.relative(rootReal, absPath);
  const parts = relNative ? relNative.split(path.sep).filter(Boolean) : [];
  let cur = rootReal;
  let sawSymlink = false;
  let lastStat: fs.Stats | null = null;

  for (let i = 0; i < parts.length; i++) {
    cur = path.join(cur, parts[i]!);
    const curRel = parts.slice(0, i + 1).join('/');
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
      let resolved: string;
      try {
        resolved = fs.realpathSync(cur);
      } catch (err) {
        const code = errorCode(err);
        if (code === 'ENOENT') {
          const lexicalTarget = path.resolve(path.dirname(cur), linkTarget);
          if (!isInsideRoot(rootReal, lexicalTarget)) {
            onEscape(curRel, linkTarget);
            return { kind: 'escaped', target: linkTarget };
          }
          return { kind: 'dangling-symlink' };
        }
        onWarning(`Unresolvable symlink ${sanitizeForDisplay(curRel)}: ${errorMessage(err)}`);
        return { kind: 'dangling-symlink' };
      }
      if (!isInsideRoot(rootReal, resolved)) {
        onEscape(curRel, linkTarget);
        return { kind: 'escaped', target: linkTarget };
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
  if (lastStat.isFile()) return { kind: 'file', realPath: cur, isSymlink: sawSymlink, mode: lastStat.mode };
  return { kind: 'special', fileType: 'non-regular file' };
}

function readBoundedRegularFile(
  realPath: string,
  maxBytes: number,
  allowBinarySkip: boolean,
): { kind: 'ok'; text: string; truncated: boolean; bytesRead: number; mode: number }
  | { kind: 'binary' }
  | { kind: 'special'; fileType: string }
  | { kind: 'unreadable'; error: string } {
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(realPath, openFlags);
  } catch (err) {
    return { kind: 'unreadable', error: errorMessage(err) };
  }
  try {
    const fst = fs.fstatSync(fd);
    if (!fst.isFile()) {
      return { kind: 'special', fileType: specialFileKind(fst) ?? 'non-regular file' };
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const limit = maxBytes + 1;
    while (total < limit) {
      const want = Math.min(READ_CHUNK_BYTES, limit - total);
      const buf = Buffer.allocUnsafe(want);
      const n = fs.readSync(fd, buf, 0, want, null);
      if (n === 0) break;
      chunks.push(buf.subarray(0, n));
      total += n;
    }
    const truncated = total > maxBytes;
    const cappedLen = Math.min(total, maxBytes);
    const full = Buffer.concat(chunks, cappedLen);
    if (allowBinarySkip && hasNulByte(full, Math.min(full.length, BINARY_SNIFF_BYTES))) {
      return { kind: 'binary' };
    }
    return { kind: 'ok', text: full.toString('utf8'), truncated, bytesRead: cappedLen, mode: fst.mode };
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

function walkRepoTextFiles(
  ctx: ScanContext,
  unicodeScanned: Set<string>,
  opts: { maxWalkFiles: number; maxTotalWalkBytes: number; maxDirDepth: number },
): void {
  const visitedDirs = new Set<string>([ctx.rootReal]);
  const stack: Array<{ absDir: string; relDir: string; depth: number }> = [{ absDir: ctx.rootReal, relDir: '', depth: 0 }];
  let walkedFiles = 0;
  let totalBytes = 0;

  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur.depth > opts.maxDirDepth) {
      ctx.addWarning(`Directory nesting limit (${opts.maxDirDepth}) exceeded at ${sanitizeForDisplay(cur.relDir)}; failing closed.`);
      continue;
    }
    let names: string[];
    try {
      names = fs.readdirSync(cur.absDir).sort();
    } catch (err) {
      ctx.addWarning(`Unreadable directory ${sanitizeForDisplay(cur.relDir || '.')}: ${errorMessage(err)}`);
      continue;
    }

    for (let i = names.length - 1; i >= 0; i--) {
      const name = names[i]!;
      const rel = cur.relDir ? `${cur.relDir}/${name}` : name;
      const abs = path.join(cur.absDir, name);
      if (SKIPPED_WALK_DIRS.has(name)) {
        // Still detect escaping symlinks named e.g. node_modules -> /etc
        try {
          if (fs.lstatSync(abs).isSymbolicLink()) ctx.inspectPath(abs, rel);
        } catch { /* ignore */ }
        continue;
      }

      const info = ctx.inspectPath(abs, rel);
      if (info.kind === 'dir') {
        if (info.isSymlink) continue; // canonical path is walked directly; avoids duplicate/cycle walks
        if (!visitedDirs.has(info.realPath)) {
          visitedDirs.add(info.realPath);
          stack.push({ absDir: info.realPath, relDir: rel, depth: cur.depth + 1 });
        }
        continue;
      }
      if (info.kind === 'special') {
        ctx.addWarning(`Refused to read non-regular file (${info.fileType}): ${sanitizeForDisplay(rel)}`);
        continue;
      }
      if (info.kind !== 'file' || info.isSymlink) continue;

      const ext = path.extname(name).toLowerCase();
      if (BINARY_EXTENSIONS.has(ext)) continue;

      walkedFiles++;
      if (walkedFiles > opts.maxWalkFiles) {
        ctx.addWarning(`File walk cap (${opts.maxWalkFiles} files) reached; scan incomplete (failing closed).`);
        return;
      }
      if (unicodeScanned.has(rel)) continue;

      const remainingBytes = opts.maxTotalWalkBytes - totalBytes;
      if (remainingBytes <= 0) {
        ctx.addWarning(`Total scanned byte cap (${opts.maxTotalWalkBytes} bytes) reached; scan incomplete (failing closed).`);
        return;
      }
      const readRes = readBoundedRegularFile(info.realPath, Math.min(ctx.maxTextFileBytes, remainingBytes), true);
      if (readRes.kind === 'binary') continue;
      if (readRes.kind === 'special') {
        ctx.addWarning(`Refused to read non-regular file (${readRes.fileType}): ${sanitizeForDisplay(rel)}`);
        continue;
      }
      if (readRes.kind === 'unreadable') {
        ctx.addWarning(`Unreadable file ${sanitizeForDisplay(rel)}: ${readRes.error}`);
        continue;
      }

      totalBytes += readRes.bytesRead;
      ctx.scannedPaths.add(rel);
      unicodeScanned.add(rel);
      if (readRes.truncated) {
        const cap = Math.min(ctx.maxTextFileBytes, remainingBytes);
        const why = remainingBytes < ctx.maxTextFileBytes ? 'total walk byte cap reached' : `exceeds ${cap} byte limit`;
        ctx.addWarning(`Truncated file (${why}) at ${cap} bytes: ${sanitizeForDisplay(rel)}`);
      }
      for (const f of scanUnicodeText(rel, readRes.text)) ctx.addFinding(f);
    }
  }
}

function createScanContext(
  rootReal: string,
  maxConfigBytes: number,
  maxTextFileBytes: number,
  unicodeScanned: Set<string>,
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

  const inspectPath = (absPath: string, relPath: string): PathInspectOutcome =>
    inspectPathWithinRoot(rootReal, absPath, relPath, onEscape, addWarning);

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

    const readRes = readBoundedRegularFile(info.realPath, maxConfigBytes, false);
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
      addWarning(`Truncated oversized config file at ${maxConfigBytes} bytes: ${sanitizeForDisplay(relPath)}`);
    }
    if (readRes.text.includes('\0')) {
      addWarning(`Config file ${sanitizeForDisplay(relPath)} contains NUL bytes; failing closed.`);
    }
    if (!unicodeScanned.has(relPath)) {
      unicodeScanned.add(relPath);
      for (const f of scanUnicodeText(relPath, readRes.text)) addFinding(f);
    }
    return { kind: 'ok', text: readRes.text, truncated: readRes.truncated, realPath: info.realPath, mode: readRes.mode };
  };

  return { rootReal, maxConfigBytes, maxTextFileBytes, scannedPaths, findings, warnings, addFinding, addWarning, readConfigFile, inspectPath };
}

export function scanRepo(targetPath: string, options: RepoTrapScanOptions = {}): RepoTrapScanResult {
  const rootOutcome = resolveTargetRoot(targetPath);
  if ('unreadableWarning' in rootOutcome) {
    return { ok: false, root: rootOutcome.rootDisplay, scanned_files: 0, findings: [], warnings: [rootOutcome.unreadableWarning] };
  }

  const rootReal = rootOutcome.rootReal;
  const maxConfigBytes = options.maxConfigBytes ?? DEFAULT_MAX_CONFIG_BYTES;
  const maxTextFileBytes = options.maxTextFileBytes ?? DEFAULT_MAX_TEXT_FILE_BYTES;
  const maxWalkFiles = options.maxWalkFiles ?? DEFAULT_MAX_WALK_FILES;
  const maxTotalWalkBytes = options.maxTotalWalkBytes ?? DEFAULT_MAX_TOTAL_WALK_BYTES;
  const maxDirDepth = options.maxDirDepth ?? DEFAULT_MAX_DIR_DEPTH;
  const unicodeScanned = new Set<string>();
  const ctx = createScanContext(rootReal, maxConfigBytes, maxTextFileBytes, unicodeScanned);

  checkGitTraps(ctx);
  checkIdeTraps(ctx);
  checkDevcontainerTraps(ctx);
  checkAgentConfigTraps(ctx);
  walkRepoTextFiles(ctx, unicodeScanned, { maxWalkFiles, maxTotalWalkBytes, maxDirDepth });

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
      lines.push(`  [${f.severity.toUpperCase()}] ${f.id} (${f.category}) ${loc}`);
      lines.push(`         ${f.detail}`);
      lines.push(`         fix: ${f.remediation}`);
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
