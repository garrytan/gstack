/**
 * crew-local-runner — lifecycle orchestration for local git-worktree lanes:
 * start, detached supervisor launch, resume after crash/stop, stop, clean and
 * bounded parallel execution.
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scriptInvocation } from '../../lib/script-invocation';
import { settle } from '../../lib/spend-ledger';
import { buildLaunchSpec, validateBashAllowPattern } from './crew-local-policy';
import {
  attemptKey,
  inspectWorktreeGit,
  mutateCrewState,
  reconcileCrewState,
} from './crew-local-state';
import {
  DEFAULT_GRACE_MS,
  executePreparedLane,
  terminateProcessGroup,
} from './crew-local-supervise';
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
  type LaneManifestEntry,
  type LaneRecord,
  type LaneResumeOptions,
  type LaneRunResult,
  type LaneStartOptions,
} from './crew-local-types';
import {
  assertNoPlannedConflicts,
  createLaneWorktree,
  ensureResumeWorktree,
  removeLaneWorktree,
  resolveCrewBase,
} from './crew-local-worktree';

export { executePreparedLane, terminateProcessGroup } from './crew-local-supervise';

function defaultCrewBinPath(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'gstack-crew');
}

function launchDetachedSupervisor(opts: {
  crewBinPath: string;
  repoRoot: string;
  stateDir: string;
  laneId: string;
  freshSession?: boolean;
  env?: NodeJS.ProcessEnv;
  graceMs?: number;
}): number {
  const args = [
    '_supervise',
    '--repo', opts.repoRoot,
    '--state-dir', opts.stateDir,
    '--lane', opts.laneId,
    ...(opts.freshSession ? ['--fresh-session'] : []),
    ...(opts.graceMs !== undefined ? ['--grace-ms', String(opts.graceMs)] : []),
  ];
  const inv = scriptInvocation(opts.crewBinPath, args);
  if (!inv.ok) throw new CrewValidationError('SUPERVISOR_LAUNCH_FAILED', inv.error);
  const supLog = path.join(opts.stateDir, 'logs', `${opts.laneId}.supervisor.log`);
  fs.mkdirSync(path.dirname(supLog), { recursive: true, mode: 0o700 });
  const fd = fs.openSync(supLog, 'a', 0o600);
  try {
    const child = spawn(inv.cmd, inv.argv, {
      cwd: opts.repoRoot,
      env: opts.env ?? process.env,
      detached: true,
      stdio: ['ignore', fd, fd],
    });
    child.unref();
    if (!child.pid) throw new CrewValidationError('SUPERVISOR_LAUNCH_FAILED', 'detached supervisor did not yield a pid');
    return child.pid;
  } finally {
    fs.closeSync(fd);
  }
}

function recordDetachedSupervisorPid(
  stateDir: string,
  repoRoot: string,
  base: string,
  laneId: string,
  supPid: number,
): LaneRecord {
  return mutateCrewState(stateDir, repoRoot, base, (s) => {
    const rec = s.lanes[laneId]!;
    if (rec.status === 'starting') rec.supervisor_pid = supPid;
    return rec;
  });
}

/** Create worktree, persist initial state, and start a new local lane. */
export async function startLane(opts: LaneStartOptions): Promise<LaneRunResult> {
  const id = validateLaneId(opts.id);
  const harness = validateHarness(opts.harness);
  const prompt = opts.prompt.trim();
  if (!prompt) throw new CrewValidationError('EMPTY_PROMPT', 'a non-empty --prompt or --prompt-file is required');
  const { spendCapUsd, timeoutSeconds } = validateCaps(
    opts.spendCapUsd ?? DEFAULT_SPEND_CAP_USD,
    opts.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS,
  );
  const allowBash = (opts.allowBash ?? []).map(validateBashAllowPattern);
  const branch = validateBranchName(opts.branch ?? `crew-local/${id}`);
  const base = resolveCrewBase(opts.repoRoot, opts.base);
  const planned = [...new Set((opts.planned ?? []).map((p) => p.trim()).filter(Boolean))];

  const { state } = reconcileCrewState(opts.stateDir, opts.repoRoot, base);
  if (state.lanes[id]) {
    throw new CrewValidationError(
      'LANE_EXISTS',
      `lane ${id} already exists (status=${state.lanes[id]!.status}); use resume or pick a new lane id`,
    );
  }
  assertNoPlannedConflicts({ repoRoot: opts.repoRoot, base, laneId: id, planned, state });

  // Validate CLI availability and launch policy before mutating worktrees.
  buildLaunchSpec({
    harness,
    laneId: id,
    worktree: path.join(opts.stateDir, 'worktrees', id),
    branch,
    planned,
    prompt,
    spendCapUsd,
    model: opts.model ?? null,
    allowBash,
    env: opts.env,
  });

  const worktree = createLaneWorktree({ repoRoot: opts.repoRoot, stateDir: opts.stateDir, laneId: id, branch, base });
  const now = new Date().toISOString();
  const initial: LaneRecord = {
    id, harness, model: opts.model ?? null, branch, base, worktree, planned, prompt,
    allow_bash: allowBash, spend_cap_usd: spendCapUsd, spent_usd: 0, spend_unknown: false,
    timeout_seconds: timeoutSeconds, status: opts.detach ? 'starting' : 'pending',
    stop_reason: null, stop_detail: null, pid: null, pgid: null, supervisor_pid: null,
    session_id: null, attempts: 0, log_file: laneLogPath(opts.stateDir, id), pr: null,
    head_sha: inspectWorktreeGit(worktree).head_sha,
    created_at: now, started_at: null, updated_at: now, stopped_at: null, exit_code: null,
  };
  mutateCrewState(opts.stateDir, opts.repoRoot, base, (s) => {
    s.base = base;
    s.lanes[id] = initial;
  });

  if (opts.detach) {
    const supPid = launchDetachedSupervisor({
      crewBinPath: opts.crewBinPath ?? defaultCrewBinPath(),
      repoRoot: opts.repoRoot,
      stateDir: opts.stateDir,
      laneId: id,
      env: opts.env,
      graceMs: opts.graceMs,
    });
    const saved = recordDetachedSupervisorPid(opts.stateDir, opts.repoRoot, base, id, supPid);
    return { lane: saved, exit_code: null, stopped_by_cap: false, detached: true };
  }

  return executePreparedLane({
    repoRoot: opts.repoRoot, stateDir: opts.stateDir, laneId: id, env: opts.env, graceMs: opts.graceMs,
  });
}

/** Resume a crashed, stopped, or failed lane in its existing worktree and branch. */
export async function resumeLane(opts: LaneResumeOptions): Promise<LaneRunResult> {
  const id = validateLaneId(opts.id);
  const { state } = reconcileCrewState(opts.stateDir, opts.repoRoot);
  const lane = state.lanes[id];
  if (!lane) throw new CrewValidationError('LANE_NOT_FOUND', `unknown lane ${JSON.stringify(id)}`);
  if (isActiveStatus(lane.status)) {
    throw new CrewValidationError('LANE_ALREADY_RUNNING', `lane ${id} is already running (pid=${lane.pid ?? lane.supervisor_pid})`);
  }
  if (lane.status === 'landed') {
    throw new CrewValidationError('LANE_ALREADY_LANDED', `lane ${id} has already landed`);
  }

  const { spendCapUsd, timeoutSeconds } = validateCaps(
    opts.spendCapUsd ?? lane.spend_cap_usd,
    opts.timeoutSeconds ?? lane.timeout_seconds,
  );
  if (spendCapUsd <= lane.spent_usd) {
    throw new CrewValidationError(
      'SPEND_CAP_REACHED',
      `lane ${id} already spent $${lane.spent_usd.toFixed(4)} >= cap $${spendCapUsd.toFixed(2)}; pass a higher --spend-cap to resume`,
    );
  }

  ensureResumeWorktree(opts.repoRoot, lane);
  mutateCrewState(opts.stateDir, opts.repoRoot, state.base, (s) => {
    const rec = s.lanes[id]!;
    rec.spend_cap_usd = spendCapUsd;
    rec.timeout_seconds = timeoutSeconds;
    if (opts.prompt && opts.prompt.trim()) rec.prompt = opts.prompt.trim();
    if (opts.detach) rec.status = 'starting';
    rec.updated_at = new Date().toISOString();
  });

  if (opts.detach) {
    const supPid = launchDetachedSupervisor({
      crewBinPath: opts.crewBinPath ?? defaultCrewBinPath(),
      repoRoot: opts.repoRoot,
      stateDir: opts.stateDir,
      laneId: id,
      freshSession: opts.freshSession,
      env: opts.env,
      graceMs: opts.graceMs,
    });
    const saved = recordDetachedSupervisorPid(opts.stateDir, opts.repoRoot, state.base, id, supPid);
    return { lane: saved, exit_code: null, stopped_by_cap: false, detached: true };
  }

  return executePreparedLane({
    repoRoot: opts.repoRoot, stateDir: opts.stateDir, laneId: id,
    freshSession: opts.freshSession, env: opts.env, graceMs: opts.graceMs,
  });
}

/** Stop one lane (or every active lane), preserving its worktree unless removeWorktree is set. */
export async function stopLanes(opts: {
  repoRoot: string;
  stateDir: string;
  laneId?: string;
  all?: boolean;
  removeWorktree?: boolean;
  graceMs?: number;
}): Promise<LaneRecord[]> {
  const { state } = reconcileCrewState(opts.stateDir, opts.repoRoot);
  const targets = opts.all
    ? Object.values(state.lanes).filter((l) => isActiveStatus(l.status))
    : opts.laneId
      ? (state.lanes[opts.laneId] ? [state.lanes[opts.laneId]!] : [])
      : [];
  if (!opts.all && opts.laneId && targets.length === 0) {
    throw new CrewValidationError('LANE_NOT_FOUND', `unknown lane ${JSON.stringify(opts.laneId)}`);
  }

  const stopped: LaneRecord[] = [];
  for (const lane of targets) {
    if (lane.supervisor_pid && lane.supervisor_pid !== process.pid) {
      await terminateProcessGroup(lane.supervisor_pid, lane.supervisor_pid, opts.graceMs ?? DEFAULT_GRACE_MS);
    }
    await terminateProcessGroup(lane.pid, lane.pgid, opts.graceMs ?? DEFAULT_GRACE_MS);
    const now = new Date().toISOString();
    const updated = mutateCrewState(opts.stateDir, opts.repoRoot, state.base, (s) => {
      const rec = s.lanes[lane.id]!;
      if (isActiveStatus(rec.status)) {
        rec.status = 'stopped';
        rec.stop_reason = 'stopped';
        rec.stop_detail = 'stopped by controller';
        rec.stopped_at = now;
      }
      rec.pid = null;
      rec.pgid = null;
      rec.supervisor_pid = null;
      rec.updated_at = now;
      return rec;
    });
    const spendFile = spendFilePath(opts.stateDir);
    if (lane.attempts > 0 && fs.existsSync(spendFile)) {
      try { settle(spendFile, attemptKey(lane.id, lane.attempts), updated.spent_usd > 0 ? updated.spent_usd : 'unknown'); } catch { /* settled */ }
    }
    if (opts.removeWorktree) removeLaneWorktree(opts.repoRoot, updated.worktree);
    stopped.push(updated);
  }
  return stopped;
}

/** Run multiple lanes from a manifest in parallel up to concurrency, checking overlaps first. */
export async function runParallelLanes(opts: {
  repoRoot: string;
  stateDir: string;
  entries: readonly LaneManifestEntry[];
  base?: string;
  concurrency?: number;
  env?: NodeJS.ProcessEnv;
  graceMs?: number;
}): Promise<LaneRunResult[]> {
  if (opts.entries.length === 0) throw new CrewValidationError('EMPTY_MANIFEST', 'manifest must declare at least one lane');
  const concurrency = opts.concurrency ?? DEFAULT_CONCURRENCY;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > MAX_CONCURRENCY) {
    throw new CrewValidationError('INVALID_CONCURRENCY', `--concurrency must be an integer between 1 and ${MAX_CONCURRENCY}`);
  }

  const seen = new Set<string>();
  const base = resolveCrewBase(opts.repoRoot, opts.base);
  const { state } = reconcileCrewState(opts.stateDir, opts.repoRoot, base);

  const validated = opts.entries.map((entry) => {
    const id = validateLaneId(entry.lane);
    if (seen.has(id)) throw new CrewValidationError('DUPLICATE_LANE', `duplicate lane id ${id} in manifest`);
    seen.add(id);
    const harness = validateHarness(entry.harness);
    const caps = validateCaps(entry.spend_cap ?? DEFAULT_SPEND_CAP_USD, entry.timeout ?? DEFAULT_TIMEOUT_SECONDS);
    const planned = [...new Set((entry.planned ?? []).map((p) => p.trim()).filter(Boolean))];
    assertNoPlannedConflicts({ repoRoot: opts.repoRoot, base, laneId: id, planned, state });
    return { ...entry, id, harness, caps, planned };
  });

  for (let i = 0; i < validated.length; i++) {
    for (let j = i + 1; j < validated.length; j++) {
      const a = validated[i]!;
      const b = validated[j]!;
      const fakeState = {
        ...state,
        lanes: {
          ...state.lanes,
          [a.id]: { id: a.id, branch: a.branch ?? `crew-local/${a.id}`, planned: a.planned, status: 'pending' } as LaneRecord,
        },
      };
      assertNoPlannedConflicts({ repoRoot: opts.repoRoot, base, laneId: b.id, planned: b.planned, state: fakeState });
    }
  }

  const results: LaneRunResult[] = new Array(validated.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < validated.length) {
      const idx = cursor++;
      const item = validated[idx]!;
      results[idx] = await startLane({
        repoRoot: opts.repoRoot, stateDir: opts.stateDir, id: item.id, harness: item.harness,
        prompt: item.prompt, planned: item.planned, branch: item.branch, base, model: item.model,
        spendCapUsd: item.caps.spendCapUsd, timeoutSeconds: item.caps.timeoutSeconds,
        allowBash: item.allow_bash, env: opts.env, graceMs: opts.graceMs,
      });
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, validated.length) }, () => worker()));
  return results;
}

/** Remove worktrees for finished/landed lanes; refuses while a lane is still running. */
export function cleanLanes(opts: {
  repoRoot: string;
  stateDir: string;
  laneId?: string;
  finished?: boolean;
}): string[] {
  const { state } = reconcileCrewState(opts.stateDir, opts.repoRoot);
  const targets = opts.finished
    ? Object.values(state.lanes).filter((l) => !isActiveStatus(l.status))
    : opts.laneId
      ? (state.lanes[opts.laneId] ? [state.lanes[opts.laneId]!] : [])
      : [];
  if (!opts.finished && opts.laneId && targets.length === 0) {
    throw new CrewValidationError('LANE_NOT_FOUND', `unknown lane ${JSON.stringify(opts.laneId)}`);
  }
  const cleaned: string[] = [];
  for (const lane of targets) {
    if (isActiveStatus(lane.status)) {
      throw new CrewValidationError('LANE_STILL_RUNNING', `refused to clean running lane ${lane.id}; stop it first`);
    }
    removeLaneWorktree(opts.repoRoot, lane.worktree);
    cleaned.push(lane.id);
  }
  return cleaned;
}
