import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { readBranchRoundSummary, recordBranchReceiptRounds } from '../lib/branch-review-rounds';
import { stopReviewLoop } from '../lib/pr-review-history';
import { spawnSync } from 'node:child_process';
import { evaluateReviewRun } from '../lib/review-eligibility';
import { collapseVerifiedCleanPassRows, isVerifiedCleanPassRow } from '../lib/review-pass-dedupe';
import { summarizeReviewLoop, type ReviewLoopSummary } from '../lib/review-scope';
import { DEFAULT_POLICY, MERGE_KEY_VERSION } from '../lib/ship-policy';
import { cleanup, makeFixtureRepo, runBin, type FixtureRepo } from './helpers/restamp-fixture';

const H0 = '0'.repeat(40);
const H1 = 'a'.repeat(40);
const H2 = 'b'.repeat(40);
const T0 = '9'.repeat(40);
const T1 = '1'.repeat(40);
const T2 = '2'.repeat(40);
const ROOT = path.join(os.tmpdir(), 'review-eligibility-closure-dedupe');
const SINCE = '2026-12-17T00:00:00Z';

const tempDirs: string[] = [];
const repos: FixtureRepo[] = [];
afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  while (repos.length) cleanup(repos.pop()!);
});

function makeCleanPassRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    skill: 'review',
    via: 'ship',
    pass: 8,
    status: 'clean',
    issues_found: 0,
    critical: 0,
    completed: true,
    converged: true,
    commit_full: H1,
    tree: T1,
    wtree: T1,
    review_scope: 'frozen',
    timestamp: '2026-12-17T00:05:00Z',
    review_binding: {
      state: 'verified',
      started_at: '2026-12-17T00:04:00Z',
      start_wtree: T1,
      end_wtree: T1,
    },
    findings: [],
    ...overrides,
  };
}

function makeClosureRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return makeCleanPassRow({
    timestamp: '2026-12-17T00:06:00Z',
    review_binding: {
      state: 'verified',
      started_at: '2026-12-17T00:05:30Z',
      start_wtree: T1,
      end_wtree: T1,
    },
    findings: [
      { fingerprint: 'src/worker.ts:12:wrong-return', ledger_id: 'p2/specialist#1', severity: 'high', action: 'fixed' },
    ],
    ...overrides,
  });
}

function makeInput(
  rows: Record<string, unknown>[],
  overrides: Partial<Parameters<typeof evaluateReviewRun>[0]> = {},
): Parameters<typeof evaluateReviewRun>[0] {
  const summary: ReviewLoopSummary = {
    passes: 1,
    blocking_found: 0,
    deferred: 0,
    noted: 0,
    fixed: 0,
    scope: 'frozen',
    review_complete: true,
    review_tree: `${T1} ${ROOT}`,
    open: [],
    unbound: [],
  };
  return {
    summary,
    rows,
    files: [],
    since: SINCE,
    base: 'main',
    unlogged: [],
    blockers: 0,
    allowLegacy: false,
    ...overrides,
  };
}

function makeLedger(runDir: string, dirName: string, tree: string): string {
  const dir = path.join(runDir, dirName);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'review-ledger.jsonl');
  const fullTree = `${tree} ${ROOT}`;
  fs.writeFileSync(file, [
    JSON.stringify({ event: 'rendered', reader: 'specialist:batched', tree: fullTree }),
    JSON.stringify({ event: 'output', reader: 'specialist:batched', tree: fullTree, reported_tree: fullTree, tree_ok: true }),
  ].join('\n') + '\n');
  return file;
}

describe('verified-clean same-pass closure row deduplication across eligibility, summary, and stop markers', () => {
  test('collapses consistent verified-clean same-pass rows without REVIEW_EVIDENCE_AMBIGUOUS and keeps passes=1/rounds=1', () => {
    const baseClean = makeCleanPassRow({
      pass: 1,
      findings: [
        { fingerprint: 'src/worker.ts:4:style-note', ledger_id: 'p1/specialist-batched#1', severity: 'INFORMATIONAL', blocking: false, action: 'noted' },
      ],
    });
    const closureRow = makeClosureRow({
      pass: 1,
      findings: [
        { fingerprint: 'src/worker.ts:12:wrong-return', severity: 'high', action: 'fixed' },
      ],
    });

    const summary = summarizeReviewLoop([baseClean, closureRow], SINCE);
    expect(summary.passes).toBe(1);
    expect(summary.rounds).toBe(1);
    expect(summary.noted).toBe(1);
    expect(summary.fixed).toBe(1);
    expect(evaluateReviewRun(makeInput([baseClean, closureRow], {
      summary: { ...summary, review_complete: true, review_tree: `${T1} ${ROOT}` },
    }))).toEqual({ mode: 'strict' });
    expect(evaluateReviewRun(makeInput([closureRow, baseClean], {
      summary: { ...summary, review_complete: true, review_tree: `${T1} ${ROOT}` },
    }))).toEqual({ mode: 'strict' });

    const stopped = stopReviewLoop([baseClean, closureRow], SINCE);
    expect(stopped.passes).toBe(1);
    expect(stopped.rounds).toBe(1);
    expect(stopped.noted).toBe(1);
    expect(stopped.fixed).toBe(1);

    // Scoped verified-clean pair collapses to passes=1, scoped=1 in both summary and stopReviewLoop.
    const scopedBase = makeCleanPassRow({ pass: 2, scope: 'scoped' });
    const scopedClosure = makeClosureRow({ pass: 2, scope: 'scoped' });
    expect(summarizeReviewLoop([scopedBase, scopedClosure], SINCE)).toMatchObject({ passes: 1, rounds: 1, scoped: 1 });
    expect(stopReviewLoop([scopedBase, scopedClosure], SINCE)).toMatchObject({ passes: 1, rounds: 1, scoped: 1 });

    // Base row with findings: undefined plus closure row and follow-up rows across all canonical closed disposition/status tokens collapse cleanly.
    const undefBase = makeCleanPassRow({ findings: undefined });
    const thirdFollowUp = makeClosureRow({
      timestamp: '2026-12-17T00:07:00Z',
      review_binding: { state: 'verified', started_at: '2026-12-17T00:06:30Z', start_wtree: T1, end_wtree: T1 },
      findings: [
        { fingerprint: 'src/worker.ts:20:c1', disposition: 'fixed', status: 'resolved' },
        { fingerprint: 'src/worker.ts:21:c2', disposition: 'auto-fixed', status: 'closed' },
        { fingerprint: 'src/worker.ts:22:c3', disposition: 'resolved', status: 'fixed' },
        { fingerprint: 'src/worker.ts:23:c4', disposition: 'closed', status: 'auto-fixed' },
      ],
    });
    const threeSummary = summarizeReviewLoop([undefBase, makeClosureRow(), thirdFollowUp], SINCE);
    expect(threeSummary.passes).toBe(1);
    expect(threeSummary.rounds).toBe(1);
    expect(evaluateReviewRun(makeInput([undefBase, makeClosureRow(), thirdFollowUp]))).toEqual({ mode: 'strict' });

    // Interactive restored gate finding with closed derived status stays eligible.
    const restoredGate = makeClosureRow({
      findings: [{ fingerprint: 'src/gate.ts:1:g', gate: 'auth', gate_id: 'g1', action: 'restored', actor: 'interactive', status: 'resolved' }],
    });
    expect(evaluateReviewRun(makeInput([makeCleanPassRow(), restoredGate]))).toEqual({ mode: 'strict' });
  });

  test('collapses verified empty derived findings_file base rows, swaps off derived metadata on merge, and rejects tampered/symlink/non-derived files', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-closure-derived-'));
    tempDirs.push(dir);
    const emptyFile = path.join(dir, 'empty-judged.jsonl');
    fs.writeFileSync(emptyFile, '');
    const emptySha = createHash('sha256').update(fs.readFileSync(emptyFile)).digest('hex');

    const derivedEmptyBase = makeCleanPassRow({
      status_source: 'derived',
      findings_file: emptyFile,
      findings_sha256: emptySha,
      findings_total: 0,
      findings_open: 0,
      findings_resolved: 0,
      unresolved: 0,
      critical_gaps: 0,
      findings: [],
    });
    const closureRow = makeClosureRow();
    expect(evaluateReviewRun(makeInput([derivedEmptyBase, closureRow]))).toEqual({ mode: 'strict' });
    expect(evaluateReviewRun(makeInput([closureRow, derivedEmptyBase]))).toEqual({ mode: 'strict' });

    // When derivedEmptyBase trails closureRow, merged result swaps off status_source=derived so no hybrid row forms.
    const collapsed = collapseVerifiedCleanPassRows([closureRow, derivedEmptyBase]);
    expect(collapsed).toHaveLength(1);
    expect(collapsed[0]?.status_source).not.toBe('derived');
    expect(collapsed[0]?.findings).toEqual(closureRow.findings);

    const openFile = path.join(dir, 'open-judged.jsonl');
    fs.writeFileSync(openFile, JSON.stringify({ id: 'f1', severity: 'CRITICAL', action: 'open', blocking: true }) + '\n');
    const badDerivedRows: Record<string, unknown>[] = [
      makeCleanPassRow({ status_source: 'derived', findings_file: path.join(dir, 'missing.jsonl'), findings_sha256: emptySha, findings: undefined }),
      makeCleanPassRow({ status_source: 'derived', findings_file: emptyFile, findings_sha256: undefined, findings: undefined }),
      makeCleanPassRow({ status_source: 'derived', findings_file: emptyFile, findings_sha256: null, findings: undefined }),
      makeCleanPassRow({ status_source: 'derived', findings_file: emptyFile, findings_sha256: 'not-hex', findings: undefined }),
      makeCleanPassRow({ status_source: 'derived', findings_file: emptyFile, findings_sha256: '0'.repeat(64) }),
      makeCleanPassRow({ status_source: 'derived', findings_file: 'relative-empty.jsonl', findings_sha256: emptySha, findings: undefined }),
      makeCleanPassRow({ status_source: 'derived', findings_file: `${dir}${path.sep}sub${path.sep}..${path.sep}empty-judged.jsonl`, findings_sha256: emptySha, findings: undefined }),
      makeCleanPassRow({ status_source: 'derived', findings_file: openFile, findings_sha256: createHash('sha256').update(fs.readFileSync(openFile)).digest('hex'), findings: undefined }),
      makeCleanPassRow({ status_source: 'derived', findings_file: emptyFile, findings_sha256: emptySha, findings_total: 1 }),
      makeCleanPassRow({ status_source: 'derived', findings_file: emptyFile, findings_sha256: emptySha, findings_resolved: 1 }),
      makeCleanPassRow({ status_source: 'derived', findings_file: emptyFile, findings_sha256: emptySha, findings_unread: 'file unreadable' }),
      makeCleanPassRow({ status_source: 'derived', findings_file: emptyFile, findings_sha256: emptySha, findings: [{ fingerprint: 'a.ts:1:x', action: 'fixed' }] }),
      makeCleanPassRow({ status_source: 'claimed', findings_file: emptyFile }),
      makeCleanPassRow({ status_source: 'claimed', findings_sha256: emptySha }),
      makeCleanPassRow({ status_source: 'claimed', findings_total: 5, findings: [] }),
    ];
    if (process.platform !== 'win32') {
      const linkFile = path.join(dir, 'link-empty.jsonl');
      fs.symlinkSync(emptyFile, linkFile);
      badDerivedRows.push(makeCleanPassRow({ status_source: 'derived', findings_file: linkFile, findings_sha256: emptySha }));

      const realSub = path.join(dir, 'real-sub');
      fs.mkdirSync(realSub, { recursive: true });
      const nestedEmpty = path.join(realSub, 'empty.jsonl');
      fs.writeFileSync(nestedEmpty, '');
      const linkDir = path.join(dir, 'link-sub');
      fs.symlinkSync(realSub, linkDir);
      badDerivedRows.push(makeCleanPassRow({ status_source: 'derived', findings_file: path.join(linkDir, 'empty.jsonl'), findings_sha256: emptySha }));

      const fifoPath = path.join(dir, 'hang.fifo');
      const mk = spawnSync('mkfifo', [fifoPath], { encoding: 'utf8', timeout: 5_000 });
      if (mk.status === 0) {
        const fifoRow = makeCleanPassRow({ status_source: 'derived', findings_file: fifoPath, findings_sha256: emptySha });
        expect(isVerifiedCleanPassRow(fifoRow)).toBe(false);
        expect(collapseVerifiedCleanPassRows([fifoRow, closureRow])).toHaveLength(2);
        expect(summarizeReviewLoop([fifoRow, makeCleanPassRow()], SINCE).passes).toBe(2);
        expect(stopReviewLoop([fifoRow, makeCleanPassRow()], SINCE).passes).toBe(2);
      }
    }
    for (const bad of badDerivedRows) {
      expect(evaluateReviewRun(makeInput([bad, closureRow]))).toEqual({ refusal: 'REVIEW_EVIDENCE_AMBIGUOUS' });
      expect(evaluateReviewRun(makeInput([closureRow, bad]))).toEqual({ refusal: 'REVIEW_EVIDENCE_AMBIGUOUS' });
      expect(summarizeReviewLoop([bad, makeCleanPassRow()], SINCE).passes).toBe(2);
      expect(stopReviewLoop([bad, makeCleanPassRow()], SINCE).passes).toBe(2);
    }
  });

  test('collapses earlier non-final verified-clean same-pass rows with pass ledgers and fails closed on conflicting earlier p1 rows', () => {
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-closure-dedupe-'));
    tempDirs.push(runDir);
    const p1Ledger = makeLedger(runDir, 'p1', T0);
    const p2Ledger = makeLedger(runDir, 'p2', T1);

    const p1Base = makeCleanPassRow({
      pass: 1,
      commit_full: H0,
      tree: T0,
      wtree: T0,
      timestamp: '2026-12-17T00:01:00Z',
      review_binding: { state: 'verified', started_at: '2026-12-17T00:00:30Z', start_wtree: T0, end_wtree: T0 },
      findings: [],
    });
    const p1Closure = makeCleanPassRow({
      pass: 1,
      commit_full: H0,
      tree: T0,
      wtree: T0,
      timestamp: '2026-12-17T00:02:00Z',
      review_binding: { state: 'verified', started_at: '2026-12-17T00:01:30Z', start_wtree: T0, end_wtree: T0 },
      findings: [{ fingerprint: 'src/worker.ts:2:old-fix', action: 'fixed' }],
    });
    const p2Clean = makeCleanPassRow({ pass: 2 });

    expect(evaluateReviewRun(makeInput([p1Base, p1Closure, p2Clean], {
      files: [p1Ledger, p2Ledger],
    }))).toEqual({ mode: 'strict' });

    const p1Conflicting = { ...p1Closure, status: 'issues_found', converged: false, findings: [{ fingerprint: 'src/worker.ts:2:old-fix', action: 'open' }] };
    expect(evaluateReviewRun(makeInput([p1Base, p1Conflicting, p2Clean], {
      files: [p1Ledger, p2Ledger],
    }))).toEqual({ refusal: 'REVIEW_EVIDENCE_AMBIGUOUS' });
  });

  test('fails closed across eligibility, summarizeReviewLoop, and stopReviewLoop on conflicting status, counters, freshness, non-canonical case, and metadata mismatches', () => {
    const baseClean = makeCleanPassRow({
      review_binding: { state: 'verified', started_at: '2026-12-17T00:04:00Z', start_wtree: T1, end_wtree: T1, branch_id: 'br-a' },
      range_base: null,
    });
    const makeSibling = (overrides: Record<string, unknown>) => makeClosureRow({
      review_binding: { state: 'verified', started_at: '2026-12-17T00:05:30Z', start_wtree: T1, end_wtree: T1, branch_id: 'br-a' },
      range_base: null,
      ...overrides,
    });

    const conflictingRows: Record<string, unknown>[] = [
      makeSibling({ status: 'issues_found', issues_found: 1, converged: false, findings: [{ fingerprint: 'src/worker.ts:12:bug', action: 'open' }] }),
      makeSibling({ status: 'issues_open' }),
      makeSibling({ status: 'passed' }),
      makeSibling({ status: 'CLEAN' }),
      makeSibling({ status: ' clean ' }),
      makeSibling({ status: undefined }),
      makeSibling({ completed: false }),
      makeSibling({ converged: false }),
      makeSibling({ issues_found: 1 }),
      makeSibling({ critical: 1, findings: [{ fingerprint: 'src/worker.ts:12:bug', severity: 'CRITICAL', action: 'fixed' }] }),
      makeSibling({ findings_open: 1 }),
      makeSibling({ unresolved: 1 }),
      makeSibling({ critical_gaps: 1 }),
      makeSibling({ issues_open: 1 }),
      makeSibling({ blocking_count: 1 }),
      makeSibling({ dirty: true }),
      makeSibling({ scope: 'fix-range' }),
      makeSibling({ scope: 'scoped' }),
      makeSibling({ read_only: true }),
      makeSibling({ review_scope: 'all' }),
      makeSibling({ via: 'review' }),
      makeSibling({ range_base: H0 }),
      makeSibling({ review_binding: { state: 'verified', started_at: '2026-12-17T00:05:30Z', start_wtree: T1, end_wtree: T1, branch_id: 'br-b' } }),
      makeSibling({ review_freshness: { status: 'UNVERIFIED', reason: 'review has unresolved findings or did not finish clean' } }),
      makeSibling({ review_freshness: { status: 'UNKNOWN' } }),
    ];

    for (const bad of conflictingRows) {
      expect(evaluateReviewRun(makeInput([baseClean, bad]))).toEqual({ refusal: 'REVIEW_EVIDENCE_AMBIGUOUS' });
      expect(evaluateReviewRun(makeInput([bad, baseClean]))).toEqual({ refusal: 'REVIEW_EVIDENCE_AMBIGUOUS' });
    }

    // Pre-dedupe keys in summarizeReviewLoop, stopReviewLoop, and dedupePassRows never overwrite conflicting rows sharing empty/identical finding IDs or started_at.
    const sameIdOpen = makeCleanPassRow({ status: 'issues_found', converged: false, findings: [{ fingerprint: 'src/w.ts:1:bug', action: 'open' }] });
    const sameIdFixed = makeClosureRow({ findings: [{ fingerprint: 'src/w.ts:1:bug', action: 'fixed' }] });
    expect(summarizeReviewLoop([sameIdOpen, sameIdFixed], SINCE).passes).toBe(2);
    expect(stopReviewLoop([sameIdOpen, sameIdFixed], SINCE).passes).toBe(2);
    expect(evaluateReviewRun(makeInput([sameIdOpen, sameIdFixed]))).toEqual({ refusal: 'REVIEW_EVIDENCE_AMBIGUOUS' });

    const scopedEmpty = makeCleanPassRow({ scope: 'scoped', findings: [] });
    const dirtyEmpty = makeCleanPassRow({ dirty: true, findings: [] });
    const diffBranchEmpty = makeCleanPassRow({ review_binding: { state: 'verified', started_at: '2026-12-17T00:05:00Z', start_wtree: T1, end_wtree: T1, branch_id: 'br-other' }, findings: [] });
    const counterEmpty = makeCleanPassRow({ issues_found: 1, findings: [] });
    const unverifiedFreshEmpty = makeCleanPassRow({ review_freshness: { status: 'UNVERIFIED', reason: 'open' }, findings: [] });
    const startWtreeMismatch = makeCleanPassRow({ review_binding: { state: 'verified', started_at: '2026-12-17T00:05:00Z', start_wtree: T2, end_wtree: T1, branch_id: 'br-a' }, findings: [] });
    for (const badEmpty of [scopedEmpty, dirtyEmpty, diffBranchEmpty, counterEmpty, unverifiedFreshEmpty, startWtreeMismatch]) {
      expect(summarizeReviewLoop([baseClean, badEmpty], SINCE).passes).toBe(2);
      expect(stopReviewLoop([baseClean, badEmpty], SINCE).passes).toBe(2);
    }

    // Two conflicting rows sharing identical started_at with different findings stay distinct in dedupePassRows.
    const sameStartConflict = makeCleanPassRow({ findings: [{ fingerprint: 'src/w.ts:9:open', action: 'open' }] });
    expect(evaluateReviewRun(makeInput([makeCleanPassRow(), sameStartConflict]))).toEqual({ refusal: 'REVIEW_EVIDENCE_AMBIGUOUS' });
  });

  test('fails closed on unresolved, action-less blocking/CRITICAL, empty-string, non-canonical case, gate, autoplan-disposition, mixed-freshness, or cross-action collisions', () => {
    const baseClean = makeCleanPassRow();

    const badFindingRows: Record<string, unknown>[] = [
      makeClosureRow({ findings: [{ fingerprint: 'src/worker.ts:12:bug', action: 'open' }] }),
      makeClosureRow({ findings: [{ fingerprint: 'src/worker.ts:12:bug', action: 'reopened' }] }),
      makeClosureRow({ findings: [{ fingerprint: 'src/worker.ts:12:bug', action: 'FIXED' }] }),
      makeClosureRow({ findings: [{ fingerprint: 'src/worker.ts:12:bug', action: ' fixed ' }] }),
      makeClosureRow({ findings: [{ fingerprint: 'src/worker.ts:12:bug', action: '' }] }),
      makeClosureRow({ findings: [{ fingerprint: 'src/worker.ts:12:bug', action: 'fixed', status: '' }] }),
      makeClosureRow({ findings: [{ fingerprint: 'src/worker.ts:12:bug', action: 'fixed', disposition: '' }] }),
      makeClosureRow({ findings: [{ fingerprint: 'src/worker.ts:12:bug', action: 'fixed', status: '   ' }] }),
      makeClosureRow({ findings: [{ fingerprint: 'src/worker.ts:12:bug', status: 'open' }] }),
      makeClosureRow({ findings: [{ fingerprint: 'src/worker.ts:12:bug', status: 'RESOLVED' }] }),
      makeClosureRow({ findings: [{ fingerprint: 'src/worker.ts:12:bug', status: 'verified_closed' }] }),
      makeClosureRow({ findings: [{ fingerprint: 'src/worker.ts:12:bug', status: 'reopened' }] }),
      makeClosureRow({ findings: [{ fingerprint: 'src/worker.ts:12:bug', status: 'new_regression' }] }),
      makeClosureRow({ findings: [{ fingerprint: 'src/worker.ts:12:bug', disposition: 'open' }] }),
      makeClosureRow({ findings: [{ fingerprint: 'src/worker.ts:12:bug', disposition: 'FIXED' }] }),
      makeClosureRow({ findings: [{ fingerprint: 'src/worker.ts:12:bug', disposition: 'accepted' }] }),
      makeClosureRow({ findings: [{ fingerprint: 'src/worker.ts:12:bug', disposition: 'partially_accepted' }] }),
      makeClosureRow({ findings: [{ fingerprint: 'src/worker.ts:12:bug', disposition: 'rejected' }] }),
      makeClosureRow({ findings: [{ fingerprint: 'src/worker.ts:12:bug', severity: 'CRITICAL', blocking: true, status: 'resolved' }] }),
      makeClosureRow({ findings: [{ fingerprint: 'src/worker.ts:12:bug', severity: 'high', blocking: true, disposition: 'fixed' }] }),
      makeClosureRow({ findings: [{ fingerprint: 'src/worker.ts:12:bug', severity: 'P0', status: 'closed' }] }),
      makeClosureRow({ findings: [{ fingerprint: 'src/worker.ts:12:bug', action: 'fixed', reopened: true }] }),
      makeClosureRow({ findings: [{ fingerprint: 'src/worker.ts:12:bug', action: 'fixed', is_regression: true }] }),
      makeClosureRow({ findings: [{ fingerprint: 'src/worker.ts:12:bug', severity: 'CRITICAL', blocking: true }] }),
      makeClosureRow({ findings: [{ fingerprint: 'src/worker.ts:12:bug', severity: 'CRITICAL', blocking: true, action: 'skipped' }] }),
      makeClosureRow({ findings: [{ fingerprint: 'src/worker.ts:12:bug', severity: 'CRITICAL', blocking: true, locus: 'diff', action: 'deferred' }] }),
      makeClosureRow({ findings: [{ fingerprint: 'src/worker.ts:12:bug', severity: 'CRITICAL', blocking: true, locus: 'outside', action: 'deferred' }] }),
      makeClosureRow({ findings: [{ fingerprint: 'src/worker.ts:12:bug', severity: 'CRITICAL', action: 'noted' }] }),
      makeClosureRow({ findings: [{ fingerprint: 'src/worker.ts:12:bug', severity: 'CRITICAL', blocking: false, action: 'noted' }] }),
      makeClosureRow({ findings: [{ fingerprint: 'src/worker.ts:12:bug', severity: 'P0', blocking: false, action: 'noted' }] }),
      makeClosureRow({ findings: [{ fingerprint: 'src/worker.ts:12:bug', severity: 'low', blocking: 'no', action: 'noted' }] }),
      makeClosureRow({ findings: [{ fingerprint: 'src/worker.ts:12:gate', gate: 'auth', gate_id: 'h1', blocking: true, action: 'kept' }] }),
      makeClosureRow({ findings: [{ fingerprint: 'src/worker.ts:12:gate', gate: 'auth', gate_id: 'h1', action: 'restored', actor: 'unattended' }] }),
      makeClosureRow({ findings: [{ fingerprint: 'src/worker.ts:12:gate', gate_id: 'h1', action: 'fixed' }] }),
      makeClosureRow({ findings: [null] }),
      makeClosureRow({ findings: [[1]] }),
      makeClosureRow({ findings: [{ action: 123 }] }),
      makeClosureRow({ findings: [{ status: true }] }),
      makeClosureRow({ findings: [{ disposition: 42 }] }),
      makeClosureRow({ findings: 'not-an-array' }),
    ];

    for (const bad of badFindingRows) {
      expect(evaluateReviewRun(makeInput([baseClean, bad]))).toEqual({ refusal: 'REVIEW_EVIDENCE_AMBIGUOUS' });
      expect(evaluateReviewRun(makeInput([bad, baseClean]))).toEqual({ refusal: 'REVIEW_EVIDENCE_AMBIGUOUS' });
    }
    expect(stopReviewLoop([baseClean, makeClosureRow({ findings: [{ fingerprint: 'a.ts:1:x', severity: 'CRITICAL', blocking: true, status: 'resolved' }] })], SINCE).passes).toBe(2);

    // Mixed review_freshness status never collapses.
    const freshCurrent = makeCleanPassRow({ review_freshness: { status: 'CURRENT', reason: 'clean' } });
    const freshStale = makeClosureRow({ review_freshness: { status: 'STALE', reason: 'moved' } });
    expect(evaluateReviewRun(makeInput([freshCurrent, freshStale]))).toEqual({ refusal: 'REVIEW_EVIDENCE_AMBIGUOUS' });
    expect(evaluateReviewRun(makeInput([freshCurrent, makeClosureRow()]))).toEqual({ refusal: 'REVIEW_EVIDENCE_AMBIGUOUS' });

    // exactRowDedupeKey includes item.action unconditionally so reviewRowKey and stopRowKey never drop distinct-action rows before collapseVerifiedCleanPassRows.
    const rawOpen = makeCleanPassRow({
      findings: [{ fingerprint: 'src/worker.ts:12:bug', severity: 'CRITICAL', blocking: true, action: 'open' }],
    });
    const rawFixed = makeClosureRow({
      findings: [{ fingerprint: 'src/worker.ts:12:bug', severity: 'CRITICAL', blocking: true, action: 'fixed' }],
    });
    expect(summarizeReviewLoop([rawOpen, rawFixed], SINCE).passes).toBe(2);
    expect(stopReviewLoop([rawOpen, rawFixed], SINCE).passes).toBe(2);
    expect(evaluateReviewRun(makeInput([rawOpen, rawFixed]))).toEqual({ refusal: 'REVIEW_EVIDENCE_AMBIGUOUS' });

    const gateKept = makeCleanPassRow({
      review_freshness: { status: 'CURRENT', reason: 'clean' },
      findings: [{ fingerprint: 'src/gate.ts:1:auth', gate: 'auth', gate_id: 'g1', actor: 'interactive', action: 'kept' }],
    });
    const gateRestored = makeClosureRow({
      review_freshness: { status: 'CURRENT', reason: 'clean' },
      findings: [{ fingerprint: 'src/gate.ts:1:auth', gate: 'auth', gate_id: 'g1', actor: 'interactive', action: 'restored' }],
    });
    expect(summarizeReviewLoop([gateKept, gateRestored], SINCE).passes).toBe(2);
    expect(stopReviewLoop([gateKept, gateRestored], SINCE).passes).toBe(2);
    expect(evaluateReviewRun(makeInput([gateKept, gateRestored]))).toEqual({ refusal: 'REVIEW_EVIDENCE_AMBIGUOUS' });

    const outDeferred = makeCleanPassRow({
      review_freshness: { status: 'CURRENT', reason: 'clean' },
      findings: [{ fingerprint: 'README.md:1:doc', severity: 'CRITICAL', blocking: true, locus: 'outside', action: 'deferred' }],
    });
    const outFixed = makeClosureRow({
      review_freshness: { status: 'CURRENT', reason: 'clean' },
      findings: [{ fingerprint: 'README.md:1:doc', severity: 'CRITICAL', blocking: true, locus: 'outside', action: 'fixed' }],
    });
    expect(summarizeReviewLoop([outDeferred, outFixed], SINCE)).toMatchObject({ passes: 2, deferred: 1 });
    expect(stopReviewLoop([outDeferred, outFixed], SINCE)).toMatchObject({ passes: 2, deferred: 1 });
  });

  test('fails closed with REVIEW_EVIDENCE_AMBIGUOUS on different commit_full, short-only commit, different tree, or unverified bindings', () => {
    const baseClean = makeCleanPassRow();

    const diffHead = makeClosureRow({ commit_full: H2 });
    expect(evaluateReviewRun(makeInput([baseClean, diffHead]))).toEqual({ refusal: 'REVIEW_EVIDENCE_AMBIGUOUS' });

    const shortCommitA = makeCleanPassRow({ commit_full: undefined, commit: 'aaaaaaa' });
    const shortCommitB = makeClosureRow({ commit_full: undefined, commit: 'aaaaaaa' });
    expect(evaluateReviewRun(makeInput([shortCommitA, shortCommitB]))).toEqual({ refusal: 'REVIEW_EVIDENCE_AMBIGUOUS' });

    const diffTree = makeClosureRow({
      tree: T2,
      wtree: T2,
      review_binding: { state: 'verified', started_at: '2026-12-17T00:05:30Z', start_wtree: T2, end_wtree: T2 },
    });
    expect(evaluateReviewRun(makeInput([baseClean, diffTree]))).toEqual({ refusal: 'REVIEW_EVIDENCE_AMBIGUOUS' });

    const badBindingRows: Record<string, unknown>[] = [
      makeClosureRow({ review_binding: { state: 'incomplete', started_at: '2026-12-17T00:05:30Z', start_wtree: T1, end_wtree: T1 } }),
      makeClosureRow({ review_binding: { state: 'changed', started_at: '2026-12-17T00:05:30Z', start_wtree: T1, end_wtree: T2 } }),
      makeClosureRow({ review_binding: { state: 'fix-range', started_at: '2026-12-17T00:05:30Z', range_start_wtree: T1, range_end_wtree: T1 } }),
      makeClosureRow({ wtree: T2 }),
      makeClosureRow({ wtree: undefined }),
      makeClosureRow({ review_binding: { state: 'verified', started_at: '2026-12-17T00:05:30Z', start_wtree: T2, end_wtree: T1 } }),
      makeClosureRow({ review_binding: { state: 'verified', started_at: '2026-12-17T00:05:30Z', start_wtree: T1, end_wtree: T2 } }),
    ];

    for (const bad of badBindingRows) {
      expect(evaluateReviewRun(makeInput([baseClean, bad]))).toEqual({ refusal: 'REVIEW_EVIDENCE_AMBIGUOUS' });
      expect(evaluateReviewRun(makeInput([bad, baseClean]))).toEqual({ refusal: 'REVIEW_EVIDENCE_AMBIGUOUS' });
    }

    const closureClean = makeClosureRow();
    expect(evaluateReviewRun(makeInput([baseClean, closureClean, diffHead]))).toEqual({ refusal: 'REVIEW_EVIDENCE_AMBIGUOUS' });
  });
});

describe.skipIf(process.platform === 'win32')('CLI end-to-end: same-pass closure dedupe across gstack-review-log, gstack-review-read, gstack-review-scope, and branch round ledger', () => {
  test('base derived clean pass + inline closure row collapses cleanly with passes=1, rounds=1, zero phantom receipt rounds, and open rows fail closed', () => {
    const repo = makeFixtureRepo({
      policy: {
        ...DEFAULT_POLICY,
        merge: 'direct',
        release_tool: null,
        release_outputs: [],
        min_gstack_version: MERGE_KEY_VERSION,
        changelog_fragments: { dir: 'changelog.d', required_checks: ['unit-tests'] },
      },
    });
    repos.push(repo);
    Object.assign(repo.env, { GSTACK_MODEL_FAMILY: 'google', GSTACK_SESSION_KIND: 'spawned' });
    const { git, work, root } = repo;
    fs.mkdirSync(path.join(work, 'changelog.d'), { recursive: true });
    fs.writeFileSync(path.join(work, 'changelog.d', 'README.md'), '# changelog\n');
    fs.writeFileSync(path.join(work, 'worker.ts'), 'export const size = 1;\n');
    git('add', '.');
    git('commit', '-qm', 'base');
    git('push', '-q', 'origin', 'main');

    git('checkout', '-qb', 'feat/closure-dedupe');
    fs.writeFileSync(path.join(work, 'changelog.d', 'feat-closure-dedupe.md'), 'Update worker size.\n');
    fs.writeFileSync(path.join(work, 'worker.ts'), 'export const size = 2;\n');
    git('add', '.');
    git('commit', '-qm', 'update size');
    git('push', '-qu', 'origin', 'feat/closure-dedupe');

    const head = git('rev-parse', 'HEAD');
    const tree = git('rev-parse', 'HEAD^{tree}');
    const since = new Date(Date.now() - 1000).toISOString();
    const emptyJudged = path.join(root, 'judged.jsonl');
    fs.writeFileSync(emptyJudged, '');

    const call = (tool: string, ...args: string[]) => runBin(repo, `gstack-${tool}`, args);
    const start1 = call('review-log', '--start', 'review');
    expect(start1.status, start1.err).toBe(0);
    const fin1 = call('review-log', '--finish', start1.out.trim(), '--findings', emptyJudged, JSON.stringify({
      skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', completed: true, converged: true, findings: [],
    }));
    expect(fin1.status, fin1.err).toBe(0);

    // Valid verified-clean closure follow-up row with fixed + non-blocking noted findings collapses cleanly end-to-end.
    const start2 = call('review-log', '--start', 'review');
    expect(start2.status, start2.err).toBe(0);
    const fin2 = call('review-log', '--finish', start2.out.trim(), JSON.stringify({
      skill: 'review', via: 'ship', pass: 1, status: 'clean', issues_found: 0, critical: 0, review_scope: 'frozen', completed: true, converged: true,
      findings: [
        { fingerprint: 'worker.ts:1:prior-fix', severity: 'high', action: 'fixed' },
        { fingerprint: 'worker.ts:2:note-fix', severity: 'INFORMATIONAL', blocking: false, action: 'noted' },
      ],
    }));
    expect(fin2.status, fin2.err).toBe(0);

    const readRes = call('review-read');
    expect(readRes.status, readRes.err).toBe(0);
    const readRows = readRes.out.split('---CONFIG---')[0]!.trim().split('\n').map(l => JSON.parse(l));
    expect(readRows).toHaveLength(2);
    expect(readRows.every(r => r.review_freshness?.status === 'CURRENT')).toBe(true);

    const summaryRes = call('review-scope', 'summary', '--base', 'main', '--since', since, '--no-ledger', '--json');
    expect(summaryRes.status, summaryRes.err + summaryRes.out).toBe(0);
    expect(summaryRes.err).toContain('REVIEW_ELIGIBILITY: mode=strict');
    const summary = JSON.parse(summaryRes.out);
    expect(summary.passes).toBe(1);
    expect(summary.rounds).toBe(1);
    expect(summary.fixed).toBe(1);
    expect(summary.noted).toBe(1);

    // recordBranchReceiptRounds sees 1 real review-log round and appends 0 phantom receipt rounds.
    const persisted = recordBranchReceiptRounds(work, repo.env, { run: 'ship-1', head, tree, passes: summary.passes, base: 'main' });
    expect(persisted).toEqual({ ok: true });
    const roundSummary = readBranchRoundSummary(work, repo.env, { base: 'main' });
    expect(roundSummary?.rounds).toBe(1);
    expect(roundSummary?.records.filter(r => r.source === 'receipt')).toHaveLength(0);

    // Directly appended raw row carrying an open finding fails closed across review-read, review-scope, stopReviewLoop, and eligibility.
    const slugRes = call('slug', '--get', 'REPO_SLUG');
    const slug = slugRes.out.trim();
    const reviewLogFile = path.join(repo.env.GSTACK_HOME!, 'projects', slug, 'feat-closure-dedupe-reviews.jsonl');
    const badDiskRow = {
      ...readRows[1],
      timestamp: new Date(Date.now() + 1000).toISOString(),
      review_binding: { ...readRows[1].review_binding, started_at: new Date(Date.now() + 500).toISOString() },
      findings: [{ fingerprint: 'worker.ts:9:open-bug', severity: 'high', action: 'open' }],
    };
    fs.appendFileSync(reviewLogFile, JSON.stringify(badDiskRow) + '\n');
    const readAfterBad = call('review-read');
    expect(readAfterBad.status, readAfterBad.err).toBe(0);
    const rowsAfterBad = readAfterBad.out.split('---CONFIG---')[0]!.trim().split('\n').map(l => JSON.parse(l));
    expect(rowsAfterBad[2].review_freshness.status).toBe('UNVERIFIED');
    const scopeAfterBad = call('review-scope', 'summary', '--base', 'main', '--since', since, '--no-ledger', '--json');
    expect(scopeAfterBad.status, scopeAfterBad.err).toBe(0);
    const badSummary = JSON.parse(scopeAfterBad.out);
    expect(badSummary.passes).toBe(3);
    expect(badSummary.rounds).toBe(3);
    expect(stopReviewLoop(rowsAfterBad, since).passes).toBe(3);
    expect(evaluateReviewRun(makeInput(rowsAfterBad, {
      summary: { ...badSummary, review_complete: true, review_tree: `${tree} ${fs.realpathSync(work)}` },
    }))).toEqual({ refusal: 'REVIEW_EVIDENCE_AMBIGUOUS' });
  }, 60_000);
});
