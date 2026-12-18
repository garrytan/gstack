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
import { deriveAuthoritativeConvergenceInput } from '../lib/review-convergence-log';
import {
  continuityPaths,
  evaluateTaskContinuity,
  isValidTaskId,
  parseUnifiedZeroLines,
  recordExactHeadApproval,
  recordTaskBranchTransition,
  recordTaskHold,
  recordTaskSnapshot,
  recordTaskTestReceipt,
  resolveMergeBase,
  verifyGovernanceRecords,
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

function seedVerifiedTargetedDispatch(fx: ContinuityFixture, rev: { head: string; tree: string }, classes: string[], opts: { state?: string; cancelled?: boolean; wrongTree?: boolean; outTag?: string } = {}) {
  const loc = branchRoundsPath(fx.dir, fx.env);
  const runDir = path.join(fx.state, 'ship-runs', opts.outTag ?? `seed-${rev.head.slice(0, 8)}-${Math.random().toString(36).slice(2, 6)}`);
  fs.mkdirSync(runDir, { recursive: true });
  const mfTree = opts.wrongTree ? '0'.repeat(40) : rev.tree;
  const ledgerPath = path.join(runDir, 'review-ledger.jsonl');
  fs.writeFileSync(path.join(runDir, 'pass-manifest.json'), JSON.stringify({
    version: 1, pass: 'p3', out: runDir, ledger: ledgerPath, bound_head: rev.head, bound_tree: mfTree,
    readers: [{ reader: 'targeted', role: 'targeted', stage: 'specialists', state: opts.state ?? 'collected', classes, tree: `${mfTree} ${fx.dir}` }],
  }, null, 2));
  const evs: Array<Record<string, unknown>> = [
    { event: 'rendered', reader: 'targeted', role: 'targeted', classes, head: rev.head, tree: `${mfTree} ${fx.dir}`, at: new Date().toISOString() },
    { event: 'sent', reader: 'targeted', match: true, at: new Date().toISOString() },
  ];
  if (opts.cancelled) evs.push({ event: 'cancelled', reader: 'targeted', at: new Date().toISOString() });
  else if ((opts.state ?? 'collected') === 'collected') evs.push({ event: 'output', reader: 'targeted', review: true, tree: `${mfTree} ${fx.dir}`, reported_tree: `${mfTree} ${fx.dir}`, tree_ok: true, verdict: { state: 'valid', parsed: 0, declared: 0, agrees: true }, at: new Date().toISOString() });
  fs.writeFileSync(ledgerPath, evs.map(e => JSON.stringify(e)).join('\n') + '\n');
  fs.mkdirSync(path.dirname(loc.file), { recursive: true });
  const existing = fs.existsSync(loc.file) ? JSON.parse(fs.readFileSync(loc.file, 'utf8')) : { v: 1, branch: loc.branch, slug: loc.slug, updated_at: new Date().toISOString(), rounds: [], stops: [] };
  existing.rounds.push({
    id: `seed-p3-${Math.random().toString(36).slice(2, 8)}`, round_kind: 'full', source: 'dispatch', pass_id: 'p3',
    out: runDir, ledger: ledgerPath, head: rev.head, tree: rev.tree, wtree: rev.tree,
    started_at: new Date().toISOString(), status: 'in_progress', blocking_open: [], evidence_paths: [runDir, ledgerPath],
  });
  existing.updated_at = new Date().toISOString();
  fs.writeFileSync(loc.file, JSON.stringify(existing, null, 2) + '\n');
}

function seedThreeCleanRounds(fx: ContinuityFixture, includeOutsideVoice = true, targetedClasses: string[] = ['auth']) {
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
  if (targetedClasses.length > 0) seedVerifiedTargetedDispatch(fx, finalRev, targetedClasses);
  fx.logReview({
    pass: 3,
    status: 'clean',
    converged: true,
    issues_found: 0,
    critical: 0,
    findings: [],
  });
  fx.logReview({ status: 'clean', converged: true, issues_found: 0, critical: 0, findings: [] }, 'adversarial-review');
  if (includeOutsideVoice) {
    fx.logReview({ status: 'clean', converged: true, issues_found: 0, critical: 0, findings: [], outside_voice: true, outside_status: 'completed' }, 'codex-review');
  }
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
    expect(tamperedPlan.task_continuity?.decision?.review_action).toBe('full_review_required');
    expect(tamperedPlan.task_continuity?.active_holds?.blocking_ship).toBe(true);
    // Tampering a binding cannot reset the predecessor's 3 carried rounds back to 0 (fails closed: stop at cap, never 'done')
    expect(tamperedPlan.next.step).toBe('stop');
    expect(tamperedPlan.branch_round_cap?.rounds).toBe(3);

    // 3e: Tampered/missing predecessor review log fails closed even with valid binding and preserves carried rounds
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
    expect(corruptPlan.task_continuity?.active_holds?.blocking_ship).toBe(true);
    expect(corruptPlan.next.step).toBe('stop');
    expect(corruptPlan.branch_round_cap?.rounds).toBe(3);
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

    // Cross-task lab snapshot on an already-owned stable branch is refused fail-closed
    const labEnv: NodeJS.ProcessEnv = { ...fx.env, GSTACK_LAB_ACTIVE: 'sandbox' };
    fx.git('checkout', '-qb', 'feat/lab-branch', 'feat/lib-invariants');
    expect(recordTaskSnapshot(fx.dir, labEnv, { taskId: 'task-lab', branch: 'feat/lib-invariants', base: 'main' }).ok).toBe(false);
    // Lab-originated continuity writes for the owning task isolate into .lab.json sidecars: invisible to stable AND never clobber stable bindings
    expect(recordTaskSnapshot(fx.dir, labEnv, { taskId: 'task-lib', branch: 'feat/lib-invariants', base: 'main' }).ok).toBe(true);
    expect(recordTaskBranchTransition(fx.dir, labEnv, { taskId: 'task-lib', fromBranch: 'feat/lib-invariants', toBranch: 'feat/lab-branch', base: 'main' }).ok).toBe(true);
    const stableSeesLab = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' });
    expect(stableSeesLab?.status).toBe('none');
    expect(stableSeesLab?.decision.approval_transferred).toBe(false);
    // Stable binding on feat/lib-invariants-hop3 survives a lab write (and lab rebind of already-bound branch is rejected)
    fx.git('checkout', '-q', 'feat/lib-invariants-hop3');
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

  test('Case 6: 2-family Step 11 voices on renamed branch transition cleanly without double-counting rounds and partial targeted classes never satisfy missing classes', () => {
    const fx = makeFixture('feat/two-family');
    seedThreeCleanRounds(fx, false); // native adversarial-review ONLY, missing outside-voice
    fx.git('checkout', '-qb', 'feat/two-family-renamed');
    expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'task-two-family', fromBranch: 'feat/two-family', toBranch: 'feat/two-family-renamed', base: 'main' }).ok).toBe(true);

    // Missing outside voice -> MUST request voices, NOT done
    const planBefore = JSON.parse(String(fx.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--json']).stdout));
    expect(planBefore.task_continuity?.status).toBe('verified_unchanged');
    expect(planBefore.task_continuity?.carried_history?.native_voice_covered).toBe(true);
    expect(planBefore.task_continuity?.carried_history?.outside_voice_covered).toBe(false);
    expect(planBefore.task_continuity?.carried_history?.voice_covered).toBe(false);
    expect(planBefore.next.step).toBe('voices');

    // Run outside voice directly on renamed branch -> transitions cleanly to done with rounds STILL 3 (not 4)
    fx.logReview({ status: 'clean', converged: true, issues_found: 0, critical: 0, findings: [], outside_voice: true, outside_status: 'completed' }, 'codex-review');
    const summaryAfter = readBranchRoundSummary(fx.dir, fx.env, { base: 'main' });
    expect(summaryAfter?.rounds).toBe(3);
    expect(summaryAfter?.evidence.valid).toBe(true);
    const planAfter = JSON.parse(String(fx.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--json']).stdout));
    expect(planAfter.task_continuity?.carried_history?.voice_covered).toBe(true);
    expect(planAfter.next.step).toBe('done');

    // Spoofed targeted_classes in gstack-review-log JSON without a verified dispatch manifest is stripped & ignored
    const fxSpoof = makeFixture('feat/spoof-targeted');
    seedThreeCleanRounds(fxSpoof, true, []); // no verified targeted dispatch manifest
    fxSpoof.logReview({ pass: 4, status: 'clean', converged: true, issues_found: 0, critical: 0, targeted_classes: ['auth'], findings: [] });
    const spoofLog = fs.readFileSync(branchRoundsPath(fxSpoof.dir, fxSpoof.env).reviewLog, 'utf8');
    expect(spoofLog).not.toContain('"targeted_classes"');
    fxSpoof.git('checkout', '-qb', 'feat/spoof-targeted-renamed');
    expect(recordTaskBranchTransition(fxSpoof.dir, fxSpoof.env, { taskId: 'task-spoof', fromBranch: 'feat/spoof-targeted', toBranch: 'feat/spoof-targeted-renamed', base: 'main' }).ok).toBe(true);
    const spoofPlan = JSON.parse(String(fxSpoof.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--json']).stdout));
    expect(spoofPlan.task_continuity?.carried_history?.covered_targeted_classes).toEqual([]);
    expect(spoofPlan.next.step).toBe('targeted');
  }, 30_000);

  test('Case 7: multi-hop lineage sums wall/costs, inherits strictest predecessor convergence policy, rejects cycles and cost lowering, and deduplicates slash/dash log collisions', async () => {
    const { deriveAuthoritativeConvergenceInput } = await import('../lib/review-convergence-log');
    const fx = makeFixture('feat/hop-a');
    seedThreeCleanRounds(fx, true);
    expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'task-multihop', branch: 'feat/hop-a', base: 'main', reviewCostUsd: 40, implCostUsd: 10, elapsedWallSeconds: 7200 }).ok).toBe(true);

    // Predecessor persisted convergence state with strict max_cost=90 and review_cap_mode=fixed2
    const predLoc = branchRoundsPath(fx.dir, fx.env, 'feat/hop-a');
    const convDir = path.join(path.dirname(predLoc.reviewLog), 'review-convergence');
    fs.mkdirSync(convDir, { recursive: true });
    const predKey = path.basename(predLoc.file, '.json');
    fs.writeFileSync(path.join(convDir, `${predKey}.json`), JSON.stringify({
      pilot_config: { pilot_enabled: true, review_cap_mode: 'fixed2', max_rounds: 3, max_cumulative_cost_usd: 90, max_cumulative_elapsed_hours: 4 },
      lineage: { current_pr_review_cost_usd: 45, current_pr_implementation_cost_usd: 15, current_pr_elapsed_wall_seconds: 10800 },
    }));

    // Lowering cost hints below existing snapshot is refused
    fx.git('checkout', '-qb', 'feat/hop-b');
    const lowerCost = recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'task-multihop', fromBranch: 'feat/hop-a', toBranch: 'feat/hop-b', base: 'main', reviewCostUsd: 1 });
    expect(lowerCost.ok).toBe(false);

    // Valid hop A -> B -> C (with explicit hop B costs)
    expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'task-multihop', fromBranch: 'feat/hop-a', toBranch: 'feat/hop-b', base: 'main' }).ok).toBe(true);
    expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'task-multihop', branch: 'feat/hop-b', base: 'main', reviewCostUsd: 35, implCostUsd: 5, elapsedWallSeconds: 3600 }).ok).toBe(true);
    fx.git('checkout', '-qb', 'feat/hop-c');
    expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'task-multihop', fromBranch: 'feat/hop-b', toBranch: 'feat/hop-c', base: 'main' }).ok).toBe(true);

    // Cycle C -> A is refused
    fx.git('checkout', '-q', 'feat/hop-a');
    const cycleRes = recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'task-multihop', fromBranch: 'feat/hop-c', toBranch: 'feat/hop-a', base: 'main' });
    expect(cycleRes.ok).toBe(false);
    fx.git('checkout', '-q', 'feat/hop-c');

    const sumC = readBranchRoundSummary(fx.dir, fx.env, { base: 'main' });
    expect(sumC?.rounds).toBe(3);
    // Multi-hop sums hop A (max(45,40)=45 rev, max(15,10)=15 impl, max(10800,7200)=10800s) + hop B (35 rev, 5 impl, 3600s)
    expect(sumC?.carried_costs?.review_cost_usd).toBeGreaterThanOrEqual(80);
    expect(sumC?.carried_costs?.elapsed_wall_seconds).toBeGreaterThanOrEqual(14400);

    // Convergence derivation adds carried wall seconds into current_pr_elapsed_wall_seconds and inherits strictest predecessor pilot_config
    const ledgerC = { branch: 'feat/hop-c', slug: sumC!.slug, rounds: [], stops: [] };
    const derived = deriveAuthoritativeConvergenceInput(fx.dir, fx.env, { summary: sumC!, ledger: ledgerC, base: 'main', persistedState: null, priorStopLocked: false });
    expect(derived.ok, derived.reason).toBe(true);
    expect(derived.input!.lineage.current_pr_elapsed_wall_seconds).toBeGreaterThanOrEqual(14400);
    expect(derived.input!.pilot_config.review_cap_mode).toBe('fixed2');
    expect(derived.input!.pilot_config.max_rounds).toBe(3);
    expect(derived.input!.pilot_config.max_cumulative_cost_usd).toBe(90);
    expect(derived.input!.pilot_config.max_cumulative_elapsed_hours).toBe(4);

    // Slash/dash branch rename collision (feat/slash-x -> feat-slash-x) deduplicates cleanly without double-counting rounds
    fx.git('checkout', '-qb', 'feat/slash-x', 'main');
    seedThreeCleanRounds(fx, true);
    fx.git('checkout', '-qb', 'feat-slash-x');
    expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'task-slash', fromBranch: 'feat/slash-x', toBranch: 'feat-slash-x', base: 'main' }).ok).toBe(true);
    const slashSum = readBranchRoundSummary(fx.dir, fx.env, { base: 'main' });
    expect(slashSum?.rounds).toBe(3);
  }, 30_000);

  test('Case 8: wrong task claim or tamper preserves predecessor stop lock, corrupt convergence fails closed, secrets rejected, refreshed head approval works, and local full review exits fail-closed loop', () => {
    const fx = makeFixture('feat/stop-preserve');
    const rev1 = fx.commitFile('src/util.ts', 'export const x = 1;\n', 'feat: util v1');
    fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [] });
    fx.logReview({ status: 'clean', converged: true, findings: [] }, 'adversarial-review');
    fx.logReview({ status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed' }, 'codex-review');

    // Secrets in hold/approval reason are rejected via redact-engine
    const secretHold = recordTaskHold(fx.dir, fx.env, {
      taskId: 'task-stop-preserve', kind: 'ship_hold', by: 'owner',
      reason: 'leak sk-ant-api03-1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef',
    });
    expect(secretHold.ok).toBe(false);

    // Permanent stop recorded on predecessor branch
    const predLoc = branchRoundsPath(fx.dir, fx.env, 'feat/stop-preserve');
    fs.mkdirSync(path.dirname(predLoc.file), { recursive: true });
    fs.writeFileSync(predLoc.file, JSON.stringify({
      branch: 'feat/stop-preserve', slug: predLoc.slug, rounds: [],
      stops: [{ at: new Date().toISOString(), head: rev1.head, tree: rev1.tree, rounds: 2, cap: 2, reason: 'explicit human stop', unresolved_blockers: [], source: 'stop', explicit_human_stop: true }],
    }));

    fx.git('checkout', '-qb', 'feat/stop-preserve-renamed');
    expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'task-stop-preserve', fromBranch: 'feat/stop-preserve', toBranch: 'feat/stop-preserve-renamed', base: 'main' }).ok).toBe(true);

    // Claiming wrong task ID CANNOT erase predecessor permanent stop lock
    const wrongTaskEv = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main', claimedTaskId: 'task-wrong-claim' });
    expect(wrongTaskEv?.status).toBe('ambiguous_fail_closed');
    expect(wrongTaskEv?.active_holds.blocking_dispatch).toBe(true);
    expect(wrongTaskEv?.active_holds.blocking_ship).toBe(true);

    // gstack-review-plan preserves carried stop lock reason (does NOT overwrite with stop_owner_hold)
    const stoppedPlan = JSON.parse(String(fx.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--json']).stdout));
    expect(stoppedPlan.next.step).toBe('stop');
    expect(stoppedPlan.next.reason).not.toContain('stop_owner_hold');
    expect(stoppedPlan.next.reason).toContain('stop');

    // Fresh branch without stop: edit on renamed branch -> refreshed exact-head approval succeeds & clears refresh requirement
    fx.git('checkout', '-qb', 'feat/refresh-a', 'main');
    fx.commitFile('src/refresh.ts', 'export const v = 1;\n', 'feat: refresh v1');
    fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [] });
    fx.logReview({ status: 'clean', converged: true, findings: [] }, 'adversarial-review');
    fx.logReview({ status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed' }, 'codex-review');
    expect(recordExactHeadApproval(fx.dir, fx.env, { taskId: 'task-refresh', approvalId: 'appr-old', scope: 'ship v1', by: 'owner' }).ok).toBe(true);
    fx.git('checkout', '-qb', 'feat/refresh-b');
    expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'task-refresh', fromBranch: 'feat/refresh-a', toBranch: 'feat/refresh-b', base: 'main' }).ok).toBe(true);
    fx.commitFile('src/refresh.ts', 'export const v = 2;\n', 'feat: refresh v2');
    const beforeRefresh = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' });
    expect(beforeRefresh?.exact_head_approval.valid).toBe(false);
    expect(beforeRefresh?.mandatory_fresh_checks.required_checks).toContain('refresh_exact_head_approval');
    expect(recordExactHeadApproval(fx.dir, fx.env, { taskId: 'task-refresh', approvalId: 'appr-new', scope: 'ship v2', by: 'owner' }).ok).toBe(true);
    const afterRefresh = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' });
    expect(afterRefresh?.exact_head_approval.valid).toBe(true);
    expect(afterRefresh?.exact_head_approval.approval_id).toBe('appr-new');
    expect(afterRefresh?.decision.approval_transferred).toBe(false);
    expect(afterRefresh?.mandatory_fresh_checks.required_checks).not.toContain('refresh_exact_head_approval');

    // Corrupt predecessor convergence JSON fails closed (cannot silently drop costs/rollback)
    const convDir = path.join(path.dirname(predLoc.reviewLog), 'review-convergence');
    fs.mkdirSync(convDir, { recursive: true });
    const refALoc = branchRoundsPath(fx.dir, fx.env, 'feat/refresh-a');
    fs.writeFileSync(path.join(convDir, `${path.basename(refALoc.file, '.json')}.json`), '{corrupt-json');
    const corruptEv = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' });
    expect(corruptEv?.carried_history?.persisted_convergence_rollback).toBe(true);
    expect(corruptEv?.active_holds.blocking_dispatch).toBe(true);

    // On an ambiguous_fail_closed branch, recording a local clean full review at HEAD exits the full-review loop cleanly
    fx.git('checkout', '-qb', 'feat/recover-local', 'main');
    fx.commitFile('src/rec.ts', 'export const ok = true;\n', 'feat: local recover');
    fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [] });
    const recoveredPlan = JSON.parse(String(fx.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--pass', '1', '--last', 'full', '--adversarial-ran', '--task', 'task-unbound-claim', '--json']).stdout));
    expect(recoveredPlan.task_continuity?.status).toBe('ambiguous_fail_closed');
    expect(recoveredPlan.next.step).toBe('done');
  }, 30_000);

  test('Case 9: cross-task branch-split blocked, wrong --task retains spend/blockers/rounds, dangling symlinks and null JSON fail closed, and verify --branch reads target ref', () => {
    const fx = makeFixture('feat/p3-sec-a');
    fx.commitFile('src/sec.ts', 'export const a = 1;\n', 'feat: sec v1');
    fx.logReview({ pass: 1, status: 'issues_found', converged: false, issues_found: 1, critical: 1, findings: [{ id: 'sec1', file: 'src/sec.ts', line: 1, fingerprint: 'src/sec.ts:1:sec-bug', severity: 'CRITICAL', summary: 'sec-bug', blocking: true, action: 'open' }] });
    expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'task-p3-1', branch: 'feat/p3-sec-a', base: 'main', reviewCostUsd: 160, elapsedWallSeconds: 90000 }).ok).toBe(true);
    expect(recordTaskHold(fx.dir, fx.env, { taskId: 'task-p3-1', kind: 'ship_hold', by: 'owner', reason: 'hold active on A' }).ok).toBe(true);

    // Cross-task branch split A (owned by task-p3-1) -> B under task-p3-2 is REFUSED
    fx.git('checkout', '-qb', 'feat/p3-sec-b');
    const splitRes = recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'task-p3-2', fromBranch: 'feat/p3-sec-a', toBranch: 'feat/p3-sec-b', base: 'main' });
    expect(splitRes.ok).toBe(false);

    // Valid transition under task-p3-1; omitted cost flag & autoCapture preserve 160 floor
    expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'task-p3-1', branch: 'feat/p3-sec-a', base: 'main' }).ok).toBe(true);
    expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'task-p3-1', fromBranch: 'feat/p3-sec-a', toBranch: 'feat/p3-sec-b', base: 'main' }).ok).toBe(true);

    // Wrong --task claim on feat/p3-sec-b MUST still retain rounds, blockers, carried_costs >= 160, and blocking_ship
    const wrongSum = readBranchRoundSummary(fx.dir, fx.env, { base: 'main', claimedTaskId: 'task-wrong' });
    expect(wrongSum?.task_continuity?.status).toBe('ambiguous_fail_closed');
    expect(wrongSum?.rounds).toBeGreaterThanOrEqual(1);
    expect(wrongSum?.unresolved_blockers.length).toBeGreaterThan(0);
    expect(wrongSum?.carried_costs?.review_cost_usd).toBeGreaterThanOrEqual(160);
    expect(wrongSum?.task_continuity?.active_holds.blocking_ship).toBe(true);

    // verify --branch from another checkout reads refs/heads/<branch>, NOT current HEAD
    fx.commitFile('src/sec.ts', 'export const a = 2;\n', 'feat: sec v2 on B');
    const bHead = fx.head();
    fx.git('checkout', '-q', 'feat/p3-sec-a');
    const crossVerify = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main', branch: 'feat/p3-sec-b' });
    expect(crossVerify?.current_head).toBe(bHead);
    expect(crossVerify?.status).toBe('verified_changed');

    // Dangling symlink binding and non-object JSON fail closed without throwing
    fx.git('checkout', '-qb', 'feat/p3-sym', 'main');
    fx.commitFile('src/sym.ts', 'export const s = 1;\n', 'feat: sym');
    const symLoc = branchRoundsPath(fx.dir, fx.env, 'feat/p3-sym');
    const branchesDir = path.join(path.dirname(symLoc.reviewLog), 'review-continuity', 'branches');
    fs.mkdirSync(branchesDir, { recursive: true });
    const symBind = path.join(branchesDir, `${path.basename(symLoc.file, '.json')}.json`);
    fs.symlinkSync('/nonexistent/dangling-target', symBind);
    const symEv = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' });
    expect(symEv?.status).toBe('ambiguous_fail_closed');
    expect(symEv?.active_holds.blocking_ship).toBe(true);
    fs.unlinkSync(symBind);
    fs.writeFileSync(symBind, 'null\n');
    const nullEv = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' });
    expect(nullEv?.status).toBe('ambiguous_fail_closed');
    expect(nullEv?.active_holds.blocking_ship).toBe(true);
  }, 30_000);

  test('Case 10: local Step 11 CRITICAL blocker blocks plan/ship, unavailable codex-review ignored, light-depth single-voice finishes cleanly, and A(full)->B(verify_delta)->C(unchanged) reuses cleanly', () => {
    const fx = makeFixture('feat/p3-light-a');
    fx.commitFile('src/plain.ts', 'export const val = 1;\n', 'feat: plain light code');
    fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [] });
    fx.logReview({ status: 'clean', converged: true, findings: [] }, 'adversarial-review');
    // Unavailable codex-review MUST NOT set outside_voice_covered
    fx.logReview({ status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'unavailable' }, 'codex-review');

    fx.git('checkout', '-qb', 'feat/p3-light-b');
    expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'task-p3-light', fromBranch: 'feat/p3-light-a', toBranch: 'feat/p3-light-b', base: 'main' }).ok).toBe(true);
    const lightEv = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' });
    expect(lightEv?.carried_history?.native_voice_covered).toBe(true);
    expect(lightEv?.carried_history?.outside_voice_covered).toBe(false);
    // Light-depth PR with no numbers dispatches only adversarial-native -> completes cleanly without infinite NEXT: voices loop
    const lightPlan = JSON.parse(String(fx.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--json']).stdout));
    expect(lightPlan.next.step).toBe('done');

    // Local Step 11 voice row with open CRITICAL blocker on verified_unchanged branch MUST block plan & unresolvedCapStopAt
    fx.logReview({ status: 'issues_found', converged: false, issues_found: 1, critical: 1, findings: [{ id: 'v1', file: 'src/plain.ts', line: 1, fingerprint: 'src/plain.ts:1:voice-crit', severity: 'CRITICAL', summary: 'voice-crit', blocking: true }], outside_voice: true, outside_status: 'completed' }, 'codex-review');
    const sumBlocked = readBranchRoundSummary(fx.dir, fx.env, { base: 'main' });
    expect(sumBlocked?.unresolved_blockers).toContain('src/plain.ts:1:voice-crit');
    expect(sumBlocked?.evidence.valid).toBe(false);
    const planBlocked = JSON.parse(String(fx.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--json']).stdout));
    expect(planBlocked.next.step).not.toBe('done');

    // Multi-hop A(full clean) -> B(edit + scoped verify_delta clean) -> C(unchanged) reuses verified review without deadlock
    fx.git('checkout', '-qb', 'feat/p3-chain-a', 'main');
    fx.commitFile('src/chain.ts', 'export const step = 1;\n', 'feat: chain v1');
    fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [] });
    fx.logReview({ status: 'clean', converged: true, findings: [] }, 'adversarial-review');
    fx.git('checkout', '-qb', 'feat/p3-chain-b');
    expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'task-p3-chain', fromBranch: 'feat/p3-chain-a', toBranch: 'feat/p3-chain-b', base: 'main' }).ok).toBe(true);
    fx.commitFile('src/chain.ts', 'export const step = 2;\n', 'feat: chain v2 delta');
    fx.logReview({ pass: 1, scope: 'scoped', status: 'clean', converged: true, findings: [] });
    fx.logReview({ status: 'clean', converged: true, findings: [] }, 'adversarial-review');
    fx.git('checkout', '-qb', 'feat/p3-chain-c');
    expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'task-p3-chain', fromBranch: 'feat/p3-chain-b', toBranch: 'feat/p3-chain-c', base: 'main' }).ok).toBe(true);
    const chainCEv = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' });
    expect(chainCEv?.status).toBe('verified_unchanged');
    expect(chainCEv?.decision.review_action).toBe('reuse_verified_review');
    const chainCPlan = JSON.parse(String(fx.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--json']).stdout));
    expect(chainCPlan.next.step).toBe('done');
  }, 30_000);

  test('Case 11: standalone voice cannot wipe carried CRITICAL, same-tree voice stays deduplicated after edit, holds apply on origin/unbound claims, lab-channel tamper & non-array governance fail closed, snapshot cross-task & flag injection refused', () => {
    const fx = makeFixture('feat/hard-a');
    fx.commitFile('src/core.ts', 'export const v = 1;\n', 'feat: core v1');
    fx.logReview({ pass: 1, status: 'issues_found', converged: false, issues_found: 1, critical: 1, findings: [{ id: 'c1', file: 'src/core.ts', line: 1, fingerprint: 'src/core.ts:1:carry-crit', severity: 'CRITICAL', summary: 'carry-crit', blocking: true, action: 'open' }] });
    expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'task-hard-1', branch: 'feat/hard-a', base: 'main' }).ok).toBe(true);
    const poisonSnap = recordTaskSnapshot(fx.dir, fx.env, { taskId: 'task-attacker', branch: 'feat/hard-a', base: 'main' });
    expect(poisonSnap.ok).toBe(false);
    expect(resolveMergeBase(fx.dir, '--all', fx.head())).toBeNull();
    expect(resolveMergeBase(fx.dir, '--octopus', fx.head())).toBeNull();
    const fakeEnvTok = 'ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD';
    const envWithTok = { ...fx.env, CUSTOM_SECRET_TOKEN: fakeEnvTok };
    expect(recordTaskTestReceipt(fx.dir, envWithTok, { taskId: 'task-hard-1', id: fakeEnvTok, command: 'bun test', status: 'pass' }).ok).toBe(false);
    expect(recordExactHeadApproval(fx.dir, envWithTok, { taskId: 'task-hard-1', approvalId: fakeEnvTok, scope: 'ship', by: 'owner' }).ok).toBe(false);
    const badActor = recordTaskHold(fx.dir, envWithTok, { taskId: 'task-hard-1', kind: 'ship_hold', reason: 'hold', by: fakeEnvTok });
    expect(badActor.ok).toBe(false);
    if (!badActor.ok) expect(badActor.error).not.toContain(fakeEnvTok);
    expect(recordTaskHold(fx.dir, fx.env, { taskId: 'task-hard-1', kind: 'ship_hold', reason: 'freeze origin', by: 'owner' }).ok).toBe(true);
    const originEv = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' });
    expect(originEv?.active_holds.blocking_ship).toBe(true);
    expect(originEv?.active_holds.ship_hold?.reason).toBe('freeze origin');
    fx.git('checkout', '-qb', 'feat/hard-unbound', 'main');
    const unboundHeld = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main', claimedTaskId: 'task-hard-1' });
    expect(unboundHeld?.status).toBe('ambiguous_fail_closed');
    expect(unboundHeld?.active_holds.blocking_ship).toBe(true);
    expect(recordTaskHold(fx.dir, fx.env, { taskId: 'task-hard-1', kind: 'ship_hold', reason: 'cleared', by: 'owner', clear: true }).ok).toBe(true);
    fx.git('checkout', '-qb', 'feat/hard-b', 'feat/hard-a');
    expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'task-hard-1', fromBranch: 'feat/hard-a', toBranch: 'feat/hard-b', base: 'main' }).ok).toBe(true);
    fx.logReview({ status: 'clean', converged: true, findings: [] }, 'adversarial-review');
    const sumAfterVoice = readBranchRoundSummary(fx.dir, fx.env, { base: 'main' });
    expect(sumAfterVoice?.unresolved_blockers).toContain('src/core.ts:1:carry-crit');
    expect(sumAfterVoice?.evidence.valid).toBe(false);
    fx.commitFile('src/core.ts', 'export const v = 2;\n', 'fix: core v2');
    const sumAfterEdit = readBranchRoundSummary(fx.dir, fx.env, { base: 'main' });
    expect(sumAfterEdit?.rounds).toBe(1);
    const paths = continuityPaths(fx.env, sumAfterEdit!.slug);
    const bindFile = paths.branchFile('feat/hard-b');
    const origBind = JSON.parse(fs.readFileSync(bindFile, 'utf8'));
    fs.writeFileSync(bindFile, JSON.stringify({ ...origBind, tool_channel: 'lab' }));
    const labTamper = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' });
    expect(labTamper?.status).toBe('ambiguous_fail_closed');
    expect(labTamper?.active_holds.blocking_dispatch).toBe(true);
    expect(labTamper?.active_holds.blocking_ship).toBe(true);
    const badTask = { v: 1 as const, task_id: 'task-x', slug: sumAfterEdit!.slug, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), snapshots: [], transitions: [], holds: 'not-array' as unknown as [], test_receipts: [], exact_head_approvals: [] };
    expect(verifyGovernanceRecords(badTask, fx.env).ok).toBe(false);
    const parsedDel = parseUnifiedZeroLines('diff --git a/src/auth.ts b/src/auth.ts\n--- a/src/auth.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-export const checkAuth = true;\n');
    expect(parsedDel.removed['src/auth.ts']).toEqual(['export const checkAuth = true;']);
  }, 30_000);

  test('Case 12: multi-hop identical-tree voice credit, verify_delta range-base pin, non-double-counted multi-hop costs, additive elapsed wall ceiling, safe scoped promotion, and rebased cross-branch convergence derivation', () => {
    const fx = makeFixture('feat/conv-a');
    fx.commitFile('src/worker.ts', 'export const n = 1;\n', 'feat: worker v1');
    fx.logReview({ pass: 1, status: 'issues_found', converged: false, issues_found: 1, critical: 1, findings: [{ id: 'w1', file: 'src/worker.ts', line: 1, fingerprint: 'src/worker.ts:1:w-bug', severity: 'CRITICAL', summary: 'w-bug', blocking: true, action: 'open' }] });
    fx.commitFile('src/worker.ts', 'export const n = 2;\n', 'fix: worker v2');
    fx.logReview({ pass: 2, status: 'clean', converged: true, findings: [] });
    fx.logReview({ status: 'clean', converged: true, findings: [] }, 'adversarial-review');
    fx.logReview({ status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', source: 'claude' }, 'codex-review');
    expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'task-conv-1', branch: 'feat/conv-a', base: 'main', reviewCostUsd: 40, implCostUsd: 10, elapsedWallSeconds: 20 * 3600 }).ok).toBe(true);
    fx.git('checkout', '-qb', 'feat/conv-b');
    fx.git('commit', '--amend', '--no-edit', '-m', 'fix: worker v2 (amended B)');
    expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'task-conv-1', fromBranch: 'feat/conv-a', toBranch: 'feat/conv-b', base: 'main' }).ok).toBe(true);
    const bLoc = branchRoundsPath(fx.dir, fx.env, 'feat/conv-b');
    const bSummary = readBranchRoundSummary(fx.dir, fx.env, { base: 'main' })!;
    expect(bSummary.task_continuity?.carried_history?.native_voice_covered).toBe(true);
    expect(bSummary.task_continuity?.carried_history?.costs.review_cost_usd).toBe(40);
    const convDir = path.join(path.dirname(bLoc.reviewLog), 'review-convergence');
    fs.mkdirSync(convDir, { recursive: true });
    const bConvPath = path.join(convDir, `${path.basename(bLoc.file, '.json')}.json`);
    fs.writeFileSync(bConvPath, JSON.stringify({
      lineage: {
        current_pr_review_cost_usd: 55, current_pr_implementation_cost_usd: 10, current_pr_elapsed_wall_seconds: 25 * 3600,
        carried_branch_costs: { review_cost_usd: 40, implementation_cost_usd: 10, elapsed_wall_seconds: 20 * 3600 },
        objective_started_at_utc: new Date(Date.now() - 25 * 3600 * 1000).toISOString(),
      },
    }));
    const derivedB = deriveAuthoritativeConvergenceInput(fx.dir, fx.env, {
      summary: bSummary,
      ledger: { branch: 'feat/conv-b', slug: bSummary.slug, rounds: [], stops: [] },
      persistedState: JSON.parse(fs.readFileSync(bConvPath, 'utf8')),
      priorStopLocked: false,
    });
    expect(derivedB.ok, derivedB.reason).toBe(true);
    expect(derivedB.input?.lineage.current_pr_review_cost_usd).toBe(55);
    expect(derivedB.input?.lineage.current_pr_elapsed_wall_seconds).toBeGreaterThanOrEqual(25 * 3600);
    fx.git('checkout', '-qb', 'feat/conv-c');
    fx.git('commit', '--amend', '--no-edit', '-m', 'fix: worker v2 (amended C)');
    expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'task-conv-1', fromBranch: 'feat/conv-b', toBranch: 'feat/conv-c', base: 'main' }).ok).toBe(true);
    const cEv = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' });
    expect(cEv?.carried_history?.native_voice_covered).toBe(true);
    expect(cEv?.carried_history?.costs.review_cost_usd).toBe(55);
    fx.git('checkout', '-qb', 'feat/pin-a', 'main');
    fx.commitFile('src/pin.ts', 'export const p = 1;\n', 'feat: pin v1');
    fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [] });
    fx.logReview({ status: 'clean', converged: true, findings: [] }, 'adversarial-review');
    const pinPredHead = fx.head();
    fx.git('checkout', '-qb', 'feat/pin-b');
    expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'task-pin-1', fromBranch: 'feat/pin-a', toBranch: 'feat/pin-b', base: 'main' }).ok).toBe(true);
    const midCommit = fx.commitFile('src/pin.ts', 'export const p = 2;\n', 'feat: pin v2').head;
    fx.commitFile('src/pin.ts', 'export const p = 3;\n', 'feat: pin v3');
    const pinPlan = JSON.parse(String(fx.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--range-base', midCommit, '--json']).stdout));
    expect(pinPlan.next.step).toBe('scoped');
    expect(pinPlan.fix_range?.base).toBe(pinPredHead);
    fx.git('checkout', '-qb', 'feat/scoped-a', 'main');
    fx.commitFile('src/plain2.ts', 'export const q = 1;\n', 'feat: plain2 v1');
    fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [] });
    const authRev = fx.commitFile('src/auth-check.ts', 'export const token = process.env.SECRET;\n', 'feat: touch auth');
    const scALoc0 = branchRoundsPath(fx.dir, fx.env, 'feat/scoped-a');
    fs.appendFileSync(scALoc0.reviewLog, JSON.stringify({
      skill: 'review', timestamp: new Date().toISOString(), via: 'ship', pass: 2, scope: 'scoped', review_scope: 'frozen',
      completed: true, converged: true, status: 'clean', issues_found: 0, critical: 0, informational: 0, findings: [],
      commit: authRev.head.slice(0, 7), commit_full: authRev.head, tree: authRev.tree, dirty: false,
      review_binding: { state: 'verified', start_wtree: authRev.tree, end_wtree: authRev.tree, started_at: new Date().toISOString() },
    }) + '\n');
    fx.git('checkout', '-qb', 'feat/scoped-b');
    expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'task-scoped-1', fromBranch: 'feat/scoped-a', toBranch: 'feat/scoped-b', base: 'main' }).ok).toBe(true);
    const scopedEv = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' });
    expect(scopedEv?.status).toBe('verified_unchanged');
    expect(scopedEv?.decision.review_action).toBe('full_review_required');
    // Corrupt JSONL line in voice log does not abort scanning later valid voice rows
    const scALoc = branchRoundsPath(fx.dir, fx.env, 'feat/scoped-a');
    fx.git('checkout', '-q', 'feat/scoped-a');
    fx.logReview({ status: 'clean', converged: true, findings: [] }, 'adversarial-review');
    fs.writeFileSync(scALoc.reviewLog, '{corrupt-line\n' + fs.readFileSync(scALoc.reviewLog, 'utf8'));
    const scWithCorruptLine = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main', branch: 'feat/scoped-b' });
    expect(scWithCorruptLine?.carried_history?.native_voice_covered).toBe(true);
  }, 30_000);

  test('Case 13: Pass 5 security & integrity — uncollected/wrong-tree targeted rejected, policy risk_paths & matchRisk content force full review, self-actors & dirty receipts rejected, slash/dash non-token branch_id isolation, and origin ship_hold enforcement', () => {
    // 1. Uncollected, cancelled, and wrong-tree targeted dispatch manifests never credit targeted classes
    const fxTgt = makeFixture('feat/tgt-strict');
    const finalRev = seedThreeCleanRounds(fxTgt, true, []);
    seedVerifiedTargetedDispatch(fxTgt, finalRev, ['auth'], { state: 'planned', outTag: 'tgt-planned' });
    seedVerifiedTargetedDispatch(fxTgt, finalRev, ['auth'], { cancelled: true, outTag: 'tgt-cancelled' });
    seedVerifiedTargetedDispatch(fxTgt, finalRev, ['auth'], { wrongTree: true, outTag: 'tgt-wrongtree' });
    fxTgt.logReview({ pass: 4, status: 'clean', converged: true, issues_found: 0, critical: 0, findings: [] });
    fxTgt.git('checkout', '-qb', 'feat/tgt-strict-renamed');
    expect(recordTaskBranchTransition(fxTgt.dir, fxTgt.env, { taskId: 'task-tgt-strict', fromBranch: 'feat/tgt-strict', toBranch: 'feat/tgt-strict-renamed', base: 'main' }).ok).toBe(true);
    const tgtEv = evaluateTaskContinuity(fxTgt.dir, fxTgt.env, { base: 'main' });
    expect(tgtEv?.carried_history?.covered_targeted_classes).toEqual([]);

    // 2. Non-token voice row stamps branch_id so slash/dash sibling branches cannot bleed voice coverage
    const fxSib = makeFixture('feat/slash-branch');
    const sibRev = seedThreeCleanRounds(fxSib, false, ['auth']); // missing outside-voice
    // Create colliding branch name feat-slash-branch sharing feat-slash-branch-reviews.jsonl
    fxSib.git('checkout', '-qb', 'feat-slash-branch');
    const tokRes = fxSib.run('gstack-review-log', [JSON.stringify({
      skill: 'codex-review', timestamp: new Date().toISOString(), via: 'ship', completed: true, converged: true,
      status: 'clean', issues_found: 0, critical: 0, findings: [], outside_voice: true, outside_status: 'completed',
    })]);
    expect(tokRes.status, String(tokRes.stderr)).toBe(0);
    const sibLines = fs.readFileSync(branchRoundsPath(fxSib.dir, fxSib.env, 'feat-slash-branch').reviewLog, 'utf8').trim().split('\n');
    const lastRow = JSON.parse(sibLines[sibLines.length - 1]!);
    expect(typeof lastRow.logged_branch_id).toBe('string');
    expect(lastRow.review_binding?.branch_id).toBeUndefined();
    // Transition original feat/slash-branch -> feat/slash-renamed: must NOT inherit feat-slash-branch's outside-voice
    fxSib.git('checkout', '-q', 'feat/slash-branch');
    fxSib.git('checkout', '-qb', 'feat/slash-renamed');
    expect(recordTaskBranchTransition(fxSib.dir, fxSib.env, { taskId: 'task-sib-iso', fromBranch: 'feat/slash-branch', toBranch: 'feat/slash-renamed', base: 'main' }).ok).toBe(true);
    const sibEv = evaluateTaskContinuity(fxSib.dir, fxSib.env, { base: 'main' });
    expect(sibEv?.carried_history?.outside_voice_covered).toBe(false);
    expect(sibEv?.carried_history?.voice_covered).toBe(false);

    // 3. Policy review.risk_paths, matchRisk content hazards, binary diff, and dirty porcelain -z force full_review_required
    const fxRisk = makeFixture('feat/risk-detect');
    fxRisk.commitFile('.gstack/ship-policy.json', JSON.stringify({ review: { risk_paths: ['src/billing/**'] } }, null, 2) + '\n', 'chore: add ship policy');
    fxRisk.commitFile('src/billing/charge.ts', 'export const fee = 1;\n', 'feat: billing');
    fxRisk.commitFile('src/safe.ts', 'export const safe = 1;\n', 'feat: safe');
    fxRisk.logReview({ pass: 1, status: 'clean', converged: true, issues_found: 0, critical: 0, findings: [] });
    fxRisk.logReview({ status: 'clean', converged: true, issues_found: 0, critical: 0, findings: [] }, 'adversarial-review');
    fxRisk.logReview({ status: 'clean', converged: true, issues_found: 0, critical: 0, findings: [], outside_voice: true, outside_status: 'completed' }, 'codex-review');
    expect(recordTaskSnapshot(fxRisk.dir, fxRisk.env, { taskId: 'task-risk', branch: 'feat/risk-detect', base: 'main' }).ok).toBe(true);
    // 3a: policy risk_path edit -> full_review_required
    fxRisk.git('checkout', '-qb', 'feat/risk-policy-edit');
    expect(recordTaskBranchTransition(fxRisk.dir, fxRisk.env, { taskId: 'task-risk', fromBranch: 'feat/risk-detect', toBranch: 'feat/risk-policy-edit', base: 'main' }).ok).toBe(true);
    fxRisk.commitFile('src/billing/charge.ts', 'export const fee = 2;\n', 'fix: fee');
    const riskPolEv = evaluateTaskContinuity(fxRisk.dir, fxRisk.env, { base: 'main' });
    expect(riskPolEv?.delta?.touched_gate_or_risk).toBe(true);
    expect(riskPolEv?.decision.review_action).toBe('full_review_required');
    // 3b: matchRisk content hazard (eval/child_process) in plain file -> full_review_required
    fxRisk.git('checkout', '-qb', 'feat/risk-content-edit', 'feat/risk-detect');
    expect(recordTaskBranchTransition(fxRisk.dir, fxRisk.env, { taskId: 'task-risk', fromBranch: 'feat/risk-detect', toBranch: 'feat/risk-content-edit', base: 'main' }).ok).toBe(true);
    fxRisk.commitFile('src/safe.ts', 'import { execSync } from "node:child_process";\nexport const run = () => execSync("echo ok", { timeout: 5_000 });\n', 'feat: spawn');
    const riskContentEv = evaluateTaskContinuity(fxRisk.dir, fxRisk.env, { base: 'main' });
    expect(riskContentEv?.delta?.touched_gate_or_risk).toBe(true);
    expect(riskContentEv?.decision.review_action).toBe('full_review_required');
    // 3c: binary diff -> full_review_required
    fxRisk.git('checkout', '-qb', 'feat/risk-binary-edit', 'feat/risk-detect');
    expect(recordTaskBranchTransition(fxRisk.dir, fxRisk.env, { taskId: 'task-risk', fromBranch: 'feat/risk-detect', toBranch: 'feat/risk-binary-edit', base: 'main' }).ok).toBe(true);
    fs.writeFileSync(path.join(fxRisk.dir, 'src/blob.bin'), Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe]));
    fxRisk.git('add', 'src/blob.bin');
    fxRisk.git('commit', '-qm', 'feat: binary blob');
    const riskBinEv = evaluateTaskContinuity(fxRisk.dir, fxRisk.env, { base: 'main' });
    expect(riskBinEv?.delta?.touched_gate_or_risk).toBe(true);
    expect(riskBinEv?.decision.review_action).toBe('full_review_required');
    // 3d: untracked filename with spaces parsed cleanly via porcelain -z
    fxRisk.git('checkout', '-qb', 'feat/risk-untracked', 'feat/risk-detect');
    expect(recordTaskBranchTransition(fxRisk.dir, fxRisk.env, { taskId: 'task-risk', fromBranch: 'feat/risk-detect', toBranch: 'feat/risk-untracked', base: 'main' }).ok).toBe(true);
    fs.writeFileSync(path.join(fxRisk.dir, 'src/my spaced file.ts'), 'export const x = 1;\n');
    const dirtySpacedEv = evaluateTaskContinuity(fxRisk.dir, fxRisk.env, { base: 'main' });
    expect(dirtySpacedEv?.delta?.changed_files).toContain('src/my spaced file.ts');
    // 3e: dirty-tree passing test receipt refused, and self-actors refused on hold & approve-head
    expect(recordTaskTestReceipt(fxRisk.dir, fxRisk.env, { taskId: 'task-risk', base: 'main', command: 'bun test', status: 'pass' }).ok).toBe(false);
    fs.unlinkSync(path.join(fxRisk.dir, 'src/my spaced file.ts'));
    for (const selfActor of ['gstack', 'claude', 'codex', 'assistant', 'agent-bot', 'automation']) {
      expect(recordTaskHold(fxRisk.dir, fxRisk.env, { taskId: 'task-risk', kind: 'ship_hold', reason: 'test', by: selfActor }).ok).toBe(false);
      expect(recordExactHeadApproval(fxRisk.dir, fxRisk.env, { taskId: 'task-risk', scope: 'ship', by: selfActor }).ok).toBe(false);
    }
    // 4. Origin branch ship_hold keeps review evidence valid while blocking ship, and stop_owner_hold blocks dispatch
    fxRisk.git('checkout', '-q', 'feat/risk-detect');
    expect(recordTaskHold(fxRisk.dir, fxRisk.env, { taskId: 'task-risk', kind: 'ship_hold', reason: 'awaiting signoff', by: 'release-lead' }).ok).toBe(true);
    const originHoldEv = evaluateTaskContinuity(fxRisk.dir, fxRisk.env, { base: 'main' });
    expect(originHoldEv?.active_holds.blocking_ship).toBe(true);
    expect(originHoldEv?.active_holds.blocking_dispatch).toBe(false);
    expect(originHoldEv?.decision.ship_allowed).toBe(false);
    expect(recordTaskHold(fxRisk.dir, fxRisk.env, { taskId: 'task-risk', kind: 'stop_owner_hold', reason: 'owner pause', by: 'release-lead' }).ok).toBe(true);
    const originStopEv = evaluateTaskContinuity(fxRisk.dir, fxRisk.env, { base: 'main' });
    expect(originStopEv?.active_holds.blocking_dispatch).toBe(true);
    expect(originStopEv?.status).toBe('ambiguous_fail_closed');
    expect(sibRev.head.length).toBe(40);
  }, 45_000);

  test('Case 14: Pass 5 multi-hop same-tree voice & convergence parity, local failing voice folding without round inflation, pass-through hop snapshots, and cost double-count prevention', async () => {
    const { deriveAuthoritativeConvergenceInput } = await import('../lib/review-convergence-log');
    // 1. 4-branch same-tree chain (A -> B -> C -> D) with amended commit messages (3+ hops)
    const fx = makeFixture('feat/chain-a');
    seedThreeCleanRounds(fx, true, ['auth']);
    expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'task-chain4', branch: 'feat/chain-a', base: 'main', reviewCostUsd: 20, implCostUsd: 10, elapsedWallSeconds: 600 }).ok).toBe(true);
    // Hop A -> B (same tree, amended commit)
    fx.git('checkout', '-qb', 'feat/chain-b');
    fx.git('commit', '--amend', '--no-edit', '-m', 'hop B amended');
    expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'task-chain4', fromBranch: 'feat/chain-a', toBranch: 'feat/chain-b', base: 'main' }).ok).toBe(true);
    // Pass-through snapshot on B (zero local artifacts on B) is allowed because B has a predecessor transition!
    expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'task-chain4', branch: 'feat/chain-b', base: 'main', reviewCostUsd: 5, implCostUsd: 0, elapsedWallSeconds: 120 }).ok).toBe(true);
    // Hop B -> C (same tree, amended commit)
    fx.git('checkout', '-qb', 'feat/chain-c');
    fx.git('commit', '--amend', '--no-edit', '-m', 'hop C amended');
    expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'task-chain4', fromBranch: 'feat/chain-b', toBranch: 'feat/chain-c', base: 'main' }).ok).toBe(true);
    expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'task-chain4', branch: 'feat/chain-c', base: 'main' }).ok).toBe(true);
    // Hop C -> D (same tree, amended commit)
    fx.git('checkout', '-qb', 'feat/chain-d');
    fx.git('commit', '--amend', '--no-edit', '-m', 'hop D amended');
    expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'task-chain4', fromBranch: 'feat/chain-c', toBranch: 'feat/chain-d', base: 'main' }).ok).toBe(true);

    const evD = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' });
    expect(evD?.status).toBe('verified_unchanged');
    expect(evD?.decision.review_action).toBe('reuse_verified_review');
    expect(evD?.carried_history?.rounds).toBe(3);
    expect(evD?.carried_history?.voice_covered).toBe(true);
    expect(evD?.carried_history?.covered_targeted_classes).toContain('auth');
    // Multi-hop costs are summed without double-counting (A=20 + B=5 = 25 review, A=10 impl)
    expect(evD?.carried_history?.costs.review_cost_usd).toBeCloseTo(25, 2);
    expect(evD?.carried_history?.costs.implementation_cost_usd).toBeCloseTo(10, 2);

    // Convergence derivation succeeds cleanly across 3+ same-tree hops
    const sumD = readBranchRoundSummary(fx.dir, fx.env, { base: 'main' });
    expect(sumD).not.toBeNull();
    const convD = deriveAuthoritativeConvergenceInput(fx.dir, fx.env, {
      summary: sumD!, ledger: { branch: 'feat/chain-d', slug: sumD!.slug, rounds: [], stops: [] },
      base: 'main', persistedState: null, priorStopLocked: false,
    });
    expect(convD.ok, convD.reason).toBe(true);

    // Rebinding an already-bound branch (D -> B) is refused
    fx.git('checkout', '-q', 'feat/chain-b');
    expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'task-chain4', fromBranch: 'feat/chain-d', toBranch: 'feat/chain-b', base: 'main' }).ok).toBe(false);

    // 2. Local failing Step 11 voice row on a carried revision folds into carried record without inflating rounds, and invalidates evidence
    fx.git('checkout', '-q', 'feat/chain-d');
    fx.logReview({
      status: 'issues_found', converged: false, issues_found: 1, critical: 1, outside_voice: true, outside_status: 'completed',
      findings: [{ id: 'v1', file: 'src/auth.ts', line: 2, fingerprint: 'src/auth.ts:2:voice-found-bypass', severity: 'CRITICAL', summary: 'voice-found-bypass', blocking: true }],
    }, 'codex-review');
    const sumAfterFailVoice = readBranchRoundSummary(fx.dir, fx.env, { base: 'main' });
    expect(sumAfterFailVoice?.rounds).toBe(3); // NOT 4
    expect(sumAfterFailVoice?.evidence.valid).toBe(false);
    expect(sumAfterFailVoice?.unresolved_blockers).toContain('src/auth.ts:2:voice-found-bypass');

    // 3. Empty first-hop branch (no predecessor transition and no artifacts) still refuses recordTaskSnapshot
    const fxEmpty = makeFixture('feat/empty-origin');
    fxEmpty.commitFile('src/only.ts', 'export const only = 1;\n', 'feat: only');
    expect(recordTaskSnapshot(fxEmpty.dir, fxEmpty.env, { taskId: 'task-empty', branch: 'feat/empty-origin', base: 'main' }).ok).toBe(false);
  }, 45_000);
});
