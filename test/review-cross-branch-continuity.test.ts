/**
 * Cross-branch review continuity regression suite.
 *
 * Verifies the core invariant: review history follows proven work identity,
 * while shipping approval remains bound to the evidence it actually verified.
 *
 * Covers:
 *   1. Same proven task renamed (identical HEAD and re-branched identical tree/diff):
 *      retains prior rounds, findings, costs, and test receipts, and avoids a
 *      gratuitous fresh full review while keeping exact-head approval head-bound.
 *   2. Changed work on renamed branch:
 *      computes delta + affected dependencies, retains outstanding blockers,
 *      enforces mandatory fresh checks, explicit holds (ship_hold / stop_owner_hold),
 *      and invalidates stale exact-head approvals.
 *   3. Unrelated counterexample + ambiguous/incomplete evidence:
 *      keeps unrelated branches (even with identical tree or similar branch name)
 *      100% isolated and fails closed to a fresh full review on task-name-only
 *      claims, tampered lineage digests, or missing/tampered predecessor evidence.
 *   4. Installed CLI entrypoint invocation in an isolated temp git repository.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { branchRoundsPath, evaluateDispatchGate, readBranchRoundSummary, unresolvedCapStopAt } from '../lib/branch-review-rounds';
import { EXIT } from '../lib/headless-artifacts';
import {
  evaluateTaskContinuity,
  isValidTaskId,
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

  const env: NodeJS.ProcessEnv = {
    ...process.env,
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

  return { bare, dir, state, env, git, run, runViaPath, commitFile, logReview, head, tree };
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

function seedThreeCleanRounds(fx: ContinuityFixture) {
  fx.commitFile('src/auth.ts', 'export function verifyToken(tok: string): boolean {\n  return tok.length > 0;\n}\n', 'feat: initial token check');
  fx.logReview({
    pass: 1,
    status: 'issues_found',
    converged: false,
    issues_found: 1,
    critical: 1,
    findings: [
      { id: 'f1', file: 'src/auth.ts', line: 2, fingerprint: 'src/auth.ts:2:missing-expiry-check', severity: 'CRITICAL', summary: 'missing-expiry-check', blocking: true, action: 'fixed' },
    ],
  });

  fx.commitFile('src/auth.ts', 'export function verifyToken(tok: string, exp: number): boolean {\n  return tok.length > 0 && exp > Date.now();\n}\n', 'fix: check token expiry');
  fx.logReview({
    pass: 2,
    status: 'issues_found',
    converged: false,
    issues_found: 1,
    critical: 0,
    findings: [
      { id: 'f2', file: 'src/auth.ts', line: 2, fingerprint: 'src/auth.ts:2:missing-nonce-check', severity: 'HIGH', summary: 'missing-nonce-check', blocking: true, action: 'fixed' },
    ],
  });

  const finalRev = fx.commitFile(
    'src/auth.ts',
    'export function verifyToken(tok: string, exp: number, nonce: string): boolean {\n  return tok.length > 0 && exp > Date.now() && nonce.length >= 16;\n}\n',
    'fix: require nonce length',
  );
  fx.logReview({
    pass: 3,
    status: 'clean',
    converged: true,
    issues_found: 0,
    critical: 0,
    targeted_classes: ['auth'],
    findings: [],
  });
  fx.logReview({ status: 'clean', converged: true, issues_found: 0, critical: 0, findings: [] }, 'adversarial-review');
  return finalRev;
}

describe.skipIf(process.platform === 'win32')('cross-branch review continuity', () => {
  test('Case 1: same proven task renamed retains 3 rounds, findings, costs, receipts and avoids gratuitous full review (approval stays exact-head bound)', () => {
    const fx = makeFixture('feat/auth-hardening');
    const finalRev = seedThreeCleanRounds(fx);
    const beforeSummary = readBranchRoundSummary(fx.dir, fx.env, { base: 'main' });
    expect(beforeSummary?.rounds).toBe(3);
    expect(beforeSummary?.evidence.valid).toBe(true);

    const receiptRes = fx.run('gstack-review-continuity', [
      'receipt', '--task', 'task-auth-hardening', '--base', 'main',
      '--id', 'auth-unit-tests', '--command', 'bun test test/auth.test.ts', '--status', 'pass',
    ]);
    expect(receiptRes.status, String(receiptRes.stderr)).toBe(0);

    const approveRes = fx.run('gstack-review-continuity', [
      'approve-head', '--task', 'task-auth-hardening',
      '--id', 'approval-1', '--scope', 'verified ship approval', '--by', 'reviewer',
    ]);
    expect(approveRes.status, String(approveRes.stderr)).toBe(0);

    const snapRes = fx.run('gstack-review-continuity', [
      'snapshot', '--task', 'task-auth-hardening', '--base', 'main',
      '--review-cost', '4.5', '--impl-cost', '2.25', '--elapsed-sec', '900',
    ]);
    expect(snapRes.status, String(snapRes.stderr)).toBe(0);

    // Rename / re-branch at the exact same commit
    fx.git('checkout', '-qb', 'feat/auth-hardening-renamed');
    const transRes = fx.run('gstack-review-continuity', [
      'transition', '--task', 'task-auth-hardening',
      '--from', 'feat/auth-hardening', '--to', 'feat/auth-hardening-renamed', '--base', 'main',
    ]);
    expect(transRes.status, String(transRes.stderr)).toBe(0);

    // Library-level summary carries all 3 verified rounds
    const summary = readBranchRoundSummary(fx.dir, fx.env, { base: 'main' });
    expect(summary).not.toBeNull();
    expect(summary!.rounds).toBe(3);
    expect(summary!.unresolved_blockers).toEqual([]);
    expect(summary!.evidence.valid).toBe(true);

    // Actual review decision via gstack-review-plan avoids gratuitous fresh full review
    const planJsonRes = fx.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--json']);
    expect(planJsonRes.status, String(planJsonRes.stderr)).toBe(0);
    const plan = JSON.parse(String(planJsonRes.stdout));
    expect(plan.task_continuity?.status).toBe('verified_unchanged');
    expect(plan.task_continuity?.carried_history?.rounds).toBe(3);
    expect(plan.task_continuity?.carried_history?.findings_closed).toBeGreaterThanOrEqual(2);
    expect(plan.task_continuity?.carried_history?.costs?.total_cost_usd).toBeCloseTo(6.75, 2);
    expect(plan.task_continuity?.carried_history?.test_receipts?.length).toBe(1);
    expect(plan.task_continuity?.mandatory_fresh_checks?.test_receipts_fresh).toBe(true);
    expect(plan.task_continuity?.exact_head_approval?.valid).toBe(true);
    expect(plan.task_continuity?.decision?.review_action).toBe('reuse_verified_review');
    expect(plan.task_continuity?.decision?.gratuitous_full_review_avoided).toBe(true);
    expect(plan.next.step).toBe('done');
    expect(plan.dispatches).toEqual([]);

    // Actual dispatch produces PASS: none next=done and creates zero review manifests
    const outDir = mkTmp('cbc-dispatch-case1-');
    const dispatchRes = fx.run('gstack-review-dispatch', ['pass', '--pass', 'p1', '--out', outDir, '--base', 'main', '--', '--gate-tagged', '0']);
    expect(dispatchRes.status, String(dispatchRes.stderr)).toBe(0);
    expect(String(dispatchRes.stdout)).toContain('PASS: none next=done');
    expect(countManifests(outDir)).toBe(0);

    // Re-branch with a new commit SHA (amended message) but identical tree, merge-base, and diff:
    // Review history still carries with NO gratuitous full review, while exact-head approval stays bound to oldHead.
    fx.git('checkout', '-qb', 'feat/auth-hardening-rebranched');
    fx.git('commit', '--amend', '--no-edit', '-m', 'fix: require nonce length (re-branched)');
    expect(fx.head()).not.toBe(finalRev.head);
    expect(fx.tree()).toBe(finalRev.tree);

    const rebranchTrans = fx.run('gstack-review-continuity', [
      'transition', '--task', 'task-auth-hardening',
      '--from', 'feat/auth-hardening', '--to', 'feat/auth-hardening-rebranched', '--base', 'main',
    ]);
    expect(rebranchTrans.status, String(rebranchTrans.stderr)).toBe(0);

    const rebranchPlanRes = fx.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--json']);
    expect(rebranchPlanRes.status, String(rebranchPlanRes.stderr)).toBe(0);
    const rebranchPlan = JSON.parse(String(rebranchPlanRes.stdout));
    expect(rebranchPlan.task_continuity?.status).toBe('verified_unchanged');
    expect(rebranchPlan.task_continuity?.carried_history?.rounds).toBe(3);
    expect(rebranchPlan.task_continuity?.decision?.review_action).toBe('reuse_verified_review');
    expect(rebranchPlan.next.step).toBe('done');
    expect(rebranchPlan.dispatches).toEqual([]);
    expect(rebranchPlan.task_continuity?.exact_head_approval?.valid).toBe(false);
    expect(rebranchPlan.task_continuity?.exact_head_approval?.requires_refresh).toBe(true);
    expect(rebranchPlan.task_continuity?.decision?.approval_transferred).toBe(false);
  }, 30_000);

  test('Case 1c: zero-ceremony git branch -m rename uses auto-captured snapshot with no manual snapshot step', () => {
    const fx = makeFixture('feat/zero-ceremony');
    seedThreeCleanRounds(fx);

    // Rename directly with git branch -m (deleting the old ref) without ever running manual snapshot
    fx.git('branch', '-m', 'feat/zero-ceremony', 'feat/zero-ceremony-renamed');
    const transRes = fx.run('gstack-review-continuity', [
      'transition', '--task', 'task-zero-ceremony',
      '--from', 'feat/zero-ceremony', '--to', 'feat/zero-ceremony-renamed', '--base', 'main',
    ]);
    expect(transRes.status, String(transRes.stderr)).toBe(0);

    const summary = readBranchRoundSummary(fx.dir, fx.env, { base: 'main' });
    expect(summary?.rounds).toBe(3);
    expect(summary?.evidence.valid).toBe(true);

    const plan = JSON.parse(String(fx.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--json']).stdout));
    expect(plan.task_continuity?.status).toBe('verified_unchanged');
    expect(plan.task_continuity?.carried_history?.rounds).toBe(3);
    expect(plan.task_continuity?.decision?.review_action).toBe('reuse_verified_review');
    expect(plan.next.step).toBe('done');
    expect(plan.dispatches).toEqual([]);

    const outDir = mkTmp('cbc-dispatch-zero-ceremony-');
    const disp = fx.run('gstack-review-dispatch', ['pass', '--pass', 'p1', '--out', outDir, '--base', 'main', '--', '--gate-tagged', '0']);
    expect(disp.status, String(disp.stderr)).toBe(0);
    expect(String(disp.stdout)).toContain('PASS: none next=done');
    expect(countManifests(outDir)).toBe(0);
  }, 30_000);

  test('Case 2a: clean renamed branch with non-risk edit verifies delta + affected deps, enforces $150 cap, invalidates approval, and finishes without infinite loop', () => {
    const fx = makeFixture('feat/math-helper');
    fx.commitFile('src/math.ts', 'export function add(a: number, b: number): number {\n  return a + b;\n}\n', 'feat: add helper');
    fx.commitFile('src/calc.ts', "import { add } from './math';\nexport function sum(a: number, b: number): number { return add(a, b); }\n", 'feat: calc uses math');
    fx.commitFile('src/ui.ts', "import { sum } from './calc';\nexport function render(a: number, b: number): string { return String(sum(a, b)); }\n", 'feat: ui uses calc');
    fx.commitFile('test/math.test.ts', "import { add } from '../src/math';\nexport const ok = add(1, 2) === 3;\n", 'test: math test');

    fx.logReview({ pass: 1, status: 'issues_found', converged: false, issues_found: 1, critical: 1, findings: [{ id: 'm1', file: 'src/math.ts', line: 2, fingerprint: 'src/math.ts:2:nan-input', severity: 'CRITICAL', summary: 'nan-input', blocking: true, action: 'fixed' }] });
    const preRenameRev = fx.commitFile('src/math.ts', 'export function add(a: number, b: number): number {\n  if (Number.isNaN(a) || Number.isNaN(b)) return 0;\n  return a + b;\n}\n', 'fix: guard NaN');
    fx.logReview({ pass: 2, status: 'clean', converged: true, issues_found: 0, critical: 0, findings: [] });
    fx.logReview({ status: 'clean', converged: true, issues_found: 0, critical: 0, findings: [] }, 'adversarial-review');

    expect(fx.run('gstack-review-continuity', [
      'receipt', '--task', 'task-math-helper', '--base', 'main',
      '--id', 'math-tests', '--command', 'bun test test/math.test.ts', '--status', 'pass',
    ]).status).toBe(0);
    expect(fx.run('gstack-review-continuity', [
      'approve-head', '--task', 'task-math-helper',
      '--id', 'approval-old', '--scope', 'pre-rename head approval', '--by', 'reviewer',
    ]).status).toBe(0);
    expect(fx.run('gstack-review-continuity', [
      'hold', '--task', 'task-math-helper',
      '--kind', 'ship_hold', '--reason', 'awaiting release window', '--by', 'owner',
    ]).status).toBe(0);
    expect(fx.run('gstack-review-continuity', [
      'snapshot', '--task', 'task-math-helper', '--base', 'main',
      '--review-cost', '5.0', '--impl-cost', '3.0', '--elapsed-sec', '1200',
    ]).status).toBe(0);

    // Rename and commit a small clean delta
    fx.git('checkout', '-qb', 'feat/math-helper-v2');
    expect(fx.run('gstack-review-continuity', [
      'transition', '--task', 'task-math-helper',
      '--from', 'feat/math-helper', '--to', 'feat/math-helper-v2', '--base', 'main',
    ]).status).toBe(0);
    fx.commitFile('src/math.ts', 'export function add(a: number, b: number): number {\n  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;\n  return a + b;\n}\n', 'fix: guard Infinity');

    const planRes = fx.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--json']);
    expect(planRes.status, String(planRes.stderr)).toBe(0);
    const plan = JSON.parse(String(planRes.stdout));
    expect(plan.task_continuity?.status).toBe('verified_changed');
    expect(plan.task_continuity?.carried_history?.rounds).toBe(2);
    expect(plan.task_continuity?.carried_history?.costs?.total_cost_usd).toBeCloseTo(8.0, 2);
    expect(plan.task_continuity?.delta?.changed_files).toContain('src/math.ts');
    expect(plan.task_continuity?.delta?.affected_dependencies).toContain('src/calc.ts');
    expect(plan.task_continuity?.delta?.affected_dependencies).toContain('src/ui.ts');
    expect(plan.task_continuity?.delta?.affected_tests).toContain('test/math.test.ts');
    expect(plan.task_continuity?.mandatory_fresh_checks?.required).toBe(true);
    expect(plan.task_continuity?.mandatory_fresh_checks?.test_receipts_fresh).toBe(false);
    expect(plan.task_continuity?.exact_head_approval?.valid).toBe(false);
    expect(plan.task_continuity?.decision?.approval_transferred).toBe(false);
    expect(plan.task_continuity?.active_holds?.ship_hold?.active).toBe(true);
    expect(plan.task_continuity?.active_holds?.blocking_ship).toBe(true);
    expect(plan.task_continuity?.decision?.ship_allowed).toBe(false);
    expect(plan.next.step).toBe('scoped');
    expect(plan.fix_range?.base).toBe(preRenameRev.head);
    for (const d of plan.dispatches) {
      for (const k of d.keep ?? []) expect(String(k).startsWith(':(top,literal)')).toBe(true);
    }

    // $150 objective cost ceiling blocks verify_delta via convergence gate
    const overCostGate = evaluateDispatchGate(fx.dir, { ...fx.env, GSTACK_OBJECTIVE_COST_USD: '200' }, { kind: 'plan', nextStep: 'full', base: 'main' });
    expect(overCostGate?.allowed).toBe(false);

    // Active ship_hold blocks unresolvedCapStopAt (gstack-ship-receipt write)
    const shipGate = unresolvedCapStopAt(fx.dir, fx.env, { head: fx.head(), base: 'main' });
    expect(shipGate.blocked).toBe(true);
    if (shipGate.blocked) expect(shipGate.reason).toContain('ship_hold');

    // Clearable stop_owner_hold with permanent-keyword text in --reason blocks dispatch, and clearing unblocks cleanly
    expect(fx.run('gstack-review-continuity', [
      'hold', '--task', 'task-math-helper',
      '--kind', 'stop_owner_hold', '--reason', 'checking stop_scope_drift before proceed', '--by', 'owner',
    ]).status).toBe(0);
    const heldOut = mkTmp('cbc-dispatch-case2-hold-');
    const heldDispatch = fx.run('gstack-review-dispatch', ['pass', '--pass', 'p0', '--out', heldOut, '--base', 'main', '--', '--gate-tagged', '0']);
    expect(heldDispatch.status).toBe(EXIT.refused);
    expect(countManifests(heldOut)).toBe(0);

    expect(fx.run('gstack-review-continuity', [
      'hold', '--task', 'task-math-helper',
      '--kind', 'stop_owner_hold', '--reason', 'owner resumed verification', '--by', 'owner', '--clear',
    ]).status).toBe(0);
    const resumedPlan = JSON.parse(String(fx.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--json']).stdout));
    expect(resumedPlan.task_continuity?.active_holds?.stop_owner_hold).toBeNull();
    expect(resumedPlan.task_continuity?.active_holds?.ship_hold?.active).toBe(true);
    expect(resumedPlan.next.step).toBe('scoped');

    // Dispatch runs scoped delta verification bound to predecessor head and includes affected deps in manifest learnings
    const deltaOut = mkTmp('cbc-dispatch-case2-delta-');
    const deltaDispatch = fx.run('gstack-review-dispatch', ['pass', '--pass', 'p1', '--out', deltaOut, '--base', 'main', '--', '--gate-tagged', '0']);
    expect(deltaDispatch.status, String(deltaDispatch.stderr)).toBe(0);
    expect(countManifests(deltaOut)).toBe(1);
    const manifest = JSON.parse(fs.readFileSync(path.join(deltaOut, 'pass-manifest.json'), 'utf8'));
    expect(manifest.diff_base).toBe(preRenameRev.head);
    expect(String(manifest.learnings ?? '')).toContain('src/calc.ts');
    expect(String(manifest.learnings ?? '')).toContain('src/ui.ts');

    // Completing a clean pass at HEAD exits verify_delta without infinite loop
    fx.logReview({ pass: 1, status: 'clean', converged: true, issues_found: 0, critical: 0, findings: [], scope: 'scoped' });
    const postDeltaPlan = JSON.parse(String(fx.run('gstack-review-plan', ['--base', 'main', '--pass', '1', '--last', 'full', '--gate-tagged', '0', '--json']).stdout));
    expect(postDeltaPlan.next.step).not.toBe('scoped');
  }, 30_000);

  test('Case 2b: predecessor with open CRITICAL blocker cannot launder blocker via verify_delta on rename + edit', () => {
    const fx = makeFixture('feat/open-blocker');
    const preRev = fx.commitFile('src/worker.ts', 'export function run(n: number): number { return n; }\n', 'feat: worker');
    fx.logReview({
      pass: 1, status: 'issues_found', converged: false, issues_found: 1, critical: 1,
      findings: [{ id: 'w1', file: 'src/worker.ts', line: 1, fingerprint: 'src/worker.ts:1:unbounded-retry', severity: 'CRITICAL', summary: 'unbounded-retry', blocking: true, action: 'open' }],
    });
    fx.git('checkout', '-qb', 'feat/open-blocker-v2');
    expect(fx.run('gstack-review-continuity', ['transition', '--task', 'task-open-blocker', '--from', 'feat/open-blocker', '--to', 'feat/open-blocker-v2', '--base', 'main']).status).toBe(0);
    fx.commitFile('src/unrelated.ts', 'export const ok = true;\n', 'chore: unrelated edit');

    const summary = readBranchRoundSummary(fx.dir, fx.env, { base: 'main' });
    expect(summary?.rounds).toBe(1);
    expect(summary?.unresolved_blockers).toContain('src/worker.ts:1:unbounded-retry');
    expect(summary?.task_continuity?.decision.review_action).toBe('full_review_required');

    // gstack-review-log refuses --fix-range on a branch with no prior local pass
    expect(fx.run('gstack-review-log', ['--start', 'review', '--fix-range']).status).toBe(1);
    // Even if a fix-range/scoped clean row is present in the branch log, it must NOT clear carried CRITICAL blocker
    const logPath = readBranchRoundSummary(fx.dir, fx.env, { base: 'main' })!.review_log;
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.appendFileSync(logPath, JSON.stringify({
      skill: 'review', via: 'ship', pass: 1, scope: 'fix-range', review_scope: 'scoped',
      commit_full: fx.head(), commit: fx.head().slice(0, 7), tree: fx.tree(), wtree: fx.tree(),
      timestamp: new Date().toISOString(), completed: true, converged: true, status: 'clean',
      issues_found: 0, critical: 0, informational: 0, findings: [],
      review_binding: { state: 'verified', start_wtree: fx.tree(), end_wtree: fx.tree() },
    }) + '\n');
    const afterScoped = readBranchRoundSummary(fx.dir, fx.env, { base: 'main' });
    expect(afterScoped?.unresolved_blockers).toContain('src/worker.ts:1:unbounded-retry');
    expect(afterScoped?.evidence.valid).toBe(false);
  }, 30_000);

  test('Case 3: unrelated task (even with identical tree or similar branch name) stays 100% isolated and ambiguous/tampered evidence fails closed to full review', () => {
    const fx = makeFixture('feat/auth-hardening');
    const finalRev = seedThreeCleanRounds(fx);

    expect(fx.run('gstack-review-continuity', [
      'receipt', '--task', 'task-auth-hardening', '--base', 'main',
      '--id', 'auth-tests', '--command', 'bun test test/auth.test.ts', '--status', 'pass',
    ]).status).toBe(0);
    expect(fx.run('gstack-review-continuity', [
      'approve-head', '--task', 'task-auth-hardening',
      '--id', 'approval-alpha', '--scope', 'ship approval', '--by', 'reviewer',
    ]).status).toBe(0);
    expect(fx.run('gstack-review-continuity', [
      'snapshot', '--task', 'task-auth-hardening', '--base', 'main',
      '--review-cost', '4.5', '--impl-cost', '1.5', '--elapsed-sec', '600',
    ]).status).toBe(0);

    // 3a: Unrelated branch with IDENTICAL tree SHA & diff against main
    fx.git('checkout', '-qb', 'feat/unrelated-same-tree', 'main');
    fx.commitFile(
      'src/auth.ts',
      'export function verifyToken(tok: string, exp: number, nonce: string): boolean {\n  return tok.length > 0 && exp > Date.now() && nonce.length >= 16;\n}\n',
      'feat: unrelated identical implementation',
    );
    expect(fx.tree()).toBe(finalRev.tree);

    const unrelatedSummary = readBranchRoundSummary(fx.dir, fx.env, { base: 'main' });
    expect(unrelatedSummary?.rounds).toBe(0);
    const unrelatedPlan = JSON.parse(String(fx.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--json']).stdout));
    expect(unrelatedPlan.task_continuity?.status).toBe('none');
    expect(unrelatedPlan.task_continuity?.decision?.approval_transferred).toBe(false);
    expect(unrelatedPlan.next.step).toBe('full');
    expect(unrelatedPlan.dispatches.length).toBeGreaterThan(0);

    // 3b: Claiming task name alone (--task / env) without cryptographic binding fails closed
    const taskNameOnly = JSON.parse(String(fx.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--task', 'task-auth-hardening', '--json']).stdout));
    expect(taskNameOnly.task_continuity?.status).toBe('ambiguous_fail_closed');
    expect(taskNameOnly.task_continuity?.decision?.approval_transferred).toBe(false);
    expect(taskNameOnly.task_continuity?.decision?.review_action).toBe('full_review_required');
    expect(taskNameOnly.next.step).toBe('full');
    expect(taskNameOnly.dispatches.length).toBeGreaterThan(0);

    // 3c: Similar branch name without continuity binding stays isolated
    fx.git('checkout', '-qb', 'feat/auth-hardening-copy', 'feat/auth-hardening');
    const similarNamePlan = JSON.parse(String(fx.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--json']).stdout));
    expect(similarNamePlan.task_continuity?.status).toBe('none');
    expect(similarNamePlan.task_continuity?.decision?.approval_transferred).toBe(false);
    expect(similarNamePlan.next.step).toBe('full');
    expect(similarNamePlan.dispatches.length).toBeGreaterThan(0);

    // 3d: Tampered lineage digest fails closed to full review
    fx.git('checkout', '-qb', 'feat/auth-tampered', 'feat/auth-hardening');
    expect(fx.run('gstack-review-continuity', [
      'transition', '--task', 'task-auth-hardening',
      '--from', 'feat/auth-hardening', '--to', 'feat/auth-tampered', '--base', 'main',
    ]).status).toBe(0);

    const contBranchesDir = path.join(fx.state, 'projects', branchRoundsPath(fx.dir, fx.env).slug, 'review-continuity', 'branches');
    const bindingFiles = fs.readdirSync(contBranchesDir).filter(f => f.endsWith('.json'));
    expect(bindingFiles.length).toBeGreaterThan(0);
    const tamperedPath = path.join(contBranchesDir, bindingFiles.find(f => f.includes('tampered')) ?? bindingFiles[0]!);
    const bindingObj = JSON.parse(fs.readFileSync(tamperedPath, 'utf8'));
    bindingObj.lineage_digest = '0'.repeat(64);
    fs.writeFileSync(tamperedPath, JSON.stringify(bindingObj, null, 2));

    const tamperedPlan = JSON.parse(String(fx.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--json']).stdout));
    expect(tamperedPlan.task_continuity?.status).toBe('ambiguous_fail_closed');
    expect(tamperedPlan.task_continuity?.decision?.approval_transferred).toBe(false);
    expect(tamperedPlan.next.step).toBe('full');
    expect(tamperedPlan.dispatches.length).toBeGreaterThan(0);

    // 3e: Tampered/missing predecessor review log fails closed even with valid binding
    fx.git('checkout', '-qb', 'feat/auth-corrupt-source', 'feat/auth-hardening');
    expect(fx.run('gstack-review-continuity', [
      'transition', '--task', 'task-auth-hardening',
      '--from', 'feat/auth-hardening', '--to', 'feat/auth-corrupt-source', '--base', 'main',
    ]).status).toBe(0);
    const predLogPath = branchRoundsPath(fx.dir, fx.env, 'feat/auth-hardening').reviewLog;
    fs.appendFileSync(predLogPath, '{"tampered":true}\n');

    const corruptPlan = JSON.parse(String(fx.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--json']).stdout));
    expect(corruptPlan.task_continuity?.status).toBe('ambiguous_fail_closed');
    expect(corruptPlan.task_continuity?.decision?.approval_transferred).toBe(false);
    expect(corruptPlan.next.step).toBe('full');
    expect(corruptPlan.dispatches.length).toBeGreaterThan(0);
  }, 30_000);

  test('Case 4: installed CLI entrypoints execute cleanly from an isolated install prefix in a temp git repository', () => {
    const fx = makeFixture('feat/cli-installed-check');
    seedThreeCleanRounds(fx);

    const helpRes = fx.runViaPath('gstack-review-continuity', ['--help']);
    expect(helpRes.status, String(helpRes.stderr)).toBe(0);
    expect(String(helpRes.stdout)).toContain('gstack-review-continuity');

    expect(fx.runViaPath('gstack-review-continuity', [
      'receipt', '--task', 'task-cli-check', '--base', 'main',
      '--id', 'cli-tests', '--command', 'bun test', '--status', 'pass',
    ]).status).toBe(0);
    expect(fx.runViaPath('gstack-review-continuity', [
      'snapshot', '--task', 'task-cli-check', '--base', 'main',
      '--review-cost', '2.0', '--impl-cost', '1.0', '--elapsed-sec', '300',
    ]).status).toBe(0);

    fx.git('checkout', '-qb', 'feat/cli-installed-renamed');
    expect(fx.runViaPath('gstack-review-continuity', [
      'transition', '--task', 'task-cli-check',
      '--from', 'feat/cli-installed-check', '--to', 'feat/cli-installed-renamed', '--base', 'main',
    ]).status).toBe(0);

    const verifyRes = fx.runViaPath('gstack-review-continuity', ['verify', '--base', 'main']);
    expect(verifyRes.status, String(verifyRes.stderr)).toBe(0);
    expect(String(verifyRes.stdout)).toContain('TASK_CONTINUITY:');
    expect(String(verifyRes.stdout)).toContain('status=verified_unchanged');

    const planText = fx.runViaPath('gstack-review-plan', ['--base', 'main']);
    expect(planText.status, String(planText.stderr)).toBe(0);
    expect(String(planText.stdout)).toContain('TASK_CONTINUITY:');
    expect(String(planText.stdout)).toContain('NEXT: done');

    const outDir = mkTmp('cbc-cli-dispatch-');
    const dispRes = fx.runViaPath('gstack-review-dispatch', ['pass', '--pass', 'p1', '--out', outDir, '--base', 'main']);
    expect(dispRes.status, String(dispRes.stderr)).toBe(0);
    expect(String(dispRes.stdout)).toContain('PASS: none next=done');
    expect(countManifests(outDir)).toBe(0);

    // Also verify running from a separate installed prefix outside the repo checkout
    const installPrefix = mkTmp('cbc-installed-prefix-');
    fs.symlinkSync(path.join(ROOT, 'bin'), path.join(installPrefix, 'bin'));
    fs.symlinkSync(path.join(ROOT, 'lib'), path.join(installPrefix, 'lib'));
    fs.symlinkSync(path.join(ROOT, 'package.json'), path.join(installPrefix, 'package.json'));
    const installedPath = path.join(installPrefix, 'bin') + path.delimiter + (process.env.PATH ?? '').replace(path.join(ROOT, 'bin'), '');
    const installedVerify = spawnSync(path.join(installPrefix, 'bin', 'gstack-review-continuity'), ['verify', '--base', 'main', '--json'], {
      cwd: fx.dir, encoding: 'utf8', timeout: 30_000, env: { ...fx.env, PATH: installedPath },
    });
    expect(installedVerify.status, String(installedVerify.stderr)).toBe(0);
    const verifiedObj = JSON.parse(String(installedVerify.stdout));
    expect(verifiedObj.status).toBe('verified_unchanged');
    expect(verifiedObj.decision.review_action).toBe('reuse_verified_review');

    const installedPlan = spawnSync(path.join(installPrefix, 'bin', 'gstack-review-plan'), ['--base', 'main', '--json'], {
      cwd: fx.dir, encoding: 'utf8', timeout: 30_000, env: { ...fx.env, PATH: installedPath },
    });
    expect(installedPlan.status, String(installedPlan.stderr)).toBe(0);
    const installedPlanObj = JSON.parse(String(installedPlan.stdout));
    expect(installedPlanObj.next.step).toBe('done');
    expect(installedPlanObj.dispatches).toEqual([]);
  }, 30_000);
});

describe('review-task-continuity library invariants', () => {
  test('rejects invalid task IDs and path-traversal attempts', () => {
    expect(isValidTaskId('task-123')).toBe(true);
    expect(isValidTaskId('../escape')).toBe(false);
    expect(isValidTaskId('a/b')).toBe(false);
    expect(isValidTaskId('')).toBe(false);
  });

  test('enforces base-move invalidation, dirty-tree invalidation, ship_hold on unchanged branch, conflicting bindings, and lab-to-stable isolation', () => {
    const fx = makeFixture('feat/lib-invariants');
    fx.env.GSTACK_PROJECT_SLUG = 'lib-invariants-repo';
    const rev = fx.commitFile('src/mod.ts', 'export const k = 1;\n', 'feat: mod');
    // Write an authoritative verified review-log row directly so this test is cross-platform
    const loc = branchRoundsPath(fx.dir, fx.env);
    fs.mkdirSync(path.dirname(loc.reviewLog), { recursive: true });
    fs.writeFileSync(loc.reviewLog, JSON.stringify({
      skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen',
      commit: rev.head, wtree: rev.tree, timestamp: new Date().toISOString(),
      completed: true, converged: true, status: 'clean',
      issues_found: 0, critical: 0, informational: 0, findings: [],
      review_binding: { state: 'verified', start_wtree: rev.tree, end_wtree: rev.tree },
    }) + '\n');

    expect(recordTaskTestReceipt(fx.dir, fx.env, { taskId: 'task-lib', base: 'main', id: 'unit', command: 'bun test', status: 'pass' }).ok).toBe(true);
    expect(recordExactHeadApproval(fx.dir, fx.env, { taskId: 'task-lib', approvalId: 'appr-1', scope: 'ship', by: 'owner' }).ok).toBe(true);
    expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'task-lib', base: 'main', reviewCostUsd: 3.5, implCostUsd: 1.5, elapsedWallSeconds: 200 }).ok).toBe(true);

    // Rename & transition
    fx.git('checkout', '-qb', 'feat/lib-invariants-renamed');
    expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'task-lib', fromBranch: 'feat/lib-invariants', toBranch: 'feat/lib-invariants-renamed', base: 'main' }).ok).toBe(true);

    // Active ship_hold on unchanged branch avoids gratuitous full review while blocking shipping & approval transfer
    expect(recordTaskHold(fx.dir, fx.env, { taskId: 'task-lib', kind: 'ship_hold', reason: 'release window closed', by: 'owner' }).ok).toBe(true);
    const heldUnchanged = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' });
    expect(heldUnchanged?.status).toBe('verified_unchanged');
    expect(heldUnchanged?.decision.review_action).toBe('reuse_verified_review');
    expect(heldUnchanged?.active_holds.blocking_ship).toBe(true);
    expect(heldUnchanged?.decision.ship_allowed).toBe(false);
    expect(heldUnchanged?.decision.approval_transferred).toBe(false);

    // Clear ship_hold -> unchanged verified becomes ship_allowed
    expect(recordTaskHold(fx.dir, fx.env, { taskId: 'task-lib', kind: 'ship_hold', reason: 'window open', by: 'owner', clear: true }).ok).toBe(true);
    const unheld = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' });
    expect(unheld?.decision.ship_allowed).toBe(true);
    expect(unheld?.decision.approval_transferred).toBe(true);

    // Self-actor authorization rejects gstack/agent/bot on hold and approve-head
    expect(recordTaskHold(fx.dir, fx.env, { taskId: 'task-lib', kind: 'ship_hold', reason: 'bypass', by: 'gstack', clear: true }).ok).toBe(false);
    expect(recordExactHeadApproval(fx.dir, fx.env, { taskId: 'task-lib', scope: 'ship', by: 'agent' }).ok).toBe(false);

    // GSTACK_REVIEW_TASK_ID mismatch fails closed while STILL enforcing active ship_hold/stop_owner_hold
    expect(recordTaskHold(fx.dir, fx.env, { taskId: 'task-lib', kind: 'stop_owner_hold', reason: 'paused', by: 'owner' }).ok).toBe(true);
    const mismatchHeld = evaluateTaskContinuity(fx.dir, { ...fx.env, GSTACK_REVIEW_TASK_ID: 'wrong-task' }, { base: 'main' });
    expect(mismatchHeld?.status).toBe('ambiguous_fail_closed');
    expect(mismatchHeld?.active_holds.blocking_dispatch).toBe(true);
    expect(mismatchHeld?.active_holds.blocking_ship).toBe(true);
    expect(mismatchHeld?.decision.review_action).toBe('blocked_by_hold');
    expect(recordTaskHold(fx.dir, fx.env, { taskId: 'task-lib', kind: 'stop_owner_hold', reason: 'resumed', by: 'owner', clear: true }).ok).toBe(true);

    // Multi-hop transition A -> B (unchanged, 0 local artifacts) -> C carries lineage cleanly
    fx.git('checkout', '-qb', 'feat/lib-invariants-hop3');
    expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'task-lib', fromBranch: 'feat/lib-invariants-renamed', toBranch: 'feat/lib-invariants-hop3', base: 'main' }).ok).toBe(true);
    const hop3Ev = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' });
    expect(hop3Ev?.status).toBe('verified_unchanged');
    expect(hop3Ev?.carried_history?.rounds).toBe(1);
    expect(hop3Ev?.decision.review_action).toBe('reuse_verified_review');
    fx.git('checkout', '-q', 'feat/lib-invariants-renamed');

    // Dirty working tree invalidates exact_content_matches and exact_head_approval AND preserves full filename (no leading char truncation)
    fs.writeFileSync(path.join(fx.dir, 'src/mod.ts'), 'export const k = 999;\n');
    const dirtyEv = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' });
    expect(dirtyEv?.status).toBe('verified_changed');
    expect(dirtyEv?.exact_content_matches).toBe(false);
    expect(dirtyEv?.exact_head_approval.valid).toBe(false);
    expect(dirtyEv?.decision.approval_transferred).toBe(false);
    expect(dirtyEv?.decision.review_action).toBe('full_review_required');
    expect(dirtyEv?.delta?.changed_files).toContain('src/mod.ts');
    fx.git('checkout', '--', 'src/mod.ts');

    // Unreviewed commit added on predecessor after clean review cannot reuse verified review
    fx.git('checkout', '-qb', 'feat/unreviewed-pred', 'feat/lib-invariants');
    const unrevPre = fx.commitFile('src/extra.ts', 'export const extra = 1;\n', 'feat: unreviewed post-review commit');
    expect(unrevPre.head).not.toBe(rev.head);
    const unrevLog = path.join(fx.state, 'projects', 'lib-invariants-repo', 'feat-unreviewed-pred-reviews.jsonl');
    fs.writeFileSync(unrevLog, JSON.stringify({
      skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen',
      commit_full: rev.head, commit: rev.head.slice(0, 7), tree: rev.tree, wtree: rev.tree, timestamp: new Date().toISOString(),
      completed: true, converged: true, status: 'clean',
      issues_found: 0, critical: 0, informational: 0, findings: [],
      review_binding: { state: 'verified', start_wtree: rev.tree, end_wtree: rev.tree },
    }) + '\n');
    fx.git('checkout', '-qb', 'feat/unreviewed-pred-renamed');
    expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'task-unrev', fromBranch: 'feat/unreviewed-pred', toBranch: 'feat/unreviewed-pred-renamed', base: 'main' }).ok).toBe(true);
    const unrevEv = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' });
    expect(unrevEv?.decision.review_action).toBe('full_review_required');
    fx.git('checkout', '-q', 'feat/lib-invariants-renamed');

    // Advancing main + rebasing moves merge-base -> invalidates verified_unchanged even with identical file edits
    fx.git('checkout', '-q', 'main');
    fx.commitFile('src/base.ts', 'export const VERSION = 2;\n', 'chore: advance main');
    fx.git('push', '-q', 'origin', 'main');
    fx.git('checkout', '-q', 'feat/lib-invariants-renamed');
    fx.git('rebase', '-q', 'main');
    const movedBase = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' });
    expect(movedBase?.status).toBe('verified_changed');
    expect(movedBase?.delta?.base_moved).toBe(true);
    expect(movedBase?.decision.review_action).toBe('full_review_required');
    expect(movedBase?.decision.approval_transferred).toBe(false);

    // Lab-originated continuity writes are isolated into .lab.json sidecars: invisible to stable AND never clobber stable bindings
    const labEnv: NodeJS.ProcessEnv = { ...fx.env, GSTACK_LAB_ACTIVE: 'sandbox' };
    fx.git('checkout', '-qb', 'feat/lab-branch', 'feat/lib-invariants');
    expect(recordTaskSnapshot(fx.dir, labEnv, { taskId: 'task-lab', branch: 'feat/lib-invariants', base: 'main' }).ok).toBe(true);
    expect(recordTaskBranchTransition(fx.dir, labEnv, { taskId: 'task-lab', fromBranch: 'feat/lib-invariants', toBranch: 'feat/lab-branch', base: 'main' }).ok).toBe(true);
    const stableSeesLab = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' });
    expect(stableSeesLab?.status).toBe('none');
    expect(stableSeesLab?.decision.approval_transferred).toBe(false);
    // Stable binding on feat/lib-invariants-hop3 survives a lab write targeting the same branch
    fx.git('checkout', '-q', 'feat/lib-invariants-hop3');
    expect(recordTaskBranchTransition(fx.dir, labEnv, { taskId: 'task-lib', fromBranch: 'feat/lib-invariants', toBranch: 'feat/lib-invariants-hop3', base: 'main' }).ok).toBe(true);
    expect(evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })?.status).toBe('verified_unchanged');
    // Also verify bin/gstack-review-log appends via cygpath-normalized GSTACK_REVIEW_LOG (not raw GSTACK_HOME)
    const reviewLogSrc = fs.readFileSync(path.join(ROOT, 'bin', 'gstack-review-log'), 'utf8');
    expect(reviewLogSrc).toContain('fs.appendFileSync(process.env.GSTACK_REVIEW_LOG,');

    // Conflicting dual-task binding for the same branch fails closed
    fx.git('checkout', '-qb', 'feat/conflict-branch', 'feat/lib-invariants');
    expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'task-lib', fromBranch: 'feat/lib-invariants', toBranch: 'feat/conflict-branch', base: 'main' }).ok).toBe(true);
    const secondTask = recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'task-other', fromBranch: 'feat/lib-invariants', toBranch: 'feat/conflict-branch', base: 'main' });
    expect(secondTask.ok).toBe(false);
    // Even if a conflicting task file is planted manually on disk, evaluation fails closed
    const tasksDir = path.join(fx.state, 'projects', 'lib-invariants-repo', 'review-continuity', 'tasks');
    fs.writeFileSync(path.join(tasksDir, 'task-rogue.json'), JSON.stringify({
      v: 1, task_id: 'task-rogue', slug: 'lib-invariants-repo',
      created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      snapshots: [], transitions: [{ to_branch: 'feat/conflict-branch' }],
      test_receipts: [], holds: [], exact_head_approvals: [],
    }));
    const conflictEv = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' });
    expect(conflictEv?.status).toBe('ambiguous_fail_closed');
    expect(conflictEv?.reason).toBe('conflicting_task_bindings_for_branch');
    expect(conflictEv?.decision.approval_transferred).toBe(false);
  }, 30_000);
});
