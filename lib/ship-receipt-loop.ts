/**
 * ship-receipt-loop — prospective review-loop and run-manifest integrity checks
 * shared across gstack-ship-receipt (write, verify, carry), bindShippedReceipt
 * (gstack-ship-queue ready/verify/land/train), and verify --train.
 *
 * Compatibility boundary:
 * - Fresh writes (gstack-ship-receipt write) enforce on every non-exempt diff
 *   requiring reviewers (all panel diffs except zero-reader plain docs, plus
 *   any full/standard/gate/risk diff), for both unattended and interactive runs.
 * - Read-side verifiers (verify, carry, ship-queue) exempt true historical
 *   receipts (pre-depth receipts lacking gstack_version/review_depth, or
 *   receipts stamped by a gstack version strictly below REVIEW_LOOP_ENFORCE_VERSION)
 *   and valid non-panel exemptions (base_red, verified platform review, and
 *   conditional train slots). Historical `read` and `census` stay untouched.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ShipReceipt } from './headless-artifacts';
import { cmpVersion, parseVersion } from './version-source';
import { buildRunManifest, computePromptSha, GIT_SHA_RE, type RunManifest } from './run-manifest';
import { parseReviewLoop } from './ship-receipt';
import { spawnSync } from './spawn-sync';

export const REVIEW_LOOP_ENFORCE_VERSION = '1.110.3.0';

const HEX_TREE = /^[0-9a-f]{40,64}$/i;
const ROOT_DIR = path.resolve(import.meta.dir, '..');

export type ReviewDepthLike = Pick<
  NonNullable<ShipReceipt['review_depth']>,
  'depth' | 'class' | 'runtime_lines' | 'risk' | 'mode' | 'platform_review'
>;

export type ReviewLoopCode = 'RECEIPT_REVIEW_LOOP_MISSING' | 'RECEIPT_REVIEW_LOOP_INCOMPLETE';

export interface ReviewLoopCheckOptions {
  loopRaw?: Record<string, unknown>;
  need?: Partial<ReviewDepthLike>;
  freshWrite?: boolean;
  conditional?: boolean;
  reviewLoopInline?: boolean;
}

export type ReviewLoopVerdict =
  | { ok: true }
  | { ok: false; code: ReviewLoopCode; message: string };

export function isPlatformReceipt(r: Partial<ShipReceipt>): boolean {
  const rd = r.review_depth;
  return rd?.depth === 'platform' && rd?.mode === 'platform' && Boolean(rd?.platform_review?.id);
}

export function isUnattendedSession(r: Partial<ShipReceipt>): boolean {
  return r.session_kind === 'unattended' || r.session_kind === 'spawned' || r.session_kind === 'headless';
}

export function isZeroReaderDocsDepth(rd: Partial<ReviewDepthLike> | undefined): boolean {
  if (!rd) return false;
  return rd.depth === 'light' && rd.class === 'docs' && (rd.runtime_lines ?? 0) === 0 && (rd.risk?.length ?? 0) === 0;
}

/** True for pre-depth receipts or receipts stamped before REVIEW_LOOP_ENFORCE_VERSION. */
export function isLegacyReceipt(r: Partial<ShipReceipt>): boolean {
  if (!r.review_depth && !r.gstack_version) return true;
  if (typeof r.gstack_version !== 'string' || !r.gstack_version.trim()) return true;
  const parsed = parseVersion(r.gstack_version.trim());
  const floor = parseVersion(REVIEW_LOOP_ENFORCE_VERSION);
  if (!parsed || !floor) return false;
  return cmpVersion(parsed, floor) < 0;
}

function depthRequiresLoop(rd: Partial<ReviewDepthLike> | undefined): boolean {
  if (!rd) return false;
  if (rd.depth === 'full' || rd.depth === 'standard' || rd.class === 'gate' || (rd.risk?.length ?? 0) > 0) return true;
  if (rd.mode === 'panel' && !isZeroReaderDocsDepth(rd)) return true;
  return false;
}

export function requiresReviewLoop(
  r: Partial<ShipReceipt>,
  need?: Partial<ReviewDepthLike>,
  opts: { freshWrite?: boolean; conditional?: boolean } = {},
): boolean {
  if (r.base_red || opts.conditional) return false;
  if (isPlatformReceipt(r)) return false;
  if (!opts.freshWrite && isLegacyReceipt(r)) return false;
  return depthRequiresLoop(r.review_depth) || depthRequiresLoop(need);
}

export function requiresRunManifest(
  r: Partial<ShipReceipt>,
  opts: { freshWrite?: boolean; conditional?: boolean } = {},
): boolean {
  if (r.base_red || opts.conditional) return false;
  if (isPlatformReceipt(r)) return false;
  if (!opts.freshWrite && isLegacyReceipt(r)) return false;
  if (!isUnattendedSession(r)) return false;
  return r.review_depth?.mode === 'panel' && !isZeroReaderDocsDepth(r.review_depth);
}

export function requiresLedgerEvidence(
  r: Partial<ShipReceipt>,
  need?: Partial<ReviewDepthLike>,
  opts: { freshWrite?: boolean; conditional?: boolean } = {},
): boolean {
  if (!requiresReviewLoop(r, need, opts)) return false;
  if (!isUnattendedSession(r)) return false;
  const eff = need ?? r.review_depth;
  return eff?.mode === 'panel' && !isZeroReaderDocsDepth(eff);
}

function countField(raw: Record<string, unknown> | undefined, parsed: number | undefined, key: string): number {
  if (raw && Array.isArray(raw[key])) return (raw[key] as unknown[]).length;
  if (raw && typeof raw[key] === 'number' && Number.isInteger(raw[key]) && (raw[key] as number) > 0) return raw[key] as number;
  return parsed ?? 0;
}

function listPreview(raw: Record<string, unknown> | undefined, key: string): string {
  if (!raw || !Array.isArray(raw[key]) || !(raw[key] as unknown[]).length) return '';
  const items = (raw[key] as unknown[]).slice(0, 3).map(String);
  return ` (${items.join(', ')}${(raw[key] as unknown[]).length > 3 ? ' …' : ''})`;
}

function allowedTrees(r: Partial<ShipReceipt>): string[] {
  const trees: string[] = [];
  if (typeof r.head_tree === 'string' && HEX_TREE.test(r.head_tree)) trees.push(r.head_tree.toLowerCase());
  for (const t of r.carry?.trees ?? []) {
    if (typeof t === 'string' && HEX_TREE.test(t)) trees.push(t.toLowerCase());
  }
  return trees;
}

/** Validate review_loop completeness, ledger provenance, tree binding, and run_manifest presence. */
export function reviewLoopProblems(r: Partial<ShipReceipt>, opts: ReviewLoopCheckOptions = {}): ReviewLoopVerdict {
  const raw = opts.loopRaw;
  const loop = parseReviewLoop(raw ?? r.review_loop);
  const reasons: string[] = [];

  if (loop || raw) {
    const unrecorded = countField(raw, loop?.unrecorded, 'unrecorded');
    const missingRows = countField(raw, loop?.missing_rows, 'missing_rows');
    const unbound = countField(raw, loop?.unbound, 'unbound');
    const claimedConflict = countField(raw, loop?.claimed_clean_conflict, 'claimed_clean_conflict');
    const ledgerDirty = countField(raw, loop?.ledger_verify_dirty, 'ledger_verify_dirty');
    const diffBaseMismatch = countField(raw, loop?.diff_base_mismatch, 'diff_base_mismatch');
    if (unrecorded > 0) reasons.push(`unrecorded=${unrecorded} raw ledger blocker(s) have no review-log disposition`);
    if (missingRows > 0) reasons.push(`REVIEW_ROWS_MISSING: ${missingRows} dispatched ledger(s) have no review-log row${listPreview(raw, 'missing_rows')}`);
    if (unbound > 0) reasons.push(`unbound=${unbound} review-loop binding error(s)${listPreview(raw, 'unbound')}`);
    if (claimedConflict > 0) reasons.push(`claimed_clean_conflict=${claimedConflict}: claimed clean review row contradicts raw ledger blockers${listPreview(raw, 'claimed_clean_conflict')}`);
    if (ledgerDirty > 0) reasons.push(`ledger_verify_dirty=${ledgerDirty}: dispatch ledger verification failed${listPreview(raw, 'ledger_verify_dirty')}`);
    if (diffBaseMismatch > 0) reasons.push(`diff_base_mismatch=${diffBaseMismatch}: review diff base did not cover promised full diff${listPreview(raw, 'diff_base_mismatch')}`);
    if (reasons.length) return { ok: false, code: 'RECEIPT_REVIEW_LOOP_INCOMPLETE', message: reasons.join('; ') };
  }

  if (!requiresReviewLoop(r, opts.need, opts)) return { ok: true };

  const eff = opts.need ?? r.review_depth;
  const label = `depth=${eff?.depth ?? 'unknown'} class=${eff?.class ?? 'unknown'} mode=${eff?.mode ?? 'unknown'}`;
  if (!loop) {
    return {
      ok: false,
      code: 'RECEIPT_REVIEW_LOOP_MISSING',
      message: `receipt requires review_loop (${label}); run gstack-review-scope summary --since "$REVIEW_SINCE" --run <run dir> --out .gstack/tmp/review-loop.json and pass --review-loop @.gstack/tmp/review-loop.json`,
    };
  }
  if (loop.passes === 0 && !(loop.fix_checks && loop.fix_checks > 0)) {
    return {
      ok: false,
      code: 'RECEIPT_REVIEW_LOOP_MISSING',
      message: `review_loop records 0 completed passes on a diff requiring review (${label})`,
    };
  }
  if (loop.passes > 0 && (loop.scoped ?? 0) >= loop.passes) {
    return {
      ok: false,
      code: 'RECEIPT_REVIEW_LOOP_INCOMPLETE',
      message: `review_loop records only scoped pass(es) (passes=${loop.passes}, scoped=${loop.scoped}); a full review pass is required`,
    };
  }

  const needLedgers = requiresLedgerEvidence(r, opts.need, opts);
  if (needLedgers && opts.reviewLoopInline) {
    return {
      ok: false,
      code: 'RECEIPT_REVIEW_LOOP_INCOMPLETE',
      message: 'hand-composed inline --review-loop JSON is refused on live unattended panel receipts; run gstack-review-scope summary --run <run dir> --out .gstack/tmp/review-loop.json and pass --review-loop @.gstack/tmp/review-loop.json',
    };
  }
  if (needLedgers && !(loop.ledgers_read && loop.ledgers_read >= 1)) {
    return {
      ok: false,
      code: 'RECEIPT_REVIEW_LOOP_INCOMPLETE',
      message: 'live unattended panel receipt requires dispatch ledger evidence (ledgers_read >= 1 from gstack-review-scope summary --run <run dir>); --no-ledger or ledgerless summary is refused',
    };
  }

  if (!opts.freshWrite) {
    const hasManifest = Boolean((r as Record<string, unknown>).run_manifest);
    if (requiresRunManifest(r, opts) && !hasManifest) {
      return {
        ok: false,
        code: 'RECEIPT_REVIEW_LOOP_MISSING',
        message: 'live unattended panel receipt lacks run_manifest (refusing legacy bypass)',
      };
    }
    const trees = allowedTrees(r);
    if (trees.length) {
      if (!loop.reviewed_tree || !HEX_TREE.test(loop.reviewed_tree)) {
        return {
          ok: false,
          code: 'RECEIPT_REVIEW_LOOP_INCOMPLETE',
          message: 'review_loop lacks reviewed_tree binding to the reviewed head tree; regenerate via gstack-review-scope summary and gstack-ship-receipt write',
        };
      }
      if (!trees.includes(loop.reviewed_tree.toLowerCase())) {
        return {
          ok: false,
          code: 'RECEIPT_REVIEW_LOOP_INCOMPLETE',
          message: `review_loop.reviewed_tree (${loop.reviewed_tree.slice(0, 12)}) does not match receipt head tree (${trees[0]!.slice(0, 12)})`,
        };
      }
    }
  }

  return { ok: true };
}

export function reviewLoopQueueVerdict(
  r: Partial<ShipReceipt>,
  need?: Partial<ReviewDepthLike>,
  opts: { conditional?: boolean } = {},
): ReviewLoopVerdict {
  return reviewLoopProblems(r, { need, conditional: opts.conditional });
}

/**
 * Auto-build a canonical run_manifest for live unattended panel writes when the
 * caller omitted explicit manifest CLI flags. Never attaches session_id
 * automatically so public repositories keep telemetry unlinkable.
 */
export function autoRunManifestFor(opts: {
  repoRoot: string;
  base: string;
  head: string;
  pr?: number;
  spendVal?: number | string;
}): Readonly<RunManifest> | undefined {
  const head = opts.head.toLowerCase();
  if (!GIT_SHA_RE.test(head)) return undefined;
  const baseName = opts.base.replace(/^origin\//, '');
  const baseRes = spawnSync('git', ['rev-parse', '--verify', '--quiet', `origin/${baseName}^{commit}`], {
    cwd: opts.repoRoot, encoding: 'utf8', timeout: 15_000,
  });
  const rawBase = baseRes.status === 0 ? (baseRes.stdout ?? '').trim().toLowerCase() : '';
  const baseSha = GIT_SHA_RE.test(rawBase) ? rawBase : undefined;
  let promptSha: string | undefined;
  for (const rel of ['ship/DRIVER.md', 'ship/SKILL.md']) {
    const abs = path.join(ROOT_DIR, rel);
    if (fs.existsSync(abs)) {
      try { promptSha = computePromptSha({ skillPath: abs, rootDir: ROOT_DIR }).prompt_sha; break; } catch { /* fall through */ }
    }
  }
  const costUsd = typeof opts.spendVal === 'number' && Number.isFinite(opts.spendVal) && opts.spendVal >= 0
    ? (Object.is(opts.spendVal, -0) ? 0 : opts.spendVal)
    : undefined;
  return buildRunManifest({
    head,
    ...(baseSha ? { base_sha: baseSha } : {}),
    ...(typeof opts.pr === 'number' && Number.isInteger(opts.pr) && opts.pr >= 1 ? { pr: opts.pr } : {}),
    ...(promptSha ? { prompt_sha: promptSha } : {}),
    ...(costUsd !== undefined ? { cost_usd: costUsd } : {}),
  });
}
