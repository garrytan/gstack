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
import { readBranchRoundSummary } from '../lib/branch-review-rounds';

const ROOT = path.resolve(import.meta.dir, '..');
const PLAN_BIN = path.join(ROOT, 'bin', 'gstack-review-plan');
const DISPATCH_BIN = path.join(ROOT, 'bin', 'gstack-review-dispatch');
const LOG_BIN = path.join(ROOT, 'bin', 'gstack-review-log');
const READ_BIN = path.join(ROOT, 'bin', 'gstack-review-read');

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
  }, 60_000);
});
