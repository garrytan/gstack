/**
 * review-scope — the finding scope of /ship's pre-landing review loop
 * (ship/sections/review-army.md, Step 9.4; docs/ship-policy.md#review-scope).
 *
 * Five Captains hit the same loop: every pass re-read the whole diff, found
 * new neighbours in pre-existing code, fixed them, and the fixes drew another
 * pass until the cycle cap. Under `review_scope: frozen` (the default) the
 * scope is fixed after pass 1: findings in the diff are fixed, findings in
 * code the PR did not change are deferred and stay on the PR, never filed as
 * issues, and later passes read only the range since the previous pass and fix
 * only blocking findings.
 * Everything below the blocking floor is a named note in the PR body and never
 * triggers a pass. `review_scope: all` keeps the old behaviour.
 *
 * Pure functions here; bin/gstack-review-scope runs git.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { SPECIALISTS } from './review-depth';
import { deriveReviewStatus, readJsonl } from './headless-artifacts';
import { inspectPassLedger, isLedgerEventRow, isRawMergedRow } from './review-evidence';
import { ledgerBlockers, quarantinedIds, rank, readLedger, roleOf, type LedgerBlocker } from './review-ledger';
import { holdsVoicesFindings, isWellFormedBareLedgerId, parsePassQualifiedLedgerId, positivePassNumber } from './review-ledger-id';
import { isSecurityFinding, opaqueFindingId, REDACTED_REASON } from './security-findings';
import { parseSpecialistOutput } from './state-matrix';
import {
  breaksTest,
  fingerprintPath,
  HUNK_CONTEXT_LINES,
  intersectHunks,
  isTestGapCategory,
  locusOf,
  normalizePath,
  parseHunks,
  TEST_GAP_CATEGORIES,
  type HunkMap,
  type Locus,
} from './review-hunks';

export {
  fingerprintPath,
  HUNK_CONTEXT_LINES,
  intersectHunks,
  locusOf,
  normalizePath,
  parseHunks,
  TEST_GAP_CATEGORIES,
  type HunkMap,
  type Locus,
};
export type Kind = 'defect' | 'test-gap' | 'advisory';
export type ReviewScopePolicy = 'frozen' | 'diff-plus-blocking' | 'all';
export const REVIEW_SCOPE_POLICIES: readonly ReviewScopePolicy[] = ['frozen', 'diff-plus-blocking', 'all'];
export type ScopeAction = 'fix' | 'defer' | 'note';

export interface ScopeFinding {
  fingerprint?: string; path?: string; line?: number; severity?: string; category?: string; summary?: string;
  problem?: string; fix?: string; specialist?: string; advisory?: boolean; test_stub?: string;
  /** The severity and Blocks the reviewer's own text stated, from its merged.jsonl line (GST-766); `Blocks: no` keeps a CRITICAL below the floor (GST-1031). */
  stated?: { severity?: string; blocks?: string };
  /** The changed line that causes a defect reported elsewhere (a broken caller, a consumer of a removed export); the locus follows it. */
  cause?: { path?: string; line?: number };
  [key: string]: unknown;
}
export interface ScopedFinding extends ScopeFinding { locus: Locus; kind: Kind; blocking: boolean; scope: ScopeAction; raised_by?: string }

/** Who can raise a finding: the core checklist, QA probes, a specialist by name and the review-depth roles; anything else is `unknown`. */
const RAISERS: readonly string[] = ['core', 'qa', 'red-team', 'adversarial-native', 'outside-voice', 'fix-check', 'targeted', ...SPECIALISTS];
const RAISER_ALIASES: Record<string, string> = { adversarial: 'adversarial-native', 'edge-case-audit': 'adversarial-native', 'cross-cutting': 'red-team' };
/** Reviewers that read after pass 1 finished (Step 11's voices and the targeted reader, a fix-check): only a blocking finding of theirs is ever `fix`. */
const AFTER_PASS_RAISERS: readonly string[] = ['adversarial-native', 'outside-voice', 'fix-check', 'targeted'];

/** The reviewer that raised a finding, for attributing passes later (GSTA-152 D6): its `raised_by` when known, else its `specialist` tag, else `unknown`. */
export function raisedBy(finding: ScopeFinding): string {
  for (const v of [finding.raised_by, finding.specialist]) {
    if (typeof v !== 'string') continue;
    const k = v.trim().toLowerCase().replace(/[\s_]+/g, '-');
    const name = RAISER_ALIASES[k] ?? k;
    if (RAISERS.includes(name)) return name;
  }
  return 'unknown';
}

/** The blocking floor in Garry's words (docs/review-policy.md, CREW rule 23); every reviewer prompt carries it verbatim. */
export const BLOCKING_FLOOR = 'would fail a test, break production, or lose data or secrets';

/** What mapStateMatrixOutput stamps on an untested state-matrix cell: a test gap, below the floor (docs/review-policy.md). */
export const UNTESTED_CELL = 'untested-cell';

const cellKey = (f: Record<string, any>): string | null => (f.cell && typeof f.cell === 'object' ? `${String(f.cell.kind ?? '').trim().toLowerCase()}\u0000${String(f.cell.action ?? '').trim().toLowerCase()}` : null);

/**
 * A reviewer output (JSON lines) with each untested state-matrix cell mapped below the floor, per matrix cell and before
 * Step 9.3's fingerprint merge: a `state-matrix` finding the checklist's schema writes as "untested cell: …", whose `cell` is a
 * cell with `"test": null` in a matrix record of the same output, and the only finding on that cell, becomes INFORMATIONAL with `state_matrix: "untested-cell"` and its
 * `raw_severity`. A second finding on the cell (a wrong row, collapsed kinds) keeps both as they are, so a merge can never
 * fold a defect into a demoted record; a cell no matrix lists as untested changes nothing. Every other line, matrix records
 * included, is returned byte for byte; `gstack-state-matrix check` reads the raw output, never this one.
 */
export function mapStateMatrixOutput(text: string): { text: string; mapped: number } {
  const { matrices, findings } = parseSpecialistOutput(text);
  const untested = new Set(matrices.flatMap(m => m.cells.filter(c => c.test === null).map(c => cellKey({ cell: c })!)));
  const perCell = new Map<string, number>();
  for (const f of findings) { const k = cellKey(f); if (k) perCell.set(k, (perCell.get(k) ?? 0) + 1); }
  let mapped = 0;
  const lines = text.split('\n').map(line => {
    let f: Record<string, any>;
    try { f = JSON.parse(line.trim()); } catch { return line; }
    const k = f && typeof f === 'object' && !f.matrix && f.category === 'state-matrix' && /^untested cell\b/i.test(String(f.summary ?? '')) ? cellKey(f) : null;
    if (!k || !untested.has(k) || perCell.get(k) !== 1 || f.state_matrix === UNTESTED_CELL) return line;
    mapped += 1;
    return JSON.stringify({ ...f, severity: 'INFORMATIONAL', raw_severity: f.severity ?? null, state_matrix: UNTESTED_CELL });
  });
  return { text: lines.join('\n'), mapped };
}

/** A finding's kind: optional advice, a test finding (a gap, a weak or flaky test, an untested state-matrix cell still below CRITICAL), or a product defect, a test in a file the diff leaves alone that the diff breaks included (given the diff's hunks; its own path decides, whatever its cause names). */
export function kindOf(finding: ScopeFinding, diffHunks?: HunkMap): Kind {
  if (finding.advisory === true) return 'advisory';
  if (diffHunks && breaksTest(finding, diffHunks)) return 'defect';
  if (isTestGapCategory(finding.category)) return 'test-gap';
  if (finding.state_matrix === UNTESTED_CELL && String(finding.severity ?? '').toUpperCase() !== 'CRITICAL') return 'test-gap';
  return 'defect';
}

/**
 * The blocking floor: a CRITICAL defect (a test that would fail, a production
 * break, a security or data-loss defect) its reviewer did not mark `Blocks: no`
 * (GST-1031). Advisories, test gaps, wording and INFORMATIONAL items are below
 * it and never trigger another pass.
 */
export const statesNoBlock = (f: Record<string, any>) => String(f.stated?.blocks ?? '').toLowerCase() === 'no';
export function isBlocking(finding: ScopeFinding, kind = kindOf(finding)): boolean {
  return kind === 'defect' && String(finding.severity ?? '').toUpperCase() === 'CRITICAL' && !statesNoBlock(finding);
}

export interface ScopeInput { policy: ReviewScopePolicy; pass: number; diffHunks: HunkMap; rangeHunks: HunkMap | null; context?: number }

/**
 * The scope decision per finding. `all`: fix everything (today's loop).
 * An untested state-matrix cell mapped below the floor is a note from pass 1 on
 * (docs/review-policy.md, the test-gap ruling) under the other policies.
 * `frozen` pass 1: fix the diff, defer blocking findings in unchanged code,
 * note the rest. `frozen` pass 2+: fix blocking findings in the range since
 * the previous pass or in the diff; defer blocking findings outside; note
 * everything else. Step 11's voices and a fix-check read after pass 1 has
 * finished, so even at `--pass 1` their below-floor findings are notes and
 * never send the loop back for another pass (CREW rules 23 and 30a). An unchanged test the diff breaks is fixed, never
 * deferred: it passed on the base, so it is this PR's defect (HARN-92).
 */
export function scopeFindings(findings: readonly ScopeFinding[], input: ScopeInput): ScopedFinding[] {
  return findings.map(finding => {
    const locus = locusOf(finding, input.diffHunks, input.pass > 1 ? input.rangeHunks : null, input.context);
    const kind = kindOf(finding, input.diffHunks);
    const blocking = isBlocking(finding, kind);
    const raised = raisedBy(finding);
    // A blocking finding nobody could place cannot be filed against a path; the diff's author resolves it now.
    const placed = typeof finding.path === 'string' || fingerprintPath(finding.fingerprint) !== undefined;
    let scope: ScopeAction;
    if (input.policy === 'all') scope = 'fix';
    else if (kind === 'test-gap' && finding.state_matrix === UNTESTED_CELL) scope = 'note';
    else if (locus === 'outside') scope = !blocking ? 'note' : input.policy === 'diff-plus-blocking' || !placed || breaksTest(finding, input.diffHunks) ? 'fix' : 'defer';
    else if (input.pass <= 1 && !AFTER_PASS_RAISERS.includes(raised)) scope = 'fix';
    else scope = blocking ? 'fix' : 'note';
    return { ...finding, locus, kind, blocking, scope, raised_by: raised };
  });
}

export function scopeCounts(scoped: readonly ScopedFinding[]): { fix: number; defer: number; note: number; blocking: number } {
  return {
    fix: scoped.filter(f => f.scope === 'fix').length, defer: scoped.filter(f => f.scope === 'defer').length,
    note: scoped.filter(f => f.scope === 'note').length, blocking: scoped.filter(f => f.blocking).length,
  };
}

export function scopeLine(policy: ReviewScopePolicy, pass: number, scoped: readonly ScopedFinding[]): string {
  const c = scopeCounts(scoped);
  return `REVIEW_SCOPE: policy=${policy} pass=${pass} findings=${scoped.length} fix=${c.fix} defer=${c.defer} note=${c.note} blocking=${c.blocking}`;
}

// ---------------------------------------------------------------------------
// deferral: a blocking finding in code the PR did not change stays on the PR
// ---------------------------------------------------------------------------
const oneLine = (s: unknown) => String(s ?? '').replace(/[\x00-\x1f\x7f\u2028\u2029]+/g, ' ').trim();

export function findingIdentity(f: ScopeFinding): string {
  if (typeof f.fingerprint === 'string' && f.fingerprint) return f.fingerprint;
  return [f.path ?? '?', f.line ?? '', f.category ?? ''].join(':');
}
export function findingWhere(f: ScopeFinding): string {
  return f.path ? `${f.path}${typeof f.line === 'number' ? `:${f.line}` : ''}` : fingerprintPath(f.fingerprint) ?? '(no path)';
}
function findingText(f: ScopeFinding): string {
  return oneLine(f.summary ?? f.problem ?? f.category ?? 'review finding');
}

export interface DeferredRecord { fingerprint: string; path: string; severity: string; stated?: string; summary: string; security?: true }

/** The PR's record of a deferred finding: `severity` stays the collected label, `stated` carries what the reviewer wrote beside it. */
export function deferredRecord(f: ScopedFinding): DeferredRecord {
  const said = [typeof f.stated?.severity === 'string' ? `Severity: ${oneLine(f.stated.severity)}` : '', typeof f.stated?.blocks === 'string' ? `Blocks: ${oneLine(f.stated.blocks)}` : ''].filter(Boolean);
  return { fingerprint: findingIdentity(f), path: findingWhere(f), severity: String(f.severity ?? 'unrated'), ...(said.length ? { stated: said.join(', ') } : {}), summary: String(f.summary ?? f.problem ?? f.category ?? ''), ...(isSecurityFinding(f) ? { security: true as const } : {}) };
}

/**
 * The PR-body section for deferred findings, which stay on the PR: no issue is filed and no closing keyword is written. Only `frozen` defers.
 * A security-class finding lists only an opaque id and lib/security-findings.ts's REDACTED_REASON; its path and summary stay in the local
 * deferred and classified files (GST-3076).
 */
export function renderDeferredSection(deferred: readonly DeferredRecord[], noted: readonly ScopeFinding[] = []): string {
  const out: string[] = [];
  if (deferred.length) {
    out.push('## Deferred findings', '', 'Blocking findings in code this PR did not change (review scope: frozen). They stay on this PR and are not filed as issues.', '');
    for (const d of deferred) out.push(d.security || isSecurityFinding(d) ? `- Deferred: ${oneLine(d.severity)} \`${opaqueFindingId(d.fingerprint, d.summary)}\` ${REDACTED_REASON}`
      : `- Deferred: ${oneLine(d.severity)}${d.stated ? ` (the reviewer wrote ${oneLine(d.stated)})` : ''} \`${oneLine(d.path)}\` ${oneLine(d.summary)}`);
    out.push('');
  }
  if (noted.length) {
    out.push('## Review notes', '', 'Below the blocking floor (advisory, informational, test-gap or wording items); recorded here and not fixed in this PR.', '');
    for (const n of noted) out.push(`- ${oneLine(n.severity ?? 'INFORMATIONAL')}${n.advisory ? ' [ADVISORY]' : ''} ${isSecurityFinding(n) ? `\`${opaqueFindingId(findingIdentity(n), findingText(n))}\` ${REDACTED_REASON}` : `\`${findingWhere(n)}\` ${findingText(n)}`}`);
    out.push('');
  }
  return out.join('\n');
}

// ---------------------------------------------------------------------------
// loop summary: what the ship receipt carries for the factory scorecard
// ---------------------------------------------------------------------------
export interface ReviewLoopSummary {
  passes: number; blocking_found: number; deferred: number; noted: number; fixed: number; scope: ReviewScopePolicy | 'unknown';
  /** One-reviewer re-checks of a fix (docs/review-policy.md#transitions); never passes. */
  fix_checks?: number;
  /** Passes that were scoped repeats (`"scope":"scoped"` rows): rounds, not full rounds (GST-2673). */
  scoped?: number;
  /** Review rounds (R51): full and scoped passes. A fix-check reads only a round's fixes, so like any re-check of what changed it is no round; fix_checks counts it. */
  rounds?: number;
  /** Reviewer dispatches of this invocation by role (specialist, red-team, adversarial-native, outside-voice, fix-check, targeted). */
  dispatches?: Record<string, number>;
  /** Prompt plus diff bytes the dispatches read, / 4: a relative estimate, never a bill. */
  est_input_tokens?: number;
  /** Blocking findings no row gives a disposition (fixed, deferred, noted, skipped or a gate answer): found, outcome unrecorded. */
  unrecorded?: number;
  /** Blocking findings a row holds whose newest action is `open`, gate findings aside (GST-3075): the loop stopped with them unfixed, so write refuses the receipt (RECEIPT_BLOCKER_OPEN). Each is its ledger id or fingerprint, or both as `{ id, fingerprint }` so a ruling on either closes it. Only a later row's action clears it: an earlier `fixed`, a fix trailer or a fix-check ledger never does, since none of them shows the finding was fixed after it was raised again. */
  open?: Array<string | { id: string; fingerprint: string }>;
  /** Dispatch ledgers whose collected and judged findings were counted (gstack-review-dispatch). */
  ledgers_read?: number;
  /** What could not bind (GST-1168), each named with its reason: a row with no start token or readable time, a row finding's ledger_id no ledger holds, a Review-Finding trailer naming no finding. Never counted as zero silently. */
  unbound?: string[];
  /** Abandoned passes left out of every count, each named (GBEV-3). */
  voided?: string[];
}

/** Review-log rows of one /ship invocation (skill review, via ship, at or after `since`) → the loop summary. */
/**
 * When a review-log row's pass started: the logger's own `review_binding.started_at`
 * first, and the writer-typed `timestamp` only when the logger stamped nothing. The
 * writer fills `timestamp` by hand, so a date-only or guessed value could otherwise
 * sort a real pass before `--since` and leave the receipt without a loop to record.
 */
export function rowTime(row: Record<string, any>): number {
  for (const value of [row.review_binding?.started_at, row.timestamp]) {
    const ms = typeof value === 'string' ? Date.parse(value) : NaN;
    if (Number.isFinite(ms)) return ms;
  }
  return NaN;
}

/** A repeated logger command writes the same row twice (#3911: one fix-check counted as two): rows that record their head dedupe by kind, pass, head and finding ids. Legacy bare ledger_ids include finding identity (or row time and action when no identity exists) so distinct findings never collapse. */
export const reviewRowKey = (r: Record<string, any>) => JSON.stringify([r.skill, r.pass ?? null, r.commit_full ?? r.commit ?? '', (Array.isArray(r.findings) ? r.findings : []).map((f: any) => {
  if (!f || typeof f !== 'object') return '';
  if (typeof f.ledger_id === 'string' && f.ledger_id) {
    if (parsePassQualifiedLedgerId(f.ledger_id)) return f.ledger_id;
    const ident = concreteFindingIdentity(f) ?? rowLocus(f);
    return ident
      ? `${f.ledger_id}\0${ident}`
      : `${f.ledger_id}\0${r.review_binding?.started_at ?? r.timestamp ?? ''}\0${typeof f.action === 'string' ? f.action : ''}`;
  }
  return findingIdentity(f);
}).sort()]);

/**
 * A Step 11 late defer (a queued adversarial finding scoped `defer` after the
 * last Step 9 pass) is logged under this skill, not as a `review` row: its
 * deferred findings count here, it is not a pass, and the dashboards and
 * readiness gates that pick the newest `review` row never see it (a `review`
 * row without a start token would read as UNVERIFIED and displace the pass).
 */
export const LATE_DEFER_SKILL = 'review-late-defer';
/** A fix-check (one reviewer reading the touched hunks and the fix list) logs under its own skill, so it is never a pass. */
export const FIX_CHECK_SKILL = 'review-fix-check';
/** Step 11's row (one per voice attempt): its findings count like a pass's (GST-3075), but it is never a pass or a round. */
export const VOICES_SKILL = 'adversarial-review';
export const EDGE_CASE_AUDIT_SKILL = 'edge-case-audit';
export const VOICES_SKILLS: readonly string[] = [VOICES_SKILL, EDGE_CASE_AUDIT_SKILL];
const DISPATCH_SKILLS = ['review', LATE_DEFER_SKILL, FIX_CHECK_SKILL, ...VOICES_SKILLS];

/** Dispatch records of one row: its `dispatches` array, else the specialists and Red Team its stats say ran (older rows). */
function rowDispatches(row: Record<string, any>): Array<{ role: string; bytes: number | null }> {
  if (Array.isArray(row.dispatches)) {
    return row.dispatches.filter((d: any) => d && typeof d.role === 'string').map((d: any) => {
      const b = [d.prompt_bytes, d.diff_bytes].filter((x: unknown) => typeof x === 'number' && Number.isFinite(x) && x >= 0) as number[];
      return { role: String(d.role).slice(0, 40), bytes: b.length ? b.reduce((a, c) => a + c, 0) : null };
    });
  }
  if (row.skill !== 'review' || !row.specialists || typeof row.specialists !== 'object') return [];
  return Object.entries(row.specialists as Record<string, any>).filter(([, s]) => s && s.dispatched === true)
    .map(([name]) => ({ role: name === 'red-team' || name === 'cross-cutting' ? 'red-team' : 'specialist', bytes: null }));
}

/** Row actions that record what happened to a finding. */
const DISPOSITIONS = ['fixed', 'auto-fixed', 'deferred', 'noted', 'skipped', 'kept', 'restored', 'open'];
/** A row finding that blocks: classified blocking, or an unclassified CRITICAL defect its reviewer did not mark Blocks: no (logged before Step 9.4's classify). */
const rowBlocks = (f: Record<string, any>) => f.blocking === true || (f.blocking === undefined && f.advisory !== true && rank(f.severity) === 4 && !statesNoBlock(f));
/** The reviewer behind a row's raised_by or a ledger id: every specialist is one; the lead's additions and unknowns name none. */
function raiserOf(raiser: unknown): string | null {
  const role = typeof raiser === 'string' ? raiser.split(/[/#]/)[0]!.trim() : '';
  if (!role || role === 'unknown' || role === 'lead' || role === 'core') return null;
  if (role === 'cross-cutting') return 'red-team';
  return ['qa', 'red-team', 'adversarial-native', 'outside-voice', 'fix-check', 'targeted'].includes(role) ? role : 'specialist';
}
/** A row finding's path:line, from its path and line or its fingerprint (`path:line:category`). */
function rowLocus(f: Record<string, any>): string | null {
  if (typeof f.path === 'string' && Number.isInteger(f.line)) return `${f.path.replace(/^\.\//, '')}:${f.line}`;
  const m = /^(.+?):(\d+):/.exec(typeof f.fingerprint === 'string' ? f.fingerprint : '');
  return m ? `${m[1]!.replace(/^\.\//, '')}:${m[2]}` : null;
}

/**
 * When a dispatch ledger started (its first event) and whether it holds a fix-check reader's review: a fix-check run through
 * gstack-review-dispatch (the pass program's `fix-check` step) leaves this ledger even when no review-fix-check row was logged.
 */
export interface LedgerPass {
  started: number; fixCheck: boolean; ids?: string[]; /** The ledger's pass directory (p1, p2, fc): a pN with no review row of pass N is named unbound. */ name?: string;
  /** Every reader it collected was the targeted reader: the targeted-only read after the loop or a ruled edit (gstack-review-plan NEXT: targeted), which is not a review round, so no review row of its pass number backs it (GSTA-876 on #4853). */
  targetedOnly?: true;
  /** Whether judge ran on it at all (a rejected judgment counts): a pN pass never judged that no row names, replaced by a later judged or named pass that is not targetedOnly, was abandoned (voided) and counts nothing (GBEV-3); a fix-check ledger and the last pass are never voided. */ judged?: boolean;
}
export function ledgerPass(ledger: string, key = (id: string) => id): LedgerPass {
  const events = readLedger(ledger);
  const started = Date.parse(String(events[0]?.at ?? ''));
  const fixCheck = events.some(e => e.event === 'output' && e.reader === 'fix-check' && e.tree_ok !== false && ((Array.isArray(e.ids) && e.ids.length > 0) || e.review === true));
  const gone = quarantinedIds(events);
  const ids = events.flatMap(e => (e.event === 'output' && Array.isArray(e.ids) ? (e.ids as string[]).filter(id => !gone.has(id)) : e.event === 'judgment' && e.kind === 'added' && typeof e.id === 'string' ? [e.id] : [])).map(key);
  const readers = events.filter(e => e.event === 'rendered' || e.event === 'sent' || e.event === 'output');
  const targetedOnly = readers.some(e => e.event === 'output') && readers.every(e => typeof e.reader === 'string' && roleOf(e.reader) === 'targeted');
  return { started: Number.isFinite(started) ? started : NaN, fixCheck, ids, name: path.basename(path.dirname(path.resolve(ledger))), judged: events.some(e => e.event === 'judge'), ...(targetedOnly ? { targetedOnly: true as const } : {}) };
}

/** A fix commit's `Review-Finding: <ledger_id or fingerprint> reader=<role>` trailer (receipt attribution): the finding that commit fixed. */
export interface FixTrailer { finding: string; reader: string; commit: string }
export function parseFixTrailers(commit: string, values: readonly string[]): FixTrailer[] {
  return values.flatMap(v => {
    const m = /^\s*(\S+)\s+reader=([a-z][a-z0-9-]*)\s*$/.exec(v);
    return m ? [{ finding: m[1]!, reader: m[2]!, commit }] : [];
  });
}

/**
 * The loop summary. blocking_found counts every blocker found (GST-951). Each CRITICAL the dispatch ledgers hold
 * (`ledgerBlockers`, one list per ledger) is paired with at most one row finding per ledger at the same path:line, raised
 * by the same reviewer (or naming none; a fix-check re-reads every reviewer's fixes), that may be it (no severity yet, CRITICAL as logged or before a mapper lowered
 * it, or blocking), so one finding re-raised by a later pass's ledger pairs again. A paired finding blocks unless its newest
 * classification put it below the floor (blocking: false), and its row's action is its disposition. An unpaired ledger
 * CRITICAL blocks and is unrecorded. A row finding blocks by its newest classification, else as an unclassified CRITICAL.
 * A ledger CRITICAL with no locus, or a second one at a paired line, counts on its own. A different defect the same reviewer
 * raises at the exact line of a finding a row classified below the floor pairs with that finding: path:line is the only
 * identity rows and ledgers share until rows carry the ledger id.
 * Fix-checks (GST-986, #3862; `ledgerPasses`, one per ledger): fix_checks is the larger of the review-fix-check rows and the
 * fix-check ledgers, so one logged both ways counts once. When fix-checks ran without their review-fix-check rows (more fix-check
 * ledgers than rows), a blocker no row disposes counts as fixed if a fix-check ledger started after the last ledger that raised it:
 * decision 3.5 runs a fix-check only after the loop applied that pass's fixes, and a blocker the loop does not fix is deferred
 * or noted by a row. A blocker the last pass found stays unrecorded, and with every fix-check logged the rows decide.
 * An unclassified open row whose legacy bare id could not be bound still blocks while a ledger holds a CRITICAL under that bare
 * id: it may be that blocker, and `open` is what the receipt refuses on.
 */
type SeenFinding = {
  locus: string | null; raiser: string | null; classified: boolean; blocks: boolean; candidate: boolean;
  disposed: boolean; action?: string; gate: boolean; ledgerId?: string; bareLedgerId?: string;
  fingerprint?: string; fallbackLabel?: string; legacy?: { bareId: string; pass?: number; unverified: boolean };
};

interface LedgerCandidate {
  idx: number; key: string; passDir: string; bareId: string;
  passNum?: number; voicesPassNum?: number; isFixCheck: boolean; blocker?: LedgerBlocker;
}

type BareResolution = { kind: 'bound'; key: string; unverified?: true } | { kind: 'unbound'; reason: string };

const positivePass = positivePassNumber;

function concreteFindingIdentity(f: ScopeFinding): string | undefined {
  if (typeof f.fingerprint === 'string' && f.fingerprint) return f.fingerprint;
  if (typeof f.path === 'string' && f.path) return [f.path, f.line ?? '', f.category ?? ''].join(':');
  return undefined;
}

function buildLedgerIndex(ledgers: readonly (readonly LedgerBlocker[])[], ledgerPasses: readonly LedgerPass[]): Map<string, LedgerCandidate[]> {
  const byBare = new Map<string, LedgerCandidate[]>();
  const count = Math.max(ledgers.length, ledgerPasses.length);
  for (let idx = 0; idx < count; idx++) {
    const lp = ledgerPasses[idx];
    const lb = ledgers[idx] ?? [];
    const keys = new Set<string>(lp?.ids ?? []);
    for (const b of lb) {
      const k = b.key ?? (lp?.name ? `${lp.name}/${b.id}` : undefined);
      if (k) keys.add(k);
    }
    for (const key of keys) {
      const parsed = lp?.name && key.startsWith(`${lp.name}/`) ? { passDir: lp.name, bareId: key.slice(lp.name.length + 1) } : parsePassQualifiedLedgerId(key);
      if (!parsed) continue;
      const isFixCheck = Boolean(lp?.fixCheck || parsed.passDir === 'fc' || /^fc\d*$/.test(parsed.passDir) || parsed.passDir === 'fix-check');
      const passMatch = isFixCheck ? null : /^p(\d+)$/.exec(parsed.passDir);
      const voicesMatch = isFixCheck ? null : /^p(\d+)-voices$/.exec(parsed.passDir);
      const blocker = lb.find(b => b.key === key || b.id === parsed.bareId);
      const list = byBare.get(parsed.bareId) ?? [];
      list.push({
        idx, key, passDir: parsed.passDir, bareId: parsed.bareId,
        passNum: passMatch ? Number(passMatch[1]) : undefined,
        voicesPassNum: voicesMatch ? Number(voicesMatch[1]) : undefined,
        isFixCheck, blocker,
      });
      byBare.set(parsed.bareId, list);
    }
  }
  return byBare;
}

/**
 * Bind a legacy bare `ledger_id` to a pass ledger only when exact pass + unique candidate +
 * locus agreement hold; otherwise fail closed with an explicit unbound diagnostic.
 */
function resolveBareLedgerId(
  rawLedgerId: string,
  row: Record<string, any>,
  f: Record<string, any>,
  entriesByBareId: ReadonlyMap<string, readonly LedgerCandidate[]>,
  hasLedgers: boolean,
): BareResolution {
  if (!isWellFormedBareLedgerId(rawLedgerId)) {
    return { kind: 'unbound', reason: `ledger_id ${rawLedgerId}: malformed ledger_id (expected <pass dir>/<merged id>)` };
  }
  const fp = concreteFindingIdentity(f) ?? rowLocus(f) ?? undefined;
  const locus = rowLocus(f);
  const tag = fp ? ` (${fp})` : '';
  const rowPass = positivePass(row.pass);
  if (!hasLedgers) {
    return { kind: 'unbound', reason: `ledger_id ${rawLedgerId}${tag}: bare ledger_id without <pass dir>/ prefix cannot be bound without dispatch ledgers` };
  }
  const allCands = entriesByBareId.get(rawLedgerId) ?? [];
  if (!allCands.length) {
    return { kind: 'unbound', reason: `ledger_id ${rawLedgerId}${tag}: bare ledger_id matches no dispatch ledger of this run` };
  }
  let passCands: readonly LedgerCandidate[];
  if (row.skill === FIX_CHECK_SKILL) {
    passCands = allCands.filter(c => c.isFixCheck);
    if (passCands.length !== 1) return { kind: 'unbound', reason: `ledger_id ${rawLedgerId}${tag}: bare ledger_id on ${FIX_CHECK_SKILL} row is ambiguous (${passCands.length === 0 ? 'no fix-check ledger holds it' : `matches ${passCands.map(c => c.key).join(', ')}`})` };
  } else {
    if (rowPass === undefined) return { kind: 'unbound', reason: `ledger_id ${rawLedgerId}${tag}: bare ledger_id on ${String(row.skill)} row with missing pass cannot be bound unambiguously (candidates: ${allCands.map(c => c.key).join(', ')})` };
    passCands = allCands.filter(c => c.passNum === rowPass || (holdsVoicesFindings(row.skill) && c.voicesPassNum === rowPass));
    if (passCands.length === 0) return { kind: 'unbound', reason: `ledger_id ${rawLedgerId}${tag}: bare ledger_id on pass ${rowPass} matches no entry in pass p${rowPass} (candidates: ${allCands.map(c => c.key).join(', ')})` };
    if (passCands.length > 1) return { kind: 'unbound', reason: `ledger_id ${rawLedgerId}${tag}: bare ledger_id on pass ${rowPass} matches multiple ledger entries (${passCands.map(c => c.key).join(', ')})` };
  }
  const cand = passCands[0]!;
  if (cand.blocker) {
    if (cand.blocker.locus !== null) {
      if (locus === null) return { kind: 'unbound', reason: `ledger_id ${rawLedgerId}${tag}: bare ledger_id on pass ${rowPass ?? 'fix-check'} has no locus to verify against ${cand.key} (${cand.blocker.locus})` };
      if (locus !== cand.blocker.locus) return { kind: 'unbound', reason: `ledger_id ${rawLedgerId}${tag}: bare ledger_id on pass ${rowPass ?? 'fix-check'} conflicts with ${cand.key} locus (${locus} vs ${cand.blocker.locus})` };
      return { kind: 'bound', key: cand.key };
    }
    if (allCands.length > 1) return { kind: 'unbound', reason: `ledger_id ${rawLedgerId}${tag}: bare ledger_id on pass ${rowPass ?? 'fix-check'} cannot verify locus against ${cand.key} while multiple passes hold it (${allCands.map(c => c.key).join(', ')})` };
    return { kind: 'bound', key: cand.key, unverified: true };
  }
  if (allCands.length > 1) return { kind: 'unbound', reason: `ledger_id ${rawLedgerId}${tag}: bare ledger_id on pass ${rowPass ?? 'fix-check'} has no blocker locus on ${cand.key} to disambiguate across ${allCands.map(c => c.key).join(', ')}` };
  return { kind: 'bound', key: cand.key, unverified: true };
}

const findingPlace = (locus: string | null, fp?: string) => locus ?? (fp && !fp.startsWith('?:') ? fp : 'no path:line');
/** An unverified legacy bare binding joins an entry only at the same place; a conflicting pass-qualified row demotes an earlier unverified legacy entry out of that key. */
function sameFindingOrUnbound(res: BareResolution, held: SeenFinding | undefined, rawLedgerId: string, f: Record<string, any>): BareResolution {
  if (res.kind !== 'bound' || !res.unverified || !held) return res;
  const fp = concreteFindingIdentity(f), mine = findingPlace(rowLocus(f), fp), theirs = findingPlace(held.locus, held.fingerprint);
  return mine === theirs ? res : { kind: 'unbound', reason: `ledger_id ${rawLedgerId}${fp ? ` (${fp})` : ''}: bare ledger_id conflicts with the finding already bound to ${res.key} (${mine} vs ${theirs})` };
}
function demoteConflictingLegacy(id: string, prior: SeenFinding | undefined, f: Record<string, any>, curFp: string | undefined, seen: Map<string, SeenFinding>, sets: Set<string>[], unbound: string[], rowIdx: number, findingIdx: number): SeenFinding | undefined {
  if (!prior?.legacy?.unverified) return prior;
  const mine = findingPlace(rowLocus(f), curFp), theirs = findingPlace(prior.locus, prior.fingerprint);
  if (mine === theirs) return prior;
  const { bareId, pass } = prior.legacy, fp = prior.fingerprint && prior.fingerprint !== '?::' ? prior.fingerprint : undefined;
  const baseKey = pass !== undefined && fp ? `bare:p${pass}:${bareId}:${fp}` : `bare:r${rowIdx}:f${findingIdx}:${bareId}`;
  const key = seen.has(baseKey) ? `bare:r${rowIdx}:f${findingIdx}:${bareId}` : baseKey;
  const { ledgerId: _l, legacy: _g, ...rest } = prior;
  seen.set(key, { ...rest, bareLedgerId: bareId, ...(!fp && !rest.fallbackLabel ? { fallbackLabel: `unbound:${pass !== undefined ? `p${pass}` : `r${rowIdx + 1}`}:${bareId}` } : {}) });
  for (const s of sets) if (s.delete(id)) s.add(key);
  unbound.push(`ledger_id ${bareId}${fp ? ` (${fp})` : ''}: bare ledger_id conflicts with the finding already bound to ${id} (${theirs} vs ${mine})`);
  return undefined;
}

function applyFixTrailer(
  t: FixTrailer,
  seen: ReadonlyMap<string, SeenFinding>,
  ledgerOnlyKeys: Array<{ key: string; id: string; fixed: boolean }>,
  entriesByBareId: ReadonlyMap<string, readonly LedgerCandidate[]>,
  fixed: Set<string>,
  unbound: string[],
): void {
  const seenDirect = [...seen].filter(([k, s]) => k === t.finding || s.ledgerId === t.finding || s.fingerprint === t.finding);
  if (seenDirect.length === 1) { seenDirect[0]![1].disposed = true; fixed.add(seenDirect[0]![0]); return; }
  if (seenDirect.length > 1) {
    unbound.push(`trailer ${t.commit.slice(0, 12)} Review-Finding: ${t.finding} reader=${t.reader}: matches multiple findings (${seenDirect.map(([k, s]) => s.ledgerId ?? s.fingerprint ?? k).join(', ')})`);
    return;
  }
  const onlyExact = ledgerOnlyKeys.filter(l => l.key === t.finding);
  if (onlyExact.length === 1) { onlyExact[0]!.fixed = true; return; }
  if (!parsePassQualifiedLedgerId(t.finding)) {
    const ledgerBlockerCands = (entriesByBareId.get(t.finding) ?? []).filter(c => c.blocker !== undefined);
    const seenBare = [...seen].filter(([, s]) => s.ledgerId && parsePassQualifiedLedgerId(s.ledgerId)?.bareId === t.finding);
    const seenUnboundBare = [...seen].filter(([, s]) => s.bareLedgerId === t.finding);
    const onlyBare = ledgerOnlyKeys.filter(l => l.id === t.finding);
    const distinctKeys = new Set<string>([
      ...ledgerBlockerCands.map(c => c.key),
      ...seenBare.map(([, s]) => s.ledgerId!),
      ...onlyBare.map(l => l.key),
    ]);
    const total = distinctKeys.size + seenUnboundBare.length;
    if (total === 1 && seenUnboundBare.length === 0 && seenBare.length + onlyBare.length === 1) {
      if (seenBare.length === 1) { seenBare[0]![1].disposed = true; fixed.add(seenBare[0]![0]); }
      else onlyBare[0]!.fixed = true;
      return;
    }
    if (total > 1 || seenUnboundBare.length > 0) {
      const names = [
        ...distinctKeys,
        ...seenUnboundBare.map(([k, s]) => s.fingerprint ?? s.fallbackLabel ?? k),
      ];
      unbound.push(`trailer ${t.commit.slice(0, 12)} Review-Finding: ${t.finding} reader=${t.reader}: bare finding id ${total > 1 ? `matches multiple findings (${names.join(', ')})` : `cannot bind to unbound finding (${names[0]})`}`);
      return;
    }
  }
  unbound.push(`trailer ${t.commit.slice(0, 12)} Review-Finding: ${t.finding} reader=${t.reader}: names no finding this run's rows or ledgers hold`);
}

export function summarizeReviewLoop(rows: readonly Record<string, any>[], since: string, allLedgers: readonly (readonly LedgerBlocker[])[] = [], allPasses: readonly LedgerPass[] = [], trailers: readonly FixTrailer[] = []): ReviewLoopSummary {
  const sinceMs = Date.parse(since);
  const loopSkill = (r: Record<string, any>) => r.skill === 'review' || r.skill === LATE_DEFER_SKILL || r.skill === FIX_CHECK_SKILL || VOICES_SKILLS.includes(r.skill);
  const inRun = (r: Record<string, any>) => r && r.via === 'ship' && Number.isFinite(rowTime(r)) && (!Number.isFinite(sinceMs) || rowTime(r) >= sinceMs);
  const unbound: string[] = rows.filter(r => r && r.via === 'ship' && loopSkill(r) && !Number.isFinite(rowTime(r)))
    .map(r => `row ${String(r.skill)} pass=${String(r.pass ?? '?')}: no start token and no readable timestamp, so it cannot be placed in this run`);
  const dedupedRows = new Map<string, Record<string, any>>();
  for (const [i, r] of rows.filter(r => inRun(r) && loopSkill(r)).entries()) {
    const key = r.commit_full || r.commit ? reviewRowKey(r) : `#${i}`;
    if (dedupedRows.has(key)) dedupedRows.delete(key);
    dedupedRows.set(key, r);
  }
  const loopRows = [...dedupedRows.values()];
  const passes = loopRows.filter(r => r.skill === 'review');
  const named = (dir: string) => { const n = /^p(\d+)$/.exec(dir)?.[1]; return loopRows.some(r => (n !== undefined && r.skill === 'review' && String(r.pass) === n) || (Array.isArray(r.findings) && r.findings.some((f: any) => typeof f?.ledger_id === 'string' && f.ledger_id.startsWith(`${dir}/`)))); };
  const passNo = (p: LedgerPass) => (p.fixCheck ? undefined : Number(/^p(\d+)$/.exec(p.name ?? '')?.[1] ?? NaN));
  const replaced = (n: number) => allPasses.some(q => (passNo(q) ?? NaN) > n && !q.targetedOnly && (q.judged !== false || named(q.name!)));
  const voidedAt = new Set(allPasses.flatMap((p, i) => { const n = passNo(p); return n !== undefined && Number.isFinite(n) && p.judged === false && p.ids?.length && !named(p.name!) && replaced(n) ? [i] : []; }));
  const voided = [...voidedAt].map(i => `pass ${allPasses[i]!.name}: its ledger was never judged and no review-log row names it (an abandoned pass), so its ${allPasses[i]!.ids!.length} collected findings are left out`);
  const ledgers = allLedgers.filter((_, i) => !voidedAt.has(i));
  const ledgerPasses = allPasses.filter((_, i) => !voidedAt.has(i));
  const hasLedgers = ledgers.length > 0 || ledgerPasses.length > 0;
  const entriesByBareId = buildLedgerIndex(ledgers, ledgerPasses);
  const ledgerKeys = new Set([...ledgerPasses.flatMap(p => p.ids ?? []), ...ledgers.flatMap(l => l.flatMap(b => (b.key ? [b.key] : [])))]);
  const seen = new Map<string, SeenFinding>();
  const deferred = new Set<string>();
  const noted = new Set<string>();
  const fixed = new Set<string>();
  let scope: ReviewLoopSummary['scope'] = 'unknown';
  for (let rowIdx = 0; rowIdx < loopRows.length; rowIdx++) {
    const row = loopRows[rowIdx]!;
    if (REVIEW_SCOPE_POLICIES.includes(row.review_scope)) scope = row.review_scope;
    const rowFindings = Array.isArray(row.findings) ? row.findings : [];
    for (let findingIdx = 0; findingIdx < rowFindings.length; findingIdx++) {
      const f = rowFindings[findingIdx];
      if (!f || typeof f !== 'object') continue;
      const rawLedgerId = typeof f.ledger_id === 'string' && f.ledger_id ? f.ledger_id : undefined;
      // A ledger_id that is exactly a key this run's ledgers hold is that entry, whatever its directory is named, unless a pass also holds it as a bare id.
      const qualifiedLedgerId = rawLedgerId && ((ledgerKeys.has(rawLedgerId) && !entriesByBareId.has(rawLedgerId)) || parsePassQualifiedLedgerId(rawLedgerId)) ? rawLedgerId : undefined;
      const bareBinding = rawLedgerId && !qualifiedLedgerId ? resolveBareLedgerId(rawLedgerId, row, f, entriesByBareId, hasLedgers) : undefined;
      const bareResolution = bareBinding && sameFindingOrUnbound(bareBinding, bareBinding.kind === 'bound' ? seen.get(bareBinding.key) : undefined, rawLedgerId!, f);
      const resolvedLedgerId = qualifiedLedgerId ?? (bareResolution?.kind === 'bound' ? bareResolution.key : undefined);
      const unboundBareId = bareResolution?.kind === 'unbound' ? rawLedgerId : undefined;
      if (bareResolution?.kind === 'unbound') unbound.push(bareResolution.reason);
      const curFp = concreteFindingIdentity(f);
      const rowPass = positivePass(row.pass);
      // A late defer re-logs a finding an earlier row holds; without a ledger_id it is that finding when the locus and reviewer agree (GBEV-3).
      const same = !rawLedgerId && row.skill === LATE_DEFER_SKILL
        ? [...seen].find(([, s]) => !s.bareLedgerId && s.locus !== null && s.locus === rowLocus(f) && s.raiser === raiserOf(f.raised_by))?.[0]
        : undefined;
      const id = resolvedLedgerId
        ?? (unboundBareId
          ? (rowPass !== undefined && curFp ? `bare:p${rowPass}:${unboundBareId}:${curFp}` : `bare:r${rowIdx}:f${findingIdx}:${unboundBareId}`)
          : same ?? findingIdentity(f));
      const prior = qualifiedLedgerId ? demoteConflictingLegacy(id, seen.get(id), f, curFp, seen, [deferred, noted, fixed], unbound, rowIdx, findingIdx) : seen.get(id);
      const classified = typeof f.blocking === 'boolean';
      const legacy = !qualifiedLedgerId && !!resolvedLedgerId && (!prior || !!prior.legacy)
        ? (prior?.legacy ?? { bareId: rawLedgerId!, pass: rowPass, unverified: bareResolution?.kind === 'bound' && !!bareResolution.unverified }) : undefined;
      const priorFp = prior?.fingerprint && prior.fingerprint !== '?::' && !(prior.legacy && qualifiedLedgerId && curFp) ? prior.fingerprint : undefined;
      const fingerprint = priorFp ?? curFp ?? (!unboundBareId ? findingIdentity(f) : undefined);
      const fallbackLabel = unboundBareId && !fingerprint ? `unbound:${rowPass !== undefined ? `p${rowPass}` : `r${rowIdx + 1}`}:${unboundBareId}` : prior?.fallbackLabel;
      seen.set(id, {
        locus: rowLocus(f) ?? prior?.locus ?? null,
        raiser: prior?.raiser ?? raiserOf(f.raised_by),
        classified: classified || !!prior?.classified,
        blocks: classified ? f.blocking : prior?.classified ? prior.blocks : !!prior?.blocks || rowBlocks(f),
        candidate: !!prior?.candidate || f.severity === undefined || rank(f.severity) === 4 || rank(f.raw_severity) === 4 || f.blocking === true,
        disposed: !!prior?.disposed || DISPOSITIONS.includes(f.action),
        action: typeof f.action === 'string' ? f.action : prior?.action,
        gate: !!prior?.gate || f.gate !== undefined,
        ...(resolvedLedgerId ?? prior?.ledgerId ? { ledgerId: resolvedLedgerId ?? prior?.ledgerId } : {}),
        ...(unboundBareId ?? prior?.bareLedgerId ? { bareLedgerId: unboundBareId ?? prior?.bareLedgerId } : {}),
        ...(fingerprint ? { fingerprint } : {}),
        ...(fallbackLabel ? { fallbackLabel } : {}),
        ...(legacy ? { legacy } : {}),
      });
      if (f.action === 'deferred') deferred.add(id);
      if (f.action === 'noted') noted.add(id);
      if (f.action === 'fixed' || f.action === 'auto-fixed') fixed.add(id);
    }
  }
  for (const p of ledgerPasses) {
    const n = passNo(p);
    if (n !== undefined && Number.isFinite(n) && !p.targetedOnly && !passes.some(r => String(r.pass) === String(n))) unbound.push(`pass ${n} (ledger ${p.name}): no review-log row, so its fixes and dispositions cannot be counted`);
  }
  const known = ledgerPasses.some(p => p.ids) ? new Set(ledgerPasses.flatMap(p => p.ids ?? [])) : null;
  if (known) for (const [, s] of seen) if (s.ledgerId && !known.has(s.ledgerId)) unbound.push(`ledger_id ${s.ledgerId}: no dispatch ledger of this run collected it`);
  const paired = new Set<string>();
  const ledgerOnlyKeys: Array<{ key: string; id: string; fixed: boolean }> = [];
  const pairedIds = new Set<string>();
  const followedIds = new Set<string>();
  const lastPaired = new Map<string, number>();
  const fixCheckStarts = ledgerPasses.filter(p => p.fixCheck && Number.isFinite(p.started)).map(p => p.started);
  const rowFixChecks = loopRows.filter(r => r.skill === FIX_CHECK_SKILL).length;
  const followed = (n: number) => fixCheckStarts.length > rowFixChecks && fixCheckStarts.some(t => t > (ledgerPasses[n]?.started ?? Infinity));
  for (const [n, list] of ledgers.entries()) {
    for (const b of list) {
      const by = b.id.startsWith('fix-check') ? null : raiserOf(b.id);
      const key = b.key ?? b.id;
      const open = ([k]: [string, SeenFinding]) => !paired.has(`${n}\0${k}`);
      const id = [...seen].find(e => open(e) && e[1].ledgerId === key)?.[0]
        ?? (b.locus ? [...seen].find(e => open(e) && !e[1].ledgerId && !e[1].bareLedgerId && e[1].candidate && e[1].locus === b.locus && (!e[1].raiser || !by || e[1].raiser === by))?.[0] : undefined);
      if (id) { paired.add(`${n}\0${id}`); pairedIds.add(id); if (!((ledgerPasses[lastPaired.get(id) ?? -1]?.started ?? -Infinity) > (ledgerPasses[n]?.started ?? -Infinity))) lastPaired.set(id, n); } else ledgerOnlyKeys.push({ key, id: b.id, fixed: followed(n) });
    }
  }
  for (const [id, n] of lastPaired) if (followed(n)) followedIds.add(id);
  for (const t of trailers) applyFixTrailer(t, seen, ledgerOnlyKeys, entriesByBareId, fixed, unbound);
  const claimsBlocker = (s: SeenFinding) => s.action === 'open' && !!s.bareLedgerId && (entriesByBareId.get(s.bareLedgerId) ?? []).some(c => c.blocker !== undefined);
  const blockers = [...seen].filter(([k, s]) => s.blocks || (!s.classified && (pairedIds.has(k) || claimsBlocker(s))));
  for (const [k, s] of blockers) if (!s.disposed && followedIds.has(k)) { s.disposed = true; fixed.add(k); }
  const ledgerOnlyFixed = ledgerOnlyKeys.filter(l => l.fixed).length;
  const unrecorded = ledgerOnlyKeys.length - ledgerOnlyFixed + blockers.filter(([, s]) => !s.disposed).length;
  const out: ReviewLoopSummary = { passes: passes.length, blocking_found: blockers.length + ledgerOnlyKeys.length, deferred: deferred.size, noted: noted.size, fixed: fixed.size + ledgerOnlyFixed, scope };
  if (unrecorded) out.unrecorded = unrecorded;
  const open = blockers.filter(([, s]) => !s.gate && s.action === 'open')
    .map(([k, s]) => s.ledgerId && s.fingerprint && s.ledgerId !== s.fingerprint ? { id: s.ledgerId, fingerprint: s.fingerprint } : s.ledgerId ?? s.fingerprint ?? s.fallbackLabel ?? k);
  if (open.length) out.open = open;
  if (ledgers.length) out.ledgers_read = ledgers.length;
  if (unbound.length) out.unbound = unbound;
  if (voided.length) out.voided = voided;
  const fixChecks = Math.max(rowFixChecks, fixCheckStarts.length);
  if (fixChecks) out.fix_checks = fixChecks;
  out.rounds = passes.length;
  const scopedPasses = passes.filter(r => r.scope === 'scoped').length;
  if (scopedPasses) out.scoped = scopedPasses;
  const byRole: Record<string, number> = {};
  let bytes = 0; let measured = false;
  for (const row of rows.filter(r => inRun(r) && DISPATCH_SKILLS.includes(r.skill))) {
    for (const d of rowDispatches(row)) { byRole[d.role] = (byRole[d.role] ?? 0) + 1; if (d.bytes !== null) { bytes += d.bytes; measured = true; } }
  }
  if (Object.keys(byRole).length) out.dispatches = byRole;
  if (measured) out.est_input_tokens = Math.round(bytes / 4);
  return out;
}

export function dispatchTotal(d: Record<string, number> | undefined): number | undefined {
  return d ? Object.values(d).reduce((a, c) => a + c, 0) : undefined;
}

export function reviewLoopLine(s: ReviewLoopSummary): string {
  const total = dispatchTotal(s.dispatches);
  return `REVIEW_LOOP: passes=${s.passes} blocking_found=${s.blocking_found} deferred=${s.deferred} noted=${s.noted} fixed=${s.fixed} scope=${s.scope}`
    + (s.unrecorded ? ` unrecorded=${s.unrecorded}` : '') + (s.open?.length ? ` open=${s.open.length}` : '') + (s.unbound?.length ? ` unbound=${s.unbound.length}` : '') + (s.ledgers_read ? ` ledgers_read=${s.ledgers_read}` : '')
    + (s.fix_checks ? ` fix_checks=${s.fix_checks}` : '') + (total !== undefined ? ` dispatches=${total}` : '') + (s.est_input_tokens !== undefined ? ` est_input_tokens=${s.est_input_tokens}` : '');
}

const RECONCILE_DERIVED_KEYS = ['status', 'unresolved', 'issues_found', 'critical_gaps', 'findings_total', 'findings_open', 'findings_resolved'] as const;
const UNBOUND_SKILLS = new Set(['review', FIX_CHECK_SKILL, ...VOICES_SKILLS]);
const hasOpenCounts = (r: Record<string, any>) => Number(r.unresolved ?? 0) > 0 || Number(r.findings_open ?? 0) > 0 || r.status === 'issues_open' || r.status === 'issues_found';

export function findUnboundReviewRows(rows: readonly Record<string, any>[], opts: { sinceMs?: number; head?: string; headTree?: string }): Record<string, any>[] {
  const inWindow = rows.filter(r => {
    if (!r || typeof r !== 'object') return false;
    const sameHead = (!!opts.head && r.commit_full === opts.head) || (!!opts.headTree && (r.tree === opts.headTree || r.wtree === opts.headTree || r.review_binding?.end_wtree === opts.headTree));
    if (opts.sinceMs !== undefined && Number.isFinite(opts.sinceMs)) { const t = rowTime(r); return (Number.isFinite(t) && t >= opts.sinceMs) || (!Number.isFinite(t) && sameHead); }
    return sameHead;
  });
  const hasShipRow = inWindow.some(r => r.via === 'ship' || r.skill === 'ship');
  return inWindow.filter(r => UNBOUND_SKILLS.has(r.skill) && (r.via !== 'ship' || (r.skill === 'review' && positivePassNumber(r.pass) === undefined)) && (opts.sinceMs !== undefined || hasShipRow || hasOpenCounts(r)));
}

export interface ReconciledPass { pass: number; ledger: string; tree: string }

function findingsFileMatchesClean(row: Record<string, any>, ledgerFile: string, collectedFindings: number): boolean {
  if (typeof row.findings_file !== 'string' || !fs.existsSync(row.findings_file)) return false;
  let read;
  try { read = readJsonl(row.findings_file); } catch { return false; }
  if (read.errors.length || read.rows.some(isRawMergedRow)) return false;
  let derived: ReturnType<typeof deriveReviewStatus>;
  if (path.basename(path.resolve(row.findings_file)) === 'review-ledger.jsonl' || (read.rows.length > 0 && read.rows.every(isLedgerEventRow))) {
    if (path.resolve(row.findings_file) !== path.resolve(ledgerFile) || collectedFindings > 0) return false;
    try { if (ledgerBlockers(ledgerFile).length > 0) return false; } catch { return false; }
    derived = { status: 'clean', unresolved: 0, issues_found: 0, critical_gaps: 0, findings_total: 0, findings_open: 0, findings_resolved: 0 };
  } else derived = deriveReviewStatus(read.rows);
  return derived.status === 'clean' && derived.findings_open === 0 && derived.unresolved === 0 &&
    RECONCILE_DERIVED_KEYS.every(k => row[k] === undefined || row[k] === derived[k]);
}

export function reconcileDerivedRows(opts: {
  rows: readonly Record<string, any>[]; since: string; ledgerFiles: readonly string[];
  verifyPostReviewClean: (row: Record<string, any>, ledgerTree: string) => boolean;
}): { rows: Record<string, any>[]; reconciled: ReconciledPass[] } {
  const sinceMs = Date.parse(opts.since);
  const existingPasses = new Set(opts.rows.filter(r => r?.via === 'ship' && r.skill === 'review' && rowTime(r) >= sinceMs && positivePassNumber(r.pass) !== undefined).map(r => positivePassNumber(r.pass)!));
  const voicesByPass = new Map<number, string>();
  for (const f of opts.ledgerFiles) {
    const m = /^p(\d+)-voices$/i.exec(path.basename(path.dirname(path.resolve(f))));
    if (m) voicesByPass.set(Number(m[1]), f);
  }
  const candidates: Array<{ file: string; pass: number; tree: string; collectedFindings: number }> = [];
  for (const f of opts.ledgerFiles) {
    const dir = path.dirname(path.resolve(f)), name = path.basename(dir), m = /^p(\d+)$/i.exec(name);
    if (!m) continue;
    const pass = positivePassNumber(Number(m[1]));
    if (pass === undefined || existingPasses.has(pass)) continue;
    const lp = ledgerPass(f);
    if (lp.fixCheck || lp.targetedOnly || lp.started < sinceMs) continue;
    const sibVoices = voicesByPass.get(pass) ?? path.join(path.dirname(dir), `p${pass}-voices`, 'review-ledger.jsonl');
    const info = inspectPassLedger(f, { scope: 'full', siblingVoicesLedger: fs.existsSync(sibVoices) ? sibVoices : undefined });
    if (info.ok && info.passNumber === pass && info.tree) candidates.push({ file: f, pass, tree: info.tree, collectedFindings: info.collectedFindings });
  }
  if (!candidates.length) return { rows: [...opts.rows], reconciled: [] };
  const rowMatches = new Map<number, typeof candidates>();
  const candMatches = new Map<number, number[]>();
  for (let i = 0; i < opts.rows.length; i++) {
    const row = opts.rows[i];
    if (!row || row.skill !== 'review' || !(rowTime(row) >= sinceMs)) continue;
    if (row.via !== undefined && row.via !== 'ship') continue;
    if (row.via === 'ship' && positivePassNumber(row.pass) !== undefined) continue;
    if (row.status_source !== 'derived' || row.status_error !== undefined || row.review_binding?.state !== 'verified') continue;
    if (row.completed !== true || row.converged !== true || row.status !== 'clean' || Number(row.findings_open ?? 0) !== 0 || Number(row.unresolved ?? 0) !== 0) continue;
    const rowPass = row.pass !== undefined ? positivePassNumber(row.pass) : undefined;
    if (row.pass !== undefined && rowPass === undefined) continue;
    const fDirMatch = typeof row.findings_file === 'string' ? /^p(\d+)(?:-voices)?$/i.exec(path.basename(path.dirname(path.resolve(row.findings_file)))) : null;
    const fDirPass = fDirMatch ? positivePassNumber(Number(fDirMatch[1])) : undefined;
    for (let c = 0; c < candidates.length; c++) {
      const cand = candidates[c]!;
      if (rowPass !== undefined && rowPass !== cand.pass) continue;
      if (fDirPass !== undefined && fDirPass !== cand.pass) continue;
      if (row.tree !== cand.tree || row.review_binding.start_wtree !== cand.tree || row.review_binding.end_wtree !== cand.tree) continue;
      if (!findingsFileMatchesClean(row, cand.file, cand.collectedFindings) || !opts.verifyPostReviewClean(row, cand.tree)) continue;
      rowMatches.set(i, [...(rowMatches.get(i) ?? []), cand]);
      candMatches.set(c, [...(candMatches.get(c) ?? []), i]);
    }
  }
  const out = [...opts.rows], reconciled: ReconciledPass[] = [];
  for (let c = 0; c < candidates.length; c++) {
    const rowsForCand = candMatches.get(c);
    if (!rowsForCand || rowsForCand.length !== 1) continue;
    const rowIdx = rowsForCand[0]!;
    if ((rowMatches.get(rowIdx)?.length ?? 0) !== 1) continue;
    const cand = candidates[c]!;
    out[rowIdx] = { ...opts.rows[rowIdx], via: 'ship', pass: cand.pass };
    reconciled.push({ pass: cand.pass, ledger: cand.file, tree: cand.tree });
  }
  return { rows: out, reconciled };
}
