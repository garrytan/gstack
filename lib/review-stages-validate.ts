/**
 * review-stages-validate — install-tree-safe receipt validation helpers for exact-tree review stages
 * and post-review pure-base-merge / Step 14.5 plain-docs-only tree carry.
 *
 * Kept separate from lib/review-stages.ts so bin/gstack-ship-receipt never pulls lib/review-brief.ts
 * or scripts/resolvers/ when running inside an installed ~/.claude/skills/gstack/ skill tree.
 */
import { spawnSync } from './spawn-sync';
import { baseMovedSince, docsChangeSince, ownChangeSince } from './ship-receipt-depth';
import { isUnavailable, matchesAny } from './ship-policy';
import { loadPolicyAt } from './ship-policy-at';

export type StageLane = 'functional' | 'security' | 'voices';
export type StageStatus = 'bound' | 'incomplete' | 'stale';
export type StageTreeCarryMode = 'exact' | 'base_merge' | 'plain_docs' | 'base_merge_and_plain_docs';

export interface StageState {
  reader: string;
  stage: string;
  role: string;
  lane: StageLane;
  mandatory: boolean;
  status: StageStatus;
  tree: string | null;
  reason?: string;
  owner?: string;
  action?: string;
  brief_profile?: string;
  rendered_sha256?: string;
}

export interface ReviewStagesReport {
  tree: string | null;
  workdir_clean: boolean;
  review_complete: boolean;
  complete: boolean;
  bound: StageState[];
  incomplete: StageState[];
  stale: StageState[];
  stages: StageState[];
  unblock: string[];
  carried?: { from_tree: string; mode: Exclude<StageTreeCarryMode, 'exact'> };
}

export interface StageTreeCarryContext {
  workdir: string;
  base: string;
  head?: string | null;
  scoped?: readonly string[];
}

export type StageTreeCarryResult =
  | {
    ok: true;
    mode: StageTreeCarryMode;
    fromCommit?: string;
    docsPaths?: readonly string[];
    carriedPaths?: readonly string[];
  }
  | { ok: false; reason: string };

export function isWorkdirClean(workdir: string): boolean {
  const r = spawnSync('git', ['diff', '--quiet', 'HEAD', '--'], { cwd: workdir, encoding: 'utf8', timeout: 30_000 });
  return r.status === 0;
}

function gitOut(workdir: string, args: string[]): string | null {
  const r = spawnSync('git', args, { cwd: workdir, encoding: 'utf8', timeout: 30_000, maxBuffer: 16 * 1024 * 1024 });
  return r.status === 0 ? (r.stdout ?? '').trim() : null;
}

function treeSha(tree: string | null | undefined): string | null {
  if (typeof tree !== 'string') return null;
  const sha = tree.trim().split(/\s+/)[0] ?? '';
  return /^[0-9a-f]{40,64}$/i.test(sha) ? sha.toLowerCase() : null;
}

function treeRoot(tree: string | null | undefined): string | null {
  if (typeof tree !== 'string') return null;
  const trimmed = tree.trim();
  const sp = trimmed.indexOf(' ');
  return sp > 0 ? trimmed.slice(sp + 1).trim() || null : null;
}

function resolveBase(workdir: string, base: string): { ref: string; sha: string | null } {
  const branch = base.replace(/^origin\//, '');
  const remoteSha = gitOut(workdir, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}^{commit}`]);
  if (remoteSha) return { ref: `origin/${branch}`, sha: remoteSha };
  const localSha = gitOut(workdir, ['rev-parse', '--verify', '--quiet', `${branch}^{commit}`]);
  return { ref: branch, sha: localSha };
}

const SPECIAL_MODES = new Set(['100755', '120000', '160000']);

function hasExecutableOrSpecialPath(workdir: string, rev: string, paths: readonly string[]): boolean {
  if (!paths.length) return false;
  const r = spawnSync('git', ['--literal-pathspecs', 'ls-tree', '-r', '-z', rev, '--', ...paths], { cwd: workdir, encoding: 'utf8', timeout: 30_000, maxBuffer: 16 * 1024 * 1024 });
  if (r.status !== 0) return true;
  for (const rec of (r.stdout ?? '').split('\0').filter(Boolean)) {
    const m = /^(\d+) (?:blob|commit) ([0-9a-f]+)\t(.*)$/s.exec(rec);
    if (!m) return true;
    const [, mode, sha] = m;
    if (SPECIAL_MODES.has(mode!)) return true;
    const blob = spawnSync('git', ['cat-file', 'blob', sha!], { cwd: workdir, timeout: 30_000, maxBuffer: 2 });
    const read = blob.status === 0 || (blob.error as NodeJS.ErrnoException | undefined)?.code === 'ENOBUFS';
    if (!read || (blob.stdout ?? Buffer.alloc(0)).subarray(0, 2).toString('latin1') === '#!') return true;
  }
  return false;
}

/**
 * Determine whether a cleanly bound review tree `recordedTree` may carry forward to `expectedTree`
 * at `head` via the single source of truth in lib/ship-receipt-depth.ts:
 *   - exact tree match, OR
 *   - clean working tree + reviewed commit on HEAD's first-parent history ahead of base +
 *     only behavior=0 pure base merge (byte-identical PR diff via ownChangeSince / baseMovedSince)
 *     and/or Step 14.5 plain-docs-only edits (docsChangeSince verdict === 'plain', excluding
 *     bookkeeping tables and non-stamp VERSION/agents-digest metadata).
 * Fails closed on any runtime code, test, script, agent Markdown, config, conflict-modified diff,
 * docs claim/secret/numeric edit, spliced hunk without scoped review, dirty tree, or unrelated tree.
 */
export function checkStageTreeCarry(opts: StageTreeCarryContext & {
  recordedTree: string | null | undefined;
  expectedTree: string | null | undefined;
  workdirClean: boolean;
}): StageTreeCarryResult {
  if (!opts.workdirClean) return { ok: false, reason: 'dirty_working_tree' };
  const recordedSha = treeSha(opts.recordedTree);
  const expectedSha = treeSha(opts.expectedTree);
  if (!recordedSha || !expectedSha) return { ok: false, reason: 'missing_tree_binding' };
  const recRoot = treeRoot(opts.recordedTree);
  const expRoot = treeRoot(opts.expectedTree);
  if (recRoot && expRoot && recRoot !== expRoot) return { ok: false, reason: 'tree_root_mismatch' };
  if (recordedSha === expectedSha) return { ok: true, mode: 'exact' };

  const headRef = opts.head?.trim() || 'HEAD';
  const headSha = gitOut(opts.workdir, ['rev-parse', '--verify', '--quiet', `${headRef}^{commit}`]);
  if (!headSha) return { ok: false, reason: 'head_unreadable' };
  const headTree = gitOut(opts.workdir, ['rev-parse', '--verify', '--quiet', `${headSha}^{tree}`])?.toLowerCase();
  if (!headTree || headTree !== expectedSha) return { ok: false, reason: 'head_tree_mismatch' };

  const { ref: baseRef, sha: baseSha } = resolveBase(opts.workdir, opts.base);
  const logArgs = ['log', '--first-parent', '--max-count=200', '--format=%H %T', headSha, ...(baseSha ? [`^${baseSha}`] : [])];
  const logOut = gitOut(opts.workdir, logArgs);
  if (!logOut) return { ok: false, reason: 'unrelated_tree' };
  const matchLine = logOut.split('\n').map(l => l.trim().split(' ')).find(([, t]) => t?.toLowerCase() === recordedSha);
  const fromCommit = matchLine?.[0];
  if (!fromCommit) return { ok: false, reason: 'unrelated_tree' };

  const moved = baseMovedSince(opts.workdir, fromCommit, headSha, opts.base, opts.scoped ?? []);
  if (!moved) return { ok: false, reason: 'base_diff_unreadable' };
  if (moved.uncovered.length > 0) return { ok: false, reason: `spliced_hunks_unreviewed:${moved.uncovered.join(',')}` };

  const mbFrom = baseSha ? gitOut(opts.workdir, ['merge-base', baseSha, fromCommit]) : null;
  const mbHead = baseSha ? gitOut(opts.workdir, ['merge-base', baseSha, headSha]) : null;
  const hasBaseMove = Boolean(baseSha && mbFrom && mbHead && mbFrom !== mbHead);

  const change = docsChangeSince(opts.workdir, fromCommit, headSha, opts.base, moved.carried);
  if (!change) {
    // Pure base merge touching only files outside the PR's diff (or cleanly replayed via merge-file):
    // docsChangeSince returns null when ownChangeSince has zero PR paths, zero stamps, and zero carried paths.
    if (!hasBaseMove) return { ok: false, reason: 'delta_unreadable' };
    const own = ownChangeSince(opts.workdir, opts.base, fromCommit, headSha, moved.carried);
    if (!own) return { ok: false, reason: 'delta_unreadable' };
    const ownTree = gitOut(opts.workdir, ['rev-parse', '--verify', '--quiet', `${own}^{tree}`])?.toLowerCase();
    if (!ownTree || ownTree !== recordedSha) return { ok: false, reason: 'non_docs_changed' };
    return { ok: true, mode: 'base_merge', fromCommit, docsPaths: [], carriedPaths: moved.carried };
  }
  if (change.verdict !== 'plain') {
    return { ok: false, reason: change.verdict === 'claim' ? 'docs_claim_changed' : 'non_docs_changed' };
  }
  if (hasExecutableOrSpecialPath(opts.workdir, headSha, change.paths)) {
    return { ok: false, reason: 'non_docs_changed' };
  }
  if (change.paths.some(p => p === 'VERSION' || p.startsWith('agents-digest/'))) {
    return { ok: false, reason: 'non_docs_release_metadata' };
  }
  if (baseSha && change.paths.length > 0) {
    const load = loadPolicyAt(opts.workdir, baseSha, baseRef);
    if (!isUnavailable(load)) {
      if (load.errors.length > 0) return { ok: false, reason: 'base_policy_invalid' };
      if (load.policy.bookkeeping.length > 0 && change.paths.some(p => matchesAny(load.policy.bookkeeping, p))) {
        return { ok: false, reason: 'bookkeeping_path_changed' };
      }
    }
  }

  const hasPlainDocs = change.paths.length > 0 || change.stamps.length > 0;
  if (!hasBaseMove && !hasPlainDocs && moved.carried.length === 0) {
    return { ok: false, reason: 'unexplained_tree_change' };
  }
  const mode: Exclude<StageTreeCarryMode, 'exact'> =
    hasBaseMove && hasPlainDocs ? 'base_merge_and_plain_docs'
      : hasBaseMove ? 'base_merge'
        : 'plain_docs';
  return { ok: true, mode, fromCommit, docsPaths: change.paths, carriedPaths: moved.carried };
}

/** Validate a serialized review-stages object against a checkout's HEAD^{tree} (or proven post-review carry) and clean working tree. */
export function validateStagesForReceipt(opts: {
  stages: ReviewStagesReport;
  expectedTree: string | null;
  workdirClean: boolean;
  carry?: StageTreeCarryContext;
}): { ok: true; carried?: Extract<StageTreeCarryResult, { ok: true }> } | { ok: false; code: 'RECEIPT_REVIEW_INCOMPLETE' | 'STAGE_RESUME_STALE_TREE'; message: string } {
  if (!opts.workdirClean || !opts.stages.workdir_clean) {
    return {
      ok: false,
      code: 'STAGE_RESUME_STALE_TREE',
      message: 'working tree has uncommitted tracked edits; bound review stages carry zero stale credit',
    };
  }
  const expectedTree = opts.expectedTree;
  const expectedSha = treeSha(expectedTree);
  const actualSha = treeSha(opts.stages.tree);
  if (!expectedSha || !actualSha) {
    return {
      ok: false,
      code: 'STAGE_RESUME_STALE_TREE',
      message: `review stages bound tree ${actualSha?.slice(0, 12) ?? 'none'} does not match receipt HEAD^{tree} ${expectedSha?.slice(0, 12) ?? 'none'}; zero stale credit across tree edits`,
    };
  }
  const fullMismatch = !!expectedTree && !!opts.stages.tree && expectedTree.includes(' ') && opts.stages.tree.includes(' ') && opts.stages.tree !== expectedTree;
  const carryCache = new Map<string, StageTreeCarryResult>();
  const verifyTree = (recorded: string): StageTreeCarryResult => {
    const cached = carryCache.get(recorded);
    if (cached) return cached;
    const res = opts.carry && expectedTree
      ? checkStageTreeCarry({ ...opts.carry, recordedTree: recorded, expectedTree, workdirClean: opts.workdirClean })
      : { ok: false as const, reason: 'tree_changed' };
    carryCache.set(recorded, res);
    return res;
  };
  let carried: Extract<StageTreeCarryResult, { ok: true }> | undefined;
  if (actualSha !== expectedSha || fullMismatch) {
    if (!opts.carry || !expectedTree || !opts.stages.tree) {
      return {
        ok: false,
        code: 'STAGE_RESUME_STALE_TREE',
        message: `review stages bound tree ${actualSha.slice(0, 12)} does not match receipt HEAD^{tree} ${expectedSha.slice(0, 12)}; zero stale credit across tree edits`,
      };
    }
    const carryCheck = verifyTree(opts.stages.tree);
    if (!carryCheck.ok) {
      return {
        ok: false,
        code: 'STAGE_RESUME_STALE_TREE',
        message: `review stages bound tree ${actualSha?.slice(0, 12) ?? 'none'} does not match receipt HEAD^{tree} ${expectedSha?.slice(0, 12) ?? 'none'} (${carryCheck.reason}); zero stale credit across tree edits`,
      };
    }
    carried = carryCheck;
  }
  for (const s of opts.stages.bound) {
    const sSha = treeSha(s.tree);
    const sFullMismatch = !!expectedTree && !!s.tree && expectedTree.includes(' ') && s.tree.includes(' ') && s.tree !== expectedTree;
    if (!sSha || sSha !== expectedSha || sFullMismatch) {
      if (!s.tree) {
        return {
          ok: false,
          code: 'STAGE_RESUME_STALE_TREE',
          message: `bound review stage ${s.reader} is missing tree binding; zero stale credit`,
        };
      }
      const perStage = verifyTree(s.tree);
      if (!perStage.ok) {
        return {
          ok: false,
          code: 'STAGE_RESUME_STALE_TREE',
          message: `bound review stage ${s.reader} tree ${sSha?.slice(0, 12) ?? 'none'} does not carry to receipt HEAD^{tree} ${expectedSha.slice(0, 12)} (${perStage.reason}); zero stale credit`,
        };
      }
      if (!carried && perStage.mode !== 'exact') carried = perStage;
    }
  }
  if (opts.stages.stale.length > 0) {
    return {
      ok: false,
      code: 'STAGE_RESUME_STALE_TREE',
      message: `stale review stage(s): ${opts.stages.stale.map(s => `${s.reader} (recorded=${s.tree?.slice(0, 12) ?? 'none'} current=${expectedSha.slice(0, 12)})`).join(', ')}`,
    };
  }
  if (!opts.stages.review_complete || opts.stages.incomplete.length > 0 || (carried && opts.stages.bound.length === 0)) {
    const detail = opts.stages.incomplete.length
      ? opts.stages.incomplete.map(s => `${s.reader} [${s.lane}: ${s.reason ?? 'incomplete'}, owner=${s.owner ?? 'lane'}]`).join('; ')
      : (opts.stages.unblock[0] ?? 'mandatory review stages are incomplete');
    return {
      ok: false,
      code: 'RECEIPT_REVIEW_INCOMPLETE',
      message: `mandatory review stages are incomplete on tree ${expectedSha.slice(0, 12)}: ${detail}`,
    };
  }
  return carried ? { ok: true, carried } : { ok: true };
}
