/**
 * crew-local-runner — high-level orchestration for Phase 1 local lanes:
 * start, resume, status, stop, clean, and parallel manifest `run`.
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { scriptInvocation } from '../../lib/script-invocation';
import { settle } from '../../lib/spend-ledger';
import { buildLaunchSpec, validateBashAllowPattern } from './crew-local-policy';
import { laneWorstCaseSpendUsd, scanLogFileFromOffset } from './crew-local-spend';
import {
  attemptKey,
  buildStatusViews,
  inspectWorktreeGit,
  isProcessAlive,
  mutateCrewState,
  readCrewState,
  reconcileCrewState,
} from './crew-local-state';
import { executePreparedLane, terminateProcessGroup } from './crew-local-supervise';
import {
  CrewValidationError,
  DEFAULT_CONCURRENCY,
  DEFAULT_SPEND_CAP_USD,
  DEFAULT_TIMEOUT_SECONDS,
  MAX_CONCURRENCY,
  isActiveStatus,
  laneLogPath,
  spendFilePath,
  validateBranchName,
  validateCaps,
  validateHarness,
  validateLaneId,
  validateModelId,
  worktreesRootPath,
  type LaneManifestEntry,
  type LaneRecord,
  type LaneResumeOptions,
  type LaneRunResult,
  type LaneStartOptions,
  type LaneStatusView,
} from './crew-local-types';
import {
  assertNoPlannedConflicts,
  branchExists,
  createLaneWorktree,
  detectBaseBranch,
  ensureResumeWorktree,
  isProtectedBranch,
  plannedPatternsOverlap,
  removeLaneWorktree,
} from './crew-local-worktree';

export function defaultCrewBinPath(): string {
  return path.resolve(import.meta.dir, '..', 'bin', 'gstack-crew');
}

function spawnDetachedSupervisor(opts: {
  crewBinPath: string;
  repoRoot: string;
  stateDir: string;
  laneId: string;
  base: string;
  env?: NodeJS.ProcessEnv;
}): number | null {
  const inv = scriptInvocation(opts.crewBinPath, [
    '_supervise',
    '--lane', opts.laneId,
    '--repo', opts.repoRoot,
    '--state-dir', opts.stateDir,
    '--base', opts.base,
  ]);
  if (!inv.ok) {
    throw new CrewValidationError('SUPERVISOR_SPAWN_FAILED', `cannot invoke ${opts.crewBinPath}: ${inv.error}`);
  }
  const child = spawn(inv.cmd, inv.argv, {
    cwd: opts.repoRoot,
    env: opts.env ?? process.env,
    stdio: 'ignore',
    detached: true,
  });
  child.unref();
  return child.pid ?? null;
}

/** Create an isolated worktree + durable lane record and launch the local worker. */
export async function startLane(opts: LaneStartOptions): Promise<LaneRunResult> {
  const id = validateLaneId(opts.id);
  const harness = validateHarness(opts.harness);
  const prompt = opts.prompt.trim();
  if (!prompt) throw new CrewValidationError('EMPTY_PROMPT', 'lane prompt must be non-empty');
  const caps = validateCaps(
    opts.spendCapUsd ?? DEFAULT_SPEND_CAP_USD,
    opts.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS,
  );
  const model = validateModelId(opts.model);
  const planned = (opts.planned ?? []).map((p) => p.trim()).filter(Boolean);
  const allowBash = (opts.allowBash ?? []).map((p) => p.trim()).filter(Boolean);
  for (const pat of allowBash) validateBashAllowPattern(pat);

  const repoRoot = path.resolve(opts.repoRoot);
  const stateDir = path.resolve(opts.stateDir);
  const base = opts.base?.trim() || detectBaseBranch(repoRoot);
  const branch = validateBranchName(opts.branch?.trim() || `crew-local/${id}`);
  if (isProtectedBranch(branch, base)) {
    throw new CrewValidationError(
      'BRANCH_PROTECTED',
      `lane branch ${JSON.stringify(branch)} cannot match base/protected branch ${JSON.stringify(base)}`,
    );
  }
  const worktreePath = path.join(worktreesRootPath(stateDir), id);

  // Pre-validate launch spec (binary presence, worktree path safety, allowlist) before mutating state/git.
  buildLaunchSpec({
    harness,
    laneId: id,
    worktree: worktreePath,
    branch,
    planned,
    prompt,
    spendCapUsd: caps.spendCapUsd,
    model,
    allowBash,
    env: opts.env,
  });

  reconcileCrewState(stateDir, repoRoot, base);

  const now = new Date().toISOString();
  const initialRecord: LaneRecord = {
    id,
    harness,
    model,
    branch,
    base,
    worktree: path.resolve(worktreePath),
    planned,
    prompt,
    allow_bash: allowBash,
    spend_cap_usd: caps.spendCapUsd,
    spent_usd: 0,
    spend_unknown: false,
    timeout_seconds: caps.timeoutSeconds,
    status: 'starting',
    stop_reason: null,
    stop_detail: null,
    pid: null,
    pgid: null,
    supervisor_pid: null,
    starting_owner_pid: process.pid,
    session_id: null,
    attempts: 0,
    attempt_prior_spent_usd: 0,
    attempt_log_offset: 0,
    log_file: laneLogPath(stateDir, id),
    pr: null,
    head_sha: null,
    created_at: now,
    started_at: null,
    updated_at: now,
    stopped_at: null,
    exit_code: null,
  };

  // Atomically check lane uniqueness, branch uniqueness, and planned-file conflicts, then reserve the lane slot.
  mutateCrewState(stateDir, repoRoot, base, (s) => {
    if (s.lanes[id]) {
      throw new CrewValidationError(
        'LANE_EXISTS',
        `lane ${JSON.stringify(id)} already exists (status: ${s.lanes[id]!.status}); use 'resume' or 'clean'`,
      );
    }
    const branchHolder = Object.values(s.lanes).find((l) => l.status !== 'landed' && l.branch === branch);
    if (branchHolder) {
      throw new CrewValidationError(
        'BRANCH_EXISTS',
        `branch ${JSON.stringify(branch)} is already claimed by lane ${branchHolder.id}`,
      );
    }
    assertNoPlannedConflicts(repoRoot, base, planned, s.lanes);
    s.lanes[id] = initialRecord;
  });

  try {
    const wt = createLaneWorktree(repoRoot, worktreePath, branch, base);
    mutateCrewState(stateDir, repoRoot, base, (s) => {
      const rec = s.lanes[id];
      if (!rec) return;
      rec.worktree = wt.worktree;
      rec.head_sha = wt.head_sha || null;
      rec.updated_at = new Date().toISOString();
    });
  } catch (err) {
    mutateCrewState(stateDir, repoRoot, base, (s) => {
      delete s.lanes[id];
    });
    throw err;
  }

  if (opts.detach) {
    const supPid = spawnDetachedSupervisor({
      crewBinPath: opts.crewBinPath ?? defaultCrewBinPath(),
      repoRoot,
      stateDir,
      laneId: id,
      base,
      env: opts.env,
    });
    const lane = mutateCrewState(stateDir, repoRoot, base, (s) => {
      const rec = s.lanes[id]!;
      rec.supervisor_pid = supPid;
      rec.starting_owner_pid = null;
      rec.updated_at = new Date().toISOString();
      return { ...rec };
    });
    return { lane, exit_code: null, stopped_by_cap: false, detached: true };
  }

  return executePreparedLane({
    repoRoot,
    stateDir,
    base,
    laneId: id,
    env: opts.env,
    graceMs: opts.graceMs,
  });
}

/** Resume a crashed, stopped, failed or completed lane in its preserved worktree. */
export async function resumeLane(opts: LaneResumeOptions): Promise<LaneRunResult> {
  const id = validateLaneId(opts.id);
  const repoRoot = path.resolve(opts.repoRoot);
  const stateDir = path.resolve(opts.stateDir);
  const base = detectBaseBranch(repoRoot);
  reconcileCrewState(stateDir, repoRoot, base);

  let prevSnapshot: LaneRecord | null = null;
  const prepared = mutateCrewState(stateDir, repoRoot, base, (s) => {
    const rec = s.lanes[id];
    if (!rec) throw new CrewValidationError('LANE_NOT_FOUND', `unknown lane ${JSON.stringify(id)}`);
    if (isActiveStatus(rec.status)) {
      throw new CrewValidationError('LANE_ALREADY_RUNNING', `lane ${id} is already running (pid ${rec.pid ?? 'unknown'})`);
    }
    const caps = validateCaps(
      opts.spendCapUsd ?? rec.spend_cap_usd,
      opts.timeoutSeconds ?? rec.timeout_seconds,
    );
    const worstCase = laneWorstCaseSpendUsd(stateDir, rec);
    if (worstCase >= caps.spendCapUsd) {
      throw new CrewValidationError(
        'SPEND_CAP_REACHED',
        `lane ${id} has already spent $${worstCase.toFixed(4)} (including any unknown spend) against --spend-cap $${caps.spendCapUsd.toFixed(4)}; pass a higher --spend-cap to resume`,
      );
    }
    prevSnapshot = { ...rec };
    rec.spend_cap_usd = caps.spendCapUsd;
    rec.timeout_seconds = caps.timeoutSeconds;
    if (opts.prompt?.trim()) rec.prompt = opts.prompt.trim();
    if (opts.freshSession) rec.session_id = null;
    rec.status = 'starting';
    rec.starting_owner_pid = process.pid;
    rec.supervisor_pid = null;
    rec.stop_reason = null;
    rec.stop_detail = null;
    rec.stopped_at = null;
    rec.exit_code = null;
    rec.updated_at = new Date().toISOString();
    return { ...rec };
  });

  try {
    const wt = ensureResumeWorktree(repoRoot, prepared.worktree, prepared.branch, prepared.base);
    mutateCrewState(stateDir, repoRoot, prepared.base, (s) => {
      const rec = s.lanes[id];
      if (!rec) return;
      rec.worktree = wt.worktree;
      rec.head_sha = wt.head_sha ?? rec.head_sha;
      rec.updated_at = new Date().toISOString();
    });
  } catch (err) {
    if (prevSnapshot) {
      mutateCrewState(stateDir, repoRoot, prepared.base, (s) => {
        s.lanes[id] = prevSnapshot!;
      });
    }
    throw err;
  }

  if (opts.detach) {
    const supPid = spawnDetachedSupervisor({
      crewBinPath: opts.crewBinPath ?? defaultCrewBinPath(),
      repoRoot,
      stateDir,
      laneId: id,
      base: prepared.base,
      env: opts.env,
    });
    const lane = mutateCrewState(stateDir, repoRoot, prepared.base, (s) => {
      const rec = s.lanes[id]!;
      rec.supervisor_pid = supPid;
      rec.starting_owner_pid = null;
      rec.updated_at = new Date().toISOString();
      return { ...rec };
    });
    return { lane, exit_code: null, stopped_by_cap: false, detached: true };
  }

  return executePreparedLane({
    repoRoot,
    stateDir,
    base: prepared.base,
    laneId: id,
    env: opts.env,
    graceMs: opts.graceMs,
  });
}

/** Stop one active lane or all active lanes cleanly, settling only the current attempt's spend. */
export async function stopLanes(opts: {
  repoRoot: string;
  stateDir: string;
  laneId?: string;
  all?: boolean;
  graceMs?: number;
}): Promise<{ stopped: LaneRecord[] }> {
  const repoRoot = path.resolve(opts.repoRoot);
  const stateDir = path.resolve(opts.stateDir);
  const base = detectBaseBranch(repoRoot);
  const { state } = reconcileCrewState(stateDir, repoRoot, base);

  if (!opts.laneId && !opts.all) {
    throw new CrewValidationError('TARGET_REQUIRED', 'pass --lane <id> or --all to stop');
  }
  const targets = opts.laneId
    ? (state.lanes[opts.laneId] ? [state.lanes[opts.laneId]!] : [])
    : Object.values(state.lanes).filter((l) => isActiveStatus(l.status));

  if (opts.laneId && targets.length === 0) {
    throw new CrewValidationError('LANE_NOT_FOUND', `unknown lane ${JSON.stringify(opts.laneId)}`);
  }

  const stopped: LaneRecord[] = [];
  for (const lane of targets) {
    // Kill supervisor first so it cannot spawn a fresh child after we read pid.
    if (lane.supervisor_pid && isProcessAlive(lane.supervisor_pid)) {
      await terminateProcessGroup(lane.supervisor_pid, null, opts.graceMs);
    }
    // Re-read state.json to pick up any worker pid/pgid written right before supervisor exited.
    const latest = readCrewState(stateDir, repoRoot, base).lanes[lane.id] ?? lane;
    await terminateProcessGroup(latest.pid, latest.pgid, opts.graceMs);

    const offset = typeof latest.attempt_log_offset === 'number' ? latest.attempt_log_offset : 0;
    const prior = typeof latest.attempt_prior_spent_usd === 'number' ? latest.attempt_prior_spent_usd : latest.spent_usd;
    const logSummary = scanLogFileFromOffset(latest.harness, latest.log_file, offset, prior, latest.model);

    const now = new Date().toISOString();
    const updated = mutateCrewState(stateDir, repoRoot, base, (s) => {
      const rec = s.lanes[lane.id]!;
      rec.spent_usd = Math.round(Math.max(rec.spent_usd, logSummary.totalUsd) * 1e6) / 1e6;
      if (!logSummary.hasUsage) rec.spend_unknown = true;
      rec.session_id = logSummary.sessionId ?? rec.session_id;
      rec.status = 'stopped';
      rec.stop_reason = 'stopped';
      rec.stop_detail = 'stopped by user';
      rec.pid = null;
      rec.pgid = null;
      rec.supervisor_pid = null;
      rec.starting_owner_pid = null;
      rec.stopped_at = now;
      rec.updated_at = now;
      return { ...rec };
    });

    if (updated.attempts > 0) {
      try {
        settle(
          spendFilePath(stateDir),
          attemptKey(updated.id, updated.attempts),
          logSummary.hasUsage ? logSummary.attemptUsd : 'unknown',
        );
      } catch {
        // Already settled.
      }
    }
    stopped.push(updated);
  }
  return { stopped };
}

/**
 * Remove completed/landed worktrees and state entries.
 * `--finished` cleans ONLY `completed` and `landed` lanes (preserving crashed/stopped/failed
 * lanes for recovery), and dirty worktrees are refused unless `force: true`.
 */
export function cleanLanes(opts: {
  repoRoot: string;
  stateDir: string;
  laneId?: string;
  finished?: boolean;
  deleteBranch?: boolean;
  force?: boolean;
}): { cleaned: string[] } {
  const repoRoot = path.resolve(opts.repoRoot);
  const stateDir = path.resolve(opts.stateDir);
  const base = detectBaseBranch(repoRoot);
  const { state } = reconcileCrewState(stateDir, repoRoot, base);

  if (!opts.laneId && !opts.finished) {
    throw new CrewValidationError('TARGET_REQUIRED', 'pass --lane <id> or --finished to clean');
  }
  const targets = opts.laneId
    ? (state.lanes[opts.laneId] ? [state.lanes[opts.laneId]!] : [])
    : Object.values(state.lanes).filter((l) => l.status === 'completed' || l.status === 'landed');

  if (opts.laneId && targets.length === 0) {
    throw new CrewValidationError('LANE_NOT_FOUND', `unknown lane ${JSON.stringify(opts.laneId)}`);
  }

  for (const lane of targets) {
    if (isActiveStatus(lane.status)) {
      throw new CrewValidationError('LANE_RUNNING', `lane ${lane.id} is still running; stop it before cleaning`);
    }
    const info = inspectWorktreeGit(lane.worktree);
    if (info.dirty && !opts.force) {
      throw new CrewValidationError(
        'WORKTREE_DIRTY',
        `lane ${lane.id} worktree has uncommitted changes at ${lane.worktree}; commit, stash, or pass --force to discard`,
      );
    }
  }

  const cleaned: string[] = [];
  for (const lane of targets) {
    removeLaneWorktree(repoRoot, lane.worktree, lane.branch, {
      deleteBranch: opts.deleteBranch ?? false,
      force: opts.force ?? false,
    });
    cleaned.push(lane.id);
  }
  mutateCrewState(stateDir, repoRoot, base, (s) => {
    for (const id of cleaned) delete s.lanes[id];
  });
  return { cleaned };
}

function prevalidateManifest(
  repoRoot: string,
  stateDir: string,
  base: string,
  entries: readonly LaneManifestEntry[],
  env?: NodeJS.ProcessEnv,
): void {
  const { state } = reconcileCrewState(stateDir, repoRoot, base);
  const seenIds = new Set<string>();
  const seenBranches = new Set<string>();
  const normalized: Array<{ id: string; branch: string; planned: string[] }> = [];

  for (const entry of entries) {
    const id = validateLaneId(entry.lane);
    if (seenIds.has(id)) throw new CrewValidationError('DUPLICATE_LANE_ID', `manifest contains duplicate lane ${JSON.stringify(id)}`);
    if (state.lanes[id]) throw new CrewValidationError('LANE_EXISTS', `lane ${JSON.stringify(id)} already exists (status: ${state.lanes[id]!.status})`);
    seenIds.add(id);

    const harness = validateHarness(entry.harness);
    const prompt = (entry.prompt ?? '').trim();
    if (!prompt) throw new CrewValidationError('EMPTY_PROMPT', `manifest lane ${id} has an empty prompt`);
    const caps = validateCaps(entry.spend_cap ?? DEFAULT_SPEND_CAP_USD, entry.timeout ?? DEFAULT_TIMEOUT_SECONDS);
    const model = validateModelId(entry.model);
    const branch = validateBranchName(entry.branch?.trim() || `crew-local/${id}`);
    if (isProtectedBranch(branch, base)) {
      throw new CrewValidationError('BRANCH_PROTECTED', `manifest lane ${id} branch ${JSON.stringify(branch)} cannot match ${JSON.stringify(base)}`);
    }
    if (seenBranches.has(branch)) throw new CrewValidationError('DUPLICATE_BRANCH', `manifest contains duplicate branch ${JSON.stringify(branch)}`);
    if (branchExists(repoRoot, branch) || Object.values(state.lanes).some((l) => l.status !== 'landed' && l.branch === branch)) {
      throw new CrewValidationError('BRANCH_EXISTS', `branch ${JSON.stringify(branch)} already exists`);
    }
    seenBranches.add(branch);

    const planned = (entry.planned ?? []).map((p) => p.trim()).filter(Boolean);
    const allowBash = (entry.allow_bash ?? []).map((p) => p.trim()).filter(Boolean);
    for (const pat of allowBash) validateBashAllowPattern(pat);

    assertNoPlannedConflicts(repoRoot, base, planned, state.lanes);
    for (const prev of normalized) {
      for (const p of planned) {
        for (const pp of prev.planned) {
          if (plannedPatternsOverlap(p, pp)) {
            throw new CrewValidationError(
              'LANE_CONFLICT',
              `manifest lanes ${prev.id} (${pp}) and ${id} (${p}) have overlapping planned files`,
            );
          }
        }
      }
    }

    buildLaunchSpec({
      harness,
      laneId: id,
      worktree: path.join(worktreesRootPath(stateDir), id),
      branch,
      planned,
      prompt,
      spendCapUsd: caps.spendCapUsd,
      model,
      allowBash,
      env,
    });
    normalized.push({ id, branch, planned });
  }
}

/** Run a batch of manifest lanes in parallel up to `concurrency`, failing fast with cleanup on launch errors. */
export async function runParallelLanes(opts: {
  repoRoot: string;
  stateDir: string;
  entries: LaneManifestEntry[];
  base?: string;
  concurrency?: number;
  env?: NodeJS.ProcessEnv;
  graceMs?: number;
}): Promise<LaneRunResult[]> {
  if (opts.entries.length === 0) {
    throw new CrewValidationError('EMPTY_MANIFEST', 'manifest contains no lanes');
  }
  const concurrency = Math.floor(opts.concurrency ?? DEFAULT_CONCURRENCY);
  if (!Number.isFinite(concurrency) || concurrency < 1 || concurrency > MAX_CONCURRENCY) {
    throw new CrewValidationError('INVALID_CONCURRENCY', `--concurrency must be between 1 and ${MAX_CONCURRENCY}`);
  }

  const repoRoot = path.resolve(opts.repoRoot);
  const stateDir = path.resolve(opts.stateDir);
  const base = opts.base?.trim() || detectBaseBranch(repoRoot);
  prevalidateManifest(repoRoot, stateDir, base, opts.entries, opts.env);

  const results: Array<LaneRunResult | undefined> = new Array(opts.entries.length);
  const launchedIds: string[] = [];
  let aborted = false;
  let firstError: unknown = null;
  let nextIdx = 0;

  const worker = async () => {
    while (!aborted) {
      const idx = nextIdx++;
      if (idx >= opts.entries.length) return;
      const entry = opts.entries[idx]!;
      launchedIds.push(entry.lane);
      try {
        results[idx] = await startLane({
          repoRoot,
          stateDir,
          id: entry.lane,
          harness: entry.harness,
          prompt: entry.prompt,
          planned: entry.planned,
          branch: entry.branch,
          base,
          model: entry.model,
          spendCapUsd: entry.spend_cap,
          timeoutSeconds: entry.timeout,
          allowBash: entry.allow_bash,
          env: opts.env,
          graceMs: opts.graceMs,
        });
      } catch (err) {
        if (!aborted) {
          aborted = true;
          firstError = err;
        }
        return;
      }
    }
  };

  await Promise.allSettled(
    Array.from({ length: Math.min(concurrency, opts.entries.length) }, () => worker()),
  );

  if (aborted) {
    for (const id of launchedIds) {
      try {
        const cur = readCrewState(stateDir, repoRoot, base).lanes[id];
        if (cur && isActiveStatus(cur.status)) {
          await stopLanes({ repoRoot, stateDir, laneId: id, graceMs: opts.graceMs });
        }
      } catch {
        // Best-effort teardown on abort.
      }
    }
    throw firstError;
  }

  return results.filter((r): r is LaneRunResult => r !== undefined);
}

export function formatStatusTable(views: readonly LaneStatusView[], recovered: readonly string[]): string {
  const lines: string[] = [];
  if (recovered.length > 0) {
    lines.push(`RECOVERED_CRASHED_LANES: ${recovered.join(', ')}`);
  }
  if (views.length === 0) {
    lines.push('No local lanes recorded.');
    return lines.join('\n');
  }
  lines.push('LANE                 HARNESS STATUS     SPENT/CAP        BRANCH                     PR     STOP_REASON');
  for (const v of views) {
    const l = v.lane;
    const spend = `$${l.spent_usd.toFixed(2)}${l.spend_unknown ? '?' : ''}/$${l.spend_cap_usd.toFixed(2)}`;
    const pr = l.pr ? `#${l.pr}` : '-';
    const reason = l.stop_reason ?? '-';
    lines.push(
      `${l.id.padEnd(20)} ${l.harness.padEnd(7)} ${l.status.padEnd(10)} ${spend.padEnd(16)} ${l.branch.padEnd(26)} ${pr.padEnd(6)} ${reason}`,
    );
  }
  return lines.join('\n');
}

export { buildStatusViews };
