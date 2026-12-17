/**
 * Regression tests for whole-PR pass recognition in `clearByReview` (`lib/review-trailer-clearing.ts`).
 * Verifies that verified-clean whole-PR passes clear prior-commit open blockers even when `range_base`
 * is recorded (via `diff_base === mergeBase`, `range_base === mergeBase`, or `review_scope === 'all'`
 * with no narrower `diff_base`), while partial or scoped ranges fail closed.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';

setDefaultTimeout(30_000);
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { clearByReview } from '../lib/review-trailer-clearing';

const ownedDirs: string[] = [];
afterEach(() => {
  for (const dir of ownedDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): string {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 15_000,
    env: {
      PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_TERMINAL_PROMPT: '0',
    },
  });
  expect(res.status, res.stderr).toBe(0);
  return res.stdout.trim();
}

function mkFixtureRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-whole-pr-clearing-'));
  ownedDirs.push(dir);
  git(dir, ['init', '-b', 'main']);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'app.ts'), 'export const value = 1;\nexport const other = 1;\n');
  fs.writeFileSync(path.join(dir, 'src', 'base.ts'), 'export const baseVal = 1;\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'base commit']);
  const mergeBase = git(dir, ['rev-parse', 'HEAD']);

  git(dir, ['checkout', '-b', 'feat/whole-pr-clearing']);
  fs.writeFileSync(path.join(dir, 'src', 'app.ts'), 'export const value = 2;\nexport const other = 1;\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'introduce issue on branch']);
  const h1 = git(dir, ['rev-parse', 'HEAD']);
  const t1 = git(dir, ['rev-parse', 'HEAD^{tree}']);

  fs.writeFileSync(path.join(dir, 'src', 'app.ts'), 'export const value = 42;\nexport const other = 1;\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'fix prior finding']);
  const h2 = git(dir, ['rev-parse', 'HEAD']);
  const t2 = git(dir, ['rev-parse', 'HEAD^{tree}']);

  return { dir, mergeBase, h1, t1, h2, t2 };
}

function mkOpenRow(h1: string, t1: string) {
  return {
    skill: 'review',
    via: 'ship',
    pass: 1,
    status: 'issues_found',
    completed: true,
    converged: false,
    timestamp: '2026-12-16T23:00:00Z',
    commit_full: h1,
    tree: t1,
    review_scope: 'frozen',
    review_binding: { state: 'verified', started_at: '2026-12-16T22:59:00Z', start_wtree: t1, end_wtree: t1 },
    findings: [
      {
        fingerprint: 'src/app.ts:1:wrong-value',
        ledger_id: 'p1/specialist#1',
        severity: 'high',
        blocking: true,
        action: 'open',
      },
    ],
  };
}

function mkCleanRow(commit: string, tree: string, overrides: Record<string, unknown> = {}) {
  return {
    skill: 'review',
    via: 'ship',
    pass: 2,
    status: 'clean',
    issues_found: 0,
    critical: 0,
    completed: true,
    converged: true,
    timestamp: '2026-12-17T00:05:00Z',
    commit_full: commit,
    tree,
    review_scope: 'frozen',
    review_binding: { state: 'verified', started_at: '2026-12-17T00:04:00Z', start_wtree: tree, end_wtree: tree },
    findings: [],
    ...overrides,
  };
}

const OPEN = [{ id: 'p1/specialist#1', fingerprint: 'src/app.ts:1:wrong-value' }];

describe('clearByReview whole-PR pass recognition', () => {
  test('positive: clears prior-commit open blocker when diff_base === mergeBase, range_base === mergeBase, or review_scope === all without narrower diff_base', () => {
    const f = mkFixtureRepo();
    const openRow = mkOpenRow(f.h1, f.t1);

    // 1. Explicit diff_base === mergeBase with non-null branch range_base (frozen scope)
    const withDiffBase = mkCleanRow(f.h2, f.t2, { range_base: f.h1, diff_base: f.mergeBase });
    expect(clearByReview(f.dir, { head: f.h2, baseRef: 'main', rows: [openRow, withDiffBase], open: OPEN })).toEqual([
      { id: 'p1/specialist#1', commit: f.h2, review: f.h2 },
    ]);

    // 2. range_base itself equals mergeBase (no explicit diff_base)
    const rangeIsMergeBase = mkCleanRow(f.h2, f.t2, { range_base: f.mergeBase });
    expect(clearByReview(f.dir, { head: f.h2, baseRef: 'main', rows: [openRow, rangeIsMergeBase], open: OPEN })).toEqual([
      { id: 'p1/specialist#1', commit: f.h2, review: f.h2 },
    ]);

    // 3. Explicit whole-PR review_scope === 'all' with non-null range_base and no narrower diff_base
    const scopeAll = mkCleanRow(f.h2, f.t2, { range_base: f.h1, review_scope: 'all' });
    expect(clearByReview(f.dir, { head: f.h2, baseRef: 'main', rows: [openRow, scopeAll], open: OPEN })).toEqual([
      { id: 'p1/specialist#1', commit: f.h2, review: f.h2 },
    ]);
  });

  test('positive: clears across a subsequent follow-up commit when diff_base === mergeBase even if range_base equals the fix commit', () => {
    const f = mkFixtureRepo();
    fs.writeFileSync(path.join(f.dir, 'src', 'other.ts'), 'export const extra = 1;\n');
    git(f.dir, ['add', '.']);
    git(f.dir, ['commit', '-m', 'second unrelated commit on another file']);
    const h3 = git(f.dir, ['rev-parse', 'HEAD']);
    const t3 = git(f.dir, ['rev-parse', 'HEAD^{tree}']);

    const openRow = mkOpenRow(f.h1, f.t1);
    const wholePass = mkCleanRow(h3, t3, { pass: 3, range_base: f.h2, diff_base: f.mergeBase });
    expect(clearByReview(f.dir, { head: h3, baseRef: 'main', rows: [openRow, wholePass], open: OPEN })).toEqual([
      { id: 'p1/specialist#1', commit: f.h2, review: h3 },
    ]);

    // Without diff_base proving mergeBase..h3, range_base === fix still fails closed even under review_scope === 'all'.
    const noDiffBase = mkCleanRow(h3, t3, { pass: 3, range_base: f.h2, review_scope: 'all' });
    expect(clearByReview(f.dir, { head: h3, baseRef: 'main', rows: [openRow, noDiffBase], open: OPEN })).toEqual([]);
  });

  test('positive + negative: post-review base merge accepts prior merge-base diff_base, rejects unmerged future base commit', () => {
    const f = mkFixtureRepo();
    // Advance main on an unrelated file, then merge main into the feature branch after h2.
    git(f.dir, ['checkout', 'main']);
    fs.writeFileSync(path.join(f.dir, 'src', 'base.ts'), 'export const baseVal = 2;\n');
    git(f.dir, ['add', '.']);
    git(f.dir, ['commit', '-m', 'advance main']);
    const m2 = git(f.dir, ['rev-parse', 'HEAD']);

    git(f.dir, ['checkout', 'feat/whole-pr-clearing']);
    git(f.dir, ['merge', '--no-edit', 'main']);
    const h3 = git(f.dir, ['rev-parse', 'HEAD']);

    const openRow = mkOpenRow(f.h1, f.t1);
    // Review at h2 used f.mergeBase (ancestor of both current merge-base m2 and review commit h2) -> clears.
    const validAfterBaseMerge = mkCleanRow(f.h2, f.t2, { range_base: f.h1, diff_base: f.mergeBase });
    expect(clearByReview(f.dir, { head: h3, baseRef: 'main', rows: [openRow, validAfterBaseMerge], open: OPEN })).toEqual([
      { id: 'p1/specialist#1', commit: f.h2, review: f.h2 },
    ]);

    // Review at h2 claiming diff_base = m2 (not an ancestor of h2) -> fails closed.
    const futureBaseRef = mkCleanRow(f.h2, f.t2, { range_base: f.h1, diff_base: m2 });
    expect(clearByReview(f.dir, { head: h3, baseRef: 'main', rows: [openRow, futureBaseRef], open: OPEN })).toEqual([]);
  });

  test('negative: partial diff_base, scoped review_scope, and branch range_base fail closed', () => {
    const f = mkFixtureRepo();
    const openRow = mkOpenRow(f.h1, f.t1);
    const cases: Array<[string, Record<string, unknown>]> = [
      ['partial diff_base under review_scope=all', { review_scope: 'all', range_base: f.h1, diff_base: f.h1 }],
      ['partial diff_base with null range_base', { review_scope: 'frozen', range_base: null, diff_base: f.h1 }],
      ['branch range_base under review_scope=frozen', { review_scope: 'frozen', range_base: f.h1 }],
      ['branch range_base under review_scope=diff-plus-blocking', { review_scope: 'diff-plus-blocking', range_base: f.h1 }],
      ['branch range_base under review_scope=scoped', { review_scope: 'scoped', range_base: f.h1 }],
      ['null range_base under review_scope=scoped', { review_scope: 'scoped', range_base: null }],
      ['mergeBase diff_base under review_scope=scoped', { review_scope: 'scoped', range_base: f.h1, diff_base: f.mergeBase }],
      ['scope=scoped even with mergeBase diff_base', { scope: 'scoped', review_scope: 'all', range_base: f.h1, diff_base: f.mergeBase }],
      ['scope=fix-range even with mergeBase diff_base', { scope: 'fix-range', review_scope: 'all', range_base: f.h1, diff_base: f.mergeBase }],
      ['unresolvable diff_base with null range_base', { review_scope: 'all', range_base: null, diff_base: 'not-a-commit' }],
      ['flag-like diff_base with review_scope=all', { review_scope: 'all', range_base: f.h1, diff_base: '--all' }],
      ['non-string diff_base (number)', { review_scope: 'all', range_base: null, diff_base: 123 }],
      ['non-string diff_base (empty array)', { review_scope: 'all', range_base: null, diff_base: [] }],
      ['unresolvable range_base even with valid diff_base', { review_scope: 'frozen', range_base: 'not-a-commit', diff_base: f.mergeBase }],
      ['range_base equals fix commit with review_scope=all and no diff_base', { review_scope: 'all', range_base: f.h2 }],
    ];

    for (const [label, overrides] of cases) {
      const candidate = mkCleanRow(f.h2, f.t2, overrides);
      expect(
        clearByReview(f.dir, { head: f.h2, baseRef: 'main', rows: [openRow, candidate], open: OPEN }),
        label,
      ).toEqual([]);
    }
  });

  test('negative: pre-merge-base ancestor diff_base/range_base that cancels a branch change fails closed', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-whole-pr-ancestor-'));
    ownedDirs.push(dir);
    git(dir, ['init', '-b', 'main']);
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'app.ts'), 'export const value = 1;\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'ancestor A with value = 1']);
    const ancestorA = git(dir, ['rev-parse', 'HEAD']);

    fs.writeFileSync(path.join(dir, 'src', 'app.ts'), 'export const value = 2;\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'merge-base B with value = 2']);
    const mergeBaseB = git(dir, ['rev-parse', 'HEAD']);

    git(dir, ['checkout', '-b', 'feat/ancestor-cancel']);
    fs.writeFileSync(path.join(dir, 'src', 'app.ts'), 'export const value = 3;\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'branch introduces value = 3']);
    const h1 = git(dir, ['rev-parse', 'HEAD']);
    const t1 = git(dir, ['rev-parse', 'HEAD^{tree}']);

    // Reverts value to 1 (matching ancestor A, so git diff A..h2 is empty while git diff B..h2 still diverges!).
    fs.writeFileSync(path.join(dir, 'src', 'app.ts'), 'export const value = 1;\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'change value back to ancestor A value']);
    const h2 = git(dir, ['rev-parse', 'HEAD']);
    const t2 = git(dir, ['rev-parse', 'HEAD^{tree}']);

    const openRow = mkOpenRow(h1, t1);
    const ancestorCases: Array<[string, Record<string, unknown>]> = [
      ['ancestor diff_base with branch range_base', { range_base: h1, diff_base: ancestorA }],
      ['ancestor diff_base with null range_base', { range_base: null, diff_base: ancestorA }],
      ['ancestor diff_base with review_scope=all', { review_scope: 'all', range_base: h1, diff_base: ancestorA }],
      ['ancestor range_base under frozen scope', { review_scope: 'frozen', range_base: ancestorA }],
    ];
    for (const [label, overrides] of ancestorCases) {
      const row = mkCleanRow(h2, t2, overrides);
      expect(
        clearByReview(dir, { head: h2, baseRef: 'main', rows: [openRow, row], open: OPEN }),
        label,
      ).toEqual([]);
    }

    // Positive control: exact merge-base B clears because git diff B..h2 actually shows the branch change.
    const exactBase = mkCleanRow(h2, t2, { range_base: h1, diff_base: mergeBaseB });
    expect(clearByReview(dir, { head: h2, baseRef: 'main', rows: [openRow, exactBase], open: OPEN })).toEqual([
      { id: 'p1/specialist#1', commit: h2, review: h2 },
    ]);
  });

  test('negative: untouched finding line still fails closed even on a whole-PR diff_base pass', () => {
    const f = mkFixtureRepo();
    const otherLineOpen = {
      ...mkOpenRow(f.h1, f.t1),
      findings: [
        {
          fingerprint: 'src/app.ts:2:untouched-line',
          ledger_id: 'p1/specialist#2',
          severity: 'high',
          blocking: true,
          action: 'open',
        },
      ],
    };
    const wholePass = mkCleanRow(f.h2, f.t2, { range_base: f.h1, diff_base: f.mergeBase });
    expect(
      clearByReview(f.dir, {
        head: f.h2,
        baseRef: 'main',
        rows: [otherLineOpen, wholePass],
        open: [{ id: 'p1/specialist#2', fingerprint: 'src/app.ts:2:untouched-line' }],
      }),
    ).toEqual([]);
  });
});
