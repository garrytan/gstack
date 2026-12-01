/**
 * crew-local-worktree — git worktree lifecycle (under lib/git-worktree-lock.ts),
 * planned-file conflict checks (over crew/lib/lane-ownership.ts) and merge
 * delegation strictly through bin/gstack-ship-queue.
 *
 * Local workers never merge. Every merge handoff goes through gstack-ship-queue.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { defaultBaseBranch } from '../../lib/default-base';
import { withWorktreeLock } from '../../lib/git-worktree-lock';
import { BIN_DIR, runScriptSync } from '../../lib/script-invocation';
import { globToRegExp } from '../../lib/ship-policy';
import { spawnSync } from '../../lib/spawn-sync';
import { laneCheck, renderLaneCheck, resolveRef } from './lane-ownership';
import { inspectWorktreeGit, mutateCrewState, reconcileCrewState } from './crew-local-state';
import {
  CrewValidationError,
  isActiveStatus,
  worktreesRootPath,
  type CrewStateFile,
  type LaneRecord,
} from './crew-local-types';

const FULL_SHA_RE = /^[0-9a-f]{40}$/;

function git(cwd: string, args: string[]): { ok: boolean; out: string; err: string } {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 60_000 });
  return {
    ok: r.status === 0,
    out: (r.stdout ?? '').trim(),
    err: (r.stderr ?? '').trim(),
  };
}

/** Resolve the repository root from any working directory inside it. */
export function resolveRepoRoot(cwd: string): string {
  const r = git(cwd, ['rev-parse', '--show-toplevel']);
  if (!r.ok || !r.out) {
    throw new CrewValidationError('NOT_A_GIT_REPO', `${cwd} is not inside a git repository`);
  }
  return path.resolve(r.out);
}

/** Pick the base ref for new worktrees: explicit --base, else origin/HEAD / main / HEAD. */
export function resolveCrewBase(repoRoot: string, explicitBase?: string): string {
  if (explicitBase && explicitBase.trim()) {
    const ref = explicitBase.trim();
    if (!git(repoRoot, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).ok) {
      throw new CrewValidationError('BASE_NOT_FOUND', `base ref ${JSON.stringify(ref)} does not resolve to a commit`);
    }
    return ref;
  }
  const detected = defaultBaseBranch(repoRoot);
  if (detected.branch) {
    const remoteRef = `${detected.remote ?? 'origin'}/${detected.branch}`;
    if (git(repoRoot, ['rev-parse', '--verify', '--quiet', `${remoteRef}^{commit}`]).ok) return remoteRef;
    if (git(repoRoot, ['rev-parse', '--verify', '--quiet', `${detected.branch}^{commit}`]).ok) return detected.branch;
  }
  for (const fallback of ['origin/main', 'main', 'origin/master', 'master', 'HEAD']) {
    if (git(repoRoot, ['rev-parse', '--verify', '--quiet', `${fallback}^{commit}`]).ok) return fallback;
  }
  throw new CrewValidationError('BASE_NOT_FOUND', 'could not resolve a base commit (repository has no commits yet)');
}

function concretePrefix(pattern: string): string {
  const clean = pattern.replace(/^\.?\/+/, '');
  const idx = clean.search(/[*?[]/);
  return idx < 0 ? clean : clean.slice(0, idx).replace(/\/+$/, '');
}

/** Conservative overlap check between two planned file/glob specs. */
export function plannedPatternsOverlap(a: string, b: string): boolean {
  const pa = a.trim().replace(/^\.?\/+/, '');
  const pb = b.trim().replace(/^\.?\/+/, '');
  if (!pa || !pb) return false;
  if (pa === pb) return true;
  if (globToRegExp(pa).test(pb) || globToRegExp(pb).test(pa)) return true;
  const preA = concretePrefix(pa);
  const preB = concretePrefix(pb);
  if (pa.includes('*') && preA && (pb === preA || pb.startsWith(`${preA}/`))) return true;
  if (pb.includes('*') && preB && (pa === preB || pa.startsWith(`${preB}/`))) return true;
  return false;
}

/**
 * Verify a candidate lane's planned files do not intersect any non-landed
 * sibling lane's declared plan or committed branch diff (via crew/lib/lane-ownership.ts).
 */
export function assertNoPlannedConflicts(opts: {
  repoRoot: string;
  base: string;
  laneId: string;
  planned: readonly string[];
  state: CrewStateFile;
}): void {
  const planned = opts.planned.map((p) => p.trim()).filter(Boolean);
  if (planned.length === 0) return;

  const siblings = Object.values(opts.state.lanes).filter(
    (l) => l.id !== opts.laneId && l.status !== 'landed',
  );
  const declaredHits: string[] = [];
  for (const sib of siblings) {
    for (const mine of planned) {
      for (const theirs of sib.planned) {
        if (plannedPatternsOverlap(mine, theirs)) {
          declaredHits.push(`${mine} overlaps ${sib.id} (${theirs})`);
        }
      }
    }
  }
  if (declaredHits.length > 0) {
    throw new CrewValidationError(
      'LANE_CONFLICT',
      `planned file conflict with in-flight lane(s): ${declaredHits.join('; ')}`,
    );
  }

  const branches = siblings
    .map((s) => s.branch)
    .filter((b) => resolveRef(opts.repoRoot, b) !== null);
  if (branches.length === 0) return;

  const check = laneCheck({
    cwd: opts.repoRoot,
    planned: [...planned],
    branches,
    base: opts.base,
  });
  if (check.verdict === 'conflicts') {
    throw new CrewValidationError('LANE_CONFLICT', renderLaneCheck(check).trim());
  }
}

/** Create a dedicated git worktree and branch under lib/git-worktree-lock.ts. */
export function createLaneWorktree(opts: {
  repoRoot: string;
  stateDir: string;
  laneId: string;
  branch: string;
  base: string;
}): string {
  const worktree = path.join(worktreesRootPath(opts.stateDir), opts.laneId);
  fs.mkdirSync(path.dirname(worktree), { recursive: true, mode: 0o700 });
  if (fs.existsSync(worktree)) {
    throw new CrewValidationError('WORKTREE_EXISTS', `worktree path already exists: ${worktree}`);
  }
  const branchExists = git(opts.repoRoot, ['rev-parse', '--verify', '--quiet', `refs/heads/${opts.branch}`]).ok;
  const res = withWorktreeLock(opts.repoRoot, () =>
    branchExists
      ? git(opts.repoRoot, ['worktree', 'add', '-q', worktree, opts.branch])
      : git(opts.repoRoot, ['worktree', 'add', '-q', '-b', opts.branch, worktree, opts.base]),
  );
  if (!res.ok) {
    throw new CrewValidationError(
      'WORKTREE_CREATE_FAILED',
      `failed to create worktree for ${opts.laneId} on ${opts.branch}: ${res.err || res.out}`,
    );
  }
  return worktree;
}

/** Ensure a crashed/stopped lane's worktree exists on its recorded branch before resume. */
export function ensureResumeWorktree(repoRoot: string, lane: LaneRecord): string {
  if (fs.existsSync(lane.worktree)) {
    const info = inspectWorktreeGit(lane.worktree);
    if (!info.head_sha) {
      throw new CrewValidationError('WORKTREE_CORRUPT', `existing worktree ${lane.worktree} is not a valid git checkout`);
    }
    return lane.worktree;
  }
  const branchExists = git(repoRoot, ['rev-parse', '--verify', '--quiet', `refs/heads/${lane.branch}`]).ok;
  if (!branchExists) {
    throw new CrewValidationError(
      'LANE_BRANCH_MISSING',
      `worktree ${lane.worktree} and branch ${lane.branch} are both missing; start a new lane instead`,
    );
  }
  fs.mkdirSync(path.dirname(lane.worktree), { recursive: true, mode: 0o700 });
  const res = withWorktreeLock(repoRoot, () => git(repoRoot, ['worktree', 'add', '-q', lane.worktree, lane.branch]));
  if (!res.ok) {
    throw new CrewValidationError('WORKTREE_REATTACH_FAILED', `could not reattach worktree for ${lane.id}: ${res.err || res.out}`);
  }
  return lane.worktree;
}

/** Remove one lane's worktree cleanly under lib/git-worktree-lock.ts. */
export function removeLaneWorktree(repoRoot: string, worktree: string): void {
  withWorktreeLock(repoRoot, () => {
    git(repoRoot, ['worktree', 'remove', '--force', worktree]);
  });
  fs.rmSync(worktree, { recursive: true, force: true });
  withWorktreeLock(repoRoot, () => {
    git(repoRoot, ['worktree', 'prune']);
  });
}

export interface ShipQueueHandoffResult {
  ok: boolean;
  exit_code: number;
  command: string[];
  stdout: string;
  stderr: string;
  lane: LaneRecord;
  pin?: string;
}

/** Run `gstack-ship-queue ready` from a lane's worktree. */
export function readyLaneViaShipQueue(opts: {
  repoRoot: string;
  stateDir: string;
  laneId: string;
  pr: number;
  screen?: 'screen' | 'no-screen';
  extraArgs?: string[];
  env?: NodeJS.ProcessEnv;
  shipQueueBin?: string;
}): ShipQueueHandoffResult {
  const { state } = reconcileCrewState(opts.stateDir, opts.repoRoot);
  const lane = state.lanes[opts.laneId];
  if (!lane) throw new CrewValidationError('LANE_NOT_FOUND', `unknown lane ${JSON.stringify(opts.laneId)}`);
  if (isActiveStatus(lane.status)) {
    throw new CrewValidationError('LANE_STILL_RUNNING', `lane ${lane.id} is still running; stop it or wait for it to finish first`);
  }
  const wt = inspectWorktreeGit(lane.worktree);
  if (!wt.exists || !wt.head_sha) {
    throw new CrewValidationError('WORKTREE_MISSING', `lane ${lane.id} worktree is missing at ${lane.worktree}`);
  }
  const screenFlag = opts.screen === 'screen' ? '--screen' : '--no-screen';
  const args = ['ready', '--pr', String(opts.pr), screenFlag, ...(opts.extraArgs ?? [])];
  const bin = opts.shipQueueBin ?? path.join(BIN_DIR, 'gstack-ship-queue');
  const r = runScriptSync(bin, args, {
    cwd: lane.worktree,
    env: opts.env ?? process.env,
    encoding: 'utf8',
    timeout: 180_000,
  });
  const updated = mutateCrewState(opts.stateDir, opts.repoRoot, state.base, (s) => {
    const rec = s.lanes[lane.id]!;
    rec.pr = opts.pr;
    rec.head_sha = wt.head_sha;
    rec.updated_at = new Date().toISOString();
    return rec;
  });
  return {
    ok: r.status === 0,
    exit_code: r.status ?? 1,
    command: ['gstack-ship-queue', ...args],
    stdout: r.stdout ?? '',
    stderr: r.stderr ?? '',
    lane: updated,
    pin: wt.head_sha,
  };
}

/**
 * Land a finished lane's PR strictly through `bin/gstack-ship-queue land`.
 * Never invokes raw `git merge` or `gh pr merge`.
 */
export function landLaneViaShipQueue(opts: {
  repoRoot: string;
  stateDir: string;
  laneId: string;
  pr: number;
  pin?: string;
  dryRun?: boolean;
  allowRepoCommands?: boolean;
  extraArgs?: string[];
  env?: NodeJS.ProcessEnv;
  shipQueueBin?: string;
}): ShipQueueHandoffResult {
  const { state } = reconcileCrewState(opts.stateDir, opts.repoRoot);
  const lane = state.lanes[opts.laneId];
  if (!lane) throw new CrewValidationError('LANE_NOT_FOUND', `unknown lane ${JSON.stringify(opts.laneId)}`);
  if (isActiveStatus(lane.status)) {
    throw new CrewValidationError('LANE_STILL_RUNNING', `refused to land running lane ${lane.id}; stop it or wait until it finishes`);
  }
  const wt = inspectWorktreeGit(lane.worktree);
  if (wt.exists && wt.dirty) {
    throw new CrewValidationError('WORKTREE_DIRTY', `refused to land lane ${lane.id}: worktree has uncommitted changes`);
  }
  const pin = (opts.pin ?? wt.head_sha ?? lane.head_sha ?? '').trim();
  if (!FULL_SHA_RE.test(pin)) {
    throw new CrewValidationError('INVALID_PIN', `land requires a full 40-hex commit SHA (--pin or clean worktree HEAD), got ${JSON.stringify(pin)}`);
  }
  const args = [
    'land',
    '--pr', String(opts.pr),
    '--pin', pin,
    ...(opts.dryRun ? ['--dry-run'] : []),
    ...(opts.allowRepoCommands ? ['--allow-repo-commands'] : []),
    ...(opts.extraArgs ?? []),
  ];
  const bin = opts.shipQueueBin ?? path.join(BIN_DIR, 'gstack-ship-queue');
  const r = runScriptSync(bin, args, {
    cwd: opts.repoRoot,
    env: opts.env ?? process.env,
    encoding: 'utf8',
    timeout: 300_000,
  });
  let updated = lane;
  if (r.status === 0 && !opts.dryRun) {
    const now = new Date().toISOString();
    updated = mutateCrewState(opts.stateDir, opts.repoRoot, state.base, (s) => {
      const rec = s.lanes[lane.id]!;
      rec.status = 'landed';
      rec.stop_reason = 'landed';
      rec.stop_detail = `landed PR #${opts.pr} at ${pin.slice(0, 12)} via gstack-ship-queue`;
      rec.pr = opts.pr;
      rec.head_sha = pin;
      rec.stopped_at = now;
      rec.updated_at = now;
      return rec;
    });
  }
  return {
    ok: r.status === 0,
    exit_code: r.status ?? 1,
    command: ['gstack-ship-queue', ...args],
    stdout: r.stdout ?? '',
    stderr: r.stderr ?? '',
    lane: updated,
    pin,
  };
}
