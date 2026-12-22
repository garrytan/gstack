/**
 * review-stages-validate — install-tree-safe receipt validation helpers for exact-tree review stages.
 *
 * Kept separate from lib/review-stages.ts and lib/review-stage-carry.ts so install-tree-safe
 * review readers (lib/review-eligibility.ts, lib/review-evidence.ts, bin/gstack-review-read)
 * never pull lib/review-brief.ts, scripts/resolvers/, lib/ship-receipt-depth.ts, or crew/ modules
 * when running inside an installed host skill root.
 */
import { spawnSync } from './spawn-sync';

export type StageLane = 'functional' | 'security' | 'voices';
export type StageStatus = 'bound' | 'incomplete' | 'stale';
export type StageTreeCarryMode = 'exact' | 'base_merge' | 'plain_docs' | 'base_merge_and_plain_docs' | 'ruled_edits';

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
  carried?: { from_tree: string; mode: Exclude<StageTreeCarryMode, 'exact'>; pass_from_tree?: string };
}

export interface StageTreeCarryInput {
  workdir: string;
  /** Whose owner rulings count; the checked-out branch by default. */
  branch?: string;
  base: string;
  head?: string | null;
  scoped?: readonly string[];
  readerRole?: string;
  targetedAtHead?: boolean;
  env?: Record<string, string | undefined>;
  recordedTree: string | null | undefined;
  expectedTree: string | null | undefined;
  workdirClean: boolean;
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

export type StageTreeCarryChecker = (opts: StageTreeCarryInput) => StageTreeCarryResult;

export interface StageTreeCarryContext {
  workdir: string;
  base: string;
  head?: string | null;
  scoped?: readonly string[];
  targetedAtHead?: boolean;
  checkCarry: StageTreeCarryChecker;
}

export function isWorkdirClean(workdir: string): boolean {
  const r = spawnSync('git', ['diff', '--quiet', 'HEAD', '--'], { cwd: workdir, encoding: 'utf8', timeout: 30_000 });
  return r.status === 0;
}

function treeSha(tree: string | null | undefined): string | null {
  if (typeof tree !== 'string') return null;
  const sha = tree.trim().split(/\s+/)[0] ?? '';
  return /^[0-9a-f]{40,64}$/i.test(sha) ? sha.toLowerCase() : null;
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
  const verifyTree = (recorded: string, readerRole?: string): StageTreeCarryResult => {
    const roleKey = readerRole === 'targeted' ? 'targeted' : '';
    const key = `${recorded}\0${roleKey}`;
    const cached = carryCache.get(key);
    if (cached) return cached;
    const res = opts.carry && expectedTree
      ? opts.carry.checkCarry({ ...opts.carry, ...(roleKey ? { readerRole: roleKey } : {}), recordedTree: recorded, expectedTree, workdirClean: opts.workdirClean })
      : { ok: false as const, reason: 'tree_changed' };
    carryCache.set(key, res);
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
      const perStage = verifyTree(s.tree, s.role);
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
