/**
 * crew-local-supervise — process-group supervision, streaming spend-cap and
 * wall-clock timeout enforcement for one local worker lane.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { release, reserve, settle, SpendCapExceeded } from '../../lib/spend-ledger';
import { buildLaunchSpec, parseEventSpend } from './crew-local-policy';
import {
  attemptKey,
  inspectWorktreeGit,
  isProcessAlive,
  mutateCrewState,
  readCrewState,
} from './crew-local-state';
import {
  CrewValidationError,
  spendFilePath,
  type LaneRecord,
  type LaneRunResult,
  type StopReason,
} from './crew-local-types';

export const DEFAULT_GRACE_MS = 2_000;
const FLUSH_INTERVAL_MS = 250;

interface ActiveRunState {
  priorSpentUsd: number;
  cumulativeMax: number;
  deltaSum: number;
  hasCumulative: boolean;
  hasUsage: boolean;
  sessionId: string | null;
  stopReason: StopReason | null;
  stopDetail: string | null;
  stopping: boolean;
  lastFlushAt: number;
}

function sendSignal(pid: number, pgid: number | null, signal: NodeJS.Signals): void {
  if (process.platform !== 'win32' && pgid && pgid > 0) {
    try {
      process.kill(-pgid, signal);
      return;
    } catch (e: any) {
      if (e?.code === 'ESRCH') return;
    }
  }
  try {
    process.kill(pid, signal);
  } catch {
    // Process already exited.
  }
}

/** Terminate a lane's process group cleanly: SIGTERM, grace wait, then SIGKILL. */
export async function terminateProcessGroup(
  pid: number | null,
  pgid: number | null,
  graceMs = DEFAULT_GRACE_MS,
): Promise<void> {
  if (!pid || !isProcessAlive(pid)) return;
  sendSignal(pid, pgid, 'SIGTERM');
  const deadline = Date.now() + Math.max(50, graceMs);
  while (Date.now() < deadline && isProcessAlive(pid)) {
    await Bun.sleep(40);
  }
  if (isProcessAlive(pid)) sendSignal(pid, pgid, 'SIGKILL');
}

function appendLogLine(logFile: string, line: string): void {
  fs.mkdirSync(path.dirname(logFile), { recursive: true, mode: 0o700 });
  fs.appendFileSync(logFile, line.endsWith('\n') ? line : `${line}\n`, { mode: 0o600 });
}

function currentAttemptUsd(run: ActiveRunState): number {
  const raw = run.hasCumulative ? Math.max(run.cumulativeMax, run.deltaSum) : run.deltaSum;
  return Math.round(raw * 1e6) / 1e6;
}

function currentTotalUsd(run: ActiveRunState): number {
  return Math.round((run.priorSpentUsd + currentAttemptUsd(run)) * 1e6) / 1e6;
}

function flushRunProgress(
  stateDir: string,
  repoRoot: string,
  base: string,
  laneId: string,
  run: ActiveRunState,
): void {
  const now = Date.now();
  if (now - run.lastFlushAt < FLUSH_INTERVAL_MS) return;
  run.lastFlushAt = now;
  const total = currentTotalUsd(run);
  mutateCrewState(stateDir, repoRoot, base, (s) => {
    const rec = s.lanes[laneId];
    if (!rec) return;
    rec.spent_usd = total;
    if (run.sessionId) rec.session_id = run.sessionId;
    rec.updated_at = new Date().toISOString();
  });
}

function attachStreamSupervision(opts: {
  child: ChildProcess;
  lane: LaneRecord;
  stateDir: string;
  repoRoot: string;
  base: string;
  run: ActiveRunState;
  triggerStop: (reason: StopReason, detail: string) => void;
}): () => void {
  const { child, lane, stateDir, repoRoot, base, run, triggerStop } = opts;
  const handleLine = (line: string) => {
    appendLogLine(lane.log_file, line);
    const ev = parseEventSpend(lane.harness, line, lane.model);
    if (ev.sessionId) run.sessionId = ev.sessionId;
    if (ev.hasUsage) {
      run.hasUsage = true;
      if (ev.cumulativeUsd !== undefined) {
        run.hasCumulative = true;
        run.cumulativeMax = Math.max(run.cumulativeMax, ev.cumulativeUsd);
      } else if (ev.deltaUsd !== undefined) {
        run.deltaSum += ev.deltaUsd;
      }
      const total = currentTotalUsd(run);
      flushRunProgress(stateDir, repoRoot, base, lane.id, run);
      if (total >= lane.spend_cap_usd) {
        triggerStop(
          'spend_cap',
          `spend $${total.toFixed(4)} reached per-lane cap $${lane.spend_cap_usd.toFixed(2)}`,
        );
      }
    } else if (ev.sessionId) {
      flushRunProgress(stateDir, repoRoot, base, lane.id, run);
    }
  };

  let stdoutBuf = '';
  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    stdoutBuf += chunk;
    const parts = stdoutBuf.split('\n');
    stdoutBuf = parts.pop() ?? '';
    for (const part of parts) if (part.length > 0) handleLine(part);
  });

  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => {
    appendLogLine(lane.log_file, JSON.stringify({ type: 'stderr', text: chunk }));
  });

  return () => {
    if (stdoutBuf.trim().length > 0) handleLine(stdoutBuf);
  };
}

function finalizeLaneRun(opts: {
  stateDir: string;
  repoRoot: string;
  base: string;
  lane: LaneRecord;
  attempt: number;
  run: ActiveRunState;
  exitCode: number | null;
  spawnErr?: Error;
}): LaneRunResult {
  const { stateDir, repoRoot, base, lane, attempt, run, exitCode, spawnErr } = opts;
  const attemptUsd = currentAttemptUsd(run);
  const totalUsd = currentTotalUsd(run);
  const wt = inspectWorktreeGit(lane.worktree);
  const stoppedAt = new Date().toISOString();

  let status: LaneRecord['status'];
  let stopReason: StopReason;
  let stopDetail: string | null;
  if (run.stopReason) {
    status = 'stopped';
    stopReason = run.stopReason;
    stopDetail = run.stopDetail;
  } else if (spawnErr) {
    status = 'failed';
    stopReason = 'failed';
    stopDetail = spawnErr.message;
  } else if (exitCode === 0) {
    status = 'completed';
    stopReason = 'completed';
    stopDetail = null;
  } else {
    status = 'failed';
    stopReason = 'failed';
    stopDetail = `worker exited with ${exitCode === null ? 'signal' : `code ${exitCode}`}`;
  }

  try {
    settle(spendFilePath(stateDir), attemptKey(lane.id, attempt), run.hasUsage ? attemptUsd : 'unknown');
  } catch {
    // Already settled by concurrent stop/reconcile.
  }

  const finalLane = mutateCrewState(stateDir, repoRoot, base, (s) => {
    const rec = s.lanes[lane.id]!;
    rec.status = status;
    rec.stop_reason = stopReason;
    rec.stop_detail = stopDetail;
    rec.spent_usd = totalUsd;
    if (!run.hasUsage && totalUsd === 0) rec.spend_unknown = true;
    if (run.sessionId) rec.session_id = run.sessionId;
    rec.pid = null;
    rec.pgid = null;
    rec.supervisor_pid = null;
    rec.exit_code = exitCode;
    rec.head_sha = wt.head_sha;
    rec.stopped_at = stoppedAt;
    rec.updated_at = stoppedAt;
    return rec;
  });

  return {
    lane: finalLane,
    exit_code: exitCode,
    stopped_by_cap: stopReason === 'spend_cap' || stopReason === 'timeout',
    detached: false,
  };
}

function prepareAttemptReservation(
  existing: LaneRecord,
  opts: { stateDir: string; freshSession?: boolean; env?: NodeJS.ProcessEnv },
) {
  const remainingUsd = Math.round((existing.spend_cap_usd - existing.spent_usd) * 1e6) / 1e6;
  if (remainingUsd <= 0) {
    throw new CrewValidationError(
      'SPEND_CAP_REACHED',
      `lane ${existing.id} already spent $${existing.spent_usd.toFixed(4)} of its $${existing.spend_cap_usd.toFixed(2)} cap; raise --spend-cap to resume`,
    );
  }
  const launch = buildLaunchSpec({
    harness: existing.harness, laneId: existing.id, worktree: existing.worktree,
    branch: existing.branch, planned: existing.planned, prompt: existing.prompt,
    spendCapUsd: remainingUsd, model: existing.model, allowBash: existing.allow_bash,
    resumeSessionId: opts.freshSession ? null : existing.session_id, env: opts.env,
  });
  const attempt = existing.attempts + 1;
  const aKey = attemptKey(existing.id, attempt);
  const spendFile = spendFilePath(opts.stateDir);
  try {
    reserve(spendFile, aKey, remainingUsd, { label: existing.id });
  } catch (err) {
    if (err instanceof SpendCapExceeded) throw new CrewValidationError('SPEND_CAP_REACHED', err.message);
    throw err;
  }
  appendLogLine(
    existing.log_file,
    JSON.stringify({ type: 'gstack_crew_attempt', attempt, prior_spent_usd: existing.spent_usd, at: new Date().toISOString() }),
  );
  return { launch, attempt, aKey, spendFile };
}

/** Execute one prepared lane under hard spend-cap and wall-clock supervision. */
export async function executePreparedLane(opts: {
  repoRoot: string;
  stateDir: string;
  laneId: string;
  freshSession?: boolean;
  supervisorPid?: number | null;
  env?: NodeJS.ProcessEnv;
  graceMs?: number;
}): Promise<LaneRunResult> {
  const state0 = readCrewState(opts.stateDir, opts.repoRoot);
  const existing = state0.lanes[opts.laneId];
  if (!existing) throw new CrewValidationError('LANE_NOT_FOUND', `unknown lane ${JSON.stringify(opts.laneId)}`);

  const { launch, attempt, aKey, spendFile } = prepareAttemptReservation(existing, opts);

  let child: ChildProcess;
  try {
    child = spawn(launch.command, launch.args, {
      cwd: launch.cwd,
      env: opts.env ?? process.env,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (err: any) {
    release(spendFile, aKey);
    throw new CrewValidationError('SPAWN_FAILED', `failed to spawn ${launch.command}: ${err?.message ?? err}`);
  }

  const pid = child.pid ?? null;
  const pgid = process.platform !== 'win32' && pid ? pid : null;
  const startedAt = new Date().toISOString();
  mutateCrewState(opts.stateDir, opts.repoRoot, state0.base, (s) => {
    const rec = s.lanes[existing.id]!;
    rec.status = 'running';
    rec.stop_reason = null;
    rec.stop_detail = null;
    rec.pid = pid;
    rec.pgid = pgid;
    rec.supervisor_pid = opts.supervisorPid ?? null;
    rec.attempts = attempt;
    rec.started_at = startedAt;
    rec.stopped_at = null;
    rec.exit_code = null;
    rec.updated_at = startedAt;
  });

  const run: ActiveRunState = {
    priorSpentUsd: existing.spent_usd,
    cumulativeMax: 0,
    deltaSum: 0,
    hasCumulative: false,
    hasUsage: false,
    sessionId: opts.freshSession ? null : existing.session_id,
    stopReason: null,
    stopDetail: null,
    stopping: false,
    lastFlushAt: 0,
  };

  const triggerStop = (reason: StopReason, detail: string) => {
    if (run.stopping) return;
    run.stopping = true;
    run.stopReason = reason;
    run.stopDetail = detail;
    void terminateProcessGroup(pid, pgid, opts.graceMs ?? DEFAULT_GRACE_MS);
  };

  const flushTail = attachStreamSupervision({
    child,
    lane: existing,
    stateDir: opts.stateDir,
    repoRoot: opts.repoRoot,
    base: state0.base,
    run,
    triggerStop,
  });

  if (child.stdin) {
    child.stdin.on('error', () => { /* child may close stdin early */ });
    child.stdin.end(launch.stdinPrompt);
  }

  const wallTimer = setTimeout(() => {
    triggerStop('timeout', `wall-clock limit of ${existing.timeout_seconds}s reached`);
  }, existing.timeout_seconds * 1000);
  const onParentSignal = (sig: NodeJS.Signals) => triggerStop('stopped', `stopped on controller signal ${sig}`);
  process.once('SIGINT', onParentSignal);
  process.once('SIGTERM', onParentSignal);

  const { exitCode, spawnErr } = await new Promise<{ exitCode: number | null; spawnErr?: Error }>((resolve) => {
    child.once('error', (err) => resolve({ exitCode: null, spawnErr: err }));
    child.once('close', (code) => resolve({ exitCode: code }));
  });

  clearTimeout(wallTimer);
  process.removeListener('SIGINT', onParentSignal);
  process.removeListener('SIGTERM', onParentSignal);
  flushTail();

  return finalizeLaneRun({
    stateDir: opts.stateDir,
    repoRoot: opts.repoRoot,
    base: state0.base,
    lane: existing,
    attempt,
    run,
    exitCode,
    spawnErr,
  });
}
