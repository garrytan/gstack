/**
 * crew-local-state — durable lane state persistence, spend-ledger integration,
 * boot-id/start-time PID identity verification, fail-closed git worktree
 * inspection and crash recovery for killed/unsupervised workers.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { atomicWriteSync } from '../../lib/fs-atomic';
import { spawnSync } from '../../lib/spawn-sync';
import { readLedger, settle, summarize, withFileLock, type SpendSummary } from '../../lib/spend-ledger';
import { scanLogFileFromOffset } from './crew-local-spend';
import {
  CREW_STATE_SCHEMA_VERSION,
  getLane,
  isActiveStatus,
  spendFilePath,
  stateFilePath,
  type CrewStateFile,
  type LaneRecord,
  type LaneStatusView,
  type LaneWorktreeInspect,
  type ProcessIdentity,
} from './crew-local-types';

const SYNC_WAIT_BUF = new Int32Array(new SharedArrayBuffer(4));
let cachedBootId: string | null | undefined;

/** Stable per-boot identifier (Linux boot_id, macOS kern.boottime) so post-reboot PID reuse is detected. */
export function currentBootId(): string | null {
  if (cachedBootId !== undefined) return cachedBootId;
  try {
    if (process.platform === 'linux' && fs.existsSync('/proc/sys/kernel/random/boot_id')) {
      cachedBootId = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || null;
      return cachedBootId;
    }
    if (process.platform === 'darwin') {
      const r = spawnSync('sysctl', ['-n', 'kern.boottime'], { encoding: 'utf8', timeout: 5_000 });
      cachedBootId = r.status === 0 ? (r.stdout ?? '').trim() || null : null;
      return cachedBootId;
    }
  } catch { /* fall through */ }
  cachedBootId = null;
  return cachedBootId;
}

/** Read a process's immutable start-time token (never reads process args or env). */
export function readProcessStartToken(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    if (process.platform === 'linux') {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const closeParen = stat.lastIndexOf(')');
      if (closeParen === -1) return null;
      const fields = stat.slice(closeParen + 2).trim().split(/\s+/);
      // Field 22 (1-indexed) is starttime; after comm (field 2), index 19 is field 22.
      return fields[19] || null;
    }
    if (process.platform === 'darwin') {
      const r = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 5_000 });
      return r.status === 0 ? (r.stdout ?? '').trim() || null : null;
    }
  } catch { /* process vanished or /proc unavailable */ }
  return null;
}

/** Snapshot boot_id + start_token for a newly started PID so stale recycled PIDs are never signaled. */
export function captureProcessIdentity(pid: number | null | undefined): ProcessIdentity | null {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return null;
  return { boot_id: currentBootId(), start_token: readProcessStartToken(pid) };
}

export function isProcessAlive(pid: number | null | undefined): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (e: any) {
    return e?.code === 'EPERM';
  }
  try {
    // A container without an init keeps an ended process as a zombie, which still answers signal 0.
    return process.platform !== 'linux' || !/\) Z [^)]*$/.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return true;
  }
}

/** Verify a recorded PID is both alive AND still the same process (same boot and start time). */
export function isTrackedProcessAlive(
  pid: number | null | undefined,
  identity: ProcessIdentity | null | undefined,
  checkAlive: (pid: number) => boolean = isProcessAlive,
  readStart: (pid: number) => string | null = readProcessStartToken,
  bootId: string | null = currentBootId(),
): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false;
  if (!checkAlive(pid)) return false;
  if (!identity) return true;
  if (identity.boot_id && bootId && identity.boot_id !== bootId) return false;
  if (identity.start_token) {
    const liveToken = readStart(pid);
    if (liveToken && liveToken !== identity.start_token) return false;
  }
  return true;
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

/** Synchronously terminate a verified worker process group (used during crash/orphan reconciliation). */
export function killProcessGroupSync(pid: number | null | undefined, pgid: number | null | undefined, graceMs = 250): void {
  if (!isProcessGroupAlive(pid, pgid)) return;
  if (process.platform === 'win32') {
    if (pid && pid > 0) spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { timeout: 10_000, windowsHide: true });
    return;
  }
  if (pgid && pgid > 0) { try { process.kill(-pgid, 'SIGTERM'); } catch { /* gone */ } }
  if (pid && pid > 0 && pid !== pgid) { try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ } }
  const deadline = Date.now() + Math.max(25, graceMs);
  while (Date.now() < deadline && isProcessGroupAlive(pid, pgid)) {
    Atomics.wait(SYNC_WAIT_BUF, 0, 0, 25);
  }
  if (isProcessGroupAlive(pid, pgid)) {
    if (pgid && pgid > 0) { try { process.kill(-pgid, 'SIGKILL'); } catch { /* gone */ } }
    if (pid && pid > 0 && pid !== pgid) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
  }
}

function nullProtoLanes(raw?: Record<string, LaneRecord>): Record<string, LaneRecord> {
  const map: Record<string, LaneRecord> = Object.create(null);
  if (raw) {
    for (const key of Object.keys(raw)) map[key] = raw[key]!;
  }
  return map;
}

export function emptyCrewState(repoRoot: string, base: string, now = new Date()): CrewStateFile {
  const iso = now.toISOString();
  return {
    schema_version: CREW_STATE_SCHEMA_VERSION,
    repo_root: path.resolve(repoRoot),
    base,
    created_at: iso,
    updated_at: iso,
    lanes: nullProtoLanes(),
  };
}

export function readCrewState(stateDir: string, repoRoot: string, base = 'main'): CrewStateFile {
  const file = stateFilePath(stateDir);
  if (!fs.existsSync(file)) return emptyCrewState(repoRoot, base);
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as CrewStateFile;
  if (parsed.schema_version !== CREW_STATE_SCHEMA_VERSION || !parsed.lanes || typeof parsed.lanes !== 'object') {
    throw new Error(`${file}: invalid crew state schema_version ${String((parsed as any).schema_version)}`);
  }
  return { ...parsed, lanes: nullProtoLanes(parsed.lanes) };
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

export function attemptKey(laneId: string, attempt: number, runId?: string | null): string {
  return `${runId ? `${laneId}:${runId}` : laneId}#${attempt}`;
}

/**
 * Reconcile active lanes against live OS processes with PID-identity checks:
 *   - Never signals a recycled PID whose boot_id or start_token does not match.
 *   - If a running lane's supervisor died while its verified worker stayed alive,
 *     terminates the unsupervised worker group and marks it crashed.
 *   - Settles spend.json BEFORE transitioning state.json to crashed so open
 *     reservations are never silently dropped on failure.
 */
export function reconcileCrewState(
  stateDir: string,
  repoRoot: string,
  base = 'main',
  opts: {
    isAlive?: (pid: number) => boolean;
    readStart?: (pid: number) => string | null;
    bootId?: string | null;
    killGroup?: (pid: number | null, pgid: number | null) => void;
    now?: Date;
  } = {},
): { state: CrewStateFile; recovered: string[] } {
  const checkAlive = opts.isAlive ?? ((pid: number) => isProcessAlive(pid));
  const readStart = opts.readStart ?? readProcessStartToken;
  const bootId = opts.bootId !== undefined ? opts.bootId : currentBootId();
  const killGroup = opts.killGroup ?? ((pid, pgid) => killProcessGroupSync(pid, pgid));
  const now = opts.now ?? new Date();
  const iso = now.toISOString();
  const recovered: string[] = [];

  const file = stateFilePath(stateDir);
  if (!fs.existsSync(file)) {
    return { state: emptyCrewState(repoRoot, base, now), recovered };
  }

  const spendFile = spendFilePath(stateDir);
  const state = mutateCrewState(stateDir, repoRoot, base, (s) => {
    for (const lane of Object.values(s.lanes)) {
      if (!isActiveStatus(lane.status)) continue;
      const workerLive = isTrackedProcessAlive(lane.pid, lane.pid_identity, checkAlive, readStart, bootId);
      const supervisorLive = isTrackedProcessAlive(lane.supervisor_pid, lane.supervisor_identity, checkAlive, readStart, bootId);
      const starterLive = lane.status === 'starting' &&
        isTrackedProcessAlive(lane.starting_owner_pid, lane.starting_owner_identity, checkAlive, readStart, bootId);

      const unsupervisedWorker = lane.status === 'running' && lane.supervisor_pid !== null && !supervisorLive;
      if (!unsupervisedWorker && (workerLive || supervisorLive || starterLive)) continue;

      // Only signal if the worker is verified live OR (same boot, leader pid is dead, and orphaned group children remain).
      const rebooted = Boolean(lane.pid_identity?.boot_id && bootId && lane.pid_identity.boot_id !== bootId);
      const recycledLeader = Boolean(lane.pid !== null && checkAlive(lane.pid) && !workerLive);
      if (workerLive) {
        killGroup(lane.pid, lane.pgid);
      } else if (!rebooted && !recycledLeader && isProcessGroupAlive(null, lane.pgid)) {
        killGroup(null, lane.pgid);
      }

      const offset = typeof lane.attempt_log_offset === 'number' ? lane.attempt_log_offset : 0;
      const prior = typeof lane.attempt_prior_spent_usd === 'number' ? lane.attempt_prior_spent_usd : lane.spent_usd;
      const logSummary = scanLogFileFromOffset(lane.harness, lane.log_file, offset, prior, lane.model);

      // Settle spend.json BEFORE marking lane inactive so lock/IO errors fail closed instead of orphaning reservations.
      if (lane.attempts > 0 && fs.existsSync(spendFile)) {
        settle(
          spendFile,
          attemptKey(lane.id, lane.attempts, lane.run_id),
          logSummary.hasUsage ? logSummary.attemptUsd : 'unknown',
          { now },
        );
      }

      if (logSummary.sessionId) lane.session_id = logSummary.sessionId;
      lane.spent_usd = Math.round(Math.max(lane.spent_usd, logSummary.totalUsd) * 1e6) / 1e6;
      if (!logSummary.hasUsage) lane.spend_unknown = true;

      const deadPid = lane.supervisor_pid ?? lane.pid ?? lane.starting_owner_pid;
      lane.status = 'crashed';
      lane.stop_reason = 'crashed';
      lane.stop_detail = unsupervisedWorker && workerLive
        ? `supervisor died (pid ${lane.supervisor_pid}); terminated unsupervised worker`
        : deadPid
          ? `worker process died unexpectedly (pid ${deadPid} is no longer running)`
          : 'worker exited before recording a live process id';
      lane.pid = null;
      lane.pgid = null;
      lane.pid_identity = null;
      lane.supervisor_pid = null;
      lane.supervisor_identity = null;
      lane.starting_owner_pid = null;
      lane.starting_owner_identity = null;
      lane.stopped_at = iso;
      lane.updated_at = iso;
      recovered.push(lane.id);
    }
    return s;
  }, now);

  return { state, recovered };
}

/** Read git branch, HEAD commit SHA and clean/dirty state of a lane's worktree (fails closed on git status errors). */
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
    dirty: status.status !== 0 || status.stdout.trim().length > 0,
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
  const selected = opts.laneId ? getLane(state.lanes, opts.laneId) : undefined;
  const lanes: LaneRecord[] = opts.laneId
    ? (selected ? [selected] : [])
    : Object.values(state.lanes).sort((a, b) => a.created_at.localeCompare(b.created_at));
  const views: LaneStatusView[] = lanes.map((lane) => ({
    lane,
    worktree: inspectWorktreeGit(lane.worktree),
    alive: isTrackedProcessAlive(lane.pid, lane.pid_identity, checkAlive) ||
      isTrackedProcessAlive(lane.supervisor_pid, lane.supervisor_identity, checkAlive),
  }));
  return { state, recovered, views, spend: readCrewSpendSummary(stateDir) };
}
