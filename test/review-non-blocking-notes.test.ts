import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { readBranchRoundLedger, readBranchRoundSummary } from '../lib/branch-review-rounds';
import { mapSeverity, resolveFindingBlockingAndSeverity } from '../lib/review-convergence-approvals';
import { deriveAuthoritativeConvergenceInput } from '../lib/review-convergence-log';
import { bindReview, captureReviewStart, reviewFreshness, rulingGap, unresolvedFinding } from '../lib/review-evidence';
import { clearByReview, clearByTrailer } from '../lib/review-trailer-clearing';

const owned: string[] = [];

afterEach(() => {
  for (const dir of owned.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function git(cwd: string, args: string[], env: Record<string, string>): string {
  const res = spawnSync('git', args, { cwd, env, encoding: 'utf8', timeout: 30_000 });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
  }
  return res.stdout.trim();
}

function makeGitFixture(branch = 'feat/non-blocking-notes') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-nb-notes-'));
  owned.push(root);
  const remote = path.join(root, 'remote.git');
  const repo = path.join(root, 'repo');
  const home = path.join(root, 'home');
  const stateRoot = path.join(home, '.gstack');
  fs.mkdirSync(remote, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(stateRoot, { recursive: true });
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: home,
    GSTACK_STATE_ROOT: stateRoot,
    GSTACK_HOME: stateRoot,
    GSTACK_APPROVALS_MIRROR: '0',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'Test Author',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test Author',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  git(remote, ['init', '--bare', '-b', 'main'], env);
  git(repo, ['init', '-b', 'main'], env);
  git(repo, ['remote', 'add', 'origin', remote], env);
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const value = 1;\n');
  git(repo, ['add', '.'], env);
  git(repo, ['commit', '-m', 'init'], env);
  git(repo, ['push', '-u', 'origin', 'main'], env);
  git(repo, ['checkout', '-b', branch], env);
  fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const value = 2;\n');
  git(repo, ['add', '.'], env);
  git(repo, ['commit', '-m', 'feat: update value'], env);

  const head = () => git(repo, ['rev-parse', 'HEAD'], env);
  const tree = () => git(repo, ['rev-parse', 'HEAD^{tree}'], env);
  return { root, repo, home, stateRoot, env, branch, head, tree };
}

describe('non-blocking minor/low/advisory review note classification', () => {
  test('mapSeverity and resolveFindingBlockingAndSeverity treat minor/low/advisory notes as non-blocking while consequential and gated findings still block', () => {
    for (const raw of ['minor', 'MINOR', '[minor]', 'non_blocking', 'non-blocking', 'info', 'nit', 'informational', 'advisory']) {
      expect(mapSeverity(raw), `mapSeverity(${raw})`).toBe('advisory');
      expect(mapSeverity('high', raw), `mapSeverity tierOverride=${raw}`).toBe('advisory');
      expect(resolveFindingBlockingAndSeverity({ severity: raw }), `resolve(${raw})`).toEqual({
        isBlocking: false,
        severity: 'advisory',
      });
    }

    for (const raw of ['low', 'LOW', '[low]', 'p3', 'P3']) {
      expect(mapSeverity(raw), `mapSeverity(${raw})`).toBe('low');
      expect(resolveFindingBlockingAndSeverity({ severity: raw }), `resolve(${raw})`).toEqual({
        isBlocking: false,
        severity: 'low',
      });
    }

    // Consequential severities still block fail-closed
    expect(resolveFindingBlockingAndSeverity({ severity: 'critical' })).toEqual({ isBlocking: true, severity: 'critical' });
    expect(resolveFindingBlockingAndSeverity({ severity: 'p0', blocking: false })).toEqual({ isBlocking: true, severity: 'critical' });
    expect(resolveFindingBlockingAndSeverity({ severity: 'CRITICAL', blocking: false })).toEqual({ isBlocking: true, severity: 'high' });
    expect(resolveFindingBlockingAndSeverity({ severity: 'critical', severity_tier: 'minor' })).toEqual({ isBlocking: true, severity: 'critical' });
    expect(resolveFindingBlockingAndSeverity({ severity: 'high' })).toEqual({ isBlocking: true, severity: 'high' });
    expect(resolveFindingBlockingAndSeverity({ severity: 'p1' })).toEqual({ isBlocking: true, severity: 'high' });
    expect(resolveFindingBlockingAndSeverity({ severity: 'medium' })).toEqual({ isBlocking: true, severity: 'medium' });
    expect(resolveFindingBlockingAndSeverity({ severity: 'p2' })).toEqual({ isBlocking: true, severity: 'medium' });

    // Status/non_blocking hints cannot silently downgrade consequential high/medium defects
    expect(resolveFindingBlockingAndSeverity({ severity: 'high', status: 'noted' })).toEqual({ isBlocking: true, severity: 'high' });
    expect(resolveFindingBlockingAndSeverity({ severity: 'medium', status: 'advisory' })).toEqual({ isBlocking: true, severity: 'medium' });
    expect(resolveFindingBlockingAndSeverity({ severity: 'high', non_blocking: true })).toEqual({ isBlocking: true, severity: 'high' });
    expect(resolveFindingBlockingAndSeverity({ severity: 'medium', non_blocking: true })).toEqual({ isBlocking: true, severity: 'medium' });

    // Explicit blocking:true, malformed blocking, and gate findings ALWAYS block even on low/minor severities
    expect(resolveFindingBlockingAndSeverity({ severity: 'low', blocking: true })).toEqual({ isBlocking: true, severity: 'low' });
    expect(resolveFindingBlockingAndSeverity({ severity: 'minor', blocking: true })).toEqual({ isBlocking: true, severity: 'medium' });
    expect(resolveFindingBlockingAndSeverity({ severity: 'non_blocking', blocking: true })).toEqual({ isBlocking: true, severity: 'medium' });
    expect(resolveFindingBlockingAndSeverity({ severity: 'low', blocking: 'true' })).toEqual({ isBlocking: true, severity: 'low' });
    expect(resolveFindingBlockingAndSeverity({ severity: 'low', gate: 'RH1' })).toEqual({ isBlocking: true, severity: 'low' });
    expect(resolveFindingBlockingAndSeverity({ severity: 'minor', gate: true })).toEqual({ isBlocking: true, severity: 'medium' });
    expect(resolveFindingBlockingAndSeverity({ severity: 'minor', gate_id: 'G-1' })).toEqual({ isBlocking: true, severity: 'medium' });
    expect(resolveFindingBlockingAndSeverity({ severity: 'low', gate_id: true })).toEqual({ isBlocking: true, severity: 'low' });

    // Unknown severities still fail closed with severity: null and isBlocking: true
    expect(resolveFindingBlockingAndSeverity({ severity: 'blocker' })).toEqual({ isBlocking: true, severity: null });
    expect(resolveFindingBlockingAndSeverity({ severity: 'blocker', status: 'noted' })).toEqual({ isBlocking: true, severity: null });
  });

  test('convergence log derivation accepts recorded minor/low/non_blocking notes as advisory and fails closed on unknown severities', () => {
    const fx = makeGitFixture('feat/conv-minor-notes');
    const h1 = fx.head();
    const t1 = fx.tree();
    fs.writeFileSync(path.join(fx.repo, 'src', 'app.ts'), 'export const value = 3;\n');
    git(fx.repo, ['add', 'src/app.ts'], fx.env);
    git(fx.repo, ['commit', '-m', 'fix: resolve pass 1 blocker'], fx.env);
    const h2 = fx.head();
    const t2 = fx.tree();

    const initSummary = readBranchRoundSummary(fx.repo, fx.env, { base: 'main', pass: 2, last: 'full' });
    expect(initSummary).not.toBeNull();
    fs.mkdirSync(path.dirname(initSummary!.review_log), { recursive: true });
    const round1Row = {
      skill: 'review',
      via: 'ship',
      pass: 1,
      status: 'issues_found',
      issues_found: 2,
      critical: 0,
      completed: true,
      converged: false,
      commit_full: h1,
      tree: t1,
      wtree: t1,
      review_binding: { state: 'incomplete', start_wtree: t1, end_wtree: t1 },
      timestamp: '2026-12-16T20:00:00Z',
      findings: [
        { root_cause_id: 'rc-bug-1', fingerprint: 'src/app.ts:1:bug', severity: 'high', blocking: true, action: 'open', path: 'src/app.ts', line: 1 },
        { fingerprint: 'src/app.ts:1:minor-r1', severity: 'minor', action: 'noted', path: 'src/app.ts', line: 1 },
      ],
    };
    const round2CleanWithNotes = {
      skill: 'review',
      via: 'ship',
      pass: 2,
      status: 'clean',
      issues_found: 3,
      critical: 0,
      informational: 3,
      completed: true,
      converged: true,
      commit_full: h2,
      tree: t2,
      wtree: t2,
      review_binding: { state: 'verified', start_wtree: t2, end_wtree: t2 },
      timestamp: '2026-12-16T20:05:00Z',
      findings: [
        { root_cause_id: 'rc-bug-1', fingerprint: 'src/app.ts:1:bug', severity: 'high', blocking: true, action: 'resolved', status: 'verified_closed', path: 'src/app.ts', line: 1 },
        { fingerprint: 'src/app.ts:1:minor-note', severity: 'minor', action: 'noted', path: 'src/app.ts', line: 1 },
        { fingerprint: 'src/app.ts:1:low-note', severity: 'low', action: 'noted', path: 'src/app.ts', line: 1 },
        { fingerprint: 'src/app.ts:1:nb-note', severity: 'non_blocking', action: 'non_blocking', path: 'src/app.ts', line: 1 },
      ],
    };
    fs.writeFileSync(initSummary!.review_log, JSON.stringify(round1Row) + '\n' + JSON.stringify(round2CleanWithNotes) + '\n');
    const summary = readBranchRoundSummary(fx.repo, fx.env, { base: 'main', pass: 2, last: 'full' })!;
    const ledger = readBranchRoundLedger(summary.file, summary.revision.branch, summary.revision.slug);
    const derived = deriveAuthoritativeConvergenceInput(fx.repo, fx.env, {
      summary,
      ledger,
      base: 'main',
      persistedState: null,
      priorStopLocked: false,
    });
    expect(derived.ok).toBe(true);
    expect(derived.input).toBeDefined();
    if (derived.ok && derived.input) {
      expect(derived.input.rounds).toHaveLength(2);
      const r2 = derived.input.rounds[1]!;
      expect(r2.findings.filter(f => f.classification === 'cosmetic_advisory')).toHaveLength(3);
      expect(r2.findings.filter(f => f.classification === 'substantive_blocker' && f.status === 'open')).toHaveLength(0);
    }

    // Negative control: unknown severity without blocking:false still fails closed with unknown_blocking_severity
    const round2UnknownSev = {
      ...round2CleanWithNotes,
      status: 'issues_found',
      issues_found: 1,
      converged: false,
      review_binding: { state: 'incomplete', start_wtree: t2, end_wtree: t2 },
      findings: [
        { fingerprint: 'src/app.ts:1:weird', severity: 'mystery_tier', action: 'open', path: 'src/app.ts', line: 1 },
      ],
    };
    fs.writeFileSync(summary.review_log, JSON.stringify(round1Row) + '\n' + JSON.stringify(round2UnknownSev) + '\n');
    const badSummary = readBranchRoundSummary(fx.repo, fx.env, { base: 'main', pass: 2, last: 'full' })!;
    const bad = deriveAuthoritativeConvergenceInput(fx.repo, fx.env, {
      summary: badSummary,
      ledger: readBranchRoundLedger(badSummary.file, badSummary.revision.branch, badSummary.revision.slug),
      base: 'main',
      persistedState: null,
      priorStopLocked: false,
    });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.reason).toBe('unknown_blocking_severity');
  });

  test('reviewFreshness reads clean rows with accounted safe minor/low/non_blocking inline notes as CURRENT and keeps consequential/gated/unaccounted rows UNVERIFIED', () => {
    const w = 'a'.repeat(64);
    const mkRow = (overrides: Record<string, unknown>) => ({
      skill: 'review',
      via: 'ship',
      status: 'clean',
      status_source: 'claimed',
      issues_found: 1,
      critical: 0,
      completed: true,
      converged: true,
      wtree: w,
      review_binding: { state: 'verified', start_wtree: w, end_wtree: w },
      ...overrides,
    });

    // Positive controls: all safe minor/low/non_blocking note shapes read CURRENT even with issues_found > 0
    const safeNotes: Array<[string, Record<string, unknown>]> = [
      ['minor noted', { fingerprint: 'src/a.ts:1:m', severity: 'minor', action: 'noted' }],
      ['bracketed MINOR non_blocking', { fingerprint: 'src/a.ts:2:m', severity: '[MINOR]', action: 'non_blocking' }],
      ['low noted with blocking:false', { fingerprint: 'src/a.ts:3:l', severity: 'low', blocking: false, action: 'noted' }],
      ['low noted without blocking field', { fingerprint: 'src/a.ts:4:l', severity: 'low', action: 'noted' }],
      ['p3 advisory status', { fingerprint: 'src/a.ts:5:p', severity: 'p3', action: 'noted', status: 'advisory', disposition: 'noted' }],
      ['non-blocking hyphenated', { fingerprint: 'src/a.ts:6:nb', severity: 'non-blocking', action: 'non-blocking', disposition: 'non-blocking', status: 'non-blocking' }],
      ['nit skipped', { fingerprint: 'src/a.ts:7:n', severity: 'nit', action: 'skipped' }],
      ['info noted', { fingerprint: 'src/a.ts:8:i', severity: 'info', action: 'noted' }],
      ['low deferred with blocking:false', { fingerprint: 'src/a.ts:9:d', severity: 'low', blocking: false, action: 'deferred' }],
    ];
    for (const [label, note] of safeNotes) {
      expect(reviewFreshness(mkRow({ findings: [note] }), w)?.status, label).toBe('CURRENT');
    }
    expect(reviewFreshness(mkRow({ issues_found: safeNotes.length, findings: safeNotes.map(([, f]) => f) }), w)?.status).toBe('CURRENT');

    // End-to-end bindReview + reviewFreshness with clean row carrying recorded minor note
    const fx = makeGitFixture('feat/bind-clean-minor');
    const reviewDir = path.join(fx.stateRoot, 'projects', 'fixture');
    fs.mkdirSync(reviewDir, { recursive: true });
    const bindEnv: NodeJS.ProcessEnv = {
      ...fx.env,
      GSTACK_REVIEW_REPO: fx.repo,
      GSTACK_REVIEW_BRANCH: fx.branch,
      GSTACK_REVIEW_DIR: reviewDir,
      GSTACK_STAMP_WTREE: fx.tree(),
      GSTACK_STAMP_COMMIT_FULL: fx.head(),
      GSTACK_STAMP_TREE: fx.tree(),
      GSTACK_STAMP_SESSION_KIND: 'unattended',
    };
    const token = captureReviewStart('review', bindEnv);
    const bound = bindReview(
      {
        skill: 'review',
        via: 'ship',
        pass: 1,
        review_scope: 'frozen',
        status: 'clean',
        issues_found: 1,
        critical: 0,
        informational: 1,
        completed: true,
        converged: true,
        findings: [{ fingerprint: 'src/app.ts:1:minor', severity: 'minor', blocking: false, action: 'noted' }],
      },
      token,
      bindEnv,
    );
    expect(reviewFreshness(bound, fx.tree())?.status).toBe('CURRENT');

    // Derived row with ruled P1 + unruled minor note clears via withoutRuledNotes and omits minor note from rulingGap
    const derivedRow = {
      skill: 'review',
      via: 'ship',
      status: 'issues_open',
      status_source: 'derived',
      issues_found: 2,
      critical: 0,
      findings_open: 2,
      completed: true,
      converged: false,
      wtree: w,
      review_binding: { state: 'incomplete', start_wtree: w, end_wtree: w },
      findings: [
        { fingerprint: 'src/a.ts:1:p1', severity: 'high', action: 'open', blocking: true },
        { fingerprint: 'src/a.ts:2:minor', severity: 'minor', action: 'noted', status: 'advisory' },
      ],
    };
    expect(rulingGap(derivedRow, new Set(), new Set())).toContain('1 finding(s)');
    expect(rulingGap(derivedRow, new Set(), new Set())).not.toContain('src/a.ts:2:minor');
    expect(reviewFreshness(derivedRow, w, new Set(['src/a.ts:1:p1']), new Set())?.status).toBe('CURRENT');

    // Negative controls: EVERY consequential, gated, blocking, open, malformed, or undercounted row stays UNVERIFIED
    const rejectedRows: Array<[string, Record<string, unknown>]> = [
      ['undercounted inline findings', mkRow({ issues_found: 2, findings: [{ fingerprint: 'src/a.ts:1:m', severity: 'minor', action: 'noted' }] })],
      ['empty findings with issues_found:1', mkRow({ issues_found: 1, findings: [] })],
      ['critical:1 with minor note', mkRow({ issues_found: 1, critical: 1, findings: [{ fingerprint: 'src/a.ts:1:m', severity: 'minor', action: 'noted' }] })],
      ['findings_open:1 overrides minor note', mkRow({ issues_found: 1, findings_open: 1, findings: [{ fingerprint: 'src/a.ts:1:m', severity: 'minor', action: 'noted' }] })],
      ['derived row without findings_open', mkRow({ status_source: 'derived', issues_found: 1, findings: [{ fingerprint: 'src/a.ts:1:m', severity: 'minor', action: 'noted' }] })],
      ['borrowed findings_from', mkRow({ issues_found: 1, findings_from: 'pass 1 review', findings: [{ fingerprint: 'src/a.ts:1:m', severity: 'minor', action: 'noted' }] })],
      ['non-clean status with minor note', mkRow({ status: 'issues_found', issues_found: 1, findings: [{ fingerprint: 'src/a.ts:1:m', severity: 'minor', action: 'noted' }] })],
      ['high noted with blocking:false', mkRow({ findings: [{ fingerprint: 'src/a.ts:1:h', severity: 'high', blocking: false, action: 'noted' }] })],
      ['medium noted', mkRow({ findings: [{ fingerprint: 'src/a.ts:1:med', severity: 'medium', action: 'noted' }] })],
      ['CRITICAL noted with blocking:false', mkRow({ findings: [{ fingerprint: 'src/a.ts:1:c', severity: 'CRITICAL', blocking: false, action: 'noted' }] })],
      ['minor with action:open', mkRow({ findings: [{ fingerprint: 'src/a.ts:1:o', severity: 'minor', blocking: false, action: 'open' }] })],
      ['low with blocking:true', mkRow({ findings: [{ fingerprint: 'src/a.ts:1:b', severity: 'low', blocking: true, action: 'noted' }] })],
      ['low with malformed blocking string', mkRow({ findings: [{ fingerprint: 'src/a.ts:1:bs', severity: 'low', blocking: 'true', action: 'noted' }] })],
      ['minor with gate string', mkRow({ findings: [{ fingerprint: 'src/a.ts:1:g', severity: 'minor', gate: 'RH1', action: 'noted' }] })],
      ['minor with gate_id', mkRow({ findings: [{ fingerprint: 'src/a.ts:1:gid', severity: 'minor', gate_id: 'G-1', action: 'noted' }] })],
      ['low with status:open', mkRow({ findings: [{ fingerprint: 'src/a.ts:1:so', severity: 'low', action: 'noted', status: 'open' }] })],
      ['low with disposition:open', mkRow({ findings: [{ fingerprint: 'src/a.ts:1:do', severity: 'low', action: 'noted', disposition: 'open' }] })],
      ['low deferred without blocking:false', mkRow({ findings: [{ fingerprint: 'src/a.ts:1:def', severity: 'low', action: 'deferred' }] })],
      ['undisposed minor with blocking:false', mkRow({ findings: [{ fingerprint: 'src/a.ts:1:u', severity: 'minor', blocking: false }] })],
      ['issues_found:0 with non_blocking action + blocking:true', mkRow({ issues_found: 0, findings: [{ fingerprint: 'src/a.ts:1:nb-b', severity: 'low', action: 'non_blocking', blocking: true }] })],
      ['issues_found:0 with non_blocking action + gate', mkRow({ issues_found: 0, findings: [{ fingerprint: 'src/a.ts:1:nb-g', severity: 'low', action: 'non_blocking', gate: 'RH1' }] })],
      ['issues_found:0 with non_blocking action + CRITICAL', mkRow({ issues_found: 0, findings: [{ fingerprint: 'src/a.ts:1:nb-c', severity: 'CRITICAL', action: 'non_blocking' }] })],
    ];
    for (const [label, row] of rejectedRows) {
      expect(reviewFreshness(row, w)?.status, label).toBe('UNVERIFIED');
    }

    expect(unresolvedFinding({ severity: 'low', action: 'non_blocking', blocking: true })).toBe(true);
    expect(unresolvedFinding({ severity: 'low', action: 'non-blocking', gate: 'RH1' })).toBe(true);
    expect(unresolvedFinding({ severity: 'low', action: 'non_blocking', blocking: false })).toBe(false);
  });

  test('clearByReview and clearByTrailer allow clean review and sibling rows carrying minor/low/non_blocking notes while failing closed on blockers', () => {
    const fx = makeGitFixture('feat/trailer-minor-notes');
    const raiseHead = fx.head();
    const raiseTree = fx.tree();
    const blockerId = 'p1/specialist-batched#1';
    const blockerFp = 'src/app.ts:1:logic-bug';

    // Commit a fix with a Review-Finding trailer
    fs.writeFileSync(path.join(fx.repo, 'src', 'app.ts'), 'export const value = 42;\n');
    git(fx.repo, ['add', 'src/app.ts'], fx.env);
    git(fx.repo, ['commit', '-m', 'fix: handle value', '--trailer', `Review-Finding: ${blockerId} reader=specialist`], fx.env);
    const fixHead = fx.head();
    const fixTree = fx.tree();

    const raisedRow = {
      skill: 'review',
      via: 'ship',
      pass: 1,
      status: 'issues_found',
      issues_found: 1,
      critical: 0,
      completed: true,
      converged: false,
      commit_full: raiseHead,
      tree: raiseTree,
      timestamp: '2026-12-16T20:00:00Z',
      findings: [{ fingerprint: blockerFp, ledger_id: blockerId, severity: 'high', blocking: true, action: 'open' }],
    };

    const pass2WithMinorNotes = {
      skill: 'review',
      via: 'ship',
      pass: 2,
      range_base: null,
      status: 'clean',
      issues_found: 2,
      critical: 0,
      informational: 2,
      completed: true,
      converged: true,
      commit_full: fixHead,
      tree: fixTree,
      wtree: fixTree,
      review_binding: { state: 'verified', start_wtree: fixTree, end_wtree: fixTree },
      timestamp: '2026-12-16T20:05:00Z',
      findings: [
        { fingerprint: 'src/app.ts:1:minor', severity: 'minor', action: 'noted' },
        { fingerprint: 'src/app.ts:1:nb', severity: 'non_blocking', action: 'non_blocking', status: 'advisory', disposition: 'non_blocking' },
      ],
    };

    const siblingMinorNotes = {
      skill: 'adversarial-review',
      via: 'ship',
      pass: 2,
      status: 'clean',
      issues_found: 2,
      critical: 0,
      completed: true,
      commit_full: fixHead,
      tree: fixTree,
      timestamp: '2026-12-16T20:06:00Z',
      findings: [
        { fingerprint: 'src/app.ts:1:low', severity: 'low', blocking: false, action: 'noted', status: 'noted' },
        { fingerprint: 'src/app.ts:1:hyp', severity: 'non-blocking', action: 'non-blocking' },
      ],
    };

    const open = [{ id: blockerId, fingerprint: blockerFp }];
    const clearedReview = clearByReview(fx.repo, {
      head: fixHead,
      baseRef: 'origin/main',
      rows: [raisedRow, pass2WithMinorNotes, siblingMinorNotes],
      open,
    });
    const clearedTrailer = clearByTrailer(fx.repo, {
      head: fixHead,
      baseRef: 'origin/main',
      rows: [raisedRow, pass2WithMinorNotes, siblingMinorNotes],
      open,
    });
    expect(clearedReview).toEqual([{ id: blockerId, commit: fixHead, review: fixHead }]);
    expect(clearedTrailer).toEqual([{ id: blockerId, commit: fixHead, review: fixHead }]);

    // Negative controls: open, blocking, gated, critical, undisposed, or undercounted rows must NOT clear
    const blockedPass2Cases: Array<[string, Record<string, unknown>]> = [
      ['undercounted issues_found on pass 2', { ...pass2WithMinorNotes, issues_found: 3 }],
      ['minor with action:open', { ...pass2WithMinorNotes, issues_found: 1, findings: [{ fingerprint: 'src/app.ts:1:o', severity: 'minor', action: 'open' }] }],
      ['low with blocking:true', { ...pass2WithMinorNotes, issues_found: 1, findings: [{ fingerprint: 'src/app.ts:1:b', severity: 'low', blocking: true, action: 'noted' }] }],
      ['minor with gate', { ...pass2WithMinorNotes, issues_found: 1, findings: [{ fingerprint: 'src/app.ts:1:g', severity: 'minor', gate: 'RH1', action: 'noted' }] }],
      ['minor with gate_id', { ...pass2WithMinorNotes, issues_found: 1, findings: [{ fingerprint: 'src/app.ts:1:gid', severity: 'minor', gate_id: 'G-1', action: 'noted' }] }],
      ['undisposed minor with blocking:false', { ...pass2WithMinorNotes, issues_found: 1, findings: [{ fingerprint: 'src/app.ts:1:u', severity: 'minor', blocking: false }] }],
      ['high finding on clean pass 2', { ...pass2WithMinorNotes, issues_found: 1, findings: [{ fingerprint: 'src/app.ts:1:h', severity: 'high', action: 'noted' }] }],
      ['medium finding on clean pass 2', { ...pass2WithMinorNotes, issues_found: 1, findings: [{ fingerprint: 'src/app.ts:1:m', severity: 'medium', action: 'noted' }] }],
      ['CRITICAL with blocking:false', { ...pass2WithMinorNotes, issues_found: 1, findings: [{ fingerprint: 'src/app.ts:1:c', severity: 'CRITICAL', blocking: false, action: 'noted' }] }],
      ['low with status:open', { ...pass2WithMinorNotes, issues_found: 1, findings: [{ fingerprint: 'src/app.ts:1:so', severity: 'low', action: 'noted', status: 'open' }] }],
    ];
    for (const [label, badPass2] of blockedPass2Cases) {
      expect(clearByReview(fx.repo, { head: fixHead, baseRef: 'origin/main', rows: [raisedRow, badPass2], open }), 'review ' + label).toEqual([]);
      expect(clearByTrailer(fx.repo, { head: fixHead, baseRef: 'origin/main', rows: [raisedRow, badPass2], open }), 'trailer ' + label).toEqual([]);
    }

    const blockedSiblingCases: Array<[string, Record<string, unknown>]> = [
      ['sibling minor action:open', { ...siblingMinorNotes, issues_found: 1, findings: [{ fingerprint: 'src/app.ts:1:o', severity: 'minor', action: 'open' }] }],
      ['sibling low blocking:true', { ...siblingMinorNotes, issues_found: 1, findings: [{ fingerprint: 'src/app.ts:1:b', severity: 'low', blocking: true, action: 'noted' }] }],
      ['sibling minor gate', { ...siblingMinorNotes, issues_found: 1, findings: [{ fingerprint: 'src/app.ts:1:g', severity: 'minor', gate: 'RH1', action: 'noted' }] }],
      ['sibling high status:advisory', { ...siblingMinorNotes, issues_found: 1, findings: [{ fingerprint: 'src/app.ts:1:h', severity: 'high', action: 'noted', status: 'advisory' }] }],
      ['sibling undisposed low blocking:false', { ...siblingMinorNotes, issues_found: 1, findings: [{ fingerprint: 'src/app.ts:1:u', severity: 'low', blocking: false }] }],
    ];
    for (const [label, badSibling] of blockedSiblingCases) {
      expect(clearByReview(fx.repo, { head: fixHead, baseRef: 'origin/main', rows: [raisedRow, pass2WithMinorNotes, badSibling], open }), 'review ' + label).toEqual([]);
      expect(clearByTrailer(fx.repo, { head: fixHead, baseRef: 'origin/main', rows: [raisedRow, pass2WithMinorNotes, badSibling], open }), 'trailer ' + label).toEqual([]);
    }
  });
});
