/**
 * crew-local-worktree — git worktree lifecycle, lane file-overlap checks via
 * `crew/lib/lane-ownership.ts` and merge/ready handoff exclusively via
 * `bin/gstack-ship-queue`.
 *
 * Uses `lib/spawn-sync.ts` for git commands, `lib/git-worktree-lock.ts` for
 * cross-tool worktree mutual exclusion, and `lib/script-invocation.ts` for
 * invoking gstack's own scripts (never direct git merge / gh pr merge).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { withWorktreeLock } from '../../lib/git-worktree-lock';
import { runScriptSync } from '../../lib/script-invocation';
import { spawnSync } from '../../lib/spawn-sync';
import { laneCheck, renderLaneCheck } from './lane-ownership';
import { inspectWorktreeGit, mutateCrewState, reconcileCrewState } from './crew-local-state';
import {
  CrewValidationError,
  getLane,
  isActiveStatus,
  validateBaseRefSyntax,
  validateBranchName,
  type LaneRecord,
} from './crew-local-types';

const PROTECTED_BRANCHES = new Set(['main', 'master']);

export function gitIn(cwd: string, args: string[], timeout = 30_000): { ok: boolean; stdout: string; stderr: string; status: number } {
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

export function branchExists(repoRoot: string, branch: string): boolean {
  return gitIn(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]).ok;
}

/** Validate a user-provided or detected base ref syntax and verify it resolves to a commit. */
export function validateBaseRef(repoRoot: string, base: string): string {
  const safe = validateBaseRefSyntax(base);
  const check = gitIn(repoRoot, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${safe}^{commit}`]);
  if (!check.ok) {
    throw new CrewValidationError(
      'INVALID_BASE',
      `base ref ${JSON.stringify(base)} does not resolve to a valid commit in ${repoRoot}`,
    );
  }
  return safe;
}

/** Detect default base branch, keeping origin/<branch> when no local branch exists. */
export function detectBaseBranch(repoRoot: string): string {
  const sym = gitIn(repoRoot, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
  if (sym.ok && sym.stdout) {
    const stripped = sym.stdout.replace(/^origin\//, '');
    if (branchExists(repoRoot, stripped)) return stripped;
    if (gitIn(repoRoot, ['rev-parse', '--verify', '--quiet', `${sym.stdout}^{commit}`]).ok) return sym.stdout;
  }
  for (const candidate of ['main', 'master']) {
    if (branchExists(repoRoot, candidate)) return candidate;
  }
  for (const remoteCandidate of ['origin/main', 'origin/master']) {
    if (gitIn(repoRoot, ['rev-parse', '--verify', '--quiet', `${remoteCandidate}^{commit}`]).ok) return remoteCandidate;
  }
  const head = gitIn(repoRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  return head.ok && head.stdout ? head.stdout : 'main';
}

export function isProtectedBranch(branch: string, base: string): boolean {
  const bare = branch.replace(/^origin\//, '');
  const bareBase = base.replace(/^origin\//, '');
  return bare === bareBase || PROTECTED_BRANCHES.has(bare);
}

/** One character a pattern allows, as the ranges it may fall in; null stands for `*`. */
type Glyph = Array<[number, number]> | null;
/** A path pattern, one entry per folder or file name; null stands for `**`. */
type PathPattern = Array<Glyph[] | null>;

/** Whether some text fits both sequences, where `any` items stand for zero or more items of the other one. */
function meet<T>(a: readonly T[], b: readonly T[], any: (item: T) => boolean, same: (x: T, y: T) => boolean): boolean {
  let below: boolean[] = [];
  for (let i = a.length; i >= 0; i--) {
    const row: boolean[] = [];
    for (let j = b.length; j >= 0; j--) {
      const inA = i < a.length, inB = j < b.length;
      row[j] = !inA && !inB
        || inA && any(a[i]!) && (below[j]! || inB && row[j + 1]!)
        || inB && any(b[j]!) && (row[j + 1]! || inA && below[j]!)
        || inA && inB && !any(a[i]!) && !any(b[j]!) && below[j + 1]! && same(a[i]!, b[j]!);
    }
    below = row;
  }
  return below[0]!;
}

const isStar = (item: unknown) => item === null;
const pathsMeet = (a: PathPattern, b: PathPattern) => meet(a, b, isStar, (x, y) =>
  meet(x!, y!, isStar, (p, q) => p!.some(([lo, hi]) => q!.some(([from, to]) => lo <= to && from <= hi))));

/** Spell out `{a,b}`. Null when it can't be read with certainty. */
function expandBraces(text: string): string[] | null {
  const done: string[] = [];
  let open = [text];
  while (open.length > 0) {
    const next: string[] = [];
    for (const one of open) {
      const group = /\{([^{}]*)\}/.exec(one);
      if (!group) { if (/[{}]/.test(one)) return null; done.push(one.replace(/\u0001/g, '{').replace(/\u0002/g, '}')); continue; }
      const [whole, inner] = [group[0], group[1]!];
      if (inner.includes('..')) return null;
      const choices = inner.includes(',') ? inner.split(',').map((c) => c.trim()) : [`\u0001${inner}\u0002`];
      for (const choice of choices) next.push(one.slice(0, group.index) + choice + one.slice(group.index + whole.length));
    }
    if (done.length + next.length > 256) return null;
    open = next;
  }
  return done;
}

/** One name of a path. `[id]` can be a choice of characters or, as in some web projects, the name itself. */
function glyphs(name: string, bracketsAreText: boolean): Glyph[] {
  const out: Glyph[] = [];
  const chars = Array.from(name);
  for (let i = 0; i < chars.length; i++) {
    const code = chars[i]!.codePointAt(0)!;
    const close = chars[i] === '[' && !bracketsAreText ? chars.indexOf(']', i + 2) : -1;
    if (chars[i] === '*') out.push(null);
    else if (chars[i] === '?') out.push([[0, 0x10ffff]]);
    else if (close < 0) out.push([[code, code]]);
    else {
      const inside = chars.slice(i + 1, close);
      const ranges: Array<[number, number]> = [];
      for (let k = 0; k < inside.length; k++) {
        const from = inside[k]!.codePointAt(0)!;
        const to = inside[k + 1] === '-' && k + 2 < inside.length ? inside[(k += 2)]!.codePointAt(0)! : from;
        ranges.push(from <= to ? [from, to] : [0, 0x10ffff]);
      }
      out.push(/[!^]/.test(inside[0]!) ? [[0, 0x10ffff]] : ranges);
      i = close;
    }
  }
  return out;
}

interface Reading { path: PathPattern; mayBeFolder: boolean; bare: boolean }

/** Every way a planned entry can be meant, or null when it can't be read with certainty. */
function readings(raw: string): Reading[] | null {
  if (/^\s*!|[@!+*?]\(|\[[:.=]|\\[*?[\]{}!]|[A-Z]-[a-z][^/]*\]/.test(raw)) return null;
  // Upper and lower case name the same file on macOS and Windows, and a repository is shared.
  const text = raw.trim().normalize('NFC').toLowerCase();
  const spelled = expandBraces(text.replace(/\\/g, '/'));
  if (!spelled) return null;
  const out: Reading[] = [];
  // One --planned often holds several files: "a.js b.js" or "a.js, b.js".
  for (const one of new Set(spelled.flatMap((s) => [s.trim(), ...s.split(/[\s,;]+/).filter(Boolean)]))) {
    const norm = path.posix.normalize((one.endsWith('/') ? `${one}**` : one).replace(/^\/+/, ''));
    if (!norm || norm === '.' || norm === '..' || norm.startsWith('../')) return null;
    const names = norm.split('/');
    const last = names[names.length - 1]!;
    for (const bracketsAreText of norm.includes('[') ? [false, true] : [false]) {
      const plain: PathPattern = names.map((n) => (n === '**' ? null : glyphs(n, bracketsAreText)));
      const wide: PathPattern = names.flatMap((n) => (n !== '**' && n.includes('**')
        ? n.split(/\*{2,}/).flatMap((part, k, all) => [...(k > 0 ? [null] : []), glyphs(`${k > 0 ? '*' : ''}${part}${k < all.length - 1 ? '*' : ''}`, bracketsAreText)])
        : [n === '**' ? null : glyphs(n, bracketsAreText)]));
      for (const p of wide.length > plain.length ? [plain, wide] : [plain]) {
        out.push({ path: p, mayBeFolder: last !== '**' && !/[^.]\.[^.*?[\]]+$/.test(last), bare: names.length === 1 && /[*?[]/.test(last) && last !== '**' });
      }
    }
  }
  return out;
}

function readingsMeet(a: Reading, b: Reading): boolean {
  // A pattern without a folder, like *.ts, is often meant for every folder.
  const spread = (x: Reading, other: Reading): PathPattern => [...(x.bare && !other.bare ? [null] : []), ...x.path, ...(x.mayBeFolder ? [null] : [])];
  // A name with an extension is a folder only when the other pattern goes on below it.
  const below = (x: Reading, other: Reading) => {
    const top = other.path.slice(0, x.path.length);
    return other.path.length > x.path.length && !x.path.includes(null) && !top.includes(null) && pathsMeet(x.path, top);
  };
  return pathsMeet(spread(a, b), spread(b, a)) || below(a, b) || below(b, a);
}

/** Whether one file name could match both planned patterns, whether or not it exists yet. Unclear counts as yes. */
export function plannedPatternsOverlap(a: string, b: string): boolean {
  const ra = readings(a), rb = readings(b);
  return !ra || !rb || ra.some((x) => rb.some((y) => readingsMeet(x, y)));
}

/** Whether a planned pattern covers this file, which a worker has already changed. */
export function plannedCovers(planned: string, file: string): boolean {
  const literal: PathPattern = file.normalize('NFC').toLowerCase().split('/').map((n) => Array.from(n, (c) => [[c.codePointAt(0)!, c.codePointAt(0)!]]));
  return readings(planned)?.some((r) => readingsMeet(r, { path: literal, mayBeFolder: false, bare: false })) ?? true;
}

/**
 * Verify a new lane's planned file patterns do not collide with any active or
 * unlanded lane — both by planned-pattern overlap and by live branch diffs via
 * `crew/lib/lane-ownership.ts` (failing closed on unresolved refs).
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
  const changed = check.lanes.flatMap((lane) => lane.files.flatMap((f) => planned
    .filter((p) => plannedCovers(p, f.path)).map((p) => `${p} covers ${f.path}, which ${lane.lane.branch} already changes`)));
  if (changed.length > 0) throw new CrewValidationError('LANE_CONFLICT', `planned files collide with existing lane(s): ${changed.join('; ')}`);
}

/** Create an isolated git worktree on a brand-new branch off `base` (refusing existing or protected branches). */
export function createLaneWorktree(
  repoRoot: string,
  worktreePath: string,
  branch: string,
  base: string,
): { worktree: string; branch: string; head_sha: string } {
  const safeBranch = validateBranchName(branch);
  const safeBase = validateBaseRef(repoRoot, base);
  if (isProtectedBranch(safeBranch, safeBase)) {
    throw new CrewValidationError(
      'BRANCH_PROTECTED',
      `lane branch ${JSON.stringify(safeBranch)} cannot match base/protected branch ${JSON.stringify(safeBase)}`,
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
    const r = gitIn(repoRoot, ['worktree', 'add', '-b', safeBranch, resolved, safeBase], 60_000);
    if (!r.ok) {
      throw new CrewValidationError(
        'WORKTREE_CREATE_FAILED',
        `git worktree add failed for ${safeBranch} off ${safeBase}: ${r.stderr || r.stdout}`,
      );
    }
    const info = inspectWorktreeGit(resolved);
    return { worktree: resolved, branch: safeBranch, head_sha: info.head_sha ?? '' };
  });
}

/** Ensure a lane's worktree still exists for resume; prune stale registrations and re-attach the saved branch if missing. */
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
  const safeBranch = validateBranchName(branch);
  const safeBase = validateBaseRef(repoRoot, base);
  return withWorktreeLock(repoRoot, () => {
    fs.mkdirSync(path.dirname(resolved), { recursive: true, mode: 0o700 });
    // Clear stale .git/worktrees/<id> registrations if the directory was removed on disk.
    gitIn(repoRoot, ['worktree', 'prune'], 30_000);
    const args = branchExists(repoRoot, safeBranch)
      ? ['worktree', 'add', resolved, safeBranch]
      : ['worktree', 'add', '-b', safeBranch, resolved, safeBase];
    const r = gitIn(repoRoot, args, 60_000);
    if (!r.ok) {
      throw new CrewValidationError(
        'WORKTREE_RESUME_FAILED',
        `could not re-attach worktree ${resolved} for branch ${safeBranch}: ${r.stderr || r.stdout}`,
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
  const lane = getLane(state.lanes, opts.laneId);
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
      const rec = getLane(s.lanes, lane.id)!;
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
  const lane = getLane(state.lanes, opts.laneId);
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
  const pin = (opts.pin ?? info.head_sha ?? lane.head_sha ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{40,64}$/.test(pin)) {
    throw new CrewValidationError(
      'INVALID_PIN',
      `lane ${lane.id} needs a full commit SHA (40 or 64 hex) for --pin, got ${JSON.stringify(pin)}`,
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
      const rec = getLane(s.lanes, lane.id)!;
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
