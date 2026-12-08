/**
 * review-built — the review_built key of .gstack/ship-policy.json and deterministic-rebuild
 * verification for committed build artifacts (docs/ship-policy.md#review-built).
 *
 * The base branch's policy declares each committed build output, the single-line command
 * that builds it, the repo-relative inputs it builds from, and an optional manifest file.
 * A PR head can never add, alter, or relax a target. Verification extracts only the
 * declared inputs from git into an isolated temporary directory, runs the base-declared
 * command there under a scrubbed environment with a throwaway HOME/TMPDIR inside the
 * staging directory, kills its process group on exit/timeout, detects any modification
 * to the verdict cache during execution, and checks that the rebuilt plain file hashes
 * byte-for-byte to the committed artifact blob (mode 100644). Like gstack-pregate and
 * land.merged_checks, --allow-repo-commands runs as the caller's OS user without an OS
 * filesystem or network sandbox.
 *
 * Offline callers (gstack-ship-receipt, gstack-ship-queue, gstack-review-dispatch, and
 * gstack-review-plan without --allow-repo-commands) never execute repo commands: they
 * read only cached verified verdicts keyed on (artifactBlobSha, inputsTreeSha, policySha,
 * runtimeVersion). Any mismatch, missing cache entry, symlink, executable bit, working-tree
 * edit, or excluded input/manifest fails closed and keeps the artifact in review.
 */
import { spawnSync } from './spawn-sync';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  BUILT_CACHE_SCHEMA, builtCacheRoot, CACHE_LOCK_BUSY_MARKER, detectCacheTamper, isCacheQuarantined,
  readCache, readCacheLocked, snapshotCacheDir, withCacheLock, writeCache, type CacheLockHandle,
} from './review-built-cache';

export { BUILT_CACHE_SCHEMA, builtCacheRoot };
const MAX_TARGETS = 32;
const MAX_INPUTS = 64;
const MAX_COMMAND = 400;
const MIN_TIMEOUT_S = 10;
const MAX_TIMEOUT_S = 600;
const DEFAULT_TIMEOUT_S = 120;
export const DEFAULT_LOCK_WAIT_MS = (MAX_TIMEOUT_S + 60) * 1000;
const DEFAULT_READ_LOCK_WAIT_MS = 5_000;
const BLOB_BATCH_BYTES = 64 * 1024 * 1024;
const MAX_TOTAL_INPUT_BYTES = 256 * 1024 * 1024;
const MAX_BUILD_LOG_BYTES = 8 * 1024 * 1024;
const LOG_TAIL_BYTES = 64 * 1024;
const MAX_BUFFER = 64 * 1024 * 1024;

export interface BuiltTargetRaw {
  artifact: string;
  cwd?: string;
  command: string;
  inputs: string[];
  manifest?: string;
  timeout_s?: number;
}
export interface BuiltTarget {
  artifact: string;
  cwd: string;
  command: string;
  inputs: string[];
  manifest: string | null;
  timeout_s: number;
}
export interface BuiltPolicyRaw { targets: BuiltTargetRaw[] }
export interface BuiltPolicy { targets: BuiltTarget[] }
export type BuiltVerdict =
  | 'verified'
  | 'mismatched'
  | 'absent-local'
  | 'absent-rebuilt'
  | 'absent-inputs'
  | 'mode'
  | 'build-failed'
  | 'not-cached';

export interface BuiltEntryResult {
  artifact: string;
  verdict: BuiltVerdict;
  artifact_sha256: string | null;
  rebuilt_sha256: string | null;
  inputs_tree_sha: string | null;
  policy_sha: string;
  runtime_version: string;
  cached: boolean;
  detail?: string;
}

export interface BuiltSelection {
  verified: string[];
  failed: BuiltEntryResult[];
  targets: BuiltEntryResult[];
  digest: string;
}

type PolicyError = { code: 'POLICY_INVALID'; path: string; message: string };

const SAFE_ENV_KEYS = [
  'PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'TZ',
  'NODE_ENV', 'NO_COLOR', 'CI',
  'SYSTEMROOT', 'COMSPEC', 'WINDIR', 'PATHEXT',
] as const;

export const BUILT_EXPLANATION = '{ targets: [{ artifact, cwd?, command, inputs, manifest?, timeout_s? }] } or null (default), read from the base branch only: declares committed deterministic build outputs that gstack-built-verify reproduces inside an isolated staging copy of the declared inputs and verifies byte for byte (mode 100644). Under review_exclude_paths, a verified built artifact can leave the review diff while its inputs, manifest, secrets, gate tags, and policy/agent guards stay in review; a head cannot add or alter build rules (docs/ship-policy.md#review-built).';

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

export function builtRuntimeVersion(): string {
  const bunVer = typeof process.versions.bun === 'string' ? process.versions.bun : process.version;
  return `bun=${bunVer};os=${process.platform};arch=${process.arch}`;
}

export function builtPolicy(p: { review_built?: unknown } | null | undefined): BuiltPolicy | null {
  const raw = p?.review_built as BuiltPolicyRaw | null | undefined;
  if (!raw || !Array.isArray(raw.targets) || !raw.targets.length) return null;
  return {
    targets: raw.targets.map(t => ({
      artifact: t.artifact,
      cwd: t.cwd ?? '.',
      command: t.command,
      inputs: [...t.inputs].sort(),
      manifest: t.manifest ?? null,
      timeout_s: t.timeout_s ?? DEFAULT_TIMEOUT_S,
    })),
  };
}

export const builtTargetPolicySha = (target: BuiltTarget) => sha256(JSON.stringify(target));

function pathOverlap(a: string, b: string): boolean {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x === y || x.startsWith(y + '/') || y.startsWith(x + '/');
}

function isPolicyDirPath(p: string): boolean {
  const low = p.toLowerCase();
  return low === '.gstack' || low.startsWith('.gstack/') || low === '.github' || low.startsWith('.github/');
}

function literalPathError(p: unknown, contained: (s: string) => string | null, allowDot = false): string | null {
  if (typeof p !== 'string' || !p.trim()) return 'must be a non-empty repo-relative path';
  if (p.length > 256) return 'is longer than 256 characters';
  if (/[\x00-\x1f\x7f]/.test(p)) return 'contains a control character';
  if (p.includes('\\')) return 'must use forward slashes';
  if (p === '.') return allowDot ? null : 'must not name the repository root';
  if (p.endsWith('/')) return 'must not have a trailing slash';
  if (/^[:!]/.test(p)) return 'must not start with : or !';
  if (/[*?[\]]/.test(p)) return 'must be a literal path without glob characters';
  if (isPolicyDirPath(p)) return 'must not be under .gstack/ or .github/';
  return contained(p);
}

export function builtErrors(value: unknown, out: PolicyError[] | any[], contained: (p: string) => string | null): void {
  if (value === null) return;
  const err = (p: string, message: string) => out.push({ code: 'POLICY_INVALID', path: p, message });
  if (!value || typeof value !== 'object' || Array.isArray(value)) { err('review_built', 'must be { targets } or null'); return; }
  const v = value as Record<string, unknown>;
  for (const k of Object.keys(v)) if (k !== 'targets') err(`review_built.${k}`, 'unknown key');
  if (!Array.isArray(v.targets) || !v.targets.length || v.targets.length > MAX_TARGETS) {
    err('review_built.targets', `must be an array of 1 to ${MAX_TARGETS} targets`);
    return;
  }
  const seenArtifacts = new Set<string>();
  const allowedKeys = new Set(['artifact', 'cwd', 'command', 'inputs', 'manifest', 'timeout_s']);
  v.targets.forEach((raw, idx) => {
    const at = `review_built.targets[${idx}]`;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { err(at, 'must be an object'); return; }
    const t = raw as Record<string, unknown>;
    for (const k of Object.keys(t)) if (!allowedKeys.has(k)) err(`${at}.${k}`, 'unknown key');
    const artErr = literalPathError(t.artifact, contained);
    if (artErr) err(`${at}.artifact`, `${JSON.stringify(t.artifact)} ${artErr}`);
    else {
      const low = (t.artifact as string).toLowerCase();
      if (seenArtifacts.has(low)) err(`${at}.artifact`, `duplicate artifact ${JSON.stringify(t.artifact)}`);
      seenArtifacts.add(low);
    }
    if ('cwd' in t && t.cwd !== undefined) {
      const cwdErr = literalPathError(t.cwd, contained, true);
      if (cwdErr) err(`${at}.cwd`, `${JSON.stringify(t.cwd)} ${cwdErr}`);
    }
    if (typeof t.command !== 'string' || !t.command.trim() || t.command.length > MAX_COMMAND || /[\0\r\n]/.test(t.command)) {
      err(`${at}.command`, `must be a non-empty one-line command of at most ${MAX_COMMAND} characters`);
    }
    if (!Array.isArray(t.inputs) || !t.inputs.length || t.inputs.length > MAX_INPUTS) {
      err(`${at}.inputs`, `must be an array of 1 to ${MAX_INPUTS} repo-relative paths`);
    } else {
      const seenInputs = new Set<string>();
      t.inputs.forEach((inp, j) => {
        const inpErr = literalPathError(inp, contained);
        if (inpErr) { err(`${at}.inputs[${j}]`, `${JSON.stringify(inp)} ${inpErr}`); return; }
        const s = inp as string;
        if (seenInputs.has(s.toLowerCase())) err(`${at}.inputs[${j}]`, `duplicate input ${JSON.stringify(s)}`);
        seenInputs.add(s.toLowerCase());
        if (!artErr && pathOverlap(t.artifact as string, s)) {
          err(`${at}.inputs[${j}]`, `${JSON.stringify(s)} must not overlap artifact ${JSON.stringify(t.artifact)}`);
        }
      });
    }
    if ('manifest' in t && t.manifest !== undefined && t.manifest !== null) {
      const manErr = literalPathError(t.manifest, contained);
      if (manErr) err(`${at}.manifest`, `${JSON.stringify(t.manifest)} ${manErr}`);
      else if (!artErr && pathOverlap(t.artifact as string, t.manifest as string)) {
        err(`${at}.manifest`, `${JSON.stringify(t.manifest)} must not overlap artifact ${JSON.stringify(t.artifact)}`);
      }
    }
    if ('timeout_s' in t && t.timeout_s !== undefined) {
      if (!Number.isInteger(t.timeout_s) || (t.timeout_s as number) < MIN_TIMEOUT_S || (t.timeout_s as number) > MAX_TIMEOUT_S) {
        err(`${at}.timeout_s`, `must be an integer between ${MIN_TIMEOUT_S} and ${MAX_TIMEOUT_S}`);
      }
    }
  });
}

function git(root: string, args: string[], input?: string, env?: NodeJS.ProcessEnv): { ok: boolean; status: number | null; out: string; err: string } {
  const r = spawnSync('git', ['-c', 'core.quotePath=false', ...args], {
    cwd: root, input, env, encoding: 'utf8', timeout: 60_000, maxBuffer: MAX_BUFFER,
  });
  return { ok: r.status === 0, status: r.status, out: r.stdout ?? '', err: (r.stderr ?? '').trim() };
}

function sanitizedBuildEnv(env: NodeJS.ProcessEnv = process.env, home: string, tmp: string): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const k of SAFE_ENV_KEYS) {
    if (env[k] !== undefined) out[k] = env[k];
  }
  out.HOME = home;
  out.USERPROFILE = home;
  out.APPDATA = home;
  out.LOCALAPPDATA = home;
  out.XDG_CACHE_HOME = path.join(home, '.cache');
  out.XDG_CONFIG_HOME = path.join(home, '.config');
  out.BUN_INSTALL_CACHE_DIR = path.join(home, '.bun-cache');
  out.TMPDIR = tmp;
  out.TEMP = tmp;
  out.TMP = tmp;
  return out;
}

interface TreeEntry { mode: string; type: string; sha: string; path: string }

function parseLsTree(out: string): TreeEntry[] {
  const entries: TreeEntry[] = [];
  for (const rec of out.split('\0')) {
    if (!rec) continue;
    const tab = rec.indexOf('\t');
    if (tab < 0) continue;
    const [mode = '', type = '', sha = ''] = rec.slice(0, tab).split(' ');
    const p = rec.slice(tab + 1);
    if (p) entries.push({ mode, type, sha, path: p });
  }
  return entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function listLiteral(root: string, rev: string, paths: readonly string[], recursive: boolean): TreeEntry[] | null {
  if (!paths.length) return [];
  const args = ['ls-tree', ...(recursive ? ['-r'] : []), '-z', rev, '--', ...paths.map(p => `:${'(top,literal)'}${p}`)];
  const r = git(root, args);
  return r.ok ? parseLsTree(r.out) : null;
}

function readBlob(root: string, sha: string): Buffer | null {
  const r = spawnSync('git', ['cat-file', 'blob', sha], { cwd: root, timeout: 60_000, maxBuffer: MAX_BUFFER });
  return r.status === 0 && Buffer.isBuffer(r.stdout) ? r.stdout : null;
}

function readLogTail(logFile: string): { size: number; tail: string } {
  let fd = -1;
  try {
    fd = fs.openSync(logFile, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, LOG_TAIL_BYTES);
    const buf = Buffer.alloc(len);
    if (len > 0) fs.readSync(fd, buf, 0, len, size - len);
    return { size, tail: buf.toString('utf8') };
  } catch {
    return { size: 0, tail: '' };
  } finally {
    if (fd >= 0) try { fs.closeSync(fd); } catch {}
  }
}

function assertStageContained(stageReal: string, rel: string): string | null {
  const full = path.resolve(stageReal, rel);
  if (full !== stageReal && !full.startsWith(stageReal + path.sep)) return null;
  return full;
}

function stageInputs(root: string, stage: string, entries: readonly TreeEntry[]): string | null {
  const stageReal = fs.realpathSync(stage);
  let totalBytes = 0;
  for (let k = 0; k < entries.length;) {
    const batch: TreeEntry[] = [];
    let bytes = 0;
    const sizes = git(root, ['cat-file', '--batch-check=%(objectsize)'], entries.slice(k, k + 256).map(e => e.sha).join('\n') + '\n');
    if (!sizes.ok) return 'git cat-file --batch-check failed while staging inputs';
    const sz = sizes.out.split('\n').map(Number);
    for (let j = 0; j < Math.min(256, entries.length - k); j++) {
      const n = sz[j] ?? 0;
      if (!Number.isInteger(n) || n < 0) return 'unreadable input blob size';
      if (n > BLOB_BATCH_BYTES) return `input ${entries[k + j]!.path} exceeds ${BLOB_BATCH_BYTES}-byte staging limit (${n} bytes)`;
      if (totalBytes + n > MAX_TOTAL_INPUT_BYTES) return `staged inputs exceed ${MAX_TOTAL_INPUT_BYTES}-byte total staging limit`;
      if (batch.length && bytes + n > BLOB_BATCH_BYTES) break;
      batch.push(entries[k + j]!);
      bytes += n;
      totalBytes += n;
    }
    k += batch.length;
    const b = spawnSync('git', ['cat-file', '--batch'], {
      cwd: root, input: batch.map(e => e.sha).join('\n') + '\n', timeout: 120_000, maxBuffer: bytes + batch.length * 160 + 4096,
    });
    if (b.status !== 0 || !Buffer.isBuffer(b.stdout)) return 'git cat-file --batch failed while staging inputs';
    let at = 0;
    for (const e of batch) {
      const nl = b.stdout.indexOf(10, at);
      if (nl < 0) return 'truncated git cat-file --batch output';
      const size = Number(b.stdout.subarray(at, nl).toString('utf8').split(' ')[2]);
      if (!Number.isInteger(size) || size < 0) return 'malformed git cat-file header';
      const dest = assertStageContained(stageReal, e.path);
      if (!dest) return `input path escapes staging directory: ${e.path}`;
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, b.stdout.subarray(nl + 1, nl + 1 + size), { mode: e.mode === '100755' ? 0o755 : 0o644 });
      at = nl + 2 + size;
    }
  }
  return null;
}

function checkStageArtifactSafe(stage: string, rel: string): { ok: true; full: string } | { ok: false; verdict: 'absent-rebuilt' | 'mode'; detail: string } {
  const stageReal = fs.realpathSync(stage);
  const segments = rel.split('/');
  let cur = stageReal;
  for (let i = 0; i < segments.length; i++) {
    cur = path.join(cur, segments[i]!);
    let st: fs.Stats;
    try { st = fs.lstatSync(cur); } catch {
      return { ok: false, verdict: 'absent-rebuilt', detail: `build command did not produce ${rel}` };
    }
    if (st.isSymbolicLink()) return { ok: false, verdict: 'mode', detail: `rebuilt path traverses a symlink at ${segments.slice(0, i + 1).join('/')}` };
    if (i < segments.length - 1 && !st.isDirectory()) return { ok: false, verdict: 'mode', detail: `rebuilt parent is not a directory at ${segments.slice(0, i + 1).join('/')}` };
    if (i === segments.length - 1 && !st.isFile()) return { ok: false, verdict: 'mode', detail: `rebuilt ${rel} is not a plain file` };
  }
  const realTarget = fs.realpathSync(cur);
  if (!realTarget.startsWith(stageReal + path.sep)) {
    return { ok: false, verdict: 'mode', detail: `rebuilt ${rel} resolves outside staging directory` };
  }
  return { ok: true, full: realTarget };
}

function readRebuiltArtifactSha256(
  full: string,
  rel: string,
  expectedBytes: number,
): { ok: true; rebuiltSha256: string } | { ok: false; verdict: 'mismatched' | 'mode'; detail: string } {
  const preSt = fs.lstatSync(full);
  if (preSt.isSymbolicLink() || !preSt.isFile()) {
    return { ok: false, verdict: 'mode', detail: `rebuilt ${rel} is not a plain file` };
  }
  if (expectedBytes > MAX_BUFFER || preSt.size > MAX_BUFFER || preSt.size !== expectedBytes) {
    return {
      ok: false, verdict: 'mismatched',
      detail: `rebuilt ${rel} size ${preSt.size} != committed ${expectedBytes} bytes${preSt.size > MAX_BUFFER ? ` (exceeds ${MAX_BUFFER}-byte cap)` : ''}`,
    };
  }
  let fd = -1;
  try {
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
    try { fd = fs.openSync(full, flags); } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ELOOP') {
        return { ok: false, verdict: 'mode', detail: `rebuilt ${rel} traverses a symlink` };
      }
      throw err;
    }
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, verdict: 'mode', detail: `rebuilt ${rel} is not a plain file` };
    if (st.size > MAX_BUFFER || st.size !== expectedBytes) {
      return {
        ok: false, verdict: 'mismatched',
        detail: `rebuilt ${rel} size ${st.size} != committed ${expectedBytes} bytes${st.size > MAX_BUFFER ? ` (exceeds ${MAX_BUFFER}-byte cap)` : ''}`,
      };
    }
    const buf = Buffer.allocUnsafe(expectedBytes);
    let off = 0;
    while (off < expectedBytes) {
      const n = fs.readSync(fd, buf, off, expectedBytes - off, off);
      if (n <= 0) break;
      off += n;
    }
    const extra = Buffer.allocUnsafe(1);
    const more = fs.readSync(fd, extra, 0, 1, off);
    if (off !== expectedBytes || more > 0) {
      return { ok: false, verdict: 'mismatched', detail: `rebuilt ${rel} size changed during read (expected ${expectedBytes} bytes)` };
    }
    return { ok: true, rebuiltSha256: sha256(buf) };
  } finally {
    if (fd >= 0) try { fs.closeSync(fd); } catch {}
  }
}

function runBuildInStage(
  root: string,
  target: BuiltTarget,
  inputEntries: readonly TreeEntry[],
  cacheRoot: string,
  expectedBytes: number,
  lock: CacheLockHandle,
  env?: NodeJS.ProcessEnv,
  reapStrays?: () => boolean,
):
  | { ok: true; rebuiltSha256: string }
  | { ok: false; verdict: 'build-failed' | 'absent-rebuilt' | 'mode' | 'mismatched'; detail: string } {
  let stage = '';
  try {
    stage = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-built-'));
    try { fs.chmodSync(stage, 0o700); } catch {}
    const stageErr = stageInputs(root, stage, inputEntries);
    if (stageErr) return { ok: false, verdict: 'build-failed', detail: stageErr };
    const stageReal = fs.realpathSync(stage);
    const home = path.join(stageReal, '.gstack-built-home');
    const tmp = path.join(stageReal, '.gstack-built-tmp');
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    fs.mkdirSync(tmp, { recursive: true, mode: 0o700 });
    const cwdDir = assertStageContained(stageReal, target.cwd);
    const artifactFull = assertStageContained(stageReal, target.artifact);
    if (!cwdDir || !artifactFull) return { ok: false, verdict: 'mode', detail: 'target cwd or artifact escapes staging directory' };
    fs.mkdirSync(cwdDir, { recursive: true });
    fs.mkdirSync(path.dirname(artifactFull), { recursive: true });
    if (fs.existsSync(artifactFull)) return { ok: false, verdict: 'mode', detail: `artifact ${target.artifact} already existed inside staged inputs` };
    const cacheBefore = snapshotCacheDir(cacheRoot);
    const wal = lock.beginBuild();
    if (!wal.ok) return { ok: false, verdict: 'build-failed', detail: `cannot arm build quarantine: ${wal.error}` };
    const group = process.platform !== 'win32';
    const logFile = path.join(tmp, 'build.log');
    const fd = fs.openSync(logFile, 'w', 0o600);
    let r: ReturnType<typeof spawnSync>;
    try {
      const shell = process.platform === 'win32' ? ['cmd', '/d', '/s', '/c', target.command] : ['sh', '-c', target.command];
      const opts = {
        cwd: cwdDir, stdio: ['ignore', fd, fd] as ['ignore', number, number], timeout: target.timeout_s * 1000,
        killSignal: 'SIGKILL' as const, detached: group, env: sanitizedBuildEnv(env, home, tmp),
      };
      r = spawnSync(shell[0]!, shell.slice(1), opts);
    } finally {
      try { fs.closeSync(fd); } catch {}
    }
    if (group && r.pid) try { process.kill(-r.pid, 'SIGKILL'); } catch {}
    const straysOk = reapStrays ? reapStrays() : true;
    const lockOk = lock.intact();
    const tampered = lockOk ? detectCacheTamper(cacheRoot, cacheBefore) : true;
    const failReason = !lockOk ? 'verdict cache lock ownership lost during build' : tampered ? 'verdict cache modified during build' : !straysOk ? 'stray build processes survived termination' : undefined;
    const lifted = lock.endBuild(wal.guard, lockOk && !tampered && straysOk, failReason);
    if (!lockOk) {
      return { ok: false, verdict: 'build-failed', detail: `build command modified the verdict cache lock during execution; cache quarantined${lifted.error ? ` (${lifted.error})` : ''}` };
    }
    if (tampered) {
      return { ok: false, verdict: 'build-failed', detail: 'build command modified the verdict cache during execution; cache quarantined' };
    }
    if (!straysOk) {
      return { ok: false, verdict: 'build-failed', detail: 'build command left processes running that could not be stopped; cache quarantined' };
    }
    if (!lifted.ok) {
      return { ok: false, verdict: 'build-failed', detail: `verdict cache quarantine could not be lifted safely; cache quarantined${lifted.error ? ` (${lifted.error})` : ''}` };
    }
    const log = readLogTail(logFile);
    if (r.error) {
      const code = (r.error as NodeJS.ErrnoException).code;
      return { ok: false, verdict: 'build-failed', detail: code === 'ETIMEDOUT' ? `build command timed out after ${target.timeout_s}s` : `build command error: ${r.error.message.split('\n')[0]}` };
    }
    if (r.status !== 0) {
      const msg = (log.tail.split('\n').map(l => l.trim()).filter(Boolean).pop() ?? '').slice(0, 200);
      return { ok: false, verdict: 'build-failed', detail: `build command exited ${r.status ?? r.signal}${msg ? `: ${msg}` : ''}` };
    }
    if (log.size > MAX_BUILD_LOG_BYTES) {
      return { ok: false, verdict: 'build-failed', detail: `build output exceeded ${MAX_BUILD_LOG_BYTES}-byte cap (${log.size} bytes)` };
    }
    const safe = checkStageArtifactSafe(stage, target.artifact);
    if (!safe.ok) return safe;
    return readRebuiltArtifactSha256(safe.full, target.artifact, expectedBytes);
  } catch (err) {
    const msg = err instanceof Error ? err.message.split('\n')[0] : String(err);
    return { ok: false, verdict: 'build-failed', detail: `staging/build failed: ${msg.slice(0, 200)}` };
  } finally {
    if (stage) try { fs.rmSync(stage, { recursive: true, force: true }); } catch {}
  }
}

export function resolveBuilt(i: {
  root: string;
  rev: string;
  targets: readonly BuiltTarget[];
  exec: boolean;
  cacheRoot: string;
  env?: NodeJS.ProcessEnv;
  postBuildCheck?: () => string | null;
  reapStrays?: () => boolean;
  lockWaitMs?: number;
}): BuiltEntryResult[] {
  const runtimeVersion = builtRuntimeVersion();
  const results: BuiltEntryResult[] = [];
  let stopReason: string | null = null;
  for (const target of i.targets) {
    const policySha = builtTargetPolicySha(target);
    const base = { artifact: target.artifact, artifact_sha256: null, rebuilt_sha256: null, inputs_tree_sha: null, policy_sha: policySha, runtime_version: runtimeVersion, cached: false };
    if (stopReason) {
      results.push({ ...base, verdict: 'build-failed', detail: `skipped after earlier target failed post-build check: ${stopReason}` });
      continue;
    }
    const artEntries = listLiteral(i.root, i.rev, [target.artifact], false);
    if (!artEntries) { results.push({ ...base, verdict: 'build-failed', detail: `git ls-tree failed for ${target.artifact}` }); continue; }
    const art = artEntries.find(e => e.path === target.artifact);
    if (!art) { results.push({ ...base, verdict: 'absent-local', detail: `${target.artifact} is not in ${i.rev.slice(0, 12)}` }); continue; }
    if (art.type !== 'blob' || art.mode !== '100644') {
      results.push({ ...base, verdict: 'mode', detail: `${target.artifact} must be a plain file (mode 100644, got ${art.mode})` });
      continue;
    }
    let manifestBlobSha: string | null = null;
    if (target.manifest) {
      const manEntries = listLiteral(i.root, i.rev, [target.manifest], false);
      const man = manEntries?.find(e => e.path === target.manifest);
      if (!man) { results.push({ ...base, verdict: 'absent-local', detail: `declared manifest ${target.manifest} is not in ${i.rev.slice(0, 12)}` }); continue; }
      if (man.type !== 'blob' || man.mode !== '100644') {
        results.push({ ...base, verdict: 'mode', detail: `declared manifest ${target.manifest} must be a plain file (mode 100644, got ${man.mode})` });
        continue;
      }
      manifestBlobSha = man.sha;
    }
    const inputEntries = listLiteral(i.root, i.rev, target.inputs, true);
    if (!inputEntries) { results.push({ ...base, verdict: 'build-failed', detail: `git ls-tree failed for inputs of ${target.artifact}` }); continue; }
    const missingInput = target.inputs.find(inp => !inputEntries.some(e => e.path === inp || e.path.startsWith(inp + '/')));
    if (!inputEntries.length || missingInput) {
      results.push({ ...base, verdict: 'absent-inputs', detail: missingInput ? `declared input ${missingInput} is missing at ${i.rev.slice(0, 12)}` : `no files matched declared inputs at ${i.rev.slice(0, 12)}` });
      continue;
    }
    const badInput = inputEntries.find(e => e.type !== 'blob' || (e.mode !== '100644' && e.mode !== '100755') || pathOverlap(target.artifact, e.path));
    if (badInput) {
      results.push({ ...base, verdict: 'mode', detail: `input ${badInput.path} has disallowed mode ${badInput.mode} or overlaps artifact` });
      continue;
    }
    const inputsTreeSha = sha256(inputEntries.map(e => `${e.mode} ${e.type} ${e.sha}\t${e.path}\0`).join(''));
    const artifactBuf = readBlob(i.root, art.sha);
    if (!artifactBuf) { results.push({ ...base, verdict: 'build-failed', detail: `git cat-file failed for ${target.artifact}` }); continue; }
    const artifactSha256 = sha256(artifactBuf);
    const cacheKey = sha256(JSON.stringify({
      schema: BUILT_CACHE_SCHEMA, artifact: target.artifact, artifact_blob_sha: art.sha,
      inputs_tree_sha: inputsTreeSha, manifest_blob_sha: manifestBlobSha, policy_sha: policySha, runtime_version: runtimeVersion,
    }));
    const expect = {
      key: cacheKey, artifact: target.artifact, artifact_blob_sha: art.sha,
      artifact_sha256: artifactSha256, inputs_tree_sha: inputsTreeSha, manifest_blob_sha: manifestBlobSha, policy_sha: policySha, runtime_version: runtimeVersion,
    };
    if (!i.exec) {
      const r = readCacheLocked(i.cacheRoot, expect, i.lockWaitMs ?? DEFAULT_READ_LOCK_WAIT_MS);
      if (!r.ok) {
        results.push({ ...base, verdict: 'build-failed', artifact_sha256: artifactSha256, inputs_tree_sha: inputsTreeSha, detail: r.detail });
      } else if (r.record) {
        results.push({ ...base, verdict: 'verified', artifact_sha256: artifactSha256, rebuilt_sha256: r.record.rebuilt_sha256, inputs_tree_sha: inputsTreeSha, cached: true });
      } else {
        results.push({ ...base, verdict: 'not-cached', artifact_sha256: artifactSha256, inputs_tree_sha: inputsTreeSha, detail: r.detail ?? 'not verified in cache; run gstack-built-verify --base <base> --allow-repo-commands' });
      }
      continue;
    }
    const waitMs = i.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS;
    const locked = withCacheLock(i.cacheRoot, waitMs, (lock): BuiltEntryResult => {
      const hitLocked = readCache(i.cacheRoot, expect);
      if (hitLocked) {
        return { ...base, verdict: 'verified', artifact_sha256: artifactSha256, rebuilt_sha256: hitLocked.rebuilt_sha256, inputs_tree_sha: inputsTreeSha, cached: true };
      }
      const built = runBuildInStage(i.root, target, inputEntries, i.cacheRoot, artifactBuf.length, lock, i.env, i.reapStrays);
      const postErr = i.postBuildCheck?.() ?? null;
      if (postErr) {
        stopReason = postErr;
        return { ...base, verdict: 'build-failed', artifact_sha256: artifactSha256, inputs_tree_sha: inputsTreeSha, detail: postErr };
      }
      if (!built.ok) {
        return { ...base, verdict: built.verdict, artifact_sha256: artifactSha256, inputs_tree_sha: inputsTreeSha, detail: built.detail };
      }
      if (built.rebuiltSha256 !== artifactSha256) {
        return {
          ...base, verdict: 'mismatched', artifact_sha256: artifactSha256, rebuilt_sha256: built.rebuiltSha256, inputs_tree_sha: inputsTreeSha,
          detail: `committed sha256 ${artifactSha256.slice(0, 12)} != rebuilt sha256 ${built.rebuiltSha256.slice(0, 12)}`,
        };
      }
      if (!lock.intact() || isCacheQuarantined(i.cacheRoot)) {
        lock.quarantine('verdict cache lock lost or quarantined before write');
        return { ...base, verdict: 'build-failed', artifact_sha256: artifactSha256, inputs_tree_sha: inputsTreeSha, detail: 'verdict cache lock lost or quarantined before cache write' };
      }
      const cacheErr = writeCache(i.cacheRoot, {
        schema: BUILT_CACHE_SCHEMA, ...expect, verdict: 'verified', rebuilt_sha256: built.rebuiltSha256, checked_at: Date.now(),
      });
      return {
        ...base, verdict: 'verified', artifact_sha256: artifactSha256, rebuilt_sha256: built.rebuiltSha256,
        inputs_tree_sha: inputsTreeSha, cached: false,
        ...(cacheErr ? { detail: `verified, but cache write failed at ${i.cacheRoot}: ${cacheErr}` } : {}),
      };
    }, { create: true, recoverQuarantine: true, mode: 'write' });
    if (!locked.ok) {
      results.push({ ...base, verdict: 'build-failed', artifact_sha256: artifactSha256, inputs_tree_sha: inputsTreeSha, detail: locked.error });
      continue;
    }
    results.push(locked.value);
  }
  return results.sort((a, b) => (a.artifact < b.artifact ? -1 : a.artifact > b.artifact ? 1 : 0));
}

export function builtHiddenInput(
  root: string,
  revs: readonly string[],
  patterns: readonly string[],
  policy: BuiltPolicy,
  matchedByExclude: ReadonlySet<string>,
): string | null {
  if (!patterns.length) return null;
  const protectedPaths: Array<{ path: string; owner: string; kind: 'input' | 'manifest' }> = [];
  for (const t of policy.targets) {
    for (const inp of t.inputs) protectedPaths.push({ path: inp, owner: t.artifact, kind: 'input' });
    if (t.manifest) protectedPaths.push({ path: t.manifest, owner: t.artifact, kind: 'manifest' });
  }
  for (const p of matchedByExclude) {
    for (const pr of protectedPaths) {
      if (p === pr.path || (pr.kind === 'input' && p.startsWith(pr.path + '/'))) {
        return `${p} (${pr.kind} for ${pr.owner}) matches review_exclude_paths, so readers would not see it`;
      }
    }
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-built-hide-'));
  try {
    const specs = patterns.map(p => `:${'(top,glob)'}${p}`);
    const literalSpecs = [...new Set(protectedPaths.map(pr => pr.path))];
    let idx = 0;
    for (const rev of revs) {
      const files = listLiteral(root, rev, literalSpecs, true);
      if (!files) return 'git could not list review_built inputs to check against review_exclude_paths';
      const filePaths = files.map(f => f.path);
      const nonDirSpecs = literalSpecs.filter(s => !filePaths.some(f => f === s || f.startsWith(s + '/')));
      const candidatePaths = [...new Set([...filePaths, ...nonDirSpecs])];
      if (!candidatePaths.length) continue;
      const env = { ...process.env, GIT_INDEX_FILE: path.join(dir, `idx-${idx++}`) };
      const entries = candidatePaths.map(f => `100644 e69de29bb2d1d6434b8b29ae775ad8c2e48c5391 0\t${f}`).join('\0') + '\0';
      if (!git(root, ['update-index', '-z', '--index-info'], entries, env).ok) {
        return 'git could not check review_built inputs against review_exclude_paths';
      }
      const ls = git(root, ['ls-files', '-z', '--full-name', '--', ...specs], undefined, env);
      if (!ls.ok) return 'git could not check review_built inputs against review_exclude_paths';
      const hit = ls.out.split('\0').find(Boolean);
      if (hit) {
        const owner = protectedPaths.find(pr => hit === pr.path || (pr.kind === 'input' && hit.startsWith(pr.path + '/')));
        return `${hit} (${owner ? `${owner.kind} for ${owner.owner}` : 'declared input/manifest'}) matches review_exclude_paths, so readers would not see it`;
      }
    }
    return null;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function dirtyTreePaths(root: string): Set<string> | null {
  const tracked = git(root, ['diff', '--name-only', '-z', '--no-renames', 'HEAD']);
  if (!tracked.ok) return null;
  const untracked = git(root, ['ls-files', '--others', '--exclude-standard', '-z']);
  if (!untracked.ok) return null;
  const out = new Set<string>();
  for (const f of [...tracked.out.split('\0'), ...untracked.out.split('\0')]) if (f) out.add(f);
  return out;
}

function targetTouchedByDirty(target: BuiltTarget, dirty: ReadonlySet<string>): string | null {
  for (const f of dirty) {
    if (f === target.artifact) return f;
    if (target.manifest && f === target.manifest) return f;
    for (const inp of target.inputs) if (f === inp || f.startsWith(inp + '/')) return f;
  }
  return null;
}

export function builtSelection(i: {
  root: string;
  policy: BuiltPolicy;
  patterns: readonly string[];
  head?: string;
  mergeBase: string;
  changed: ReadonlySet<string>;
  exec: boolean;
  cacheRoot: string;
  env?: NodeJS.ProcessEnv;
  postBuildCheck?: () => string | null;
  reapStrays?: () => boolean;
  lockWaitMs?: number;
}): BuiltSelection | { error: string; busy?: true } {
  const rev = i.head ?? 'HEAD';
  const hidden = builtHiddenInput(i.root, [rev, i.mergeBase], i.patterns, i.policy, i.changed);
  if (hidden) return { error: hidden };
  const active = i.policy.targets.filter(t => i.changed.has(t.artifact));
  if (!active.length) {
    return { verified: [], failed: [], targets: [], digest: sha256(JSON.stringify([])) };
  }
  const dirty = i.head ? new Set<string>() : dirtyTreePaths(i.root);
  if (!dirty) return { error: 'git could not list the working tree changes' };
  const dirtyResults: BuiltEntryResult[] = [];
  const deletedResults: BuiltEntryResult[] = [];
  const presentAtHead: BuiltTarget[] = [];
  const runtimeVersion = builtRuntimeVersion();
  for (const t of active) {
    const touched = targetTouchedByDirty(t, dirty);
    if (touched) {
      dirtyResults.push({
        artifact: t.artifact, verdict: 'mismatched', artifact_sha256: null, rebuilt_sha256: null, inputs_tree_sha: null,
        policy_sha: builtTargetPolicySha(t), runtime_version: runtimeVersion, cached: false,
        detail: `${touched} changed in the working tree; commit your changes before verifying`,
      });
      continue;
    }
    const existsInRev = listLiteral(i.root, rev, [t.artifact], false);
    if (!existsInRev) return { error: `git could not inspect ${t.artifact} at ${rev.slice(0, 12)}` };
    if (existsInRev.some(e => e.path === t.artifact)) presentAtHead.push(t);
    else deletedResults.push({
      artifact: t.artifact, verdict: 'absent-local', artifact_sha256: null, rebuilt_sha256: null, inputs_tree_sha: null,
      policy_sha: builtTargetPolicySha(t), runtime_version: runtimeVersion, cached: false,
      detail: `${t.artifact} was deleted at ${rev.slice(0, 12)}; deletions of review_built artifacts stay in review`,
    });
  }
  const headResults = presentAtHead.length ? resolveBuilt({ root: i.root, rev, targets: presentAtHead, exec: i.exec, cacheRoot: i.cacheRoot, env: i.env, postBuildCheck: i.postBuildCheck, reapStrays: i.reapStrays, lockWaitMs: i.lockWaitMs }) : [];
  if (!i.exec) {
    const busy = headResults.find(r => r.verdict === 'build-failed' && r.detail?.includes(CACHE_LOCK_BUSY_MARKER));
    if (busy) return { error: busy.detail!, busy: true };
  }
  const combined = [...dirtyResults, ...deletedResults, ...headResults].sort((a, b) => (a.artifact < b.artifact ? -1 : a.artifact > b.artifact ? 1 : 0));
  const verified = combined.filter(r => r.verdict === 'verified').map(r => r.artifact);
  const failed = combined.filter(r => r.verdict !== 'verified');
  return { verified, failed, targets: combined, digest: sha256(JSON.stringify(verified)) };
}

export function builtExcludeLines(b: BuiltSelection | { error: string } | undefined, base: string): string[] {
  if (!b) return [];
  if ('error' in b) {
    return [`REVIEW_BUILT: unavailable (${b.error}); no built artifact is treated as verified; fix: gstack-built-verify --base ${base} --allow-repo-commands (docs/ship-policy.md#review-built)`];
  }
  if (!b.targets.length) return [];
  const out = [`REVIEW_BUILT: verified=${b.verified.length} unverified=${b.failed.length} targets=${b.targets.length} digest=${b.digest}`];
  for (const t of b.targets) {
    if (t.verdict === 'verified') {
      out.push(`REVIEW_BUILT_TARGET: ${t.artifact} sha256=${(t.artifact_sha256 ?? '').slice(0, 12)} inputs=${(t.inputs_tree_sha ?? '').slice(0, 12)} cached=${t.cached ? 'yes' : 'no'}`);
      if (t.detail) out.push(`REVIEW_BUILT_WARN: ${t.artifact} (${t.detail})`);
    }
  }
  for (const f of b.failed.slice(0, 20)) {
    out.push(`REVIEW_BUILT_KEPT: ${f.verdict} ${f.artifact}${f.detail ? ` (${f.detail})` : ''}`);
  }
  if (b.failed.length > 20) out.push(`REVIEW_BUILT_KEPT: +${b.failed.length - 20} more (gstack-built-verify --base ${base} --json lists every one)`);
  return out;
}

export function builtDisclosure(count: number | undefined): string {
  if (!count) return '';
  return ` ${count} of the excluded files are deterministic build outputs gstack verified byte for byte from reviewed inputs declared on the base branch; the plan's REVIEW_BUILT_TARGET lines name them.`;
}

/** Hint appended to review_exclude mismatches when review_built targets are verified in cache (e.g. cache warmed after review). */
export function builtVerifiedAfterReviewHint(b: BuiltSelection | { error: string } | undefined, base: string, head: string): string {
  if (!b || 'error' in b || !b.verified.length || b.failed.some(f => f.verdict === 'not-cached')) return '';
  const shown = b.verified.slice(0, 5).join(', ') + (b.verified.length > 5 ? ` (+${b.verified.length - 5} more)` : '');
  const ref = base.replace(/^(refs\/remotes\/)?origin\//, '');
  return ` (note: ${b.verified.length} review_built artifact(s) are verified in this machine's cache [${shown}]; if gstack-built-verify ran after the review so the receipt kept them in review, warm the cache before gstack-review-plan/dispatch with gstack-built-verify --base ${ref} --head ${head} --allow-repo-commands and rerun review; otherwise check whether review_exclude_paths changed on ${ref})`;
}

/** Paths that review_built forbids from leaving review (protected inputs/manifests and any unverified target). */
export function builtProtectedPaths(policy: BuiltPolicy, paths: Iterable<string>, verified: ReadonlySet<string>): Set<string> {
  const out = new Set<string>();
  for (const p of paths) {
    for (const t of policy.targets) {
      if ((p === t.artifact && !verified.has(p)) || p === t.manifest || t.inputs.some(inp => p === inp || p.startsWith(inp + '/'))) {
        out.add(p);
        break;
      }
    }
  }
  return out;
}

/** Verify changed review_built targets matched by review_exclude_paths at a fetched pin (for land --allow-repo-commands across machines). */
export function warmBuiltCacheForPin(i: {
  root: string;
  policy: { review_built?: unknown; review_exclude_paths: readonly string[] };
  mergeBase: string;
  head: string;
  cacheRoot: string;
  postBuildCheck?: () => string | null;
  reapStrays?: () => boolean;
}): BuiltSelection | { error: string } | null {
  const bpol = builtPolicy(i.policy);
  if (!bpol || !i.policy.review_exclude_paths.length) return null;
  const specs = i.policy.review_exclude_paths.map(p => `:${'(top,glob)'}${p}`);
  const diff = git(i.root, ['diff', '--name-only', '-z', '--no-renames', i.mergeBase, i.head, '--', ...specs]);
  if (!diff.ok) return { error: 'git diff failed while checking review_built targets for pin' };
  const changed = new Set(diff.out.split('\0').filter(Boolean));
  const active = bpol.targets.filter(t => changed.has(t.artifact));
  if (!active.length) return null;
  return builtSelection({
    root: i.root, policy: bpol, patterns: i.policy.review_exclude_paths,
    head: i.head, mergeBase: i.mergeBase, changed: new Set(active.map(t => t.artifact)),
    exec: true, cacheRoot: i.cacheRoot, postBuildCheck: i.postBuildCheck, reapStrays: i.reapStrays,
  });
}
