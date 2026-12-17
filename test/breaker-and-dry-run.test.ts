/**
 * Fault-injection and contract tests for lib/breaker.ts, bin/gstack-breaker,
 * and universal GSTACK_DRY_RUN=1 side-effect guards in bin/gstack-ship-release,
 * bin/gstack-ship-queue, and bin/gstack-telemetry-sync.
 */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  DryRunBlockedError,
  EXIT_BREAKER_TRIPPED,
  EXIT_DRY_RUN_BLOCKED,
  EXIT_OK,
  EXIT_USAGE,
  breakerStatePath,
  checkBreaker,
  dryRunLogPath,
  guardSideEffect,
  initBreaker,
  isDryRun,
  recordBreaker,
  resetBreaker,
  statusBreaker,
  tripBreaker,
} from '../lib/breaker';
import { resolveReviewCapMode } from '../lib/review-convergence-bridge';
import { convergenceStatePath } from '../lib/review-convergence-approvals';

setDefaultTimeout(30_000);

const ROOT = path.resolve(import.meta.dir, '..');
const BIN = path.join(ROOT, 'bin');
const BREAKER_BIN = path.join(BIN, 'gstack-breaker');
const CONFIG_BIN = path.join(BIN, 'gstack-config');
const SHIP_RELEASE_BIN = path.join(BIN, 'gstack-ship-release');
const SHIP_QUEUE_BIN = path.join(BIN, 'gstack-ship-queue');
const TELEMETRY_SYNC_BIN = path.join(BIN, 'gstack-telemetry-sync');

let tmpDir: string;
let stateDir: string;

function makeEnv(extra: Record<string, string | undefined> = {}): Record<string, string> {
  const merged: Record<string, string> = {};
  const base: Record<string, string | undefined> = {
    ...process.env,
    HOME: path.join(tmpDir, 'home'),
    GSTACK_STATE_ROOT: stateDir,
    GSTACK_HOME: stateDir,
    GSTACK_STATE_DIR: stateDir,
    GSTACK_DRY_RUN: undefined,
    GSTACK_DEADLINE_EPOCH: undefined,
    GSTACK_BREAKER_RUN: undefined,
    ...extra,
  };
  for (const [k, v] of Object.entries(base)) {
    if (v !== undefined) merged[k] = v;
  }
  return merged;
}

function runBin(binPath: string, args: string[], extraEnv: Record<string, string | undefined> = {}, cwd = ROOT) {
  return spawnSync(binPath, args, {
    cwd,
    env: makeEnv(extraEnv),
    encoding: 'utf8',
    timeout: 30_000,
  });
}

function runGit(cwd: string, args: string[]) {
  const r = spawnSync('git', args, {
    cwd,
    env: makeEnv({
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    }),
    encoding: 'utf8',
    timeout: 30_000,
  });
  expect(r.status, `git ${args.join(' ')} failed: ${r.stderr}`).toBe(0);
  return r.stdout.trim();
}

function setupTempGitRepo(): { bare: string; work: string; head: string } {
  const bare = path.join(tmpDir, 'remote.git');
  const work = path.join(tmpDir, 'work');
  fs.mkdirSync(bare, { recursive: true });
  fs.mkdirSync(work, { recursive: true });
  runGit(bare, ['init', '--bare', '-q', '-b', 'main']);
  runGit(work, ['init', '-q', '-b', 'main']);
  runGit(work, ['remote', 'add', 'origin', bare]);
  fs.writeFileSync(path.join(work, 'VERSION'), '1.0.0.0\n');
  fs.writeFileSync(path.join(work, 'package.json'), '{"name":"fx","version":"1.0.0"}\n');
  fs.writeFileSync(path.join(work, 'CHANGELOG.md'), '# Changelog\n\n## [Unreleased]\n\n- test\n');
  runGit(work, ['add', '-A']);
  runGit(work, ['commit', '-q', '-m', 'init']);
  runGit(work, ['push', '-q', '-u', 'origin', 'main']);
  runGit(work, ['checkout', '-q', '-b', 'feat/sample']);
  fs.writeFileSync(path.join(work, 'feature.txt'), 'hello\n');
  runGit(work, ['add', 'feature.txt']);
  runGit(work, ['commit', '-q', '-m', 'add feature']);
  const head = runGit(work, ['rev-parse', 'HEAD']);
  return { bare, work, head };
}

beforeEach(() => {
  tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-breaker-test-')));
  stateDir = path.join(tmpDir, 'state');
  fs.mkdirSync(path.join(tmpDir, 'home'), { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('isDryRun & guardSideEffect', () => {
  test('recognizes 1 and true (case-insensitive, trimmed) and rejects falsy/unset values', () => {
    for (const v of ['1', 'true', 'TRUE', 'True', ' 1 ', '  tRuE\n']) {
      expect(isDryRun({ GSTACK_DRY_RUN: v }), v).toBe(true);
    }
    for (const v of [undefined, '', ' ', '0', 'false', 'FALSE', 'no', 'off', '2']) {
      expect(isDryRun({ GSTACK_DRY_RUN: v }), String(v)).toBe(false);
    }
  });

  test('guardSideEffect blocks, logs 0600 JSONL, emits single deterministic line, and supports throwOnBlock', () => {
    const printed: string[] = [];
    const env = makeEnv({ GSTACK_DRY_RUN: '1' });
    const res = guardSideEffect('git-push', 'origin/feat\nspoofed', {
      env,
      stdout: (line) => printed.push(line),
      detail: { branch: 'feat' },
    });
    expect(res.blocked).toBe(true);
    expect(res.dryRun).toBe(true);
    expect(res.exitCode).toBe(EXIT_DRY_RUN_BLOCKED);
    expect(res.line).toBe('DRY_RUN_BLOCKED: action=git-push target=origin/feat_spoofed');
    expect(printed).toEqual([res.line]);

    const logFile = dryRunLogPath(env);
    expect(fs.existsSync(logFile)).toBe(true);
    if (process.platform !== 'win32') {
      expect(fs.statSync(logFile).mode & 0o777).toBe(0o600);
    }
    const entries = fs.readFileSync(logFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ action: 'git-push', target: 'origin/feat_spoofed', detail: { branch: 'feat' } });

    expect(() => guardSideEffect('gh-merge', 'pr#7', { env, print: false, throwOnBlock: true }))
      .toThrow(DryRunBlockedError);
  });

  test('guardSideEffect is a zero-output, zero-IO no-op when GSTACK_DRY_RUN is unset or 0', () => {
    for (const val of [undefined, '', '0']) {
      const printed: string[] = [];
      const env = makeEnv({ GSTACK_DRY_RUN: val });
      const res = guardSideEffect('git-push', 'origin/main', { env, stdout: (l) => printed.push(l) });
      expect(res.blocked).toBe(false);
      expect(res.dryRun).toBe(false);
      expect(res.exitCode).toBe(EXIT_OK);
      expect(res.line).toBe('');
      expect(printed).toEqual([]);
      expect(fs.existsSync(dryRunLogPath(env))).toBe(false);
    }
  });

  test('guardSideEffect remains fail-closed even when log path is unwritable', () => {
    const blockerFile = path.join(tmpDir, 'not-a-dir');
    fs.writeFileSync(blockerFile, 'file');
    const env = makeEnv({ GSTACK_DRY_RUN: '1' });
    const res = guardSideEffect('git-push', 'origin/main', {
      env,
      logPath: path.join(blockerFile, 'dry-run.jsonl'),
      print: false,
    });
    expect(res.blocked).toBe(true);
    expect(res.exitCode).toBe(EXIT_DRY_RUN_BLOCKED);
    expect(res.line).toBe('DRY_RUN_BLOCKED: action=git-push target=origin/main');
    expect(res.logError).toBeTruthy();
  });

  test('guardSideEffect with caller-supplied logPath does not chmod existing parent directory to 0700', () => {
    const sharedDir = path.join(tmpDir, 'shared-dir');
    fs.mkdirSync(sharedDir, { mode: 0o755 });
    if (process.platform !== 'win32') fs.chmodSync(sharedDir, 0o755);
    const customLog = path.join(sharedDir, 'dry.jsonl');
    const res = guardSideEffect('git-push', 'origin/main', {
      env: makeEnv({ GSTACK_DRY_RUN: '1' }),
      logPath: customLog,
      print: false,
    });
    expect(res.blocked).toBe(true);
    expect(fs.existsSync(customLog)).toBe(true);
    if (process.platform !== 'win32') {
      expect(fs.statSync(sharedDir).mode & 0o777).toBe(0o755);
      expect(fs.statSync(customLog).mode & 0o777).toBe(0o600);
    }
  });
});

describe('circuit breaker fault injection (lib + bin/gstack-breaker)', () => {
  test('permanently-red CI loop: 1, 2, 3 ok; 4th trips kind=ci-retry and stays tripped until reset', () => {
    const init = runBin(BREAKER_BIN, ['init', '--run', 'ci-red']);
    expect(init.status).toBe(EXIT_OK);
    expect(init.stdout).toMatch(/^BREAKER: ok run=ci-red initialized=true ci_retry=0\/3 fix_round=0\/unbounded mutation=0\/20/);

    for (let i = 1; i <= 3; i += 1) {
      const r = runBin(BREAKER_BIN, ['record', '--run', 'ci-red', '--kind', 'ci-retry', '--reason', `red attempt ${i}`]);
      expect(r.status).toBe(EXIT_OK);
      expect(r.stdout).toContain(`BREAKER: ok run=ci-red ci_retry=${i}/3`);
    }

    const fourth = runBin(BREAKER_BIN, ['record', '--run', 'ci-red', '--kind', 'ci-retry', '--reason', 'still red']);
    expect(fourth.status).toBe(EXIT_BREAKER_TRIPPED);
    expect(fourth.stdout.trim()).toBe('BREAKER_TRIPPED: kind=ci-retry count=4/3 reason=still red');

    // Fail-closed: subsequent check and record calls stay tripped with the original trip.
    const chk = runBin(BREAKER_BIN, ['check', '--run', 'ci-red']);
    expect(chk.status).toBe(EXIT_BREAKER_TRIPPED);
    expect(chk.stdout.trim()).toBe('BREAKER_TRIPPED: kind=ci-retry count=4/3 reason=still red');

    const extra = runBin(BREAKER_BIN, ['record', '--run', 'ci-red', '--kind', 'mutation']);
    expect(extra.status).toBe(EXIT_BREAKER_TRIPPED);
    expect(extra.stdout.trim()).toBe('BREAKER_TRIPPED: kind=ci-retry count=4/3 reason=still red');

    // Re-running init on a tripped run cannot clear the trip (only explicit reset can).
    const reinit = runBin(BREAKER_BIN, ['init', '--run', 'ci-red']);
    expect(reinit.status).toBe(EXIT_BREAKER_TRIPPED);
    expect(reinit.stdout.trim()).toBe('BREAKER_TRIPPED: kind=ci-retry count=4/3 reason=still red');

    // State file exists atomically with 0600 permissions and no temp/lock residue.
    const stateFile = breakerStatePath('ci-red', makeEnv());
    expect(fs.existsSync(stateFile)).toBe(true);
    if (process.platform !== 'win32') {
      expect(fs.statSync(stateFile).mode & 0o777).toBe(0o600);
    }
    const dirEntries = fs.readdirSync(path.dirname(stateFile));
    expect(dirEntries).toEqual(['ci-red.json']);

    const st = runBin(BREAKER_BIN, ['status', '--run', 'ci-red']);
    expect(st.status).toBe(EXIT_OK);
    const summary = JSON.parse(st.stdout);
    expect(summary.tripped).toBe(true);
    expect(summary.trip.kind).toBe('ci-retry');
    expect(summary.counts.ciRetries).toBe(4);

    // Only explicit reset clears the tripped breaker.
    const rst = runBin(BREAKER_BIN, ['reset', '--run', 'ci-red']);
    expect(rst.status).toBe(EXIT_OK);
    expect(rst.stdout.trim()).toBe('BREAKER: reset run=ci-red');

    const afterReset = runBin(BREAKER_BIN, ['check', '--run', 'ci-red']);
    expect(afterReset.status).toBe(EXIT_OK);
    expect(afterReset.stdout).toContain('BREAKER: ok run=ci-red ci_retry=0/3');
  });

  test('runaway review-fix loop: convergence mode allows 3+ fix-rounds; explicit --max-fix-rounds and fixed2 opt-out trip at cap', () => {
    // Default convergence mode has no hidden 2-round numeric stop
    expect(runBin(BREAKER_BIN, ['init', '--run', 'fix-conv']).status).toBe(EXIT_OK);
    for (let i = 1; i <= 5; i += 1) {
      const r = runBin(BREAKER_BIN, ['record', '--run', 'fix-conv', '--kind', 'fix-round', '--reason', `converging round ${i}`]);
      expect(r.status).toBe(EXIT_OK);
      expect(r.stdout).toContain(`fix_round=${i}/unbounded`);
    }

    // Explicit --max-fix-rounds 2 trips fail-closed on round 3
    expect(runBin(BREAKER_BIN, ['init', '--run', 'fix-loop', '--max-fix-rounds', '2']).status).toBe(EXIT_OK);
    expect(runBin(BREAKER_BIN, ['record', '--run', 'fix-loop', '--kind', 'fix-round']).status).toBe(EXIT_OK);
    expect(runBin(BREAKER_BIN, ['record', '--run', 'fix-loop', '--kind', 'fix-round']).status).toBe(EXIT_OK);
    const third = runBin(BREAKER_BIN, ['record', '--run', 'fix-loop', '--kind', 'fix-round', '--reason', 'third review bounce']);
    expect(third.status).toBe(EXIT_BREAKER_TRIPPED);
    expect(third.stdout.trim()).toBe('BREAKER_TRIPPED: kind=fix-round count=3/2 reason=third review bounce');

    // Single-authority mid-run opt-out: GSTACK_REVIEW_CAP_MODE=fixed2 flip on an already-initialized convergence breaker enforces cap immediately
    expect(runBin(BREAKER_BIN, ['init', '--run', 'fix-midrun']).status).toBe(EXIT_OK);
    expect(runBin(BREAKER_BIN, ['record', '--run', 'fix-midrun', '--kind', 'fix-round']).status).toBe(EXIT_OK);
    expect(runBin(BREAKER_BIN, ['record', '--run', 'fix-midrun', '--kind', 'fix-round']).status).toBe(EXIT_OK);
    const midStatus = runBin(BREAKER_BIN, ['status', '--run', 'fix-midrun', '--json'], { GSTACK_REVIEW_CAP_MODE: 'fixed2' });
    expect(midStatus.status).toBe(EXIT_OK);
    expect(JSON.parse(midStatus.stdout).caps.maxFixRounds).toBe(2);
    const midTrip = runBin(BREAKER_BIN, ['record', '--run', 'fix-midrun', '--kind', 'fix-round', '--reason', 'mid-run opt-out'], { GSTACK_REVIEW_CAP_MODE: 'fixed2' });
    expect(midTrip.status).toBe(EXIT_BREAKER_TRIPPED);
    expect(midTrip.stdout.trim()).toBe('BREAKER_TRIPPED: kind=fix-round count=3/2 reason=mid-run opt-out');

    // Spec #5: resetBreaker on missing or corrupt state respects fixed2 / disabled / rollback opt-outs
    const rstFixed = runBin(BREAKER_BIN, ['reset', '--run', 'fix-rst-fixed2'], { GSTACK_REVIEW_CAP_MODE: 'fixed2' });
    expect(rstFixed.status).toBe(EXIT_OK);
    expect(JSON.parse(runBin(BREAKER_BIN, ['status', '--run', 'fix-rst-fixed2', '--json'], { GSTACK_REVIEW_CAP_MODE: 'fixed2' }).stdout).caps.maxFixRounds).toBe(2);
    expect(runBin(BREAKER_BIN, ['record', '--run', 'fix-rst-fixed2', '--kind', 'fix-round'], { GSTACK_REVIEW_CAP_MODE: 'fixed2' }).status).toBe(EXIT_OK);
    expect(runBin(BREAKER_BIN, ['record', '--run', 'fix-rst-fixed2', '--kind', 'fix-round'], { GSTACK_REVIEW_CAP_MODE: 'fixed2' }).status).toBe(EXIT_OK);
    expect(runBin(BREAKER_BIN, ['record', '--run', 'fix-rst-fixed2', '--kind', 'fix-round'], { GSTACK_REVIEW_CAP_MODE: 'fixed2' }).status).toBe(EXIT_BREAKER_TRIPPED);

    const chk = runBin(BREAKER_BIN, ['check', '--run', 'fix-loop']);
    expect(chk.status).toBe(EXIT_BREAKER_TRIPPED);
    expect(chk.stdout).toContain('BREAKER_TRIPPED: kind=fix-round count=3/2');

    // Explicit fixed2 opt-out restores default maxFixRounds=2
    const fixedEnv = { GSTACK_REVIEW_CAP_MODE: 'fixed2' };
    expect(runBin(BREAKER_BIN, ['init', '--run', 'fix-fixed2'], fixedEnv).stdout).toContain('fix_round=0/2');
    expect(runBin(BREAKER_BIN, ['record', '--run', 'fix-fixed2', '--kind', 'fix-round'], fixedEnv).status).toBe(EXIT_OK);
    expect(runBin(BREAKER_BIN, ['record', '--run', 'fix-fixed2', '--kind', 'fix-round'], fixedEnv).status).toBe(EXIT_OK);
    const fixedThird = runBin(BREAKER_BIN, ['record', '--run', 'fix-fixed2', '--kind', 'fix-round', '--reason', 'fixed2 cap'], fixedEnv);
    expect(fixedThird.status).toBe(EXIT_BREAKER_TRIPPED);
    expect(fixedThird.stdout.trim()).toBe('BREAKER_TRIPPED: kind=fix-round count=3/2 reason=fixed2 cap');
  });

  test('mutation cap breach -> BREAKER_TRIPPED kind=mutation', () => {
    expect(runBin(BREAKER_BIN, ['init', '--run', 'mut-cap', '--max-mutations', '2']).status).toBe(EXIT_OK);
    expect(runBin(BREAKER_BIN, ['record', '--run', 'mut-cap', '--kind', 'mutation']).status).toBe(EXIT_OK);
    expect(runBin(BREAKER_BIN, ['record', '--run', 'mut-cap', '--kind', 'mutation']).status).toBe(EXIT_OK);
    const over = runBin(BREAKER_BIN, ['record', '--run', 'mut-cap', '--kind', 'mutation']);
    expect(over.status).toBe(EXIT_BREAKER_TRIPPED);
    expect(over.stdout).toContain('BREAKER_TRIPPED: kind=mutation count=3/2');
  });

  test('expired GSTACK_DEADLINE_EPOCH -> BREAKER_TRIPPED kind=deadline and persists fail-closed', () => {
    expect(runBin(BREAKER_BIN, ['init', '--run', 'dl-run']).status).toBe(EXIT_OK);

    const futureEpoch = String(Math.floor(Date.now() / 1000) + 3600);
    const okFuture = runBin(BREAKER_BIN, ['check', '--run', 'dl-run'], { GSTACK_DEADLINE_EPOCH: futureEpoch });
    expect(okFuture.status).toBe(EXIT_OK);
    expect(okFuture.stdout).toContain(`deadline=${futureEpoch}`);

    const expiredEpoch = String(Math.floor(Date.now() / 1000) - 3600);
    const expired = runBin(BREAKER_BIN, ['check', '--run', 'dl-run'], { GSTACK_DEADLINE_EPOCH: expiredEpoch });
    expect(expired.status).toBe(EXIT_BREAKER_TRIPPED);
    expect(expired.stdout).toContain(`BREAKER_TRIPPED: kind=deadline count=`);
    expect(expired.stdout).toContain(`/${expiredEpoch} reason=deadline expired`);

    // Even after GSTACK_DEADLINE_EPOCH is unset, the run stays tripped until reset.
    const stillTripped = runBin(BREAKER_BIN, ['check', '--run', 'dl-run']);
    expect(stillTripped.status).toBe(EXIT_BREAKER_TRIPPED);
    expect(stillTripped.stdout).toContain('BREAKER_TRIPPED: kind=deadline');

    // Malformed GSTACK_DEADLINE_EPOCH and 13-digit ms epochs fail closed with exit 2.
    const badEnv = runBin(BREAKER_BIN, ['check', '--run', 'dl-run'], { GSTACK_DEADLINE_EPOCH: 'not-an-epoch' });
    expect(badEnv.status).toBe(EXIT_USAGE);
    expect(badEnv.stderr).toContain('Invalid GSTACK_DEADLINE_EPOCH');

    const msEpoch = runBin(BREAKER_BIN, ['check', '--run', 'dl-run'], { GSTACK_DEADLINE_EPOCH: String(Date.now()) });
    expect(msEpoch.status).toBe(EXIT_USAGE);
    expect(msEpoch.stderr).toContain('Invalid GSTACK_DEADLINE_EPOCH');

    // Recovery: status and reset still work when GSTACK_DEADLINE_EPOCH is malformed.
    expect(runBin(BREAKER_BIN, ['status', '--run', 'dl-run'], { GSTACK_DEADLINE_EPOCH: 'not-an-epoch' }).status).toBe(EXIT_OK);
    expect(runBin(BREAKER_BIN, ['reset', '--run', 'dl-run'], { GSTACK_DEADLINE_EPOCH: 'not-an-epoch' }).status).toBe(EXIT_OK);

    // Uninitialized run tripped by expired GSTACK_DEADLINE_EPOCH persists fail-closed across subsequent checks.
    const uninitTrip = runBin(BREAKER_BIN, ['check', '--run', 'uninit-dl'], { GSTACK_DEADLINE_EPOCH: expiredEpoch });
    expect(uninitTrip.status).toBe(EXIT_BREAKER_TRIPPED);
    expect(uninitTrip.stdout).toContain('BREAKER_TRIPPED: kind=deadline');
    const uninitAfter = runBin(BREAKER_BIN, ['check', '--run', 'uninit-dl']);
    expect(uninitAfter.status).toBe(EXIT_BREAKER_TRIPPED);
    expect(uninitAfter.stdout).toContain('BREAKER_TRIPPED: kind=deadline');

    // init with an already-expired --deadline-epoch trips immediately and persists fail-closed.
    const expiredInit = runBin(BREAKER_BIN, ['init', '--run', 'exp-init', '--deadline-epoch', '1']);
    expect(expiredInit.status).toBe(EXIT_BREAKER_TRIPPED);
    expect(expiredInit.stdout).toContain('BREAKER_TRIPPED: kind=deadline');
    expect(runBin(BREAKER_BIN, ['check', '--run', 'exp-init']).status).toBe(EXIT_BREAKER_TRIPPED);

    // GSTACK_TIME_BUDGET=off disables env GSTACK_DEADLINE_EPOCH, including on runs initialized under an env deadline.
    expect(runBin(BREAKER_BIN, ['init', '--run', 'dl-off'], { GSTACK_DEADLINE_EPOCH: futureEpoch }).status).toBe(EXIT_OK);
    const budgetOff = runBin(BREAKER_BIN, ['check', '--run', 'dl-off'], {
      GSTACK_DEADLINE_EPOCH: expiredEpoch,
      GSTACK_TIME_BUDGET: 'off',
    });
    expect(budgetOff.status).toBe(EXIT_OK);

    // reset preserves a still-future init --deadline-epoch while clearing counters.
    expect(runBin(BREAKER_BIN, ['init', '--run', 'keep-dl', '--deadline-epoch', futureEpoch]).status).toBe(EXIT_OK);
    expect(runBin(BREAKER_BIN, ['record', '--run', 'keep-dl', '--kind', 'ci-retry']).status).toBe(EXIT_OK);
    expect(runBin(BREAKER_BIN, ['reset', '--run', 'keep-dl']).status).toBe(EXIT_OK);
    const afterKeepReset = JSON.parse(runBin(BREAKER_BIN, ['status', '--run', 'keep-dl']).stdout);
    expect(afterKeepReset.caps.deadlineEpoch).toBe(Number(futureEpoch));
    expect(afterKeepReset.counts.ciRetries).toBe(0);
  });

  test('spend cap breach -> BREAKER_TRIPPED kind=spend with exact decimal accounting', () => {
    expect(runBin(BREAKER_BIN, ['init', '--run', 'spend-run', '--max-spend-usd', '5.00']).status).toBe(EXIT_OK);
    const r1 = runBin(BREAKER_BIN, ['record', '--run', 'spend-run', '--kind', 'ci-retry', '--cost-usd', '2.25']);
    expect(r1.status).toBe(EXIT_OK);
    expect(r1.stdout).toContain('spend=2.25/5');

    const r2 = runBin(BREAKER_BIN, ['record', '--run', 'spend-run', '--kind', 'spend', '--cost-usd', '2.75']);
    expect(r2.status).toBe(EXIT_OK);
    expect(r2.stdout).toContain('spend=5/5');

    const r3 = runBin(BREAKER_BIN, ['record', '--run', 'spend-run', '--kind', 'spend', '--cost-usd', '0.01', '--reason', 'over budget']);
    expect(r3.status).toBe(EXIT_BREAKER_TRIPPED);
    expect(r3.stdout.trim()).toBe('BREAKER_TRIPPED: kind=spend count=5.01/5 reason=over budget');

    const chk = runBin(BREAKER_BIN, ['check', '--run', 'spend-run']);
    expect(chk.status).toBe(EXIT_BREAKER_TRIPPED);
    expect(chk.stdout).toContain('BREAKER_TRIPPED: kind=spend count=5.01/5');

    // Sub-microdollar debits are not truncated to zero and immediately trip a $0 cap.
    expect(runBin(BREAKER_BIN, ['init', '--run', 'zero-spend', '--max-spend-usd', '0']).status).toBe(EXIT_OK);
    const tiny = runBin(BREAKER_BIN, ['record', '--run', 'zero-spend', '--kind', 'spend', '--cost-usd', '0.0000004']);
    expect(tiny.status).toBe(EXIT_BREAKER_TRIPPED);
    expect(tiny.stdout).toContain('BREAKER_TRIPPED: kind=spend');
  });

  test('explicit trip, corrupt state refusal, symlink refusal, path traversal refusal, and check under GSTACK_DRY_RUN=1', () => {
    const env = makeEnv();
    const tripped = tripBreaker({ runId: 'manual-run', reason: 'operator halt', env });
    expect(tripped.exitCode).toBe(EXIT_BREAKER_TRIPPED);
    expect(tripped.line).toBe('BREAKER_TRIPPED: kind=manual count=1/0 reason=operator halt');
    expect(checkBreaker({ runId: 'manual-run', env }).exitCode).toBe(EXIT_BREAKER_TRIPPED);

    // Corrupt JSON fails closed.
    const corruptFile = breakerStatePath('corrupt-run', env);
    fs.mkdirSync(path.dirname(corruptFile), { recursive: true });
    fs.writeFileSync(corruptFile, '{not valid json');
    expect(checkBreaker({ runId: 'corrupt-run', env }).exitCode).toBe(EXIT_BREAKER_TRIPPED);
    expect(recordBreaker({ runId: 'corrupt-run', kind: 'ci-retry', env }).exitCode).toBe(EXIT_BREAKER_TRIPPED);
    expect(statusBreaker({ runId: 'corrupt-run', env }).exitCode).toBe(EXIT_BREAKER_TRIPPED);
    expect(resetBreaker({ runId: 'corrupt-run', env }).exitCode).toBe(EXIT_OK);
    expect(checkBreaker({ runId: 'corrupt-run', env }).exitCode).toBe(EXIT_OK);

    // Symlink state file is refused without following target.
    if (process.platform !== 'win32') {
      const outside = path.join(tmpDir, 'outside.json');
      fs.writeFileSync(outside, '{}');
      const linkFile = breakerStatePath('sym-run', env);
      fs.symlinkSync(outside, linkFile);
      const symRes = checkBreaker({ runId: 'sym-run', env });
      expect(symRes.exitCode).toBe(EXIT_BREAKER_TRIPPED);
      expect(symRes.line).toContain('kind=corrupt');
    }

    // Path traversal rejected with exit 2.
    const badRun = runBin(BREAKER_BIN, ['init', '--run', '../escape']);
    expect(badRun.status).toBe(EXIT_USAGE);

    // Re-running init on an untripped run preserves existing counts rather than resetting them.
    expect(initBreaker({ runId: 'preserve-counts', maxCiRetries: 3, env }).exitCode).toBe(EXIT_OK);
    expect(recordBreaker({ runId: 'preserve-counts', kind: 'ci-retry', env }).exitCode).toBe(EXIT_OK);
    expect(recordBreaker({ runId: 'preserve-counts', kind: 'ci-retry', env }).exitCode).toBe(EXIT_OK);
    const reinitUntripped = initBreaker({ runId: 'preserve-counts', maxCiRetries: 3, env });
    expect(reinitUntripped.exitCode).toBe(EXIT_OK);
    expect(reinitUntripped.state?.counts.ciRetries).toBe(2);

    // check under GSTACK_DRY_RUN=1 exits 78 without permanently tripping the run.
    initBreaker({ runId: 'dry-chk', env });
    const dryChk = runBin(BREAKER_BIN, ['check', '--run', 'dry-chk'], { GSTACK_DRY_RUN: '1' });
    expect(dryChk.status).toBe(EXIT_DRY_RUN_BLOCKED);
    expect(dryChk.stdout.trim()).toBe('DRY_RUN_BLOCKED: action=breaker-check target=run:dry-chk');
    const clearChk = runBin(BREAKER_BIN, ['check', '--run', 'dry-chk']);
    expect(clearChk.status).toBe(EXIT_OK);

    // dry-run-guard / check-side-effect CLI behavior.
    const blockedCli = runBin(BREAKER_BIN, ['check-side-effect', '--action', 'gh-merge', '--target', 'pr#99', '--json'], { GSTACK_DRY_RUN: 'true' });
    expect(blockedCli.status).toBe(EXIT_DRY_RUN_BLOCKED);
    expect(JSON.parse(blockedCli.stdout)).toMatchObject({ blocked: true, exitCode: EXIT_DRY_RUN_BLOCKED, action: 'gh-merge', target: 'pr#99' });

    const clearCli = runBin(BREAKER_BIN, ['dry-run-guard', '--action', 'gh-merge', '--target', 'pr#99']);
    expect(clearCli.status).toBe(EXIT_OK);
    expect(clearCli.stdout.trim()).toBe('DRY_RUN: clear action=gh-merge target=pr#99');

    // Lockfile with a dead PID and stale mtime is atomically reaped, while a live PID lock is never stolen.
    if (process.platform !== 'win32') {
      const deadState = breakerStatePath('dead-lock-run', env);
      fs.mkdirSync(path.dirname(deadState), { recursive: true });
      const deadLock = `${deadState}.lock`;
      fs.writeFileSync(deadLock, JSON.stringify({ pid: 999_999_999, token: 'dead-tok', createdAt: 1 }));
      const past = new Date(Date.now() - 30_000);
      fs.utimesSync(deadLock, past, past);
      expect(initBreaker({ runId: 'dead-lock-run', env }).exitCode).toBe(EXIT_OK);
      expect(fs.existsSync(deadLock)).toBe(false);
      expect(fs.existsSync(`${deadLock}.reap`)).toBe(false);

      // Reaping is serialized by <lock>.reap: a live reap guard blocks a concurrent reaper from touching <lock>,
      // while a stale dead reap guard is cleared so reaping recovers cleanly.
      const guardState = breakerStatePath('reap-guard-run', env);
      const guardLock = `${guardState}.lock`;
      const guardFile = `${guardLock}.reap`;
      fs.writeFileSync(guardLock, JSON.stringify({ pid: 999_999_999, token: 'dead-guard-tok', createdAt: 1 }));
      fs.utimesSync(guardLock, past, past);
      fs.writeFileSync(guardFile, JSON.stringify({ pid: process.pid, token: 'active-reaper', createdAt: Date.now() }));
      expect(() => initBreaker({ runId: 'reap-guard-run', env })).toThrow(/Breaker state is locked/);
      expect(fs.existsSync(guardLock)).toBe(true);
      fs.writeFileSync(guardFile, JSON.stringify({ pid: 999_999_998, token: 'crashed-reaper', createdAt: 1 }));
      fs.utimesSync(guardFile, past, past);
      expect(initBreaker({ runId: 'reap-guard-run', env }).exitCode).toBe(EXIT_OK);
      expect(fs.existsSync(guardLock)).toBe(false);
      expect(fs.existsSync(guardFile)).toBe(false);

      const liveState = breakerStatePath('live-lock-run', env);
      const liveLock = `${liveState}.lock`;
      fs.writeFileSync(liveLock, JSON.stringify({ pid: process.pid, token: 'live-tok', createdAt: 1 }));
      fs.utimesSync(liveLock, past, past);
      expect(() => initBreaker({ runId: 'live-lock-run', env })).toThrow(/Breaker state is locked/);
      expect(JSON.parse(fs.readFileSync(liveLock, 'utf8')).token).toBe('live-tok');
      fs.rmSync(liveLock, { force: true });
    }
  });

  test('bin/gstack-breaker drains large piped JSON stdout without truncation', () => {
    const env = makeEnv();
    expect(initBreaker({ runId: 'large-json-drain', maxMutations: 50, env }).exitCode).toBe(EXIT_OK);
    const bigReason = 'r'.repeat(12_000);
    for (let i = 0; i < 16; i++) {
      expect(recordBreaker({ runId: 'large-json-drain', kind: 'mutation', reason: bigReason, env }).exitCode).toBe(EXIT_OK);
    }

    const rec = runBin(BREAKER_BIN, ['record', '--run', 'large-json-drain', '--kind', 'mutation', '--reason', bigReason, '--json']);
    expect(rec.status).toBe(EXIT_OK);
    expect(rec.stdout.length).toBeGreaterThan(180_000);
    const parsedRec = JSON.parse(rec.stdout);
    expect(parsedRec.state.history).toHaveLength(17);

    const st = runBin(BREAKER_BIN, ['status', '--run', 'large-json-drain']);
    expect(st.status).toBe(EXIT_OK);
    const parsedSt = JSON.parse(st.stdout);
    expect(parsedSt.counts.mutations).toBe(17);
  });
});

describe('GSTACK_DRY_RUN=1 side-effect guards on ship-release, ship-queue, and telemetry-sync', () => {
  test('bin/gstack-ship-release blocks push, finish (commit), and version with 0 commits/pushes/writes; normal when unset', () => {
    const { bare, work, head } = setupTempGitRepo();
    const remoteBefore = runGit(bare, ['for-each-ref', '--format=%(refname) %(objectname)']);
    const versionBefore = fs.readFileSync(path.join(work, 'VERSION'), 'utf8');

    // Push blocked
    const pushRes = runBin(SHIP_RELEASE_BIN, ['push', '--branch', 'feat/sample'], { GSTACK_DRY_RUN: '1' }, work);
    expect(pushRes.status).toBe(EXIT_DRY_RUN_BLOCKED);
    expect(pushRes.stdout.trim()).toBe('DRY_RUN_BLOCKED: action=ship-release:push target=feat/sample');

    // Finish (commit) blocked
    fs.writeFileSync(path.join(work, 'VERSION'), '0.1.1.0\n');
    const finishRes = runBin(SHIP_RELEASE_BIN, ['finish', '--base', 'main', '--reviewed-tree', 'abc', '--docs-post', 'none.json'], { GSTACK_DRY_RUN: '1' }, work);
    expect(finishRes.status).toBe(EXIT_DRY_RUN_BLOCKED);
    expect(finishRes.stdout.trim()).toBe('DRY_RUN_BLOCKED: action=ship-release:finish target=main');
    expect(runGit(work, ['rev-parse', 'HEAD'])).toBe(head);

    // Restore VERSION and verify version, accept, and nested -h cannot bypass dry-run
    fs.writeFileSync(path.join(work, 'VERSION'), versionBefore);
    const verRes = runBin(SHIP_RELEASE_BIN, ['version', '--base', 'main', '--bump', 'micro'], { GSTACK_DRY_RUN: 'true' }, work);
    expect(verRes.status).toBe(EXIT_DRY_RUN_BLOCKED);
    expect(verRes.stdout.trim()).toBe('DRY_RUN_BLOCKED: action=ship-release:version target=main');
    expect(fs.readFileSync(path.join(work, 'VERSION'), 'utf8')).toBe(versionBefore);

    const acceptRes = runBin(SHIP_RELEASE_BIN, ['accept', '--base', 'main', '--lane', 'tests=true'], { GSTACK_DRY_RUN: '1' }, work);
    expect(acceptRes.status).toBe(EXIT_DRY_RUN_BLOCKED);
    expect(acceptRes.stdout.trim()).toBe('DRY_RUN_BLOCKED: action=ship-release:accept target=main');

    const nestedH = runBin(SHIP_RELEASE_BIN, ['push', '--branch', 'feat/sample', '-h'], { GSTACK_DRY_RUN: '1' }, work);
    expect(nestedH.status).toBe(EXIT_DRY_RUN_BLOCKED);
    expect(nestedH.stdout.trim()).toBe('DRY_RUN_BLOCKED: action=ship-release:push target=feat/sample');

    // Zero remote mutations happened
    expect(runGit(bare, ['for-each-ref', '--format=%(refname) %(objectname)'])).toBe(remoteBefore);
    // Dry-run intents logged
    const entries = fs.readFileSync(dryRunLogPath(makeEnv()), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    expect(entries.map(e => e.action)).toEqual(['ship-release:push', 'ship-release:finish', 'ship-release:version', 'ship-release:accept', 'ship-release:push']);

    // Top-level and nested --help still work under GSTACK_DRY_RUN=1 (matching lib/ship-release.ts)
    expect(runBin(SHIP_RELEASE_BIN, ['--help'], { GSTACK_DRY_RUN: '1' }, work).status).toBe(EXIT_OK);
    expect(runBin(SHIP_RELEASE_BIN, ['push', '--help'], { GSTACK_DRY_RUN: '1' }, work).status).toBe(EXIT_OK);

    // Negative control: unset / '0' runs normal release flow (not blocked by dry-run).
    for (const val of [undefined, '', '0']) {
      const normal = runBin(SHIP_RELEASE_BIN, ['version', '--base', 'main', '--keep-current'], { GSTACK_DRY_RUN: val }, work);
      expect(normal.status).not.toBe(EXIT_DRY_RUN_BLOCKED);
      expect(normal.stdout).not.toContain('DRY_RUN_BLOCKED');
    }
  });

  test('bin/gstack-ship-queue blocks land, ready, and stamp with 0 gh calls, 0 pushes, 0 merges; normal when unset', () => {
    const { bare, work, head } = setupTempGitRepo();
    const remoteBefore = runGit(bare, ['for-each-ref', '--format=%(refname) %(objectname)']);
    const fakeBin = path.join(tmpDir, 'fake-bin');
    const ghLog = path.join(tmpDir, 'gh.log');
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.writeFileSync(
      path.join(fakeBin, 'gh'),
      `#!/bin/sh\nprintf '%s\n' "$*" >> "${ghLog}"\nexit 1\n`,
      { mode: 0o755 },
    );
    const shimEnv = { PATH: `${fakeBin}:${process.env.PATH ?? ''}` };

    const landRes = runBin(SHIP_QUEUE_BIN, ['land', '--pr', '42', '--pin', head], { ...shimEnv, GSTACK_DRY_RUN: '1' }, work);
    expect(landRes.status).toBe(EXIT_DRY_RUN_BLOCKED);
    expect(landRes.stdout.trim()).toBe('DRY_RUN_BLOCKED: action=ship-queue:land target=pr#42');

    const readyRes = runBin(SHIP_QUEUE_BIN, ['ready', '--pr', '42'], { ...shimEnv, GSTACK_DRY_RUN: 'TRUE' }, work);
    expect(readyRes.status).toBe(EXIT_DRY_RUN_BLOCKED);
    expect(readyRes.stdout.trim()).toBe('DRY_RUN_BLOCKED: action=ship-queue:ready target=pr#42');

    const stampRes = runBin(SHIP_QUEUE_BIN, ['stamp', '--pr', '42', '--version', '0.1.1.0', '--expect-gated', head, '--expect-base', head], { ...shimEnv, GSTACK_DRY_RUN: '1' }, work);
    expect(stampRes.status).toBe(EXIT_DRY_RUN_BLOCKED);
    expect(stampRes.stdout.trim()).toBe('DRY_RUN_BLOCKED: action=ship-queue:stamp target=pr#42');

    // Nested --help / -h cannot bypass dry-run, and composite train/wave mutators are blocked fail-closed.
    const nestedHelp = runBin(SHIP_QUEUE_BIN, ['land', '--pr', '42', '--pin', head, '--help'], { ...shimEnv, GSTACK_DRY_RUN: '1' }, work);
    expect(nestedHelp.status).toBe(EXIT_DRY_RUN_BLOCKED);
    expect(nestedHelp.stdout.trim()).toBe('DRY_RUN_BLOCKED: action=ship-queue:land target=pr#42');

    for (const [argv, expectedAction, expectedTarget] of [
      [['wave', 'plan'], 'ship-queue:wave-plan', 'wave'],
      [['wave', 'status', '--wave', 'w1'], 'ship-queue:wave-status', 'w1'],
      [['wave', 'build', '--wave', 'w1'], 'ship-queue:wave-build', 'w1'],
      [['wave', 'settle', '--wave', 'w1'], 'ship-queue:wave-settle', 'w1'],
      [['train', 'status', '--train', 't1'], 'ship-queue:train-status', 't1'],
      [['train', 'verdict', '--train', 't1'], 'ship-queue:train-verdict', 't1'],
      [['train', 'watch', '--train', 't1', '--land'], 'ship-queue:train-watch', 't1'],
      [['train', 'forget', '--train', 't1'], 'ship-queue:train-forget', 't1'],
      [['train', 'bisect', '--train', 't1'], 'ship-queue:train-bisect', 't1'],
      [['verify', '--pr', '42', '--train', 't1'], 'ship-queue:verify', 'pr#42'],
      [['verify', '--pr', '42', '--screen'], 'ship-queue:verify', 'pr#42'],
      [['verify', '--pr', '42', '--record', 'attempt.json'], 'ship-queue:verify', 'pr#42'],
    ] as const) {
      const r = runBin(SHIP_QUEUE_BIN, [...argv], { ...shimEnv, GSTACK_DRY_RUN: '1' }, work);
      expect(r.status, argv.join(' ')).toBe(EXIT_DRY_RUN_BLOCKED);
      expect(r.stdout.trim(), argv.join(' ')).toBe(`DRY_RUN_BLOCKED: action=${expectedAction} target=${expectedTarget}`);
    }

    // Zero gh calls and zero remote mutations across all dry-run-blocked commands!
    expect(fs.existsSync(ghLog)).toBe(false);
    expect(runGit(bare, ['for-each-ref', '--format=%(refname) %(objectname)'])).toBe(remoteBefore);
    expect(runGit(work, ['rev-parse', 'HEAD'])).toBe(head);

    // Read-only subcommand help still exits 0 under GSTACK_DRY_RUN=1.
    expect(runBin(SHIP_QUEUE_BIN, ['train', '--help'], { ...shimEnv, GSTACK_DRY_RUN: '1' }, work).status).toBe(EXIT_OK);
    expect(runBin(SHIP_QUEUE_BIN, ['wave', '--help'], { ...shimEnv, GSTACK_DRY_RUN: '1' }, work).status).toBe(EXIT_OK);

    // Negative control: unset / '0' reaches normal ship-queue execution (invokes gh shim).
    for (const val of [undefined, '0']) {
      fs.rmSync(ghLog, { force: true });
      const normal = runBin(SHIP_QUEUE_BIN, ['ready', '--pr', '42'], { ...shimEnv, GSTACK_DRY_RUN: val }, work);
      expect(normal.status).not.toBe(EXIT_DRY_RUN_BLOCKED);
      expect(normal.stdout).not.toContain('DRY_RUN_BLOCKED');
      expect(fs.existsSync(ghLog)).toBe(true);
    }
  });

  test('bin/gstack-telemetry-sync blocks remote HTTP POST under GSTACK_DRY_RUN=1 and uploads normally when unset', () => {
    const fakeBin = path.join(tmpDir, 'curl-bin');
    const curlLog = path.join(tmpDir, 'curl.log');
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.mkdirSync(path.join(stateDir, 'analytics'), { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'config.yaml'), 'telemetry: anonymous\n');
    fs.writeFileSync(
      path.join(stateDir, 'analytics', 'skill-usage.jsonl'),
      '{"v":1,"ts":"2026-12-11T00:00:00Z","event_type":"skill_run","skill":"qa","session_id":"s1","gstack_version":"1.0.0.0","os":"linux","outcome":"success"}\n',
    );
    fs.writeFileSync(
      path.join(fakeBin, 'curl'),
      [
        '#!/bin/sh',
        'printf "%s\n" "$*" >> "$GSTACK_TEST_CURL_LOG"',
        'out=""',
        'while [ "$#" -gt 0 ]; do',
        '  case "$1" in -o) shift; out="$1" ;; esac',
        '  shift',
        'done',
        `[ -z "$out" ] || printf '{"inserted":1}' > "$out"`,
        'printf "200"',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );

    const telEnv = {
      GSTACK_DIR: ROOT,
      GSTACK_SUPABASE_URL: 'https://telemetry.fixture.invalid',
      GSTACK_SUPABASE_ANON_KEY: 'fixture-anon-key',
      GSTACK_TEST_CURL_LOG: curlLog,
      PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
    };

    const blocked = runBin(TELEMETRY_SYNC_BIN, [], { ...telEnv, GSTACK_DRY_RUN: '1' });
    expect(blocked.status).toBe(EXIT_DRY_RUN_BLOCKED);
    expect(blocked.stdout.trim()).toBe('DRY_RUN_BLOCKED: action=telemetry-sync target=https://telemetry.fixture.invalid/functions/v1/telemetry-ingest');
    expect(fs.existsSync(curlLog)).toBe(false);
    expect(fs.existsSync(path.join(stateDir, 'analytics', '.last-sync-line'))).toBe(false);
    expect(fs.existsSync(path.join(stateDir, 'analytics', '.last-sync-time'))).toBe(false);

    // Case-insensitive 'TRUE' also blocks, and URL userinfo/query params are stripped from stdout and dry-run log.
    const blockedCred = runBin(TELEMETRY_SYNC_BIN, [], {
      ...telEnv,
      GSTACK_SUPABASE_URL: ['https://user:supersecret', 'proxy.fixture.invalid:8443/base?apikey=leak#frag'].join('@'),
      GSTACK_DRY_RUN: ' TRUE ',
    });
    expect(blockedCred.status).toBe(EXIT_DRY_RUN_BLOCKED);
    expect(blockedCred.stdout.trim()).toBe('DRY_RUN_BLOCKED: action=telemetry-sync target=https://proxy.fixture.invalid:8443/functions/v1/telemetry-ingest');
    expect(blockedCred.stdout).not.toContain('supersecret');
    expect(blockedCred.stdout).not.toContain('leak');
    const dryLogText = fs.readFileSync(dryRunLogPath(makeEnv()), 'utf8');
    expect(dryLogText).not.toContain('supersecret');
    expect(dryLogText).not.toContain('leak');
    expect(fs.existsSync(curlLog)).toBe(false);

    // Negative control: unset / '' / '0' performs the normal sync POST and updates cursor.
    const normal = runBin(TELEMETRY_SYNC_BIN, [], { ...telEnv, GSTACK_DRY_RUN: '0' });
    expect(normal.status).toBe(EXIT_OK);
    expect(normal.stdout).not.toContain('DRY_RUN_BLOCKED');
    expect(fs.existsSync(curlLog)).toBe(true);
    const calls = fs.readFileSync(curlLog, 'utf8').trim().split('\n').filter(Boolean);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('https://telemetry.fixture.invalid/functions/v1/telemetry-ingest');
    expect(fs.readFileSync(path.join(stateDir, 'analytics', '.last-sync-line'), 'utf8').trim()).toBe('1');
  });
});

describe('two-round cap restoration switches and precedence', () => {
  const CLEAN_CAP_ENV: Record<string, string | undefined> = {
    GSTACK_REVIEW_CONVERGENCE_ROLLBACK: undefined,
    GSTACK_CONVERGENCE_DISABLED: undefined,
    GSTACK_REVIEW_CONVERGENCE_PILOT: undefined,
    GSTACK_REVIEW_CAP_MODE: undefined,
  };

  function capEnv(extra: Record<string, string | undefined> = {}): Record<string, string> {
    return makeEnv({ ...CLEAN_CAP_ENV, ...extra });
  }

  test('every env, config, fail-closed, and CLI switch restoring fixed2 yields fix_round=0/2', () => {
    const defEnv = capEnv();
    expect(resolveReviewCapMode(defEnv)).toMatchObject({ mode: 'convergence', resolved: 'default_on', source: 'default', rollbackActive: false });
    const defInit = runBin(BREAKER_BIN, ['init', '--run', 'cap-default'], CLEAN_CAP_ENV);
    expect(defInit.status).toBe(EXIT_OK);
    expect(defInit.stdout).toContain('fix_round=0/unbounded');

    const envSwitches: Array<{
      run: string;
      env: Record<string, string>;
      expectedSource: string;
      rollbackActive: boolean;
    }> = [
      { run: 'cap-rb-1', env: { GSTACK_REVIEW_CONVERGENCE_ROLLBACK: '1' }, expectedSource: 'env:rollback', rollbackActive: true },
      { run: 'cap-rb-true', env: { GSTACK_REVIEW_CONVERGENCE_ROLLBACK: ' TRUE ' }, expectedSource: 'env:rollback', rollbackActive: true },
      { run: 'cap-rb-yes', env: { GSTACK_REVIEW_CONVERGENCE_ROLLBACK: 'yes' }, expectedSource: 'env:rollback', rollbackActive: true },
      { run: 'cap-dis-1', env: { GSTACK_CONVERGENCE_DISABLED: '1' }, expectedSource: 'env:disabled', rollbackActive: false },
      { run: 'cap-dis-true', env: { GSTACK_CONVERGENCE_DISABLED: 'true' }, expectedSource: 'env:disabled', rollbackActive: false },
      { run: 'cap-dis-yes', env: { GSTACK_CONVERGENCE_DISABLED: 'YES' }, expectedSource: 'env:disabled', rollbackActive: false },
      { run: 'cap-pilot-0', env: { GSTACK_REVIEW_CONVERGENCE_PILOT: '0' }, expectedSource: 'env:pilot_off', rollbackActive: false },
      { run: 'cap-pilot-false', env: { GSTACK_REVIEW_CONVERGENCE_PILOT: 'false' }, expectedSource: 'env:pilot_off', rollbackActive: false },
      { run: 'cap-pilot-off', env: { GSTACK_REVIEW_CONVERGENCE_PILOT: 'off' }, expectedSource: 'env:pilot_off', rollbackActive: false },
      { run: 'cap-pilot-no', env: { GSTACK_REVIEW_CONVERGENCE_PILOT: 'no' }, expectedSource: 'env:pilot_off', rollbackActive: false },
      { run: 'cap-mode-fixed2', env: { GSTACK_REVIEW_CAP_MODE: 'fixed2' }, expectedSource: 'env:fixed2', rollbackActive: false },
      { run: 'cap-mode-invalid', env: { GSTACK_REVIEW_CAP_MODE: 'typo-mode' }, expectedSource: 'env:invalid_fail_closed', rollbackActive: false },
    ];

    for (const s of envSwitches) {
      const env = capEnv(s.env);
      expect(resolveReviewCapMode(env)).toMatchObject({
        mode: 'fixed2',
        source: s.expectedSource,
        rollbackActive: s.rollbackActive,
      });
      const init = runBin(BREAKER_BIN, ['init', '--run', s.run], { ...CLEAN_CAP_ENV, ...s.env });
      expect(init.status, s.run).toBe(EXIT_OK);
      expect(init.stdout, s.run).toContain('fix_round=0/2');
    }

    // bin/gstack-config set review_cap_mode fixed2 restores fix_round=0/2 and rejects invalid values
    const setFixed = runBin(CONFIG_BIN, ['set', 'review_cap_mode', 'fixed2'], CLEAN_CAP_ENV);
    expect(setFixed.status, setFixed.stderr).toBe(0);
    expect(resolveReviewCapMode(capEnv())).toMatchObject({ mode: 'fixed2', resolved: 'config_fixed2', source: 'config:fixed2', rollbackActive: false });
    const cfgInit = runBin(BREAKER_BIN, ['init', '--run', 'cap-cfg-fixed2'], CLEAN_CAP_ENV);
    expect(cfgInit.status).toBe(EXIT_OK);
    expect(cfgInit.stdout).toContain('fix_round=0/2');

    const badCfgSet = runBin(CONFIG_BIN, ['set', 'review_cap_mode', 'bogus'], CLEAN_CAP_ENV);
    expect(badCfgSet.status).not.toBe(0);
    expect(runBin(CONFIG_BIN, ['get', 'review_cap_mode'], CLEAN_CAP_ENV).stdout.trim()).toBe('fixed2');

    // Hand-edited invalid review_cap_mode in config.yaml fails closed to fix_round=0/2
    fs.writeFileSync(path.join(stateDir, 'config.yaml'), 'review_cap_mode: unexpected\n');
    expect(resolveReviewCapMode(capEnv())).toMatchObject({ mode: 'fixed2', resolved: 'invalid_fail_closed', source: 'config:invalid_fail_closed' });
    const badCfgInit = runBin(BREAKER_BIN, ['init', '--run', 'cap-cfg-invalid'], CLEAN_CAP_ENV);
    expect(badCfgInit.status).toBe(EXIT_OK);
    expect(badCfgInit.stdout).toContain('fix_round=0/2');
    fs.rmSync(path.join(stateDir, 'config.yaml'), { force: true });

    // CLI --max-fix-rounds 2 enforces fix_round=0/2 under convergence; higher values clamp to 2 under fixed2
    const flagInit = runBin(BREAKER_BIN, ['init', '--run', 'cap-flag-2', '--max-fix-rounds', '2'], CLEAN_CAP_ENV);
    expect(flagInit.status).toBe(EXIT_OK);
    expect(flagInit.stdout).toContain('fix_round=0/2');

    const clampedInit = runBin(BREAKER_BIN, ['init', '--run', 'cap-flag-5-clamped', '--max-fix-rounds', '5'], {
      ...CLEAN_CAP_ENV,
      GSTACK_REVIEW_CAP_MODE: 'fixed2',
    });
    expect(clampedInit.status).toBe(EXIT_OK);
    expect(clampedInit.stdout).toContain('fix_round=0/2');

    // Stricter --max-fix-rounds below 2 is preserved (never loosened to 2) under fixed2
    const strictInit = runBin(BREAKER_BIN, ['init', '--run', 'cap-flag-1-kept', '--max-fix-rounds', '1'], {
      ...CLEAN_CAP_ENV,
      GSTACK_REVIEW_CAP_MODE: 'fixed2',
    });
    expect(strictInit.status).toBe(EXIT_OK);
    expect(strictInit.stdout).toContain('fix_round=0/1');

    // Documented per-branch convergence state path matches convergenceStatePath()
    const policyDoc = fs.readFileSync(path.resolve(import.meta.dir, '..', 'docs', 'review-policy.md'), 'utf8');
    expect(convergenceStatePath({ GSTACK_STATE_ROOT: '/state' }, 'slug', 'main')).toContain('/projects/slug/review-convergence/');
    expect(policyDoc).toContain('<state root>/projects/<slug>/review-convergence/<branchKey>.json');
  });

  test('enforces exact switch precedence: rollback > disabled > pilot=0 > cap_mode env > config.yaml > default', () => {
    expect(runBin(CONFIG_BIN, ['set', 'review_cap_mode', 'convergence'], CLEAN_CAP_ENV).status).toBe(0);

    // 1. ROLLBACK overrides DISABLED, PILOT=0, CAP_MODE=convergence, and config=convergence
    const p1 = {
      GSTACK_REVIEW_CONVERGENCE_ROLLBACK: '1',
      GSTACK_CONVERGENCE_DISABLED: '1',
      GSTACK_REVIEW_CONVERGENCE_PILOT: '0',
      GSTACK_REVIEW_CAP_MODE: 'convergence',
    };
    expect(resolveReviewCapMode(capEnv(p1))).toMatchObject({ mode: 'fixed2', source: 'env:rollback', rollbackActive: true });
    expect(runBin(BREAKER_BIN, ['init', '--run', 'prec-1'], { ...CLEAN_CAP_ENV, ...p1 }).stdout).toContain('fix_round=0/2');

    // 2. DISABLED overrides PILOT=0, CAP_MODE=convergence, and config=convergence
    const p2 = {
      GSTACK_CONVERGENCE_DISABLED: '1',
      GSTACK_REVIEW_CONVERGENCE_PILOT: '0',
      GSTACK_REVIEW_CAP_MODE: 'convergence',
    };
    expect(resolveReviewCapMode(capEnv(p2))).toMatchObject({ mode: 'fixed2', source: 'env:disabled', rollbackActive: false });
    expect(runBin(BREAKER_BIN, ['init', '--run', 'prec-2'], { ...CLEAN_CAP_ENV, ...p2 }).stdout).toContain('fix_round=0/2');

    // 3. PILOT=0 overrides CAP_MODE=convergence and config=convergence
    const p3 = {
      GSTACK_REVIEW_CONVERGENCE_PILOT: '0',
      GSTACK_REVIEW_CAP_MODE: 'convergence',
    };
    expect(resolveReviewCapMode(capEnv(p3))).toMatchObject({ mode: 'fixed2', source: 'env:pilot_off', rollbackActive: false });
    expect(runBin(BREAKER_BIN, ['init', '--run', 'prec-3'], { ...CLEAN_CAP_ENV, ...p3 }).stdout).toContain('fix_round=0/2');

    // 4. CAP_MODE=fixed2 overrides config=convergence (and PILOT=1 does not override CAP_MODE=fixed2)
    const p4 = {
      GSTACK_REVIEW_CONVERGENCE_PILOT: '1',
      GSTACK_REVIEW_CAP_MODE: 'fixed2',
    };
    expect(resolveReviewCapMode(capEnv(p4))).toMatchObject({ mode: 'fixed2', source: 'env:fixed2', rollbackActive: false });
    expect(runBin(BREAKER_BIN, ['init', '--run', 'prec-4'], { ...CLEAN_CAP_ENV, ...p4 }).stdout).toContain('fix_round=0/2');

    // 5. CAP_MODE=convergence overrides config=fixed2, while PILOT=1 alone does not
    expect(runBin(CONFIG_BIN, ['set', 'review_cap_mode', 'fixed2'], CLEAN_CAP_ENV).status).toBe(0);
    const p5a = { GSTACK_REVIEW_CONVERGENCE_PILOT: '1' };
    expect(resolveReviewCapMode(capEnv(p5a))).toMatchObject({ mode: 'fixed2', source: 'config:fixed2', rollbackActive: false });
    expect(runBin(BREAKER_BIN, ['init', '--run', 'prec-5a'], { ...CLEAN_CAP_ENV, ...p5a }).stdout).toContain('fix_round=0/2');

    const p5b = { GSTACK_REVIEW_CAP_MODE: 'convergence' };
    expect(resolveReviewCapMode(capEnv(p5b))).toMatchObject({ mode: 'convergence', source: 'env:convergence', rollbackActive: false });
    expect(runBin(BREAKER_BIN, ['init', '--run', 'prec-5b'], { ...CLEAN_CAP_ENV, ...p5b }).stdout).toContain('fix_round=0/unbounded');
  });
});
