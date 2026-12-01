/**
 * crew-local-state — durable lane state persistence, spend-ledger integration,
 * git worktree inspection and crash recovery for killed/exited workers.
 *
 * Writes atomically (lib/fs-atomic.ts, mode 0600) under a file lock
 * (lib/spend-ledger.ts withFileLock) so parallel lanes never corrupt state.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { atomicWriteSync } from '../../lib/fs-atomic';
import { spawnSync } from '../../lib/spawn-sync';
import { readLedger, settle, summarize, withFileLock, type SpendSummary } from '../../lib/spend-ledger';
import { scanLogFileFromOffset } from './crew-local-spend';
import {
  CREW_STATE_SCHEMA_VERSION,
  isActiveStatus,
  spendFilePath,
  stateFilePath,
  type CrewStateFile,
  type LaneRecord,
  type LaneStatusView,
  type LaneWorktreeInspect,
} from './crew-local-types';

export function isProcessAlive(pid: number | null | undefined): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code === 'EPERM';
  }
}

/** Check whether a worker leader OR any member of its POSIX process group is still alive. */
export function isProcessGroupAlive(pid: number | null | undefined, pgid: number | null | undefined): boolean {
  if (isProcessAlive(pid)) return true;
  if (process.platform !== 'win32' && typeof pgid === 'number' && Number.isInteger(pgid) && pgid > 0) {
    try {
      process.kill(-pgid, 0);
      return true;
    } catch (e: any) {
      return e?.code === 'EPERM';
    }
  }
  return false;
}

export function emptyCrewState(repoRoot: string, base: string, now = new Date()): CrewStateFile {
  const iso = now.toISOString();
  return {
    schema_version: CREW_STATE_SCHEMA_VERSION,
    repo_root: path.resolve(repoRoot),
    base,
    created_at: iso,
    updated_at: iso,
    lanes: {},
  };
}

export function readCrewState(stateDir: string, repoRoot: string, base = 'main'): CrewStateFile {
  const file = stateFilePath(stateDir);
  if (!fs.existsSync(file)) return emptyCrewState(repoRoot, base);
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as CrewStateFile;
  if (parsed.schema_version !== CREW_STATE_SCHEMA_VERSION || !parsed.lanes || typeof parsed.lanes !== 'object') {
    throw new Error(`${file}: invalid crew state schema_version ${String((parsed as any).schema_version)}`);
  }
  return parsed;
}

export function mutateCrewState<T>(
  stateDir: string,
  repoRoot: string,
  base: string,
  fn: (state: CrewStateFile) => T,
  now = new Date(),
): T {
  const file = stateFilePath(stateDir);
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  return withFileLock(file, () => {
    const state = readCrewState(stateDir, repoRoot, base);
    const out = fn(state);
    state.updated_at = now.toISOString();
    atomicWriteSync(file, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
    return out;
  });
}

export function attemptKey(laneId: string, attempt: number): string {
  return `${laneId}#${attempt}`;
}

/**
 * Reconcile active lanes against live OS processes. Any lane recorded as
 * `starting` or `running` whose worker, supervisor and starting owner are no
 * longer running transitions to `crashed`, preserving worktree, branch, full
 * log spend and session id so `resume` can pick up cleanly.
 */
export function reconcileCrewState(
  stateDir: string,
  repoRoot: string,
  base = 'main',
  opts: { isAlive?: (pid: number) => boolean; now?: Date } = {},
): { state: CrewStateFile; recovered: string[] } {
  const checkAlive = opts.isAlive ?? ((pid: number) => isProcessAlive(pid));
  const now = opts.now ?? new Date();
  const iso = now.toISOString();
  const recovered: string[] = [];
  const toSettle: Array<{ attempt: string; usd: number | 'unknown' }> = [];

  const file = stateFilePath(stateDir);
  if (!fs.existsSync(file)) {
    return { state: emptyCrewState(repoRoot, base, now), recovered };
  }

  const state = mutateCrewState(stateDir, repoRoot, base, (s) => {
    for (const lane of Object.values(s.lanes)) {
      if (!isActiveStatus(lane.status)) continue;
      const workerLive = lane.pid !== null && checkAlive(lane.pid);
      const supervisorLive = lane.supervisor_pid !== null && checkAlive(lane.supervisor_pid);
      const starterLive = lane.status === 'starting' && lane.starting_owner_pid !== null && checkAlive(lane.starting_owner_pid);
      if (workerLive || supervisorLive || starterLive) continue;

      const offset = typeof lane.attempt_log_offset === 'number' ? lane.attempt_log_offset : 0;
      const prior = typeof lane.attempt_prior_spent_usd === 'number' ? lane.attempt_prior_spent_usd : lane.spent_usd;
      const logSummary = scanLogFileFromOffset(lane.harness, lane.log_file, offset, prior, lane.model);
      if (logSummary.sessionId && !lane.session_id) lane.session_id = logSummary.sessionId;
      lane.spent_usd = Math.round(Math.max(lane.spent_usd, logSummary.totalUsd) * 1e6) / 1e6;
      if (!logSummary.hasUsage) lane.spend_unknown = true;

      const deadPid = lane.pid ?? lane.supervisor_pid ?? lane.starting_owner_pid;
      lane.status = 'crashed';
      lane.stop_reason = 'crashed';
      lane.stop_detail = deadPid
        ? `worker process died unexpectedly (pid ${deadPid} is no longer running)`
        : 'worker exited before recording a live process id';
      lane.pid = null;
      lane.pgid = null;
      lane.supervisor_pid = null;
      lane.starting_owner_pid = null;
      lane.stopped_at = iso;
      lane.updated_at = iso;
      recovered.push(lane.id);

      if (lane.attempts > 0) {
        toSettle.push({
          attempt: attemptKey(lane.id, lane.attempts),
          usd: logSummary.hasUsage ? logSummary.attemptUsd : 'unknown',
        });
      }
    }
    return s;
  }, now);

  const spendFile = spendFilePath(stateDir);
  if (fs.existsSync(spendFile)) {
    for (const item of toSettle) {
      try {
        settle(spendFile, item.attempt, item.usd, { now });
      } catch {
        // Already settled or no reservation open.
      }
    }
  }

  return { state, recovered };
}

/** Read git branch, HEAD commit SHA and clean/dirty state of a lane's worktree. */
export function inspectWorktreeGit(worktree: string): LaneWorktreeInspect {
  if (!worktree || !fs.existsSync(worktree)) {
    return { exists: false, branch: null, head_sha: null, dirty: false };
  }
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: worktree, encoding: 'utf8', timeout: 15_000 });
  const branch = spawnSync('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd: worktree, encoding: 'utf8', timeout: 15_000 });
  const status = spawnSync('git', ['status', '--porcelain'], { cwd: worktree, encoding: 'utf8', timeout: 15_000 });
  return {
    exists: true,
    branch: branch.status === 0 ? branch.stdout.trim() || null : null,
    head_sha: head.status === 0 ? head.stdout.trim() || null : null,
    dirty: status.status === 0 ? status.stdout.trim().length > 0 : false,
  };
}

export function readCrewSpendSummary(stateDir: string): SpendSummary {
  return summarize(readLedger(spendFilePath(stateDir), null));
}

export function buildStatusViews(
  stateDir: string,
  repoRoot: string,
  base = 'main',
  opts: { laneId?: string; isAlive?: (pid: number) => boolean; now?: Date } = {},
): { state: CrewStateFile; recovered: string[]; views: LaneStatusView[]; spend: SpendSummary } {
  const { state, recovered } = reconcileCrewState(stateDir, repoRoot, base, opts);
  const checkAlive = opts.isAlive ?? ((pid: number) => isProcessAlive(pid));
  const lanes: LaneRecord[] = opts.laneId
    ? (state.lanes[opts.laneId] ? [state.lanes[opts.laneId]!] : [])
    : Object.values(state.lanes).sort((a, b) => a.created_at.localeCompare(b.created_at));
  const views: LaneStatusView[] = lanes.map((lane) => ({
    lane,
    worktree: inspectWorktreeGit(lane.worktree),
    alive: (lane.pid !== null && checkAlive(lane.pid)) || (lane.supervisor_pid !== null && checkAlive(lane.supervisor_pid)),
  }));
  return { state, recovered, views, spend: readCrewSpendSummary(stateDir) };
}
