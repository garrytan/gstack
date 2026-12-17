import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { dedupePassRows, evaluateReviewRun } from '../lib/review-eligibility';
import type { ReviewLoopSummary } from '../lib/review-scope';

const H0 = '0'.repeat(40);
const H1 = 'a'.repeat(40);
const H2 = 'b'.repeat(40);
const T0 = '9'.repeat(40);
const T1 = '1'.repeat(40);
const T2 = '2'.repeat(40);
const ROOT = path.join(os.tmpdir(), 'review-eligibility-closure-dedupe');

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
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
    since: '2026-12-17T00:00:00Z',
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

describe('verified-clean same-pass closure row deduplication in review eligibility', () => {
  test('collapses a verified-clean base pass row and consistent closure follow-up row on the same (pass, commit_full, tree) and merges findings', () => {
    const baseClean = makeCleanPassRow({
      findings: [
        { fingerprint: 'src/worker.ts:4:style-note', ledger_id: 'p8/specialist#1', severity: 'low', blocking: false, action: 'noted' },
      ],
    });
    const closureRow = makeClosureRow();

    expect(evaluateReviewRun(makeInput([baseClean, closureRow]))).toEqual({ mode: 'strict' });
    expect(evaluateReviewRun(makeInput([closureRow, baseClean]))).toEqual({ mode: 'strict' });

    const collapsed = dedupePassRows([baseClean, closureRow]);
    expect(collapsed).toHaveLength(1);
    expect(collapsed[0]!.pass).toBe(8);
    expect(collapsed[0]!.findings).toEqual([
      ...(baseClean.findings as Record<string, unknown>[]),
      ...(closureRow.findings as Record<string, unknown>[]),
    ]);

    const emptyBase = makeCleanPassRow({ findings: [] });
    const collapsedEmptyBase = dedupePassRows([emptyBase, closureRow]);
    expect(collapsedEmptyBase).toHaveLength(1);
    expect(collapsedEmptyBase[0]!.findings).toEqual(closureRow.findings);

    const passedFollowUp = makeClosureRow({
      status: 'passed',
      timestamp: '2026-12-17T00:07:00Z',
      review_binding: { state: 'verified', started_at: '2026-12-17T00:06:30Z', start_wtree: T1, end_wtree: T1 },
      findings: [
        { fingerprint: 'src/worker.ts:20:cleanup', disposition: 'fixed', status: 'resolved' },
      ],
    });
    expect(evaluateReviewRun(makeInput([emptyBase, closureRow, passedFollowUp]))).toEqual({ mode: 'strict' });
    const collapsedThree = dedupePassRows([emptyBase, closureRow, passedFollowUp]);
    expect(collapsedThree).toHaveLength(1);
    expect(collapsedThree[0]!.findings).toHaveLength(2);
  });

  test('collapses earlier non-final verified-clean same-pass rows cleanly when verifying pass ledgers', () => {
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
  });

  test('fails closed with REVIEW_EVIDENCE_AMBIGUOUS on conflicting status, open counters, or non-converged rows', () => {
    const baseClean = makeCleanPassRow();

    const conflictingRows: Record<string, unknown>[] = [
      makeClosureRow({ status: 'issues_found', issues_found: 1, converged: false, findings: [{ fingerprint: 'src/worker.ts:12:bug', action: 'open' }] }),
      makeClosureRow({ status: 'issues_open' }),
      makeClosureRow({ status: undefined }),
      makeClosureRow({ completed: false }),
      makeClosureRow({ converged: false }),
      makeClosureRow({ issues_found: 1 }),
      makeClosureRow({ critical: 1, findings: [{ fingerprint: 'src/worker.ts:12:bug', severity: 'CRITICAL', action: 'fixed' }] }),
      makeClosureRow({ findings_open: 1 }),
      makeClosureRow({ unresolved: 1 }),
      makeClosureRow({ critical_gaps: 1 }),
      makeClosureRow({ review_scope: 'all' }),
    ];

    for (const bad of conflictingRows) {
      expect(evaluateReviewRun(makeInput([baseClean, bad]))).toEqual({ refusal: 'REVIEW_EVIDENCE_AMBIGUOUS' });
      expect(evaluateReviewRun(makeInput([bad, baseClean]))).toEqual({ refusal: 'REVIEW_EVIDENCE_AMBIGUOUS' });
    }
  });

  test('fails closed with REVIEW_EVIDENCE_AMBIGUOUS on open, reopened, regression, undisposed, or malformed findings', () => {
    const baseClean = makeCleanPassRow();

    const badFindingRows: Record<string, unknown>[] = [
      makeClosureRow({ findings: [{ fingerprint: 'src/worker.ts:12:bug', action: 'open' }] }),
      makeClosureRow({ findings: [{ fingerprint: 'src/worker.ts:12:bug', action: 'reopened' }] }),
      makeClosureRow({ findings: [{ fingerprint: 'src/worker.ts:12:bug', status: 'open' }] }),
      makeClosureRow({ findings: [{ fingerprint: 'src/worker.ts:12:bug', status: 'reopened' }] }),
      makeClosureRow({ findings: [{ fingerprint: 'src/worker.ts:12:bug', status: 'new_regression' }] }),
      makeClosureRow({ findings: [{ fingerprint: 'src/worker.ts:12:bug', disposition: 'open' }] }),
      makeClosureRow({ findings: [{ fingerprint: 'src/worker.ts:12:bug', action: 'fixed', reopened: true }] }),
      makeClosureRow({ findings: [{ fingerprint: 'src/worker.ts:12:bug', action: 'fixed', is_regression: true }] }),
      makeClosureRow({ findings: [{ fingerprint: 'src/worker.ts:12:bug', severity: 'CRITICAL', blocking: true }] }),
      makeClosureRow({ findings: [{ fingerprint: 'src/worker.ts:12:bug', severity: 'CRITICAL', blocking: true, action: 'noted' }] }),
      makeClosureRow({ findings: 'not-an-array' }),
    ];

    for (const bad of badFindingRows) {
      expect(evaluateReviewRun(makeInput([baseClean, bad]))).toEqual({ refusal: 'REVIEW_EVIDENCE_AMBIGUOUS' });
      expect(evaluateReviewRun(makeInput([bad, baseClean]))).toEqual({ refusal: 'REVIEW_EVIDENCE_AMBIGUOUS' });
    }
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
