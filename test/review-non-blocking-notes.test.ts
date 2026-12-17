import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { readBranchRoundLedger, readBranchRoundSummary } from '../lib/branch-review-rounds';
import { ruledOn } from '../lib/gate-dispositions';
import { classifyFindingOpenState, mapSeverity, resolveFindingBlockingAndSeverity } from '../lib/review-convergence-approvals';
import { deriveAuthoritativeConvergenceInput, resolveAuthoritativeRowFindings } from '../lib/review-convergence-log';
import { recordShadowConvergenceTelemetry } from '../lib/review-convergence-shadow';
import { deriveReviewStatus, isOpenFinding } from '../lib/headless-artifacts';
import { bindReview, captureReviewStart, deriveFromFindings, holdsOpen, reviewFreshness, rulingGap, stampGateFindings, unresolvedFinding } from '../lib/review-evidence';
import { clearByReview, clearByTrailer } from '../lib/review-trailer-clearing';

const ROOT = path.resolve(import.meta.dir, '..');
const REVIEW_READ_BIN = path.join(ROOT, 'bin', 'gstack-review-read');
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

function makeFixedBlockerFixture(branch: string) {
  const fx = makeGitFixture(branch);
  const raiseHead = fx.head();
  const raiseTree = fx.tree();
  const blockerId = 'p1/specialist-batched#1';
  const blockerFp = 'src/app.ts:1:logic-bug';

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
      { fingerprint: 'src/app.ts:1:nb', severity: 'non_blocking', action: 'noted', status: 'advisory', disposition: 'non_blocking' },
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
      { fingerprint: 'src/app.ts:1:hyp', severity: 'non-blocking', action: 'skipped' },
    ],
  };

  return { fx, fixHead, fixTree, blockerId, blockerFp, raisedRow, pass2WithMinorNotes, siblingMinorNotes, open: [{ id: blockerId, fingerprint: blockerFp }] };
}

describe('non-blocking minor/low/advisory review note classification', () => {
  test('mapSeverity, resolveFindingBlockingAndSeverity, and classifyFindingOpenState treat minor/low/advisory notes as non-blocking while consequential and gated findings still block', () => {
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

    // Consequential severities and critical severity_tier overrides still block fail-closed
    expect(resolveFindingBlockingAndSeverity({ severity: 'critical' })).toEqual({ isBlocking: true, severity: 'critical' });
    expect(resolveFindingBlockingAndSeverity({ severity: 'p0', blocking: false })).toEqual({ isBlocking: true, severity: 'critical' });
    expect(resolveFindingBlockingAndSeverity({ severity: 'CRITICAL', blocking: false })).toEqual({ isBlocking: true, severity: 'high' });
    expect(resolveFindingBlockingAndSeverity({ severity: 'critical', severity_tier: 'minor' })).toEqual({ isBlocking: true, severity: 'critical' });
    expect(resolveFindingBlockingAndSeverity({ severity: 'minor', severity_tier: 'critical' })).toEqual({ isBlocking: true, severity: 'critical' });
    expect(resolveFindingBlockingAndSeverity({ severity: 'high' })).toEqual({ isBlocking: true, severity: 'high' });
    expect(resolveFindingBlockingAndSeverity({ severity: 'p1' })).toEqual({ isBlocking: true, severity: 'high' });
    expect(resolveFindingBlockingAndSeverity({ severity: 'medium' })).toEqual({ isBlocking: true, severity: 'medium' });
    expect(resolveFindingBlockingAndSeverity({ severity: 'p2' })).toEqual({ isBlocking: true, severity: 'medium' });

    // Status/non_blocking hints cannot silently downgrade consequential high/medium defects
    expect(resolveFindingBlockingAndSeverity({ severity: 'high', status: 'noted' })).toEqual({ isBlocking: true, severity: 'high' });
    expect(resolveFindingBlockingAndSeverity({ severity: 'medium', status: 'advisory' })).toEqual({ isBlocking: true, severity: 'medium' });
    expect(resolveFindingBlockingAndSeverity({ severity: 'high', non_blocking: true })).toEqual({ isBlocking: true, severity: 'high' });
    expect(resolveFindingBlockingAndSeverity({ severity: 'medium', non_blocking: true })).toEqual({ isBlocking: true, severity: 'medium' });

    // Explicit blocking:true, malformed blocking, and gate findings (string or boolean) ALWAYS block and stay open
    expect(resolveFindingBlockingAndSeverity({ severity: 'low', blocking: true })).toEqual({ isBlocking: true, severity: 'low' });
    expect(resolveFindingBlockingAndSeverity({ severity: 'minor', blocking: true })).toEqual({ isBlocking: true, severity: 'medium' });
    expect(resolveFindingBlockingAndSeverity({ severity: 'non_blocking', blocking: true })).toEqual({ isBlocking: true, severity: 'medium' });
    expect(resolveFindingBlockingAndSeverity({ severity: 'low', blocking: 'true' })).toEqual({ isBlocking: true, severity: 'low' });
    expect(resolveFindingBlockingAndSeverity({ severity: 'low', gate: 'RH1' })).toEqual({ isBlocking: true, severity: 'low' });
    expect(resolveFindingBlockingAndSeverity({ severity: 'minor', gate: true })).toEqual({ isBlocking: true, severity: 'medium' });
    expect(resolveFindingBlockingAndSeverity({ severity: 'minor', gate_id: 'G-1' })).toEqual({ isBlocking: true, severity: 'medium' });
    expect(resolveFindingBlockingAndSeverity({ severity: 'low', gate_id: true })).toEqual({ isBlocking: true, severity: 'low' });
    expect(classifyFindingOpenState({ severity: 'minor', gate: true, action: 'resolved', status: 'verified_closed' }).isOpen).toBe(true);
    expect(classifyFindingOpenState({ severity: 'low', gate_id: true, action: 'resolved', status: 'verified_closed' }).isOpen).toBe(true);

    // Unknown severities still fail closed with severity: null and isBlocking: true
    expect(resolveFindingBlockingAndSeverity({ severity: 'blocker' })).toEqual({ isBlocking: true, severity: null });
    expect(resolveFindingBlockingAndSeverity({ severity: 'blocker', status: 'noted' })).toEqual({ isBlocking: true, severity: null });
  });

  test('convergence log derivation and shadow telemetry classify minor/low/non_blocking notes as advisory and fail closed on unknown severities', () => {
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
        { fingerprint: 'src/app.ts:1:nb-note', severity: 'non_blocking', action: 'noted', path: 'src/app.ts', line: 1 },
        { fingerprint: 'src/app.ts:1:hyp-note', severity: 'non-blocking', action: 'skipped', path: 'src/app.ts', line: 1 },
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
      expect(r2.findings.filter(f => f.classification === 'cosmetic_advisory')).toHaveLength(4);
      expect(r2.findings.filter(f => f.classification === 'substantive_blocker' && f.status === 'open')).toHaveLength(0);
    }

    // Shadow telemetry classifies minor/non_blocking/non-blocking as cosmetic (0 unknown_severity)
    const shadow = recordShadowConvergenceTelemetry(fx.repo, fx.env, {
      summary,
      ledger,
      eventKind: 'pass',
      nextStep: 'done',
      standingAllowed: true,
      standingMode: 'non-round',
      allowCreateProjectDir: true,
      nowMs: Date.parse('2026-12-16T20:06:00Z'),
    });
    expect(shadow).not.toBeNull();
    expect(shadow?.findings.unknown_severity).toBe(0);
    expect(shadow?.findings.cosmetic_only_findings).toBeGreaterThanOrEqual(3);

    // Shadow telemetry respects severity_tier and blocking on minor/non_blocking findings
    const promotedShadowRow = {
      ...round2CleanWithNotes,
      status: 'issues_found',
      issues_found: 3,
      converged: false,
      review_binding: { state: 'incomplete', start_wtree: t2, end_wtree: t2 },
      findings: [
        { fingerprint: 'src/app.ts:1:st-crit', severity: 'minor', severity_tier: 'critical', action: 'open' },
        { fingerprint: 'src/app.ts:1:blk-true', severity: 'minor', blocking: true, action: 'open' },
        { fingerprint: 'src/app.ts:1:st-crit-noted', severity: 'minor', severity_tier: 'critical', blocking: false, action: 'noted' },
      ],
    };
    fs.writeFileSync(summary.review_log, JSON.stringify(round1Row) + '\n' + JSON.stringify(promotedShadowRow) + '\n');
    const promotedSummary = readBranchRoundSummary(fx.repo, fx.env, { base: 'main', pass: 2, last: 'full' })!;
    const promotedShadow = recordShadowConvergenceTelemetry(fx.repo, fx.env, {
      summary: promotedSummary,
      ledger: readBranchRoundLedger(promotedSummary.file, promotedSummary.revision.branch, promotedSummary.revision.slug),
      eventKind: 'pass',
      nextStep: 'done',
      standingAllowed: true,
      standingMode: 'non-round',
      allowCreateProjectDir: true,
      nowMs: Date.parse('2026-12-16T20:06:00Z'),
    });
    expect(promotedShadow?.findings.open_critical).toBe(2);
    expect(promotedShadow?.findings.open_medium).toBe(1);
    expect(promotedShadow?.findings.cosmetic_only_findings).toBe(0);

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
  }, 30_000);

  test('reviewFreshness, bindReview, and bin/gstack-review-read grade accounted minor/low/non_blocking notes CURRENT and keep consequential/tiered/open/gated rows UNVERIFIED', () => {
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

    // Positive controls: canonical actions on safe minor/low/non_blocking severities read CURRENT even with issues_found > 0
    const safeNotes: Array<[string, Record<string, unknown>]> = [
      ['minor noted', { fingerprint: 'src/a.ts:1:m', severity: 'minor', action: 'noted' }],
      ['bracketed MINOR skipped', { fingerprint: 'src/a.ts:2:m', severity: '[MINOR]', action: 'skipped' }],
      ['low noted with blocking:false', { fingerprint: 'src/a.ts:3:l', severity: 'low', blocking: false, action: 'noted' }],
      ['low noted without blocking field', { fingerprint: 'src/a.ts:4:l', severity: 'low', action: 'noted' }],
      ['p3 advisory status', { fingerprint: 'src/a.ts:5:p', severity: 'p3', action: 'noted', status: 'advisory', disposition: 'noted' }],
      ['non_blocking noted', { fingerprint: 'src/a.ts:6:nb', severity: 'non_blocking', action: 'noted', disposition: 'non_blocking', status: 'non_blocking' }],
      ['non-blocking hyphenated skipped', { fingerprint: 'src/a.ts:7:nbh', severity: 'non-blocking', action: 'skipped' }],
      ['nit skipped', { fingerprint: 'src/a.ts:8:n', severity: 'nit', action: 'skipped' }],
      ['info noted', { fingerprint: 'src/a.ts:9:i', severity: 'info', action: 'noted' }],
      ['low deferred with blocking:false', { fingerprint: 'src/a.ts:10:d', severity: 'low', blocking: false, action: 'deferred' }],
      ['minor with matching minor severity_tier', { fingerprint: 'src/a.ts:11:t', severity: 'minor', severity_tier: 'low', action: 'noted' }],
    ];
    for (const [label, note] of safeNotes) {
      expect(reviewFreshness(mkRow({ findings: [note] }), w)?.status, label).toBe('CURRENT');
    }
    expect(reviewFreshness(mkRow({ issues_found: safeNotes.length, findings: safeNotes.map(([, f]) => f) }), w)?.status).toBe('CURRENT');

    // End-to-end bindReview + bin/gstack-review-read CLI check (positive + disposition:'open' + severity_tier:'critical' negative controls)
    const fx = makeGitFixture('feat/bind-clean-minor');
    const summary = readBranchRoundSummary(fx.repo, fx.env, { base: 'main', pass: 1, last: 'full' })!;
    const reviewDir = path.dirname(summary.review_log);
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
        issues_found: 3,
        critical: 0,
        informational: 3,
        completed: true,
        converged: true,
        findings: [
          { fingerprint: 'src/app.ts:1:minor', severity: 'minor', blocking: false, action: 'noted' },
          { fingerprint: 'src/app.ts:1:nb', severity: 'non_blocking', action: 'noted' },
          { fingerprint: 'src/app.ts:1:low-def', severity: 'low', blocking: false, action: 'deferred' },
        ],
      },
      token,
      bindEnv,
    );
    expect(reviewFreshness(bound, fx.tree())?.status).toBe('CURRENT');

    if (process.platform !== 'win32') {
      const slugBin = path.join(ROOT, 'bin', 'gstack-slug');
      const repoSlug = spawnSync('bash', [slugBin, '--get', 'REPO_SLUG'], { cwd: fx.repo, env: fx.env, encoding: 'utf8', timeout: 30_000 }).stdout.trim();
      const safeBranch = spawnSync('bash', [slugBin, '--get', 'BRANCH'], { cwd: fx.repo, env: fx.env, encoding: 'utf8', timeout: 30_000 }).stdout.trim();
      const cliLogPath = path.join(fx.stateRoot, 'projects', repoSlug, `${safeBranch}-reviews.jsonl`);
      fs.mkdirSync(path.dirname(cliLogPath), { recursive: true });
      const dispOpenRow = {
        ...bound,
        issues_found: 1,
        findings: [{ fingerprint: 'src/app.ts:1:open-disp', severity: 'low', action: 'noted', disposition: 'open' }],
      };
      const critTierRow = {
        ...bound,
        issues_found: 1,
        findings: [{ fingerprint: 'src/app.ts:1:crit-tier', severity: 'minor', severity_tier: 'critical', action: 'noted' }],
      };
      const dispDeferredRow = {
        ...bound,
        issues_found: 1,
        findings: [{ fingerprint: 'src/app.ts:1:disp-def', severity: 'minor', action: 'noted', disposition: 'deferred' }],
      };
      const dispMalformedRow = {
        ...bound,
        issues_found: 1,
        findings: [{ fingerprint: 'src/app.ts:1:disp-num', severity: 'minor', action: 'noted', disposition: 123 }],
      };
      const gateKeptOpenDispRow = {
        ...bound,
        issues_found: 0,
        findings: [{ fingerprint: 'src/app.ts:1:gate-disp', severity: 'CRITICAL', gate: 'RH1', actor: 'interactive', action: 'kept', disposition: 'open' }],
      };
      fs.writeFileSync(
        cliLogPath,
        [bound, dispOpenRow, critTierRow, dispDeferredRow, dispMalformedRow, gateKeptOpenDispRow].map(r => JSON.stringify(r)).join('\n') + '\n',
      );
      const readCli = spawnSync('bash', [REVIEW_READ_BIN], { cwd: fx.repo, env: fx.env, encoding: 'utf8', timeout: 30_000 });
      expect(readCli.status, readCli.stderr).toBe(0);
      const cliRows = readCli.stdout.split('---CONFIG---')[0]!.trim().split('\n').map(l => JSON.parse(l));
      expect(cliRows).toHaveLength(6);
      expect(cliRows[0].review_freshness?.status).toBe('CURRENT');
      expect(cliRows[1].review_freshness?.status).toBe('UNVERIFIED');
      expect(cliRows[1].findings[0].disposition).toBe('open');
      expect(cliRows[2].review_freshness?.status).toBe('UNVERIFIED');
      expect(cliRows[3].review_freshness?.status).toBe('UNVERIFIED');
      expect(cliRows[4].review_freshness?.status).toBe('UNVERIFIED');
      expect(cliRows[5].review_freshness?.status).toBe('UNVERIFIED');
      expect(cliRows[5].findings[0].disposition).toBeUndefined();
      expect(cliRows[5].findings[0].action).toBe('open');

      // Derived rows through bin/gstack-review-read preserve contradictory dispositions for reviewFreshness while stripping disposition on output
      const derivedOutsideRejected = {
        ...bound,
        status: 'issues_open',
        status_source: 'derived',
        issues_found: 2,
        critical: 1,
        findings_open: 2,
        findings_total: 2,
        converged: false,
        review_binding: { state: 'incomplete', start_wtree: fx.tree(), end_wtree: fx.tree() },
        findings: [
          { fingerprint: 'src/untouched.ts:1:out-rej', severity: 'CRITICAL', action: 'deferred', locus: 'outside', scope: 'defer', path: 'src/untouched.ts', disposition: 'rejected' },
          { fingerprint: 'src/app.ts:1:fixed-only-disp', severity: 'CRITICAL', blocking: true, disposition: 'fixed' },
        ],
      };
      fs.writeFileSync(cliLogPath, JSON.stringify(derivedOutsideRejected) + '\n');
      const readDerived = spawnSync('bash', [REVIEW_READ_BIN], { cwd: fx.repo, env: fx.env, encoding: 'utf8', timeout: 30_000 });
      expect(readDerived.status, readDerived.stderr).toBe(0);
      const derivedCliRow = JSON.parse(readDerived.stdout.split('---CONFIG---')[0]!.trim());
      expect(derivedCliRow.review_freshness?.status).toBe('UNVERIFIED');
      expect(derivedCliRow.findings.every((f: Record<string, unknown>) => f.disposition === undefined)).toBe(true);
    }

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

    // Negative controls: EVERY consequential, tiered, gated, blocking, open, malformed, non-canonical, or undercounted row stays UNVERIFIED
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
      ['minor with critical severity_tier', mkRow({ findings: [{ fingerprint: 'src/a.ts:1:tc', severity: 'minor', severity_tier: 'critical', action: 'noted' }] })],
      ['minor with high severity_tier', mkRow({ findings: [{ fingerprint: 'src/a.ts:1:th', severity: 'minor', severity_tier: 'high', action: 'noted' }] })],
      ['minor with unknown severity_tier', mkRow({ findings: [{ fingerprint: 'src/a.ts:1:tu', severity: 'minor', severity_tier: 'mystery', action: 'noted' }] })],
      ['minor with action:open', mkRow({ findings: [{ fingerprint: 'src/a.ts:1:o', severity: 'minor', blocking: false, action: 'open' }] })],
      ['minor with non-canonical action:non_blocking', mkRow({ findings: [{ fingerprint: 'src/a.ts:1:nc', severity: 'minor', action: 'non_blocking' }] })],
      ['minor with status only (no action)', mkRow({ findings: [{ fingerprint: 'src/a.ts:1:stonly', severity: 'minor', status: 'advisory' }] })],
      ['low with blocking:true', mkRow({ findings: [{ fingerprint: 'src/a.ts:1:b', severity: 'low', blocking: true, action: 'noted' }] })],
      ['low with malformed blocking string', mkRow({ findings: [{ fingerprint: 'src/a.ts:1:bs', severity: 'low', blocking: 'true', action: 'noted' }] })],
      ['minor with gate string', mkRow({ findings: [{ fingerprint: 'src/a.ts:1:g', severity: 'minor', gate: 'RH1', action: 'noted' }] })],
      ['minor with gate:true', mkRow({ findings: [{ fingerprint: 'src/a.ts:1:gb', severity: 'minor', gate: true, action: 'noted' }] })],
      ['minor with gate_id', mkRow({ findings: [{ fingerprint: 'src/a.ts:1:gid', severity: 'minor', gate_id: 'G-1', action: 'noted' }] })],
      ['low with status:open', mkRow({ findings: [{ fingerprint: 'src/a.ts:1:so', severity: 'low', action: 'noted', status: 'open' }] })],
      ['low with disposition:open', mkRow({ findings: [{ fingerprint: 'src/a.ts:1:do', severity: 'low', action: 'noted', disposition: 'open' }] })],
      ['low deferred without blocking:false', mkRow({ findings: [{ fingerprint: 'src/a.ts:1:def', severity: 'low', action: 'deferred' }] })],
      ['undisposed minor with blocking:false', mkRow({ findings: [{ fingerprint: 'src/a.ts:1:u', severity: 'minor', blocking: false }] })],
      ['issues_found:0 with uppercase NOTED + blocking:true', mkRow({ issues_found: 0, findings: [{ fingerprint: 'src/a.ts:1:up-b', severity: 'low', action: 'NOTED', blocking: true }] })],
      ['issues_found:0 with malformed blocking string', mkRow({ issues_found: 0, findings: [{ fingerprint: 'src/a.ts:1:mb', severity: 'low', action: 'noted', blocking: 'true' }] })],
      ['issues_found:0 with [CRITICAL] noted', mkRow({ issues_found: 0, findings: [{ fingerprint: 'src/a.ts:1:bc', severity: '[CRITICAL]', action: 'noted' }] })],
      ['issues_found:0 with p0 noted', mkRow({ issues_found: 0, findings: [{ fingerprint: 'src/a.ts:1:p0', severity: 'p0', action: 'noted' }] })],
      ['issues_found:0 with severity_tier:critical noted', mkRow({ issues_found: 0, findings: [{ fingerprint: 'src/a.ts:1:stc', severity: 'minor', severity_tier: 'critical', action: 'noted' }] })],
      ['issues_found:0 with status:open', mkRow({ issues_found: 0, findings: [{ fingerprint: 'src/a.ts:1:s0', severity: 'low', action: 'noted', status: 'open' }] })],
      ['issues_found:0 with disposition:open', mkRow({ issues_found: 0, findings: [{ fingerprint: 'src/a.ts:1:d0', severity: 'low', action: 'noted', disposition: 'open' }] })],
    ];
    for (const [label, row] of rejectedRows) {
      expect(reviewFreshness(row, w)?.status, label).toBe('UNVERIFIED');
    }

    // Pass 2 & Auto-Review hardening: non_blocking/skipped/gate_id/gate:true, malformed tokens, outside-deferred with open status/disposition, ruledOn gate_id
    expect(unresolvedFinding({ severity: 'low', action: 'NOTED', blocking: true })).toBe(true);
    expect(unresolvedFinding({ severity: 'low', action: 'non_blocking', blocking: true })).toBe(true);
    expect(unresolvedFinding({ severity: 'low', action: 'non-blocking', gate: 'RH1' })).toBe(true);
    expect(unresolvedFinding({ severity: 'low', action: 'skipped', blocking: true })).toBe(true);
    expect(unresolvedFinding({ severity: 'CRITICAL', gate_id: 'G-1', action: 'kept' })).toBe(true);
    expect(unresolvedFinding({ severity: 'CRITICAL', gate: true, action: 'skipped' })).toBe(true);
    expect(unresolvedFinding({ severity: 'low', action: 'noted', blocking: 'true' })).toBe(true);
    expect(unresolvedFinding({ severity: '[CRITICAL]', action: 'noted' })).toBe(true);
    expect(unresolvedFinding({ severity: 'p0', action: 'noted' })).toBe(true);
    expect(unresolvedFinding({ severity: 'minor', severity_tier: 'critical', action: 'noted' })).toBe(true);
    expect(unresolvedFinding({ severity: 'low', action: 'noted', status: 'open' })).toBe(true);
    expect(unresolvedFinding({ severity: 'low', action: 'noted', disposition: 'open' })).toBe(true);
    expect(unresolvedFinding({ severity: 'high', action: '' })).toBe(true);
    expect(unresolvedFinding({ severity: 'high', action: 123 })).toBe(true);
    expect(unresolvedFinding({ severity: 'minor', action: 'noted', disposition: 123 })).toBe(true);
    expect(unresolvedFinding({ severity: 'CRITICAL', action: 'deferred', locus: 'outside', scope: 'defer', path: 'src/a.ts', status: 'open' }, () => true)).toBe(true);
    expect(unresolvedFinding({ severity: 'CRITICAL', action: 'deferred', locus: 'outside', scope: 'defer', path: 'src/a.ts', disposition: 'open' }, () => true)).toBe(true);
    expect(unresolvedFinding({ severity: 'CRITICAL', action: 'deferred', locus: 'outside', scope: 'defer', path: 'src/a.ts', gate: 0 }, () => true)).toBe(true);
    expect(holdsOpen({ severity: 'CRITICAL', action: 'deferred', locus: 'outside', scope: 'defer', path: 'src/a.ts', disposition: 'open' }, () => true)).toBe(true);
    expect(unresolvedFinding({ severity: 'low', action: 'noted', blocking: false })).toBe(false);
    expect(reviewFreshness(mkRow({ issues_found: 0, findings: [{ fingerprint: 'src/a.ts:1:nb-b', severity: 'low', action: 'non_blocking', blocking: true }] }), w)?.status).toBe('UNVERIFIED');
    expect(reviewFreshness(mkRow({ issues_found: 0, findings: [{ fingerprint: 'src/a.ts:1:gid-k', severity: 'CRITICAL', gate_id: 'G-1', action: 'kept' }] }), w)?.status).toBe('UNVERIFIED');
    expect(reviewFreshness(mkRow({ issues_found: 0, findings: [{ fingerprint: 'src/a.ts:1:g0-r', severity: 'CRITICAL', gate_id: 'G-1', action: 'open' }] }), w, new Set(['src/a.ts:1:g0-r']), new Set())?.status).toBe('UNVERIFIED');
    expect(ruledOn(fx.repo, { commit_full: fx.head(), findings: [{ fingerprint: 'src/a.ts:1:gid', gate_id: 'G-1', action: 'open' }] }, [{ finding: 'src/a.ts:1:gid', head: fx.head(), by: 'owner', reason: 'r', at: '2026-12-16T00:00:00Z', approval: 'app-1' }])).toEqual([]);

    // deriveFromFindings + bindReview auto-clean fail closed on severity_tier:critical, p0, gate:true, gate_id
    const badFindingsPath = path.join(fx.root, 'bad-derived.jsonl');
    for (const [label, item] of [
      ['minor+severity_tier:critical', { fingerprint: 'src/a.ts:1:t', severity: 'minor', severity_tier: 'critical', action: 'noted', blocking: false }],
      ['p0 noted', { fingerprint: 'src/a.ts:1:p0', severity: 'p0', action: 'noted', blocking: false }],
      ['CRITICAL gate_id fixed', { fingerprint: 'src/a.ts:1:gid', severity: 'CRITICAL', gate_id: 'G-1', action: 'fixed' }],
      ['minor gate:true noted', { fingerprint: 'src/a.ts:1:gt', severity: 'minor', gate: true, action: 'noted', blocking: false }],
    ] as Array<[string, Record<string, unknown>]>) {
      fs.writeFileSync(badFindingsPath, JSON.stringify(item) + '\n');
      const derivedRec = deriveFromFindings({ skill: 'review', via: 'ship', completed: true, converged: true }, badFindingsPath, 'unattended');
      expect(derivedRec.status, label).toBe('issues_open');
      expect(derivedRec.findings_open, label).toBe(1);
    }
    const autoCleanToken = captureReviewStart('review', bindEnv);
    const notPromoted = bindReview(
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen',
        status: 'issues_found', issues_found: 1, critical: 0, completed: true, converged: false,
        findings: [{ fingerprint: 'src/app.ts:1:open-disp', severity: 'minor', action: 'noted', blocking: false, disposition: 'open' }],
      },
      autoCleanToken,
      bindEnv,
    );
    expect(notPromoted.status).toBe('issues_found');

    // approvals & shadow parity checks
    expect(resolveFindingBlockingAndSeverity({ severity: 'minor', severity_tier: 123 })).toEqual({ isBlocking: true, severity: null });
    expect(resolveFindingBlockingAndSeverity({ severity: 'minor', severity_tier: '' })).toEqual({ isBlocking: true, severity: null });
    expect(classifyFindingOpenState({ severity: 'CRITICAL', gate: 'RH1', actor: 'interactive', action: 'restored', disposition: 123 }).isOpen).toBe(true);
    expect(resolveAuthoritativeRowFindings(
      { status: 'clean', status_source: 'derived', findings_open: 0, issues_found: 1, findings_total: 1, findings: [{ fingerprint: 'src/a.ts:1:g', severity: 'minor', gate: true, action: 'resolved' }] },
      fx.stateRoot,
      fx.repo,
    ).ok).toBe(false);

    // Explicitly open/malformed low/minor findings & unknown/blank severity_tier with blocking:false fail closed in convergence, headless-artifacts, and review-evidence
    expect(resolveFindingBlockingAndSeverity({ severity: 'low', action: 'open' }).isBlocking).toBe(true);
    expect(resolveFindingBlockingAndSeverity({ severity: 'minor', disposition: 123 }).isBlocking).toBe(true);
    expect(resolveFindingBlockingAndSeverity({ severity: 'high', severity_tier: '', blocking: false, action: 'noted' })).toEqual({ isBlocking: true, severity: null });
    expect(resolveFindingBlockingAndSeverity({ severity: 'mystery', blocking: false, action: 'noted' })).toEqual({ isBlocking: true, severity: null });
    expect(unresolvedFinding({ severity: 'CRITICAL', action: 'fixed', disposition: 'rejected' })).toBe(true);
    expect(unresolvedFinding({ severity: 'CRITICAL', action: 'fixed', status: 'reopened' })).toBe(true);
    expect(unresolvedFinding({ severity: 'minor', action: 'noted', reopened: true })).toBe(true);
    expect(unresolvedFinding({ severity: 'minor', action: 'noted', is_regression: true })).toBe(true);
    expect(unresolvedFinding({ severity: 'minor', severity_tier: '', blocking: false, action: 'noted' })).toBe(true);
    expect(holdsOpen({ severity: 'low', action: 'noted', blocking: 'yes' })).toBe(true);
    expect(holdsOpen({ severity: 'low', action: 'noted', gate_id: 'G-1' })).toBe(true);
    expect(reviewFreshness(mkRow({ findings: [{ fingerprint: 'src/a.ts:1:reop', severity: 'minor', action: 'noted', reopened: true }] }), w)?.status).toBe('UNVERIFIED');
    expect(reviewFreshness(mkRow({ findings: [{ fingerprint: 'src/a.ts:1:reg', severity: 'minor', action: 'noted', is_regression: true }] }), w)?.status).toBe('UNVERIFIED');

    // Interactive stampGateFindings forces action:'open' for gate:true, blank gate, and gate_id-only; rulingGap prints gate label for hasGateTag
    const interactiveGates = [
      { fingerprint: 'src/a.ts:1:gt', gate: true, action: 'kept', reason: 'r' },
      { fingerprint: 'src/a.ts:2:gb', gate: '   ', gate_id: 'G-2', action: 'kept', reason: 'r' },
      { fingerprint: 'src/a.ts:3:gid', gate_id: 'G-3', action: 'kept', reason: 'r' },
    ];
    stampGateFindings(interactiveGates, 'interactive');
    expect(interactiveGates.map(g => g.action)).toEqual(['open', 'open', 'open']);
    expect(rulingGap({
      skill: 'review', via: 'ship', status: 'issues_found', issues_found: 1, critical: 0, completed: true, converged: false, wtree: w,
      review_binding: { state: 'incomplete', start_wtree: w, end_wtree: w },
      findings: [{ fingerprint: 'src/a.ts:1:gid', severity: 'minor', gate_id: 'G-9', action: 'open' }],
    }, new Set(), new Set())).toContain('gate G-9');

    // isOpenFinding / deriveReviewStatus fail-closed precedence on contradictory fields & interactive kept gate
    for (const [label, item] of [
      ['disposition:fixed + status:open', { severity: 'critical', disposition: 'fixed', status: 'open' }],
      ['disposition:fixed + blocking:yes', { severity: 'critical', disposition: 'fixed', blocking: 'yes' }],
      ['action:OPEN + disposition:fixed', { severity: 'critical', action: 'OPEN', disposition: 'fixed' }],
      ['action:fixed + disposition:rejected', { severity: 'critical', action: 'fixed', disposition: 'rejected' }],
      ['interactive kept gate + disposition:fixed', { gate: 'g1', gate_id: 'id1', action: 'kept', disposition: 'fixed' }],
    ] as Array<[string, Record<string, unknown>]>) {
      expect(isOpenFinding(item), label).toBe(true);
      const drv = deriveReviewStatus([item]);
      expect(drv.status, label).toBe('issues_open');
      expect(drv.findings_open, label).toBe(1);
    }

    // bindReview refuses auto-clean promotion on contradictory/blank-tier findings
    for (const [label, badFinding] of [
      ['CRITICAL fixed + disposition:rejected', { fingerprint: 'src/app.ts:1:fx-rej', severity: 'CRITICAL', action: 'fixed', disposition: 'rejected' }],
      ['CRITICAL fixed + status:reopened', { fingerprint: 'src/app.ts:1:fx-reo', severity: 'CRITICAL', action: 'fixed', status: 'reopened' }],
      ['minor + blank severity_tier + blocking:false', { fingerprint: 'src/app.ts:1:blank-t', severity: 'minor', severity_tier: '', blocking: false, action: 'noted' }],
    ] as Array<[string, Record<string, unknown>]>) {
      const tok = captureReviewStart('review', bindEnv);
      const rowRes = bindReview(
        { skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', status: 'issues_found', issues_found: 1, critical: 0, completed: true, converged: false, findings: [badFinding] },
        tok,
        bindEnv,
      );
      expect(rowRes.status, label).toBe('issues_found');
    }
  }, 30_000);

  test('clearByReview and clearByTrailer allow clean review and sibling rows carrying safe minor/low/non_blocking notes', () => {
    const { fx, fixHead, blockerId, raisedRow, pass2WithMinorNotes, siblingMinorNotes, open } = makeFixedBlockerFixture('feat/trailer-minor-ok');
    expect(clearByReview(fx.repo, {
      head: fixHead,
      baseRef: 'origin/main',
      rows: [raisedRow, pass2WithMinorNotes, siblingMinorNotes],
      open,
    })).toEqual([{ id: blockerId, commit: fixHead, review: fixHead }]);
    expect(clearByTrailer(fx.repo, {
      head: fixHead,
      baseRef: 'origin/main',
      rows: [raisedRow, pass2WithMinorNotes, siblingMinorNotes],
      open,
    })).toEqual([{ id: blockerId, commit: fixHead, review: fixHead }]);
  }, 30_000);

  test('clearByReview and clearByTrailer fail closed when pass 2 carries blocking, tiered, gated, open, undisposed, or undercounted findings', () => {
    const { fx, fixHead, raisedRow, pass2WithMinorNotes, open } = makeFixedBlockerFixture('feat/trailer-minor-bad-p2');
    const blockedPass2Cases: Array<[string, Record<string, unknown>]> = [
      ['undercounted issues_found on pass 2', { ...pass2WithMinorNotes, issues_found: 3 }],
      ['minor with action:open', { ...pass2WithMinorNotes, issues_found: 1, findings: [{ fingerprint: 'src/app.ts:1:o', severity: 'minor', action: 'open' }] }],
      ['minor with critical severity_tier', { ...pass2WithMinorNotes, issues_found: 1, findings: [{ fingerprint: 'src/app.ts:1:tc', severity: 'minor', severity_tier: 'critical', action: 'noted' }] }],
      ['minor with unknown severity_tier', { ...pass2WithMinorNotes, issues_found: 1, findings: [{ fingerprint: 'src/app.ts:1:tu', severity: 'minor', severity_tier: 'mystery', action: 'noted' }] }],
      ['low with blocking:true', { ...pass2WithMinorNotes, issues_found: 1, findings: [{ fingerprint: 'src/app.ts:1:b', severity: 'low', blocking: true, action: 'noted' }] }],
      ['minor with gate', { ...pass2WithMinorNotes, issues_found: 1, findings: [{ fingerprint: 'src/app.ts:1:g', severity: 'minor', gate: 'RH1', action: 'noted' }] }],
      ['minor with gate_id', { ...pass2WithMinorNotes, issues_found: 1, findings: [{ fingerprint: 'src/app.ts:1:gid', severity: 'minor', gate_id: 'G-1', action: 'noted' }] }],
      ['undisposed minor with blocking:false', { ...pass2WithMinorNotes, issues_found: 1, findings: [{ fingerprint: 'src/app.ts:1:u', severity: 'minor', blocking: false }] }],
      ['high finding on clean pass 2', { ...pass2WithMinorNotes, issues_found: 1, findings: [{ fingerprint: 'src/app.ts:1:h', severity: 'high', action: 'noted' }] }],
      ['medium finding on clean pass 2', { ...pass2WithMinorNotes, issues_found: 1, findings: [{ fingerprint: 'src/app.ts:1:m', severity: 'medium', action: 'noted' }] }],
      ['CRITICAL with blocking:false', { ...pass2WithMinorNotes, issues_found: 1, findings: [{ fingerprint: 'src/app.ts:1:c', severity: 'CRITICAL', blocking: false, action: 'noted' }] }],
      ['low with status:open', { ...pass2WithMinorNotes, issues_found: 1, findings: [{ fingerprint: 'src/app.ts:1:so', severity: 'low', action: 'noted', status: 'open' }] }],
      ['minor with non-canonical action:non_blocking', { ...pass2WithMinorNotes, issues_found: 1, findings: [{ fingerprint: 'src/app.ts:1:nc', severity: 'minor', action: 'non_blocking' }] }],
      ['minor with status:advisory only (no action)', { ...pass2WithMinorNotes, issues_found: 1, findings: [{ fingerprint: 'src/app.ts:1:so2', severity: 'minor', status: 'advisory' }] }],
      ['blocking:false with severity_tier:critical', { ...pass2WithMinorNotes, issues_found: 1, findings: [{ fingerprint: 'src/app.ts:1:btc', severity: 'minor', severity_tier: 'critical', blocking: false, action: 'noted' }] }],
      ['blocking:false with non-string severity_tier', { ...pass2WithMinorNotes, issues_found: 1, findings: [{ fingerprint: 'src/app.ts:1:bt123', severity: 'minor', severity_tier: 123, blocking: false, action: 'noted' }] }],
      ['reopened fixed finding on pass 2', { ...pass2WithMinorNotes, issues_found: 1, findings: [{ fingerprint: 'src/app.ts:1:reop', severity: 'high', action: 'fixed', reopened: true }] }],
      ['pass 2 stamped UNVERIFIED', { ...pass2WithMinorNotes, review_freshness: { status: 'UNVERIFIED', reason: 'test' } }],
    ];
    for (const [label, badPass2] of blockedPass2Cases) {
      expect(clearByReview(fx.repo, { head: fixHead, baseRef: 'origin/main', rows: [raisedRow, badPass2], open }), 'review ' + label).toEqual([]);
      expect(clearByTrailer(fx.repo, { head: fixHead, baseRef: 'origin/main', rows: [raisedRow, badPass2], open }), 'trailer ' + label).toEqual([]);
    }

    // End-to-end bin/gstack-review-read stdout piped into clearByReview / clearByTrailer cannot erase disposition:'open'
    if (process.platform !== 'win32') {
      const slugBin = path.join(ROOT, 'bin', 'gstack-slug');
      const repoSlug = spawnSync('bash', [slugBin, '--get', 'REPO_SLUG'], { cwd: fx.repo, env: fx.env, encoding: 'utf8', timeout: 30_000 }).stdout.trim();
      const safeBranch = spawnSync('bash', [slugBin, '--get', 'BRANCH'], { cwd: fx.repo, env: fx.env, encoding: 'utf8', timeout: 30_000 }).stdout.trim();
      const cliLogPath = path.join(fx.stateRoot, 'projects', repoSlug, `${safeBranch}-reviews.jsonl`);
      fs.mkdirSync(path.dirname(cliLogPath), { recursive: true });
      const badDispPass2 = {
        ...pass2WithMinorNotes,
        issues_found: 1,
        findings: [{ fingerprint: 'src/app.ts:1:disp-open', severity: 'minor', action: 'noted', disposition: 'open' }],
      };
      fs.writeFileSync(cliLogPath, [raisedRow, badDispPass2].map(r => JSON.stringify(r)).join('\n') + '\n');
      const readCli = spawnSync('bash', [REVIEW_READ_BIN], { cwd: fx.repo, env: fx.env, encoding: 'utf8', timeout: 30_000 });
      expect(readCli.status, readCli.stderr).toBe(0);
      const pipedRows = readCli.stdout.split('---CONFIG---')[0]!.trim().split('\n').map(l => JSON.parse(l));
      expect(pipedRows[1].review_freshness?.status).toBe('UNVERIFIED');
      expect(clearByReview(fx.repo, { head: fixHead, baseRef: 'origin/main', rows: pipedRows, open })).toEqual([]);
      expect(clearByTrailer(fx.repo, { head: fixHead, baseRef: 'origin/main', rows: pipedRows, open })).toEqual([]);

      // Claimed high + disposition:'fixed' (no action) and sibling interactive restored gate + disposition:'open' stay blocked through bin/gstack-review-read
      const unactionedHighFixed = {
        ...pass2WithMinorNotes,
        issues_found: 1,
        findings: [{ fingerprint: 'src/app.ts:1:hi-disp', severity: 'high', disposition: 'fixed' }],
      };
      const siblingGateOpenDisp = {
        skill: 'adversarial-review',
        via: 'ship',
        status: 'clean',
        issues_found: 0,
        critical: 0,
        completed: true,
        commit_full: fixHead,
        tree: pass2WithMinorNotes.tree,
        timestamp: new Date(Date.now() + 2000).toISOString(),
        findings: [{ fingerprint: 'src/app.ts:1:g-open', severity: 'CRITICAL', gate: 'RH1', actor: 'interactive', action: 'restored', disposition: 'open' }],
      };
      fs.writeFileSync(cliLogPath, [raisedRow, unactionedHighFixed].map(r => JSON.stringify(r)).join('\n') + '\n');
      const pipedHi = spawnSync('bash', [REVIEW_READ_BIN], { cwd: fx.repo, env: fx.env, encoding: 'utf8', timeout: 30_000 }).stdout.split('---CONFIG---')[0]!.trim().split('\n').map(l => JSON.parse(l));
      expect(clearByReview(fx.repo, { head: fixHead, baseRef: 'origin/main', rows: pipedHi, open })).toEqual([]);
      expect(clearByTrailer(fx.repo, { head: fixHead, baseRef: 'origin/main', rows: pipedHi, open })).toEqual([]);

      fs.writeFileSync(cliLogPath, [raisedRow, pass2WithMinorNotes, siblingGateOpenDisp].map(r => JSON.stringify(r)).join('\n') + '\n');
      const pipedGate = spawnSync('bash', [REVIEW_READ_BIN], { cwd: fx.repo, env: fx.env, encoding: 'utf8', timeout: 30_000 }).stdout.split('---CONFIG---')[0]!.trim().split('\n').map(l => JSON.parse(l));
      expect(pipedGate[2].findings[0].action).toBe('open');
      expect(pipedGate[2].findings[0].disposition).toBeUndefined();
      expect(clearByReview(fx.repo, { head: fixHead, baseRef: 'origin/main', rows: pipedGate, open })).toEqual([]);
      expect(clearByTrailer(fx.repo, { head: fixHead, baseRef: 'origin/main', rows: pipedGate, open })).toEqual([]);

      // Claimed high + action:'noted' + disposition:'fixed' strips closing disposition and stays blocked; action-less minor + disposition:'noted' preserves note disposition
      const hiActionNotedDispFixed = {
        ...pass2WithMinorNotes,
        issues_found: 1,
        findings: [{ fingerprint: 'src/app.ts:1:hi-nf', severity: 'high', action: 'noted', disposition: 'fixed' }],
      };
      fs.writeFileSync(cliLogPath, [raisedRow, hiActionNotedDispFixed].map(r => JSON.stringify(r)).join('\n') + '\n');
      const pipedHiNf = spawnSync('bash', [REVIEW_READ_BIN], { cwd: fx.repo, env: fx.env, encoding: 'utf8', timeout: 30_000 }).stdout.split('---CONFIG---')[0]!.trim().split('\n').map(l => JSON.parse(l));
      expect(pipedHiNf[1].findings[0].disposition).toBeUndefined();
      expect(clearByReview(fx.repo, { head: fixHead, baseRef: 'origin/main', rows: pipedHiNf, open })).toEqual([]);
      expect(clearByTrailer(fx.repo, { head: fixHead, baseRef: 'origin/main', rows: pipedHiNf, open })).toEqual([]);

      const minorDispOnly = {
        ...pass2WithMinorNotes,
        issues_found: 1,
        findings: [{ fingerprint: 'src/app.ts:1:m-dn', severity: 'minor', disposition: 'noted' }],
      };
      fs.writeFileSync(cliLogPath, [raisedRow, minorDispOnly].map(r => JSON.stringify(r)).join('\n') + '\n');
      const pipedMinorDn = spawnSync('bash', [REVIEW_READ_BIN], { cwd: fx.repo, env: fx.env, encoding: 'utf8', timeout: 30_000 }).stdout.split('---CONFIG---')[0]!.trim().split('\n').map(l => JSON.parse(l));
      expect(pipedMinorDn[1].findings[0].disposition).toBe('noted');
    }
  }, 30_000);

  test('clearByReview and clearByTrailer fail closed when sibling voice row carries blocking, tiered, gated, open, or undisposed findings', () => {
    const { fx, fixHead, raisedRow, pass2WithMinorNotes, siblingMinorNotes, open } = makeFixedBlockerFixture('feat/trailer-minor-bad-sib');
    const blockedSiblingCases: Array<[string, Record<string, unknown>]> = [
      ['sibling minor action:open', { ...siblingMinorNotes, issues_found: 1, findings: [{ fingerprint: 'src/app.ts:1:o', severity: 'minor', action: 'open' }] }],
      ['sibling minor critical severity_tier', { ...siblingMinorNotes, issues_found: 1, findings: [{ fingerprint: 'src/app.ts:1:tc', severity: 'minor', severity_tier: 'critical', action: 'noted' }] }],
      ['sibling minor unknown severity_tier', { ...siblingMinorNotes, issues_found: 1, findings: [{ fingerprint: 'src/app.ts:1:tu', severity: 'minor', severity_tier: 'mystery', action: 'noted' }] }],
      ['sibling low blocking:true', { ...siblingMinorNotes, issues_found: 1, findings: [{ fingerprint: 'src/app.ts:1:b', severity: 'low', blocking: true, action: 'noted' }] }],
      ['sibling minor gate', { ...siblingMinorNotes, issues_found: 1, findings: [{ fingerprint: 'src/app.ts:1:g', severity: 'minor', gate: 'RH1', action: 'noted' }] }],
      ['sibling high status:advisory', { ...siblingMinorNotes, issues_found: 1, findings: [{ fingerprint: 'src/app.ts:1:h', severity: 'high', action: 'noted', status: 'advisory' }] }],
      ['sibling undisposed low blocking:false', { ...siblingMinorNotes, issues_found: 1, findings: [{ fingerprint: 'src/app.ts:1:u', severity: 'low', blocking: false }] }],
      ['sibling action:non_blocking', { ...siblingMinorNotes, issues_found: 1, findings: [{ fingerprint: 'src/app.ts:1:nc', severity: 'minor', action: 'non_blocking' }] }],
      ['sibling status:advisory only (no action)', { ...siblingMinorNotes, issues_found: 1, findings: [{ fingerprint: 'src/app.ts:1:so2', severity: 'minor', status: 'advisory' }] }],
      ['sibling blocking:false severity_tier:critical', { ...siblingMinorNotes, issues_found: 1, findings: [{ fingerprint: 'src/app.ts:1:btc', severity: 'minor', severity_tier: 'critical', blocking: false, action: 'noted' }] }],
      ['sibling blocking:false severity_tier:123', { ...siblingMinorNotes, issues_found: 1, findings: [{ fingerprint: 'src/app.ts:1:bt123', severity: 'minor', severity_tier: 123, blocking: false, action: 'noted' }] }],
    ];
    for (const [label, badSibling] of blockedSiblingCases) {
      expect(clearByReview(fx.repo, { head: fixHead, baseRef: 'origin/main', rows: [raisedRow, pass2WithMinorNotes, badSibling], open }), 'review ' + label).toEqual([]);
      expect(clearByTrailer(fx.repo, { head: fixHead, baseRef: 'origin/main', rows: [raisedRow, pass2WithMinorNotes, badSibling], open }), 'trailer ' + label).toEqual([]);
    }
  }, 30_000);
});
