/**
 * Unified allowlist finding-state and severity classification regression suite:
 * verifies safe minor/low/advisory/non_blocking review notes across finding-state,
 * headless-artifacts, review-evidence, review-trailer-clearing, convergence approvals,
 * shadow telemetry, branch-review-starts, gate-dispositions, review-outside-defer,
 * review-eligibility, and bin/gstack-review-read.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { findingBlocks, rowHasOpenBlockingFinding } from '../lib/branch-review-starts';
import {
  allRecordedAccountedNotes,
  isSafeNonBlockingNote,
  sanitizeFindingDispositionForRead,
} from '../lib/finding-state';
import { dispositionedOn, ruledOn, showDispositioned } from '../lib/gate-dispositions';
import { deriveReviewStatus, isCriticalFinding, isOpenByAction, isOpenFinding } from '../lib/headless-artifacts';
import {
  classifyFindingOpenState,
  mapSeverity,
  resolveAuthoritativeRowFindings,
  resolveFindingBlockingAndSeverity,
} from '../lib/review-convergence-approvals';
import { evaluateConvergence } from '../lib/review-convergence';
import { deriveAuthoritativeConvergenceInput } from '../lib/review-convergence-log';
import { recordShadowConvergenceTelemetry } from '../lib/review-convergence-shadow';
import { validateShipRow } from '../lib/review-eligibility';
import {
  bindReview,
  captureReviewStart,
  deriveFromFindings,
  holdsOpen,
  prOutsideDiffChecker,
  reviewFreshness,
  rulingGap,
  stampGateFindings,
  unresolvedFinding,
  withCollectedFindings,
} from '../lib/review-evidence';
import { clearByReview, clearByTrailer } from '../lib/review-trailer-clearing';

const ROOT = path.resolve(import.meta.dir, '..');
const REVIEW_READ_BIN = path.join(ROOT, 'bin', 'gstack-review-read');
const SLUG_BIN = path.join(ROOT, 'bin', 'gstack-slug');
const tmpDirs: string[] = [];

afterEach(() => {
  while (tmpDirs.length) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = process.env): string {
  const r = spawnSync('git', args, { cwd, env, encoding: 'utf8', timeout: 30_000 });
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + r.stderr);
  return r.stdout.trim();
}

function makeGitFixture(branch = 'feat/non-blocking-notes') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-nb-notes-'));
  tmpDirs.push(root);
  fs.writeFileSync(path.join(root, '.gstack-test-fixture'), '1\n');
  const repo = path.join(root, 'repo');
  const origin = path.join(root, 'origin.git');
  const stateRoot = path.join(root, 'state');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(stateRoot, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GSTACK_STATE_ROOT: stateRoot,
    GSTACK_HOME: stateRoot,
    GSTACK_SESSION_KIND: 'unattended',
    GSTACK_APPROVALS_MIRROR: '0',
    GIT_AUTHOR_NAME: 'Test Author',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test Author',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  git(root, ['init', '--bare', origin], env);
  git(repo, ['init', '-b', 'main'], env);
  git(repo, ['remote', 'add', 'origin', origin], env);
  fs.mkdirSync(path.join(repo, '.gstack'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.gstack', 'ship-policy.json'), JSON.stringify({ review_scope: 'frozen' }) + '\n');
  fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const value = 1;\n');
  fs.writeFileSync(path.join(repo, 'src', 'untouched.ts'), 'export const untouched = 1;\n');
  git(repo, ['add', '-A'], env);
  git(repo, ['commit', '-m', 'init'], env);
  git(repo, ['push', '-u', 'origin', 'main'], env);
  git(repo, ['checkout', '-b', branch], env);
  fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const value = 2;\n');
  git(repo, ['add', '-A'], env);
  git(repo, ['commit', '-m', 'change app'], env);
  const head = () => git(repo, ['rev-parse', 'HEAD'], env);
  const tree = () => git(repo, ['rev-parse', 'HEAD^{tree}'], env);
  return { root, repo, stateRoot, env, head, tree };
}

function makeFixedBlockerFixture(branch: string) {
  const fx = makeGitFixture(branch);
  const raiseHead = fx.head();
  const raiseTree = fx.tree();
  const blockerId = 'p1/specialist-batched#1';
  const blockerFp = 'src/app.ts:1:correctness';
  const raisedAt = new Date(Date.now() - 10_000).toISOString();
  const raisedRow = {
    skill: 'review',
    via: 'ship',
    pass: 1,
    review_scope: 'frozen',
    status: 'issues_found',
    issues_found: 1,
    critical: 1,
    completed: true,
    converged: false,
    commit_full: raiseHead,
    tree: raiseTree,
    wtree: raiseTree,
    review_binding: { state: 'incomplete', start_wtree: raiseTree, end_wtree: raiseTree },
    timestamp: raisedAt,
    findings: [{ fingerprint: blockerFp, ledger_id: blockerId, severity: 'CRITICAL', action: 'open', blocking: true }],
  };
  fs.writeFileSync(path.join(fx.repo, 'src', 'app.ts'), 'export const value = 3;\n');
  git(fx.repo, ['add', '-A'], fx.env);
  git(fx.repo, ['commit', '-m', 'fix value', '--trailer', `Review-Finding: ${blockerId} reader=specialist-batched`], fx.env);
  const fixHead = fx.head();
  const fixTree = fx.tree();
  const pass2At = new Date(Date.now() - 5_000).toISOString();
  const pass2WithMinorNotes = {
    skill: 'review',
    via: 'ship',
    pass: 2,
    range_base: null,
    review_scope: 'frozen',
    status: 'clean',
    status_source: 'claimed',
    issues_found: 2,
    critical: 0,
    completed: true,
    converged: true,
    commit_full: fixHead,
    tree: fixTree,
    wtree: fixTree,
    review_binding: { state: 'verified', start_wtree: fixTree, end_wtree: fixTree },
    timestamp: pass2At,
    findings: [
      { fingerprint: 'src/app.ts:1:style', severity: 'minor', action: 'noted', status: 'advisory', blocking: false },
      { fingerprint: 'src/app.ts:1:nit', severity: 'low', action: 'noted', disposition: 'non_blocking' },
    ],
  };
  const siblingMinorNotes = {
    skill: 'adversarial-review',
    via: 'ship',
    status: 'clean',
    status_source: 'claimed',
    issues_found: 2,
    critical: 0,
    completed: true,
    converged: true,
    commit_full: fixHead,
    tree: fixTree,
    timestamp: new Date(Date.now() - 3_000).toISOString(),
    findings: [
      { fingerprint: 'src/app.ts:1:s1', severity: 'non_blocking', action: 'noted' },
      { fingerprint: 'src/app.ts:1:s2', severity: 'info', action: 'skipped', status: 'non_blocking' },
    ],
  };
  return { fx, raiseHead, fixHead, fixTree, blockerId, blockerFp, raisedRow, pass2WithMinorNotes, siblingMinorNotes, open: [{ id: blockerId, fingerprint: blockerFp }] };
}

describe('unified allowlist finding-state and severity classification', () => {
  // Value: protects=exhaustive base-vs-head truth table separating lifecycle state from blocking severity across
  //   all finding-state consumers; fails_when=advisory open escalates to medium, fixable/investigate fail null,
  //   open low drops from blockers, pending/rejected bypass allowlists, or reopened/regression fail open;
  //   seam=lib/finding-state.ts, headless-artifacts, review-convergence-approvals, review-evidence, branch-review-starts
  test('exhaustive truth-table matrix across severity, lifecycle, gate, and malformed schema shapes', () => {
    interface RowExpect {
      label: string;
      item: Record<string, unknown>;
      convBlocking: boolean;
      convSeverity: string | null;
      artifactOpen: boolean;
      diffUnresolved: boolean;
      safeNote: boolean;
      branchBlocks: boolean;
      convOpen?: boolean;
      convReopened?: boolean;
      convReg?: boolean;
    }

    const matrix: RowExpect[] = [
      // Open advisory/informational notes: lifecycle OPEN, blocking FALSE (exact base parity)
      { label: 'Informational disposition:open', item: { severity: 'Informational', disposition: 'open' }, convBlocking: false, convSeverity: 'advisory', artifactOpen: true, diffUnresolved: true, safeNote: false, branchBlocks: false, convOpen: true },
      { label: 'informational action:open', item: { severity: 'informational', action: 'open' }, convBlocking: false, convSeverity: 'advisory', artifactOpen: true, diffUnresolved: true, safeNote: false, branchBlocks: false, convOpen: true },
      { label: 'advisory status:open', item: { severity: 'advisory', status: 'open' }, convBlocking: false, convSeverity: 'advisory', artifactOpen: true, diffUnresolved: true, safeNote: false, branchBlocks: false, convOpen: true },
      { label: 'minor disposition:open', item: { severity: 'minor', disposition: 'open' }, convBlocking: false, convSeverity: 'advisory', artifactOpen: true, diffUnresolved: true, safeNote: false, branchBlocks: false, convOpen: true },
      { label: 'non_blocking status:open', item: { severity: 'non_blocking', status: 'open' }, convBlocking: false, convSeverity: 'advisory', artifactOpen: true, diffUnresolved: true, safeNote: false, branchBlocks: false, convOpen: true },
      { label: 'nit action:open', item: { severity: 'nit', action: 'open' }, convBlocking: false, convSeverity: 'advisory', artifactOpen: true, diffUnresolved: true, safeNote: false, branchBlocks: false, convOpen: true },

      // Safe recorded minor/low/advisory notes: non-blocking & resolved for diff review
      { label: 'minor noted', item: { severity: 'minor', action: 'noted' }, convBlocking: false, convSeverity: 'advisory', artifactOpen: true, diffUnresolved: false, safeNote: true, branchBlocks: false },
      { label: 'minor noted blocking:false', item: { severity: 'minor', action: 'noted', blocking: false }, convBlocking: false, convSeverity: 'advisory', artifactOpen: false, diffUnresolved: false, safeNote: true, branchBlocks: false },
      { label: 'low noted', item: { severity: 'low', action: 'noted' }, convBlocking: false, convSeverity: 'low', artifactOpen: true, diffUnresolved: false, safeNote: true, branchBlocks: false },
      { label: 'p3 skipped', item: { severity: 'p3', action: 'skipped', status: 'advisory' }, convBlocking: false, convSeverity: 'low', artifactOpen: true, diffUnresolved: false, safeNote: true, branchBlocks: false },
      { label: 'low deferred blocking:false', item: { severity: 'low', action: 'deferred', blocking: false }, convBlocking: false, convSeverity: 'low', artifactOpen: false, diffUnresolved: false, safeNote: true, branchBlocks: false },
      { label: 'non-blocking noted disp:non_blocking', item: { severity: 'non-blocking', action: 'noted', disposition: 'non_blocking' }, convBlocking: false, convSeverity: 'advisory', artifactOpen: true, diffUnresolved: false, safeNote: true, branchBlocks: false },
      { label: 'info noted status:non-blocking', item: { severity: 'info', action: 'noted', status: 'non-blocking' }, convBlocking: false, convSeverity: 'advisory', artifactOpen: true, diffUnresolved: false, safeNote: true, branchBlocks: false },

      // Open / bare low & p3 remain blocking in convergence (base parity + open-low protection)
      { label: 'low action:open', item: { severity: 'low', action: 'open' }, convBlocking: true, convSeverity: 'low', artifactOpen: true, diffUnresolved: true, safeNote: false, branchBlocks: false, convOpen: true },
      { label: 'bare low (no action)', item: { severity: 'low' }, convBlocking: true, convSeverity: 'low', artifactOpen: true, diffUnresolved: true, safeNote: false, branchBlocks: false, convOpen: true },
      { label: 'p3 status:open', item: { severity: 'p3', status: 'open' }, convBlocking: true, convSeverity: 'low', artifactOpen: true, diffUnresolved: true, safeNote: false, branchBlocks: false, convOpen: true },
      { label: 'low action:pending', item: { severity: 'low', action: 'pending' }, convBlocking: true, convSeverity: 'low', artifactOpen: true, diffUnresolved: true, safeNote: false, branchBlocks: false, convOpen: true },

      // Step 11 fixable & investigate schema shapes
      { label: 'fixable open', item: { severity: 'fixable', action: 'open' }, convBlocking: true, convSeverity: 'high', artifactOpen: true, diffUnresolved: true, safeNote: false, branchBlocks: false },
      { label: 'fixable blocking:false deferred', item: { severity: 'fixable', blocking: false, action: 'deferred' }, convBlocking: false, convSeverity: 'high', artifactOpen: false, diffUnresolved: false, safeNote: false, branchBlocks: false },
      { label: 'investigate blocking:false', item: { severity: 'investigate', blocking: false }, convBlocking: false, convSeverity: 'advisory', artifactOpen: true, diffUnresolved: true, safeNote: false, branchBlocks: false },
      { label: 'investigate blocking:true', item: { severity: 'investigate', blocking: true, action: 'open' }, convBlocking: true, convSeverity: 'medium', artifactOpen: true, diffUnresolved: true, safeNote: false, branchBlocks: true },

      // Omitted severity + blocking:false (base parity) vs present unknown/blank severity/tier (fail closed)
      { label: 'omitted severity blocking:false noted', item: { blocking: false, action: 'noted' }, convBlocking: false, convSeverity: null, artifactOpen: false, diffUnresolved: false, safeNote: false, branchBlocks: false },
      { label: 'unknown severity blocking:false', item: { severity: 'mystery', blocking: false, action: 'noted' }, convBlocking: true, convSeverity: null, artifactOpen: true, diffUnresolved: true, safeNote: false, branchBlocks: false },
      { label: 'blank severity_tier blocking:false', item: { severity: 'minor', severity_tier: '', blocking: false, action: 'noted' }, convBlocking: true, convSeverity: null, artifactOpen: true, diffUnresolved: true, safeNote: false, branchBlocks: true },
      { label: 'numeric severity_tier blocking:false', item: { severity: 'minor', severity_tier: 123, blocking: false, action: 'noted' }, convBlocking: true, convSeverity: null, artifactOpen: true, diffUnresolved: true, safeNote: false, branchBlocks: true },

      // disposition:rejected & action precedence
      { label: 'High disposition:rejected (action-less)', item: { severity: 'High', disposition: 'rejected' }, convBlocking: true, convSeverity: 'high', artifactOpen: false, diffUnresolved: true, safeNote: false, branchBlocks: false, convOpen: true },
      { label: 'Informational disposition:rejected (action-less)', item: { severity: 'Informational', disposition: 'rejected' }, convBlocking: false, convSeverity: 'advisory', artifactOpen: false, diffUnresolved: true, safeNote: false, branchBlocks: false, convOpen: true },
      { label: 'CRITICAL action:fixed + disposition:rejected', item: { severity: 'CRITICAL', action: 'fixed', disposition: 'rejected' }, convBlocking: true, convSeverity: 'high', artifactOpen: true, diffUnresolved: true, safeNote: false, branchBlocks: true, convOpen: true },
      { label: 'critical action:resolved + disposition:rejected', item: { severity: 'critical', action: 'resolved', disposition: 'rejected' }, convBlocking: true, convSeverity: 'critical', artifactOpen: true, diffUnresolved: true, safeNote: false, branchBlocks: true, convOpen: true },
      { label: 'critical action:noted + disposition:fixed', item: { severity: 'critical', action: 'noted', disposition: 'fixed' }, convBlocking: true, convSeverity: 'critical', artifactOpen: true, diffUnresolved: true, safeNote: false, branchBlocks: true, convOpen: true },
      { label: 'critical action:noted + status:fixed', item: { severity: 'critical', action: 'noted', status: 'fixed' }, convBlocking: true, convSeverity: 'critical', artifactOpen: true, diffUnresolved: true, safeNote: false, branchBlocks: true, convOpen: true },
      { label: 'critical action:rejected + disposition:fixed', item: { severity: 'critical', action: 'rejected', disposition: 'fixed' }, convBlocking: true, convSeverity: 'critical', artifactOpen: true, diffUnresolved: true, safeNote: false, branchBlocks: true, convOpen: true },
      { label: 'critical action:pending + status:resolved', item: { severity: 'critical', action: 'pending', status: 'resolved' }, convBlocking: true, convSeverity: 'critical', artifactOpen: true, diffUnresolved: true, safeNote: false, branchBlocks: true, convOpen: true },
      { label: 'critical disposition:fixed + status:open', item: { severity: 'critical', disposition: 'fixed', status: 'open' }, convBlocking: true, convSeverity: 'critical', artifactOpen: true, diffUnresolved: true, safeNote: false, branchBlocks: true, convOpen: true },
      { label: 'critical disposition:fixed + blocking:yes', item: { severity: 'critical', disposition: 'fixed', blocking: 'yes' }, convBlocking: true, convSeverity: 'critical', artifactOpen: true, diffUnresolved: true, safeNote: false, branchBlocks: true, convOpen: true },
      { label: 'critical action:OPEN + disposition:fixed', item: { severity: 'critical', action: 'OPEN', disposition: 'fixed' }, convBlocking: true, convSeverity: 'critical', artifactOpen: true, diffUnresolved: true, safeNote: false, branchBlocks: true, convOpen: true },

      // pending / deferred / unknown tokens on gates and notes
      { label: 'interactive restored gate + disposition:pending', item: { severity: 'CRITICAL', gate: 'RH1', actor: 'interactive', action: 'restored', disposition: 'pending' }, convBlocking: true, convSeverity: 'high', artifactOpen: true, diffUnresolved: true, safeNote: false, branchBlocks: true, convOpen: true },
      { label: 'interactive kept gate + status:deferred', item: { severity: 'CRITICAL', gate: 'RH1', actor: 'interactive', action: 'kept', status: 'deferred' }, convBlocking: true, convSeverity: 'high', artifactOpen: true, diffUnresolved: true, safeNote: false, branchBlocks: true, convOpen: true },
      { label: 'interactive restored gate clean', item: { severity: 'CRITICAL', gate: 'RH1', actor: 'interactive', action: 'restored' }, convBlocking: true, convSeverity: 'high', artifactOpen: true, diffUnresolved: false, safeNote: false, branchBlocks: true, convOpen: false },
      { label: 'minor blocking:false noted + status:pending', item: { severity: 'minor', blocking: false, action: 'noted', status: 'pending' }, convBlocking: false, convSeverity: 'advisory', artifactOpen: true, diffUnresolved: true, safeNote: false, branchBlocks: false, convOpen: true },
      { label: 'minor action:pending', item: { severity: 'minor', action: 'pending' }, convBlocking: false, convSeverity: 'advisory', artifactOpen: true, diffUnresolved: true, safeNote: false, branchBlocks: false, convOpen: true },
      { label: 'minor action:bogus_unknown', item: { severity: 'minor', action: 'bogus_unknown' }, convBlocking: true, convSeverity: 'medium', artifactOpen: true, diffUnresolved: true, safeNote: false, branchBlocks: false, convOpen: true },

      // reopened / is_regression / new_regression across action, status, disposition
      { label: 'minor noted + reopened:true', item: { severity: 'minor', action: 'noted', reopened: true }, convBlocking: true, convSeverity: 'medium', artifactOpen: true, diffUnresolved: true, safeNote: false, branchBlocks: true, convOpen: true, convReopened: true },
      { label: 'minor noted + is_regression:true', item: { severity: 'minor', action: 'noted', is_regression: true }, convBlocking: true, convSeverity: 'medium', artifactOpen: true, diffUnresolved: true, safeNote: false, branchBlocks: true, convOpen: true, convReg: true },
      { label: 'high disposition:reopened', item: { severity: 'high', disposition: 'reopened' }, convBlocking: true, convSeverity: 'high', artifactOpen: true, diffUnresolved: true, safeNote: false, branchBlocks: true, convOpen: true, convReopened: true },
      { label: 'high action:new_regression', item: { severity: 'high', action: 'new_regression' }, convBlocking: true, convSeverity: 'high', artifactOpen: true, diffUnresolved: true, safeNote: false, branchBlocks: true, convOpen: true, convReg: true },
      { label: 'high disposition:new_regression', item: { severity: 'high', disposition: 'new_regression' }, convBlocking: true, convSeverity: 'high', artifactOpen: true, diffUnresolved: true, safeNote: false, branchBlocks: true, convOpen: true, convReg: true },

      // CRITICAL floor & gate invariants in branch-review-starts
      { label: 'CRITICAL blocking:false noted', item: { severity: 'CRITICAL', blocking: false, action: 'noted' }, convBlocking: true, convSeverity: 'high', artifactOpen: true, diffUnresolved: true, safeNote: false, branchBlocks: true },
      { label: 'minor severity_tier:critical noted', item: { severity: 'minor', severity_tier: 'critical', blocking: false, action: 'noted' }, convBlocking: true, convSeverity: 'critical', artifactOpen: true, diffUnresolved: true, safeNote: false, branchBlocks: true },
      { label: 'minor gate:true noted', item: { severity: 'minor', gate: true, blocking: false, action: 'noted' }, convBlocking: true, convSeverity: 'medium', artifactOpen: true, diffUnresolved: true, safeNote: false, branchBlocks: true },
      { label: 'minor gate_id noted', item: { severity: 'minor', gate_id: 'G-1', blocking: false, action: 'noted' }, convBlocking: true, convSeverity: 'medium', artifactOpen: true, diffUnresolved: true, safeNote: false, branchBlocks: true },
    ];

    for (const row of matrix) {
      expect(resolveFindingBlockingAndSeverity(row.item), 'conv ' + row.label).toEqual({
        isBlocking: row.convBlocking,
        severity: row.convSeverity as any,
      });
      expect(isOpenFinding(row.item), 'artifactOpen ' + row.label).toBe(row.artifactOpen);
      expect(unresolvedFinding(row.item), 'diffUnresolved ' + row.label).toBe(row.diffUnresolved);
      expect(isSafeNonBlockingNote(row.item), 'safeNote ' + row.label).toBe(row.safeNote);
      expect(findingBlocks(row.item), 'branchBlocks ' + row.label).toBe(row.branchBlocks);
      const st = classifyFindingOpenState(row.item);
      if (row.convOpen !== undefined) expect(st.isOpen, 'convOpen ' + row.label).toBe(row.convOpen);
      if (row.convReopened !== undefined) expect(st.isReopened, 'convReopened ' + row.label).toBe(row.convReopened);
      if (row.convReg !== undefined) expect(st.isReg, 'convReg ' + row.label).toBe(row.convReg);
    }

    // Extra direct checks on mapSeverity, isCriticalFinding, isOpenByAction, and branch-review-starts rowHasOpenBlockingFinding
    expect(mapSeverity('minor')).toBe('advisory');
    expect(mapSeverity('non_blocking')).toBe('advisory');
    expect(mapSeverity('non-blocking')).toBe('advisory');
    expect(mapSeverity('fixable')).toBe('high');
    expect(mapSeverity('investigate')).toBe('advisory');
    expect(mapSeverity('high', 'minor')).toBe('advisory');
    expect(mapSeverity('minor', 'critical')).toBe('critical');
    expect(mapSeverity('minor', '')).toBeNull();
    expect(isCriticalFinding({ severity: 'minor', severity_tier: 'critical' })).toBe(true);
    expect(isCriticalFinding({ severity: '[P0]' })).toBe(true);
    expect(isOpenByAction({ severity: 'minor', action: 'noted', blocking: false })).toBe(false);
    expect(isOpenByAction({ severity: 'minor', severity_tier: '', action: 'noted', blocking: false })).toBe(true);
    expect(rowHasOpenBlockingFinding({ findings: [{ severity: 'CRITICAL', action: 'fixed', disposition: '' }] })).toBe(true);
    expect(rowHasOpenBlockingFinding({ findings: [{ severity: 'CRITICAL', action: 'fixed', disposition: 123 }] })).toBe(true);
    expect(rowHasOpenBlockingFinding({ findings: [{ gate: true, actor: 'interactive', action: 'restored' }] })).toBe(true);
    expect(rowHasOpenBlockingFinding({ findings: [{ severity: 'CRITICAL', action: 'fixed' }] })).toBe(false);
    expect(holdsOpen({ severity: 'low', action: 'noted', blocking: 'yes' })).toBe(true);
    expect(holdsOpen({ severity: 'low', action: 'noted', gate_id: 'G-1' })).toBe(true);
  });

  // Value: protects=convergence log derivation and shadow telemetry keep open advisory/informational/minor notes
  //   as cosmetic_advisory (not medium blockers), map fixable/investigate cleanly, and preserve open-low and
  //   regression/reopened stop gates; fails_when=open advisory aborts with unlocated_blocking_finding or counts as medium;
  //   seam=deriveConvergenceInputFromReviewLog, recordShadowConvergenceTelemetry
  test('convergence log derivation and shadow telemetry separate open advisory notes from substantive blockers', () => {
    const branch = 'feat/conv-open-advisory';
    const fx = makeGitFixture(branch);
    const h1 = fx.head();
    const t1 = fx.tree();
    fs.writeFileSync(path.join(fx.repo, 'src', 'app.ts'), 'export const value = 3;\n');
    git(fx.repo, ['add', '-A'], fx.env);
    git(fx.repo, ['commit', '-m', 'fix blocker'], fx.env);
    const h2 = fx.head();
    const t2 = fx.tree();
    const branchId = createHash('sha256').update(branch).digest('hex');
    const logPath = path.join(fx.stateRoot, 'projects', 'demo', 'feat-conv-open-advisory-reviews.jsonl');
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    const round1 = {
      skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen',
      status: 'issues_found', issues_found: 1, critical: 0, completed: true, converged: false,
      commit_full: h1, tree: t1, wtree: t1,
      review_binding: { state: 'incomplete', start_wtree: t1, end_wtree: t1, branch_id: branchId },
      timestamp: '2026-12-16T00:00:00Z',
      findings: [{ severity: 'high', action: 'open', path: 'src/app.ts', line: 1, category: 'bug', fingerprint: 'src/app.ts:1:bug' }],
    };
    const mkRound2 = (findings: Array<Record<string, unknown>>) => ({
      skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen',
      status: 'issues_found', issues_found: findings.length, critical: 0, completed: true, converged: false,
      commit_full: h2, tree: t2, wtree: t2,
      review_binding: { state: 'incomplete', start_wtree: t2, end_wtree: t2, branch_id: branchId },
      timestamp: '2026-12-16T00:05:00Z',
      findings,
    });
    const summary: any = {
      branch,
      slug: 'demo',
      file: path.join(fx.root, 'ledger.json'),
      review_log: logPath,
      revision: { head: h2, tree: t2, wtree: t2, dirty: false },
      cap: 2,
      rounds: 2,
      full: 2,
      scoped: 0,
      runs: 2,
      preserved_evidence: [],
      unresolved_blockers: [],
      unconsumed_starts: [],
      evidence: { valid: false, head: h2, tree: t2, wtree: t2, source: 'none', reason: 'unverified' },
      records: [
        { id: 'r1', round_kind: 'full', pass_id: 'p1', head: h1, tree: t1, wtree: t1, base: 'main', started_at: '2026-12-16T00:00:00Z', completed_at: '2026-12-16T00:01:00Z', status: 'issues_found', blocking_open: ['src/app.ts:1:bug'] },
        { id: 'r2', round_kind: 'full', pass_id: 'p2', head: h2, tree: t2, wtree: t2, base: 'main', started_at: '2026-12-16T00:05:00Z', completed_at: '2026-12-16T00:06:00Z', status: 'issues_found', blocking_open: [] },
      ],
      stops: [],
    };
    const ledger: any = { v: 1, branch, slug: 'demo', updated_at: '2026-12-16T00:06:00Z', rounds: [], stops: [] };
    const nowMs = Date.parse('2026-12-16T00:07:00Z');

    // Unlocated open Informational + minor + safe low noted + investigate blocking:false -> cosmetic_advisory & advisory_only_no_extra_pass
    const round2Advisory = mkRound2([
      { severity: 'Informational', disposition: 'open', title: 'consider helper rename' },
      { severity: 'minor', status: 'open', summary: 'minor formatting note' },
      { severity: 'low', action: 'noted', path: 'src/app.ts', line: 1, category: 'style', fingerprint: 'src/app.ts:1:style' },
      { severity: 'investigate', blocking: false, summary: 'optional follow-up' },
      { severity: 'fixable', blocking: false, action: 'deferred', path: 'src/app.ts', line: 1, category: 'polish', fingerprint: 'src/app.ts:1:polish' },
    ]);
    fs.writeFileSync(logPath, [round1, round2Advisory].map(r => JSON.stringify(r)).join('\n') + '\n');
    const derived = deriveAuthoritativeConvergenceInput(fx.repo, fx.env, { summary, ledger, base: 'main', persistedState: null, priorStopLocked: false, nowMs });
    expect(derived.ok, derived.ok ? '' : derived.reason).toBe(true);
    if (derived.ok && derived.input) {
      const r2 = derived.input.rounds[1]!;
      const explicitR2 = r2.findings.filter(f => !f.finding_id.startsWith('r2-closed-'));
      expect(explicitR2.every(f => f.classification === 'cosmetic_advisory')).toBe(true);
      const decision = evaluateConvergence(derived.input);
      expect(decision.decision).toBe('advisory_only_no_extra_pass');
    }

    const shadow = recordShadowConvergenceTelemetry(fx.repo, fx.env, {
      summary, ledger, eventKind: 'plan', nextStep: 'done', standingAllowed: true, standingMode: 'normal', nowMs, allowCreateProjectDir: true,
    });
    expect(shadow).not.toBeNull();
    expect(shadow?.findings.open_medium).toBe(0);
    expect(shadow?.findings.open_high).toBe(0);
    expect(shadow?.findings.open_low).toBe(1);
    expect(shadow?.findings.cosmetic_only_findings).toBe(3);

    // Negative control 1: explicitly open low finding stays substantive_blocker (not cosmetic_advisory)
    const round2OpenLow = mkRound2([{ severity: 'low', action: 'open', path: 'src/app.ts', line: 1, category: 'bug2', fingerprint: 'src/app.ts:1:bug2' }]);
    fs.writeFileSync(logPath, [round1, round2OpenLow].map(r => JSON.stringify(r)).join('\n') + '\n');
    const derivedLow = deriveAuthoritativeConvergenceInput(fx.repo, fx.env, { summary, ledger, base: 'main', persistedState: null, priorStopLocked: false, nowMs });
    expect(derivedLow.ok, derivedLow.ok ? '' : derivedLow.reason).toBe(true);
    if (derivedLow.ok && derivedLow.input) {
      const f = derivedLow.input.rounds[1]!.findings.find(x => x.root_cause_id.includes('bug2'))!;
      expect(f.classification).toBe('substantive_blocker');
      expect(f.severity).toBe('low');
    }

    // Negative control 2: unknown severity with blocking:false fails closed with unknown_blocking_severity
    const round2BadSev = mkRound2([{ severity: 'mystery', blocking: false, action: 'noted', path: 'src/app.ts', line: 1, category: 'bug3', fingerprint: 'src/app.ts:1:bug3' }]);
    fs.writeFileSync(logPath, [round1, round2BadSev].map(r => JSON.stringify(r)).join('\n') + '\n');
    const derivedBad = deriveAuthoritativeConvergenceInput(fx.repo, fx.env, { summary, ledger, base: 'main', persistedState: null, priorStopLocked: false, nowMs });
    expect(derivedBad.ok).toBe(false);
    if (!derivedBad.ok) expect(derivedBad.reason).toBe('unknown_blocking_severity');
  }, 30_000);

  // Value: protects=withCollectedFindings hydrates derived clean rows with findings_sha256 tamper verification,
  //   allRecordedAccountedNotes enforces distinct keys and allows fixed+minor mixes, rulings/gate dispositions reject
  //   reopened/rejected/pending state, and bin/gstack-review-read enforces allowlist disposition sanitization;
  //   fails_when=derived clean CRITICAL disposition:deferred clears CURRENT, duplicate low notes spoof issues_found,
  //   or gstack-review-read erases pending/open/rejected dispositions;
  //   seam=withCollectedFindings, reviewFreshness, bindReview, dispositionedOn, ruledOn, showDispositioned, bin/gstack-review-read
  test('withCollectedFindings, reviewFreshness, rulings/dispositions, and bin/gstack-review-read enforce allowlist boundaries', () => {
    const fx = makeGitFixture('feat/freshness-allowlist');
    const head = fx.head();
    const w = fx.tree();
    const verifier = prOutsideDiffChecker(fx.repo, 'main', head)!;
    expect(verifier).toBeDefined();

    const mkClean = (extra: Record<string, unknown> = {}) => ({
      skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen',
      status: 'clean', status_source: 'claimed', issues_found: 2, critical: 0,
      completed: true, converged: true, commit_full: head, tree: w, wtree: w,
      review_binding: { state: 'verified', start_wtree: w, end_wtree: w },
      timestamp: '2026-12-16T00:00:00Z',
      findings: [
        { fingerprint: 'src/app.ts:1:m1', severity: 'minor', action: 'noted' },
        { fingerprint: 'src/app.ts:1:m2', severity: 'low', action: 'skipped', status: 'advisory' },
      ],
      ...extra,
    });

    // 1. Accounted minor notes + mixed fixed+minor notes grade CURRENT; duplicated fingerprint or unkeyed notes stay UNVERIFIED
    expect(reviewFreshness(mkClean(), w)?.status).toBe('CURRENT');
    expect(reviewFreshness(mkClean({
      findings: [
        { fingerprint: 'src/app.ts:1:fx', severity: 'high', action: 'fixed' },
        { fingerprint: 'src/app.ts:1:m1', severity: 'minor', action: 'noted' },
      ],
    }), w)?.status).toBe('CURRENT');
    expect(allRecordedAccountedNotes(mkClean({
      issues_found: 2,
      findings: [
        { fingerprint: 'src/app.ts:1:dup', severity: 'minor', action: 'noted' },
        { fingerprint: 'src/app.ts:1:dup', severity: 'minor', action: 'noted' },
      ],
    }))).toBe(false);
    expect(reviewFreshness(mkClean({
      issues_found: 2,
      findings: [
        { fingerprint: 'src/app.ts:1:dup', severity: 'minor', action: 'noted' },
        { fingerprint: 'src/app.ts:1:dup', severity: 'minor', action: 'noted' },
      ],
    }), w)?.status).toBe('UNVERIFIED');
    expect(reviewFreshness(mkClean({
      issues_found: 1,
      findings: [{ severity: 'minor', action: 'noted' }],
    }), w)?.status).toBe('UNVERIFIED');

    // 2. withCollectedFindings hydrates & verifies derived clean rows (including findings_sha256)
    const fixedFile = path.join(fx.root, 'derived-clean-fixed.jsonl');
    const fixedRaw = JSON.stringify({ fingerprint: 'src/app.ts:1:fx', severity: 'CRITICAL', action: 'fixed' }) + '\n';
    fs.writeFileSync(fixedFile, fixedRaw);
    const derivedCleanFixed: Record<string, any> = {
      ...mkClean({ status: 'clean', status_source: 'derived', issues_found: 1, critical: 0, unresolved: 0, critical_gaps: 0, findings_total: 1, findings_open: 0, findings_resolved: 1, findings: undefined }),
      findings_file: fixedFile,
      findings_sha256: createHash('sha256').update(fixedRaw).digest('hex'),
    };
    withCollectedFindings([derivedCleanFixed]);
    expect(derivedCleanFixed.findings_unread).toBeUndefined();
    expect(reviewFreshness(derivedCleanFixed, w, new Set(), new Set(), undefined, verifier)?.status).toBe('CURRENT');

    for (const badAutoplanDisp of ['deferred', 'accepted', 'rejected']) {
      const fPath = path.join(fx.root, `derived-clean-crit-${badAutoplanDisp}.jsonl`);
      const raw = JSON.stringify({ fingerprint: 'src/app.ts:1:c', severity: 'CRITICAL', disposition: badAutoplanDisp }) + '\n';
      fs.writeFileSync(fPath, raw);
      const row: Record<string, any> = {
        ...mkClean({ status: 'clean', status_source: 'derived', issues_found: 1, critical: 0, unresolved: 0, critical_gaps: 0, findings_total: 1, findings_open: 0, findings_resolved: 1, findings: undefined }),
        findings_file: fPath,
        findings_sha256: createHash('sha256').update(raw).digest('hex'),
      };
      withCollectedFindings([row]);
      expect(row.findings_unread, badAutoplanDisp).toBeUndefined();
      expect(reviewFreshness(row, w, new Set(), new Set(), undefined, verifier)?.status, badAutoplanDisp).toBe('UNVERIFIED');
    }

    const tamperedClean: Record<string, any> = { ...derivedCleanFixed, findings: undefined, findings_sha256: '0'.repeat(64) };
    withCollectedFindings([tamperedClean]);
    expect(tamperedClean.findings_unread).toContain('digest');
    expect(reviewFreshness(tamperedClean, w, new Set(), new Set(), undefined, verifier)?.status).toBe('UNVERIFIED');

    // 3. Positive-then-negative ruled derived row with real src/untouched.ts on main:
    //    valid outside-defer + ruled P1 clears CURRENT; adding disposition:rejected or unruled high+disposition:accepted fails UNVERIFIED
    const baseRuledDerived = (extraFinding: Record<string, unknown>) => ({
      skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen',
      status: 'issues_open', status_source: 'derived', issues_found: 2, critical: 1, unresolved: 2, critical_gaps: 1, findings_open: 2,
      completed: true, converged: false, commit_full: head, tree: w, wtree: undefined,
      review_binding: { state: 'incomplete', start_wtree: w, end_wtree: w },
      findings: [
        { fingerprint: 'src/app.ts:1:p1', path: 'src/app.ts', severity: 'high', action: 'open', blocking: true },
        extraFinding,
      ],
    });
    const ruledP1 = new Set(['src/app.ts:1:p1']);
    const validOutside = { fingerprint: 'src/untouched.ts:1:pre', path: 'src/untouched.ts', severity: 'CRITICAL', locus: 'outside', scope: 'defer', action: 'deferred' };
    expect(reviewFreshness(baseRuledDerived(validOutside), w, ruledP1, new Set(), undefined, verifier)?.status).toBe('CURRENT');
    expect(reviewFreshness(baseRuledDerived({ ...validOutside, disposition: 'rejected' }), w, ruledP1, new Set(), undefined, verifier)?.status).toBe('UNVERIFIED');
    expect(reviewFreshness(baseRuledDerived({ fingerprint: 'src/app.ts:1:hi-acc', path: 'src/app.ts', severity: 'high', disposition: 'accepted' }), w, ruledP1, new Set(), undefined, verifier)?.status).toBe('UNVERIFIED');

    // 4. dispositionedOn / ruledOn / showDispositioned reject reopened, regressed, pending, and rejected state
    const gateDisp: any = { finding: 'src/app.ts:1:g', gate_id: 'G-1', head, by: 'owner', reason: 'ok', words: 'keep', at: '2026-12-16T00:00:00Z', approval: 'app-g1' };
    const rulingNote: any = { finding: 'src/app.ts:1:r', head, by: 'owner', reason: 'ok', words: 'note', at: '2026-12-16T00:00:00Z', approval: 'app-r1' };
    const badGateRow: Record<string, any> = {
      commit_full: head,
      findings: [{ fingerprint: 'src/app.ts:1:g', gate: 'RH1', gate_id: 'G-1', actor: 'unattended', action: 'open', disposition: 'rejected' }],
    };
    expect(dispositionedOn(fx.repo, badGateRow, [gateDisp])).toEqual([]);
    showDispositioned(badGateRow, [gateDisp]);
    expect(badGateRow.findings[0].action).toBe('open');
    expect(badGateRow.findings[0].disposition).toBe('rejected');

    const reopenedRuledRow: Record<string, any> = {
      commit_full: head,
      findings: [{ fingerprint: 'src/app.ts:1:r', severity: 'high', action: 'open', reopened: true }],
    };
    expect(ruledOn(fx.repo, reopenedRuledRow, [rulingNote])).toEqual([]);

    // 4b. Interactively closed gate + owner-ruled sibling clears CURRENT while contradictory/unattended gates stay UNVERIFIED
    const mkClaimedStoppedWithGate = (gateFinding: Record<string, unknown>) => ({
      skill: 'review', via: 'ship', completed: true, converged: false, status: 'issues_found',
      issues_found: 2, critical: 0, wtree: w, commit_full: head,
      review_binding: { state: 'incomplete', start_wtree: w, end_wtree: w },
      findings: [
        gateFinding,
        { fingerprint: 'src/app.ts:1:p1', severity: 'high', action: 'open' },
      ],
    });
    expect(reviewFreshness(mkClaimedStoppedWithGate({ fingerprint: 'src/app.ts:2:g', gate: 'RH-1', gate_id: 'G-1', actor: 'interactive', action: 'restored' }), w, ruledP1)?.status).toBe('CURRENT');
    expect(reviewFreshness(mkClaimedStoppedWithGate({ fingerprint: 'src/app.ts:2:g', gate: 'RH-1', gate_id: 'G-1', actor: 'interactive', action: 'kept', blocking: false }), w, ruledP1)?.status).toBe('CURRENT');
    expect(reviewFreshness(mkClaimedStoppedWithGate({ fingerprint: 'src/app.ts:2:g', gate: 'RH-1', gate_id: 'G-1', actor: 'interactive', action: 'restored', disposition: 'pending' }), w, ruledP1)?.status).toBe('UNVERIFIED');
    expect(reviewFreshness(mkClaimedStoppedWithGate({ fingerprint: 'src/app.ts:2:g', gate: 'RH-1', gate_id: 'G-1', actor: 'unattended', action: 'kept' }), w, ruledP1)?.status).toBe('UNVERIFIED');

    // 5. Interactive stampGateFindings forces open on gate:true, blank gate, gate_id-only; validateShipRow honors severity_tier:critical
    const interactiveGates = [
      { fingerprint: 'src/app.ts:1:gt', gate: true, action: 'kept', reason: 'r' },
      { fingerprint: 'src/app.ts:1:gb', gate: '   ', gate_id: 'G-2', action: 'kept', reason: 'r' },
      { fingerprint: 'src/app.ts:1:gid', gate_id: 'G-3', action: 'kept', reason: 'r' },
    ];
    stampGateFindings(interactiveGates, 'interactive');
    expect(interactiveGates.map(g => g.action)).toEqual(['open', 'open', 'open']);
    expect(() => validateShipRow({
      skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', completed: true, converged: false,
      issues_found: 1, critical: 1,
      findings: [{ fingerprint: 'src/app.ts:1:tc', severity: 'minor', severity_tier: 'critical', action: 'open' }],
    })).not.toThrow();

    // 6. bindReview refuses auto-clean promotion on contradictory/pending/blank-tier findings
    const bindEnv: NodeJS.ProcessEnv = {
      ...fx.env,
      GSTACK_REVIEW_DIR: path.join(fx.root, 'starts'),
      GSTACK_REVIEW_REPO: fx.repo,
      GSTACK_REVIEW_BRANCH: 'feat/freshness-allowlist',
      GSTACK_STAMP_WTREE: w,
      GSTACK_STAMP_COMMIT_FULL: head,
      GSTACK_STAMP_TREE: w,
    };
    for (const [label, badF] of [
      ['CRITICAL fixed + disposition:rejected', { fingerprint: 'src/app.ts:1:fr', severity: 'CRITICAL', action: 'fixed', disposition: 'rejected' }],
      ['CRITICAL fixed + status:reopened', { fingerprint: 'src/app.ts:1:fsr', severity: 'CRITICAL', action: 'fixed', status: 'reopened' }],
      ['minor blocking:false noted + status:pending', { fingerprint: 'src/app.ts:1:mp', severity: 'minor', blocking: false, action: 'noted', status: 'pending' }],
      ['minor + blank severity_tier + blocking:false', { fingerprint: 'src/app.ts:1:bt', severity: 'minor', severity_tier: '', blocking: false, action: 'noted' }],
    ] as Array<[string, Record<string, unknown>]>) {
      const tok = captureReviewStart('review', bindEnv);
      const bound = bindReview(
        { skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', status: 'issues_found', issues_found: 1, critical: 0, completed: true, converged: false, findings: [badF] },
        tok,
        bindEnv,
      );
      expect(bound.status, label).toBe('issues_found');
    }

    // 7. sanitizeFindingDispositionForRead monotonic allowlist checks
    const gatePending: any = { gate: 'RH1', actor: 'interactive', action: 'restored', disposition: 'pending' };
    sanitizeFindingDispositionForRead(gatePending);
    expect(gatePending.action).toBe('open');
    expect(gatePending.disposition).toBeUndefined();

    const fixedPending: any = { severity: 'CRITICAL', action: 'fixed', disposition: 'pending' };
    sanitizeFindingDispositionForRead(fixedPending);
    expect(fixedPending.action).toBe('open');
    expect(fixedPending.disposition).toBeUndefined();

    const fixedAccepted: any = { severity: 'CRITICAL', action: 'fixed', disposition: 'accepted' };
    sanitizeFindingDispositionForRead(fixedAccepted);
    expect(fixedAccepted.action).toBe('open');
    expect(fixedAccepted.disposition).toBeUndefined();

    const unactionedHighFixed: any = { severity: 'high', disposition: 'fixed' };
    sanitizeFindingDispositionForRead(unactionedHighFixed);
    expect(unactionedHighFixed.disposition).toBeUndefined();

    const derivedOpen: any = { severity: 'high', disposition: 'open' };
    sanitizeFindingDispositionForRead(derivedOpen, true);
    expect(derivedOpen.disposition).toBeUndefined();
    expect(derivedOpen.action).toBeUndefined();

    const minorNotedSafe: any = { severity: 'minor', action: 'noted', disposition: 'noted' };
    sanitizeFindingDispositionForRead(minorNotedSafe);
    expect(minorNotedSafe.action).toBe('noted');
    expect(minorNotedSafe.disposition).toBeUndefined();

    // 8. deriveFromFindings + resolveAuthoritativeRowFindings parity
    const badDerivedPath = path.join(fx.root, 'bad-derived.jsonl');
    for (const [label, item] of [
      ['critical noted + disposition:fixed', { fingerprint: 'src/app.ts:1:cnf', severity: 'critical', action: 'noted', disposition: 'fixed' }],
      ['critical resolved + disposition:rejected', { fingerprint: 'src/app.ts:1:crr', severity: 'critical', action: 'resolved', disposition: 'rejected' }],
      ['minor gate:true noted', { fingerprint: 'src/app.ts:1:mg', severity: 'minor', gate: true, action: 'noted', blocking: false }],
    ] as Array<[string, Record<string, unknown>]>) {
      fs.writeFileSync(badDerivedPath, JSON.stringify(item) + '\n');
      const drv = deriveFromFindings({ skill: 'review', via: 'ship', completed: true, converged: true }, badDerivedPath, 'unattended');
      expect(drv.status, label).toBe('issues_open');
      expect(drv.findings_open, label).toBe(1);
      expect(deriveReviewStatus([item]).findings_open, 'deriveReviewStatus ' + label).toBe(1);
    }
    expect(resolveAuthoritativeRowFindings(
      { status: 'clean', status_source: 'derived', findings_open: 0, issues_found: 1, findings_total: 1, findings: [{ fingerprint: 'src/app.ts:1:g', severity: 'minor', gate: true, action: 'resolved' }] },
      fx.stateRoot,
      fx.repo,
    ).ok).toBe(false);
  }, 30_000);

  // Value: protects=clearByReview and clearByTrailer clear prior fixed blockers when clean pass 2 and sibling
  //   rows carry safe minor/low/non_blocking notes, and fail closed through bin/gstack-review-read on pending,
  //   deferred, rejected, reopened, gate, and derived re-raise findings;
  //   fails_when=safe minor notes block clearing or piped gstack-review-read erases blocking/re-raise dispositions;
  //   seam=clearByReview, clearByTrailer, bin/gstack-review-read
  test('clearByReview and clearByTrailer allow safe minor notes and fail closed through bin/gstack-review-read', () => {
    const { fx, fixHead, blockerId, raisedRow, pass2WithMinorNotes, siblingMinorNotes, open } = makeFixedBlockerFixture('feat/trailer-unified');
    expect(clearByReview(fx.repo, { head: fixHead, baseRef: 'origin/main', rows: [raisedRow, pass2WithMinorNotes, siblingMinorNotes], open }))
      .toEqual([{ id: blockerId, commit: fixHead, review: fixHead }]);
    expect(clearByTrailer(fx.repo, { head: fixHead, baseRef: 'origin/main', rows: [raisedRow, pass2WithMinorNotes, siblingMinorNotes], open }))
      .toEqual([{ id: blockerId, commit: fixHead, review: fixHead }]);

    // Mixed fixed + minor note on pass 2 clears; duplicate minor fingerprint fails closed
    const mixedPass2 = {
      ...pass2WithMinorNotes,
      issues_found: 2,
      findings: [
        { fingerprint: 'src/app.ts:1:fx', severity: 'high', action: 'fixed' },
        { fingerprint: 'src/app.ts:1:m1', severity: 'minor', action: 'noted' },
      ],
    };
    expect(clearByReview(fx.repo, { head: fixHead, baseRef: 'origin/main', rows: [raisedRow, mixedPass2], open }))
      .toEqual([{ id: blockerId, commit: fixHead, review: fixHead }]);

    const dupPass2 = {
      ...pass2WithMinorNotes,
      issues_found: 2,
      findings: [
        { fingerprint: 'src/app.ts:1:dup', severity: 'minor', action: 'noted' },
        { fingerprint: 'src/app.ts:1:dup', severity: 'minor', action: 'noted' },
      ],
    };
    expect(clearByReview(fx.repo, { head: fixHead, baseRef: 'origin/main', rows: [raisedRow, dupPass2], open })).toEqual([]);
    expect(clearByTrailer(fx.repo, { head: fixHead, baseRef: 'origin/main', rows: [raisedRow, dupPass2], open })).toEqual([]);

    if (process.platform !== 'win32') {
      const repoSlug = spawnSync('bash', [SLUG_BIN, '--get', 'REPO_SLUG'], { cwd: fx.repo, env: fx.env, encoding: 'utf8', timeout: 30_000 }).stdout.trim();
      const safeBranch = spawnSync('bash', [SLUG_BIN, '--get', 'BRANCH'], { cwd: fx.repo, env: fx.env, encoding: 'utf8', timeout: 30_000 }).stdout.trim();
      const cliLogPath = path.join(fx.stateRoot, 'projects', repoSlug, `${safeBranch}-reviews.jsonl`);
      fs.mkdirSync(path.dirname(cliLogPath), { recursive: true });

      const readPiped = (rows: unknown[]) => {
        fs.writeFileSync(cliLogPath, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
        const r = spawnSync('bash', [REVIEW_READ_BIN], { cwd: fx.repo, env: fx.env, encoding: 'utf8', timeout: 30_000 });
        expect(r.status, r.stderr).toBe(0);
        return r.stdout.split('---CONFIG---')[0]!.trim().split('\n').map(l => JSON.parse(l));
      };

      // Sibling CRITICAL fixed + disposition:pending, interactive restored gate + disposition:pending, unactioned high + disposition:fixed ALL fail closed
      const badPipedCases: Array<[string, unknown[]]> = [
        ['sibling fixed + disposition:pending', [raisedRow, pass2WithMinorNotes, { ...siblingMinorNotes, issues_found: 0, findings: [{ fingerprint: 'src/app.ts:1:fp', severity: 'CRITICAL', action: 'fixed', disposition: 'pending' }] }]],
        ['sibling fixed + disposition:deferred', [raisedRow, pass2WithMinorNotes, { ...siblingMinorNotes, issues_found: 0, findings: [{ fingerprint: 'src/app.ts:1:fd', severity: 'CRITICAL', action: 'fixed', disposition: 'deferred' }] }]],
        ['sibling interactive restored gate + disposition:pending', [raisedRow, pass2WithMinorNotes, { ...siblingMinorNotes, issues_found: 0, findings: [{ fingerprint: 'src/app.ts:1:gp', severity: 'CRITICAL', gate: 'RH1', actor: 'interactive', action: 'restored', disposition: 'pending' }] }]],
        ['claimed high + disposition:fixed (no action)', [raisedRow, { ...pass2WithMinorNotes, issues_found: 0, findings: [{ fingerprint: 'src/app.ts:1:hf', severity: 'high', disposition: 'fixed' }] }]],
        ['claimed minor + reopened:true', [raisedRow, { ...pass2WithMinorNotes, issues_found: 1, findings: [{ fingerprint: 'src/app.ts:1:mr', severity: 'minor', action: 'noted', reopened: true }] }]],
      ];
      for (const [label, rows] of badPipedCases) {
        const piped = readPiped(rows);
        expect(clearByReview(fx.repo, { head: fixHead, baseRef: 'origin/main', rows: piped, open }), 'review ' + label).toEqual([]);
        expect(clearByTrailer(fx.repo, { head: fixHead, baseRef: 'origin/main', rows: piped, open }), 'trailer ' + label).toEqual([]);
      }

      // Derived row emitted through gstack-review-read strips raw f.disposition (leaving disk findings_file authoritative)
      const derivedRaiseFile = path.join(fx.root, 'derived-raise.jsonl');
      const derivedRaiseRaw = JSON.stringify({ fingerprint: 'src/app.ts:1:correctness', ledger_id: blockerId, severity: 'CRITICAL', disposition: 'open' }) + '\n';
      fs.writeFileSync(derivedRaiseFile, derivedRaiseRaw);
      const derivedRaiseRow = {
        ...raisedRow,
        status: 'issues_open',
        status_source: 'derived',
        findings_file: derivedRaiseFile,
        findings_sha256: createHash('sha256').update(derivedRaiseRaw).digest('hex'),
        unresolved: 1,
        critical_gaps: 1,
        findings_total: 1,
        findings_open: 1,
        findings_resolved: 0,
        findings: undefined,
      };
      const pipedDerived = readPiped([derivedRaiseRow, pass2WithMinorNotes]);
      expect(pipedDerived[0].findings[0].disposition).toBeUndefined();
      expect(pipedDerived[0].review_freshness?.status).toBe('UNVERIFIED');
    }
  }, 30_000);
});
