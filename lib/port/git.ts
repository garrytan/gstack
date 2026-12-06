import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { diffLines } from 'diff';
import { atomicWriteSync } from '../fs-atomic';
import { withWorktreeLock } from '../git-worktree-lock';
import { assertNoUserSymlinks, ensurePrivateDirectory } from '../safe-report-root';
import { spawnSync } from '../spawn-sync';
import { PortError, type GitDiffEntry, type TreeEntry } from './types';

export const OFFLINE_GIT_FLAGS = ['-c', 'core.quotePath=false', '-c', 'core.fsmonitor=false'] as const;
const GIT_MAX_BUFFER = 64 * 1024 * 1024;
const NUL_SCAN_BYTES = 8000;
const LEGACY_TEXT_DIFF_MAX_BYTES = 4 * 1024 * 1024;

export interface GitRunResult {
  ok: boolean;
  status: number | null;
  stdout: string;
  stderr: string;
  stdoutBuf?: Buffer;
}

function gitEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    ...extra,
  };
}

export function runGit(
  cwd: string,
  args: readonly string[],
  opts: { timeout?: number; input?: string; maxBuffer?: number; env?: Record<string, string> } = {},
): GitRunResult {
  const res = spawnSync('git', [...OFFLINE_GIT_FLAGS, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: opts.timeout ?? 30_000,
    maxBuffer: opts.maxBuffer ?? GIT_MAX_BUFFER,
    input: opts.input,
    env: gitEnv(opts.env),
  });
  return {
    ok: res.status === 0 && !res.error,
    status: res.status,
    stdout: res.stdout ?? '',
    stderr: (res.stderr ?? '') + (res.error ? `\n${res.error.message}` : ''),
  };
}

export function runGitBuffer(
  cwd: string,
  args: readonly string[],
  opts: { timeout?: number; input?: string; maxBuffer?: number } = {},
): GitRunResult {
  const res = spawnSync('git', [...OFFLINE_GIT_FLAGS, ...args], {
    cwd,
    timeout: opts.timeout ?? 30_000,
    maxBuffer: opts.maxBuffer ?? GIT_MAX_BUFFER,
    input: opts.input,
    env: gitEnv(),
  });
  const stdoutBuf = Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(res.stdout ?? '');
  const stderr = Buffer.isBuffer(res.stderr) ? res.stderr.toString('utf8') : String(res.stderr ?? '');
  return {
    ok: res.status === 0 && !res.error,
    status: res.status,
    stdout: '',
    stderr: stderr + (res.error ? `\n${res.error.message}` : ''),
    stdoutBuf,
  };
}

export function getGitVersion(cwd: string): { major: number; minor: number; patch: number; raw: string } {
  const r = runGit(cwd, ['--version'], { timeout: 10_000 });
  if (!r.ok) {
    throw new PortError('PORT_GIT_TOO_OLD', `git --version failed: ${r.stderr.trim()}`);
  }
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(r.stdout);
  if (!m) {
    throw new PortError('PORT_GIT_TOO_OLD', `unrecognized git version: ${r.stdout.trim()}`);
  }
  return {
    major: Number.parseInt(m[1]!, 10),
    minor: Number.parseInt(m[2]!, 10),
    patch: Number.parseInt(m[3] ?? '0', 10),
    raw: r.stdout.trim(),
  };
}

export function isGitVersionAtLeast(v: { major: number; minor: number }, minMajor: number, minMinor: number): boolean {
  return v.major > minMajor || (v.major === minMajor && v.minor >= minMinor);
}

export function requireGitVersion(cwd: string, minMajor: number, minMinor: number, feature: string): void {
  const v = getGitVersion(cwd);
  if (!isGitVersionAtLeast(v, minMajor, minMinor)) {
    throw new PortError('PORT_GIT_TOO_OLD', `${feature} requires git >= ${minMajor}.${minMinor} (found ${v.raw})`);
  }
}

export function resolveRepoRoot(cwd: string): string {
  const r = runGit(cwd, ['rev-parse', '--show-toplevel'], { timeout: 10_000 });
  if (!r.ok || !r.stdout.trim()) {
    throw new PortError('PORT_USAGE', `not inside a git repository: ${cwd}`);
  }
  return fs.realpathSync(r.stdout.trim());
}

export function getGitCommonDir(repoRoot: string): string {
  const r = runGit(repoRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir'], { timeout: 10_000 });
  if (!r.ok || !r.stdout.trim()) {
    throw new PortError('PORT_USAGE', `failed to resolve git common dir: ${r.stderr.trim()}`);
  }
  return fs.realpathSync(r.stdout.trim());
}

export function isShallowRepo(repoRoot: string): boolean {
  const r = runGit(repoRoot, ['rev-parse', '--is-shallow-repository'], { timeout: 10_000 });
  return r.ok && r.stdout.trim() === 'true';
}

export function hasPromisorRemote(repoRoot: string): boolean {
  const r = runGit(repoRoot, ['config', '--get-regexp', '^remote\\..*\\.promisor$'], { timeout: 10_000 });
  return r.ok && /\btrue\b/i.test(r.stdout);
}

export function assertFullHistory(repoRoot: string, command: string): void {
  if (isShallowRepo(repoRoot)) {
    throw new PortError(
      'PORT_SHALLOW_CLONE',
      `${command} requires complete commit history (repository is shallow)`,
    );
  }
  if (hasPromisorRemote(repoRoot)) {
    throw new PortError(
      'PORT_SHALLOW_CLONE',
      `${command} refused on partial clone (remote.*.promisor=true cannot guarantee offline blob reads)`,
    );
  }
}

export function revParseOptional(repoRoot: string, ref: string): string | null {
  const r = runGit(repoRoot, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { timeout: 10_000 });
  return r.ok && r.stdout.trim() ? r.stdout.trim() : null;
}

export function revParse(repoRoot: string, ref: string): string {
  const oid = revParseOptional(repoRoot, ref);
  if (!oid) {
    throw new PortError('PORT_BASE_REF_MISSING', `git ref "${ref}" does not resolve to a local commit`);
  }
  return oid;
}

export function revParseTree(repoRoot: string, ref: string): string {
  const r = runGit(repoRoot, ['rev-parse', '--verify', '--quiet', `${ref}^{tree}`], { timeout: 10_000 });
  if (!r.ok || !r.stdout.trim()) {
    throw new PortError('PORT_BASE_REF_MISSING', `git ref "${ref}" does not resolve to a tree`);
  }
  return r.stdout.trim();
}

export function symbolicRefShort(repoRoot: string, ref = 'HEAD'): string | null {
  const r = runGit(repoRoot, ['symbolic-ref', '--quiet', '--short', ref], { timeout: 10_000 });
  return r.ok && r.stdout.trim() ? r.stdout.trim() : null;
}

export function listMergeBases(repoRoot: string, a: string, b: string): string[] {
  const r = runGit(repoRoot, ['merge-base', '--all', a, b], { timeout: 15_000 });
  if (!r.ok) return [];
  return r.stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function isAncestor(repoRoot: string, anc: string, desc: string): boolean {
  const r = runGit(repoRoot, ['merge-base', '--is-ancestor', anc, desc], { timeout: 15_000 });
  return r.status === 0;
}

export function getCommitterIdentity(repoRoot: string): string {
  const r = runGit(repoRoot, ['var', 'GIT_COMMITTER_IDENT'], { timeout: 10_000 });
  if (!r.ok || !r.stdout.trim()) {
    throw new PortError('PORT_GIT_IDENTITY_MISSING', r.stderr.trim() || 'GIT_COMMITTER_IDENT unavailable');
  }
  return r.stdout.trim();
}

export function isWorkingTreeClean(repoRoot: string): boolean {
  const r = runGit(repoRoot, ['status', '--porcelain'], { timeout: 15_000 });
  return r.ok && r.stdout.trim().length === 0;
}

export function readBaseBlob(
  repoRoot: string,
  ref: string,
  relPath: string,
  maxBytes: number,
): { found: false } | { found: true; oid: string; content: string } {
  const normRel = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  const lsRes = runGit(repoRoot, ['ls-tree', '-l', ref, '--', normRel], { timeout: 15_000 });
  if (!lsRes.ok) {
    throw new PortError('PORT_BASE_REF_MISSING', `could not inspect ${normRel} at "${ref}": ${lsRes.stderr.trim()}`);
  }
  const line = lsRes.stdout.trim();
  if (!line) return { found: false };
  const meta = line.split('\t')[0]?.trim().split(/\s+/) ?? [];
  const mode = meta[0];
  const objType = meta[1];
  const oid = meta[2];
  const sizeRaw = meta[3] ?? '';
  const sizeBytes = Number.parseInt(sizeRaw, 10);
  if (objType !== 'blob' || mode === '120000' || !oid) {
    throw new PortError('PORT_CONFIG_INVALID', `${normRel} at ${ref} must be a regular file (found mode ${mode ?? 'unknown'})`);
  }
  if (!Number.isFinite(sizeBytes)) {
    throw new PortError('PORT_SHALLOW_CLONE', `${normRel} at ${ref} is unavailable locally (partial clone blob)`);
  }
  if (sizeBytes > maxBytes) {
    throw new PortError('PORT_CONFIG_INVALID', `${normRel} at ${ref} exceeds ${maxBytes} byte limit`);
  }
  const blobRes = runGit(repoRoot, ['cat-file', 'blob', oid], {
    timeout: 15_000,
    maxBuffer: maxBytes + 8192,
  });
  if (!blobRes.ok) {
    throw new PortError('PORT_CONFIG_INVALID', `failed to read blob ${oid} for ${normRel} at ${ref}`);
  }
  return { found: true, oid, content: blobRes.stdout };
}

export function listTreeEntries(repoRoot: string, ref: string): Map<string, TreeEntry> {
  const r = runGit(repoRoot, ['ls-tree', '-r', '-z', ref], { timeout: 30_000 });
  if (!r.ok) {
    throw new PortError('PORT_BASE_REF_MISSING', `git ls-tree failed for "${ref}": ${r.stderr.trim()}`);
  }
  const out = new Map<string, TreeEntry>();
  for (const rec of r.stdout.split('\0')) {
    if (!rec) continue;
    const tab = rec.indexOf('\t');
    if (tab < 0) continue;
    const header = rec.slice(0, tab).trim().split(/\s+/);
    const filePath = rec.slice(tab + 1);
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

function parseRawDiffZ(raw: string): Map<string, { oldMode: string; newMode: string; oldOid: string; newOid: string; status: string; oldPath?: string }> {
  const tokens = raw.split('\0');
  const map = new Map<string, { oldMode: string; newMode: string; oldOid: string; newOid: string; status: string; oldPath?: string }>();
  let i = 0;
  while (i < tokens.length) {
    const hdr = tokens[i]!;
    if (!hdr) {
      i++;
      continue;
    }
    if (!hdr.startsWith(':')) {
      i++;
      continue;
    }
    const parts = hdr.slice(1).split(/\s+/);
    const oldMode = parts[0] ?? '000000';
    const newMode = parts[1] ?? '000000';
    const oldOid = parts[2] ?? '';
    const newOid = parts[3] ?? '';
    const status = parts[4] ?? 'M';
    if (status.startsWith('R') || status.startsWith('C')) {
      const oldPath = tokens[i + 1] ?? '';
      const newPath = tokens[i + 2] ?? '';
      if (newPath) map.set(newPath, { oldMode, newMode, oldOid, newOid, status, oldPath });
      i += 3;
    } else {
      const filePath = tokens[i + 1] ?? '';
      if (filePath) map.set(filePath, { oldMode, newMode, oldOid, newOid, status });
      i += 2;
    }
  }
  return map;
}

function parseNumstatZ(raw: string): Map<string, { added: number; deleted: number; binary: boolean; oldPath?: string }> {
  const tokens = raw.split('\0');
  const map = new Map<string, { added: number; deleted: number; binary: boolean; oldPath?: string }>();
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (!tok) {
      i++;
      continue;
    }
    const firstTab = tok.indexOf('\t');
    const secondTab = firstTab >= 0 ? tok.indexOf('\t', firstTab + 1) : -1;
    if (firstTab < 0 || secondTab < 0) {
      i++;
      continue;
    }
    const addStr = tok.slice(0, firstTab);
    const delStr = tok.slice(firstTab + 1, secondTab);
    const rest = tok.slice(secondTab + 1);
    const binary = addStr === '-' && delStr === '-';
    const added = binary ? 0 : Number.parseInt(addStr, 10) || 0;
    const deleted = binary ? 0 : Number.parseInt(delStr, 10) || 0;
    if (rest === '') {
      const oldPath = tokens[i + 1] ?? '';
      const newPath = tokens[i + 2] ?? '';
      if (newPath) map.set(newPath, { added, deleted, binary, oldPath });
      i += 3;
    } else {
      map.set(rest, { added, deleted, binary });
      i += 1;
    }
  }
  return map;
}

export function countBlobLines(repoRoot: string, oid: string): number | null {
  if (!oid || /^0+$/.test(oid)) return 0;
  const sz = runGit(repoRoot, ['cat-file', '-s', oid], { timeout: 10_000 });
  if (!sz.ok) return null;
  const bytes = Number.parseInt(sz.stdout.trim(), 10);
  if (!Number.isFinite(bytes) || bytes < 0 || bytes > GIT_MAX_BUFFER) return null;
  if (bytes === 0) return 0;
  const r = runGitBuffer(repoRoot, ['cat-file', 'blob', oid], { timeout: 15_000 });
  if (!r.ok || !r.stdoutBuf) return null;
  if (r.stdoutBuf.length === 0) return 0;
  if (bufferHasNul(r.stdoutBuf)) return null;
  let lines = 0;
  for (let i = 0; i < r.stdoutBuf.length; i++) {
    if (r.stdoutBuf[i] === 10) lines++;
  }
  return r.stdoutBuf[r.stdoutBuf.length - 1] === 10 ? lines : lines + 1;
}

function isZeroOid(oid: string): boolean {
  return !oid || /^0+$/.test(oid);
}

function readBlobsBatch(repoRoot: string, oids: string[]): Map<string, Buffer> {
  const unique = [...new Set(oids.filter((o) => !isZeroOid(o)))];
  const out = new Map<string, Buffer>();
  if (unique.length === 0) return out;
  const r = runGitBuffer(repoRoot, ['cat-file', '--batch'], {
    input: unique.join('\n') + '\n',
    timeout: 60_000,
    maxBuffer: GIT_MAX_BUFFER,
  });
  if (!r.ok || !r.stdoutBuf) {
    throw new PortError('PORT_ADAPTER_FAILED', `git cat-file --batch failed during binary fallback: ${r.stderr.trim() || 'truncated output'}`);
  }
  const buf = r.stdoutBuf;
  let offset = 0;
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
    offset += size + 1; // trailing LF
  }
  if (out.size !== unique.length) {
    throw new PortError('PORT_ADAPTER_FAILED', `git cat-file --batch returned ${out.size}/${unique.length} blobs`);
  }
  return out;
}

function bufferHasNul(buf: Buffer | undefined): boolean {
  if (!buf || buf.length === 0) return false;
  const slice = buf.subarray(0, Math.min(buf.length, NUL_SCAN_BYTES));
  return slice.includes(0);
}

function countLinesLegacy(oldBuf: Buffer | undefined, newBuf: Buffer | undefined): { added: number; deleted: number } {
  const oldSize = oldBuf?.length ?? 0;
  const newSize = newBuf?.length ?? 0;
  if (oldSize > LEGACY_TEXT_DIFF_MAX_BYTES || newSize > LEGACY_TEXT_DIFF_MAX_BYTES) {
    const oldLines = oldBuf ? oldBuf.toString('utf8').split('\n').length : 0;
    const newLines = newBuf ? newBuf.toString('utf8').split('\n').length : 0;
    return { added: newLines, deleted: oldLines };
  }
  const oldText = oldBuf ? oldBuf.toString('utf8') : '';
  const newText = newBuf ? newBuf.toString('utf8') : '';
  let added = 0;
  let deleted = 0;
  for (const part of diffLines(oldText, newText)) {
    const count = part.count ?? 0;
    if (part.added) added += count;
    else if (part.removed) deleted += count;
  }
  return { added, deleted };
}

/**
 * Byte-aware diff between two commits reconciling --raw -z and --numstat -z.
 * Resistant to .gitattributes spoofing (uses --attr-source=<emptyTree> on git >= 2.41
 * and cat-file --batch NUL + diffLines fallback on older git such as macOS git 2.39.x).
 */
export function diffNumstatAndRaw(
  repoRoot: string,
  baseOid: string,
  headOid: string,
  opts: { forceLegacyBinaryFallback?: boolean; minimal?: boolean } = {},
): GitDiffEntry[] {
  const numstatArgs = ['diff', '--numstat', '-z', '-M', ...(opts.minimal ? ['--minimal'] : [])];
  const rawRes = runGit(repoRoot, ['diff', '--raw', '-z', '-M', '--no-abbrev', baseOid, headOid], { timeout: 60_000 });
  if (!rawRes.ok) {
    throw new PortError('PORT_BASE_REF_MISSING', `git diff --raw failed: ${rawRes.stderr.trim()}`);
  }
  const rawMap = parseRawDiffZ(rawRes.stdout);
  if (rawMap.size === 0) return [];

  const forceLegacy = opts.forceLegacyBinaryFallback || process.env.GSTACK_PORT_FORCE_LEGACY_BINARY === '1';
  const gitVer = getGitVersion(repoRoot);
  const canUseAttrSource = !forceLegacy && isGitVersionAtLeast(gitVer, 2, 41);

  let numstatMap: Map<string, { added: number; deleted: number; binary: boolean; oldPath?: string }>;
  let usedAttrSource = false;
  if (canUseAttrSource) {
    const emptyTreeRes = runGit(repoRoot, ['hash-object', '-t', 'tree', '--stdin'], { input: '', timeout: 10_000 });
    if (emptyTreeRes.ok && emptyTreeRes.stdout.trim()) {
      const nsRes = runGit(
        repoRoot,
        [`--attr-source=${emptyTreeRes.stdout.trim()}`, ...numstatArgs, baseOid, headOid],
        { timeout: 60_000 },
      );
      if (nsRes.ok) {
        numstatMap = parseNumstatZ(nsRes.stdout);
        usedAttrSource = true;
      } else {
        numstatMap = new Map();
      }
    } else {
      numstatMap = new Map();
    }
  } else {
    numstatMap = new Map();
  }

  if (!usedAttrSource) {
    const nsRes = runGit(repoRoot, [...numstatArgs, baseOid, headOid], { timeout: 60_000 });
    if (!nsRes.ok) {
      throw new PortError('PORT_BASE_REF_MISSING', `git diff --numstat failed: ${nsRes.stderr.trim()}`);
    }
    numstatMap = parseNumstatZ(nsRes.stdout);
  }

  let legacyBlobs: Map<string, Buffer> | null = null;
  if (!usedAttrSource) {
    const oids: string[] = [];
    for (const meta of rawMap.values()) {
      if (meta.oldMode !== '120000' && meta.newMode !== '120000') {
        if (!isZeroOid(meta.oldOid)) oids.push(meta.oldOid);
        if (!isZeroOid(meta.newOid)) oids.push(meta.newOid);
      }
    }
    legacyBlobs = readBlobsBatch(repoRoot, oids);
  }

  const entries: GitDiffEntry[] = [];
  for (const [filePath, meta] of rawMap.entries()) {
    const ns = numstatMap.get(filePath);
    const symlink = meta.oldMode === '120000' || meta.newMode === '120000';
    let binary = ns?.binary ?? false;
    let added = ns?.added ?? 0;
    let deleted = ns?.deleted ?? 0;

    if (!usedAttrSource && !symlink && legacyBlobs) {
      const oldBuf = !isZeroOid(meta.oldOid) ? legacyBlobs.get(meta.oldOid) : undefined;
      const newBuf = !isZeroOid(meta.newOid) ? legacyBlobs.get(meta.newOid) : undefined;
      const realBinary = bufferHasNul(oldBuf) || bufferHasNul(newBuf);
      if (realBinary !== binary) {
        binary = realBinary;
        if (binary) {
          added = 0;
          deleted = 0;
        } else {
          const counted = countLinesLegacy(oldBuf, newBuf);
          added = counted.added;
          deleted = counted.deleted;
        }
      }
    }

    entries.push({
      path: filePath,
      oldPath: meta.oldPath ?? ns?.oldPath,
      status: meta.status,
      oldMode: meta.oldMode,
      newMode: meta.newMode,
      oldOid: meta.oldOid,
      newOid: meta.newOid,
      added,
      deleted,
      binary,
      symlink,
    });
  }
  entries.sort((a, b) => a.path.localeCompare(b.path));
  return entries;
}

export interface WorktreeInfo {
  path: string;
  head?: string;
  branch?: string;
  detached: boolean;
}

export function listWorktrees(repoRoot: string): WorktreeInfo[] {
  const r = runGit(repoRoot, ['worktree', 'list', '--porcelain'], { timeout: 15_000 });
  if (!r.ok) {
    throw new PortError('PORT_ADAPTER_FAILED', `git worktree list failed: ${r.stderr.trim() || 'exit ' + r.status}`);
  }
  const out: WorktreeInfo[] = [];
  let cur: WorktreeInfo | null = null;
  for (const line of r.stdout.split(/\r?\n/)) {
    if (!line.trim()) {
      if (cur) out.push(cur);
      cur = null;
      continue;
    }
    if (line.startsWith('worktree ')) {
      if (cur) out.push(cur);
      cur = { path: line.slice('worktree '.length).trim(), detached: false };
    } else if (cur && line.startsWith('HEAD ')) {
      cur.head = line.slice('HEAD '.length).trim();
    } else if (cur && line.startsWith('branch ')) {
      cur.branch = line.slice('branch '.length).trim();
    } else if (cur && line === 'detached') {
      cur.detached = true;
    }
  }
  if (cur) out.push(cur);
  return out;
}

export function findBranchWorktrees(repoRoot: string, branchName: string): WorktreeInfo[] {
  const full = branchName.startsWith('refs/heads/') ? branchName : `refs/heads/${branchName}`;
  return listWorktrees(repoRoot).filter((w) => w.branch === full);
}

export interface PrivateWorktreeHandle {
  runId: string;
  runDir: string;
  worktreeDir: string;
  ownerFile: string;
  cleanup: () => void;
}

export function createPrivateWorktree(
  repoRoot: string,
  parentBaseDir: string,
  commitOid: string,
  kind: 'check-slice' | 'sync' | 'audit' | 'plan-deps' | 'gaps' | 'verify',
  runId = crypto.randomBytes(6).toString('hex'),
): PrivateWorktreeHandle {
  const gitCommonDir = getGitCommonDir(repoRoot);
  fs.mkdirSync(parentBaseDir, { recursive: true, mode: 0o700 });
  const safeBase = assertNoUserSymlinks(parentBaseDir);
  const realBase = fs.realpathSync(safeBase);
  const runDirName = `${kind}-${runId}`;
  const runDir = ensurePrivateDirectory(realBase, runDirName, true);
  const worktreeDir = path.join(runDir, 'wt');
  const ownerFile = path.join(runDir, 'owner.json');

  atomicWriteSync(
    ownerFile,
    JSON.stringify({
      run_id: runId,
      pid: process.pid,
      git_common_dir: gitCommonDir,
      worktree_path: worktreeDir,
      kind,
      created_at: new Date().toISOString(),
    }, null, 2) + '\n',
    { mode: 0o600 },
  );

  const addRes = withWorktreeLock(repoRoot, () =>
    runGit(repoRoot, ['-c', `core.hooksPath=${path.join(runDir, 'no-hooks')}`, 'worktree', 'add', '--detach', worktreeDir, commitOid], { timeout: 60_000 }),
  );
  if (!addRes.ok) {
    try { fs.rmSync(runDir, { recursive: true, force: true }); } catch {}
    throw new PortError('PORT_ADAPTER_FAILED', `git worktree add failed: ${addRes.stderr.trim()}`);
  }

  const realWt = fs.realpathSync(worktreeDir);
  const registered = listWorktrees(repoRoot).some((w) => {
    try { return fs.realpathSync(w.path) === realWt; } catch { return w.path === realWt; }
  });
  if (!registered) {
    try { fs.rmSync(runDir, { recursive: true, force: true }); } catch {}
    throw new PortError('PORT_INTERNAL', `detached worktree failed registration verification: ${realWt}`);
  }

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try {
      withWorktreeLock(repoRoot, () => {
        runGit(repoRoot, ['worktree', 'remove', '--force', worktreeDir], { timeout: 30_000 });
      });
    } catch {
      // Best-effort git worktree remove; proceed with directory cleanup.
    }
    try {
      fs.rmSync(runDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  };

  return { runId, runDir, worktreeDir: realWt, ownerFile, cleanup };
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

export function cleanupOwnedWorktrees(
  repoRoot: string,
  parentBaseDir: string,
): { cleaned: string[]; skipped_live: string[]; skipped_unrelated: string[] } {
  const cleaned: string[] = [];
  const skipped_live: string[] = [];
  const skipped_unrelated: string[] = [];
  if (!fs.existsSync(parentBaseDir)) return { cleaned, skipped_live, skipped_unrelated };
  const gitCommonDir = getGitCommonDir(repoRoot);
  const safeBase = assertNoUserSymlinks(parentBaseDir);

  for (const entry of fs.readdirSync(safeBase, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(safeBase, entry.name);
    const ownerPath = path.join(dir, 'owner.json');
    if (!fs.existsSync(ownerPath)) {
      skipped_unrelated.push(entry.name);
      continue;
    }
    let owner: { run_id?: string; pid?: number; git_common_dir?: string; worktree_path?: string } | null = null;
    try {
      owner = JSON.parse(fs.readFileSync(ownerPath, 'utf8'));
    } catch {
      skipped_unrelated.push(entry.name);
      continue;
    }
    if (!owner || owner.git_common_dir !== gitCommonDir || typeof owner.pid !== 'number') {
      skipped_unrelated.push(entry.name);
      continue;
    }
    if (pidAlive(owner.pid)) {
      skipped_live.push(owner.run_id ?? entry.name);
      continue;
    }
    const wtPath = path.join(dir, 'wt');
    try {
      if (fs.existsSync(wtPath)) {
        withWorktreeLock(repoRoot, () => {
          runGit(repoRoot, ['worktree', 'remove', '--force', wtPath], { timeout: 30_000 });
        });
      }
      fs.rmSync(dir, { recursive: true, force: true });
      cleaned.push(owner.run_id ?? entry.name);
    } catch {
      skipped_unrelated.push(entry.name);
    }
  }
  return { cleaned, skipped_live, skipped_unrelated };
}

function globBodyToRegex(norm: string): string {
  let re = '';
  for (let i = 0; i < norm.length; ) {
    const ch = norm[i]!;
    if (ch === '*') {
      if (norm[i + 1] === '*') {
        re += norm[i + 2] === '/' ? '(?:.*/)?' : '.*';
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
