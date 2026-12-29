/**
 * crew-local-runner — high-level orchestration for Phase 1 local lanes:
 * start, resume, status, stop, clean, and parallel manifest `run`.
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { scriptInvocation } from '../../lib/script-invocation';
import { settle } from '../../lib/spend-ledger';
import { assertDayCovers, claimCaptain, readDay } from './crew-local-day';
import { buildLaunchSpec, validateBashAllowPattern } from './crew-local-policy';
import { laneWorstCaseSpendUsd, scanLogFileFromOffset } from './crew-local-spend';
import {
  attemptKey,
  buildStatusViews,
  captureProcessIdentity,
  inspectWorktreeGit,
  isTrackedProcessAlive,
  mutateCrewState,
  readCrewState,
  reconcileCrewState,
} from './crew-local-state';
import { executePreparedLane, SUPERVISOR_SIGNALS, terminateProcessGroup } from './crew-local-supervise';
import {
  CrewValidationError,
  DEFAULT_CONCURRENCY,
  DEFAULT_SPEND_CAP_USD,
  DEFAULT_TIMEOUT_SECONDS,
  MAX_CONCURRENCY,
  generateRunId,
  getLane,
  hasLane,
  isActiveStatus,
  laneLogPath,
  laneStderrLogPath,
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
  validateBaseRef,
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
  graceMs?: number;
  env?: NodeJS.ProcessEnv;
}): number | null {
  const args = [
    '_supervise',
    '--lane', opts.laneId,
    '--repo', opts.repoRoot,
    '--state-dir', opts.stateDir,
    '--base', opts.base,
    ...(opts.graceMs !== undefined ? ['--grace-ms', String(opts.graceMs)] : []),
  ];
  const inv = scriptInvocation(opts.crewBinPath, args);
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

function rollbackNewLane(repoRoot: string, stateDir: string, base: string, id: string, worktreePath: string, branch: string): void {
  try {
    removeLaneWorktree(repoRoot, worktreePath, branch, { deleteBranch: true, force: true });
  } catch { /* best effort */ }
  try {
    mutateCrewState(stateDir, repoRoot, base, (s) => { delete s.lanes[id]; });
  } catch { /* best effort */ }
}

function buildInitialLaneRecord(p: {
  stateDir: string;
  id: string;
  harness: LaneStartOptions['harness'];
  model: string | null;
  branch: string;
  base: string;
  worktreePath: string;
  planned: string[];
  prompt: string;
  allowBash: string[];
  spendCapUsd: number;
  timeoutSeconds: number;
  supervisorDedicated: boolean;
  batchId: string | null;
}): LaneRecord {
  const runId = generateRunId();
  const now = new Date().toISOString();
  return {
    id: p.id,
    run_id: runId,
    harness: p.harness,
    model: p.model,
    branch: p.branch,
    base: p.base,
    worktree: path.resolve(p.worktreePath),
    planned: p.planned,
    prompt: p.prompt,
    allow_bash: p.allowBash,
    spend_cap_usd: p.spendCapUsd,
    spent_usd: 0,
    spend_unknown: false,
    timeout_seconds: p.timeoutSeconds,
    status: 'starting',
    stop_reason: null,
    stop_detail: null,
    pid: null,
    pgid: null,
    pid_identity: null,
    supervisor_pid: null,
    supervisor_identity: null,
    supervisor_dedicated: p.supervisorDedicated,
    batch_id: p.batchId,
    starting_owner_pid: process.pid,
    starting_owner_identity: captureProcessIdentity(process.pid),
    session_id: null,
    attempts: 0,
    attempt_prior_spent_usd: 0,
    attempt_log_offset: 0,
    log_file: laneLogPath(p.stateDir, p.id, runId),
    stderr_log_file: laneStderrLogPath(p.stateDir, p.id, runId),
    pr: null,
    head_sha: null,
    created_at: now,
    started_at: null,
    updated_at: now,
    stopped_at: null,
    exit_code: null,
  };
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
  const base = validateBaseRef(repoRoot, opts.base?.trim() || detectBaseBranch(repoRoot));
  const branch = validateBranchName(opts.branch?.trim() || `crew-local/${id}`);
  if (isProtectedBranch(branch, base)) {
    throw new CrewValidationError(
      'BRANCH_PROTECTED',
      `lane branch ${JSON.stringify(branch)} cannot match base/protected branch ${JSON.stringify(base)}`,
    );
  }
  const worktreePath = path.join(worktreesRootPath(stateDir), id);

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

  const initialRecord = buildInitialLaneRecord({
    stateDir, id, harness, model, branch, base, worktreePath, planned, prompt, allowBash,
    spendCapUsd: caps.spendCapUsd, timeoutSeconds: caps.timeoutSeconds,
    supervisorDedicated: Boolean(opts.detach), batchId: opts.batchId ?? null,
  });

  mutateCrewState(stateDir, repoRoot, base, (s) => {
    if (opts.batchId && Array.isArray(s.cancelled_batches) && s.cancelled_batches.includes(opts.batchId)) {
      throw new CrewValidationError('BATCH_CANCELLED', `batch ${opts.batchId} was cancelled`);
    }
    claimCaptain(s, opts);
    if (hasLane(s.lanes, id)) {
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
    assertDayCovers(readDay(stateDir, s, { env: opts.env }), id, caps.spendCapUsd);
    s.lanes[id] = initialRecord;
  });

  try {
    const wt = createLaneWorktree(repoRoot, worktreePath, branch, base);
    mutateCrewState(stateDir, repoRoot, base, (s) => {
      const rec = getLane(s.lanes, id);
      if (!rec) return;
      rec.worktree = wt.worktree;
      rec.head_sha = wt.head_sha || null;
      rec.updated_at = new Date().toISOString();
    });
  } catch (err) {
    mutateCrewState(stateDir, repoRoot, base, (s) => { delete s.lanes[id]; });
    throw err;
  }

  if (opts.detach) {
    let supPid: number | null;
    try {
      supPid = spawnDetachedSupervisor({
        crewBinPath: opts.crewBinPath ?? defaultCrewBinPath(),
        repoRoot,
        stateDir,
        laneId: id,
        base,
        graceMs: opts.graceMs,
        env: opts.env,
      });
    } catch (err) {
      rollbackNewLane(repoRoot, stateDir, base, id, worktreePath, branch);
      throw err;
    }
    const lane = mutateCrewState(stateDir, repoRoot, base, (s) => {
      const rec = getLane(s.lanes, id)!;
      if (rec.status === 'starting') {
        rec.supervisor_pid = supPid;
        rec.supervisor_identity = captureProcessIdentity(supPid);
        rec.starting_owner_pid = null;
        rec.starting_owner_identity = null;
        rec.updated_at = new Date().toISOString();
      }
      return { ...rec };
    });
    return { lane, exit_code: null, stopped_by_cap: false, detached: true };
  }

  try {
    return await executePreparedLane({
      repoRoot,
      stateDir,
      base,
      laneId: id,
      env: opts.env,
      graceMs: opts.graceMs,
      signal: opts.signal,
    });
  } catch (err) {
    const cur = getLane(readCrewState(stateDir, repoRoot, base).lanes, id);
    if (cur && cur.attempts === 0) rollbackNewLane(repoRoot, stateDir, base, id, worktreePath, branch);
    throw err;
  }
}

/** Resume a crashed, stopped, failed or completed (non-landed) lane in its preserved worktree. */
export async function resumeLane(opts: LaneResumeOptions): Promise<LaneRunResult> {
  const id = validateLaneId(opts.id);
  const repoRoot = path.resolve(opts.repoRoot);
  const stateDir = path.resolve(opts.stateDir);
  const base = detectBaseBranch(repoRoot);
  reconcileCrewState(stateDir, repoRoot, base);

  let prevSnapshot: LaneRecord | null = null;
  const prepared = mutateCrewState(stateDir, repoRoot, base, (s) => {
    claimCaptain(s, opts);
    const rec = getLane(s.lanes, id);
    if (!rec) throw new CrewValidationError('LANE_NOT_FOUND', `unknown lane ${JSON.stringify(id)}`);
    if (isActiveStatus(rec.status)) {
      throw new CrewValidationError('LANE_ALREADY_RUNNING', `lane ${id} is already running (pid ${rec.pid ?? 'unknown'})`);
    }
    if (rec.status === 'landed') {
      throw new CrewValidationError('LANE_LANDED', `lane ${id} is already landed and cannot be resumed; start a new lane instead`);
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
    assertDayCovers(readDay(stateDir, s, { env: opts.env, except: id }), id, caps.spendCapUsd - worstCase);
    prevSnapshot = { ...rec };
    rec.spend_cap_usd = caps.spendCapUsd;
    rec.timeout_seconds = caps.timeoutSeconds;
    if (opts.prompt?.trim()) rec.prompt = opts.prompt.trim();
    if (opts.freshSession) rec.session_id = null;
    rec.status = 'starting';
    rec.starting_owner_pid = process.pid;
    rec.starting_owner_identity = captureProcessIdentity(process.pid);
    rec.supervisor_pid = null;
    rec.supervisor_identity = null;
    rec.supervisor_dedicated = Boolean(opts.detach);
    rec.batch_id = null;
    rec.stop_reason = null;
    rec.stop_detail = null;
    rec.stopped_at = null;
    rec.exit_code = null;
    rec.updated_at = new Date().toISOString();
    return { ...rec };
  });

  const restorePrev = () => {
    if (!prevSnapshot) return;
    mutateCrewState(stateDir, repoRoot, prepared.base, (s) => { s.lanes[id] = prevSnapshot!; });
  };

  try {
    const wt = ensureResumeWorktree(repoRoot, prepared.worktree, prepared.branch, prepared.base);
    mutateCrewState(stateDir, repoRoot, prepared.base, (s) => {
      const rec = getLane(s.lanes, id);
      if (!rec) return;
      rec.worktree = wt.worktree;
      rec.head_sha = wt.head_sha ?? rec.head_sha;
      rec.updated_at = new Date().toISOString();
    });
  } catch (err) {
    restorePrev();
    throw err;
  }

  if (opts.detach) {
    let supPid: number | null;
    try {
      supPid = spawnDetachedSupervisor({
        crewBinPath: opts.crewBinPath ?? defaultCrewBinPath(),
        repoRoot,
        stateDir,
        laneId: id,
        base: prepared.base,
        graceMs: opts.graceMs,
        env: opts.env,
      });
    } catch (err) {
      restorePrev();
      throw err;
    }
    const lane = mutateCrewState(stateDir, repoRoot, prepared.base, (s) => {
      const rec = getLane(s.lanes, id)!;
      if (rec.status === 'starting') {
        rec.supervisor_pid = supPid;
        rec.supervisor_identity = captureProcessIdentity(supPid);
        rec.starting_owner_pid = null;
        rec.starting_owner_identity = null;
        rec.updated_at = new Date().toISOString();
      }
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
    signal: opts.signal,
  });
}

/**
 * Stop one active lane or all active lanes cleanly:
 *   - Non-active lanes (completed/landed/crashed/failed/stopped) are never mutated.
 *   - Never signals a shared supervisor PID (such as a multi-lane `gstack-crew run`
 *     controller or `process.pid`) so stopping one sibling leaves other lanes intact.
 *   - Settles only the current attempt's spend from `attempt_log_offset`.
 */
export async function stopLanes(opts: {
  repoRoot: string;
  stateDir: string;
  laneId?: string;
  all?: boolean;
  takeOver?: boolean;
  env?: NodeJS.ProcessEnv;
  graceMs?: number;
}): Promise<{ stopped: LaneRecord[] }> {
  const repoRoot = path.resolve(opts.repoRoot);
  const stateDir = path.resolve(opts.stateDir);
  const base = detectBaseBranch(repoRoot);
  const { state } = reconcileCrewState(stateDir, repoRoot, base);

  if (!opts.laneId && !opts.all) {
    throw new CrewValidationError('TARGET_REQUIRED', 'pass --lane <id> or --all to stop');
  }
  mutateCrewState(stateDir, repoRoot, base, (s) => claimCaptain(s, opts));
  const activeLanes = Object.values(state.lanes).filter((l) => isActiveStatus(l.status));
  let targets: LaneRecord[];
  if (opts.laneId) {
    const found = getLane(state.lanes, opts.laneId);
    if (!found) throw new CrewValidationError('LANE_NOT_FOUND', `unknown lane ${JSON.stringify(opts.laneId)}`);
    targets = isActiveStatus(found.status) ? [found] : [];
  } else {
    targets = activeLanes;
  }

  if (opts.all) {
    const batchIds = [...new Set(targets.map((l) => l.batch_id).filter((b): b is string => Boolean(b)))];
    if (batchIds.length > 0) {
      mutateCrewState(stateDir, repoRoot, base, (s) => {
        const merged = [...new Set([...(s.cancelled_batches ?? []), ...batchIds])];
        s.cancelled_batches = merged.slice(-32);
      });
    }
    const signalledBatches = new Set<number>();
    for (const lane of targets) {
      if (
        lane.batch_id &&
        lane.supervisor_pid &&
        lane.supervisor_pid !== process.pid &&
        !signalledBatches.has(lane.supervisor_pid) &&
        isTrackedProcessAlive(lane.supervisor_pid, lane.supervisor_identity)
      ) {
        signalledBatches.add(lane.supervisor_pid);
        // Signal the batch controller gracefully so it aborts its queue without SIGKILLing it mid-spawn.
        try { process.kill(lane.supervisor_pid, 'SIGTERM'); } catch { /* already gone */ }
      }
    }
  }

  const targetIds = new Set(targets.map((l) => l.id));
  const stopped: LaneRecord[] = [];
  for (const lane of targets) {
    // Record stop intent before signalling so a live supervisor finalizing the killed worker records 'stopped' instead of 'failed'.
    const stillActive = mutateCrewState(stateDir, repoRoot, base, (s) => {
      const rec = getLane(s.lanes, lane.id);
      if (!rec || !isActiveStatus(rec.status)) return false;
      rec.stop_reason = 'stopped';
      rec.stop_detail = 'stopped by user';
      rec.updated_at = new Date().toISOString();
      return true;
    });
    if (!stillActive) continue;

    // Only terminate a dedicated --detach _supervise process; never SIGKILL a run batch controller.
    const sharedSupervisor =
      lane.supervisor_pid === process.pid ||
      (lane.supervisor_pid !== null && activeLanes.some(
        (other) => !targetIds.has(other.id) && other.supervisor_pid === lane.supervisor_pid,
      ));

    if (
      lane.supervisor_dedicated === true &&
      !sharedSupervisor &&
      isTrackedProcessAlive(lane.supervisor_pid, lane.supervisor_identity)
    ) {
      await terminateProcessGroup(lane.supervisor_pid, null, opts.graceMs);
    }
    const latest = getLane(readCrewState(stateDir, repoRoot, base).lanes, lane.id) ?? lane;
    if (isTrackedProcessAlive(latest.pid, latest.pid_identity)) {
      await terminateProcessGroup(latest.pid, latest.pgid, opts.graceMs);
    }

    const offset = typeof latest.attempt_log_offset === 'number' ? latest.attempt_log_offset : 0;
    const prior = typeof latest.attempt_prior_spent_usd === 'number' ? latest.attempt_prior_spent_usd : latest.spent_usd;
    const logSummary = scanLogFileFromOffset(latest.harness, latest.log_file, offset, prior, latest.model);

    const now = new Date().toISOString();
    const updated = mutateCrewState(stateDir, repoRoot, base, (s) => {
      const rec = getLane(s.lanes, lane.id);
      if (!rec) return null;
      if (!isActiveStatus(rec.status)) return rec.status === 'stopped' ? { ...rec } : null;
      const spendFile = spendFilePath(stateDir);
      if (rec.attempts > 0 && fs.existsSync(spendFile)) {
        settle(
          spendFile,
          attemptKey(rec.id, rec.attempts, rec.run_id),
          logSummary.hasUsage ? logSummary.attemptUsd : 'unknown',
        );
      }
      rec.spent_usd = Math.round(Math.max(rec.spent_usd, logSummary.totalUsd) * 1e6) / 1e6;
      if (!logSummary.hasUsage) rec.spend_unknown = true;
      rec.session_id = logSummary.sessionId ?? rec.session_id;
      rec.status = 'stopped';
      rec.stop_reason = 'stopped';
      rec.stop_detail = 'stopped by user';
      rec.pid = null;
      rec.pgid = null;
      rec.pid_identity = null;
      rec.supervisor_pid = null;
      rec.supervisor_identity = null;
      rec.starting_owner_pid = null;
      rec.starting_owner_identity = null;
      rec.stopped_at = now;
      rec.updated_at = now;
      return { ...rec };
    });

    if (updated) stopped.push(updated);
  }
  return { stopped };
}

/**
 * Remove completed/landed worktrees and state entries atomically per lane.
 * `--finished` cleans ONLY `completed` and `landed` lanes (preserving crashed/stopped/failed
 * lanes for recovery), refuses dirty worktrees unless `force: true`, and re-checks active
 * status under the state lock to prevent races with concurrent `resume`.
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
  const initialTargets = opts.laneId
    ? (getLane(state.lanes, opts.laneId) ? [getLane(state.lanes, opts.laneId)!] : [])
    : Object.values(state.lanes).filter((l) => l.status === 'completed' || l.status === 'landed');

  if (opts.laneId && initialTargets.length === 0) {
    throw new CrewValidationError('LANE_NOT_FOUND', `unknown lane ${JSON.stringify(opts.laneId)}`);
  }

  for (const lane of initialTargets) {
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
  for (const lane of initialTargets) {
    mutateCrewState(stateDir, repoRoot, base, (s) => {
      const rec = getLane(s.lanes, lane.id);
      if (!rec) return;
      if (isActiveStatus(rec.status)) {
        throw new CrewValidationError('LANE_RUNNING', `lane ${rec.id} is still running; stop it before cleaning`);
      }
      const info = inspectWorktreeGit(rec.worktree);
      if (info.dirty && !opts.force) {
        throw new CrewValidationError(
          'WORKTREE_DIRTY',
          `lane ${rec.id} worktree has uncommitted changes at ${rec.worktree}; commit, stash, or pass --force to discard`,
        );
      }
      removeLaneWorktree(repoRoot, rec.worktree, rec.branch, {
        deleteBranch: opts.deleteBranch ?? false,
        force: opts.force ?? false,
      });
      delete s.lanes[rec.id];
      cleaned.push(rec.id);
    });
  }
  return { cleaned };
}

function assertManifestEntryShape(raw: unknown, idx: number): LaneManifestEntry {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CrewValidationError('INVALID_MANIFEST', `manifest entry[${idx}] must be a JSON object`);
  }
  const e = raw as Record<string, unknown>;
  if (typeof e.lane !== 'string') throw new CrewValidationError('INVALID_MANIFEST', `manifest entry[${idx}].lane must be a string`);
  if (typeof e.harness !== 'string') throw new CrewValidationError('INVALID_MANIFEST', `manifest entry[${idx}].harness must be a string`);
  if (typeof e.prompt !== 'string') throw new CrewValidationError('INVALID_MANIFEST', `manifest entry[${idx}].prompt must be a string`);
  if (e.branch !== undefined && typeof e.branch !== 'string') throw new CrewValidationError('INVALID_MANIFEST', `manifest entry[${idx}].branch must be a string`);
  if (e.model !== undefined && typeof e.model !== 'string') throw new CrewValidationError('INVALID_MANIFEST', `manifest entry[${idx}].model must be a string`);
  if (e.spend_cap !== undefined && typeof e.spend_cap !== 'number') throw new CrewValidationError('INVALID_MANIFEST', `manifest entry[${idx}].spend_cap must be a number`);
  if (e.timeout !== undefined && typeof e.timeout !== 'number') throw new CrewValidationError('INVALID_MANIFEST', `manifest entry[${idx}].timeout must be a number`);
  if (e.planned !== undefined && (!Array.isArray(e.planned) || !e.planned.every((x) => typeof x === 'string'))) {
    throw new CrewValidationError('INVALID_MANIFEST', `manifest entry[${idx}].planned must be an array of strings`);
  }
  if (e.allow_bash !== undefined && (!Array.isArray(e.allow_bash) || !e.allow_bash.every((x) => typeof x === 'string'))) {
    throw new CrewValidationError('INVALID_MANIFEST', `manifest entry[${idx}].allow_bash must be an array of strings`);
  }
  return raw as LaneManifestEntry;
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

  for (let idx = 0; idx < entries.length; idx++) {
    const entry = assertManifestEntryShape(entries[idx], idx);
    const id = validateLaneId(entry.lane);
    if (seenIds.has(id)) throw new CrewValidationError('DUPLICATE_LANE_ID', `manifest contains duplicate lane ${JSON.stringify(id)}`);
    if (hasLane(state.lanes, id)) throw new CrewValidationError('LANE_EXISTS', `lane ${JSON.stringify(id)} already exists (status: ${state.lanes[id]!.status})`);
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

/** Run a batch of manifest lanes in parallel up to `concurrency`, immediately aborting siblings on launch errors. */
export async function runParallelLanes(opts: {
  repoRoot: string;
  stateDir: string;
  entries: LaneManifestEntry[];
  base?: string;
  concurrency?: number;
  takeOver?: boolean;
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
  const base = validateBaseRef(repoRoot, opts.base?.trim() || detectBaseBranch(repoRoot));
  prevalidateManifest(repoRoot, stateDir, base, opts.entries, opts.env);

  const batchId = generateRunId();
  const ac = new AbortController();
  const onSig = () => ac.abort();
  for (const sig of SUPERVISOR_SIGNALS) process.on(sig, onSig);

  const results: Array<LaneRunResult | undefined> = new Array(opts.entries.length);
  let firstError: unknown = null;
  let nextIdx = 0;

  const worker = async () => {
    while (!ac.signal.aborted) {
      const idx = nextIdx++;
      if (idx >= opts.entries.length) return;
      const entry = opts.entries[idx]!;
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
          takeOver: opts.takeOver,
          env: opts.env,
          graceMs: opts.graceMs,
          signal: ac.signal,
          batchId,
        });
      } catch (err) {
        if (err instanceof CrewValidationError && err.code === 'BATCH_CANCELLED') {
          ac.abort();
          return;
        }
        if (!ac.signal.aborted) {
          firstError = err;
          // Immediately cancel in-flight sibling workers instead of waiting for them to finish.
          ac.abort();
        }
        return;
      }
    }
  };

  try {
    await Promise.allSettled(
      Array.from({ length: Math.min(concurrency, opts.entries.length) }, () => worker()),
    );
  } finally {
    for (const sig of SUPERVISOR_SIGNALS) process.off(sig, onSig);
  }

  if (firstError !== null) throw firstError;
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
    const spend = `${l.spent_usd > 0 && l.spent_usd < 0.01 ? '<$0.01' : `$${l.spent_usd.toFixed(2)}`}${l.spend_unknown ? '?' : ''}/$${l.spend_cap_usd.toFixed(2)}`;
    const pr = l.pr ? `#${l.pr}` : '-';
    const reason = l.stop_reason ?? '-';
    lines.push(
      `${l.id.padEnd(20)} ${l.harness.padEnd(7)} ${l.status.padEnd(10)} ${spend.padEnd(16)} ${l.branch.padEnd(26)} ${pr.padEnd(6)} ${reason}`,
    );
  }
  return lines.join('\n');
}

export { buildStatusViews };
