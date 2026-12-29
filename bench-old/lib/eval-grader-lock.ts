/**
 * eval-grader-lock — opt-in read-only grader snapshot and SHA-256 lock
 * (`gstack-eval-plan verify-grader --materialize` and `verify-grader --lock`).
 *
 * Copies grader files once into memory, hashes the exact buffer, writes that
 * exact buffer into a read-only (0444/0555) materialized directory (zero TOCTOU
 * window, zero symlinks in the materialized snapshot), and verifies the snapshot
 * against its lockfile before scoring without reading the mutable workspace.
 * Zero third-party dependencies.
 */
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

export interface LockedGraderFile {
  path: string;
  sha256: string;
  bytes: number;
  mode: '0444' | '0555';
}

export interface GraderLockManifest {
  schema_version: 1;
  kind: 'gstack-eval-grader-lock';
  created_at: string;
  root: string;
  materialized_dir: string;
  patterns: string[];
  file_count: number;
  manifest_sha256: string;
  files: LockedGraderFile[];
}

export interface GraderViolation {
  kind:
    | 'invalid_lock' | 'manifest_mismatch' | 'missing_dir' | 'dir_is_symlink'
    | 'writable_directory' | 'writable_file' | 'mode_mismatch' | 'unexpected_symlink' | 'unexpected_entry'
    | 'unlisted_file' | 'missing_file' | 'size_mismatch' | 'hash_mismatch' | 'source_drift';
  path: string;
  detail: string;
}

export interface MaterializeGraderOptions {
  root: string;
  files: string[];
  out: string;
  lock: string;
  force?: boolean;
  now?: Date;
}

export interface MaterializeGraderResult {
  ok: boolean;
  manifest: GraderLockManifest | null;
  lock_path: string;
  materialized_dir: string;
  error: string | null;
}

export interface VerifyGraderOptions {
  lock: string;
  materialized?: string;
  expectManifest?: string;
  checkSource?: boolean;
}

export interface VerifyGraderResult {
  ok: boolean;
  status: 'ok' | 'tampered' | 'invalid_lock';
  file_count: number;
  manifest_sha256: string | null;
  lock_path: string;
  materialized_dir: string | null;
  violations: GraderViolation[];
}

const sha256Buf = (buf: Buffer | string) => createHash('sha256').update(buf).digest('hex');

function globToRegExp(pattern: string): RegExp {
  const norm = pattern.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  let re = '^';
  for (let i = 0; i < norm.length; i++) {
    const ch = norm[i]!;
    if (ch === '*' && norm[i + 1] === '*') {
      if (norm[i + 2] === '/') { re += '(?:.*/)?'; i += 2; }
      else { re += '.*'; i += 1; }
    } else if (ch === '*') re += '[^/]*';
    else if (ch === '?') re += '[^/]';
    else re += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(re + '$');
}

function globStaticPrefix(pattern: string): string {
  const parts = pattern.replace(/\\/g, '/').replace(/^\.\//, '').split('/');
  const literal: string[] = [];
  for (const part of parts) {
    if (!part || /[*?]/.test(part)) break;
    literal.push(part);
  }
  return literal.join('/');
}

function isInsideRoot(rootReal: string, targetReal: string): boolean {
  const rel = path.relative(rootReal, targetReal);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

interface WalkEntry {
  relPosix: string;
  absPath: string;
  symlinkError?: string;
}

interface MatchedSourceFile {
  relPosix: string;
  absReal: string;
  executable: boolean;
}

function walkTreeCollect(
  rootReal: string,
  dirAbs: string,
  relPrefix: string,
  visitedDirs: Set<string>,
  skipAbsDir: string | null,
  skipDefaultNoise: boolean,
  out: WalkEntry[],
): void {
  const realDir = fs.realpathSync(dirAbs);
  if (realDir !== rootReal && !isInsideRoot(rootReal, realDir)) {
    out.push({ relPosix: relPrefix || '.', absPath: dirAbs, symlinkError: `escaping_symlink: ${relPrefix || '.'} resolves outside root` });
    return;
  }
  if (visitedDirs.has(realDir)) return;
  visitedDirs.add(realDir);
  const entries = fs.readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (skipDefaultNoise && (entry.name === '.git' || entry.name === 'node_modules')) continue;
    const abs = path.join(dirAbs, entry.name);
    if (skipAbsDir && path.resolve(abs) === skipAbsDir) continue;
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    const lst = fs.lstatSync(abs);
    if (lst.isSymbolicLink()) {
      let realTarget: string;
      try { realTarget = fs.realpathSync(abs); } catch {
        out.push({ relPosix: rel, absPath: abs, symlinkError: `broken_symlink: ${rel}` });
        continue;
      }
      if (!isInsideRoot(rootReal, realTarget)) {
        out.push({ relPosix: rel, absPath: abs, symlinkError: `escaping_symlink: ${rel} points outside root` });
        continue;
      }
      const tst = fs.statSync(realTarget);
      if (tst.isDirectory()) walkTreeCollect(rootReal, abs, rel, visitedDirs, skipAbsDir, false, out);
      else if (tst.isFile()) out.push({ relPosix: rel, absPath: abs });
    } else if (lst.isDirectory()) {
      walkTreeCollect(rootReal, abs, rel, visitedDirs, skipAbsDir, skipDefaultNoise, out);
    } else if (lst.isFile()) {
      out.push({ relPosix: rel, absPath: abs });
    }
  }
  visitedDirs.delete(realDir);
}

function expandGraderPatterns(
  rootReal: string,
  patterns: string[],
  outDirAbs: string,
): { files: MatchedSourceFile[] } | { error: string } {
  if (!patterns.length) return { error: 'no --files patterns supplied' };
  const matched = new Map<string, MatchedSourceFile>();

  const addFile = (relPosix: string, absPath: string): string | null => {
    let realPath: string;
    try { realPath = fs.realpathSync(absPath); } catch { return `broken_symlink: ${relPosix}`; }
    if (!isInsideRoot(rootReal, realPath)) return `escaping_symlink: ${relPosix} resolves outside root`;
    const st = fs.statSync(realPath);
    if (!st.isFile()) return `not_a_file: ${relPosix}`;
    matched.set(relPosix, { relPosix, absReal: realPath, executable: (st.mode & 0o111) !== 0 });
    return null;
  };

  for (const raw of patterns) {
    const pat = raw.trim().replace(/\\/g, '/');
    if (!pat) return { error: 'empty --files pattern' };
    if (path.isAbsolute(pat) || pat.split('/').includes('..')) {
      return { error: `path_outside_root: ${pat} must be relative to --root without ..` };
    }
    const isGlob = /[*?]/.test(pat);
    if (!isGlob) {
      const clean = pat.replace(/^\.\//, '').replace(/\/+$/, '');
      const abs = path.resolve(rootReal, clean);
      if (!fs.existsSync(abs)) {
        try { if (fs.lstatSync(abs).isSymbolicLink()) return { error: `broken_symlink: ${clean}` }; } catch { /* missing */ }
        return { error: `empty_glob: ${pat} matched no files` };
      }
      let realTarget: string;
      try { realTarget = fs.realpathSync(abs); } catch { return { error: `broken_symlink: ${clean}` }; }
      if (!isInsideRoot(rootReal, realTarget)) return { error: `escaping_symlink: ${clean} resolves outside root` };
      const st = fs.statSync(realTarget);
      if (st.isFile()) {
        const err = addFile(clean, abs);
        if (err) return { error: err };
      } else if (st.isDirectory()) {
        const dirEntries: WalkEntry[] = [];
        walkTreeCollect(rootReal, abs, clean, new Set(), outDirAbs, false, dirEntries);
        const bad = dirEntries.find(e => e.symlinkError);
        if (bad) return { error: bad.symlinkError! };
        if (!dirEntries.length) return { error: `empty_glob: directory ${pat} holds no files` };
        for (const e of dirEntries) {
          const err = addFile(e.relPosix, e.absPath);
          if (err) return { error: err };
        }
      }
      continue;
    }
    const prefix = globStaticPrefix(pat);
    const startAbs = prefix ? path.resolve(rootReal, prefix) : rootReal;
    if (!fs.existsSync(startAbs)) return { error: `empty_glob: pattern ${pat} matched 0 files` };
    const startReal = fs.realpathSync(startAbs);
    if (startReal !== rootReal && !isInsideRoot(rootReal, startReal)) {
      return { error: `escaping_symlink: ${prefix} resolves outside root` };
    }
    const collected: WalkEntry[] = [];
    const startStat = fs.statSync(startReal);
    if (startStat.isFile()) collected.push({ relPosix: prefix, absPath: startAbs });
    else walkTreeCollect(rootReal, startAbs, prefix, new Set(), outDirAbs, prefix === '', collected);
    const re = globToRegExp(pat);
    const hits = collected.filter(f => re.test(f.relPosix));
    if (!hits.length) return { error: `empty_glob: pattern ${pat} matched 0 files` };
    for (const h of hits) {
      if (h.symlinkError) return { error: h.symlinkError };
      const err = addFile(h.relPosix, h.absPath);
      if (err) return { error: err };
    }
  }
  const files = [...matched.values()].sort((a, b) => a.relPosix.localeCompare(b.relPosix));
  if (!files.length) return { error: 'empty_glob: matched 0 grader files' };
  return { files };
}

export function computeManifestDigest(files: LockedGraderFile[]): string {
  const canonical = [...files]
    .sort((a, b) => a.path.localeCompare(b.path))
    .map(f => JSON.stringify([f.path, f.sha256, f.bytes, f.mode]))
    .join('\n');
  return sha256Buf(canonical);
}

/** Restore write bits on a read-only materialized directory and remove it cleanly. */
export function cleanupMaterializedDir(dirPath: string): void {
  if (!fs.existsSync(dirPath)) return;
  const makeWritable = (p: string) => {
    const lst = fs.lstatSync(p);
    if (lst.isDirectory()) {
      if (process.platform !== 'win32') fs.chmodSync(p, 0o700);
      for (const name of fs.readdirSync(p)) makeWritable(path.join(p, name));
    } else if (lst.isFile() && process.platform !== 'win32') {
      fs.chmodSync(p, 0o600);
    }
  };
  makeWritable(dirPath);
  fs.rmSync(dirPath, { recursive: true, force: true });
}

function lockDirReadOnlyBottomUp(dirPath: string): void {
  if (process.platform === 'win32') return;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (entry.isDirectory()) lockDirReadOnlyBottomUp(path.join(dirPath, entry.name));
  }
  fs.chmodSync(dirPath, 0o555);
}

function validateExistingSnapshotForForce(
  outDir: string,
  outCanon: string,
  lockPath: string,
  canon: (p: string) => string,
): string | null {
  const parsed = parseLockManifest(lockPath);
  if ('error' in parsed) {
    return `force_refused_unmanaged_out: --force only replaces a previous materialized snapshot backed by a valid --lock manifest (${parsed.error})`;
  }
  if (canon(parsed.manifest.materialized_dir) !== outCanon) {
    return `force_refused_lock_dir_mismatch: --lock points to ${parsed.manifest.materialized_dir}, not ${outCanon}`;
  }
  const allowedFiles = new Set(parsed.manifest.files.map(f => f.path));
  const allowedDirs = new Set<string>();
  for (const rel of allowedFiles) {
    const parts = rel.split('/');
    for (let i = 1; i < parts.length; i++) allowedDirs.add(parts.slice(0, i).join('/'));
  }
  const walk = (dir: string, relPrefix: string): string | null => {
    for (const name of fs.readdirSync(dir)) {
      const abs = path.join(dir, name);
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink()) return `force_refused_unmanaged_out: existing --out contains symlink ${rel}`;
      if (st.isDirectory()) {
        if (!allowedDirs.has(rel)) return `force_refused_unmanaged_out: existing --out contains unmanaged directory ${rel}`;
        const nested = walk(abs, rel);
        if (nested) return nested;
      } else if (st.isFile()) {
        if (!allowedFiles.has(rel)) return `force_refused_unmanaged_out: existing --out contains unmanaged file ${rel}`;
      } else {
        return `force_refused_unmanaged_out: existing --out contains unmanaged entry ${rel}`;
      }
    }
    return null;
  };
  return walk(outDir, '');
}

/** Materialize grader files into a read-only (0444/0555) directory and write their SHA-256 lockfile. */
export function materializeGraderLock(opts: MaterializeGraderOptions): MaterializeGraderResult {
  const lockPath = path.resolve(opts.lock);
  const outDir = path.resolve(opts.out);
  const fail = (error: string): MaterializeGraderResult => ({
    ok: false, manifest: null, lock_path: lockPath, materialized_dir: outDir, error,
  });
  if (!fs.existsSync(opts.root) || !fs.statSync(opts.root).isDirectory()) {
    return fail(`root_missing: ${opts.root} is not a directory`);
  }
  const rootReal = fs.realpathSync(opts.root);
  const canon = (p: string) => fs.existsSync(p) ? fs.realpathSync(p) : (fs.existsSync(path.dirname(p)) ? path.join(fs.realpathSync(path.dirname(p)), path.basename(p)) : p);
  const outCanon = canon(outDir);
  const lockCanon = canon(lockPath);
  if (outCanon === path.parse(outCanon).root) {
    return fail('out_is_filesystem_root: refusing to materialize into filesystem root');
  }
  const rootRelToOut = path.relative(outCanon, rootReal);
  if (rootRelToOut === '' || (!rootRelToOut.startsWith('..') && !path.isAbsolute(rootRelToOut))) {
    return fail('out_contains_root: --out must be a dedicated directory that does not equal or contain --root');
  }
  const lockRelToOut = path.relative(outCanon, lockCanon);
  if (lockRelToOut === '' || (!lockRelToOut.startsWith('..') && !path.isAbsolute(lockRelToOut))) {
    return fail('lock_inside_out: --lock must sit outside --out so the materialized directory holds only locked grader files');
  }
  if (fs.existsSync(outDir)) {
    const lst = fs.lstatSync(outDir);
    if (lst.isSymbolicLink() || !lst.isDirectory()) return fail(`out_not_directory: ${outDir}`);
    if (fs.readdirSync(outDir).length > 0) {
      if (!opts.force) {
        return fail(`out_not_empty: ${outDir} already has files (use a fresh directory or pass --force)`);
      }
      const forceErr = validateExistingSnapshotForForce(outDir, outCanon, lockPath, canon);
      if (forceErr) return fail(forceErr);
    }
  }
  const outRealSkip = fs.existsSync(outDir) ? fs.realpathSync(outDir) : (fs.existsSync(path.dirname(outDir)) ? path.join(fs.realpathSync(path.dirname(outDir)), path.basename(outDir)) : outDir);
  const expanded = expandGraderPatterns(rootReal, opts.files, outRealSkip);
  if ('error' in expanded) return fail(expanded.error);
  if (expanded.files.some(f => f.absReal === lockCanon) || isInsideRoot(rootReal, lockCanon)) {
    return fail('lock_collides_source: --lock must sit outside --root so materialization cannot overwrite grader source files');
  }
  if (fs.existsSync(lockPath)) {
    const lockLst = fs.lstatSync(lockPath);
    if (lockLst.isSymbolicLink() || !lockLst.isFile()) return fail(`lock_not_regular_file: ${lockPath}`);
    if (!opts.force) return fail(`lock_exists: ${lockPath} already exists (use a fresh lock path or pass --force)`);
    const existingLock = parseLockManifest(lockPath);
    if ('error' in existingLock) {
      return fail(`force_refused_unmanaged_lock: --force only replaces an existing valid gstack-eval-grader-lock manifest (${existingLock.error})`);
    }
  }

  fs.mkdirSync(path.dirname(outDir), { recursive: true });
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const mtxPaths = [...new Set([`${outDir}.gstack-materialize.mtx`, `${lockPath}.gstack-materialize.mtx`])].sort();
  const heldMtx: Array<{ path: string; fd: number }> = [];
  for (const mp of mtxPaths) {
    const fd = acquireMaterializeMutex(mp);
    if (fd === null) {
      releaseMaterializeMutexes(heldMtx);
      return fail(`materialize_concurrent: another materialization holds lock ${mp}`);
    }
    heldMtx.push({ path: mp, fd });
  }
  const stageDir = path.join(path.dirname(outDir), `.gstack-grader-stage-${randomBytes(6).toString('hex')}`);
  const backupDir = path.join(path.dirname(outDir), `.gstack-grader-backup-${randomBytes(6).toString('hex')}`);
  const lockTmp = `${lockPath}.tmp-${randomBytes(4).toString('hex')}`;
  let movedOldToBackup = false;
  let movedStageToOut = false;
  try {
    // Re-check destinations under mutex so concurrent callers cannot clobber each other without --force.
    if (fs.existsSync(outDir) && fs.readdirSync(outDir).length > 0 && !opts.force) {
      return fail(`out_not_empty: ${outDir} already has files (use a fresh directory or pass --force)`);
    }
    if (fs.existsSync(lockPath) && !opts.force) {
      return fail(`lock_exists: ${lockPath} already exists (use a fresh lock path or pass --force)`);
    }
    fs.mkdirSync(stageDir, { recursive: true });
    const lockedFiles: LockedGraderFile[] = [];
    for (const item of expanded.files) {
      // Read once into memory, hash the exact buffer, and write that exact buffer (zero TOCTOU).
      const raw = fs.readFileSync(item.absReal);
      const digest = sha256Buf(raw);
      const mode: '0444' | '0555' = item.executable ? '0555' : '0444';
      const dst = path.join(stageDir, ...item.relPosix.split('/'));
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, raw);
      if (process.platform !== 'win32') fs.chmodSync(dst, item.executable ? 0o555 : 0o444);
      lockedFiles.push({ path: item.relPosix, sha256: digest, bytes: raw.length, mode });
    }
    lockDirReadOnlyBottomUp(stageDir);
    const finalMatDir = path.join(fs.realpathSync(path.dirname(outDir)), path.basename(outDir));
    const manifest: GraderLockManifest = {
      schema_version: 1,
      kind: 'gstack-eval-grader-lock',
      created_at: (opts.now ?? new Date()).toISOString(),
      root: rootReal,
      materialized_dir: finalMatDir,
      patterns: [...opts.files],
      file_count: lockedFiles.length,
      manifest_sha256: computeManifestDigest(lockedFiles),
      files: lockedFiles,
    };
    fs.writeFileSync(lockTmp, JSON.stringify(manifest, null, 2) + '\n');
    if (fs.existsSync(lockPath) && process.platform !== 'win32') {
      try { fs.chmodSync(lockPath, 0o600); } catch { /* ignore */ }
    }
    if (fs.existsSync(outDir)) {
      fs.renameSync(outDir, backupDir);
      movedOldToBackup = true;
    }
    fs.renameSync(stageDir, outDir);
    movedStageToOut = true;
    fs.renameSync(lockTmp, lockPath);
    if (process.platform !== 'win32') fs.chmodSync(lockPath, 0o444);
    if (movedOldToBackup) cleanupMaterializedDir(backupDir);
    return { ok: true, manifest, lock_path: lockPath, materialized_dir: manifest.materialized_dir, error: null };
  } catch (err) {
    try { if (fs.existsSync(lockTmp)) fs.unlinkSync(lockTmp); } catch { /* ignore */ }
    if (movedStageToOut && movedOldToBackup) {
      try { cleanupMaterializedDir(outDir); fs.renameSync(backupDir, outDir); } catch { /* ignore */ }
    } else if (movedOldToBackup && !fs.existsSync(outDir)) {
      try { fs.renameSync(backupDir, outDir); } catch { /* ignore */ }
    }
    cleanupMaterializedDir(stageDir);
    return fail(`materialize_failed: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    if (!movedStageToOut && fs.existsSync(stageDir)) cleanupMaterializedDir(stageDir);
    releaseMaterializeMutexes(heldMtx);
  }
}

function isProcessDead(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try { process.kill(pid, 0); return false; } catch (e: any) { return e?.code === 'ESRCH'; }
}

function acquireMaterializeMutex(mtxPath: string): number | null {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(mtxPath, 'wx');
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, created_at: Date.now() }) + '\n');
      return fd;
    } catch (e: any) {
      if (e?.code !== 'EEXIST' || attempt > 0) return null;
      let stale = false;
      try {
        const raw = JSON.parse(fs.readFileSync(mtxPath, 'utf8')) as { pid?: number; created_at?: number };
        stale = typeof raw?.pid === 'number' && isProcessDead(raw.pid);
      } catch {
        try { stale = Date.now() - fs.statSync(mtxPath).mtimeMs > 60_000; } catch { stale = true; }
      }
      if (!stale) return null;
      try { fs.unlinkSync(mtxPath); } catch { return null; }
    }
  }
  return null;
}

function releaseMaterializeMutexes(held: Array<{ path: string; fd: number }>): void {
  for (const item of held) {
    try { fs.closeSync(item.fd); } catch { /* ignore */ }
    try { if (fs.existsSync(item.path)) fs.unlinkSync(item.path); } catch { /* ignore */ }
  }
}

/** Validate a parsed lockfile JSON object and verify its recomputed manifest_sha256. */
export function parseLockManifestObject(parsed: unknown): { manifest: GraderLockManifest } | { error: string } {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { error: 'lockfile must be a JSON object' };
  const m = parsed as Record<string, unknown>;
  if (m.schema_version !== 1 || m.kind !== 'gstack-eval-grader-lock') {
    return { error: 'lockfile schema_version/kind invalid (expected schema_version=1, kind=gstack-eval-grader-lock)' };
  }
  if (typeof m.materialized_dir !== 'string' || !m.materialized_dir) return { error: 'lockfile missing materialized_dir' };
  if (typeof m.manifest_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(m.manifest_sha256)) {
    return { error: 'lockfile missing valid 64-hex manifest_sha256' };
  }
  if (!Array.isArray(m.files) || m.files.length === 0) return { error: 'lockfile has no locked files' };
  const seen = new Set<string>();
  const files: LockedGraderFile[] = [];
  for (const row of m.files) {
    if (!row || typeof row !== 'object') return { error: 'lockfile file entry is not an object' };
    const r = row as Record<string, unknown>;
    if (typeof r.path !== 'string' || !r.path || path.isAbsolute(r.path) || r.path.split('/').includes('..')) {
      return { error: `lockfile invalid path: ${String(r.path)}` };
    }
    if (seen.has(r.path)) return { error: `lockfile duplicate path: ${r.path}` };
    seen.add(r.path);
    if (typeof r.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(r.sha256)) return { error: `lockfile invalid sha256 for ${r.path}` };
    if (typeof r.bytes !== 'number' || !Number.isInteger(r.bytes) || r.bytes < 0) return { error: `lockfile invalid bytes for ${r.path}` };
    if (r.mode !== '0444' && r.mode !== '0555') return { error: `lockfile invalid mode for ${r.path}` };
    files.push({ path: r.path, sha256: r.sha256, bytes: r.bytes, mode: r.mode });
  }
  const recomputed = computeManifestDigest(files);
  if (recomputed !== m.manifest_sha256) {
    return { error: `manifest_sha256 mismatch: expected ${m.manifest_sha256}, computed ${recomputed}` };
  }
  return { manifest: { ...(m as unknown as GraderLockManifest), files } };
}

function parseLockManifest(lockPath: string): { manifest: GraderLockManifest } | { error: string } {
  if (!fs.existsSync(lockPath)) return { error: `lockfile does not exist: ${lockPath}` };
  let parsed: unknown = null;
  try { parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8')); } catch { return { error: 'lockfile is not valid JSON' }; }
  return parseLockManifestObject(parsed);
}

function scanMaterializedTree(
  dirAbs: string,
  relPrefix: string,
  expected: Map<string, LockedGraderFile>,
  seen: Set<string>,
  violations: GraderViolation[],
): void {
  const entries = fs.readdirSync(dirAbs).sort();
  for (const name of entries) {
    const abs = path.join(dirAbs, name);
    const rel = relPrefix ? `${relPrefix}/${name}` : name;
    const lst = fs.lstatSync(abs);
    if (lst.isSymbolicLink()) {
      violations.push({ kind: 'unexpected_symlink', path: rel, detail: 'symlinks are forbidden inside a materialized grader directory' });
      continue;
    }
    if (lst.isDirectory()) {
      if (process.platform !== 'win32' && (lst.mode & 0o222) !== 0) {
        violations.push({ kind: 'writable_directory', path: rel, detail: `directory mode 0${(lst.mode & 0o777).toString(8)} is writable (expected read-only 0555)` });
      }
      scanMaterializedTree(abs, rel, expected, seen, violations);
      continue;
    }
    if (!lst.isFile()) {
      violations.push({ kind: 'unexpected_entry', path: rel, detail: 'non-regular file found in materialized grader directory' });
      continue;
    }
    const locked = expected.get(rel);
    if (!locked) {
      violations.push({ kind: 'unlisted_file', path: rel, detail: 'file is present in materialized directory but not listed in lockfile' });
      continue;
    }
    seen.add(rel);
    if (process.platform !== 'win32') {
      const actualMode = lst.mode & 0o777;
      if ((actualMode & 0o222) !== 0) {
        violations.push({ kind: 'writable_file', path: rel, detail: `file mode 0${actualMode.toString(8)} is writable (expected read-only ${locked.mode})` });
      }
      const expectedExec = locked.mode === '0555' ? 0o111 : 0;
      if ((actualMode & 0o111) !== expectedExec) {
        violations.push({ kind: 'mode_mismatch', path: rel, detail: `file mode 0${actualMode.toString(8)} execute bits do not match locked ${locked.mode}` });
      }
    }
    const raw = fs.readFileSync(abs);
    if (raw.length !== locked.bytes) {
      violations.push({ kind: 'size_mismatch', path: rel, detail: `got ${raw.length} bytes, locked ${locked.bytes}` });
    }
    const digest = sha256Buf(raw);
    if (digest !== locked.sha256) {
      violations.push({ kind: 'hash_mismatch', path: rel, detail: `sha256 ${digest.slice(0, 12)} != locked ${locked.sha256.slice(0, 12)}` });
    }
  }
}

/** Verify a materialized read-only grader snapshot against its SHA-256 lockfile before scoring. */
export function verifyGraderLock(opts: VerifyGraderOptions): VerifyGraderResult {
  const lockPath = path.resolve(opts.lock);
  const parsed = parseLockManifest(lockPath);
  if ('error' in parsed) {
    return {
      ok: false, status: 'invalid_lock', file_count: 0, manifest_sha256: null,
      lock_path: lockPath, materialized_dir: null,
      violations: [{ kind: 'invalid_lock', path: lockPath, detail: parsed.error }],
    };
  }
  const { manifest } = parsed;
  const matDir = path.resolve(opts.materialized ?? manifest.materialized_dir);
  const violations: GraderViolation[] = [];
  if (opts.expectManifest && opts.expectManifest.toLowerCase() !== manifest.manifest_sha256) {
    violations.push({
      kind: 'manifest_mismatch', path: lockPath,
      detail: `lock manifest ${manifest.manifest_sha256.slice(0, 12)} != expected ${opts.expectManifest.slice(0, 12)}`,
    });
  }
  if (!fs.existsSync(matDir)) {
    violations.push({ kind: 'missing_dir', path: matDir, detail: 'materialized grader directory does not exist' });
  } else {
    const rootLst = fs.lstatSync(matDir);
    if (rootLst.isSymbolicLink()) {
      violations.push({ kind: 'dir_is_symlink', path: matDir, detail: 'materialized grader directory must not be a symlink' });
    } else if (!rootLst.isDirectory()) {
      violations.push({ kind: 'missing_dir', path: matDir, detail: 'materialized grader path is not a directory' });
    } else {
      if (process.platform !== 'win32' && (rootLst.mode & 0o222) !== 0) {
        violations.push({ kind: 'writable_directory', path: '.', detail: `root mode 0${(rootLst.mode & 0o777).toString(8)} is writable (expected read-only 0555)` });
      }
      const expected = new Map(manifest.files.map(f => [f.path, f]));
      const seen = new Set<string>();
      scanMaterializedTree(matDir, '', expected, seen, violations);
      for (const f of manifest.files) {
        if (!seen.has(f.path)) {
          violations.push({ kind: 'missing_file', path: f.path, detail: 'locked file is missing from materialized directory' });
        }
      }
    }
  }
  if (opts.checkSource) {
    for (const f of manifest.files) {
      const srcAbs = path.join(manifest.root, ...f.path.split('/'));
      if (!fs.existsSync(srcAbs)) {
        violations.push({ kind: 'source_drift', path: f.path, detail: 'source file missing from mutable workspace' });
      } else {
        const digest = sha256Buf(fs.readFileSync(srcAbs));
        if (digest !== f.sha256) {
          violations.push({ kind: 'source_drift', path: f.path, detail: `mutable source sha256 ${digest.slice(0, 12)} != locked ${f.sha256.slice(0, 12)}` });
        }
      }
    }
  }
  const ok = violations.length === 0;
  return {
    ok, status: ok ? 'ok' : 'tampered', file_count: manifest.files.length,
    manifest_sha256: manifest.manifest_sha256, lock_path: lockPath, materialized_dir: matDir, violations,
  };
}

export function renderMaterializeGrader(r: MaterializeGraderResult): string {
  if (!r.ok || !r.manifest) return `GRADER_LOCK: status=invalid error=${JSON.stringify(r.error ?? 'unknown')}\n`;
  return `GRADER_LOCK: status=materialized files=${r.manifest.file_count} manifest=${r.manifest.manifest_sha256} lock=${r.lock_path} dir=${r.materialized_dir}\n`;
}

export function renderVerifyGrader(r: VerifyGraderResult): string {
  const lines = r.violations.map(v => `GRADER_VIOLATION: kind=${v.kind} path=${v.path} detail=${JSON.stringify(v.detail)}`);
  lines.push(`GRADER_LOCK: status=${r.status} files=${r.file_count} manifest=${r.manifest_sha256 ?? 'none'} dir=${r.materialized_dir ?? 'none'}${r.violations.length ? ` violations=${r.violations.length}` : ''}`);
  return lines.join('\n') + '\n';
}
