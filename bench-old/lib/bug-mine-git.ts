/**
 * Git history scanning and safe subprocess helpers for gstack-bug-mine.
 * Zero external dependencies; uses lib/spawn-sync.ts with explicit timeouts.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from './spawn-sync';
import {
  hasGeneratedFileHeader,
  isConcentrationProdFile,
  normalizePosixPath,
  rankBugCommits,
  type BugCandidate,
  type FileHotspot,
  type FileNumstat,
  type RawCommit,
} from './bug-mine-classify';
import {
  analyzeDefectConcentrations,
  type ConcentrationAnalysis,
} from './bug-mine-concentrate';

export const DEFAULT_GIT_TIMEOUT_MS = 30_000;
export const DEFAULT_GIT_MAX_BUFFER = 32 * 1024 * 1024;
export const DEFAULT_MINE_MAX_COMMITS = 1000;
export const DEFAULT_MINE_LIMIT = 25;

const GIT_ENV_OVERRIDES = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_LITERAL_PATHSPECS',
  'GIT_GLOB_PATHSPECS',
  'GIT_NOGLOB_PATHSPECS',
  'GIT_ICASE_PATHSPECS',
]);

export function buildCleanGitEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (GIT_ENV_OVERRIDES.has(k)) continue;
    env[k] = v;
  }
  return env;
}

const BASE_GIT_CONFIG_FLAGS = [
  '-c',
  'color.ui=false',
  '-c',
  'color.diff=false',
  '-c',
  'diff.noprefix=false',
];

export interface GitRunResult {
  ok: boolean;
  status: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface GitBufferResult {
  ok: boolean;
  status: number | null;
  stdout: Buffer;
  stderr: string;
  timedOut: boolean;
}

export function runGit(
  cwd: string,
  args: string[],
  options: { timeoutMs?: number; input?: string; maxBuffer?: number; env?: NodeJS.ProcessEnv } = {},
): GitRunResult {
  const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const env = options.env ? { ...buildCleanGitEnv(), ...options.env } : buildCleanGitEnv();
  const r = spawnSync('git', [...BASE_GIT_CONFIG_FLAGS, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: options.maxBuffer ?? DEFAULT_GIT_MAX_BUFFER,
    input: options.input,
    env,
    windowsHide: true,
  });
  const errCode = (r.error as NodeJS.ErrnoException | undefined)?.code;
  const timedOut = errCode === 'ETIMEDOUT';
  return {
    ok: r.status === 0 && !r.error,
    status: r.status,
    stdout: r.stdout ?? '',
    stderr: r.stderr ?? (r.error ? r.error.message : ''),
    timedOut,
  };
}

export function runGitBuffer(
  cwd: string,
  args: string[],
  options: { timeoutMs?: number; input?: Buffer; maxBuffer?: number; env?: NodeJS.ProcessEnv } = {},
): GitBufferResult {
  const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const env = options.env ? { ...buildCleanGitEnv(), ...options.env } : buildCleanGitEnv();
  const r = spawnSync('git', [...BASE_GIT_CONFIG_FLAGS, ...args], {
    cwd,
    timeout: timeoutMs,
    maxBuffer: options.maxBuffer ?? DEFAULT_GIT_MAX_BUFFER,
    input: options.input,
    env,
    windowsHide: true,
  });
  const errCode = (r.error as NodeJS.ErrnoException | undefined)?.code;
  const timedOut = errCode === 'ETIMEDOUT';
  const stdout = Buffer.isBuffer(r.stdout) ? r.stdout : Buffer.from(r.stdout ?? '');
  const stderr = Buffer.isBuffer(r.stderr)
    ? r.stderr.toString('utf8')
    : (r.stderr ?? (r.error ? r.error.message : ''));
  return {
    ok: r.status === 0 && !r.error,
    status: r.status,
    stdout,
    stderr,
    timedOut,
  };
}

export function resolveRepoRoot(targetDir: string): string {
  const abs = path.resolve(targetDir);
  if (!fs.existsSync(abs)) {
    throw new Error(`Repository path does not exist: ${targetDir}`);
  }
  const r = runGit(abs, ['rev-parse', '--show-toplevel']);
  if (!r.ok || !r.stdout.trim()) {
    throw new Error(`Not inside a git repository: ${targetDir}`);
  }
  return path.resolve(r.stdout.trim());
}

const SAFE_GIT_REF_RE = /^[0-9A-Za-z._/@~^+-]+$/;

export function assertSafeGitRef(ref: string, label: string): string {
  const trimmed = ref.trim();
  if (!trimmed) throw new Error(`${label} cannot be empty`);
  if (trimmed.startsWith('-')) {
    throw new Error(`${label} must not start with "-": ${trimmed}`);
  }
  if (!SAFE_GIT_REF_RE.test(trimmed) || trimmed.startsWith('..')) {
    throw new Error(`${label} contains unsupported characters: ${trimmed}`);
  }
  return trimmed;
}

const RELATIVE_DATE_RE =
  /^(?:yesterday|today|now|last[.\s]+(?:day|week|month|year)|\d+[.\s]+(?:second|minute|hour|day|week|month|year)s?(?:[.\s]+ago)?|@\d+)$/i;
const ISO_DATE_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
const HUMAN_DATE_RE =
  /\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b/i;

export function isValidSinceDate(raw: string): boolean {
  const s = raw.trim();
  if (!s) return false;
  if (RELATIVE_DATE_RE.test(s)) return true;
  const iso = ISO_DATE_RE.exec(s);
  if (iso) {
    const year = Number(iso[1]);
    const month = Number(iso[2]);
    const day = Number(iso[3]);
    const hour = iso[4] !== undefined ? Number(iso[4]) : 0;
    const min = iso[5] !== undefined ? Number(iso[5]) : 0;
    const sec = iso[6] !== undefined ? Number(iso[6]) : 0;
    if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || min > 59 || sec > 59) {
      return false;
    }
    const d = new Date(Date.UTC(year, month - 1, day));
    return d.getUTCFullYear() === year && d.getUTCMonth() + 1 === month && d.getUTCDate() === day;
  }
  if (HUMAN_DATE_RE.test(s) && /\b\d{4}\b/.test(s) && !Number.isNaN(Date.parse(s))) {
    return true;
  }
  return false;
}

export function parseGitLogNumstatZ(output: string, hasParents = false): RawCommit[] {
  const commits: RawCommit[] = [];
  const records = output.split('\x1e');
  const minFields = hasParents ? 5 : 4;

  for (let idx = 1; idx < records.length; idx++) {
    const rec = records[idx]!;
    const sep = rec.indexOf('\x1d');
    if (sep === -1) continue;

    const header = rec.slice(0, sep);
    const statRaw = rec.slice(sep + 1).replace(/^[\0\r\n]+/, '');
    const fields = header.split('\x1f');
    if (fields.length < minFields) continue;

    const sha = fields[0]!.trim();
    if (!/^[0-9a-f]{40,64}$/i.test(sha)) continue;

    const date = fields[1]!.trim();
    const isMerge = hasParents ? fields[2]!.trim().split(/\s+/).filter(Boolean).length > 1 : undefined;
    const subject = fields[hasParents ? 3 : 2]!;
    const body = fields.slice(hasParents ? 4 : 3).join('\x1f').trim();
    const files: FileNumstat[] = [];

    if (statRaw.length > 0) {
      const tokens = statRaw.split('\0');
      for (let i = 0; i < tokens.length; i++) {
        const tok = tokens[i]!.replace(/^[\r\n]+/, '');
        if (!tok) continue;
        const m = /^(-|\d+)\t(-|\d+)\t(.*)$/.exec(tok);
        if (!m) continue;
        const binary = m[1] === '-' || m[2] === '-';
        const insertions = m[1] === '-' ? 0 : parseInt(m[1]!, 10);
        const deletions = m[2] === '-' ? 0 : parseInt(m[2]!, 10);
        if (m[3] === '') {
          const oldPath = tokens[++i] ?? '';
          const newPath = tokens[++i] ?? '';
          if (newPath) files.push({ path: newPath, oldPath, insertions, deletions, binary });
        } else {
          files.push({ path: m[3]!, insertions, deletions, binary });
        }
      }
    }

    commits.push(isMerge === undefined ? { sha, date, subject, body, files } : { sha, date, subject, body, files, isMerge });
  }

  return commits;
}

export function parseGitLogNameOnlyZ(output: string, hasParents = true): RawCommit[] {
  const commits: RawCommit[] = [];
  const records = output.split('\x1e');
  const minFields = hasParents ? 5 : 4;

  for (let idx = 1; idx < records.length; idx++) {
    const rec = records[idx]!;
    const sep = rec.indexOf('\x1d');
    if (sep === -1) continue;

    const header = rec.slice(0, sep);
    const fields = header.split('\x1f');
    if (fields.length < minFields) continue;

    const sha = fields[0]!.trim();
    if (!/^[0-9a-f]{40,64}$/i.test(sha)) continue;

    const date = fields[1]!.trim();
    const isMerge = hasParents ? fields[2]!.trim().split(/\s+/).filter(Boolean).length > 1 : undefined;
    const subject = fields[hasParents ? 3 : 2]!;
    const body = fields.slice(hasParents ? 4 : 3).join('\x1f').trim();
    const files: FileNumstat[] = [];

    let filesRaw = rec.slice(sep + 1);
    if (filesRaw.startsWith('\0')) filesRaw = filesRaw.slice(1);
    if (filesRaw.startsWith('\r\n')) filesRaw = filesRaw.slice(2);
    else if (filesRaw.startsWith('\n')) filesRaw = filesRaw.slice(1);

    if (filesRaw.length > 0) {
      for (const tok of filesRaw.split('\0')) {
        if (!tok) continue;
        files.push({ path: tok, insertions: 0, deletions: 0, binary: false });
      }
    }

    commits.push(isMerge === undefined ? { sha, date, subject, body, files } : { sha, date, subject, body, files, isMerge });
  }

  return commits;
}

export interface MineOptions {
  repo: string;
  since?: string;
  limit?: number;
  maxCommits?: number;
  paths?: string[];
  includeTestOnly?: boolean;
}

export interface MineResult {
  repoRoot: string;
  window: {
    since: string | null;
    sinceKind: 'ref' | 'date' | null;
    maxCommits: number;
    limit: number;
    paths: string[];
  };
  scannedCommits: number;
  matchedBugCommits: number;
  candidates: BugCandidate[];
  hotspots: FileHotspot[];
}

export function mineBugHistory(options: MineOptions): MineResult {
  const repoRoot = resolveRepoRoot(options.repo);
  const limit = options.limit ?? DEFAULT_MINE_LIMIT;
  const maxCommits = options.maxCommits ?? DEFAULT_MINE_MAX_COMMITS;
  const paths = (options.paths ?? []).filter((p) => p.trim().length > 0);

  const headCheck = runGit(repoRoot, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  if (!headCheck.ok) {
    return {
      repoRoot,
      window: { since: options.since ?? null, sinceKind: null, maxCommits, limit, paths },
      scannedCommits: 0,
      matchedBugCommits: 0,
      candidates: [],
      hotspots: [],
    };
  }

  const gitArgs = [
    'log',
    '--no-merges',
    '-n',
    String(maxCommits),
    '--format=%x1e%H%x1f%aI%x1f%s%x1f%b%x1d',
    '--numstat',
    '-z',
  ];

  let sinceKind: 'ref' | 'date' | null = null;
  if (options.since !== undefined) {
    const resolved = resolveSinceClause(repoRoot, 'HEAD', options.since);
    sinceKind = resolved.kind;
    gitArgs.push(resolved.arg);
  }

  if (paths.length > 0) {
    gitArgs.push('--', ...paths);
  }

  const logRun = runGit(repoRoot, gitArgs, { timeoutMs: 60_000 });
  if (!logRun.ok) {
    throw new Error(`git log failed: ${logRun.stderr.trim() || 'unknown error'}`);
  }

  const rawCommits = parseGitLogNumstatZ(logRun.stdout);
  const ranked = rankBugCommits(rawCommits, {
    limit,
    includeTestOnly: options.includeTestOnly,
  });

  return {
    repoRoot,
    window: {
      since: options.since ?? null,
      sinceKind,
      maxCommits,
      limit,
      paths,
    },
    scannedCommits: rawCommits.length,
    matchedBugCommits: ranked.matchedBugCommits,
    candidates: ranked.candidates,
    hotspots: ranked.hotspots,
  };
}

export interface ShallowHistoryState {
  isShallow: boolean;
  shallowBoundaryEpoch: number | null;
  cutsIntoWindow: boolean;
  reason: string | null;
}

function resolveSinceClause(
  repoRoot: string,
  targetRef: string,
  rawInput: string,
): { kind: 'ref' | 'date'; arg: string; epoch: number | null } {
  const raw = rawInput.trim();
  if (!raw) throw new Error('--since cannot be empty');
  if (raw.startsWith('-')) throw new Error(`--since must not start with "-": ${raw}`);
  const refCheck = SAFE_GIT_REF_RE.test(raw)
    ? runGit(repoRoot, ['rev-parse', '--verify', '--quiet', `${raw}^{commit}`])
    : { ok: false, stdout: '' };
  if (refCheck.ok && refCheck.stdout.trim()) {
    const sha = refCheck.stdout.trim();
    const ct = runGit(repoRoot, ['log', '-1', '--format=%ct', sha]);
    const epoch = ct.ok && /^\d+$/.test(ct.stdout.trim()) ? Number(ct.stdout.trim()) : null;
    return { kind: 'ref', arg: `${sha}..${targetRef}`, epoch };
  }
  if (isValidSinceDate(raw)) {
    const rp = runGit(repoRoot, ['rev-parse', `--since=${raw}`]);
    const m = rp.ok ? /^--max-age=(\d+)/m.exec(rp.stdout) : null;
    return { kind: 'date', arg: `--since=${raw}`, epoch: m ? Number(m[1]) : null };
  }
  throw new Error(
    `--since "${raw}" is neither a valid git commit/ref nor a recognized date expression (e.g. "2026-01-01", "90 days ago", "2.weeks.ago", or a tag/SHA)`,
  );
}

export function readShallowHistoryState(
  repoRoot: string,
  ref: string,
  windowSinceEpoch: number | null,
): ShallowHistoryState {
  const notShallow: ShallowHistoryState = { isShallow: false, shallowBoundaryEpoch: null, cutsIntoWindow: false, reason: null };
  const unreadable: ShallowHistoryState = { isShallow: true, shallowBoundaryEpoch: null, cutsIntoWindow: true, reason: 'shallow clone boundary unreadable' };
  const shallowRes = runGit(repoRoot, ['rev-parse', '--is-shallow-repository']);
  if (!shallowRes.ok) return unreadable;
  if (shallowRes.stdout.trim() !== 'true') return notShallow;
  const pathRes = runGit(repoRoot, ['rev-parse', '--git-path', 'shallow']);
  const shallowFile = pathRes.ok && pathRes.stdout.trim() ? path.resolve(repoRoot, pathRes.stdout.trim()) : '';
  if (!shallowFile || !fs.existsSync(shallowFile)) return unreadable;
  let grafts: Set<string>;
  try {
    grafts = new Set(fs.readFileSync(shallowFile, 'utf8').split('\n').map((s) => s.trim()).filter(Boolean));
  } catch {
    return unreadable;
  }
  if (grafts.size === 0) return unreadable;
  const rootsRes = runGit(repoRoot, ['-c', 'log.showSignature=false', 'log', ref, '--max-parents=0', '--format=%H%x00%ct']);
  if (!rootsRes.ok) return unreadable;
  let newestGraft: number | null = null;
  for (const line of rootsRes.stdout.split('\n')) {
    const sep = line.indexOf('\x00');
    if (sep === -1 || !grafts.has(line.slice(0, sep))) continue;
    const ct = Number(line.slice(sep + 1).trim());
    if (Number.isFinite(ct) && (newestGraft === null || ct > newestGraft)) newestGraft = ct;
  }
  if (newestGraft === null) return notShallow;
  const cutsIntoWindow = windowSinceEpoch === null || newestGraft >= windowSinceEpoch;
  return { isShallow: true, shallowBoundaryEpoch: newestGraft, cutsIntoWindow, reason: cutsIntoWindow ? 'shallow history cuts into window' : null };
}

function countBufferLines(buf: Buffer, start: number, len: number): number {
  if (len <= 0) return 0;
  let lines = 0;
  const end = start + len;
  for (let i = start; i < end; i++) if (buf[i] === 10) lines += 1;
  if (buf[end - 1] !== 10) lines += 1;
  return lines;
}

function inspectProdFileBlobs(
  repoRoot: string,
  ref: string,
  commits: readonly RawCommit[],
): { fileLocMap: Map<string, number>; derivedFiles: Set<string> } {
  const uniqueFiles = new Set<string>();
  for (const c of commits) {
    if (c.isMerge) continue;
    for (const f of c.files) {
      const norm = normalizePosixPath(f.path);
      if (isConcentrationProdFile(norm)) uniqueFiles.add(norm);
    }
  }
  const fileLocMap = new Map<string, number>();
  const derivedFiles = new Set<string>();
  if (uniqueFiles.size === 0) return { fileLocMap, derivedFiles };

  const noLazyEnv: NodeJS.ProcessEnv = { GIT_NO_LAZY_FETCH: '1' };
  const blobs: Array<{ path: string; oid: string; size: number }> = [];
  const fileList = [...uniqueFiles];
  for (let offset = 0; offset < fileList.length; offset += 256) {
    const pathChunk = fileList.slice(offset, offset + 256);
    const tree = runGit(repoRoot, ['--literal-pathspecs', 'ls-tree', '-r', '-z', '-l', ref, '--', ...pathChunk], {
      env: noLazyEnv,
    });
    if (!tree.ok || !tree.stdout) continue;
    for (const rec of tree.stdout.split('\0')) {
      if (!rec) continue;
      const tab = rec.indexOf('\t');
      if (tab === -1) continue;
      const norm = normalizePosixPath(rec.slice(tab + 1));
      if (!uniqueFiles.has(norm)) continue;
      const meta = rec.slice(0, tab).trim().split(/\s+/);
      if (meta.length < 4 || meta[1] !== 'blob' || (meta[0] !== '100644' && meta[0] !== '100755')) continue;
      const size = Number(meta[3]);
      if (!Number.isFinite(size) || size < 0 || size > 4 * 1024 * 1024) continue;
      if (size === 0) fileLocMap.set(norm, 0);
      else blobs.push({ path: norm, oid: meta[2]!, size });
    }
  }

  for (let i = 0; i < blobs.length; ) {
    const chunk: typeof blobs = [];
    let chunkBytes = 0;
    while (i < blobs.length && chunk.length < 256 && (chunk.length === 0 || chunkBytes + blobs[i]!.size <= 8 * 1024 * 1024)) {
      chunk.push(blobs[i]!);
      chunkBytes += blobs[i]!.size;
      i += 1;
    }
    const batch = runGitBuffer(repoRoot, ['cat-file', '--batch'], {
      input: Buffer.from(`${chunk.map((b) => b.oid).join('\n')}\n`),
      env: noLazyEnv,
    });
    if (!batch.ok) continue;
    const buf = batch.stdout;
    let pos = 0;
    for (const item of chunk) {
      const nl = buf.indexOf(10, pos);
      if (nl === -1) break;
      const header = buf.subarray(pos, nl).toString('utf8');
      pos = nl + 1;
      if (header.endsWith(' missing')) continue;
      const byteLen = Number(header.slice(header.lastIndexOf(' ') + 1));
      if (!Number.isFinite(byteLen) || byteLen < 0 || pos + byteLen > buf.length) break;
      const isTemplateSource = /\.(?:tmpl|template|hbs|ejs|mustache|jinja2?|j2)$/i.test(item.path);
      const prefix = buf.subarray(pos, pos + Math.min(byteLen, 1024)).toString('utf8');
      if (!isTemplateSource && hasGeneratedFileHeader(prefix)) derivedFiles.add(item.path);
      else fileLocMap.set(item.path, countBufferLines(buf, pos, byteLen));
      pos += byteLen + 1;
    }
  }
  return { fileLocMap, derivedFiles };
}

export interface ConcentrateOptions {
  repo: string;
  ref?: string;
  since?: string;
  until?: string;
  sinceEpoch?: number;
  untilEpoch?: number;
  limit?: number;
  /** Maximum commits to scan; pass `null` for uncapped full-window scans (used by `--retro`). */
  maxCommits?: number | null;
  paths?: string[];
  minCommits?: number;
  minClusterIncidents?: number;
}

export interface ConcentrateResult {
  repoRoot: string;
  ref: string;
  window: { since: string | null; until: string | null; maxCommits: number | null; limit: number; paths: string[] };
  shallow: ShallowHistoryState;
  scannedCommits: number;
  analysis: ConcentrationAnalysis;
}

export function concentrateBugHistory(options: ConcentrateOptions): ConcentrateResult {
  const repoRoot = resolveRepoRoot(options.repo);
  const ref = options.ref ? assertSafeGitRef(options.ref, '--ref') : 'HEAD';
  const limit = options.limit ?? 10;
  const maxCommits = options.maxCommits === undefined ? DEFAULT_MINE_MAX_COMMITS : options.maxCommits;
  const paths = (options.paths ?? []).filter((p) => p.trim().length > 0);
  const windowMeta = {
    since: options.since ?? (options.sinceEpoch !== undefined ? `@${options.sinceEpoch}` : null),
    until: options.until ?? (options.untilEpoch !== undefined ? `@${options.untilEpoch}` : null),
    maxCommits,
    limit,
    paths,
  };

  if (!runGit(repoRoot, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).ok) {
    return {
      repoRoot,
      ref,
      window: windowMeta,
      shallow: { isShallow: false, shallowBoundaryEpoch: null, cutsIntoWindow: false, reason: null },
      scannedCommits: 0,
      analysis: analyzeDefectConcentrations([], { limit, minCommits: options.minCommits, minClusterIncidents: options.minClusterIncidents }),
    };
  }

  const gitArgs = ['-c', 'core.quotePath=false', '-c', 'log.showSignature=false', '-c', 'log.follow=false', 'log', ref];
  if (maxCommits !== null) gitArgs.push('-n', String(maxCommits));
  gitArgs.push('--format=%x1e%H%x1f%aI%x1f%P%x1f%s%x1f%b%x1d', '--no-renames', '--name-only', '-z');

  let windowSinceEpoch: number | null = options.sinceEpoch ?? null;
  if (options.sinceEpoch !== undefined) {
    gitArgs.push(`--since=@${options.sinceEpoch}`);
  } else if (options.since !== undefined) {
    const resolved = resolveSinceClause(repoRoot, ref, options.since);
    gitArgs.push(resolved.arg);
    windowSinceEpoch = resolved.epoch;
  }

  if (options.untilEpoch !== undefined) {
    gitArgs.push(`--until=@${options.untilEpoch}`);
  } else if (options.until?.trim()) {
    const rawUntil = options.until.trim();
    if (rawUntil.startsWith('-') || !isValidSinceDate(rawUntil)) {
      throw new Error(`--until "${rawUntil}" is not a recognized date expression`);
    }
    gitArgs.push(`--until=${rawUntil}`);
  }

  if (paths.length > 0) gitArgs.push('--', ...paths);
  const logRun = runGit(repoRoot, gitArgs, { timeoutMs: 60_000 });
  if (!logRun.ok) throw new Error(`git log failed: ${logRun.stderr.trim() || 'unknown error'}`);

  const rawCommits = parseGitLogNameOnlyZ(logRun.stdout, true);
  const shallow = readShallowHistoryState(repoRoot, ref, windowSinceEpoch);
  const { fileLocMap, derivedFiles } = inspectProdFileBlobs(repoRoot, ref, rawCommits);
  const analysis = analyzeDefectConcentrations(rawCommits, {
    limit,
    fileLocMap,
    derivedFiles,
    shallow,
    minCommits: options.minCommits,
    minClusterIncidents: options.minClusterIncidents,
  });

  return { repoRoot, ref, window: windowMeta, shallow, scannedCommits: rawCommits.length, analysis };
}
