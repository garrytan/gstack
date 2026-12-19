/**
 * Focused regression suite for Step 11 voice dropped-blocker guards and
 * core cross-branch review continuity hardening (submodule/diff-config v2
 * digests, v1 upgrade compat, merge-base parity, ruled-blocker continuity,
 * and canonical .continuity.lock serialization).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  branchRoundsPath,
  evaluateDispatchGate,
  readBranchRoundSummary,
  recordBranchStop,
  recordDispatchedRound,
  unresolvedCapStopAt,
} from '../lib/branch-review-rounds';
import {
  classifyReviewLogRowStatus,
  hasBlockingOrUnlocatedVoiceRow,
  hasUnlocatedVoiceBlocker,
  rowOpenBlockers,
} from '../lib/branch-review-starts';
import {
  continuityPaths,
  evaluateTaskContinuity,
  recordExactHeadApproval,
  recordTaskBranchTransition,
  recordTaskHold,
  recordTaskSnapshot,
  recordTaskTestReceipt,
} from '../lib/review-task-continuity';

const ROOT = path.resolve(import.meta.dir, '..');
const BIN = (name: string) => path.join(ROOT, 'bin', name);

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

interface ContinuityFixture {
  bare: string;
  dir: string;
  state: string;
  env: NodeJS.ProcessEnv;
  git: (...args: string[]) => string;
  run: (binName: string, args: string[], extraEnv?: Record<string, string>) => ReturnType<typeof spawnSync>;
  commitFile: (rel: string, content: string, msg: string) => { head: string; tree: string };
  logReview: (row: Record<string, unknown>, skill?: string, startArgs?: string[]) => void;
  head: () => string;
  tree: () => string;
}

function makeFixture(branch = 'feat/guard-v1'): ContinuityFixture {
  const bare = mkTmp('cbc-guard-bare-');
  const dir = mkTmp('cbc-guard-repo-');
  const state = mkTmp('cbc-guard-state-');

  const runGit = (cwd: string, args: string[]) => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 15_000 });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
    return (r.stdout ?? '').trim();
  };

  runGit(bare, ['init', '-q', '--bare', '-b', 'main']);
  runGit(dir, ['init', '-q', '-b', 'main']);
  runGit(dir, ['config', 'user.email', 'test@example.com']);
  runGit(dir, ['config', 'user.name', 'Test Author']);
  runGit(dir, ['config', 'commit.gpgsign', 'false']);
  runGit(dir, ['remote', 'add', 'origin', bare]);

  fs.writeFileSync(path.join(dir, 'README.md'), '# continuity guards test repo\n');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'base.ts'), 'export const VERSION = 1;\n');
  runGit(dir, ['add', '.']);
  runGit(dir, ['commit', '-qm', 'chore: initial base']);
  runGit(dir, ['push', '-q', '-u', 'origin', 'main']);
  runGit(dir, ['checkout', '-qb', branch]);

  const cleanEnv: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith('GSTACK_')),
  );
  const env: NodeJS.ProcessEnv = {
    ...cleanEnv,
    PATH: path.join(ROOT, 'bin') + path.delimiter + (process.env.PATH ?? ''),
    GSTACK_STATE_ROOT: state,
    GSTACK_APPROVALS_MIRROR: '0',
    GSTACK_CAPY: '',
  };

  const run = (binName: string, args: string[], extraEnv: Record<string, string> = {}) =>
    spawnSync(BIN(binName), args, { cwd: dir, encoding: 'utf8', timeout: 60_000, env: { ...env, ...extraEnv } });

  const git = (...args: string[]) => runGit(dir, args);
  const head = () => git('rev-parse', 'HEAD').toLowerCase();
  const tree = () => git('rev-parse', 'HEAD^{tree}').toLowerCase();

  const commitFile = (rel: string, content: string, msg: string) => {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    git('add', rel);
    git('commit', '-qm', msg);
    return { head: head(), tree: tree() };
  };

  const logReview = (row: Record<string, unknown>, skill = 'review', startArgs: string[] = []) => {
    const start = run('gstack-review-log', ['--start', skill, ...startArgs]);
    expect(start.status, String(start.stderr)).toBe(0);
    const payload = {
      skill,
      timestamp: new Date().toISOString(),
      via: 'ship',
      ...(skill === 'review' ? { pass: 1, review_scope: 'frozen' } : {}),
      completed: true,
      converged: true,
      status: 'clean',
      issues_found: 0,
      critical: 0,
      informational: 0,
      findings: [],
      ...row,
    };
    const fin = run('gstack-review-log', [JSON.stringify(payload), '--finish', String(start.stdout).trim()]);
    expect(fin.status, String(fin.stderr)).toBe(0);
  };

  return { bare, dir, state, env, git, run, commitFile, logReview, head, tree };
}

describe.skipIf(process.platform === 'win32')('cross-branch review continuity — Step 11 voice & core guards', () => {
  test('Step 11 voice dropped-blocker unit matrix: counts, severity_tier, gate=fail, derived findings_file, and outsideDiff', () => {
    // 1. gate: "fail" / "failed" voice rows (empty, non-blocking, or closed blocking) fail closed
    const failedGateRows: Array<Record<string, any>> = [
      { skill: 'codex-review', via: 'ship', status: 'completed', gate: 'fail', completed: true, converged: false, findings: [] },
      { skill: 'codex-review', via: 'ship', status: 'completed', gate: 'fail', completed: true, converged: true, findings: [] },
      { skill: 'adversarial-review', via: 'ship', phase: 'structured', status: 'completed', gate: 'fail', completed: true, converged: false },
      { skill: 'adversarial-review', via: 'ship', phase: 'structured', status: 'completed', gate: 'fail', completed: true, converged: true, findings: [{ fingerprint: 'a.ts:1:nit', severity: 'Low', blocking: false, action: 'noted' }] },
      { skill: 'codex-review', via: 'ship', status: 'clean', gate: 'failed', completed: true, converged: true, findings: [] },
      { skill: 'codex-review', via: 'ship', status: 'completed', gate: 'fail', completed: true, converged: true, findings: [{ fingerprint: 'src/g.ts:1:bug', severity: 'CRITICAL', blocking: true, status: 'fixed', action: 'fixed' }] },
    ];
    for (const row of failedGateRows) {
      expect(hasUnlocatedVoiceBlocker(row)).toBe(true);
      expect(classifyReviewLogRowStatus(row, [])).toBe('issues_found');
    }
    expect(hasUnlocatedVoiceBlocker({
      skill: 'codex-review', via: 'ship', status: 'completed', gate: 'pass', completed: true, converged: true,
      findings: [{ fingerprint: 'src/g.ts:1:bug', severity: 'CRITICAL', blocking: true, status: 'fixed', action: 'fixed' }],
    })).toBe(false);
    expect(hasUnlocatedVoiceBlocker({ skill: 'adversarial-review', via: 'ship', status: 'completed', gate: 'passed', findings: [] })).toBe(false);
    expect(hasUnlocatedVoiceBlocker({ skill: 'adversarial-review', via: 'ship', status: 'completed', converged: true })).toBe(false);

    // 2. Blocker count/array mismatches, scalar findings, non-integer/malformed counts, and clean null counts
    expect(hasUnlocatedVoiceBlocker({ skill: 'codex-review', status: 'clean', completed: true, converged: true, blocking_count: 1, findings: [{ id: 'f1', severity: 'CRITICAL', blocking: true, status: 'fixed' }] })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({ skill: 'codex-review', status: 'issues_found', completed: true, converged: false, blocking_count: 1, findings: [{ id: 'f1', severity: 'CRITICAL', blocking: true, status: 'fixed' }] })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({ skill: 'codex-review', status: 'clean', blocking_found: 1, issues_found: 1, findings: [{ id: 'n1', severity: 'INFORMATIONAL', blocking: false, action: 'noted' }] })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({ skill: 'codex-review', status: 'clean', blocking_found: 1, issues_found: 1, findings: [{ summary: 'untyped' }] })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({ skill: 'codex-review', status: 'issues_found', blocking_found: 1, issues_found: 1, findings: [{ id: 'm1', severity: 'medium', blocking: false, action: 'noted' }] })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({ skill: 'codex-review', status: 'issues_found', blocking_count: 1, findings: [{ id: 'f1', severity: 'CRITICAL', blocking: true, action: 'fixed' }] })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({ skill: 'codex-review', via: 'ship', status: 'clean', findings: 5 })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({ skill: 'codex-review', via: 'ship', status: 'clean', findings: 5, findings_fixed: 2 })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({ skill: 'adversarial-review', via: 'ship', status: 'clean', findings: 5, findings_fixed: 2, critical: 0 })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({ skill: 'adversarial-review', via: 'ship', status: 'clean', findings: 4, critical: 0 })).toBe(false);
    expect(hasUnlocatedVoiceBlocker({ skill: 'adversarial-review', via: 'ship', status: 'clean', findings: 5, findings_fixed: 2.5 })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({ skill: 'adversarial-review', via: 'ship', status: 'clean', informational: 1.5, findings: [] })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({ skill: 'adversarial-review', via: 'ship', status: 'completed', converged: true, status_source: 'derived', findings: [] })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({ status: 'issues_found', issues_found: 2, findings: [{ id: 'n1', severity: 'INFORMATIONAL', blocking: false, action: 'noted' }] })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({ status: 'completed', converged: false, issues_found: 2, findings: [] })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({ status: 'issues_found', findings: ['CRITICAL'] })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({ status: 'issues_found', findings: [null] })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({ status: 'issues_open', findings_open: 1, unresolved: 1, issues_open: 1, findings: [[]] })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({
      skill: 'codex-review', status: 'issues_open', converged: false, unresolved: 1, findings_open: 1, issues_open: 1,
      findings: [{ id: 'nit-1', severity: 'INFORMATIONAL', blocking: false, action: 'noted' }],
    })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({
      skill: 'codex-review', status: 'issues_open', converged: false, unresolved: 1, findings_open: 1, issues_open: 1,
      findings: [{ id: 'nit-2', severity: 'INFORMATIONAL', blocking: false, action: 'deferred' }],
    })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({
      skill: 'codex-review', status: 'issues_open', status_source: 'derived',
      unresolved: 1, issues_found: 1, critical_gaps: 0, findings_total: 1, findings_open: 1, findings_resolved: 0,
      blocking_count: 2, critical: 2,
      findings: [{ id: 'n1', severity: 'INFORMATIONAL', blocking: false, action: 'noted' }],
    })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({
      skill: 'codex-review', status: 'clean', status_source: 'derived',
      unresolved: 0, issues_found: 1, critical_gaps: 0, findings_total: 1, findings_open: 0, findings_resolved: 1,
      critical: 2,
      findings: [{ id: 'n1', severity: 'INFORMATIONAL', blocking: false, status: 'fixed' }],
    })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({
      skill: 'codex-review', status: 'issues_open', status_source: 'derived',
      critical_gaps: 1, findings_open: 1, unresolved: 1, issues_found: 1, findings_total: 1, findings_resolved: 0,
      findings: [{ id: 'crit-noted-1', severity: 'CRITICAL', action: 'noted', blocking: false }],
    })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({
      skill: 'adversarial-review', status: 'issues_found', critical: 1,
      findings: [{ id: 'adv-1', severity: 'CRITICAL', blocking: false, status: 'open' }],
    })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({
      skill: 'codex-review', status: 'issues_open', findings: [{ id: 'f1', severity: 'CRITICAL', blocking: true, status: 'fixed' }],
    })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({ skill: 'codex-review', via: 'ship', status: 'unavailable', findings_file: null, findings_sha256: null })).toBe(false);
    expect(hasUnlocatedVoiceBlocker({ skill: 'codex-review', via: 'ship', status: 'stopped', findings_file: null })).toBe(false);
    expect(hasUnlocatedVoiceBlocker({ skill: 'codex-review', via: 'ship', status: 'clean', findings_fixed: null, findings: [] })).toBe(false);

    // 3. severity_tier rank-4 detection & action: 'auto-fixed' parity
    expect(rowOpenBlockers({
      skill: 'adversarial-review', status: 'issues_found', critical: 1,
      findings: [{ id: 'tier-crit-1', severity: 'HIGH', severity_tier: 'critical', status: 'open' }],
    })).toEqual(['tier-crit-1']);
    expect(rowOpenBlockers({
      skill: 'adversarial-review', status: 'issues_found', critical: 1,
      findings: [{ id: 'tier-p0-1', severity: 'HIGH', severity_tier: 'P0', status: 'open' }],
    })).toEqual(['tier-p0-1']);
    expect(rowOpenBlockers({
      skill: 'review', status: 'clean', findings_open: 0,
      findings: [{ id: 'src/a.ts:1:bug', severity: 'CRITICAL', blocking: true, action: 'auto-fixed' }],
    })).toEqual([]);

    // 4. Derived outside-diff deferral vs claimed status: 'issues_open' outside-diff deferral
    expect(hasUnlocatedVoiceBlocker({
      skill: 'codex-review', status: 'issues_open', status_source: 'derived',
      unresolved: 1, issues_found: 1, critical_gaps: 1, findings_total: 1, findings_open: 1, findings_resolved: 0,
      findings: [{ id: 'other.ts:1:crit', path: 'other.ts', severity: 'CRITICAL', blocking: true, action: 'deferred', locus: 'outside', scope: 'defer' }],
    }, p => p === 'other.ts')).toBe(false);
    expect(hasUnlocatedVoiceBlocker({
      skill: 'adversarial-review', status: 'issues_open', blocking_count: 1, critical_gaps: 1, findings_open: 1, unresolved: 1,
      findings: [{ id: 'other.ts:1:crit', path: 'other.ts', severity: 'CRITICAL', blocking: true, action: 'deferred', locus: 'outside', scope: 'defer' }],
    }, p => p === 'other.ts')).toBe(true);

    // 5. findings_file hydration: missing/tampered/no-ctx/hybrid rows fail closed; clean valid file with null counts passes
    const hydDir = mkTmp('cbc-hyd-');
    expect(hasUnlocatedVoiceBlocker({
      skill: 'codex-review', status: 'clean', status_source: 'derived',
      findings_file: path.join(hydDir, 'missing.jsonl'), findings_sha256: '0'.repeat(64),
    }, undefined, { stateRoot: hydDir, cwd: hydDir })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({
      skill: 'codex-review', status: 'clean', status_source: 'derived',
      findings_file: path.join(hydDir, 'missing.jsonl'), findings_sha256: '0'.repeat(64),
    })).toBe(true);

    const validFile = path.join(hydDir, 'valid.jsonl');
    const validBody = JSON.stringify({ id: 'src/a.ts:1:nit', severity: 'INFORMATIONAL', blocking: false, action: 'noted' }) + '\n';
    fs.writeFileSync(validFile, validBody);
    const validSha = createHash('sha256').update(validBody).digest('hex');
    expect(hasUnlocatedVoiceBlocker({
      skill: 'codex-review', status: 'clean', status_source: 'derived',
      unresolved: 0, issues_found: 1, critical_gaps: 0, findings_total: 1, findings_open: 0, findings_resolved: 1,
      informational: null, findings_fixed: null,
      findings_file: validFile, findings_sha256: validSha,
    }, undefined, { stateRoot: hydDir, cwd: hydDir })).toBe(false);
    expect(hasUnlocatedVoiceBlocker({
      skill: 'codex-review', status: 'clean', status_source: 'derived',
      findings: [{ id: 'src/a.ts:1:nit', severity: 'INFORMATIONAL', blocking: false, action: 'noted' }],
      findings_file: validFile, findings_sha256: validSha,
    }, undefined, { stateRoot: hydDir, cwd: hydDir })).toBe(true);

    const emptyFile = path.join(hydDir, 'empty.jsonl');
    fs.writeFileSync(emptyFile, '');
    const emptySha = createHash('sha256').update('').digest('hex');
    expect(hasUnlocatedVoiceBlocker({
      skill: 'codex-review', status: 'clean', status_source: 'derived',
      findings: 5, findings_file: emptyFile, findings_sha256: emptySha,
    }, undefined, { stateRoot: hydDir, cwd: hydDir })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({
      skill: 'codex-review', status: 'clean', status_source: 'derived',
      findings: 'corrupt', findings_file: emptyFile, findings_sha256: emptySha,
    }, undefined, { stateRoot: hydDir, cwd: hydDir })).toBe(true);
  }, 60_000);

  test('End-to-end Step 11 voice dropped-blocker protection across continuity, round summary, standalone voices, and owner rulings', () => {
    // 1. Mixed voice scalar/count blockers (critical=1, issues_open>findings, closed-only issues_open, clean masking, unrecorded, blocking_found, gate=fail)
    for (const [slug, voiceExtra] of [
      ['mixed-crit', { status: 'issues_found', converged: false, critical: 1, findings_open: 1, findings: [{ id: 'nit-1', severity: 'INFORMATIONAL', blocking: false, summary: 'minor style nit' }] }],
      ['issues-open-gt', { status: 'issues_found', converged: false, issues_open: 2, findings: [{ id: 'n1', severity: 'INFORMATIONAL', blocking: false, status: 'open' }] }],
      ['issues-open-closed', { status: 'issues_open', converged: false, findings: [{ id: 'f1', severity: 'CRITICAL', status: 'fixed' }] }],
      ['unres-note', { status: 'clean', completed: true, converged: true, unresolved: 1, findings_open: 1, findings: [{ id: 'nit-1', severity: 'INFORMATIONAL', blocking: false, action: 'noted' }] }],
      ['scalar-pos', { status: 'clean', completed: true, converged: true, findings: 2 }],
      ['clean-info-empty', { status: 'clean', completed: true, converged: true, issues_found: 2, informational: 2, findings: [] }],
      ['info-mask', { status: 'clean', converged: true, issues_found: 2, informational: 1, findings: [{ id: 'n1', severity: 'INFORMATIONAL', blocking: false, action: 'noted' }] }],
      ['note-mask', { status: 'issues_open', converged: false, unresolved: 1, findings_open: 1, issues_open: 1, findings: [{ id: 'nit-1', severity: 'INFORMATIONAL', blocking: false, action: 'noted' }] }],
      ['unrec', { status: 'clean', converged: true, unrecorded: 1, findings: [] }],
      ['blkf', { status: 'clean', converged: true, blocking_found: 1, findings: [] }],
      ['gate-fail', { status: 'completed', gate: 'fail', completed: true, converged: true, findings: [] }],
      ['gate-fail-closed', { status: 'completed', gate: 'fail', completed: true, converged: true, findings: [{ fingerprint: 'src/gf.ts:1:bug', severity: 'CRITICAL', blocking: true, status: 'fixed', action: 'fixed' }] }],
      ['clean-gate-failed', { status: 'clean', gate: 'failed', completed: true, converged: true, findings: [] }],
    ] as const) {
      const fx = makeFixture(`feat/v-${slug}-v1`);
      fx.commitFile('src/parser.ts', 'export const p = 1;\n', 'feat: p');
      fx.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
      fx.logReview({ pass: 1, ...voiceExtra, outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
      const sum = readBranchRoundSummary(fx.dir, fx.env, { base: 'main' })!;
      expect(sum.evidence.valid, slug).toBe(false);
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: `TASK-${slug.toUpperCase()}`, base: 'main' }).ok, slug).toBe(true);
      fx.git('checkout', '-qb', `feat/v-${slug}-v2`);
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: `TASK-${slug.toUpperCase()}`, fromBranch: `feat/v-${slug}-v1`, toBranch: `feat/v-${slug}-v2`, base: 'main' }).ok, slug).toBe(true);
      // Even on unchanged tree rename, dropped/unlocated voice blocker or gate=fail MUST block reuse & ship
      const evUnch = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
      expect(evUnch.carried_history?.latest_certified, slug).toBe(false);
      expect(evUnch.carried_history?.unlocated_blocking, slug).toBe(true);
      expect(evUnch.active_holds.blocking_ship, slug).toBe(true);
      expect(evUnch.decision.review_action, slug).toBe('full_review_required');
      expect(evUnch.decision.ship_allowed, slug).toBe(false);
      expect(evUnch.carried_history?.outside_voice_covered, slug).toBe(false);
      expect(evUnch.carried_history?.voice_covered, slug).toBe(false);
      expect(unresolvedCapStopAt(fx.dir, fx.env, { head: fx.head(), tree: fx.tree(), base: 'main' }).blocked, slug).toBe(true);
    }

    // 2. Clean null counts on voice row stay clean and allow verified_unchanged reuse
    const fxNull = makeFixture('feat/v-null-v1');
    fxNull.commitFile('src/parser.ts', 'export const p = 1;\n', 'feat: p');
    fxNull.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
    fxNull.logReview({ pass: 1, status: 'clean', converged: true, issues_found: null, critical: null, informational: null, findings: [], source: 'in-host' }, 'adversarial-review');
    expect(recordTaskSnapshot(fxNull.dir, fxNull.env, { taskId: 'TASK-NULLV', base: 'main' }).ok).toBe(true);
    fxNull.git('checkout', '-qb', 'feat/v-null-v2');
    expect(recordTaskBranchTransition(fxNull.dir, fxNull.env, { taskId: 'TASK-NULLV', fromBranch: 'feat/v-null-v1', toBranch: 'feat/v-null-v2', base: 'main' }).ok).toBe(true);
    const evNull = evaluateTaskContinuity(fxNull.dir, fxNull.env, { base: 'main' })!;
    expect(evNull.carried_history?.unlocated_blocking).toBe(false);
    expect(evNull.decision.review_action).toBe('reuse_verified_review');

    // 3. Raw negative count / non-object finding in review-log fails closed
    const fxBad = makeFixture('feat/v-bad-count-v1');
    fxBad.commitFile('src/parser.ts', 'export const p = 1;\n', 'feat: p');
    fxBad.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
    const badSlug = branchRoundsPath(fxBad.dir, fxBad.env).slug;
    const badLog = path.join(fxBad.state, 'projects', badSlug, 'feat-v-bad-count-v1-reviews.jsonl');
    fs.appendFileSync(badLog, JSON.stringify({
      skill: 'codex-review', timestamp: new Date().toISOString(), via: 'ship', pass: 1,
      status: 'clean', completed: true, converged: true, findings_open: -1, findings: [[]],
      commit_full: fxBad.head(), commit: fxBad.head().slice(0, 7), tree: fxBad.tree(),
      review_binding: { state: 'verified' }, outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic',
    }) + '\n');
    expect(recordTaskSnapshot(fxBad.dir, fxBad.env, { taskId: 'TASK-BADCOUNT', base: 'main' }).ok).toBe(true);
    fxBad.git('checkout', '-qb', 'feat/v-bad-count-v2');
    expect(recordTaskBranchTransition(fxBad.dir, fxBad.env, { taskId: 'TASK-BADCOUNT', fromBranch: 'feat/v-bad-count-v1', toBranch: 'feat/v-bad-count-v2', base: 'main' }).ok).toBe(true);
    const evBad = evaluateTaskContinuity(fxBad.dir, fxBad.env, { base: 'main' })!;
    expect(evBad.carried_history?.unlocated_blocking).toBe(true);
    expect(evBad.decision.review_action).toBe('full_review_required');

    // 4. findings_file: null + scalar findings & standalone voice row with unlocated blocker fail closed
    const fxP2 = makeFixture('feat/p2-null-scalar');
    fxP2.commitFile('src/p2.ts', 'export const p2 = 1;\n', 'feat: p2');
    fxP2.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
    fxP2.logReview({ pass: 1, status: 'clean', converged: true, findings: 5, findings_file: null, outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
    const p2Sum = readBranchRoundSummary(fxP2.dir, fxP2.env, { base: 'main' })!;
    expect(p2Sum.evidence.valid).toBe(false);
    expect(p2Sum.records.at(-1)?.unlocated_blocking).toBe(true);
    expect(p2Sum.records.at(-1)?.status).toBe('issues_found');

    const fxSoloV = makeFixture('feat/p2-standalone-voice-unloc');
    fxSoloV.commitFile('src/solo.ts', 'export const solo = 1;\n', 'feat: solo');
    fxSoloV.logReview({ pass: 1, status: 'issues_found', converged: false, issues_found: 2, findings: [{ id: 'n1', severity: 'INFORMATIONAL', blocking: false, action: 'noted' }], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
    const soloSum = readBranchRoundSummary(fxSoloV.dir, fxSoloV.env, { base: 'main' })!;
    expect(soloSum.records.at(-1)?.unlocated_blocking).toBe(true);
    expect(soloSum.evidence.valid).toBe(false);

    // 5. Voice count overflow cannot be bypassed by ruling only the 1 located finding;
    //    whereas derived --findings with 1 deferred CRITICAL + 1 noted INFORMATIONAL clears via owner ruling
    const fxRevOver = makeFixture('feat/voice-overflow');
    fxRevOver.commitFile('src/parser.ts', 'export const p = 1;\n', 'feat: p');
    fxRevOver.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
    fxRevOver.logReview({
      pass: 1, status: 'issues_found', completed: true, converged: false, critical: 2, issues_found: 2,
      findings: [{ fingerprint: 'src/parser.ts:1:bug', severity: 'CRITICAL', blocking: true, action: 'open', summary: 'located bug' }],
      outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic',
    }, 'codex-review');
    const ruledRes = fxRevOver.run('gstack-approvals', ['rule', '--finding', 'src/parser.ts:1:bug', '--head', fxRevOver.head(), '--reason', 'acknowledged', '--by', 'maintainer-alice', '--words', 'accept src/parser.ts:1:bug as note', '--owner-ref', 'TEST-1:m1']);
    expect(ruledRes.status, String(ruledRes.stderr)).toBe(0);
    const overSum = readBranchRoundSummary(fxRevOver.dir, fxRevOver.env, { base: 'main' })!;
    expect(overSum.records.some(r => r.unlocated_blocking === true)).toBe(true);
    expect(overSum.evidence.valid).toBe(false);

    const fxDer = makeFixture('feat/derived-ruled-info');
    fxDer.commitFile('src/parser.ts', 'export const p = 1;\n', 'feat: p');
    const derStart = fxDer.run('gstack-review-log', ['--start', 'review']);
    expect(derStart.status, String(derStart.stderr)).toBe(0);
    const derToken = String(derStart.stdout).trim();
    const derFile = path.join(fxDer.env.GSTACK_STATE_ROOT!, 'derived-findings.jsonl');
    fs.writeFileSync(derFile, [
      JSON.stringify({ id: 'src/parser.ts:1:crit', fingerprint: 'src/parser.ts:1:crit', severity: 'CRITICAL', blocking: true, action: 'deferred', summary: 'deferred crit' }),
      JSON.stringify({ id: 'src/parser.ts:2:note', fingerprint: 'src/parser.ts:2:note', severity: 'INFORMATIONAL', action: 'noted', summary: 'info note' }),
    ].join('\n') + '\n');
    const derLog = fxDer.run('gstack-review-log', [
      '--finish', derToken, '--findings', derFile,
      '--payload', JSON.stringify({ skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', completed: true, converged: false }),
    ]);
    expect(derLog.status, String(derLog.stderr)).toBe(0);
    const derRule = fxDer.run('gstack-approvals', ['rule', '--finding', 'src/parser.ts:1:crit', '--head', fxDer.head(), '--reason', 'acknowledged', '--by', 'maintainer-alice', '--words', 'accept src/parser.ts:1:crit as note', '--owner-ref', 'TEST-2:m1']);
    expect(derRule.status, String(derRule.stderr)).toBe(0);
    const derSum = readBranchRoundSummary(fxDer.dir, fxDer.env, { base: 'main' })!;
    expect(derSum.records.at(-1)?.unlocated_blocking).not.toBe(true);
    expect(derSum.evidence.valid).toBe(true);
  }, 180_000);

  test('Core continuity hardening: submodule ignore=all, v1/v2 diff_sha256 upgrade compat, merge-base parity, ruled continuity, and canonical .continuity.lock', async () => {
    // 1. 160000 submodule gitlink bump with .gitmodules ignore=all + diff.ignoreSubmodules=all MUST break exact_content_matches and report vendor/sub in changed_files
    {
      const subDir = mkTmp('cbc-submod-src-');
      const gitSub = (...args: string[]) => {
        const r = spawnSync('git', args, { cwd: subDir, encoding: 'utf8', timeout: 15_000 });
        if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
        return r.stdout.trim();
      };
      gitSub('init', '-q', '-b', 'main');
      gitSub('config', 'user.email', 'test@example.com');
      gitSub('config', 'user.name', 'Test User');
      gitSub('config', 'commit.gpgsign', 'false');
      fs.writeFileSync(path.join(subDir, 'lib.ts'), 'export const s = 1;\n');
      gitSub('add', 'lib.ts');
      gitSub('commit', '-qm', 'sub: v1');
      const subC1 = gitSub('rev-parse', 'HEAD');
      fs.writeFileSync(path.join(subDir, 'lib.ts'), 'export const s = 2;\n');
      gitSub('add', 'lib.ts');
      gitSub('commit', '-qm', 'sub: v2');
      const subC2 = gitSub('rev-parse', 'HEAD');

      const fxSub = makeFixture('feat/submod-v1');
      fxSub.git('checkout', 'main');
      fxSub.commitFile('.gitmodules', `[submodule "vendor/sub"]\n\tpath = vendor/sub\n\turl = ${subDir}\n\tignore = all\n`, 'chore: add gitmodules ignore=all');
      fxSub.git('update-index', '--add', '--cacheinfo', `160000,${subC1},vendor/sub`);
      fxSub.git('commit', '-qm', 'chore: add 160000 gitlink');
      fxSub.git('push', '-q', 'origin', 'main');
      fxSub.git('checkout', 'feat/submod-v1');
      fxSub.git('merge', '-q', '--no-edit', 'main');
      fxSub.commitFile('src/code.ts', 'export const code = 1;\n', 'feat: code');
      fxSub.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
      fxSub.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
      fxSub.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
      expect(recordTaskSnapshot(fxSub.dir, fxSub.env, { taskId: 'TASK-SUBMOD', base: 'main' }).ok).toBe(true);
      fxSub.git('checkout', '-qb', 'feat/submod-v2');
      expect(recordTaskBranchTransition(fxSub.dir, fxSub.env, { taskId: 'TASK-SUBMOD', fromBranch: 'feat/submod-v1', toBranch: 'feat/submod-v2', base: 'main' }).ok).toBe(true);
      fxSub.git('config', 'diff.ignoreSubmodules', 'all');
      fxSub.git('update-index', '--cacheinfo', `160000,${subC2},vendor/sub`);
      fxSub.git('commit', '-qm', 'fix: bump submodule gitlink only');
      const subEv = evaluateTaskContinuity(fxSub.dir, fxSub.env, { base: 'main' })!;
      expect(subEv.status).toBe('verified_changed');
      expect(subEv.exact_content_matches).toBe(false);
      expect(subEv.changed_files).toContain('vendor/sub');
      expect(subEv.decision.review_action).toBe('full_review_required');
    }

    // 2. Pre-upgrade v1 snapshot created under diff.noprefix=true does NOT trigger tamper hold; falls back cleanly to full_review_required,
    //    while newly written v2 snapshot (diff_digest_version: 2) reuses cleanly on unchanged tree and still rejects tampering
    {
      const fx = makeFixture('feat/noprefix-v1');
      fx.git('config', 'diff.noprefix', 'true');
      fx.commitFile('src/np.ts', 'export const np = 1;\n', 'feat: np1');
      fx.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'TASK-NP-V2', base: 'main' }).ok).toBe(true);
      fx.git('checkout', '-qb', 'feat/noprefix-v2');
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'TASK-NP-V2', fromBranch: 'feat/noprefix-v1', toBranch: 'feat/noprefix-v2', base: 'main' }).ok).toBe(true);
      // v2 snapshot under diff.noprefix=true matches unchanged content cleanly
      const evV2 = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
      expect(evV2.status).toBe('verified_unchanged');
      expect(evV2.decision.review_action).toBe('reuse_verified_review');

      // Rewrite snapshot to simulate an authentic pre-upgrade v1 snapshot (no diff_digest_version, legacy diff_sha256 under diff.noprefix=true)
      const loc = branchRoundsPath(fx.dir, fx.env);
      const paths = continuityPaths(fx.env, loc.slug);
      const taskFile = paths.taskFile('TASK-NP-V2');
      const bindFile = paths.branchFile('feat/noprefix-v2');
      const taskObj = JSON.parse(fs.readFileSync(taskFile, 'utf8'));
      const bindObj = JSON.parse(fs.readFileSync(bindFile, 'utf8'));
      const snapObj = taskObj.snapshots[0];
      expect(snapObj.diff_digest_version).toBe(2);
      const canonJson = (v: unknown): string => v === null || typeof v !== 'object' ? JSON.stringify(v) : Array.isArray(v) ? `[${v.map(canonJson).join(',')}]` : `{${Object.keys(v as Record<string, unknown>).sort().filter(k => (v as Record<string, unknown>)[k] !== undefined).map(k => `${JSON.stringify(k)}:${canonJson((v as Record<string, unknown>)[k])}`).join(',')}}`;
      const hashTag = (tag: string, p: unknown) => createHash('sha256').update(`gstack-continuity-${tag}:v1\0${canonJson(p)}`).digest('hex');
      const legNs = spawnSync('git', ['diff', '--name-status', '--no-renames', snapObj.merge_base, snapObj.head], { cwd: fx.dir, timeout: 15_000 }).stdout;
      const legPatch = spawnSync('git', ['-c', 'diff.algorithm=default', 'diff', '--binary', '--full-index', '--no-ext-diff', '--no-textconv', '--no-renames', snapObj.merge_base, snapObj.head], { cwd: fx.dir, timeout: 15_000 }).stdout;
      const legDiffSha = createHash('sha256').update(`v1\0${snapObj.merge_base}\0${snapObj.tree}\0`).update(legNs).update('\0').update(legPatch).digest('hex');
      expect(legDiffSha).not.toBe(snapObj.diff_sha256);
      const { snapshot_digest: _sd, snapshot_id: _sid, diff_digest_version: _dv, ...snapBase } = snapObj;
      const legSnapPayload = { ...snapBase, diff_sha256: legDiffSha };
      const legSnapDigest = hashTag('snapshot', legSnapPayload);
      const legSnapId = `snap-${legSnapDigest.slice(0, 16)}`;
      taskObj.snapshots[0] = { ...legSnapPayload, snapshot_id: legSnapId, snapshot_digest: legSnapDigest };
      const { lineage_digest: _ld, transition_id: _tid, ...trBase } = taskObj.transitions[0];
      const legTrPayload = { ...trBase, snapshot_id: legSnapId, snapshot_digest: legSnapDigest, from_diff_sha256: legDiffSha };
      const legLinDigest = hashTag('transition', { ...legTrPayload, slug: loc.slug });
      const legTrId = `tr-${legLinDigest.slice(0, 16)}`;
      taskObj.transitions[0] = { ...legTrPayload, transition_id: legTrId, lineage_digest: legLinDigest };
      fs.writeFileSync(taskFile, JSON.stringify(taskObj, null, 2) + '\n');
      const { binding_sha256: _bs, ...bindBase } = bindObj;
      const legBindPayload = { ...bindBase, transition_id: legTrId, snapshot_id: legSnapId, lineage_digest: legLinDigest };
      fs.writeFileSync(bindFile, JSON.stringify({ ...legBindPayload, binding_sha256: hashTag('binding', legBindPayload) }, null, 2) + '\n');

      const evLegacy = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
      expect(evLegacy.status).toBe('verified_changed');
      expect(evLegacy.active_holds.blocking_dispatch).toBe(false);
      expect(evLegacy.active_holds.blocking_ship).toBe(false);
      expect(evLegacy.carried_history?.rounds).toBe(1);
      expect(evLegacy.decision.review_action).toBe('full_review_required');
      expect(evLegacy.decision.gratuitous_full_review_avoided).toBe(false);

      // Tampering a v2 snapshot's diff_sha256 MUST still fail as snapshot_git_integrity_mismatch with tamper hold
      const badV2Payload = { ...snapBase, diff_digest_version: 2, diff_sha256: legDiffSha };
      const badV2Digest = hashTag('snapshot', badV2Payload);
      const badV2Id = `snap-${badV2Digest.slice(0, 16)}`;
      taskObj.snapshots[0] = { ...badV2Payload, snapshot_id: badV2Id, snapshot_digest: badV2Digest };
      const badTrPayload = { ...trBase, snapshot_id: badV2Id, snapshot_digest: badV2Digest, from_diff_sha256: legDiffSha };
      const badLinDigest = hashTag('transition', { ...badTrPayload, slug: loc.slug });
      const badTrId = `tr-${badLinDigest.slice(0, 16)}`;
      taskObj.transitions[0] = { ...badTrPayload, transition_id: badTrId, lineage_digest: badLinDigest };
      fs.writeFileSync(taskFile, JSON.stringify(taskObj, null, 2) + '\n');
      const badBindPayload = { ...bindBase, transition_id: badTrId, snapshot_id: badV2Id, lineage_digest: badLinDigest };
      fs.writeFileSync(bindFile, JSON.stringify({ ...badBindPayload, binding_sha256: hashTag('binding', badBindPayload) }, null, 2) + '\n');
      const evTamper = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
      expect(evTamper.status).toBe('ambiguous_fail_closed');
      expect(evTamper.reason).toBe('snapshot_git_integrity_mismatch');
      expect(evTamper.active_holds.blocking_dispatch).toBe(true);
    }

    // 3. Merge-base parity with resolveBase: M1 (refs/heads/main) -> M2 (origin/main) -> H1 matches gstack-review-plan
    {
      const fxMb = makeFixture('feat/mb-div-v1');
      const mbSlug = branchRoundsPath(fxMb.dir, fxMb.env).slug;
      const mbEnv = { ...fxMb.env, GSTACK_PROJECT_SLUG: mbSlug };
      fxMb.git('checkout', 'main');
      const m1 = fxMb.head();
      fxMb.commitFile('src/unreviewed.ts', 'export const u = 1;\n', 'feat: upstream');
      const m2 = fxMb.head();
      fxMb.git('push', '-q', 'origin', 'main');
      fxMb.git('reset', '--hard', m1);
      fxMb.git('checkout', '-qb', 'feat/mb-orig', m2);
      fxMb.commitFile('src/app.ts', 'export const app = 1;\n', 'feat: app');
      fxMb.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
      expect(recordTaskSnapshot(fxMb.dir, mbEnv, { taskId: 'TASK-MB-DIV', base: 'main' }).ok).toBe(true);
      fxMb.git('checkout', '-qb', 'feat/mb-ren');
      expect(recordTaskBranchTransition(fxMb.dir, mbEnv, { taskId: 'TASK-MB-DIV', fromBranch: 'feat/mb-orig', toBranch: 'feat/mb-ren', base: 'main' }).ok).toBe(true);
      // Explicit refs/heads/main resolves M1 (diverged from snap.merge_base M2) -> verified_changed + full_review_required
      const evRef = evaluateTaskContinuity(fxMb.dir, mbEnv, { base: 'refs/heads/main' })!;
      expect(evRef.current_merge_base).toBe(m1);
      expect(evRef.predecessor_merge_base).toBe(m2);
      expect(evRef.status).toBe('verified_changed');
      expect(evRef.decision.review_action).toBe('full_review_required');
      // Without origin remote (stale refs/remotes/origin/main at M2), --base main resolves M1 matching gstack-review-plan
      fxMb.git('remote', 'remove', 'origin');
      fxMb.git('update-ref', 'refs/remotes/origin/main', m2);
      const evNoOrig = evaluateTaskContinuity(fxMb.dir, mbEnv, { base: 'main' })!;
      expect(evNoOrig.current_merge_base).toBe(m1);
      expect(evNoOrig.status).toBe('verified_changed');
      expect(evNoOrig.decision.review_action).toBe('full_review_required');
      const planNoOrig = fxMb.run('gstack-review-plan', ['--base', 'main', '--json'], { GSTACK_PROJECT_SLUG: mbSlug });
      expect(planNoOrig.status, String(planNoOrig.stderr)).toBe(0);
      expect(JSON.parse(String(planNoOrig.stdout)).task_continuity.current_merge_base).toBe(m1);
    }

    // 4. Ruled-dispositioned predecessor & owner-ruled target-branch voice blocker preserve reuse without deadlocking shipping
    {
      const fxRp = makeFixture('feat/ruled-pred-v1');
      fxRp.commitFile('src/rp.ts', 'export const rp = 1;\n', 'feat: rp1');
      fxRp.logReview({
        pass: 1, status: 'issues_found', converged: false, base: 'main',
        findings: [{ fingerprint: 'src/rp.ts:1:ruled-note', severity: 'CRITICAL', blocking: true, action: 'open', summary: 'waived by owner' }],
      });
      const ruleRes = fxRp.run('gstack-approvals', ['rule', '--finding', 'src/rp.ts:1:ruled-note', '--head', fxRp.head(), '--reason', 'accepted for test', '--words', 'Owner ruled accepted', '--by', 'maintainer-alice']);
      expect(ruleRes.status, String(ruleRes.stderr)).toBe(0);
      expect(recordTaskSnapshot(fxRp.dir, fxRp.env, { taskId: 'TASK-RULED-PRED', base: 'main' }).ok).toBe(true);
      fxRp.git('checkout', '-qb', 'feat/ruled-pred-v2');
      expect(recordTaskBranchTransition(fxRp.dir, fxRp.env, { taskId: 'TASK-RULED-PRED', fromBranch: 'feat/ruled-pred-v1', toBranch: 'feat/ruled-pred-v2', base: 'main' }).ok).toBe(true);
      const evSame = evaluateTaskContinuity(fxRp.dir, fxRp.env, { base: 'main' })!;
      expect(evSame.status).toBe('verified_unchanged');
      expect(evSame.carried_history?.latest_certified).toBe(true);
      expect(evSame.decision.review_action).toBe('reuse_verified_review');

      const fxRuledUnch = makeFixture('feat/ruled-unch-v1');
      fxRuledUnch.commitFile('src/r.ts', 'export const r = 1;\n', 'feat: r1');
      fxRuledUnch.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
      fxRuledUnch.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
      fxRuledUnch.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
      const hUnch = fxRuledUnch.head();
      expect(recordTaskSnapshot(fxRuledUnch.dir, fxRuledUnch.env, { taskId: 'TASK-RULED-UNCH', base: 'main' }).ok).toBe(true);
      expect(recordExactHeadApproval(fxRuledUnch.dir, fxRuledUnch.env, { taskId: 'TASK-RULED-UNCH', scope: 'ship', by: 'maintainer-alice' }).ok).toBe(true);
      expect(recordTaskTestReceipt(fxRuledUnch.dir, fxRuledUnch.env, { taskId: 'TASK-RULED-UNCH', command: 'bun test', status: 'pass', base: 'main' }).ok).toBe(true);
      fxRuledUnch.git('checkout', '-qb', 'feat/ruled-unch-v2');
      expect(recordTaskBranchTransition(fxRuledUnch.dir, fxRuledUnch.env, { taskId: 'TASK-RULED-UNCH', fromBranch: 'feat/ruled-unch-v1', toBranch: 'feat/ruled-unch-v2', base: 'main' }).ok).toBe(true);
      fxRuledUnch.logReview({
        pass: 1, status: 'issues_found', converged: false, issues_found: 1, critical: 1,
        findings: [{ id: 'src/r.ts:1:edge-case', file: 'src/r.ts', line: 1, fingerprint: 'src/r.ts:1:edge-case', severity: 'CRITICAL', summary: 'edge', blocking: true, action: 'open' }],
        outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic',
      }, 'codex-review');
      const ruleUnch = fxRuledUnch.run('gstack-approvals', ['rule', '--finding', 'src/r.ts:1:edge-case', '--head', hUnch, '--reason', 'accepted edge case', '--words', 'ship with note', '--by', 'maintainer-alice']);
      expect(ruleUnch.status, String(ruleUnch.stderr)).toBe(0);
      const evRuledUnch = evaluateTaskContinuity(fxRuledUnch.dir, fxRuledUnch.env, { base: 'main' })!;
      expect(evRuledUnch.status).toBe('verified_unchanged');
      expect(evRuledUnch.active_holds.blocking_ship).toBe(false);
      expect(evRuledUnch.exact_head_approval.valid).toBe(true);
      expect(evRuledUnch.decision.review_action).toBe('reuse_verified_review');
      expect(evRuledUnch.decision.ship_allowed).toBe(true);
      expect(unresolvedCapStopAt(fxRuledUnch.dir, fxRuledUnch.env, { head: hUnch, tree: fxRuledUnch.tree(), base: 'main' }).blocked).toBe(false);
    }

    // 5. Canonical .continuity.lock serialization + symlink safety across mutateTask and recordDispatchedRound
    {
      const fxLock = makeFixture('feat/lock-dag-v1');
      fxLock.commitFile('src/ld.ts', 'export const ld = 1;\n', 'feat: ld1');
      fxLock.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
      expect(recordTaskSnapshot(fxLock.dir, fxLock.env, { taskId: 'TASK-LOCK-DAG', base: 'main' }).ok).toBe(true);
      fxLock.git('checkout', '-qb', 'feat/lock-dag-v2');
      expect(recordTaskBranchTransition(fxLock.dir, fxLock.env, { taskId: 'TASK-LOCK-DAG', fromBranch: 'feat/lock-dag-v1', toBranch: 'feat/lock-dag-v2', base: 'main' }).ok).toBe(true);
      fxLock.commitFile('src/ld.ts', 'export const ld = 2;\n', 'fix: ld2');
      const lockSlug = branchRoundsPath(fxLock.dir, fxLock.env).slug;
      const contLockFile = continuityPaths(fxLock.env, lockSlug).projectLockFile;
      const lockSigDir = mkTmp('cbc-lockready-');
      const readyFile = path.join(lockSigDir, 'ready');
      const releaseFile = path.join(lockSigDir, 'release');

      // Holding .continuity.lock in a child process until releaseFile sentinel blocks recordDispatchedRound deterministically
      const holderScript = [
        `import * as fs from 'node:fs';`,
        `import { withLedgerFileLock } from ${JSON.stringify(path.join(ROOT, 'lib', 'branch-review-starts.ts'))};`,
        `const sab = new Int32Array(new SharedArrayBuffer(4));`,
        `withLedgerFileLock(${JSON.stringify(contLockFile)}, () => {`,
        `  fs.writeFileSync(${JSON.stringify(readyFile)}, 'locked');`,
        `  const cap = Date.now() + 10_000;`,
        `  while (!fs.existsSync(${JSON.stringify(releaseFile)}) && Date.now() < cap) Atomics.wait(sab, 0, 0, 20);`,
        `});`,
      ].join('\n');
      const holder = Bun.spawn(['bun', '--no-env-file', '--config=/dev/null', '-e', holderScript], {
        cwd: fxLock.dir, env: fxLock.env as Record<string, string>, stdout: 'pipe', stderr: 'pipe',
      });
      const lockTestOut = path.join(mkTmp('cbc-lockout-'), 'p2');
      try {
        const deadline = Date.now() + 5_000;
        while (!fs.existsSync(readyFile) && Date.now() < deadline) await Bun.sleep(10);
        expect(fs.existsSync(readyFile)).toBe(true);

        const blockedAdm = recordDispatchedRound(fxLock.dir, fxLock.env, {
          out: lockTestOut, passId: 'p2', ledger: path.join(lockTestOut, 'review-ledger.jsonl'), merged: path.join(lockTestOut, 'merged.jsonl'),
          base: 'main', lockOpts: { timeoutMs: 80 }, nextStep: 'full',
        });
        expect(blockedAdm.ok).toBe(false);
        if (!blockedAdm.ok) expect(blockedAdm.gate.reason).toContain('timed out waiting for');
      } finally {
        fs.writeFileSync(releaseFile, 'release');
      }
      expect(await holder.exited).toBe(0);

      // Concurrent recordTaskHold(stop_owner_hold) + recordDispatchedRound across two child processes: zero deadlock, strictly serialized
      const holdChildScript = [
        `import { recordTaskHold } from ${JSON.stringify(path.join(ROOT, 'lib', 'review-task-continuity.ts'))};`,
        `const r = recordTaskHold(${JSON.stringify(fxLock.dir)}, process.env, { taskId: 'TASK-LOCK-DAG', kind: 'stop_owner_hold', reason: 'concurrent-stop', by: 'maintainer-alice' });`,
        `console.log(JSON.stringify(r));`,
      ].join('\n');
      const admChildScript = [
        `import { recordDispatchedRound } from ${JSON.stringify(path.join(ROOT, 'lib', 'branch-review-rounds.ts'))};`,
        `const r = recordDispatchedRound(${JSON.stringify(fxLock.dir)}, process.env, {`,
        `  out: ${JSON.stringify(lockTestOut)}, passId: 'p2', ledger: ${JSON.stringify(path.join(lockTestOut, 'review-ledger.jsonl'))}, merged: ${JSON.stringify(path.join(lockTestOut, 'merged.jsonl'))},`,
        `  base: 'main', nextStep: 'full',`,
        `});`,
        `console.log(JSON.stringify({ ok: r.ok, reason: r.gate.reason ?? null }));`,
      ].join('\n');
      const cHold = Bun.spawn(['bun', '--no-env-file', '--config=/dev/null', '-e', holdChildScript], { cwd: fxLock.dir, env: fxLock.env as Record<string, string>, stdout: 'pipe', stderr: 'pipe' });
      const cAdm = Bun.spawn(['bun', '--no-env-file', '--config=/dev/null', '-e', admChildScript], { cwd: fxLock.dir, env: fxLock.env as Record<string, string>, stdout: 'pipe', stderr: 'pipe' });
      const [hExit, aExit, hOut, aOut] = await Promise.all([
        cHold.exited, cAdm.exited, new Response(cHold.stdout).text(), new Response(cAdm.stdout).text(),
      ]);
      expect(hExit).toBe(0);
      expect(aExit).toBe(0);
      expect(JSON.parse(hOut.trim()).ok).toBe(true);
      const aJson = JSON.parse(aOut.trim());
      if (!aJson.ok) expect(String(aJson.reason)).toContain('TASK_CONTINUITY_HOLD');

      // After hold settled, subsequent admission MUST be refused under .continuity.lock
      const afterHoldOut = path.join(mkTmp('cbc-afterhold-'), 'p3');
      const afterHold = recordDispatchedRound(fxLock.dir, fxLock.env, {
        out: afterHoldOut, passId: 'p3', ledger: path.join(afterHoldOut, 'review-ledger.jsonl'), merged: path.join(afterHoldOut, 'merged.jsonl'),
        base: 'main', nextStep: 'full',
      });
      expect(afterHold.ok).toBe(false);
      if (!afterHold.ok) expect(afterHold.gate.reason).toContain('TASK_CONTINUITY_HOLD');

      // Symlinked review-continuity dir escaping stateRoot fails closed without creating a lock outside stateRoot
      const fxSym = makeFixture('feat/lock-sym-v1');
      fxSym.commitFile('src/sym.ts', 'export const sym = 1;\n', 'feat: sym');
      fxSym.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
      const escapeDir = mkTmp('cbc-sym-escape-');
      const symSlug = branchRoundsPath(fxSym.dir, fxSym.env).slug;
      const symPaths = continuityPaths(fxSym.env, symSlug);
      fs.symlinkSync(escapeDir, symPaths.root);
      const symHold = recordTaskHold(fxSym.dir, fxSym.env, { taskId: 'TASK-SYM', kind: 'ship_hold', reason: 'test', by: 'maintainer-alice' });
      expect(symHold.ok).toBe(false);
      const symOut = path.join(mkTmp('cbc-symout-'), 'p1');
      const symAdm = recordDispatchedRound(fxSym.dir, fxSym.env, {
        out: symOut, passId: 'p1', ledger: path.join(symOut, 'review-ledger.jsonl'), merged: path.join(symOut, 'merged.jsonl'),
        base: 'main', nextStep: 'full',
      });
      expect(symAdm.ok).toBe(false);
      if (!symAdm.ok) expect(symAdm.gate.reason).toContain('unsafe continuity lock path');
      expect(fs.readdirSync(escapeDir)).toEqual([]);
    }

    // 6. Tainted status:clean voice rows (unrecorded:1, inline open blocker, valid findings_file with open CRITICAL) MUST NOT certify voice_covered or block Step 11 voices re-execution
    {
      const fxTv = makeFixture('feat/tainted-vc-v1');
      fxTv.commitFile('src/tv.ts', 'export const tv = 1;\n', 'feat: tv1');
      fxTv.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
      fxTv.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
      fxTv.logReview({ pass: 1, status: 'clean', converged: true, unrecorded: 1, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
      expect(recordTaskSnapshot(fxTv.dir, fxTv.env, { taskId: 'TASK-TAINT-VC', base: 'main' }).ok).toBe(true);
      fxTv.git('checkout', '-qb', 'feat/tainted-vc-v2');
      expect(recordTaskBranchTransition(fxTv.dir, fxTv.env, { taskId: 'TASK-TAINT-VC', fromBranch: 'feat/tainted-vc-v1', toBranch: 'feat/tainted-vc-v2', base: 'main' }).ok).toBe(true);
      const evTv = evaluateTaskContinuity(fxTv.dir, fxTv.env, { base: 'main' })!;
      expect(evTv.carried_history?.native_voice_covered).toBe(true);
      expect(evTv.carried_history?.outside_voice_covered).toBe(false);
      expect(evTv.carried_history?.voice_covered).toBe(false);
      // After successor branch completes fresh clean Step 9 at 2/2, Step 11 voices dispatch MUST remain allowed
      fxTv.logReview({ pass: 2, status: 'clean', converged: true, base: 'main', findings: [] });
      const voicesGate = evaluateDispatchGate(fxTv.dir, fxTv.env, { kind: 'pass', voicesOnly: true, nextStep: 'voices', base: 'main' });
      expect(voicesGate?.allowed).toBe(true);

      // Also verify inline open blocker and valid findings_file with open CRITICAL on status:clean voice row do NOT set outside_voice_covered
      const fxFf = makeFixture('feat/tainted-ff-v1');
      fxFf.commitFile('src/ff.ts', 'export const ff = 1;\n', 'feat: ff1');
      fxFf.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
      const ffFile = path.join(fxFf.state, 'clean-open-crit.jsonl');
      const ffBody = JSON.stringify({ id: 'src/ff.ts:1:open-crit', fingerprint: 'src/ff.ts:1:open-crit', severity: 'CRITICAL', blocking: true, action: 'open', summary: 'open crit' }) + '\n';
      fs.writeFileSync(ffFile, ffBody);
      const ffSha = createHash('sha256').update(ffBody).digest('hex');
      const ffSlug = branchRoundsPath(fxFf.dir, fxFf.env).slug;
      const ffLog = path.join(fxFf.state, 'projects', ffSlug, 'feat-tainted-ff-v1-reviews.jsonl');
      fs.appendFileSync(ffLog, JSON.stringify({
        skill: 'codex-review', timestamp: new Date().toISOString(), via: 'ship', pass: 1,
        status: 'clean', completed: true, converged: true,
        findings_file: ffFile, findings_sha256: ffSha,
        commit_full: fxFf.head(), commit: fxFf.head().slice(0, 7), tree: fxFf.tree(), wtree: fxFf.tree(),
        review_binding: { state: 'verified', start_wtree: fxFf.tree(), end_wtree: fxFf.tree() },
        outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic',
      }) + '\n');
      expect(recordTaskSnapshot(fxFf.dir, fxFf.env, { taskId: 'TASK-TAINT-FF', base: 'main' }).ok).toBe(true);
      fxFf.git('checkout', '-qb', 'feat/tainted-ff-v2');
      expect(recordTaskBranchTransition(fxFf.dir, fxFf.env, { taskId: 'TASK-TAINT-FF', fromBranch: 'feat/tainted-ff-v1', toBranch: 'feat/tainted-ff-v2', base: 'main' }).ok).toBe(true);
      const evFf = evaluateTaskContinuity(fxFf.dir, fxFf.env, { base: 'main' })!;
      expect(evFf.carried_history?.outside_voice_covered).toBe(false);
      expect(evFf.carried_history?.voice_covered).toBe(false);

      // Inline open CRITICAL on status:clean voice row (hasUnlocatedVoiceBlocker=false, rowHasOpenBlockingFinding=true)
      const fxInl = makeFixture('feat/tainted-inline-v1');
      fxInl.commitFile('src/inl.ts', 'export const inl = 1;\n', 'feat: inl1');
      fxInl.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
      const inlineRow = {
        skill: 'codex-review', timestamp: new Date().toISOString(), via: 'ship', pass: 1,
        status: 'clean', completed: true, converged: true,
        findings: [{ id: 'src/inl.ts:1:sec', fingerprint: 'src/inl.ts:1:sec', severity: 'CRITICAL', blocking: true, action: 'open', summary: 'inline open' }],
        commit_full: fxInl.head(), commit: fxInl.head().slice(0, 7), tree: fxInl.tree(), wtree: fxInl.tree(),
        review_binding: { state: 'verified', start_wtree: fxInl.tree(), end_wtree: fxInl.tree() },
        outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic',
      };
      expect(hasUnlocatedVoiceBlocker(inlineRow)).toBe(false);
      expect(hasBlockingOrUnlocatedVoiceRow(inlineRow)).toBe(true);
      const inlSlug = branchRoundsPath(fxInl.dir, fxInl.env).slug;
      fs.appendFileSync(path.join(fxInl.state, 'projects', inlSlug, 'feat-tainted-inline-v1-reviews.jsonl'), JSON.stringify(inlineRow) + '\n');
      expect(recordTaskSnapshot(fxInl.dir, fxInl.env, { taskId: 'TASK-TAINT-INL', base: 'main' }).ok).toBe(true);
      fxInl.git('checkout', '-qb', 'feat/tainted-inline-v2');
      expect(recordTaskBranchTransition(fxInl.dir, fxInl.env, { taskId: 'TASK-TAINT-INL', fromBranch: 'feat/tainted-inline-v1', toBranch: 'feat/tainted-inline-v2', base: 'main' }).ok).toBe(true);
      const evInl = evaluateTaskContinuity(fxInl.dir, fxInl.env, { base: 'main' })!;
      expect(evInl.carried_history?.outside_voice_covered).toBe(false);
      expect(evInl.carried_history?.voice_covered).toBe(false);
    }

    // 7. Unruled full issues_found round followed by clean scoped review or standalone codex-review MUST NOT satisfy lsSubClean or hasFullCleanAtSnap
    {
      // 7a. Bound branch: amended-tree voice blocker + unruled full issues_found + trailing clean scoped review or standalone codex-review stays blocked
      for (const trailing of ['scoped', 'voice'] as const) {
        const fxB = makeFixture(`feat/unruled-${trailing}-v1`);
        fxB.commitFile('src/b.ts', 'export const b = 1;\n', 'feat: b1');
        fxB.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
        expect(recordTaskSnapshot(fxB.dir, fxB.env, { taskId: `TASK-UNR-${trailing.toUpperCase()}`, base: 'main' }).ok).toBe(true);
        fxB.git('checkout', '-qb', `feat/unruled-${trailing}-v2`);
        expect(recordTaskBranchTransition(fxB.dir, fxB.env, { taskId: `TASK-UNR-${trailing.toUpperCase()}`, fromBranch: `feat/unruled-${trailing}-v1`, toBranch: `feat/unruled-${trailing}-v2`, base: 'main' }).ok).toBe(true);
        fxB.commitFile('src/b.ts', 'export const b = 2;\n', 'feat: b2');
        // Amended-tree voice blocker at H2/T2
        fxB.logReview({
          pass: 1, status: 'issues_found', converged: false, unrecorded: 1,
          findings: [{ id: 'src/c.ts:1:security', fingerprint: 'src/c.ts:1:security', severity: 'CRITICAL', blocking: true, action: 'open', summary: 'sec' }],
          outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic',
        }, 'codex-review');
        // Amend commit message so HEAD changes (H2' !== H2) while tree T2 stays identical
        fxB.git('commit', '--amend', '--no-edit', '-m', 'feat: b2 amended');
        // Unruled full Step 9 issues_found at H2'/T2
        fxB.logReview({
          pass: 2, status: 'issues_found', converged: false, base: 'main',
          findings: [{ id: 'src/b.ts:1:security', fingerprint: 'src/b.ts:1:security', severity: 'CRITICAL', blocking: true, action: 'open', summary: 'unruled' }],
        });
        // Trailing clean scoped review OR clean standalone codex-review
        if (trailing === 'scoped') {
          const bSlug = branchRoundsPath(fxB.dir, fxB.env).slug;
          const bLog = path.join(fxB.state, 'projects', bSlug, `feat-unruled-${trailing}-v2-reviews.jsonl`);
          fs.appendFileSync(bLog, JSON.stringify({
            skill: 'review', timestamp: new Date().toISOString(), via: 'ship', pass: 3, scope: 'scoped', review_scope: 'frozen',
            status: 'clean', completed: true, converged: true, findings: [],
            commit_full: fxB.head(), commit: fxB.head().slice(0, 7), tree: fxB.tree(), wtree: fxB.tree(),
            review_binding: { state: 'verified', start_wtree: fxB.tree(), end_wtree: fxB.tree() },
          }) + '\n');
        } else {
          fxB.logReview({ pass: 3, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
        }
        const evB = evaluateTaskContinuity(fxB.dir, fxB.env, { base: 'main' })!;
        expect(evB.active_holds.blocking_ship, trailing).toBe(true);
        const sumB = readBranchRoundSummary(fxB.dir, fxB.env, { base: 'main' })!;
        expect(sumB.full_clean_at_head, trailing).toBe(false);
        expect(sumB.task_continuity?.active_holds.blocking_ship, trailing).toBe(true);
        expect(unresolvedCapStopAt(fxB.dir, fxB.env, { head: fxB.head(), tree: fxB.tree(), base: 'main' }).blocked, trailing).toBe(true);
      }

      // 7b. Predecessor: unruled full Step 9 issues_found + trailing clean scoped review or standalone codex-review MUST NOT certify latest_certified or reuse_verified_review
      for (const trailing of ['scoped', 'voice'] as const) {
        const fxP = makeFixture(`feat/unruled-pred-${trailing}-v1`);
        fxP.commitFile('src/p.ts', 'export const p = 1;\n', 'feat: p1');
        fxP.logReview({
          pass: 1, status: 'issues_found', converged: false, base: 'main',
          findings: [{ id: 'src/p.ts:1:security', fingerprint: 'src/p.ts:1:security', severity: 'CRITICAL', blocking: true, action: 'open', summary: 'unruled pred' }],
        });
        if (trailing === 'scoped') {
          const pSlug = branchRoundsPath(fxP.dir, fxP.env).slug;
          const pLog = path.join(fxP.state, 'projects', pSlug, `feat-unruled-pred-${trailing}-v1-reviews.jsonl`);
          fs.appendFileSync(pLog, JSON.stringify({
            skill: 'review', timestamp: new Date().toISOString(), via: 'ship', pass: 2, scope: 'scoped', review_scope: 'frozen',
            status: 'clean', completed: true, converged: true, findings: [],
            commit_full: fxP.head(), commit: fxP.head().slice(0, 7), tree: fxP.tree(), wtree: fxP.tree(),
            review_binding: { state: 'verified', start_wtree: fxP.tree(), end_wtree: fxP.tree() },
          }) + '\n');
        } else {
          fxP.logReview({ pass: 2, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
        }
        const sumA = readBranchRoundSummary(fxP.dir, fxP.env, { base: 'main' })!;
        expect(sumA.records.length, trailing).toBe(2);
        expect(sumA.full_clean_at_head, trailing).toBe(false);
        if (trailing === 'voice') {
          expect(sumA.evidence.valid, trailing).toBe(false);
          expect(sumA.unresolved_blockers, trailing).toContain('src/p.ts:1:security');
        }
        const pTaskId = `TASK-UNR-PRED-${trailing.toUpperCase()}`;
        expect(recordTaskSnapshot(fxP.dir, fxP.env, { taskId: pTaskId, base: 'main' }).ok, trailing).toBe(true);
        expect(recordExactHeadApproval(fxP.dir, fxP.env, { taskId: pTaskId, scope: 'ship', by: 'maintainer-alice' }).ok, trailing).toBe(true);
        expect(recordTaskTestReceipt(fxP.dir, fxP.env, { taskId: pTaskId, command: 'bun test', status: 'pass', base: 'main' }).ok, trailing).toBe(true);
        fxP.git('checkout', '-qb', `feat/unruled-pred-${trailing}-v2`);
        expect(recordTaskBranchTransition(fxP.dir, fxP.env, { taskId: pTaskId, fromBranch: `feat/unruled-pred-${trailing}-v1`, toBranch: `feat/unruled-pred-${trailing}-v2`, base: 'main' }).ok, trailing).toBe(true);
        const evP = evaluateTaskContinuity(fxP.dir, fxP.env, { base: 'main' })!;
        expect(evP.carried_history?.latest_certified, trailing).toBe(false);
        expect(evP.decision.review_action, trailing).toBe('full_review_required');
        expect(evP.decision.ship_allowed, trailing).toBe(false);
        if (trailing === 'voice') {
          expect(evP.carried_history?.unresolved_blockers).toContain('src/p.ts:1:security');
          expect(evP.active_holds.blocking_ship).toBe(true);
          expect(evP.exact_head_approval.valid).toBe(false);
          expect(evP.decision.approval_transferred).toBe(false);
          // Changed successor MUST ALSO retain the predecessor's unruled CRITICAL blocker
          fxP.commitFile('src/p.ts', 'export const p = 2;\n', 'feat: p2');
          const evPChg = evaluateTaskContinuity(fxP.dir, fxP.env, { base: 'main' })!;
          expect(evPChg.carried_history?.unresolved_blockers).toContain('src/p.ts:1:security');
          expect(evPChg.active_holds.blocking_ship).toBe(true);
          const sumPChg = readBranchRoundSummary(fxP.dir, fxP.env, { base: 'main' })!;
          expect(sumPChg.unresolved_blockers).toContain('src/p.ts:1:security');
        }
      }

      // Negative control: clean Step 9 + owner-ruled standalone pass:2 voice finding STILL certifies evidence.valid
      const fxRuledV = makeFixture('feat/ruled-voice-ctrl-v1');
      fxRuledV.commitFile('src/rv.ts', 'export const rv = 1;\n', 'feat: rv1');
      fxRuledV.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
      fxRuledV.logReview({
        pass: 2, status: 'issues_found', converged: false,
        findings: [{ id: 'src/rv.ts:1:security', fingerprint: 'src/rv.ts:1:security', severity: 'CRITICAL', blocking: true, action: 'open', summary: 'voice sec' }],
        outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic',
      }, 'codex-review');
      expect(readBranchRoundSummary(fxRuledV.dir, fxRuledV.env, { base: 'main' })!.evidence.valid).toBe(false);
      const rvRule = fxRuledV.run('gstack-approvals', [
        'rule', '--finding', 'src/rv.ts:1:security', '--head', fxRuledV.head(),
        '--reason', 'accepted risk', '--words', 'ship with note', '--by', 'maintainer-alice',
      ]);
      expect(rvRule.status, String(rvRule.stderr)).toBe(0);
      expect(readBranchRoundSummary(fxRuledV.dir, fxRuledV.env, { base: 'main' })!.evidence.valid).toBe(true);

      // 7c. opts.localFullCleanAtHead === false is honored even when branch has a local full clean round
      const fxOpt = makeFixture('feat/opt-false-v1');
      fxOpt.commitFile('src/o.ts', 'export const o = 1;\n', 'feat: o1');
      fxOpt.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
      expect(recordTaskSnapshot(fxOpt.dir, fxOpt.env, { taskId: 'TASK-OPT-FALSE', base: 'main' }).ok).toBe(true);
      fxOpt.git('checkout', '-qb', 'feat/opt-false-v2');
      expect(recordTaskBranchTransition(fxOpt.dir, fxOpt.env, { taskId: 'TASK-OPT-FALSE', fromBranch: 'feat/opt-false-v1', toBranch: 'feat/opt-false-v2', base: 'main' }).ok).toBe(true);
      fxOpt.commitFile('src/o.ts', 'export const o = 2;\n', 'feat: o2');
      fxOpt.logReview({ pass: 1, status: 'issues_found', converged: false, unrecorded: 1, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
      fxOpt.git('commit', '--amend', '--no-edit', '-m', 'feat: o2 amended');
      fxOpt.logReview({ pass: 2, status: 'clean', converged: true, base: 'main', findings: [] });
      expect(evaluateTaskContinuity(fxOpt.dir, fxOpt.env, { base: 'main' })!.active_holds.blocking_ship).toBe(false);
      expect(evaluateTaskContinuity(fxOpt.dir, fxOpt.env, { base: 'main', localFullCleanAtHead: false })!.active_holds.blocking_ship).toBe(true);
    }

    // 8. Forged v1 snapshot with missing merge_base (0000...0000) and diff_sha256: null MUST fail closed as ambiguous_fail_closed (no null === null bypass)
    {
      const fxNullSha = makeFixture('feat/null-sha-v1');
      fxNullSha.commitFile('src/ns.ts', 'export const ns = 1;\n', 'feat: ns1');
      fxNullSha.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
      expect(recordTaskSnapshot(fxNullSha.dir, fxNullSha.env, { taskId: 'TASK-NULL-SHA', base: 'main' }).ok).toBe(true);
      fxNullSha.git('checkout', '-qb', 'feat/null-sha-v2');
      expect(recordTaskBranchTransition(fxNullSha.dir, fxNullSha.env, { taskId: 'TASK-NULL-SHA', fromBranch: 'feat/null-sha-v1', toBranch: 'feat/null-sha-v2', base: 'main' }).ok).toBe(true);
      const nsLoc = branchRoundsPath(fxNullSha.dir, fxNullSha.env);
      const nsPaths = continuityPaths(fxNullSha.env, nsLoc.slug);
      const nsTaskFile = nsPaths.taskFile('TASK-NULL-SHA');
      const nsBindFile = nsPaths.branchFile('feat/null-sha-v2');
      const nsTask = JSON.parse(fs.readFileSync(nsTaskFile, 'utf8'));
      const nsBind = JSON.parse(fs.readFileSync(nsBindFile, 'utf8'));
      const canonJson = (v: unknown): string => v === null || typeof v !== 'object' ? JSON.stringify(v) : Array.isArray(v) ? `[${v.map(canonJson).join(',')}]` : `{${Object.keys(v as Record<string, unknown>).sort().filter(k => (v as Record<string, unknown>)[k] !== undefined).map(k => `${JSON.stringify(k)}:${canonJson((v as Record<string, unknown>)[k])}`).join(',')}}`;
      const hashTag = (tag: string, p: unknown) => createHash('sha256').update(`gstack-continuity-${tag}:v1\0${canonJson(p)}`).digest('hex');
      const { snapshot_digest: _sd, snapshot_id: _sid, diff_digest_version: _dv, ...nsSnapBase } = nsTask.snapshots[0];
      const badSnapPayload = { ...nsSnapBase, merge_base: '0'.repeat(40), diff_sha256: null };
      const badSnapDigest = hashTag('snapshot', badSnapPayload);
      const badSnapId = `snap-${badSnapDigest.slice(0, 16)}`;
      nsTask.snapshots[0] = { ...badSnapPayload, snapshot_id: badSnapId, snapshot_digest: badSnapDigest };
      const { lineage_digest: _ld, transition_id: _tid, ...nsTrBase } = nsTask.transitions[0];
      const badTrPayload = { ...nsTrBase, snapshot_id: badSnapId, snapshot_digest: badSnapDigest, from_merge_base: '0'.repeat(40), from_diff_sha256: null };
      const badLin = hashTag('transition', { ...badTrPayload, slug: nsLoc.slug });
      const badTrId = `tr-${badLin.slice(0, 16)}`;
      nsTask.transitions[0] = { ...badTrPayload, transition_id: badTrId, lineage_digest: badLin };
      fs.writeFileSync(nsTaskFile, JSON.stringify(nsTask, null, 2) + '\n');
      const { binding_sha256: _bs, ...nsBindBase } = nsBind;
      const badBindPayload = { ...nsBindBase, transition_id: badTrId, snapshot_id: badSnapId, lineage_digest: badLin };
      fs.writeFileSync(nsBindFile, JSON.stringify({ ...badBindPayload, binding_sha256: hashTag('binding', badBindPayload) }, null, 2) + '\n');
      const evNullSha = evaluateTaskContinuity(fxNullSha.dir, fxNullSha.env, { base: 'main' })!;
      expect(evNullSha.status).toBe('ambiguous_fail_closed');
      expect(evNullSha.reason).toBe('snapshot_invalid');
      expect(evNullSha.active_holds.blocking_dispatch).toBe(true);
    }

    // 9. Cross-branch outside-diff evaluation MUST use evaluated targetHead (not live checked-out HEAD/worktree)
    {
      const fxOd = makeFixture('feat/outdiff-v1');
      fxOd.commitFile('src/auth.ts', 'export const auth = 1;\n', 'feat: add auth');
      fxOd.git('checkout', '-q', 'main');
      fxOd.commitFile('src/auth.ts', 'export const auth = 0;\n', 'chore: seed auth on main');
      fxOd.git('push', '-q', 'origin', 'main');
      fxOd.git('checkout', '-q', 'feat/outdiff-v1');
      fxOd.git('reset', '--hard', 'origin/main');
      fxOd.commitFile('src/auth.ts', 'export const auth = 2;\n', 'feat: modify auth');
      fxOd.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
      fxOd.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
      const odSlug = branchRoundsPath(fxOd.dir, fxOd.env).slug;
      fs.appendFileSync(path.join(fxOd.state, 'projects', odSlug, 'feat-outdiff-v1-reviews.jsonl'), JSON.stringify({
        skill: 'codex-review', timestamp: new Date().toISOString(), via: 'ship', pass: 1,
        status: 'clean', completed: true, converged: true,
        findings: [{ id: 'src/auth.ts:1:sec', fingerprint: 'src/auth.ts:1:sec', path: 'src/auth.ts', severity: 'CRITICAL', blocking: true, action: 'deferred', locus: 'outside', scope: 'defer', summary: 'forged outside defer' }],
        commit_full: fxOd.head(), commit: fxOd.head().slice(0, 7), tree: fxOd.tree(), wtree: fxOd.tree(),
        review_binding: { state: 'verified', start_wtree: fxOd.tree(), end_wtree: fxOd.tree() },
        outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic',
      }) + '\n');
      expect(recordTaskSnapshot(fxOd.dir, fxOd.env, { taskId: 'TASK-OUTDIFF', base: 'main' }).ok).toBe(true);
      expect(recordExactHeadApproval(fxOd.dir, fxOd.env, { taskId: 'TASK-OUTDIFF', scope: 'ship', by: 'maintainer-alice' }).ok).toBe(true);
      expect(recordTaskTestReceipt(fxOd.dir, fxOd.env, { taskId: 'TASK-OUTDIFF', command: 'bun test', status: 'pass', base: 'main' }).ok).toBe(true);
      fxOd.git('checkout', '-qb', 'feat/outdiff-v2');
      const v2Head = fxOd.head();
      expect(recordTaskBranchTransition(fxOd.dir, fxOd.env, { taskId: 'TASK-OUTDIFF', fromBranch: 'feat/outdiff-v1', toBranch: 'feat/outdiff-v2', base: 'main' }).ok).toBe(true);
      // Check out an unrelated branch that does NOT touch src/auth.ts
      fxOd.git('checkout', '-qb', 'other-work', 'origin/main');
      fxOd.commitFile('src/other.ts', 'export const other = 1;\n', 'feat: unrelated');
      const evRemote = evaluateTaskContinuity(fxOd.dir, fxOd.env, { branch: 'feat/outdiff-v2', base: 'main' })!;
      expect(evRemote.decision.review_action).toBe('full_review_required');
      expect(evRemote.carried_history?.outside_voice_covered).toBe(false);
      expect(evRemote.carried_history?.unresolved_blockers).toContain('src/auth.ts:1:sec');
      expect(evRemote.active_holds.blocking_ship).toBe(true);
      const sumRemote = readBranchRoundSummary(fxOd.dir, fxOd.env, { branch: 'feat/outdiff-v2', head: v2Head, base: 'main' })!;
      expect(sumRemote.unresolved_blockers).toContain('src/auth.ts:1:sec');
    }

    // 10. Diff-config pins (diff.submodule=log, diff.context=1, diff.interHunkContext=5, diff.relative=true) and direct evaluateTaskContinuity localState.fullClean parity
    {
      const fxCfg = makeFixture('feat/diff-cfg-v1');
      fxCfg.commitFile('src/sub/cfg.ts', 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\n', 'feat: cfg1');
      fxCfg.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
      expect(recordTaskSnapshot(fxCfg.dir, fxCfg.env, { taskId: 'TASK-DIFF-CFG', base: 'main' }).ok).toBe(true);
      fxCfg.git('checkout', '-qb', 'feat/diff-cfg-v2');
      expect(recordTaskBranchTransition(fxCfg.dir, fxCfg.env, { taskId: 'TASK-DIFF-CFG', fromBranch: 'feat/diff-cfg-v1', toBranch: 'feat/diff-cfg-v2', base: 'main' }).ok).toBe(true);
      fxCfg.git('config', 'diff.submodule', 'log');
      fxCfg.git('config', 'diff.context', '1');
      fxCfg.git('config', 'diff.interHunkContext', '5');
      fxCfg.git('config', 'diff.relative', 'true');
      const evSubdir = evaluateTaskContinuity(path.join(fxCfg.dir, 'src'), fxCfg.env, { base: 'main' })!;
      expect(evSubdir.status).toBe('verified_unchanged');
      expect(evSubdir.exact_content_matches).toBe(true);
      // Changed work from subdirectory with diff.relative=true still emits repo-relative changed_files
      fxCfg.commitFile('src/sub/cfg.ts', 'export const a = 9;\nexport const b = 2;\nexport const c = 3;\n', 'feat: cfg2');
      const evSubdirChg = evaluateTaskContinuity(path.join(fxCfg.dir, 'src'), fxCfg.env, { base: 'main' })!;
      expect(evSubdirChg.status).toBe('verified_changed');
      expect(evSubdirChg.changed_files).toEqual(['src/sub/cfg.ts']);

      // 11. Trailing stopped or changed-binding ruled standalone voice after clean Step 9 keeps full_clean_at_head=false and retains carried blockers
      for (const mode of ['stopped', 'changed-ruled'] as const) {
        const fxTr = makeFixture(`feat/trailing-${mode}-v1`);
        fxTr.commitFile('src/tr.ts', 'export const tr = 1;\n', 'feat: tr1');
        fxTr.logReview({
          pass: 1, status: 'issues_found', converged: false, base: 'main',
          findings: [{ id: 'src/tr.ts:1:old', fingerprint: 'src/tr.ts:1:old', severity: 'CRITICAL', blocking: true, action: 'open', summary: 'old blocker' }],
        });
        const tid = `TASK-TR-${mode.toUpperCase()}`;
        expect(recordTaskSnapshot(fxTr.dir, fxTr.env, { taskId: tid, base: 'main' }).ok, mode).toBe(true);
        fxTr.git('checkout', '-qb', `feat/trailing-${mode}-v2`);
        expect(recordTaskBranchTransition(fxTr.dir, fxTr.env, { taskId: tid, fromBranch: `feat/trailing-${mode}-v1`, toBranch: `feat/trailing-${mode}-v2`, base: 'main' }).ok, mode).toBe(true);
        fxTr.commitFile('src/tr.ts', 'export const tr = 2;\n', 'fix: tr2');
        fxTr.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
        const trSlug = branchRoundsPath(fxTr.dir, fxTr.env).slug;
        const trLog = path.join(fxTr.state, 'projects', trSlug, `feat-trailing-${mode}-v2-reviews.jsonl`);
        if (mode === 'stopped') {
          fs.appendFileSync(trLog, JSON.stringify({
            skill: 'codex-review', timestamp: new Date().toISOString(), via: 'ship', pass: 2,
            status: 'clean', completed: true, converged: false, findings: [],
            commit_full: fxTr.head(), commit: fxTr.head().slice(0, 7), tree: fxTr.tree(), wtree: fxTr.tree(),
            review_binding: { state: 'incomplete', start_wtree: fxTr.tree(), end_wtree: fxTr.tree() },
            outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic',
          }) + '\n');
        } else {
          fs.appendFileSync(trLog, JSON.stringify({
            skill: 'codex-review', timestamp: new Date().toISOString(), via: 'ship', pass: 2,
            status: 'issues_found', completed: true, converged: false,
            findings: [{ id: 'src/tr.ts:2:chg', fingerprint: 'src/tr.ts:2:chg', severity: 'CRITICAL', blocking: true, action: 'open', summary: 'changed binding' }],
            commit_full: fxTr.head(), commit: fxTr.head().slice(0, 7), tree: fxTr.tree(), wtree: fxTr.tree(),
            review_binding: { state: 'changed', start_wtree: '1'.repeat(40), end_wtree: fxTr.tree() },
            outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic',
          }) + '\n');
          const rRule = fxTr.run('gstack-approvals', [
            'rule', '--finding', 'src/tr.ts:2:chg', '--head', fxTr.head(),
            '--reason', 'accepted', '--words', 'ship with note', '--by', 'maintainer-alice',
          ]);
          expect(rRule.status, String(rRule.stderr)).toBe(0);
        }
        const sumTr = readBranchRoundSummary(fxTr.dir, fxTr.env, { base: 'main' })!;
        expect(sumTr.evidence.valid, mode).toBe(false);
        expect(sumTr.full_clean_at_head, mode).toBe(false);
        expect(sumTr.unresolved_blockers, mode).toContain('src/tr.ts:1:old');
        const evTr = evaluateTaskContinuity(fxTr.dir, fxTr.env, { base: 'main' })!;
        expect(evTr.active_holds.blocking_ship, mode).toBe(true);
      }

      // 12. Shared-filename rename (feat/a-b -> feat-a/b) MUST NOT let branch-id-less v1 clean row clear v1 unconsumed start or transfer approval
      {
        const fxSh = makeFixture('feat/a-b');
        fxSh.commitFile('src/sh.ts', 'export const sh = 1;\n', 'feat: sh1');
        fxSh.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
        const shLog = branchRoundsPath(fxSh.dir, fxSh.env).reviewLog;
        const strippedRows = fs.readFileSync(shLog, 'utf8').trim().split('\n').map(l => {
          const r = JSON.parse(l);
          delete r.logged_branch_id;
          if (r.review_binding) delete r.review_binding.branch_id;
          return JSON.stringify(r);
        });
        fs.writeFileSync(shLog, strippedRows.join('\n') + '\n');
        // Unconsumed start on v1
        const stRes = fxSh.run('gstack-review-log', ['--start', 'review']);
        expect(stRes.status, String(stRes.stderr)).toBe(0);
        expect(recordTaskSnapshot(fxSh.dir, fxSh.env, { taskId: 'TASK-SHARED-FN', base: 'main' }).ok).toBe(true);
        expect(recordExactHeadApproval(fxSh.dir, fxSh.env, { taskId: 'TASK-SHARED-FN', scope: 'ship', by: 'maintainer-alice' }).ok).toBe(true);
        fxSh.git('checkout', '-qb', 'feat-a/b');
        expect(recordTaskBranchTransition(fxSh.dir, fxSh.env, { taskId: 'TASK-SHARED-FN', fromBranch: 'feat/a-b', toBranch: 'feat-a/b', base: 'main' }).ok).toBe(true);
        const evSh = evaluateTaskContinuity(fxSh.dir, fxSh.env, { base: 'main' })!;
        expect(evSh.active_holds.blocking_ship).toBe(true);
        expect(evSh.exact_head_approval.valid).toBe(false);
        expect(evSh.decision.approval_transferred).toBe(false);
      }

      // 13. Standalone clean voice row after ledger stop MUST NOT clear stop.unresolved_blockers or certify head
      {
        const fxStop = makeFixture('feat/stop-voice-v1');
        fxStop.commitFile('src/sv.ts', 'export const sv = 1;\n', 'feat: sv1');
        fxStop.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
        const stopRes = recordBranchStop(fxStop.dir, fxStop.env, {
          run: 'run-sv', head: fxStop.head(), tree: fxStop.tree(), passes: 1, unresolvedBlockers: ['src/sv.ts:10:sec'], reversibleOptOut: true,
        });
        expect(stopRes.ok).toBe(true);
        fxStop.logReview({ pass: 2, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
        const sumStop = readBranchRoundSummary(fxStop.dir, fxStop.env, { base: 'main' })!;
        expect(sumStop.unresolved_blockers).toContain('src/sv.ts:10:sec');
        expect(sumStop.evidence.valid).toBe(false);
        expect(sumStop.full_clean_at_head).toBe(false);
      }

      // 14. Same-pass stopped, non-converged, or changed-binding codex-review invalidates exact evidence (while unavailable fallback remains non-blocking)
      {
        for (const variant of ['stopped', 'non-converged', 'changed-empty', 'changed-ruled', 'unavailable'] as const) {
          const fxCov = makeFixture(`feat/cov-${variant}-v1`);
          fxCov.commitFile('src/cov.ts', 'export const cov = 1;\n', 'feat: cov1');
          fxCov.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
          const cSlug = branchRoundsPath(fxCov.dir, fxCov.env).slug;
          const cLog = path.join(fxCov.state, 'projects', cSlug, `feat-cov-${variant}-v1-reviews.jsonl`);
          const baseRow = {
            skill: 'codex-review', timestamp: new Date().toISOString(), via: 'ship', pass: 1,
            commit_full: fxCov.head(), commit: fxCov.head().slice(0, 7), tree: fxCov.tree(), wtree: fxCov.tree(),
            review_binding: { state: 'verified', start_wtree: fxCov.tree(), end_wtree: fxCov.tree() },
            outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic', findings: [] as unknown[],
          };
          if (variant === 'stopped') {
            fs.appendFileSync(cLog, JSON.stringify({ ...baseRow, status: 'stopped', completed: true, converged: false }) + '\n');
          } else if (variant === 'non-converged') {
            fs.appendFileSync(cLog, JSON.stringify({ ...baseRow, status: 'clean', completed: true, converged: false }) + '\n');
          } else if (variant === 'changed-empty') {
            fs.appendFileSync(cLog, JSON.stringify({ ...baseRow, status: 'clean', completed: true, converged: true, review_binding: { state: 'changed', start_wtree: '2'.repeat(40), end_wtree: fxCov.tree() } }) + '\n');
          } else if (variant === 'changed-ruled') {
            fs.appendFileSync(cLog, JSON.stringify({
              ...baseRow, status: 'issues_found', completed: true, converged: false,
              review_binding: { state: 'changed', start_wtree: '2'.repeat(40), end_wtree: fxCov.tree() },
              findings: [{ id: 'src/cov.ts:1:sec', fingerprint: 'src/cov.ts:1:sec', severity: 'CRITICAL', blocking: true, action: 'open', summary: 'sec' }],
            }) + '\n');
            const rCov = fxCov.run('gstack-approvals', [
              'rule', '--finding', 'src/cov.ts:1:sec', '--head', fxCov.head(),
              '--reason', 'accepted', '--words', 'ship with note', '--by', 'maintainer-alice',
            ]);
            expect(rCov.status, String(rCov.stderr)).toBe(0);
          } else {
            fs.appendFileSync(cLog, JSON.stringify({ ...baseRow, status: 'unavailable', outside_status: 'unavailable', completed: false, converged: false }) + '\n');
          }
          const sumCov = readBranchRoundSummary(fxCov.dir, fxCov.env, { base: 'main' })!;
          if (variant === 'unavailable') {
            expect(sumCov.evidence.valid, variant).toBe(true);
            expect(sumCov.full_clean_at_head, variant).toBe(true);
          } else {
            expect(sumCov.evidence.valid, variant).toBe(false);
            expect(sumCov.full_clean_at_head, variant).toBe(false);
          }
        }
      }

      // 15. verified_unchanged successor branch with changed-binding ruled local voice MUST NOT inherit predecessor ruled_certifiable
      {
        const fxFold = makeFixture('feat/fold-cert-v1');
        fxFold.commitFile('src/fc.ts', 'export const fc = 1;\n', 'feat: fc1');
        fxFold.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
        expect(recordTaskSnapshot(fxFold.dir, fxFold.env, { taskId: 'TASK-FOLD-CERT', base: 'main' }).ok).toBe(true);
        fxFold.git('checkout', '-qb', 'feat/fold-cert-v2');
        fxFold.git('commit', '--amend', '--no-edit', '-m', 'feat: fc1 amended');
        expect(recordTaskBranchTransition(fxFold.dir, fxFold.env, { taskId: 'TASK-FOLD-CERT', fromBranch: 'feat/fold-cert-v1', toBranch: 'feat/fold-cert-v2', base: 'main' }).ok).toBe(true);
        const fSlug = branchRoundsPath(fxFold.dir, fxFold.env).slug;
        const fLog = path.join(fxFold.state, 'projects', fSlug, 'feat-fold-cert-v2-reviews.jsonl');
        fs.mkdirSync(path.dirname(fLog), { recursive: true });
        fs.appendFileSync(fLog, JSON.stringify({
          skill: 'codex-review', timestamp: new Date().toISOString(), via: 'ship', pass: 2,
          status: 'issues_found', completed: true, converged: false,
          findings: [{ id: 'src/fc.ts:1:sec', fingerprint: 'src/fc.ts:1:sec', severity: 'CRITICAL', blocking: true, action: 'open', summary: 'changed local voice' }],
          commit_full: fxFold.head(), commit: fxFold.head().slice(0, 7), tree: fxFold.tree(), wtree: fxFold.tree(),
          review_binding: { state: 'changed', start_wtree: '3'.repeat(40), end_wtree: fxFold.tree() },
          outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic',
        }) + '\n');
        const rFold = fxFold.run('gstack-approvals', [
          'rule', '--finding', 'src/fc.ts:1:sec', '--head', fxFold.head(),
          '--reason', 'accepted', '--words', 'ship with note', '--by', 'maintainer-alice',
        ]);
        expect(rFold.status, String(rFold.stderr)).toBe(0);
        const sumFold = readBranchRoundSummary(fxFold.dir, fxFold.env, { base: 'main' })!;
        expect(sumFold.evidence.valid).toBe(false);
        expect(sumFold.task_continuity?.decision.review_action).toBe('full_review_required');
        expect(sumFold.task_continuity?.active_holds.blocking_ship).toBe(true);
      }
    }
  }, 240_000);
});
