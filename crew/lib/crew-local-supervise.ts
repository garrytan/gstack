/**
 * crew-local-supervise — process-group supervision, live spend-cap & timeout
 * enforcement, spend-ledger reserve/settle/release, separate stdout/stderr
 * logs, and graceful teardown for one local `claude -p` or `codex exec` worker.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { release, reserve, settle } from '../../lib/spend-ledger';
import { spawnSync } from '../../lib/spawn-sync';
import { buildLaunchSpec, type LaunchSpec } from './crew-local-policy';
import { CodexAnswers, laneLedgerLabel, laneWorstCaseSpendUsd, SpendTracker } from './crew-local-spend';
import {
  attemptKey,
  captureProcessIdentity,
  inspectWorktreeGit,
  isProcessGroupAlive,
  isTrackedProcessAlive,
  mutateCrewState,
} from './crew-local-state';
import {
  CrewValidationError,
  getLane,
  laneStderrLogPath,
  spendFilePath,
  type LaneRecord,
  type LaneRunResult,
  type LaneStatus,
  type StopReason,
} from './crew-local-types';

const DEFAULT_GRACE_MS = 2_000;
export const SUPERVISOR_SIGNALS: readonly NodeJS.Signals[] =
  process.platform === 'win32' ? ['SIGTERM', 'SIGINT'] : ['SIGTERM', 'SIGINT', 'SIGHUP', 'SIGQUIT'];
const PIPE_DRAIN_MS = 250;
const CODEX_LOOK_MS = 1_000;
const round6 = (n: number) => Math.round(n * 1e6) / 1e6;

function sendSignal(pid: number | null, pgid: number | null, signal: NodeJS.Signals): void {
  if (process.platform === 'win32') {
    if (pid && pid > 0) {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { timeout: 10_000, windowsHide: true });
    }
    return;
  }
  if (pgid && pgid > 0) {
    try { process.kill(-pgid, signal); } catch { /* group already gone */ }
  }
  if (pid && pid > 0 && pid !== pgid) {
    try { process.kill(pid, signal); } catch { /* leader already gone */ }
  }
}

/** Terminate a worker process group cleanly (SIGTERM -> grace -> SIGKILL, or taskkill /T /F on Windows). */
export async function terminateProcessGroup(
  pid: number | null,
  pgid: number | null,
  graceMs = DEFAULT_GRACE_MS,
): Promise<boolean> {
  if (!isProcessGroupAlive(pid, pgid)) return false;
  sendSignal(pid, pgid, 'SIGTERM');
  if (process.platform === 'win32') return true;
  const deadline = Date.now() + Math.max(50, graceMs);
  while (Date.now() < deadline && isProcessGroupAlive(pid, pgid)) {
    await Bun.sleep(40);
  }
  if (isProcessGroupAlive(pid, pgid)) {
    sendSignal(pid, pgid, 'SIGKILL');
    const killDeadline = Date.now() + 500;
    while (Date.now() < killDeadline && isProcessGroupAlive(pid, pgid)) {
      await Bun.sleep(25);
    }
  }
  return true;
}

interface ActiveRun {
  tracker: SpendTracker;
  stopReason: StopReason | null;
  stopDetail: string | null;
  stopPromise: Promise<boolean> | null;
  child: ChildProcess | null;
  pgid: number | null;
}

function attachStreamSupervision(
  child: ChildProcess,
  logStream: fs.WriteStream,
  stderrStream: fs.WriteStream,
  run: ActiveRun,
  spendCapUsd: number,
  remainingUsd: number,
  triggerStop: (reason: StopReason, detail: string) => void,
  answers: CodexAnswers | null,
): () => void {
  let stdoutBuf = '';
  const handleLine = (line: string) => {
    logStream.write(line + '\n');
    if (!line.trim()) return;
    run.tracker.ingestLine(line);
    if (!run.stopReason && run.tracker.attemptUsd() >= remainingUsd) {
      const worstCaseNow = round6((spendCapUsd - remainingUsd) + run.tracker.attemptUsd());
      triggerStop(
        'spend_cap',
        `lane reached --spend-cap $${spendCapUsd.toFixed(4)} (attempt $${run.tracker.attemptUsd().toFixed(4)} >= remaining $${remainingUsd.toFixed(4)}, worst-case $${worstCaseNow.toFixed(4)})`,
      );
    }
  };
  child.stdout?.on('data', (chunk: Buffer) => {
    stdoutBuf += chunk.toString('utf8');
    let nl = stdoutBuf.indexOf('\n');
    while (nl !== -1) {
      handleLine(stdoutBuf.slice(0, nl));
      stdoutBuf = stdoutBuf.slice(nl + 1);
      nl = stdoutBuf.indexOf('\n');
    }
  });
  child.stdout?.on('end', () => {
    if (stdoutBuf.length > 0) handleLine(stdoutBuf);
    stdoutBuf = '';
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    stderrStream.write(chunk);
  });
  if (!answers) return () => {};
  const look = () => {
    let usd = 0;
    try { if (run.tracker.sessionId) usd = answers.next(run.tracker.sessionId); } catch { /* looked at again a second later */ }
    if (usd > 0) handleLine(JSON.stringify({ type: 'gstack_codex_answers', cost_usd: usd }));
  };
  const timer = setInterval(look, CODEX_LOOK_MS);
  return () => { clearInterval(timer); look(); };
}

function claimLaneForAttempt(
  stateDir: string,
  repoRoot: string,
  base: string,
  laneId: string,
): { lane: LaneRecord; attempt: number; remainingUsd: number; priorSpentUsd: number; logOffset: number } {
  const now = new Date().toISOString();
  const claimed = mutateCrewState(stateDir, repoRoot, base, (s) => {
    const rec = getLane(s.lanes, laneId);
    if (!rec) throw new CrewValidationError('LANE_NOT_FOUND', `unknown lane ${JSON.stringify(laneId)}`);
    if (rec.status === 'running') {
      throw new CrewValidationError('LANE_ALREADY_RUNNING', `lane ${laneId} is already running (pid ${rec.pid ?? 'unknown'})`);
    }
    if (rec.status !== 'starting') {
      throw new CrewValidationError(
        'LANE_NOT_STARTING',
        `lane ${laneId} is in state '${rec.status}' and cannot be started directly; use 'resume'`,
      );
    }
    if (
      rec.supervisor_pid !== null &&
      rec.supervisor_pid !== process.pid &&
      isTrackedProcessAlive(rec.supervisor_pid, rec.supervisor_identity)
    ) {
      throw new CrewValidationError('LANE_ALREADY_RUNNING', `lane ${laneId} is already starting (supervisor ${rec.supervisor_pid})`);
    }
    const worstCase = laneWorstCaseSpendUsd(stateDir, rec);
    const remainingUsd = round6(rec.spend_cap_usd - worstCase);
    if (remainingUsd <= 0) {
      throw new CrewValidationError(
        'SPEND_CAP_REACHED',
        `lane ${laneId} has already reached --spend-cap $${rec.spend_cap_usd.toFixed(4)} (worst-case spent $${worstCase.toFixed(4)}); raise --spend-cap to resume`,
      );
    }
    const logOffset = fs.existsSync(rec.log_file) ? fs.statSync(rec.log_file).size : 0;
    const priorSpentUsd = round6(rec.spent_usd);
    rec.attempts += 1;
    rec.attempt_prior_spent_usd = priorSpentUsd;
    rec.attempt_log_offset = logOffset;
    rec.status = 'starting';
    rec.stop_reason = null;
    rec.stop_detail = null;
    rec.stopped_at = null;
    rec.exit_code = null;
    rec.pid = null;
    rec.pgid = null;
    rec.pid_identity = null;
    rec.supervisor_pid = process.pid;
    rec.supervisor_identity = captureProcessIdentity(process.pid);
    rec.starting_owner_pid = null;
    rec.starting_owner_identity = null;
    rec.started_at = rec.started_at ?? now;
    rec.updated_at = now;
    return { lane: { ...rec }, attempt: rec.attempts, remainingUsd, priorSpentUsd, logOffset };
  });

  try {
    reserve(spendFilePath(stateDir), attemptKey(laneId, claimed.attempt, claimed.lane.run_id), claimed.remainingUsd, {
      label: laneLedgerLabel(laneId, claimed.lane.run_id),
    });
  } catch (err) {
    mutateCrewState(stateDir, repoRoot, base, (s) => {
      const rec = getLane(s.lanes, laneId);
      if (!rec) return;
      rec.status = 'failed';
      rec.stop_reason = 'failed';
      rec.stop_detail = `spend reservation failed: ${err instanceof Error ? err.message : String(err)}`;
      rec.supervisor_pid = null;
      rec.stopped_at = new Date().toISOString();
      rec.updated_at = rec.stopped_at;
    });
    throw err;
  }

  return claimed;
}

function resolveFinalOutcome(
  run: ActiveRun,
  exitCode: number | null,
  spawnErr: Error | null,
): { status: LaneStatus; stopReason: StopReason; stopDetail: string | null } {
  if (run.stopReason) {
    const status: LaneStatus =
      run.stopReason === 'spend_cap' || run.stopReason === 'timeout' || run.stopReason === 'stopped'
        ? 'stopped'
        : 'failed';
    return { status, stopReason: run.stopReason, stopDetail: run.stopDetail };
  }
  if (spawnErr) {
    return { status: 'failed', stopReason: 'failed', stopDetail: `failed to spawn worker: ${spawnErr.message}` };
  }
  if (run.tracker.terminalError) {
    const isCap = run.tracker.terminalError.kind === 'spend_cap';
    return {
      status: isCap ? 'stopped' : 'failed',
      stopReason: isCap ? 'spend_cap' : 'failed',
      stopDetail: run.tracker.terminalError.detail,
    };
  }
  if (exitCode === 0) {
    return { status: 'completed', stopReason: 'completed', stopDetail: null };
  }
  return { status: 'failed', stopReason: 'failed', stopDetail: `worker exited with code ${exitCode ?? 'signal'}` };
}

function finalizeLaneRun(opts: {
  stateDir: string;
  repoRoot: string;
  base: string;
  lane: LaneRecord;
  attempt: number;
  run: ActiveRun;
  exitCode: number | null;
  spawnErr: Error | null;
  neverSpawned?: boolean;
}): LaneRunResult {
  const spendFile = spendFilePath(opts.stateDir);
  const key = attemptKey(opts.lane.id, opts.attempt, opts.lane.run_id);
  const attemptUsd = opts.run.tracker.attemptUsd();
  const releaseUnused = Boolean((opts.spawnErr || opts.neverSpawned) && !opts.run.tracker.hasUsage);

  if (releaseUnused) {
    try { release(spendFile, key); } catch { /* reservation already closed */ }
  } else {
    try {
      settle(spendFile, key, opts.run.tracker.hasUsage ? attemptUsd : 'unknown');
    } catch { /* reservation already settled */ }
  }

  const outcome = resolveFinalOutcome(opts.run, opts.exitCode, opts.spawnErr);
  const worktreeInfo = inspectWorktreeGit(opts.lane.worktree);
  const finishedAt = new Date().toISOString();
  const finalTotalUsd = opts.run.tracker.totalUsd();

  const updated = mutateCrewState(opts.stateDir, opts.repoRoot, opts.base, (s) => {
    const rec = getLane(s.lanes, opts.lane.id);
    if (!rec) return { ...opts.lane, status: outcome.status, stop_reason: outcome.stopReason, stop_detail: outcome.stopDetail };
    const externallyStopped =
      opts.run.stopReason === null && rec.stop_reason === 'stopped';
    rec.status = externallyStopped ? 'stopped' : outcome.status;
    rec.stop_reason = externallyStopped ? 'stopped' : outcome.stopReason;
    rec.stop_detail = externallyStopped ? (rec.stop_detail ?? 'stopped by user') : outcome.stopDetail;
    rec.spent_usd = round6(Math.max(rec.spent_usd, finalTotalUsd));
    if (!opts.run.tracker.hasUsage && !releaseUnused) rec.spend_unknown = true;
    rec.session_id = opts.run.tracker.sessionId ?? rec.session_id;
    rec.head_sha = worktreeInfo.head_sha ?? rec.head_sha;
    rec.pid = null;
    rec.pgid = null;
    rec.pid_identity = null;
    rec.supervisor_pid = null;
    rec.supervisor_identity = null;
    rec.starting_owner_pid = null;
    rec.starting_owner_identity = null;
    rec.exit_code = opts.exitCode;
    rec.stopped_at = finishedAt;
    rec.updated_at = finishedAt;
    return { ...rec };
  });

  return {
    lane: updated,
    exit_code: opts.exitCode,
    stopped_by_cap: updated.stop_reason === 'spend_cap' || updated.stop_reason === 'timeout',
    detached: false,
  };
}

function buildSpecOrFail(
  stateDir: string,
  repoRoot: string,
  base: string,
  lane: LaneRecord,
  attempt: number,
  remainingUsd: number,
  env?: NodeJS.ProcessEnv,
): LaunchSpec {
  try {
    return buildLaunchSpec({
      harness: lane.harness,
      laneId: lane.id,
      worktree: lane.worktree,
      branch: lane.branch,
      planned: lane.planned,
      prompt: lane.prompt,
      spendCapUsd: remainingUsd,
      model: lane.model,
      allowBash: lane.allow_bash,
      resumeSessionId: lane.session_id,
      env,
    });
  } catch (err) {
    try { release(spendFilePath(stateDir), attemptKey(lane.id, attempt, lane.run_id)); } catch { /* ignore */ }
    mutateCrewState(stateDir, repoRoot, base, (s) => {
      const rec = getLane(s.lanes, lane.id);
      if (!rec) return;
      rec.status = 'failed';
      rec.stop_reason = 'failed';
      rec.stop_detail = err instanceof Error ? err.message : String(err);
      rec.supervisor_pid = null;
      rec.stopped_at = new Date().toISOString();
      rec.updated_at = rec.stopped_at;
    });
    throw err;
  }
}

function awaitChildCompletion(
  child: ChildProcess,
  run: ActiveRun,
  graceMs: number,
): Promise<{ exitCode: number | null; spawnErr: Error | null }> {
  return new Promise((resolve) => {
    let settled = false;
    let exitCode: number | null = null;
    let spawnErr: Error | null = null;
    let drainTimer: ReturnType<typeof setTimeout> | null = null;
    const done = () => {
      if (settled) return;
      settled = true;
      if (drainTimer) clearTimeout(drainTimer);
      resolve({ exitCode, spawnErr });
    };
    child.once('error', (err) => {
      spawnErr = err;
      done();
    });
    child.once('exit', (code) => {
      exitCode = code;
      // Always bound stdio drain after leader exit and reap any surviving process-group
      // grandchildren so leaked file descriptors never hang until --timeout or deadlock.
      if (!run.stopPromise && isProcessGroupAlive(null, run.pgid)) {
        run.stopPromise = terminateProcessGroup(null, run.pgid, Math.min(graceMs, PIPE_DRAIN_MS));
      }
      const armDrain = () => {
        drainTimer = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          done();
        }, PIPE_DRAIN_MS);
        drainTimer.unref?.();
      };
      if (run.stopPromise) void run.stopPromise.finally(armDrain);
      else armDrain();
    });
    child.once('close', (code) => {
      if (exitCode === null) exitCode = code;
      done();
    });
  });
}

function closeStream(stream: fs.WriteStream): Promise<void> {
  return new Promise((resolve) => {
    if (stream.destroyed || stream.writableEnded) { resolve(); return; }
    stream.once('error', () => resolve());
    stream.end(() => resolve());
  });
}

/**
 * Execute one prepared lane in the current process: atomically claim & reserve
 * remaining spend, register signal/abort handlers before spawn, separate stdout
 * JSONL from stderr logs, enforce --spend-cap (against remainingUsd) and
 * --timeout across the entire process group, and settle state.json + spend.json.
 */
function abortBeforeClaim(stateDir: string, repoRoot: string, base: string, laneId: string): LaneRunResult {
  const now = new Date().toISOString();
  const updated = mutateCrewState(stateDir, repoRoot, base, (s) => {
    const rec = getLane(s.lanes, laneId);
    if (!rec) throw new CrewValidationError('LANE_NOT_FOUND', `unknown lane ${JSON.stringify(laneId)}`);
    rec.status = 'stopped';
    rec.stop_reason = 'stopped';
    rec.stop_detail = 'aborted by controller before launch';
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
  return { lane: updated, exit_code: null, stopped_by_cap: false, detached: false };
}

export async function executePreparedLane(opts: {
  repoRoot: string;
  stateDir: string;
  base: string;
  laneId: string;
  env?: NodeJS.ProcessEnv;
  graceMs?: number;
  signal?: AbortSignal;
}): Promise<LaneRunResult> {
  if (opts.signal?.aborted) {
    return abortBeforeClaim(opts.stateDir, opts.repoRoot, opts.base, opts.laneId);
  }
  const { lane, attempt, remainingUsd, priorSpentUsd } = claimLaneForAttempt(
    opts.stateDir, opts.repoRoot, opts.base, opts.laneId,
  );
  const spec = buildSpecOrFail(opts.stateDir, opts.repoRoot, opts.base, lane, attempt, remainingUsd, opts.env);

  fs.mkdirSync(path.dirname(lane.log_file), { recursive: true, mode: 0o700 });
  const stderrPath = lane.stderr_log_file || laneStderrLogPath(opts.stateDir, lane.id, lane.run_id);
  const logStream = fs.createWriteStream(lane.log_file, { flags: 'a', mode: 0o600 });
  const stderrStream = fs.createWriteStream(stderrPath, { flags: 'a', mode: 0o600 });
  logStream.on('error', () => { /* ignore transient log errors */ });
  stderrStream.on('error', () => { /* ignore transient stderr log errors */ });
  logStream.write(JSON.stringify({
    type: 'gstack_crew_attempt',
    attempt,
    prior_spent_usd: priorSpentUsd,
    at: new Date().toISOString(),
  }) + '\n');

  const run: ActiveRun = {
    tracker: new SpendTracker(lane.harness, lane.model, priorSpentUsd),
    stopReason: null,
    stopDetail: null,
    stopPromise: null,
    child: null,
    pgid: null,
  };
  const graceMs = opts.graceMs ?? DEFAULT_GRACE_MS;

  const triggerStop = (reason: StopReason, detail: string) => {
    if (run.stopReason) return;
    run.stopReason = reason;
    run.stopDetail = detail;
    if (run.child?.pid) run.stopPromise = terminateProcessGroup(run.child.pid, run.pgid, graceMs);
  };

  const onSig = (sig: NodeJS.Signals) => triggerStop('stopped', `supervisor received ${sig}`);
  const onAbort = () => triggerStop('stopped', 'aborted by controller');
  if (!opts.signal) {
    for (const sig of SUPERVISOR_SIGNALS) process.on(sig, onSig);
  }
  if (opts.signal?.aborted) onAbort();
  else opts.signal?.addEventListener('abort', onAbort, { once: true });

  const timeoutHandle = setTimeout(() => {
    triggerStop('timeout', `lane exceeded --timeout ${lane.timeout_seconds}s`);
  }, lane.timeout_seconds * 1_000);
  timeoutHandle.unref?.();

  let exitCode: number | null = null;
  let spawnErr: Error | null = null;
  let neverSpawned = false;
  try {
    if (run.stopReason) {
      neverSpawned = true;
    } else {
      const startedAt = Date.now();
      const child = spawn(spec.command, spec.args, {
        cwd: spec.cwd,
        env: { ...(opts.env ?? process.env), GSTACK_CREW_WORKER: lane.id },
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });
      run.child = child;
      run.pgid = process.platform !== 'win32' && child.pid ? child.pid : null;
      if (run.stopReason && child.pid) run.stopPromise = terminateProcessGroup(child.pid, run.pgid, graceMs);

      try {
        mutateCrewState(opts.stateDir, opts.repoRoot, opts.base, (s) => {
          const rec = getLane(s.lanes, lane.id);
          if (!rec) throw new CrewValidationError('LANE_NOT_FOUND', `lane ${lane.id} disappeared during startup`);
          rec.status = 'running';
          rec.pid = child.pid ?? null;
          rec.pgid = run.pgid;
          rec.pid_identity = captureProcessIdentity(child.pid);
          rec.supervisor_pid = process.pid;
          rec.supervisor_identity = captureProcessIdentity(process.pid);
          rec.starting_owner_pid = null;
          rec.starting_owner_identity = null;
          rec.updated_at = new Date().toISOString();
        });
        const answers = lane.harness === 'codex' ? new CodexAnswers(opts.env ?? process.env, startedAt, lane.model) : null;
        const lastLook = attachStreamSupervision(child, logStream, stderrStream, run, lane.spend_cap_usd, remainingUsd, triggerStop, answers);
        child.stdin?.on('error', () => { /* child closed stdin early */ });
        child.stdin?.end(spec.stdinPrompt);
        try { ({ exitCode, spawnErr } = await awaitChildCompletion(child, run, graceMs)); } finally { lastLook(); }
      } catch (postSpawnErr) {
        spawnErr = postSpawnErr instanceof Error ? postSpawnErr : new Error(String(postSpawnErr));
        if (child.pid) await terminateProcessGroup(child.pid, run.pgid, graceMs);
      }
    }
  } finally {
    clearTimeout(timeoutHandle);
    if (!opts.signal) {
      for (const sig of SUPERVISOR_SIGNALS) process.off(sig, onSig);
    }
    opts.signal?.removeEventListener('abort', onAbort);
    if (run.stopPromise) await run.stopPromise;
    await Promise.all([closeStream(logStream), closeStream(stderrStream)]);
  }

  return finalizeLaneRun({
    stateDir: opts.stateDir,
    repoRoot: opts.repoRoot,
    base: opts.base,
    lane,
    attempt,
    run,
    exitCode,
    spawnErr,
    neverSpawned,
  });
}
