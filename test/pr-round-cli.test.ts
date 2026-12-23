/**
 * GST-2673 CLI seams: gstack-review-plan --prior-rounds / --round-grant, gstack-approvals round-grant, and
 * gstack-ship-receipt history / stub over a PR body file.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { withRecordedReview } from './helpers/recorded-review-fixture';
import { answerClaims } from './helpers/reviewer-answer';

const BIN = (n: string) => path.join(import.meta.dir, '..', 'bin', n);
const dirs: string[] = [];
afterEach(() => { while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true }); });
const tmp = (p: string) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); dirs.push(d); return d; };

function repo() {
  const dir = tmp('pr-rounds-'), state = tmp('pr-rounds-state-');
  const git = (...a: string[]) => spawnSync('git', a, { cwd: dir, encoding: 'utf8', timeout: 10_000 });
  git('init', '-q', '-b', 'main'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't'); git('config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(dir, 'README.md'), '# x\n'); git('add', '.'); git('commit', '-qm', 'base');
  git('checkout', '-qb', 'feat');
  fs.mkdirSync(path.join(dir, 'src')); fs.writeFileSync(path.join(dir, 'src', 'a.ts'), 'export const a = 1;\n'); git('add', '.'); git('commit', '-qm', 'feat');
  const env = { ...process.env, GSTACK_STATE_ROOT: state, GSTACK_APPROVALS_MIRROR: '0', GSTACK_CAPY: '' };
  const run = (bin: string, args: string[]) => {
    return withRecordedReview({ root: state, env }, bin, args, {}, dir, () => spawnSync(BIN(bin), args, { cwd: dir, encoding: 'utf8', timeout: 60_000, env }));
  };
  return { dir, head: git('rev-parse', 'HEAD').stdout.trim(), run };
}

describe('gstack-review-plan with the PR round count', () => {
  test('two or a hundred prior full rounds plan the same full pass; --round-grant is refused (GST-3562 part 4)', () => {
    const r = repo();
    for (const n of ['2', '100']) {
      const p = r.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--prior-rounds', n, '--prior-full', n, '--pr', '5']);
      expect(p.status).toBe(0);
      expect(p.stdout).toMatch(new RegExp(`REVIEW_PLAN: class=\\S+ pass=1 pr_rounds=${n} next=full `));
      expect(p.stdout).not.toContain('PR_ROUND_CAP');
      expect(p.stdout).toMatch(/^DISPATCH: /m);
    }
    expect(r.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--prior-rounds', '2', '--prior-full', '2', '--pr', '5', '--round-grant', 'a-0123456789ab']).status).toBe(2);
    expect(r.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--prior-full', 'x']).status).toBe(2);
  });

});

describe('round grants are gone (GST-3562 part 4)', () => {
  test('round-grant is refused for every caller, and add refuses the scope', () => {
    const r = repo();
    expect(r.run('gstack-approvals', ['round-grant', '--pr', '5', '--head', r.head, '--kind', 'extra-round', '--reason', 'x', '--by', 'gstack']).status).toBe(2);
    expect(r.run('gstack-approvals', ['round-grant', '--pr', '5', '--head', r.head, '--kind', 'more', '--reason', 'x', '--by', 'lane']).status).toBe(2);
    expect(r.run('gstack-approvals', ['add', '--ask', 'a', '--words', 'w', '--by', 'b', '--scope', `review_round_grant ${r.head} pr=5 kind=extra-round`]).status).toBe(2);
  });
});

// Value: protects=gstack's own names stay refused while a GStack-named crew rules; fails_when=rule refuses
//   --by "GStack Minder (GSTA-36)" or takes gstack's own name; seam=bin/gstack-approvals rule|rulings, lib/approval-record.ts buildRow, lib/ruled-notes.ts
describe('GST-3246: GStack-named crews', () => {
  test('rule takes --by "GStack Minder (GSTA-36)" and rulings lists it, while gstack\'s own names stay refused', () => {
    const r = repo();
    const rule = (by: string) => r.run('gstack-approvals', ['rule', '--finding', 'src/a.ts:1:correctness', '--head', r.head, '--reason', 'ships as a disclosed note', '--words', 'note it', '--by', by]);
    for (const by of ['gstack', 'gstack no-stop default (K1)', 'GStack No-stop default (K1)', 'GStack No-Stop Default (K1)', 'gstack ship lane', 'GStack ship lane', 'GSTACK Minder']) expect(rule(by).status).toBe(2);
    const ok = rule('GStack Minder (GSTA-36)');
    expect([ok.status, ok.stderr]).toEqual([0, 'RULING_NOT_MATCHED: no open finding here has the id you gave (src/a.ts:1:correctness), so this ruling closes nothing yet\n']);
    expect(r.run('gstack-approvals', ['rulings']).stdout).toContain('ruled by GStack Minder (GSTA-36) at ');
  });
});

describe('gstack-ship-receipt history and stub', () => {
  test('history prints the rounds, the flags Step 9 passes and the route; a stub counts until the run writes its receipt', () => {
    const r = repo();
    const loop = { passes: 1, blocking_found: 0, deferred: 0, rounds: 1 };
    const body = path.join(r.dir, 'body.md');
    fs.writeFileSync(body, '## Summary\nprose\n\n```gstack-ship-receipt\n' + JSON.stringify({ schema_version: 1, head: 'a'.repeat(40), run: 'r1', review_loop: loop }) + '\n```\n');
    const h = r.run('gstack-ship-receipt', ['history', '--body', body, '--pr', '5']);
    expect(h.status).toBe(0);
    expect(h.stdout).toMatch(/^PR_REVIEW_HISTORY: pr=#5 rounds=1 full=1 /m);
    expect(h.stdout).toContain('PR_REVIEW_FLAGS: --prior-rounds 1 --prior-full 1\n');
    expect(h.stdout).toMatch(/^PR_REVIEW_ROUTE: full \(the PR has 1 prior full review round .*this head gets a fresh full review/m);
    expect(h.stdout).not.toMatch(/drift|recheck_blocked/);
    const s = r.run('gstack-ship-receipt', ['stub', '--body', body, '--run', 'r2', '--review-loop', JSON.stringify({ ...loop, fix_checks: 1, rounds: 2 })]);
    expect(s.stdout).toContain('RUN_STUB: run=r2 status=started rounds=1');
    const after = r.run('gstack-ship-receipt', ['history', '--body', body, '--pr', '5']).stdout;
    expect(after).toContain('PR_REVIEW_FLAGS: --prior-rounds 2 --prior-full 2\n');
    expect(after).toMatch(/^PR_REVIEW_ROUTE: full \(the PR has 2 prior full review rounds .*no round limit\); this head gets a fresh full review\)$/m);
    expect(fs.readFileSync(body, 'utf8').startsWith('## Summary\nprose\n')).toBe(true);
    expect(r.run('gstack-ship-receipt', ['stub', '--body', body]).status).toBe(2);
  });

  test('an unreadable PR body prints source=unavailable and its fix', () => {
    const r = repo();
    const h = r.run('gstack-ship-receipt', ['history', '--body', path.join(r.dir, 'missing.md')]);
    expect(h.status).toBe(1);
    expect(h.stdout).toContain('source=unavailable');
    expect(h.stderr).toContain('fix:');
  });
});

describe('gstack-ship-receipt stop preserves review_loop rounds in history', () => {
  function repoWithOrigin() {
    const bare = tmp('pr-rounds-bare-'), dir = tmp('pr-rounds-stop-'), state = tmp('pr-rounds-stop-state-');
    const git = (cwd: string, ...a: string[]) => spawnSync('git', a, { cwd, encoding: 'utf8', timeout: 10_000 });
    git(bare, 'init', '-q', '--bare', '-b', 'main');
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 't@t');
    git(dir, 'config', 'user.name', 't');
    git(dir, 'config', 'commit.gpgsign', 'false');
    git(dir, 'remote', 'add', 'origin', bare);
    fs.writeFileSync(path.join(dir, 'README.md'), '# x\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'base');
    git(dir, 'push', '-q', '-u', 'origin', 'main');
    git(dir, 'checkout', '-qb', 'feat');
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, 'src', 'a.ts'), 'export const a = 1;\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'feat: initial');
    const env = { ...process.env, GSTACK_STATE_ROOT: state, GSTACK_APPROVALS_MIRROR: '0', GSTACK_CAPY: '' };
    const run = (bin: string, args: string[], extraEnv: Record<string, string> = {}) =>
      withRecordedReview({ root: state, env }, bin, args, extraEnv, dir, () => spawnSync(BIN(bin), args, { cwd: dir, encoding: 'utf8', timeout: 60_000, env: { ...env, ...extraEnv } }));
    const commitFile = (rel: string, content: string, msg: string) => {
      fs.writeFileSync(path.join(dir, rel), content);
      git(dir, 'add', '.');
      git(dir, 'commit', '-qm', msg);
      return git(dir, 'rev-parse', 'HEAD').stdout.trim();
    };
    const logRow = (skill: string, row: Record<string, unknown>) => {
      answerClaims({ work: dir, env }, row.findings);
      const start = run('gstack-review-log', ['--start', skill]);
      expect(start.status, start.stderr).toBe(0);
      const finished = run('gstack-review-log', [JSON.stringify({ skill, timestamp: new Date().toISOString(), via: 'ship', completed: true, converged: false, status: 'issues_found', issues_found: 1, critical: 1, informational: 0, ...row }), '--finish', start.stdout.trim()]);
      expect(finished.status, finished.stderr).toBe(0);
    };
    return { dir, state, run, commitFile, logRow, head: () => git(dir, 'rev-parse', 'HEAD').stdout.trim() };
  }

  // Value: protects=stop without prior stub preserves exact rounds/full and routes to a full review;
  //   fails_when=gstack-ship-receipt stop drops review_loop counts so history resets to rounds=0 / first; seam=bin/gstack-ship-receipt stop|history
  test('stop without prior stub preserves all 3 rounds and yields PR_REVIEW_ROUTE: full', () => {
    const r = repoWithOrigin();
    const since = new Date(Date.now() - 60_000).toISOString();
    r.logRow('review', { pass: 1, review_scope: 'frozen', findings: [{ fingerprint: 'src/a.ts:1:correctness', severity: 'CRITICAL', action: 'fixed', blocking: true }] });
    r.commitFile('src/a.ts', 'export const a = 2;\n', 'fix: round 1');
    r.logRow('review', { pass: 2, review_scope: 'frozen', findings: [{ fingerprint: 'src/a.ts:1:correctness', severity: 'CRITICAL', action: 'fixed', blocking: true }] });
    r.commitFile('src/a.ts', 'export const a = 3;\n', 'fix: round 2');
    r.logRow('review', { pass: 3, review_scope: 'frozen', findings: [{ fingerprint: 'src/a.ts:1:correctness', severity: 'CRITICAL', action: 'open', blocking: true }] });

    const body = path.join(r.dir, 'body.md');
    fs.writeFileSync(body, '## Summary\n\nChange.\n');
    const stopped = r.run('gstack-ship-receipt', ['stop', '--body', body, '--run', 'run-stop-only', '--since', since]);
    expect(stopped.status, stopped.stderr).toBe(0);
    expect(stopped.stdout).toContain('STOP_RECORD: run=run-stop-only head=' + r.head());

    const hist = r.run('gstack-ship-receipt', ['history', '--body', body, '--pr', '195']);
    expect(hist.status, hist.stderr).toBe(0);
    expect(hist.stdout).toMatch(/^PR_REVIEW_HISTORY: pr=#195 rounds=3 full=3 scoped=0 fix_checks=0 rechecks=0 runs=0 stubs=1 /m);
    expect(hist.stdout).toContain('PR_REVIEW_FLAGS: --prior-rounds 3 --prior-full 3\n');
    expect(hist.stdout).toMatch(/^PR_REVIEW_ROUTE: full \(/m);
  }, 120_000);

  // Value: protects=stub + stop on the same run never double-counts rounds;
  //   fails_when=both the started stub and the stop marker add their review_loop counts; seam=bin/gstack-ship-receipt stub|stop|history
  test('stub + stop on the same run does not double-count', () => {
    const r = repoWithOrigin();
    const since = new Date(Date.now() - 60_000).toISOString();
    const body = path.join(r.dir, 'body.md');
    fs.writeFileSync(body, '## Summary\n\nChange.\n');

    r.logRow('review', { pass: 1, review_scope: 'frozen', findings: [{ fingerprint: 'src/a.ts:1:correctness', severity: 'CRITICAL', action: 'fixed', blocking: true }] });
    const stub1 = r.run('gstack-ship-receipt', ['stub', '--body', body, '--run', 'run-both', '--review-loop', JSON.stringify({ passes: 1, blocking_found: 1, deferred: 0, rounds: 1 })]);
    expect(stub1.status, stub1.stderr).toBe(0);

    r.commitFile('src/a.ts', 'export const a = 2;\n', 'fix: round 1');
    r.logRow('review', { pass: 2, review_scope: 'frozen', findings: [{ fingerprint: 'src/a.ts:1:correctness', severity: 'CRITICAL', action: 'open', blocking: true }] });
    const stub2 = r.run('gstack-ship-receipt', ['stub', '--body', body, '--run', 'run-both', '--review-loop', JSON.stringify({ passes: 2, blocking_found: 2, deferred: 0, rounds: 2 })]);
    expect(stub2.status, stub2.stderr).toBe(0);

    const stopped = r.run('gstack-ship-receipt', ['stop', '--body', body, '--run', 'run-both', '--since', since]);
    expect(stopped.status, stopped.stderr).toBe(0);

    const hist = r.run('gstack-ship-receipt', ['history', '--body', body, '--pr', '196']);
    expect(hist.status, hist.stderr).toBe(0);
    expect(hist.stdout).toMatch(/^PR_REVIEW_HISTORY: pr=#196 rounds=2 full=2 scoped=0 fix_checks=0 rechecks=0 runs=0 stubs=1 /m);
    expect(hist.stdout).toContain('PR_REVIEW_FLAGS: --prior-rounds 2 --prior-full 2\n');
    expect(hist.stdout).toMatch(/^PR_REVIEW_ROUTE: full \(/m);
  }, 120_000);

  // Value: protects=0-round pre-review stop stays at 0 rounds and first route;
  //   fails_when=a pre-review stop on a non-review reader inflates rounds or stubs; seam=bin/gstack-ship-receipt stop|history
  test('stop on a 0-round pre-review stop stays at 0 rounds and PR_REVIEW_ROUTE: first', () => {
    const r = repoWithOrigin();
    const since = new Date(Date.now() - 60_000).toISOString();
    r.logRow('adversarial-review', { findings: [{ fingerprint: 'src/a.ts:1:adversarial', severity: 'CRITICAL', action: 'open', blocking: true }] });

    const body = path.join(r.dir, 'body.md');
    fs.writeFileSync(body, '## Summary\n\nChange.\n');
    const stopped = r.run('gstack-ship-receipt', ['stop', '--body', body, '--run', 'run-pre-review', '--since', since]);
    expect(stopped.status, stopped.stderr).toBe(0);

    const hist = r.run('gstack-ship-receipt', ['history', '--body', body, '--pr', '197']);
    expect(hist.status, hist.stderr).toBe(0);
    expect(hist.stdout).toMatch(/^PR_REVIEW_HISTORY: pr=#197 rounds=0 full=0 scoped=0 fix_checks=0 rechecks=0 runs=0 stubs=0 /m);
    expect(hist.stdout).toContain('PR_REVIEW_FLAGS: --prior-rounds 0 --prior-full 0\n');
    expect(hist.stdout).toMatch(/^PR_REVIEW_ROUTE: first \(/m);
  }, 120_000);

  // Value: protects=a subsequent new --run write preserves earlier stopped rounds across both in-place and fresh body files;
  //   fails_when=write drops the prior stop entry or resets prior rounds; seam=bin/gstack-ship-receipt stop|write|history
  test('subsequent new --run write preserves the stopped run rounds cleanly', () => {
    const r = repoWithOrigin();
    const since = new Date(Date.now() - 60_000).toISOString();
    r.logRow('review', { pass: 1, review_scope: 'frozen', findings: [{ fingerprint: 'src/a.ts:1:correctness', severity: 'CRITICAL', action: 'fixed', blocking: true }] });
    r.commitFile('src/a.ts', 'export const a = 2;\n', 'fix: round 1');
    r.logRow('review', { pass: 2, review_scope: 'frozen', findings: [{ fingerprint: 'src/a.ts:1:correctness', severity: 'CRITICAL', action: 'open', blocking: true }] });

    const body = path.join(r.dir, 'body.md');
    fs.writeFileSync(body, '## Summary\n\nInitial change.\n');
    const stopped = r.run('gstack-ship-receipt', ['stop', '--body', body, '--run', 'run-first', '--since', since]);
    expect(stopped.status, stopped.stderr).toBe(0);

    // Move to a new commit, log its clean re-review, and write a receipt under a new --run id against a fresh body with live PR body via gh stub.
    r.commitFile('src/a.ts', 'export const a = 3;\n', 'fix: after stop');
    r.logRow('review', { pass: 3, review_scope: 'frozen', status: 'clean', converged: true, issues_found: 0, critical: 0, findings: [{ fingerprint: 'src/a.ts:1:correctness', severity: 'CRITICAL', blocking: true, status: 'verified_closed', evidence: { reproducer_type: 'trace_or_diff_proof', reproducer_ref: 'src/a.ts:1', verification_receipt: 'adversarial-native: read the fixed line' } }] });
    const ghStubDir = tmp('pr-rounds-gh-');
    const liveJson = path.join(ghStubDir, 'live.json');
    fs.writeFileSync(liveJson, JSON.stringify({ body: fs.readFileSync(body, 'utf8') }));
    fs.writeFileSync(path.join(ghStubDir, 'gh'), '#!/bin/sh\nif [ "$1" = pr ] && [ "$2" = view ]; then cat ' + JSON.stringify(liveJson) + '; exit 0; fi\nexit 0\n', { mode: 0o755 });

    const freshBody = path.join(r.dir, 'fresh-body.md');
    fs.writeFileSync(freshBody, '## Summary\n\nFollow-up change.\n');
    const written = r.run(
      'gstack-ship-receipt',
      ['write', '--pr', '198', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', '--run', 'run-second', '--review-loop', JSON.stringify({ passes: 1, blocking_found: 0, deferred: 0, rounds: 1 }), '--body', freshBody],
      { PATH: ghStubDir + path.delimiter + (process.env.PATH ?? '') },
    );
    expect(written.status, written.stderr).toBe(0);

    const hist = r.run('gstack-ship-receipt', ['history', '--body', freshBody, '--pr', '198']);
    expect(hist.status, hist.stderr).toBe(0);
    expect(hist.stdout).toMatch(/^PR_REVIEW_HISTORY: pr=#198 rounds=3 full=3 scoped=0 fix_checks=0 rechecks=0 runs=1 stubs=1 /m);
    expect(hist.stdout).toContain('PR_REVIEW_FLAGS: --prior-rounds 3 --prior-full 3\n');
    expect(hist.stdout).toMatch(/^PR_REVIEW_ROUTE: full \(/m);
  }, 120_000);

  // Value: protects=cmdStop refuses malformed --since values instead of dropping the lower bound and attributing earlier runs' rounds;
  //   fails_when=cmdStop accepts an unparseable --since string; seam=bin/gstack-ship-receipt
  test('stop rejects an invalid --since timestamp without modifying the PR body', () => {
    const r = repo();
    const body = path.join(r.dir, 'body.md');
    fs.writeFileSync(body, '## Summary\n\nInitial change.\n');
    for (const badSince of ['not-a-date', '2026-12-13T10:00:00']) {
      const bad = r.run('gstack-ship-receipt', ['stop', '--body', body, '--run', 'run-bad-since', '--since', badSince]);
      expect(bad.status, badSince).toBe(2);
      expect(bad.stderr, badSince).toContain('--since must be a valid ISO-8601 timestamp');
    }
    expect(fs.readFileSync(body, 'utf8')).toBe('## Summary\n\nInitial change.\n');
  }, 60_000);
});

describe('a scoped re-check is advice only (G1)', () => {
  test('carry refuses --recheck: no re-check record carries a receipt', () => {
    const r = repo();
    const body = path.join(r.dir, 'body.md');
    fs.writeFileSync(body, '## Summary\n');
    const c = r.run('gstack-ship-receipt', ['carry', '--body', body, '--recheck', path.join(r.dir, 'r.json')]);
    expect(c.status).toBe(3);
    expect(c.stderr).toContain('--recheck is gone: a scoped re-check is advice only and never carries a receipt');
    expect(fs.readFileSync(body, 'utf8')).toBe('## Summary\n');
  });
});
