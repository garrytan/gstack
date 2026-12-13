/**
 * GST-2673 CLI seams: gstack-review-plan --prior-rounds / --round-grant, gstack-approvals round-grant, and
 * gstack-ship-receipt history / stub over a PR body file.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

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
  const run = (bin: string, args: string[]) => spawnSync(BIN(bin), args, { cwd: dir, encoding: 'utf8', timeout: 60_000, env });
  return { dir, head: git('rev-parse', 'HEAD').stdout.trim(), run };
}

describe('gstack-review-plan with the PR round count', () => {
  test('two prior full rounds plan one read-only full review of HEAD; --round-grant is refused (GST-3562 part 4)', () => {
    const r = repo();
    const ro = r.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--prior-rounds', '2', '--prior-full', '2', '--pr', '5']);
    expect(ro.status).toBe(0);
    expect(ro.stdout).toMatch(/REVIEW_PLAN: class=\S+ pass=1 pr_rounds=2 next=full /);
    expect(ro.stdout).toContain('read-only final review (R51)');
    expect(ro.stdout).not.toContain('for the owner');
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
    expect([ok.status, ok.stderr]).toEqual([0, '']);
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
    expect(h.stdout).toMatch(/^PR_REVIEW_HISTORY: pr=#5 rounds=1 cap=2 full=1 /m);
    expect(h.stdout).toContain('PR_REVIEW_FLAGS: --prior-rounds 1 --prior-full 1\n');
    expect(h.stdout).toMatch(/^PR_REVIEW_ROUTE: final \(the PR had 1 full review round; this head gets a fresh full review/m);
    expect(h.stdout).not.toMatch(/drift|recheck_blocked/);
    const s = r.run('gstack-ship-receipt', ['stub', '--body', body, '--run', 'r2', '--review-loop', JSON.stringify({ ...loop, fix_checks: 1, rounds: 2 })]);
    expect(s.stdout).toContain('RUN_STUB: run=r2 status=started rounds=1');
    const after = r.run('gstack-ship-receipt', ['history', '--body', body, '--pr', '5']).stdout;
    expect(after).toContain('PR_REVIEW_FLAGS: --prior-rounds 2 --prior-full 2\n');
    expect(after).toMatch(/^PR_REVIEW_ROUTE: read-only \(.*no fix round/m);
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

  // Value: protects=a previously issued non-platform, non-base_red gate receipt missing review_loop holds fail-closed
  //   with exit 3, PR_REVIEW_HISTORY_UNCOUNTED, uncounted=1, no PR_REVIEW_FLAGS:, and survives a same-run rewrite with
  //   receipt_sha256 plus preserved voided audit rows; fails_when=history resets to first or a rewrite erases the uncounted receipt;
  //   seam=bin/gstack-ship-receipt history|write, lib/ship-receipt.ts, lib/pr-review-history.ts
  test('missing-review_loop gate receipt holds fail-closed (exit 3) across history, --json, and same-run rewrite while preserving receipt_sha256 and voided rows', () => {
    const r = repo();
    const body = path.join(r.dir, 'body.md');
    const priorReceipt = {
      schema_version: 1,
      head: r.head,
      base: 'main',
      version: '1.0.0',
      run: 'run-legacy',
      review_depth: { depth: 'full', class: 'gate', runtime_lines: 10, rules: 'r', base: 'b', registry: null, gate_scan: { tagged: 0, head: r.head }, reasons: [] },
    };
    const voidedRow = { head: 'b'.repeat(40), run: 'run-legacy', status: 'voided', review_loop: { passes: 1, blocking_found: 0, deferred: 0, rounds: 1 } };
    fs.writeFileSync(
      body,
      '## Summary\n\nChange.\n\n```gstack-ship-receipt\n' + JSON.stringify(priorReceipt, null, 2)
        + '\n```\n\n```gstack-receipt-runs\n' + JSON.stringify(voidedRow) + '\n```\n',
    );

    const h = r.run('gstack-ship-receipt', ['history', '--body', body, '--pr', '42']);
    expect(h.status).toBe(3);
    expect(h.stdout).toMatch(/^PR_REVIEW_HISTORY: pr=#42 rounds=0 cap=2 full=0 .* uncounted=1 /m);
    expect(h.stdout).not.toContain('PR_REVIEW_FLAGS:');
    expect(h.stdout).toMatch(/^PR_REVIEW_ROUTE: held \(/m);
    expect(h.stderr).toContain('PR_REVIEW_HISTORY_UNCOUNTED');
    expect(h.stderr).toContain('crew/docs/troubleshooting.md#pr-review-history-uncounted');

    const hj = r.run('gstack-ship-receipt', ['history', '--body', body, '--pr', '42', '--json']);
    expect(hj.status).toBe(3);
    const parsed = JSON.parse(hj.stdout);
    expect(parsed).toMatchObject({ pr: '42', rounds: 0, uncounted: 1, malformed: 0, code: 'PR_REVIEW_HISTORY_UNCOUNTED', route: { route: 'held' } });

    const w = r.run('gstack-ship-receipt', [
      'write', '--pr', '42', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended',
      '--run', 'run-legacy', '--review-loop', JSON.stringify({ passes: 1, blocking_found: 0, deferred: 0, rounds: 1 }), '--body', body,
    ]);
    expect(w.status, w.stderr).toBe(0);
    const updatedBody = fs.readFileSync(body, 'utf8');
    expect(updatedBody).toContain('"status":"voided"');
    expect(updatedBody).toMatch(/"receipt_sha256":"[0-9a-f]{64}"/);

    const afterRewrite = r.run('gstack-ship-receipt', ['history', '--body', body, '--pr', '42']);
    expect(afterRewrite.status).toBe(3);
    expect(afterRewrite.stdout).toMatch(/^PR_REVIEW_HISTORY: pr=#42 rounds=1 cap=2 full=1 .* uncounted=1 /m);
    expect(afterRewrite.stdout).not.toContain('PR_REVIEW_FLAGS:');
    expect(afterRewrite.stdout).toMatch(/^PR_REVIEW_ROUTE: held \(/m);

    const platBody = path.join(r.dir, 'plat.md');
    fs.writeFileSync(platBody, '## Summary\n\n```gstack-ship-receipt\n' + JSON.stringify({ schema_version: 1, head: r.head, run: 'r-plat', review_depth: { depth: 'platform' } }) + '\n```\n');
    const hp = r.run('gstack-ship-receipt', ['history', '--body', platBody, '--pr', '43']);
    expect(hp.status, hp.stderr).toBe(0);
    expect(hp.stdout).toContain(' uncounted=0 ');
    expect(hp.stdout).toContain('PR_REVIEW_FLAGS: --prior-rounds 0 --prior-full 0\n');
    expect(hp.stdout).toMatch(/^PR_REVIEW_ROUTE: first \(/m);

    const redBody = path.join(r.dir, 'red.md');
    fs.writeFileSync(redBody, '## Summary\n\n```gstack-ship-receipt\n' + JSON.stringify({ schema_version: 1, head: r.head, run: 'r-red', base_red: { base: '9'.repeat(40), lane: 'free', cases: ['test/x.test.ts'], files: ['test/x.test.ts'], expires_at: '2026-12-31T00:00:00Z' } }) + '\n```\n');
    const hr = r.run('gstack-ship-receipt', ['history', '--body', redBody, '--pr', '44']);
    expect(hr.status, hr.stderr).toBe(0);
    expect(hr.stdout).toContain(' uncounted=0 ');
    expect(hr.stdout).toContain('PR_REVIEW_FLAGS: --prior-rounds 0 --prior-full 0\n');
    expect(hr.stdout).toMatch(/^PR_REVIEW_ROUTE: first \(/m);
  }, 120_000);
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
      spawnSync(BIN(bin), args, { cwd: dir, encoding: 'utf8', timeout: 60_000, env: { ...env, ...extraEnv } });
    const commitFile = (rel: string, content: string, msg: string) => {
      fs.writeFileSync(path.join(dir, rel), content);
      git(dir, 'add', '.');
      git(dir, 'commit', '-qm', msg);
      return git(dir, 'rev-parse', 'HEAD').stdout.trim();
    };
    const logRow = (skill: string, row: Record<string, unknown>) => {
      const start = run('gstack-review-log', ['--start', skill]);
      expect(start.status, start.stderr).toBe(0);
      const finished = run('gstack-review-log', [JSON.stringify({ skill, timestamp: new Date().toISOString(), via: 'ship', completed: true, converged: false, status: 'issues_found', issues_found: 1, critical: 1, informational: 0, ...row }), '--finish', start.stdout.trim()]);
      expect(finished.status, finished.stderr).toBe(0);
    };
    return { dir, state, run, commitFile, logRow, head: () => git(dir, 'rev-parse', 'HEAD').stdout.trim() };
  }

  // Value: protects=stop without prior stub preserves exact rounds/full and routes to read-only;
  //   fails_when=gstack-ship-receipt stop drops review_loop counts so history resets to rounds=0 / first; seam=bin/gstack-ship-receipt stop|history
  test('stop without prior stub preserves 2 fix rounds + 1 read-only pass and yields PR_REVIEW_ROUTE: read-only', () => {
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
    expect(hist.stdout).toMatch(/^PR_REVIEW_HISTORY: pr=#195 rounds=3 cap=2 full=3 scoped=0 fix_checks=0 rechecks=0 runs=0 stubs=1 /m);
    expect(hist.stdout).toContain('PR_REVIEW_FLAGS: --prior-rounds 3 --prior-full 3\n');
    expect(hist.stdout).toMatch(/^PR_REVIEW_ROUTE: read-only \(/m);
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
    expect(hist.stdout).toMatch(/^PR_REVIEW_HISTORY: pr=#196 rounds=2 cap=2 full=2 scoped=0 fix_checks=0 rechecks=0 runs=0 stubs=1 /m);
    expect(hist.stdout).toContain('PR_REVIEW_FLAGS: --prior-rounds 2 --prior-full 2\n');
    expect(hist.stdout).toMatch(/^PR_REVIEW_ROUTE: read-only \(/m);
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
    expect(hist.stdout).toMatch(/^PR_REVIEW_HISTORY: pr=#197 rounds=0 cap=2 full=0 scoped=0 fix_checks=0 rechecks=0 runs=0 stubs=0 /m);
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

    // Move to a new commit and write a receipt under a new --run id against a fresh body with live PR body via gh stub.
    r.commitFile('src/a.ts', 'export const a = 3;\n', 'fix: after stop');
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
    expect(hist.stdout).toMatch(/^PR_REVIEW_HISTORY: pr=#198 rounds=3 cap=2 full=3 scoped=0 fix_checks=0 rechecks=0 runs=1 stubs=1 /m);
    expect(hist.stdout).toContain('PR_REVIEW_FLAGS: --prior-rounds 3 --prior-full 3\n');
    expect(hist.stdout).toMatch(/^PR_REVIEW_ROUTE: read-only \(/m);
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
