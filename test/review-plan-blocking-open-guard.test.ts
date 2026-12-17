/**
 * Regression tests for the convergence-continue safety guard in bin/gstack-review-plan.
 *
 * Value: protects=unfixed --blocking-open queries under convergence-continue stay NEXT: stop
 *   with zero dispatches and preserve unrelated unresolved blockers across follow-up passes,
 *   while explicit fix flags (--fixed-blocking, --fixed-below, --touched-gate) advance cleanly;
 *   fails_when=convergence-continue rewrites blockingOpen=false on an unfixed --blocking-open
 *   query into NEXT: full or NEXT: done, drops an unrelated open blocker across follow-up passes,
 *   or blocks a legitimate --fixed-blocking follow-up pass;
 *   why_new=exercises live bin/gstack-review-plan + bin/gstack-review-log across two-blocker
 *   partial-fix follow-up rounds where convergence count falls (2 -> 1);
 *   seam=bin/gstack-review-plan convergence-continue rewrite guard;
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
  shortHead: () => string;
  logPass: (payload: Record<string, unknown>) => void;
  plan: (args: string[], extraEnv?: Record<string, string>) => ReturnType<typeof spawnSync>;
}

function makeConvergingTwoBlockerFixture(branch = 'feat/blocking-open-guard'): ReviewFixture {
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
  git('add', '.');
  git('commit', '-m', 'init main');
  git('checkout', '-b', branch);

  // Initial feature commit touches both files
  fs.writeFileSync(
    path.join(repo, 'src', 'calc.ts'),
    'export function calc(x: number): number {\n  if (!Number.isFinite(x)) throw new Error("invalid");\n  return x * 2;\n}\n',
  );
  fs.writeFileSync(
    path.join(repo, 'src', 'format.ts'),
    'export function fmt(v: number): string {\n  return v.toFixed(2);\n}\n',
  );
  git('add', '.');
  git('commit', '-m', 'feat: update calc and format');

  const head = () => git('rev-parse', 'HEAD');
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

  return { dir, repo, stateRoot, env, git, head, shortHead, logPass, plan };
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
  test('unfixed --blocking-open stays NEXT: stop and preserves unrelated open finding across follow-up pass, while --fixed-blocking advances cleanly to round 3 and done', () => {
    const fx = makeConvergingTwoBlockerFixture('feat/blocking-open-preserve-unrelated');
    const { head2 } = seedTwoRoundPartialFix(fx);

    // Unrelated Finding B stays open while Finding A is closed
    const summary2 = readBranchRoundSummary(fx.repo, fx.env, { base: 'main', pass: 2, last: 'full' })!;
    expect(summary2.unresolved_blockers).not.toContain('src/calc.ts:3:overflow-risk');
    expect(summary2.unresolved_blockers).toContain('src/format.ts:2:nan-format');
    const read2 = run('bash', [READ_BIN], fx.repo, fx.env);
    expect(read2.status, String(read2.stderr)).toBe(0);
    expect(String(read2.stdout)).toContain('UNVERIFIED');

    // (a) Unfixed --blocking-open query under convergence-continue (2 -> 1) MUST stay NEXT: stop
    const openJsonRes = fx.plan([
      '--base', 'main', '--pass', '2', '--last', 'full', '--blocking-open', '--adversarial-ran', '--range-base', head2, '--gate-tagged', '0', '--json',
    ]);
    expect(openJsonRes.status, String(openJsonRes.stderr)).toBe(0);
    const openJson = JSON.parse(String(openJsonRes.stdout));
    expect(openJson.branch_round_cap?.mode).toBe('convergence-continue');
    expect(openJson.branch_round_cap?.convergence_round).toBe(3);
    expect(openJson.next.step).toBe('stop');
    expect(openJson.dispatches).toEqual([]);
    expect(openJson.branch_round_cap?.unresolved_blockers).toContain('src/format.ts:2:nan-format');
    expect(openJson.branch_round_cap?.unresolved_blockers).not.toContain('src/calc.ts:3:overflow-risk');

    const openTextRes = fx.plan([
      '--base', 'main', '--pass', '2', '--last', 'full', '--blocking-open', '--adversarial-ran', '--range-base', head2, '--gate-tagged', '0',
    ]);
    expect(openTextRes.status, String(openTextRes.stderr)).toBe(0);
    expect(String(openTextRes.stdout)).toContain('NEXT: stop (');
    expect(String(openTextRes.stdout)).not.toContain('NEXT: full');
    expect(String(openTextRes.stdout)).not.toContain('NEXT: done');

    // (b) Fix unrelated Finding B, then --fixed-blocking advances cleanly to convergence-authorized round 3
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
  }, 30_000);

  test('bare --blocking-open stays NEXT: stop even after a new commit, while --fixed-below, --touched-gate, and --fixed-blocking advance and fixed2 still stops', () => {
    const fx = makeConvergingTwoBlockerFixture('feat/blocking-open-flags-matrix');
    const { head2 } = seedTwoRoundPartialFix(fx);

    // Add a new commit after pass 2 without resolving the open blocker flag
    fs.writeFileSync(
      path.join(fx.repo, 'src', 'format.ts'),
      'export function fmt(v: number): string {\n  if (!Number.isFinite(v)) throw new RangeError("non-finite");\n  return v.toFixed(2);\n}\n',
    );
    fx.git('add', 'src/format.ts');
    fx.git('commit', '-m', 'fix: update format');

    // Bare --blocking-open (no --fixed-blocking / --fixed-below / --touched-gate) stays NEXT: stop
    const bareOpen = fx.plan([
      '--base', 'main', '--pass', '2', '--last', 'full', '--blocking-open', '--adversarial-ran', '--range-base', head2, '--gate-tagged', '0', '--json',
    ]);
    expect(bareOpen.status, String(bareOpen.stderr)).toBe(0);
    const bareOpenJson = JSON.parse(String(bareOpen.stdout));
    expect(bareOpenJson.branch_round_cap?.mode).toBe('convergence-continue');
    expect(bareOpenJson.next.step).toBe('stop');
    expect(bareOpenJson.dispatches).toEqual([]);
    expect(bareOpenJson.branch_round_cap?.unresolved_blockers).toContain('src/format.ts:2:nan-format');

    // Explicit fix flags still advance cleanly under convergence-continue
    for (const fixFlag of ['--fixed-blocking', '--fixed-below', '--touched-gate']) {
      const res = fx.plan([
        '--base', 'main', '--pass', '2', '--last', 'full', fixFlag, '--adversarial-ran', '--range-base', head2, '--gate-tagged', '0', '--json',
      ]);
      expect(res.status, `${fixFlag}: ${String(res.stderr)}`).toBe(0);
      const parsed = JSON.parse(String(res.stdout));
      expect(parsed.next.step, fixFlag).toBe('full');
      expect(parsed.next.reason, fixFlag).toContain('convergence-authorized round 3');
      expect(parsed.dispatches.length, fixFlag).toBeGreaterThan(0);
    }

    // Opt-out (fixed2) still halts --fixed-blocking fail-closed
    const fixed2Res = fx.plan(
      ['--base', 'main', '--pass', '2', '--last', 'full', '--fixed-blocking', '--adversarial-ran', '--range-base', head2, '--gate-tagged', '0', '--json'],
      { GSTACK_REVIEW_CAP_MODE: 'fixed2' },
    );
    expect(fixed2Res.status, String(fixed2Res.stderr)).toBe(0);
    const fixed2Json = JSON.parse(String(fixed2Res.stdout));
    expect(fixed2Json.next.step).toBe('stop');
    expect(fixed2Json.branch_round_cap?.blocked).toBe(true);
  }, 30_000);
});
