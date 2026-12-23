/**
 * What still holds a review after any number of rounds (a user's limit, a rejection, an open finding,
 * a permanent stop, an unreadable record), and /gstack-ship guidance for open runs and ruled edits.
 *
 * Uses isolated temporary git repositories and GSTACK_STATE_ROOT directories
 * with real bin/ executables (no mocked CLI output, no --gate-tagged override).
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CAPY_RESULT_CODES } from '../lib/result-codes-capy';
import { branchRoundsPath, evaluateDispatchGate, readBranchRoundSummary, reconcileExternalPrHistoryFromBody, recordCapRefusal } from '../lib/branch-review-rounds';
import { placeRunEntry, prExternalPriorRounds, priorMarker, runStub } from '../lib/pr-review-history';
import { changeRunRecord } from '../lib/ship-run-record';
import { convergenceStatePath } from '../lib/review-convergence-approvals';
import { checkSpendCeilings } from '../lib/review-convergence-bridge';
import { EXIT } from '../lib/headless-artifacts';
import { locate as locateApprovals } from '../lib/approval-record';
import { withRecordedReview } from './helpers/recorded-review-fixture';

const REPO_ROOT = path.resolve(import.meta.dir, '..');
const BIN = (name: string) => path.join(REPO_ROOT, 'bin', name);
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-round-cap-guidance-'));

afterAll(() => {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

function sh(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, timeout = 30_000) {
  const r = spawnSync(cmd, args, { cwd, env, encoding: 'utf8', timeout });
  return { status: r.status ?? -1, stdout: (r.stdout ?? '').trim(), stderr: (r.stderr ?? '').trim() };
}

function runBin(binName: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  return withRecordedReview({ env: env }, binName, args, {}, cwd, () => sh(BIN(binName), args, cwd, env));
}

function cleanEnv(state: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GSTACK_STATE_ROOT: state,
    GSTACK_HOME: state,
    GSTACK_SESSION_KIND: 'interactive',
    GSTACK_CAPY: '0',
    GSTACK_APPROVALS_MIRROR: '0',
    GIT_TERMINAL_PROMPT: '0',
  };
  for (const k of ['GSTACK_LAB', 'GSTACK_CAPY_DEV', 'GSTACK_OBJECTIVE_MAX_COST_USD', 'GSTACK_OBJECTIVE_LIST_COST_USD', 'GSTACK_OBJECTIVE_COST_USD', 'GSTACK_OBJECTIVE_CHARGED_COST_USD', 'GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS']) {
    delete env[k];
  }
  return env;
}

function hashDir(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!fs.existsSync(dir)) return out;
  const walk = (cur: string) => {
    for (const ent of fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(cur, ent.name);
      const rel = path.relative(dir, full);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) out[rel] = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
    }
  };
  walk(dir);
  return out;
}

function logReview(repo: string, env: NodeJS.ProcessEnv, skill: string, payload: Record<string, unknown>) {
  const st = runBin('gstack-review-log', ['--start', skill], repo, env);
  expect(st.status, st.stderr || st.stdout).toBe(0);
  const tok = st.stdout.trim();
  const row = {
    skill,
    via: 'ship',
    review_scope: 'frozen',
    completed: true,
    converged: payload.status === 'clean',
    ...payload,
  };
  const fin = runBin('gstack-review-log', ['--finish', tok, JSON.stringify(row)], repo, env);
  expect(fin.status, fin.stderr || fin.stdout).toBe(0);
}

function buildTwoRoundBaseline(name: string) {
  const root = path.join(TMP_ROOT, name);
  const remote = path.join(root, 'remote.git');
  const repo = path.join(root, 'repo');
  const state = path.join(root, 'state');
  const work = path.join(root, 'work');
  for (const d of [remote, repo, state, work]) fs.mkdirSync(d, { recursive: true });
  const env = cleanEnv(state);

  const git = (args: string[]) => {
    const r = sh('git', args, repo, env);
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
    return r.stdout;
  };
  expect(sh('git', ['init', '--bare', '-b', 'main', remote], root, env).status).toBe(0);
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Test User']);
  git(['config', 'user.email', 'test@example.test']);
  git(['remote', 'add', 'origin', remote]);

  const commit = (files: Record<string, string>, msg: string) => {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(repo, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }
    git(['add', '-A']);
    git(['commit', '-m', msg]);
    return { head: git(['rev-parse', 'HEAD']), tree: git(['rev-parse', 'HEAD^{tree}']) };
  };

  commit({
    'VERSION': '1.0.0\n',
    'CHANGELOG.md': '# Changelog\n\n## 1.0.0\n- Initial\n',
    'README.md': '# Demo\n',
    '.gstack/pregate.json': JSON.stringify({ steps: [{ name: 'noop', command: 'true' }] }) + '\n',
    'src/auth.ts': 'export function checkToken(t: string): boolean { return t.length > 0; }\n',
    'src/billing.ts': 'export function charge(cents: number): number { return cents; }\n',
    'test/app.test.ts': 'export const ok = true;\n',
  }, 'init: baseline');
  git(['push', '-u', 'origin', 'main']);

  git(['checkout', '-b', 'feat/round-cap-guidance']);
  commit({
    'src/auth.ts': "export function checkToken(t: string): boolean { return t.startsWith('tok_') && t.length > 8; }\n",
    'src/billing.ts': 'export function charge(cents: number): number { return cents * 100; }\n',
    'test/app.test.ts': 'export const ok = true; export const v = 1;\n',
  }, 'feat: initial auth and billing change');
  const mb = git(['merge-base', 'origin/main', 'HEAD']);

  // Round 1 (log-only, zero gstack-review-dispatch calls)
  logReview(repo, env, 'review', {
    pass: 1,
    status: 'issues_found',
    findings: [{ fingerprint: 'src/auth.ts:1:r1-len', severity: 'HIGH', action: 'fixed', blocking: true }],
  });

  const h2 = commit({
    'src/auth.ts': "export function checkToken(t: string): boolean { return typeof t === 'string' && t.startsWith('tok_') && t.length > 8; }\n",
    'src/billing.ts': 'export function charge(cents: number): number { return Math.max(0, cents * 100); }\n',
  }, 'fix: round 1\n\nReview-Finding: src/auth.ts:1:r1-len');

  // Round 2 (full + outside voice with 3 blocking findings)
  const r2Findings = [
    { fingerprint: 'src/auth.ts:1:r2-f1', severity: 'HIGH', action: 'open', blocking: true },
    { fingerprint: 'src/billing.ts:1:r2-f2', severity: 'HIGH', action: 'open', blocking: true },
    { fingerprint: 'src/billing.ts:1:r2-f3', severity: 'HIGH', action: 'open', blocking: true },
  ];
  logReview(repo, env, 'review', { pass: 2, status: 'issues_found', findings: r2Findings });
  logReview(repo, env, 'codex-review', { pass: 2, status: 'issues_found', findings: r2Findings });

  // Owner fixes 2 findings + defers 1, commits with Review-Finding trailers -> H3
  const h3 = commit({
    'src/auth.ts': "export function checkToken(t: string): boolean { return typeof t === 'string' && t.startsWith('tok_') && t.length >= 16; }\n",
    'src/billing.ts': 'export function charge(cents: number): number { return Number.isFinite(cents) ? Math.max(0, Math.round(cents * 100)) : 0; }\n',
    'test/app.test.ts': 'export const ok = true; export const v = 2;\n',
  }, 'fix: address round 2 findings\n\nReview-Finding: src/auth.ts:1:r2-f1\nReview-Finding: src/billing.ts:1:r2-f2');

  for (const f of r2Findings) {
    const rr = runBin('gstack-approvals', [
      'rule', '--finding', f.fingerprint, '--head', h3.head,
      '--reason', 'Fixed in commit or deferred by owner',
      '--words', 'Ship with note after fix', '--by', 'Owner', '--owner-ref', 'DEMO-1:msg1',
    ], repo, env);
    expect(rr.status, rr.stderr || rr.stdout).toBe(0);
  }

  // Release commit H4 (VERSION + CHANGELOG + README)
  const h4 = commit({
    'VERSION': '1.0.1\n',
    'CHANGELOG.md': '# Changelog\n\n## 1.0.1\n- Fix auth and billing\n\n## 1.0.0\n- Initial\n',
    'README.md': '# Demo\nUpdated docs.\n',
  }, 'chore: bump version and docs');

  const docsPost = path.join(work, 'docs-post.json');
  fs.writeFileSync(docsPost, JSON.stringify({
    schema_version: 1, base: mb, head: h4.head, staged: [], unstaged: [], untracked: [], hashes: {},
  }));

  return { root, remote, repo, state, work, mb, h2, h3, h4, docsPost, stateHashes: hashDir(state) };
}

function cloneSnapshot(base: ReturnType<typeof buildTwoRoundBaseline>, name: string) {
  const dest = path.join(TMP_ROOT, name);
  fs.rmSync(dest, { recursive: true, force: true });
  fs.cpSync(base.root, dest, { recursive: true });
  const repo = path.join(dest, 'repo');
  const state = path.join(dest, 'state');
  const work = path.join(dest, 'work');
  const env = cleanEnv(state);
  // Keep origin pointing at base.remote so project slug matches baseline state dir byte-identically
  expect(sh('git', ['remote', 'set-url', 'origin', base.remote], repo, env).status).toBe(0);
  expect(hashDir(state)).toEqual(base.stateHashes);
  return { dest, repo, state, work, env, docsPost: path.join(work, 'docs-post.json') };
}

describe('a release commit after two review rounds', () => {
  const baseline = buildTwoRoundBaseline('baseline-two-rounds');

  test('finish sends unreviewed product changes back to a --post-review Step 9', () => {
    const c = cloneSnapshot(baseline, 'clone-A-finish');
    const fin = runBin('gstack-ship-release', [
      'finish', '--base', 'main',
      '--reviewed-tree', baseline.h2.tree,
      '--reviewed-base', baseline.mb,
      '--docs-post', c.docsPost,
      '--no-lanes-approved',
    ], c.repo, c.env);
    expect(fin.status).toBe(3);
    expect(fin.stdout).toContain('ROUTE: ');
    expect(fin.stdout).toContain('behavior=3');
    expect(fin.stdout).toContain('plan that Step 9 with gstack-review-plan --post-review (stage 2.1)');
  }, 60_000);

  test('a third review starts with no approval, and finishing it clears the route', () => {
    const c = cloneSnapshot(baseline, 'clone-third-review');
    const disp = runBin('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(c.work, 'p3'), '--pass', 'p3', '--', '--post-review', '--adversarial-ran',
    ], c.repo, c.env);
    expect(disp.status, disp.stderr || disp.stdout).toBe(0);
    expect(disp.stdout).toContain('NEXT: full');
    logReview(c.repo, c.env, 'review', { pass: 3, status: 'clean', findings: [] });
    const fin = runBin('gstack-ship-release', [
      'finish', '--base', 'main',
      '--reviewed-tree', baseline.h4.tree,
      '--reviewed-base', baseline.mb,
      '--docs-post', c.docsPost,
      '--no-lanes-approved',
    ], c.repo, c.env);
    expect(fin.stdout).toContain(`ROUTE: reviewed=${baseline.h4.tree.slice(0, 12)} current=${baseline.h4.tree.slice(0, 12)} behavior=0`);
  }, 90_000);

  test('a rejected review stays refused after an approval of another commit or by gstack itself', () => {
    const c = cloneSnapshot(baseline, 'clone-rejected');
    for (const [head, by, outcome] of [[baseline.h4.head, 'Owner', 'rejected'], [baseline.h3.head, 'Owner', 'approved'], [baseline.h4.head, 'gstack', 'approved']] as const) {
      expect(runBin('gstack-approvals', [
        'add', '--ask', 'May this review run?', '--scope', `read_only_review ${head}`, '--words', `${outcome} by ${by}`, '--by', by, '--outcome', outcome,
      ], c.repo, c.env).status).toBe(0);
    }
    const plan = runBin('gstack-review-plan', ['--base', 'main', '--post-review', '--adversarial-ran'], c.repo, c.env);
    expect(plan.status).toBe(0);
    expect(plan.stdout).toContain('NEXT: stop (');
    expect(plan.stdout).toContain('Captain rejected read_only_review for this HEAD');
  }, 60_000);

  test('open blockers at the reviewed commit refuse another review and ask for a ruling', () => {
    const c = cloneSnapshot(baseline, 'clone-same-head');
    expect(sh('git', ['reset', '--hard', baseline.h2.head], c.repo, c.env).status).toBe(0);
    fs.rmSync(path.join(c.state, 'projects', 'baseline-two-rounds-remote', 'approvals'), { recursive: true });
    const p = runBin('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(c.work, 'same'), '--pass', 'p3', '--', '--adversarial-ran', '--pass', '2', '--last', 'full', '--fixed-blocking'], c.repo, c.env);
    expect(p.status).toBe(EXIT.refused);
    const hdr = p.stdout.split('\n').find(l => l.startsWith('HUMAN_DISPOSITION_REQUIRED: ')) ?? '';
    expect(hdr).toContain('gstack-approvals rule --finding');
    const post = runBin('gstack-review-plan', ['--base', 'main', '--post-review', '--adversarial-ran'], c.repo, c.env);
    expect(post.stdout).toContain('NEXT: stop (');
    expect(post.stdout).toContain('open blocking findings at this commit need a fix before another review');
  }, 60_000);

  test('a stop recorded with every finding ruled does not hold a later commit', () => {
    const c = cloneSnapshot(baseline, 'clone-soft-stop');
    const body = path.join(c.work, 'pr-body-stop.md');
    fs.writeFileSync(body, '## Summary\n\nTest PR.\n');
    const stop = runBin('gstack-ship-receipt', ['stop', '--body', body, '--run', 'ship-soft-stop-1', '--since', new Date(Date.now() - 300_000).toISOString()], c.repo, c.env);
    expect(stop.status, stop.stderr || stop.stdout).toBe(0);
    fs.appendFileSync(path.join(c.repo, 'src', 'auth.ts'), 'export const later = 1;\n');
    expect(sh('git', ['commit', '-am', 'fix: later commit'], c.repo, c.env).status).toBe(0);
    const plan = runBin('gstack-review-plan', ['--base', 'main', '--post-review', '--adversarial-ran'], c.repo, c.env);
    expect(plan.stdout).toContain('NEXT: full');
  }, 60_000);
});

describe('APPROVAL_RULING_RUN_OPEN stopped-vs-ended guidance alignment', () => {
  test('state=stopped refuses with exit 2 and omits bogus stop fallback while writing nothing; --owner-ref and ended states succeed', () => {
    const root = path.join(TMP_ROOT, 'approvals-run-open');
    const repo = path.join(root, 'repo');
    const state = path.join(root, 'state');
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(state, { recursive: true });
    const env = cleanEnv(state);

    const git = (args: string[]) => {
      const r = sh('git', args, repo, env);
      if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
      return r.stdout;
    };
    git(['init', '-b', 'main']);
    git(['config', 'user.name', 'Test User']);
    git(['config', 'user.email', 'test@example.test']);
    fs.writeFileSync(path.join(repo, 'app.ts'), 'export const x = 1;\n');
    git(['add', '-A']);
    git(['commit', '-m', 'init']);
    git(['checkout', '-b', 'feat/run-open-wording']);
    const head = git(['rev-parse', 'HEAD']);
    const tree = git(['rev-parse', 'HEAD^{tree}']);
    const runFile = path.resolve(repo, git(['rev-parse', '--git-path', 'gstack-ship-run']));
    const now = new Date().toISOString();

    // state=stopped is still open -> exit 2 with APPROVAL_RULING_RUN_OPEN, no contradictory fallback, zero rows written
    fs.writeFileSync(runFile, JSON.stringify({
      v: 1, run: 'ship-stopped-1', state: 'stopped', head, started_at: now, beat_at: now, stop: { head, tree },
    }) + '\n');
    const stoppedRes = runBin('gstack-approvals', [
      'rule', '--finding', 'app.ts:1:correctness', '--head', head,
      '--reason', 'accepted as note', '--words', 'ship with note', '--by', 'Owner',
    ], repo, env);
    expect(stoppedRes.status).toBe(2);
    expect(stoppedRes.stderr).toContain('(APPROVAL_RULING_RUN_OPEN)');
    expect(stoppedRes.stderr).toContain('state stopped');
    expect(stoppedRes.stderr).toContain('--owner-ref');
    expect(stoppedRes.stderr).not.toContain('after the run stops');
    expect(stoppedRes.stderr).not.toContain('after the run ends');

    const beforeList = runBin('gstack-approvals', ['list', '--json'], repo, env);
    expect(beforeList.status).toBe(0);
    expect(JSON.parse(beforeList.stdout).rows).toHaveLength(0);

    // Relaying with --owner-ref while stopped succeeds and records one row
    const relayedRes = runBin('gstack-approvals', [
      'rule', '--finding', 'app.ts:1:relayed', '--head', head,
      '--reason', 'accepted as note', '--words', 'ship with note', '--by', 'Owner',
      '--owner-ref', 'THRD-1:msg-1',
    ], repo, env);
    expect(relayedRes.status, relayedRes.stderr).toBe(0);
    expect(relayedRes.stdout).toContain('APPROVAL_RECORDED:');

    // Negative control: ended states (finished, abandoned) allow recording without --owner-ref
    for (const endedState of ['finished', 'abandoned'] as const) {
      fs.writeFileSync(runFile, JSON.stringify({
        v: 1, run: `ship-${endedState}-1`, state: endedState, head, started_at: now, beat_at: now,
      }) + '\n');
      const okRes = runBin('gstack-approvals', [
        'rule', '--finding', `app.ts:1:${endedState}`, '--head', head,
        '--reason', 'accepted as note', '--words', 'ship with note', '--by', 'Owner',
      ], repo, env);
      expect(okRes.status, okRes.stderr).toBe(0);
      expect(okRes.stdout).toContain('APPROVAL_RECORDED:');
    }

    // Result code catalog fix text omits the bogus fallback too
    expect(CAPY_RESULT_CODES.APPROVAL_RULING_RUN_OPEN.fix).toContain('--owner-ref');
    expect(CAPY_RESULT_CODES.APPROVAL_RULING_RUN_OPEN.fix).not.toContain('after the run stops');
    expect(CAPY_RESULT_CODES.APPROVAL_RULING_RUN_OPEN.fix).not.toContain('after the run ends');
  }, 60_000);
});

describe('RULED_EDIT_REFUSED omits contradictory /gstack-ship restart advice', () => {
  test('mutated bytes after an edit:<path> ruling still refuse with exit 3 and point to docs/ship-policy.md#ruled-edits without restart prose', () => {
    const f = buildTwoRoundBaseline('ruled-edit-refused');
    const env = cleanEnv(f.state);
    const rule = runBin('gstack-approvals', [
      'rule', '--finding', 'edit:src/auth.ts', '--head', f.h4.head,
      '--reason', 'accepted as note', '--words', 'ship with note', '--by', 'Owner',
    ], f.repo, env);
    expect(rule.status, rule.stderr).toBe(0);

    // Mutate src/auth.ts after the ruled head -> RULED_EDIT_REFUSED with EXIT=3
    fs.writeFileSync(path.join(f.repo, 'src', 'auth.ts'), "export function checkToken(t: string): boolean { return typeof t === 'string' && t.startsWith('tok_') && t.length >= 24; }\n");
    expect(sh('git', ['add', '-A'], f.repo, env).status).toBe(0);
    expect(sh('git', ['commit', '-m', 'mutate ruled file'], f.repo, env).status).toBe(0);

    const fin = runBin('gstack-ship-release', [
      'finish', '--base', 'main',
      '--reviewed-tree', f.h2.tree,
      '--reviewed-base', f.mb,
      '--docs-post', f.docsPost,
      '--no-lanes-approved',
    ], f.repo, env);
    expect(fin.status).toBe(3);
    const refusedLine = fin.stdout.split('\n').find(l => l.startsWith('RULED_EDIT_REFUSED:')) ?? '';
    expect(refusedLine).toContain('RULED_EDIT_REFUSED: src/auth.ts');
    expect(refusedLine).toContain('its mode or bytes differ from the ruled head');
    expect(refusedLine).toContain('docs/ship-policy.md#ruled-edits');
    expect(refusedLine).not.toContain('keep the edit and run /gstack-ship again');
    expect(refusedLine).not.toContain('run /gstack-ship again');
  }, 60_000);
});

describe.skipIf(process.platform === 'win32')('what still refuses a review after two rounds', () => {
  function makeRepo(name: string, branch = 'feat/rounds') {
    const root = path.join(TMP_ROOT, name);
    const remote = path.join(root, 'origin.git');
    const repo = path.join(root, 'repo');
    const state = path.join(root, 'state');
    const work = path.join(root, 'work');
    for (const d of [remote, repo, state, work]) fs.mkdirSync(d, { recursive: true });
    const env = cleanEnv(state);

    const git = (args: string[]) => {
      const r = sh('git', args, repo, env);
      if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
      return r.stdout;
    };
    expect(sh('git', ['init', '--bare', '-b', 'main', remote], root, env).status).toBe(0);
    git(['init', '-b', 'main']);
    git(['config', 'user.name', 'Test Engineer']);
    git(['config', 'user.email', 'test@example.test']);
    git(['remote', 'add', 'origin', remote]);

    const commit = (files: Record<string, string>, msg: string) => {
      for (const [rel, body] of Object.entries(files)) {
        const abs = path.join(repo, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, body);
      }
      git(['add', '-A']);
      git(['commit', '-m', msg]);
      return { head: git(['rev-parse', 'HEAD']), tree: git(['rev-parse', 'HEAD^{tree}']) };
    };

    commit({
      'VERSION': '1.0.0\n',
      'CHANGELOG.md': '# Changelog\n\n## 1.0.0\n- Initial\n',
      'docs/guide.md': '# Guide\n\nUse the CLI locally.\n',
      '.gstack/pregate.json': JSON.stringify({ steps: [{ name: 'noop', command: 'true' }] }) + '\n',
      'src/app.ts': 'export function calc(x: number): number { return x + 1; }\n',
      'test/app.test.ts': 'export const ok = true;\n',
    }, 'init: baseline');
    git(['push', '-u', 'origin', 'main']);
    git(['checkout', '-b', branch]);

    return { root, remote, repo, state, work, env, branch, git, commit };
  }

  function buildTwoRoundBranch(name: string) {
    const fx = makeRepo(name);
    const h1 = fx.commit({
      'src/app.ts': 'export function calc(x: number): number { return Number.isFinite(x) ? x + 2 : 0; }\n',
    }, 'feat: round 1 implementation');
    logReview(fx.repo, fx.env, 'review', {
      pass: 1,
      status: 'issues_found',
      issues_found: 1,
      blocking_count: 1,
      findings: [{
        fingerprint: 'src/app.ts:1:r1-edge',
        root_cause_id: 'src/app.ts:1:r1-edge',
        severity: 'HIGH',
        action: 'open',
        blocking: true,
        path: 'src/app.ts',
        line: 1,
        summary: 'Handle negative calc input',
        evidence: { reproducer_type: 'test_case', reference: 'test/app.test.ts', revision_sha: h1.head },
      }],
    });

    const h2 = fx.commit({
      'src/app.ts': 'export function calc(x: number): number { return Number.isFinite(x) ? Math.max(0, x + 2) : 0; }\n',
    }, 'fix: round 1 finding');
    logReview(fx.repo, fx.env, 'review', {
      pass: 2,
      status: 'clean',
      issues_found: 0,
      blocking_count: 0,
      findings: [{
        fingerprint: 'src/app.ts:1:r1-edge',
        root_cause_id: 'src/app.ts:1:r1-edge',
        severity: 'HIGH',
        action: 'closed',
        status: 'verified_closed',
        blocking: true,
        path: 'src/app.ts',
        line: 1,
        summary: 'Handle negative calc input',
        evidence: { reproducer_type: 'test_case', reference: 'test/app.test.ts', revision_sha: h2.head },
      }],
    });
    logReview(fx.repo, fx.env, 'codex-review', { pass: 2, status: 'clean', findings: [] });

    const h3 = fx.commit({
      'src/app.ts': 'export function calc(x: number): number { return Number.isFinite(x) ? Math.max(0, Math.round(x + 2)) : 0; }\n',
      'test/app.test.ts': 'export const ok = true; export const v = 3;\n',
    }, 'fix: post-review CI adjustment');

    return { ...fx, h1, h2, h3 };
  }

  type Repo = Pick<ReturnType<typeof makeRepo>, 'repo' | 'env' | 'branch'>;
  type Outcome = 'approved' | 'rejected' | 'pending' | 'standing';

  /** Why the next full review would be refused, or null when it may start. */
  function refusal(fx: Repo, env = fx.env, over: Partial<Parameters<typeof evaluateDispatchGate>[2]> = {}): string | null {
    const gate = evaluateDispatchGate(fx.repo, env, { kind: 'plan', nextStep: 'full', base: 'main', ...over })!;
    return gate.allowed ? null : gate.reason ?? gate.lines.join('\n');
  }

  function approvalsFile(fx: Repo, branch = fx.branch): string {
    const loc = locateApprovals({ cwd: fx.repo, branch, env: fx.env });
    if ('code' in loc) throw new Error(loc.code);
    return loc.file;
  }

  /** Record a read_only_review decision; `at` replaces its timestamp. */
  function decide(fx: Repo, sha: string, outcome: Outcome, at?: string): void {
    const r = runBin('gstack-approvals', [
      'add', '--ask', `Review ${sha.slice(0, 8)}?`, '--scope', `read_only_review ${sha}`, '--words', `Decision ${outcome}`, '--by', 'Captain', '--outcome', outcome,
    ], fx.repo, fx.env);
    expect(r.status, r.stderr).toBe(0);
    if (at === undefined) return;
    const file = approvalsFile(fx);
    const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    Object.assign(rows.at(-1), { recorded_at: at, date: at });
    fs.writeFileSync(file, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  }

  function writeSavedState(fx: Repo, text: string): string {
    const file = convergenceStatePath(fx.env, readBranchRoundSummary(fx.repo, fx.env)!.slug, fx.branch);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text + '\n');
    return file;
  }

  const REJECTED_HERE = 'Captain rejected read_only_review for this HEAD';
  const REJECTED_SINCE = 'Captain rejected read_only_review after the latest reviewed commit';

  test('a limit or a rejection refuses at render, at the voices pass and at each voices stage', () => {
    const fx = buildTwoRoundBranch('limits-every-door');
    const p3Out = path.join(fx.work, 'p3');
    const disp = runBin('gstack-review-dispatch', ['pass', '--base', 'main', '--out', p3Out, '--pass', 'p3', '--', '--gate-tagged', '0'], fx.repo, fx.env);
    expect(disp.status, disp.stderr || disp.stdout).toBe(0);
    const render = { kind: 'render', out: p3Out, role: 'red-team' } as const;
    expect(refusal(fx, fx.env, render)).toBeNull();
    expect(refusal(fx, { ...fx.env, GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS: '0.00001' }, render)).toStartWith('time limit reached:');

    logReview(fx.repo, fx.env, 'review', { pass: 3, status: 'clean', issues_found: 0, blocking_count: 0, findings: [] });
    const overCost = { ...fx.env, GSTACK_OBJECTIVE_MAX_COST_USD: '50', GSTACK_OBJECTIVE_LIST_COST_USD: '75' };
    const voices = { kind: 'pass', voicesOnly: true, nextStep: 'voices' } as const;
    const sharedStage = { kind: 'stage', manifestPath: path.join(p3Out, 'pass-manifest.json'), stage: 'voices' } as const;
    expect(refusal(fx, fx.env, voices)).toBeNull();
    expect(refusal(fx, fx.env, sharedStage)).toBeNull();
    const voicesOut = path.join(fx.work, 'voices');
    const voicesPass = runBin('gstack-review-dispatch', ['pass', '--base', 'main', '--out', voicesOut, '--pass', 'p3-voices', '--voices', '--', '--gate-tagged', '0'], fx.repo, fx.env);
    expect(voicesPass.status, voicesPass.stderr || voicesPass.stdout).toBe(0);
    const doors = [voices, sharedStage, { kind: 'stage', manifestPath: path.join(voicesOut, 'pass-manifest.json'), stage: 'voices' } as const];
    for (const door of doors) expect(refusal(fx, overCost, door)).toStartWith('spending limit reached:');
    decide(fx, fx.h3.head, 'rejected');
    for (const door of doors) expect(refusal(fx, fx.env, door)).toBe(REJECTED_HERE);
  }, 120_000);

  test('a rejection survives an amend, a new commit and an approval of that commit, until the rejected commit is approved', () => {
    const fx = buildTwoRoundBranch('rejection-sticks');
    decide(fx, fx.h3.head, 'rejected');
    expect(refusal(fx)).toBe(REJECTED_HERE);
    const pass = runBin('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(fx.work, 'p3'), '--pass', 'p3', '--', '--pass', '2', '--last', 'full', '--fixed-below', '--gate-tagged', '0'], fx.repo, fx.env);
    expect(pass.status).toBe(EXIT.refused);
    expect(pass.stdout + pass.stderr).toContain(REJECTED_HERE);
    fx.git(['commit', '--amend', '--no-edit', '--date', '2026-12-21T03:00:00Z']);
    expect(refusal(fx)).toStartWith(REJECTED_SINCE);
    const h4 = fx.commit({ 'src/app.ts': 'export const h4 = 4;\n' }, 'fix: h4');
    expect(refusal(fx)).toStartWith(REJECTED_SINCE);
    decide(fx, h4.head, 'approved');
    expect(refusal(fx)).toStartWith(REJECTED_SINCE);
    decide(fx, fx.h3.head, 'approved', new Date(Date.now() + 60_000).toISOString());
    expect(refusal(fx)).toBeNull();
  }, 90_000);

  test('only an approval lifts a rejection: pending and standing rows neither refuse nor clear one', () => {
    for (const [name, pick] of [['head', 'h3'], ['last-reviewed', 'h2'], ['earlier', 'h1']] as const) {
      const fx = buildTwoRoundBranch(`decision-rows-${name}`);
      const sha = fx[pick].head;
      for (const row of ['pending', 'standing'] as const) decide(fx, sha, row);
      expect(refusal(fx)).toBeNull();
      decide(fx, sha, 'rejected');
      for (const row of ['pending', 'standing'] as const) decide(fx, sha, row);
      expect(refusal(fx)).toStartWith(name === 'head' ? REJECTED_HERE : REJECTED_SINCE);
      decide(fx, sha, 'approved', new Date(Date.now() + 60_000).toISOString());
      expect(refusal(fx)).toBeNull();
    }
  }, 120_000);

  test('an unreadable timestamp favours the rejection, and one from before the last review does not refuse', () => {
    const old = buildTwoRoundBranch('timestamps-old');
    decide(old, old.h1.head, 'rejected', '2020-01-01T00:00:00.000Z');
    expect(refusal(old)).toBeNull();
    decide(old, old.h1.head, 'rejected', 'not-a-timestamp');
    expect(refusal(old)).toBeNull();

    const fx = buildTwoRoundBranch('timestamps-rejected');
    decide(fx, fx.h3.head, 'approved');
    decide(fx, fx.h3.head, 'rejected', 'not-a-timestamp');
    expect(refusal(fx)).toBe(REJECTED_HERE);
    fx.git(['commit', '--amend', '--no-edit', '--date', '2026-12-21T04:00:00Z']);
    fx.commit({ 'src/app.ts': 'export const amended = 5;\n' }, 'fix: post-amend commit');
    expect(refusal(fx)).toStartWith(REJECTED_SINCE);

    const bad = buildTwoRoundBranch('timestamps-approved');
    decide(bad, bad.h3.head, 'rejected');
    decide(bad, bad.h3.head, 'approved', 'invalid-date');
    expect(refusal(bad)).toBe(REJECTED_HERE);
  }, 90_000);

  test('a clean fix-range row after a rejection does not lift it', () => {
    const fx = makeRepo('rejection-fix-range');
    fx.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 10; }\n' }, 'feat: c1');
    logReview(fx.repo, fx.env, 'review', { pass: 1, status: 'clean', issues_found: 0, blocking_count: 0, findings: [] });
    fx.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 20; }\n' }, 'feat: c2');
    logReview(fx.repo, fx.env, 'review', { pass: 2, status: 'clean', issues_found: 0, blocking_count: 0, findings: [] });
    const c3 = fx.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 30; }\n' }, 'feat: c3');
    decide(fx, c3.head, 'rejected');

    // Log a clean fix_range row on c4 (strictly after c3's rejection), then advance to c5
    const c4 = fx.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 40; }\n' }, 'feat: c4');
    const locFix = branchRoundsPath(fx.repo, fx.env, fx.branch);
    const fixIso = new Date(Date.now() + 60_000).toISOString();
    fs.appendFileSync(locFix.reviewLog, JSON.stringify({
      skill: 'review', via: 'ship', scope: 'fix-range', review_scope: 'fix-range', timestamp: fixIso,
      pass: 3, status: 'clean', issues_found: 0, blocking_count: 0, completed: true, converged: true,
      commit: c4.head.slice(0, 7), commit_full: c4.head, tree: c4.tree,
      review_binding: { state: 'verified', started_at: fixIso, start_wtree: c4.tree, end_wtree: c4.tree }, findings: [],
    }) + '\n');
    fx.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 50; }\n' }, 'feat: c5');
    const sumFix = readBranchRoundSummary(fx.repo, fx.env)!;
    expect(sumFix.records.at(-1)?.fix_range).toBe(true);
    expect(sumFix.records.at(-1)?.status).toBe('clean');
    expect(refusal(fx)).toStartWith(REJECTED_SINCE);
  }, 60_000);

  test('a review that stopped unfinished after a rejection does not lift it', () => {
    const fx = makeRepo('rejection-stopped-round');
    const c1 = fx.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 10; }\n' }, 'feat: c1');
    logReview(fx.repo, fx.env, 'review', { pass: 1, status: 'clean', issues_found: 0, blocking_count: 0, findings: [] });
    decide(fx, c1.head, 'rejected');
    const open = [{ fingerprint: 'src/app.ts:1:logic', severity: 'CRITICAL', blocking: true, action: 'open' }];
    for (const [i, unfinished, status] of [[2, { status: 'stopped', issues_found: 0, blocking_count: 0, findings: [] }, 'stopped'], [3, { status: 'issues_found', issues_found: 1, critical: 1, findings: open }, 'issues_found']] as const) {
      fx.commit({ 'src/app.ts': `export function calc(x: number): number { return x + ${i}0; }\n` }, `feat: read ${i}`);
      logReview(fx.repo, fx.env, 'review', { pass: i, completed: false, converged: false, ...unfinished });
      fx.commit({ 'src/app.ts': `export function calc(x: number): number { return x + ${i}1; }\n` }, `feat: next ${i}`);
      const last = readBranchRoundSummary(fx.repo, fx.env)!.records.at(-1)!;
      expect([last.status, !!last.completed_at]).toEqual([status, true]);
      expect(refusal(fx)).toStartWith(REJECTED_SINCE);
    }
  }, 60_000);

  test('a rejection holds at the next commit when no review of the branch has finished', () => {
    const fx = makeRepo('rejection-no-finished-round');
    const c1 = fx.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 10; }\n' }, 'feat: c1');
    for (const pass of [1, 2]) logReview(fx.repo, fx.env, 'review', { pass, completed: false, converged: false, status: 'stopped', issues_found: 0, blocking_count: 0, findings: [] });
    expect(refusal(fx)).toBeNull();
    decide(fx, c1.head, 'rejected');
    fx.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 20; }\n' }, 'feat: c2');
    expect(refusal(fx)).toStartWith(REJECTED_SINCE);
    decide(fx, c1.head, 'approved');
    expect(refusal(fx)).toBeNull();
  }, 60_000);

  test('only a finished review counts as having read this exact code', () => {
    const fx = makeRepo('same-code-unfinished');
    fx.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 10; }\n' }, 'feat: c1');
    const again = () => evaluateDispatchGate(fx.repo, fx.env, { kind: 'pass', nextStep: 'full', pass: 1, last: 'full', base: 'main' });
    logReview(fx.repo, fx.env, 'review', { pass: 1, completed: false, converged: false, status: 'stopped', issues_found: 0, blocking_count: 0, findings: [] });
    expect(again()).toMatchObject({ allowed: true });
    logReview(fx.repo, fx.env, 'review', { pass: 1, status: 'clean', issues_found: 0, blocking_count: 0, findings: [] });
    expect(again()).toMatchObject({ allowed: false, reason: 'this exact code was already reviewed; change it before another review' });
  }, 60_000);

  test('a ruled round is still the last review a later rejection is measured from', () => {
    const fx = makeRepo('rejection-ruled-round');
    fx.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 201; }\n' }, 'feat: r1');
    logReview(fx.repo, fx.env, 'review', { pass: 1, status: 'clean', issues_found: 0, blocking_count: 0, findings: [] });
    const c2 = fx.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 202; }\n' }, 'feat: r2');
    logReview(fx.repo, fx.env, 'review', {
      pass: 2, status: 'issues_found', issues_found: 1, blocking_count: 1,
      findings: [{
        id: 'p2/red-team#1', ledger_id: 'p2/red-team#1', fingerprint: 'src/app.ts:1:testing',
        root_cause_id: 'src/app.ts:1:testing', severity: 'HIGH', action: 'open', blocking: true,
        path: 'src/app.ts', line: 1, summary: 'bounded non-security note',
      }],
    });
    const ruleRes = runBin('gstack-approvals', [
      'rule', '--finding', 'src/app.ts:1:testing', '--head', c2.head,
      '--reason', 'Ship as non-blocking note', '--words', 'Ship with known note', '--by', 'Captain',
      '--owner-ref', 'TEST-2:2026-12-21T00:00:00Z',
    ], fx.repo, fx.env);
    expect(ruleRes.status, ruleRes.stderr || ruleRes.stdout).toBe(0);
    const c3 = fx.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 203; }\n' }, 'feat: c3');
    decide(fx, c3.head, 'rejected');
    fx.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 204; }\n' }, 'feat: c4');
    expect(refusal(fx)).toStartWith(REJECTED_SINCE);
  }, 60_000);

  test('decisions are read under the caller\'s project slug, and an unreadable store refuses', () => {
    const fx = makeRepo('custom-slug');
    fx.env.GSTACK_PROJECT_SLUG = 'custom-env-slug';
    const h1 = fx.commit({ 'src/app.ts': 'export const v = 1;\n' }, 'feat: r1');
    logReview(fx.repo, fx.env, 'review', { pass: 1, status: 'clean', issues_found: 0, blocking_count: 0, findings: [] });
    decide(fx, h1.head, 'rejected');
    expect(refusal(fx)).toBe(REJECTED_HERE);

    const dangling = buildTwoRoundBranch('dangling-store');
    const dir = path.dirname(approvalsFile(dangling));
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    fs.symlinkSync(path.join(TMP_ROOT, 'nonexistent-dangling-approvals-target'), dir);
    expect(refusal(dangling)).not.toBeNull();

    const pred = buildTwoRoundBranch('corrupt-predecessor-store');
    const predFile = approvalsFile(pred, 'feat/predecessor');
    fs.mkdirSync(path.dirname(predFile), { recursive: true });
    fs.writeFileSync(predFile, '{"schema_version":1,"id":"broken"\n');
    const summary = {
      ...readBranchRoundSummary(pred.repo, pred.env)!,
      task_continuity: {
        status: 'verified_changed' as const,
        predecessor_branch: 'feat/predecessor',
        active_holds: { blocking_dispatch: false, stop_owner_hold: false, rejected_ship_hold: false, permanent_stop_locked: false, reasons: [] },
      },
    } as unknown as NonNullable<ReturnType<typeof readBranchRoundSummary>>;
    const why = refusal(pred, pred.env, { summary });
    expect(why).toMatch(/approval store unreadable or malformed|APPROVAL_RECORD_UNREADABLE/);
    expect(why).toContain(path.basename(predFile));
  }, 90_000);

  test('a rejection or an unreadable store also refuses a retry, a resumed manifest and a render', () => {
    const activeRound = (name: string, state: 'failed' | 'created') => {
      const fx = buildTwoRoundBranch(name);
      const out = path.join(fx.root, 'p3');
      const ledger = path.join(out, 'review-ledger.jsonl');
      const manifestPath = path.join(out, 'pass-manifest.json');
      const at = new Date().toISOString();
      fs.mkdirSync(out, { recursive: true });
      const token = state === 'created' ? runBin('gstack-review-log', ['--start', 'review'], fx.repo, fx.env).stdout.split('\n')[0]!.trim() : undefined;
      fs.writeFileSync(ledger, JSON.stringify({ event: state === 'failed' ? 'failed' : 'rendered', at }) + '\n');
      fs.writeFileSync(manifestPath, JSON.stringify({
        version: 1, pass: 'p3', out, ledger, diff_base: fx.git(['merge-base', 'main', 'HEAD']), bound_head: fx.h3.head, bound_tree: fx.h3.tree,
        ...(token ? { log_starts: { 'pass:review': token } } : {}),
        readers: [{ reader: 'red-team', stage: 'red-team', state, state_at: at }],
      }) + '\n');
      const { branch, slug, file } = readBranchRoundSummary(fx.repo, fx.env)!;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({
        v: 1, branch, slug, updated_at: at, stops: [],
        rounds: [{ id: 'r3', round_kind: 'full', source: 'dispatch', pass_id: 'p3', out, ledger, head: fx.h3.head, tree: fx.h3.tree, wtree: fx.h3.tree, started_at: at, status: 'in_progress', blocking_open: [], evidence_paths: [] }],
      }) + '\n');
      return { fx, out, manifestPath };
    };
    const retry = activeRound('retry', 'failed'), resume = activeRound('resume', 'created'), render = activeRound('render', 'created');
    for (const [{ fx }, mode, opts] of [
      [retry, 'retry-incomplete', { kind: 'pass', out: path.join(retry.fx.root, 'fresh'), nextStep: 'full' }],
      [resume, 'resume', { kind: 'stage', manifestPath: resume.manifestPath, stage: 'red-team' }],
      [render, 'resume', { kind: 'render', out: render.out, role: 'red-team' }],
    ] as const) {
      expect(evaluateDispatchGate(fx.repo, fx.env, { base: 'main', ...opts })).toMatchObject({ allowed: true, mode });
      decide(fx, fx.h3.head, 'rejected');
      expect(refusal(fx, fx.env, opts)).toBe(REJECTED_HERE);
      fs.writeFileSync(approvalsFile(fx), '{corrupt json line\n');
      expect(refusal(fx, fx.env, opts)).toMatch(/approval store unreadable or malformed|APPROVAL_RECORD_UNREADABLE/);
    }
  }, 90_000);

  test('a blocking finding that cannot be read never lets the review end as done', () => {
    const fx = buildTwoRoundBranch('unlocated-blocker');
    fs.appendFileSync(branchRoundsPath(fx.repo, fx.env).reviewLog, JSON.stringify({
      skill: 'review', via: 'ship', pass: 2, commit: fx.h2.head.slice(0, 8), commit_full: fx.h2.head,
      completed: true, converged: false, status: 'issues_found', status_source: 'derived',
      findings_file: path.join(fx.work, 'missing-derived.jsonl'),
    }) + '\n');
    expect(refusal(fx, fx.env, { nextStep: 'done' })).toStartWith('OPEN_BLOCKERS_REMAIN:');
  }, 60_000);

  test('an unreadable saved state refuses, and removing it is enough to go on', () => {
    const fx = buildTwoRoundBranch('corrupt-saved-state');
    const file = writeSavedState(fx, '{corrupt json');
    const args = (n: string) => ['pass', '--base', 'main', '--out', path.join(fx.work, n), '--pass', n, '--', '--post-review', '--adversarial-ran', '--gate-tagged', '0'];
    const refused = runBin('gstack-review-dispatch', args('p3'), fx.repo, fx.env);
    expect(refused.status).toBe(EXIT.refused);
    expect(refused.stdout + refused.stderr).toContain('persisted_state_corrupt_json');
    fs.rmSync(file);
    const after = runBin('gstack-review-dispatch', args('p4'), fx.repo, fx.env);
    expect(after.status, after.stderr || after.stdout).toBe(0);
  }, 60_000);

  test('a user\'s spending or time limit, given or saved, refuses once reached or when it is not a number', () => {
    const fx = buildTwoRoundBranch('limits-matrix');
    const sum = readBranchRoundSummary(fx.repo, fx.env)!;
    const check = (cost?: string, max?: string, hours?: string) => checkSpendCeilings({
      ...fx.env,
      ...(cost ? { GSTACK_OBJECTIVE_LIST_COST_USD: cost } : {}), ...(max ? { GSTACK_OBJECTIVE_MAX_COST_USD: max } : {}), ...(hours ? { GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS: hours } : {}),
    }, sum);
    for (const args of [[], ['unavailable'], ['45.25'], ['45.25', '100'], [undefined, '100']] as const) expect(check(...args)).toBeNull();
    for (const cost of ['100', '125.5']) expect(check(cost, '100')).toMatch(/^spending limit reached: .*ceiling \(\$100\.00\)/);
    expect(check('unavailable', '100')).toContain('invalid GSTACK_OBJECTIVE_LIST_COST_USD');
    for (const max of ['not-a-cap', '-10']) expect(check(undefined, max)).toContain('invalid GSTACK_OBJECTIVE_MAX_COST_USD');
    writeSavedState(fx, JSON.stringify({
      pilot_config: { max_cumulative_cost_usd: 100 },
      lineage: { current_pr_review_cost_usd: 20, current_pr_elapsed_wall_seconds: 7200 },
    }));
    expect(check('50')).toBeNull();
    expect(check('100')).toStartWith('spending limit reached:');
    expect(check('50', undefined, '1')).toStartWith('time limit reached:');
    expect(check('50', undefined, 'bogus')).toContain('invalid GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS');
  }, 60_000);

  test('a saved permanent stop refuses every door, survives an approval and is recorded as permanent', () => {
    const fx = makeRepo('permanent-stop');
    const h1 = fx.commit({ 'src/app.ts': 'export const v = 101;\n' }, 'feat: r1');
    const out = path.join(fx.work, 'p1');
    const disp = runBin('gstack-review-dispatch', ['pass', '--base', 'main', '--out', out, '--pass', 'p1', '--', '--gate-tagged', '0'], fx.repo, fx.env);
    expect(disp.status, disp.stderr || disp.stdout).toBe(0);
    const manifestPath = path.join(out, 'pass-manifest.json');
    const doors = [{ kind: 'stage', manifestPath, stage: 'red-team' }, { kind: 'render', manifestPath, role: 'red-team' }, { kind: 'pass', postReview: true }] as const;
    expect(refusal(fx, fx.env, doors[0])).toBeNull();
    writeSavedState(fx, JSON.stringify({ lineage: { prior_r171_stop_locked: true } }));
    for (const door of doors) expect(refusal(fx, fx.env, door)).toContain('prior_r171_stop_locked');
    decide(fx, h1.head, 'approved');
    for (const door of doors) expect(refusal(fx, fx.env, door)).toContain('prior_r171_stop_locked');

    const gate = evaluateDispatchGate(fx.repo, fx.env, { base: 'main', nextStep: 'full', ...doors[2] })!;
    expect(gate.reason).toContain('stop_retroactive_unlock_forbidden');
    expect(gate.softStopOnly).toBeUndefined();
    recordCapRefusal(fx.repo, fx.env, { reason: gate.reason, softStopOnly: gate.softStopOnly === true, base: 'main' });
    expect(JSON.parse(fs.readFileSync(branchRoundsPath(fx.repo, fx.env).file, 'utf8')).stops.at(-1)?.soft_stop_refusal).toBeUndefined();
  }, 60_000);

  test('a finished third round is not counted again from the PR body, and a round from another machine is', () => {
    const fx = buildTwoRoundBranch('third-round-pr-body');
    expect(changeRunRecord(fx.repo, 'preflight', 'ship-run-1', {}, { env: fx.env }).ok).toBe(true);
    const disp = runBin('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(fx.work, 'p3'), '--pass', 'p3', '--', '--gate-tagged', '1'], fx.repo, fx.env);
    expect(disp.status, disp.stderr || disp.stdout).toBe(0);
    logReview(fx.repo, fx.env, 'review', {
      pass: 3, status: 'issues_found', issues_found: 1, blocking_count: 1,
      findings: [{ fingerprint: 'src/app.ts:1:cross-cutting', severity: 'HIGH', blocking: true, action: 'open', path: 'src/app.ts', line: 1, summary: 'found in round 3' }],
    });
    expect(refusal(fx, fx.env, { nextStep: 'voices', blockingOpen: true })).toBeNull();

    const file = branchRoundsPath(fx.repo, fx.env).file;
    const external = (body: string) => {
      expect(reconcileExternalPrHistoryFromBody(fx.repo, fx.env, body, { activeRun: 'ship-run-1', authoritative: true }).ok).toBe(true);
      return JSON.parse(fs.readFileSync(file, 'utf8')).external_prior_rounds ?? 0;
    };
    const stub = (head: string, run: string, rounds: number) => runStub({ head, run, status: 'started', loop: { passes: rounds, rounds, blocking_found: 0, deferred: 0 } });
    const own = placeRunEntry('PR body', stub(fx.h3.head, 'ship-run-1', 3));
    expect(external(own)).toBe(0);
    expect(external(placeRunEntry(own, stub('a'.repeat(40), 'other-machine', 1)))).toBe(1);
  }, 60_000);

  test('PR rounds are matched to local records once, and an old read-only record never stands in for a fix round', () => {
    const h1 = '1'.repeat(40), h2 = '2'.repeat(40), h3 = '3'.repeat(40);
    const isAncestor = (a: string, d: string) => (a === h1 && (d === h2 || d === h3)) || (a === h2 && d === h3);
    const localBody = placeRunEntry('PR', runStub({ head: h2, run: 'local-run-1', status: 'started', loop: { passes: 2, rounds: 2, blocking_found: 0, deferred: 0 } }));
    const extBody = placeRunEntry(localBody, runStub({ head: h3, run: 'ext-other-host', status: 'started', loop: { passes: 1, rounds: 1, blocking_found: 0, deferred: 0 } }));
    const extRes = prExternalPriorRounds(extBody, {
      localRecords: [
        { run: 'local-run-1', head: h1, round_kind: 'full' },
        { run: 'local-run-1', head: h2, round_kind: 'full' },
        { head: h3, round_kind: 'full', read_only: true },
      ],
      isAncestor,
    });
    expect(extRes.unmatchedRounds).toBe(1);
    expect(extRes.matchedReadOnlyRounds).toBeUndefined();

    // Same-run 2-pass stub on H3 + priorMarker(H2, rounds=1) with [fix1, fix2, ro3] MUST consume fix1+fix2 first so priorMarker stays unmatched
    const bStub = placeRunEntry('PR', runStub({ head: h3, run: 'run-1', status: 'started', loop: { passes: 2, rounds: 2, blocking_found: 0, deferred: 0 } }));
    const bPrior = placeRunEntry(bStub, priorMarker({ head: h2, rounds: 1, full: 1 }));
    const priorRes = prExternalPriorRounds(bPrior, {
      localRecords: [
        { run: 'run-1', head: h1, round_kind: 'full' },
        { run: 'run-1', head: h2, round_kind: 'full' },
        { run: 'run-1', head: h3, round_kind: 'full', read_only: true },
      ],
      isAncestor,
    });
    expect(priorRes.unmatchedRounds).toBe(1);
    expect(priorRes.matchedReadOnlyRounds).toBeUndefined();

    // ActiveRun stub deduction consumes run-less !readOnly fix records before same-run read_only
    const stubAndPrior = placeRunEntry(
      placeRunEntry('PR', runStub({ head: h3, run: 'run-1', status: 'started', loop: { passes: 2, rounds: 2, blocking_found: 0, deferred: 0 } })),
      priorMarker({ head: h2, rounds: 1, full: 1 }),
    );
    const resStub = prExternalPriorRounds(stubAndPrior, {
      activeRun: 'run-1',
      passedInRun: 2,
      localRecords: [
        { head: h1, round_kind: 'full' },
        { head: h2, round_kind: 'full' },
        { run: 'run-1', head: h3, round_kind: 'full', read_only: true },
      ],
      isAncestor,
    });
    expect(resStub.unmatchedRounds).toBe(1);
    expect(resStub.matchedReadOnlyRounds).toBeUndefined();

    // Completed run-2 + external run-1 with run-less fix@h2 and read_only@h2 in run-2
    const completedTwo = placeRunEntry(
      placeRunEntry('PR', { head: h2, run: 'run-2', at: '2026-12-21T00:00:00Z', review_loop: { passes: 1, rounds: 1, blocking_found: 0, deferred: 0 } }),
      { head: h2, run: 'run-1', at: '2026-12-21T00:01:00Z', review_loop: { passes: 1, rounds: 1, blocking_found: 0, deferred: 0 } },
    );
    const resComp = prExternalPriorRounds(completedTwo, {
      localRecords: [
        { head: h2, round_kind: 'full' },
        { run: 'run-2', head: h2, round_kind: 'full', read_only: true },
      ],
      isAncestor,
    });
    expect(resComp.unmatchedRounds).toBe(1);
    expect(resComp.matchedReadOnlyRounds).toBeUndefined();

    // Full read_only on (run-2, h2) MUST NOT match scoped-only PR entry (rounds=1, scoped=1, full=0)
    const scopedPr = placeRunEntry(
      placeRunEntry('PR', { head: h1, run: 'run-1', at: '2026-12-21T00:00:00Z', review_loop: { passes: 1, rounds: 1, blocking_found: 0, deferred: 0 } }),
      { head: h2, run: 'run-2', at: '2026-12-21T00:01:00Z', review_loop: { passes: 0, rounds: 1, scoped: 1, blocking_found: 0, deferred: 0 } },
    );
    const resScoped = prExternalPriorRounds(scopedPr, {
      localRecords: [
        { run: 'run-1', head: h1, round_kind: 'full' },
        { run: 'run-2', head: h2, round_kind: 'full', read_only: true },
      ],
      isAncestor,
    });
    expect(resScoped.unmatchedRounds).toBe(1);
    expect(resScoped.unmatchedFull).toBe(0);
    expect(resScoped.matchedReadOnlyRounds).toBeUndefined();
    expect(resScoped.matchedReadOnlyFull).toBeUndefined();

    const extFirst = placeRunEntry(
      placeRunEntry('PR', { head: h1, run: 'ext-1', at: '2026-12-21T00:00:00Z', review_loop: { passes: 1, rounds: 1, blocking_found: 0, deferred: 0 } }),
      runStub({ head: h2, run: 'run-1', status: 'started', loop: { passes: 1, rounds: 1, blocking_found: 0, deferred: 0 } }),
    );
    const stubFirst = placeRunEntry(
      placeRunEntry('PR', runStub({ head: h2, run: 'run-1', status: 'started', loop: { passes: 1, rounds: 1, blocking_found: 0, deferred: 0 } })),
      { head: h1, run: 'ext-1', at: '2026-12-21T00:00:00Z', review_loop: { passes: 1, rounds: 1, blocking_found: 0, deferred: 0 } },
    );
    for (const body of [extFirst, stubFirst]) {
      const res = prExternalPriorRounds(body, {
        activeRun: 'run-1',
        passedInRun: 1,
        localRecords: [{ head: h1, round_kind: 'full' }],
        isAncestor,
      });
      expect(res.unmatchedRounds).toBe(1);
      expect(res.unmatchedFull).toBe(1);
    }

    // The matcher picks descendant fix@h2 for run-2@h3, leaving fix@h1 for run-1@h1
    const twoCommits = placeRunEntry(
      placeRunEntry('PR', { head: h1, run: 'run-1', at: '2026-12-21T00:00:00Z', review_loop: { passes: 1, rounds: 1, blocking_found: 0, deferred: 0 } }),
      runStub({ head: h3, run: 'run-2', status: 'started', loop: { passes: 1, rounds: 1, blocking_found: 0, deferred: 0 } }),
    );
    const resPreserved = prExternalPriorRounds(twoCommits, {
      activeRun: 'run-2',
      passedInRun: 1,
      localRecords: [
        { head: h1, round_kind: 'full' },
        { head: h2, round_kind: 'full' },
      ],
      isAncestor,
    });
    expect(resPreserved.unmatchedRounds).toBe(0);
    expect(resPreserved.unmatchedFull).toBe(0);

    const run1AndRun2 = placeRunEntry(
      placeRunEntry('PR', { head: h1, run: 'run-1', at: '2026-12-21T00:00:00Z', review_loop: { passes: 1, rounds: 1, blocking_found: 0, deferred: 0 } }),
      runStub({ head: h3, run: 'run-2', status: 'started', loop: { passes: 1, rounds: 1, blocking_found: 0, deferred: 0 } }),
    );
    const resNoSteal = prExternalPriorRounds(run1AndRun2, {
      activeRun: 'run-2',
      passedInRun: 1,
      localRecords: [
        { head: h1, round_kind: 'full' },
        { run: 'run-2', head: h3, round_kind: 'full', read_only: true },
      ],
      isAncestor,
    });
    expect(resNoSteal.unmatchedRounds).toBe(1);
    expect(resNoSteal.matchedReadOnlyRounds).toBeUndefined();
  });
});
