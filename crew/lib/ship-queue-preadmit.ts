/**
 * Proactive conflict detection and disposable pre-admission isolation for the
 * merge queue.
 *
 * Strictly read-only on remotes and live branches: never runs `git push`,
 * `git branch -f`, `git merge`, or `gh pr merge`, and never modifies the
 * caller's checkout. Conflict probing runs in Git's object store via
 * `git merge-tree --write-tree --name-only --messages -z`, and mechanical
 * verification materializes a throwaway two-parent merge commit inside a fresh
 * detached clone that is unconditionally removed in `finally`.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  buildVerifyEnv,
  checkHostCheckoutBlocked,
  clampTimeoutMs,
  copyIsolatedNodeModules,
  DEFAULT_VERIFY_TIMEOUT_MS,
  formatTamperedDetail,
  gitRaw,
  prepareIsolatedClone,
  restorePermissionsRecursive,
  runGuardedVerifyCommands,
  runIsolatedMergeTree,
  snapshotWorktreeTrackedState,
  verifyWorktreeUnmutated,
} from './ship-queue-preadmit-isolation';

const HEX_SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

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
  revalidate?: (ctx: {
    candidate: PreadmitCandidate; stage: 'pre_verify' | 'post_verify' | 'final'; baseSha: string; headSha: string;
  }) => RefRevalidationResult | null | undefined;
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

export { checkHostCheckoutBlocked, checkoutTamperMarkerPath } from './ship-queue-preadmit-isolation';

export function normalizeHexSha(value: string): string | null {
  const trimmed = value.trim().toLowerCase();
  return HEX_SHA_RE.test(trimmed) ? trimmed : null;
}

function normalizeOptionalSha(value: string | null | undefined): string | null {
  return typeof value === 'string' ? normalizeHexSha(value) : null;
}

export function resolveGitCommitRef(repoRoot: string, ref: string): string | null {
  if (!ref || /[\0\r\n]/.test(ref) || ref.startsWith('-')) return null;
  if (checkHostCheckoutBlocked(repoRoot)) return null;
  const r = gitRaw(repoRoot, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]);
  return r.ok ? normalizeHexSha(r.out) : null;
}

export function resolveGitRepoRoot(cwd: string): string | null {
  if (checkHostCheckoutBlocked(cwd)) return null;
  const r = gitRaw(cwd, ['rev-parse', '--show-toplevel']);
  return r.ok && r.out ? path.resolve(r.out) : null;
}

function isShallowRepository(repoRoot: string): boolean {
  const r = gitRaw(repoRoot, ['rev-parse', '--is-shallow-repository']);
  return r.ok && r.out.trim() === 'true';
}

/** Parse `git merge-tree --write-tree --name-only --messages -z` output. */
export function parseMergeTreeOutput(status: number | null, stdout: string, stderr: string): ParsedMergeTree {
  const errText = stderr.trim();
  if (status !== 0 && status !== 1) {
    const unrelated = /unrelated histories/i.test(errText) || /unrelated histories/i.test(stdout);
    const msg = errText || 'refusing to merge unrelated histories';
    return {
      ok: false, conflict: unrelated, unrelatedHistories: unrelated, mergedTreeSha: null,
      conflictingFiles: [], conflictDetails: unrelated ? [{ paths: [], conflict_type: 'unrelated_histories', message: msg }] : [],
      conflictMessages: unrelated ? [msg] : [], infoMessages: [],
      error: errText || `git merge-tree exited ${status ?? 'error'}`,
    };
  }
  const tokens = stdout.split('\0');
  const mergedTreeSha = normalizeHexSha(tokens[0] ?? '');
  if (!mergedTreeSha) {
    return {
      ok: false, conflict: false, unrelatedHistories: false, mergedTreeSha: null,
      conflictingFiles: [], conflictDetails: [], conflictMessages: [], infoMessages: [],
      error: errText || 'git merge-tree returned an invalid tree SHA',
    };
  }
  const conflictingFiles: string[] = [];
  let idx = 1;
  while (idx < tokens.length && tokens[idx] !== '') {
    conflictingFiles.push(tokens[idx]!);
    idx += 1;
  }
  if (idx < tokens.length && tokens[idx] === '') idx += 1;

  const conflictDetails: ConflictDetail[] = [];
  const conflictMessages: string[] = [];
  const infoMessages: string[] = [];
  while (idx < tokens.length) {
    const countRaw = tokens[idx];
    if (!countRaw) break;
    const pathCount = Number(countRaw);
    if (!Number.isInteger(pathCount) || pathCount < 0) break;
    const paths = tokens.slice(idx + 1, idx + 1 + pathCount);
    const conflictType = tokens[idx + 1 + pathCount] ?? '';
    const message = (tokens[idx + 2 + pathCount] ?? '').trim();
    idx += 3 + pathCount;
    if (conflictType === 'Auto-merging' || conflictType.startsWith('Auto-')) {
      if (message) infoMessages.push(message);
    } else if (conflictType || message) {
      conflictDetails.push({ paths, conflict_type: conflictType || 'conflict', message });
      if (message) conflictMessages.push(message);
    }
  }
  const uniqueFiles = [...new Set([...conflictingFiles, ...conflictDetails.flatMap(d => d.paths)])].sort();
  return {
    ok: status === 0, conflict: status === 1, unrelatedHistories: false, mergedTreeSha,
    conflictingFiles: uniqueFiles, conflictDetails, conflictMessages, infoMessages, error: null,
  };
}

function summarizeConflicts(files: readonly string[], messages: readonly string[], unrelated: boolean): string {
  if (unrelated) return 'Candidate and base have unrelated git histories and cannot merge cleanly.';
  if (files.length === 0) return messages[0] ?? 'Semantic merge conflict detected by git merge-tree.';
  const shown = files.slice(0, 6).join(', ');
  const extra = files.length > 6 ? ` (+${files.length - 6} more)` : '';
  return `Merge conflict in ${files.length} file(s): ${shown}${extra}.`;
}

function applyMoveGuard(
  options: PreadmitOptions,
  candidate: PreadmitCandidate,
  result: PreadmitCandidateResult,
  stage: 'pre_verify' | 'post_verify' | 'final',
  label: string,
): boolean {
  const resolver = options.resolveRef ?? resolveGitCommitRef;
  let observedBase = options.baseRef ? normalizeOptionalSha(resolver(options.repoRoot, options.baseRef)) : result.base_sha;
  let observedHead = candidate.headRef ? normalizeOptionalSha(resolver(options.repoRoot, candidate.headRef)) : result.head_sha;
  const custom = options.revalidate?.({ candidate, stage, baseSha: result.base_sha, headSha: result.head_sha });
  if (custom) {
    if (custom.baseSha !== undefined) observedBase = normalizeOptionalSha(custom.baseSha);
    if (custom.headSha !== undefined) observedHead = normalizeOptionalSha(custom.headSha);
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

interface BatchState {
  tampered: boolean;
  tamperReason: string | null;
}

function materializeAndVerify(
  options: PreadmitOptions,
  candidate: PreadmitCandidate,
  result: PreadmitCandidateResult,
  verifyCommands: VerifyCommandSpec[],
  batchState: BatchState,
): PreadmitCandidateResult {
  const parentDir = options.worktreeParentDir ? path.resolve(options.worktreeParentDir) : os.tmpdir();
  let scratchDir: string;
  try {
    fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
    scratchDir = fs.mkdtempSync(path.join(parentDir, 'gstack-preadmit-'));
  } catch (e) {
    result.verdict = 'worktree_error';
    result.detail = `failed to create disposable isolation directory: ${(e as Error).message}`;
    return result;
  }
  const worktreeDir = path.join(scratchDir, 'wt');
  const mergedTreeSha = result.merged_tree_sha!;
  let skipCleanupChmod = false;

  try {
    const cloneEnv = buildVerifyEnv(scratchDir);
    const verifyEnv = options.extraEnv ? { ...cloneEnv, ...options.extraEnv } : cloneEnv;
    const prep = prepareIsolatedClone(
      options.repoRoot, scratchDir, worktreeDir,
      result.base_sha, result.head_sha, mergedTreeSha, cloneEnv, normalizeHexSha,
    );
    if (!prep.ok) {
      result.worktree_used = prep.created;
      result.verdict = 'worktree_error';
      result.detail = prep.detail;
      return result;
    }
    result.worktree_used = true;
    result.worktree_cleaned = false;
    if (applyMoveGuard(options, candidate, result, 'pre_verify', 'before verification')) return result;

    if (verifyCommands.length === 0) {
      if (applyMoveGuard(options, candidate, result, 'final', 'during disposable isolation')) return result;
      result.verdict = 'mechanical_clean';
      result.detail = `clean 3-way merge materialized at ${mergedTreeSha.slice(0, 12)}; configure verifyCommands to complete verification`;
      return result;
    }

    const preVerifySnapshot = snapshotWorktreeTrackedState(worktreeDir, mergedTreeSha, cloneEnv);
    if (!preVerifySnapshot.ok) {
      result.verdict = 'worktree_error';
      result.detail = preVerifySnapshot.detail;
      return result;
    }

    if (options.linkNodeModules !== false) {
      const copied = copyIsolatedNodeModules(options.repoRoot, worktreeDir, result.base_sha);
      if (copied.drifted.length > 0) {
        return markOwnerFailure(candidate, result, 'dependency_drift', {
          driftedManifests: copied.drifted,
          detail: `Dependency manifests diverged from the checkout (${copied.drifted.join(', ')}).`,
        });
      }
      if (copied.staleHost.length > 0) {
        result.verdict = 'worktree_error';
        result.admissible = false;
        result.route_to_owner = false;
        result.detail = `host checkout dependency manifests (${copied.staleHost.join(', ')}) are stale relative to base ${result.base_sha.slice(0, 12)}; sync the host checkout and reinstall node_modules`;
        return result;
      }
      if (copied.error) {
        result.verdict = 'worktree_error';
        result.detail = `failed to copy node_modules into disposable clone: ${copied.error}`;
        return result;
      }
    }

    const defaultTimeoutMs = clampTimeoutMs(options.defaultTimeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS);
    const exec = runGuardedVerifyCommands(
      options.repoRoot, worktreeDir, verifyCommands, verifyEnv, defaultTimeoutMs,
    );
    result.verification_runs.push(...exec.runs);
    if (exec.setupError) {
      result.verdict = 'worktree_error';
      result.detail = exec.setupError;
      return result;
    }
    if (exec.tamperedPaths.length > 0 || exec.straysRemaining) {
      batchState.tampered = true;
      if (exec.straysRemaining) skipCleanupChmod = true;
      const tamperDetail = exec.tamperedPaths.length > 0 ? formatTamperedDetail(options.repoRoot, exec.tamperedPaths) : '';
      const strayDetail = exec.straysRemaining
        ? 'verification command left stray child processes that could not be stopped; halted further git commands to protect host environment'
        : '';
      batchState.tamperReason = exec.straysRemaining && exec.tamperedPaths.length === 0
        ? 'left surviving stray child processes'
        : 'tampered with guarded host checkout paths';
      result.verdict = 'worktree_error';
      result.admissible = false;
      result.route_to_owner = false;
      result.owner_handoff = null;
      result.detail = [tamperDetail, strayDetail].filter(Boolean).join('; ');
      return result;
    }

    if (applyMoveGuard(options, candidate, result, 'post_verify', 'mid-check')) return result;
    if (exec.failedRun) {
      const detail = exec.failedRun.timed_out
        ? `verification command "${exec.failedRun.name}" timed out after ${exec.failedRun.duration_ms}ms`
        : `verification command "${exec.failedRun.name}" exited ${exec.failedRun.exit_code ?? exec.failedRun.signal ?? 'error'}`;
      return markOwnerFailure(candidate, result, 'mechanical_test_failed', { failedCommand: exec.failedRun, detail });
    }
    const integrityFailure = verifyWorktreeUnmutated(worktreeDir, prep.mergedCommitSha, preVerifySnapshot.entries);
    if (integrityFailure) {
      return markOwnerFailure(candidate, result, 'mechanical_test_failed', {
        failedCommand: integrityFailure,
        detail: `verification mutated tracked files or moved HEAD inside disposable clone (${integrityFailure.output_tail})`,
      });
    }
    if (applyMoveGuard(options, candidate, result, 'final', 'before emitting mechanical_verified verdict')) return result;
    result.verdict = 'mechanical_verified';
    result.admissible = true;
    result.detail = `verified merged tree ${mergedTreeSha.slice(0, 12)} against base ${result.base_sha.slice(0, 12)} (${verifyCommands.length} command(s) passed)`;
    return result;
  } finally {
    try {
      if (!skipCleanupChmod) restorePermissionsRecursive(scratchDir);
      fs.rmSync(scratchDir, { recursive: true, force: true });
    } catch { /* reported below */ }
    result.worktree_cleaned = !fs.existsSync(scratchDir);
    if (!result.worktree_cleaned && result.admissible) {
      result.admissible = false;
      result.verdict = 'worktree_error';
      result.detail = 'disposable isolation directory could not be cleaned up';
    }
  }
}

function evaluateCandidate(options: PreadmitOptions, candidate: PreadmitCandidate, baseSha: string, batchState: BatchState): PreadmitCandidateResult {
  const headSha = normalizeHexSha(candidate.headSha);
  const result = makeBaseResult(options, candidate, baseSha, headSha ?? candidate.headSha);
  if (!headSha) {
    result.detail = `candidate headSha must be a pinned 40-hex commit SHA, got ${JSON.stringify(candidate.headSha)}`;
    return result;
  }
  const verifyHead = gitRaw(options.repoRoot, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${headSha}^{commit}`]);
  if (!verifyHead.ok || normalizeHexSha(verifyHead.out) !== headSha) {
    result.detail = `candidate commit ${headSha} not found in ${options.repoRoot}`;
    return result;
  }
  if (applyMoveGuard(options, candidate, result, 'pre_verify', 'before merge-tree probe')) return result;

  const headTreeRes = gitRaw(options.repoRoot, ['rev-parse', '--verify', '--quiet', `${headSha}^{tree}`]);
  result.head_tree_sha = headTreeRes.ok ? normalizeHexSha(headTreeRes.out) : null;
  const mbRes = gitRaw(options.repoRoot, ['merge-base', baseSha, headSha]);
  result.merge_base_sha = mbRes.ok ? normalizeHexSha(mbRes.out) : null;
  const countsRes = gitRaw(options.repoRoot, ['rev-list', '--left-right', '--count', `${baseSha}...${headSha}`]);
  if (countsRes.ok) {
    const [behindStr, aheadStr] = countsRes.out.trim().split(/\s+/);
    const behind = Number(behindStr);
    const ahead = Number(aheadStr);
    if (Number.isInteger(behind) && Number.isInteger(ahead)) {
      result.behind_count = behind;
      result.ahead_count = ahead;
    }
  }

  const mt = runIsolatedMergeTree(options.repoRoot, baseSha, headSha);
  const parsed = parseMergeTreeOutput(mt.status, mt.rawOut, mt.err);
  result.merged_tree_sha = parsed.mergedTreeSha;

  if (parsed.unrelatedHistories && isShallowRepository(options.repoRoot)) {
    result.merge_classification = 'error';
    result.verdict = 'worktree_error';
    result.route_to_owner = false;
    result.detail = 'cannot evaluate merge-tree in a shallow clone (common ancestor outside fetch depth)';
    return result;
  }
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
  return materializeAndVerify(options, candidate, result, candidate.verifyCommands ?? options.verifyCommands ?? [], batchState);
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

function isPassingBatchVerdict(c: PreadmitCandidateResult): boolean {
  return c.admissible || c.verdict === 'mechanical_clean';
}

function finalizeBatchVerdicts(
  options: PreadmitOptions,
  baseSha: string,
  resolver: (repoRoot: string, ref: string) => string | null,
  results: PreadmitCandidateResult[],
  batchState: BatchState,
): void {
  if (batchState.tampered) {
    const reason = batchState.tamperReason ?? 'tampered with guarded host checkout paths';
    for (const c of results) {
      if (isPassingBatchVerdict(c)) {
        c.verdict = 'worktree_error';
        c.admissible = false;
        c.route_to_owner = false;
        c.owner_handoff = null;
        c.detail = `invalidated because a later verification in this batch ${reason}`;
      }
    }
    return;
  }

  let movedBaseTo: string | null | undefined;
  for (const c of results) {
    if (c.verdict === 'base_moved' || c.observed_base_sha !== baseSha) {
      movedBaseTo = c.observed_base_sha;
    }
  }
  if (movedBaseTo === undefined && results.some(isPassingBatchVerdict)) {
    if (options.baseRef) {
      const finalBase = normalizeOptionalSha(resolver(options.repoRoot, options.baseRef));
      if (finalBase !== baseSha) movedBaseTo = finalBase;
    }
    if (movedBaseTo === undefined) {
      for (let i = 0; i < results.length; i += 1) {
        const c = results[i]!;
        if (!isPassingBatchVerdict(c)) continue;
        let obsHead = c.head_ref ? normalizeOptionalSha(resolver(options.repoRoot, c.head_ref)) : c.head_sha;
        const custom = options.revalidate?.({
          candidate: options.candidates[i]!,
          stage: 'final',
          baseSha,
          headSha: c.head_sha,
        });
        if (custom?.baseSha !== undefined) {
          const obsBase = normalizeOptionalSha(custom.baseSha);
          if (obsBase !== baseSha) {
            movedBaseTo = obsBase;
            break;
          }
        }
        if (custom?.headSha !== undefined) obsHead = normalizeOptionalSha(custom.headSha);
        if (obsHead !== c.head_sha) {
          c.verdict = 'head_moved';
          c.admissible = false;
          c.route_to_owner = false;
          c.owner_handoff = null;
          c.observed_head_sha = obsHead;
          c.detail = `candidate head moved during batch evaluation from ${c.head_sha.slice(0, 12)} to ${(obsHead ?? 'missing').slice(0, 12)}`;
        }
      }
    }
  }
  if (movedBaseTo !== undefined) {
    for (const c of results) {
      if (isPassingBatchVerdict(c)) {
        c.verdict = 'base_moved';
        c.admissible = false;
        c.route_to_owner = false;
        c.owner_handoff = null;
        c.observed_base_sha = movedBaseTo;
        c.detail = `base moved during batch evaluation from ${baseSha.slice(0, 12)} to ${(movedBaseTo ?? 'missing').slice(0, 12)}`;
      }
    }
  }
}

/**
 * Run proactive conflict detection and optional disposable pre-admission
 * isolation across candidates. Note: on Linux, isolate mode with verifyCommands
 * sets PR_SET_DUMPABLE=0 and PR_SET_CHILD_SUBREAPER=1 on the calling process
 * and kills direct child strays; long-lived controllers managing sibling
 * subprocesses should invoke crew/bin/gstack-ship-preadmit in a child process.
 */
export function preadmitCandidates(options: PreadmitOptions): PreadmitBatchReport {
  const blocked = checkHostCheckoutBlocked(options.repoRoot);
  if (blocked) throw new Error(blocked);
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
    baseSha = normalizeOptionalSha(resolver(repoRoot, normalizedOptions.baseRef));
    if (!baseSha) throw new Error(`baseRef ${JSON.stringify(normalizedOptions.baseRef)} does not resolve to a commit in ${repoRoot}`);
  } else {
    throw new Error('preadmitCandidates requires baseSha or baseRef');
  }

  const batchState: BatchState = { tampered: false, tamperReason: null };
  const results: PreadmitCandidateResult[] = [];
  for (const candidate of normalizedOptions.candidates) {
    if (batchState.tampered) {
      const skipped = makeBaseResult(normalizedOptions, candidate, baseSha, normalizeHexSha(candidate.headSha) ?? candidate.headSha);
      skipped.verdict = 'worktree_error';
      skipped.detail = `skipped because an earlier verification ${batchState.tamperReason ?? 'tampered with guarded host checkout paths'}`;
      results.push(skipped);
      continue;
    }
    results.push(evaluateCandidate(normalizedOptions, candidate, baseSha, batchState));
  }

  finalizeBatchVerdicts(normalizedOptions, baseSha, resolver, results, batchState);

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

function sanitizeReportField(value: string): string {
  return value
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\0/g, '\\0')
    .replace(/[\x01-\x1f\x7f]/g, ch => `\\x${ch.charCodeAt(0).toString(16).padStart(2, '0')}`);
}

/** Format a compact, deterministic plain-text report for operator or automation stdout. */
export function formatPreadmitReport(report: PreadmitBatchReport): string {
  const safeBaseRef = report.base_ref ? sanitizeReportField(report.base_ref) : null;
  const safeBaseSha = sanitizeReportField(report.base_sha.slice(0, 12));
  const lines = [
    `PREADMIT: mode=${report.mode} base=${safeBaseSha}${safeBaseRef ? ` (${safeBaseRef})` : ''} total=${report.summary.total} admissible=${report.summary.admissible} route_to_owner=${report.summary.route_to_owner}`,
  ];
  for (const c of report.candidates) {
    const parts = [
      `CANDIDATE: id=${sanitizeReportField(c.candidate_id)}`, `verdict=${c.verdict}`, `class=${c.merge_classification}`,
      `admissible=${c.admissible}`, `route_to_owner=${c.route_to_owner}`, `head=${sanitizeReportField(c.head_sha.slice(0, 12))}`,
    ];
    if (c.behind_count !== null) parts.push(`behind=${c.behind_count}`);
    if (c.merged_tree_sha) parts.push(`merged_tree=${sanitizeReportField(c.merged_tree_sha.slice(0, 12))}`);
    if (c.conflicting_files.length) parts.push(`conflicts=${c.conflicting_files.map(sanitizeReportField).join(',')}`);
    lines.push(parts.join(' '));
    if (c.detail) lines.push(`  detail: ${sanitizeReportField(c.detail)}`);
  }
  return lines.join('\n') + '\n';
}
