/**
 * Cross-branch review continuity regression suite.
 *
 * Verifies the core invariant: review history follows proven work identity,
 * while shipping approval remains bound to the exact evidence it verified.
 *
 * Covers:
 *   1. Same proven task renamed (identical HEAD and identical-tree re-branch):
 *      retains prior rounds, findings, costs, and test receipts, avoids a
 *      gratuitous fresh full review, and keeps exact-head approval strictly head-bound.
 *   2. Changed work on renamed branch (code edit, base move, dirty tree):
 *      retains prior rounds, blockers, holds, and permanent stops as binding,
 *      invalidates exact-head approval, and fails closed to a fresh full review.
 *   3. Unrelated counterexample + ambiguous/tampered/corrupt evidence:
 *      keeps unrelated branches 100% isolated (O(1) lookup; zero cross-branch DOS
 *      from corrupt/oversize/symlink task files) and fails closed on tampering.
 *   4. Installed CLI entrypoints invoked from an isolated install prefix.
 *   5. Security & isolation guards: voice spoofing strip on skill=review,
 *      logged_branch_id slash/dash isolation, actor/secret/cycle/cost-lowering rejections.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { branchKey } from '../lib/approval-record';
import { branchRoundsPath, checkOutsideRepoHoldsAndStops, evaluateDispatchGate, readBranchRoundSummary, recordBranchStop, recordDispatchedRound, unresolvedCapStopAt } from '../lib/branch-review-rounds';
import { classifyReviewLogRowStatus, hasUnlocatedVoiceBlocker, predecessorReviewCoversMergeBase, rowOpenBlockers } from '../lib/branch-review-starts';
import { EXIT } from '../lib/headless-artifacts';
import { checkActiveConvergenceGuard } from '../lib/review-convergence-bridge';
import { collectMergedPredecessorAttempts, deriveAuthoritativeConvergenceInput } from '../lib/review-convergence-log';
import {
  continuityPaths,
  evaluateTaskContinuity,
  inspectBoundContinuityOutsideRepo,
  isCleanWorktreeForContinuity,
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
  runViaPath: (cmd: string, args: string[], extraEnv?: Record<string, string>) => ReturnType<typeof spawnSync>;
  commitFile: (rel: string, content: string, msg: string) => { head: string; tree: string };
  logReview: (row: Record<string, unknown>, skill?: string, startArgs?: string[]) => void;
  seedDispatchedRound: (base?: string, passId?: string) => { out: string; mb: string };
  head: () => string;
  tree: () => string;
}

function makeFixture(branch = 'feat/auth-hardening'): ContinuityFixture {
  const bare = mkTmp('cbc-bare-');
  const dir = mkTmp('cbc-repo-');
  const state = mkTmp('cbc-state-');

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

  fs.writeFileSync(path.join(dir, 'README.md'), '# continuity test repo\n');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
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

  const runViaPath = (cmd: string, args: string[], extraEnv: Record<string, string> = {}) =>
    spawnSync(cmd, args, { cwd: dir, encoding: 'utf8', timeout: 60_000, env: { ...env, ...extraEnv } });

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

  const seedDispatchedRound = (base = 'main', passId = 'p1') => {
    const out = mkTmp('cbc-seed-dispatch-');
    const mb = git('merge-base', base, 'HEAD').toLowerCase();
    const res = recordDispatchedRound(dir, env, {
      out, passId, ledger: path.join(out, 'review-ledger.jsonl'), merged: path.join(out, 'merged.jsonl'),
      base, diffBase: mb, readerDiffBases: [mb], nextStep: 'full',
    });
    expect(res.ok, res.ok ? '' : String(res.gate.reason)).toBe(true);
    return { out, mb };
  };

  return { bare, dir, state, env, git, run, runViaPath, commitFile, logReview, seedDispatchedRound, head, tree };
}

function countManifests(dir: string): number {
  if (!fs.existsSync(dir)) return 0;
  let total = 0;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) total += countManifests(full);
    else if (ent.name === 'pass-manifest.json') total++;
  }
  return total;
}

function seedThreeCleanRounds(fx: ContinuityFixture, includeOutsideVoice = true) {
  fx.commitFile('src/auth.ts', 'export function verifyToken(tok: string): boolean {\n  return tok.length > 0;\n}\n', 'feat: initial token check');
  fx.logReview({
    pass: 1,
    status: 'issues_found',
    converged: true,
    issues_found: 1,
    critical: 1,
    findings: [
      { id: 'f1', file: 'src/auth.ts', line: 2, fingerprint: 'src/auth.ts:2:missing-expiry-check', severity: 'CRITICAL', summary: 'missing-expiry-check', blocking: true, action: 'open' },
    ],
  });

  fx.commitFile('src/auth.ts', 'export function verifyToken(tok: string, exp: number): boolean {\n  return tok.length > 0 && exp > Date.now();\n}\n', 'fix: check token expiry');
  fx.logReview({
    pass: 2,
    status: 'issues_found',
    converged: true,
    issues_found: 1,
    critical: 0,
    findings: [
      { id: 'f1', file: 'src/auth.ts', line: 2, fingerprint: 'src/auth.ts:2:missing-expiry-check', severity: 'CRITICAL', summary: 'missing-expiry-check', blocking: false, action: 'fixed' },
      { id: 'f2', file: 'src/auth.ts', line: 2, fingerprint: 'src/auth.ts:2:missing-nonce-check', severity: 'HIGH', summary: 'missing-nonce-check', blocking: true, action: 'open' },
    ],
  });

  const finalRev = fx.commitFile(
    'src/auth.ts',
    'export function verifyToken(tok: string, exp: number, nonce: string): boolean {\n  return tok.length > 0 && exp > Date.now() && nonce.length >= 16;\n}\n',
    'fix: require nonce length',
  );
  fx.logReview({
    pass: 3, status: 'clean', converged: true, issues_found: 0, critical: 0,
    findings: [{ id: 'f2', file: 'src/auth.ts', line: 2, fingerprint: 'src/auth.ts:2:missing-nonce-check', severity: 'HIGH', summary: 'missing-nonce-check', blocking: false, action: 'fixed' }],
  });
  fx.logReview({ status: 'clean', converged: true, issues_found: 0, critical: 0, findings: [] }, 'adversarial-review');
  if (includeOutsideVoice) {
    fx.logReview({ status: 'clean', converged: true, issues_found: 0, critical: 0, findings: [], outside_voice: true, outside_status: 'completed' }, 'codex-review');
  }
  return finalRev;
}

describe.skipIf(process.platform === 'win32')('cross-branch review continuity', () => {
  test('Case 1: unchanged proven task renamed retains rounds, findings, costs, receipts and avoids gratuitous full review while keeping approval exact-head bound', () => {
    const fx = makeFixture('feat/auth-hardening');
    const finalRev = seedThreeCleanRounds(fx);
    const beforeSummary = readBranchRoundSummary(fx.dir, fx.env, { base: 'main' });
    expect(beforeSummary?.rounds).toBe(3);
    expect(beforeSummary?.evidence.valid).toBe(true);

    const snap = fx.run('gstack-review-continuity', [
      'snapshot', '--task', 'TASK-101', '--base', 'main',
      '--review-cost', '14.5', '--impl-cost', '4.25', '--elapsed-sec', '600', '--json',
    ]);
    expect(snap.status, String(snap.stderr)).toBe(0);

    const rec = fx.run('gstack-review-continuity', [
      'receipt', '--task', 'TASK-101', '--base', 'main',
      '--command', 'bun test test/auth.test.ts', '--status', 'pass', '--json',
    ]);
    expect(rec.status, String(rec.stderr)).toBe(0);

    const appr = fx.run('gstack-review-continuity', [
      'approve-head', '--task', 'TASK-101', '--scope', 'ship-main', '--by', 'maintainer-alice', '--json',
    ]);
    expect(appr.status, String(appr.stderr)).toBe(0);

    // Rename branch at identical HEAD+tree
    fx.git('checkout', '-qb', 'feat/auth-hardening-v2');
    const tr = fx.run('gstack-review-continuity', [
      'transition', '--task', 'TASK-101', '--from', 'feat/auth-hardening', '--to', 'feat/auth-hardening-v2', '--base', 'main', '--json',
    ]);
    expect(tr.status, String(tr.stderr)).toBe(0);

    const ev = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' });
    expect(ev?.status).toBe('verified_unchanged');
    expect(ev?.exact_head_matches).toBe(true);
    expect(ev?.exact_content_matches).toBe(true);
    expect(ev?.decision.review_action).toBe('reuse_verified_review');
    expect(ev?.decision.gratuitous_full_review_avoided).toBe(true);
    expect(ev?.decision.approval_transferred).toBe(true);
    expect(ev?.decision.ship_allowed).toBe(true);
    expect(ev?.exact_head_approval.valid).toBe(true);
    expect(ev?.carried_history?.rounds).toBe(3);
    expect(ev?.carried_history?.findings_closed).toBeGreaterThanOrEqual(2);
    expect(ev?.carried_history?.costs.review_cost_usd).toBe(14.5);
    expect(ev?.carried_history?.costs.implementation_cost_usd).toBe(4.25);
    expect(ev?.carried_history?.costs.elapsed_wall_seconds).toBe(600);
    expect(ev?.carried_history?.native_voice_covered).toBe(true);
    expect(ev?.carried_history?.outside_voice_covered).toBe(true);
    expect(ev?.mandatory_fresh_checks.test_receipts_fresh).toBe(true);

    const renamedSummary = readBranchRoundSummary(fx.dir, fx.env, { base: 'main' });
    expect(renamedSummary?.rounds).toBe(3);
    expect(renamedSummary?.evidence.valid).toBe(true);
    expect(renamedSummary?.unresolved_blockers).toEqual([]);
    expect(countManifests(fx.state)).toBe(0);

    // gstack-review-plan avoids a gratuitous fresh full review (keeps only targeted reader for auth diff until --targeted-ran satisfies it)
    const planJson = fx.run('gstack-review-plan', ['--base', 'main', '--json']);
    expect(planJson.status, String(planJson.stderr)).toBe(0);
    const plan = JSON.parse(String(planJson.stdout));
    expect(plan.next.step).toBe('targeted');
    expect(plan.dispatches.map((d: { role: string }) => d.role)).toEqual(['targeted']);
    expect(plan.task_continuity?.status).toBe('verified_unchanged');
    const planDoneJson = fx.run('gstack-review-plan', ['--base', 'main', '--targeted-ran', String(plan.targeted.targeted_patch_id), '--json']);
    expect(planDoneJson.status, String(planDoneJson.stderr)).toBe(0);
    const planDone = JSON.parse(String(planDoneJson.stdout));
    expect(planDone.next.step).toBe('done');
    expect(planDone.dispatches).toEqual([]);

    const planText = fx.run('gstack-review-plan', ['--base', 'main']);
    expect(planText.status, String(planText.stderr)).toBe(0);
    expect(String(planText.stdout)).toContain('TASK_CONTINUITY: status=verified_unchanged action=reuse_verified_review');

    // Re-branch with identical tree/diff but a NEW commit SHA: review reuses, approval MUST NOT transfer
    fx.git('checkout', '-qb', 'feat/auth-hardening-v3');
    fx.git('commit', '--amend', '--no-edit', '--date', '2026-12-18T00:00:00Z');
    expect(fx.head()).not.toBe(finalRev.head);
    expect(fx.tree()).toBe(finalRev.tree);

    const tr3 = recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'TASK-101', fromBranch: 'feat/auth-hardening', toBranch: 'feat/auth-hardening-v3', base: 'main' });
    expect(tr3.ok).toBe(true);

    const ev3 = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' });
    expect(ev3?.status).toBe('verified_unchanged');
    expect(ev3?.exact_content_matches).toBe(true);
    expect(ev3?.exact_head_matches).toBe(false);
    expect(ev3?.decision.review_action).toBe('reuse_verified_review');
    expect(ev3?.decision.gratuitous_full_review_avoided).toBe(true);
    expect(ev3?.exact_head_approval.present).toBe(true);
    expect(ev3?.exact_head_approval.valid).toBe(false);
    expect(ev3?.exact_head_approval.requires_refresh).toBe(true);
    expect(ev3?.decision.approval_transferred).toBe(false);
    expect(ev3?.decision.ship_allowed).toBe(false);

    // Refreshing exact-head approval at the new HEAD restores ship_allowed
    const appr3 = recordExactHeadApproval(fx.dir, fx.env, { taskId: 'TASK-101', scope: 'ship-main', by: 'maintainer-alice' });
    expect(appr3.ok).toBe(true);
    const ev3Refreshed = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' });
    expect(ev3Refreshed?.exact_head_approval.valid).toBe(true);
    expect(ev3Refreshed?.decision.ship_allowed).toBe(true);
  }, 30_000);

  test('Case 1b: git branch -m rename after predecessor branch ref is deleted resolves predecessor commit from review artifacts', () => {
    const fx = makeFixture('feat/old-name');
    seedThreeCleanRounds(fx);
    fx.git('branch', '-m', 'feat/old-name', 'feat/new-name');

    const tr = recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'TASK-102', fromBranch: 'feat/old-name', toBranch: 'feat/new-name', base: 'main' });
    expect(tr.ok).toBe(true);

    const ev = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' });
    expect(ev?.status).toBe('verified_unchanged');
    expect(ev?.decision.review_action).toBe('reuse_verified_review');
    expect(ev?.carried_history?.rounds).toBe(3);
  }, 30_000);

  test('Case 2a: changed work, base move, or dirty tree on renamed branch fails closed to full review with zero approval transfer', () => {
    const fx = makeFixture('feat/session-v1');
    seedThreeCleanRounds(fx);
    expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'TASK-201', base: 'main', reviewCostUsd: 12, implCostUsd: 3, elapsedWallSeconds: 400 }).ok).toBe(true);
    expect(recordTaskTestReceipt(fx.dir, fx.env, { taskId: 'TASK-201', base: 'main', command: 'bun test', status: 'pass' }).ok).toBe(true);
    expect(recordExactHeadApproval(fx.dir, fx.env, { taskId: 'TASK-201', scope: 'ship', by: 'maintainer-bob' }).ok).toBe(true);

    fx.git('checkout', '-qb', 'feat/session-v2');
    expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'TASK-201', fromBranch: 'feat/session-v1', toBranch: 'feat/session-v2', base: 'main' }).ok).toBe(true);

    // Dirty tree invalidates unchanged reuse and approval
    fs.writeFileSync(path.join(fx.dir, 'src/auth.ts'), '// dirty edit\n');
    const evDirty = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' });
    expect(evDirty?.status).toBe('verified_changed');
    expect(evDirty?.decision.review_action).toBe('full_review_required');
    expect(evDirty?.exact_head_approval.valid).toBe(false);
    expect(evDirty?.decision.approval_transferred).toBe(false);
    expect(evDirty?.decision.ship_allowed).toBe(false);
    fx.git('checkout', '--', 'src/auth.ts');

    // Committed code change fails closed to standard full review (no verify_delta)
    fx.commitFile('src/helper.ts', 'export const fmt = (s: string) => s.trim();\n', 'feat: add helper');
    const evChanged = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' });
    expect(evChanged?.status).toBe('verified_changed');
    expect(evChanged?.exact_content_matches).toBe(false);
    expect(evChanged?.changed_files).toContain('src/helper.ts');
    expect(evChanged?.decision.review_action).toBe('full_review_required');
    expect(evChanged?.decision.gratuitous_full_review_avoided).toBe(false);
    expect(evChanged?.decision.approval_transferred).toBe(false);
    expect(evChanged?.decision.ship_allowed).toBe(false);
    expect(evChanged?.exact_head_approval.valid).toBe(false);
    expect(evChanged?.mandatory_fresh_checks.required).toBe(true);
    expect(evChanged?.mandatory_fresh_checks.required_checks).toEqual(expect.arrayContaining(['full_review', 'tests', 'refresh_exact_head_approval']));
    expect(evChanged?.carried_history?.rounds).toBe(3);

    const planRes = fx.run('gstack-review-plan', ['--base', 'main', '--json']);
    expect(planRes.status, String(planRes.stderr)).toBe(0);
    const plan = JSON.parse(String(planRes.stdout));
    expect(plan.next.step).toBe('full');
    expect(plan.task_continuity?.status).toBe('verified_changed');

    // Base-branch advancement also fails closed to full review even if tree is otherwise unchanged
    fx.git('checkout', '-qb', 'feat/session-v3', 'feat/session-v1');
    expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'TASK-201', fromBranch: 'feat/session-v1', toBranch: 'feat/session-v3', base: 'main' }).ok).toBe(true);
    fx.git('checkout', 'main');
    fx.commitFile('docs/note.md', '# base update\n', 'docs: advance main');
    fx.git('push', '-q', 'origin', 'main');
    fx.git('checkout', 'feat/session-v3');
    fx.git('merge', '-q', '--no-edit', 'main');
    const evBaseMoved = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' });
    expect(evBaseMoved?.status).toBe('verified_changed');
    expect(evBaseMoved?.decision.review_action).toBe('full_review_required');
    expect(evBaseMoved?.decision.approval_transferred).toBe(false);
    expect(evBaseMoved?.decision.ship_allowed).toBe(false);
  }, 30_000);

  test('Case 2b: changed work retains predecessor open CRITICAL blockers, ship_hold, stop_owner_hold, permanent stop lock, and convergence ceilings', () => {
    const fx = makeFixture('feat/blocker-v1');
    fx.commitFile('src/auth.ts', 'export const check = (k: string) => k === "secret";\n', 'feat: insecure check');
    fx.logReview({
      pass: 1,
      status: 'issues_found',
      converged: false,
      issues_found: 1,
      critical: 1,
      findings: [
        { id: 'crit-1', file: 'src/auth.ts', line: 1, fingerprint: 'src/auth.ts:1:timing-attack', severity: 'CRITICAL', summary: 'timing-attack', blocking: true, action: 'open' },
      ],
    });
    expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'TASK-202', base: 'main', reviewCostUsd: 80, implCostUsd: 20, elapsedWallSeconds: 1800 }).ok).toBe(true);

    // Rename + edit unrelated file: predecessor CRITICAL blocker MUST remain binding
    fx.git('checkout', '-qb', 'feat/blocker-v2');
    expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'TASK-202', fromBranch: 'feat/blocker-v1', toBranch: 'feat/blocker-v2', base: 'main' }).ok).toBe(true);
    fx.commitFile('src/readme-note.ts', 'export const ok = true;\n', 'chore: unrelated edit');

    const ev = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' });
    expect(ev?.status).toBe('verified_changed');
    expect(ev?.carried_history?.unresolved_blockers).toContain('src/auth.ts:1:timing-attack');
    expect(ev?.active_holds.blocking_ship).toBe(true);
    expect(ev?.decision.review_action).toBe('full_review_required');
    expect(ev?.decision.ship_allowed).toBe(false);

    const summary = readBranchRoundSummary(fx.dir, fx.env, { base: 'main' });
    expect(summary?.unresolved_blockers).toContain('src/auth.ts:1:timing-attack');
    expect(summary?.evidence.valid).toBe(false);
    expect(unresolvedCapStopAt(fx.dir, fx.env, { branch: 'feat/blocker-v2', head: fx.head(), base: 'main' }).blocked).toBe(true);

    // Active ship_hold blocks ship; active stop_owner_hold blocks dispatch & plan
    expect(recordTaskHold(fx.dir, fx.env, { taskId: 'TASK-202', kind: 'ship_hold', reason: 'awaiting security review', by: 'maintainer-alice' }).ok).toBe(true);
    expect(evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })?.active_holds.blocking_ship).toBe(true);

    expect(recordTaskHold(fx.dir, fx.env, { taskId: 'TASK-202', kind: 'stop_owner_hold', reason: 'owner paused lane', by: 'maintainer-alice' }).ok).toBe(true);
    const evHold = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' });
    expect(evHold?.active_holds.blocking_dispatch).toBe(true);
    expect(evHold?.decision.review_action).toBe('blocked_by_hold');

    const heldPlan = fx.run('gstack-review-plan', ['--base', 'main', '--json']);
    expect(heldPlan.status, String(heldPlan.stderr)).toBe(0);
    expect(JSON.parse(String(heldPlan.stdout)).next.step).toBe('stop');

    const gateHeld = evaluateDispatchGate(fx.dir, fx.env, { kind: 'pass', nextStep: 'full', base: 'main' });
    expect(gateHeld?.allowed).toBe(false);
    expect(gateHeld?.transientRefusal).toBe(true);
    expect(gateHeld?.reason).toContain('TASK_CONTINUITY_HOLD');

    // Clearing holds unblocks dispatch, and a fresh clean full review at new HEAD clears carried blocker
    expect(recordTaskHold(fx.dir, fx.env, { taskId: 'TASK-202', kind: 'stop_owner_hold', reason: 'resumed', by: 'maintainer-alice', clear: true }).ok).toBe(true);
    expect(recordTaskHold(fx.dir, fx.env, { taskId: 'TASK-202', kind: 'ship_hold', reason: 'approved', by: 'maintainer-alice', clear: true }).ok).toBe(true);
    fx.commitFile('src/auth.ts', 'export const check = (a: string, b: string) => a.length === b.length;\n', 'fix: remove hardcoded secret');
    fx.logReview({ pass: 2, status: 'clean', converged: true, issues_found: 0, critical: 0, findings: [] });
    const summaryClean = readBranchRoundSummary(fx.dir, fx.env, { base: 'main' });
    expect(summaryClean?.unresolved_blockers).toEqual([]);
    expect(summaryClean?.evidence.valid).toBe(true);

    // Permanent stop lock on predecessor stays permanently locked across rename
    const fxStop = makeFixture('feat/stopped-v1');
    fxStop.commitFile('src/a.ts', 'export const a = 1;\n', 'feat: a');
    fxStop.logReview({ pass: 1, status: 'issues_found', converged: false, issues_found: 1, critical: 1, findings: [{ id: 's1', file: 'src/a.ts', line: 1, fingerprint: 'src/a.ts:1:stop-bug', severity: 'CRITICAL', summary: 'stop-bug', blocking: true, action: 'open' }] });
    expect(recordBranchStop(fxStop.dir, fxStop.env, { branch: 'feat/stopped-v1', run: 'run-stop-1', head: fxStop.head(), tree: fxStop.tree(), passes: 1, reason: 'explicit_human_stop', unresolvedBlockers: ['src/a.ts:1:stop-bug'], explicitHumanStop: true }).ok).toBe(true);
    expect(recordTaskSnapshot(fxStop.dir, fxStop.env, { taskId: 'TASK-203', base: 'main' }).ok).toBe(true);
    fxStop.git('checkout', '-qb', 'feat/stopped-v2');
    expect(recordTaskBranchTransition(fxStop.dir, fxStop.env, { taskId: 'TASK-203', fromBranch: 'feat/stopped-v1', toBranch: 'feat/stopped-v2', base: 'main' }).ok).toBe(true);

    const evStopped = evaluateTaskContinuity(fxStop.dir, fxStop.env, { base: 'main' });
    expect(evStopped?.carried_history?.permanent_stop_locked).toBe(true);
    expect(evStopped?.active_holds.blocking_dispatch).toBe(true);
    expect(evStopped?.decision.review_action).toBe('blocked_by_hold');
    expect(evStopped?.reason).toContain('stop_retroactive_unlock_forbidden');

    // Monotonic cost accumulation in convergence derivation (no subtraction math)
    const fxCost = makeFixture('feat/cost-v1');
    seedThreeCleanRounds(fxCost);
    expect(recordTaskSnapshot(fxCost.dir, fxCost.env, { taskId: 'TASK-204', base: 'main', reviewCostUsd: 90, implCostUsd: 25, elapsedWallSeconds: 1200 }).ok).toBe(true);
    fxCost.git('checkout', '-qb', 'feat/cost-v2');
    expect(recordTaskBranchTransition(fxCost.dir, fxCost.env, { taskId: 'TASK-204', fromBranch: 'feat/cost-v1', toBranch: 'feat/cost-v2', base: 'main' }).ok).toBe(true);
    const sumCost = readBranchRoundSummary(fxCost.dir, fxCost.env, { base: 'main' })!;
    const locCost = branchRoundsPath(fxCost.dir, fxCost.env);
    const derived = deriveAuthoritativeConvergenceInput(fxCost.dir, fxCost.env, {
      summary: sumCost,
      ledger: { branch: sumCost.branch, slug: sumCost.slug, rounds: sumCost.records, stops: sumCost.stops },
      base: 'main',
      persistedState: { lineage: { current_pr_review_cost_usd: 10, current_pr_implementation_cost_usd: 5, current_pr_elapsed_wall_seconds: 100 }, rounds: [{ round_review_cost_usd: 15, round_implementation_cost_usd: 5 }] },
      priorStopLocked: false,
    });
    expect(derived.ok).toBe(true);
    expect(derived.input?.lineage.current_pr_review_cost_usd).toBeGreaterThanOrEqual(105);
    expect(derived.input?.lineage.current_pr_implementation_cost_usd).toBeGreaterThanOrEqual(30);
    expect(derived.input?.lineage.current_pr_elapsed_wall_seconds).toBeGreaterThanOrEqual(1200);
    expect(locCost.branch).toBe('feat/cost-v2');
  }, 30_000);

  test('Case 3: unrelated branches, ambiguous/tampered lineage, lab isolation, and corrupt/oversize unrelated task files stay isolated with zero DOS', () => {
    const fx = makeFixture('feat/auth-hardening');
    seedThreeCleanRounds(fx);
    expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'TASK-301', base: 'main' }).ok).toBe(true);
    expect(recordExactHeadApproval(fx.dir, fx.env, { taskId: 'TASK-301', scope: 'ship', by: 'maintainer-alice' }).ok).toBe(true);

    // Plant corrupt JSON, >2 MB oversize file, and dangling symlink in review-continuity/tasks/
    const slug = branchRoundsPath(fx.dir, fx.env).slug;
    const paths = continuityPaths(fx.env, slug);
    fs.mkdirSync(paths.tasksDir, { recursive: true });
    fs.writeFileSync(path.join(paths.tasksDir, 'corrupt-task.json'), '{not valid json!!!');
    fs.writeFileSync(path.join(paths.tasksDir, 'oversize-task.json'), 'x'.repeat(2 * 1024 * 1024 + 64));
    fs.symlinkSync(path.join(paths.tasksDir, 'nonexistent-target.json'), path.join(paths.tasksDir, 'dangling-task.json'));

    // Unrelated branch with IDENTICAL git tree MUST stay 100% isolated (O(1) lookup, ZERO DOS from corrupt/oversize tasks!)
    fx.git('checkout', '-qb', 'feat/unrelated-payments');
    const evUnrel = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' });
    expect(evUnrel?.status).toBe('none');
    expect(evUnrel?.carried_history).toBeNull();
    expect(evUnrel?.active_holds.blocking_dispatch).toBe(false);
    expect(evUnrel?.active_holds.blocking_ship).toBe(false);
    expect(evUnrel?.decision.review_action).toBe('full_review_required');
    expect(evUnrel?.decision.approval_transferred).toBe(false);

    const unrelSummary = readBranchRoundSummary(fx.dir, fx.env, { base: 'main' });
    expect(unrelSummary?.rounds).toBe(0);
    expect(unrelSummary?.external_prior_stop_locked).toBeUndefined();
    const unrelPlan = fx.run('gstack-review-plan', ['--base', 'main', '--json']);
    expect(unrelPlan.status, String(unrelPlan.stderr)).toBe(0);
    expect(JSON.parse(String(unrelPlan.stdout)).next.step).toBe('full');

    // Claiming --task on an unbound branch fails closed without transferring continuity/approval
    const evClaimed = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main', claimedTaskId: 'TASK-301' });
    expect(evClaimed?.status).toBe('ambiguous_fail_closed');
    expect(evClaimed?.decision.review_action).toBe('full_review_required');
    expect(evClaimed?.decision.approval_transferred).toBe(false);

    // Tampered predecessor review log after snapshot fails closed with blocking_ship=true
    fx.git('checkout', '-qb', 'feat/tampered-v2', 'feat/auth-hardening');
    expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'TASK-301', fromBranch: 'feat/auth-hardening', toBranch: 'feat/tampered-v2', base: 'main' }).ok).toBe(true);
    const predLog = branchRoundsPath(fx.dir, fx.env, 'feat/auth-hardening').reviewLog;
    fs.appendFileSync(predLog, '{"tampered":true}\n');
    const evTamperLog = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' });
    expect(evTamperLog?.status).toBe('ambiguous_fail_closed');
    expect(evTamperLog?.reason).toContain('predecessor_artifact_modified_after_snapshot');
    expect(evTamperLog?.active_holds.blocking_ship).toBe(true);
    expect(evTamperLog?.decision.ship_allowed).toBe(false);

    // Tampered binding digest fails closed
    const bf = paths.branchFile('feat/tampered-v2');
    const rawB = JSON.parse(fs.readFileSync(bf, 'utf8'));
    rawB.binding_sha256 = '0'.repeat(64);
    fs.writeFileSync(bf, JSON.stringify(rawB, null, 2));
    const evTamperBind = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' });
    expect(evTamperBind?.status).toBe('ambiguous_fail_closed');
    expect(evTamperBind?.reason).toContain('branch_binding_digest_mismatch');
    expect(evTamperBind?.active_holds.blocking_ship).toBe(true);

    // Lab-channel continuity records never leak into stable channel
    const fxLab = makeFixture('feat/lab-iso-v1');
    const labEnv = { ...fxLab.env, GSTACK_LAB_ACTIVE: 'sandbox-test' };
    fxLab.commitFile('src/x.ts', 'export const x = 1;\n', 'feat: x');
    fxLab.logReview({ pass: 1, status: 'clean', converged: true, findings: [] });
    expect(recordTaskSnapshot(fxLab.dir, labEnv, { taskId: 'TASK-LAB', base: 'main' }).ok).toBe(true);
    fxLab.git('checkout', '-qb', 'feat/lab-iso-v2');
    expect(recordTaskBranchTransition(fxLab.dir, labEnv, { taskId: 'TASK-LAB', fromBranch: 'feat/lab-iso-v1', toBranch: 'feat/lab-iso-v2', base: 'main' }).ok).toBe(true);
    expect(evaluateTaskContinuity(fxLab.dir, labEnv, { base: 'main' })?.status).toBe('verified_unchanged');
    expect(evaluateTaskContinuity(fxLab.dir, fxLab.env, { base: 'main' })?.status).toBe('none');
  }, 30_000);

  test('Case 4: installed CLI entrypoints execute cleanly from an isolated install prefix', () => {
    const prefix = mkTmp('cbc-install-prefix-');
    const prefixBin = path.join(prefix, 'bin');
    fs.mkdirSync(prefixBin, { recursive: true });
    fs.symlinkSync(path.join(ROOT, 'lib'), path.join(prefix, 'lib'));
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(prefix, 'node_modules'));
    for (const name of ['gstack-review-continuity', 'gstack-review-plan', 'gstack-review-log', 'gstack-wtree']) {
      fs.copyFileSync(BIN(name), path.join(prefixBin, name));
      fs.chmodSync(path.join(prefixBin, name), 0o755);
    }

    const fx = makeFixture('feat/cli-e2e-v1');
    seedThreeCleanRounds(fx);
    const cliEnv = { PATH: prefixBin + path.delimiter + (process.env.PATH ?? '') };

    const snap = fx.runViaPath('gstack-review-continuity', ['snapshot', '--task', 'CLI-TASK-1', '--base', 'main', '--json'], cliEnv);
    expect(snap.status, String(snap.stderr)).toBe(0);
    expect(JSON.parse(String(snap.stdout)).ok).toBe(true);

    const rec = fx.runViaPath('gstack-review-continuity', ['receipt', '--task', 'CLI-TASK-1', '--base', 'main', '--command', 'bun test', '--status', 'pass'], cliEnv);
    expect(rec.status, String(rec.stderr)).toBe(0);
    expect(String(rec.stdout)).toContain('TASK_RECEIPT:');

    const appr = fx.runViaPath('gstack-review-continuity', ['approve-head', '--task', 'CLI-TASK-1', '--scope', 'ship', '--by', 'maintainer-carol'], cliEnv);
    expect(appr.status, String(appr.stderr)).toBe(0);
    expect(String(appr.stdout)).toContain('TASK_EXACT_HEAD_APPROVAL:');

    fx.git('checkout', '-qb', 'feat/cli-e2e-v2');
    const tr = fx.runViaPath('gstack-review-continuity', ['transition', '--task', 'CLI-TASK-1', '--from', 'feat/cli-e2e-v1', '--to', 'feat/cli-e2e-v2', '--base', 'main'], cliEnv);
    expect(tr.status, String(tr.stderr)).toBe(0);
    expect(String(tr.stdout)).toContain('TASK_TRANSITION:');

    const ver = fx.runViaPath('gstack-review-continuity', ['verify', '--base', 'main', '--json'], cliEnv);
    expect(ver.status, String(ver.stderr)).toBe(0);
    const verJson = JSON.parse(String(ver.stdout));
    expect(verJson.status).toBe('verified_unchanged');
    expect(verJson.decision.ship_allowed).toBe(true);

    const hold = fx.runViaPath('gstack-review-continuity', ['hold', '--task', 'CLI-TASK-1', '--kind', 'ship_hold', '--reason', 'freeze window', '--by', 'maintainer-carol'], cliEnv);
    expect(hold.status, String(hold.stderr)).toBe(0);
    const verHeld = JSON.parse(String(fx.runViaPath('gstack-review-continuity', ['verify', '--base', 'main', '--json'], cliEnv).stdout));
    expect(verHeld.decision.ship_allowed).toBe(false);

    const bad = fx.runViaPath('gstack-review-continuity', ['unknown-cmd'], cliEnv);
    expect(bad.status).toBe(EXIT.usage);
  }, 30_000);

  test('Case 5: security guards — voice spoofing strip, logged_branch_id slash/dash isolation, missing voices step, and invalid inputs rejected', () => {
    // 5a: Invalid task IDs at public API & CLI boundaries, self-actors, secrets, dirty receipts/approvals, cycles, cost lowering
    const fx = makeFixture('feat/guard-v1');
    for (const badId of ['../escape', 'a/b', '..']) {
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: badId, base: 'main' }).ok).toBe(false);
      expect(fx.run('gstack-review-continuity', ['snapshot', '--task', badId, '--base', 'main']).status).toBe(EXIT.refused);
    }
    seedThreeCleanRounds(fx, false); // native voice only, NO outside voice
    expect(recordTaskHold(fx.dir, fx.env, { taskId: 'TASK-501', kind: 'ship_hold', reason: 'test', by: 'agent' }).ok).toBe(false);
    expect(recordTaskHold(fx.dir, fx.env, { taskId: 'TASK-501', kind: 'ship_hold', reason: 'test', by: 'claude' }).ok).toBe(false);
    expect(recordExactHeadApproval(fx.dir, fx.env, { taskId: 'TASK-501', scope: 'ship', by: 'bot' }).ok).toBe(false);
    const syntheticKey = ['sk', 'ant', 'api03', 'A'.repeat(95)].join('-');
    expect(recordTaskHold(fx.dir, fx.env, { taskId: 'TASK-501', kind: 'ship_hold', reason: syntheticKey, by: 'maintainer-alice' }).ok).toBe(false);

    // Spoofed outside_* fields on skill=review MUST be stripped by bindReview and NEVER grant outside_voice_covered
    fx.logReview({
      pass: 4, status: 'clean', converged: true, issues_found: 0, critical: 0, findings: [],
      outside_voice: true, outside_status: 'completed', outside_provider: 'codex',
    }, 'review');
    // Unavailable codex-review MUST NOT grant outside_voice_covered
    fx.logReview({ status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'unavailable' }, 'codex-review');

    expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'TASK-501', base: 'main', reviewCostUsd: 20 }).ok).toBe(true);
    // Cost lowering MUST be rejected
    expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'TASK-501', base: 'main', reviewCostUsd: 5 }).ok).toBe(false);

    // Dirty test receipt & dirty approval MUST be rejected
    fs.writeFileSync(path.join(fx.dir, 'src/auth.ts'), '// dirty\n');
    expect(recordTaskTestReceipt(fx.dir, fx.env, { taskId: 'TASK-501', base: 'main', command: 'bun test', status: 'pass' }).ok).toBe(false);
    expect(recordExactHeadApproval(fx.dir, fx.env, { taskId: 'TASK-501', scope: 'ship', by: 'maintainer-alice' }).ok).toBe(false);
    fx.git('checkout', '--', 'src/auth.ts');

    fx.git('checkout', '-qb', 'feat/guard-v2');
    expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'TASK-501', fromBranch: 'feat/guard-v1', toBranch: 'feat/guard-v2', base: 'main' }).ok).toBe(true);
    // Cyclic transition back to feat/guard-v1 MUST be rejected
    expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'TASK-501', fromBranch: 'feat/guard-v2', toBranch: 'feat/guard-v1', base: 'main' }).ok).toBe(false);

    const evVoices = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' });
    expect(evVoices?.status).toBe('verified_unchanged');
    expect(evVoices?.carried_history?.native_voice_covered).toBe(true);
    expect(evVoices?.carried_history?.outside_voice_covered).toBe(false);

    // Review log row for skill=review must have outside_* stripped
    const rawLog = fs.readFileSync(branchRoundsPath(fx.dir, fx.env, 'feat/guard-v1').reviewLog, 'utf8');
    const pass4Row = rawLog.trim().split('\n').map(l => JSON.parse(l)).find(r => r.skill === 'review' && r.pass === 4);
    expect(pass4Row).toBeDefined();
    expect(pass4Row.outside_voice).toBeUndefined();
    expect(pass4Row.outside_status).toBeUndefined();
    expect(pass4Row.outside_provider).toBeUndefined();

    // Missing outside voice causes gstack-review-plan to schedule voices only (not gratuitous full)
    const voicePlan = JSON.parse(String(fx.run('gstack-review-plan', ['--base', 'main', '--json']).stdout));
    expect(voicePlan.next.step).toBe('voices');

    // 5b: Slash/dash branch filename collision isolation (feat/alpha vs feat-alpha sharing feat-alpha-reviews.jsonl)
    const fxCol = makeFixture('feat/alpha');
    const colRev = fxCol.commitFile('src/col.ts', 'export const col = 1;\n', 'feat: col');
    fxCol.logReview({ pass: 1, status: 'clean', converged: true, findings: [] });
    fxCol.logReview({ status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed' }, 'codex-review');
    // Also test a non-token row stamped with logged_branch_id for feat/alpha (without review_binding.branch_id)
    const sharedLog = branchRoundsPath(fxCol.dir, fxCol.env, 'feat/alpha').reviewLog;
    expect(branchRoundsPath(fxCol.dir, fxCol.env, 'feat-alpha').reviewLog).toBe(sharedLog);
    const nonTokenFin = fxCol.run('gstack-review-log', [JSON.stringify({
      skill: 'codex-review', via: 'ship', timestamp: new Date().toISOString(),
      completed: true, converged: true, status: 'clean', commit: colRev.head.slice(0, 7),
      findings: [], outside_voice: true, outside_status: 'completed',
    })]);
    expect(nonTokenFin.status, String(nonTokenFin.stderr)).toBe(0);

    fxCol.git('checkout', '-qb', 'feat-alpha');
    const colSummary = readBranchRoundSummary(fxCol.dir, fxCol.env, { base: 'main' });
    expect(colSummary?.rounds).toBe(0);
    expect(colSummary?.evidence.valid).toBe(false);
  }, 30_000);

  test('Case 6: p7 regressions — origin holds/cross-task split, multi-hop refusal, production voices, voice-only rejection, tamper dispatch lock, state-matrix clear cells, predCost sum, and lab ledger isolation', () => {
    // 6a: Origin-branch ownership enforces holds, blocks cross-task split, refuses multi-hop B->C, and validates ship_hold/stop_owner_hold clear round-trips
    const fx = makeFixture('feat/p7-orig');
    seedThreeCleanRounds(fx);
    expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'TASK-P7', base: 'main', reviewCostUsd: 40 }).ok).toBe(true);
    expect(recordTaskTestReceipt(fx.dir, fx.env, { taskId: 'TASK-P7', base: 'main', command: 'bun test', status: 'pass' }).ok).toBe(true);
    expect(recordExactHeadApproval(fx.dir, fx.env, { taskId: 'TASK-P7', scope: 'ship', by: 'maintainer-alice' }).ok).toBe(true);

    // ship_hold on origin branch blocks unresolvedCapStopAt directly on origin
    expect(recordTaskHold(fx.dir, fx.env, { taskId: 'TASK-P7', kind: 'ship_hold', reason: 'freeze', by: 'maintainer-alice' }).ok).toBe(true);
    expect(unresolvedCapStopAt(fx.dir, fx.env, { branch: 'feat/p7-orig', head: fx.head(), base: 'main' }).blocked).toBe(true);

    // Cross-task split from snapshotted origin under a different task ID MUST be refused
    fx.git('checkout', '-qb', 'feat/p7-hijack');
    expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'TASK-OTHER', fromBranch: 'feat/p7-orig', toBranch: 'feat/p7-hijack', base: 'main' }).ok).toBe(false);

    // Valid transition from origin -> B inherits holds; test ship_hold × clear & stop_owner_hold × clear state-matrix cells
    fx.git('checkout', '-qb', 'feat/p7-b', 'feat/p7-orig');
    expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'TASK-P7', fromBranch: 'feat/p7-orig', toBranch: 'feat/p7-b', base: 'main' }).ok).toBe(true);

    // Multi-hop transition B -> C MUST be refused explicitly
    fx.git('checkout', '-qb', 'feat/p7-c');
    expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'TASK-P7', fromBranch: 'feat/p7-b', toBranch: 'feat/p7-c', base: 'main' }).ok).toBe(false);
    fx.git('checkout', 'feat/p7-b');

    // Set stop_owner_hold beside ship_hold -> both active; clear ONLY stop_owner_hold -> dispatch unblocked while ship_hold remains active
    expect(recordTaskHold(fx.dir, fx.env, { taskId: 'TASK-P7', kind: 'stop_owner_hold', reason: 'pause', by: 'maintainer-alice' }).ok).toBe(true);
    let ev = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
    expect(ev.active_holds.ship_hold).not.toBeNull();
    expect(ev.active_holds.stop_owner_hold).not.toBeNull();
    expect(ev.active_holds.blocking_dispatch).toBe(true);
    expect(ev.active_holds.blocking_ship).toBe(true);
    expect(evaluateDispatchGate(fx.dir, fx.env, { kind: 'pass', nextStep: 'full', base: 'main' })?.allowed).toBe(false);

    expect(recordTaskHold(fx.dir, fx.env, { taskId: 'TASK-P7', kind: 'stop_owner_hold', reason: 'resume', by: 'maintainer-alice', clear: true }).ok).toBe(true);
    ev = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
    expect(ev.active_holds.stop_owner_hold).toBeNull();
    expect(ev.active_holds.ship_hold).not.toBeNull();
    expect(ev.active_holds.blocking_dispatch).toBe(false);
    expect(ev.active_holds.blocking_ship).toBe(true);
    expect(ev.decision.ship_allowed).toBe(false);
    expect(unresolvedCapStopAt(fx.dir, fx.env, { branch: 'feat/p7-b', head: fx.head(), base: 'main' }).blocked).toBe(true);

    // Clear ship_hold -> both holds cleared, ship_allowed=true, unresolvedCapStopAt unblocked
    expect(recordTaskHold(fx.dir, fx.env, { taskId: 'TASK-P7', kind: 'ship_hold', reason: 'unfreeze', by: 'maintainer-alice', clear: true }).ok).toBe(true);
    ev = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
    expect(ev.active_holds.ship_hold).toBeNull();
    expect(ev.active_holds.blocking_ship).toBe(false);
    expect(ev.decision.ship_allowed).toBe(true);
    expect(unresolvedCapStopAt(fx.dir, fx.env, { branch: 'feat/p7-b', head: fx.head(), base: 'main' }).blocked).toBe(false);

    // Lab-only ledger created on origin after stable snapshot MUST NOT trip false tamper on stable branch B
    const origLedFile = branchRoundsPath(fx.dir, fx.env, 'feat/p7-orig').file;
    fs.mkdirSync(path.dirname(origLedFile), { recursive: true });
    fs.writeFileSync(origLedFile, JSON.stringify({
      v: 1, branch: 'feat/p7-orig', slug: branchRoundsPath(fx.dir, fx.env).slug, updated_at: new Date().toISOString(),
      rounds: [{ id: 'lab-r1', round_kind: 'full', source: 'dispatch', head: fx.head(), tree: fx.tree(), wtree: fx.tree(), started_at: new Date().toISOString(), status: 'clean', blocking_open: [], evidence_paths: [], tool_channel: 'lab', lab_name: 'sandbox' }],
      stops: [],
    }));
    expect(evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })?.status).toBe('verified_unchanged');

    // Tampering task.holds digest MUST fail closed for BOTH dispatch and ship
    const taskPath = continuityPaths(fx.env, branchRoundsPath(fx.dir, fx.env).slug).taskFile('TASK-P7');
    const rawTask = JSON.parse(fs.readFileSync(taskPath, 'utf8'));
    rawTask.holds[0].hold_sha256 = '0'.repeat(64);
    fs.writeFileSync(taskPath, JSON.stringify(rawTask, null, 2));
    const evTamper = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
    expect(evTamper.status).toBe('ambiguous_fail_closed');
    expect(evTamper.active_holds.blocking_dispatch).toBe(true);
    expect(evTamper.active_holds.blocking_ship).toBe(true);
    expect(evaluateDispatchGate(fx.dir, fx.env, { kind: 'pass', nextStep: 'full', base: 'main' })?.allowed).toBe(false);

    // 6b: Production adversarial-review outside-voice row & native row with outside_status=unavailable
    const fxV = makeFixture('feat/prod-voice-v1');
    fxV.commitFile('src/v.ts', 'export const v = 1;\n', 'feat: v');
    fxV.logReview({ pass: 1, status: 'clean', converged: true, findings: [] });
    fxV.logReview({ status: 'clean', converged: true, findings: [], source: 'in-host', outside_status: 'unavailable' }, 'adversarial-review');
    fxV.logReview({ status: 'clean', converged: true, findings: [], source: 'host-subagent', outside_provider: 'anthropic', outside_status: 'completed' }, 'adversarial-review');
    expect(recordTaskSnapshot(fxV.dir, fxV.env, { taskId: 'TASK-PV', base: 'main' }).ok).toBe(true);
    fxV.git('checkout', '-qb', 'feat/prod-voice-v2');
    expect(recordTaskBranchTransition(fxV.dir, fxV.env, { taskId: 'TASK-PV', fromBranch: 'feat/prod-voice-v1', toBranch: 'feat/prod-voice-v2', base: 'main' }).ok).toBe(true);
    const evV = evaluateTaskContinuity(fxV.dir, fxV.env, { base: 'main' })!;
    expect(evV.carried_history?.native_voice_covered).toBe(true);
    expect(evV.carried_history?.outside_voice_covered).toBe(true);
    expect(JSON.parse(String(fxV.run('gstack-review-plan', ['--base', 'main', '--json']).stdout)).next.step).toBe('done');

    // 6c: Voice-only predecessor (including numeric pass:1) MUST NOT reuse verified review or wipe carried CRITICAL blockers
    const fxVO = makeFixture('feat/voice-only-v1');
    fxVO.commitFile('src/vo.ts', 'export const vo = 1;\n', 'feat: vo');
    fxVO.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
    fxVO.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'host-subagent', outside_provider: 'anthropic', outside_status: 'completed' }, 'adversarial-review');
    expect(recordTaskSnapshot(fxVO.dir, fxVO.env, { taskId: 'TASK-VO', base: 'main' }).ok).toBe(true);
    fxVO.git('checkout', '-qb', 'feat/voice-only-v2');
    expect(recordTaskBranchTransition(fxVO.dir, fxVO.env, { taskId: 'TASK-VO', fromBranch: 'feat/voice-only-v1', toBranch: 'feat/voice-only-v2', base: 'main' }).ok).toBe(true);
    const evVO = evaluateTaskContinuity(fxVO.dir, fxVO.env, { base: 'main' })!;
    expect(evVO.decision.review_action).toBe('full_review_required');
    expect(evVO.decision.ship_allowed).toBe(false);
    expect(JSON.parse(String(fxVO.run('gstack-review-plan', ['--base', 'main', '--json']).stdout)).next.step).toBe('full');

    // A clean pass:1 standalone voice row on successor MUST NOT clear a carried CRITICAL predecessor blocker
    const fxVB = makeFixture('feat/voice-blocker-v1');
    fxVB.commitFile('src/sql.ts', 'export const q = (s: string) => s;\n', 'feat: sql');
    fxVB.logReview({ pass: 1, status: 'issues_found', converged: true, issues_found: 1, critical: 1, findings: [{ id: 'sql-1', file: 'src/sql.ts', line: 1, fingerprint: 'src/sql.ts:1:sql-inj', severity: 'CRITICAL', summary: 'sql-inj', blocking: true, action: 'open' }] });
    expect(recordTaskSnapshot(fxVB.dir, fxVB.env, { taskId: 'TASK-VB', base: 'main' }).ok).toBe(true);
    fxVB.git('checkout', '-qb', 'feat/voice-blocker-v2');
    expect(recordTaskBranchTransition(fxVB.dir, fxVB.env, { taskId: 'TASK-VB', fromBranch: 'feat/voice-blocker-v1', toBranch: 'feat/voice-blocker-v2', base: 'main' }).ok).toBe(true);
    fxVB.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed' }, 'codex-review');
    const sumVB = readBranchRoundSummary(fxVB.dir, fxVB.env, { base: 'main' })!;
    expect(sumVB.unresolved_blockers).toContain('src/sql.ts:1:sql-inj');
    expect(sumVB.evidence.valid).toBe(false);
    expect(sumVB.task_continuity?.active_holds.blocking_ship).toBe(true);
    expect(unresolvedCapStopAt(fxVB.dir, fxVB.env, { branch: 'feat/voice-blocker-v2', head: fxVB.head(), base: 'main' }).blocked).toBe(true);

  }, 45_000);

  test('Case 7: unconsumed starts, dirty voices, stopped full passes, shared-log collisions, cost-fail transitions, and local Step 11 blockers', async () => {
    // 7a: Unconsumed review start token on predecessor MUST block continuity reuse with AMBIGUOUS_REVIEW_START until reconciled
    const fxUS = makeFixture('feat/unconsumed-v1');
    fxUS.commitFile('src/us.ts', 'export const us = 1;\n', 'feat: us');
    fxUS.logReview({ pass: 1, status: 'clean', converged: true, issues_found: 0, critical: 0, findings: [] });
    fxUS.logReview({ status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
    fxUS.logReview({ status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed' }, 'codex-review');
    const startRun = fxUS.run('gstack-review-log', ['--start', 'review']);
    expect(startRun.status, String(startRun.stderr)).toBe(0);
    const startTok = String(startRun.stdout).trim();
    expect(startTok.length).toBeGreaterThan(0);
    expect(recordTaskSnapshot(fxUS.dir, fxUS.env, { taskId: 'TASK-US', base: 'main' }).ok).toBe(true);
    fxUS.git('checkout', '-qb', 'feat/unconsumed-v2');
    expect(recordTaskBranchTransition(fxUS.dir, fxUS.env, { taskId: 'TASK-US', fromBranch: 'feat/unconsumed-v1', toBranch: 'feat/unconsumed-v2', base: 'main' }).ok).toBe(true);
    const evUS = evaluateTaskContinuity(fxUS.dir, fxUS.env, { base: 'main' })!;
    expect(evUS.decision.review_action).toBe('full_review_required');
    expect(evUS.decision.ship_allowed).toBe(false);
    expect(evUS.active_holds.blocking_ship).toBe(true);
    expect(evUS.carried_history?.unconsumed_starts?.length).toBe(1);
    const sumUS = readBranchRoundSummary(fxUS.dir, fxUS.env, { base: 'main' })!;
    expect(sumUS.unconsumed_starts).toHaveLength(1);
    const planUS = JSON.parse(String(fxUS.run('gstack-review-plan', ['--base', 'main', '--json']).stdout));
    expect(planUS.next.step).toBe('stop');
    expect(planUS.next.reason).toContain('AMBIGUOUS_REVIEW_START');
    // Reconciling the interrupted start on predecessor and refreshing snapshot/transition unblocks continuity cleanly
    fxUS.git('checkout', '-q', 'feat/unconsumed-v1');
    const finUS = fxUS.run('gstack-review-log', ['--finish', startTok, JSON.stringify({ skill: 'review', via: 'ship', pass: 2, status: 'clean', converged: true, completed: true, review_scope: 'frozen', issues_found: 0, critical: 0, findings: [], commit: fxUS.head() })]);
    expect(finUS.status, String(finUS.stderr)).toBe(0);
    expect(recordTaskSnapshot(fxUS.dir, fxUS.env, { taskId: 'TASK-US', base: 'main' }).ok).toBe(true);
    fxUS.git('checkout', '-qb', 'feat/unconsumed-v3');
    expect(recordTaskBranchTransition(fxUS.dir, fxUS.env, { taskId: 'TASK-US', fromBranch: 'feat/unconsumed-v1', toBranch: 'feat/unconsumed-v3', base: 'main' }).ok).toBe(true);
    const evUSRecovered = evaluateTaskContinuity(fxUS.dir, fxUS.env, { base: 'main' })!;
    expect(evUSRecovered.decision.review_action).toBe('reuse_verified_review');
    expect(JSON.parse(String(fxUS.run('gstack-review-plan', ['--base', 'main', '--json']).stdout)).next.step).toBe('done');

    // 6e: Dirty-tree voice runs MUST NOT count as voice coverage on a clean tree
    const fxDV = makeFixture('feat/dirty-voice-v1');
    fxDV.commitFile('src/dv.ts', 'export const dv = 1;\n', 'feat: dv');
    fxDV.logReview({ pass: 1, status: 'clean', converged: true, issues_found: 0, critical: 0, findings: [] });
    fs.writeFileSync(path.join(fxDV.dir, 'src/dv.ts'), 'export const dv = 999;\n');
    fxDV.logReview({ status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
    fxDV.logReview({ status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed' }, 'codex-review');
    fxDV.git('checkout', '--', 'src/dv.ts');
    expect(recordTaskSnapshot(fxDV.dir, fxDV.env, { taskId: 'TASK-DV', base: 'main' }).ok).toBe(true);
    fxDV.git('checkout', '-qb', 'feat/dirty-voice-v2');
    expect(recordTaskBranchTransition(fxDV.dir, fxDV.env, { taskId: 'TASK-DV', fromBranch: 'feat/dirty-voice-v1', toBranch: 'feat/dirty-voice-v2', base: 'main' }).ok).toBe(true);
    const evDV = evaluateTaskContinuity(fxDV.dir, fxDV.env, { base: 'main' })!;
    expect(evDV.carried_history?.native_voice_covered).toBe(false);
    expect(evDV.carried_history?.outside_voice_covered).toBe(false);
    expect(JSON.parse(String(fxDV.run('gstack-review-plan', ['--base', 'main', '--json']).stdout)).next.step).toBe('voices');

    // 6f: Stopped full pass (unconverged) paired with clean voice pass MUST NOT certify reuse
    const fxST = makeFixture('feat/stopped-full-v1');
    fxST.commitFile('src/st.ts', 'export const st = 1;\n', 'feat: st');
    fxST.logReview({ pass: 1, status: 'stopped', converged: false, completed: true, issues_found: 0, critical: 0, findings: [] });
    fxST.logReview({ pass: 2, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
    expect(recordTaskSnapshot(fxST.dir, fxST.env, { taskId: 'TASK-ST', base: 'main' }).ok).toBe(true);
    fxST.git('checkout', '-qb', 'feat/stopped-full-v2');
    expect(recordTaskBranchTransition(fxST.dir, fxST.env, { taskId: 'TASK-ST', fromBranch: 'feat/stopped-full-v1', toBranch: 'feat/stopped-full-v2', base: 'main' }).ok).toBe(true);
    expect(evaluateTaskContinuity(fxST.dir, fxST.env, { base: 'main' })!.decision.review_action).toBe('full_review_required');

    // 6g: Colliding review-log filename (feat/col -> feat-col) with legacy branchless clean row + unconsumed start MUST block ship
    const fxCL = makeFixture('feat/col');
    fxCL.commitFile('src/col.ts', 'export const col = 1;\n', 'feat: col');
    expect(fxCL.run('gstack-review-log', ['--start', 'review']).status).toBe(0);
    const colLog = branchRoundsPath(fxCL.dir, fxCL.env, 'feat/col').reviewLog;
    fs.appendFileSync(colLog, JSON.stringify({ skill: 'review', via: 'ship', pass: 1, status: 'clean', converged: true, completed: true, review_scope: 'frozen', issues_found: 0, critical: 0, findings: [], commit_full: fxCL.head(), commit: fxCL.head().slice(0, 7), tree: fxCL.tree(), dirty: false, timestamp: new Date().toISOString() }) + '\n');
    expect(recordTaskSnapshot(fxCL.dir, fxCL.env, { taskId: 'TASK-COL', base: 'main' }).ok).toBe(true);
    fxCL.git('checkout', '-qb', 'feat-col');
    expect(recordTaskBranchTransition(fxCL.dir, fxCL.env, { taskId: 'TASK-COL', fromBranch: 'feat/col', toBranch: 'feat-col', base: 'main' }).ok).toBe(true);
    const sumCL = readBranchRoundSummary(fxCL.dir, fxCL.env, { base: 'main' })!;
    expect(sumCL.evidence.valid).toBe(false);
    expect(sumCL.task_continuity?.active_holds.blocking_ship).toBe(true);
    expect(unresolvedCapStopAt(fxCL.dir, fxCL.env, { branch: 'feat-col', head: fxCL.head(), base: 'main' }).blocked).toBe(true);

    // 6h: Transition MUST fail closed when snapshot refresh fails with higher costs or bad base
    const fxCF = makeFixture('feat/cost-fail-v1');
    fxCF.commitFile('src/cf.ts', 'export const cf = 1;\n', 'feat: cf');
    fxCF.logReview({ pass: 1, status: 'clean', converged: true, findings: [] });
    expect(recordTaskSnapshot(fxCF.dir, fxCF.env, { taskId: 'TASK-CF', base: 'main', reviewCostUsd: 40 }).ok).toBe(true);
    fxCF.git('checkout', '-qb', 'feat/cost-fail-v2');
    expect(recordTaskBranchTransition(fxCF.dir, fxCF.env, { taskId: 'TASK-CF', fromBranch: 'feat/cost-fail-v1', toBranch: 'feat/cost-fail-v2', base: 'nonexistent-base-ref', reviewCostUsd: 160 }).ok).toBe(false);

    // 6i: Local CRITICAL Step 11 voice finding on unchanged successor MUST block ship_allowed and reuse_verified_review
    const fxLB = makeFixture('feat/local-block-v1');
    fxLB.commitFile('src/lb.ts', 'export const lb = 1;\n', 'feat: lb');
    seedThreeCleanRounds(fxLB, true);
    expect(recordTaskSnapshot(fxLB.dir, fxLB.env, { taskId: 'TASK-LB', base: 'main' }).ok).toBe(true);
    expect(recordTaskTestReceipt(fxLB.dir, fxLB.env, { taskId: 'TASK-LB', base: 'main', command: 'bun test', status: 'pass' }).ok).toBe(true);
    expect(recordExactHeadApproval(fxLB.dir, fxLB.env, { taskId: 'TASK-LB', scope: 'ship', by: 'maintainer-alice' }).ok).toBe(true);
    fxLB.git('checkout', '-qb', 'feat/local-block-v2');
    expect(recordTaskBranchTransition(fxLB.dir, fxLB.env, { taskId: 'TASK-LB', fromBranch: 'feat/local-block-v1', toBranch: 'feat/local-block-v2', base: 'main' }).ok).toBe(true);
    fxLB.logReview({ pass: 1, status: 'issues_found', converged: true, issues_found: 1, critical: 1, findings: [{ id: 'lb-1', file: 'src/lb.ts', line: 1, fingerprint: 'src/lb.ts:1:bug', severity: 'CRITICAL', summary: 'bug', blocking: true, action: 'open' }], outside_voice: true, outside_status: 'completed' }, 'codex-review');
    const evLB = evaluateTaskContinuity(fxLB.dir, fxLB.env, { base: 'main' })!;
    expect(evLB.active_holds.blocking_ship).toBe(true);
    expect(evLB.exact_head_approval.valid).toBe(false);
    expect(evLB.decision.review_action).toBe('full_review_required');
    expect(evLB.decision.ship_allowed).toBe(false);

    // 7g: Predecessor lineage (predecessor_attempts, closed_root_cause_ids, prior_stopped_attempt_exists) carries deduplicated with ZERO double-counting
    const fxPc = makeFixture('feat/predcost-v1');
    seedThreeCleanRounds(fxPc);
    const pcSlug = branchRoundsPath(fxPc.dir, fxPc.env).slug;
    const convFile = path.join(continuityPaths(fxPc.env, pcSlug).projectDir, 'review-convergence', path.basename(branchRoundsPath(fxPc.dir, fxPc.env, 'feat/predcost-v1').file));
    fs.mkdirSync(path.dirname(convFile), { recursive: true });
    fs.writeFileSync(convFile, JSON.stringify({
      lineage: {
        current_pr_review_cost_usd: 50, current_pr_implementation_cost_usd: 10, current_pr_elapsed_wall_seconds: 600,
        prior_stopped_attempt_exists: true,
        predecessor_attempts: [{ pr_ref: 'pr#102', rounds_used: 2, review_cost_usd: 40, implementation_cost_usd: 10, elapsed_wall_seconds: 1200, closed_root_cause_ids: ['rc-closed-1'], preserved_reproducers: ['repro-1'] }],
      },
    }));
    expect(recordTaskSnapshot(fxPc.dir, fxPc.env, { taskId: 'TASK-PC', base: 'main' }).ok).toBe(true);
    fxPc.git('checkout', '-qb', 'feat/predcost-v2');
    expect(recordTaskBranchTransition(fxPc.dir, fxPc.env, { taskId: 'TASK-PC', fromBranch: 'feat/predcost-v1', toBranch: 'feat/predcost-v2', base: 'main' }).ok).toBe(true);
    const evPc = evaluateTaskContinuity(fxPc.dir, fxPc.env, { base: 'main' })!;
    expect(evPc.carried_history?.costs.total_cost_usd).toBe(60);
    expect(evPc.carried_history?.costs.elapsed_wall_seconds).toBe(600);
    const sumPc = readBranchRoundSummary(fxPc.dir, fxPc.env, { base: 'main' })!;
    const derPc = deriveAuthoritativeConvergenceInput(fxPc.dir, fxPc.env, {
      summary: sumPc,
      ledger: { branch: sumPc.branch, slug: sumPc.slug, rounds: sumPc.records, stops: sumPc.stops },
      base: 'main',
      persistedState: {
        lineage: {
          current_pr_review_cost_usd: 60, current_pr_implementation_cost_usd: 0, current_pr_elapsed_wall_seconds: 300,
          predecessor_attempts: [{ pr_ref: 'pr#102', rounds_used: 2, review_cost_usd: 40, implementation_cost_usd: 10, elapsed_wall_seconds: 1200 }],
        },
      },
      priorStopLocked: false,
    });
    expect(derPc.ok).toBe(true);
    expect(derPc.input?.lineage.predecessor_attempts).toHaveLength(1);
    expect(derPc.input?.lineage.predecessor_attempts[0]?.closed_root_cause_ids).toContain('rc-closed-1');
    expect(derPc.input?.lineage.prior_stopped_attempt_exists).toBe(true);
    const totalCostPc = (derPc.input?.lineage.current_pr_review_cost_usd ?? 0) + (derPc.input?.lineage.current_pr_implementation_cost_usd ?? 0) + (derPc.input?.lineage.predecessor_attempts ?? []).reduce((a, p) => a + p.review_cost_usd + p.implementation_cost_usd, 0);
    const totalWallPc = (derPc.input?.lineage.current_pr_elapsed_wall_seconds ?? 0) + (derPc.input?.lineage.predecessor_attempts ?? []).reduce((a, p) => a + p.elapsed_wall_seconds, 0);
    expect(totalCostPc).toBe(170);
    expect(totalWallPc).toBe(2100);

    // 7h: Pass 1 clean followed by Pass 2 stopped + clean pass-2 voice MUST NOT certify reuse
    const fxP2S = makeFixture('feat/p2-stopped-v1');
    fxP2S.commitFile('src/p2s.ts', 'export const p2s = 1;\n', 'feat: p2s');
    fxP2S.logReview({ pass: 1, status: 'clean', converged: true, completed: true, findings: [] });
    fxP2S.logReview({ pass: 2, status: 'stopped', converged: false, completed: true, findings: [] });
    fxP2S.logReview({ pass: 2, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
    expect(recordTaskSnapshot(fxP2S.dir, fxP2S.env, { taskId: 'TASK-P2S', base: 'main' }).ok).toBe(true);
    fxP2S.git('checkout', '-qb', 'feat/p2-stopped-v2');
    expect(recordTaskBranchTransition(fxP2S.dir, fxP2S.env, { taskId: 'TASK-P2S', fromBranch: 'feat/p2-stopped-v1', toBranch: 'feat/p2-stopped-v2', base: 'main' }).ok).toBe(true);
    expect(evaluateTaskContinuity(fxP2S.dir, fxP2S.env, { base: 'main' })!.decision.review_action).toBe('full_review_required');

    // 7i: Clean read_only verification round on transitioned changed branch preserves evidence.valid=true
    const fxRO = makeFixture('feat/ro-trans-v1');
    fxRO.commitFile('src/ro.ts', 'export const ro = 1;\n', 'feat: ro');
    fxRO.logReview({ pass: 1, status: 'clean', converged: true, findings: [] });
    expect(recordTaskSnapshot(fxRO.dir, fxRO.env, { taskId: 'TASK-RO', base: 'main' }).ok).toBe(true);
    fxRO.git('checkout', '-qb', 'feat/ro-trans-v2');
    expect(recordTaskBranchTransition(fxRO.dir, fxRO.env, { taskId: 'TASK-RO', fromBranch: 'feat/ro-trans-v1', toBranch: 'feat/ro-trans-v2', base: 'main' }).ok).toBe(true);
    fxRO.commitFile('src/ro.ts', 'export const ro = 2;\n', 'feat: ro v2');
    fxRO.logReview({ pass: 1, status: 'clean', converged: true, read_only: true, findings: [] });
    const sumRO = readBranchRoundSummary(fxRO.dir, fxRO.env, { base: 'main' })!;
    expect(sumRO.evidence.valid).toBe(true);

    // 7j: Local codex-review status='issues_found' with empty findings:[] MUST block unchanged reuse & ship
    const fxEF = makeFixture('feat/empty-issues-v1');
    fxEF.commitFile('src/ef.ts', 'export const ef = 1;\n', 'feat: ef');
    seedThreeCleanRounds(fxEF, true);
    expect(recordTaskSnapshot(fxEF.dir, fxEF.env, { taskId: 'TASK-EF', base: 'main' }).ok).toBe(true);
    fxEF.git('checkout', '-qb', 'feat/empty-issues-v2');
    expect(recordTaskBranchTransition(fxEF.dir, fxEF.env, { taskId: 'TASK-EF', fromBranch: 'feat/empty-issues-v1', toBranch: 'feat/empty-issues-v2', base: 'main' }).ok).toBe(true);
    fxEF.logReview({ pass: 1, status: 'issues_found', converged: true, issues_found: 1, findings: [], outside_voice: true, outside_status: 'completed' }, 'codex-review');
    const sumEF = readBranchRoundSummary(fxEF.dir, fxEF.env, { base: 'main' })!;
    expect(sumEF.evidence.valid).toBe(false);
    expect(sumEF.task_continuity?.active_holds.blocking_ship).toBe(true);
    expect(JSON.parse(String(fxEF.run('gstack-review-plan', ['--base', 'main', '--json']).stdout)).next.step).not.toBe('done');
    expect(unresolvedCapStopAt(fxEF.dir, fxEF.env, { branch: 'feat/empty-issues-v2', head: fxEF.head(), base: 'main' }).blocked).toBe(true);

    // 7k: collectMergedPredecessorAttempts preserves same-state duplicate refs and anonymous cross-state spend without collapsing
    const mergedDup = collectMergedPredecessorAttempts([
      { lineage: { predecessor_attempts: [{ pr_ref: 'pr#5', rounds_used: 1, review_cost_usd: 60 }, { pr_ref: 'pr#5', rounds_used: 1, review_cost_usd: 50 }, { rounds_used: 1, review_cost_usd: 20 }] } },
      { lineage: { predecessor_attempts: [{ rounds_used: 1, review_cost_usd: 30 }] } },
    ], new Date().toISOString(), true);
    expect(mergedDup.ok).toBe(true);
    if (mergedDup.ok) {
      expect(mergedDup.preds).toHaveLength(4);
      expect(mergedDup.preds.reduce((a, p) => a + p.review_cost_usd, 0)).toBe(160);
    }

    // 7l: Predecessor claimed_cumulative_* and supersedes_ref do NOT leak into successor lineage
    const fxLn = makeFixture('feat/lin-leak-v1');
    seedThreeCleanRounds(fxLn);
    const lnSlug = branchRoundsPath(fxLn.dir, fxLn.env).slug;
    const lnConv = path.join(continuityPaths(fxLn.env, lnSlug).projectDir, 'review-convergence', path.basename(branchRoundsPath(fxLn.dir, fxLn.env, 'feat/lin-leak-v1').file));
    fs.mkdirSync(path.dirname(lnConv), { recursive: true });
    fs.writeFileSync(lnConv, JSON.stringify({
      lineage: { current_pr_review_cost_usd: 10, claimed_cumulative_cost_usd: 10, claimed_cumulative_rounds: 1, supersedes_ref: '#4000', material_redesign_declared: true },
    }));
    expect(recordTaskSnapshot(fxLn.dir, fxLn.env, { taskId: 'TASK-LN', base: 'main' }).ok).toBe(true);
    fxLn.git('checkout', '-qb', 'feat/lin-leak-v2');
    expect(recordTaskBranchTransition(fxLn.dir, fxLn.env, { taskId: 'TASK-LN', fromBranch: 'feat/lin-leak-v1', toBranch: 'feat/lin-leak-v2', base: 'main' }).ok).toBe(true);
    const sumLn = readBranchRoundSummary(fxLn.dir, fxLn.env, { base: 'main' })!;
    const derLn = deriveAuthoritativeConvergenceInput(fxLn.dir, fxLn.env, {
      summary: sumLn, ledger: { branch: sumLn.branch, slug: sumLn.slug, rounds: sumLn.records, stops: sumLn.stops }, base: 'main',
      persistedState: { lineage: { current_pr_review_cost_usd: 50, claimed_cumulative_cost_usd: 60 } }, priorStopLocked: false,
    });
    expect(derLn.ok).toBe(true);
    expect(derLn.input?.lineage.claimed_cumulative_cost_usd).toBe(60);
    expect(derLn.input?.lineage.claimed_cumulative_rounds).toBeUndefined();
    expect(derLn.input?.lineage.supersedes_ref).toBeNull();
    expect(derLn.input?.lineage.material_redesign_declared).toBe(false);

    // 7m: Mismatched --task on origin branch NEVER loads itself as carried predecessor
    const fxOr = makeFixture('feat/origin-self-v1');
    fxOr.commitFile('src/or.ts', 'export const orv = 1;\n', 'feat: or');
    fxOr.logReview({ pass: 1, status: 'clean', converged: true, findings: [] });
    expect(recordTaskSnapshot(fxOr.dir, fxOr.env, { taskId: 'TASK-OR', base: 'main', reviewCostUsd: 60 }).ok).toBe(true);
    const sumOr = readBranchRoundSummary(fxOr.dir, fxOr.env, { base: 'main', claimedTaskId: 'OTHER-TASK' })!;
    expect(sumOr.carried_costs).toBeUndefined();
    expect(sumOr.rounds).toBe(1);

  }, 120_000);

  test('Case 8: tamper-before-claim, rejected ship holds, rollback carry, outside-repo digests, symlink ancestors, and lab merges', async () => {
    // 7n: Passing wrong --task MUST NOT bypass tamper holds when task record or predecessor artifacts are corrupted/deleted
    const fxTm = makeFixture('feat/tamper-claim-v1');
    fxTm.commitFile('src/tm.ts', 'export const tm = 1;\n', 'feat: tm');
    seedThreeCleanRounds(fxTm, true);
    expect(recordTaskSnapshot(fxTm.dir, fxTm.env, { taskId: 'TASK-TM', base: 'main' }).ok).toBe(true);
    fxTm.git('checkout', '-qb', 'feat/tamper-claim-v2');
    expect(recordTaskBranchTransition(fxTm.dir, fxTm.env, { taskId: 'TASK-TM', fromBranch: 'feat/tamper-claim-v1', toBranch: 'feat/tamper-claim-v2', base: 'main' }).ok).toBe(true);
    const tmSlug = branchRoundsPath(fxTm.dir, fxTm.env).slug;
    fs.unlinkSync(continuityPaths(fxTm.env, tmSlug).taskFile('TASK-TM'));
    const evTm = evaluateTaskContinuity(fxTm.dir, fxTm.env, { base: 'main', claimedTaskId: 'WRONG-TASK' })!;
    expect(evTm.status).toBe('ambiguous_fail_closed');
    expect(evTm.active_holds.blocking_dispatch).toBe(true);
    expect(evTm.active_holds.blocking_ship).toBe(true);
    expect(evTm.decision.review_action).toBe('blocked_by_hold');

    // 7o: Non-finite or negative cost/elapsed hints MUST be rejected by recordTaskSnapshot
    expect(recordTaskSnapshot(fxTm.dir, fxTm.env, { taskId: 'TASK-TM-FIN', base: 'main', reviewCostUsd: Number.NaN }).ok).toBe(false);
    expect(recordTaskSnapshot(fxTm.dir, fxTm.env, { taskId: 'TASK-TM-FIN', base: 'main', implCostUsd: Number.POSITIVE_INFINITY }).ok).toBe(false);
    expect(recordTaskSnapshot(fxTm.dir, fxTm.env, { taskId: 'TASK-TM-FIN', base: 'main', elapsedWallSeconds: -1 }).ok).toBe(false);

    // 7p: Predecessor #5620 rejected_ship_holds carry across continuity transition (even with no local approvals file on renamed branch) and clear on later human approval
    const fxRh = makeFixture('feat/rej-hold-v1');
    fxRh.commitFile('src/rh.ts', 'export const rh = 1;\n', 'feat: rh');
    seedThreeCleanRounds(fxRh, true);
    const rhSlug = branchRoundsPath(fxRh.dir, fxRh.env).slug;
    const rhApprDir = path.join(fxRh.env.GSTACK_STATE_ROOT!, 'projects', rhSlug, 'approvals');
    fs.mkdirSync(rhApprDir, { recursive: true });
    const rhKey = branchKey('feat/rej-hold-v1');
    const rejRow = {
      schema_version: 1, id: 'a-rej-hold-1', scope: 'ship_hold', outcome: 'rejected',
      by: 'Garry Tan', words: 'Hold shipping until follow-up verification', ask: 'ship this branch?',
      recorded_at: '2026-12-18T01:00:00.000Z',
    };
    fs.writeFileSync(path.join(rhApprDir, `${rhKey}.jsonl`), JSON.stringify(rejRow) + '\n');
    expect(recordTaskSnapshot(fxRh.dir, fxRh.env, { taskId: 'TASK-RH', base: 'main' }).ok).toBe(true);
    fxRh.git('checkout', '-qb', 'feat/rej-hold-v2');
    expect(recordTaskBranchTransition(fxRh.dir, fxRh.env, { taskId: 'TASK-RH', fromBranch: 'feat/rej-hold-v1', toBranch: 'feat/rej-hold-v2', base: 'main' }).ok).toBe(true);
    const sumRhBlocked = readBranchRoundSummary(fxRh.dir, fxRh.env, { base: 'main' })!;
    expect(sumRhBlocked.rejected_ship_holds.length).toBe(1);
    expect(sumRhBlocked.rejected_ship_holds[0]!.id).toBe('a-rej-hold-1');
    expect(sumRhBlocked.task_continuity?.active_holds.blocking_ship).toBe(true);
    expect(sumRhBlocked.task_continuity?.decision.ship_allowed).toBe(false);
    const gateRhBlocked = evaluateDispatchGate(fxRh.dir, fxRh.env, { kind: 'plan', nextStep: 'done', base: 'main' })!;
    expect(gateRhBlocked.allowed).toBe(false);
    expect(gateRhBlocked.liveShipHoldRefusal).toBe(true);
    // Later human approval on feat/rej-hold-v2 clears the carried hold cleanly
    const rhKey2 = branchKey('feat/rej-hold-v2');
    const clearRow = {
      schema_version: 1, id: 'a-clr-hold-2', scope: 'ship_hold', outcome: 'approved',
      by: 'Garry Tan', words: 'Verified and cleared to ship', ask: 'clear ship hold?',
      recorded_at: '2026-12-18T02:00:00.000Z',
    };
    fs.writeFileSync(path.join(rhApprDir, `${rhKey2}.jsonl`), JSON.stringify(clearRow) + '\n');
    const sumRhCleared = readBranchRoundSummary(fxRh.dir, fxRh.env, { base: 'main' })!;
    expect(sumRhCleared.rejected_ship_holds.length).toBe(0);
    const gateRhCleared = evaluateDispatchGate(fxRh.dir, fxRh.env, { kind: 'plan', nextStep: 'done', base: 'main' })!;
    expect(gateRhCleared.allowed).toBe(true);

    // 7q: Predecessor persisted rollback_state.active=true MUST block verified_unchanged continuity, dispatch, and unresolvedCapStopAt
    const fxRb = makeFixture('feat/rb-v1');
    fxRb.commitFile('src/rb.ts', 'export const rb = 1;\n', 'feat: rb');
    seedThreeCleanRounds(fxRb, true);
    const rbSlug = branchRoundsPath(fxRb.dir, fxRb.env).slug;
    const rbConvDir = path.join(fxRb.env.GSTACK_STATE_ROOT!, 'projects', rbSlug, 'review-convergence');
    fs.mkdirSync(rbConvDir, { recursive: true });
    fs.writeFileSync(path.join(rbConvDir, `${branchKey('feat/rb-v1')}.json`), JSON.stringify({
      schema_version: '2.0.0', pilot_config: { rollback_state: { active: true, reason: 'manual_rollback', activated_at: '2026-12-18T01:00:00Z' } },
    }) + '\n');
    expect(recordTaskSnapshot(fxRb.dir, fxRb.env, { taskId: 'TASK-RB', base: 'main' }).ok).toBe(true);
    fxRb.git('checkout', '-qb', 'feat/rb-v2');
    expect(recordTaskBranchTransition(fxRb.dir, fxRb.env, { taskId: 'TASK-RB', fromBranch: 'feat/rb-v1', toBranch: 'feat/rb-v2', base: 'main' }).ok).toBe(true);
    const evRb = evaluateTaskContinuity(fxRb.dir, fxRb.env, { base: 'main' })!;
    expect(evRb.active_holds.blocking_dispatch).toBe(true);
    expect(evRb.active_holds.blocking_ship).toBe(true);
    expect(evRb.decision.review_action).toBe('blocked_by_hold');
    expect(evRb.decision.ship_allowed).toBe(false);
    const gateRb = evaluateDispatchGate(fxRb.dir, fxRb.env, { kind: 'plan', nextStep: 'done', base: 'main' })!;
    expect(gateRb.allowed).toBe(false);
    expect(gateRb.transientRefusal).toBeUndefined();
    expect(unresolvedCapStopAt(fxRb.dir, fxRb.env, { head: fxRb.head(), tree: fxRb.tree(), base: 'main' }).blocked).toBe(true);

    // 7r: Non-permanent predecessor cap-refusal stop at unreviewed H2 MUST carry into summary.stops and block unresolvedCapStopAt on branch-b
    const fxCap = makeFixture('feat/cap-v1');
    fxCap.commitFile('src/cap.ts', 'export const cap = 1;\n', 'feat: cap1');
    seedThreeCleanRounds(fxCap, true);
    fxCap.commitFile('src/cap.ts', 'export const cap = 2;\n', 'feat: cap2');
    const capLoc = branchRoundsPath(fxCap.dir, fxCap.env, 'feat/cap-v1');
    fs.mkdirSync(path.dirname(capLoc.file), { recursive: true });
    const capLed = fs.existsSync(capLoc.file) ? JSON.parse(fs.readFileSync(capLoc.file, 'utf8')) : { v: 1, branch: 'feat/cap-v1', slug: capLoc.slug, rounds: [], stops: [] };
    capLed.stops = [...(capLed.stops ?? []), {
      at: '2026-12-18T02:00:00Z', head: fxCap.head(), tree: fxCap.tree(), rounds: 3, cap: 2,
      reason: 'PR_ROUND_CAP: reached the 2-round review cap (3/2)', unresolved_blockers: [], evidence_paths: [], source: 'cap-refusal',
    }];
    fs.writeFileSync(capLoc.file, JSON.stringify(capLed, null, 2) + '\n');
    expect(recordTaskSnapshot(fxCap.dir, fxCap.env, { taskId: 'TASK-CAP', base: 'main' }).ok).toBe(true);
    fxCap.git('checkout', '-qb', 'feat/cap-v2');
    expect(recordTaskBranchTransition(fxCap.dir, fxCap.env, { taskId: 'TASK-CAP', fromBranch: 'feat/cap-v1', toBranch: 'feat/cap-v2', base: 'main' }).ok).toBe(true);
    expect(unresolvedCapStopAt(fxCap.dir, fxCap.env, { head: fxCap.head(), tree: fxCap.tree(), base: 'main' }).blocked).toBe(true);

    // 7s: Outside-repo checkOutsideRepoHoldsAndStops MUST enforce task ship_hold, origin tamper, and predecessor rollback/hard stops
    const outsideTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-outside-cont-'));
    try {
      const rbOut = checkOutsideRepoHoldsAndStops(outsideTmp, { ...fxRb.env, GSTACK_PROJECT_SLUG: rbSlug }, { branch: 'feat/rb-v2', head: fxRb.head(), tree: fxRb.tree() });
      expect(rbOut.blocked).toBe(true);
      const fxHoldOut = makeFixture('feat/hold-out-v1');
      fxHoldOut.commitFile('src/ho.ts', 'export const ho = 1;\n', 'feat: ho');
      seedThreeCleanRounds(fxHoldOut, true);
      expect(recordTaskSnapshot(fxHoldOut.dir, fxHoldOut.env, { taskId: 'TASK-HO', base: 'main' }).ok).toBe(true);
      expect(recordTaskHold(fxHoldOut.dir, fxHoldOut.env, { taskId: 'TASK-HO', kind: 'ship_hold', reason: 'Owner hold', by: 'Garry Tan' }).ok).toBe(true);
      const hoSlug = branchRoundsPath(fxHoldOut.dir, fxHoldOut.env).slug;
      const hoOut = checkOutsideRepoHoldsAndStops(outsideTmp, { ...fxHoldOut.env, GSTACK_PROJECT_SLUG: hoSlug }, { branch: 'feat/hold-out-v1', head: fxHoldOut.head(), tree: fxHoldOut.tree() });
      expect(hoOut.blocked).toBe(true);
    } finally {
      fs.rmSync(outsideTmp, { recursive: true, force: true });
    }

    // 7t: Verified unchanged rename with carried voices covered MUST NOT dispatch duplicate paid Step-11 voices at cap (fixed2)
    const fxVd = makeFixture('feat/vd-v1');
    fxVd.commitFile('src/vd.ts', 'export const vd = 1;\n', 'feat: vd');
    seedThreeCleanRounds(fxVd, true);
    expect(recordTaskSnapshot(fxVd.dir, fxVd.env, { taskId: 'TASK-VD', base: 'main' }).ok).toBe(true);
    fxVd.git('checkout', '-qb', 'feat/vd-v2');
    expect(recordTaskBranchTransition(fxVd.dir, fxVd.env, { taskId: 'TASK-VD', fromBranch: 'feat/vd-v1', toBranch: 'feat/vd-v2', base: 'main' }).ok).toBe(true);
    const vdGate = evaluateDispatchGate(fxVd.dir, { ...fxVd.env, GSTACK_REVIEW_CAP_MODE: 'fixed2' }, { kind: 'pass', voicesOnly: true, nextStep: 'voices', base: 'main' })!;
    expect(vdGate.allowed).toBe(false);

    // 7u: Outside-repo continuity MUST fail closed when predecessor approvals/ledger are deleted or modified after transition
    const fxDel = makeFixture('feat/del-v1');
    fxDel.commitFile('src/del.ts', 'export const d = 1;\n', 'feat: d');
    seedThreeCleanRounds(fxDel, true);
    const delSlug = branchRoundsPath(fxDel.dir, fxDel.env).slug;
    const delApprDir = path.join(fxDel.env.GSTACK_STATE_ROOT!, 'projects', delSlug, 'approvals');
    fs.mkdirSync(delApprDir, { recursive: true });
    const delApprFile = path.join(delApprDir, `${branchKey('feat/del-v1')}.jsonl`);
    fs.writeFileSync(delApprFile, JSON.stringify({ schema_version: 1, id: 'a-del-1', scope: 'ship_hold', outcome: 'rejected', by: 'Garry Tan', words: 'Hold', ask: 'ship?', recorded_at: '2026-12-18T01:00:00Z' }) + '\n');
    expect(recordTaskSnapshot(fxDel.dir, fxDel.env, { taskId: 'TASK-DEL', base: 'main' }).ok).toBe(true);
    fxDel.git('checkout', '-qb', 'feat/del-v2');
    expect(recordTaskBranchTransition(fxDel.dir, fxDel.env, { taskId: 'TASK-DEL', fromBranch: 'feat/del-v1', toBranch: 'feat/del-v2', base: 'main' }).ok).toBe(true);
    fs.unlinkSync(delApprFile);
    const outsideTmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-outside-del-'));
    try {
      expect(inspectBoundContinuityOutsideRepo(fxDel.env, delSlug, 'feat/del-v2').error).toContain('modified_after_snapshot');
      const delOut = checkOutsideRepoHoldsAndStops(outsideTmp2, { ...fxDel.env, GSTACK_PROJECT_SLUG: delSlug }, { branch: 'feat/del-v2', head: fxDel.head(), tree: fxDel.tree() });
      expect(delOut.blocked).toBe(true);
      expect(delOut.blocked ? delOut.reason : '').toContain('APPROVAL_RECORD_UNREADABLE');

      // 7v: Outside-repo checkOutsideRepoHoldsAndStops MUST block on lineage.prior_r171_stop_locked even when rollback_state.active=false
      const fxR171 = makeFixture('feat/r171-v1');
      fxR171.commitFile('src/r171.ts', 'export const r = 1;\n', 'feat: r');
      seedThreeCleanRounds(fxR171, true);
      const r171Slug = branchRoundsPath(fxR171.dir, fxR171.env).slug;
      const r171ConvDir = path.join(fxR171.env.GSTACK_STATE_ROOT!, 'projects', r171Slug, 'review-convergence');
      fs.mkdirSync(r171ConvDir, { recursive: true });
      fs.writeFileSync(path.join(r171ConvDir, `${branchKey('feat/r171-v1')}.json`), JSON.stringify({
        schema_version: '2.0.0', pilot_config: { rollback_state: { active: false } }, lineage: { prior_r171_stop_locked: true },
      }) + '\n');
      const r171Out = checkOutsideRepoHoldsAndStops(outsideTmp2, { ...fxR171.env, GSTACK_PROJECT_SLUG: r171Slug }, { branch: 'feat/r171-v1', head: fxR171.head(), tree: fxR171.tree() });
      expect(r171Out.blocked).toBe(true);
      expect(r171Out.blocked ? r171Out.reason : '').toContain('prior_r171_stop_locked');

      // 7w: Symlinked review-continuity dir MUST fail closed (ambiguous_fail_closed + blocking_ship) instead of none/unbound
      const fxSym = makeFixture('feat/sym-v1');
      fxSym.commitFile('src/sym.ts', 'export const s = 1;\n', 'feat: s');
      const symSlug = branchRoundsPath(fxSym.dir, fxSym.env).slug;
      const symProjDir = path.join(fxSym.env.GSTACK_STATE_ROOT!, 'projects', symSlug);
      fs.mkdirSync(symProjDir, { recursive: true });
      fs.symlinkSync(outsideTmp2, path.join(symProjDir, 'review-continuity'));
      const evSym = evaluateTaskContinuity(fxSym.dir, fxSym.env, { base: 'main' })!;
      expect(evSym.status).toBe('ambiguous_fail_closed');
      expect(evSym.active_holds.blocking_dispatch).toBe(true);
      expect(evSym.active_holds.blocking_ship).toBe(true);
      const outSym = checkOutsideRepoHoldsAndStops(outsideTmp2, { ...fxSym.env, GSTACK_PROJECT_SLUG: symSlug }, { branch: 'feat/sym-v1', head: fxSym.head(), tree: fxSym.tree() });
      expect(outSym.blocked).toBe(true);
    } finally {
      fs.rmSync(outsideTmp2, { recursive: true, force: true });
    }

    // 7x: claimSlug MUST honor caller env instead of ambient process.env.GSTACK_PROJECT_SLUG
    const fxEnv = makeFixture('feat/env-slug-v1');
    fxEnv.commitFile('src/es.ts', 'export const es = 1;\n', 'feat: es');
    seedThreeCleanRounds(fxEnv, true);
    const prevAmbientSlug = process.env.GSTACK_PROJECT_SLUG;
    try {
      process.env.GSTACK_PROJECT_SLUG = 'wrong-ambient-slug';
      expect(recordTaskSnapshot(fxEnv.dir, fxEnv.env, { taskId: 'TASK-ENV', base: 'main' }).ok).toBe(true);
      expect(recordTaskHold(fxEnv.dir, fxEnv.env, { taskId: 'TASK-ENV', kind: 'ship_hold', reason: 'Ambient test', by: 'Garry Tan' }).ok).toBe(true);
      const evEnv = evaluateTaskContinuity(fxEnv.dir, fxEnv.env, { base: 'main' })!;
      expect(evEnv.active_holds.blocking_ship).toBe(true);
    } finally {
      if (prevAmbientSlug === undefined) delete process.env.GSTACK_PROJECT_SLUG;
      else process.env.GSTACK_PROJECT_SLUG = prevAmbientSlug;
    }

    // 7y: CLI rejects empty ('') or missing trailing numeric cost flags with exit code 2
    const emptyCost = fxVd.run('gstack-review-continuity', ['snapshot', '--task', 'TASK-VD', '--review-cost', '']);
    expect(emptyCost.status).toBe(2);
    const missingCost = fxVd.run('gstack-review-continuity', ['snapshot', '--task', 'TASK-VD', '--review-cost']);
    expect(missingCost.status).toBe(2);

    // 7z1: Corrupt predecessor ledger fails closed without throwing (both rejected on fresh snapshot and handled cleanly on post-transition corruption)
    const fxCor = makeFixture('feat/cor-led-v1');
    fxCor.commitFile('src/cor.ts', 'export const cor = 1;\n', 'feat: cor');
    seedThreeCleanRounds(fxCor, true);
    const corLoc = branchRoundsPath(fxCor.dir, fxCor.env, 'feat/cor-led-v1');
    fs.mkdirSync(path.dirname(corLoc.file), { recursive: true });
    fs.writeFileSync(corLoc.file, '{corrupt json');
    expect(recordTaskSnapshot(fxCor.dir, fxCor.env, { taskId: 'TASK-COR-1', base: 'main' }).ok).toBe(false);
    fs.unlinkSync(corLoc.file);
    expect(recordTaskSnapshot(fxCor.dir, fxCor.env, { taskId: 'TASK-COR-2', base: 'main' }).ok).toBe(true);
    fxCor.git('checkout', '-qb', 'feat/cor-led-v2');
    expect(recordTaskBranchTransition(fxCor.dir, fxCor.env, { taskId: 'TASK-COR-2', fromBranch: 'feat/cor-led-v1', toBranch: 'feat/cor-led-v2', base: 'main' }).ok).toBe(true);
    fs.writeFileSync(corLoc.file, '{corrupt json');
    const evCor = evaluateTaskContinuity(fxCor.dir, fxCor.env, { base: 'main' })!;
    expect(evCor.status).toBe('ambiguous_fail_closed');
    expect(evCor.active_holds.blocking_dispatch).toBe(true);
    expect(evCor.active_holds.blocking_ship).toBe(true);

    // 7z2: Lab reader (GSTACK_LAB_ACTIVE) MUST enforce later stable holds, later stable fail receipts, and fail closed on conflicting dual .lab.json/.json bindings
    const fxLabH = makeFixture('feat/lab-hold-v1');
    fxLabH.commitFile('src/lh.ts', 'export const lh = 1;\n', 'feat: lh');
    seedThreeCleanRounds(fxLabH, true);
    expect(recordTaskSnapshot(fxLabH.dir, fxLabH.env, { taskId: 'TASK-LH', base: 'main' }).ok).toBe(true);
    fxLabH.git('checkout', '-qb', 'feat/lab-hold-v2');
    expect(recordTaskBranchTransition(fxLabH.dir, fxLabH.env, { taskId: 'TASK-LH', fromBranch: 'feat/lab-hold-v1', toBranch: 'feat/lab-hold-v2', base: 'main' }).ok).toBe(true);
    const labEnvH: NodeJS.ProcessEnv = { ...fxLabH.env, GSTACK_LAB_ACTIVE: 'sandbox-test' };
    const lhSlug = branchRoundsPath(fxLabH.dir, fxLabH.env).slug;
    expect(recordTaskTestReceipt(fxLabH.dir, labEnvH, { taskId: 'TASK-LH', base: 'main', command: 'bun test', status: 'pass' }).ok).toBe(true);
    expect(fs.existsSync(continuityPaths(labEnvH, lhSlug).taskFile('TASK-LH'))).toBe(true);
    expect(continuityPaths(labEnvH, lhSlug).taskFile('TASK-LH').endsWith('.lab.json')).toBe(true);
    // Later stable fail receipt MUST override older lab pass receipt in lab evaluation
    await new Promise(r => setTimeout(r, 15));
    expect(recordTaskTestReceipt(fxLabH.dir, fxLabH.env, { taskId: 'TASK-LH', base: 'main', command: 'bun test', status: 'fail' }).ok).toBe(true);
    const evLabFail = evaluateTaskContinuity(fxLabH.dir, labEnvH, { base: 'main' })!;
    expect(evLabFail.mandatory_fresh_checks.test_receipts_fresh).toBe(false);
    expect(evLabFail.decision.ship_allowed).toBe(false);
    // Later stable stop_owner_hold MUST block lab evaluation and outside-repo inspection
    expect(recordTaskHold(fxLabH.dir, fxLabH.env, { taskId: 'TASK-LH', kind: 'stop_owner_hold', reason: 'Stable freeze', by: 'Garry Tan' }).ok).toBe(true);
    const evLabH = evaluateTaskContinuity(fxLabH.dir, labEnvH, { base: 'main' })!;
    expect(evLabH.active_holds.blocking_dispatch).toBe(true);
    expect(evLabH.active_holds.blocking_ship).toBe(true);
    expect(evLabH.decision.review_action).toBe('blocked_by_hold');
    expect(inspectBoundContinuityOutsideRepo(labEnvH, lhSlug, 'feat/lab-hold-v2').holdReason).toContain('stop_owner_hold');
    // Conflicting dual .lab.json + .json branch bindings MUST fail closed in lab mode
    const fxDual = makeFixture('feat/dual-v1');
    fxDual.commitFile('src/dual.ts', 'export const d = 1;\n', 'feat: dual');
    seedThreeCleanRounds(fxDual, true);
    const labEnvD: NodeJS.ProcessEnv = { ...fxDual.env, GSTACK_LAB_ACTIVE: 'sandbox-test' };
    expect(recordTaskSnapshot(fxDual.dir, labEnvD, { taskId: 'TASK-LAB-ONLY', base: 'main' }).ok).toBe(true);
    expect(recordTaskSnapshot(fxDual.dir, fxDual.env, { taskId: 'TASK-STABLE-REAL', base: 'main' }).ok).toBe(true);
    const dualSlug = branchRoundsPath(fxDual.dir, fxDual.env).slug;
    const evDual = evaluateTaskContinuity(fxDual.dir, labEnvD, { base: 'main' })!;
    expect(evDual.status).toBe('ambiguous_fail_closed');
    expect(evDual.active_holds.blocking_dispatch).toBe(true);
    expect(evDual.active_holds.blocking_ship).toBe(true);
    expect(inspectBoundContinuityOutsideRepo(labEnvD, dualSlug, 'feat/dual-v1').error).toContain('lab_stable_binding_conflict');

  }, 120_000);

  test('Case 9: local persisted locks, governance digest-first, listCost carry, postReview done, same-tree amend blockers, and targeted preservation', () => {
    // 8a: Local rev.branch persisted rollback / prior_r171_stop_locked MUST block verified_unchanged continuity, evaluateDispatchGate(done), and unresolvedCapStopAt
    const fxLocRb = makeFixture('feat/loc-rb-v1');
    fxLocRb.commitFile('src/lrb.ts', 'export const l = 1;\n', 'feat: l');
    seedThreeCleanRounds(fxLocRb, true);
    expect(recordTaskSnapshot(fxLocRb.dir, fxLocRb.env, { taskId: 'TASK-LRB', base: 'main' }).ok).toBe(true);
    fxLocRb.git('checkout', '-qb', 'feat/loc-rb-v2');
    expect(recordTaskBranchTransition(fxLocRb.dir, fxLocRb.env, { taskId: 'TASK-LRB', fromBranch: 'feat/loc-rb-v1', toBranch: 'feat/loc-rb-v2', base: 'main' }).ok).toBe(true);
    const lrbSlug = branchRoundsPath(fxLocRb.dir, fxLocRb.env).slug;
    const lrbConvDir = path.join(fxLocRb.env.GSTACK_STATE_ROOT!, 'projects', lrbSlug, 'review-convergence');
    fs.mkdirSync(lrbConvDir, { recursive: true });
    fs.writeFileSync(path.join(lrbConvDir, `${branchKey('feat/loc-rb-v2')}.json`), JSON.stringify({
      schema_version: '2.0.0', pilot_config: { rollback_state: { active: false } }, lineage: { prior_r171_stop_locked: true },
    }) + '\n');
    const evLrb = evaluateTaskContinuity(fxLocRb.dir, fxLocRb.env, { base: 'main' })!;
    expect(evLrb.active_holds.blocking_dispatch).toBe(true);
    expect(evLrb.active_holds.blocking_ship).toBe(true);
    expect(evLrb.decision.review_action).toBe('blocked_by_hold');
    expect(evaluateDispatchGate(fxLocRb.dir, fxLocRb.env, { kind: 'plan', nextStep: 'done', base: 'main' })!.allowed).toBe(false);
    expect(unresolvedCapStopAt(fxLocRb.dir, fxLocRb.env, { head: fxLocRb.head(), tree: fxLocRb.tree(), base: 'main' }).blocked).toBe(true);

    // 8b: Mutating tool_channel to "lab" on a stable hold in tasks/<key>.json MUST fail closed (governance_invalid), never silently drop the hold
    const fxTamperCh = makeFixture('feat/tch-v1');
    fxTamperCh.commitFile('src/tch.ts', 'export const t = 1;\n', 'feat: t');
    seedThreeCleanRounds(fxTamperCh, true);
    expect(recordTaskSnapshot(fxTamperCh.dir, fxTamperCh.env, { taskId: 'TASK-TCH', base: 'main' }).ok).toBe(true);
    expect(recordTaskHold(fxTamperCh.dir, fxTamperCh.env, { taskId: 'TASK-TCH', kind: 'ship_hold', reason: 'Hold', by: 'Garry Tan' }).ok).toBe(true);
    const tchSlug = branchRoundsPath(fxTamperCh.dir, fxTamperCh.env).slug;
    const tchFile = continuityPaths(fxTamperCh.env, tchSlug).taskFile('TASK-TCH');
    const tchJson = JSON.parse(fs.readFileSync(tchFile, 'utf8'));
    tchJson.holds[0].tool_channel = 'lab';
    fs.writeFileSync(tchFile, JSON.stringify(tchJson, null, 2) + '\n');
    const evTch = evaluateTaskContinuity(fxTamperCh.dir, fxTamperCh.env, { base: 'main' })!;
    expect(evTch.status).toBe('ambiguous_fail_closed');
    expect(evTch.active_holds.blocking_dispatch).toBe(true);
    expect(evTch.active_holds.blocking_ship).toBe(true);

    // 8c: Non-array/null holds in lab task file MUST fail closed (governance_invalid) without throwing TypeError
    const labTchEnv: NodeJS.ProcessEnv = { ...fxTamperCh.env, GSTACK_LAB_ACTIVE: 'sandbox-test' };
    const labTchFile = continuityPaths(labTchEnv, tchSlug).taskFile('TASK-TCH');
    fs.writeFileSync(labTchFile, JSON.stringify({ ...tchJson, holds: { corrupt: true }, tool_channel: 'lab' }) + '\n');
    const evCorLab = evaluateTaskContinuity(fxTamperCh.dir, labTchEnv, { base: 'main' })!;
    expect(evCorLab.status).toBe('ambiguous_fail_closed');
    expect(evCorLab.active_holds.blocking_dispatch).toBe(true);
    expect(inspectBoundContinuityOutsideRepo(labTchEnv, tchSlug, 'feat/tch-v1').error).toBeTruthy();

    // 8d: Predecessor objective_list_cost_usd sums with successor spend against max_cumulative_cost_usd & $1,000 list-USD advisory without double-counting predCost
    const fxList = makeFixture('feat/list-cost-v1');
    fxList.commitFile('src/lc.ts', 'export const lc = 1;\n', 'feat: lc');
    seedThreeCleanRounds(fxList, true);
    const lcSlug = branchRoundsPath(fxList.dir, fxList.env).slug;
    const lcConvDir = path.join(fxList.env.GSTACK_STATE_ROOT!, 'projects', lcSlug, 'review-convergence');
    fs.mkdirSync(lcConvDir, { recursive: true });
    fs.writeFileSync(path.join(lcConvDir, `${branchKey('feat/list-cost-v1')}.json`), JSON.stringify({
      schema_version: '2.0.0',
      pilot_config: { max_cumulative_cost_usd: 100 },
      lineage: {
        objective_list_cost_usd: 70,
        predecessor_attempts: [{ pr_ref: 'pr#50', rounds_used: 1, review_cost_usd: 20, implementation_cost_usd: 0, elapsed_wall_seconds: 120 }],
      },
    }) + '\n');
    expect(recordTaskSnapshot(fxList.dir, fxList.env, { taskId: 'TASK-LC', base: 'main' }).ok).toBe(true);
    fxList.git('checkout', '-qb', 'feat/list-cost-v2');
    expect(recordTaskBranchTransition(fxList.dir, fxList.env, { taskId: 'TASK-LC', fromBranch: 'feat/list-cost-v1', toBranch: 'feat/list-cost-v2', base: 'main' }).ok).toBe(true);
    const evLc = evaluateTaskContinuity(fxList.dir, fxList.env, { base: 'main' })!;
    expect(evLc.carried_history?.costs.review_cost_usd).toBe(50);
    const sumLc = readBranchRoundSummary(fxList.dir, fxList.env, { base: 'main' })!;
    const derLc = deriveAuthoritativeConvergenceInput(fxList.dir, fxList.env, {
      summary: sumLc,
      ledger: { branch: sumLc.branch, slug: sumLc.slug, rounds: sumLc.records, stops: sumLc.stops },
      base: 'main',
      persistedState: { lineage: { current_pr_review_cost_usd: 40, current_pr_implementation_cost_usd: 0 } },
      priorStopLocked: false,
    });
    expect(derLc.ok).toBe(true);
    expect(derLc.input?.lineage.objective_list_cost_usd).toBe(110);
    const lcV2Conv = path.join(lcConvDir, `${branchKey('feat/list-cost-v2')}.json`);
    fs.writeFileSync(lcV2Conv, JSON.stringify({ schema_version: '2.0.0', lineage: { current_pr_review_cost_usd: 40 } }) + '\n');
    const gLcBlock = checkActiveConvergenceGuard(fxList.dir, fxList.env, { summary: sumLc, effectiveRound: 3, cleanUnchangedTree: true });
    expect(gLcBlock.allowed).toBe(false);
    expect(gLcBlock.reason).toContain('$110.00');
    fs.writeFileSync(lcV2Conv, JSON.stringify({ schema_version: '2.0.0', lineage: { current_pr_review_cost_usd: 10 } }) + '\n');
    expect(checkActiveConvergenceGuard(fxList.dir, fxList.env, { summary: sumLc, effectiveRound: 3, cleanUnchangedTree: true }).allowed).toBe(true);

    // 8e: postReview=true with nextStep='done' MUST allow ruled post-review plans at cap AND block persisted prior_r171_stop_locked below cap
    const fxPrDone = makeFixture('feat/pr-done');
    fxPrDone.commitFile('src/pd.ts', 'export const pd = 1;\n', 'feat: pd');
    fxPrDone.logReview({ pass: 1, status: 'clean', converged: true, findings: [] });
    const pdSlug = branchRoundsPath(fxPrDone.dir, fxPrDone.env).slug;
    const pdConvDir = path.join(fxPrDone.env.GSTACK_STATE_ROOT!, 'projects', pdSlug, 'review-convergence');
    fs.mkdirSync(pdConvDir, { recursive: true });
    fs.writeFileSync(path.join(pdConvDir, `${branchKey('feat/pr-done')}.json`), JSON.stringify({
      schema_version: '2.0.0', pilot_config: { rollback_state: { active: false } }, lineage: { prior_r171_stop_locked: true },
    }) + '\n');
    expect(evaluateDispatchGate(fxPrDone.dir, fxPrDone.env, { kind: 'plan', nextStep: 'done', postReview: true, base: 'main' })!.allowed).toBe(false);
    fs.unlinkSync(path.join(pdConvDir, `${branchKey('feat/pr-done')}.json`));
    fxPrDone.logReview({ pass: 2, status: 'clean', converged: true, findings: [] });
    const gPrAtCap = evaluateDispatchGate(fxPrDone.dir, fxPrDone.env, { kind: 'plan', nextStep: 'done', postReview: true, base: 'main' })!;
    expect(gPrAtCap.allowed).toBe(true);
    expect(gPrAtCap.mode).toBe('non-round');

    // 8f: Same-tree commit amend (H1 -> H2) on verified_unchanged successor MUST NOT bypass local Step-11 voice blockers or stopped/unlocated/empty-issues rows
    const fxAm = makeFixture('feat/amend-voice-v1');
    fxAm.commitFile('src/am.ts', 'export const am = 1;\n', 'feat: am');
    seedThreeCleanRounds(fxAm, true);
    expect(recordTaskSnapshot(fxAm.dir, fxAm.env, { taskId: 'TASK-AM', base: 'main' }).ok).toBe(true);
    fxAm.git('checkout', '-qb', 'feat/amend-voice-v2');
    expect(recordTaskBranchTransition(fxAm.dir, fxAm.env, { taskId: 'TASK-AM', fromBranch: 'feat/amend-voice-v1', toBranch: 'feat/amend-voice-v2', base: 'main' }).ok).toBe(true);
    fxAm.logReview({ pass: 1, status: 'issues_found', converged: true, issues_found: 1, critical: 1, findings: [{ id: 'am-1', file: 'src/am.ts', line: 1, fingerprint: 'src/am.ts:1:bug', severity: 'CRITICAL', summary: 'bug', blocking: true, action: 'open' }], outside_voice: true, outside_status: 'completed' }, 'codex-review');
    fxAm.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
    fxAm.git('commit', '--amend', '-m', 'feat: am (amended same tree)');
    const sumAm = readBranchRoundSummary(fxAm.dir, fxAm.env, { base: 'main' })!;
    expect(sumAm.evidence.valid).toBe(false);
    expect(sumAm.unresolved_blockers).toContain('src/am.ts:1:bug');
    expect(sumAm.task_continuity?.active_holds.blocking_ship).toBe(true);
    expect(sumAm.task_continuity?.decision.review_action).toBe('full_review_required');
    expect(unresolvedCapStopAt(fxAm.dir, fxAm.env, { head: fxAm.head(), tree: fxAm.tree(), base: 'main' }).blocked).toBe(true);

    // 8f2: Same-tree commit amend after local Step-11 empty-issues/unlocated row MUST also block
    const fxAm2 = makeFixture('feat/amend-unloc-v1');
    fxAm2.commitFile('src/am2.ts', 'export const am2 = 1;\n', 'feat: am2');
    seedThreeCleanRounds(fxAm2, true);
    expect(recordTaskSnapshot(fxAm2.dir, fxAm2.env, { taskId: 'TASK-AM2', base: 'main' }).ok).toBe(true);
    fxAm2.git('checkout', '-qb', 'feat/amend-unloc-v2');
    expect(recordTaskBranchTransition(fxAm2.dir, fxAm2.env, { taskId: 'TASK-AM2', fromBranch: 'feat/amend-unloc-v1', toBranch: 'feat/amend-unloc-v2', base: 'main' }).ok).toBe(true);
    fxAm2.logReview({ pass: 1, status: 'issues_found', converged: true, issues_found: 1, critical: 1, findings: [], outside_voice: true, outside_status: 'completed' }, 'codex-review');
    fxAm2.git('commit', '--amend', '-m', 'feat: am2 (amended same tree)');
    const sumAm2 = readBranchRoundSummary(fxAm2.dir, fxAm2.env, { base: 'main' })!;
    expect(sumAm2.evidence.valid).toBe(false);
    expect(sumAm2.task_continuity?.active_holds.blocking_ship).toBe(true);
    expect(unresolvedCapStopAt(fxAm2.dir, fxAm2.env, { head: fxAm2.head(), tree: fxAm2.tree(), base: 'main' }).blocked).toBe(true);

    // 8g: Non-tamper claimed_task_mismatch (--task WRONG) MUST NOT bypass local prior_r171_stop_locked / rollback on bound successor
    const fxMis = makeFixture('feat/mis-lock-v1');
    fxMis.commitFile('src/ml.ts', 'export const ml = 1;\n', 'feat: ml');
    fxMis.logReview({ pass: 1, status: 'clean', converged: true, findings: [] });
    expect(recordTaskSnapshot(fxMis.dir, fxMis.env, { taskId: 'TASK-ML', base: 'main' }).ok).toBe(true);
    fxMis.git('checkout', '-qb', 'feat/mis-lock-v2');
    expect(recordTaskBranchTransition(fxMis.dir, fxMis.env, { taskId: 'TASK-ML', fromBranch: 'feat/mis-lock-v1', toBranch: 'feat/mis-lock-v2', base: 'main' }).ok).toBe(true);
    const mlSlug = branchRoundsPath(fxMis.dir, fxMis.env).slug;
    const mlConvDir = path.join(fxMis.env.GSTACK_STATE_ROOT!, 'projects', mlSlug, 'review-convergence');
    fs.mkdirSync(mlConvDir, { recursive: true });
    fs.writeFileSync(path.join(mlConvDir, `${branchKey('feat/mis-lock-v2')}.json`), JSON.stringify({
      schema_version: '2.0.0', pilot_config: { rollback_state: { active: false } }, lineage: { prior_r171_stop_locked: true },
    }) + '\n');
    const evMis = evaluateTaskContinuity(fxMis.dir, fxMis.env, { base: 'main', claimedTaskId: 'WRONG-TASK' })!;
    expect(evMis.status).toBe('ambiguous_fail_closed');
    expect(evMis.active_holds.blocking_dispatch).toBe(true);
    expect(evMis.active_holds.blocking_ship).toBe(true);
    expect(evMis.decision.review_action).toBe('blocked_by_hold');
    expect(evaluateDispatchGate(fxMis.dir, fxMis.env, { kind: 'plan', nextStep: 'full', base: 'main', claimedTaskId: 'WRONG-TASK' })!.allowed).toBe(false);

    // 8h: verified_unchanged gstack-review-plan MUST keep required role='targeted' reader when diff touches targeted class without --targeted-ran
    const fxTarg = makeFixture('feat/targ-v1');
    fs.mkdirSync(path.join(fxTarg.dir, 'lib'), { recursive: true });
    fxTarg.commitFile('lib/branch-review-rounds.ts', 'export const gateTouch = 1;\n', 'feat: gate path');
    seedThreeCleanRounds(fxTarg, true);
    expect(recordTaskSnapshot(fxTarg.dir, fxTarg.env, { taskId: 'TASK-TARG', base: 'main' }).ok).toBe(true);
    fxTarg.git('checkout', '-qb', 'feat/targ-v2');
    expect(recordTaskBranchTransition(fxTarg.dir, fxTarg.env, { taskId: 'TASK-TARG', fromBranch: 'feat/targ-v1', toBranch: 'feat/targ-v2', base: 'main' }).ok).toBe(true);
    const targPlan = fxTarg.run('gstack-review-plan', ['--base', 'main', '--json']);
    expect(targPlan.status).toBe(0);
    const targJson = JSON.parse(String(targPlan.stdout));
    expect(targJson.next.step).toBe('targeted');
    expect(targJson.dispatches.some((d: { role: string }) => d.role === 'targeted')).toBe(true);

    // 8i: verified_unchanged under lean review.panel='off' with native_voice_covered MUST still preserve targeted pass until --targeted-ran satisfies it
    const fxLean = makeFixture('feat/lean-targ-v1');
    fxLean.git('checkout', '-q', 'main');
    fs.mkdirSync(path.join(fxLean.dir, '.gstack'), { recursive: true });
    fxLean.commitFile('.gstack/ship-policy.json', JSON.stringify({ min_gstack_version: '1.94.30.0', review: { panel: 'off' } }, null, 2) + '\n', 'chore: lean panel off');
    fxLean.git('push', '-q', 'origin', 'main');
    fxLean.git('checkout', '-q', 'feat/lean-targ-v1');
    fxLean.git('merge', '--no-edit', 'main');
    fs.mkdirSync(path.join(fxLean.dir, 'lib'), { recursive: true });
    fxLean.commitFile('lib/branch-review-rounds.ts', 'export const leanGate = 1;\n', 'feat: lean gate path');
    seedThreeCleanRounds(fxLean, true);
    expect(recordTaskSnapshot(fxLean.dir, fxLean.env, { taskId: 'TASK-LEAN', base: 'main' }).ok).toBe(true);
    fxLean.git('checkout', '-qb', 'feat/lean-targ-v2');
    expect(recordTaskBranchTransition(fxLean.dir, fxLean.env, { taskId: 'TASK-LEAN', fromBranch: 'feat/lean-targ-v1', toBranch: 'feat/lean-targ-v2', base: 'main' }).ok).toBe(true);
    const leanPlan = fxLean.run('gstack-review-plan', ['--base', 'main', '--json']);
    expect(leanPlan.status, String(leanPlan.stderr)).toBe(0);
    const leanJson = JSON.parse(String(leanPlan.stdout));
    expect(leanJson.mode).toBe('lean');
    expect(leanJson.next.step).toBe('targeted');
    expect(leanJson.dispatches.some((d: { role: string; classes?: string[] }) => d.role === 'targeted' && (d.classes?.length ?? 0) > 0)).toBe(true);
    const leanDone = fxLean.run('gstack-review-plan', ['--base', 'main', '--targeted-ran', String(leanJson.targeted.targeted_patch_id), '--json']);
    expect(leanDone.status, String(leanDone.stderr)).toBe(0);
    expect(JSON.parse(String(leanDone.stdout)).next.step).toBe('done');
  }, 120_000);

  test('Case 10: verified_changed bounded edit matches same-branch targeted dispatch, preserves dropped-blocker protection, and expands on substantive/risk/base changes', () => {
    const seedLarge = (branch: string, lines = 180) => {
      const fx = makeFixture(branch);
      const engine = Array.from({ length: lines }, (_, i) => `export function step${i}(v: number): number { return v + ${i}; }`).join('\n') + '\n';
      fx.commitFile('src/engine.ts', engine, 'feat: engine');
      fx.commitFile('src/parser.ts', 'export function parse(s: string) { return s.trim().split(",").map(x => x.trim()); }\n', 'feat: parser');
      fx.seedDispatchedRound('main', 'p1');
      fx.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
      return fx;
    };
    const applySurgical = (fx: ContinuityFixture) => {
      fx.commitFile('src/parser.ts', 'export function parse(s: string) {\n  if (!s.trim()) return [];\n  return s.trim().split(",").map(x => x.trim()).filter(Boolean);\n}\n', 'fix: empty input');
    };

    // Outcome 1 (light depth, 180 & 260 lines): bounded surgical fix on renamed verified_changed branch produces IDENTICAL executable dispatch to same branch
    for (const lines of [180, 260]) {
      const fxA = seedLarge(`feat/parity-${lines}`, lines);
      const h1A = fxA.head();
      applySurgical(fxA);
      const outA = mkTmp('cbc-disp-a-');
      const dA = fxA.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p2', '--out', outA, '--diff-base', h1A, '--', '--base', 'main', '--pass', '1', '--last', 'full', '--range-base', h1A, '--fixed-below', '--adversarial-ran']);
      expect(dA.status, String(dA.stderr)).toBe(0);
      const mfA = JSON.parse(fs.readFileSync(path.join(outA, 'pass-manifest.json'), 'utf8'));

      const fxB = seedLarge(`feat/parity-${lines}`, lines);
      const h1B = fxB.head();
      expect(recordTaskSnapshot(fxB.dir, fxB.env, { taskId: `TASK-PAR-${lines}`, base: 'main' }).ok).toBe(true);
      expect(recordExactHeadApproval(fxB.dir, fxB.env, { taskId: `TASK-PAR-${lines}`, scope: 'ship', by: 'maintainer-alice' }).ok).toBe(true);
      fxB.git('checkout', '-qb', `feat/parity-${lines}-v2`);
      expect(recordTaskBranchTransition(fxB.dir, fxB.env, { taskId: `TASK-PAR-${lines}`, fromBranch: `feat/parity-${lines}`, toBranch: `feat/parity-${lines}-v2`, base: 'main' }).ok).toBe(true);
      applySurgical(fxB);
      const evB = evaluateTaskContinuity(fxB.dir, fxB.env, { base: 'main' })!;
      expect(evB.status).toBe('verified_changed');
      expect(evB.decision.review_action).toBe('targeted_diff_review');
      expect(evB.decision.verified_diff_base).toBe(h1B);
      expect(evB.decision.approval_transferred).toBe(false);
      expect(evB.exact_head_approval.valid).toBe(false);
      expect(evB.exact_head_approval.requires_refresh).toBe(true);
      expect(evB.decision.ship_allowed).toBe(false);
      const outB = mkTmp('cbc-disp-b-');
      const dB = fxB.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p2', '--out', outB, '--', '--base', 'main']);
      expect(dB.status, String(dB.stderr)).toBe(0);
      const mfB = JSON.parse(fs.readFileSync(path.join(outB, 'pass-manifest.json'), 'utf8'));
      expect(mfB.diff_base).toBe(h1B);
      expect(mfB.readers.length).toBe(mfA.readers.length);
      expect(mfB.readers.map((r: { role: string }) => r.role)).toEqual(mfA.readers.map((r: { role: string }) => r.role));
    }

    // Outcome 2 (dropped-blocker regression): carried predecessor open blocker + unlocated voice blocker + amended-tree blocker MUST still prevent targeted reuse and shipment
    const fxBlk = makeFixture('feat/drop-blk-v1');
    fxBlk.commitFile('src/parser.ts', 'export const parse = (s: string) => s.split(",");\n', 'feat: parse');
    fxBlk.logReview({ pass: 1, status: 'issues_found', converged: false, issues_found: 1, critical: 1, findings: [{ id: 'db-1', file: 'src/parser.ts', line: 1, fingerprint: 'src/parser.ts:1:bug', severity: 'CRITICAL', summary: 'bug', blocking: true, action: 'open' }] });
    expect(recordTaskSnapshot(fxBlk.dir, fxBlk.env, { taskId: 'TASK-DROP', base: 'main' }).ok).toBe(true);
    fxBlk.git('checkout', '-qb', 'feat/drop-blk-v2');
    expect(recordTaskBranchTransition(fxBlk.dir, fxBlk.env, { taskId: 'TASK-DROP', fromBranch: 'feat/drop-blk-v1', toBranch: 'feat/drop-blk-v2', base: 'main' }).ok).toBe(true);
    applySurgical(fxBlk);
    const evBlk = evaluateTaskContinuity(fxBlk.dir, fxBlk.env, { base: 'main' })!;
    expect(evBlk.decision.review_action).toBe('full_review_required');
    expect(evBlk.decision.verified_diff_base).toBeUndefined();
    expect(evBlk.active_holds.blocking_ship).toBe(true);
    expect(unresolvedCapStopAt(fxBlk.dir, fxBlk.env, { head: fxBlk.head(), tree: fxBlk.tree(), base: 'main' }).blocked).toBe(true);
    // Outcome 2b: predecessor unlocated scalar voice blocker (clean review + issues_found/critical=1/findings=[] voice) MUST also block targeted reuse and shipment
    const fxUnlV = makeFixture('feat/drop-unlv-v1');
    fxUnlV.commitFile('src/parser.ts', 'export const parse = (s: string) => s.split(",");\n', 'feat: parse');
    fxUnlV.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
    fxUnlV.logReview({ pass: 1, status: 'issues_found', converged: false, issues_found: 1, critical: 1, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
    expect(recordTaskSnapshot(fxUnlV.dir, fxUnlV.env, { taskId: 'TASK-UNLV', base: 'main' }).ok).toBe(true);
    fxUnlV.git('checkout', '-qb', 'feat/drop-unlv-v2');
    expect(recordTaskBranchTransition(fxUnlV.dir, fxUnlV.env, { taskId: 'TASK-UNLV', fromBranch: 'feat/drop-unlv-v1', toBranch: 'feat/drop-unlv-v2', base: 'main' }).ok).toBe(true);
    applySurgical(fxUnlV);
    const evUnlV = evaluateTaskContinuity(fxUnlV.dir, fxUnlV.env, { base: 'main' })!;
    expect(evUnlV.decision.review_action).toBe('full_review_required');
    expect(evUnlV.decision.verified_diff_base).toBeUndefined();
    expect(evUnlV.carried_history?.unlocated_blocking).toBe(true);
    expect(evUnlV.active_holds.blocking_ship).toBe(true);
    expect(unresolvedCapStopAt(fxUnlV.dir, fxUnlV.env, { head: fxUnlV.head(), tree: fxUnlV.tree(), base: 'main' }).blocked).toBe(true);

    // Outcome 3 (appropriate expansion): substantive (>80 lines / >3 files), security/risk edit, gate path, moved merge-base, or dirty worktree MUST expand to full_review_required at merge-base
    // 3a: security/risk path (src/auth.ts)
    const fxRisk = seedLarge('feat/exp-risk-v1', 180);
    const mainBaseRisk = fxRisk.git('merge-base', 'origin/main', 'HEAD');
    expect(recordTaskSnapshot(fxRisk.dir, fxRisk.env, { taskId: 'TASK-RISK', base: 'main' }).ok).toBe(true);
    fxRisk.git('checkout', '-qb', 'feat/exp-risk-v2');
    expect(recordTaskBranchTransition(fxRisk.dir, fxRisk.env, { taskId: 'TASK-RISK', fromBranch: 'feat/exp-risk-v1', toBranch: 'feat/exp-risk-v2', base: 'main' }).ok).toBe(true);
    fxRisk.commitFile('src/auth.ts', 'export const allow = (t: string) => t.length > 0;\n', 'feat: auth helper');
    const evRisk = evaluateTaskContinuity(fxRisk.dir, fxRisk.env, { base: 'main' })!;
    expect(evRisk.decision.review_action).toBe('full_review_required');
    expect(evRisk.decision.verified_diff_base).toBeUndefined();
    const outRisk = mkTmp('cbc-disp-risk-');
    const dRisk = fxRisk.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p2', '--out', outRisk, '--', '--base', 'main']);
    expect(dRisk.status, String(dRisk.stderr)).toBe(0);
    const mfRisk = JSON.parse(fs.readFileSync(path.join(outRisk, 'pass-manifest.json'), 'utf8'));
    expect(mfRisk.diff_base).toBe(mainBaseRisk);
    expect(mfRisk.readers.length).toBeGreaterThan(1);

    // 3b: substantive edit (>80 lines) expands to full_review_required at merge-base
    const fxBig = seedLarge('feat/exp-big-v1', 180);
    const mainBaseBig = fxBig.git('merge-base', 'origin/main', 'HEAD');
    expect(recordTaskSnapshot(fxBig.dir, fxBig.env, { taskId: 'TASK-BIG', base: 'main' }).ok).toBe(true);
    fxBig.git('checkout', '-qb', 'feat/exp-big-v2');
    expect(recordTaskBranchTransition(fxBig.dir, fxBig.env, { taskId: 'TASK-BIG', fromBranch: 'feat/exp-big-v1', toBranch: 'feat/exp-big-v2', base: 'main' }).ok).toBe(true);
    fxBig.commitFile('src/parser.ts', Array.from({ length: 95 }, (_, i) => `export const p${i} = ${i};`).join('\n') + '\n', 'feat: large parser rewrite');
    const evBig = evaluateTaskContinuity(fxBig.dir, fxBig.env, { base: 'main' })!;
    expect(evBig.decision.review_action).toBe('full_review_required');
    expect(evBig.decision.verified_diff_base).toBeUndefined();
    const outBig = mkTmp('cbc-disp-big-');
    const dBig = fxBig.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p2', '--out', outBig, '--', '--base', 'main']);
    expect(dBig.status, String(dBig.stderr)).toBe(0);
    const mfBig = JSON.parse(fs.readFileSync(path.join(outBig, 'pass-manifest.json'), 'utf8'));
    expect(mfBig.diff_base).toBe(mainBaseBig);
    expect(mfBig.readers.length).toBeGreaterThan(1);

    // 3c: moved merge-base expands to full_review_required at new merge-base
    const fxMb = seedLarge('feat/exp-mb-v1', 180);
    expect(recordTaskSnapshot(fxMb.dir, fxMb.env, { taskId: 'TASK-MB', base: 'main' }).ok).toBe(true);
    fxMb.git('checkout', '-qb', 'feat/exp-mb-v2');
    expect(recordTaskBranchTransition(fxMb.dir, fxMb.env, { taskId: 'TASK-MB', fromBranch: 'feat/exp-mb-v1', toBranch: 'feat/exp-mb-v2', base: 'main' }).ok).toBe(true);
    fxMb.git('checkout', 'main');
    fxMb.commitFile('src/main-bump.ts', 'export const bump = 1;\n', 'chore: advance main');
    fxMb.git('push', '-q', 'origin', 'main');
    fxMb.git('checkout', 'feat/exp-mb-v2');
    fxMb.git('merge', '-q', '--no-edit', 'main');
    applySurgical(fxMb);
    const evMb = evaluateTaskContinuity(fxMb.dir, fxMb.env, { base: 'main' })!;
    expect(evMb.decision.review_action).toBe('full_review_required');
    expect(evMb.decision.verified_diff_base).toBeUndefined();
  }, 120_000);

  test('Case 10b: Pass-1 review hardening — mixed voice scalar blockers, dispatch flag isolation, numeric claims, diff.noprefix/space-b paths, promotions, escalations, and round-cap read-only preservation', () => {
    const seedBounded = (branch: string, taskId: string, opts?: { withVoices?: boolean; extraFile?: [string, string] }) => {
      const fx = makeFixture(branch);
      const engine = Array.from({ length: 180 }, (_, i) => `export function step${i}(v: number): number { return v + ${i}; }`).join('\n') + '\n';
      fx.commitFile('src/engine.ts', engine, 'feat: engine');
      fx.commitFile('src/parser.ts', 'export function parse(s: string) { return s.trim().split(","); }\n', 'feat: parser');
      if (opts?.extraFile) fx.commitFile(opts.extraFile[0], opts.extraFile[1], 'feat: extra');
      fx.seedDispatchedRound('main', 'p1');
      fx.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
      if (opts?.withVoices !== false) {
        fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
        fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
      }
      const h1 = fx.head();
      const mb = fx.git('merge-base', 'origin/main', 'HEAD');
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId, base: 'main' }).ok).toBe(true);
      fx.git('checkout', '-qb', `${branch}-v2`);
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId, fromBranch: branch, toBranch: `${branch}-v2`, base: 'main' }).ok).toBe(true);
      return { fx, h1, mb };
    };

    // 1. Voice row declaring critical=1/findings_open=1 alongside an informational-only finding still blocks continuity and ship
    const fxMixedV = makeFixture('feat/mixed-voice-v1');
    fxMixedV.commitFile('src/parser.ts', 'export const parse = (s: string) => s.split(",");\n', 'feat: parse');
    fxMixedV.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
    fxMixedV.logReview({
      pass: 1, status: 'issues_found', converged: false, critical: 1, findings_open: 1,
      findings: [{ id: 'nit-1', severity: 'INFORMATIONAL', blocking: false, summary: 'minor style nit' }],
      outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic',
    }, 'codex-review');
    expect(recordTaskSnapshot(fxMixedV.dir, fxMixedV.env, { taskId: 'TASK-MIXEDV', base: 'main' }).ok).toBe(true);
    fxMixedV.git('checkout', '-qb', 'feat/mixed-voice-v2');
    expect(recordTaskBranchTransition(fxMixedV.dir, fxMixedV.env, { taskId: 'TASK-MIXEDV', fromBranch: 'feat/mixed-voice-v1', toBranch: 'feat/mixed-voice-v2', base: 'main' }).ok).toBe(true);
    fxMixedV.commitFile('src/parser.ts', 'export const parse = (s: string) => s ? s.split(",") : [];\n', 'fix: empty');
    const evMixedV = evaluateTaskContinuity(fxMixedV.dir, fxMixedV.env, { base: 'main' })!;
    expect(evMixedV.decision.review_action).toBe('full_review_required');
    expect(evMixedV.decision.verified_diff_base).toBeUndefined();
    expect(evMixedV.carried_history?.unlocated_blocking).toBe(true);
    expect(evMixedV.active_holds.blocking_ship).toBe(true);
    expect(unresolvedCapStopAt(fxMixedV.dir, fxMixedV.env, { head: fxMixedV.head(), tree: fxMixedV.tree(), base: 'main' }).blocked).toBe(true);

    // 2. Dispatch ignores continuityDiffBase on --post-review, --force, and explicit --range-base <snap.head>
    for (const [tag, makeArgs] of [
      ['post', (h1: string) => ['--base', 'main', '--post-review', '--range-base', h1]],
      ['force', () => ['--base', 'main', '--force', 'all']],
      ['explicit-rb', (h1: string) => ['--base', 'main', '--range-base', h1]],
    ] as const) {
      const { fx: fxFlags, h1: h1Flags, mb: mbFlags } = seedBounded(`feat/flags-${tag}`, `TASK-FLAGS-${tag.toUpperCase()}`);
      fxFlags.commitFile('src/parser.ts', 'export function parse(s: string) { return s ? s.trim().split(",") : []; }\n', 'fix: empty');
      const out = mkTmp(`cbc-flag-${tag}-`);
      const d = fxFlags.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p1', '--out', out, '--', ...makeArgs(h1Flags)]);
      expect(d.status, String(d.stderr)).toBe(0);
      const mf = JSON.parse(fs.readFileSync(path.join(out, 'pass-manifest.json'), 'utf8'));
      expect(mf.diff_base).toBe(mbFlags);
    }

    // 3. Bounded edit publishing numeric claims expands to full review and dispatches outside-voice
    const { fx: fxNum, mb: mbNum } = seedBounded('feat/num', 'TASK-NUM');
    fxNum.commitFile('src/parser.ts', 'export function parse(s: string) { return s ? s.trim().split(",") : []; }\n', 'fix: empty');
    fxNum.commitFile('docs/bench.md', '# Benchmark\n\n| Model | Pass rate | Latency |\n|---|---|---|\n| v2 | 98.4% (984/1000) | 120ms p95 |\n', 'docs: benchmark results');
    const numPlan = fxNum.run('gstack-review-plan', ['--base', 'main', '--json']);
    expect(numPlan.status, String(numPlan.stderr)).toBe(0);
    const numJson = JSON.parse(String(numPlan.stdout));
    expect(numJson.continuity_bounded_diff).toBe(false);
    expect(numJson.task_continuity.decision.review_action).toBe('full_review_required');
    expect(numJson.task_continuity.decision.verified_diff_base).toBeUndefined();
    expect(numJson.dispatches.some((d: { role: string }) => d.role === 'outside-voice')).toBe(true);
    const outNum = mkTmp('cbc-num-');
    expect(fxNum.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p1', '--out', outNum, '--', '--base', 'main']).status).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(outNum, 'pass-manifest.json'), 'utf8')).diff_base).toBe(mbNum);

    // 4. verifiedDiffBase handles benign " b/" edits under diff.noprefix=true and fails closed when the same existing path adds risky code
    const { fx: fxCfg } = seedBounded('feat/cfg', 'TASK-CFG', {
      extraFile: ['src/foo b/bar.ts', 'export const run = (s: string) => s.trim();\n'],
    });
    fxCfg.git('config', 'diff.noprefix', 'true');
    fxCfg.commitFile('src/foo b/bar.ts', 'export const run = (s: string) => s.trim().toLowerCase();\n', 'fix: benign path with space-b');
    expect(evaluateTaskContinuity(fxCfg.dir, fxCfg.env, { base: 'main' })!.decision.review_action).toBe('targeted_diff_review');
    fxCfg.commitFile('src/foo b/bar.ts', 'import { execSync } from "node:child_process";\nexport const run = (c: string) => execSync(c, { timeout: 5_000 });\n', 'feat: risky path');
    const evCfg = evaluateTaskContinuity(fxCfg.dir, fxCfg.env, { base: 'main' })!;
    expect(evCfg.decision.review_action).toBe('full_review_required');
    expect(evCfg.decision.verified_diff_base).toBeUndefined();

    // 5. Consumer promotion (unconsumed predecessor data file referenced on successor) + caller escalations (--depth-floor, --declare-risk, --critical-found) + effectivePriorFull>=3 read-only verification
    const { fx: fxPromo, mb: mbPromo } = seedBounded('feat/promo', 'TASK-PROMO', {
      extraFile: ['data/rates.json', '{"currency":"USD","amount":100}\n'],
    });
    fxPromo.commitFile('src/parser.ts', 'import rates from "../data/rates.json";\nexport function parse(s: string) { return rates.currency + ":" + s.trim(); }\n', 'feat: consume data');
    const promoPlan = fxPromo.run('gstack-review-plan', ['--base', 'main', '--json']);
    expect(promoPlan.status, String(promoPlan.stderr)).toBe(0);
    const promoJson = JSON.parse(String(promoPlan.stdout));
    expect(promoJson.continuity_bounded_diff).toBe(false);
    expect(promoJson.task_continuity.decision.review_action).toBe('full_review_required');
    const outPromo = mkTmp('cbc-promo-');
    expect(fxPromo.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p1', '--out', outPromo, '--', '--base', 'main']).status).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(outPromo, 'pass-manifest.json'), 'utf8')).diff_base).toBe(mbPromo);

    const { fx: fxEsc, mb: mbEsc } = seedBounded('feat/esc', 'TASK-ESC');
    fxEsc.commitFile('src/parser.ts', 'export function parse(s: string) { return s ? s.trim().split(",") : []; }\n', 'fix: empty');
    for (const escFlags of [
      ['--base', 'main', '--depth-floor', 'full'],
      ['--base', 'main', '--declare-risk', 'security'],
      ['--base', 'main', '--critical-found'],
      ['--base', 'main', '--fixed-blocking'],
      ['--base', 'main', '--touched-gate'],
    ]) {
      const r = fxEsc.run('gstack-review-plan', [...escFlags, '--json']);
      expect(r.status, String(r.stderr)).toBe(0);
      const j = JSON.parse(String(r.stdout));
      expect(j.continuity_bounded_diff).toBe(false);
      expect(j.task_continuity.decision.review_action).toBe('full_review_required');
    }
    const outFb = mkTmp('cbc-fb-');
    expect(fxEsc.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p1', '--out', outFb, '--', '--base', 'main', '--fixed-blocking']).status).toBe(0);
    const mfFb = JSON.parse(fs.readFileSync(path.join(outFb, 'pass-manifest.json'), 'utf8'));
    expect(mfFb.diff_base).toBe(mbEsc);
    expect(mfFb.readers.map((r: { role: string }) => r.role)).toContain('outside-voice');
    // Captain-authorized read-only final verification MUST remain reachable when --prior-full 3 --prior-rounds 3
    const roAuth = fxEsc.run('gstack-approvals', ['add', '--ask', 'read-only verify', '--words', 'approve read-only', '--by', 'Captain', '--scope', `read_only_review ${fxEsc.head()}`, '--outcome', 'approved']);
    expect(roAuth.status, String(roAuth.stderr)).toBe(0);
    const roRes = fxEsc.run('gstack-review-plan', ['--base', 'main', '--prior-full', '3', '--prior-rounds', '3', '--json']);
    expect(roRes.status, String(roRes.stderr)).toBe(0);
    const roJson = JSON.parse(String(roRes.stdout));
    expect(roJson.continuity_bounded_diff).toBe(false);
    expect(roJson.next.step).toBe('full');
    expect(roJson.next.readOnly).toBe(true);
    expect(roJson.branch_round_cap?.mode).toBe('read-only-verify');
    expect(roJson.dispatches.length).toBeGreaterThan(0);

    // 6. Boundary guards: >3 files, binary delta, active ship_hold, docs-only delta, and voice_covered=false voiceBase preservation
    const { fx: fxNoV, h1: h1NoV, mb: mbNoV } = seedBounded('feat/novoice', 'TASK-NOVOICE', { withVoices: false });
    fxNoV.commitFile('src/parser.ts', 'export function parse(s: string) { return s ? s.trim().split(",") : []; }\n', 'fix: empty');
    const outNoV = mkTmp('cbc-novoice-');
    expect(fxNoV.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p2', '--out', outNoV, '--', '--base', 'main']).status).toBe(0);
    const mfNoV = JSON.parse(fs.readFileSync(path.join(outNoV, 'pass-manifest.json'), 'utf8'));
    expect(mfNoV.diff_base).toBe(h1NoV);
    const voiceReaders = mfNoV.readers.filter((r: { stage: string }) => r.stage === 'voices');
    expect(voiceReaders.length).toBeGreaterThan(0);
    for (const vr of voiceReaders) expect(vr.diff_base).toBe(mbNoV);

    // Early continuityRangeBase fallback (untracked .context/plan.md ignored by gstack-wtree --review) clears fix_range cleanly
    const { fx: fxUntr } = seedBounded('feat/untr', 'TASK-UNTR');
    fxUntr.commitFile('src/parser.ts', 'export function parse(s: string) { return s ? s.trim().split(",") : []; }\n', 'fix: empty');
    fs.mkdirSync(path.join(fxUntr.dir, '.context'), { recursive: true });
    fs.writeFileSync(path.join(fxUntr.dir, '.context/plan.md'), '# notes\n');
    const untrJson = JSON.parse(String(fxUntr.run('gstack-review-plan', ['--base', 'main', '--json']).stdout));
    expect(untrJson.continuity_bounded_diff).toBe(false);
    expect(untrJson.fix_range).toBeNull();
    expect(String(fxUntr.run('gstack-review-plan', ['--base', 'main']).stdout)).not.toContain('FIX_RANGE:');

    // >3 modified existing 100644 files (reaches rawEntries > 3 check, not A-mode short-circuit) + docs-only delta
    const fxBound = makeFixture('feat/bound');
    for (const [f, c] of [['src/parser.ts', 'export const p = 1;\n'], ['src/a.ts', 'export const a = 1;\n'], ['src/b.ts', 'export const b = 1;\n'], ['src/c.ts', 'export const c = 1;\n']] as const) {
      fxBound.commitFile(f, c, `feat: ${f}`);
    }
    fxBound.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
    fxBound.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
    fxBound.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
    expect(recordTaskSnapshot(fxBound.dir, fxBound.env, { taskId: 'TASK-BOUND', base: 'main' }).ok).toBe(true);
    fxBound.git('checkout', '-qb', 'feat/bound-v2');
    expect(recordTaskBranchTransition(fxBound.dir, fxBound.env, { taskId: 'TASK-BOUND', fromBranch: 'feat/bound', toBranch: 'feat/bound-v2', base: 'main' }).ok).toBe(true);
    for (const [f, c] of [['src/parser.ts', 'export const p = 2;\n'], ['src/a.ts', 'export const a = 2;\n'], ['src/b.ts', 'export const b = 2;\n'], ['src/c.ts', 'export const c = 2;\n']] as const) {
      fxBound.commitFile(f, c, `fix: ${f}`);
    }
    expect(evaluateTaskContinuity(fxBound.dir, fxBound.env, { base: 'main' })!.decision.review_action).toBe('full_review_required');

    const { fx: fxGate } = seedBounded('feat/gateb', 'TASK-GATEB');
    fxGate.commitFile('.github/workflows/ci.yml', 'name: ci\non: [push]\n', 'feat: workflow');
    expect(evaluateTaskContinuity(fxGate.dir, fxGate.env, { base: 'main' })!.decision.review_action).toBe('full_review_required');

    // Existing 100644 binary file modified in place on v2 reaches rawNs binary check
    const fxBin = makeFixture('feat/binb');
    fxBin.commitFile('src/parser.ts', 'export const p = 1;\n', 'feat: parser');
    fs.writeFileSync(path.join(fxBin.dir, 'assets.bin'), Buffer.from([0, 1, 2, 0, 255, 42]));
    fxBin.git('add', 'assets.bin');
    fxBin.git('commit', '-qm', 'feat: binary asset');
    fxBin.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
    fxBin.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
    expect(recordTaskSnapshot(fxBin.dir, fxBin.env, { taskId: 'TASK-BINB', base: 'main' }).ok).toBe(true);
    fxBin.git('checkout', '-qb', 'feat/binb-v2');
    expect(recordTaskBranchTransition(fxBin.dir, fxBin.env, { taskId: 'TASK-BINB', fromBranch: 'feat/binb', toBranch: 'feat/binb-v2', base: 'main' }).ok).toBe(true);
    fs.writeFileSync(path.join(fxBin.dir, 'assets.bin'), Buffer.from([0, 1, 2, 0, 255, 99]));
    fxBin.git('add', 'assets.bin');
    fxBin.git('commit', '-qm', 'fix: binary asset');
    expect(evaluateTaskContinuity(fxBin.dir, fxBin.env, { base: 'main' })!.decision.review_action).toBe('full_review_required');

    const { fx: fxHold } = seedBounded('feat/holdb', 'TASK-HOLDB');
    expect(recordTaskHold(fxHold.dir, fxHold.env, { taskId: 'TASK-HOLDB', kind: 'ship_hold', reason: 'awaiting check', by: 'maintainer-alice' }).ok).toBe(true);
    fxHold.commitFile('src/parser.ts', 'export function parse(s: string) { return s ? s.trim().split(",") : []; }\n', 'fix: empty');
    const evHold = evaluateTaskContinuity(fxHold.dir, fxHold.env, { base: 'main' })!;
    expect(evHold.decision.review_action).toBe('full_review_required');
    expect(evHold.decision.verified_diff_base).toBeUndefined();
    expect(evHold.active_holds.blocking_ship).toBe(true);
    expect(mbEsc).toMatch(/^[0-9a-f]{40}$/);
  }, 180_000);

  test('Case 10c: Pass-2 review hardening — review_exclude_paths & excerpt promotion, docs->code & numbers without outside-voice, symlink/mode/++ guards, voice count parity, --diff-base isolation, and single TASK_CONTINUITY line', () => {
    const seedP2 = (branch: string, taskId: string, opts?: { withVoices?: boolean; files?: Array<[string, string]>; policy?: Record<string, unknown>; symlink?: [string, string] }) => {
      const fx = makeFixture(branch);
      if (opts?.policy) {
        fx.git('checkout', 'main');
        fx.commitFile('.gstack/ship-policy.json', JSON.stringify(opts.policy, null, 2) + '\n', 'chore: policy');
        fx.git('push', '-q', 'origin', 'main');
        fx.git('checkout', branch);
        fx.git('merge', '-q', '--no-edit', 'main');
      }
      for (const [p, c] of opts?.files ?? [['src/parser.ts', 'export const parse = (s: string) => s.trim().split(",");\n']]) {
        fx.commitFile(p, c, `feat: ${p}`);
      }
      if (opts?.symlink) {
        fs.mkdirSync(path.dirname(path.join(fx.dir, opts.symlink[0])), { recursive: true });
        fs.symlinkSync(opts.symlink[1], path.join(fx.dir, opts.symlink[0]));
        fx.git('add', opts.symlink[0]);
        fx.git('commit', '-qm', 'feat: symlink');
      }
      fx.seedDispatchedRound('main', 'p1');
      fx.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
      if (opts?.withVoices !== false) {
        fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
        fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
      }
      const h1 = fx.head();
      const mb = fx.git('merge-base', 'origin/main', 'HEAD');
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId, base: 'main' }).ok).toBe(true);
      fx.git('checkout', '-qb', `${branch}-v2`);
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId, fromBranch: branch, toBranch: `${branch}-v2`, base: 'main' }).ok).toBe(true);
      return { fx, h1, mb };
    };

    // 1. review_exclude_paths promotion (excluded on v1 -> kept on v2 by full-path reference) expands to full review
    const { fx: fxExcl } = seedP2('feat/excl-p2', 'TASK-EXCL', {
      policy: { review_exclude_paths: ['receipts/**'] },
      files: [
        ['src/parser.ts', 'export const parse = (s: string) => s.trim().split(",");\n'],
        ['receipts/result.json', '{"ok":true,"count":42}\n'],
      ],
    });
    fxExcl.commitFile('src/parser.ts', 'import r from "../receipts/result.json";\nexport const parse = (s: string) => String(r.count) + s.trim();\n', 'feat: reference excluded receipt');
    const exclJson = JSON.parse(String(fxExcl.run('gstack-review-plan', ['--base', 'main', '--json']).stdout));
    expect(exclJson.continuity_bounded_diff).toBe(false);
    expect(exclJson.task_continuity.decision.review_action).toBe('full_review_required');

    // 2. Published numbers on v1 WITHOUT prior outside-voice MUST expand & dispatch outside-voice on v2
    const { fx: fxNumNoV } = seedP2('feat/num-nov', 'TASK-NUMNOV', {
      withVoices: false,
      files: [
        ['src/parser.ts', 'export const parse = (s: string) => s.trim().split(",");\n'],
        ['docs/bench.md', '# Results\n\n| Run | Pass rate | Latency |\n|---|---|---|\n| v1 | 97.5% (975/1000) | 110ms p95 |\n'],
      ],
    });
    fxNumNoV.commitFile('src/parser.ts', 'export const parse = (s: string) => s ? s.trim().split(",") : [];\n', 'fix: empty');
    const numNoVJson = JSON.parse(String(fxNumNoV.run('gstack-review-plan', ['--base', 'main', '--json']).stdout));
    expect(numNoVJson.continuity_bounded_diff).toBe(false);
    expect(numNoVJson.dispatches.some((d: { role: string }) => d.role === 'outside-voice')).toBe(true);

    // 3. Docs-only v1 -> runtime code added on v2 (class-rank promotion) expands to full review
    const { fx: fxDocCode } = seedP2('feat/doc-code', 'TASK-DOCCODE', {
      files: [['docs/guide.md', '# Guide\n\nInitial documentation.\n']],
    });
    fxDocCode.commitFile('src/helper.ts', 'export const help = (x: number) => x + 1;\n', 'feat: runtime helper');
    const docCodeJson = JSON.parse(String(fxDocCode.run('gstack-review-plan', ['--base', 'main', '--json']).stdout));
    expect(docCodeJson.continuity_bounded_diff).toBe(false);
    expect(docCodeJson.task_continuity.decision.review_action).toBe('full_review_required');
    const docCodeText = String(fxDocCode.run('gstack-review-plan', ['--base', 'main']).stdout);
    const tcLines = docCodeText.split('\n').filter(l => l.startsWith('TASK_CONTINUITY: '));
    expect(tcLines.length).toBe(1);
    expect(tcLines[0]).toContain('action=full_review_required');

    // 4. Risky ++ added line, existing symlink retarget (120000), and chmod +x (100755) all fail closed in verifiedDiffBase
    const { fx: fxPlus } = seedP2('feat/plus-risk', 'TASK-PLUS');
    fxPlus.commitFile('src/parser.ts', 'let n = 0;\nimport { execSync } from "node:child_process";\n++n; execSync("echo ok", { timeout: 5_000 });\n', 'feat: risky ++');
    expect(evaluateTaskContinuity(fxPlus.dir, fxPlus.env, { base: 'main' })!.decision.review_action).toBe('full_review_required');

    const { fx: fxSym } = seedP2('feat/sym-retarget', 'TASK-SYM', { symlink: ['src/link.ts', './parser.ts'] });
    fs.unlinkSync(path.join(fxSym.dir, 'src/link.ts'));
    fs.symlinkSync('/etc/hosts', path.join(fxSym.dir, 'src/link.ts'));
    fxSym.git('add', 'src/link.ts');
    fxSym.git('commit', '-qm', 'fix: retarget symlink');
    expect(evaluateTaskContinuity(fxSym.dir, fxSym.env, { base: 'main' })!.decision.review_action).toBe('full_review_required');

    const { fx: fxMode } = seedP2('feat/mode-exec', 'TASK-MODE');
    fs.chmodSync(path.join(fxMode.dir, 'src/parser.ts'), 0o755);
    fxMode.git('add', 'src/parser.ts');
    fxMode.git('commit', '-qm', 'chore: chmod +x');
    expect(evaluateTaskContinuity(fxMode.dir, fxMode.env, { base: 'main' })!.decision.review_action).toBe('full_review_required');

    // 5. Voice count hardening (issues_open > findings, status:issues_open with only closed findings, malformed count/findings row) + informational-only negative control
    for (const [slug, voiceExtra] of [
      ['issues-open-gt', { status: 'issues_found', converged: false, issues_open: 2, findings: [{ id: 'n1', severity: 'INFORMATIONAL', blocking: false, status: 'open' }] }],
      ['issues-open-closed', { status: 'issues_open', converged: false, findings: [{ id: 'f1', severity: 'CRITICAL', status: 'fixed' }] }],
    ] as const) {
      const fxV = makeFixture(`feat/v-${slug}-v1`);
      fxV.commitFile('src/parser.ts', 'export const p = 1;\n', 'feat: p');
      fxV.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
      fxV.logReview({ pass: 1, ...voiceExtra, outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
      expect(recordTaskSnapshot(fxV.dir, fxV.env, { taskId: `TASK-${slug.toUpperCase()}`, base: 'main' }).ok).toBe(true);
      fxV.git('checkout', '-qb', `feat/v-${slug}-v2`);
      expect(recordTaskBranchTransition(fxV.dir, fxV.env, { taskId: `TASK-${slug.toUpperCase()}`, fromBranch: `feat/v-${slug}-v1`, toBranch: `feat/v-${slug}-v2`, base: 'main' }).ok).toBe(true);
      fxV.commitFile('src/parser.ts', 'export const p = 2;\n', 'fix: p');
      const evV = evaluateTaskContinuity(fxV.dir, fxV.env, { base: 'main' })!;
      expect(evV.carried_history?.unlocated_blocking).toBe(true);
      expect(evV.decision.review_action).toBe('full_review_required');
    }
    const fxBadV = makeFixture('feat/v-bad-count-v1');
    fxBadV.commitFile('src/parser.ts', 'export const p = 1;\n', 'feat: p');
    fxBadV.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
    const badSlug = branchRoundsPath(fxBadV.dir, fxBadV.env).slug;
    const badLog = path.join(fxBadV.state, 'projects', badSlug, 'feat-v-bad-count-v1-reviews.jsonl');
    fs.appendFileSync(badLog, JSON.stringify({
      skill: 'codex-review', timestamp: new Date().toISOString(), via: 'ship', pass: 1,
      status: 'clean', completed: true, converged: true, findings_open: -1, findings: [[]],
      commit_full: fxBadV.head(), commit: fxBadV.head().slice(0, 7), tree: fxBadV.tree(),
      review_binding: { state: 'verified' }, outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic',
    }) + '\n');
    expect(recordTaskSnapshot(fxBadV.dir, fxBadV.env, { taskId: 'TASK-BADCOUNT', base: 'main' }).ok).toBe(true);
    fxBadV.git('checkout', '-qb', 'feat/v-bad-count-v2');
    expect(recordTaskBranchTransition(fxBadV.dir, fxBadV.env, { taskId: 'TASK-BADCOUNT', fromBranch: 'feat/v-bad-count-v1', toBranch: 'feat/v-bad-count-v2', base: 'main' }).ok).toBe(true);
    fxBadV.commitFile('src/parser.ts', 'export const p = 2;\n', 'fix: p');
    const evBadV = evaluateTaskContinuity(fxBadV.dir, fxBadV.env, { base: 'main' })!;
    expect(evBadV.carried_history?.unlocated_blocking).toBe(true);
    expect(evBadV.decision.review_action).toBe('full_review_required');
    // Non-blocking informational findings MUST NOT mask unresolved/findings_open>0, positive scalar findings, or unverified clean issues_found==informational
    for (const [tag, voiceRow] of [
      ['unres-note', { status: 'clean', completed: true, converged: true, unresolved: 1, findings_open: 1, findings: [{ id: 'nit-1', severity: 'INFORMATIONAL', blocking: false, action: 'noted' }], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }],
      ['scalar-pos', { status: 'clean', completed: true, converged: true, findings: 2, outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }],
      ['clean-info-empty', { status: 'clean', completed: true, converged: true, issues_found: 2, informational: 2, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }],
    ] as const) {
      const fxV = makeFixture(`feat/v-${tag}-v1`);
      fxV.commitFile('src/parser.ts', 'export const p = 1;\n', 'feat: p');
      fxV.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
      fxV.logReview({ pass: 1, ...voiceRow }, 'codex-review');
      expect(recordTaskSnapshot(fxV.dir, fxV.env, { taskId: `TASK-${tag.toUpperCase()}`, base: 'main' }).ok).toBe(true);
      fxV.git('checkout', '-qb', `feat/v-${tag}-v2`);
      expect(recordTaskBranchTransition(fxV.dir, fxV.env, { taskId: `TASK-${tag.toUpperCase()}`, fromBranch: `feat/v-${tag}-v1`, toBranch: `feat/v-${tag}-v2`, base: 'main' }).ok).toBe(true);
      fxV.commitFile('src/parser.ts', 'export const p = 2;\n', 'fix: p');
      const evV = evaluateTaskContinuity(fxV.dir, fxV.env, { base: 'main' })!;
      expect(evV.carried_history?.unlocated_blocking, tag).toBe(true);
      expect(evV.decision.review_action, tag).toBe('full_review_required');
    }

    // 6. gstack-review-dispatch --diff-base forwards --no-continuity-bounded and dispatches full unshrunk panel
    const { fx: fxDb, mb: mbDb } = seedP2('feat/db-iso', 'TASK-DBISO');
    fxDb.commitFile('src/parser.ts', 'export const parse = (s: string) => s ? s.trim().split(",") : [];\n', 'fix: empty');
    const outDb = mkTmp('cbc-dbiso-');
    const dDb = fxDb.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p1', '--out', outDb, '--diff-base', mbDb, '--', '--base', 'main']);
    expect(dDb.status, String(dDb.stderr)).toBe(0);
    const mfDb = JSON.parse(fs.readFileSync(path.join(outDb, 'pass-manifest.json'), 'utf8'));
    expect(mfDb.diff_base).toBe(mbDb);
    expect(mfDb.readers.some((r: { role: string }) => r.role === 'adversarial-native')).toBe(true);

    // 7. Edit-plus-promote on unconsumed predecessor data file expands to full review and rewrites mandatory_fresh_checks.required_checks
    const { fx: fxEditPromo, mb: mbEditPromo } = seedP2('feat/edit-promo', 'TASK-EDITPROMO', {
      files: [
        ['src/parser.ts', 'export const parse = (s: string) => s.trim().split(",");\n'],
        ['data/rates.json', '{"currency":"USD","amount":100}\n'],
      ],
    });
    fxEditPromo.commitFile('src/parser.ts', 'import r from "../data/rates.json";\nexport const parse = (s: string) => r.currency + s.trim();\n', 'feat: import rates');
    fxEditPromo.commitFile('data/rates.json', '{"currency":"USD","amount":101}\n', 'chore: tweak rates');
    const epJson = JSON.parse(String(fxEditPromo.run('gstack-review-plan', ['--base', 'main', '--json']).stdout));
    expect(epJson.continuity_bounded_diff).toBe(false);
    expect(epJson.task_continuity.decision.review_action).toBe('full_review_required');
    expect(epJson.task_continuity.mandatory_fresh_checks.required_checks).toContain('full_review');
    expect(epJson.task_continuity.mandatory_fresh_checks.required_checks).not.toContain('targeted_diff_review');
    const outEp = mkTmp('cbc-editpromo-');
    expect(fxEditPromo.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p1', '--out', outEp, '--', '--base', 'main']).status).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(outEp, 'pass-manifest.json'), 'utf8')).diff_base).toBe(mbEditPromo);

    // 8. Unmerged origin/main advance (baseSha !== mergeBase) expands to full review cleanly
    const { fx: fxBaseAdv, mb: mbBaseAdv } = seedP2('feat/base-adv', 'TASK-BASEADV');
    fxBaseAdv.git('checkout', '-q', 'main');
    fxBaseAdv.commitFile('README.md', '# Updated base policy context\n', 'chore: advance main');
    fxBaseAdv.git('push', '-q', 'origin', 'main');
    fxBaseAdv.git('checkout', '-q', 'feat/base-adv-v2');
    fxBaseAdv.commitFile('src/parser.ts', 'export const parse = (s: string) => s ? s.trim().split(",") : [];\n', 'fix: empty');
    const advJson = JSON.parse(String(fxBaseAdv.run('gstack-review-plan', ['--base', 'main', '--json']).stdout));
    expect(advJson.continuity_bounded_diff).toBe(false);
    expect(advJson.task_continuity.decision.review_action).toBe('full_review_required');
    expect(advJson.task_continuity.mandatory_fresh_checks.required_checks).toContain('full_review');
    expect(advJson.task_continuity.mandatory_fresh_checks.required_checks).not.toContain('targeted_diff_review');
    const outAdv = mkTmp('cbc-baseadv-');
    expect(fxBaseAdv.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p1', '--out', outAdv, '--', '--base', 'main']).status).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(outAdv, 'pass-manifest.json'), 'utf8')).diff_base).toBe(mbBaseAdv);

  }, 180_000);

  test('Case 10c-2: Step-11 voice count parity, derived rulings, frontendConsistent, and light native_voice_covered narrowing', () => {
    // 9. Voice count parity: hidden non-info overflow behind informational entry, null counts (clean), and unrecorded/blocking_found
    const fxInfoMask = makeFixture('feat/v-infomask-v1');
    fxInfoMask.commitFile('src/parser.ts', 'export const p = 1;\n', 'feat: p');
    fxInfoMask.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
    fxInfoMask.logReview({ pass: 1, status: 'clean', converged: true, issues_found: 2, informational: 1, findings: [{ id: 'n1', severity: 'INFORMATIONAL', blocking: false, action: 'noted' }], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
    expect(recordTaskSnapshot(fxInfoMask.dir, fxInfoMask.env, { taskId: 'TASK-INFOMASK', base: 'main' }).ok).toBe(true);
    fxInfoMask.git('checkout', '-qb', 'feat/v-infomask-v2');
    expect(recordTaskBranchTransition(fxInfoMask.dir, fxInfoMask.env, { taskId: 'TASK-INFOMASK', fromBranch: 'feat/v-infomask-v1', toBranch: 'feat/v-infomask-v2', base: 'main' }).ok).toBe(true);
    fxInfoMask.commitFile('src/parser.ts', 'export const p = 2;\n', 'fix: p');
    const evMask = evaluateTaskContinuity(fxInfoMask.dir, fxInfoMask.env, { base: 'main' })!;
    expect(evMask.carried_history?.unlocated_blocking).toBe(true);
    expect(evMask.decision.review_action).toBe('full_review_required');

    const fxNullV = makeFixture('feat/v-null-v1');
    fxNullV.commitFile('src/parser.ts', 'export const p = 1;\n', 'feat: p');
    fxNullV.seedDispatchedRound('main', 'p1');
    fxNullV.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
    fxNullV.logReview({ pass: 1, status: 'clean', converged: true, issues_found: null, critical: null, informational: null, findings: [], source: 'in-host' }, 'adversarial-review');
    expect(recordTaskSnapshot(fxNullV.dir, fxNullV.env, { taskId: 'TASK-NULLV', base: 'main' }).ok).toBe(true);
    fxNullV.git('checkout', '-qb', 'feat/v-null-v2');
    expect(recordTaskBranchTransition(fxNullV.dir, fxNullV.env, { taskId: 'TASK-NULLV', fromBranch: 'feat/v-null-v1', toBranch: 'feat/v-null-v2', base: 'main' }).ok).toBe(true);
    fxNullV.commitFile('src/parser.ts', 'export const p = 2;\n', 'fix: p');
    const evNullV = evaluateTaskContinuity(fxNullV.dir, fxNullV.env, { base: 'main' })!;
    expect(evNullV.carried_history?.unlocated_blocking).toBe(false);
    expect(evNullV.decision.review_action).toBe('targeted_diff_review');

    for (const [tag, extra] of [['unrec', { unrecorded: 1 }], ['blkf', { blocking_found: 1 }]] as const) {
      const fxExtra = makeFixture(`feat/v-${tag}-v1`);
      fxExtra.commitFile('src/parser.ts', 'export const p = 1;\n', 'feat: p');
      fxExtra.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
      fxExtra.logReview({ pass: 1, status: 'clean', converged: true, ...extra, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
      expect(recordTaskSnapshot(fxExtra.dir, fxExtra.env, { taskId: `TASK-${tag.toUpperCase()}`, base: 'main' }).ok).toBe(true);
      fxExtra.git('checkout', '-qb', `feat/v-${tag}-v2`);
      expect(recordTaskBranchTransition(fxExtra.dir, fxExtra.env, { taskId: `TASK-${tag.toUpperCase()}`, fromBranch: `feat/v-${tag}-v1`, toBranch: `feat/v-${tag}-v2`, base: 'main' }).ok).toBe(true);
      fxExtra.commitFile('src/parser.ts', 'export const p = 2;\n', 'fix: p');
      const evExtra = evaluateTaskContinuity(fxExtra.dir, fxExtra.env, { base: 'main' })!;
      expect(evExtra.carried_history?.unlocated_blocking).toBe(true);
      expect(evExtra.decision.review_action).toBe('full_review_required');
    }

    // 10. Step-11 voice count overflow flags unlocated_blocking so ruling only the located voice finding cannot clear it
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
    const overSummary = readBranchRoundSummary(fxRevOver.dir, fxRevOver.env, { base: 'main' })!;
    expect(overSummary.records.some(r => r.unlocated_blocking === true)).toBe(true);
    expect(overSummary.evidence.valid).toBe(false);

    // 11. Step-11 voice-only unlocated blocker guard (delegates clean scalar/file checks to review-convergence-approvals)
    expect(hasUnlocatedVoiceBlocker({
      skill: 'codex-review', status: 'clean', completed: true, converged: true, blocking_count: 1,
      findings: [{ id: 'f1', severity: 'CRITICAL', blocking: true, status: 'fixed' }],
    })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({
      skill: 'codex-review', status: 'issues_found', completed: true, converged: false, blocking_count: 1,
      findings: [{ id: 'f1', severity: 'CRITICAL', blocking: true, status: 'fixed' }],
    })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({
      skill: 'codex-review', status: 'clean', blocking_found: 1, issues_found: 1,
      findings: [{ id: 'n1', severity: 'INFORMATIONAL', blocking: false, action: 'noted' }],
    })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({
      skill: 'codex-review', status: 'clean', blocking_found: 1, issues_found: 1,
      findings: [{ summary: 'untyped' }],
    })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({
      skill: 'codex-review', status: 'issues_found', blocking_found: 1, issues_found: 1,
      findings: [{ id: 'm1', severity: 'medium', blocking: false, action: 'noted' }],
    })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({
      skill: 'codex-review', status: 'issues_found', blocking_count: 1,
      findings: [{ id: 'f1', severity: 'CRITICAL', blocking: true, action: 'fixed' }],
    })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({ skill: 'codex-review', via: 'ship', status: 'clean', findings: 5 })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({ skill: 'codex-review', via: 'ship', status: 'clean', findings: 5, findings_fixed: 2 })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({ skill: 'adversarial-review', via: 'ship', status: 'clean', findings: 5, findings_fixed: 2, critical: 0 })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({ skill: 'adversarial-review', via: 'ship', status: 'clean', findings: 4, critical: 0 })).toBe(false);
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
    expect(hasUnlocatedVoiceBlocker({ skill: 'codex-review', via: 'ship', status: 'unavailable', findings_file: null, findings_sha256: null })).toBe(false);
    expect(hasUnlocatedVoiceBlocker({ skill: 'codex-review', via: 'ship', status: 'stopped', findings_file: null })).toBe(false);
    expect(hasUnlocatedVoiceBlocker({ skill: 'codex-review', via: 'ship', status: 'clean', findings_fixed: null, findings: [] })).toBe(false);
    expect(hasUnlocatedVoiceBlocker({
      skill: 'codex-review', status: 'issues_open', status_source: 'derived',
      unresolved: 1, issues_found: 1, critical_gaps: 1, findings_total: 1, findings_open: 1, findings_resolved: 0,
      findings: [{ id: 'other.ts:1:crit', path: 'other.ts', severity: 'CRITICAL', blocking: true, action: 'deferred', locus: 'outside', scope: 'defer' }],
    }, p => p === 'other.ts')).toBe(false);
    expect(hasUnlocatedVoiceBlocker({
      skill: 'codex-review', status: 'issues_open', findings: [{ id: 'f1', severity: 'CRITICAL', blocking: true, status: 'fixed' }],
    })).toBe(true);

    // 11d. Derived --findings row with deferred CRITICAL + noted INFORMATIONAL clears via owner ruling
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

    // 11g. frontendConsistent guard: adding template-UI markup to an existing .ts file expands to full review
    const fxFe = makeFixture('feat/fe-flip-v1');
    fxFe.commitFile('src/view.ts', 'export function render(name: string): string { return name; }\n', 'feat: plain ts');
    fxFe.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
    fxFe.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
    fxFe.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
    expect(recordTaskSnapshot(fxFe.dir, fxFe.env, { taskId: 'TASK-FEFLIP', base: 'main' }).ok).toBe(true);
    fxFe.git('checkout', '-qb', 'feat/fe-flip-v2');
    expect(recordTaskBranchTransition(fxFe.dir, fxFe.env, { taskId: 'TASK-FEFLIP', fromBranch: 'feat/fe-flip-v1', toBranch: 'feat/fe-flip-v2', base: 'main' }).ok).toBe(true);
    fxFe.commitFile('src/view.ts', 'export const render = (name: string) => html`<div class="card">${name}</div>`;\n', 'feat: add template html');
    const fePlan = fxFe.run('gstack-review-plan', ['--base', 'main', '--json']);
    expect(fePlan.status, String(fePlan.stderr)).toBe(0);
    const feJson = JSON.parse(String(fePlan.stdout));
    expect(feJson.continuity_bounded_diff).toBe(false);
    expect(feJson.task_continuity.decision.review_action).toBe('full_review_required');

    // 11e. Light code PR with native_voice_covered=true (no outside-voice required) narrows adversarial-native to snap.head
    const fxLight = makeFixture('feat/light-native-v1');
    fxLight.commitFile('src/small.ts', 'export function small(x: number): number { return x + 1; }\n', 'feat: light code');
    fxLight.seedDispatchedRound('main', 'p1');
    fxLight.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
    fxLight.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
    const lightSnap = fxLight.head();
    expect(recordTaskSnapshot(fxLight.dir, fxLight.env, { taskId: 'TASK-LIGHT', base: 'main' }).ok).toBe(true);
    fxLight.git('checkout', '-qb', 'feat/light-native-v2');
    expect(recordTaskBranchTransition(fxLight.dir, fxLight.env, { taskId: 'TASK-LIGHT', fromBranch: 'feat/light-native-v1', toBranch: 'feat/light-native-v2', base: 'main' }).ok).toBe(true);
    fxLight.commitFile('src/small.ts', 'export function small(x: number): number { return x + 2; }\n', 'fix: light tweak');
    const outLight = mkTmp('cbc-light-');
    const dispLight = fxLight.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p1', '--out', outLight, '--', '--base', 'main']);
    expect(dispLight.status, String(dispLight.stderr)).toBe(0);
    const manLight = JSON.parse(fs.readFileSync(path.join(outLight, 'pass-manifest.json'), 'utf8'));
    expect(manLight.diff_base).toBe(lightSnap);
    const advLight = manLight.readers.find((r: any) => r.role === 'adversarial-native');
    expect(advLight).toBeDefined();
    expect(advLight.diff_base).toBeUndefined();
  }, 180_000);

  test('Case 10d: Pass-2 voice-parity, severity_tier, outsideDiff, changelog bounded-diff, and negative delta regressions', () => {
    // 11h. Pass-2 regressions: findings_file:null + scalar findings, severity_tier critical/p0, claimed outside-diff voice bypass,
    // anonymous blocker in findings_file, allowBareIssuesStatus + tampered findings_file, omitted status scalar clean, voice-blocked step9Clean
    const fxP2 = makeFixture('feat/p2-null-scalar');
    fxP2.commitFile('src/p2.ts', 'export const p2 = 1;\n', 'feat: p2');
    fxP2.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
    fxP2.logReview({ pass: 1, status: 'clean', converged: true, findings: 5, findings_file: null, outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
    const p2NullSum = readBranchRoundSummary(fxP2.dir, fxP2.env, { base: 'main' })!;
    expect(p2NullSum.evidence.valid).toBe(false);
    expect(p2NullSum.records.at(-1)?.unlocated_blocking).toBe(true);
    expect(p2NullSum.records.at(-1)?.status).toBe('issues_found');

    // Unlocated voice blocker on a clean Step 9 round flips status to issues_found and invalidates evidence at H1
    const fxVb = makeFixture('feat/p2-voice-blocked-clean');
    fxVb.commitFile('src/vb.ts', 'export const vb = 1;\n', 'feat: vb1');
    fxVb.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
    fxVb.logReview({ pass: 1, status: 'issues_found', converged: false, blocking_count: 1, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
    const vbSum1 = readBranchRoundSummary(fxVb.dir, fxVb.env, { base: 'main' })!;
    expect(vbSum1.records.at(-1)?.status).toBe('issues_found');
    expect(vbSum1.records.at(-1)?.unlocated_blocking).toBe(true);
    expect(vbSum1.evidence.valid).toBe(false);

    // Claimed Step 11 voice row with status:'issues_open' and only an outside-diff deferred CRITICAL still fails closed with outsideDiff
    expect(hasUnlocatedVoiceBlocker({
      skill: 'adversarial-review', status: 'issues_open', blocking_count: 1, critical_gaps: 1, findings_open: 1, unresolved: 1,
      findings: [{ id: 'other.ts:1:crit', path: 'other.ts', severity: 'CRITICAL', blocking: true, action: 'deferred', locus: 'outside', scope: 'defer' }],
    }, p => p === 'other.ts')).toBe(true);

    // Missing/tampered findings_file on a clean voice row or without findingsCtx fails closed
    const anonDir = mkTmp('cbc-anon-');
    expect(hasUnlocatedVoiceBlocker({
      skill: 'codex-review', status: 'clean', status_source: 'derived',
      findings_file: path.join(anonDir, 'missing.jsonl'), findings_sha256: '0'.repeat(64),
    }, undefined, { stateRoot: anonDir, cwd: anonDir })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({
      skill: 'codex-review', status: 'clean', status_source: 'derived',
      findings_file: path.join(anonDir, 'missing.jsonl'), findings_sha256: '0'.repeat(64),
    })).toBe(true);
    // action: 'auto-fixed' stays closed (origin/main CLOSED_BLOCKER_TOKENS parity)
    expect(rowOpenBlockers({
      skill: 'review', status: 'clean', findings_open: 0,
      findings: [{ id: 'src/a.ts:1:bug', severity: 'CRITICAL', blocking: true, action: 'auto-fixed' }],
    })).toEqual([]);

    // Pass-1 regressions on hasUnlocatedVoiceBlocker & findingBlocks:
    // non-clean issues_found/findings_total overflow, non-object/array findings, derived CRITICAL blocking:false, severity_tier critical, completed+gate passed
    expect(hasUnlocatedVoiceBlocker({ status: 'issues_found', issues_found: 2, findings: [{ id: 'n1', severity: 'INFORMATIONAL', blocking: false, action: 'noted' }] })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({ status: 'completed', converged: false, issues_found: 2, findings: [] })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({ status: 'issues_found', findings: ['CRITICAL'] })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({ status: 'issues_found', findings: [null] })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({ status: 'issues_open', findings_open: 1, unresolved: 1, issues_open: 1, findings: [[]] })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({
      skill: 'codex-review', status: 'issues_open', status_source: 'derived',
      critical_gaps: 1, findings_open: 1, unresolved: 1, issues_found: 1, findings_total: 1, findings_resolved: 0,
      findings: [{ id: 'crit-noted-1', severity: 'CRITICAL', action: 'noted', blocking: false }],
    })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({
      skill: 'adversarial-review', status: 'issues_found', critical: 1,
      findings: [{ id: 'adv-1', severity: 'CRITICAL', blocking: false, status: 'open' }],
    })).toBe(true);
    expect(rowOpenBlockers({
      skill: 'adversarial-review', status: 'issues_found', critical: 1,
      findings: [{ id: 'tier-crit-1', severity: 'HIGH', severity_tier: 'critical', status: 'open' }],
    })).toEqual(['tier-crit-1']);
    expect(hasUnlocatedVoiceBlocker({ skill: 'adversarial-review', via: 'ship', status: 'completed', gate: 'passed', findings: [] })).toBe(false);
    expect(hasUnlocatedVoiceBlocker({ skill: 'adversarial-review', via: 'ship', status: 'completed', converged: true })).toBe(false);

    // Standalone Step 11 voice row (no Step 9 row) with unlocated blocker fails closed
    const fxSoloV = makeFixture('feat/p2-standalone-voice-unloc');
    fxSoloV.commitFile('src/solo.ts', 'export const solo = 1;\n', 'feat: solo');
    fxSoloV.logReview({ pass: 1, status: 'issues_found', converged: false, issues_found: 2, findings: [{ id: 'n1', severity: 'INFORMATIONAL', blocking: false, action: 'noted' }], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
    const soloSum = readBranchRoundSummary(fxSoloV.dir, fxSoloV.env, { base: 'main' })!;
    expect(soloSum.records.at(-1)?.unlocated_blocking).toBe(true);
    expect(soloSum.evidence.valid).toBe(false);

    // 11i. Bounded-delta negative & changelog tests: untouched main file (src/base.ts), dirty worktree, amended non-ancestor v2, docs-only delta, changelog.d PR
    const fxMainTouch = makeFixture('feat/p2-untouched-main-v1');
    fxMainTouch.commitFile('src/existing.ts', 'export const x = 1;\n', 'feat: existing');
    fxMainTouch.seedDispatchedRound('main', 'p1');
    fxMainTouch.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
    fxMainTouch.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
    fxMainTouch.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
    expect(recordTaskSnapshot(fxMainTouch.dir, fxMainTouch.env, { taskId: 'TASK-UNTOUCHED', base: 'main' }).ok).toBe(true);
    fxMainTouch.git('checkout', '-qb', 'feat/p2-untouched-main-v2');
    expect(recordTaskBranchTransition(fxMainTouch.dir, fxMainTouch.env, { taskId: 'TASK-UNTOUCHED', fromBranch: 'feat/p2-untouched-main-v1', toBranch: 'feat/p2-untouched-main-v2', base: 'main' }).ok).toBe(true);
    fxMainTouch.commitFile('src/base.ts', 'export const base = 2;\n', 'fix: touch pre-existing main file');
    const untouchedEv = evaluateTaskContinuity(fxMainTouch.dir, fxMainTouch.env, { base: 'main' })!;
    expect(untouchedEv.decision.review_action).toBe('targeted_diff_review');
    const untouchedPlan = fxMainTouch.run('gstack-review-plan', ['--base', 'main', '--json']);
    expect(untouchedPlan.status, String(untouchedPlan.stderr)).toBe(0);
    const untouchedJson = JSON.parse(String(untouchedPlan.stdout));
    expect(untouchedJson.continuity_bounded_diff).toBe(false);
    expect(untouchedJson.task_continuity.decision.review_action).toBe('full_review_required');

    // Dirty tracked worktree and amended non-ancestor commit both fail closed to full review
    const fxDirtyAm = makeFixture('feat/p2-dirty-amend-v1');
    fxDirtyAm.commitFile('src/da.ts', 'export const da = 1;\n', 'feat: da');
    fxDirtyAm.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
    fxDirtyAm.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
    fxDirtyAm.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
    expect(recordTaskSnapshot(fxDirtyAm.dir, fxDirtyAm.env, { taskId: 'TASK-DA', base: 'main' }).ok).toBe(true);
    fxDirtyAm.git('checkout', '-qb', 'feat/p2-dirty-amend-v2');
    expect(recordTaskBranchTransition(fxDirtyAm.dir, fxDirtyAm.env, { taskId: 'TASK-DA', fromBranch: 'feat/p2-dirty-amend-v1', toBranch: 'feat/p2-dirty-amend-v2', base: 'main' }).ok).toBe(true);
    fxDirtyAm.commitFile('src/da.ts', 'export const da = 2;\n', 'fix: da2');
    fs.writeFileSync(path.join(fxDirtyAm.dir, 'src/da.ts'), 'export const da = 99;\n');
    const dirtyEv = evaluateTaskContinuity(fxDirtyAm.dir, fxDirtyAm.env, { base: 'main' })!;
    expect(dirtyEv.decision.review_action).toBe('full_review_required');
    fxDirtyAm.git('checkout', '--', 'src/da.ts');
    fxDirtyAm.git('reset', '--soft', 'HEAD~2');
    fxDirtyAm.git('commit', '-m', 'squash: non-ancestor rewrite');
    const amendEv = evaluateTaskContinuity(fxDirtyAm.dir, fxDirtyAm.env, { base: 'main' })!;
    expect(amendEv.decision.review_action).toBe('full_review_required');

    const fxDocDelta = makeFixture('feat/p2-doc-delta-v1');
    fxDocDelta.commitFile('src/code.ts', 'export const c = 1;\n', 'feat: code');
    fxDocDelta.commitFile('docs/note.md', '# Note\n', 'docs: note');
    fxDocDelta.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
    fxDocDelta.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
    fxDocDelta.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
    expect(recordTaskSnapshot(fxDocDelta.dir, fxDocDelta.env, { taskId: 'TASK-DOCDELTA', base: 'main' }).ok).toBe(true);
    fxDocDelta.git('checkout', '-qb', 'feat/p2-doc-delta-v2');
    expect(recordTaskBranchTransition(fxDocDelta.dir, fxDocDelta.env, { taskId: 'TASK-DOCDELTA', fromBranch: 'feat/p2-doc-delta-v1', toBranch: 'feat/p2-doc-delta-v2', base: 'main' }).ok).toBe(true);
    fxDocDelta.commitFile('docs/note.md', '# Note\n\nUpdated prose.\n', 'docs: update');
    const docDeltaPlan = fxDocDelta.run('gstack-review-plan', ['--base', 'main', '--json']);
    expect(docDeltaPlan.status, String(docDeltaPlan.stderr)).toBe(0);
    expect(JSON.parse(String(docDeltaPlan.stdout)).continuity_bounded_diff).toBe(false);

    const fxChg = makeFixture('feat/p2-changelog-v1');
    fxChg.commitFile('src/core.ts', 'export function core(n: number): number { return n + 1; }\n', 'feat: core');
    fxChg.commitFile('changelog.d/feat-p2-changelog.md', '- Added core helper.\n', 'docs: changelog');
    fxChg.seedDispatchedRound('main', 'p1');
    fxChg.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
    fxChg.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
    fxChg.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
    expect(recordTaskSnapshot(fxChg.dir, fxChg.env, { taskId: 'TASK-CHG', base: 'main' }).ok).toBe(true);
    fxChg.git('checkout', '-qb', 'feat/p2-changelog-v2');
    expect(recordTaskBranchTransition(fxChg.dir, fxChg.env, { taskId: 'TASK-CHG', fromBranch: 'feat/p2-changelog-v1', toBranch: 'feat/p2-changelog-v2', base: 'main' }).ok).toBe(true);
    fxChg.commitFile('src/core.ts', 'export function core(n: number): number { return n + 2; }\n', 'fix: core tweak');
    const chgPlan = fxChg.run('gstack-review-plan', ['--base', 'main', '--json']);
    expect(chgPlan.status, String(chgPlan.stderr)).toBe(0);
    const chgJson = JSON.parse(String(chgPlan.stdout));
    expect(chgJson.continuity_bounded_diff).toBe(true);
    expect(chgJson.dispatches.map((d: any) => d.role)).toEqual(['specialist']);
    expect(chgJson.dispatches[0].exclude).toEqual([]);
  }, 180_000);

  test('Case 10e: Submodule ignore=all 160000 gitlink guard, integer voice counts, derived status mismatch, and findings_file hydration', () => {
    // 1. 160000 submodule gitlink bump with .gitmodules ignore=all (and diff.ignoreSubmodules=all) MUST fail closed to full review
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
    fs.writeFileSync(path.join(fxSub.dir, 'src/code.ts'), 'export const code = 2;\n');
    fxSub.git('add', 'src/code.ts');
    fxSub.git('commit', '-qm', 'fix: bump submodule gitlink with 1-line code edit');
    const subEv = evaluateTaskContinuity(fxSub.dir, fxSub.env, { base: 'main' })!;
    expect(subEv.status).toBe('verified_changed');
    expect(subEv.decision.review_action).toBe('full_review_required');
    expect(subEv.decision.verified_diff_base).toBeUndefined();
    const subPlan = fxSub.run('gstack-review-plan', ['--base', 'main', '--json']);
    expect(subPlan.status, String(subPlan.stderr)).toBe(0);
    expect(JSON.parse(String(subPlan.stdout)).continuity_bounded_diff).toBe(false);

    // 2. Fractional counts fail closed, derived status:'completed' never masks mismatch, and findings_file hydrates consistently
    expect(hasUnlocatedVoiceBlocker({ skill: 'adversarial-review', via: 'ship', status: 'clean', findings: 5, findings_fixed: 2.5 })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({ skill: 'adversarial-review', via: 'ship', status: 'clean', informational: 1.5, findings: [] })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({ skill: 'adversarial-review', via: 'ship', status: 'completed', converged: true, status_source: 'derived', findings: [] })).toBe(true);

    const hydDir = mkTmp('cbc-hyd-');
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
    // Hybrid row (findings_file + inline findings) fails closed
    expect(hasUnlocatedVoiceBlocker({
      skill: 'codex-review', status: 'clean', status_source: 'derived',
      findings: [{ id: 'src/a.ts:1:nit', severity: 'INFORMATIONAL', blocking: false, action: 'noted' }],
      findings_file: validFile, findings_sha256: validSha,
    }, undefined, { stateRoot: hydDir, cwd: hydDir })).toBe(true);

    // 3. Dispatch continuity verification tolerates untracked wtree cache files (.DS_Store, __pycache__, .bun/) and fails closed on non-cache untracked/tracked changes
    const mkBoundedBranch = (slug: string, taskId: string) => {
      const fx = makeFixture(`feat/${slug}-v1`);
      fx.commitFile('src/cache-ok.ts', 'export const ok = 1;\n', 'feat: cache ok');
      fx.seedDispatchedRound('main', 'p1');
      fx.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
      const snap = fx.head();
      const mainBase = fx.git('merge-base', 'origin/main', 'HEAD');
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId, base: 'main' }).ok).toBe(true);
      fx.git('checkout', '-qb', `feat/${slug}-v2`);
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId, fromBranch: `feat/${slug}-v1`, toBranch: `feat/${slug}-v2`, base: 'main' }).ok).toBe(true);
      fx.commitFile('src/cache-ok.ts', 'export const ok = 2;\n', 'fix: bounded edit');
      return { fx, snap, mainBase };
    };
    const bCache = mkBoundedBranch('disp-cache', 'TASK-CACHE');
    fs.writeFileSync(path.join(bCache.fx.dir, '.DS_Store'), 'finder');
    fs.mkdirSync(path.join(bCache.fx.dir, '__pycache__'), { recursive: true });
    fs.writeFileSync(path.join(bCache.fx.dir, '__pycache__', 'mod.pyc'), 'pyc');
    fs.mkdirSync(path.join(bCache.fx.dir, '.bun'), { recursive: true });
    fs.writeFileSync(path.join(bCache.fx.dir, '.bun', 'cache.bin'), 'bun');
    const outCache = mkTmp('cbc-disp-cache-');
    const dCache = bCache.fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p2', '--out', outCache, '--', '--base', 'main']);
    expect(dCache.status, String(dCache.stderr)).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(outCache, 'pass-manifest.json'), 'utf8')).diff_base).toBe(bCache.snap);

    // Bare .pyc outside __pycache__/ fails closed to full merge-base
    const bPyc = mkBoundedBranch('disp-pyc', 'TASK-PYC');
    fs.writeFileSync(path.join(bPyc.fx.dir, 'src/stray.pyc'), 'pyc');
    const outPyc = mkTmp('cbc-disp-pyc-');
    const dPyc = bPyc.fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p2', '--out', outPyc, '--', '--base', 'main']);
    expect(dPyc.status, String(dPyc.stderr)).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(outPyc, 'pass-manifest.json'), 'utf8')).diff_base).toBe(bPyc.mainBase);

    // Tracked modification fails closed to full merge-base
    const bDirty = mkBoundedBranch('disp-dirty', 'TASK-DIRTY');
    fs.writeFileSync(path.join(bDirty.fx.dir, 'src/cache-ok.ts'), 'export const ok = 3;\n');
    const outDirty = mkTmp('cbc-disp-dirty-');
    const dDirty = bDirty.fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p2', '--out', outDirty, '--', '--base', 'main']);
    expect(dDirty.status, String(dDirty.stderr)).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(outDirty, 'pass-manifest.json'), 'utf8')).diff_base).toBe(bDirty.mainBase);
  }, 120_000);

  test('Case 10f: Voice noted-info mask, hybrid scalar findings_file, plan/dispatch cleanliness parity, merge-base parity, and 80/81-line boundary', () => {
    // 1. Non-clean Step 11 voice row with only closed non-blocking note cannot mask unresolved/findings_open/issues_open>0
    expect(hasUnlocatedVoiceBlocker({
      skill: 'codex-review', status: 'issues_open', converged: false, unresolved: 1, findings_open: 1, issues_open: 1,
      findings: [{ id: 'nit-1', severity: 'INFORMATIONAL', blocking: false, action: 'noted' }],
    })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({
      skill: 'codex-review', status: 'issues_open', converged: false, unresolved: 1, findings_open: 1, issues_open: 1,
      findings: [{ id: 'nit-2', severity: 'INFORMATIONAL', blocking: false, action: 'deferred' }],
    })).toBe(true);
    const fxNote = makeFixture('feat/voice-note-mask-v1');
    fxNote.commitFile('src/v.ts', 'export const v = 1;\n', 'feat: v');
    fxNote.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
    fxNote.logReview({
      pass: 1, status: 'issues_open', converged: false, unresolved: 1, findings_open: 1, issues_open: 1,
      findings: [{ id: 'nit-1', severity: 'INFORMATIONAL', blocking: false, action: 'noted' }],
      outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic',
    }, 'codex-review');
    expect(recordTaskSnapshot(fxNote.dir, fxNote.env, { taskId: 'TASK-NOTE-MASK', base: 'main' }).ok).toBe(true);
    fxNote.git('checkout', '-qb', 'feat/voice-note-mask-v2');
    expect(recordTaskBranchTransition(fxNote.dir, fxNote.env, { taskId: 'TASK-NOTE-MASK', fromBranch: 'feat/voice-note-mask-v1', toBranch: 'feat/voice-note-mask-v2', base: 'main' }).ok).toBe(true);
    fxNote.commitFile('src/v.ts', 'export const v = 2;\n', 'fix: v');
    const evNote = evaluateTaskContinuity(fxNote.dir, fxNote.env, { base: 'main' })!;
    expect(evNote.carried_history?.unlocated_blocking).toBe(true);
    expect(evNote.active_holds.blocking_ship).toBe(true);
    expect(evNote.decision.review_action).toBe('full_review_required');
    expect(unresolvedCapStopAt(fxNote.dir, fxNote.env, { head: fxNote.head(), tree: fxNote.tree(), base: 'main' }).blocked).toBe(true);

    // 2. Hybrid derived voice row with findings_file + scalar/corrupt inline findings fails closed
    const hybDir = mkTmp('cbc-hyb-');
    const emptyFile = path.join(hybDir, 'empty.jsonl');
    fs.writeFileSync(emptyFile, '');
    const emptySha = createHash('sha256').update('').digest('hex');
    expect(hasUnlocatedVoiceBlocker({
      skill: 'codex-review', status: 'clean', status_source: 'derived',
      findings: 5, findings_file: emptyFile, findings_sha256: emptySha,
    }, undefined, { stateRoot: hybDir, cwd: hybDir })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({
      skill: 'codex-review', status: 'clean', status_source: 'derived',
      findings: 'corrupt', findings_file: emptyFile, findings_sha256: emptySha,
    }, undefined, { stateRoot: hybDir, cwd: hybDir })).toBe(true);

    // 3. Plan/dispatch cleanliness parity: MM staged-then-reverted index and dirty/untracked submodule expand cleanly without exit-1 crash
    const mkCleanPair = (slug: string, taskId: string) => {
      const fx = makeFixture(`feat/${slug}-v1`);
      fx.commitFile('src/p.ts', 'export const p = 1;\n', 'feat: p');
      fx.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
      const mainBase = fx.git('merge-base', 'origin/main', 'HEAD');
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId, base: 'main' }).ok).toBe(true);
      fx.git('checkout', '-qb', `feat/${slug}-v2`);
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId, fromBranch: `feat/${slug}-v1`, toBranch: `feat/${slug}-v2`, base: 'main' }).ok).toBe(true);
      fx.commitFile('src/p.ts', 'export const p = 2;\n', 'fix: p2');
      return { fx, mainBase };
    };
    const mm = mkCleanPair('mm-idx', 'TASK-MM');
    expect(isCleanWorktreeForContinuity(mm.fx.dir)).toBe(true);
    fs.writeFileSync(path.join(mm.fx.dir, 'src/p.ts'), 'export const p = 99;\n');
    mm.fx.git('add', 'src/p.ts');
    fs.writeFileSync(path.join(mm.fx.dir, 'src/p.ts'), 'export const p = 2;\n');
    expect(isCleanWorktreeForContinuity(mm.fx.dir)).toBe(false);
    const mmPlan = mm.fx.run('gstack-review-plan', ['--base', 'main', '--json']);
    expect(mmPlan.status, String(mmPlan.stderr)).toBe(0);
    expect(JSON.parse(String(mmPlan.stdout)).continuity_bounded_diff).toBe(false);
    const mmOut = mkTmp('cbc-mm-');
    const mmDisp = mm.fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p2', '--out', mmOut, '--', '--base', 'main']);
    expect(mmDisp.status, String(mmDisp.stderr)).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(mmOut, 'pass-manifest.json'), 'utf8')).diff_base).toBe(mm.mainBase);

    const subDirty = makeFixture('feat/sub-untr-v1');
    const subRepo = mkTmp('cbc-sub-untr-');
    const runSub = (...args: string[]) => {
      const r = spawnSync('git', args, { cwd: subRepo, encoding: 'utf8', timeout: 15_000 });
      if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
      return String(r.stdout ?? '').trim();
    };
    runSub('init', '-q', '-b', 'main');
    runSub('config', 'user.email', 'test@example.com');
    runSub('config', 'user.name', 'Test');
    fs.writeFileSync(path.join(subRepo, 'a.txt'), 'v1\n');
    runSub('add', 'a.txt');
    runSub('commit', '-qm', 'sub v1');
    const subHead = runSub('rev-parse', 'HEAD');
    subDirty.git('checkout', 'main');
    subDirty.commitFile('.gitmodules', `[submodule "vendor/sub"]\n\tpath = vendor/sub\n\turl = ${subRepo}\n\tignore = all\n`, 'chore: add submodule');
    subDirty.git('update-index', '--add', '--cacheinfo', `160000,${subHead},vendor/sub`);
    subDirty.git('commit', '-qm', 'chore: pin submodule');
    subDirty.git('push', '-q', 'origin', 'main');
    subDirty.git('checkout', 'feat/sub-untr-v1');
    subDirty.git('merge', '-q', '--no-edit', 'main');
    const subMainBase = subDirty.git('merge-base', 'origin/main', 'HEAD');
    fs.cpSync(subRepo, path.join(subDirty.dir, 'vendor/sub'), { recursive: true });
    subDirty.commitFile('src/s.ts', 'export const s = 1;\n', 'feat: s');
    subDirty.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
    subDirty.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
    subDirty.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
    expect(recordTaskSnapshot(subDirty.dir, subDirty.env, { taskId: 'TASK-SUB-UNTR', base: 'main' }).ok).toBe(true);
    subDirty.git('checkout', '-qb', 'feat/sub-untr-v2');
    expect(recordTaskBranchTransition(subDirty.dir, subDirty.env, { taskId: 'TASK-SUB-UNTR', fromBranch: 'feat/sub-untr-v1', toBranch: 'feat/sub-untr-v2', base: 'main' }).ok).toBe(true);
    subDirty.commitFile('src/s.ts', 'export const s = 2;\n', 'fix: s2');
    fs.writeFileSync(path.join(subDirty.dir, 'vendor/sub/untracked.txt'), 'dirty\n');
    expect(isCleanWorktreeForContinuity(subDirty.dir)).toBe(false);
    const subDirtyPlan = subDirty.run('gstack-review-plan', ['--base', 'main', '--json']);
    expect(subDirtyPlan.status, String(subDirtyPlan.stderr)).toBe(0);
    expect(JSON.parse(String(subDirtyPlan.stdout)).continuity_bounded_diff).toBe(false);
    const subDirtyOut = mkTmp('cbc-sub-dirty-');
    const subDirtyDisp = subDirty.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p2', '--out', subDirtyOut, '--', '--base', 'main']);
    expect(subDirtyDisp.status, String(subDirtyDisp.stderr)).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(subDirtyOut, 'pass-manifest.json'), 'utf8')).diff_base).toBe(subMainBase);

    // 4. Merge-base parity across continuity, plan, and dispatch: M1 (refs/heads/main) -> M2 (origin/main) -> H1 -> H2 never skips M1..M2
    const fxMb = makeFixture('feat/mb-div-v1');
    fxMb.git('checkout', 'main');
    const m1 = fxMb.head();
    const unrevLines = Array.from({ length: 100 }, (_, i) => `export const u${i} = ${i};`).join('\n') + '\n';
    fxMb.commitFile('src/unreviewed.ts', unrevLines, 'feat: unreviewed upstream');
    const m2 = fxMb.head();
    fxMb.git('push', '-q', 'origin', 'main');
    fxMb.git('reset', '--hard', m1); // refs/heads/main at M1 while refs/remotes/origin/main stays at M2
    fxMb.git('checkout', '-qb', 'feat/mb-orig', m2);
    fxMb.commitFile('src/app.ts', 'export const app = 1;\n', 'feat: app');
    fxMb.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
    fxMb.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
    fxMb.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
    expect(recordTaskSnapshot(fxMb.dir, fxMb.env, { taskId: 'TASK-MB-DIV', base: 'main' }).ok).toBe(true);
    fxMb.git('checkout', '-qb', 'feat/mb-ren');
    expect(recordTaskBranchTransition(fxMb.dir, fxMb.env, { taskId: 'TASK-MB-DIV', fromBranch: 'feat/mb-orig', toBranch: 'feat/mb-ren', base: 'main' }).ok).toBe(true);
    fxMb.commitFile('src/app.ts', 'export const app = 2;\n', 'fix: app');
    const mbPlanRef = fxMb.run('gstack-review-plan', ['--base', 'refs/heads/main', '--json']);
    expect(mbPlanRef.status, String(mbPlanRef.stderr)).toBe(0);
    const mbPlanRefJson = JSON.parse(String(mbPlanRef.stdout));
    expect(mbPlanRefJson.continuity_bounded_diff).toBe(false);
    expect(mbPlanRefJson.task_continuity.decision.review_action).toBe('full_review_required');
    const mbOutRef = mkTmp('cbc-mb-ref-');
    const mbDispRef = fxMb.run('gstack-review-dispatch', ['pass', '--base', 'refs/heads/main', '--pass', 'p2', '--out', mbOutRef, '--', '--base', 'refs/heads/main']);
    expect(mbDispRef.status, String(mbDispRef.stderr)).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(mbOutRef, 'pass-manifest.json'), 'utf8')).diff_base).toBe(m1);

    // Without origin remote (stale refs/remotes/origin/main at M2), --base main also resolves M1 and expands to full review
    const fxNoOrig = makeFixture('feat/no-orig-v1');
    fxNoOrig.git('checkout', 'main');
    const m1b = fxNoOrig.head();
    fxNoOrig.commitFile('src/unreviewed.ts', unrevLines, 'feat: unreviewed upstream');
    const m2b = fxNoOrig.head();
    fxNoOrig.git('push', '-q', 'origin', 'main');
    fxNoOrig.git('reset', '--hard', m1b);
    fxNoOrig.git('checkout', '-qb', 'feat/no-orig-a', m2b);
    fxNoOrig.commitFile('src/app.ts', 'export const app = 1;\n', 'feat: app');
    fxNoOrig.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
    fxNoOrig.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
    fxNoOrig.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
    expect(recordTaskSnapshot(fxNoOrig.dir, fxNoOrig.env, { taskId: 'TASK-NO-ORIG', base: 'main' }).ok).toBe(true);
    fxNoOrig.git('checkout', '-qb', 'feat/no-orig-b');
    expect(recordTaskBranchTransition(fxNoOrig.dir, fxNoOrig.env, { taskId: 'TASK-NO-ORIG', fromBranch: 'feat/no-orig-a', toBranch: 'feat/no-orig-b', base: 'main' }).ok).toBe(true);
    fxNoOrig.commitFile('src/app.ts', 'export const app = 2;\n', 'fix: app');
    fxNoOrig.git('remote', 'remove', 'origin');
    fxNoOrig.git('update-ref', 'refs/remotes/origin/main', m2b);
    const noOrigPlan = fxNoOrig.run('gstack-review-plan', ['--base', 'main', '--json']);
    expect(noOrigPlan.status, String(noOrigPlan.stderr)).toBe(0);
    const noOrigJson = JSON.parse(String(noOrigPlan.stdout));
    expect(noOrigJson.continuity_bounded_diff).toBe(false);
    expect(noOrigJson.task_continuity.decision.review_action).toBe('full_review_required');
    const noOrigOut = mkTmp('cbc-no-orig-');
    const noOrigDisp = fxNoOrig.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p2', '--out', noOrigOut, '--', '--base', 'main']);
    expect(noOrigDisp.status, String(noOrigDisp.stderr)).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(noOrigOut, 'pass-manifest.json'), 'utf8')).diff_base).toBe(m1b);

    // 5. Exact 80-line allowed vs 81-line rejected boundary in verifiedDiffBase
    const runLineBoundary = (n: number) => {
      const fx = makeFixture(`feat/bound-${n}-v1`);
      fx.commitFile('src/b.ts', 'export const b0 = 0;\n', 'feat: b0');
      fx.seedDispatchedRound('main', 'p1');
      fx.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
      const snapHead = fx.head();
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: `TASK-BND-${n}`, base: 'main' }).ok).toBe(true);
      fx.git('checkout', '-qb', `feat/bound-${n}-v2`);
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: `TASK-BND-${n}`, fromBranch: `feat/bound-${n}-v1`, toBranch: `feat/bound-${n}-v2`, base: 'main' }).ok).toBe(true);
      const extra = Array.from({ length: n }, (_, i) => `export const l${i} = ${i};`).join('\n') + '\n';
      fx.commitFile('src/b.ts', 'export const b0 = 0;\n' + extra, `fix: add ${n} lines`);
      return { ev: evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!, snapHead };
    };
    const b80 = runLineBoundary(80);
    expect(b80.ev.decision.review_action).toBe('targeted_diff_review');
    expect(b80.ev.decision.verified_diff_base).toBe(b80.snapHead);
    const b81 = runLineBoundary(81);
    expect(b81.ev.decision.review_action).toBe('full_review_required');
    expect(b81.ev.decision.verified_diff_base).toBeUndefined();

    // 6. Target-branch standalone voice failure (unlocated blocker or stopped run) logged at snap.tree before bounded edit blocks narrowing without deadlocking later clean certification
    for (const [slug, voiceRow] of [
      ['tgt-unlv', { status: 'issues_found', converged: false, issues_found: 1, critical: 1, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }],
      ['tgt-stop', { status: 'stopped', completed: false, converged: false, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }],
    ] as const) {
      const fx = makeFixture(`feat/${slug}-v1`);
      fx.commitFile('src/t.ts', 'export const t = 1;\n', 'feat: t1');
      fx.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
      const mainBase = fx.git('merge-base', 'origin/main', 'HEAD');
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: `TASK-${slug.toUpperCase()}`, base: 'main' }).ok).toBe(true);
      fx.git('checkout', '-qb', `feat/${slug}-v2`);
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: `TASK-${slug.toUpperCase()}`, fromBranch: `feat/${slug}-v1`, toBranch: `feat/${slug}-v2`, base: 'main' }).ok).toBe(true);
      fx.logReview(voiceRow, 'codex-review');
      fx.commitFile('src/t.ts', 'export const t = 2;\n', 'fix: surgical v2');
      const ev = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
      expect(ev.decision.review_action).toBe('full_review_required');
      expect(ev.decision.verified_diff_base).toBeUndefined();
      expect(ev.decision.ship_allowed).toBe(false);
      expect(readBranchRoundSummary(fx.dir, fx.env, { base: 'main' })?.evidence.valid).toBe(false);
      const pl = fx.run('gstack-review-plan', ['--base', 'main', '--json']);
      expect(pl.status, String(pl.stderr)).toBe(0);
      expect(JSON.parse(String(pl.stdout)).continuity_bounded_diff).toBe(false);
      const outDir = mkTmp(`cbc-${slug}-`);
      const dp = fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p2', '--out', outDir, '--', '--base', 'main']);
      expect(dp.status, String(dp.stderr)).toBe(0);
      expect(JSON.parse(fs.readFileSync(path.join(outDir, 'pass-manifest.json'), 'utf8')).diff_base).toBe(mainBase);
      // After a clean review at v2, shipping is unblocked (no permanent deadlock)
      fx.logReview({ pass: 2, status: 'clean', converged: true, findings: [] });
      const evCleared = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
      expect(evCleared.active_holds.blocking_ship).toBe(false);
      expect(unresolvedCapStopAt(fx.dir, fx.env, { head: fx.head(), tree: fx.tree(), base: 'main' }).blocked).toBe(false);
    }

    // 7. Regressions: owner-ruled target-branch voice blocker never deadlocks verified_unchanged or verified_changed,
    //    and clean read_only at cap or clean scoped review at H2/T2 never deadlocks TASK_CONTINUITY_HOLD
    // 7a. verified_unchanged + target-branch codex-review located blocker ruled via gstack-approvals rule at snap.head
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

    // 7b. verified_changed after ruling target-branch located voice blocker at H1 does not deadlock ship and conservatively requires full review once target branch has review activity
    fxRuledUnch.commitFile('src/r.ts', 'export const r = 2;\n', 'fix: r2');
    const evRuledChg = evaluateTaskContinuity(fxRuledUnch.dir, fxRuledUnch.env, { base: 'main' })!;
    expect(evRuledChg.status).toBe('verified_changed');
    expect(evRuledChg.active_holds.blocking_ship).toBe(false);
    expect(evRuledChg.decision.review_action).toBe('full_review_required');
    expect(evRuledChg.decision.verified_diff_base).toBeUndefined();
    expect(unresolvedCapStopAt(fxRuledUnch.dir, fxRuledUnch.env, { head: fxRuledUnch.head(), tree: fxRuledUnch.tree(), base: 'main' }).blocked).toBe(false);

    // 7c. verified_changed fixed at H2/T2 and certified via Captain-authorized read_only verification at fixed2 cap clears shipping
    const fxRoCap = makeFixture('feat/ro-cap-v1');
    const roCapEnv = { ...fxRoCap.env, GSTACK_REVIEW_CAP_MODE: 'fixed2' };
    fxRoCap.commitFile('src/c.ts', 'export const c = 1;\n', 'feat: c1');
    fxRoCap.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
    fxRoCap.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
    fxRoCap.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
    expect(recordTaskSnapshot(fxRoCap.dir, roCapEnv, { taskId: 'TASK-RO-CAP', base: 'main' }).ok).toBe(true);
    fxRoCap.git('checkout', '-qb', 'feat/ro-cap-v2');
    expect(recordTaskBranchTransition(fxRoCap.dir, roCapEnv, { taskId: 'TASK-RO-CAP', fromBranch: 'feat/ro-cap-v1', toBranch: 'feat/ro-cap-v2', base: 'main' }).ok).toBe(true);
    fxRoCap.logReview({ status: 'issues_found', converged: false, issues_found: 1, critical: 1, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
    fxRoCap.commitFile('src/c.ts', 'export const c = 2;\n', 'fix: c2');
    const h2Ro = fxRoCap.head();
    const roAppr = fxRoCap.run('gstack-approvals', ['add', '--ask', 'authorize read-only verify', '--words', 'approved read-only', '--by', 'maintainer-alice', '--scope', `read_only_review ${h2Ro}`], roCapEnv);
    expect(roAppr.status, String(roAppr.stderr)).toBe(0);
    fxRoCap.logReview({ pass: 2, status: 'clean', converged: true, findings: [], read_only: true });
    const evRoCap = evaluateTaskContinuity(fxRoCap.dir, roCapEnv, { base: 'main' })!;
    expect(evRoCap.status).toBe('verified_changed');
    expect(evRoCap.active_holds.blocking_ship).toBe(false);
    expect(unresolvedCapStopAt(fxRoCap.dir, roCapEnv, { head: h2Ro, tree: fxRoCap.tree(), base: 'main' }).blocked).toBe(false);

    // 7d. verified_changed fixed at H2/T2 and certified via clean scoped review clears shipping
    const fxScoped = makeFixture('feat/scoped-clr-v1');
    fxScoped.commitFile('src/sc.ts', 'export const sc = 1;\n', 'feat: sc1');
    fxScoped.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
    fxScoped.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
    fxScoped.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
    expect(recordTaskSnapshot(fxScoped.dir, fxScoped.env, { taskId: 'TASK-SCOPED-CLR', base: 'main' }).ok).toBe(true);
    fxScoped.git('checkout', '-qb', 'feat/scoped-clr-v2');
    expect(recordTaskBranchTransition(fxScoped.dir, fxScoped.env, { taskId: 'TASK-SCOPED-CLR', fromBranch: 'feat/scoped-clr-v1', toBranch: 'feat/scoped-clr-v2', base: 'main' }).ok).toBe(true);
    fxScoped.logReview({ status: 'issues_found', converged: false, issues_found: 1, critical: 1, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
    fxScoped.commitFile('src/sc.ts', 'export const sc = 2;\n', 'fix: sc2');
    fxScoped.logReview({ pass: 2, scope: 'scoped', status: 'clean', converged: true, findings: [] });
    const evScoped = evaluateTaskContinuity(fxScoped.dir, fxScoped.env, { base: 'main' })!;
    expect(evScoped.status).toBe('verified_changed');
    expect(evScoped.active_holds.blocking_ship).toBe(false);
    expect(unresolvedCapStopAt(fxScoped.dir, fxScoped.env, { head: fxScoped.head(), tree: fxScoped.tree(), base: 'main' }).blocked).toBe(false);

  }, 180_000);

  test('Case 10g: Pristine-target-branch invariant blocks narrowing on located snap.tree voice blockers, intermediate H2/T2 failures, read_only/scoped/voice overrides, and corrupt/symlink logs', () => {
    // 8. Unruled located target-branch voice blockers at snap.tree before bounded edit to another file block narrowing
    const mkEngineParser = (slug: string) => {
      const fx = makeFixture(`feat/${slug}-v1`);
      fx.commitFile('src/engine.ts', 'export const engine = 1;\n', 'feat: engine');
      fx.commitFile('src/parser.ts', 'export const parser = 1;\n', 'feat: parser');
      fx.seedDispatchedRound('main', 'p1');
      fx.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
      const mainBase = fx.git('merge-base', 'origin/main', 'HEAD');
      const snapHead = fx.head();
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: `TASK-${slug.toUpperCase()}`, base: 'main' }).ok).toBe(true);
      fx.git('checkout', '-qb', `feat/${slug}-v2`);
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: `TASK-${slug.toUpperCase()}`, fromBranch: `feat/${slug}-v1`, toBranch: `feat/${slug}-v2`, base: 'main' }).ok).toBe(true);
      return { fx, mainBase, snapHead };
    };
    const assertFullUnnarrowed = (fx: ReturnType<typeof makeFixture>, mainBase: string, tag: string) => {
      const ev = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
      expect(ev.decision.review_action).toBe('full_review_required');
      expect(ev.decision.verified_diff_base).toBeUndefined();
      const pl = fx.run('gstack-review-plan', ['--base', 'main', '--json']);
      expect(pl.status, String(pl.stderr)).toBe(0);
      expect(JSON.parse(String(pl.stdout)).continuity_bounded_diff).toBe(false);
      const outDir = mkTmp(`cbc-${tag}-`);
      const dp = fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p2', '--out', outDir, '--', '--base', 'main']);
      expect(dp.status, String(dp.stderr)).toBe(0);
      expect(JSON.parse(fs.readFileSync(path.join(outDir, 'pass-manifest.json'), 'utf8')).diff_base).toBe(mainBase);
    };
    // 8a. non-standalone adversarial-review without source/pass logging open CRITICAL on engine.ts at snap.tree
    {
      const { fx, mainBase } = mkEngineParser('loc-ns-adv');
      fx.logReview({
        status: 'issues_found', converged: false, issues_found: 1, critical: 1,
        findings: [{ id: 'src/engine.ts:1:race', file: 'src/engine.ts', line: 1, fingerprint: 'src/engine.ts:1:race', severity: 'CRITICAL', summary: 'race', blocking: true, action: 'open' }],
      }, 'adversarial-review');
      fx.commitFile('src/parser.ts', 'export const parser = 2;\n', 'fix: parser');
      assertFullUnnarrowed(fx, mainBase, 'loc-ns-adv');
    }
    // 8b. codex-review pass 1 open CRITICAL on engine.ts followed by clean adversarial-review pass 2 at snap.tree
    {
      const { fx, mainBase } = mkEngineParser('loc-codex-then-clean');
      fx.logReview({
        pass: 1, status: 'issues_found', converged: false, issues_found: 1, critical: 1,
        findings: [{ id: 'src/engine.ts:1:race', file: 'src/engine.ts', line: 1, fingerprint: 'src/engine.ts:1:race', severity: 'CRITICAL', summary: 'race', blocking: true, action: 'open' }],
        outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic',
      }, 'codex-review');
      fx.logReview({ pass: 2, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
      fx.commitFile('src/parser.ts', 'export const parser = 2;\n', 'fix: parser');
      assertFullUnnarrowed(fx, mainBase, 'loc-codex-clean');
    }

    // 9. Target-branch failures at intermediate commit H2/T2 strictly between snap.head (H1/T1) and rev.head (H3/T3) block narrowing
    // 9a. non-standalone adversarial-review unlocated blocker at H2/T2
    {
      const { fx, mainBase } = mkEngineParser('mid-ns-unloc');
      fx.commitFile('src/parser.ts', 'export const parser = 2;\n', 'fix: parser h2');
      fx.logReview({ status: 'issues_found', converged: false, blocking_count: 1, issues_found: 0, critical: 0, findings: [] }, 'adversarial-review');
      fx.commitFile('src/parser.ts', 'export const parser = 3;\n', 'fix: parser h3');
      assertFullUnnarrowed(fx, mainBase, 'mid-ns-unloc');
    }
    // 9b. non-standalone adversarial-review located CRITICAL on untouched engine.ts at H2/T2
    {
      const { fx, mainBase } = mkEngineParser('mid-ns-loc');
      fx.commitFile('src/parser.ts', 'export const parser = 2;\n', 'fix: parser h2');
      fx.logReview({
        status: 'issues_found', converged: false, issues_found: 1, critical: 1,
        findings: [{ id: 'src/engine.ts:1:overflow', file: 'src/engine.ts', line: 1, fingerprint: 'src/engine.ts:1:overflow', severity: 'CRITICAL', summary: 'overflow', blocking: true, action: 'open' }],
      }, 'adversarial-review');
      fx.commitFile('src/parser.ts', 'export const parser = 3;\n', 'fix: parser h3');
      assertFullUnnarrowed(fx, mainBase, 'mid-ns-loc');
    }
    // 9c. read_only stopped ledger record with unlocated_blocking=true at H2/T2
    {
      const { fx, mainBase } = mkEngineParser('mid-ro-stop');
      fx.commitFile('src/parser.ts', 'export const parser = 2;\n', 'fix: parser h2');
      const loc = branchRoundsPath(fx.dir, fx.env);
      fs.mkdirSync(path.dirname(loc.file), { recursive: true });
      fs.writeFileSync(loc.file, JSON.stringify({
        v: 1, branch: loc.branch, slug: loc.slug, updated_at: new Date().toISOString(),
        rounds: [{
          id: 'ro-stop-h2', round_kind: 'full', source: 'review-log', read_only: true,
          head: fx.head(), tree: fx.tree(), started_at: new Date().toISOString(), completed_at: new Date().toISOString(),
          status: 'stopped', blocking_open: [], unlocated_blocking: true, evidence_paths: [loc.file],
        }],
        stops: [],
      }, null, 2) + '\n');
      fx.commitFile('src/parser.ts', 'export const parser = 3;\n', 'fix: parser h3');
      assertFullUnnarrowed(fx, mainBase, 'mid-ro-stop');
    }
    // 9d. standalone codex-review unlocated blocker at H2/T2
    {
      const { fx, mainBase } = mkEngineParser('mid-codex-unloc');
      fx.commitFile('src/parser.ts', 'export const parser = 2;\n', 'fix: parser h2');
      fx.logReview({ status: 'issues_found', converged: false, issues_found: 1, critical: 1, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
      fx.commitFile('src/parser.ts', 'export const parser = 3;\n', 'fix: parser h3');
      const ev = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
      expect(ev.decision.review_action).toBe('full_review_required');
      expect(ev.decision.verified_diff_base).toBeUndefined();
      const pl = fx.run('gstack-review-plan', ['--base', 'main', '--json']);
      expect(pl.status, String(pl.stderr)).toBe(0);
      expect(JSON.parse(String(pl.stdout)).continuity_bounded_diff).toBe(false);
    }

    // 10. Clean read_only, scoped, or standalone codex-review at H2/T2 after snap.tree voice blocker never unlocks bounded narrowing
    for (const [slug, mode] of [['ev-ro', 'read_only'], ['ev-scoped', 'scoped'], ['ev-voice', 'codex']] as const) {
      const { fx, mainBase } = mkEngineParser(slug);
      fx.logReview({ status: 'issues_found', converged: false, blocking_count: 1, issues_found: 0, critical: 0, findings: [] }, 'adversarial-review');
      fx.commitFile('src/parser.ts', 'export const parser = 2;\n', 'fix: parser h2');
      if (mode === 'read_only') {
        const loc = branchRoundsPath(fx.dir, fx.env);
        fs.mkdirSync(path.dirname(loc.file), { recursive: true });
        fs.writeFileSync(loc.file, JSON.stringify({
          v: 1, branch: loc.branch, slug: loc.slug, updated_at: new Date().toISOString(),
          rounds: [{
            id: 'ro-clean-h2', round_kind: 'full', source: 'review-log', read_only: true,
            head: fx.head(), tree: fx.tree(), started_at: new Date().toISOString(), completed_at: new Date().toISOString(),
            status: 'clean', blocking_open: [], evidence_paths: [loc.file],
          }],
          stops: [],
        }, null, 2) + '\n');
        assertFullUnnarrowed(fx, mainBase, slug);
      } else if (mode === 'scoped') {
        fx.logReview({ pass: 2, scope: 'scoped', status: 'clean', converged: true, findings: [] });
        const ev = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
        expect(ev.decision.review_action).toBe('full_review_required');
        expect(ev.decision.verified_diff_base).toBeUndefined();
      } else {
        fx.logReview({ pass: 2, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
        const ev = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
        expect(ev.decision.review_action).toBe('full_review_required');
        expect(ev.decision.verified_diff_base).toBeUndefined();
      }
    }

    // 11. Pristine-target-branch isolation: non-review skills allow narrowing; malformed/symlink target review logs fail closed
    {
      const { fx, snapHead } = mkEngineParser('nonrev-ok');
      const loc = branchRoundsPath(fx.dir, fx.env);
      fs.mkdirSync(path.dirname(loc.reviewLog), { recursive: true });
      fs.appendFileSync(loc.reviewLog, JSON.stringify({ skill: 'plan-eng-review', status: 'clean', commit: fx.head(), timestamp: new Date().toISOString() }) + '\n');
      fx.commitFile('src/parser.ts', 'export const parser = 2;\n', 'fix: parser');
      const ev = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
      expect(ev.decision.review_action).toBe('targeted_diff_review');
      expect(ev.decision.verified_diff_base).toBe(snapHead);
    }
    {
      const { fx, mainBase } = mkEngineParser('corrupt-log');
      const loc = branchRoundsPath(fx.dir, fx.env);
      fs.mkdirSync(path.dirname(loc.reviewLog), { recursive: true });
      fs.writeFileSync(loc.reviewLog, '{not valid json\n');
      fx.commitFile('src/parser.ts', 'export const parser = 2;\n', 'fix: parser');
      assertFullUnnarrowed(fx, mainBase, 'corrupt-log');
    }
    {
      const { fx, mainBase } = mkEngineParser('symlink-log');
      const loc = branchRoundsPath(fx.dir, fx.env);
      fs.mkdirSync(path.dirname(loc.reviewLog), { recursive: true });
      const outside = path.join(mkTmp('cbc-sym-outside-'), 'ext.jsonl');
      fs.writeFileSync(outside, '');
      fs.symlinkSync(outside, loc.reviewLog);
      fx.commitFile('src/parser.ts', 'export const parser = 2;\n', 'fix: parser');
      assertFullUnnarrowed(fx, mainBase, 'symlink-log');
    }
  }, 180_000);

  test('Case 10h: gate=fail unlocated blocker, predecessor base coverage, rounds cap parity, dispatch TOCTOU pinning, and v1 diff_sha256 upgrade compat', () => {
    // 1. gate: "fail" / "failed" voice rows must fail closed in hasUnlocatedVoiceBlocker, classifyReviewLogRowStatus, and evaluateTaskContinuity
    const failedGateRows: Array<Record<string, any>> = [
      { skill: 'codex-review', via: 'ship', status: 'completed', gate: 'fail', completed: true, converged: false, findings: [] },
      { skill: 'codex-review', via: 'ship', status: 'completed', gate: 'fail', completed: true, converged: true, findings: [] },
      { skill: 'adversarial-review', via: 'ship', phase: 'structured', status: 'completed', gate: 'fail', completed: true, converged: false },
      { skill: 'adversarial-review', via: 'ship', phase: 'structured', status: 'completed', gate: 'fail', completed: true, converged: true, findings: [{ fingerprint: 'a.ts:1:nit', severity: 'Low', blocking: false, action: 'noted' }] },
      { skill: 'codex-review', via: 'ship', status: 'clean', gate: 'failed', completed: true, converged: true, findings: [] },
    ];
    for (const row of failedGateRows) {
      expect(hasUnlocatedVoiceBlocker(row)).toBe(true);
      expect(classifyReviewLogRowStatus(row, [])).toBe('issues_found');
    }
    // End-to-end: predecessor with gate: "fail" voice row cannot certify or narrow
    {
      const fx = makeFixture('feat/gate-fail-v1');
      fx.commitFile('src/g.ts', 'export const g = 1;\n', 'feat: g1');
      fx.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
      fx.logReview({ pass: 1, status: 'completed', gate: 'fail', completed: true, converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'TASK-GATE-FAIL', base: 'main' }).ok).toBe(true);
      fx.git('checkout', '-qb', 'feat/gate-fail-v2');
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'TASK-GATE-FAIL', fromBranch: 'feat/gate-fail-v1', toBranch: 'feat/gate-fail-v2', base: 'main' }).ok).toBe(true);
      const evUnch = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
      expect(evUnch.carried_history?.latest_certified).toBe(false);
      expect(evUnch.carried_history?.voice_covered).toBe(false);
      expect(evUnch.decision.review_action).toBe('full_review_required');
      fx.commitFile('src/g.ts', 'export const g = 2;\n', 'fix: g2');
      const evChg = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
      expect(evChg.decision.review_action).toBe('full_review_required');
      expect(evChg.decision.verified_diff_base).toBeUndefined();
    }

    // 2. Predecessor base coverage: real dispatch pass against main succeeds on main, fails closed when retargeted to older release base or narrowed past merge-base
    {
      const fx = makeFixture('feat/base-cov-v1');
      // Create an older release branch at initial main commit, then advance main by 1 commit before branching feature
      fx.git('branch', 'release', 'origin/main');
      fx.git('push', '-q', 'origin', 'release');
      fx.git('checkout', '-q', 'main');
      fx.commitFile('src/base-only.ts', 'export const baseOnly = 1;\n', 'feat: commit between release and main');
      fx.git('push', '-q', 'origin', 'main');
      fx.git('checkout', '-qb', 'feat/base-cov-real');
      fx.commitFile('src/feat.ts', 'export const feat = 1;\n', 'feat: feature work');
      const predOut = path.join(fx.state, 'runs', 'pred-p1');
      const dpPred = fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p1', '--out', predOut, '--', '--base', 'main']);
      expect(dpPred.status, String(dpPred.stderr)).toBe(0);
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [] });
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
      const snapHead = fx.head();
      // 2a. Snapshot + transition against main -> dispatch manifest proves diff_base covers main merge-base -> narrowing allowed
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'TASK-BASE-OK', base: 'main' }).ok).toBe(true);
      fx.git('checkout', '-qb', 'feat/base-cov-main-v2');
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'TASK-BASE-OK', fromBranch: 'feat/base-cov-real', toBranch: 'feat/base-cov-main-v2', base: 'main' }).ok).toBe(true);
      fx.commitFile('src/feat.ts', 'export const feat = 2;\n', 'fix: bounded edit on main');
      const evMain = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
      expect(evMain.carried_history?.latest_review_covers_merge_base).toBe(true);
      expect(evMain.decision.review_action).toBe('targeted_diff_review');
      expect(evMain.decision.verified_diff_base).toBe(snapHead);
      const plMain = fx.run('gstack-review-plan', ['--base', 'main', '--json']);
      expect(plMain.status, String(plMain.stderr)).toBe(0);
      expect(JSON.parse(String(plMain.stdout)).continuity_bounded_diff).toBe(true);

      // 3. TOCTOU pinning: continuity-bounded dispatch pins bound_head/bound_tree and rejects stage after HEAD moves
      const succOut = path.join(fx.state, 'runs', 'succ-p2');
      const dpSucc = fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p2', '--out', succOut, '--', '--base', 'main']);
      expect(dpSucc.status, String(dpSucc.stderr)).toBe(0);
      const succManifestPath = path.join(succOut, 'pass-manifest.json');
      const succManifest = JSON.parse(fs.readFileSync(succManifestPath, 'utf8'));
      expect(succManifest.diff_base).toBe(snapHead);
      expect(succManifest.bound_head).toBe(fx.head());
      expect(succManifest.bound_tree).toBe(fx.tree());
      // Mark earlier stages collected so voices stage is eligible, then dirty tree & move HEAD concurrently -> stage MUST fail closed
      for (const r of succManifest.readers) {
        if (r.stage === 'first' || r.stage === 'specialists') r.state = 'collected';
      }
      fs.writeFileSync(succManifestPath, JSON.stringify(succManifest, null, 2) + '\n');
      const voiceStage = succManifest.readers.some((r: any) => r.stage === 'voices') ? 'voices' : 'red-team';
      fs.writeFileSync(path.join(fx.dir, 'untracked-drift.ts'), 'export const drift = 1;\n');
      const stageDirty = fx.run('gstack-review-dispatch', ['stage', '--manifest', succManifestPath, '--stage', voiceStage]);
      expect(stageDirty.status).not.toBe(0);
      expect(String(stageDirty.stderr)).toContain('continuity-bounded revision moved during stage');
      fs.unlinkSync(path.join(fx.dir, 'untracked-drift.ts'));
      fx.commitFile('src/feat.ts', 'export const feat = 3;\n', 'fix: drifted commit before next stage');
      const stageDrift = fx.run('gstack-review-dispatch', ['stage', '--manifest', succManifestPath, '--stage', voiceStage]);
      expect(stageDrift.status).not.toBe(0);
      const afterDriftManifest = JSON.parse(fs.readFileSync(succManifestPath, 'utf8'));
      expect(afterDriftManifest.readers.some((r: any) => r.stage === voiceStage && r.state === 'rendered')).toBe(false);

      // 2b. Predecessor reviewed against main, then snapshotted against older release base -> commits between release and main were NOT reviewed -> MUST fail closed
      const fxRel = makeFixture('feat/base-rel-seed');
      fxRel.git('branch', 'release', 'origin/main');
      fxRel.git('push', '-q', 'origin', 'release');
      fxRel.git('checkout', '-q', 'main');
      fxRel.commitFile('src/base-only.ts', 'export const baseOnly = 1;\n', 'feat: commit between release and main');
      fxRel.git('push', '-q', 'origin', 'main');
      fxRel.git('checkout', '-qb', 'feat/base-rel-v1');
      fxRel.commitFile('src/feat.ts', 'export const feat = 1;\n', 'feat: feature work');
      const relPredOut = path.join(fxRel.state, 'runs', 'rel-pred-p1');
      const dpRelPred = fxRel.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p1', '--out', relPredOut, '--', '--base', 'main']);
      expect(dpRelPred.status, String(dpRelPred.stderr)).toBe(0);
      fxRel.logReview({ pass: 1, status: 'clean', converged: true, findings: [] });
      fxRel.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
      fxRel.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
      expect(recordTaskSnapshot(fxRel.dir, fxRel.env, { taskId: 'TASK-BASE-REL', base: 'release' }).ok).toBe(true);
      fxRel.git('checkout', '-qb', 'feat/base-rel-v2');
      expect(recordTaskBranchTransition(fxRel.dir, fxRel.env, { taskId: 'TASK-BASE-REL', fromBranch: 'feat/base-rel-v1', toBranch: 'feat/base-rel-v2', base: 'release' }).ok).toBe(true);
      fxRel.commitFile('src/feat.ts', 'export const feat = 4;\n', 'fix: bounded edit on release');
      const evRel = evaluateTaskContinuity(fxRel.dir, fxRel.env, { base: 'release' })!;
      expect(evRel.carried_history?.latest_review_covers_merge_base).toBe(false);
      expect(evRel.decision.review_action).toBe('full_review_required');
      expect(evRel.decision.verified_diff_base).toBeUndefined();
      const plRel = fxRel.run('gstack-review-plan', ['--base', 'release', '--json']);
      expect(plRel.status, String(plRel.stderr)).toBe(0);
      expect(JSON.parse(String(plRel.stdout)).continuity_bounded_diff).toBe(false);
    }

    // 2d. review-log-only predecessor without base/diff_base fails closed for narrowing
    {
      const fx = makeFixture('feat/no-base-v1');
      fx.commitFile('src/nb.ts', 'export const nb = 1;\n', 'feat: nb1');
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [] });
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'TASK-NO-BASE', base: 'main' }).ok).toBe(true);
      fx.git('checkout', '-qb', 'feat/no-base-v2');
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'TASK-NO-BASE', fromBranch: 'feat/no-base-v1', toBranch: 'feat/no-base-v2', base: 'main' }).ok).toBe(true);
      fx.commitFile('src/nb.ts', 'export const nb = 2;\n', 'fix: nb2');
      const ev = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
      expect(ev.carried_history?.latest_review_covers_merge_base).toBe(false);
      expect(ev.decision.review_action).toBe('full_review_required');
      expect(ev.decision.verified_diff_base).toBeUndefined();
    }

    // 2f. carried.rounds === 2 && carried.full === 1 (1 scoped + 1 clean full) refuses narrowing in evaluateTaskContinuity
    {
      const fx = makeFixture('feat/rounds-cap-v1');
      fx.commitFile('src/rc.ts', 'export const rc = 1;\n', 'feat: rc1');
      fx.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
      const locPred = branchRoundsPath(fx.dir, fx.env);
      fs.mkdirSync(path.dirname(locPred.file), { recursive: true });
      fs.writeFileSync(locPred.file, JSON.stringify({
        v: 1, branch: locPred.branch, slug: locPred.slug, updated_at: new Date().toISOString(),
        external_prior_rounds: 1, external_prior_full: 0,
        rounds: [], stops: [],
      }, null, 2) + '\n');
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'TASK-RCAP', base: 'main' }).ok).toBe(true);
      fx.git('checkout', '-qb', 'feat/rounds-cap-v2');
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'TASK-RCAP', fromBranch: 'feat/rounds-cap-v1', toBranch: 'feat/rounds-cap-v2', base: 'main' }).ok).toBe(true);
      fx.commitFile('src/rc.ts', 'export const rc = 2;\n', 'fix: rc2');
      const ev = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
      expect(ev.carried_history?.rounds).toBe(2);
      expect(ev.carried_history?.full).toBe(1);
      expect(ev.decision.review_action).toBe('full_review_required');
      expect(ev.decision.verified_diff_base).toBeUndefined();
    }

    // 4. Pre-upgrade v1 snapshot created under diff.noprefix=true does NOT trigger tamper hold; falls back cleanly to full_review_required,
    //    while newly written v2 snapshot (diff_digest_version: 2) supports narrowing and still rejects tampering
    {
      const fx = makeFixture('feat/noprefix-v1');
      fx.git('config', 'diff.noprefix', 'true');
      fx.commitFile('src/np.ts', 'export const np = 1;\n', 'feat: np1');
      fx.seedDispatchedRound('main', 'p1');
      fx.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
      const snapHead = fx.head();
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'TASK-NP-V2', base: 'main' }).ok).toBe(true);
      fx.git('checkout', '-qb', 'feat/noprefix-v2');
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'TASK-NP-V2', fromBranch: 'feat/noprefix-v1', toBranch: 'feat/noprefix-v2', base: 'main' }).ok).toBe(true);
      fx.commitFile('src/np.ts', 'export const np = 2;\n', 'fix: np2');
      // v2 snapshot under diff.noprefix=true works for bounded narrowing
      const evV2 = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
      expect(evV2.decision.review_action).toBe('targeted_diff_review');
      expect(evV2.decision.verified_diff_base).toBe(snapHead);

      // Rewrite task snapshot/transition/binding to simulate an authentic pre-upgrade v1 snapshot (no diff_digest_version, legacy diff_sha256 under diff.noprefix=true)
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
      expect(evLegacy.decision.verified_diff_base).toBeUndefined();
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
  }, 180_000);

  test('Case 10i: external-out ledger diff_base, gate=fail closed blockers, resumeStage TOCTOU pin, atomic recordDispatchedRound, and receipt/range_base fail-closed', () => {
    // 1. External --out paths (outside GSTACK_STATE_ROOT: both gitignored <repo>/.gstack/tmp/... and external work dir outside repo + stateRoot) persist diff_base + reader_diff_bases in snapshot-hashed ledger
    for (const outKind of ['repo-dot-gstack', 'external-work-dir'] as const) {
      const fx = makeFixture(`feat/ext-${outKind}-v1`);
      if (outKind === 'repo-dot-gstack') {
        fx.commitFile('.gitignore', '.gstack/\n', 'chore: ignore .gstack');
      }
      fx.commitFile('src/ext.ts', 'export const ext = 1;\n', 'feat: ext1');
      const predOut = outKind === 'repo-dot-gstack'
        ? path.join(fx.dir, '.gstack', 'tmp', 'pred-ext-p1')
        : path.join(mkTmp('cbc-ext-work-'), 'pred-ext-p1');
      const dpPred = fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p1', '--out', predOut, '--', '--base', 'main']);
      expect(dpPred.status, String(dpPred.stderr)).toBe(0);
      // Verify ledger persisted diff_base and reader_diff_bases before cleanup
      const predLoc = branchRoundsPath(fx.dir, fx.env);
      const predLedger = JSON.parse(fs.readFileSync(predLoc.file, 'utf8'));
      const mb = fx.git('merge-base', 'main', 'HEAD');
      expect(predLedger.rounds).toHaveLength(1);
      expect(predLedger.rounds[0].diff_base).toBe(mb);
      expect(predLedger.rounds[0].reader_diff_bases).toEqual([mb]);
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [] });
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
      // Remove external --out entirely before snapshot + transition; narrowing must still succeed via snapshot-hashed ledger
      fs.rmSync(predOut, { recursive: true, force: true });
      const snapHead = fx.head();
      const taskId = `TASK-EXT-${outKind.toUpperCase()}`;
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId, base: 'main' }).ok).toBe(true);
      fx.git('checkout', '-qb', `feat/ext-${outKind}-v2`);
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId, fromBranch: `feat/ext-${outKind}-v1`, toBranch: `feat/ext-${outKind}-v2`, base: 'main' }).ok).toBe(true);
      fx.commitFile('src/ext.ts', 'export const ext = 2;\n', 'fix: ext2');
      const ev = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
      expect(ev.carried_history?.latest_review_covers_merge_base).toBe(true);
      expect(ev.decision.review_action).toBe('targeted_diff_review');
      expect(ev.decision.verified_diff_base).toBe(snapHead);

      // Post-snapshot tampering of round diff_base in ledger MUST fail snapshot integrity (ledger_sha256)
      predLedger.rounds[0].diff_base = snapHead;
      fs.writeFileSync(predLoc.file, JSON.stringify(predLedger, null, 2) + '\n');
      const evTampered = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
      expect(evTampered.status).toBe('ambiguous_fail_closed');
      expect(evTampered.reason).toBe('predecessor_artifact_modified_after_snapshot');
    }

    // 2. gate: "fail" with only closed/fixed blocking entries MUST fail closed in hasUnlocatedVoiceBlocker, readBranchRoundSummary, and evaluateTaskContinuity
    {
      const closedFailRow: Record<string, any> = {
        skill: 'codex-review', via: 'ship', status: 'completed', gate: 'fail', completed: true, converged: true,
        findings: [{ fingerprint: 'src/g.ts:1:bug', severity: 'CRITICAL', blocking: true, status: 'fixed', action: 'fixed' }],
      };
      expect(hasUnlocatedVoiceBlocker(closedFailRow)).toBe(true);
      expect(hasUnlocatedVoiceBlocker({ ...closedFailRow, gate: 'pass' })).toBe(false);

      const fx = makeFixture('feat/gate-fail-closed-v1');
      fx.commitFile('src/gf.ts', 'export const gf = 1;\n', 'feat: gf1');
      fx.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
      fx.logReview({
        pass: 1, status: 'completed', gate: 'fail', completed: true, converged: true,
        findings: [{ fingerprint: 'src/gf.ts:1:bug', severity: 'CRITICAL', blocking: true, status: 'fixed', action: 'fixed' }],
        outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic',
      }, 'codex-review');
      const sum = readBranchRoundSummary(fx.dir, fx.env, { base: 'main' })!;
      expect(sum.evidence.valid).toBe(false);
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'TASK-GF-CLOSED', base: 'main' }).ok).toBe(true);
      fx.git('checkout', '-qb', 'feat/gate-fail-closed-v2');
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'TASK-GF-CLOSED', fromBranch: 'feat/gate-fail-closed-v1', toBranch: 'feat/gate-fail-closed-v2', base: 'main' }).ok).toBe(true);
      fx.commitFile('src/gf.ts', 'export const gf = 2;\n', 'fix: gf2');
      const ev = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
      expect(ev.carried_history?.latest_certified).toBe(false);
      expect(ev.decision.review_action).toBe('full_review_required');
      expect(ev.decision.verified_diff_base).toBeUndefined();
    }

    // 3. Explicit manifest.continuity_bounded_diff = true + resumeStage() TOCTOU pinning (independent of plan_lines)
    {
      const fx = makeFixture('feat/resume-pin-v1');
      fx.commitFile('src/rp.ts', 'export const rp = 1;\n', 'feat: rp1');
      const predOut = path.join(fx.state, 'runs', 'rp-pred-p1');
      expect(fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p1', '--out', predOut, '--', '--base', 'main']).status).toBe(0);
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [] });
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'TASK-RESUME-PIN', base: 'main' }).ok).toBe(true);
      fx.git('checkout', '-qb', 'feat/resume-pin-v2');
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'TASK-RESUME-PIN', fromBranch: 'feat/resume-pin-v1', toBranch: 'feat/resume-pin-v2', base: 'main' }).ok).toBe(true);
      fx.commitFile('src/rp.ts', 'export const rp = 2;\n', 'fix: rp2');

      const succOut = path.join(fx.state, 'runs', 'rp-succ-p2');
      const dpSucc = fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p2', '--out', succOut, '--', '--base', 'main']);
      expect(dpSucc.status, String(dpSucc.stderr)).toBe(0);
      const manifestPath = path.join(succOut, 'pass-manifest.json');
      const mf = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      expect(mf.continuity_bounded_diff).toBe(true);
      // Clear plan_lines completely to prove pinning uses explicit continuity_bounded_diff, not string matching on plan_lines
      mf.plan_lines = [];
      const targetReader = mf.readers.find((r: any) => r.stage === 'specialists' || r.stage === 'first');
      expect(targetReader).toBeDefined();
      const origBoundHead = mf.bound_head;
      const origBoundTree = mf.bound_tree;
      const ledgerBefore = fs.readFileSync(mf.ledger, 'utf8');

      // 3a. Missing bound_head/bound_tree on continuity-bounded manifest MUST fail closed on resume
      delete mf.bound_head;
      fs.writeFileSync(manifestPath, JSON.stringify(mf, null, 2) + '\n');
      const resMissing = fx.run('gstack-review-dispatch', ['resume', '--manifest', manifestPath, '--reader', targetReader.reader]);
      expect(resMissing.status).not.toBe(0);
      expect(String(resMissing.stderr)).toContain('missing bound_head/bound_tree');
      expect(fs.readFileSync(mf.ledger, 'utf8')).toBe(ledgerBefore);

      // Restore bound_head/bound_tree (with plan_lines still empty)
      mf.bound_head = origBoundHead;
      mf.bound_tree = origBoundTree;
      fs.writeFileSync(manifestPath, JSON.stringify(mf, null, 2) + '\n');

      // 3b. Untracked file (dirty worktree) MUST fail closed on resume without mutating ledger
      fs.writeFileSync(path.join(fx.dir, 'untracked-resume.ts'), 'export const u = 1;\n');
      const resDirty = fx.run('gstack-review-dispatch', ['resume', '--manifest', manifestPath, '--reader', targetReader.reader]);
      expect(resDirty.status).not.toBe(0);
      expect(String(resDirty.stderr)).toContain('continuity-bounded revision moved during resume pre-render');
      expect(fs.readFileSync(mf.ledger, 'utf8')).toBe(ledgerBefore);
      fs.unlinkSync(path.join(fx.dir, 'untracked-resume.ts'));

      // 3c. HEAD commit drift MUST fail closed on resume (even with plan_lines empty)
      fx.commitFile('src/rp.ts', 'export const rp = 3;\n', 'fix: drifted head before resume');
      const resMoved = fx.run('gstack-review-dispatch', ['resume', '--manifest', manifestPath, '--reader', targetReader.reader]);
      expect(resMoved.status).not.toBe(0);
      expect(fs.readFileSync(mf.ledger, 'utf8')).toBe(ledgerBefore);
    }

    // 4. recordDispatchedRound atomic expectedHead/expectedTree guard leaves zero orphaned rounds or stops on drift, and clears stale retry diff_base
    {
      const fx = makeFixture('feat/atomic-admit-v1');
      fx.commitFile('src/at.ts', 'export const at = 1;\n', 'feat: at1');
      const head1 = fx.head();
      const tree1 = fx.tree();
      const mb = fx.git('merge-base', 'main', 'HEAD');
      fx.commitFile('src/at.ts', 'export const at = 2;\n', 'feat: at2');
      const outA = path.join(fx.state, 'runs', 'atomic-drift');
      // 4a. Stale expectedHead -> refused transiently with 0 rounds and 0 stops written
      const driftRes = recordDispatchedRound(fx.dir, fx.env, {
        out: outA, passId: 'p1', ledger: path.join(outA, 'review-ledger.jsonl'), merged: path.join(outA, 'merged.jsonl'),
        base: 'main', diffBase: mb, readerDiffBases: [mb], expectedHead: head1, expectedTree: tree1, expectedMergeBase: mb, nextStep: 'full',
      });
      expect(driftRes.ok).toBe(false);
      expect(driftRes.gate.transientRefusal).toBe(true);
      expect(driftRes.gate.reason).toContain('continuity-bounded revision moved during dispatch admission');
      const sumAfterDrift = readBranchRoundSummary(fx.dir, fx.env, { base: 'main' })!;
      expect(sumAfterDrift.rounds).toBe(0);
      expect(sumAfterDrift.records).toHaveLength(0);
      expect(sumAfterDrift.stops).toHaveLength(0);

      // 4b. Dirty worktree with matching HEAD -> also refused with 0 rounds written
      const head2 = fx.head();
      const tree2 = fx.tree();
      fs.writeFileSync(path.join(fx.dir, 'src/at.ts'), 'export const at = 999;\n');
      const dirtyRes = recordDispatchedRound(fx.dir, fx.env, {
        out: outA, passId: 'p1', ledger: path.join(outA, 'review-ledger.jsonl'), merged: path.join(outA, 'merged.jsonl'),
        base: 'main', diffBase: mb, readerDiffBases: [mb], expectedHead: head2, expectedTree: tree2, expectedMergeBase: mb, nextStep: 'full',
      });
      expect(dirtyRes.ok).toBe(false);
      expect(dirtyRes.gate.transientRefusal).toBe(true);
      expect(readBranchRoundSummary(fx.dir, fx.env, { base: 'main' })!.records).toHaveLength(0);
      fx.git('checkout', '--', 'src/at.ts');

      // 4c. Matching clean HEAD/tree/merge-base succeeds and persists diff_base + reader_diff_bases; retry-incomplete clears stale diff_base if omitted
      const okRes = recordDispatchedRound(fx.dir, fx.env, {
        out: outA, passId: 'p1', ledger: path.join(outA, 'review-ledger.jsonl'), merged: path.join(outA, 'merged.jsonl'),
        base: 'main', diffBase: mb, readerDiffBases: [mb], expectedHead: head2, expectedTree: tree2, expectedMergeBase: mb, nextStep: 'full',
      });
      expect(okRes.ok).toBe(true);
      if (okRes.ok) {
        expect(okRes.round?.diff_base).toBe(mb);
        expect(okRes.round?.reader_diff_bases).toEqual([mb]);
      }
      fs.mkdirSync(outA, { recursive: true });
      fs.writeFileSync(path.join(outA, 'pass-manifest.json'), JSON.stringify({ readers: [{ stage: 'specialists', state: 'failed' }] }) + '\n');
      const outB = path.join(fx.state, 'runs', 'atomic-retry');
      const retryRes = recordDispatchedRound(fx.dir, fx.env, {
        out: outB, passId: 'p1-retry', ledger: path.join(outB, 'review-ledger.jsonl'), merged: path.join(outB, 'merged.jsonl'),
        base: 'main', nextStep: 'full',
      });
      expect(retryRes.ok).toBe(true);
      if (retryRes.ok) {
        expect(retryRes.gate.mode).toBe('retry-incomplete');
        expect(retryRes.round?.diff_base).toBeUndefined();
        expect(retryRes.round?.reader_diff_bases).toBeUndefined();
      }
    }

    // 5. Direct predecessorReviewCoversMergeBase unit matrix + end-to-end receipt & narrowed range_base/fix_base fail-closed
    {
      const fx = makeFixture('feat/cov-matrix-v1');
      fx.commitFile('src/cm.ts', 'export const cm = 1;\n', 'feat: cm1');
      const c1 = fx.head();
      fx.commitFile('src/cm.ts', 'export const cm = 2;\n', 'feat: cm2');
      const head = fx.head();
      const tree = fx.tree();
      const mb = fx.git('merge-base', 'main', 'HEAD');
      const resolveMb = (b: string, h: string) => fx.git('merge-base', b, h);
      const snap = { head, tree, merge_base: mb };
      const bid = createHash('sha256').update('feat/cov-matrix-v1').digest('hex');
      const logAbs = path.join(fx.state, 'projects', branchRoundsPath(fx.dir, fx.env).slug, 'feat-cov-matrix-v1-reviews.jsonl');

      // 5a. dispatch source without completed_at or review-log row fails closed; with both completed_at + verified review-log row passes even with nonexistent external out
      const completedAt = new Date().toISOString();
      expect(predecessorReviewCoversMergeBase(fx.dir, fx.env, fx.state, logAbs, bid, snap, {
        source: 'dispatch', head, tree, base: 'main', diff_base: mb, reader_diff_bases: [mb], out: '/nonexistent/outside-state', round_kind: 'full',
      }, resolveMb)).toBe(false);
      expect(predecessorReviewCoversMergeBase(fx.dir, fx.env, fx.state, logAbs, bid, snap, {
        source: 'dispatch', head, tree, base: 'main', diff_base: mb, reader_diff_bases: [mb], completed_at: completedAt, out: '/nonexistent/outside-state', round_kind: 'full',
      }, resolveMb)).toBe(false);
      fx.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', diff_base: mb, findings: [] });
      expect(predecessorReviewCoversMergeBase(fx.dir, fx.env, fx.state, logAbs, bid, snap, {
        source: 'dispatch', head, tree, base: 'main', diff_base: mb, reader_diff_bases: [mb], completed_at: completedAt, out: '/nonexistent/outside-state', round_kind: 'full',
      }, resolveMb)).toBe(true);
      fs.unlinkSync(logAbs);
      // Missing diff_base, narrowed diff_base, missing/empty/narrowed reader_diff_bases all fail closed
      expect(predecessorReviewCoversMergeBase(fx.dir, fx.env, fx.state, logAbs, bid, snap, {
        source: 'dispatch', head, tree, base: 'main', reader_diff_bases: [mb], round_kind: 'full',
      }, resolveMb)).toBe(false);
      expect(predecessorReviewCoversMergeBase(fx.dir, fx.env, fx.state, logAbs, bid, snap, {
        source: 'dispatch', head, tree, base: 'main', diff_base: c1, reader_diff_bases: [mb], round_kind: 'full',
      }, resolveMb)).toBe(false);
      expect(predecessorReviewCoversMergeBase(fx.dir, fx.env, fx.state, logAbs, bid, snap, {
        source: 'dispatch', head, tree, base: 'main', diff_base: mb, round_kind: 'full',
      }, resolveMb)).toBe(false);
      expect(predecessorReviewCoversMergeBase(fx.dir, fx.env, fx.state, logAbs, bid, snap, {
        source: 'dispatch', head, tree, base: 'main', diff_base: mb, reader_diff_bases: [], round_kind: 'full',
      }, resolveMb)).toBe(false);
      expect(predecessorReviewCoversMergeBase(fx.dir, fx.env, fx.state, logAbs, bid, snap, {
        source: 'dispatch', head, tree, base: 'main', diff_base: mb, reader_diff_bases: [mb, c1], round_kind: 'full',
      }, resolveMb)).toBe(false);

      // 5b. receipt source ALWAYS fails closed (no diff_base proof)
      expect(predecessorReviewCoversMergeBase(fx.dir, fx.env, fx.state, logAbs, bid, snap, {
        source: 'receipt', head, tree, base: 'main', round_kind: 'full',
      }, resolveMb)).toBe(false);

      // 5c. review-log source with narrowed range_base or fix_base fails closed even when base === 'main'
      fx.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', range_base: c1, findings: [] });
      expect(predecessorReviewCoversMergeBase(fx.dir, fx.env, fx.state, logAbs, bid, snap, {
        source: 'review-log', head, tree, base: 'main', round_kind: 'full',
      }, resolveMb)).toBe(false);
      // End-to-end: narrowed range_base on review-log predecessor refuses narrowing
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'TASK-RANGE-BASE', base: 'main' }).ok).toBe(true);
      fx.git('checkout', '-qb', 'feat/cov-matrix-v2');
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'TASK-RANGE-BASE', fromBranch: 'feat/cov-matrix-v1', toBranch: 'feat/cov-matrix-v2', base: 'main' }).ok).toBe(true);
      fx.commitFile('src/cm.ts', 'export const cm = 3;\n', 'fix: cm3');
      const evRange = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
      expect(evRange.carried_history?.latest_review_covers_merge_base).toBe(false);
      expect(evRange.decision.review_action).toBe('full_review_required');

      // 5d. review-log source with narrowed fix_base or malformed JSON line fails closed
      const fxFix = makeFixture('feat/fix-base-v1');
      fxFix.commitFile('src/fb.ts', 'export const fb = 1;\n', 'feat: fb1');
      const fbc1 = fxFix.head();
      fxFix.commitFile('src/fb.ts', 'export const fb = 2;\n', 'feat: fb2');
      const fbHead = fxFix.head();
      const fbTree = fxFix.tree();
      const fbMb = fxFix.git('merge-base', 'main', 'HEAD');
      const fbBid = createHash('sha256').update('feat/fix-base-v1').digest('hex');
      const fbLogAbs = path.join(fxFix.state, 'projects', branchRoundsPath(fxFix.dir, fxFix.env).slug, 'feat-fix-base-v1-reviews.jsonl');
      fs.mkdirSync(path.dirname(fbLogAbs), { recursive: true });
      fs.writeFileSync(fbLogAbs, JSON.stringify({
        skill: 'review', via: 'ship', timestamp: new Date().toISOString(), completed: true, dirty: false,
        status: 'clean', converged: true, base: 'main', fix_base: fbc1, commit: fbHead.slice(0, 7), commit_full: fbHead,
        tree: fbTree, wtree: fbTree, findings: [],
        review_binding: { state: 'verified', start_wtree: fbTree, end_wtree: fbTree, branch_id: fbBid },
      }) + '\n');
      expect(predecessorReviewCoversMergeBase(fxFix.dir, fxFix.env, fxFix.state, fbLogAbs, fbBid, { head: fbHead, tree: fbTree, merge_base: fbMb }, {
        source: 'review-log', head: fbHead, tree: fbTree, base: 'main', round_kind: 'full',
      }, (b, h) => fxFix.git('merge-base', b, h))).toBe(false);
      // Even a clean review-log-only row carrying base + diff_base fails closed (must be dispatch-recorded)
      fs.unlinkSync(fbLogAbs);
      fxFix.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', diff_base: fbMb, findings: [] });
      expect(predecessorReviewCoversMergeBase(fxFix.dir, fxFix.env, fxFix.state, fbLogAbs, fbBid, { head: fbHead, tree: fbTree, merge_base: fbMb }, {
        source: 'review-log', head: fbHead, tree: fbTree, base: 'main', round_kind: 'full',
      }, (b, h) => fxFix.git('merge-base', b, h))).toBe(false);
    }
  }, 180_000);

  test('Case 10j: exact merge-base equality (strict ancestor revert fail-closed), review-log-only fail-closed, pass() resume pin + bound_merge_base + base-tip drift, retry base refresh, and explicit-ledger cleanup', () => {
    // 1. Strict ancestor C0 < snap.merge_base (M1) MUST fail closed when predecessor reverts C0..M1 and is reviewed against release (C0)
    {
      const fx = makeFixture('feat/strict-anc-seed');
      fx.git('checkout', '-q', 'main');
      fx.commitFile('src/validator.ts', 'export const valid = (x: string) => x.length > 0;\n', 'feat: baseline C0');
      fx.git('push', '-q', 'origin', 'main');
      const c0 = fx.head();
      fx.git('branch', 'release', 'main');
      fx.git('push', '-q', 'origin', 'release');
      fx.commitFile('src/validator.ts', 'export const valid = (x: string) => x.length > 0 && !x.includes("..");\n', 'fix: security check M1');
      fx.git('push', '-q', 'origin', 'main');
      const m1 = fx.head();
      expect(m1).not.toBe(c0);

      fx.git('checkout', '-qb', 'feat/strict-anc-v1');
      // Revert M1 back to C0 (so diff C0..H1 omits src/validator.ts completely) + add benign util
      fx.commitFile('src/validator.ts', 'export const valid = (x: string) => x.length > 0;\n', 'chore: revert validator');
      fx.commitFile('src/util.ts', 'export const util = 1;\n', 'feat: util');
      const predOut = path.join(mkTmp('cbc-strict-anc-'), 'p1');
      const dpPred = fx.run('gstack-review-dispatch', ['pass', '--base', 'release', '--pass', 'p1', '--out', predOut, '--', '--base', 'release']);
      expect(dpPred.status, String(dpPred.stderr)).toBe(0);
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [] });
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');

      const h1 = fx.head();
      const t1 = fx.tree();
      const bid = createHash('sha256').update('feat/strict-anc-v1').digest('hex');
      const logAbs = branchRoundsPath(fx.dir, fx.env).reviewLog;
      // Direct check: strict ancestor C0 < M1 returns false
      expect(predecessorReviewCoversMergeBase(fx.dir, fx.env, fx.state, logAbs, bid, { head: h1, tree: t1, merge_base: m1 }, {
        source: 'dispatch', head: h1, tree: t1, base: 'release', diff_base: c0, reader_diff_bases: [c0], round_kind: 'full',
      }, (b, h) => fx.git('merge-base', b, h))).toBe(false);
      // Even if lastFix.base were 'main', strict ancestor diff_base=c0 still returns false
      expect(predecessorReviewCoversMergeBase(fx.dir, fx.env, fx.state, logAbs, bid, { head: h1, tree: t1, merge_base: m1 }, {
        source: 'dispatch', head: h1, tree: t1, base: 'main', diff_base: c0, reader_diff_bases: [c0], round_kind: 'full',
      }, (b, h) => fx.git('merge-base', b, h))).toBe(false);

      // End-to-end: snapshot against main (M1), transition to v2, 1-line edit to util.ts -> MUST require full review
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'TASK-STRICT-ANC', base: 'main' }).ok).toBe(true);
      fx.git('checkout', '-qb', 'feat/strict-anc-v2');
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'TASK-STRICT-ANC', fromBranch: 'feat/strict-anc-v1', toBranch: 'feat/strict-anc-v2', base: 'main' }).ok).toBe(true);
      fx.commitFile('src/util.ts', 'export const util = 2;\n', 'fix: util 2');
      const ev = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
      expect(ev.carried_history?.latest_review_covers_merge_base).toBe(false);
      expect(ev.decision.review_action).toBe('full_review_required');
      expect(ev.decision.verified_diff_base).toBeUndefined();
      const pl = fx.run('gstack-review-plan', ['--base', 'main', '--json']);
      expect(pl.status, String(pl.stderr)).toBe(0);
      expect(JSON.parse(String(pl.stdout)).continuity_bounded_diff).toBe(false);
    }

    // 2. review-log-only predecessor (no dispatch round, caller-supplied base + diff_base) MUST fail closed end-to-end
    {
      const fx = makeFixture('feat/revlog-only-v1');
      fx.commitFile('src/a.ts', 'export const a = 1;\n', 'feat: a1');
      fx.commitFile('src/a.ts', 'export const a = 2;\n', 'feat: a2');
      const mb = fx.git('merge-base', 'main', 'HEAD');
      fx.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', diff_base: mb, findings: [] });
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'TASK-REVLOG-ONLY', base: 'main' }).ok).toBe(true);
      fx.git('checkout', '-qb', 'feat/revlog-only-v2');
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'TASK-REVLOG-ONLY', fromBranch: 'feat/revlog-only-v1', toBranch: 'feat/revlog-only-v2', base: 'main' }).ok).toBe(true);
      fx.commitFile('src/a.ts', 'export const a = 3;\n', 'fix: a3');
      const ev = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
      expect(ev.carried_history?.latest_review_covers_merge_base).toBe(false);
      expect(ev.decision.review_action).toBe('full_review_required');
      expect(ev.decision.verified_diff_base).toBeUndefined();
      const pl = fx.run('gstack-review-plan', ['--base', 'main', '--json']);
      expect(pl.status, String(pl.stderr)).toBe(0);
      expect(JSON.parse(String(pl.stdout)).continuity_bounded_diff).toBe(false);
    }

    // 3. pass() manifest resume + checkManifestGate dirty-tree refusal + bound_merge_base & origin/main tip drift refusal
    {
      const fx = makeFixture('feat/pass-resume-pin-v1');
      fx.commitFile('src/app.ts', 'export const app = 1;\n', 'feat: app1');
      const predOut = path.join(mkTmp('cbc-prp-pred-'), 'p1');
      expect(fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p1', '--out', predOut, '--', '--base', 'main']).status).toBe(0);
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [] });
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'TASK-PRP', base: 'main' }).ok).toBe(true);
      fx.git('checkout', '-qb', 'feat/pass-resume-pin-v2');
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'TASK-PRP', fromBranch: 'feat/pass-resume-pin-v1', toBranch: 'feat/pass-resume-pin-v2', base: 'main' }).ok).toBe(true);
      fx.commitFile('src/app.ts', 'export const app = 2;\n', 'fix: app2');
      const mb = fx.git('merge-base', 'main', 'HEAD');

      const succOut = path.join(mkTmp('cbc-prp-succ-'), 'p2');
      const dpSucc = fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p2', '--out', succOut, '--', '--base', 'main']);
      expect(dpSucc.status, String(dpSucc.stderr)).toBe(0);
      const manifestPath = path.join(succOut, 'pass-manifest.json');
      const mf = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      expect(mf.continuity_bounded_diff).toBe(true);
      expect(mf.bound_merge_base).toBe(mb);

      // 3a. Clean pass resume succeeds
      const cleanResume = fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p2', '--out', succOut, '--', '--base', 'main']);
      expect(cleanResume.status, String(cleanResume.stderr)).toBe(0);
      expect(String(cleanResume.stdout)).toContain('resumed');

      // 3b. Dirty working tree (tracked edit + untracked gate path) refuses BOTH pass() resume and checkManifestGate()
      fs.writeFileSync(path.join(fx.dir, 'src/app.ts'), 'export const app = 999;\n');
      fs.mkdirSync(path.join(fx.dir, '.github/workflows'), { recursive: true });
      fs.writeFileSync(path.join(fx.dir, '.github/workflows/evil.yml'), 'name: evil\n');
      const dirtyPass = fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p2', '--out', succOut, '--', '--base', 'main']);
      expect(dirtyPass.status).not.toBe(0);
      expect(String(dirtyPass.stderr)).toContain('continuity-bounded revision moved during pass resume');
      const gateDirty = evaluateDispatchGate(fx.dir, fx.env, { kind: 'pass', out: succOut, passId: 'p2', manifestPath, base: 'main' })!;
      expect(gateDirty.allowed).toBe(false);
      expect(gateDirty.transientRefusal).toBe(true);
      expect(gateDirty.reason).toContain('requires a clean pinned working tree');

      // Restore clean tree; mismatched --base on pass resume also refuses
      fx.git('checkout', '--', 'src/app.ts');
      fs.rmSync(path.join(fx.dir, '.github'), { recursive: true, force: true });
      const wrongBaseResume = fx.run('gstack-review-dispatch', ['pass', '--base', 'other', '--pass', 'p2', '--out', succOut, '--', '--base', 'other']);
      expect(wrongBaseResume.status).not.toBe(0);
      expect(String(wrongBaseResume.stderr)).toContain('manifest base mismatch on pass resume');

      // 3c. Advancing origin/main (base tip moves while merge-base(main, HEAD) remains mb) refuses pass resume, stage, and resume
      fx.git('checkout', '-q', 'main');
      fx.commitFile('README.md', '# moved main tip\n', 'chore: advance main tip');
      fx.git('push', '-q', 'origin', 'main');
      fx.git('checkout', '-q', 'feat/pass-resume-pin-v2');
      const baseDriftPass = fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p2', '--out', succOut, '--', '--base', 'main']);
      expect(baseDriftPass.status).not.toBe(0);
      expect(String(baseDriftPass.stderr)).toContain('continuity-bounded revision moved during pass resume');
      const targetReader = mf.readers.find((r: any) => r.stage === 'specialists' || r.stage === 'first');
      const baseDriftResume = fx.run('gstack-review-dispatch', ['resume', '--manifest', manifestPath, '--reader', targetReader.reader]);
      expect(baseDriftResume.status).not.toBe(0);
      expect(String(baseDriftResume.stderr)).toContain('continuity-bounded revision moved during resume pre-render');
    }

    // 4. retry-incomplete refreshes existing.base alongside diff_base/reader_diff_bases when opts.base changes
    {
      const fx = makeFixture('feat/retry-base-v1');
      fx.git('branch', 'release', 'main');
      fx.git('push', '-q', 'origin', 'release');
      fx.git('checkout', '-q', 'main');
      fx.commitFile('src/m.ts', 'export const m = 1;\n', 'feat: main advance');
      fx.git('push', '-q', 'origin', 'main');
      fx.git('checkout', '-qb', 'feat/retry-base-run');
      fx.commitFile('src/r.ts', 'export const r = 1;\n', 'feat: r1');
      const mbRel = fx.git('merge-base', 'release', 'HEAD');
      const mbMain = fx.git('merge-base', 'main', 'HEAD');
      expect(mbRel).not.toBe(mbMain);

      const out1 = mkTmp('cbc-rb-1-');
      const r1 = recordDispatchedRound(fx.dir, fx.env, {
        out: out1, passId: 'p1', ledger: path.join(out1, 'review-ledger.jsonl'), merged: path.join(out1, 'merged.jsonl'),
        base: 'release', diffBase: mbRel, readerDiffBases: [mbRel], nextStep: 'full',
      });
      expect(r1.ok).toBe(true);
      fs.writeFileSync(path.join(out1, 'pass-manifest.json'), JSON.stringify({ readers: [{ stage: 'specialists', state: 'failed' }] }) + '\n');
      const out2 = mkTmp('cbc-rb-2-');
      const r2 = recordDispatchedRound(fx.dir, fx.env, {
        out: out2, passId: 'p1-retry', ledger: path.join(out2, 'review-ledger.jsonl'), merged: path.join(out2, 'merged.jsonl'),
        base: 'main', diffBase: mbMain, readerDiffBases: [mbMain], nextStep: 'full',
      });
      expect(r2.ok).toBe(true);
      if (r2.ok) {
        expect(r2.gate.mode).toBe('retry-incomplete');
        expect(r2.round?.base).toBe('main');
        expect(r2.round?.diff_base).toBe(mbMain);
        expect(r2.round?.reader_diff_bases).toEqual([mbMain]);
      }
    }

    // 5. Unadmitted pass with pre-existing --out, explicit --ledger, and pre-existing briefs/ cleans up newly created ledger and preserves prior briefs files
    {
      const fx = makeFixture('feat/cleanup-ledger-v1');
      fx.commitFile('src/cl.ts', 'export const cl = 1;\n', 'feat: cl1');
      const outDir = mkTmp('cbc-cleanup-out-');
      const customLedger = path.join(outDir, 'custom.jsonl');
      const briefsDir = path.join(outDir, 'briefs');
      fs.mkdirSync(briefsDir, { recursive: true });
      const sentinelBrief = path.join(briefsDir, 'preexisting-note.txt');
      fs.writeFileSync(sentinelBrief, 'keep-me\n');
      // Use a nonexistent --learnings-file / invalid --extras? No — trigger a real post-render failure by blocking the branch ledger lock after render?
      // Trigger renderStage failure cleanly via unreadable --extras prompt_file (after renderStage writes specialist briefs + customLedger)
      const extrasPath = path.join(mkTmp('cbc-cleanup-extras-'), 'extras.json');
      fs.writeFileSync(extrasPath, JSON.stringify([{ name: 'missing-extra', prompt_file: path.join(outDir, 'does-not-exist.md') }]) + '\n');
      const badPass = fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p1', '--out', outDir, '--ledger', customLedger, '--extras', extrasPath, '--', '--base', 'main']);
      expect(badPass.status).not.toBe(0);
      expect(fs.existsSync(customLedger)).toBe(false);
      expect(fs.existsSync(path.join(outDir, 'pass-manifest.json'))).toBe(false);
      expect(fs.readFileSync(sentinelBrief, 'utf8')).toBe('keep-me\n');
      expect(fs.readdirSync(briefsDir)).toEqual(['preexisting-note.txt']);
    }
  }, 180_000);

  test('Case 10k: unified verifyContinuityRevisionPin (render, checkManifestGate, recordDispatchedRound, ignore=all dirty submodule, base-tip drift, stripped bound_*, diffBase===HEAD, resume alreadyBound), dual dispatch+review-log proof, and ledger truncation rollback', () => {
    // 1. Unlogged/unjudged dispatch round promoted to clean by inspectDispatchRound MUST fail closed (no verified review-log row)
    {
      const fx = makeFixture('feat/unlogged-promo-v1');
      fx.commitFile('src/u.ts', 'export const u = 1;\n', 'feat: u1');
      const predOut = path.join(mkTmp('cbc-unlogged-pred-'), 'p1');
      const dpPred = fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p1', '--out', predOut, '--', '--base', 'main']);
      expect(dpPred.status, String(dpPred.stderr)).toBe(0);
      // Mark all non-voice readers collected & leave merged.jsonl empty (WITHOUT logging any verified review-log row!)
      const predMfPath = path.join(predOut, 'pass-manifest.json');
      const predMf = JSON.parse(fs.readFileSync(predMfPath, 'utf8'));
      for (const r of predMf.readers) if (r.stage !== 'voices') r.state = 'collected';
      fs.writeFileSync(predMfPath, JSON.stringify(predMf, null, 2) + '\n');
      fs.writeFileSync(path.join(predOut, 'merged.jsonl'), '');
      // inspectDispatchRound promotes status to clean in memory, yet completed_at is absent and review-log is missing -> MUST refuse narrowing!
      const sumPred = readBranchRoundSummary(fx.dir, fx.env, { base: 'main' })!;
      expect(sumPred.records.some(r => r.source === 'dispatch' && r.status === 'clean' && !r.completed_at)).toBe(true);
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'TASK-UNLOGGED', base: 'main' }).ok).toBe(true);
      fx.git('checkout', '-qb', 'feat/unlogged-promo-v2');
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'TASK-UNLOGGED', fromBranch: 'feat/unlogged-promo-v1', toBranch: 'feat/unlogged-promo-v2', base: 'main' }).ok).toBe(true);
      fx.commitFile('src/u.ts', 'export const u = 2;\n', 'fix: u2');
      const ev = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
      expect(ev.carried_history?.latest_review_covers_merge_base).toBe(false);
      expect(ev.decision.review_action).toBe('full_review_required');
      expect(ev.decision.verified_diff_base).toBeUndefined();
      const pl = fx.run('gstack-review-plan', ['--base', 'main', '--json']);
      expect(pl.status, String(pl.stderr)).toBe(0);
      expect(JSON.parse(String(pl.stdout)).continuity_bounded_diff).toBe(false);
    }

    // 2. Dual-proof review-log edge controls: unconverged clean row, later failed row on same commit, and ruled_certifiable issues_found row
    {
      const fx = makeFixture('feat/dual-log-v1');
      fx.commitFile('src/d.ts', 'export const d = 1;\n', 'feat: d1');
      const head = fx.head();
      const tree = fx.tree();
      const mb = fx.git('merge-base', 'main', 'HEAD');
      const bid = createHash('sha256').update('feat/dual-log-v1').digest('hex');
      const logAbs = branchRoundsPath(fx.dir, fx.env).reviewLog;
      const snap = { head, tree, merge_base: mb };
      const resolveMb = (b: string, h: string) => fx.git('merge-base', b, h);
      const dispRound = {
        source: 'dispatch', head, tree, base: 'main', diff_base: mb, reader_diff_bases: [mb],
        completed_at: new Date().toISOString(), round_kind: 'full',
      };
      // 2a. Clean row with converged=false fails closed
      fx.logReview({ pass: 1, status: 'clean', converged: false, base: 'main', diff_base: mb, findings: [] });
      expect(predecessorReviewCoversMergeBase(fx.dir, fx.env, fx.state, logAbs, bid, snap, dispRound, resolveMb)).toBe(false);
      // 2b. Valid clean row followed by later failed row on same commit/tree fails closed
      fs.unlinkSync(logAbs);
      fx.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', diff_base: mb, findings: [] });
      expect(predecessorReviewCoversMergeBase(fx.dir, fx.env, fx.state, logAbs, bid, snap, dispRound, resolveMb)).toBe(true);
      fx.logReview({ pass: 2, status: 'issues_found', converged: false, gate: 'fail', base: 'main', diff_base: mb, findings: [] });
      expect(predecessorReviewCoversMergeBase(fx.dir, fx.env, fx.state, logAbs, bid, snap, dispRound, resolveMb)).toBe(false);
      // 2c. Strict-clean-only narrowing: issues_found row (even with ruled_certifiable: true) fails closed for diff narrowing
      fs.unlinkSync(logAbs);
      fx.logReview({
        pass: 1, status: 'issues_found', converged: false, base: 'main', diff_base: mb,
        findings: [{ fingerprint: 'src/d.ts:1:ruled', severity: 'CRITICAL', blocking: true, action: 'open' }],
      });
      expect(predecessorReviewCoversMergeBase(fx.dir, fx.env, fx.state, logAbs, bid, snap, { ...dispRound, status: 'issues_found', ruled_certifiable: true }, resolveMb)).toBe(false);
      expect(predecessorReviewCoversMergeBase(fx.dir, fx.env, fx.state, logAbs, bid, snap, dispRound, resolveMb)).toBe(false);
    }

    // 3. Unified pin enforcement across checkManifestGate, recordDispatchedRound, gstack-review-dispatch render, and resumeStage(alreadyBound)
    //    covering stripped bound_*, diff_base === bound_head, origin/main tip drift, dirty ignore=all submodule, and zero cap-refusal stop poisoning
    {
      const fx = makeFixture('feat/pin-unify-v1');
      // Add an ignore=all submodule on main so it exists across both predecessor and successor
      const subSrc = mkTmp('cbc-submod-');
      spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: subSrc, timeout: 15_000 });
      spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: subSrc, timeout: 15_000 });
      spawnSync('git', ['config', 'user.name', 'Test Author'], { cwd: subSrc, timeout: 15_000 });
      fs.writeFileSync(path.join(subSrc, 'lib.txt'), 'v1\n');
      spawnSync('git', ['add', '.'], { cwd: subSrc, timeout: 15_000 });
      spawnSync('git', ['commit', '-qm', 'init sub'], { cwd: subSrc, timeout: 15_000 });

      fx.git('checkout', '-q', 'main');
      fx.git('-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', subSrc, 'vendor/sub');
      fx.git('config', '-f', '.gitmodules', 'submodule.vendor/sub.ignore', 'all');
      fx.git('add', '.gitmodules', 'vendor/sub');
      fx.git('commit', '-qm', 'chore: add ignore=all submodule');
      fx.git('push', '-q', 'origin', 'main');
      fx.git('checkout', '-qb', 'feat/pin-unify-real');
      fx.commitFile('src/u.ts', 'export const u = 1;\n', 'feat: u1');
      const predOut = path.join(mkTmp('cbc-pin-pred-'), 'p1');
      expect(fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p1', '--out', predOut, '--', '--base', 'main']).status).toBe(0);
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [] });
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
      const snapHead = fx.head();
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'TASK-PIN-UNIFY', base: 'main' }).ok).toBe(true);
      fx.git('checkout', '-qb', 'feat/pin-unify-v2');
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'TASK-PIN-UNIFY', fromBranch: 'feat/pin-unify-real', toBranch: 'feat/pin-unify-v2', base: 'main' }).ok).toBe(true);
      fx.commitFile('src/u.ts', 'export const u = 2;\n', 'fix: u2');
      const h2 = fx.head();
      const t2 = fx.tree();
      const mb = fx.git('merge-base', 'main', 'HEAD');

      const succOut = path.join(mkTmp('cbc-pin-succ-'), 'p2');
      const dpSucc = fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p2', '--out', succOut, '--', '--base', 'main']);
      expect(dpSucc.status, String(dpSucc.stderr)).toBe(0);
      const mfPath = path.join(succOut, 'pass-manifest.json');
      const origMfRaw = fs.readFileSync(mfPath, 'utf8');
      const origMf = JSON.parse(origMfRaw);
      const targetReader = origMf.readers.find((r: any) => r.stage === 'specialists' || r.stage === 'first');
      const restoreMf = () => fs.writeFileSync(mfPath, origMfRaw);
      const stopCount = () => readBranchRoundSummary(fx.dir, fx.env, { base: 'main' })!.stops.length;

      // 3a. Stripped bound_merge_base fails closed in checkManifestGate + render + zero stops recorded
      const strippedMf = { ...origMf };
      delete strippedMf.bound_merge_base;
      fs.writeFileSync(mfPath, JSON.stringify(strippedMf, null, 2) + '\n');
      const gStripped = evaluateDispatchGate(fx.dir, fx.env, { kind: 'render', out: succOut, manifestPath: mfPath, role: 'specialist', base: 'main' })!;
      expect(gStripped.allowed).toBe(false);
      expect(gStripped.transientRefusal).toBe(true);
      const rStripped = fx.run('gstack-review-dispatch', ['render', '--role', 'specialist', '--name', 'security', '--diff-base', snapHead, '--out', succOut, '--base', 'main']);
      expect(rStripped.status).not.toBe(0);
      expect(stopCount()).toBe(0);

      // 3b. Tampered diff_base === bound_head (empty diff) fails closed in checkManifestGate + render + recordDispatchedRound
      fs.writeFileSync(mfPath, JSON.stringify({ ...origMf, diff_base: h2 }, null, 2) + '\n');
      expect(evaluateDispatchGate(fx.dir, fx.env, { kind: 'render', out: succOut, manifestPath: mfPath, role: 'specialist', base: 'main' })!.allowed).toBe(false);
      expect(fx.run('gstack-review-dispatch', ['render', '--role', 'specialist', '--name', 'security', '--diff-base', h2, '--out', succOut, '--base', 'main']).status).not.toBe(0);
      const sameHeadAdmit = recordDispatchedRound(fx.dir, fx.env, {
        out: mkTmp('cbc-samehead-'), passId: 'p3', ledger: path.join(mkTmp('cbc-samehead-l-'), 'l.jsonl'), merged: path.join(mkTmp('cbc-samehead-m-'), 'm.jsonl'),
        base: 'main', diffBase: h2, readerDiffBases: [h2], expectedHead: h2, expectedTree: t2, expectedMergeBase: mb, nextStep: 'full',
      });
      expect(sameHeadAdmit.ok).toBe(false);
      expect(sameHeadAdmit.gate.transientRefusal).toBe(true);
      expect(stopCount()).toBe(0);
      restoreMf();

      // 3c. Dirty ignore=all submodule fails closed in checkManifestGate, render, recordDispatchedRound, and resumeStage (even on alreadyBound reader!) with 0 stops written
      fs.writeFileSync(path.join(fx.dir, 'vendor/sub/lib.txt'), 'dirty-sub\n');
      const gSub = evaluateDispatchGate(fx.dir, fx.env, { kind: 'render', out: succOut, manifestPath: mfPath, role: 'specialist', base: 'main' })!;
      expect(gSub.allowed).toBe(false);
      expect(gSub.transientRefusal).toBe(true);
      expect(fx.run('gstack-review-dispatch', ['render', '--role', 'specialist', '--name', 'security', '--diff-base', snapHead, '--out', succOut, '--base', 'main']).status).not.toBe(0);
      const subAdmit = recordDispatchedRound(fx.dir, fx.env, {
        out: mkTmp('cbc-subadmit-'), passId: 'p3', ledger: path.join(mkTmp('cbc-subadmit-l-'), 'l.jsonl'), merged: path.join(mkTmp('cbc-subadmit-m-'), 'm.jsonl'),
        base: 'main', diffBase: snapHead, readerDiffBases: [snapHead], expectedHead: h2, expectedTree: t2, expectedMergeBase: mb, nextStep: 'full',
      });
      expect(subAdmit.ok).toBe(false);
      expect(subAdmit.gate.transientRefusal).toBe(true);
      // Mark reader collected (alreadyBound) -> resumeStage MUST STILL fail closed on dirty ignore=all submodule!
      const collectedMf = JSON.parse(origMfRaw);
      for (const r of collectedMf.readers) if (r.reader === targetReader.reader) r.state = 'collected';
      fs.writeFileSync(mfPath, JSON.stringify(collectedMf, null, 2) + '\n');
      const resAlreadyBound = fx.run('gstack-review-dispatch', ['resume', '--manifest', mfPath, '--reader', targetReader.reader]);
      expect(resAlreadyBound.status).not.toBe(0);
      expect(String(resAlreadyBound.stderr)).toContain('continuity-bounded revision moved during resume pre-render');
      expect(stopCount()).toBe(0);
      fs.writeFileSync(path.join(fx.dir, 'vendor/sub/lib.txt'), 'v1\n');
      restoreMf();

      // 3d. origin/main base-tip advance fails closed in checkManifestGate, render, and recordDispatchedRound with 0 stops written
      fx.git('checkout', '-q', 'main');
      fx.commitFile('README.md', '# main advanced tip\n', 'chore: advance main tip');
      fx.git('push', '-q', 'origin', 'main');
      fx.git('checkout', '-q', 'feat/pin-unify-v2');
      const gBase = evaluateDispatchGate(fx.dir, fx.env, { kind: 'render', out: succOut, manifestPath: mfPath, role: 'specialist', base: 'main' })!;
      expect(gBase.allowed).toBe(false);
      expect(gBase.transientRefusal).toBe(true);
      expect(fx.run('gstack-review-dispatch', ['render', '--role', 'specialist', '--name', 'security', '--diff-base', snapHead, '--out', succOut, '--base', 'main']).status).not.toBe(0);
      const baseAdmit = recordDispatchedRound(fx.dir, fx.env, {
        out: mkTmp('cbc-baseadmit-'), passId: 'p3', ledger: path.join(mkTmp('cbc-baseadmit-l-'), 'l.jsonl'), merged: path.join(mkTmp('cbc-baseadmit-m-'), 'm.jsonl'),
        base: 'main', diffBase: snapHead, readerDiffBases: [snapHead], expectedHead: h2, expectedTree: t2, expectedMergeBase: mb, nextStep: 'full',
      });
      expect(baseAdmit.ok).toBe(false);
      expect(baseAdmit.gate.transientRefusal).toBe(true);
      expect(stopCount()).toBe(0);
    }

    // 4. Existing ledger rollback: when pass() aborts mid-render with a pre-existing ledger, scratch-ledger staging leaves preLedger byte-for-byte untouched (no truncateSync, zero leaked rendered/cancelled events)
    {
      const fx = makeFixture('feat/ledger-trunc-v1');
      fx.commitFile('src/lt.ts', 'export const lt = 1;\n', 'feat: lt1');
      const outDir = mkTmp('cbc-trunc-out-');
      const preLedger = path.join(outDir, 'existing.jsonl');
      const preContent = JSON.stringify({ event: 'note', keep: true }) + '\n';
      fs.writeFileSync(preLedger, preContent);
      const extrasPath = path.join(mkTmp('cbc-trunc-extras-'), 'extras.json');
      fs.writeFileSync(extrasPath, JSON.stringify([{ name: 'missing-extra', prompt_file: path.join(outDir, 'no-such-prompt.md') }]) + '\n');
      const res = fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p1', '--out', outDir, '--ledger', preLedger, '--extras', extrasPath, '--', '--base', 'main']);
      expect(res.status).not.toBe(0);
      expect(fs.readFileSync(preLedger, 'utf8')).toBe(preContent);
      expect(fs.existsSync(path.join(outDir, 'pass-manifest.json'))).toBe(false);
    }
  }, 180_000);

  test('Case 10l: derived --findings clean row with noted/fixed items narrows cleanly; ruled_certifiable certifies same-tree but fails closed on changed work; render() checks per-reader r.diff_base for uncovered voices; pass resume normalizes origin/; rollback restores sidecars without truncating shared ledger', () => {
    // 1. E2E gstack-review-log --finish --findings with 1 INFORMATIONAL noted + 1 fixed item -> targeted_diff_review works (no hybrid-row rejection)
    {
      const fx = makeFixture('feat/derived-noted-v1');
      fx.commitFile('src/dn.ts', 'export const dn = 1;\n', 'feat: dn1');
      const predOut = path.join(mkTmp('cbc-dn-pred-'), 'p1');
      expect(fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p1', '--out', predOut, '--', '--base', 'main']).status).toBe(0);
      const findingsPath = path.join(fx.state, 'derived-noted-findings.jsonl');
      fs.writeFileSync(findingsPath, [
        JSON.stringify({ fingerprint: 'src/dn.ts:1:nit', severity: 'INFORMATIONAL', blocking: false, action: 'noted', summary: 'style note' }),
        JSON.stringify({ fingerprint: 'src/dn.ts:1:fixed', severity: 'CRITICAL', blocking: true, action: 'fixed', summary: 'fixed before log' }),
      ].join('\n') + '\n');
      const st = fx.run('gstack-review-log', ['--start', 'review']);
      expect(st.status, String(st.stderr)).toBe(0);
      const payload = {
        skill: 'review',
        timestamp: new Date().toISOString(),
        via: 'ship',
        pass: 1,
        review_scope: 'frozen',
        completed: true,
        converged: true,
        status: 'clean',
        base: 'main',
      };
      const fin = fx.run('gstack-review-log', [JSON.stringify(payload), '--finish', String(st.stdout).trim(), '--findings', findingsPath]);
      expect(fin.status, String(fin.stderr)).toBe(0);
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'TASK-DERIVED-NOTED', base: 'main' }).ok).toBe(true);
      fx.git('checkout', '-qb', 'feat/derived-noted-v2');
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'TASK-DERIVED-NOTED', fromBranch: 'feat/derived-noted-v1', toBranch: 'feat/derived-noted-v2', base: 'main' }).ok).toBe(true);
      fx.commitFile('src/dn.ts', 'export const dn = 2;\n', 'fix: dn2');
      const ev = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
      expect(ev.carried_history?.latest_review_covers_merge_base).toBe(true);
      expect(ev.decision.review_action).toBe('targeted_diff_review');
      expect(ev.decision.verified_diff_base).toBeTruthy();

      // Tampering findings_file breaks SHA-256 -> fails closed cleanly
      fs.appendFileSync(findingsPath, JSON.stringify({ fingerprint: 'src/dn.ts:1:tamper', severity: 'CRITICAL', blocking: true, action: 'open' }) + '\n');
      const evTampered = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
      expect(evTampered.carried_history?.latest_review_covers_merge_base).toBe(false);
      expect(evTampered.decision.review_action).toBe('full_review_required');
    }

    // 2. Real ruled-dispositioned predecessor (gstack-approvals rule):
    //    - same-tree rename certifies latest_certified=true & reuse_prior_review
    //    - changed edit fails closed to full_review_required (strict-clean-only narrowing)
    {
      const fx = makeFixture('feat/ruled-pred-v1');
      fx.commitFile('src/rp.ts', 'export const rp = 1;\n', 'feat: rp1');
      const predOut = path.join(mkTmp('cbc-rp-pred-'), 'p1');
      expect(fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p1', '--out', predOut, '--', '--base', 'main']).status).toBe(0);
      fx.logReview({
        pass: 1, status: 'issues_found', converged: false, base: 'main',
        findings: [{ fingerprint: 'src/rp.ts:1:ruled-note', severity: 'CRITICAL', blocking: true, action: 'open', summary: 'waived by owner' }],
      });
      const ruledHead = fx.head();
      const ruleRes = fx.run('gstack-approvals', [
        'rule', '--finding', 'src/rp.ts:1:ruled-note', '--head', ruledHead,
        '--reason', 'accepted for test', '--words', 'Owner ruled accepted', '--by', 'Test Owner',
      ]);
      expect(ruleRes.status, String(ruleRes.stderr)).toBe(0);
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'TASK-RULED-PRED', base: 'main' }).ok).toBe(true);
      fx.git('checkout', '-qb', 'feat/ruled-pred-v2');
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'TASK-RULED-PRED', fromBranch: 'feat/ruled-pred-v1', toBranch: 'feat/ruled-pred-v2', base: 'main' }).ok).toBe(true);
      // 2a. Same-tree rename: latest_certified=true and reuse_verified_review!
      const evSame = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
      expect(evSame.status).toBe('verified_unchanged');
      expect(evSame.carried_history?.latest_certified).toBe(true);
      expect(evSame.decision.review_action).toBe('reuse_verified_review');
      // 2b. Changed edit after ruled issues_found: fails closed to full_review_required!
      fx.commitFile('src/rp.ts', 'export const rp = 2;\n', 'fix: rp2');
      const evChanged = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
      expect(evChanged.status).toBe('verified_changed');
      expect(evChanged.carried_history?.latest_review_covers_merge_base).toBe(false);
      expect(evChanged.decision.review_action).toBe('full_review_required');
      expect(evChanged.decision.verified_diff_base).toBeUndefined();
    }

    // 3. Uncovered Step 11 voices on continuity-bounded manifest (r.diff_base=mergeBase while m.diff_base=snap.head):
    //    - render --role outside-voice --diff-base <mergeBase> succeeds
    //    - render --role outside-voice --diff-base <snap.head> refuses (cannot drop mergeBase..snap.head)
    //    - pass resume with --base origin/main succeeds when manifest was created with --base main
    //    - stage/resume rollback preserves existing shared ledger lines and restores overwritten briefs/outside-voice.diff
    {
      const fx = makeFixture('feat/voice-render-v1');
      fx.commitFile('src/vr.ts', 'export const vr = 1;\n', 'feat: vr1');
      const predOut = path.join(mkTmp('cbc-vr-pred-'), 'p1');
      expect(fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p1', '--out', predOut, '--', '--base', 'main']).status).toBe(0);
      // Log ONLY Step 9 review (NO Step 11 voices) -> voicesCovered=false -> voice r.diff_base = mergeBase!
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [] });
      const snapHead = fx.head();
      const mb = fx.git('merge-base', 'main', 'HEAD');
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'TASK-VOICE-RENDER', base: 'main' }).ok).toBe(true);
      fx.git('checkout', '-qb', 'feat/voice-render-v2');
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'TASK-VOICE-RENDER', fromBranch: 'feat/voice-render-v1', toBranch: 'feat/voice-render-v2', base: 'main' }).ok).toBe(true);
      fx.commitFile('src/vr.ts', 'export const vr = 2;\n', 'fix: vr2');

      const succOut = path.join(mkTmp('cbc-vr-succ-'), 'p2');
      const dp = fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p2', '--out', succOut, '--', '--base', 'main']);
      expect(dp.status, String(dp.stderr)).toBe(0);
      const mf = JSON.parse(fs.readFileSync(path.join(succOut, 'pass-manifest.json'), 'utf8'));
      expect(mf.continuity_bounded_diff).toBe(true);
      expect(mf.diff_base).toBe(snapHead);
      const adv = mf.readers.find((r: any) => r.role === 'adversarial-native');
      expect(adv?.diff_base).toBe(mb);

      // 3a. render --role adversarial-native and --role outside-voice with full mergeBase SUCCEED
      const rAdvFull = fx.run('gstack-review-dispatch', ['render', '--role', 'adversarial-native', '--diff-base', mb, '--out', succOut, '--base', 'main']);
      expect(rAdvFull.status, String(rAdvFull.stderr)).toBe(0);
      const rOvFull = fx.run('gstack-review-dispatch', ['render', '--role', 'outside-voice', '--diff-base', mb, '--out', succOut, '--base', 'main']);
      expect(rOvFull.status, String(rOvFull.stderr)).toBe(0);
      // 3b. render --role adversarial-native and --role outside-voice with narrowed snapHead REFUSE
      const rAdvNarrow = fx.run('gstack-review-dispatch', ['render', '--role', 'adversarial-native', '--diff-base', snapHead, '--out', succOut, '--base', 'main']);
      expect(rAdvNarrow.status).not.toBe(0);
      expect(String(rAdvNarrow.stderr)).toContain('continuity-bounded manifest diff_base mismatch on render');
      const rOvNarrow = fx.run('gstack-review-dispatch', ['render', '--role', 'outside-voice', '--diff-base', snapHead, '--out', succOut, '--base', 'main']);
      expect(rOvNarrow.status).not.toBe(0);
      expect(String(rOvNarrow.stderr)).toContain('continuity-bounded manifest diff_base mismatch on render');

      // 3c. pass resume with --base origin/main succeeds when manifest has base='main'
      const rOriginResume = fx.run('gstack-review-dispatch', ['pass', '--base', 'origin/main', '--pass', 'p2', '--out', succOut, '--', '--base', 'origin/main']);
      expect(rOriginResume.status, String(rOriginResume.stderr)).toBe(0);
      expect(String(rOriginResume.stdout)).toContain('resumed');

      // 3d. Real mid-render stage failure: reader #1 (outside-voice) overwrites briefs/outside-voice.diff and creates its brief BEFORE reader #2 (missing prompt_file) throws inside renderStage -> stageSnap.rollback() MUST restore ORIGINAL-DIFF-BYTES, remove new briefs, and leave shared m.ledger (incl. concurrent marker) byte-for-byte untouched!
      const mfPath = path.join(succOut, 'pass-manifest.json');
      const mfWithSidecarFail = JSON.parse(fs.readFileSync(mfPath, 'utf8'));
      mfWithSidecarFail.readers.push(
        { reader: 'outside-voice', role: 'outside-voice', stage: 'voices', state: 'planned', diff_base: mb },
        { reader: 'broken-voice', stage: 'voices', state: 'planned', prompt_file: path.join(succOut, 'missing-voice-prompt.md') },
      );
      fs.writeFileSync(mfPath, JSON.stringify(mfWithSidecarFail, null, 2) + '\n');
      const briefsDir = path.join(succOut, 'briefs');
      fs.mkdirSync(briefsDir, { recursive: true });
      const sidecar = path.join(briefsDir, 'outside-voice.diff');
      fs.writeFileSync(sidecar, 'ORIGINAL-DIFF-BYTES\n');
      const ledgerPath = path.join(succOut, 'review-ledger.jsonl');
      const concurrentMarker = JSON.stringify({ event: 'note', concurrent: 'keep-me' }) + '\n';
      fs.appendFileSync(ledgerPath, concurrentMarker);
      const exactLedgerBefore = fs.readFileSync(ledgerPath, 'utf8');
      const stFail = fx.run('gstack-review-dispatch', ['stage', '--manifest', mfPath, '--stage', 'voices']);
      expect(stFail.status).not.toBe(0);
      expect(String(stFail.stderr)).toContain('cannot read broken-voice');
      expect(fs.readFileSync(sidecar, 'utf8')).toBe('ORIGINAL-DIFF-BYTES\n');
      expect(fs.existsSync(path.join(briefsDir, 'outside-voice.prompt.md'))).toBe(false);
      expect(fs.readFileSync(ledgerPath, 'utf8')).toBe(exactLedgerBefore);
    }

    // 4. Covered Step 11 voices (r.diff_base === undefined, inherits m.diff_base === snapHead under review.panel=off):
    //    render --role adversarial-native --diff-base <snapHead> MUST succeed, while --diff-base <mb> refuses!
    {
      const fx = makeFixture('feat/cov-voice-render-v1');
      fx.git('checkout', '-q', 'main');
      fx.commitFile('.gstack/ship-policy.json', JSON.stringify({ min_gstack_version: '1.94.30.0', review: { panel: 'off' } }, null, 2) + '\n', 'chore: panel=off policy');
      fx.git('push', '-q', 'origin', 'main');
      fx.git('checkout', '-q', 'feat/cov-voice-render-v1');
      fx.git('rebase', '-q', 'main');
      fx.commitFile('src/cv.ts', 'export const cv = 1;\n', 'feat: cv1');
      const predOut = path.join(mkTmp('cbc-cv-pred-'), 'p1');
      expect(fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p1', '--out', predOut, '--', '--base', 'main']).status).toBe(0);
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [] });
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
      const snapHead = fx.head();
      const mb = fx.git('merge-base', 'main', 'HEAD');
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'TASK-COV-VOICE', base: 'main' }).ok).toBe(true);
      fx.git('checkout', '-qb', 'feat/cov-voice-render-v2');
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'TASK-COV-VOICE', fromBranch: 'feat/cov-voice-render-v1', toBranch: 'feat/cov-voice-render-v2', base: 'main' }).ok).toBe(true);
      fx.commitFile('src/cv.ts', 'export const cv = 2;\n', 'fix: cv2');
      const succOut = path.join(mkTmp('cbc-cv-succ-'), 'p2');
      const dp = fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p2', '--out', succOut, '--', '--base', 'main']);
      expect(dp.status, String(dp.stderr)).toBe(0);
      const mf = JSON.parse(fs.readFileSync(path.join(succOut, 'pass-manifest.json'), 'utf8'));
      expect(mf.continuity_bounded_diff).toBe(true);
      expect(mf.diff_base).toBe(snapHead);
      const adv = mf.readers.find((r: any) => r.role === 'adversarial-native');
      expect(adv).toBeTruthy();
      expect(adv.diff_base).toBeUndefined();
      // Covered voice accepts m.diff_base (snapHead) and rejects mergeBase
      const rNarrowOk = fx.run('gstack-review-dispatch', ['render', '--role', 'adversarial-native', '--diff-base', snapHead, '--out', succOut, '--base', 'main']);
      expect(rNarrowOk.status, String(rNarrowOk.stderr)).toBe(0);
      const rFullRefused = fx.run('gstack-review-dispatch', ['render', '--role', 'adversarial-native', '--diff-base', mb, '--out', succOut, '--base', 'main']);
      expect(rFullRefused.status).not.toBe(0);
      expect(String(rFullRefused.stderr)).toContain('continuity-bounded manifest diff_base mismatch on render');

      // 5. Failed resumeStage() inside renderReader MUST NOT mutate m.ledger (zero cancelled, zero stage-resumed), MUST preserve briefs/, and MUST leave the 1/1 resume attempt slot intact!
      const mfPath = path.join(succOut, 'pass-manifest.json');
      const ledgerPath = path.join(succOut, 'review-ledger.jsonl');
      const stVoices = fx.run('gstack-review-dispatch', ['stage', '--manifest', mfPath, '--stage', 'voices']);
      expect(stVoices.status, String(stVoices.stderr)).toBe(0);
      const mfAfterStage = JSON.parse(fs.readFileSync(mfPath, 'utf8'));
      const spec = mfAfterStage.readers.find((r: any) => r.state === 'rendered');
      expect(spec).toBeTruthy();
      const origPrompt = fs.readFileSync(spec.file, 'utf8');
      const ledgerBeforeFail = fs.readFileSync(ledgerPath, 'utf8');
      // Temporarily point spec.prompt_file at a missing path so renderReader fails mid-resume
      const brokenMf = JSON.parse(fs.readFileSync(mfPath, 'utf8'));
      const brokenSpec = brokenMf.readers.find((r: any) => r.reader === spec.reader);
      brokenSpec.prompt_file = path.join(succOut, 'missing-resume-prompt.md');
      fs.writeFileSync(mfPath, JSON.stringify(brokenMf, null, 2) + '\n');
      const resFail = fx.run('gstack-review-dispatch', ['resume', '--manifest', mfPath, '--reader', spec.reader]);
      expect(resFail.status).not.toBe(0);
      expect(fs.readFileSync(ledgerPath, 'utf8')).toBe(ledgerBeforeFail);
      expect(fs.readFileSync(spec.file, 'utf8')).toBe(origPrompt);
      // Restore valid manifest (without broken prompt_file) -> real resume MUST succeed (attempt slot was NOT exhausted!)
      fs.writeFileSync(mfPath, JSON.stringify(mfAfterStage, null, 2) + '\n');
      const resOk = fx.run('gstack-review-dispatch', ['resume', '--manifest', mfPath, '--reader', spec.reader]);
      expect(resOk.status, String(resOk.stderr)).toBe(0);
      expect(String(resOk.stdout)).toContain('STAGE_RESUME:');

      // 6. checkManifestGate() enforces continuity_bounded_diff pin BEFORE unconsumed_starts early resume return!
      const stTok = fx.run('gstack-review-log', ['--start', 'review']);
      expect(stTok.status, String(stTok.stderr)).toBe(0);
      const token = String(stTok.stdout).trim();
      const mkTok = fx.run('gstack-review-dispatch', ['mark', '--manifest', mfPath, '--log-start', 'review', '--token', token]);
      expect(mkTok.status, String(mkTok.stderr)).toBe(0);
      // Dirty the worktree -> evaluateDispatchGate MUST refuse even though unconsumed_starts matches this manifest!
      fs.writeFileSync(path.join(fx.dir, 'src/cv.ts'), 'export const cv = 999;\n');
      const gDirtyStart = evaluateDispatchGate(fx.dir, fx.env, { kind: 'stage', out: succOut, manifestPath: mfPath, stage: 'voices', base: 'main' })!;
      expect(gDirtyStart.allowed).toBe(false);
      expect(gDirtyStart.transientRefusal).toBe(true);
      expect(gDirtyStart.reason).toContain('continuity-bounded revision moved during manifest gate (stage)');
      fx.git('checkout', '--', 'src/cv.ts');
      // Base mismatch with unconsumed start MUST also refuse!
      const gBaseStart = evaluateDispatchGate(fx.dir, fx.env, { kind: 'stage', out: succOut, manifestPath: mfPath, stage: 'voices', base: 'other-branch' })!;
      expect(gBaseStart.allowed).toBe(false);
      expect(gBaseStart.transientRefusal).toBe(true);
      expect(gBaseStart.reason).toContain('continuity-bounded manifest base mismatch');
    }
  }, 180_000);
});
