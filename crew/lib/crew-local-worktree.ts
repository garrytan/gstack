/**
 * crew-local-worktree — git worktree lifecycle, lane file-overlap checks via
 * `crew/lib/lane-check.ts` and merge/ready handoff exclusively via
 * `bin/gstack-ship-queue`.
 *
 * Uses `lib/spawn-sync.ts` for git commands and `lib/script-invocation.ts`
 * for invoking gstack's own scripts (never direct git merge / gh pr merge).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { runScriptSync } from '../../lib/script-invocation';
import { spawnSync } from '../../lib/spawn-sync';
import { withFileLock } from '../../lib/spend-ledger';
import { laneCheck, renderLaneCheck } from './lane-ownership';
import { inspectWorktreeGit, mutateCrewState, reconcileCrewState } from './crew-local-state';
import {
  CrewValidationError,
  isActiveStatus,
  validateBranchName,
  type LaneRecord,
} from './crew-local-types';

const PROTECTED_BRANCHES = new Set(['main', 'master']);

function gitIn(cwd: string, args: string[], timeout = 30_000): { ok: boolean; stdout: string; stderr: string; status: number } {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout });
  return {
    ok: r.status === 0,
    stdout: (r.stdout ?? '').trim(),
    stderr: (r.stderr ?? '').trim(),
    status: r.status ?? 1,
  };
}

/** Resolve the main repository root (handles invocations from inside an existing worktree). */
export function resolveRepoRoot(cwd = process.cwd()): string {
  const common = gitIn(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (common.ok && common.stdout) {
    const commonDir = path.resolve(common.stdout);
    if (path.basename(commonDir) === '.git') return path.dirname(commonDir);
  }
  const top = gitIn(cwd, ['rev-parse', '--show-toplevel']);
  if (!top.ok || !top.stdout) {
    throw new CrewValidationError('NOT_A_GIT_REPO', `${cwd} is not inside a git repository`);
  }
  return path.resolve(top.stdout);
}

/** Detect default base branch (origin/HEAD target, else local main/master, else current HEAD branch). */
export function detectBaseBranch(repoRoot: string): string {
  const sym = gitIn(repoRoot, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
  if (sym.ok && sym.stdout) return sym.stdout.replace(/^origin\//, '');
  for (const candidate of ['main', 'master']) {
    if (gitIn(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${candidate}`]).ok) return candidate;
  }
  const head = gitIn(repoRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  return head.ok && head.stdout ? head.stdout : 'main';
}

export function branchExists(repoRoot: string, branch: string): boolean {
  return gitIn(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]).ok;
}

export function isProtectedBranch(branch: string, base: string): boolean {
  const bare = branch.replace(/^origin\//, '');
  const bareBase = base.replace(/^origin\//, '');
  return bare === bareBase || PROTECTED_BRANCHES.has(bare);
}

function normalizePattern(raw: string): string {
  const slash = raw.trim().replace(/\\/g, '/').replace(/^\/+/, '');
  const norm = path.posix.normalize(slash).replace(/^\.\//, '').replace(/\/+$/, '');
  if (!norm || norm === '.' || norm === '..' || norm.startsWith('../')) return '';
  return norm;
}

function concretePrefix(norm: string): string {
  if (!norm) return '';
  const parts = norm.split('/');
  const out: string[] = [];
  for (const seg of parts) {
    if (/[*?\[]/.test(seg)) break;
    out.push(seg);
  }
  return out.join('/');
}

function trailingConcreteExt(norm: string): string | null {
  if (!norm || norm.endsWith('/**') || norm === '**') return null;
  const base = path.posix.basename(norm);
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return null;
  const ext = base.slice(dot).toLowerCase();
  return /[*?\[]/.test(ext) ? null : ext;
}

/** Conservative check whether two planned path/glob patterns could match the same file. */
export function plannedPatternsOverlap(a: string, b: string): boolean {
  const pa = normalizePattern(a);
  const pb = normalizePattern(b);
  if (!pa || !pb) return true;
  if (pa === pb) return true;
  const ca = concretePrefix(pa);
  const cb = concretePrefix(pb);
  if (!ca || !cb) {
    // At least one pattern starts with a wildcard (e.g. **/*.ts or *.ts).
    // Only disjoint if both require concrete, distinct file extensions.
    const ea = trailingConcreteExt(pa);
    const eb = trailingConcreteExt(pb);
    if (ea && eb && ea !== eb) return false;
    return true;
  }
  return ca === cb || ca.startsWith(`${cb}/`) || cb.startsWith(`${ca}/`);
}

/**
 * Verify a new lane's planned file patterns do not collide with any active or
 * unlanded lane — both by planned-pattern overlap and by live branch diffs via
 * `crew/lib/lane-check.ts` (failing closed on unresolved refs).
 */
export function assertNoPlannedConflicts(
  repoRoot: string,
  base: string,
  planned: readonly string[],
  existingLanes: Record<string, LaneRecord>,
): void {
  if (planned.length === 0) return;

  const liveSiblings = Object.values(existingLanes).filter((l) => l.status !== 'landed');
  const plannedCollisions: string[] = [];
  for (const sibling of liveSiblings) {
    for (const p of planned) {
      for (const sp of sibling.planned) {
        if (plannedPatternsOverlap(p, sp)) {
          plannedCollisions.push(`${p} overlaps lane ${sibling.id} (${sp})`);
        }
      }
    }
  }
  if (plannedCollisions.length > 0) {
    throw new CrewValidationError(
      'LANE_CONFLICT',
      `planned files collide with existing lane(s): ${plannedCollisions.join('; ')}`,
    );
  }

  const branchRefs = liveSiblings
    .map((l) => l.branch)
    .filter((br) => branchExists(repoRoot, br));
  if (branchRefs.length === 0) return;

  const check = laneCheck({
    base,
    planned: [...planned],
    branches: branchRefs,
    cwd: repoRoot,
  });
  if (check.verdict === 'conflicts') {
    throw new CrewValidationError('LANE_CONFLICT', renderLaneCheck(check).trim());
  }
  if (check.verdict === 'unresolved') {
    throw new CrewValidationError('LANE_REF_UNAVAILABLE', renderLaneCheck(check).trim());
  }
}

function withWorktreeLock<T>(repoRoot: string, fn: () => T): T {
  const common = gitIn(repoRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const lockBase = common.ok && common.stdout
    ? path.join(path.resolve(common.stdout), 'gstack-crew-worktree.locktarget')
    : path.join(repoRoot, '.git', 'gstack-crew-worktree.locktarget');
  return withFileLock(lockBase, fn);
}

/** Create an isolated git worktree on a brand-new branch off `base` (refusing existing or protected branches). */
export function createLaneWorktree(
  repoRoot: string,
  worktreePath: string,
  branch: string,
  base: string,
): { worktree: string; branch: string; head_sha: string } {
  const safeBranch = validateBranchName(branch);
  if (isProtectedBranch(safeBranch, base)) {
    throw new CrewValidationError(
      'BRANCH_PROTECTED',
      `lane branch ${JSON.stringify(safeBranch)} cannot match base/protected branch ${JSON.stringify(base)}`,
    );
  }
  const resolved = path.resolve(worktreePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true, mode: 0o700 });

  return withWorktreeLock(repoRoot, () => {
    if (fs.existsSync(resolved)) {
      throw new CrewValidationError('WORKTREE_EXISTS', `worktree path already exists: ${resolved}`);
    }
    if (branchExists(repoRoot, safeBranch)) {
      throw new CrewValidationError(
        'BRANCH_EXISTS',
        `branch ${JSON.stringify(safeBranch)} already exists; pick a new --branch or clean the previous lane`,
      );
    }
    const r = gitIn(repoRoot, ['worktree', 'add', '-b', safeBranch, resolved, base], 60_000);
    if (!r.ok) {
      throw new CrewValidationError(
        'WORKTREE_CREATE_FAILED',
        `git worktree add failed for ${safeBranch} off ${base}: ${r.stderr || r.stdout}`,
      );
    }
    const info = inspectWorktreeGit(resolved);
    return { worktree: resolved, branch: safeBranch, head_sha: info.head_sha ?? '' };
  });
}

/** Ensure a lane's worktree still exists for resume; re-attach the saved branch if missing. */
export function ensureResumeWorktree(
  repoRoot: string,
  worktreePath: string,
  branch: string,
  base: string,
): { worktree: string; head_sha: string | null } {
  const resolved = path.resolve(worktreePath);
  if (fs.existsSync(resolved)) {
    const info = inspectWorktreeGit(resolved);
    return { worktree: resolved, head_sha: info.head_sha };
  }
  return withWorktreeLock(repoRoot, () => {
    fs.mkdirSync(path.dirname(resolved), { recursive: true, mode: 0o700 });
    const args = branchExists(repoRoot, branch)
      ? ['worktree', 'add', resolved, branch]
      : ['worktree', 'add', '-b', branch, resolved, base];
    const r = gitIn(repoRoot, args, 60_000);
    if (!r.ok) {
      throw new CrewValidationError(
        'WORKTREE_RESUME_FAILED',
        `could not re-attach worktree ${resolved} for branch ${branch}: ${r.stderr || r.stdout}`,
      );
    }
    const info = inspectWorktreeGit(resolved);
    return { worktree: resolved, head_sha: info.head_sha };
  });
}

/** Remove a lane's git worktree and optionally delete its local branch. */
export function removeLaneWorktree(
  repoRoot: string,
  worktreePath: string,
  branch: string,
  opts: { deleteBranch?: boolean; force?: boolean } = {},
): { worktreeRemoved: boolean; branchDeleted: boolean } {
  const resolved = path.resolve(worktreePath);
  return withWorktreeLock(repoRoot, () => {
    let worktreeRemoved = false;
    if (fs.existsSync(resolved)) {
      const rmArgs = opts.force ? ['worktree', 'remove', '--force', resolved] : ['worktree', 'remove', resolved];
      const rm = gitIn(repoRoot, rmArgs, 60_000);
      if (!rm.ok) {
        if (!opts.force) {
          throw new CrewValidationError(
            'WORKTREE_REMOVE_FAILED',
            `git worktree remove failed for ${resolved}: ${rm.stderr || rm.stdout} (pass --force to override)`,
          );
        }
        fs.rmSync(resolved, { recursive: true, force: true });
        gitIn(repoRoot, ['worktree', 'prune'], 30_000);
      }
      worktreeRemoved = true;
    } else {
      gitIn(repoRoot, ['worktree', 'prune'], 30_000);
    }

    let branchDeleted = false;
    if (opts.deleteBranch && branch && branchExists(repoRoot, branch)) {
      const flag = opts.force ? '-D' : '-d';
      const del = gitIn(repoRoot, ['branch', flag, branch], 15_000);
      branchDeleted = del.ok;
    }
    return { worktreeRemoved, branchDeleted };
  });
}

export function defaultShipQueueBin(): string {
  return path.resolve(import.meta.dir, '..', '..', 'bin', 'gstack-ship-queue');
}

export interface ShipQueueHandoffResult {
  lane: LaneRecord;
  command: string[];
  exit_code: number;
  stdout: string;
  stderr: string;
}

/** Mark a lane's PR ready in `gstack-ship-queue` (refusing active or dirty worktrees). */
export function readyLaneViaShipQueue(opts: {
  repoRoot: string;
  stateDir: string;
  laneId: string;
  pr: number;
  base?: string;
  screen?: 'screen' | 'no-screen';
  shipQueueBin?: string;
  env?: NodeJS.ProcessEnv;
}): ShipQueueHandoffResult {
  const base = opts.base ?? detectBaseBranch(opts.repoRoot);
  const { state } = reconcileCrewState(opts.stateDir, opts.repoRoot, base);
  const lane = state.lanes[opts.laneId];
  if (!lane) throw new CrewValidationError('LANE_NOT_FOUND', `unknown lane ${JSON.stringify(opts.laneId)}`);
  if (isActiveStatus(lane.status)) {
    throw new CrewValidationError('LANE_RUNNING', `lane ${lane.id} is still running; stop it before marking ready`);
  }
  if (!Number.isInteger(opts.pr) || opts.pr <= 0) {
    throw new CrewValidationError('INVALID_PR', `--pr must be a positive integer, got ${opts.pr}`);
  }

  const info = inspectWorktreeGit(lane.worktree);
  if (info.dirty) {
    throw new CrewValidationError(
      'WORKTREE_DIRTY',
      `lane ${lane.id} worktree has uncommitted changes at ${lane.worktree}; commit or clean before marking ready`,
    );
  }
  const scriptPath = opts.shipQueueBin ? path.resolve(opts.shipQueueBin) : defaultShipQueueBin();
  const screenFlag = opts.screen === 'screen' ? ['--screen'] : opts.screen === 'no-screen' ? ['--no-screen'] : [];
  const args = ['ready', '--pr', String(opts.pr), ...screenFlag];
  const cwd = info.exists ? lane.worktree : opts.repoRoot;
  const r = runScriptSync(scriptPath, args, { cwd, env: opts.env ?? process.env, encoding: 'utf8', timeout: 120_000 });
  const exitCode = r.status ?? 1;

  let updated = lane;
  if (exitCode === 0) {
    updated = mutateCrewState(opts.stateDir, opts.repoRoot, base, (s) => {
      const rec = s.lanes[lane.id]!;
      rec.pr = opts.pr;
      rec.head_sha = info.head_sha ?? rec.head_sha;
      rec.updated_at = new Date().toISOString();
      return { ...rec };
    });
  }
  return {
    lane: updated,
    command: [scriptPath, ...args],
    exit_code: exitCode,
    stdout: r.stdout ?? '',
    stderr: r.stderr ?? '',
  };
}

/**
 * Land a lane's PR strictly through `bin/gstack-ship-queue land --pr <n> --pin <sha>`.
 * Local lanes never invoke `git merge` or `gh pr merge` directly.
 */
export function landLaneViaShipQueue(opts: {
  repoRoot: string;
  stateDir: string;
  laneId: string;
  pr?: number;
  pin?: string;
  base?: string;
  dryRun?: boolean;
  shipQueueBin?: string;
  env?: NodeJS.ProcessEnv;
}): ShipQueueHandoffResult {
  const base = opts.base ?? detectBaseBranch(opts.repoRoot);
  const { state } = reconcileCrewState(opts.stateDir, opts.repoRoot, base);
  const lane = state.lanes[opts.laneId];
  if (!lane) throw new CrewValidationError('LANE_NOT_FOUND', `unknown lane ${JSON.stringify(opts.laneId)}`);
  if (isActiveStatus(lane.status)) {
    throw new CrewValidationError('LANE_RUNNING', `lane ${lane.id} is still running; stop it before landing`);
  }

  const pr = opts.pr ?? lane.pr;
  if (!pr || !Number.isInteger(pr) || pr <= 0) {
    throw new CrewValidationError(
      'PR_REQUIRED',
      `lane ${lane.id} has no recorded PR number; pass --pr <n> or run 'gstack-crew ready --lane ${lane.id} --pr <n>' first`,
    );
  }
  const info = inspectWorktreeGit(lane.worktree);
  if (info.dirty && !opts.dryRun) {
    throw new CrewValidationError(
      'WORKTREE_DIRTY',
      `lane ${lane.id} worktree has uncommitted changes at ${lane.worktree}; commit or clean before landing`,
    );
  }
  const pin = (opts.pin ?? info.head_sha ?? lane.head_sha ?? '').trim();
  if (!/^[0-9a-f]{40,64}$/i.test(pin)) {
    throw new CrewValidationError(
      'INVALID_PIN',
      `lane ${lane.id} needs a full 40-hex commit SHA for --pin, got ${JSON.stringify(pin)}`,
    );
  }

  const scriptPath = opts.shipQueueBin ? path.resolve(opts.shipQueueBin) : defaultShipQueueBin();
  const args = ['land', '--pr', String(pr), '--pin', pin, ...(opts.dryRun ? ['--dry-run'] : [])];
  const r = runScriptSync(scriptPath, args, { cwd: opts.repoRoot, env: opts.env ?? process.env, encoding: 'utf8', timeout: 180_000 });
  const exitCode = r.status ?? 1;

  let updated = lane;
  if (!opts.dryRun && exitCode === 0) {
    const now = new Date().toISOString();
    updated = mutateCrewState(opts.stateDir, opts.repoRoot, base, (s) => {
      const rec = s.lanes[lane.id]!;
      rec.pr = pr;
      rec.head_sha = pin;
      rec.status = 'landed';
      rec.stop_reason = 'landed';
      rec.stop_detail = `landed via gstack-ship-queue (PR #${pr})`;
      rec.stopped_at = now;
      rec.updated_at = now;
      return { ...rec };
    });
  }
  return {
    lane: updated,
    command: [scriptPath, ...args],
    exit_code: exitCode,
    stdout: r.stdout ?? '',
    stderr: r.stderr ?? '',
  };
}
