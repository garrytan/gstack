/**
 * Diff-verified locus=outside deferred CRITICAL findings:
 * under frozen review scope, a placed CRITICAL finding in an untouched base file
 * is deferred rather than expanding the PR into untouched files. reviewFreshness
 * treats it as disclosed (CURRENT) only when a diff verifier confirms every path
 * on the finding has an empty PR diff against the base. Spoofed locus=outside on
 * a modified file, locus=diff/fix-range, unplaced findings, gate findings, and
 * calls without a diff verifier all stay UNVERIFIED.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  holdsOpen,
  isVerifiedOutsideDeferred,
  prOutsideDiffChecker,
  reviewFreshness,
  rulingGap,
  unresolvedFinding,
} from '../lib/review-evidence';
import {
  findingBlocks,
  isAuthorizedNonBlockingNote,
  isCatastrophicOrOneWayFinding,
} from '../lib/review-finding-state';
import { ruledOn } from '../lib/gate-dispositions';
import { classifyFindingState, isOpenByAction, isOpenFinding } from '../lib/review-finding-state';
import { cleanup, commit, makeFixtureRepo, ROOT, write, type FixtureRepo } from './helpers/pregate-fixture';

const repos: FixtureRepo[] = [];
const dirs: string[] = [];
afterEach(() => {
  while (repos.length) cleanup(repos.pop()!);
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

const W = 'a'.repeat(40);
const row = (findings: Record<string, unknown>[], extra: Record<string, unknown> = {}) => ({
  skill: 'review',
  status: 'clean',
  issues_found: 0,
  critical: 0,
  completed: true,
  converged: true,
  wtree: W,
  review_binding: { state: 'verified', start_wtree: W, end_wtree: W },
  status_source: 'claimed',
  findings,
  ...extra,
});

const outsideFinding = (overrides: Record<string, unknown> = {}) => ({
  fingerprint: 'src/untouched.ts:42:null-deref',
  path: 'src/untouched.ts',
  severity: 'CRITICAL',
  blocking: true,
  kind: 'defect',
  locus: 'outside',
  scope: 'defer',
  action: 'deferred',
  ...overrides,
});

const emptyDiffFor = (untouched: string[]) => {
  const set = new Set(untouched);
  return (p: string) => set.has(p);
};

describe('diff-verified locus=outside deferred CRITICAL findings', () => {
  test('untouched-base locus=outside deferred CRITICAL clears freshness; missing verifier fails closed', () => {
    const f = outsideFinding();
    const verifier = emptyDiffFor(['src/untouched.ts']);
    expect(isVerifiedOutsideDeferred(f, verifier)).toBe(true);
    expect(isVerifiedOutsideDeferred(f)).toBe(false);
    expect(unresolvedFinding(f, verifier)).toBe(false);
    expect(unresolvedFinding(f)).toBe(true);
    expect(holdsOpen(f, verifier)).toBe(false);
    expect(holdsOpen(f)).toBe(true);

    // Verified outside deferred clears clean row and issues_found converged row
    expect(reviewFreshness(row([f]), W, new Set(), new Set(), undefined, verifier)).toEqual({
      status: 'CURRENT',
      reason: 'completed clean pass on unchanged content',
    });
    expect(
      reviewFreshness(
        row([f], { status: 'issues_found', issues_found: 1, critical: 1 }),
        W,
        new Set(),
        new Set(),
        undefined,
        verifier,
      )?.status,
    ).toBe('CURRENT');

    // Without a diff verifier, locus=outside is never trusted blindly
    expect(reviewFreshness(row([f]), W)?.status).toBe('UNVERIFIED');
  });

  test('spoofed locus=outside on a touched file, cause in touched file, or fingerprint mismatch stay UNVERIFIED', () => {
    const verifier = emptyDiffFor(['src/untouched.ts']);
    const cases = [
      outsideFinding({ path: 'src/touched.ts', fingerprint: 'src/touched.ts:10:bug' }),
      outsideFinding({ path: undefined, fingerprint: 'src/touched.ts:10:bug' }),
      outsideFinding({ path: 'src/untouched.ts', fingerprint: 'src/touched.ts:10:bug' }),
      outsideFinding({ path: 'src/untouched.ts', cause: { path: 'src/touched.ts', line: 5 } }),
      outsideFinding({ path: '../escape.ts', fingerprint: '../escape.ts:1:bug' }),
    ];
    for (const f of cases) {
      expect(isVerifiedOutsideDeferred(f, verifier)).toBe(false);
      expect(reviewFreshness(row([f]), W, new Set(), new Set(), undefined, verifier)?.status).toBe('UNVERIFIED');
    }
  });

  test('locus=diff, locus=fix-range, unplaced, scope=fix, non-deferred, and all gate findings stay UNVERIFIED', () => {
    const verifier = emptyDiffFor(['src/untouched.ts']);
    const cases: Array<[string, Record<string, unknown>]> = [
      ['locus=diff', outsideFinding({ locus: 'diff' })],
      ['locus=fix-range', outsideFinding({ locus: 'fix-range' })],
      ['missing locus', outsideFinding({ locus: undefined })],
      ['unplaced no path or fp', { severity: 'CRITICAL', blocking: true, locus: 'outside', action: 'deferred' }],
      ['unplaced question-mark fp', { fingerprint: '?:12:bug', severity: 'CRITICAL', blocking: true, locus: 'outside', action: 'deferred' }],
      ['unplaced shared-libs fp', { fingerprint: 'shared-libs:deadbeef', severity: 'CRITICAL', blocking: true, locus: 'outside', action: 'deferred' }],
      ['scope=fix', outsideFinding({ scope: 'fix' })],
      ['missing scope', outsideFinding({ scope: undefined })],
      ['trailing whitespace path', outsideFinding({ path: 'src/untouched.ts ', fingerprint: 'src/untouched.ts :42:bug' })],
      ['leading whitespace path', outsideFinding({ path: ' src/untouched.ts', fingerprint: ' src/untouched.ts:42:bug' })],
      ['action=noted', outsideFinding({ action: 'noted' })],
      ['action=open', outsideFinding({ action: 'open' })],
      ['gate=true CRITICAL', outsideFinding({ gate: true })],
      ['gate=true INFORMATIONAL', outsideFinding({ gate: true, severity: 'INFORMATIONAL', blocking: false })],
      ['gate=RH1', outsideFinding({ gate: 'RH1', gate_id: 'g1' })],
      ['gate_id only', outsideFinding({ gate_id: 'g1' })],
    ];
    for (const [label, f] of cases) {
      expect([label, isVerifiedOutsideDeferred(f, verifier)]).toEqual([label, false]);
      expect([label, reviewFreshness(row([f]), W, new Set(), new Set(), undefined, verifier)?.status]).toEqual([label, 'UNVERIFIED']);
    }
  });

  test('stopped non-converged pass needs a ruling for diff blockers; diff-verified outside deferrals do not trigger rulingGap', () => {
    const verifier = emptyDiffFor(['src/untouched.ts']);
    const outside = outsideFinding();
    const inDiff = outsideFinding({ path: 'src/touched.ts', fingerprint: 'src/touched.ts:9:bug', locus: 'diff' });
    const stopped = row([outside, inDiff], {
      status: 'issues_found',
      issues_found: 2,
      critical: 2,
      converged: false,
      wtree: undefined,
      review_binding: { state: 'incomplete', start_wtree: W, end_wtree: W },
    });

    // Stopped pass with ONLY outside deferred and NO rulings stays UNVERIFIED (not converged)
    const stoppedOutsideOnly = row([outside], {
      status: 'issues_found',
      issues_found: 1,
      critical: 1,
      converged: false,
      wtree: undefined,
      review_binding: { state: 'incomplete', start_wtree: W, end_wtree: W },
    });
    expect(reviewFreshness(stoppedOutsideOnly, W, new Set(), new Set(), undefined, verifier)?.status).toBe('UNVERIFIED');

    // Ruling gap names only the diff blocker, not the verified outside deferral
    const gap = rulingGap(stopped, new Set(), new Set(), verifier);
    expect(gap).toContain('1 finding(s) still need an owner ruling');
    expect(gap).toContain('src/touched.ts:9:bug');
    expect(gap).not.toContain('src/untouched.ts:42:null-deref');

    // Once the diff blocker is ruled, the stopped pass clears CURRENT alongside the verified outside deferral
    expect(
      reviewFreshness(stopped, W, new Set(['src/touched.ts:9:bug']), new Set(), undefined, verifier)?.status,
    ).toBe('CURRENT');
  });

  test('prOutsideDiffChecker verifies real git diffs, untracked/staged/unstaged edits, subdirectory cwd, and nonexistent files', () => {
    const repo = makeFixtureRepo({
      prefix: 'gstack-outside-diff-',
      baseFiles: {
        'src/untouched.ts': 'export const baseVal = 1;\n',
        'src/touched.ts': 'export const orig = 1;\n',
        'src/sub/deep.ts': 'export const deep = 1;\n',
      },
    });
    repos.push(repo);
    commit(repo, { 'src/touched.ts': 'export const orig = 2;\n' }, 'modify touched.ts');

    const checker = prOutsideDiffChecker(repo.work, 'main');
    expect(checker).toBeDefined();
    expect(checker!('src/untouched.ts')).toBe(true);
    expect(checker!('src/sub/deep.ts')).toBe(true);
    expect(checker!('src/touched.ts')).toBe(false);
    expect(checker!('src/nonexistent.ts')).toBe(false);
    expect(checker!('src')).toBe(false);

    // Unstaged edit to untouched base file flips it to false
    write(repo.work, 'src/untouched.ts', 'export const baseVal = 99;\n');
    expect(prOutsideDiffChecker(repo.work, 'main')!('src/untouched.ts')).toBe(false);
    repo.git('checkout', '--', 'src/untouched.ts');

    // Staged edit to untouched base file flips it to false
    write(repo.work, 'src/untouched.ts', 'export const baseVal = 100;\n');
    repo.git('add', 'src/untouched.ts');
    expect(prOutsideDiffChecker(repo.work, 'main')!('src/untouched.ts')).toBe(false);
    repo.git('reset', '-q', 'HEAD', '--', 'src/untouched.ts');
    repo.git('checkout', '--', 'src/untouched.ts');

    // Untracked file at repo root is caught even when invoked from a subdirectory
    write(repo.work, 'src/brand-new.ts', 'export const fresh = true;\n');
    const subChecker = prOutsideDiffChecker(path.join(repo.work, 'src', 'sub'), 'main');
    expect(subChecker!('src/brand-new.ts')).toBe(false);
    expect(subChecker!('src/untouched.ts')).toBe(true);
  }, 60_000);

  test('derived row with verified outside deferral + unrelated open noncritical deferred finding stays UNVERIFIED', () => {
    const verifier = emptyDiffFor(['src/untouched.ts']);
    const derivedRow = row(
      [
        outsideFinding(),
        { fingerprint: 'src/touched.ts:5:note', path: 'src/touched.ts', severity: 'INFORMATIONAL', locus: 'diff', action: 'deferred' },
      ],
      { status: 'issues_open', status_source: 'derived', issues_found: 2, critical: 1, unresolved: 2, critical_gaps: 1, findings_open: 2 },
    );
    expect(reviewFreshness(derivedRow, W, new Set(), new Set(), undefined, verifier)?.status).toBe('UNVERIFIED');
  });

  test.skipIf(process.platform === 'win32')(
    'prOutsideDiffChecker rejects symlinks in the base tree pointing to modified targets, and gstack-review-read honors --base',
    () => {
      const repo = makeFixtureRepo({
        prefix: 'gstack-outside-symlink-',
        baseFiles: {
          'src/impl.ts': 'export const x = 1;\n',
          'src/backport-only.ts': 'export const b = 1;\n',
        },
      });
      repos.push(repo);
      // release/1.0 is branched at base (b=1); then main updates backport-only.ts (b=2) and adds symlink alias
      repo.git('checkout', '-q', 'main');
      repo.git('branch', 'release/1.0', 'main');
      repo.git('push', '-q', 'origin', 'release/1.0');
      fs.symlinkSync('impl.ts', path.join(repo.work, 'src/alias.ts'));
      write(repo.work, 'src/backport-only.ts', 'export const b = 2;\n');
      repo.git('add', 'src/alias.ts', 'src/backport-only.ts');
      repo.git('commit', '-q', '-m', 'main: add symlink alias and update backport-only');
      repo.git('push', '-q', 'origin', 'main');

      repo.git('checkout', '-q', '-b', 'backport', 'main');
      commit(repo, { 'src/impl.ts': 'export const x = 2;\n' }, 'modify symlink target');

      const checker = prOutsideDiffChecker(repo.work, 'main');
      expect(checker!('src/alias.ts')).toBe(false);
      expect(prOutsideDiffChecker(repo.work, 'main')!('src/backport-only.ts')).toBe(true);
      expect(prOutsideDiffChecker(repo.work, 'release/1.0')!('src/backport-only.ts')).toBe(false);
      // A base resolving to HEAD or the PR branch itself fails closed
      expect(prOutsideDiffChecker(repo.work, 'HEAD')).toBeUndefined();
      expect(prOutsideDiffChecker(repo.work, 'backport')).toBeUndefined();

      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-rr-base-'));
      dirs.push(home);
      const env = { ...process.env, ...repo.env, GSTACK_HOME: home, GSTACK_STATE_ROOT: home, GSTACK_SESSION_KIND: 'unattended' };
      const logBin = path.join(ROOT, 'bin', 'gstack-review-log');
      const readBin = path.join(ROOT, 'bin', 'gstack-review-read');
      const start = spawnSync(logBin, ['--start', 'review'], { cwd: repo.work, encoding: 'utf8', timeout: 60_000, env });
      expect(start.status, start.stderr).toBe(0);
      const payload = JSON.stringify({
        skill: 'review', via: 'ship', timestamp: '2026-12-04T00:00:00Z',
        status: 'clean', issues_found: 0, critical: 0, informational: 0,
        completed: true, converged: true, pass: 1, review_scope: 'frozen',
        findings: [outsideFinding({ path: 'src/backport-only.ts', fingerprint: 'src/backport-only.ts:1:bug' })],
      });
      expect(spawnSync(logBin, [payload, '--finish', start.stdout.trim()], { cwd: repo.work, encoding: 'utf8', timeout: 60_000, env }).status).toBe(0);
      const readRel = spawnSync(readBin, ['--base', 'release/1.0'], { cwd: repo.work, encoding: 'utf8', timeout: 60_000, env });
      expect(readRel.status, readRel.stderr).toBe(0);
      const rowRel = JSON.parse(readRel.stdout.split('\n---CONFIG---')[0]!.trim());
      expect(rowRel.review_freshness?.status).toBe('UNVERIFIED');
    },
    60_000,
  );

  test.skipIf(process.platform === 'win32')(
    'bin/gstack-review-read marks verified outside deferred CURRENT and spoofed outside on modified file UNVERIFIED',
    () => {
      const repo = makeFixtureRepo({
        prefix: 'gstack-review-read-outside-',
        baseFiles: {
          'src/untouched.ts': 'export const keep = 1;\n',
          'src/touched.ts': 'export const change = 1;\n',
        },
      });
      repos.push(repo);
      commit(repo, { 'src/touched.ts': 'export const change = 2;\n' }, 'feature edit');
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-rr-home-'));
      dirs.push(home);
      const env = { ...process.env, ...repo.env, GSTACK_HOME: home, GSTACK_STATE_ROOT: home, GSTACK_SESSION_KIND: 'unattended' };

      const logBin = path.join(ROOT, 'bin', 'gstack-review-log');
      const readBin = path.join(ROOT, 'bin', 'gstack-review-read');
      const logPass = (finding: Record<string, unknown>) => {
        const start = spawnSync(logBin, ['--start', 'review'], { cwd: repo.work, encoding: 'utf8', timeout: 60_000, env });
        expect(start.status, start.stderr).toBe(0);
        const token = start.stdout.trim();
        const payload = JSON.stringify({
          skill: 'review',
          via: 'ship',
          timestamp: '2026-12-04T00:00:00Z',
          status: 'clean',
          issues_found: 0,
          critical: 0,
          informational: 0,
          completed: true,
          converged: true,
          pass: 1, review_scope: 'frozen',
          findings: [finding],
        });
        const fin = spawnSync(logBin, [payload, '--finish', token], { cwd: repo.work, encoding: 'utf8', timeout: 60_000, env });
        expect(fin.status, fin.stderr).toBe(0);
      };

      logPass(outsideFinding({ path: 'src/untouched.ts', fingerprint: 'src/untouched.ts:1:preexisting' }));
      logPass(outsideFinding({ path: 'src/touched.ts', fingerprint: 'src/touched.ts:1:spoofed' }));
      // A row carrying a caller-supplied base/review_base pointing at the PR branch or HEAD cannot spoof CURRENT
      const startSpoof = spawnSync(logBin, ['--start', 'review'], { cwd: repo.work, encoding: 'utf8', timeout: 60_000, env });
      expect(startSpoof.status, startSpoof.stderr).toBe(0);
      const branchName = repo.git('branch', '--show-current').trim();
      const spoofPayload = JSON.stringify({
        skill: 'review', via: 'ship', timestamp: '2026-12-04T00:00:00Z',
        status: 'clean', issues_found: 0, critical: 0, informational: 0,
        completed: true, converged: true, pass: 2, review_scope: 'frozen',
        base: branchName, review_base: 'HEAD',
        findings: [outsideFinding({ path: 'src/touched.ts', fingerprint: 'src/touched.ts:1:base-spoof' })],
      });
      expect(spawnSync(logBin, [spoofPayload, '--finish', startSpoof.stdout.trim()], { cwd: repo.work, encoding: 'utf8', timeout: 60_000, env }).status).toBe(0);

      const read = spawnSync(readBin, [], { cwd: repo.work, encoding: 'utf8', timeout: 60_000, env });
      expect(read.status, read.stderr).toBe(0);
      const rows = read.stdout.split('\n---CONFIG---')[0]!.trim().split('\n').map(l => JSON.parse(l));
      expect(rows).toHaveLength(3);
      expect(rows[0].review_freshness?.status).toBe('CURRENT');
      expect(rows[1].review_freshness?.status).toBe('UNVERIFIED');
      expect(rows[2].review_freshness?.status).toBe('UNVERIFIED');
    },
    60_000,
  );

  test('non-frozen review_scope (row or base ship-policy.json), revision base syntax, and base-merge symlink replacement fail closed', () => {
    const repo = makeFixtureRepo({
      prefix: 'gstack-outside-policy-symlink-',
      baseFiles: {
        'src/untouched.ts': 'export const keep = 1;\n',
        'src/target.ts': 'export const target = 1;\n',
        'src/becomes-link.ts': 'export const orig = 1;\n',
      },
    });
    repos.push(repo);
    const rev1 = commit(repo, { 'src/target.ts': 'export const target = 2;\n' }, 'feature edit');

    // Row with non-frozen review_scope never clears deferred outside CRITICAL
    const verifier = emptyDiffFor(['src/untouched.ts']);
    const f = outsideFinding();
    expect(reviewFreshness(row([f], { review_scope: 'diff-plus-blocking' }), W, new Set(), new Set(), undefined, verifier)?.status).toBe('UNVERIFIED');
    expect(reviewFreshness(row([f], { review_scope: 'all' }), W, new Set(), new Set(), undefined, verifier)?.status).toBe('UNVERIFIED');

    // Revision syntax, raw commit SHAs, and refs/ paths are rejected as base
    const mainSha = repo.git('rev-parse', 'origin/main').trim();
    for (const badBase of ['HEAD', 'HEAD~1', 'HEAD^', '@{-1}', '-', 'refs/heads/main', mainSha]) {
      expect(prOutsideDiffChecker(repo.work, badBase)).toBeUndefined();
    }

    // Clean base merge that replaces a regular file with a symlink to a PR-modified file fails the historical snapshot check
    if (process.platform !== 'win32') {
      repo.git('checkout', '-q', 'main');
      fs.rmSync(path.join(repo.work, 'src/becomes-link.ts'));
      fs.symlinkSync('target.ts', path.join(repo.work, 'src/becomes-link.ts'));
      repo.git('add', 'src/becomes-link.ts');
      repo.git('commit', '-qm', 'main: replace regular file with symlink');
      repo.git('push', '-q', 'origin', 'main');
      repo.git('checkout', '-q', 'feature');
      repo.git('merge', '-q', '--no-edit', 'origin/main');
      const checker = prOutsideDiffChecker(repo.work, 'main', rev1);
      expect(checker).toBeDefined();
      expect(checker!('src/untouched.ts')).toBe(true);
      expect(checker!('src/becomes-link.ts')).toBe(false);
    }

    // Non-frozen base .gstack/ship-policy.json disables outside-deferred clearance
    repo.git('checkout', '-q', 'main');
    write(repo.work, '.gstack/ship-policy.json', JSON.stringify({ review_scope: 'diff-plus-blocking' }) + '\n');
    repo.git('add', '.gstack/ship-policy.json');
    repo.git('commit', '-qm', 'main: require fixing outside blockers');
    repo.git('push', '-q', 'origin', 'main');
    repo.git('checkout', '-q', 'feature');
    expect(prOutsideDiffChecker(repo.work, 'main')).toBeUndefined();
  }, 60_000);

  test.skipIf(process.platform === 'win32')(
    'bin/gstack-review-read resolves branch.<raw-name>.gh-merge-base for slash branch names',
    () => {
      const repo = makeFixtureRepo({
        prefix: 'gstack-review-read-slash-branch-',
        baseFiles: { 'src/shared.ts': 'export const v = 0;\n' },
      });
      repos.push(repo);
      // Fork release/v1 before main updates src/shared.ts; fix/backport inherits main's edit and targets release/v1
      repo.git('checkout', '-q', 'main');
      repo.git('checkout', '-q', '-b', 'release/v1');
      repo.git('push', '-q', 'origin', 'release/v1');

      repo.git('checkout', '-q', 'main');
      write(repo.work, 'src/shared.ts', 'export const v = 1;\n');
      repo.git('commit', '-qam', 'main advances shared.ts');
      repo.git('push', '-q', 'origin', 'main');

      repo.git('checkout', '-q', '-b', 'fix/backport');
      commit(repo, { 'src/extra.ts': 'export const extra = 1;\n' }, 'backport change');
      repo.git('config', 'branch.fix/backport.gh-merge-base', 'release/v1');

      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-rr-slash-home-'));
      dirs.push(home);
      const env = { ...process.env, ...repo.env, GSTACK_HOME: home, GSTACK_STATE_ROOT: home, GSTACK_SESSION_KIND: 'unattended' };
      const logBin = path.join(ROOT, 'bin', 'gstack-review-log');
      const readBin = path.join(ROOT, 'bin', 'gstack-review-read');

      const start = spawnSync(logBin, ['--start', 'review'], { cwd: repo.work, encoding: 'utf8', timeout: 60_000, env });
      expect(start.status, start.stderr).toBe(0);
      const payload = JSON.stringify({
        skill: 'review', via: 'ship', timestamp: '2026-12-04T00:00:00Z',
        status: 'clean', issues_found: 0, critical: 0, informational: 0,
        completed: true, converged: true, pass: 1, review_scope: 'frozen',
        findings: [outsideFinding({ path: 'src/shared.ts', fingerprint: 'src/shared.ts:1:diff-vs-release' })],
      });
      expect(spawnSync(logBin, [payload, '--finish', start.stdout.trim()], { cwd: repo.work, encoding: 'utf8', timeout: 60_000, env }).status).toBe(0);

      // src/shared.ts matches origin/main, but differs against release/v1 (branch.fix/backport.gh-merge-base) -> UNVERIFIED
      const read = spawnSync(readBin, [], { cwd: repo.work, encoding: 'utf8', timeout: 60_000, env });
      expect(read.status, read.stderr).toBe(0);
      const [rowOut] = read.stdout.split('\n---CONFIG---')[0]!.trim().split('\n').map(l => JSON.parse(l));
      expect(rowOut.review_freshness?.status).toBe('UNVERIFIED');
    },
    60_000,
  );

  test('stopped derived row clears CURRENT once blockers are ruled even with informational skipped/noted findings lacking blocking: false, and non-ruled derived clearance aligns with isOpenFinding', () => {
    const verifier = emptyDiffFor(['src/untouched.ts']);
    const crit = { fingerprint: 'src/touched.ts:10:bug', path: 'src/touched.ts', severity: 'CRITICAL', blocking: true, locus: 'diff', action: 'open' };
    const infoSkipped = { fingerprint: 'src/touched.ts:20:advisory', path: 'src/touched.ts', severity: 'INFORMATIONAL', locus: 'diff', action: 'skipped' };
    const infoNoted = { fingerprint: 'src/touched.ts:30:note', path: 'src/touched.ts', severity: 'INFORMATIONAL', locus: 'diff', action: 'noted' };
    const stoppedDerived = row([crit, infoSkipped, infoNoted], {
      status: 'issues_open',
      status_source: 'derived',
      issues_found: 3,
      critical: 1,
      unresolved: 3,
      critical_gaps: 1,
      findings_open: 3,
      converged: false,
      wtree: undefined,
      review_binding: { state: 'incomplete', start_wtree: W, end_wtree: W },
    });

    // Before ruling: rulingGap names only the CRITICAL blocker, not the informational skipped/noted entries
    const gapBefore = rulingGap(stoppedDerived, new Set(), new Set(), verifier);
    expect(gapBefore).toContain('1 finding(s) still need an owner ruling');
    expect(gapBefore).toContain('src/touched.ts:10:bug');
    expect(gapBefore).not.toContain('src/touched.ts:20:advisory');
    expect(gapBefore).not.toContain('src/touched.ts:30:note');

    // After ruling the CRITICAL blocker: rulingGap is empty and reviewFreshness clears CURRENT (no stall)
    const ruled = new Set(['src/touched.ts:10:bug']);
    expect(rulingGap(stoppedDerived, ruled, new Set(), verifier)).toBeUndefined();
    expect(reviewFreshness(stoppedDerived, W, ruled, new Set(), undefined, verifier)?.status).toBe('CURRENT');

    // Ruling one blocker must NOT silence unruled HIGH deferred, disposition:'open', or status:'open' findings on a derived row
    const highOpenCases = [
      { fingerprint: 'src/touched.ts:50:high-def', path: 'src/touched.ts', severity: 'HIGH', locus: 'diff', action: 'deferred' },
      { fingerprint: 'src/touched.ts:51:disp-open', path: 'src/touched.ts', severity: 'HIGH', locus: 'diff', disposition: 'open' },
      { fingerprint: 'src/touched.ts:52:stat-open', path: 'src/touched.ts', severity: 'INFORMATIONAL', locus: 'diff', action: 'fixed', status: 'open' },
    ];
    for (const openF of highOpenCases) {
      const mixed = row([crit, openF], {
        status: 'issues_open',
        status_source: 'derived',
        issues_found: 2,
        critical: 1,
        unresolved: 2,
        critical_gaps: 1,
        findings_open: 2,
        converged: false,
        wtree: undefined,
        review_binding: { state: 'incomplete', start_wtree: W, end_wtree: W },
      });
      expect(reviewFreshness(mixed, W, ruled, new Set(), undefined, verifier)?.status).toBe('UNVERIFIED');
      expect(rulingGap(mixed, ruled, new Set(), verifier)).toContain(openF.fingerprint);
    }

    // Non-ruled derived outside-deferred clearance follows isOpenFinding (honors disposition/status)
    const resolvedByDisposition = row(
      [
        outsideFinding(),
        { fingerprint: 'src/touched.ts:40:disp', path: 'src/touched.ts', severity: 'INFORMATIONAL', locus: 'diff', action: 'deferred', disposition: 'accepted' },
        { fingerprint: 'src/touched.ts:41:stat', path: 'src/touched.ts', severity: 'INFORMATIONAL', locus: 'diff', action: 'noted', status: 'closed' },
      ],
      { status: 'issues_open', status_source: 'derived', issues_found: 3, critical: 1, unresolved: 1, critical_gaps: 1, findings_open: 1 },
    );
    expect(reviewFreshness(resolvedByDisposition, W, new Set(), new Set(), undefined, verifier)?.status).toBe('CURRENT');

    const openByStatus = row(
      [
        outsideFinding(),
        { fingerprint: 'src/touched.ts:42:still-open', path: 'src/touched.ts', severity: 'INFORMATIONAL', locus: 'diff', action: 'fixed', status: 'open' },
      ],
      { status: 'issues_open', status_source: 'derived', issues_found: 2, critical: 1, unresolved: 2, critical_gaps: 1, findings_open: 2 },
    );
    expect(reviewFreshness(openByStatus, W, new Set(), new Set(), undefined, verifier)?.status).toBe('UNVERIFIED');
  });

  test.skipIf(process.platform === 'win32')(
    'bin/gstack-review-read passes targetBase (--base and gh-merge-base) to baseMerged',
    () => {
      const repo = makeFixtureRepo({
        prefix: 'gstack-review-read-basemerged-',
        baseFiles: { 'src/app.ts': 'export const app = 1;\n', 'docs/notes.md': 'v1\n' },
      });
      repos.push(repo);
      repo.git('checkout', '-q', 'main');
      repo.git('checkout', '-q', '-b', 'release/v1');
      repo.git('push', '-q', 'origin', 'release/v1');

      // Feature branch forks off release/v1 and makes a change
      repo.git('checkout', '-q', '-b', 'fix/release-patch');
      commit(repo, { 'src/app.ts': 'export const app = 2;\n' }, 'patch app on release/v1');

      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-rr-bm-home-'));
      dirs.push(home);
      const env = { ...process.env, ...repo.env, GSTACK_HOME: home, GSTACK_STATE_ROOT: home, GSTACK_SESSION_KIND: 'unattended' };
      const logBin = path.join(ROOT, 'bin', 'gstack-review-log');
      const readBin = path.join(ROOT, 'bin', 'gstack-review-read');

      const start = spawnSync(logBin, ['--start', 'review'], { cwd: repo.work, encoding: 'utf8', timeout: 60_000, env });
      expect(start.status, start.stderr).toBe(0);
      const payload = JSON.stringify({
        skill: 'review', via: 'ship', timestamp: '2026-12-05T00:00:00Z',
        status: 'clean', issues_found: 0, critical: 0, informational: 0,
        completed: true, converged: true, pass: 1, review_scope: 'frozen', findings: [],
      });
      expect(spawnSync(logBin, [payload, '--finish', start.stdout.trim()], { cwd: repo.work, encoding: 'utf8', timeout: 60_000, env }).status).toBe(0);

      // Advance release/v1 (NOT main) on an unrelated file, then merge origin/release/v1 cleanly into fix/release-patch
      repo.git('checkout', '-q', 'release/v1');
      write(repo.work, 'docs/notes.md', 'v1.1\n');
      repo.git('commit', '-qam', 'release/v1: update notes');
      repo.git('push', '-q', 'origin', 'release/v1');
      repo.git('checkout', '-q', 'fix/release-patch');
      repo.git('merge', '-q', '--no-edit', 'origin/release/v1');

      // Explicit --base release/v1: baseMerged uses release/v1 and keeps the clean base-merge CURRENT
      const withFlag = spawnSync(readBin, ['--base', 'release/v1'], { cwd: repo.work, encoding: 'utf8', timeout: 60_000, env });
      expect(withFlag.status, withFlag.stderr).toBe(0);
      const [flagRow] = withFlag.stdout.split('\n---CONFIG---')[0]!.trim().split('\n').map(l => JSON.parse(l));
      expect(flagRow.review_freshness?.status).toBe('CURRENT');

      // branch.<raw-name>.gh-merge-base = release/v1 without --base also keeps it CURRENT
      repo.git('config', 'branch.fix/release-patch.gh-merge-base', 'release/v1');
      const withConfig = spawnSync(readBin, [], { cwd: repo.work, encoding: 'utf8', timeout: 60_000, env });
      expect(withConfig.status, withConfig.stderr).toBe(0);
      const [cfgRow] = withConfig.stdout.split('\n---CONFIG---')[0]!.trim().split('\n').map(l => JSON.parse(l));
      expect(cfgRow.review_freshness?.status).toBe('CURRENT');

      // Against main (which does not hold release/v1's commit), baseMerged rejects it as STALE
      const againstMain = spawnSync(readBin, ['--base', 'main'], { cwd: repo.work, encoding: 'utf8', timeout: 60_000, env });
      expect(againstMain.status, againstMain.stderr).toBe(0);
      const [mainRow] = againstMain.stdout.split('\n---CONFIG---')[0]!.trim().split('\n').map(l => JSON.parse(l));
      expect(mainRow.review_freshness?.status).toBe('STALE');
    },
    60_000,
  );

  test('isVerifiedOutsideDeferred honors file and cause.file alongside path and refuses tagless gate categories', () => {
    const verifier = emptyDiffFor(['src/untouched.ts']);
    // Legitimate file-keyed finding on an untouched file passes
    expect(isVerifiedOutsideDeferred({
      file: 'src/untouched.ts', action: 'deferred', locus: 'outside', scope: 'defer',
    }, verifier)).toBe(true);
    // Touched file alongside untouched fingerprint fails closed
    expect(isVerifiedOutsideDeferred({
      file: 'src/touched.ts', fingerprint: 'src/untouched.ts:1:logic', action: 'deferred', locus: 'outside', scope: 'defer',
    }, verifier)).toBe(false);
    // Touched cause.file alongside untouched path fails closed
    expect(isVerifiedOutsideDeferred({
      path: 'src/untouched.ts', cause: { file: 'src/touched.ts', line: 4 }, action: 'deferred', locus: 'outside', scope: 'defer',
    }, verifier)).toBe(false);
    // Malformed escaping file fails closed even when path is untouched
    expect(isVerifiedOutsideDeferred({
      path: 'src/untouched.ts', file: '../secret.ts', action: 'deferred', locus: 'outside', scope: 'defer',
    }, verifier)).toBe(false);
    // Tagless gate categories never outside-defer
    for (const patch of [{ category: 'gate-integrity' }, { kind: 'prereg-with-results' }, { category: 'gate' }, { fingerprint: 'src/untouched.ts:1:gate-integrity' }, { fingerprint: 'src/untouched.ts:1:prereg-with-results' }]) {
      expect(isVerifiedOutsideDeferred({
        path: 'src/untouched.ts', action: 'deferred', locus: 'outside', scope: 'defer', ...patch,
      }, verifier)).toBe(false);
    }

    // Protected blocking:false action:fixed stays open across classifyFindingState, isOpenByAction, isOpenFinding, unresolvedFinding, and reviewFreshness
    for (const f of [
      { fingerprint: 'src/a.ts:1:security', category: 'security', severity: 'CRITICAL', blocking: false, action: 'fixed' },
      { fingerprint: 'src/g.ts:1:gate-integrity', category: 'gate-integrity', severity: 'HIGH', blocking: false, action: 'fixed' },
    ]) {
      expect(classifyFindingState(f, { mode: 'disposition' }).isOpen).toBe(true);
      expect(isOpenByAction(f)).toBe(true);
      expect(isOpenFinding(f)).toBe(true);
      expect(unresolvedFinding(f)).toBe(true);
      expect(reviewFreshness({
        skill: 'review', via: 'ship', status: 'clean', commit_full: 'a'.repeat(40), tree: '1'.repeat(40), wtree: '1'.repeat(40),
        completed: true, converged: true, review_binding: { state: 'verified', start_wtree: '1'.repeat(40), end_wtree: '1'.repeat(40) },
        findings: [f],
      }, '1'.repeat(40))?.status).toBe('UNVERIFIED');
    }

    // Ordinary owner ruling clears a real non-gate finding at real HEAD, but cannot clear tagless category:gate-integrity or fingerprint-only :gate-integrity
    const realHead = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: process.cwd(), encoding: 'utf8', timeout: 30_000 }).stdout.trim();
    const mkRow = (f: Record<string, unknown>) => ({
      skill: 'review', via: 'ship', status: 'issues_found', commit_full: realHead, tree: '1'.repeat(40), wtree: '1'.repeat(40),
      completed: true, converged: false, review_binding: { state: 'verified', start_wtree: '1'.repeat(40), end_wtree: '1'.repeat(40) },
      findings: [f],
    });
    const nonGateF = { fingerprint: 'src/g.ts:1:logic', category: 'logic', severity: 'CRITICAL', action: 'open' };
    expect(ruledOn(process.cwd(), mkRow(nonGateF), [{ finding: nonGateF.fingerprint, head: realHead, reason: 'ok', by: 'owner', at: '2026-12-20T00:00:00Z', approval: 'r0' }]).map(n => n.finding)).toEqual([nonGateF.fingerprint]);
    for (const gateF of [
      { fingerprint: 'src/g.ts:1:gate-integrity', category: 'gate-integrity', severity: 'CRITICAL', action: 'open' },
      { fingerprint: 'src/g.ts:1:gate-integrity', severity: 'HIGH', action: 'open' },
    ]) {
      const gateRow = mkRow(gateF);
      expect(reviewFreshness(gateRow, '1'.repeat(40), new Set([gateF.fingerprint]))?.status).toBe('UNVERIFIED');
      expect(ruledOn(process.cwd(), gateRow, [{ finding: gateF.fingerprint, head: realHead, reason: 'ok', by: 'owner', at: '2026-12-20T00:00:00Z', approval: 'r1' }])).toEqual([]);
    }

    // p3 red-team #1/#3/#5 regressions + legitimate nonblocking positive controls
    const uncertReopened = { fingerprint: 'src/g.ts:10:logic', category: 'logic', severity: 'CRITICAL', action: 'open', reopened: true };
    const uncertContra = { fingerprint: 'src/g.ts:20:logic', category: 'logic', severity: 'HIGH', severity_tier: 'critical', stated: { blocks: 'no' }, action: 'open' };
    const uncertContraGate = { fingerprint: 'src/g.ts:30:gate', gate: 'check', gate_id: 'g1', severity: 'HIGH', severity_tier: 'critical', stated: { blocks: 'no' }, action: 'kept', actor: 'auto', disposition: 'a-123456789abc' };
    expect(ruledOn(process.cwd(), mkRow(uncertReopened), [{ finding: uncertReopened.fingerprint, head: realHead, reason: 'ok', by: 'owner', at: '2026-12-20T00:00:00Z', approval: 'r2' }])).toEqual([]);
    expect(ruledOn(process.cwd(), mkRow(uncertContra), [{ finding: uncertContra.fingerprint, head: realHead, reason: 'ok', by: 'owner', at: '2026-12-20T00:00:00Z', approval: 'r3' }])).toEqual([]);
    expect(unresolvedFinding(uncertContraGate)).toBe(true);

    const contraNoted = { severity: 'HIGH', severity_tier: 'critical', stated: { blocks: 'no' }, blocking: false, action: 'noted', category: 'logic' };
    const tier4Noted = { severity: 'HIGH', severity_tier: 'critical', blocking: false, action: 'noted', category: 'logic' };
    expect(isAuthorizedNonBlockingNote(contraNoted)).toBe(false);
    expect(findingBlocks(contraNoted)).toBe(true);
    expect(isAuthorizedNonBlockingNote(tier4Noted)).toBe(false);
    expect(findingBlocks(tier4Noted)).toBe(true);

    const strictSecRaiser = { raised_by: 'security', category: 'logic', fingerprint: 'src/auth.ts:10:logic', severity: 'CRITICAL', blocking: false, action: 'noted' };
    expect(isCatastrophicOrOneWayFinding(strictSecRaiser)).toBe(true);
    expect(isAuthorizedNonBlockingNote(strictSecRaiser)).toBe(false);
    expect(findingBlocks(strictSecRaiser)).toBe(true);

    // Positive controls: legitimate nonblocking notes stay nonblocking
    for (const ctrl of [
      { severity: 'Medium', blocking: false, action: 'noted', category: 'logic' },
      { severity: 'INFORMATIONAL', action: 'noted', category: 'logic' },
      { severity: 'CRITICAL', blocking: false, action: 'noted', category: 'logic', raised_by: 'red-team' },
    ]) {
      expect(isAuthorizedNonBlockingNote(ctrl)).toBe(true);
      expect(findingBlocks(ctrl)).toBe(false);
    }
  });
});
