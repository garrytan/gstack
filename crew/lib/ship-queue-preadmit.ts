/**
 * Proactive conflict detection and disposable pre-admission isolation for the
 * merge queue.
 *
 * Strictly read-only on remotes and live branches: never runs `git push`,
 * `git branch -f`, `git merge`, or `gh pr merge`, and never modifies the
 * caller's checkout. Conflict probing runs in Git's object store via
 * `git merge-tree --write-tree --name-only --messages -z`, and mechanical
 * verification materializes the merged tree inside a detached temporary
 * worktree that is unconditionally removed in `finally`.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../../lib/bun-isolation';
import { removeWorktree, withWorktreeLock } from '../../lib/git-worktree-lock';
import { spawnSync } from '../../lib/spawn-sync';
import { toolPath } from '../../lib/tool-path';

const HEX_SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;
const NO_HOOKS = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'] as const;
const GIT_TIMEOUT_MS = 60_000;
const GIT_MAX_BUFFER = 64 * 1024 * 1024;
const DEFAULT_VERIFY_TIMEOUT_MS = 120_000;
const MAX_VERIFY_TIMEOUT_MS = 900_000;
const VERIFY_MAX_BUFFER = 16 * 1024 * 1024;
const OUTPUT_TAIL_LINES = 20;
const OUTPUT_TAIL_CHARS = 2000;
const LOCKFILES = ['bun.lock', 'bun.lockb', 'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml'] as const;
const DEP_KEYS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'workspaces', 'overrides'] as const;
const SAFE_VERIFY_ENV_KEYS = [
  'PATH', 'LANG', 'LC_ALL', 'TERM', 'CI', 'NO_COLOR', 'FORCE_COLOR',
  'SYSTEMROOT', 'SystemRoot', 'COMSPEC', 'ComSpec', 'PATHEXT', 'WINDIR', 'OS',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE',
] as const;

export type MergeClassification = 'clean_current' | 'mechanical_clean' | 'semantic_conflict' | 'error';
export type PreadmitVerdict =
  | 'clean_current' | 'mechanical_clean' | 'mechanical_verified' | 'mechanical_test_failed'
  | 'semantic_conflict' | 'head_moved' | 'base_moved' | 'dependency_drift' | 'worktree_error' | 'invalid_input';

export interface VerifyCommandSpec { name: string; cmd: string; args: string[]; timeoutMs?: number }
export interface ConflictDetail { paths: string[]; conflict_type: string; message: string }
export interface RefRevalidationResult { baseSha?: string | null; headSha?: string | null }
export interface VerificationCommandResult {
  name: string; cmd: string; args: string[]; exit_code: number | null; signal: string | null;
  timed_out: boolean; ok: boolean; duration_ms: number; output_tail: string;
}
export interface OwnerHandoffPayload {
  candidate_id: string; pr: string | number | null; owner: string | null;
  reason: 'semantic_conflict' | 'mechanical_test_failed' | 'dependency_drift';
  base_sha: string; head_sha: string; merge_base_sha: string | null; merged_tree_sha: string | null;
  behind_count: number | null; ahead_count: number | null;
  conflicting_files: string[]; conflict_details: ConflictDetail[]; conflict_messages: string[];
  conflict_summary: string; failed_command: VerificationCommandResult | null;
  drifted_manifests: string[]; action_required: string;
}
export interface PreadmitCandidate {
  id: string; headSha: string; headRef?: string; pr?: number | string; owner?: string;
  verifyCommands?: VerifyCommandSpec[];
}
export interface PreadmitOptions {
  repoRoot: string; baseSha?: string; baseRef?: string; candidates: PreadmitCandidate[];
  mode?: 'detect' | 'isolate'; verifyCommands?: VerifyCommandSpec[]; defaultTimeoutMs?: number;
  linkNodeModules?: boolean; worktreeParentDir?: string; extraEnv?: Record<string, string>;
  now?: () => Date; resolveRef?: (repoRoot: string, ref: string) => string | null;
  onBeforeVerify?: (ctx: { candidateId: string; worktreeDir: string; baseSha: string; headSha: string; mergedTreeSha: string }) => void;
  revalidate?: (ctx: { candidate: PreadmitCandidate; stage: 'pre_verify' | 'post_verify' | 'final'; baseSha: string; headSha: string }) => RefRevalidationResult | null | undefined;
}
export interface PreadmitCandidateResult {
  candidate_id: string; pr: string | number | null; owner: string | null;
  base_ref: string | null; base_sha: string; head_ref: string | null; head_sha: string;
  observed_base_sha: string | null; observed_head_sha: string | null;
  merge_base_sha: string | null; head_tree_sha: string | null; merged_tree_sha: string | null;
  behind_count: number | null; ahead_count: number | null;
  merge_classification: MergeClassification; verdict: PreadmitVerdict;
  admissible: boolean; route_to_owner: boolean;
  conflicting_files: string[]; conflict_details: ConflictDetail[]; conflict_messages: string[];
  conflict_summary: string | null; verification_runs: VerificationCommandResult[];
  worktree_used: boolean; worktree_cleaned: boolean; owner_handoff: OwnerHandoffPayload | null; detail: string;
}
export interface PreadmitBatchSummary {
  total: number; admissible: number; clean_current: number; mechanical_verified: number;
  mechanical_clean: number; mechanical_test_failed: number; semantic_conflict: number;
  head_moved: number; base_moved: number; other_blocked: number; route_to_owner: number;
}
export interface PreadmitBatchReport {
  schema_version: 1; mode: 'detect' | 'isolate'; repo_root: string; base_ref: string | null;
  base_sha: string; evaluated_at: string; all_admissible: boolean;
  summary: PreadmitBatchSummary; candidates: PreadmitCandidateResult[];
}
export interface ParsedMergeTree {
  ok: boolean; conflict: boolean; unrelatedHistories: boolean; mergedTreeSha: string | null;
  conflictingFiles: string[]; conflictDetails: ConflictDetail[]; conflictMessages: string[];
  infoMessages: string[]; error: string | null;
}

interface GitResult { ok: boolean; out: string; rawOut: string; err: string; status: number | null }

export function isValidHexSha(value: string): boolean { return HEX_SHA_RE.test(value.trim()); }
export function normalizeHexSha(value: string): string | null {
  const trimmed = value.trim().toLowerCase();
  return HEX_SHA_RE.test(trimmed) ? trimmed : null;
}

function clampTimeoutMs(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.min(Math.max(Math.trunc(value), 100), MAX_VERIFY_TIMEOUT_MS) : DEFAULT_VERIFY_TIMEOUT_MS;
}

function gitRaw(cwd: string, args: string[], timeoutMs = GIT_TIMEOUT_MS): GitResult {
  const r = spawnSync(toolPath('git'), [...NO_HOOKS, ...args], { cwd, encoding: 'utf8', timeout: timeoutMs, maxBuffer: GIT_MAX_BUFFER });
  const rawOut = r.stdout ?? '';
  const err = (r.stderr ?? (r.error ? r.error.message : '')).trim();
  return { ok: r.status === 0 && !r.error, out: rawOut.replace(/\r?\n$/, ''), rawOut, err, status: r.status };
}

export function resolveGitCommitRef(repoRoot: string, ref: string): string | null {
  if (!ref || /[\0\r\n]/.test(ref) || ref.startsWith('-')) return null;
  const r = gitRaw(repoRoot, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]);
  return r.ok ? normalizeHexSha(r.out) : null;
}

export function resolveGitRepoRoot(cwd: string): string | null {
  const r = gitRaw(cwd, ['rev-parse', '--show-toplevel']);
  return r.ok && r.out ? path.resolve(r.out) : null;
}

/** Parse `git merge-tree --write-tree --name-only --messages -z` output. */
export function parseMergeTreeOutput(status: number | null, stdout: string, stderr: string): ParsedMergeTree {
  const errText = stderr.trim();
  if (status !== 0 && status !== 1) {
    const unrelated = /unrelated histories/i.test(errText) || /unrelated histories/i.test(stdout);
    const msg = errText || 'refusing to merge unrelated histories';
    return {
      ok: false, conflict: unrelated, unrelatedHistories: unrelated, mergedTreeSha: null, conflictingFiles: [],
      conflictDetails: unrelated ? [{ paths: [], conflict_type: 'unrelated-histories', message: msg }] : [],
      conflictMessages: unrelated ? [msg] : [], infoMessages: [],
      error: errText || stdout.trim().slice(0, 300) || `git merge-tree exited ${status ?? 'null'}`,
    };
  }
  const tokens = stdout.split('\0');
  const mergedTreeSha = normalizeHexSha(tokens[0] ?? '');
  if (!mergedTreeSha) {
    return {
      ok: false, conflict: false, unrelatedHistories: false, mergedTreeSha: null, conflictingFiles: [],
      conflictDetails: [], conflictMessages: [], infoMessages: [],
      error: `git merge-tree did not return a valid tree OID: ${(errText || stdout).slice(0, 200)}`,
    };
  }
  const files = new Set<string>();
  let idx = 1;
  while (idx < tokens.length && tokens[idx] !== '') {
    if (tokens[idx]) files.add(tokens[idx]!);
    idx += 1;
  }
  if (idx < tokens.length && tokens[idx] === '') idx += 1;

  const conflictDetails: ConflictDetail[] = [];
  const conflictMessages: string[] = [];
  const infoMessages: string[] = [];
  while (idx < tokens.length && tokens[idx] !== '') {
    const count = Number(tokens[idx]);
    if (!Number.isInteger(count) || count < 0 || idx + count + 2 >= tokens.length) break;
    const paths = tokens.slice(idx + 1, idx + 1 + count).filter(Boolean);
    const conflictType = (tokens[idx + 1 + count] ?? '').trim();
    const message = (tokens[idx + 2 + count] ?? '').replace(/[\r\n]+$/g, '').trim();
    idx += count + 3;
    if (status === 1 && (conflictType !== 'Auto-merging' || message.includes('CONFLICT'))) {
      conflictDetails.push({ paths, conflict_type: conflictType || 'conflict', message: message || conflictType });
      if (message) conflictMessages.push(message);
      for (const p of paths) files.add(p);
    } else if (message) {
      infoMessages.push(message);
    }
  }
  const conflictingFiles = [...files].sort();
  if (status === 0 && conflictingFiles.length === 0) {
    return { ok: true, conflict: false, unrelatedHistories: false, mergedTreeSha, conflictingFiles: [], conflictDetails: [], conflictMessages: [], infoMessages, error: null };
  }
  return { ok: false, conflict: true, unrelatedHistories: false, mergedTreeSha, conflictingFiles, conflictDetails, conflictMessages, infoMessages, error: null };
}

function summarizeConflicts(files: readonly string[], messages: readonly string[], unrelated: boolean): string {
  if (unrelated) return 'Unrelated histories: base and candidate share no common ancestor.';
  if (files.length === 0) return messages[0] || 'Merge conflict detected by git merge-tree.';
  const shown = files.slice(0, 5).join(', ');
  const more = files.length > 5 ? ` (+${files.length - 5} more)` : '';
  const lead = messages[0] ? ` — ${messages[0]}` : '';
  return `${files.length} conflicting path${files.length === 1 ? '' : 's'}: ${shown}${more}${lead}`;
}

function trimOutputTail(stdout: string, stderr: string): string {
  const combined = [stdout.trim(), stderr.trim()].filter(Boolean).join('\n');
  if (!combined) return '';
  const tail = combined.split(/\r?\n/).slice(-OUTPUT_TAIL_LINES).join('\n');
  return tail.length > OUTPUT_TAIL_CHARS ? tail.slice(-OUTPUT_TAIL_CHARS) : tail;
}

function isBunExecutable(cmd: string): boolean {
  const base = path.basename(cmd).toLowerCase();
  return base === 'bun' || base === 'bun.exe';
}

function overridesBunIsolation(args: readonly string[]): boolean {
  for (const arg of args) {
    if (arg === '--') break;
    if (arg === '--config' || arg === '-c' || arg.startsWith('--config=') || arg === '--env-file' || arg.startsWith('--env-file=')) {
      return true;
    }
  }
  return false;
}

function buildVerifyEnv(scratchDir: string, extraEnv?: Record<string, string>): NodeJS.ProcessEnv {
  const homeDir = path.join(scratchDir, 'home');
  const tmpDir = path.join(scratchDir, 'tmp');
  fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  const env: NodeJS.ProcessEnv = {
    HOME: homeDir, TMPDIR: tmpDir, TEMP: tmpDir, TMP: tmpDir,
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_COUNT: '0',
    ...(process.platform === 'win32' ? { USERPROFILE: homeDir } : {}),
  };
  for (const key of SAFE_VERIFY_ENV_KEYS) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  if (extraEnv) Object.assign(env, extraEnv);
  return env;
}

function runVerifyCommand(
  worktreeDir: string,
  spec: VerifyCommandSpec,
  env: NodeJS.ProcessEnv,
  defaultTimeoutMs: number,
): VerificationCommandResult {
  const timeoutMs = clampTimeoutMs(spec.timeoutMs ?? defaultTimeoutMs);
  const startedAt = Date.now();
  const useBun = isBunExecutable(spec.cmd);
  if (useBun && overridesBunIsolation(spec.args)) {
    return {
      name: spec.name, cmd: spec.cmd, args: [...spec.args], exit_code: null, signal: null,
      timed_out: false, ok: false, duration_ms: 0,
      output_tail: 'verification command may not override bun isolation flags (--config/--env-file)',
    };
  }
  const spawnOpts = { cwd: worktreeDir, env, encoding: 'utf8' as const, timeout: timeoutMs, killSignal: 'SIGKILL' as const, maxBuffer: VERIFY_MAX_BUFFER };
  const r = useBun
    ? spawnSync(process.execPath, [...bunIsolationArgs(), ...spec.args], spawnOpts)
    : spawnSync(spec.cmd, spec.args, spawnOpts);
  const errCode = (r.error as NodeJS.ErrnoException | undefined)?.code;
  const timedOut = errCode === 'ETIMEDOUT' || (r.status === null && r.signal === 'SIGKILL' && Date.now() - startedAt >= timeoutMs - 50);
  const ok = r.status === 0 && !r.error && !timedOut;
  const errLine = r.error ? `spawn error: ${r.error.message}` : '';
  return {
    name: spec.name, cmd: spec.cmd, args: [...spec.args], exit_code: r.status, signal: r.signal ?? null,
    timed_out: timedOut, ok, duration_ms: Date.now() - startedAt,
    output_tail: trimOutputTail(r.stdout ?? '', [r.stderr ?? '', errLine].filter(Boolean).join('\n')),
  };
}

function readOptionalFile(file: string): string | null {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}

function dependencySignature(file: string): string {
  const raw = readOptionalFile(file);
  if (raw === null) return 'missing';
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return JSON.stringify(DEP_KEYS.map(k => parsed[k] ?? null));
  } catch { return 'invalid'; }
}

function linkWorktreeNodeModules(repoRoot: string, worktreeDir: string): { linked: boolean; drifted: string[]; error?: string } {
  const sourceModules = path.join(repoRoot, 'node_modules');
  const targetModules = path.join(worktreeDir, 'node_modules');
  if (!fs.existsSync(sourceModules) || fs.existsSync(targetModules)) return { linked: false, drifted: [] };
  const drifted: string[] = [];
  for (const lockfile of LOCKFILES) {
    if (readOptionalFile(path.join(repoRoot, lockfile)) !== readOptionalFile(path.join(worktreeDir, lockfile))) drifted.push(lockfile);
  }
  if (dependencySignature(path.join(repoRoot, 'package.json')) !== dependencySignature(path.join(worktreeDir, 'package.json'))) {
    drifted.push('package.json dependencies');
  }
  if (drifted.length > 0) return { linked: false, drifted };
  try {
    fs.symlinkSync(fs.realpathSync(sourceModules), targetModules, process.platform === 'win32' ? 'junction' : 'dir');
    return { linked: true, drifted: [] };
  } catch (e) { return { linked: false, drifted: [], error: (e as Error).message }; }
}

function unlinkIfSymlink(file: string): void {
  try { if (fs.lstatSync(file).isSymbolicLink()) fs.unlinkSync(file); } catch { /* already gone */ }
}

function applyMoveGuard(
  options: PreadmitOptions,
  candidate: PreadmitCandidate,
  result: PreadmitCandidateResult,
  stage: 'pre_verify' | 'post_verify' | 'final',
  label: string,
): boolean {
  const resolver = options.resolveRef ?? resolveGitCommitRef;
  let observedBase = options.baseRef ? resolver(options.repoRoot, options.baseRef) : result.base_sha;
  let observedHead = candidate.headRef ? resolver(options.repoRoot, candidate.headRef) : result.head_sha;
  const custom = options.revalidate?.({ candidate, stage, baseSha: result.base_sha, headSha: result.head_sha });
  if (custom) {
    if ('baseSha' in custom) observedBase = custom.baseSha ? normalizeHexSha(custom.baseSha) : null;
    if ('headSha' in custom) observedHead = custom.headSha ? normalizeHexSha(custom.headSha) : null;
  }
  result.observed_base_sha = observedBase;
  result.observed_head_sha = observedHead;
  if (observedHead !== result.head_sha) {
    result.verdict = 'head_moved';
    result.admissible = false;
    result.detail = `candidate head moved ${label} from ${result.head_sha.slice(0, 12)} to ${(observedHead ?? 'missing').slice(0, 12)}`;
    return true;
  }
  if (observedBase !== result.base_sha) {
    result.verdict = 'base_moved';
    result.admissible = false;
    result.detail = `base moved ${label} from ${result.base_sha.slice(0, 12)} to ${(observedBase ?? 'missing').slice(0, 12)}`;
    return true;
  }
  return false;
}

function buildOwnerHandoff(args: {
  candidate: PreadmitCandidate; reason: OwnerHandoffPayload['reason'];
  baseSha: string; headSha: string; mergeBaseSha: string | null; mergedTreeSha: string | null;
  behindCount: number | null; aheadCount: number | null;
  conflictingFiles?: string[]; conflictDetails?: ConflictDetail[]; conflictMessages?: string[];
  conflictSummary?: string; failedCommand?: VerificationCommandResult | null; driftedManifests?: string[];
}): OwnerHandoffPayload {
  const conflictingFiles = args.conflictingFiles ?? [];
  const driftedManifests = args.driftedManifests ?? [];
  const baseShort = args.baseSha.slice(0, 12);
  let conflictSummary = args.conflictSummary ?? '';
  let actionRequired: string;
  if (args.reason === 'semantic_conflict') {
    const fileList = conflictingFiles.length ? conflictingFiles.slice(0, 6).join(', ') : 'affected paths';
    actionRequired = `Rebase or merge base ${baseShort} locally, resolve conflicts in ${fileList}, rerun targeted tests, and push a fresh head commit.`;
  } else if (args.reason === 'dependency_drift') {
    conflictSummary = `Dependency manifests diverged from the checkout (${driftedManifests.join(', ')}).`;
    actionRequired = `Sync dependencies against base ${baseShort} (${driftedManifests.join(', ')}) and rerun verification before queue admission.`;
  } else {
    const cmdName = args.failedCommand?.name ?? 'verification';
    conflictSummary = `Clean 3-way merge onto ${baseShort} failed targeted verification (${cmdName}).`;
    actionRequired = `Merge base ${baseShort} locally, fix the failing check (${cmdName}), and push a verified head commit.`;
  }
  return {
    candidate_id: args.candidate.id, pr: args.candidate.pr ?? null, owner: args.candidate.owner ?? null,
    reason: args.reason, base_sha: args.baseSha, head_sha: args.headSha,
    merge_base_sha: args.mergeBaseSha, merged_tree_sha: args.mergedTreeSha,
    behind_count: args.behindCount, ahead_count: args.aheadCount,
    conflicting_files: conflictingFiles, conflict_details: args.conflictDetails ?? [],
    conflict_messages: args.conflictMessages ?? [], conflict_summary: conflictSummary,
    failed_command: args.failedCommand ?? null, drifted_manifests: driftedManifests, action_required: actionRequired,
  };
}

function makeBaseResult(options: PreadmitOptions, candidate: PreadmitCandidate, baseSha: string, headSha: string): PreadmitCandidateResult {
  return {
    candidate_id: candidate.id, pr: candidate.pr ?? null, owner: candidate.owner ?? null,
    base_ref: options.baseRef ?? null, base_sha: baseSha, head_ref: candidate.headRef ?? null, head_sha: headSha,
    observed_base_sha: baseSha, observed_head_sha: headSha, merge_base_sha: null, head_tree_sha: null,
    merged_tree_sha: null, behind_count: null, ahead_count: null, merge_classification: 'error',
    verdict: 'invalid_input', admissible: false, route_to_owner: false,
    conflicting_files: [], conflict_details: [], conflict_messages: [], conflict_summary: null,
    verification_runs: [], worktree_used: false, worktree_cleaned: true, owner_handoff: null, detail: '',
  };
}

function markOwnerFailure(
  candidate: PreadmitCandidate,
  result: PreadmitCandidateResult,
  reason: 'mechanical_test_failed' | 'dependency_drift',
  extra: { failedCommand?: VerificationCommandResult; driftedManifests?: string[]; detail: string },
): PreadmitCandidateResult {
  result.verdict = reason;
  result.admissible = false;
  result.route_to_owner = true;
  result.owner_handoff = buildOwnerHandoff({
    candidate, reason, baseSha: result.base_sha, headSha: result.head_sha,
    mergeBaseSha: result.merge_base_sha, mergedTreeSha: result.merged_tree_sha,
    behindCount: result.behind_count, aheadCount: result.ahead_count,
    failedCommand: extra.failedCommand, driftedManifests: extra.driftedManifests,
  });
  result.detail = extra.detail;
  return result;
}

function prepareIsolatedWorktree(repoRoot: string, worktreeDir: string, baseSha: string, mergedTreeSha: string): { ok: true } | { ok: false; created: boolean; detail: string } {
  const add = withWorktreeLock(repoRoot, () => gitRaw(repoRoot, ['worktree', 'add', '--detach', '--no-checkout', '-q', worktreeDir, baseSha]));
  if (!add.ok) return { ok: false, created: false, detail: `failed to create disposable worktree: ${add.err || add.out}` };
  const populate = gitRaw(worktreeDir, ['read-tree', '--reset', '-u', mergedTreeSha]);
  if (!populate.ok) return { ok: false, created: true, detail: `failed to materialize merged tree ${mergedTreeSha.slice(0, 12)}: ${populate.err}` };
  const wtHead = normalizeHexSha(gitRaw(worktreeDir, ['rev-parse', 'HEAD']).out);
  const wtTree = normalizeHexSha(gitRaw(worktreeDir, ['write-tree']).out);
  if (wtHead !== baseSha || wtTree !== mergedTreeSha) {
    return { ok: false, created: true, detail: `disposable worktree integrity mismatch (head=${wtHead ?? 'none'}, tree=${wtTree ?? 'none'})` };
  }
  return { ok: true };
}

function verifyWorktreeUnmutated(worktreeDir: string, baseSha: string, mergedTreeSha: string): VerificationCommandResult | null {
  const afterHead = normalizeHexSha(gitRaw(worktreeDir, ['rev-parse', 'HEAD']).out);
  const afterTree = normalizeHexSha(gitRaw(worktreeDir, ['write-tree']).out);
  const trackedDiff = gitRaw(worktreeDir, ['diff', '--name-only']).out;
  if (afterHead === baseSha && afterTree === mergedTreeSha && trackedDiff.length === 0) return null;
  return {
    name: 'worktree-integrity', cmd: 'git', args: ['diff', '--name-only'], exit_code: 1, signal: null,
    timed_out: false, ok: false, duration_ms: 0,
    output_tail: trackedDiff || `head=${afterHead ?? 'none'} tree=${afterTree ?? 'none'}`,
  };
}

function materializeAndVerify(
  options: PreadmitOptions,
  candidate: PreadmitCandidate,
  result: PreadmitCandidateResult,
  verifyCommands: VerifyCommandSpec[],
): PreadmitCandidateResult {
  const parentDir = options.worktreeParentDir ? path.resolve(options.worktreeParentDir) : os.tmpdir();
  fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  const scratchDir = fs.mkdtempSync(path.join(parentDir, 'gstack-preadmit-'));
  const worktreeDir = path.join(scratchDir, 'wt');
  const mergedTreeSha = result.merged_tree_sha!;
  let worktreeCreated = false;
  let linkedModules = false;

  try {
    const prep = prepareIsolatedWorktree(options.repoRoot, worktreeDir, result.base_sha, mergedTreeSha);
    if (!prep.ok) {
      worktreeCreated = prep.created;
      result.worktree_used = prep.created;
      result.verdict = 'worktree_error';
      result.detail = prep.detail;
      return result;
    }
    worktreeCreated = true;
    result.worktree_used = true;
    result.worktree_cleaned = false;
    if (applyMoveGuard(options, candidate, result, 'pre_verify', 'before verification')) return result;

    options.onBeforeVerify?.({ candidateId: candidate.id, worktreeDir, baseSha: result.base_sha, headSha: result.head_sha, mergedTreeSha });
    if (verifyCommands.length === 0) {
      if (applyMoveGuard(options, candidate, result, 'final', 'during disposable isolation')) return result;
      result.verdict = 'mechanical_clean';
      result.detail = `clean 3-way merge materialized at ${mergedTreeSha.slice(0, 12)}; configure verifyCommands to complete verification`;
      return result;
    }

    if (options.linkNodeModules !== false) {
      const link = linkWorktreeNodeModules(options.repoRoot, worktreeDir);
      if (link.drifted.length > 0) {
        return markOwnerFailure(candidate, result, 'dependency_drift', {
          driftedManifests: link.drifted,
          detail: `Dependency manifests diverged from the checkout (${link.drifted.join(', ')}).`,
        });
      }
      if (link.error) {
        result.verdict = 'worktree_error';
        result.detail = `failed to link node_modules into disposable worktree: ${link.error}`;
        return result;
      }
      linkedModules = link.linked;
    }

    const verifyEnv = buildVerifyEnv(scratchDir, options.extraEnv);
    const defaultTimeoutMs = clampTimeoutMs(options.defaultTimeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS);
    let failedRun: VerificationCommandResult | null = null;
    for (const cmd of verifyCommands) {
      const run = runVerifyCommand(worktreeDir, cmd, verifyEnv, defaultTimeoutMs);
      result.verification_runs.push(run);
      if (!run.ok) { failedRun = run; break; }
    }
    if (applyMoveGuard(options, candidate, result, 'post_verify', 'mid-check')) return result;
    if (failedRun) {
      const detail = failedRun.timed_out
        ? `verification command "${failedRun.name}" timed out after ${failedRun.duration_ms}ms`
        : `verification command "${failedRun.name}" exited ${failedRun.exit_code ?? failedRun.signal ?? 'error'}`;
      return markOwnerFailure(candidate, result, 'mechanical_test_failed', { failedCommand: failedRun, detail });
    }
    const integrityFailure = verifyWorktreeUnmutated(worktreeDir, result.base_sha, mergedTreeSha);
    if (integrityFailure) {
      return markOwnerFailure(candidate, result, 'mechanical_test_failed', {
        failedCommand: integrityFailure,
        detail: 'verification mutated tracked files or moved HEAD inside disposable worktree',
      });
    }
    result.verdict = 'mechanical_verified';
    result.admissible = true;
    result.detail = `verified clean 3-way merge onto ${result.base_sha.slice(0, 12)} (tree ${mergedTreeSha.slice(0, 12)}; ${result.verification_runs.length} check${result.verification_runs.length === 1 ? '' : 's'} passed)`;
    return result;
  } finally {
    if (linkedModules) unlinkIfSymlink(path.join(worktreeDir, 'node_modules'));
    if (worktreeCreated) { try { removeWorktree(options.repoRoot, worktreeDir); } catch { /* fallback below */ } }
    try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* checked below */ }
    result.worktree_cleaned = !fs.existsSync(worktreeDir) && !fs.existsSync(scratchDir);
  }
}

function evaluateCandidate(options: PreadmitOptions, candidate: PreadmitCandidate, baseSha: string): PreadmitCandidateResult {
  const headSha = normalizeHexSha(candidate.headSha);
  const result = makeBaseResult(options, candidate, baseSha, headSha ?? candidate.headSha);
  if (!headSha) {
    result.detail = `candidate ${candidate.id} headSha must be a pinned 40-hex commit SHA, got ${JSON.stringify(candidate.headSha)}`;
    return result;
  }
  const headCommit = gitRaw(options.repoRoot, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${headSha}^{commit}`]);
  if (!headCommit.ok || normalizeHexSha(headCommit.out) !== headSha) {
    result.detail = `candidate ${candidate.id} commit ${headSha} not found in repository`;
    return result;
  }
  if (applyMoveGuard(options, candidate, result, 'pre_verify', 'before merge-tree probe')) return result;

  result.head_tree_sha = normalizeHexSha(gitRaw(options.repoRoot, ['rev-parse', `${headSha}^{tree}`]).out);
  const mb = gitRaw(options.repoRoot, ['merge-base', baseSha, headSha]);
  result.merge_base_sha = mb.ok ? normalizeHexSha(mb.out) : null;
  const behind = gitRaw(options.repoRoot, ['rev-list', '--count', `${headSha}..${baseSha}`]);
  const ahead = gitRaw(options.repoRoot, ['rev-list', '--count', `${baseSha}..${headSha}`]);
  result.behind_count = behind.ok && /^\d+$/.test(behind.out) ? Number(behind.out) : null;
  result.ahead_count = ahead.ok && /^\d+$/.test(ahead.out) ? Number(ahead.out) : null;

  const mt = gitRaw(options.repoRoot, ['merge-tree', '--write-tree', '--name-only', '--messages', '-z', baseSha, headSha]);
  const parsed = parseMergeTreeOutput(mt.status, mt.rawOut, mt.err);
  result.merged_tree_sha = parsed.mergedTreeSha;

  if (!parsed.ok && parsed.conflict) {
    result.merge_classification = 'semantic_conflict';
    result.verdict = 'semantic_conflict';
    result.route_to_owner = true;
    result.conflicting_files = parsed.conflictingFiles;
    result.conflict_details = parsed.conflictDetails;
    result.conflict_messages = parsed.conflictMessages;
    result.conflict_summary = summarizeConflicts(parsed.conflictingFiles, parsed.conflictMessages, parsed.unrelatedHistories);
    result.owner_handoff = buildOwnerHandoff({
      candidate, reason: 'semantic_conflict', baseSha, headSha, mergeBaseSha: result.merge_base_sha,
      mergedTreeSha: null, behindCount: result.behind_count, aheadCount: result.ahead_count,
      conflictingFiles: parsed.conflictingFiles, conflictDetails: parsed.conflictDetails,
      conflictMessages: parsed.conflictMessages, conflictSummary: result.conflict_summary,
    });
    result.detail = result.conflict_summary;
    return result;
  }
  if (!parsed.ok || !parsed.mergedTreeSha) {
    result.verdict = 'worktree_error';
    result.detail = parsed.error ?? 'git merge-tree failed';
    return result;
  }
  if (result.behind_count === 0 && parsed.mergedTreeSha === result.head_tree_sha) {
    result.merge_classification = 'clean_current';
    if (applyMoveGuard(options, candidate, result, 'final', 'before emitting clean_current verdict')) return result;
    result.verdict = 'clean_current';
    result.admissible = true;
    result.detail = `0 commits behind base ${baseSha.slice(0, 12)}; tree ${parsed.mergedTreeSha.slice(0, 12)} matches head`;
    return result;
  }
  result.merge_classification = 'mechanical_clean';
  if ((options.mode ?? 'isolate') === 'detect') {
    if (applyMoveGuard(options, candidate, result, 'final', 'during detect scan')) return result;
    result.verdict = 'mechanical_clean';
    result.detail = `${result.behind_count ?? '?'} commit(s) behind base ${baseSha.slice(0, 12)}; clean merge-tree ${parsed.mergedTreeSha.slice(0, 12)} (unverified in detect mode)`;
    return result;
  }
  return materializeAndVerify(options, candidate, result, candidate.verifyCommands ?? options.verifyCommands ?? []);
}

function summarizeBatch(candidates: readonly PreadmitCandidateResult[]): PreadmitBatchSummary {
  const s: PreadmitBatchSummary = {
    total: candidates.length, admissible: 0, clean_current: 0, mechanical_verified: 0,
    mechanical_clean: 0, mechanical_test_failed: 0, semantic_conflict: 0,
    head_moved: 0, base_moved: 0, other_blocked: 0, route_to_owner: 0,
  };
  for (const c of candidates) {
    if (c.admissible) s.admissible += 1;
    if (c.route_to_owner) s.route_to_owner += 1;
    if (c.verdict === 'clean_current') s.clean_current += 1;
    else if (c.verdict === 'mechanical_verified') s.mechanical_verified += 1;
    else if (c.verdict === 'mechanical_clean') s.mechanical_clean += 1;
    else if (c.verdict === 'mechanical_test_failed') s.mechanical_test_failed += 1;
    else if (c.verdict === 'semantic_conflict') s.semantic_conflict += 1;
    else if (c.verdict === 'head_moved') s.head_moved += 1;
    else if (c.verdict === 'base_moved') s.base_moved += 1;
    else s.other_blocked += 1;
  }
  return s;
}

/** Run proactive conflict detection and optional disposable pre-admission isolation across candidates. */
export function preadmitCandidates(options: PreadmitOptions): PreadmitBatchReport {
  const mode = options.mode ?? 'isolate';
  const evaluatedAt = (options.now?.() ?? new Date()).toISOString();
  const repoRoot = resolveGitRepoRoot(options.repoRoot);
  if (!repoRoot) throw new Error(`not inside a git repository: ${options.repoRoot}`);
  const normalizedOptions: PreadmitOptions = { ...options, repoRoot };
  const resolver = normalizedOptions.resolveRef ?? resolveGitCommitRef;
  let baseSha: string | null = null;
  if (normalizedOptions.baseSha !== undefined) {
    baseSha = normalizeHexSha(normalizedOptions.baseSha);
    if (!baseSha) throw new Error(`baseSha must be a pinned 40-hex commit SHA, got ${JSON.stringify(normalizedOptions.baseSha)}`);
    const verifyBase = gitRaw(repoRoot, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${baseSha}^{commit}`]);
    if (!verifyBase.ok || normalizeHexSha(verifyBase.out) !== baseSha) throw new Error(`base commit ${baseSha} not found in ${repoRoot}`);
  } else if (normalizedOptions.baseRef) {
    baseSha = resolver(repoRoot, normalizedOptions.baseRef);
    if (!baseSha) throw new Error(`baseRef ${JSON.stringify(normalizedOptions.baseRef)} does not resolve to a commit in ${repoRoot}`);
  } else {
    throw new Error('preadmitCandidates requires baseSha or baseRef');
  }
  const results = normalizedOptions.candidates.map(candidate => evaluateCandidate(normalizedOptions, candidate, baseSha));
  const summary = summarizeBatch(results);
  return {
    schema_version: 1, mode, repo_root: repoRoot, base_ref: normalizedOptions.baseRef ?? null,
    base_sha: baseSha, evaluated_at: evaluatedAt,
    all_admissible: results.length > 0 && summary.admissible === results.length,
    summary, candidates: results,
  };
}

/** Convenience wrapper for evaluating one pinned candidate PR head. */
export function preadmitCandidate(
  options: Omit<PreadmitOptions, 'candidates'> & { candidate: PreadmitCandidate },
): PreadmitCandidateResult {
  const { candidate, ...rest } = options;
  return preadmitCandidates({ ...rest, candidates: [candidate] }).candidates[0]!;
}

/** Parse a compact CLI candidate spec: `<id>=<40-hex>[@<headRef>][#<owner>]`. */
export function parseCandidateSpec(spec: string): PreadmitCandidate {
  const eq = spec.indexOf('=');
  if (eq <= 0) throw new Error(`invalid candidate spec ${JSON.stringify(spec)}; expected <id>=<40-hex>[@<headRef>][#<owner>]`);
  const id = spec.slice(0, eq).trim();
  let rest = spec.slice(eq + 1).trim();
  let owner: string | undefined;
  const hash = rest.indexOf('#');
  if (hash >= 0) { owner = rest.slice(hash + 1).trim() || undefined; rest = rest.slice(0, hash); }
  let headRef: string | undefined;
  const at = rest.indexOf('@');
  if (at >= 0) { headRef = rest.slice(at + 1).trim() || undefined; rest = rest.slice(0, at); }
  const headSha = normalizeHexSha(rest);
  if (!id || !headSha) throw new Error(`invalid candidate spec ${JSON.stringify(spec)}; head SHA must be 40-hex`);
  const prMatch = /^(?:pr#?)?(\d+)$/i.exec(id);
  return { id, headSha, headRef, owner, ...(prMatch ? { pr: Number(prMatch[1]) } : {}) };
}

/** Format a compact, deterministic plain-text report for operator or automation stdout. */
export function formatPreadmitReport(report: PreadmitBatchReport): string {
  const lines = [
    `PREADMIT: mode=${report.mode} base=${report.base_sha.slice(0, 12)}${report.base_ref ? ` (${report.base_ref})` : ''} total=${report.summary.total} admissible=${report.summary.admissible} route_to_owner=${report.summary.route_to_owner}`,
  ];
  for (const c of report.candidates) {
    const parts = [
      `CANDIDATE: id=${c.candidate_id}`, `verdict=${c.verdict}`, `class=${c.merge_classification}`,
      `admissible=${c.admissible}`, `route_to_owner=${c.route_to_owner}`, `head=${c.head_sha.slice(0, 12)}`,
    ];
    if (c.behind_count !== null) parts.push(`behind=${c.behind_count}`);
    if (c.merged_tree_sha) parts.push(`merged_tree=${c.merged_tree_sha.slice(0, 12)}`);
    if (c.conflicting_files.length) parts.push(`conflicts=${c.conflicting_files.join(',')}`);
    lines.push(parts.join(' '));
    if (c.detail) lines.push(`  detail: ${c.detail}`);
  }
  return lines.join('\n') + '\n';
}
