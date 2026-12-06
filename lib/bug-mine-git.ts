/**
 * Git history scanning and safe subprocess helpers for gstack-bug-mine.
 * Zero external dependencies; uses lib/spawn-sync.ts with explicit timeouts.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from './spawn-sync';
import {
  rankBugCommits,
  type BugCandidate,
  type FileHotspot,
  type FileNumstat,
  type RawCommit,
} from './bug-mine-classify';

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
  options: { timeoutMs?: number; input?: string; maxBuffer?: number } = {},
): GitRunResult {
  const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const r = spawnSync('git', [...BASE_GIT_CONFIG_FLAGS, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: options.maxBuffer ?? DEFAULT_GIT_MAX_BUFFER,
    input: options.input,
    env: buildCleanGitEnv(),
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
  options: { timeoutMs?: number; input?: Buffer; maxBuffer?: number } = {},
): GitBufferResult {
  const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const r = spawnSync('git', [...BASE_GIT_CONFIG_FLAGS, ...args], {
    cwd,
    timeout: timeoutMs,
    maxBuffer: options.maxBuffer ?? DEFAULT_GIT_MAX_BUFFER,
    input: options.input,
    env: buildCleanGitEnv(),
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

export function parseGitLogNumstatZ(output: string): RawCommit[] {
  const commits: RawCommit[] = [];
  const records = output.split('\x1e');

  for (let idx = 1; idx < records.length; idx++) {
    const rec = records[idx]!;
    const sep = rec.indexOf('\x1d');
    if (sep === -1) continue;

    const header = rec.slice(0, sep);
    const statRaw = rec.slice(sep + 1).replace(/^[\0\r\n]+/, '');
    const fields = header.split('\x1f');
    if (fields.length < 4) continue;

    const sha = fields[0]!.trim();
    if (!/^[0-9a-f]{40,64}$/i.test(sha)) continue;

    const date = fields[1]!.trim();
    const subject = fields[2]!;
    const body = fields.slice(3).join('\x1f').trim();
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

    commits.push({ sha, date, subject, body, files });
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
    const rawSince = options.since.trim();
    if (!rawSince) throw new Error('--since cannot be empty');
    if (rawSince.startsWith('-')) {
      throw new Error(`--since must not start with "-": ${rawSince}`);
    }
    const refCheck = SAFE_GIT_REF_RE.test(rawSince)
      ? runGit(repoRoot, ['rev-parse', '--verify', '--quiet', `${rawSince}^{commit}`])
      : { ok: false, stdout: '' };
    if (refCheck.ok && refCheck.stdout.trim()) {
      sinceKind = 'ref';
      gitArgs.push(`${refCheck.stdout.trim()}..HEAD`);
    } else if (isValidSinceDate(rawSince)) {
      sinceKind = 'date';
      gitArgs.push(`--since=${rawSince}`);
    } else {
      throw new Error(
        `--since "${rawSince}" is neither a valid git commit/ref nor a recognized date expression (e.g. "2026-01-01", "90 days ago", "2.weeks.ago", or a tag/SHA)`,
      );
    }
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
