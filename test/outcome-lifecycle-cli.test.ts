/**
 * CLI end-to-end tests for gstack-approvals outcome, gstack-review-plan / dispatch cap-reset refusal,
 * and gstack-ship-receipt stop/write fail-closed preservation (POSIX shebangs; skip on win32).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { readBranchRoundSummary, recordBranchStop } from '../lib/branch-review-rounds';
import { changeRunRecord, readRunRecord } from '../lib/ship-run-record';
import { spawnSync } from '../lib/spawn-sync';

const ROOT = path.resolve(import.meta.dir, '..');
const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function mkCliFixture(branch = 'feat/cli-relay-v1') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-outcome-cli-'));
  dirs.push(root);
  const repo = path.join(root, 'repo');
  const state = path.join(root, 'state');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(state, { recursive: true });
  const env = {
    ...process.env,
    GSTACK_STATE_ROOT: state,
    GSTACK_APPROVALS_MIRROR: '0',
    GSTACK_PROJECT_SLUG: 'cli-demo',
    GIT_AUTHOR_NAME: 'Test Dev',
    GIT_AUTHOR_EMAIL: 'dev@example.com',
    GIT_COMMITTER_NAME: 'Test Dev',
    GIT_COMMITTER_EMAIL: 'dev@example.com',
  };
  const git = (...args: string[]) => {
    const r = spawnSync('git', args, { cwd: repo, env, encoding: 'utf8', timeout: 15_000 });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
    return (r.stdout ?? '').trim();
  };
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'src.ts'), 'export const x = 0;\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  git('checkout', '-q', '-b', branch);
  const commit = (file: string, content: string, msg: string) => {
    fs.writeFileSync(path.join(repo, file), content);
    git('add', file);
    git('commit', '-q', '-m', msg);
    return git('rev-parse', 'HEAD');
  };
  const runBin = (bin: string, args: string[]) =>
    spawnSync('bun', [...bunIsolationArgs(), path.join(ROOT, 'bin', bin), ...args], { cwd: repo, env, encoding: 'utf8', timeout: 30_000 });
  return { root, repo, state, env, git, commit, runBin };
}

const FUTURE_CP = new Date(Date.now() + 3 * 86_400_000).toISOString();

describe.skipIf(process.platform === 'win32')('gstack-approvals outcome & dispatch CLI end-to-end', () => {
  test('full CLI lifecycle: record -> show -> fresh-PR cap-reset refused by gstack-review-plan -> distinct Path B allowed -> Path C close', () => {
    const fx = mkCliFixture('feat/cli-relay-v1');
    const h1 = fx.commit('src.ts', 'export function run() { return "attempt-1"; }\n', 'attempt 1');
    const t1 = fx.git('rev-parse', 'HEAD^{tree}');
    expect(recordBranchStop(fx.repo, fx.env, {
      run: 'cli-run-1',
      head: h1,
      tree: t1,
      passes: 2,
      unresolvedBlockers: ['src.ts:1:race-condition'],
      reason: 'PR_ROUND_CAP',
    }).ok).toBe(true);

    // 1. Record implementation_rejected via CLI
    const rec = fx.runBin('gstack-approvals', [
      'outcome', 'record',
      '--parent', 'OUTCOME-CLI-1',
      '--status', 'implementation_rejected',
      '--path', 'path_b_reproducer_retry',
      '--owner', 'Engineering Lead',
      '--checkpoint', FUTURE_CP,
      '--evidence', `${h1}:test/race-repro.test.ts`,
      '--mechanism', 'shared-mutex-v1',
      '--base', 'main',
    ]);
    expect(rec.status).toBe(0);
    expect(rec.stdout).toContain('OUTCOME_RECORDED:');
    expect(rec.stdout).toContain('parent_state=open');

    // 2. Show prints current open outcome
    const show = fx.runBin('gstack-approvals', ['outcome', 'show', '--parent', 'OUTCOME-CLI-1']);
    expect(show.status).toBe(0);
    expect(show.stdout).toContain('OUTCOME: parent=OUTCOME-CLI-1 parent_state=open status=implementation_rejected');

    // 3. Rebased fresh PR with identical patch is refused by BOTH check-retry AND gstack-review-plan (even with --parent omitted!)
    fx.git('checkout', '-q', 'main');
    fx.commit('notes.txt', 'main moved\n', 'chore: move main');
    fx.git('checkout', '-q', '-b', 'feat/cli-relay-rebased');
    fx.commit('src.ts', 'export function run() { return "attempt-1"; }\n', 'attempt 1 rebased');

    const badRetry = fx.runBin('gstack-approvals', [
      'outcome', 'check-retry',
      '--parent', 'OUTCOME-CLI-1',
      '--mechanism', 'channel-queue-v2',
      '--reproducer', 'test/race-repro.test.ts',
      '--base', 'main',
    ]);
    expect(badRetry.status).toBe(3);
    expect(badRetry.stderr).toContain('OUTCOME_CAP_RESET_REFUSED');

    const planReset = fx.runBin('gstack-review-plan', ['--base', 'main', '--json']);
    expect(planReset.status).toBe(0);
    const parsedPlan = JSON.parse(planReset.stdout);
    expect(parsedPlan.next.step).toBe('stop');
    expect(parsedPlan.branch_round_cap?.blocked).toBe(true);
    expect(String(parsedPlan.branch_round_cap?.reason)).toContain('OUTCOME_CAP_RESET_REFUSED');

    // gstack-review-dispatch pass refuses the rebased cap-reset branch with exit 3
    const dispReset = fx.runBin('gstack-review-dispatch', [
      'pass', '--out', path.join(fx.root, 'disp-reset'), '--pass', 'p1', '--base', 'main', '--', '--pass', '0', '--last', 'none',
    ]);
    expect(dispReset.status).toBe(3);
    expect(dispReset.stdout + dispReset.stderr).toContain('OUTCOME_CAP_RESET_REFUSED');

    // 4. Genuine Path B branch with distinct code passes check-retry and gstack-review-plan
    fx.git('checkout', '-q', 'main');
    fx.git('checkout', '-q', '-b', 'feat/cli-relay-v2');
    const h2 = fx.commit('src.ts', 'export function run(q: string[]) { return q.shift() ?? "empty"; }\n', 'attempt 2 distinct');
    const okRetry = fx.runBin('gstack-approvals', [
      'outcome', 'check-retry',
      '--parent', 'OUTCOME-CLI-1',
      '--mechanism', 'channel-queue-v2',
      '--reproducer', 'test/race-repro.test.ts',
      '--base', 'main',
    ]);
    expect(okRetry.status).toBe(0);
    expect(okRetry.stdout).toContain('OUTCOME_RETRY_ALLOWED: parent=OUTCOME-CLI-1 attempt=2 prior_rejected=1');

    // Record 2nd failure then close cleanly with two_failed_mechanisms
    expect(fx.runBin('gstack-approvals', [
      'outcome', 'record',
      '--parent', 'OUTCOME-CLI-1',
      '--status', 'implementation_rejected',
      '--path', 'path_b_reproducer_retry',
      '--owner', 'Engineering Lead',
      '--checkpoint', FUTURE_CP,
      '--evidence', `${h2}:test/queue-limit-repro.test.ts`,
      '--mechanism', 'channel-queue-v2',
      '--base', 'main',
    ]).status).toBe(0);

    // Unapproved close without rationale/words fails with exit 3
    const badClose = fx.runBin('gstack-approvals', [
      'outcome', 'close',
      '--parent', 'OUTCOME-CLI-1',
      '--owner', 'Engineering Lead',
      '--evidence', `${h2}:test/queue-limit-repro.test.ts`,
      '--dead-end', 'two_failed_mechanisms',
    ]);
    expect(badClose.status).toBe(3);
    expect(badClose.stderr).toContain('OUTCOME_ABANDON_UNAPPROVED');

    // Approved Path C close succeeds
    const okClose = fx.runBin('gstack-approvals', [
      'outcome', 'close',
      '--parent', 'OUTCOME-CLI-1',
      '--owner', 'Engineering Lead',
      '--evidence', `${h2}:test/queue-limit-repro.test.ts`,
      '--rationale', 'Both mutex and queue designs failed under hard latency floor',
      '--authority', 'Project Owner',
      '--words', 'Close OUTCOME-CLI-1 after both mechanisms failed',
      '--dead-end', 'two_failed_mechanisms',
      '--writeup', 'docs/shelved/cli-1.md',
    ]);
    expect(okClose.status).toBe(0);
    expect(okClose.stdout).toContain('parent_state=closed');
  }, 30_000);

  test('gstack-review-plan emits OUTCOME_NEXT cue on cap stop and blocks >1 Path A finish', () => {
    const fx = mkCliFixture('feat/cli-path-a');
    const h1 = fx.commit('src.ts', 'export const a = 1;\n', 'v1');
    const t1 = fx.git('rev-parse', 'HEAD^{tree}');
    expect(recordBranchStop(fx.repo, fx.env, {
      run: 'cli-run-pa',
      head: h1,
      tree: t1,
      passes: 2,
      unresolvedBlockers: ['src.ts:1:null-check'],
      reason: 'PR_ROUND_CAP',
    }).ok).toBe(true);

    const cappedPlan = fx.runBin('gstack-review-plan', ['--base', 'main']);
    expect(cappedPlan.status).toBe(0);
    expect(cappedPlan.stdout).toContain('STOP_RECORD:');
    expect(cappedPlan.stdout).toContain('OUTCOME_NEXT:');

    // Record 1st Path A finish on h1
    expect(fx.runBin('gstack-approvals', [
      'outcome', 'record',
      '--parent', 'OUTCOME-PA-1',
      '--status', 'implementation_rejected',
      '--path', 'path_a_ruled_finish',
      '--owner', 'Release Lead',
      '--checkpoint', FUTURE_CP,
      '--evidence', `${h1}:test/null.test.ts`,
      '--target-head', h1,
      '--base', 'main',
    ]).status).toBe(0);

    // Push 2nd edit h2 -> CLI refuses 2nd Path A record with exit 3 OUTCOME_PATH_A_EXHAUSTED
    const h2 = fx.commit('src.ts', 'export const a = 2;\n', 'v2');
    const secondA = fx.runBin('gstack-approvals', [
      'outcome', 'record',
      '--parent', 'OUTCOME-PA-1',
      '--status', 'implementation_rejected',
      '--path', 'path_a_ruled_finish',
      '--owner', 'Release Lead',
      '--checkpoint', FUTURE_CP,
      '--evidence', `${h2}:test/null.test.ts`,
      '--target-head', h2,
      '--base', 'main',
    ]);
    expect(secondA.status).toBe(3);
    expect(secondA.stderr).toContain('OUTCOME_PATH_A_EXHAUSTED');

    // Seed a real bound ship review row + open run record so gstack-ship-receipt stop exercises --parent-outcome end-to-end
    const fxStop = mkCliFixture('feat/cli-stop-parent');
    const sh = fxStop.commit('s.ts', 'export const s = 1;\n', 's1');
    const st = fxStop.git('rev-parse', 'HEAD^{tree}');
    const slug = 'cli-demo';
    const projDir = path.join(fxStop.state, 'projects', slug);
    fs.mkdirSync(projDir, { recursive: true });
    const startRec = fxStop.runBin('gstack-ship-receipt', ['stop', '--run', 'stop-run-1', '--since', '2026-01-01T00:00:00Z', '--parent-outcome', 'bad outcome with spaces']);
    expect(startRec.status).toBe(2);
    expect(startRec.stderr).toContain('--parent-outcome');
    // Also verify missing operand on --parent-outcome exits 2 before mutation
    const missingValStop = fxStop.runBin('gstack-ship-receipt', ['stop', '--run', 'stop-run-1', '--since', '2026-01-01T00:00:00Z', '--parent-outcome']);
    expect(missingValStop.status).toBe(2);
    expect(missingValStop.stderr).toContain('--parent-outcome');
    // Seed a valid bound review row + open checkout run record, then confirm invalid --parent-outcome exits 2 WITHOUT mutating run record or branch ledger, and valid exits 0 printing parent_outcome=OUTCOME-STOP-1
    expect(changeRunRecord(fxStop.repo, 'preflight', 'stop-run-1').ok).toBe(true);
    const sinceIso = new Date(Date.now() - 60_000).toISOString();
    const runShellBin = (name: string, args: string[]) => spawnSync(path.resolve(import.meta.dir, '..', 'bin', name), args, { cwd: fxStop.repo, encoding: 'utf8', timeout: 30_000, env: fxStop.env });
    const startTok = runShellBin('gstack-review-log', ['--start', 'review']);
    expect(startTok.status, startTok.stderr).toBe(0);
    const finRow = runShellBin('gstack-review-log', [
      '--finish', startTok.stdout.trim(),
      JSON.stringify({
        skill: 'review', via: 'ship', timestamp: new Date().toISOString(), status: 'issues_found', completed: true, converged: false,
        commit: sh.slice(0, 7), pass: 2, review_scope: 'frozen', issues_found: 1, critical: 1, informational: 0,
        findings: [{ fingerprint: 's.ts:1:bug', severity: 'CRITICAL', blocking: true, action: 'open' }],
      }),
    ]);
    expect(finRow.status, finRow.stderr).toBe(0);
    const badBoundStop = fxStop.runBin('gstack-ship-receipt', ['stop', '--run', 'stop-run-1', '--since', sinceIso, '--parent-outcome', 'bad space']);
    expect(badBoundStop.status).toBe(2);
    expect(badBoundStop.stderr).toContain('--parent-outcome');
    const runBefore = readRunRecord(fxStop.repo);
    expect(runBefore.kind === 'record' ? runBefore.record.state : runBefore.kind).toBe('open');
    expect(readBranchRoundSummary(fxStop.repo, fxStop.env)?.stops ?? []).toHaveLength(0);
    const okBoundStop = fxStop.runBin('gstack-ship-receipt', ['stop', '--run', 'stop-run-1', '--since', sinceIso, '--parent-outcome', 'OUTCOME-STOP-1']);
    expect(okBoundStop.status, okBoundStop.stderr).toBe(0);
    expect(okBoundStop.stdout).toContain('parent_outcome=OUTCOME-STOP-1');
    expect(okBoundStop.stdout).toContain('OUTCOME_NEXT:');
    const runAfter = readRunRecord(fxStop.repo);
    expect(runAfter.kind === 'record' ? runAfter.record.state : runAfter.kind).toBe('stopped');

    // Negative CLI flags: empty --pr, invalid --stop-kind, unknown subcommand, show none --json, invalid --parent
    expect(fx.runBin('gstack-approvals', ['outcome', 'record', '--parent', 'P-1', '--status', 'temporarily_blocked', '--path', 'path_b_reproducer_retry', '--owner', 'Lead', '--checkpoint', FUTURE_CP, '--evidence', 'x', '--pr', '']).status).toBe(2);
    expect(fx.runBin('gstack-approvals', ['outcome', 'record', '--parent', 'P-1', '--status', 'temporarily_blocked', '--path', 'path_b_reproducer_retry', '--owner', 'Lead', '--checkpoint', FUTURE_CP, '--evidence', 'x', '--stop-kind', 'bogus']).status).toBe(2);
    expect(fx.runBin('gstack-approvals', ['outcome', 'bogus']).status).toBe(2);
    const missingShow = fx.runBin('gstack-approvals', ['outcome', 'show', '--parent', 'MISSING-999', '--json']);
    expect(missingShow.status).toBe(0);
    expect(JSON.parse(missingShow.stdout).parent_state).toBe('none');
    const badShow = fx.runBin('gstack-approvals', ['outcome', 'show', '--parent', '../escape']);
    expect(badShow.status).toBe(2);
    expect(badShow.stderr).toContain('OUTCOME_RECORD_INVALID');
  }, 30_000);
});
