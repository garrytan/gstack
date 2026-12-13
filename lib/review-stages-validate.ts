/**
 * review-stages-validate — install-tree-safe receipt validation helpers for exact-tree review stages.
 *
 * Kept separate from lib/review-stages.ts so bin/gstack-ship-receipt never pulls lib/review-brief.ts
 * or scripts/resolvers/ when running inside an installed ~/.claude/skills/gstack/ skill tree.
 */
import { spawnSync } from './spawn-sync';

export type StageLane = 'functional' | 'security' | 'voices';
export type StageStatus = 'bound' | 'incomplete' | 'stale';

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
}

export function isWorkdirClean(workdir: string): boolean {
  const r = spawnSync('git', ['diff', '--quiet', 'HEAD', '--'], { cwd: workdir, encoding: 'utf8', timeout: 30_000 });
  return r.status === 0;
}

function treeSha(tree: string | null | undefined): string | null {
  if (typeof tree !== 'string') return null;
  const sha = tree.trim().split(/\s+/)[0] ?? '';
  return /^[0-9a-f]{40,64}$/.test(sha) ? sha : null;
}

/** Validate a serialized review-stages object against a checkout's exact HEAD^{tree} and clean working tree. */
export function validateStagesForReceipt(opts: {
  stages: ReviewStagesReport;
  expectedTree: string | null;
  workdirClean: boolean;
}): { ok: true } | { ok: false; code: 'RECEIPT_REVIEW_INCOMPLETE' | 'STAGE_RESUME_STALE_TREE'; message: string } {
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
  const fullMismatch = !!expectedTree && !!opts.stages.tree && expectedTree.includes(' ') && opts.stages.tree.includes(' ') && opts.stages.tree !== expectedTree;
  if (!expectedSha || !actualSha || actualSha !== expectedSha || fullMismatch) {
    return {
      ok: false,
      code: 'STAGE_RESUME_STALE_TREE',
      message: `review stages bound tree ${actualSha?.slice(0, 12) ?? 'none'} does not match receipt HEAD^{tree} ${expectedSha?.slice(0, 12) ?? 'none'}; zero stale credit across tree edits`,
    };
  }
  if (opts.stages.stale.length > 0) {
    return {
      ok: false,
      code: 'STAGE_RESUME_STALE_TREE',
      message: `stale review stage(s): ${opts.stages.stale.map(s => `${s.reader} (recorded=${s.tree?.slice(0, 12) ?? 'none'} current=${expectedSha.slice(0, 12)})`).join(', ')}`,
    };
  }
  if (!opts.stages.review_complete || opts.stages.incomplete.length > 0) {
    const detail = opts.stages.incomplete.length
      ? opts.stages.incomplete.map(s => `${s.reader} [${s.lane}: ${s.reason ?? 'incomplete'}, owner=${s.owner ?? 'lane'}]`).join('; ')
      : (opts.stages.unblock[0] ?? 'mandatory review stages are incomplete');
    return {
      ok: false,
      code: 'RECEIPT_REVIEW_INCOMPLETE',
      message: `mandatory review stages are incomplete on tree ${expectedSha.slice(0, 12)}: ${detail}`,
    };
  }
  return { ok: true };
}
