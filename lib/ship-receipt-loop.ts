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
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isCriticalFinding, type ShipReceipt } from './headless-artifacts';
import { cmpVersion, parseVersion } from './version-source';
import { gitCommonDir, sanitizeSlug, slugFromEnvironment } from './bin-context';
import { dispositionedOn, gateKey, readGateDispositions, ruledOn, showDispositioned } from './gate-dispositions';
import { collectCommit, readDiff } from './review-collect';
import { classifyPath, platformFits, scanNumbers } from './review-depth';
import { holdsOpen, prOutsideDiffChecker, reviewFreshness, RULABLE, rulingGap, unresolvedFinding, withCollectedFindings } from './review-evidence';
import { AUTH_PATH_PREFIXES, matchRisk, MONEY_PATH_TOKENS } from './review-risk';
import { hasCoveringWholePrPass, isVerifiedWholePrRow, isVersionOnlyManifestDiff, rowBoundToCommittedTree, rowTime } from './review-row-coverage';
import { readRuledNotes } from './ruled-notes';
import { buildRunManifest, computePromptSha, GIT_SHA_RE, type RunManifest } from './run-manifest';
import { runScriptSync } from './script-invocation';
import { resolveBaseBranch } from './ship-policy';
import { parseReviewLoop } from './ship-receipt';
import { baseMergeOnly, patchId, productRules, productSpec, verifiedOutputs } from './ship-receipt-patch';
import { resolveStateRoot } from './state-root';
import { spawnSync } from './spawn-sync';

export const REVIEW_LOOP_ENFORCE_VERSION = '1.111.1.0';

const HEX_TREE = /^[0-9a-f]{40,64}$/i;
const ROOT_DIR = path.resolve(import.meta.dir, '..');

export type ReviewDepthLike = Pick<NonNullable<ShipReceipt['review_depth']>, 'depth' | 'class' | 'runtime_lines' | 'risk' | 'mode' | 'platform_review' | 'publishes_numbers'>;
export type ReviewLoopCode = 'RECEIPT_REVIEW_LOOP_MISSING' | 'RECEIPT_REVIEW_LOOP_INCOMPLETE';
export interface ReviewLoopCheckOptions { loopRaw?: Record<string, unknown>; need?: Partial<ReviewDepthLike>; freshWrite?: boolean; conditional?: boolean; reviewLoopInline?: boolean }
export type ReviewLoopVerdict = { ok: true } | { ok: false; code: ReviewLoopCode; message: string };

export function isPlatformReceipt(r: Partial<ShipReceipt>): boolean {
  const rd = r.review_depth;
  return rd?.depth === 'platform' && rd?.mode === 'platform' && Boolean(rd?.platform_review?.id);
}

export function isUnattendedSession(r: Partial<ShipReceipt>): boolean {
  return r.session_kind === 'unattended' || r.session_kind === 'spawned' || r.session_kind === 'headless';
}

export function isZeroReaderDocsDepth(rd: Partial<ReviewDepthLike> | undefined): boolean {
  if (!rd) return false;
  return rd.depth === 'light' && rd.class === 'docs' && (rd.runtime_lines ?? 0) === 0 && (rd.risk?.length ?? 0) === 0 && !rd.publishes_numbers;
}

/** True for pre-depth receipts lacking both review_depth and gstack_version, or stamped below REVIEW_LOOP_ENFORCE_VERSION. */
export function isLegacyReceipt(r: Partial<ShipReceipt>): boolean {
  if (!r.review_depth && !r.gstack_version) return true;
  if (typeof r.gstack_version !== 'string' || !r.gstack_version.trim()) return false;
  const parsed = parseVersion(r.gstack_version.trim());
  const floor = parseVersion(REVIEW_LOOP_ENFORCE_VERSION);
  if (!parsed || !floor) return false;
  return cmpVersion(parsed, floor) < 0;
}

function depthRequiresLoop(rd: Partial<ReviewDepthLike> | undefined): boolean {
  if (!rd) return false;
  if (rd.depth === 'full' || rd.depth === 'standard' || rd.class === 'gate' || (rd.risk?.length ?? 0) > 0 || rd.publishes_numbers === true) return true;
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
  const exemptRead = !opts.freshWrite && (isLegacyReceipt(r) || Boolean(r.base_red) || Boolean(opts.conditional) || isPlatformReceipt(r));

  if (!exemptRead && (loop || raw)) {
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

  if (!opts.freshWrite && !exemptRead && loop?.reviewed_tree && HEX_TREE.test(loop.reviewed_tree)) {
    const trees = allowedTrees(r);
    if (trees.length && !trees.includes(loop.reviewed_tree.toLowerCase())) {
      return { ok: false, code: 'RECEIPT_REVIEW_LOOP_INCOMPLETE', message: `review_loop.reviewed_tree (${loop.reviewed_tree.slice(0, 12)}) does not match receipt head tree (${trees[0]!.slice(0, 12)})` };
    }
  }
  if (!requiresReviewLoop(r, opts.need, opts)) return { ok: true };

  const eff = opts.need ?? r.review_depth;
  const label = `depth=${eff?.depth ?? 'unknown'} class=${eff?.class ?? 'unknown'} mode=${eff?.mode ?? 'unknown'}`;
  if (!loop) return { ok: false, code: 'RECEIPT_REVIEW_LOOP_MISSING', message: `receipt requires review_loop (${label}); run gstack-review-scope summary --since "$REVIEW_SINCE" --run <run dir> --out .gstack/tmp/review-loop.json and pass --review-loop @.gstack/tmp/review-loop.json` };
  if (loop.passes === 0 && !(loop.fix_checks && loop.fix_checks > 0)) return { ok: false, code: 'RECEIPT_REVIEW_LOOP_MISSING', message: `review_loop records 0 completed passes on a diff requiring review (${label})` };
  if (loop.passes > 0 && (loop.scoped ?? 0) >= loop.passes) return { ok: false, code: 'RECEIPT_REVIEW_LOOP_INCOMPLETE', message: `review_loop records only scoped pass(es) (passes=${loop.passes}, scoped=${loop.scoped}); a full review pass is required` };

  const needLedgers = requiresLedgerEvidence(r, opts.need, opts);
  if (needLedgers && opts.reviewLoopInline) return { ok: false, code: 'RECEIPT_REVIEW_LOOP_INCOMPLETE', message: 'hand-composed inline --review-loop JSON is refused on live unattended panel receipts; run gstack-review-scope summary --run <run dir> --out .gstack/tmp/review-loop.json and pass --review-loop @.gstack/tmp/review-loop.json' };
  if (needLedgers && !(loop.ledgers_read && loop.ledgers_read >= 1)) return { ok: false, code: 'RECEIPT_REVIEW_LOOP_INCOMPLETE', message: 'live unattended panel receipt requires dispatch ledger evidence (ledgers_read >= 1 from gstack-review-scope summary --run <run dir>); --no-ledger or ledgerless summary is refused' };

  if (!opts.freshWrite) {
    const hasManifest = Boolean((r as Record<string, unknown>).run_manifest);
    if (requiresRunManifest(r, opts) && !hasManifest) return { ok: false, code: 'RECEIPT_REVIEW_LOOP_MISSING', message: 'live unattended panel receipt lacks run_manifest (refusing legacy bypass)' };
    const trees = allowedTrees(r);
    if (trees.length) {
      if (!loop.reviewed_tree || !HEX_TREE.test(loop.reviewed_tree)) return { ok: false, code: 'RECEIPT_REVIEW_LOOP_INCOMPLETE', message: 'review_loop lacks reviewed_tree binding to the reviewed head tree; regenerate via gstack-review-scope summary and gstack-ship-receipt write' };
      if (!trees.includes(loop.reviewed_tree.toLowerCase())) return { ok: false, code: 'RECEIPT_REVIEW_LOOP_INCOMPLETE', message: `review_loop.reviewed_tree (${loop.reviewed_tree.slice(0, 12)}) does not match receipt head tree (${trees[0]!.slice(0, 12)})` };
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

export interface LiveCoverageResult {
  ok: true;
  reviewedTree: string;
  reviewedCommit?: string;
}

export type LiveCoverageVerdict =
  | LiveCoverageResult
  | { ok: false; code: 'RECEIPT_REVIEW_LOOP_INCOMPLETE'; message: string };

const POST_REVIEW_CLAIM_WORDS = new Set([
  ...MONEY_PATH_TOKENS, ...AUTH_PATH_PREFIXES,
  'cap', 'caps', 'capped', 'usd', 'dollar', 'dollars', 'paid', 'pay', 'payment', 'payments', 'refund', 'refunds',
  'secret', 'secrets', 'key', 'keys', 'credential', 'credentials', 'password', 'passwords', 'token', 'tokens',
  'security', 'sandbox', 'injection', 'trust', 'redact', 'redaction', 'redactor', 'sanitize', 'sanitizer',
  'neutralize', 'neutralizer', 'consent', 'escape', 'csrf', 'xss', 'vulnerability', 'privilege',
]);

function openHoldingsClearedBy(row: Record<string, any>, cleared: ReadonlySet<string>): boolean {
  if (!cleared.size || !Array.isArray(row.findings) || !row.findings.length) return false;
  if (row.findings.length < Number(row.issues_found ?? 0)) return false;
  const listedCrit = row.findings.filter((f: any) => f && typeof f === 'object' && isCriticalFinding(f)).length;
  if (listedCrit < Number(row.critical ?? 0)) return false;
  const holdings = row.findings.filter((f: any) => holdsOpen(f));
  if (!holdings.length) return false;
  return holdings.every((f: any) =>
    f && typeof f === 'object' && !f.gate && !f.gate_id && RULABLE.has(f.action)
    && typeof f.fingerprint === 'string' && cleared.has(f.fingerprint));
}

function rowCoversHeadViaClearedRulings(row: Record<string, any>, headTree: string | undefined, cleared: ReadonlySet<string>): boolean {
  if (!headTree || !cleared.size) return false;
  if (row.completed !== true) return false;
  const rowTree = typeof row.tree === 'string' ? row.tree.toLowerCase() : '';
  const startWtree = typeof row.review_binding?.start_wtree === 'string' ? row.review_binding.start_wtree.toLowerCase() : '';
  const endWtree = typeof row.review_binding?.end_wtree === 'string' ? row.review_binding.end_wtree.toLowerCase() : '';
  if (rowTree !== headTree || !endWtree || startWtree !== endWtree || endWtree !== headTree) return false;
  const st = row.review_binding?.state;
  const validStop = st === 'verified' || (st === 'incomplete' && row.converged === false);
  if (!validStop) return false;
  if (row.review_freshness?.status !== 'UNVERIFIED') return false;
  return openHoldingsClearedBy(row, cleared);
}

/** True when a review row itself finished clean (or fully ruled clean) on its own committed tree. */
function rowWasCleanAtOwnCommit(row: Record<string, any>, cleared: ReadonlySet<string>): boolean {
  if (row.completed !== true || !HEX_TREE.test(row.commit_full ?? '')) return false;
  const st = row.review_binding?.state;
  if (!HEX_TREE.test(row.review_binding?.start_wtree ?? '') || !rowBoundToCommittedTree(row, row.review_binding.start_wtree)) return false;
  if (row._clean_at_own_commit === true && (st === 'verified' || (st === 'incomplete' && row.converged === false))) return true;
  const openCount = typeof row.findings_open === 'number' ? row.findings_open : Number(row.issues_found ?? 0);
  const noUnresolved = !Array.isArray(row.findings) || !row.findings.some((f: any) => unresolvedFinding(f));
  const cleanSelf = st === 'verified' && row.converged === true && row.status === 'clean' && openCount === 0 && Number(row.critical ?? 0) === 0 && noUnresolved;
  if (cleanSelf) return true;
  if (st === 'verified' && Array.isArray(row.gate_dispositions) && row.gate_dispositions.length > 0 && Array.isArray(row.findings) && row.findings.length >= Number(row.issues_found ?? 0) && row.findings.filter((f: any) => f && typeof f === 'object' && isCriticalFinding(f)).length >= Number(row.critical ?? 0) && noUnresolved) return true;
  if (st === 'verified' || (st === 'incomplete' && row.converged === false)) {
    if (row.converged === false && Array.isArray(row.ruled_notes) && row.ruled_notes.length > 0 && row.status === 'clean' && openCount === 0 && Number(row.critical ?? 0) === 0 && noUnresolved) return true;
    return openHoldingsClearedBy(row, cleared);
  }
  return false;
}

/** Resolve verified audited doc paths from --docs-audit-read and --docs-post whose HEAD blob hashes match. */
export function verifiedDocsPostPaths(
  repoRoot: string,
  head: string,
  docsPostFile?: string,
  docsReadPaths?: readonly string[],
): Set<string> {
  const out = new Set<string>(docsReadPaths ?? []);
  if (!docsPostFile) return out;
  try {
    const raw = JSON.parse(fs.readFileSync(docsPostFile, 'utf8'));
    if (!raw || typeof raw !== 'object' || typeof raw.head !== 'string' || !HEX_TREE.test(raw.head)) return out;
    if (spawnSync('git', ['merge-base', '--is-ancestor', raw.head, head], { cwd: repoRoot, timeout: 15_000 }).status !== 0) return out;
    const hashes = raw.hashes && typeof raw.hashes === 'object' && !Array.isArray(raw.hashes) ? raw.hashes as Record<string, unknown> : null;
    if (!hashes) return out;
    const named = new Set<string>([
      ...(Array.isArray(raw.staged) ? raw.staged : []),
      ...(Array.isArray(raw.unstaged) ? raw.unstaged : []),
      ...(Array.isArray(raw.untracked) ? raw.untracked : []),
    ].filter((p): p is string => typeof p === 'string'));
    for (const p of named) {
      const want = hashes[p];
      if (typeof want !== 'string') continue;
      const oidRes = spawnSync('git', ['rev-parse', '--verify', '--quiet', `${head}:${p}`], { cwd: repoRoot, encoding: 'utf8', timeout: 15_000 });
      const oid = oidRes.status === 0 ? (oidRes.stdout ?? '').trim() : '';
      if (oid && oid === want) { out.add(p); continue; }
      if (!oid) continue;
      const filt = spawnSync('git', ['cat-file', '--filters', `${head}:${p}`], { cwd: repoRoot, timeout: 15_000, maxBuffer: 16 * 1024 * 1024 });
      if (filt.status === 0 && createHash('sha1').update(`blob ${filt.stdout.length}\0`).update(filt.stdout).digest('hex') === want) {
        out.add(p);
      }
    }
  } catch { /* ignore unreadable snapshot */ }
  return out;
}

function isPlainPostReviewDoc(repoRoot: string, collected: ReturnType<typeof collectCommit>, p: string): boolean {
  if (classifyPath(p, repoRoot) !== 'docs') return false;
  if (collected.perPath.some(x => x.binary && x.path === p)) return false;
  const added = collected.added?.[p] ?? [];
  const removed = collected.removed?.[p] ?? [];
  const hasClaimWord = [...added, ...removed].some(line =>
    line.toLowerCase().split(/[^a-z0-9]+/).some(tok => POST_REVIEW_CLAIM_WORDS.has(tok) || AUTH_PATH_PREFIXES.some(a => tok.startsWith(a))));
  if (hasClaimWord) return false;
  return platformFits('docs', [p], 0, scanNumbers({ [p]: added }))
    && matchRisk({ codePaths: [p], added: { [p]: added }, removed: { [p]: removed }, scopeAuth: true }).size === 0;
}

function resolveBaseCommitRef(repoRoot: string, base: string): string | null {
  const baseName = base.replace(/^origin\//, '');
  for (const ref of [`origin/${baseName}`, baseName]) {
    const r = spawnSync('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { cwd: repoRoot, encoding: 'utf8', timeout: 15_000 });
    if (r.status === 0 && (r.stdout ?? '').trim()) return ref;
  }
  return null;
}

function rawDiffEntries(repoRoot: string, from: string, to: string): Map<string, string> | null {
  const r = spawnSync('git', ['diff', '--raw', '-z', '--no-renames', '--full-index', from, to], { cwd: repoRoot, encoding: 'utf8', timeout: 30_000, maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) return null;
  const parts = (r.stdout ?? '').split('\0');
  const map = new Map<string, string>();
  for (let i = 0; i + 1 < parts.length; i += 2) map.set(parts[i + 1]!, parts[i]!);
  return map;
}

/**
 * True when HEAD adds only valid Steps 12-16 post-review transitions on top of
 * reviewedCommit (clean base merges, release metadata/stamps/changelog fragments,
 * verified ruled/excluded paths, or plain/audited non-binary docs) with an
 * unchanged product patch-id against origin/<base>. Refuses any unreviewed code,
 * test, prompt/template, binary, or unaudited claim-doc edit.
 */
export function postReviewNonProductOnly(opts: {
  repoRoot: string;
  base: string;
  reviewedCommit: string;
  reviewedTree?: string;
  head: string;
  pregateFile?: string;
  auditedDocPaths?: ReadonlySet<string>;
  ruledEditPaths?: ReadonlySet<string>;
  excludedPaths?: ReadonlySet<string>;
  contextReviewedPaths?: ReadonlySet<string>;
}): boolean {
  const { repoRoot, base, reviewedTree, head } = opts;
  let R = opts.reviewedCommit;
  if (!HEX_TREE.test(R) || !HEX_TREE.test(head) || R.toLowerCase() === head.toLowerCase()) return false;
  if (spawnSync('git', ['merge-base', '--is-ancestor', R, head], { cwd: repoRoot, timeout: 15_000 }).status !== 0) return false;
  if (reviewedTree) {
    const original = spawnSync('git', ['rev-parse', `${R}^{tree}`], { cwd: repoRoot, encoding: 'utf8', timeout: 15_000 });
    if (original.stdout?.trim() !== reviewedTree) {
      const commits = spawnSync('git', ['log', '--first-parent', '--ancestry-path', '--format=%H %T', `${R}..${head}`], { cwd: repoRoot, encoding: 'utf8', timeout: 15_000 });
      const match = commits.status === 0 && commits.stdout.split('\n').find(line => line.endsWith(` ${reviewedTree}`));
      if (!match) return false;
      R = match.split(' ')[0]!;
      if (R === head) return true;
    }
  }
  const baseRef = resolveBaseCommitRef(repoRoot, base);
  if (!baseRef) return false;
  const mb = (c: string) => {
    const r = spawnSync('git', ['merge-base', baseRef, c], { cwd: repoRoot, encoding: 'utf8', timeout: 15_000 });
    return r.status === 0 ? (r.stdout ?? '').trim().toLowerCase() : '';
  };
  const mbR = mb(R);
  const mbH = mb(head);
  if (!mbR || !mbH) return false;

  const rules = productRules(repoRoot, base, verifiedOutputs(repoRoot, base, opts.pregateFile));
  const spec = productSpec(repoRoot, rules, R, head);
  if (!spec) return false;
  const classByPath = new Map(spec.changed.map(c => [c.path, c.class] as const));

  let candidatePaths: string[];
  if (mbR === mbH) {
    candidatePaths = spec.changed.map(c => c.path);
  } else {
    const was = rawDiffEntries(repoRoot, mbR, R);
    const now = rawDiffEntries(repoRoot, mbH, head);
    if (!was || !now) return false;
    candidatePaths = [...new Set([...was.keys(), ...now.keys()])].filter(p => was.get(p) !== now.get(p));
  }

  let docCollected: ReturnType<typeof collectCommit> | null = null;
  const getDocCollected = () => (docCollected ??= collectCommit(repoRoot, R, head));
  const allowedNonBase: string[] = [];

  for (const p of candidatePaths) {
    if (mbR !== mbH) {
      const pidR = patchId(repoRoot, mbR, R, [`:${'(literal)'}${p}`]);
      const pidH = patchId(repoRoot, mbH, head, [`:${'(literal)'}${p}`]);
      if (typeof pidR === 'string' && typeof pidH === 'string' && pidR === pidH) continue;
    }
    const cls = classByPath.get(p);
    if (cls === 'metadata' || cls === 'generated' || isVersionOnlyManifestDiff(p, gitBlob(repoRoot, R, p), gitBlob(repoRoot, head, p))) { allowedNonBase.push(p); continue; }
    if (opts.ruledEditPaths?.has(p) || opts.excludedPaths?.has(p) || (mbR !== mbH && opts.contextReviewedPaths?.has(p))) { allowedNonBase.push(p); continue; }
    if (cls === 'test') return false;
    if (classifyPath(p, repoRoot) !== 'docs') return false;
    const collected = getDocCollected();
    if (collected.errors.length || collected.perPath.some(x => x.binary && x.path === p)) return false;
    if (opts.auditedDocPaths?.has(p) || isPlainPostReviewDoc(repoRoot, collected, p)) {
      allowedNonBase.push(p);
      continue;
    }
    return false;
  }

  const remainingSpec = ['.', ...allowedNonBase.map(p => `:${'(exclude,literal)'}${p}`)];
  const beforeId = patchId(repoRoot, mbR, R, remainingSpec);
  const afterId = patchId(repoRoot, mbH, head, remainingSpec);
  return typeof beforeId === 'string' && typeof afterId === 'string' && beforeId === afterId;
}

const gitBlob = (cwd: string, rev: string, rel: string): string | null => { const r = spawnSync('git', ['show', `${rev}:${rel}`], { cwd, encoding: 'utf8', timeout: 15_000, maxBuffer: 32 * 1024 * 1024 }); return r.status === 0 ? r.stdout : null; };

/** Light-depth NEXT: done path (lib/review-depth.ts): Pass 1 fixed only below-floor findings and R..HEAD has 0 runtime lines. */
function lightZeroRuntimeFixAllowed(opts: {
  repoRoot: string; base: string; head: string; headTree?: string; pregateFile?: string;
  row: Record<string, any>; receiptDepth?: Partial<ReviewDepthLike>;
  isAncestor: (anc: string, desc: string) => boolean; excludedPaths?: ReadonlySet<string>;
}): boolean {
  const rd = opts.receiptDepth;
  if (!rd || rd.depth !== 'light' || rd.class === 'gate' || (rd.risk?.length ?? 0) > 0) return false;
  const r = opts.row;
  const st = r.review_binding?.state;
  if (r.completed !== true || (st !== 'verified' && st !== 'incomplete' && st !== 'changed')) return false;
  if (st !== 'changed' && r.dirty === true) return false;
  if (Number(r.critical ?? 0) > 0) return false;
  const findings = Array.isArray(r.findings) ? r.findings : [];
  if (st === 'verified' && !findings.some((f: any) => f?.action === 'fixed' || f?.action === 'auto-fixed')) return false;
  if (findings.some((f: any) => unresolvedFinding(f) || isCriticalFinding(f) || f?.blocking === true)) return false;
  const commit = r.commit_full;
  if (!HEX_TREE.test(commit ?? '') || (commit !== opts.head && !opts.isAncestor(commit, opts.head))) return false;
  const R = r.review_binding.start_wtree, H = opts.headTree;
  if (typeof R !== 'string' || !HEX_TREE.test(R) || !H || !HEX_TREE.test(H) || R === H) return false;
  if (st !== 'changed' && !rowBoundToCommittedTree(r, R)) return false;
  if (spawnSync('git', ['cat-file', '-t', R], { cwd: opts.repoRoot, encoding: 'utf8', timeout: 15_000 }).stdout?.trim() !== 'tree') return false;
  const errors: Parameters<typeof readDiff>[2] = [];
  const c = readDiff(opts.repoRoot, [R, H], errors);
  if (errors.length || !c.perPath.length || c.perPath.some(p => p.binary)) return false;
  const spec = productSpec(opts.repoRoot, productRules(opts.repoRoot, opts.base, verifiedOutputs(opts.repoRoot, opts.base, opts.pregateFile)), R, H);
  const metaPaths = new Set((spec?.changed ?? []).filter(x => x.class === 'metadata' || x.class === 'generated').map(x => x.path));
  const okPath = (p: string) => opts.excludedPaths?.has(p) || metaPaths.has(p) || isVersionOnlyManifestDiff(p, gitBlob(opts.repoRoot, R, p), gitBlob(opts.repoRoot, H, p)) || classifyPath(p, opts.repoRoot) === 'tests' || classifyPath(p, opts.repoRoot) === 'docs';
  const paths = c.perPath.map(p => p.path);
  if (!paths.every(okPath)) return false;
  if (matchRisk({ codePaths: paths, added: c.added, removed: c.removed, scopeAuth: true }).size > 0) return false;
  return !scanNumbers(c.added).publishes;
}

/** Find the newest CURRENT non-scoped full review row covering HEAD and the full mergeBase..HEAD range. */
export function findCurrentFullReviewRow(
  rows: readonly Record<string, any>[],
  mergeBase: string | null,
  isAncestor: (anc: string, desc: string) => boolean,
  opts: {
    headCommit?: string; headTree?: string; clearedFingerprints?: ReadonlySet<string>;
    treeOf?: (commit: string) => string | null; mergeBaseOf?: (commit: string) => string | null;
    postReviewAllowed?: (row: Record<string, any>) => boolean; lightDoneAllowed?: (row: Record<string, any>) => boolean;
    sinceMs?: number;
  } = {},
): { row: Record<string, any> | null; reason?: string } {
  const reviewRows = rows.filter(r => r && r.via === 'ship' && r.skill === 'review');
  if (!reviewRows.length) return { row: null, reason: 'no via:ship review rows exist for this branch in gstack-review-read' };
  const inRun = (r: Record<string, any>) => !Number.isFinite(opts.sinceMs) || rowTime(r) >= opts.sinceMs!;
  const scopedRows = reviewRows.filter(inRun);
  const headTree = opts.headTree && HEX_TREE.test(opts.headTree) ? opts.headTree.toLowerCase() : undefined;
  const headCommit = opts.headCommit && HEX_TREE.test(opts.headCommit) ? opts.headCommit.toLowerCase() : undefined;
  const cleared = opts.clearedFingerprints ?? new Set<string>();
  const coversHead = (r: Record<string, any>): boolean => {
    if (r.review_freshness?.status === 'CURRENT' && rowBoundToCommittedTree(r, headTree)) return true;
    if (rowCoversHeadViaClearedRulings(r, headTree, cleared)) return true;
    if (opts.postReviewAllowed && ['STALE', 'CURRENT'].includes(r.review_freshness?.status) && rowWasCleanAtOwnCommit(r, cleared) && opts.postReviewAllowed(r)) return true;
    if (opts.lightDoneAllowed?.(r)) return true;
    return false;
  };
  const newestRow = scopedRows.at(-1);
  const newestFailedAtHead = newestRow && newestRow.completed === false && ((!headTree || (typeof newestRow.tree === 'string' && newestRow.tree.toLowerCase() === headTree)) && (!headCommit || !newestRow.commit_full || String(newestRow.commit_full).toLowerCase() === headCommit));
  const current = newestFailedAtHead ? [] : scopedRows.filter(r => r.scope !== 'scoped' && r.scope !== 'fix-range' && coversHead(r));
  if (!current.length) {
    if (headTree) {
      const fixCheckAtHead = rows.filter(r =>
        r && r.via === 'ship' && r.skill === 'review-fix-check' && inRun(r)
        && typeof r.tree === 'string' && r.tree.toLowerCase() === headTree
        && ((r.completed === true && r.converged === true && r.review_freshness?.status === 'CURRENT' && rowBoundToCommittedTree(r, headTree))
          || rowCoversHeadViaClearedRulings(r, headTree, cleared)));
      for (let i = fixCheckAtHead.length - 1; i >= 0; i--) {
        const fc = fixCheckAtHead[i]!;
        const fcCommit = typeof fc.commit_full === 'string' && HEX_TREE.test(fc.commit_full) ? fc.commit_full.toLowerCase() : headCommit;
        if (!fcCommit) continue;
        const fcBase = typeof fc.range_base === 'string' && HEX_TREE.test(fc.range_base)
          ? fc.range_base
          : typeof fc.fix_base === 'string' && HEX_TREE.test(fc.fix_base)
            ? fc.fix_base
            : null;
        const covered = fcBase
          ? hasCoveringWholePrPass(reviewRows, fcBase, mergeBase, isAncestor, opts.treeOf, opts.mergeBaseOf)
            && (fcBase.toLowerCase() === fcCommit || isAncestor(fcBase, fcCommit))
          : reviewRows.some(w => {
              if (!isVerifiedWholePrRow(w, mergeBase, opts.mergeBaseOf)) return false;
              const wc = typeof w.commit_full === 'string' ? w.commit_full.toLowerCase() : '';
              return HEX_TREE.test(wc) && (wc === fcCommit || isAncestor(wc, fcCommit));
            });
        if (covered) return { row: fc };
      }
    }
    const latest = scopedRows.at(-1) ?? reviewRows.at(-1)!;
    if (!scopedRows.length) return { row: null, reason: 'no via:ship review row from this invocation covers HEAD' };
    const status = latest.review_freshness?.status ?? 'UNKNOWN';
    const why = latest.review_freshness?.reason ?? 'not CURRENT';
    return { row: null, reason: `no CURRENT full review covers HEAD (newest review row is ${status}: ${why})` };
  }
  for (let i = current.length - 1; i >= 0; i--) {
    const row = current[i]!;
    const rowMb = typeof row.commit_full === 'string' && HEX_TREE.test(row.commit_full)
      ? opts.mergeBaseOf?.(row.commit_full) ?? mergeBase
      : mergeBase;
    if (row.range_base == null
      || (mergeBase && typeof row.range_base === 'string' && row.range_base.toLowerCase() === mergeBase.toLowerCase())
      || (rowMb && typeof row.range_base === 'string' && row.range_base.toLowerCase() === rowMb.toLowerCase())) {
      return { row };
    }
    if (typeof row.range_base === 'string' && HEX_TREE.test(row.range_base)
      && hasCoveringWholePrPass(reviewRows, row.range_base, rowMb, isAncestor, opts.treeOf, opts.mergeBaseOf)) {
      return { row };
    }
  }
  return { row: null, reason: 'CURRENT review row only covered a narrowed range_base with no earlier verified whole-PR pass from the merge base' };
}

/** Resolve local git dir for repoRoot without spawning git (mirrors bin/gstack-slug). */
function resolveLocalGitDir(repoRoot: string): string {
  try {
    const dotGit = path.join(repoRoot, '.git');
    const st = fs.statSync(dotGit);
    if (st.isDirectory()) return dotGit;
    if (st.isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
      if (m) return path.resolve(repoRoot, m[1]!.trim());
    }
  } catch { /* unreadable */ }
  return '';
}

/**
 * Exact branch resolution matching bin/gstack-slug:701-726:
 * - skips file fast path when GIT_DIR or GIT_WORK_TREE is set;
 * - treats reftable sentinel "ref: refs/heads/.invalid" as unresolved;
 * - uses loose refs/heads/<name> fast path only when no tag/remote/other ref collides
 *   (including in packed-refs), else falls back to `git rev-parse --abbrev-ref HEAD`
 *   so collisions resolve to heads/<name> -> heads-<name> identically to bin/gstack-slug.
 */
export function resolveBranchLikeSlug(repoRoot: string): string {
  if (!process.env.GIT_DIR && !process.env.GIT_WORK_TREE) {
    try {
      const localDir = resolveLocalGitDir(repoRoot);
      const commonDir = localDir ? gitCommonDir(repoRoot) : '';
      const headFile = localDir ? path.join(localDir, 'HEAD') : '';
      if (headFile && fs.existsSync(headFile)) {
        const raw = fs.readFileSync(headFile, 'utf8').split(/\r?\n/)[0]?.trim() ?? '';
        if (raw === 'ref: refs/heads/.invalid') {
          // reftable sentinel: fall through to git rev-parse --abbrev-ref HEAD
        } else if (raw.startsWith('ref: refs/heads/')) {
          const bname = raw.slice('ref: refs/heads/'.length);
          const looseHead = commonDir ? path.join(commonDir, 'refs', 'heads', bname) : '';
          const hasLooseHead = looseHead && fs.existsSync(looseHead) && fs.statSync(looseHead).isFile();
          if (hasLooseHead
            && !fs.existsSync(path.join(commonDir, 'refs', 'tags', bname))
            && !fs.existsSync(path.join(commonDir, 'refs', 'remotes', bname))
            && !fs.existsSync(path.join(commonDir, 'refs', bname))) {
            const packedPath = path.join(commonDir, 'packed-refs');
            let packedCollision = false;
            if (fs.existsSync(packedPath)) {
              const packed = fs.readFileSync(packedPath, 'utf8');
              packedCollision = packed.includes(` refs/tags/${bname}`)
                || packed.includes(` refs/remotes/${bname}`)
                || packed.includes(` refs/${bname}`);
            }
            if (!packedCollision) return bname;
          }
        } else if (/^[0-9a-f]{40}$/i.test(raw) || /^[0-9a-f]{64}$/i.test(raw)) {
          return 'HEAD';
        }
      }
    } catch { /* fallback to git */ }
  }
  const abbrev = spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoRoot, encoding: 'utf8', timeout: 15_000 });
  return abbrev.status === 0 && (abbrev.stdout ?? '').trim() ? (abbrev.stdout ?? '').trim() : '';
}

/**
 * In-process equivalent of bin/gstack-review-read for fast review-log loading
 * inside gstack-ship-receipt without spawning nested bash + bun runtimes.
 */
export function readLiveReviewRows(repoRoot: string, base?: string, knownTree?: string): Record<string, any>[] | null {
  try {
    const rawBranch = resolveBranchLikeSlug(repoRoot);
    const branch = sanitizeSlug(rawBranch.replace(/\//g, '-')) || 'unknown';
    const stateRoot = resolveStateRoot();
    const slug = slugFromEnvironment(stateRoot, repoRoot, { scope: 'repository' });
    const logFile = path.join(stateRoot, 'projects', slug, `${branch}-reviews.jsonl`);
    if (!fs.existsSync(logFile)) return [];
    const recs = fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map(line => {
      try { const v = JSON.parse(line); return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, any> : null; }
      catch { return null; }
    });
    withCollectedFindings(recs.filter((r): r is Record<string, any> => r !== null));
    const hasKnownTree = Boolean(knownTree && HEX_TREE.test(knownTree));
    const tree = hasKnownTree
      ? knownTree!
      : (spawnSync('git', ['rev-parse', 'HEAD^{tree}'], { cwd: repoRoot, encoding: 'utf8', timeout: 15_000 }).stdout ?? '').trim();
    let now = tree || 'unknown';
    if (!hasKnownTree) {
      const dirty = (spawnSync('git', ['status', '--porcelain'], { cwd: repoRoot, encoding: 'utf8', timeout: 15_000 }).stdout ?? '').trim();
      if (dirty) {
        const wtreeBin = path.resolve(import.meta.dir, '..', 'bin', 'gstack-wtree');
        const wr = runScriptSync(wtreeBin, ['--review'], { cwd: repoRoot, encoding: 'utf8', timeout: 15_000 });
        now = (wr.status === 0 ? (wr.stdout ?? '').trim() : '') || 'unknown';
      }
    }
    const hasAnyFindings = recs.some(r => r && Array.isArray(r.findings) && r.findings.length > 0);
    let dispositions: ReturnType<typeof readGateDispositions> = [];
    let rulings: ReturnType<typeof readRuledNotes> = [];
    if (hasAnyFindings) {
      try { dispositions = readGateDispositions(repoRoot); } catch { /* none */ }
      try { rulings = readRuledNotes(repoRoot); } catch { /* none */ }
    }
    let resolvedBase: string | undefined;
    const getBase = () => (resolvedBase ??= (base?.trim() || (rawBranch && rawBranch !== 'HEAD' && rawBranch !== 'unknown'
      ? (spawnSync('git', ['config', '--get', `branch.${rawBranch}.gh-merge-base`], { cwd: repoRoot, encoding: 'utf8', timeout: 5_000 }).stdout ?? '').trim()
      : '') || resolveBaseBranch(repoRoot)));
    let baseMerged: ((rec: any, wtree: string) => any) | undefined;
    if (now && now !== 'unknown' && recs.some(r => r && [r.wtree, r.review_binding?.end_wtree].some(w => typeof w === 'string' && w !== now))) {
      const targetBase = getBase();
      const merges = new Map<string, any>();
      baseMerged = (rec, wtree) => {
        const key = `${rec.commit_full} ${wtree}`;
        if (!merges.has(key)) merges.set(key, baseMergeOnly(repoRoot, targetBase, rec.commit_full, wtree, now));
        return merges.get(key);
      };
    }
    let outsideChecker: ((rec: any) => any) | undefined;
    if (recs.some(r => r && Array.isArray(r.findings) && r.findings.some((f: any) => f && f.action === 'deferred' && f.locus === 'outside' && !f.gate && !f.gate_id))) {
      const targetBase = getBase();
      const checkers = new Map<string, any>();
      outsideChecker = rec => {
        const commit = typeof rec.commit_full === 'string' ? rec.commit_full : '';
        if (!checkers.has(commit)) checkers.set(commit, prOutsideDiffChecker(repoRoot, targetBase, commit || undefined));
        return checkers.get(commit);
      };
    }
    const out: Record<string, any>[] = [];
    for (const rec of recs) {
      if (!rec) continue;
      delete rec.review_freshness;
      delete rec._clean_at_own_commit;
      delete rec.gate_dispositions;
      delete rec.ruled_notes;
      for (const f of Array.isArray(rec.findings) ? rec.findings : []) if (f && typeof f === 'object') delete f.disposition;
      const closed = dispositionedOn(repoRoot, rec, dispositions);
      const ruled = ruledOn(repoRoot, rec, rulings);
      const ruledSet = new Set(ruled.map(n => n.finding));
      const gatedSet = new Set(closed.map(d => gateKey(d.finding, d.gate_id)));
      const hasEmptyPrDiff = outsideChecker?.(rec);
      const freshness = reviewFreshness(rec, now, ruledSet, gatedSet, baseMerged, hasEmptyPrDiff);
      const ownTree = rec.review_binding?.start_wtree;
      if (freshness?.status === 'STALE' && ownTree && reviewFreshness(rec, ownTree, ruledSet, gatedSet, undefined, hasEmptyPrDiff)?.status === 'CURRENT') rec._clean_at_own_commit = true;
      const gap = freshness?.status === 'UNVERIFIED' ? rulingGap(rec, ruledSet, gatedSet, hasEmptyPrDiff) : undefined;
      if (freshness) rec.review_freshness = gap ? { ...freshness, reason: `${freshness.reason}: ${gap}` } : freshness;
      if (ruled.length) rec.ruled_notes = ruled.map(n => n.approval);
      showDispositioned(rec, closed);
      out.push(rec);
    }
    return out;
  } catch {
    return null;
  }
}

/**
 * Cross-check live gstack-review-read rows at write time so stale reviews,
 * scoped-only checks, unreviewed product commits, and hand-composed inline
 * --review-loop JSON can never pass gstack-ship-receipt write.
 */
export function checkLiveReviewCoverage(opts: {
  repoRoot: string;
  base: string;
  head: string;
  headTree: string | undefined;
  rows: readonly Record<string, any>[] | null;
  loopRaw: Record<string, unknown> | undefined;
  clearedFingerprints?: ReadonlySet<string>;
  mergeBase?: string | null;
  pregateFile?: string;
  auditedDocPaths?: ReadonlySet<string>;
  ruledEditPaths?: ReadonlySet<string>;
  excludedPaths?: ReadonlySet<string>;
  contextReviewedPaths?: ReadonlySet<string>;
  receiptDepth?: Partial<ReviewDepthLike>;
}): LiveCoverageVerdict {
  if (!opts.rows) return { ok: false, code: 'RECEIPT_REVIEW_LOOP_INCOMPLETE', message: 'gstack-review-read failed while verifying CURRENT review coverage for HEAD' };
  let baseRef: string | null | undefined;
  const mbCache = new Map<string, string | null>();
  const mergeBaseOf = (commit: string): string | null => {
    const k = commit.toLowerCase();
    if (!mbCache.has(k)) {
      if (baseRef === undefined) baseRef = resolveBaseCommitRef(opts.repoRoot, opts.base);
      if (!baseRef) mbCache.set(k, null);
      else {
        const r = spawnSync('git', ['merge-base', baseRef, k], { cwd: opts.repoRoot, encoding: 'utf8', timeout: 15_000 });
        mbCache.set(k, r.status === 0 ? (r.stdout ?? '').trim().toLowerCase() : null);
      }
    }
    return mbCache.get(k)!;
  };
  const needsMergeBase = opts.rows.some(r => r && r.via === 'ship' && r.skill === 'review' && r.range_base != null);
  const mergeBase: string | null = opts.mergeBase ?? (needsMergeBase ? mergeBaseOf(opts.head) : null);
  const isAncestor = (anc: string, desc: string) =>
    spawnSync('git', ['merge-base', '--is-ancestor', anc, desc], { cwd: opts.repoRoot, timeout: 15_000 }).status === 0;
  const treeCache = new Map<string, string | null>();
  const treeOf = (commit: string): string | null => {
    const k = commit.toLowerCase();
    if (!treeCache.has(k)) {
      const r = spawnSync('git', ['rev-parse', '--verify', '--quiet', `${k}^{tree}`], { cwd: opts.repoRoot, encoding: 'utf8', timeout: 15_000 });
      treeCache.set(k, r.status === 0 && (r.stdout ?? '').trim() ? (r.stdout ?? '').trim().toLowerCase() : null);
    }
    return treeCache.get(k)!;
  };
  const postReviewAllowed = (row: Record<string, any>) => postReviewNonProductOnly({
    repoRoot: opts.repoRoot, base: opts.base, reviewedCommit: row.commit_full, reviewedTree: row.review_binding?.start_wtree, head: opts.head,
    pregateFile: opts.pregateFile, auditedDocPaths: opts.auditedDocPaths, ruledEditPaths: opts.ruledEditPaths,
    excludedPaths: opts.excludedPaths, contextReviewedPaths: opts.contextReviewedPaths,
  });
  const lightDoneAllowed = (row: Record<string, any>) => lightZeroRuntimeFixAllowed({
    repoRoot: opts.repoRoot, base: opts.base, head: opts.head, headTree: opts.headTree, pregateFile: opts.pregateFile,
    row, receiptDepth: opts.receiptDepth, isAncestor, excludedPaths: opts.excludedPaths,
  });

  const sinceMs = typeof opts.loopRaw?.since === 'string' ? Date.parse(opts.loopRaw.since) : NaN;
  const found = findCurrentFullReviewRow(opts.rows, mergeBase, isAncestor, {
    headCommit: opts.head, headTree: opts.headTree, clearedFingerprints: opts.clearedFingerprints,
    treeOf, mergeBaseOf, postReviewAllowed, lightDoneAllowed,
    ...(Number.isFinite(sinceMs) ? { sinceMs } : {}),
  });
  if (!found.row) return { ok: false, code: 'RECEIPT_REVIEW_LOOP_INCOMPLETE', message: found.reason ?? 'no CURRENT full review covers HEAD' };
  const rowTree = found.row.review_binding?.start_wtree;
  const headTree = opts.headTree && HEX_TREE.test(opts.headTree) ? opts.headTree.toLowerCase() : undefined;
  const declaredTree = typeof opts.loopRaw?.reviewed_tree === 'string' && HEX_TREE.test(opts.loopRaw.reviewed_tree)
    ? opts.loopRaw.reviewed_tree.toLowerCase()
    : undefined;
  if (declaredTree && headTree && declaredTree !== headTree && (!rowTree || declaredTree !== rowTree)) {
    return {
      ok: false,
      code: 'RECEIPT_REVIEW_LOOP_INCOMPLETE',
      message: `--review-loop reviewed_tree (${declaredTree.slice(0, 12)}) does not match HEAD tree (${headTree.slice(0, 12)})`,
    };
  }
  return {
    ok: true,
    reviewedTree: headTree ?? rowTree ?? '',
    ...(typeof found.row.commit_full === 'string' ? { reviewedCommit: found.row.commit_full } : {}),
  };
}
