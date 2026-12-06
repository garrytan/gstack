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

export interface GitRunResult {
  ok: boolean;
  status: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export function runGit(
  cwd: string,
  args: string[],
  options: { timeoutMs?: number; input?: string; maxBuffer?: number } = {},
): GitRunResult {
  const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const r = spawnSync('git', ['-c', 'color.ui=false', ...args], {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: options.maxBuffer ?? DEFAULT_GIT_MAX_BUFFER,
    input: options.input,
    windowsHide: true,
  });
  const errCode = (r.error as NodeJS.ErrnoException | undefined)?.code;
  const timedOut = errCode === 'ETIMEDOUT' || r.signal === 'SIGTERM';
  return {
    ok: r.status === 0 && !r.error,
    status: r.status,
    stdout: r.stdout ?? '',
    stderr: r.stderr ?? (r.error ? r.error.message : ''),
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
    if (!/^[0-9a-f]{40}$/i.test(sha)) continue;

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
    } else {
      sinceKind = 'date';
      gitArgs.push(`--since=${rawSince}`);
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
