/**
 * Persisted PR write/stop round-history separation regressions:
 * - Separate run-local charged executions from already-included PR priors (no double-counting).
 * - Preserve genuine run-local outside-only (voices_only) rounds without erasing or double-counting them.
 * - Preserve known unreceipted prior executions (explicit --prior-rounds/--prior-full or pre-PR local rounds)
 *   across final receipt writes and subsequent head changes, while never inventing counts on missing history.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ALL_HOST_CONFIGS } from '../hosts';
import { branchRoundsPath, readBranchRoundSummary, recordExternalPrHistory, unresolvedCapStopAt } from '../lib/branch-review-rounds';
import { prReviewHistory } from '../lib/pr-review-history';
import { receiptRuns } from '../lib/ship-receipt';
import { generateAdversarialStep } from '../scripts/resolvers/outside-voice-steps';
import { HOST_PATHS } from '../scripts/resolvers/types';
import { withRecordedReview } from './helpers/recorded-review-fixture';
import { answeredByReviewer } from './helpers/reviewer-answer';

const REPO = path.resolve(import.meta.dir, '..');
const BIN = (name: string) => path.join(REPO, 'bin', name);

const cleanupDirs: string[] = [];
afterEach(() => {
  while (cleanupDirs.length) {
    try { fs.rmSync(cleanupDirs.pop()!, { recursive: true, force: true }); } catch {}
  }
});

function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

/** Records scope drift on the newest /ship review row: a stop that holds at any round count. */
function markScopeDrift(r: { dir: string; env: NodeJS.ProcessEnv }): void {
  const log = readBranchRoundSummary(r.dir, r.env)!.review_log;
  const rows = fs.readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>);
  rows.findLast(row => row.skill === 'review' && row.via === 'ship')!.scope_drift_detected = true;
  fs.writeFileSync(log, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
}

function makeRepo(name: string) {
  const bare = mkTmp(`${name}-bare-`);
  const dir = mkTmp(`${name}-dir-`);
  const state = mkTmp(`${name}-state-`);
  const ext = mkTmp(`${name}-ext-`);
  const git = (cwd: string, ...args: string[]) => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 15_000 });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
    return (r.stdout ?? '').trim();
  };
  git(bare, 'init', '-q', '--bare', '-b', 'main');
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test Author');
  git(dir, 'config', 'commit.gpgsign', 'false');
  git(dir, 'remote', 'add', 'origin', bare);
  fs.writeFileSync(path.join(dir, 'README.md'), '# Repo\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'base');
  git(dir, 'push', '-q', '-u', 'origin', 'main');
  git(dir, 'checkout', '-qb', 'feat');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'a.ts'), 'export const a = 1;\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'feat: initial');

  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    GSTACK_STATE_ROOT: state,
    GSTACK_APPROVALS_MIRROR: '0',
    GSTACK_CAPY: '',
  };
  const fixture = { root: state, env, reviewed: true };
  const run = (bin: string, args: string[], extraEnv: Record<string, string> = {}) => {
    return withRecordedReview(fixture, bin, args, extraEnv, dir, () => spawnSync(BIN(bin), args, { cwd: dir, encoding: 'utf8', timeout: 60_000, env: { ...env, ...extraEnv } }));
  };
  const commitFile = (rel: string, content: string, msg: string) => {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', msg);
    return { head: git(dir, 'rev-parse', 'HEAD'), tree: git(dir, 'rev-parse', 'HEAD^{tree}') };
  };
  const logRow = (skill: string, row: Record<string, unknown> = {}) => {
    const start = run('gstack-review-log', ['--start', skill]);
    expect(start.status, String(start.stderr)).toBe(0);
    const fin = run('gstack-review-log', [
      JSON.stringify({
        skill, timestamp: new Date().toISOString(), via: 'ship',
        ...(skill === 'review' ? { pass: 1, review_scope: 'frozen' } : {}),
        completed: true, converged: false, status: 'issues_found',
        issues_found: 1, critical: 1, informational: 0, ...row,
      }),
      '--finish', start.stdout.trim(),
    ]);
    expect(fin.status, String(fin.stderr)).toBe(0);
  };
  const stubGhForBody = (bodyPath: string, prNum: string) => {
    const ghUrl = 'https://github.com/fx/fx.git';
    git(dir, 'config', `url.${bare}.insteadOf`, ghUrl);
    git(dir, 'config', 'remote.origin.url', ghUrl);
    const prJson = path.join(ext, `pr-${prNum}.json`);
    const sync = () => fs.writeFileSync(prJson, JSON.stringify({ body: fs.readFileSync(bodyPath, 'utf8') }));
    sync();
    const ghDir = mkTmp(`${name}-gh-`);
    fs.writeFileSync(
      path.join(ghDir, 'gh'),
      `#!/bin/sh\ncase "$*" in *"pr view"*) cat '${prJson}';; *"pr list"*) echo ${prNum};; *) exit 1;; esac\n`,
      { mode: 0o755 },
    );
    return { pathEnv: { PATH: ghDir + path.delimiter + (env.PATH ?? '') }, sync };
  };
  return { bare, dir, state, fixture, ext, env, git, run, commitFile, logRow, stubGhForBody, head: () => git(dir, 'rev-parse', 'HEAD') };
}

const receiptBody = (head: string, run: string, rounds = 1, passes = rounds) =>
  '## Summary\n\nFeature change.\n\n```gstack-ship-receipt\n'
  + JSON.stringify({ schema_version: 1, head, run, review_loop: { passes, blocking_found: 0, deferred: 0, rounds } })
  + '\n```\n';

describe('persisted write/stop round history separates run-local executions from PR priors', () => {
  test('read -> record -> stop -> read with 1 receipt prior: 0 new chargeable stays 1 vs 1 genuine new voices_only reaches 2 (fresh and same checkout)', () => {
    const priorHead = 'a'.repeat(40);

    // 1. Fresh checkout: 1 receipt prior + ZERO new chargeable executions (bare adversarial-review & review-fix-check) => total stays 1.
    for (const skill of ['adversarial-review', 'review-fix-check'] as const) {
      const fx = makeRepo(`r5-zero-${skill}`);
      const body = path.join(fx.ext, 'pr-body.md');
      fs.writeFileSync(body, receiptBody(priorHead, 'run-1', 1, 1));
      const readBefore = prReviewHistory(fs.readFileSync(body, 'utf8'));
      expect(readBefore).toMatchObject({ rounds: 1, full: 1 });
      expect(recordExternalPrHistory(fx.dir, fx.env, { priorRounds: readBefore.rounds, priorFull: readBefore.full }).ok).toBe(true);
      expect(readBranchRoundSummary(fx.dir, fx.env)!.rounds).toBe(1);

      const since = new Date(Date.now() - 5_000).toISOString();
      fx.logRow(skill, { findings: [{ fingerprint: 'src/a.ts:1:x', severity: 'CRITICAL', action: 'open', blocking: true }] });
      const stopped = fx.run('gstack-ship-receipt', ['stop', '--body', body, '--run', 'run-2', '--since', since]);
      expect(stopped.status, String(stopped.stderr)).toBe(0);

      const readAfter = prReviewHistory(fs.readFileSync(body, 'utf8'));
      expect(readAfter).toMatchObject({
        rounds: 1,
        full: 1,
        runs: 1,
        stubs: skill === 'review-fix-check' ? 1 : 0,
        fix_checks: skill === 'review-fix-check' ? 1 : 0,
      });
      expect(receiptRuns(fs.readFileSync(body, 'utf8')).some(r => r.mark === 'prior')).toBe(false);
      const hist = fx.run('gstack-ship-receipt', ['history', '--body', body, '--pr', '501']);
      expect(hist.status, String(hist.stderr)).toBe(0);
      expect(String(hist.stdout)).toContain('PR_REVIEW_FLAGS: --prior-rounds 1 --prior-full 1');
      // Round 2 is still offered (not falsely capped at 2/2).
      const plan = fx.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--prior-rounds', '1', '--prior-full', '1']);
      expect(plan.status, String(plan.stderr)).toBe(0);
      expect(String(plan.stdout)).not.toContain('PR_ROUND_CAP:');
    }

    // 2. Fresh checkout: 1 receipt prior + 1 genuine new official voices_only group => total becomes exactly 2 (NOT 3), blocking 3rd send before manifest creation.
    const v = makeRepo('r5-one-voices');
    const bodyV = path.join(v.ext, 'pr-body.md');
    fs.writeFileSync(bodyV, receiptBody(priorHead, 'run-1', 1, 1));
    const beforeV = prReviewHistory(fs.readFileSync(bodyV, 'utf8'));
    expect(recordExternalPrHistory(v.dir, v.env, { priorRounds: beforeV.rounds, priorFull: beforeV.full }).ok).toBe(true);
    const sinceV = new Date(Date.now() - 5_000).toISOString();
    const out2 = path.join(v.ext, 'p2-voices');
    const disp2 = v.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', out2, '--pass', 'p2', '--voices', '--', '--gate-tagged', '0', '--prior-rounds', '1', '--prior-full', '1']);
    expect(disp2.status, String(disp2.stderr)).toBe(0);
    expect(v.run('gstack-review-dispatch', ['stage', '--manifest', path.join(out2, 'pass-manifest.json'), '--stage', 'voices']).status).toBe(0);
    v.logRow('adversarial-review', { findings: [{ fingerprint: 'src/a.ts:1:adv', ledger_id: 'p2/m1', severity: 'CRITICAL', action: 'open', blocking: true }] });
    const stopV = v.run('gstack-ship-receipt', ['stop', '--body', bodyV, '--run', 'run-2', '--since', sinceV]);
    expect(stopV.status, String(stopV.stderr)).toBe(0);
    const afterV = prReviewHistory(fs.readFileSync(bodyV, 'utf8'));
    expect(afterV).toMatchObject({ rounds: 2, full: 2, runs: 1, stubs: 1 });
    expect(receiptRuns(fs.readFileSync(bodyV, 'utf8')).some(r => r.mark === 'prior')).toBe(false);

    const freshAfterV = makeRepo('r5-fresh-after-voices');
    const ghV = freshAfterV.stubGhForBody(bodyV, '502');
    const p3Out = path.join(freshAfterV.ext, 'p3-voices');
    const disp3 = freshAfterV.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', p3Out, '--pass', 'p3-voices', '--voices'], ghV.pathEnv);
    // The stop names no reason, so the next review runs; shipping still needs a clean full review after it.
    expect(disp3.status, String(disp3.stdout) + String(disp3.stderr)).toBe(0);
    expect(String(disp3.stdout)).not.toContain('PR_ROUND_CAP:');
    expect(fs.existsSync(path.join(p3Out, 'pass-manifest.json'))).toBe(true);

    // 3. Same checkout where Run 1 ran locally and is ALREADY in PR body: Run 2 with 0 new stays 1; Run 2 with 1 genuine voices_only reaches 2 (not 3).
    const same = makeRepo('r5-same-checkout');
    const bodySame = path.join(same.ext, 'pr-body.md');
    const leaseDir = path.join(same.ext, 'leases');
    expect(same.run('gstack-ship-preflight', ['--base', 'main', '--run', 'same-run-1'], { GSTACK_LEASE_DIR: leaseDir }).status).toBe(0);
    const out1 = path.join(same.ext, 'p1');
    expect(same.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', out1, '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(0);
    same.logRow('review', { pass: 1, status: 'clean', completed: true, converged: true, issues_found: 0, critical: 0, findings: [] });
    const wr1 = same.run('gstack-ship-receipt', ['write', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', '--run', 'same-run-1', '--review-loop', JSON.stringify({ passes: 1, blocking_found: 0, deferred: 0, rounds: 1 }), '--body', bodySame]);
    expect(wr1.status, String(wr1.stderr)).toBe(0);
    expect(prReviewHistory(fs.readFileSync(bodySame, 'utf8'))).toMatchObject({ rounds: 1, full: 1 });
    // Close same-run-1 before starting Run 2 on the same checkout (matching normal /ship run lifecycle).
    expect(same.run('gstack-skill-end', ['--skill', 'ship', '--outcome', 'abort', '--session-id', 'same-run-1', '--tel-start', '0'], { GSTACK_LEASE_DIR: leaseDir }).status).toBe(0);

    same.commitFile('src/a.ts', 'export const a = 2;\n', 'feat: second head');
    const sinceSame2 = new Date().toISOString();
    expect(same.run('gstack-ship-preflight', ['--base', 'main', '--run', 'same-run-2']).status).toBe(0);
    same.logRow('adversarial-review', { findings: [{ fingerprint: 'src/a.ts:1:bare', severity: 'CRITICAL', action: 'open', blocking: true }] });
    const stopSameZero = same.run('gstack-ship-receipt', ['stop', '--body', bodySame, '--run', 'same-run-2', '--since', sinceSame2]);
    expect(stopSameZero.status, String(stopSameZero.stderr)).toBe(0);
    expect(prReviewHistory(fs.readFileSync(bodySame, 'utf8'))).toMatchObject({ rounds: 1, full: 1, runs: 1, stubs: 0 });
    expect(receiptRuns(fs.readFileSync(bodySame, 'utf8')).some(r => r.mark === 'prior')).toBe(false);

    // Now execute 1 genuine new official voices_only pass under same-run-3 on same checkout -> total becomes 2 (not 3).
    const sinceSame3 = new Date().toISOString();
    expect(same.run('gstack-ship-preflight', ['--base', 'main', '--run', 'same-run-3']).status).toBe(0);
    const outSame2 = path.join(same.ext, 'p2-voices');
    expect(same.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', outSame2, '--pass', 'p2', '--voices', '--', '--gate-tagged', '0', '--prior-rounds', '1', '--prior-full', '1']).status).toBe(0);
    expect(same.run('gstack-review-dispatch', ['stage', '--manifest', path.join(outSame2, 'pass-manifest.json'), '--stage', 'voices']).status).toBe(0);
    same.logRow('adversarial-review', { findings: [{ fingerprint: 'src/a.ts:1:adv2', ledger_id: 'p2/m1', severity: 'CRITICAL', action: 'open', blocking: true }] });
    const stopSameVoices = same.run('gstack-ship-receipt', ['stop', '--body', bodySame, '--run', 'same-run-3', '--since', sinceSame3]);
    expect(stopSameVoices.status, String(stopSameVoices.stderr)).toBe(0);
    expect(prReviewHistory(fs.readFileSync(bodySame, 'utf8'))).toMatchObject({ rounds: 2, full: 2, runs: 1, stubs: 1 });
    expect(receiptRuns(fs.readFileSync(bodySame, 'utf8')).some(r => r.mark === 'prior')).toBe(false);

    // 4. Write path separation on fresh checkout: 1 receipt prior + 0 new is refused (no reviewer read this head) and stays 1; 1 receipt prior + 1 genuine pass reaches 2.
    const wZero = makeRepo('r5-write-zero');
    wZero.fixture.reviewed = false;
    const bodyWZero = path.join(wZero.ext, 'pr-body.md');
    fs.writeFileSync(bodyWZero, receiptBody(priorHead, 'run-1', 1, 1));
    expect(recordExternalPrHistory(wZero.dir, wZero.env, { priorRounds: 1, priorFull: 1 }).ok).toBe(true);
    const wrZero = wZero.run('gstack-ship-receipt', ['write', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', '--run', 'run-2', '--review-loop', JSON.stringify({ passes: 0, blocking_found: 0, deferred: 0, rounds: 0 }), '--body', bodyWZero]);
    expect(wrZero.status, String(wrZero.stderr)).toBe(3);
    expect(String(wrZero.stderr)).toContain("the pull request's receipt counts 1 review pass and this machine has 0 on record");
    expect(prReviewHistory(fs.readFileSync(bodyWZero, 'utf8'))).toMatchObject({ rounds: 1, full: 1 });

    const wVoices = makeRepo('r5-write-voices');
    const bodyWVoices = path.join(wVoices.ext, 'pr-body.md');
    fs.writeFileSync(bodyWVoices, receiptBody(priorHead, 'run-1', 1, 1));
    expect(recordExternalPrHistory(wVoices.dir, wVoices.env, { priorRounds: 1, priorFull: 1 }).ok).toBe(true);
    const outW2 = path.join(wVoices.ext, 'p2');
    expect(wVoices.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', outW2, '--pass', 'p2', '--', '--gate-tagged', '0', '--prior-rounds', '1', '--prior-full', '1']).status).toBe(0);
    wVoices.logRow('review', { pass: 2, status: 'clean', completed: true, converged: true, issues_found: 0, critical: 0, findings: [] });
    const wrVoices = wVoices.run('gstack-ship-receipt', ['write', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', '--run', 'run-2', '--review-loop', JSON.stringify({ passes: 1, blocking_found: 0, deferred: 0, rounds: 1 }), '--body', bodyWVoices]);
    expect(wrVoices.status, String(wrVoices.stderr)).toBe(0);
    expect(prReviewHistory(fs.readFileSync(bodyWVoices, 'utf8'))).toMatchObject({ rounds: 2, full: 2, runs: 2, stubs: 0 });
    expect(receiptRuns(fs.readFileSync(bodyWVoices, 'utf8')).some(r => r.mark === 'prior')).toBe(false);
  }, 180_000);

  test('unreceipted prior execution (explicit prior-rounds=1 prior-full=1 or local pre-PR) survives final write and head change without inventing missing history or double-counting existing receipts', () => {
    // 1. Unreceipted pre-integration prior explicitly supplied (--prior-rounds 1 --prior-full 1): post-write history emits rounds=2 full=2 and a round after a head change counts as the third.
    const u = makeRepo('unreceipted-prior');
    const out2 = path.join(u.ext, 'p2');
    const disp2 = u.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', out2, '--pass', 'p1', '--', '--gate-tagged', '0', '--prior-rounds', '1', '--prior-full', '1']);
    expect(disp2.status, String(disp2.stderr)).toBe(0);
    const bodyU = path.join(u.ext, 'pr-body.md');
    fs.writeFileSync(bodyU, '## Summary\n\nFeature change.\n');
    const wrU = u.run('gstack-ship-receipt', [
      'write', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', '--run', 'run-2',
      '--review-loop', JSON.stringify({ passes: 1, blocking_found: 0, deferred: 0, rounds: 1 }), '--body', bodyU,
    ]);
    expect(wrU.status, String(wrU.stderr)).toBe(0);
    expect(u.run('gstack-ship-receipt', ['read', '--body', bodyU, '--check-prose']).status).toBe(0);
    expect(u.run('gstack-ship-receipt', ['verify', '--body', bodyU]).status).toBe(0);
    expect(receiptRuns(fs.readFileSync(bodyU, 'utf8')).filter(r => r.mark === 'prior')).toHaveLength(1);

    // Retry write idempotently for run-2: stays at exactly 2 rounds with 1 prior marker.
    const wrURetry = u.run('gstack-ship-receipt', [
      'write', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', '--run', 'run-2',
      '--review-loop', JSON.stringify({ passes: 1, blocking_found: 0, deferred: 0, rounds: 1 }), '--body', bodyU,
    ]);
    expect(wrURetry.status, String(wrURetry.stderr)).toBe(0);
    expect(prReviewHistory(fs.readFileSync(bodyU, 'utf8'))).toMatchObject({ rounds: 2, full: 2, runs: 2, stubs: 0 });

    // After a head change on a fresh worker: history emits rounds=2 full=2, plan and dispatch run another full pass on the count (both with and without flags).
    const freshAfterHead = makeRepo('unreceipted-fresh-head-change');
    freshAfterHead.commitFile('src/a.ts', 'export const a = 3;\n', 'feat: post-write head change');
    const histFresh = freshAfterHead.run('gstack-ship-receipt', ['history', '--body', bodyU, '--pr', '610']);
    expect(histFresh.status, String(histFresh.stderr)).toBe(0);
    expect(String(histFresh.stdout)).toMatch(/^PR_REVIEW_HISTORY: pr=#610 rounds=2 full=2 scoped=0 fix_checks=0 rechecks=0 runs=2 stubs=0 /m);
    expect(String(histFresh.stdout)).toContain('PR_REVIEW_FLAGS: --prior-rounds 2 --prior-full 2');
    expect(String(histFresh.stdout)).toMatch(/^PR_REVIEW_ROUTE: full /m);

    const planByCount = freshAfterHead.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--prior-rounds', '2', '--prior-full', '2']);
    expect(planByCount.status, String(planByCount.stderr)).toBe(0);
    expect(String(planByCount.stdout)).toMatch(/^NEXT: full /m);
    expect(String(planByCount.stdout)).not.toContain('PR_ROUND_CAP:');
    expect(String(planByCount.stdout)).toMatch(/^DISPATCH: /m);

    const ghU = freshAfterHead.stubGhForBody(bodyU, '610');
    const out3Bare = path.join(freshAfterHead.ext, 'p3-bare');
    const disp3Bare = freshAfterHead.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', out3Bare, '--pass', 'p3'], ghU.pathEnv);
    expect(disp3Bare.status, String(disp3Bare.stdout) + String(disp3Bare.stderr)).toBe(0);
    expect(fs.existsSync(path.join(out3Bare, 'pass-manifest.json'))).toBe(true);
    expect(readBranchRoundSummary(freshAfterHead.dir, freshAfterHead.env)!.rounds).toBe(3);

    // Run 3 stop on another fresh checkout with 0 new chargeable executions preserves exact 2 (never double-counts prior marker).
    const freshStop = makeRepo('unreceipted-fresh-stop');
    freshStop.commitFile('src/a.ts', 'export const a = 3;\n', 'feat: post-write head change');
    const sinceU3 = new Date(Date.now() - 5_000).toISOString();
    freshStop.logRow('adversarial-review', { findings: [{ fingerprint: 'src/a.ts:1:x', severity: 'CRITICAL', action: 'open', blocking: true }] });
    const stopU3 = freshStop.run('gstack-ship-receipt', ['stop', '--body', bodyU, '--run', 'run-3', '--since', sinceU3]);
    expect(stopU3.status, String(stopU3.stderr)).toBe(0);
    expect(prReviewHistory(fs.readFileSync(bodyU, 'utf8'))).toMatchObject({ rounds: 2, full: 2, runs: 2, stubs: 0 });

    // 2. Direct --prior-rounds 1 --prior-full 1 on gstack-ship-receipt write also preserves unreceipted prior.
    const dCli = makeRepo('unreceipted-direct-cli');
    const bodyDCli = path.join(dCli.ext, 'pr-body.md');
    fs.writeFileSync(bodyDCli, '## Summary\n\nDirect CLI prior.\n');
    expect(dCli.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(dCli.ext, 'p2'), '--pass', 'p2', '--', '--gate-tagged', '0', '--prior-rounds', '1', '--prior-full', '1']).status).toBe(0);
    const wrDCli = dCli.run('gstack-ship-receipt', [
      'write', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', '--run', 'run-2',
      '--prior-rounds', '1', '--prior-full', '1',
      '--review-loop', JSON.stringify({ passes: 1, blocking_found: 0, deferred: 0, rounds: 1 }), '--body', bodyDCli,
    ]);
    expect(wrDCli.status, String(wrDCli.stderr)).toBe(0);
    expect(prReviewHistory(fs.readFileSync(bodyDCli, 'utf8'))).toMatchObject({ rounds: 2, full: 2, runs: 2, stubs: 0 });
    expect(readBranchRoundSummary(dCli.dir, dCli.env)!.rounds).toBe(2);

    // 3. Same checkout with local unreceipted pre-PR Run 1 -> empty PR body -> Run 2 write preserves both heads and total 2.
    const prePr = makeRepo('unreceipted-local-prepr');
    const h1 = prePr.head();
    expect(prePr.run('gstack-ship-preflight', ['--base', 'main', '--run', 'prepr-run-1']).status).toBe(0);
    expect(prePr.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(prePr.ext, 'p1'), '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(0);
    prePr.logRow('review', { pass: 1, status: 'issues_found', findings: [{ fingerprint: 'src/a.ts:1:bug', severity: 'CRITICAL', action: 'fixed', blocking: true }] });
    prePr.commitFile('src/a.ts', 'export const a = 2;\n', 'fix: address round 1');
    expect(prePr.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(prePr.ext, 'second-run', 'p2'), '--pass', 'p2', '--', '--gate-tagged', '0', '--pass', '1', '--last', 'full', '--fixed-blocking', '--range-base', h1]).status).toBe(0);
    prePr.logRow('review', { pass: 2, status: 'clean', completed: true, converged: true, issues_found: 0, critical: 0, findings: [answeredByReviewer(prePr, { fingerprint: 'src/a.ts:1:bug', severity: 'CRITICAL', blocking: true })] });
    const bodyPrePr = path.join(prePr.ext, 'pr-body.md');
    fs.writeFileSync(bodyPrePr, '## Summary\n\nOpened after pre-PR round 1.\n');
    const wrPrePr = prePr.run('gstack-ship-receipt', [
      'write', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', '--run', 'prepr-run-2',
      '--review-loop', JSON.stringify({ passes: 1, blocking_found: 0, deferred: 0, rounds: 1 }), '--body', bodyPrePr,
    ]);
    expect(wrPrePr.status, String(wrPrePr.stderr)).toBe(0);
    expect(prReviewHistory(fs.readFileSync(bodyPrePr, 'utf8'))).toMatchObject({ rounds: 2, full: 2, runs: 2, stubs: 0, heads: 2, first_full: h1 });

    // 4. Older receipt ALREADY present + explicit --prior-rounds 1 --prior-full 1 must NOT double-count (total stays 2, no mark:prior).
    const withOld = makeRepo('with-older-receipt');
    const bodyOld = path.join(withOld.ext, 'pr-body.md');
    fs.writeFileSync(bodyOld, receiptBody('b'.repeat(40), 'run-1', 1, 1));
    expect(withOld.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(withOld.ext, 'p2'), '--pass', 'p1', '--', '--gate-tagged', '0', '--prior-rounds', '1', '--prior-full', '1']).status).toBe(0);
    withOld.logRow('adversarial-review', { status: 'clean', converged: true, issues_found: 0, critical: 0, findings: [] });
    const wrOld = withOld.run('gstack-ship-receipt', [
      'write', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', '--run', 'run-2',
      '--prior-rounds', '1', '--prior-full', '1',
      '--review-loop', JSON.stringify({ passes: 1, blocking_found: 0, deferred: 0, rounds: 1 }), '--body', bodyOld,
    ]);
    expect(wrOld.status, String(wrOld.stderr)).toBe(0);
    expect(prReviewHistory(fs.readFileSync(bodyOld, 'utf8'))).toMatchObject({ rounds: 2, full: 2, runs: 2, stubs: 0 });
    expect(receiptRuns(fs.readFileSync(bodyOld, 'utf8')).some(r => r.mark === 'prior')).toBe(false);

    // 5. Entirely missing history negative control: never invents a prior count (stays 1, zero mark:prior).
    const miss = makeRepo('missing-history-control');
    expect(miss.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(miss.ext, 'p1'), '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(0);
    const bodyMiss = path.join(miss.ext, 'pr-body.md');
    fs.writeFileSync(bodyMiss, '## Summary\n\nFresh single-run PR.\n');
    const wrMiss = miss.run('gstack-ship-receipt', [
      'write', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', '--run', 'run-1',
      '--review-loop', JSON.stringify({ passes: 1, blocking_found: 0, deferred: 0, rounds: 1 }), '--body', bodyMiss,
    ]);
    expect(wrMiss.status, String(wrMiss.stderr)).toBe(0);
    expect(prReviewHistory(fs.readFileSync(bodyMiss, 'utf8'))).toMatchObject({ rounds: 1, full: 1, runs: 1, stubs: 0 });
    expect(receiptRuns(fs.readFileSync(bodyMiss, 'utf8'))).toEqual([]);
  }, 180_000);

  test('delayed receipt/stop permutations retire covered prior marks without double-counting, and two independent same-head runs stay cumulative 2', () => {
    // 1. Out-of-order 2-round write on the same head (B writes before A, then delayed A writes receipt + duplicate callback): stays 2 (never 3).
    const p2 = makeRepo('perm-b-before-a-write');
    const lease2 = path.join(p2.ext, 'leases');
    expect(p2.run('gstack-ship-preflight', ['--base', 'main', '--run', 'run-A'], { GSTACK_LEASE_DIR: lease2 }).status).toBe(0);
    expect(p2.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(p2.ext, 'a', 'p1'), '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(0);
    p2.logRow('review', { pass: 1, status: 'clean', completed: true, converged: true, issues_found: 0, critical: 0, findings: [] });
    expect(p2.run('gstack-skill-end', ['--skill', 'ship', '--outcome', 'abort', '--session-id', 'run-A', '--tel-start', '0'], { GSTACK_LEASE_DIR: lease2 }).status).toBe(0);

    expect(p2.run('gstack-ship-preflight', ['--base', 'main', '--run', 'run-B'], { GSTACK_LEASE_DIR: lease2 }).status).toBe(0);
    expect(p2.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(p2.ext, 'b', 'p1'), '--pass', 'p1', '--', '--gate-tagged', '0', '--prior-rounds', '1', '--prior-full', '1']).status).toBe(0);
    p2.logRow('review', { pass: 1, status: 'clean', completed: true, converged: true, issues_found: 0, critical: 0, findings: [] });

    const bodyP2 = path.join(p2.ext, 'pr-body.md');
    fs.writeFileSync(bodyP2, '## Summary\n\nOut-of-order receipts.\n');
    const wrB = p2.run('gstack-ship-receipt', [
      'write', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', '--run', 'run-B',
      '--review-loop', JSON.stringify({ passes: 1, blocking_found: 0, deferred: 0, rounds: 1 }), '--body', bodyP2,
    ]);
    expect(wrB.status, String(wrB.stderr)).toBe(0);
    expect(prReviewHistory(fs.readFileSync(bodyP2, 'utf8'))).toMatchObject({ rounds: 2, full: 2, runs: 2, stubs: 0 });
    expect(receiptRuns(fs.readFileSync(bodyP2, 'utf8')).find(r => r.mark === 'prior')?.covered_runs).toEqual(['run-A']);

    // Delayed run-A receipt lands -> retires covered_runs:['run-A'] and removes mark:prior; total stays 2.
    const wrADelayed = p2.run('gstack-ship-receipt', [
      'write', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', '--run', 'run-A',
      '--review-loop', JSON.stringify({ passes: 1, blocking_found: 0, deferred: 0, rounds: 1 }), '--body', bodyP2,
    ]);
    expect(wrADelayed.status, String(wrADelayed.stderr)).toBe(0);
    expect(receiptRuns(fs.readFileSync(bodyP2, 'utf8')).some(r => r.mark === 'prior')).toBe(false);
    expect(prReviewHistory(fs.readFileSync(bodyP2, 'utf8'))).toMatchObject({ rounds: 2, full: 2, runs: 2, stubs: 0 });

    // Duplicate callback retry on run-A (and on run-B) keeps exact 2 with no mark:prior.
    const wrADup = p2.run('gstack-ship-receipt', [
      'write', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', '--run', 'run-A',
      '--review-loop', JSON.stringify({ passes: 1, blocking_found: 0, deferred: 0, rounds: 1 }), '--body', bodyP2,
    ]);
    expect(wrADup.status, String(wrADup.stderr)).toBe(0);
    expect(receiptRuns(fs.readFileSync(bodyP2, 'utf8')).some(r => r.mark === 'prior')).toBe(false);
    expect(prReviewHistory(fs.readFileSync(bodyP2, 'utf8'))).toMatchObject({ rounds: 2, full: 2, runs: 2, stubs: 0 });

    // Guard check: attempting to write a receipt for a non-HEAD commit is refused (RECEIPT_INVALID) without altering body.
    const hOld = p2.head();
    p2.commitFile('src/a.ts', 'export const a = 9;\n', 'feat: move head');
    const badHead = p2.run('gstack-ship-receipt', [
      'write', '--base', 'main', '--head', hOld, '--version', '1.0.0', '--session-kind', 'unattended', '--run', 'run-A',
      '--review-loop', JSON.stringify({ passes: 1, blocking_found: 0, deferred: 0, rounds: 1 }), '--body', bodyP2,
    ]);
    expect(badHead.status).toBe(1);
    expect(String(badHead.stderr)).toContain('RECEIPT_INVALID');

    // 2. Delayed run-A stop after B wrote receipt -> retires mark:prior and stays 2 (never 3).
    const p3 = makeRepo('perm-b-before-a-stop');
    const lease3 = path.join(p3.ext, 'leases');
    const sinceA3 = new Date(Date.now() - 5_000).toISOString();
    expect(p3.run('gstack-ship-preflight', ['--base', 'main', '--run', 'run-A'], { GSTACK_LEASE_DIR: lease3 }).status).toBe(0);
    expect(p3.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(p3.ext, 'a', 'p1'), '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(0);
    p3.logRow('review', { pass: 1, status: 'issues_found', findings: [{ fingerprint: 'src/a.ts:1:x', severity: 'CRITICAL', action: 'fixed', blocking: true }] });
    expect(p3.run('gstack-skill-end', ['--skill', 'ship', '--outcome', 'abort', '--session-id', 'run-A', '--tel-start', '0'], { GSTACK_LEASE_DIR: lease3 }).status).toBe(0);
    p3.commitFile('src/a.ts', 'export const a = 2;\n', 'feat: second head');
    expect(p3.run('gstack-ship-preflight', ['--base', 'main', '--run', 'run-B'], { GSTACK_LEASE_DIR: lease3 }).status).toBe(0);
    expect(p3.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(p3.ext, 'b', 'p1'), '--pass', 'p1', '--', '--gate-tagged', '0', '--prior-rounds', '1', '--prior-full', '1']).status).toBe(0);
    p3.logRow('review', { pass: 1, status: 'clean', completed: true, converged: true, issues_found: 0, critical: 0, findings: [answeredByReviewer(p3, { fingerprint: 'src/a.ts:1:x', severity: 'CRITICAL', blocking: true })] });
    const bodyP3 = path.join(p3.ext, 'pr-body.md');
    fs.writeFileSync(bodyP3, '## Summary\n\nB writes before A stops.\n');
    expect(p3.run('gstack-ship-receipt', [
      'write', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', '--run', 'run-B',
      '--review-loop', JSON.stringify({ passes: 1, blocking_found: 0, deferred: 0, rounds: 1 }), '--body', bodyP3,
    ]).status).toBe(0);
    expect(prReviewHistory(fs.readFileSync(bodyP3, 'utf8'))).toMatchObject({ rounds: 2, full: 2 });
    const stopADelayed = p3.run('gstack-ship-receipt', ['stop', '--body', bodyP3, '--run', 'run-A', '--since', sinceA3]);
    expect(stopADelayed.status, String(stopADelayed.stderr)).toBe(0);
    expect(receiptRuns(fs.readFileSync(bodyP3, 'utf8')).some(r => r.mark === 'prior')).toBe(false);
    expect(prReviewHistory(fs.readFileSync(bodyP3, 'utf8'))).toMatchObject({ rounds: 2, full: 2, runs: 1, stubs: 1 });

    // 3. 1-round false-cap regression: A runs pass 1, B stops with 0 new chargeable (creates mark:prior covering run-A), then delayed A writes receipt -> stays 1 (NOT falsely capped at 2).
    const p1r = makeRepo('perm-1round-false-cap');
    const lease1r = path.join(p1r.ext, 'leases');
    expect(p1r.run('gstack-ship-preflight', ['--base', 'main', '--run', 'run-A'], { GSTACK_LEASE_DIR: lease1r }).status).toBe(0);
    expect(p1r.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(p1r.ext, 'a', 'p1'), '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(0);
    p1r.logRow('review', { pass: 1, status: 'clean', completed: true, converged: true, issues_found: 0, critical: 0, findings: [] });
    expect(p1r.run('gstack-skill-end', ['--skill', 'ship', '--outcome', 'abort', '--session-id', 'run-A', '--tel-start', '0'], { GSTACK_LEASE_DIR: lease1r }).status).toBe(0);
    const sinceB1r = new Date(Date.now() + 10).toISOString();
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    p1r.logRow('adversarial-review', { critical: 0, informational: 1, findings: [{ fingerprint: 'src/a.ts:1:bare', severity: 'LOW', action: 'noted', blocking: false, advisory: true }] });
    const bodyP1r = path.join(p1r.ext, 'pr-body.md');
    fs.writeFileSync(bodyP1r, '## Summary\n\nOne real round.\n');
    expect(p1r.run('gstack-ship-receipt', ['stop', '--body', bodyP1r, '--run', 'run-B', '--since', sinceB1r]).status).toBe(0);
    expect(prReviewHistory(fs.readFileSync(bodyP1r, 'utf8'))).toMatchObject({ rounds: 1, full: 1 });
    const wrA1r = p1r.run('gstack-ship-receipt', [
      'write', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', '--run', 'run-A',
      '--review-loop', JSON.stringify({ passes: 1, blocking_found: 0, deferred: 0, rounds: 1 }), '--body', bodyP1r,
    ]);
    expect(wrA1r.status, String(wrA1r.stderr)).toBe(0);
    expect(receiptRuns(fs.readFileSync(bodyP1r, 'utf8')).some(r => r.mark === 'prior')).toBe(false);
    expect(prReviewHistory(fs.readFileSync(bodyP1r, 'utf8'))).toMatchObject({ rounds: 1, full: 1, runs: 1, stubs: 0 });
    const hist1r = p1r.run('gstack-ship-receipt', ['history', '--body', bodyP1r]);
    expect(hist1r.status).toBe(0);
    expect(String(hist1r.stdout)).toContain('rounds=1 full=1');
    expect(String(hist1r.stdout)).toContain('PR_REVIEW_ROUTE: full');

    // 4. Two genuinely independent same-head executions (unattributed voices_only A + attributed full B on exact same HEAD H1):
    // B must NOT conflate A's voices_only round or erase A by head matching -> cumulative stays 2.
    const sameH = makeRepo('perm-two-indep-same-head');
    const leaseSameH = path.join(sameH.ext, 'leases');
    const outA = path.join(sameH.ext, 'a', 'p1-voices');
    expect(sameH.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', outA, '--pass', 'p1', '--voices', '--', '--gate-tagged', '0']).status).toBe(0);
    expect(sameH.run('gstack-review-dispatch', ['stage', '--manifest', path.join(outA, 'pass-manifest.json'), '--stage', 'voices']).status).toBe(0);
    sameH.logRow('adversarial-review', { critical: 0, informational: 1, findings: [{ fingerprint: 'src/a.ts:1:adv', ledger_id: 'p1/m1', severity: 'LOW', blocking: false, advisory: true, action: 'noted' }] });
    expect(sameH.run('gstack-ship-preflight', ['--base', 'main', '--run', 'run-B'], { GSTACK_LEASE_DIR: leaseSameH }).status).toBe(0);
    expect(sameH.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(sameH.ext, 'b', 'p1'), '--pass', 'p1', '--', '--gate-tagged', '0', '--prior-rounds', '1', '--prior-full', '1']).status).toBe(0);
    sameH.logRow('review', { pass: 1, status: 'clean', completed: true, converged: true, issues_found: 0, critical: 0, findings: [] });
    const bodySameH = path.join(sameH.ext, 'pr-body.md');
    fs.writeFileSync(bodySameH, '## Summary\n\nTwo independent same-head rounds.\n');
    const wrSameH = sameH.run('gstack-ship-receipt', [
      'write', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', '--run', 'run-B',
      '--review-loop', JSON.stringify({ passes: 1, blocking_found: 0, deferred: 0, rounds: 1 }), '--body', bodySameH,
    ]);
    expect(wrSameH.status, String(wrSameH.stderr)).toBe(0);
    // Run B's receipt stays passes=1, rounds=1 (does not conflate unattributed A's voices_only round), and unattributed A stays preserved via mark:prior (no invented covered_runs) -> cumulative 2.
    expect(prReviewHistory(fs.readFileSync(bodySameH, 'utf8'))).toMatchObject({ rounds: 2, full: 2, runs: 2, stubs: 0 });
    const priorSameH = receiptRuns(fs.readFileSync(bodySameH, 'utf8')).find(r => r.mark === 'prior');
    expect(priorSameH).toBeDefined();
    expect(priorSameH?.covered_runs).toBeUndefined();

    // 5. Writer's own excess dispatch record on write (incomplete non-retryable B1 on H1 + completed B2 on H2 under the same run-B):
    // B's 1-pass receipt must keep mark:prior UNCOVERED (no covered_runs:['run-B']), so cumulative PR total stays 2 (never self-retired to 1).
    const ownW = makeRepo('perm-own-excess-write');
    const leaseOwnW = path.join(ownW.ext, 'leases');
    expect(ownW.run('gstack-ship-preflight', ['--base', 'main', '--run', 'run-B'], { GSTACK_LEASE_DIR: leaseOwnW }).status).toBe(0);
    expect(ownW.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(ownW.ext, 'b1', 'p1'), '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(0);
    ownW.commitFile('src/a.ts', 'export const a = 2;\n', 'feat: edit after incomplete dispatch');
    expect(ownW.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(ownW.ext, 'b2', 'p1'), '--pass', 'p1', '--', '--gate-tagged', '0', '--prior-rounds', '1', '--prior-full', '1']).status).toBe(0);
    ownW.logRow('review', { pass: 1, status: 'clean', completed: true, converged: true, issues_found: 0, critical: 0, findings: [] });
    const bodyOwnW = path.join(ownW.ext, 'pr-body.md');
    fs.writeFileSync(bodyOwnW, '## Summary\n\nOwn excess write.\n');
    const wrOwnW = ownW.run('gstack-ship-receipt', [
      'write', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', '--run', 'run-B',
      '--review-loop', JSON.stringify({ passes: 1, blocking_found: 0, deferred: 0, rounds: 1 }), '--body', bodyOwnW,
    ]);
    expect(wrOwnW.status, String(wrOwnW.stderr)).toBe(0);
    const ownWMark = receiptRuns(fs.readFileSync(bodyOwnW, 'utf8')).find(r => r.mark === 'prior');
    expect(ownWMark).toBeDefined();
    expect(ownWMark?.covered_runs).toBeUndefined();
    expect(prReviewHistory(fs.readFileSync(bodyOwnW, 'utf8'))).toMatchObject({ rounds: 2, full: 2, runs: 2, stubs: 0 });
    const histOwnW = ownW.run('gstack-ship-receipt', ['history', '--body', bodyOwnW]);
    expect(histOwnW.status).toBe(0);
    expect(String(histOwnW.stdout)).toContain('rounds=2 full=2');
    expect(String(histOwnW.stdout)).toContain('PR_REVIEW_ROUTE: full (the PR has 2 prior full review rounds (telemetry-only; no round limit)');

    // 6. Writer's own pre---since record on stop (same run-B): stop keeps mark:prior uncovered and total at 2 (never self-retired to 1).
    const ownS = makeRepo('perm-own-excess-stop');
    const leaseOwnS = path.join(ownS.ext, 'leases');
    expect(ownS.run('gstack-ship-preflight', ['--base', 'main', '--run', 'run-B'], { GSTACK_LEASE_DIR: leaseOwnS }).status).toBe(0);
    expect(ownS.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(ownS.ext, 's1'), '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(0);
    ownS.logRow('review', { pass: 1, status: 'issues_found', findings: [{ fingerprint: 'src/a.ts:1:s1', severity: 'CRITICAL', action: 'fixed', blocking: true }] });
    ownS.commitFile('src/a.ts', 'export const a = 2;\n', 'feat: second head for stop');
    const sinceS2 = new Date().toISOString();
    expect(ownS.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(ownS.ext, 's2'), '--pass', 'p2', '--', '--gate-tagged', '0', '--prior-rounds', '1', '--prior-full', '1']).status).toBe(0);
    ownS.logRow('review', { pass: 2, status: 'issues_found', findings: [{ fingerprint: 'src/a.ts:1:s2', severity: 'CRITICAL', action: 'open', blocking: true }] });
    const bodyOwnS = path.join(ownS.ext, 'pr-body.md');
    fs.writeFileSync(bodyOwnS, '## Summary\n\nOwn excess stop.\n');
    const stopOwnS = ownS.run('gstack-ship-receipt', ['stop', '--body', bodyOwnS, '--run', 'run-B', '--since', sinceS2]);
    expect(stopOwnS.status, String(stopOwnS.stderr)).toBe(0);
    const ownSMark = receiptRuns(fs.readFileSync(bodyOwnS, 'utf8')).find(r => r.mark === 'prior');
    expect(ownSMark).toBeDefined();
    expect(ownSMark?.covered_runs).toBeUndefined();
    expect(prReviewHistory(fs.readFileSync(bodyOwnS, 'utf8'))).toMatchObject({ rounds: 2, full: 2 });
  }, 240_000);

  test('actual first-run preflight prints no route at 0 pre-PR rounds and distinguishes pre-PR, ledger-error, and open-PR labels', () => {
    // 1. Pre-PR normal first run (0 prior rounds, 0 unconsumed starts): zero PR_REVIEW_* lines.
    const zero = makeRepo('preflight-zero');
    const leaseZero = path.join(zero.ext, 'leases');
    const preZero = zero.run('gstack-ship-preflight', ['--base', 'main', '--run', 'run-0'], { GSTACK_LEASE_DIR: leaseZero });
    expect(preZero.status, String(preZero.stderr)).toBe(0);
    const outZero = String(preZero.stdout);
    expect(outZero).toContain('PR: not checked');
    expect(outZero).not.toContain('PR_REVIEW_HISTORY:');
    expect(outZero).not.toContain('PR_REVIEW_FLAGS:');
    expect(outZero).not.toContain('PR_REVIEW_ROUTE:');

    // 2. Pre-PR 1 prior round -> full; 2 prior rounds -> full.
    expect(zero.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(zero.ext, 'p1'), '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(0);
    zero.logRow('review', { pass: 1, status: 'issues_found', findings: [{ fingerprint: 'src/a.ts:1:f1', severity: 'CRITICAL', action: 'fixed', blocking: true }] });
    expect(zero.run('gstack-ship-run', ['skill-end', '--run', 'run-0']).status).toBe(0);
    const preOne = zero.run('gstack-ship-preflight', ['--base', 'main', '--run', 'run-1'], { GSTACK_LEASE_DIR: leaseZero });
    expect(preOne.status, String(preOne.stderr)).toBe(0);
    expect(String(preOne.stdout)).toContain('PR_REVIEW_HISTORY: pr=none branch=feat rounds=1 full=1');
    expect(String(preOne.stdout)).toContain('PR_REVIEW_FLAGS: --prior-rounds 1 --prior-full 1');
    expect(String(preOne.stdout)).toContain('PR_REVIEW_ROUTE: full');

    zero.commitFile('src/a.ts', 'export const a = 2;\n', 'fix: round 1 fix');
    expect(zero.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(zero.ext, 'p2'), '--pass', 'p2', '--', '--gate-tagged', '0', '--prior-rounds', '1', '--prior-full', '1']).status).toBe(0);
    zero.logRow('review', { pass: 2, status: 'clean', completed: true, converged: true, issues_found: 0, critical: 0, findings: [] });
    expect(zero.run('gstack-ship-run', ['skill-end', '--run', 'run-1']).status).toBe(0);
    const preTwo = zero.run('gstack-ship-preflight', ['--base', 'main', '--run', 'run-2'], { GSTACK_LEASE_DIR: leaseZero });
    expect(preTwo.status, String(preTwo.stderr)).toBe(0);
    expect(String(preTwo.stdout)).toContain('PR_REVIEW_FLAGS: --prior-rounds 2 --prior-full 2');
    expect(String(preTwo.stdout)).toContain('PR_REVIEW_ROUTE: full (branch feat has 2 prior review round(s); round counts are telemetry-only, no review round limit)');

    // 3. Pre-PR unconsumed unmatched start -> blocked + AMBIGUOUS_REVIEW_START.
    const amb = makeRepo('preflight-ambig');
    const startAmb = amb.run('gstack-review-log', ['--start', 'review']);
    expect(startAmb.status, String(startAmb.stderr)).toBe(0);
    const preAmb = amb.run('gstack-ship-preflight', ['--base', 'main', '--run', 'run-amb'], { GSTACK_LEASE_DIR: path.join(amb.ext, 'leases') });
    expect(preAmb.status, String(preAmb.stderr)).toBe(0);
    expect(String(preAmb.stdout)).toContain('PR_REVIEW_ROUTE: blocked');
    expect(String(preAmb.stdout)).toContain('AMBIGUOUS_REVIEW_START:');

    // 4. Pre-PR unreadable branch round ledger -> PR_REVIEW_ROUTE: first (branch round ledger unreadable: ...).
    const broken = makeRepo('preflight-unreadable');
    const loc = branchRoundsPath(broken.dir, broken.env);
    fs.mkdirSync(loc.file, { recursive: true });
    const preErr = broken.run('gstack-ship-preflight', ['--base', 'main', '--run', 'run-err'], { GSTACK_LEASE_DIR: path.join(broken.ext, 'leases') });
    expect(preErr.status, String(preErr.stderr)).toBe(0);
    expect(String(preErr.stdout)).toContain('PR_REVIEW_ROUTE: first (branch round ledger unreadable:');

    // 5. Open-PR history labels: 0 -> first, 1 and 2 -> full, and the plan runs another full pass at 2.
    const open = makeRepo('open-pr-labels');
    const h0 = path.join(open.ext, 'body0.md');
    const h1 = path.join(open.ext, 'body1.md');
    const h2 = path.join(open.ext, 'body2.md');
    fs.writeFileSync(h0, '## Summary\n\nNo prior receipts.\n');
    fs.writeFileSync(h1, receiptBody('1'.repeat(40), 'run-1', 1, 1));
    fs.writeFileSync(h2, receiptBody('2'.repeat(40), 'run-2', 2, 2));
    expect(String(open.run('gstack-ship-receipt', ['history', '--body', h0]).stdout)).toContain('PR_REVIEW_ROUTE: first');
    expect(String(open.run('gstack-ship-receipt', ['history', '--body', h1]).stdout)).toContain('PR_REVIEW_ROUTE: full');
    const hist2 = open.run('gstack-ship-receipt', ['history', '--body', h2]);
    expect(String(hist2.stdout)).toContain('PR_REVIEW_ROUTE: full (the PR has 2 prior full review rounds (telemetry-only; no round limit)');
    expect(String(hist2.stdout)).toContain('PR_REVIEW_FLAGS: --prior-rounds 2 --prior-full 2');
    const planAt2 = open.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--prior-rounds', '2', '--prior-full', '2']);
    expect(planAt2.status, String(planAt2.stderr)).toBe(0);
    expect(String(planAt2.stdout)).toMatch(/^NEXT: full /m);
    expect(String(planAt2.stdout)).not.toContain('PR_ROUND_CAP:');
    expect(String(planAt2.stdout)).toContain('DISPATCH:');
  }, 180_000);

  test('post-round-2 fixes get pass 3 and stop on scope drift across all review_scope modes and hosts, plus clean and notes-only controls', () => {
    const reviewArmy = fs.readFileSync(path.join(REPO, 'ship/sections/review-army.md'), 'utf8');
    const adversarial = fs.readFileSync(path.join(REPO, 'ship/sections/adversarial.md'), 'utf8');
    const driver = fs.readFileSync(path.join(REPO, 'ship/DRIVER.md'), 'utf8');
    const step94 = reviewArmy.slice(reviewArmy.indexOf('## Step 9.4:'), reviewArmy.indexOf('**Required-probe parent gate:**'));
    const decide = reviewArmy.slice(reviewArmy.indexOf('### Decide whether to repeat Step 9'), reviewArmy.indexOf('**Required-probe parent gate:**'));
    const step11Finish = adversarial.slice(adversarial.indexOf('### Finish the adversarial phase'));

    // Generated prose across review-army, adversarial (all hosts), and DRIVER states evidence stops and no cycle limit.
    for (const text of [step94, step11Finish, driver]) {
      expect(text).not.toContain('CYCLES >= 3');
      expect(text).not.toContain('three-cycle');
      expect(text).not.toContain('fourth fixing cycle');
    }
    expect(decide).toContain('Other scopes (`diff-plus-blocking`, `all`) apply decisions 2–4 under the same convergence gate');
    expect(decide).toContain('2. **Convergence or safety/budget stop reached (`NEXT: stop` on repeated identical findings, ineffective fix loop, scope drift, or explicit ceiling/stop):** STOP');
    expect(decide).toContain('do not run another fixing cycle past a stop');
    expect(decide).toContain('(when `gstack-review-plan` returns `NEXT: full`/`scoped`)');
    expect(decide).not.toContain('fixed2');
    expect(decide).toContain('A stopped');
    expect(decide).toContain('decision 4.');
    expect(driver).toContain('queued fixes rerun Phases');
    expect(driver).toContain('(unless stopped)');

    for (const { name: host } of ALL_HOST_CONFIGS) {
      const renderedAdv = generateAdversarialStep({ host, skillName: 'ship', tmplPath: '', paths: HOST_PATHS[host] }).replace(/\s+/g, ' ');
      const finish = renderedAdv.slice(renderedAdv.indexOf('### Finish the adversarial phase'));
      expect(finish, host).not.toContain('three-cycle');
      expect(finish, host).toContain('on `NEXT: stop` (repeated findings, an ineffective fix loop, scope drift, a ceiling or a hold), STOP for Captain/human disposition instead of scheduling another Step 9 pass.');
      expect(finish, host).toContain("Returning here or handing off never resets prior review history, cumulative cost/budget, or Step 9's convergence gate.");
    }

    // Exercise the actual plan + dispatch after round-2 fixes, then the scope-drift refusal, under EVERY review_scope mode.
    for (const scope of ['frozen', 'diff-plus-blocking', 'all'] as const) {
      const fx = makeRepo(`scope-${scope}`);
      fx.git(fx.dir, 'checkout', '-q', 'main');
      fs.mkdirSync(path.join(fx.dir, '.gstack'), { recursive: true });
      fs.writeFileSync(
        path.join(fx.dir, '.gstack', 'ship-policy.json'),
        JSON.stringify({ min_gstack_version: '1.91.256.0', review_scope: scope }, null, 2) + '\n',
      );
      fx.git(fx.dir, 'add', '.gstack/ship-policy.json');
      fx.git(fx.dir, 'commit', '-qm', `policy: review_scope ${scope}`);
      fx.git(fx.dir, 'push', '-q', 'origin', 'main');
      fx.git(fx.dir, 'checkout', '-q', 'feat');
      fx.git(fx.dir, 'merge', '-q', 'main', '--no-edit');

      expect(fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(fx.ext, 'p1'), '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(0);
      fx.logRow('review', { pass: 1, cycles: 1, review_scope: scope, status: 'issues_found', findings: [{ fingerprint: 'src/a.ts:1:r1', severity: 'CRITICAL', action: 'fixed', blocking: true }] });
      const h2 = fx.commitFile('src/a.ts', 'export const a = 2;\n', 'fix: round 1');

      expect(fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(fx.ext, 'p2'), '--pass', 'p2', '--', '--gate-tagged', '0', '--prior-rounds', '1', '--prior-full', '1']).status).toBe(0);
      fx.logRow('review', { pass: 2, cycles: 2, review_scope: scope, status: 'issues_found', findings: [{ fingerprint: 'src/a.ts:1:r2', severity: 'CRITICAL', action: 'fixed', blocking: true }] });
      fx.commitFile('src/a.ts', 'export const a = 3;\n', 'fix: round 2');

      const planAfterR2 = fx.run('gstack-review-plan', ['--base', 'main', '--pass', '2', '--last', 'full', '--fixed-blocking', '--range-base', h2.head, '--gate-tagged', '0', '--json']);
      expect(planAfterR2.status, String(planAfterR2.stderr)).toBe(0);
      const parsed = JSON.parse(String(planAfterR2.stdout));
      expect(parsed.next.step, scope).toBe('full');
      expect(parsed.dispatches.map((d: { role: string }) => d.role), scope).toContain('red-team');
      expect(parsed.branch_round_cap.blocked, scope).toBe(false);
      expect(String(parsed.next.reason), scope).not.toContain('PR_ROUND_CAP');

      const p3 = fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(fx.ext, 'p3'), '--pass', 'p3', '--', '--gate-tagged', '0']);
      expect(p3.status, scope + String(p3.stdout) + String(p3.stderr)).toBe(0);
      expect(readBranchRoundSummary(fx.dir, fx.env)!.rounds, scope).toBe(3);

      markScopeDrift(fx);
      const p4 = fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(fx.ext, 'p4'), '--pass', 'p4', '--', '--gate-tagged', '0']);
      expect(p4.status, scope).toBe(3);
      expect(String(p4.stdout), scope).toContain('PR_ROUND_CAP:');
      expect(String(p4.stdout), scope).toContain('material_scope_drift');
      expect(fs.existsSync(path.join(fx.ext, 'p4', 'pass-manifest.json')), scope).toBe(false);
    }

    // Clean & notes-only round-2 controls + summary warning (exit 0) vs receipt write fail-closed.
    const notes = makeRepo('notes-only-r2');
    const sinceNotes = new Date(Date.now() - 5_000).toISOString();
    expect(notes.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(notes.ext, 'p1'), '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(0);
    notes.logRow('review', { pass: 1, cycles: 1, status: 'issues_found', findings: [{ fingerprint: 'src/a.ts:1:r1', severity: 'CRITICAL', action: 'fixed', blocking: true }] });
    notes.commitFile('src/a.ts', 'export const a = 2;\n', 'fix: round 1');
    expect(notes.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(notes.ext, 'p2'), '--pass', 'p2', '--', '--gate-tagged', '0', '--prior-rounds', '1', '--prior-full', '1']).status).toBe(0);
    notes.logRow('review', {
      pass: 2, cycles: 1, completed: true, converged: true, status: 'issues_found', issues_found: 0, critical: 0, informational: 1,
      findings: [answeredByReviewer(notes, { fingerprint: 'src/a.ts:1:r1', severity: 'CRITICAL', blocking: true }), { fingerprint: 'src/a.ts:1:note', severity: 'INFORMATIONAL', action: 'noted', blocking: false }],
    });
    // Without a recorded stop, notes-only round 2 is NOT blocked and writes a receipt cleanly.
    expect(unresolvedCapStopAt(notes.dir, notes.env, { head: notes.head() }).blocked).toBe(false);
    const bodyNotesOk = path.join(notes.ext, 'body-notes-ok.md');
    fs.writeFileSync(bodyNotesOk, '## Summary\n\nNotes-only round 2.\n');
    const wrNotesOk = notes.run('gstack-ship-receipt', [
      'write', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', '--run', 'run-notes-ok',
      '--review-loop', JSON.stringify({ passes: 2, blocking_found: 1, deferred: 0, fixed: 1, noted: 1, rounds: 2 }), '--body', bodyNotesOk,
    ]);
    expect(wrNotesOk.status, String(wrNotesOk.stderr)).toBe(0);

    // Properly normalized notes-only round 2 is recorded status='clean' by gstack-review-log -> evidence stays valid.
    expect(readBranchRoundSummary(notes.dir, notes.env)!.evidence.valid).toBe(true);

    // Unnormalized non-clean round 2 (e.g. a note missing blocking:false, kept as status='issues_found' by gstack-review-log)
    // ships while no stop is recorded, but after a dispatch refused for scope drift on that head:
    // summary warns on stderr (REVIEW_CAP_STOP:) and exits 0, while write fails closed (RECEIPT_BLOCKER_OPEN) because buildExactEvidence requires status === 'clean'.
    const unnorm = makeRepo('unnorm-notes-r2');
    const sinceUnnorm = new Date(Date.now() - 5_000).toISOString();
    expect(unnorm.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(unnorm.ext, 'p1'), '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(0);
    unnorm.logRow('review', { pass: 1, cycles: 1, status: 'issues_found', findings: [{ fingerprint: 'src/a.ts:1:r1', severity: 'CRITICAL', action: 'fixed', blocking: true }] });
    unnorm.commitFile('src/a.ts', 'export const a = 2;\n', 'fix: round 1');
    expect(unnorm.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(unnorm.ext, 'p2'), '--pass', 'p2', '--', '--gate-tagged', '0', '--prior-rounds', '1', '--prior-full', '1']).status).toBe(0);
    unnorm.logRow('review', {
      pass: 2, cycles: 1, completed: true, converged: true, status: 'issues_found', issues_found: 0, critical: 0, informational: 1,
      findings: [answeredByReviewer(unnorm, { fingerprint: 'src/a.ts:1:r1', severity: 'CRITICAL', blocking: true }), { fingerprint: 'src/a.ts:1:note', severity: 'INFORMATIONAL', action: 'noted' }],
    });
    expect(readBranchRoundSummary(unnorm.dir, unnorm.env)!.evidence.valid).toBe(false);
    expect(unresolvedCapStopAt(unnorm.dir, unnorm.env, { head: unnorm.head() }).blocked).toBe(false);
    markScopeDrift(unnorm);
    const p3Unnorm = unnorm.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(unnorm.ext, 'p3'), '--pass', 'p3', '--', '--gate-tagged', '0']);
    expect(p3Unnorm.status).not.toBe(0);
    expect(String(p3Unnorm.stdout) + String(p3Unnorm.stderr)).toContain('PR_ROUND_CAP:');
    expect(String(p3Unnorm.stdout) + String(p3Unnorm.stderr)).toContain('material_scope_drift');
    const sumUnnorm = unnorm.run('gstack-review-scope', ['summary', '--no-ledger', '--since', sinceUnnorm]);
    expect(sumUnnorm.status, String(sumUnnorm.stderr)).toBe(0);
    expect(String(sumUnnorm.stderr)).toContain('REVIEW_CAP_STOP:');
    expect(unresolvedCapStopAt(unnorm.dir, unnorm.env, { head: unnorm.head() }).blocked).toBe(true);
    const bodyUnnormBlocked = path.join(unnorm.ext, 'body-unnorm-blocked.md');
    fs.writeFileSync(bodyUnnormBlocked, '## Summary\n\nRefused dispatch on non-clean head.\n');
    const wrUnnormBlocked = unnorm.run('gstack-ship-receipt', [
      'write', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', '--run', 'run-unnorm-blocked',
      '--review-loop', JSON.stringify({ passes: 2, blocking_found: 1, deferred: 0, fixed: 1, noted: 1, rounds: 2 }), '--body', bodyUnnormBlocked,
    ]);
    expect(wrUnnormBlocked.status).not.toBe(0);
    expect(String(wrUnnormBlocked.stderr)).toContain('RECEIPT_BLOCKER_OPEN');
  }, 240_000);
});
