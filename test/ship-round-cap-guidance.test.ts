/**
 * Regression & negative-control CLI suite for /gstack-ship post-review round-cap
 * guidance alignment and APPROVAL_RULING_RUN_OPEN stopped-vs-ended guidance.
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
import { nextStep, type History } from '../lib/review-depth';
import { CAPY_RESULT_CODES } from '../lib/result-codes-capy';
import { evaluateDispatchGate } from '../lib/branch-review-rounds';
import { convergenceStatePath } from '../lib/review-convergence-approvals';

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
  return sh(BIN(binName), args, cwd, env);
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
  for (const k of [
    'GSTACK_REVIEW_CAP_MODE',
    'GSTACK_REVIEW_CONVERGENCE_ROLLBACK',
    'GSTACK_REVIEW_CONVERGENCE_PILOT',
    'GSTACK_LAB',
    'GSTACK_CAPY_DEV',
  ]) {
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

function buildCappedBaseline(name: string) {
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

  // Round 2 (full + outside voice with 3 blocking findings -> 2/2 rounds)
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

function cloneSnapshot(base: ReturnType<typeof buildCappedBaseline>, name: string) {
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

describe('post-review round-cap guidance alignment (fresh snapshots, no --gate-tagged override)', () => {
  const baseline = buildCappedBaseline('baseline-capped');

  test('Clone A: finish exits 3 without promising an unconditional round-cap read-only review', () => {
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
    expect(fin.stdout).not.toContain('which at the round cap plans one read-only full review of the final head');
  }, 60_000);

  test('Clone B: exact gstack-review-plan --base main --post-review --adversarial-ran self-verifies in default convergence mode and preserves fixed2 cap refusal + read_only_review <HEAD> command', () => {
    const c = cloneSnapshot(baseline, 'clone-B-plan-exact');
    const planDefault = runBin('gstack-review-plan', [
      '--base', 'main', '--post-review', '--adversarial-ran',
    ], c.repo, c.env);
    expect(planDefault.status, planDefault.stderr).toBe(0);
    expect(planDefault.stdout).toContain('GATE_SCAN: tagged=0');
    expect(planDefault.stdout).toContain('NEXT: full (read-only final review (R51):');
    expect(planDefault.stdout).toContain(`READ_ONLY_VERIFICATION: self-verified head=${baseline.h4.head.slice(0, 12)}`);
    expect(planDefault.stdout).toContain('mode=convergence');

    const fixedEnv = { ...c.env, GSTACK_REVIEW_CAP_MODE: 'fixed2' };
    const plan = runBin('gstack-review-plan', [
      '--base', 'main', '--post-review', '--adversarial-ran',
    ], c.repo, fixedEnv);
    expect(plan.status, plan.stderr).toBe(0);
    expect(plan.stdout).toContain('GATE_SCAN: tagged=0');
    expect(plan.stdout).toContain('NEXT: stop (PR_ROUND_CAP:');
    expect(plan.stdout).toContain('post-review scoped dispatch blocked at review cap');
    expect(plan.stdout).toContain('UNRESOLVED_BLOCKERS: none');
    const hdr = plan.stdout.split('\n').find(l => l.startsWith('HUMAN_DISPOSITION_REQUIRED: ')) ?? '';
    expect(hdr).toContain(`gstack-approvals add --ask "Authorize one read-only final verification review at ${baseline.h4.head}" --scope "read_only_review ${baseline.h4.head}" --words '<owner exact words>' --by '<owner>' --outcome approved`);
    expect(hdr).toContain('park branch for human review (crew/docs/troubleshooting.md#pr-round-cap)');
  }, 60_000);

  test('Clone E & F: recording exact-HEAD read_only_review unlocks exact --post-review plan and isolated dispatch without resetting 2/2 cap', () => {
    const c = cloneSnapshot(baseline, 'clone-E-ro-plan');
    const add = runBin('gstack-approvals', [
      'add',
      '--ask', `Authorize one read-only final verification review at ${baseline.h4.head}`,
      '--scope', `read_only_review ${baseline.h4.head}`,
      '--words', 'Authorize one read-only final verification review at exact release head',
      '--by', 'Owner',
      '--outcome', 'approved',
    ], c.repo, c.env);
    expect(add.status, add.stderr).toBe(0);

    const plan = runBin('gstack-review-plan', [
      '--base', 'main', '--post-review', '--adversarial-ran',
    ], c.repo, c.env);
    expect(plan.status, plan.stderr).toBe(0);
    expect(plan.stdout).toContain('GATE_SCAN: tagged=0');
    expect(plan.stdout).toContain('NEXT: full (read-only final review (R51):');
    expect(plan.stdout).toContain(`READ_ONLY_VERIFICATION: authorized head=${baseline.h4.head.slice(0, 12)}`);
    expect(plan.stdout).toContain('rounds=2/2; no fix round');
    expect(plan.stdout).toContain('DISPATCH: outside-voice');

    // Isolated dispatch clone F
    const f = cloneSnapshot(baseline, 'clone-F-dispatch');
    expect(runBin('gstack-approvals', [
      'add',
      '--ask', `Authorize one read-only final verification review at ${baseline.h4.head}`,
      '--scope', `read_only_review ${baseline.h4.head}`,
      '--words', 'Authorize one read-only final verification review at exact release head',
      '--by', 'Owner',
      '--outcome', 'approved',
    ], f.repo, f.env).status).toBe(0);
    const disp = runBin('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(f.work, 'p3-ro'), '--pass', 'p3-ro',
      '--', '--post-review', '--adversarial-ran',
    ], f.repo, f.env);
    expect(disp.status, disp.stderr || disp.stdout).toBe(0);
    expect(disp.stdout).toContain('READ_ONLY_VERIFICATION: authorized');
    expect(disp.stdout).toContain('READ_ONLY:');

    // Complete read-only pass clean at H4 -> finish stage 2.1 clears with behavior=0
    logReview(f.repo, f.env, 'review', { pass: 3, status: 'clean', findings: [] });
    const finAfter = runBin('gstack-ship-release', [
      'finish', '--base', 'main',
      '--reviewed-tree', baseline.h4.tree,
      '--reviewed-base', baseline.mb,
      '--docs-post', f.docsPost,
      '--no-lanes-approved',
    ], f.repo, f.env);
    expect(finAfter.stdout).toContain(`ROUTE: reviewed=${baseline.h4.tree.slice(0, 12)} current=${baseline.h4.tree.slice(0, 12)} behavior=0`);
  }, 90_000);

  test('negative controls: dirty tree, wrong-HEAD auth, and gstack self-actor stay refused and never offer read_only_review when ineligible', () => {
    // 1. Dirty working tree -> ineligible, hint must NOT offer read_only_review
    const cDirty = cloneSnapshot(baseline, 'clone-neg-dirty');
    fs.appendFileSync(path.join(cDirty.repo, 'src/auth.ts'), '// dirty edit\n');
    const pDirty = runBin('gstack-review-plan', ['--base', 'main', '--post-review', '--adversarial-ran'], cDirty.repo, cDirty.env);
    expect(pDirty.status).toBe(0);
    expect(pDirty.stdout).toContain('NEXT: stop (PR_ROUND_CAP:');
    const hdrDirty = pDirty.stdout.split('\n').find(l => l.startsWith('HUMAN_DISPOSITION_REQUIRED: ')) ?? '';
    expect(hdrDirty).not.toContain('read_only_review');

    // 2. Wrong-HEAD approval (H3) and self-actor (--by gstack) at H4 stay refused under fixed2 opt-out,
    // and explicit rejection on H4 refuses even under default convergence mode.
    const cWrong = cloneSnapshot(baseline, 'clone-neg-wrong-auth');
    expect(runBin('gstack-approvals', [
      'add', '--ask', 'Wrong head RO', '--scope', `read_only_review ${baseline.h3.head}`,
      '--words', 'Approve wrong head', '--by', 'Owner', '--outcome', 'approved',
    ], cWrong.repo, cWrong.env).status).toBe(0);
    expect(runBin('gstack-approvals', [
      'add', '--ask', 'Self RO', '--scope', `read_only_review ${baseline.h4.head}`,
      '--words', 'Self approve', '--by', 'gstack', '--outcome', 'approved',
    ], cWrong.repo, cWrong.env).status).toBe(0);
    const pWrong = runBin('gstack-review-plan', ['--base', 'main', '--post-review', '--adversarial-ran'], cWrong.repo, { ...cWrong.env, GSTACK_REVIEW_CAP_MODE: 'fixed2' });
    expect(pWrong.status).toBe(0);
    expect(pWrong.stdout).toContain('NEXT: stop (PR_ROUND_CAP:');
    expect(pWrong.stdout).not.toContain('READ_ONLY_VERIFICATION: authorized');
    expect(runBin('gstack-approvals', [
      'add', '--ask', 'Reject H4 RO', '--scope', `read_only_review ${baseline.h4.head}`,
      '--words', 'Hold read-only review on this head', '--by', 'Owner', '--outcome', 'rejected',
    ], cWrong.repo, cWrong.env).status).toBe(0);
    const pRejected = runBin('gstack-review-plan', ['--base', 'main', '--post-review', '--adversarial-ran'], cWrong.repo, cWrong.env);
    expect(pRejected.status).toBe(0);
    expect(pRejected.stdout).toContain('NEXT: stop (PR_ROUND_CAP:');
    expect(pRejected.stdout).not.toContain('READ_ONLY_VERIFICATION:');
  }, 60_000);

  test('negative control: unruled blockers on same reviewed head do not offer read_only_review', () => {
    const c = cloneSnapshot(baseline, 'clone-neg-same-head');
    // Reset branch back to H2 (same head as round 2) and clear rulings
    expect(sh('git', ['reset', '--hard', baseline.h2.head], c.repo, c.env).status).toBe(0);
    const approvalsDir = path.join(c.state, 'projects', 'baseline-capped-remote', 'approvals');
    if (fs.existsSync(approvalsDir)) fs.rmSync(approvalsDir, { recursive: true, force: true });
    const p = runBin('gstack-review-plan', ['--base', 'main', '--post-review', '--adversarial-ran'], c.repo, c.env);
    expect(p.status).toBe(0);
    expect(p.stdout).toContain('NEXT: stop (PR_ROUND_CAP:');
    const hdr = p.stdout.split('\n').find(l => l.startsWith('HUMAN_DISPOSITION_REQUIRED: ')) ?? '';
    expect(hdr).toContain('gstack-approvals rule --finding');
    expect(hdr).not.toContain('read_only_review');
  }, 60_000);
});

describe('lib/review-depth.ts and docs remove contradictory cap guidance', () => {
  const h = (x: Partial<History>): History => ({ fullPasses: 0, last: 'none', ...x });

  test('stop reasons after read-only review do not instruct restarting /gstack-ship', () => {
    const afterBlocker = nextStep(h({ priorFull: 2, fullPasses: 1, last: 'full', blockingOpen: true }), 'standard');
    expect(afterBlocker.step).toBe('stop');
    expect(afterBlocker.reason).not.toContain('run /gstack-ship again');

    const afterFix = nextStep(h({ priorFull: 2, fullPasses: 1, last: 'full', fixedBelow: true }), 'standard');
    expect(afterFix.step).toBe('stop');
    expect(afterFix.reason).not.toContain('run /gstack-ship again');
  });

  test('generated verify-and-push section omits conflicting round-cap parenthetical and troubleshooting documents read_only_review', () => {
    const verifyDoc = fs.readFileSync(path.join(REPO_ROOT, 'ship/sections/verify-and-push.md'), 'utf8');
    expect(verifyDoc).not.toContain('(at the cap: a stop for the owner)');
    const troubleDoc = fs.readFileSync(path.join(REPO_ROOT, 'crew/docs/troubleshooting.md'), 'utf8');
    const prCapIdx = troubleDoc.indexOf('<a id="pr-round-cap"></a>');
    expect(prCapIdx).toBeGreaterThan(-1);
    const prCapSlice = troubleDoc.slice(prCapIdx, prCapIdx + 6000);
    expect(prCapSlice).toContain('read_only_review');
  });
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
    const f = buildCappedBaseline('ruled-edit-refused');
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

describe('soft-stop recovery hint and hard/persisted-lock suppression', () => {
  test('soft PR_ROUND_CAP stop on an earlier head still surfaces read_only_review <HEAD> on a clean descendant and unlocks read-only-verify', () => {
    const f = buildCappedBaseline('soft-stop-descendant');
    const env = cleanEnv(f.state);
    const bodyPath = path.join(f.work, 'pr-body-stop.md');
    fs.writeFileSync(bodyPath, '## Summary\n\nCapped test PR.\n');
    const stopRes = runBin('gstack-ship-receipt', [
      'stop', '--body', bodyPath, '--run', 'ship-soft-stop-1',
      '--since', new Date(Date.now() - 300_000).toISOString(),
    ], f.repo, env);
    expect(stopRes.status, stopRes.stderr || stopRes.stdout).toBe(0);

    // Commit a clean descendant fix after the soft PR_ROUND_CAP stop
    fs.writeFileSync(path.join(f.repo, 'src', 'auth.ts'), "export function checkToken(t: string): boolean { return typeof t === 'string' && t.startsWith('tok_') && t.length >= 28; }\n");
    expect(sh('git', ['add', '-A'], f.repo, env).status).toBe(0);
    expect(sh('git', ['commit', '-m', 'fix: clean descendant after soft cap stop'], f.repo, env).status).toBe(0);
    const h5 = sh('git', ['rev-parse', 'HEAD'], f.repo, env).stdout.trim();

    // Under default convergence mode: clean descendant after soft cap stop self-verifies without Captain roundtrip
    const planDefault = runBin('gstack-review-plan', ['--base', 'main', '--post-review', '--adversarial-ran'], f.repo, env);
    expect(planDefault.status, planDefault.stderr).toBe(0);
    expect(planDefault.stdout).toContain('NEXT: full (read-only final review (R51):');
    expect(planDefault.stdout).toContain(`READ_ONLY_VERIFICATION: self-verified head=${h5.slice(0, 12)}`);

    // Under explicit fixed2 opt-out without approval yet: softStopOnly early-return must STILL show read_only_review <h5_head>
    const fixedEnv = { ...env, GSTACK_REVIEW_CAP_MODE: 'fixed2' };
    const planBefore = runBin('gstack-review-plan', ['--base', 'main', '--post-review', '--adversarial-ran'], f.repo, fixedEnv);
    expect(planBefore.status, planBefore.stderr).toBe(0);
    expect(planBefore.stdout).toContain('NEXT: stop (PR_ROUND_CAP:');
    const hdr = planBefore.stdout.split('\n').find(l => l.startsWith('HUMAN_DISPOSITION_REQUIRED: ')) ?? '';
    expect(hdr).toContain(`--scope "read_only_review ${h5}"`);

    // Adding that exact-HEAD approval unlocks read-only-verify cleanly
    const addAuth = runBin('gstack-approvals', [
      'add', '--ask', `Authorize one read-only final verification review at ${h5}`,
      '--scope', `read_only_review ${h5}`, '--words', 'Approved descendant read-only review',
      '--by', 'Owner', '--outcome', 'approved',
    ], f.repo, env);
    expect(addAuth.status, addAuth.stderr).toBe(0);

    const planAfter = runBin('gstack-review-plan', ['--base', 'main', '--post-review', '--adversarial-ran', '--json'], f.repo, env);
    expect(planAfter.status, planAfter.stderr).toBe(0);
    const parsed = JSON.parse(planAfter.stdout);
    expect(parsed.next.step).toBe('full');
    expect(parsed.next.readOnly).toBe(true);
    expect(parsed.branch_round_cap?.mode).toBe('read-only-verify');
    expect(parsed.branch_round_cap?.blocked).toBe(false);
  }, 60_000);

  test('display-only hint suppression: persisted rollback lock and invalid_fail_closed omit read_only_review hint without changing admission', () => {
    const f = buildCappedBaseline('persisted-lock-suppression');
    const env = cleanEnv(f.state);
    const slugDir = fs.readdirSync(path.join(f.state, 'projects'))[0]!;
    const convFile = convergenceStatePath(env, slugDir, 'feat/round-cap-guidance');
    fs.mkdirSync(path.dirname(convFile), { recursive: true });
    fs.writeFileSync(convFile, JSON.stringify({
      v: 1,
      branch: 'feat/round-cap-guidance',
      pilot_config: {
        pilot_enabled: false,
        review_cap_mode: 'fixed2',
        rollback_state: { active: true, reason: 'explicit_rollback', activated_at: new Date().toISOString() },
      },
    }) + '\n');

    const planRollback = runBin('gstack-review-plan', ['--base', 'main', '--post-review', '--adversarial-ran'], f.repo, env);
    expect(planRollback.status, planRollback.stderr).toBe(0);
    const hdrRollback = planRollback.stdout.split('\n').find(l => l.startsWith('HUMAN_DISPOSITION_REQUIRED: ')) ?? '';
    expect(hdrRollback).not.toContain('read_only_review');

    // Display-only suppression also holds under invalid_fail_closed on both --post-review and softStopOnly
    const badEnv = { ...env, GSTACK_REVIEW_CAP_MODE: 'bogus_cap_mode' };
    const gateInvalidPost = evaluateDispatchGate(f.repo, badEnv, { base: 'main', kind: 'plan', nextStep: 'full', readOnly: true, postReview: true });
    expect(gateInvalidPost?.allowed).toBe(false);
    expect(gateInvalidPost?.lines.join('\n')).not.toContain('read_only_review');
  }, 60_000);
});
