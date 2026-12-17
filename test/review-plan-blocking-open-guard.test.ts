/**
 * Regression tests for the --blocking-open safety guard across bin/gstack-review-plan,
 * bin/gstack-review-dispatch, and lib/branch-review-rounds.ts.
 *
 * Value: protects=any --blocking-open query under convergence continuation or retry-incomplete
 *   stays NEXT: stop (dispatches=[], blocked=true, dispatch pass exits 3) across bare flags,
 *   compound fix+--blocking-open flags, gate-class --range-base commits, and --last none,
 *   while preserving unrelated open findings across follow-up passes, keeping Step-11 voices
 *   valid on reviewed gate-class heads, and advancing cleanly once blockers are fixed;
 *   fails_when=convergence-continue or retry-incomplete clears blockingOpen=false or emits
 *   CONVERGENCE_CONTINUE/NEXT: full on --blocking-open, gstack-review-dispatch pass exits 0
 *   on --blocking-open, gate-class voices diverge between plan and pass --voices, or a valid
 *   --fixed-blocking follow-up pass is blocked;
 *   why_new=exercises live bin/gstack-review-plan, bin/gstack-review-dispatch, and
 *   bin/gstack-review-log across partial-fix 2->1 converging rounds, gate-class ranges,
 *   compound flags, --last none, retry-incomplete rounds, and Step-11 voices;
 *   seam=bin/gstack-review-plan:318 and lib/branch-review-rounds.ts evaluateDispatchGate;
 *   no_claim=live GitHub API or LLM providers.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { evaluateDispatchGate, readBranchRoundLedger, readBranchRoundSummary, recordCapRefusal } from '../lib/branch-review-rounds';
import { convergenceStatePath } from '../lib/review-convergence-approvals';
import { evaluateStatelessContinuationPolicy, isTransientOrReversibleStopReason } from '../lib/review-convergence-bridge';

const ROOT = path.resolve(import.meta.dir, '..');
const PLAN_BIN = path.join(ROOT, 'bin', 'gstack-review-plan');
const DISPATCH_BIN = path.join(ROOT, 'bin', 'gstack-review-dispatch');
const LOG_BIN = path.join(ROOT, 'bin', 'gstack-review-log');
const READ_BIN = path.join(ROOT, 'bin', 'gstack-review-read');
const RECEIPT_BIN = path.join(ROOT, 'bin', 'gstack-ship-receipt');

const owned: string[] = [];

afterEach(() => {
  for (const d of owned.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

function run(cmd: string, args: string[], cwd: string, env: Record<string, string>) {
  return spawnSync(cmd, args, { cwd, env, encoding: 'utf8', timeout: 30_000 });
}

interface ReviewFixture {
  dir: string;
  repo: string;
  stateRoot: string;
  env: Record<string, string>;
  git: (...args: string[]) => string;
  head: () => string;
  tree: () => string;
  shortHead: () => string;
  logPass: (payload: Record<string, unknown>) => void;
  plan: (args: string[], extraEnv?: Record<string, string>) => ReturnType<typeof spawnSync>;
  dispatch: (args: string[], extraEnv?: Record<string, string>) => ReturnType<typeof spawnSync>;
}

function makeConvergingTwoBlockerFixture(branch = 'feat/blocking-open-guard', opts: { gateFile?: boolean } = {}): ReviewFixture {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-blocking-open-guard-'));
  owned.push(dir);
  const repo = path.join(dir, 'repo');
  const home = path.join(dir, 'home');
  const stateRoot = path.join(home, '.gstack');
  const gitConfig = path.join(dir, 'gitconfig');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(stateRoot, { recursive: true });
  fs.writeFileSync(
    gitConfig,
    '[user]\n\tname = Test Author\n\temail = test@example.com\n[commit]\n\tgpgsign = false\n[init]\n\tdefaultBranch = main\n',
  );
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: home,
    GSTACK_STATE_ROOT: stateRoot,
    GSTACK_HOME: stateRoot,
    GSTACK_STATE_DIR: stateRoot,
    GSTACK_APPROVALS_MIRROR: '0',
    GSTACK_CAPY: '',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: gitConfig,
  };

  const git = (...args: string[]): string => {
    const r = run('git', args, repo, env);
    if (r.status !== 0) {
      throw new Error(`git ${args.join(' ')} failed (${r.status}): ${r.stdout}\n${r.stderr}`);
    }
    return String(r.stdout ?? '').trim();
  };

  git('init', '-b', 'main');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'calc.ts'), 'export function calc(x: number): number { return x + 1; }\n');
  fs.writeFileSync(path.join(repo, 'src', 'format.ts'), 'export function fmt(v: number): string { return String(v); }\n');
  if (opts.gateFile) {
    fs.mkdirSync(path.join(repo, '.github', 'workflows'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.github', 'workflows', 'ci.yml'), 'name: ci\non: [push]\njobs: {}\n');
  }
  git('add', '.');
  git('commit', '-m', 'init main');
  git('checkout', '-b', branch);

  // Initial feature commit touches both files (and optional gate file)
  fs.writeFileSync(
    path.join(repo, 'src', 'calc.ts'),
    'export function calc(x: number): number {\n  if (!Number.isFinite(x)) throw new Error("invalid");\n  return x * 2;\n}\n',
  );
  fs.writeFileSync(
    path.join(repo, 'src', 'format.ts'),
    'export function fmt(v: number): string {\n  return v.toFixed(2);\n}\n',
  );
  if (opts.gateFile) {
    fs.writeFileSync(path.join(repo, '.github', 'workflows', 'ci.yml'), 'name: ci\non: [push, pull_request]\njobs: {}\n');
  }
  git('add', '.');
  git('commit', '-m', 'feat: update calc and format');

  const head = () => git('rev-parse', 'HEAD');
  const tree = () => git('rev-parse', 'HEAD^{tree}');
  const shortHead = () => git('rev-parse', '--short', 'HEAD');

  const logPass = (payload: Record<string, unknown>) => {
    const started = run('bash', [LOG_BIN, '--start', 'review'], repo, env);
    expect(started.status, String(started.stderr)).toBe(0);
    const token = String(started.stdout ?? '').trim().split('\n')[0]!;
    const finished = run('bash', [LOG_BIN, '--finish', token, JSON.stringify(payload)], repo, env);
    expect(finished.status, String(finished.stderr)).toBe(0);
  };

  const plan = (args: string[], extraEnv: Record<string, string> = {}) =>
    run('bun', [...bunIsolationArgs(), PLAN_BIN, ...args], repo, { ...env, ...extraEnv });

  const dispatch = (args: string[], extraEnv: Record<string, string> = {}) =>
    run('bun', [...bunIsolationArgs(), DISPATCH_BIN, ...args], repo, { ...env, ...extraEnv });

  return { dir, repo, stateRoot, env, git, head, tree, shortHead, logPass, plan, dispatch };
}

function seedTwoRoundPartialFix(fx: ReviewFixture) {
  const head1 = fx.head();
  const short1 = fx.shortHead();
  const t1 = new Date(Date.now() - 120_000).toISOString();
  const t2 = new Date(Date.now() - 60_000).toISOString();

  // Pass 1: records 2 distinct open blocking findings (Finding A in calc.ts, Finding B in format.ts)
  fx.logPass({
    skill: 'review',
    timestamp: t1,
    status: 'issues_found',
    issues_found: 2,
    critical: 0,
    informational: 0,
    quality_score: 5.5,
    specialists: {},
    findings: [
      {
        fingerprint: 'src/calc.ts:3:overflow-risk',
        root_cause_id: 'rc-calc-overflow',
        severity: 'high',
        blocking: true,
        action: 'open',
        path: 'src/calc.ts',
        line: 3,
        summary: 'calc(x) multiplies without safe-integer check.',
        evidence: { reproducer_type: 'test_case', reference: 'test/calc.test.ts', revision_sha: head1 },
      },
      {
        fingerprint: 'src/format.ts:2:nan-format',
        root_cause_id: 'rc-format-nan',
        severity: 'high',
        blocking: true,
        action: 'open',
        path: 'src/format.ts',
        line: 2,
        summary: 'fmt(NaN) emits literal NaN string.',
        evidence: { reproducer_type: 'test_case', reference: 'test/format.test.ts', revision_sha: head1 },
      },
    ],
    commit: short1,
    via: 'ship',
    completed: true,
    converged: false,
    cycles: 0,
    pass: 1,
    review_scope: 'frozen',
    range_base: null,
  });

  // Fix ONLY Finding A; leave unrelated Finding B untouched
  fs.writeFileSync(
    path.join(fx.repo, 'src', 'calc.ts'),
    'export function calc(x: number): number {\n  if (!Number.isSafeInteger(x)) throw new Error("invalid");\n  const out = x * 2;\n  if (!Number.isSafeInteger(out)) throw new RangeError("overflow");\n  return out;\n}\n',
  );
  fx.git('add', 'src/calc.ts');
  fx.git('commit', '-m', 'fix: guard calc overflow', '--trailer', 'Review-Finding: src/calc.ts:3:overflow-risk reader=specialist');
  const head2 = fx.head();
  const short2 = fx.shortHead();

  // Pass 2 (follow-up): verifies Finding A closed while unrelated Finding B stays open and blocking (2 -> 1 converging)
  fx.logPass({
    skill: 'review',
    timestamp: t2,
    status: 'issues_found',
    issues_found: 1,
    critical: 0,
    informational: 0,
    quality_score: 7.5,
    specialists: {},
    findings: [
      {
        fingerprint: 'src/calc.ts:3:overflow-risk',
        root_cause_id: 'rc-calc-overflow',
        severity: 'high',
        blocking: true,
        status: 'verified_closed',
        action: 'resolved',
        path: 'src/calc.ts',
        line: 3,
        summary: 'Verified safe-integer guard in follow-up pass.',
        evidence: { reproducer_type: 'test_case', reference: 'test/calc.test.ts', revision_sha: head2 },
      },
      {
        fingerprint: 'src/format.ts:2:nan-format',
        root_cause_id: 'rc-format-nan',
        severity: 'high',
        blocking: true,
        action: 'open',
        path: 'src/format.ts',
        line: 2,
        summary: 'Unrelated Finding B remains open and blocking.',
        evidence: { reproducer_type: 'test_case', reference: 'test/format.test.ts', revision_sha: head2 },
      },
    ],
    commit: short2,
    via: 'ship',
    completed: true,
    converged: false,
    cycles: 1,
    pass: 2,
    review_scope: 'frozen',
    range_base: head1,
  });

  return { head1, head2 };
}

describe.skipIf(process.platform === 'win32')('gstack-review-plan convergence-continue --blocking-open safety guard', () => {
  test('unfixed --blocking-open stays NEXT: stop (and dispatch exits 3 transiently) while preserving unrelated open finding across follow-up pass, then --fixed-blocking advances cleanly to round 3 and done', () => {
    const fx = makeConvergingTwoBlockerFixture('feat/blocking-open-preserve-unrelated');
    const { head2 } = seedTwoRoundPartialFix(fx);

    // Unrelated Finding B stays open while Finding A is closed
    const summary2 = readBranchRoundSummary(fx.repo, fx.env, { base: 'main', pass: 2, last: 'full' })!;
    expect(summary2.unresolved_blockers).not.toContain('src/calc.ts:3:overflow-risk');
    expect(summary2.unresolved_blockers).toContain('src/format.ts:2:nan-format');
    const read2 = run('bash', [READ_BIN], fx.repo, fx.env);
    expect(read2.status, String(read2.stderr)).toBe(0);
    expect(String(read2.stdout)).toContain('UNVERIFIED');

    // (a) Unfixed --blocking-open query under convergence-continue (2 -> 1) MUST stay NEXT: stop and blocked=true
    const openJsonRes = fx.plan([
      '--base', 'main', '--pass', '2', '--last', 'full', '--blocking-open', '--adversarial-ran', '--range-base', head2, '--gate-tagged', '0', '--json',
    ]);
    expect(openJsonRes.status, String(openJsonRes.stderr)).toBe(0);
    const openJson = JSON.parse(String(openJsonRes.stdout));
    expect(openJson.next.step).toBe('stop');
    expect(openJson.dispatches).toEqual([]);
    expect(openJson.branch_round_cap?.blocked).toBe(true);
    expect(openJson.branch_round_cap?.mode).toBe('blocked');
    expect(openJson.branch_round_cap?.reason).toContain('--blocking-open');
    expect(openJson.branch_round_cap?.unresolved_blockers).toContain('src/format.ts:2:nan-format');
    expect(openJson.branch_round_cap?.unresolved_blockers).not.toContain('src/calc.ts:3:overflow-risk');

    const openTextRes = fx.plan([
      '--base', 'main', '--pass', '2', '--last', 'full', '--blocking-open', '--adversarial-ran', '--range-base', head2, '--gate-tagged', '0',
    ]);
    expect(openTextRes.status, String(openTextRes.stderr)).toBe(0);
    expect(String(openTextRes.stdout)).toContain('NEXT: stop (');
    expect(String(openTextRes.stdout)).not.toContain('NEXT: full');
    expect(String(openTextRes.stdout)).not.toContain('NEXT: done');
    expect(String(openTextRes.stdout)).not.toContain('CONVERGENCE_CONTINUE:');

    // gstack-review-dispatch pass with --blocking-open exits 3 without creating pass-manifest.json
    const blockedOut = path.join(fx.dir, 'out-p3-blocked');
    const blockedDispatch = fx.dispatch([
      'pass', '--base', 'main', '--out', blockedOut, '--pass', 'p3-blocked', '--', '--pass', '2', '--last', 'full', '--blocking-open', '--adversarial-ran', '--range-base', head2, '--gate-tagged', '0',
    ]);
    expect(blockedDispatch.status).toBe(3);
    expect(fs.existsSync(path.join(blockedOut, 'pass-manifest.json'))).toBe(false);

    // (b) Fix unrelated Finding B; transient --blocking-open refusal does NOT lock out convergence round 3
    fs.writeFileSync(
      path.join(fx.repo, 'src', 'format.ts'),
      'export function fmt(v: number): string {\n  if (!Number.isFinite(v)) throw new RangeError("non-finite");\n  return v.toFixed(2);\n}\n',
    );
    fx.git('add', 'src/format.ts');
    fx.git('commit', '-m', 'fix: reject non-finite input in fmt', '--trailer', 'Review-Finding: src/format.ts:2:nan-format reader=specialist');
    const head3 = fx.head();
    const short3 = fx.shortHead();

    const fixedRes = fx.plan([
      '--base', 'main', '--pass', '2', '--last', 'full', '--fixed-blocking', '--adversarial-ran', '--range-base', head2, '--gate-tagged', '0', '--json',
    ]);
    expect(fixedRes.status, String(fixedRes.stderr)).toBe(0);
    const fixedJson = JSON.parse(String(fixedRes.stdout));
    expect(fixedJson.next.step).toBe('full');
    expect(fixedJson.next.readOnly).toBeUndefined();
    expect(fixedJson.next.reason).toContain('convergence-authorized round 3');
    expect(fixedJson.dispatches.length).toBeGreaterThan(0);
    expect(fixedJson.branch_round_cap?.blocked).toBe(false);
    expect(fixedJson.branch_round_cap?.mode).toBe('convergence-continue');
    expect(fixedJson.branch_round_cap?.convergence_round).toBe(3);

    // Dispatch pass with --fixed-blocking admits Round 3 after the earlier exit-3 transient --blocking-open refusal
    const fixedDispatchOut = path.join(fx.dir, 'out-p3-admitted');
    const fixedDispatch = fx.dispatch([
      'pass', '--base', 'main', '--out', fixedDispatchOut, '--pass', 'p3-admitted', '--', '--pass', '2', '--last', 'full', '--fixed-blocking', '--adversarial-ran', '--range-base', head2, '--gate-tagged', '0',
    ]);
    expect(fixedDispatch.status, String(fixedDispatch.stderr)).toBe(0);
    expect(String(fixedDispatch.stdout)).toContain('CONVERGENCE_CONTINUE:');
    expect(fs.existsSync(path.join(fixedDispatchOut, 'pass-manifest.json'))).toBe(true);

    // Complete Pass 3 verifying Finding B closed -> CURRENT + NEXT: done
    fx.logPass({
      skill: 'review',
      timestamp: new Date().toISOString(),
      status: 'clean',
      issues_found: 0,
      critical: 0,
      informational: 0,
      quality_score: 9.8,
      specialists: {},
      findings: [
        {
          fingerprint: 'src/format.ts:2:nan-format',
          root_cause_id: 'rc-format-nan',
          severity: 'high',
          blocking: true,
          status: 'verified_closed',
          action: 'resolved',
          path: 'src/format.ts',
          line: 2,
          summary: 'Verified non-finite guard in pass 3.',
          evidence: { reproducer_type: 'test_case', reference: 'test/format.test.ts', revision_sha: head3 },
        },
      ],
      commit: short3,
      via: 'ship',
      completed: true,
      converged: true,
      cycles: 2,
      pass: 3,
      review_scope: 'frozen',
      range_base: head2,
    });

    const read3 = run('bash', [READ_BIN], fx.repo, fx.env);
    expect(read3.status, String(read3.stderr)).toBe(0);
    expect(String(read3.stdout)).toContain('CURRENT');

    const doneRes = fx.plan([
      '--base', 'main', '--pass', '3', '--last', 'full', '--adversarial-ran', '--range-base', head3, '--gate-tagged', '0', '--json',
    ]);
    expect(doneRes.status, String(doneRes.stderr)).toBe(0);
    const doneJson = JSON.parse(String(doneRes.stdout));
    expect(doneJson.next.step).toBe('done');
    expect(doneJson.branch_round_cap?.unresolved_blockers ?? []).toEqual([]);
    expect(doneJson.branch_round_cap?.blocked).toBe(false);
  }, 45_000);

  test('gate-class range commits, compound fix+--blocking-open flags, --last none, retry-incomplete, and gate-class voices all enforce --blocking-open consistently across plan and dispatch', () => {
    const fx = makeConvergingTwoBlockerFixture('feat/blocking-open-bypasses', { gateFile: true });
    const { head2 } = seedTwoRoundPartialFix(fx);

    // 1. Reviewed gate-class head without --adversarial-ran: legitimate Step-11 voices before stop (mode=non-round, no CONVERGENCE_CONTINUE)
    const voicesReviewed = fx.plan([
      '--base', 'main', '--pass', '2', '--last', 'full', '--blocking-open', '--range-base', head2, '--gate-tagged', '0', '--json',
    ]);
    expect(voicesReviewed.status, String(voicesReviewed.stderr)).toBe(0);
    const voicesReviewedJson = JSON.parse(String(voicesReviewed.stdout));
    expect(voicesReviewedJson.next.step).toBe('voices');
    expect(voicesReviewedJson.branch_round_cap?.blocked).toBe(false);
    expect(voicesReviewedJson.branch_round_cap?.mode).toBe('non-round');
    expect(voicesReviewedJson.branch_round_cap?.lines ?? []).toEqual([]);

    // Commit a gate-class change after head2 (so fixRange.touched_gate=true and hasStep9=false on HEAD)
    fs.writeFileSync(
      path.join(fx.repo, '.github', 'workflows', 'ci.yml'),
      'name: ci\non: [push, pull_request]\npermissions: { contents: read }\njobs: {}\n',
    );
    fx.git('add', '.github/workflows/ci.yml');
    fx.git('commit', '-m', 'ci: tighten workflow permissions');
    const head3 = fx.head();
    const tree3 = fx.tree();

    // 2. Bare --blocking-open over a gate-class --range-base (auto-sets fixRange.touched_gate=true) MUST stay NEXT: stop
    const gateBare = fx.plan([
      '--base', 'main', '--pass', '2', '--last', 'full', '--blocking-open', '--adversarial-ran', '--range-base', head2, '--gate-tagged', '0', '--json',
    ]);
    expect(gateBare.status, String(gateBare.stderr)).toBe(0);
    const gateBareJson = JSON.parse(String(gateBare.stdout));
    expect(gateBareJson.fix_range?.touched_gate).toBe(true);
    expect(gateBareJson.next.step).toBe('stop');
    expect(gateBareJson.dispatches).toEqual([]);
    expect(gateBareJson.branch_round_cap?.blocked).toBe(true);
    expect(gateBareJson.branch_round_cap?.mode).toBe('blocked');

    // 3. Unreviewed descendant gate-class head without --adversarial-ran: both plan and dispatch pass --voices refuse --blocking-open
    const voicesUnreviewed = fx.plan([
      '--base', 'main', '--pass', '2', '--last', 'full', '--blocking-open', '--range-base', head2, '--gate-tagged', '0', '--json',
    ]);
    expect(voicesUnreviewed.status, String(voicesUnreviewed.stderr)).toBe(0);
    const voicesUnreviewedJson = JSON.parse(String(voicesUnreviewed.stdout));
    expect(voicesUnreviewedJson.next.step).toBe('stop');
    expect(voicesUnreviewedJson.dispatches).toEqual([]);
    expect(voicesUnreviewedJson.branch_round_cap?.blocked).toBe(true);

    const voicesDispatch = fx.dispatch([
      'pass', '--voices', '--base', 'main', '--out', path.join(fx.dir, 'out-voices-blocked'), '--pass', 'p2-voices', '--', '--pass', '2', '--last', 'full', '--blocking-open', '--range-base', head2, '--gate-tagged', '0',
    ]);
    expect(voicesDispatch.status).toBe(3);

    // 4. Compound fix + --blocking-open flags ALL stay NEXT: stop (dispatches=[], blocked=true)
    for (const fixFlag of ['--fixed-blocking', '--fixed-below', '--touched-gate']) {
      const combo = fx.plan([
        '--base', 'main', '--pass', '2', '--last', 'full', fixFlag, '--blocking-open', '--adversarial-ran', '--range-base', head2, '--gate-tagged', '0', '--json',
      ]);
      expect(combo.status, `${fixFlag} + --blocking-open: ${String(combo.stderr)}`).toBe(0);
      const comboJson = JSON.parse(String(combo.stdout));
      expect(comboJson.next.step, fixFlag).toBe('stop');
      expect(comboJson.dispatches, fixFlag).toEqual([]);
      expect(comboJson.branch_round_cap?.blocked, fixFlag).toBe(true);
      expect(comboJson.branch_round_cap?.mode, fixFlag).toBe('blocked');
    }

    // 5. Default --last none --blocking-open (--pass 0) stays NEXT: stop (not readOnly NEXT: full)
    const lastNone = fx.plan(['--base', 'main', '--blocking-open', '--adversarial-ran', '--gate-tagged', '0', '--json']);
    expect(lastNone.status, String(lastNone.stderr)).toBe(0);
    const lastNoneJson = JSON.parse(String(lastNone.stdout));
    expect(lastNoneJson.next.step).toBe('stop');
    expect(lastNoneJson.dispatches).toEqual([]);
    expect(lastNoneJson.branch_round_cap?.blocked).toBe(true);

    // 6. Explicit fix flags WITHOUT --blocking-open still advance cleanly; fixed2 still stops fail-closed
    for (const fixFlag of ['--fixed-blocking', '--fixed-below', '--touched-gate']) {
      const ok = fx.plan([
        '--base', 'main', '--pass', '2', '--last', 'full', fixFlag, '--adversarial-ran', '--range-base', head2, '--gate-tagged', '0', '--json',
      ]);
      expect(ok.status, `${fixFlag}: ${String(ok.stderr)}`).toBe(0);
      const okJson = JSON.parse(String(ok.stdout));
      expect(okJson.next.step, fixFlag).toBe('full');
      expect(okJson.next.reason, fixFlag).toContain('convergence-authorized round 3');
      expect(okJson.dispatches.length, fixFlag).toBeGreaterThan(0);
      expect(okJson.branch_round_cap?.blocked, fixFlag).toBe(false);
    }

    const fixed2Res = fx.plan(
      ['--base', 'main', '--pass', '2', '--last', 'full', '--fixed-blocking', '--adversarial-ran', '--range-base', head2, '--gate-tagged', '0', '--json'],
      { GSTACK_REVIEW_CAP_MODE: 'fixed2' },
    );
    expect(fixed2Res.status, String(fixed2Res.stderr)).toBe(0);
    const fixed2Json = JSON.parse(String(fixed2Res.stdout));
    expect(fixed2Json.next.step).toBe('stop');
    expect(fixed2Json.branch_round_cap?.blocked).toBe(true);

    // 7. Incomplete convergence round 3 (retry-incomplete) refuses --blocking-open in both plan and dispatch pass
    const sumBeforeRetry = readBranchRoundSummary(fx.repo, fx.env, { base: 'main', pass: 2, last: 'full' })!;
    const failedDir = path.join(fx.dir, 'out-p3-failed');
    fs.mkdirSync(failedDir, { recursive: true });
    fs.writeFileSync(
      path.join(failedDir, 'pass-manifest.json'),
      JSON.stringify({
        v: 1,
        pass: 'p3-failed',
        out: failedDir,
        bound_head: head3,
        bound_tree: tree3,
        convergence_mode: true,
        convergence_round: 3,
        readers: [{ reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'failed', error: 'failed' }],
      }),
    );
    const ledger = fs.existsSync(sumBeforeRetry.file)
      ? JSON.parse(fs.readFileSync(sumBeforeRetry.file, 'utf8'))
      : { v: 1, branch: sumBeforeRetry.branch, slug: sumBeforeRetry.slug, updated_at: new Date().toISOString(), rounds: [], stops: [] };
    ledger.rounds.push({
      id: 'r3-failed',
      pass_id: 'p3-failed',
      round_kind: 'full',
      source: 'dispatch',
      head: head3,
      tree: tree3,
      wtree: tree3,
      out: failedDir,
      started_at: new Date().toISOString(),
      status: 'in_progress',
      convergence_mode: true,
      convergence_round: 3,
      blocking_open: [],
      evidence_paths: [],
    });
    fs.mkdirSync(path.dirname(sumBeforeRetry.file), { recursive: true });
    fs.writeFileSync(sumBeforeRetry.file, JSON.stringify(ledger, null, 2) + '\n');

    const retryNone = fx.plan(['--base', 'main', '--blocking-open', '--adversarial-ran', '--gate-tagged', '0', '--json']);
    expect(retryNone.status, String(retryNone.stderr)).toBe(0);
    const retryNoneJson = JSON.parse(String(retryNone.stdout));
    expect(retryNoneJson.next.step).toBe('stop');
    expect(retryNoneJson.dispatches).toEqual([]);
    expect(retryNoneJson.branch_round_cap?.blocked).toBe(true);
    expect(retryNoneJson.branch_round_cap?.mode).toBe('blocked');

    const retryFull = fx.plan(['--base', 'main', '--pass', '2', '--last', 'full', '--blocking-open', '--adversarial-ran', '--range-base', head2, '--gate-tagged', '0', '--json']);
    expect(retryFull.status, String(retryFull.stderr)).toBe(0);
    const retryFullJson = JSON.parse(String(retryFull.stdout));
    expect(retryFullJson.next.step).toBe('stop');
    expect(retryFullJson.branch_round_cap?.blocked).toBe(true);

    const retryDispatchOut = path.join(fx.dir, 'out-p3-retry-blocked');
    const retryDispatch = fx.dispatch([
      'pass', '--base', 'main', '--out', retryDispatchOut, '--pass', 'p3-retry-blocked', '--', '--blocking-open', '--adversarial-ran', '--gate-tagged', '0',
    ]);
    expect(retryDispatch.status).toBe(3);
    expect(fs.existsSync(path.join(retryDispatchOut, 'pass-manifest.json'))).toBe(false);

    // Without --blocking-open, retry-incomplete STILL recovers the incomplete convergence round cleanly
    const retryOk = fx.plan(['--base', 'main', '--pass', '2', '--last', 'full', '--fixed-blocking', '--adversarial-ran', '--range-base', head2, '--gate-tagged', '0', '--json']);
    expect(retryOk.status, String(retryOk.stderr)).toBe(0);
    const retryOkJson = JSON.parse(String(retryOk.stdout));
    expect(retryOkJson.next.step).toBe('full');
    expect(retryOkJson.branch_round_cap?.blocked).toBe(false);
    expect(retryOkJson.branch_round_cap?.mode).toBe('retry-incomplete');

    const retryRecOut = path.join(fx.dir, 'out-p3-retry-rec');
    const retryRec = fx.dispatch([
      'pass', '--base', 'main', '--out', retryRecOut, '--pass', 'p3-retry-rec', '--', '--pass', '2', '--last', 'full', '--fixed-blocking', '--adversarial-ran', '--range-base', head2, '--gate-tagged', '0',
    ]);
    expect(retryRec.status, String(retryRec.stderr)).toBe(0);
    expect(String(retryRec.stdout)).toContain('ROUND_RETRY:');
    expect(fs.existsSync(path.join(retryRecOut, 'pass-manifest.json'))).toBe(true);
  }, 60_000);

  test('sub-cap rounds<cap, 0-round/r1-failed stateless --last none, and stateless pass>=2 enforce --blocking-open consistently across plan and dispatch', () => {
    // 1. Fresh 0-round branch: --last none and --pass 2 --last full both stay NEXT: stop under --blocking-open and match dispatch exit 3
    const fresh = makeConvergingTwoBlockerFixture('feat/blocking-open-fresh');
    const freshNone = fresh.plan(['--base', 'main', '--last', 'none', '--blocking-open', '--gate-tagged', '0', '--json']);
    expect(freshNone.status, String(freshNone.stderr)).toBe(0);
    const freshNoneJson = JSON.parse(String(freshNone.stdout));
    expect(freshNoneJson.next.step).toBe('stop');
    expect(freshNoneJson.dispatches).toEqual([]);
    expect(freshNoneJson.branch_round_cap).toBeUndefined();

    const freshNoneDisp = fresh.dispatch(['pass', '--base', 'main', '--out', path.join(fresh.dir, 'out-fresh-none'), '--pass', 'p1-bo', '--', '--last', 'none', '--blocking-open', '--gate-tagged', '0']);
    expect(freshNoneDisp.status).toBe(3);
    const freshSumAfter = readBranchRoundSummary(fresh.repo, fresh.env, { base: 'main' })!;
    expect(readBranchRoundLedger(freshSumAfter.file, freshSumAfter.branch, freshSumAfter.slug).stops).toEqual([]);

    const freshPass2 = fresh.plan(['--base', 'main', '--pass', '2', '--last', 'full', '--blocking-open', '--adversarial-ran', '--gate-tagged', '0', '--json']);
    expect(freshPass2.status, String(freshPass2.stderr)).toBe(0);
    const freshPass2Json = JSON.parse(String(freshPass2.stdout));
    expect(freshPass2Json.next.step).toBe('stop');
    expect(freshPass2Json.dispatches).toEqual([]);

    expect(evaluateStatelessContinuationPolicy(fresh.env, { nextPass: 3, blockingOpen: true }).allowed).toBe(false);
    expect(evaluateStatelessContinuationPolicy(fresh.env, { nextPass: 3, blockingOpen: true }).step).toBe('stop');
    expect(evaluateStatelessContinuationPolicy(fresh.env, { nextPass: 3, blockingOpen: false }).allowed).toBe(true);

    // 2. r1-failed (incomplete retryable Pass 1 -> branchSummary.rounds===0): --last none --blocking-open stays NEXT: stop and dispatch exits 3
    const r1Fx = makeConvergingTwoBlockerFixture('feat/blocking-open-r1-failed');
    const r1Sum = readBranchRoundSummary(r1Fx.repo, r1Fx.env, { base: 'main' })!;
    const r1FailDir = path.join(r1Fx.dir, 'r1-failed');
    fs.mkdirSync(r1FailDir, { recursive: true });
    fs.writeFileSync(path.join(r1FailDir, 'pass-manifest.json'), JSON.stringify({ v: 1, pass: 'p1', out: r1FailDir, bound_head: r1Fx.head(), bound_tree: r1Fx.tree(), readers: [{ reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'failed', error: 'failed' }] }));
    fs.mkdirSync(path.dirname(r1Sum.file), { recursive: true });
    fs.writeFileSync(r1Sum.file, JSON.stringify({
      v: 1, branch: r1Sum.branch, slug: r1Sum.slug, updated_at: new Date().toISOString(),
      rounds: [{ id: 'r1-failed', pass_id: 'p1', round_kind: 'full', source: 'dispatch', head: r1Fx.head(), tree: r1Fx.tree(), wtree: r1Fx.tree(), out: r1FailDir, started_at: new Date().toISOString(), status: 'in_progress', blocking_open: [], evidence_paths: [] }],
      stops: [],
    }, null, 2) + '\n');

    const r1Plan = r1Fx.plan(['--base', 'main', '--last', 'none', '--blocking-open', '--gate-tagged', '0', '--json']);
    expect(r1Plan.status, String(r1Plan.stderr)).toBe(0);
    expect(JSON.parse(String(r1Plan.stdout)).next.step).toBe('stop');
    expect(r1Fx.dispatch(['pass', '--base', 'main', '--out', path.join(r1Fx.dir, 'out-r1-bo'), '--pass', 'p1-bo', '--', '--last', 'none', '--blocking-open', '--gate-tagged', '0']).status).toBe(3);

    // 3. Sub-cap rounds=1/2 with failed Pass 2 on HEAD + unreviewed gate-class pass --voices refuse --blocking-open, then recover cleanly when --blocking-open is cleared
    const subFx = makeConvergingTwoBlockerFixture('feat/blocking-open-subcap', { gateFile: true });
    const h1 = subFx.head();
    const s1 = subFx.shortHead();
    subFx.logPass({
      skill: 'review', timestamp: new Date(Date.now() - 15_000).toISOString(), status: 'issues_found',
      issues_found: 1, critical: 0, informational: 0, quality_score: 7.0, specialists: {},
      findings: [{ fingerprint: 'src/math.ts:2:div-zero', root_cause_id: 'rc-div-zero', severity: 'high', blocking: true, status: 'open', action: 'open', path: 'src/math.ts', line: 2, summary: 'Guard b === 0', evidence: { reproducer_type: 'test_case', reference: 'test/math.test.ts', revision_sha: h1 } }],
      commit: s1, via: 'ship', completed: true, converged: false, cycles: 1, pass: 1, review_scope: 'frozen', range_base: null,
    });
    fs.writeFileSync(path.join(subFx.repo, 'src', 'math.ts'), 'export function div(a: number, b: number): number {\n  if (b === 0) throw new RangeError("div by zero");\n  return a / b;\n}\n');
    subFx.git('add', 'src/math.ts');
    subFx.git('commit', '-m', 'fix: guard div zero');
    const h2 = subFx.head();
    const t2 = subFx.tree();
    const subSum = readBranchRoundSummary(subFx.repo, subFx.env, { base: 'main' })!;
    expect(subSum.rounds).toBe(1);
    const subFailDir = path.join(subFx.dir, 'r2-failed');
    fs.mkdirSync(subFailDir, { recursive: true });
    fs.writeFileSync(path.join(subFailDir, 'pass-manifest.json'), JSON.stringify({ v: 1, pass: 'p2', out: subFailDir, bound_head: h2, bound_tree: t2, readers: [{ reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'failed', error: 'failed' }] }));
    const subLed = readBranchRoundLedger(subSum.file, subSum.branch, subSum.slug);
    subLed.rounds.push({ id: 'r2-failed', pass_id: 'p2', round_kind: 'full', source: 'dispatch', head: h2, tree: t2, wtree: t2, out: subFailDir, started_at: new Date().toISOString(), status: 'in_progress', blocking_open: [], evidence_paths: [] });
    fs.mkdirSync(path.dirname(subSum.file), { recursive: true });
    fs.writeFileSync(subSum.file, JSON.stringify(subLed, null, 2) + '\n');

    const subPlan = subFx.plan(['--base', 'main', '--blocking-open', '--adversarial-ran', '--gate-tagged', '0', '--json']);
    expect(subPlan.status, String(subPlan.stderr)).toBe(0);
    const subPlanJson = JSON.parse(String(subPlan.stdout));
    expect(subPlanJson.next.step).toBe('stop');
    expect(subPlanJson.dispatches).toEqual([]);
    expect(subPlanJson.branch_round_cap?.blocked).toBe(true);

    const subDispOut = path.join(subFx.dir, 'out-subcap-bo');
    expect(subFx.dispatch(['pass', '--base', 'main', '--out', subDispOut, '--pass', 'p2-bo', '--', '--blocking-open', '--adversarial-ran', '--gate-tagged', '0']).status).toBe(3);
    expect(fs.existsSync(path.join(subDispOut, 'pass-manifest.json'))).toBe(false);
    expect(readBranchRoundLedger(subSum.file, subSum.branch, subSum.slug).rounds.length).toBe(1);

    // Unreviewed gate-class pass --voices at rounds=1/2 with --blocking-open is also refused
    expect(subFx.dispatch(['pass', '--voices', '--base', 'main', '--out', path.join(subFx.dir, 'out-subcap-v'), '--pass', 'p1-v', '--', '--pass', '1', '--last', 'full', '--blocking-open', '--gate-tagged', '0']).status).toBe(3);

    // Dropping --blocking-open recovers r2-failed via retry-incomplete cleanly despite earlier transient --blocking-open refusal
    const subRecOut = path.join(subFx.dir, 'out-subcap-rec');
    const subRec = subFx.dispatch(['pass', '--base', 'main', '--out', subRecOut, '--pass', 'p2-rec', '--', '--pass', '1', '--last', 'full', '--fixed-blocking', '--adversarial-ran', '--range-base', h1, '--gate-tagged', '0']);
    expect(subRec.status, String(subRec.stderr)).toBe(0);
    expect(String(subRec.stdout)).toContain('ROUND_RETRY:');
  }, 60_000);

  test('reviewed gate-class Step-11 voices stay unblocked after transient --blocking-open refusal and while standalone voice slot is live; permanent stops & postReview stay locked across ship-receipt stop', () => {
    // 1. Reviewed gate-class head with open blocker: transient --blocking-open refusal MUST NOT deadlock Step-11 voices across plan, stage --stage voices, or pass --voices
    const vFx = makeConvergingTwoBlockerFixture('feat/blocking-open-voices-live', { gateFile: true });
    const { head1, head2 } = seedTwoRoundPartialFix(vFx);
    const tree1 = vFx.git('rev-parse', `${head1}^{tree}`);
    const tree2 = vFx.tree();
    const vSum = readBranchRoundSummary(vFx.repo, vFx.env, { base: 'main' })!;
    const p2Dir = path.join(vFx.dir, 'p2-shared');
    fs.mkdirSync(p2Dir, { recursive: true });
    const p2Manifest = path.join(p2Dir, 'pass-manifest.json');
    fs.writeFileSync(p2Manifest, JSON.stringify({
      pass: 'p2', out: p2Dir, bound_head: head2, bound_tree: tree2,
      readers: [
        { name: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'collected' },
        { name: 'adversarial-native', role: 'adversarial-native', stage: 'voices', state: 'planned' },
        { name: 'outside-voice', role: 'outside-voice', stage: 'voices', state: 'planned' },
      ],
      plan_lines: ['REVIEW_CLASS: gate bin/gstack-review-plan', 'REVIEW_DEPTH: full class=gate'],
    }));
    const vLed = readBranchRoundLedger(vSum.file, vSum.branch, vSum.slug);
    vLed.rounds.push(
      {
        id: 'r1-step9', pass_id: 'p1', round_kind: 'full', source: 'dispatch',
        head: head1, tree: tree1, wtree: tree1,
        started_at: new Date(Date.now() - 25_000).toISOString(), completed_at: new Date(Date.now() - 19_000).toISOString(),
        status: 'issues_found', blocking_open: ['src/calc.ts:3:overflow-risk', 'src/format.ts:2:nan-format'], evidence_paths: [],
      },
      {
        id: 'r2-step9', pass_id: 'p2', round_kind: 'full', source: 'dispatch',
        head: head2, tree: tree2, wtree: tree2, out: p2Dir,
        started_at: new Date(Date.now() - 12_000).toISOString(), completed_at: new Date(Date.now() - 9_000).toISOString(),
        status: 'issues_found', blocking_open: ['src/format.ts:2:nan-format'], evidence_paths: [],
      },
    );
    fs.mkdirSync(path.dirname(vSum.file), { recursive: true });
    fs.writeFileSync(vSum.file, JSON.stringify(vLed, null, 2) + '\n');

    // Trigger exit-3 pure --blocking-open refusal (must NOT pollute ledger.stops)
    expect(vFx.dispatch(['pass', '--base', 'main', '--out', path.join(vFx.dir, 'out-bo-refuse'), '--pass', 'p3-bo', '--', '--pass', '2', '--last', 'full', '--blocking-open', '--adversarial-ran', '--gate-tagged', '0']).status).toBe(3);
    expect(readBranchRoundLedger(vSum.file, vSum.branch, vSum.slug).stops).toEqual([]);

    // All 3 Step-11 voice entry points stay unblocked on reviewed gate-class head
    const vPlanAfter = vFx.plan(['--base', 'main', '--pass', '2', '--last', 'full', '--blocking-open', '--gate-tagged', '0', '--json']);
    expect(vPlanAfter.status, String(vPlanAfter.stderr)).toBe(0);
    const vPlanAfterJson = JSON.parse(String(vPlanAfter.stdout));
    expect(vPlanAfterJson.next.step).toBe('voices');
    expect(vPlanAfterJson.branch_round_cap?.blocked).toBe(false);

    const stageVoices = evaluateDispatchGate(vFx.repo, vFx.env, { kind: 'stage', manifestPath: p2Manifest, stage: 'voices', base: 'main' });
    expect(stageVoices?.allowed, stageVoices?.reason).toBe(true);

    const vOut = path.join(vFx.dir, 'out-voices-ok');
    const vPass = vFx.dispatch(['pass', '--voices', '--base', 'main', '--out', vOut, '--pass', 'p2-v', '--', '--pass', '2', '--last', 'full', '--blocking-open', '--gate-tagged', '0']);
    expect(vPass.status, String(vPass.stderr)).toBe(0);

    // Read-only gstack-review-plan keeps NEXT: voices while standalone voice slot is in flight, while duplicate pass --voices is still refused
    const vPlanWhileLive = vFx.plan(['--base', 'main', '--pass', '2', '--last', 'full', '--blocking-open', '--gate-tagged', '0', '--json']);
    expect(vPlanWhileLive.status, String(vPlanWhileLive.stderr)).toBe(0);
    expect(JSON.parse(String(vPlanWhileLive.stdout)).next.step).toBe('voices');
    expect(vFx.dispatch(['pass', '--voices', '--base', 'main', '--out', path.join(vFx.dir, 'out-voices-dup'), '--pass', 'p2-v2', '--', '--pass', '2', '--last', 'full', '--blocking-open', '--gate-tagged', '0']).status).toBe(3);

    // 2. Permanent convergence ceiling (GSTACK_OBJECTIVE_COST_USD=200) is NOT masked by --blocking-open
    const costFx = makeConvergingTwoBlockerFixture('feat/blocking-open-cost-ceiling');
    seedTwoRoundPartialFix(costFx);
    const costDisp = costFx.dispatch(
      ['pass', '--base', 'main', '--out', path.join(costFx.dir, 'out-cost'), '--pass', 'p3-cost', '--', '--pass', '2', '--last', 'full', '--blocking-open', '--adversarial-ran', '--gate-tagged', '0'],
      { GSTACK_OBJECTIVE_COST_USD: '200' },
    );
    expect(costDisp.status).toBe(3);
    expect(String(costDisp.stdout)).toContain('stop_objective_cost_ceiling');
    const costSum = readBranchRoundSummary(costFx.repo, costFx.env, { base: 'main' })!;
    const costStop = readBranchRoundLedger(costSum.file, costSum.branch, costSum.slug).stops.at(-1)!;
    expect(costStop.reason).toContain('stop_objective_cost_ceiling');
    expect(isTransientOrReversibleStopReason(costStop.reason)).toBe(false);

    // 3. Explicit gstack-ship-receipt stop after a pure --blocking-open refusal stays permanently locked on H3 (stop_retroactive_unlock_forbidden)
    const stopFx = makeConvergingTwoBlockerFixture('feat/blocking-open-stop-lock');
    const ts0 = new Date(Date.now() - 60_000).toISOString();
    seedTwoRoundPartialFix(stopFx);
    expect(stopFx.dispatch(['pass', '--base', 'main', '--out', path.join(stopFx.dir, 'out-bo'), '--pass', 'p3-bo', '--', '--pass', '2', '--last', 'full', '--blocking-open', '--adversarial-ran', '--gate-tagged', '0']).status).toBe(3);
    const stopSumPre = readBranchRoundSummary(stopFx.repo, stopFx.env, { base: 'main' })!;
    expect(readBranchRoundLedger(stopSumPre.file, stopSumPre.branch, stopSumPre.slug).stops).toEqual([]);
    const bodyPath = path.join(stopFx.dir, 'pr-body.md');
    fs.writeFileSync(bodyPath, '## Summary\n\nOpen PR.\n');
    const stopCli = run('bun', [...bunIsolationArgs(), RECEIPT_BIN, 'stop', '--body', bodyPath, '--run', 'run-stop-lock', '--since', ts0], stopFx.repo, stopFx.env);
    expect(stopCli.status, String(stopCli.stdout) + String(stopCli.stderr)).toBe(0);
    const stopBody = fs.readFileSync(bodyPath, 'utf8');
    expect(stopBody).not.toContain('--blocking-open');
    const stopSum = readBranchRoundSummary(stopFx.repo, stopFx.env, { base: 'main' })!;
    const recordedStop = readBranchRoundLedger(stopSum.file, stopSum.branch, stopSum.slug).stops.at(-1)!;
    expect(recordedStop.source).toBe('stop');
    expect(recordedStop.reversible_opt_out).toBeUndefined();
    fs.writeFileSync(path.join(stopFx.repo, 'src', 'format.ts'), 'export function fmt(v: number): string { if (!Number.isFinite(v)) throw new RangeError("bad"); return v.toFixed(2); }\n');
    stopFx.git('add', 'src/format.ts');
    stopFx.git('commit', '-m', 'fix: attempt unlock after explicit stop');
    const gateAfterStop = evaluateDispatchGate(stopFx.repo, stopFx.env, { kind: 'pass', nextStep: 'full', pass: 2, last: 'full', blockingOpen: false, base: 'main', prBody: stopBody });
    expect(gateAfterStop?.allowed).toBe(false);
    expect(gateAfterStop?.reason).toContain('stop_retroactive_unlock_forbidden');

    // 4. postReview + blockingOpen at rounds >= cap stays non-transient and permanently locks subsequent gstack-ship-receipt stop
    const postFx = makeConvergingTwoBlockerFixture('feat/blocking-open-post-review');
    const postTs0 = new Date(Date.now() - 60_000).toISOString();
    seedTwoRoundPartialFix(postFx);
    const postGate = evaluateDispatchGate(postFx.repo, postFx.env, { kind: 'pass', nextStep: 'stop', postReview: true, blockingOpen: true, pass: 2, last: 'full', base: 'main' });
    expect(postGate?.allowed).toBe(false);
    expect(postGate?.reason).not.toContain('--blocking-open');
    expect(isTransientOrReversibleStopReason(postGate?.reason)).toBe(false);
    recordCapRefusal(postFx.repo, postFx.env, { reason: postGate?.reason, reversibleOptOut: postGate?.reversibleOptOut === true, pass: 2, last: 'full' });
    const postSum = readBranchRoundSummary(postFx.repo, postFx.env, { base: 'main' })!;
    const postCapStop = readBranchRoundLedger(postSum.file, postSum.branch, postSum.slug).stops.at(-1)!;
    expect(postCapStop.reversible_opt_out).toBeUndefined();
    const postBodyPath = path.join(postFx.dir, 'post-body.md');
    fs.writeFileSync(postBodyPath, '## Summary\n\nPost-review stop.\n');
    expect(run('bun', [...bunIsolationArgs(), RECEIPT_BIN, 'stop', '--body', postBodyPath, '--run', 'run-post-stop', '--since', postTs0], postFx.repo, postFx.env).status).toBe(0);
    fs.writeFileSync(path.join(postFx.repo, 'src', 'format.ts'), 'export function fmt(v: number): string { if (!Number.isFinite(v)) throw new RangeError("bad"); return v.toFixed(2); }\n');
    postFx.git('add', 'src/format.ts');
    postFx.git('commit', '-m', 'fix: attempt unlock after post-review stop');
    const postAfterStop = evaluateDispatchGate(postFx.repo, postFx.env, { kind: 'pass', nextStep: 'full', pass: 2, last: 'full', blockingOpen: false, base: 'main', prBody: fs.readFileSync(postBodyPath, 'utf8') });
    expect(postAfterStop?.allowed).toBe(false);
    expect(postAfterStop?.reason).toContain('stop_retroactive_unlock_forbidden');
  }, 60_000);

  test('zero ledger.stops pollution across fixed2, in-flight pass-1 start, sub-cap postReview, stateless cost ceilings, postReview+fixed2 ordering, persisted corruption, and retry-incomplete ceilings', () => {
    // 1. Fresh 0-round --blocking-open refusal does NOT pollute ledger.stops or wedge a subsequent Pass-1 REVIEW_START into AMBIGUOUS_REVIEW_START
    const s0Fx = makeConvergingTwoBlockerFixture('feat/bo-no-pass1-wedge');
    expect(s0Fx.dispatch(['pass', '--base', 'main', '--out', path.join(s0Fx.dir, 'out-bo0'), '--pass', 'p1-bo', '--', '--last', 'none', '--blocking-open', '--gate-tagged', '0']).status).toBe(3);
    const s0Sum = readBranchRoundSummary(s0Fx.repo, s0Fx.env, { base: 'main' })!;
    expect(readBranchRoundLedger(s0Sum.file, s0Sum.branch, s0Sum.slug).stops).toEqual([]);
    const start1 = run(LOG_BIN, ['--start', 'review'], s0Fx.repo, s0Fx.env);
    expect(start1.status, String(start1.stderr)).toBe(0);
    const planAfterStart = s0Fx.plan(['--base', 'main', '--last', 'none', '--gate-tagged', '0', '--json']);
    expect(planAfterStart.status, String(planAfterStart.stderr)).toBe(0);
    const planAfterStartJson = JSON.parse(String(planAfterStart.stdout));
    expect(planAfterStartJson.next.step).toBe('full');
    expect(planAfterStartJson.branch_round_cap?.blocked).toBe(false);

    // 2. While Pass-1 REVIEW_START is in flight, --last none --blocking-open STILL refuses in plan & dispatch without wedging the in-flight start
    const inFlightPlan = s0Fx.plan(['--base', 'main', '--last', 'none', '--blocking-open', '--gate-tagged', '0', '--json']);
    expect(inFlightPlan.status, String(inFlightPlan.stderr)).toBe(0);
    const inFlightJson = JSON.parse(String(inFlightPlan.stdout));
    expect(inFlightJson.next.step).toBe('stop');
    expect(inFlightJson.dispatches).toEqual([]);
    expect(inFlightJson.branch_round_cap?.blocked).toBe(true);
    expect(inFlightJson.branch_round_cap?.skip_cap_refusal_record).toBe(true);
    expect(s0Fx.dispatch(['pass', '--base', 'main', '--out', path.join(s0Fx.dir, 'out-inflight-bo'), '--pass', 'p1-in-bo', '--', '--last', 'none', '--blocking-open', '--gate-tagged', '0']).status).toBe(3);
    expect(readBranchRoundLedger(s0Sum.file, s0Sum.branch, s0Sum.slug).stops).toEqual([]);
    const planStillActive = s0Fx.plan(['--base', 'main', '--last', 'none', '--gate-tagged', '0', '--json']);
    expect(JSON.parse(String(planStillActive.stdout)).next.step).toBe('full');

    // 3. GSTACK_REVIEW_CAP_MODE=fixed2 + --blocking-open at rounds>=cap writes ZERO ledger.stops (no voices deadlock, no reversible stop inheritance on gstack-ship-receipt stop)
    const f2Fx = makeConvergingTwoBlockerFixture('feat/bo-fixed2-clean', { gateFile: true });
    const f2Ts0 = new Date(Date.now() - 60_000).toISOString();
    const { head2: f2H2 } = seedTwoRoundPartialFix(f2Fx);
    const f2T2 = f2Fx.tree();
    const f2Sum = readBranchRoundSummary(f2Fx.repo, f2Fx.env, { base: 'main' })!;
    const f2Led = readBranchRoundLedger(f2Sum.file, f2Sum.branch, f2Sum.slug);
    f2Led.rounds.push({
      id: 'r2-step9', pass_id: 'p2', round_kind: 'full', source: 'dispatch',
      head: f2H2, tree: f2T2, wtree: f2T2, started_at: new Date(Date.now() - 12_000).toISOString(), completed_at: new Date(Date.now() - 9_000).toISOString(),
      status: 'issues_found', blocking_open: ['src/format.ts:2:nan-format'], evidence_paths: [],
    });
    fs.mkdirSync(path.dirname(f2Sum.file), { recursive: true });
    fs.writeFileSync(f2Sum.file, JSON.stringify(f2Led, null, 2) + '\n');
    expect(f2Fx.dispatch(
      ['pass', '--base', 'main', '--out', path.join(f2Fx.dir, 'out-f2-bo'), '--pass', 'p3-f2-bo', '--', '--pass', '2', '--last', 'full', '--blocking-open', '--adversarial-ran', '--gate-tagged', '0'],
      { GSTACK_REVIEW_CAP_MODE: 'fixed2' },
    ).status).toBe(3);
    expect(readBranchRoundLedger(f2Sum.file, f2Sum.branch, f2Sum.slug).stops).toEqual([]);
    const f2Voices = f2Fx.dispatch(
      ['pass', '--voices', '--base', 'main', '--out', path.join(f2Fx.dir, 'out-f2-voices'), '--pass', 'p2-v', '--', '--pass', '2', '--last', 'full', '--blocking-open', '--gate-tagged', '0'],
      { GSTACK_REVIEW_CAP_MODE: 'fixed2' },
    );
    expect(f2Voices.status, String(f2Voices.stderr)).toBe(0);
    const f2Body = path.join(f2Fx.dir, 'f2-body.md');
    fs.writeFileSync(f2Body, '## Summary\n\nExplicit stop.\n');
    expect(run('bun', [...bunIsolationArgs(), RECEIPT_BIN, 'stop', '--body', f2Body, '--run', 'run-f2-stop', '--since', f2Ts0], f2Fx.repo, f2Fx.env).status).toBe(0);
    expect(readBranchRoundLedger(f2Sum.file, f2Sum.branch, f2Sum.slug).stops.at(-1)?.reversible_opt_out).toBeUndefined();

    // 4. Sub-cap rounds=1/2 --post-review --blocking-open refuses without permanently locking Round 2
    const scPostFx = makeConvergingTwoBlockerFixture('feat/bo-subcap-post-review');
    const scH1 = scPostFx.head();
    scPostFx.logPass({
      skill: 'review', timestamp: new Date(Date.now() - 15_000).toISOString(), status: 'issues_found',
      issues_found: 1, critical: 0, informational: 0, quality_score: 7.0, specialists: {},
      findings: [{ fingerprint: 'src/math.ts:2:div-zero', root_cause_id: 'rc-div-zero', severity: 'high', blocking: true, status: 'open', action: 'open', path: 'src/math.ts', line: 2, summary: 'Guard b === 0', evidence: { reproducer_type: 'test_case', reference: 'test/math.test.ts', revision_sha: scH1 } }],
      commit: scPostFx.shortHead(), via: 'ship', completed: true, converged: false, cycles: 1, pass: 1, review_scope: 'frozen', range_base: null,
    });
    fs.writeFileSync(path.join(scPostFx.repo, 'src', 'math.ts'), 'export function div(a: number, b: number): number { if (b === 0) throw new RangeError("div0"); return a / b; }\n');
    scPostFx.git('add', 'src/math.ts');
    scPostFx.git('commit', '-m', 'fix: guard div zero');
    const scPostGate = evaluateDispatchGate(scPostFx.repo, scPostFx.env, { kind: 'pass', nextStep: 'stop', postReview: true, blockingOpen: true, pass: 1, last: 'full', base: 'main' });
    expect(scPostGate?.allowed).toBe(false);
    expect(scPostGate?.skipCapRefusalRecord).toBe(true);
    expect(scPostFx.dispatch(['pass', '--base', 'main', '--out', path.join(scPostFx.dir, 'out-sc-post'), '--pass', 'p2-post', '--', '--pass', '1', '--last', 'full', '--post-review', '--blocking-open', '--adversarial-ran', '--gate-tagged', '0']).status).toBe(3);
    const scPostSum = readBranchRoundSummary(scPostFx.repo, scPostFx.env, { base: 'main' })!;
    expect(readBranchRoundLedger(scPostSum.file, scPostSum.branch, scPostSum.slug).stops).toEqual([]);
    const scCleanR2 = evaluateDispatchGate(scPostFx.repo, scPostFx.env, { kind: 'pass', nextStep: 'full', pass: 1, last: 'full', blockingOpen: false, base: 'main' });
    expect(scCleanR2?.allowed).toBe(true);
    expect(scCleanR2?.mode).toBe('normal');

    // 5. Stateless 0-round checkout with GSTACK_OBJECTIVE_COST_USD=200 reports cost ceiling (not --blocking-open) in plan & dispatch
    const slCostFx = makeConvergingTwoBlockerFixture('feat/bo-stateless-cost');
    const slCostPlan = slCostFx.plan(
      ['--base', 'main', '--pass', '2', '--last', 'full', '--blocking-open', '--adversarial-ran', '--gate-tagged', '0', '--json'],
      { GSTACK_OBJECTIVE_COST_USD: '200' },
    );
    expect(slCostPlan.status, String(slCostPlan.stderr)).toBe(0);
    const slCostJson = JSON.parse(String(slCostPlan.stdout));
    expect(slCostJson.next.step).toBe('stop');
    expect(slCostJson.next.reason).toContain('reached ceiling');
    expect(slCostJson.next.reason).not.toContain('--blocking-open');
    const slCostDisp = slCostFx.dispatch(
      ['pass', '--base', 'main', '--out', path.join(slCostFx.dir, 'out-sl-cost'), '--pass', 'p3-cost', '--', '--pass', '2', '--last', 'full', '--blocking-open', '--adversarial-ran', '--gate-tagged', '0'],
      { GSTACK_OBJECTIVE_COST_USD: '200' },
    );
    expect(slCostDisp.status).toBe(3);
    expect(String(slCostDisp.stderr)).toContain('reached ceiling');
    const slCostSum = readBranchRoundSummary(slCostFx.repo, slCostFx.env, { base: 'main' })!;
    expect(readBranchRoundLedger(slCostSum.file, slCostSum.branch, slCostSum.slug).stops.at(-1)?.reason).toContain('reached ceiling');

    // 6. Prior permanent --post-review cap-refusal is NOT masked by a later fixed2 + --blocking-open dispatch refusal
    const ordFx = makeConvergingTwoBlockerFixture('feat/bo-post-then-fixed2');
    const ordTs0 = new Date(Date.now() - 60_000).toISOString();
    seedTwoRoundPartialFix(ordFx);
    expect(ordFx.dispatch(['pass', '--base', 'main', '--out', path.join(ordFx.dir, 'out-ord-post'), '--pass', 'p3-post', '--', '--pass', '2', '--last', 'full', '--post-review', '--adversarial-ran', '--gate-tagged', '0']).status).toBe(3);
    const ordSum = readBranchRoundSummary(ordFx.repo, ordFx.env, { base: 'main' })!;
    const stopsAfterPost = readBranchRoundLedger(ordSum.file, ordSum.branch, ordSum.slug).stops.length;
    expect(stopsAfterPost).toBeGreaterThan(0);
    expect(ordFx.dispatch(
      ['pass', '--base', 'main', '--out', path.join(ordFx.dir, 'out-ord-f2bo'), '--pass', 'p3-f2bo', '--', '--pass', '2', '--last', 'full', '--blocking-open', '--adversarial-ran', '--gate-tagged', '0'],
      { GSTACK_REVIEW_CAP_MODE: 'fixed2' },
    ).status).toBe(3);
    const ordStops = readBranchRoundLedger(ordSum.file, ordSum.branch, ordSum.slug).stops;
    expect(ordStops.length).toBe(stopsAfterPost);
    expect(ordStops.at(-1)?.reason).toContain('post-review scoped dispatch blocked at review cap');
    const ordBody = path.join(ordFx.dir, 'ord-body.md');
    fs.writeFileSync(ordBody, '## Summary\n\nOrdered stop.\n');
    expect(run('bun', [...bunIsolationArgs(), RECEIPT_BIN, 'stop', '--body', ordBody, '--run', 'run-ord-stop', '--since', ordTs0], ordFx.repo, { ...ordFx.env, GSTACK_REVIEW_CAP_MODE: 'fixed2' }).status).toBe(0);
    expect(readBranchRoundLedger(ordSum.file, ordSum.branch, ordSum.slug).stops.at(-1)?.reversible_opt_out).toBeUndefined();

    // 7. Fail-closed convergence errors (invalid_fail_closed cap mode & persisted corrupted pilot config) are NOT masked as --blocking-open
    const fcFx = makeConvergingTwoBlockerFixture('feat/bo-fail-closed');
    seedTwoRoundPartialFix(fcFx);
    const invalidModeGate = evaluateDispatchGate(fcFx.repo, { ...fcFx.env, GSTACK_REVIEW_CAP_MODE: 'bogus_mode' }, { kind: 'pass', nextStep: 'stop', blockingOpen: true, pass: 2, last: 'full', base: 'main' });
    expect(invalidModeGate?.allowed).toBe(false);
    expect(invalidModeGate?.skipCapRefusalRecord).toBeUndefined();
    expect(invalidModeGate?.reason).not.toContain('--blocking-open');
    const fcSum = readBranchRoundSummary(fcFx.repo, fcFx.env, { base: 'main' })!;
    const pilotCfgPath = convergenceStatePath(fcFx.env, fcSum.slug, fcSum.branch);
    fs.mkdirSync(path.dirname(pilotCfgPath), { recursive: true });
    fs.writeFileSync(pilotCfgPath, '{not-valid-json');
    const corruptGate = evaluateDispatchGate(fcFx.repo, fcFx.env, { kind: 'pass', nextStep: 'stop', blockingOpen: true, pass: 2, last: 'full', base: 'main' });
    expect(corruptGate?.allowed).toBe(false);
    expect(corruptGate?.skipCapRefusalRecord).toBeUndefined();
    expect(corruptGate?.reason).not.toContain('--blocking-open');

    // 8. Incomplete convergence round 3 (retryIsConv) with GSTACK_OBJECTIVE_COST_USD=200 + --blocking-open preserves cost ceiling (not masked as --blocking-open)
    const rcFx = makeConvergingTwoBlockerFixture('feat/bo-retry-cost');
    seedTwoRoundPartialFix(rcFx);
    fs.writeFileSync(path.join(rcFx.repo, 'src', 'format.ts'), 'export function fmt(v: number): string { if (!Number.isFinite(v)) return "0.00"; return v.toFixed(2); }\n');
    rcFx.git('add', 'src/format.ts');
    rcFx.git('commit', '-m', 'fix: handle non-finite');
    const rcH3 = rcFx.head();
    const rcT3 = rcFx.tree();
    const rcSum = readBranchRoundSummary(rcFx.repo, rcFx.env, { base: 'main' })!;
    const rcFailDir = path.join(rcFx.dir, 'r3-failed');
    fs.mkdirSync(rcFailDir, { recursive: true });
    fs.writeFileSync(path.join(rcFailDir, 'pass-manifest.json'), JSON.stringify({ v: 1, pass: 'p3-f', out: rcFailDir, bound_head: rcH3, bound_tree: rcT3, convergence_mode: true, convergence_round: 3, readers: [{ reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'failed', error: 'failed' }] }));
    const rcLed = readBranchRoundLedger(rcSum.file, rcSum.branch, rcSum.slug);
    rcLed.rounds.push({ id: 'r3-f', pass_id: 'p3-f', round_kind: 'full', source: 'dispatch', head: rcH3, tree: rcT3, wtree: rcT3, out: rcFailDir, started_at: new Date().toISOString(), status: 'in_progress', convergence_mode: true, convergence_round: 3, blocking_open: [], evidence_paths: [] });
    fs.mkdirSync(path.dirname(rcSum.file), { recursive: true });
    fs.writeFileSync(rcSum.file, JSON.stringify(rcLed, null, 2) + '\n');
    const rcGate = evaluateDispatchGate(rcFx.repo, { ...rcFx.env, GSTACK_OBJECTIVE_COST_USD: '200' }, { kind: 'pass', nextStep: 'stop', blockingOpen: true, pass: 2, last: 'full', base: 'main' });
    expect(rcGate?.allowed).toBe(false);
    expect(rcGate?.skipCapRefusalRecord).toBeUndefined();
    expect(rcGate?.reason).toContain('reached ceiling');
    expect(rcGate?.reason).not.toContain('--blocking-open');

    // 9. Dirty working tree + --blocking-open at rounds>=cap does NOT pollute ledger.stops (neither deadlocking Step-11 voices after tree cleanup nor downgrading gstack-ship-receipt stop)
    const dtFx = makeConvergingTwoBlockerFixture('feat/bo-dirty-tree-clean', { gateFile: true });
    const dtTs0 = new Date(Date.now() - 60_000).toISOString();
    const { head1: dtH1, head2: dtH2 } = seedTwoRoundPartialFix(dtFx);
    const dtT1 = dtFx.git('rev-parse', `${dtH1}^{tree}`);
    const dtT2 = dtFx.tree();
    const dtSum = readBranchRoundSummary(dtFx.repo, dtFx.env, { base: 'main' })!;
    const dtLed = readBranchRoundLedger(dtSum.file, dtSum.branch, dtSum.slug);
    dtLed.rounds.push(
      { id: 'r1-dt', pass_id: 'p1', round_kind: 'full', source: 'dispatch', head: dtH1, tree: dtT1, wtree: dtT1, started_at: new Date(Date.now() - 25_000).toISOString(), completed_at: new Date(Date.now() - 19_000).toISOString(), status: 'issues_found', blocking_open: ['src/calc.ts:3:overflow-risk', 'src/format.ts:2:nan-format'], evidence_paths: [] },
      { id: 'r2-dt', pass_id: 'p2', round_kind: 'full', source: 'dispatch', head: dtH2, tree: dtT2, wtree: dtT2, started_at: new Date(Date.now() - 12_000).toISOString(), completed_at: new Date(Date.now() - 9_000).toISOString(), status: 'issues_found', blocking_open: ['src/format.ts:2:nan-format'], evidence_paths: [] },
    );
    fs.mkdirSync(path.dirname(dtSum.file), { recursive: true });
    fs.writeFileSync(dtSum.file, JSON.stringify(dtLed, null, 2) + '\n');
    const origFmt = fs.readFileSync(path.join(dtFx.repo, 'src', 'format.ts'), 'utf8');
    fs.writeFileSync(path.join(dtFx.repo, 'src', 'format.ts'), origFmt + '// dirty edit\n');
    expect(dtFx.dispatch(['pass', '--base', 'main', '--out', path.join(dtFx.dir, 'out-dt-bo'), '--pass', 'p3-dt', '--', '--pass', '2', '--last', 'full', '--blocking-open', '--adversarial-ran', '--gate-tagged', '0']).status).toBe(3);
    expect(readBranchRoundLedger(dtSum.file, dtSum.branch, dtSum.slug).stops).toEqual([]);
    fs.writeFileSync(path.join(dtFx.repo, 'src', 'format.ts'), origFmt);
    expect(dtFx.dispatch(['pass', '--voices', '--base', 'main', '--out', path.join(dtFx.dir, 'out-dt-voices'), '--pass', 'p2-v', '--', '--pass', '2', '--last', 'full', '--blocking-open', '--gate-tagged', '0']).status).toBe(0);
    const dtBody = path.join(dtFx.dir, 'dt-body.md');
    fs.writeFileSync(dtBody, '## Summary\n\nExplicit stop after dirty blocking-open.\n');
    expect(run('bun', [...bunIsolationArgs(), RECEIPT_BIN, 'stop', '--body', dtBody, '--run', 'run-dt-stop', '--since', dtTs0], dtFx.repo, dtFx.env).status).toBe(0);
    const dtStop = readBranchRoundLedger(dtSum.file, dtSum.branch, dtSum.slug).stops.at(-1)!;
    expect(dtStop.transient_refusal).toBeUndefined();
    expect(dtStop.reversible_opt_out).toBeUndefined();
    fs.writeFileSync(path.join(dtFx.repo, 'src', 'format.ts'), 'export function fmt(v: number): string { if (!Number.isFinite(v)) throw new RangeError("bad"); return v.toFixed(2); }\n');
    dtFx.git('add', 'src/format.ts');
    dtFx.git('commit', '-m', 'fix: attempt unlock after explicit stop');
    const dtAfterStop = evaluateDispatchGate(dtFx.repo, dtFx.env, { kind: 'pass', nextStep: 'full', pass: 2, last: 'full', blockingOpen: false, base: 'main', prBody: fs.readFileSync(dtBody, 'utf8') });
    expect(dtAfterStop?.allowed).toBe(false);
    expect(dtAfterStop?.reason).toContain('stop_retroactive_unlock_forbidden');

    // 10. Incomplete convergence round (retryIsConv) + fixed2 + --blocking-open does NOT leak reversible_opt_out into ledger.stops or weaken subsequent gstack-ship-receipt stop
    const rfTs0 = new Date(Date.now() - 60_000).toISOString();
    expect(rcFx.dispatch(
      ['pass', '--base', 'main', '--out', path.join(rcFx.dir, 'out-rf-bo'), '--pass', 'p3-rf', '--', '--pass', '2', '--last', 'full', '--blocking-open', '--adversarial-ran', '--gate-tagged', '0'],
      { GSTACK_REVIEW_CAP_MODE: 'fixed2' },
    ).status).toBe(3);
    expect(readBranchRoundLedger(rcSum.file, rcSum.branch, rcSum.slug).stops).toEqual([]);
    const rfBody = path.join(rcFx.dir, 'rf-body.md');
    fs.writeFileSync(rfBody, '## Summary\n\nExplicit stop after retryIsConv fixed2 blocking-open.\n');
    expect(run('bun', [...bunIsolationArgs(), RECEIPT_BIN, 'stop', '--body', rfBody, '--run', 'run-rf-stop', '--since', rfTs0], rcFx.repo, rcFx.env).status).toBe(0);
    const rfStop = readBranchRoundLedger(rcSum.file, rcSum.branch, rcSum.slug).stops.at(-1)!;
    expect(rfStop.reversible_opt_out).toBeUndefined();
    expect(rfStop.transient_refusal).toBeUndefined();
    const rfAfterStop = evaluateDispatchGate(rcFx.repo, rcFx.env, { kind: 'pass', nextStep: 'full', pass: 2, last: 'full', blockingOpen: false, base: 'main', prBody: fs.readFileSync(rfBody, 'utf8') });
    expect(rfAfterStop?.allowed).toBe(false);
    expect(rfAfterStop?.reason).toContain('stop_retroactive_unlock_forbidden');
  }, 120_000);
});
