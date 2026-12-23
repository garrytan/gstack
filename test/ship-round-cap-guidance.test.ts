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
import { branchPreflightLines, branchRoundsPath, evaluateDispatchGate, readBranchRoundSummary, reconcileExternalPrHistoryFromBody, recordCapRefusal, unresolvedCapStopAt } from '../lib/branch-review-rounds';
import { placeRunEntry, prExternalPriorRounds, priorMarker, runStub } from '../lib/pr-review-history';
import { changeRunRecord } from '../lib/ship-run-record';
import { convergenceStatePath } from '../lib/review-convergence-approvals';
import { checkActiveConvergenceGuard, checkExplicitConvergenceCeilings } from '../lib/review-convergence-bridge';
import { EXIT } from '../lib/headless-artifacts';
import { readManifest } from '../lib/review-pass';
import { locate as locateApprovals } from '../lib/approval-record';
import { ensureRecordedReview, seedRecordedReview, withRecordedReview } from './helpers/recorded-review-fixture';
import { answerClaims, confirmed } from './helpers/reviewer-answer';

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
  return withRecordedReview({ root: String(env.GSTACK_STATE_ROOT), env: env }, binName, args, {}, cwd, () => sh(BIN(binName), args, cwd, env));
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
  answerClaims({ work: repo, env }, payload.findings);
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
  logReview(repo, env, 'review', { pass: 2, status: 'issues_found', findings: [confirmed({ fingerprint: 'src/auth.ts:1:r1-len', severity: 'HIGH', blocking: true }), ...r2Findings] });
  logReview(repo, env, 'codex-review', { pass: 2, status: 'issues_found', findings: r2Findings });

  // Owner fixes 2 findings + defers 1, commits with Review-Finding trailers -> H3
  const h3 = commit({
    'src/auth.ts': "export function checkToken(t: string): boolean { return typeof t === 'string' && t.startsWith('tok_') && t.length >= 16; }\n",
    'src/billing.ts': 'export function charge(cents: number): number { return Number.isFinite(cents) ? Math.max(0, Math.round(cents * 100)) : 0; }\n',
    'test/app.test.ts': 'export const ok = true; export const v = 2;\n',
  }, 'fix: address round 2 findings\n\nReview-Finding: src/auth.ts:1:r2-f1\nReview-Finding: src/billing.ts:1:r2-f2');

  for (const f of [{ fingerprint: 'src/auth.ts:1:r1-len' }, ...r2Findings]) {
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
    seedRecordedReview({ work: c.repo, env: c.env, root: c.work, tree: baseline.h2.tree });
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

  test('Clone B: exact gstack-review-plan --base main --post-review --adversarial-ran plans an ordinary full pass after 2 rounds with or without fixed2, and an unapproved read-only pass prints the read_only_review <HEAD> command', () => {
    const c = cloneSnapshot(baseline, 'clone-B-plan-exact');
    for (const env of [c.env, { ...c.env, GSTACK_REVIEW_CAP_MODE: 'fixed2' }]) {
      const plan = runBin('gstack-review-plan', [
        '--base', 'main', '--post-review', '--adversarial-ran',
      ], c.repo, env);
      expect(plan.status, plan.stderr).toBe(0);
      expect(plan.stdout).toContain('GATE_SCAN: tagged=0');
      expect(plan.stdout).toContain('NEXT: full (pass 1 reviews the whole diff)');
      expect(plan.stdout).not.toContain('READ_ONLY_VERIFICATION:');
      expect(plan.stdout).not.toContain('PR_ROUND_CAP');
      expect(plan.stdout).not.toContain('HUMAN_DISPOSITION_REQUIRED: ');
    }

    const readOnly = evaluateDispatchGate(c.repo, c.env, { kind: 'plan', nextStep: 'full', readOnly: true, base: 'main' })!;
    expect(readOnly.allowed).toBe(false);
    expect(readOnly.reason).toBe('read_only_review authorization required for exact HEAD');
    expect(readOnly.lines).toContain('UNRESOLVED_BLOCKERS: none');
    const hdr = readOnly.lines.find(l => l.startsWith('HUMAN_DISPOSITION_REQUIRED: ')) ?? '';
    expect(hdr).toContain(`gstack-approvals add --ask "Authorize one read-only final verification review at ${baseline.h4.head}" --scope "read_only_review ${baseline.h4.head}" --words '<owner exact words>' --by '<owner>' --outcome approved`);
    expect(hdr).toContain('park branch for human review (crew/docs/troubleshooting.md#pr-round-cap)');
  }, 60_000);

  test('Clone E & F: recording exact-HEAD read_only_review makes the exact --post-review plan and isolated dispatch read-only without resetting the 2-round count', () => {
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
    expect(plan.stdout).toContain('NEXT: full (pass 1 reviews the whole diff)');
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
    const mf = readManifest(path.join(f.work, 'p3-ro', 'pass-manifest.json'));
    expect(mf.read_only).toBe(true);
    expect(mf.bound_head).toBe(baseline.h4.head);

    // Complete read-only pass clean at H4 -> finish stage 2.1 clears with behavior=0
    logReview(f.repo, f.env, 'review', { pass: 3, status: 'clean', findings: [] });
    ensureRecordedReview({ work: f.repo, env: f.env, root: f.work });
    const finAfter = runBin('gstack-ship-release', [
      'finish', '--base', 'main',
      '--reviewed-tree', baseline.h4.tree,
      '--reviewed-base', baseline.mb,
      '--docs-post', f.docsPost,
      '--no-lanes-approved',
    ], f.repo, f.env);
    expect(finAfter.stdout).toContain(`ROUTE: reviewed=${baseline.h4.tree.slice(0, 12)} current=${baseline.h4.tree.slice(0, 12)} behavior=0`);
  }, 90_000);

  test('negative controls: a dirty tree and a rejected read_only_review stay refused, and wrong-HEAD or gstack self-actor approvals never authorize a read-only pass', () => {
    // 1. Dirty working tree -> ineligible, hint must NOT offer read_only_review
    const cDirty = cloneSnapshot(baseline, 'clone-neg-dirty');
    fs.appendFileSync(path.join(cDirty.repo, 'src/auth.ts'), '// dirty edit\n');
    const pDirty = runBin('gstack-review-plan', ['--base', 'main', '--post-review', '--adversarial-ran'], cDirty.repo, cDirty.env);
    expect(pDirty.status).toBe(0);
    expect(pDirty.stdout).toContain('NEXT: stop (PR_ROUND_CAP:');
    const hdrDirty = pDirty.stdout.split('\n').find(l => l.startsWith('HUMAN_DISPOSITION_REQUIRED: ')) ?? '';
    expect(hdrDirty).not.toContain('read_only_review');

    // 2. Wrong-HEAD approval (H3) and self-actor (--by gstack) at H4 authorize no read-only pass (the plan is an ordinary one),
    // and explicit rejection on H4 refuses every pass.
    const cWrong = cloneSnapshot(baseline, 'clone-neg-wrong-auth');
    expect(runBin('gstack-approvals', [
      'add', '--ask', 'Wrong head RO', '--scope', `read_only_review ${baseline.h3.head}`,
      '--words', 'Approve wrong head', '--by', 'Owner', '--outcome', 'approved',
    ], cWrong.repo, cWrong.env).status).toBe(0);
    expect(runBin('gstack-approvals', [
      'add', '--ask', 'Self RO', '--scope', `read_only_review ${baseline.h4.head}`,
      '--words', 'Self approve', '--by', 'gstack', '--outcome', 'approved',
    ], cWrong.repo, cWrong.env).status).toBe(0);
    const pWrong = runBin('gstack-review-plan', ['--base', 'main', '--post-review', '--adversarial-ran'], cWrong.repo, cWrong.env);
    expect(pWrong.status).toBe(0);
    expect(pWrong.stdout).toContain('NEXT: full (pass 1 reviews the whole diff)');
    expect(pWrong.stdout).not.toContain('READ_ONLY_VERIFICATION:');
    const roWrong = evaluateDispatchGate(cWrong.repo, cWrong.env, { kind: 'pass', nextStep: 'full', readOnly: true, base: 'main' })!;
    expect(roWrong.allowed).toBe(false);
    expect(roWrong.reason).toBe('read_only_review authorization required for exact HEAD');
    expect(runBin('gstack-approvals', [
      'add', '--ask', 'Reject H4 RO', '--scope', `read_only_review ${baseline.h4.head}`,
      '--words', 'Hold read-only review on this head', '--by', 'Owner', '--outcome', 'rejected',
    ], cWrong.repo, cWrong.env).status).toBe(0);
    const pRejected = runBin('gstack-review-plan', ['--base', 'main', '--post-review', '--adversarial-ran'], cWrong.repo, cWrong.env);
    expect(pRejected.status).toBe(0);
    expect(pRejected.stdout).toContain('NEXT: stop (Captain rejected read_only_review for this HEAD)');
    expect(pRejected.stdout).toContain('PR_ROUND_CAP: ');
    expect(pRejected.stdout).not.toContain('READ_ONLY_VERIFICATION:');
  }, 60_000);

  test('negative control: unruled blockers on the same reviewed head refuse another pass and do not offer read_only_review', () => {
    const c = cloneSnapshot(baseline, 'clone-neg-same-head');
    // Reset branch back to H2 (same head as round 2) and clear rulings
    expect(sh('git', ['reset', '--hard', baseline.h2.head], c.repo, c.env).status).toBe(0);
    const approvalsDir = path.join(c.state, 'projects', 'baseline-capped-remote', 'approvals');
    if (fs.existsSync(approvalsDir)) fs.rmSync(approvalsDir, { recursive: true, force: true });
    const p = runBin('gstack-review-plan', ['--base', 'main', '--post-review', '--adversarial-ran'], c.repo, c.env);
    expect(p.status).toBe(0);
    expect(p.stdout).toMatch(/^NEXT: stop .*open blockers on reviewed HEAD must be fixed in a new commit/m);
    expect(p.stdout).toContain('unresolved blocking findings remain on');
    expect(p.stdout).not.toContain('read_only_review');
    const outDir = path.join(c.work, 'same-head-pass');
    const d = runBin('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', outDir, '--pass', 'p3', '--', '--post-review', '--adversarial-ran',
    ], c.repo, c.env);
    expect(d.status).toBe(EXIT.refused);
    expect(d.stdout).toContain('UNRESOLVED_BLOCKERS: src/auth.ts:1:r2-f1, src/billing.ts:1:r2-f2, src/billing.ts:1:r2-f3');
    expect(fs.existsSync(path.join(outDir, 'pass-manifest.json'))).toBe(false);
    const hdr = d.stdout.split('\n').find(l => l.startsWith('HUMAN_DISPOSITION_REQUIRED: ')) ?? '';
    expect(hdr).toContain('gstack-approvals rule --finding');
    expect(hdr).not.toContain('read_only_review');
    const readOnly = evaluateDispatchGate(c.repo, c.env, { kind: 'plan', nextStep: 'full', readOnly: true, postReview: true, base: 'main' })!;
    expect(readOnly.allowed).toBe(false);
    const readOnlyHdr = readOnly.lines.find(l => l.startsWith('HUMAN_DISPOSITION_REQUIRED: ')) ?? '';
    expect(readOnlyHdr).toContain('gstack-approvals rule --finding');
    expect(readOnlyHdr).not.toContain('read_only_review');
  }, 60_000);
});

describe('lib/review-depth.ts and docs remove contradictory cap guidance', () => {
  const h = (x: Partial<History>): History => ({ fullPasses: 0, last: 'none', ...x });

  test('after 2 prior rounds an open blocker stops and a fix gets another full pass, and neither reason instructs restarting /gstack-ship', () => {
    const afterBlocker = nextStep(h({ priorFull: 2, fullPasses: 1, last: 'full', blockingOpen: true }), 'standard');
    expect(afterBlocker.step).toBe('stop');
    expect(afterBlocker.reason).not.toContain('run /gstack-ship again');

    const afterFix = nextStep(h({ priorFull: 2, fullPasses: 1, last: 'full', fixedBelow: true }), 'standard');
    expect(afterFix.step).toBe('full');
    expect(afterFix.readOnly).toBeUndefined();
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
    seedRecordedReview({ work: f.repo, env, root: f.work, tree: f.h2.tree });
    const rule = runBin('gstack-approvals', [
      'rule', '--finding', 'edit:src/auth.ts', '--head', f.h4.head,
      '--reason', 'accepted as note', '--words', 'ship with note', '--by', 'Owner',
    ], f.repo, env);
    expect(rule.status, rule.stderr).toBe(0);

    // Mutate src/auth.ts after the ruled head -> RULED_EDIT_REFUSED with EXIT=3
    fs.writeFileSync(path.join(f.repo, 'src', 'auth.ts'), "export function checkToken(t: string): boolean { return typeof t === 'string' && t.startsWith('tok_') && t.length >= 24; }\n");
    expect(sh('git', ['add', '-A'], f.repo, env).status).toBe(0);
    expect(sh('git', ['commit', '-m', 'mutate ruled file'], f.repo, env).status).toBe(0);

    const mutated = sh('git', ['rev-parse', 'HEAD'], f.repo, env).stdout.trim();
    for (const id of ['src/auth.ts:1:r1-len', 'src/auth.ts:1:r2-f1']) {
      const again = runBin('gstack-approvals', ['rule', '--finding', id, '--head', mutated, '--reason', 'accepted again', '--words', 'ship with note', '--by', 'Owner', '--owner-ref', 'DEMO-1:msg2'], f.repo, env);
      expect(again.status, again.stderr).toBe(0);
    }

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
  test('a bare PR_ROUND_CAP stop on an earlier head no longer blocks its descendant, while a reasonless stop naming a blocker still surfaces read_only_review <HEAD> and unlocks read-only-verify', () => {
    const f = buildCappedBaseline('soft-stop-descendant');
    const env = cleanEnv(f.state);
    const bodyPath = path.join(f.work, 'pr-body-stop.md');
    fs.writeFileSync(bodyPath, '## Summary\n\nCapped test PR.\n');
    const stopRes = runBin('gstack-ship-receipt', [
      'stop', '--body', bodyPath, '--run', 'ship-soft-stop-1',
      '--since', new Date(Date.now() - 300_000).toISOString(),
    ], f.repo, env);
    expect(stopRes.status, stopRes.stderr || stopRes.stdout).toBe(0);

    // Commit a clean descendant fix after the recorded stop
    fs.writeFileSync(path.join(f.repo, 'src', 'auth.ts'), "export function checkToken(t: string): boolean { return typeof t === 'string' && t.startsWith('tok_') && t.length >= 28; }\n");
    expect(sh('git', ['add', '-A'], f.repo, env).status).toBe(0);
    expect(sh('git', ['commit', '-m', 'fix: clean descendant after soft cap stop'], f.repo, env).status).toBe(0);
    const h5 = sh('git', ['rev-parse', 'HEAD'], f.repo, env).stdout.trim();

    // The stop names only the retired round cap, so the ledger keeps it verbatim and the descendant plans an ordinary pass
    const ledgerFile = branchRoundsPath(f.repo, env).file;
    const ledger = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'));
    expect(ledger.stops).toHaveLength(1);
    expect(ledger.stops[0].reason).toBe('PR_ROUND_CAP');
    const planCountOnly = runBin('gstack-review-plan', ['--base', 'main', '--post-review', '--adversarial-ran'], f.repo, env);
    expect(planCountOnly.status, planCountOnly.stderr).toBe(0);
    expect(planCountOnly.stdout).toContain('NEXT: full (pass 1 reviews the whole diff)');
    expect(planCountOnly.stdout).not.toContain('PR_ROUND_CAP: ');

    // A legacy stop that records a blocker and no reason still holds the branch
    ledger.stops[0] = { ...ledger.stops[0], reason: '', unresolved_blockers: ['src/auth.ts:1:r2-f1'] };
    fs.writeFileSync(ledgerFile, JSON.stringify(ledger, null, 2) + '\n');
    const planBefore = runBin('gstack-review-plan', ['--base', 'main', '--post-review', '--adversarial-ran'], f.repo, env);
    expect(planBefore.status, planBefore.stderr).toBe(0);
    expect(planBefore.stdout).toContain('NEXT: stop (PR_ROUND_CAP:');
    expect(planBefore.stdout).toContain('prior permanent stop lock prohibits further review rounds (stop_retroactive_unlock_forbidden)');

    // Without explicit Captain approval a read-only pass is not self-unlocked and still shows read_only_review <h5_head>
    const softStop = evaluateDispatchGate(f.repo, env, { kind: 'plan', nextStep: 'full', readOnly: true, postReview: true, base: 'main' })!;
    expect(softStop.allowed).toBe(false);
    expect(softStop.softStopOnly).toBe(true);
    const hdr = softStop.lines.find(l => l.startsWith('HUMAN_DISPOSITION_REQUIRED: ')) ?? '';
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
    expect(parsed.branch_round_cap?.mode).toBe('read-only-verify');
    expect(parsed.branch_round_cap?.blocked).toBe(false);
  }, 60_000);

  test('display-only hint suppression: prior_r171_stop_locked and corrupt persisted state omit the read_only_review hint, while a persisted rollback and an unknown cap mode change nothing', () => {
    const f = buildCappedBaseline('persisted-lock-suppression');
    const env = cleanEnv(f.state);
    const slugDir = fs.readdirSync(path.join(f.state, 'projects'))[0]!;
    const convFile = convergenceStatePath(env, slugDir, 'feat/round-cap-guidance');
    fs.mkdirSync(path.dirname(convFile), { recursive: true });
    const readOnlyGate = (gateEnv: NodeJS.ProcessEnv) =>
      evaluateDispatchGate(f.repo, gateEnv, { base: 'main', kind: 'plan', nextStep: 'full', readOnly: true })!;
    const plan = (planEnv: NodeJS.ProcessEnv) => {
      const p = runBin('gstack-review-plan', ['--base', 'main', '--post-review', '--adversarial-ran'], f.repo, planEnv);
      expect(p.status, p.stderr).toBe(0);
      expect(p.stdout).not.toContain('READ_ONLY_VERIFICATION:');
      return p.stdout;
    };

    // The retired rollback record and an unknown cap mode neither stop the ordinary plan nor hide the hint
    fs.writeFileSync(convFile, JSON.stringify({
      v: 1,
      branch: 'feat/round-cap-guidance',
      pilot_config: {
        pilot_enabled: false,
        review_cap_mode: 'fixed2',
        rollback_state: { active: true, reason: 'explicit_rollback', activated_at: new Date().toISOString() },
      },
    }) + '\n');
    for (const ignoredEnv of [env, { ...env, GSTACK_REVIEW_CAP_MODE: 'bogus_cap_mode' }]) {
      expect(plan(ignoredEnv)).toContain('NEXT: full (pass 1 reviews the whole diff)');
      const gate = readOnlyGate(ignoredEnv);
      expect(gate.allowed).toBe(false);
      expect(gate.reason).toBe('read_only_review authorization required for exact HEAD');
      expect(gate.lines.join('\n')).toContain(`--scope "read_only_review ${f.h4.head}"`);
    }

    // Real persisted locks stop the plan and never offer read_only_review
    for (const [body, reason] of [
      [JSON.stringify({ lineage: { prior_r171_stop_locked: true } }) + '\n', 'prior_r171_stop_locked'],
      ['{corrupt json\n', 'persisted_state_corrupt_json'],
    ] as const) {
      fs.writeFileSync(convFile, body);
      const stopped = plan(env);
      expect(stopped).toContain('NEXT: stop (PR_ROUND_CAP:');
      expect(stopped).toContain(reason);
      const hdr = stopped.split('\n').find(l => l.startsWith('HUMAN_DISPOSITION_REQUIRED: ')) ?? '';
      expect(hdr).not.toContain('read_only_review');
      const gate = readOnlyGate(env);
      expect(gate.allowed).toBe(false);
      expect(gate.lines.join('\n')).not.toContain('--scope "read_only_review');
    }
  }, 60_000);
});

describe.skipIf(process.platform === 'win32')('CLI self-proceed for post-review read-only verification and live convergence', () => {
  function makeSelfProceedEnv(stateDir: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
      ...cleanEnv(stateDir),
      GSTACK_STATE_DIR: stateDir,
      ...extra,
    };
    for (const k of ['GSTACK_OBJECTIVE_MAX_COST_USD', 'GSTACK_OBJECTIVE_LIST_COST_USD']) {
      if (!(k in extra)) delete env[k];
    }
    return env;
  }

  function logReviewRow(repo: string, env: NodeJS.ProcessEnv, skill: string, payload: Record<string, unknown>) {
    answerClaims({ work: repo, env }, payload.findings);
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

  function makeSelfProceedRepo(name: string, branch = 'feat/self-proceed') {
    const root = path.join(TMP_ROOT, name);
    const remote = path.join(root, 'origin.git');
    const repo = path.join(root, 'repo');
    const state = path.join(root, 'state');
    const work = path.join(root, 'work');
    for (const d of [remote, repo, state, work]) fs.mkdirSync(d, { recursive: true });
    const env = makeSelfProceedEnv(state);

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
    const fx = makeSelfProceedRepo(name);
    const h1 = fx.commit({
      'src/app.ts': 'export function calc(x: number): number { return Number.isFinite(x) ? x + 2 : 0; }\n',
    }, 'feat: round 1 implementation');
    logReviewRow(fx.repo, fx.env, 'review', {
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
    logReviewRow(fx.repo, fx.env, 'review', {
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
    logReviewRow(fx.repo, fx.env, 'codex-review', { pass: 2, status: 'clean', findings: [] });

    const h3 = fx.commit({
      'src/app.ts': 'export function calc(x: number): number { return Number.isFinite(x) ? Math.max(0, Math.round(x + 2)) : 0; }\n',
      'test/app.test.ts': 'export const ok = true; export const v = 3;\n',
    }, 'fix: post-review CI adjustment');

    return { ...fx, h1, h2, h3 };
  }

  const postReviewPlan = (fx: { repo: string }, env: NodeJS.ProcessEnv) =>
    runBin('gstack-review-plan', ['--base', 'main', '--post-review', '--adversarial-ran'], fx.repo, env);

  const expectOrdinaryFull = (stdout: string, head: string) => {
    expect(stdout).toContain('NEXT: full (pass 1 reviews the whole diff)');
    expect(stdout).toContain(`decision=post_convergence_new_head head=${head.slice(0, 12)}`);
    expect(stdout).not.toContain('PR_ROUND_CAP');
    expect(stdout).not.toContain('READ_ONLY_VERIFICATION:');
  };

  const expectRejected = (stdout: string, where: 'this HEAD' | 'an earlier commit') => {
    expect(stdout).toContain(where === 'this HEAD'
      ? 'NEXT: stop (Captain rejected read_only_review for this HEAD)'
      : 'NEXT: stop (Captain rejected read_only_review after the latest reviewed commit; explicit Captain authorization is required)');
    expect(stdout).toContain('PR_ROUND_CAP: ');
    expect(stdout).not.toContain('READ_ONLY_VERIFICATION:');
  };

  const approveReadOnly = (repo: string, env: NodeJS.ProcessEnv, sha: string) => {
    const a = runBin('gstack-approvals', [
      'add', '--ask', `Authorize one read-only review at ${sha}`, '--scope', `read_only_review ${sha}`,
      '--words', 'Approved read-only review of this commit', '--by', 'Captain', '--outcome', 'approved',
    ], repo, env);
    expect(a.status, a.stderr || a.stdout).toBe(0);
  };

  test('exact-head --post-review plans an ordinary full pass past 2 rounds, an approved read_only_review runs once per head, and rejection, ceiling, duplicate, amend and floor rejection stay fail-closed', () => {
    const fx = buildTwoRoundBranch('ro-self-verify');

    // 1. Two spent rounds plan another ordinary full pass without Captain approval
    const plan = postReviewPlan(fx, fx.env);
    expect(plan.status, plan.stderr).toBe(0);
    expectOrdinaryFull(plan.stdout, fx.h3.head);

    // 2. The retired fixed2 switch is read and caps nothing
    const fixedPlan = runBin(
      'gstack-review-plan',
      ['--base', 'main', '--post-review', '--adversarial-ran'],
      fx.repo,
      { ...fx.env, GSTACK_REVIEW_CAP_MODE: 'fixed2' },
    );
    expect(fixedPlan.status).toBe(0);
    expectOrdinaryFull(fixedPlan.stdout, fx.h3.head);

    // 3. Negative control: explicit objective cost ceiling breach preserves ceiling reason and suppresses read_only_review hint
    const costPlan = runBin(
      'gstack-review-plan',
      ['--base', 'main', '--post-review', '--adversarial-ran'],
      fx.repo,
      { ...fx.env, GSTACK_OBJECTIVE_MAX_COST_USD: '50', GSTACK_OBJECTIVE_LIST_COST_USD: '75' },
    );
    expect(costPlan.status).toBe(0);
    expect(costPlan.stdout).toContain('NEXT: stop (PR_ROUND_CAP:');
    expect(costPlan.stdout).toContain('objective cost');
    expect(costPlan.stdout).not.toContain('READ_ONLY_VERIFICATION:');
    const costHdr = costPlan.stdout.split('\n').find(l => l.startsWith('HUMAN_DISPOSITION_REQUIRED: ')) ?? '';
    expect(costHdr).not.toContain('read_only_review');

    // 4. Dispatch the single approved read-only pass on H3 cleanly end-to-end
    approveReadOnly(fx.repo, fx.env, fx.h3.head);
    const roOut = path.join(fx.work, 'ro-h3');
    const disp = runBin('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', roOut, '--pass', 'p3-ro',
      '--', '--post-review', '--adversarial-ran', '--gate-tagged', '0',
    ], fx.repo, fx.env);
    expect(disp.status, disp.stderr || disp.stdout).toBe(0);
    expect(disp.stdout).toContain(`READ_ONLY_VERIFICATION: authorized head=${fx.h3.head.slice(0, 12)}`);

    const mf = readManifest(path.join(roOut, 'pass-manifest.json'));
    expect(mf.read_only).toBe(true);
    expect(mf.bound_head).toBe(fx.h3.head);

    // 5. Negative control: second read-only dispatch on the exact same HEAD refuses — AND MUST NOT strand the in-flight p3-ro pass!
    const dup = runBin('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(fx.work, 'ro-h3-dup'), '--pass', 'p4-ro',
      '--', '--post-review', '--adversarial-ran', '--gate-tagged', '0',
    ], fx.repo, fx.env);
    expect(dup.status).toBe(EXIT.refused);
    expect(dup.stdout + dup.stderr).toContain('PR_ROUND_CAP');

    // In-flight p3-ro MUST still advance stage/resume cleanly after duplicate refusal (even after a dispatched reader cancellation!)
    const mfPathRo = path.join(roOut, 'pass-manifest.json');
    const stagedRo = runBin('gstack-review-dispatch', ['stage', '--manifest', mfPathRo, '--stage', 'red-team'], fx.repo, fx.env);
    expect(stagedRo.status, stagedRo.stderr || stagedRo.stdout).toBe(0);
    const redTeamRo = readManifest(mfPathRo).readers.find(r => r.stage === 'red-team')!;
    const sentRo = runBin('gstack-review-dispatch', [
      'sent', '--ledger', mf.ledger, '--role', redTeamRo.role!, ...(redTeamRo.name ? ['--name', redTeamRo.name] : []), '--sent', redTeamRo.file!,
    ], fx.repo, fx.env);
    expect(sentRo.status, sentRo.stderr || sentRo.stdout).toBe(0);
    const cancelRo = runBin('gstack-review-dispatch', [
      'cancel', '--ledger', mf.ledger, '--role', redTeamRo.role!, ...(redTeamRo.name ? ['--name', redTeamRo.name] : []), '--reason', 'transient timeout',
    ], fx.repo, fx.env);
    expect(cancelRo.status, cancelRo.stderr || cancelRo.stdout).toBe(0);
    const resumeRo = runBin('gstack-review-dispatch', ['resume', '--manifest', mfPathRo, '--reader', redTeamRo.reader], fx.repo, fx.env);
    expect(resumeRo.status, resumeRo.stderr || resumeRo.stdout).toBe(0);
    expect(resumeRo.stdout).toContain('STAGE_RESUME:');

    // 6. Completing the read-only pass (even issues_found) and committing H4 never carries the H3 approval over to a second read-only pass
    logReviewRow(fx.repo, fx.env, 'review', {
      pass: 3,
      status: 'issues_found',
      findings: [{ fingerprint: 'src/app.ts:1:ro-finding', severity: 'HIGH', action: 'open', blocking: true, summary: 'Found during read-only verify' }],
    });
    fx.commit({ 'src/app.ts': 'export function calc(x: number): number { return Number.isFinite(x) ? Math.max(0, Math.round(x + 3)) : 0; }\n' }, 'fix: follow up after read-only');
    const chain = evaluateDispatchGate(fx.repo, fx.env, { kind: 'pass', nextStep: 'full', readOnly: true, base: 'main' })!;
    expect(chain.allowed).toBe(false);
    expect(chain.reason).toBe('read_only_review authorization required for exact HEAD');

    // 7. Negative control on a fresh branch: explicit Captain rejection of read_only_review <H3> blocks H3 (suppressing hint) AND cannot be bypassed by amending or committing H4
    const fxRej = buildTwoRoundBranch('ro-captain-reject-no-bypass');
    const rej = runBin('gstack-approvals', [
      'add', '--ask', `Reject RO at ${fxRej.h3.head}`,
      '--scope', `read_only_review ${fxRej.h3.head}`,
      '--words', 'Hold final review until API contract settles',
      '--by', 'Captain', '--outcome', 'rejected',
    ], fxRej.repo, fxRej.env);
    expect(rej.status, rej.stderr).toBe(0);
    const rejPlan = runBin('gstack-review-plan', ['--base', 'main', '--post-review', '--adversarial-ran'], fxRej.repo, fxRej.env);
    expect(rejPlan.status).toBe(0);
    expectRejected(rejPlan.stdout, 'this HEAD');
    const rejHdr = rejPlan.stdout.split('\n').find(l => l.startsWith('HUMAN_DISPOSITION_REQUIRED: ')) ?? '';
    expect(rejHdr).not.toContain('read_only_review');

    // Amending H3 (zero code changes, sibling commit) MUST NOT bypass Captain rejection
    fxRej.git(['commit', '--amend', '--no-edit', '--date', '2026-12-21T03:00:00Z']);
    const amendBypass = runBin('gstack-review-plan', ['--base', 'main', '--post-review', '--adversarial-ran'], fxRej.repo, fxRej.env);
    expect(amendBypass.status).toBe(0);
    expectRejected(amendBypass.stdout, 'an earlier commit');

    const h4Rej = fxRej.commit({ 'src/app.ts': 'export function calc(x: number): number { return Number.isFinite(x) ? Math.max(0, Math.round(x + 4)) : 0; }\n' }, 'fix: try bypassing rejection');
    const rejBypass = runBin('gstack-review-plan', ['--base', 'main', '--post-review', '--adversarial-ran'], fxRej.repo, fxRej.env);
    expect(rejBypass.status).toBe(0);
    expectRejected(rejBypass.stdout, 'an earlier commit');

    // Floor-commit rejection (rejecting read_only_review <h2.head>) also blocks descendant h3
    const fxFloorRej = buildTwoRoundBranch('ro-floor-reject');
    expect(runBin('gstack-approvals', [
      'add', '--ask', `Reject RO at floor ${fxFloorRej.h2.head}`,
      '--scope', `read_only_review ${fxFloorRej.h2.head}`,
      '--words', 'Hold read-only verification at floor commit',
      '--by', 'Captain', '--outcome', 'rejected',
    ], fxFloorRej.repo, fxFloorRej.env).status).toBe(0);
    const floorRejPlan = runBin('gstack-review-plan', ['--base', 'main', '--post-review', '--adversarial-ran'], fxFloorRej.repo, fxFloorRej.env);
    expect(floorRejPlan.status).toBe(0);
    expectRejected(floorRejPlan.stdout, 'an earlier commit');

    // Explicit Captain approval on H4 still unlocks H4 cleanly
    const appH4 = runBin('gstack-approvals', [
      'add', '--ask', `Approve RO at ${h4Rej.head}`,
      '--scope', `read_only_review ${h4Rej.head}`,
      '--words', 'Approved after contract settled',
      '--by', 'Captain', '--outcome', 'approved',
    ], fxRej.repo, fxRej.env);
    expect(appH4.status, appH4.stderr).toBe(0);
    const okH4 = runBin('gstack-review-plan', ['--base', 'main', '--post-review', '--adversarial-ran'], fxRej.repo, fxRej.env);
    expect(okH4.status).toBe(0);
    expect(okH4.stdout).toContain(`READ_ONLY_VERIFICATION: authorized head=${h4Rej.head.slice(0, 12)}`);
  }, 90_000);

  test('malformed timestamps on read_only_review approval rows fail closed (+Infinity for rejected, -Infinity for approved) without false pre-floor blocks', () => {
    const patchLastRowTs = (repo: string, branch: string, env: NodeJS.ProcessEnv, recordedAt: string, dateVal: string) => {
      const loc = locateApprovals({ cwd: repo, branch, env });
      if ('code' in loc) throw new Error(`locateApprovals failed: ${loc.code}`);
      const rows = fs.readFileSync(loc.file, 'utf8').trim().split('\n').map(l => JSON.parse(l));
      rows[rows.length - 1].recorded_at = recordedAt;
      rows[rows.length - 1].date = dateVal;
      fs.writeFileSync(loc.file, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
    };

    // 1. Pre-floor malformed rejection on H1 (strict ancestor of floor H2) MUST NOT falsely block H3
    const fxPre = buildTwoRoundBranch('ro-malformed-ts-prefloor');
    expect(runBin('gstack-approvals', [
      'add', '--ask', 'Old pre-floor hold', '--scope', `read_only_review ${fxPre.h1.head}`,
      '--words', 'Old pre-floor hold', '--by', 'Captain', '--outcome', 'rejected',
    ], fxPre.repo, fxPre.env).status).toBe(0);
    patchLastRowTs(fxPre.repo, fxPre.branch, fxPre.env, 'not-a-timestamp', 'also-invalid');
    const prePlan = runBin('gstack-review-plan', ['--base', 'main', '--post-review', '--adversarial-ran'], fxPre.repo, fxPre.env);
    expect(prePlan.status, prePlan.stderr).toBe(0);
    expectOrdinaryFull(prePlan.stdout, fxPre.h3.head);

    // 2. Malformed-timestamp rejection at H3 MUST beat a valid-timestamp approval at H3 (+Infinity > finite ts)
    const fxSame = buildTwoRoundBranch('ro-malformed-ts-same-head');
    expect(runBin('gstack-approvals', [
      'add', '--ask', 'Approve H3', '--scope', `read_only_review ${fxSame.h3.head}`,
      '--words', 'Approved earlier', '--by', 'Captain', '--outcome', 'approved',
    ], fxSame.repo, fxSame.env).status).toBe(0);
    expect(runBin('gstack-approvals', [
      'add', '--ask', 'Reject H3', '--scope', `read_only_review ${fxSame.h3.head}`,
      '--words', 'Rejected with corrupt timestamp', '--by', 'Captain', '--outcome', 'rejected',
    ], fxSame.repo, fxSame.env).status).toBe(0);
    patchLastRowTs(fxSame.repo, fxSame.branch, fxSame.env, 'not-a-timestamp', 'also-invalid');
    const samePlan = runBin('gstack-review-plan', ['--base', 'main', '--post-review', '--adversarial-ran'], fxSame.repo, fxSame.env);
    expect(samePlan.status).toBe(0);
    expectRejected(samePlan.stdout, 'this HEAD');

    // 3. Malformed-timestamp rejection on a sibling amended commit MUST still block descendant H4 (nonFiniteTs && !strictlyPredatesFloor)
    fxSame.git(['commit', '--amend', '--no-edit', '--date', '2026-12-21T04:00:00Z']);
    const h4Sibling = fxSame.commit({ 'src/app.ts': 'export function calc(x: number): number { return Number.isFinite(x) ? Math.max(0, Math.round(x + 5)) : 0; }\n' }, 'fix: post-amend commit');
    const sibPlan = runBin('gstack-review-plan', ['--base', 'main', '--post-review', '--adversarial-ran'], fxSame.repo, fxSame.env);
    expect(sibPlan.status).toBe(0);
    expectRejected(sibPlan.stdout, 'an earlier commit');
    expect(h4Sibling.head).toHaveLength(40);

    // 4. Malformed-timestamp approved row (-Infinity) MUST NOT beat a valid-timestamp rejected row on H3
    const fxBadApp = buildTwoRoundBranch('ro-malformed-ts-approved');
    expect(runBin('gstack-approvals', [
      'add', '--ask', 'Reject H3', '--scope', `read_only_review ${fxBadApp.h3.head}`,
      '--words', 'Valid rejection', '--by', 'Captain', '--outcome', 'rejected',
    ], fxBadApp.repo, fxBadApp.env).status).toBe(0);
    expect(runBin('gstack-approvals', [
      'add', '--ask', 'Corrupt approve H3', '--scope', `read_only_review ${fxBadApp.h3.head}`,
      '--words', 'Corrupt-timestamp approval must not win', '--by', 'Captain', '--outcome', 'approved',
    ], fxBadApp.repo, fxBadApp.env).status).toBe(0);
    patchLastRowTs(fxBadApp.repo, fxBadApp.branch, fxBadApp.env, 'invalid-date', 'also-invalid');
    const badAppPlan = runBin('gstack-review-plan', ['--base', 'main', '--post-review', '--adversarial-ran'], fxBadApp.repo, fxBadApp.env);
    expect(badAppPlan.status).toBe(0);
    expectRejected(badAppPlan.stdout, 'this HEAD');
  }, 60_000);

  test('fail-closed countertests: active same-head cap-refusal stop, convergence stop H4 bypass (with or without a persisted rollback record), and unlocated blockers stay blocked', () => {
    const fx = makeSelfProceedRepo('ro-same-head-refusal');
    const h1 = fx.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 2; }\n' }, 'feat: v1');
    logReviewRow(fx.repo, fx.env, 'review', {
      pass: 1,
      status: 'issues_found',
      findings: [{ root_cause_id: 'src/app.ts:1:nan', severity: 'HIGH', action: 'open', blocking: true, path: 'src/app.ts', line: 1, summary: 'NaN', evidence: { reproducer_type: 'test_case', reference: 'test/app.test.ts', revision_sha: h1.head } }],
    });
    const h2 = fx.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 3; }\n' }, 'fix: still broken');
    logReviewRow(fx.repo, fx.env, 'review', {
      pass: 2,
      status: 'issues_found',
      findings: [{ root_cause_id: 'src/app.ts:1:nan', severity: 'HIGH', action: 'open', blocking: true, reopened: true, path: 'src/app.ts', line: 1, summary: 'NaN still present', evidence: { reproducer_type: 'test_case', reference: 'test/app.test.ts', revision_sha: h2.head } }],
    });
    // Another review of H2, which already reported the finding again, refuses with PR_ROUND_CAP and records a cap-refusal stop at H2
    const p3 = runBin('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(fx.work, 'p3-fail'), '--pass', 'p3',
      '--', '--pass', '2', '--last', 'full', '--fixed-blocking', '--gate-tagged', '0',
    ], fx.repo, fx.env);
    expect(p3.status).toBe(EXIT.refused);
    expect(p3.stdout + p3.stderr).toContain('convergence stopped (stop_captain_rescope: ineffective_fix_loop,repeated_identical_findings)');

    // Slapping --post-review on the exact same refused HEAD H2 MUST NOT bypass the same-head cap-refusal stop
    const bypass = runBin('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(fx.work, 'p3-bypass'), '--pass', 'p3-ro',
      '--', '--pass', '2', '--last', 'full', '--fixed-blocking', '--post-review', '--gate-tagged', '0',
    ], fx.repo, fx.env);
    expect(bypass.status).toBe(EXIT.refused);
    expect(bypass.stdout + bypass.stderr).toContain('PR_ROUND_CAP');

    // A persisted rollback record caps nothing and clears nothing: the recorded convergence stop still blocks H2
    const summary = readBranchRoundSummary(fx.repo, fx.env)!;
    const convFile = convergenceStatePath(fx.env, summary.slug, fx.branch);
    fs.mkdirSync(path.dirname(convFile), { recursive: true });
    fs.writeFileSync(convFile, JSON.stringify({
      v: 1,
      branch: fx.branch,
      pilot_config: {
        pilot_enabled: false,
        review_cap_mode: 'fixed2',
        rollback_state: { active: true, reason: 'explicit_rollback', activated_at: new Date().toISOString() },
      },
    }) + '\n');
    const rbPlan = runBin('gstack-review-plan', ['--base', 'main', '--post-review', '--adversarial-ran'], fx.repo, fx.env);
    expect(rbPlan.status).toBe(0);
    expect(rbPlan.stdout).toContain('NEXT: stop (PR_ROUND_CAP:');
    expect(rbPlan.stdout).toContain('convergence stopped (stop_captain_rescope: ineffective_fix_loop,repeated_identical_findings)');
    expect(rbPlan.stdout).not.toContain('READ_ONLY_VERIFICATION:');

    // A new commit H3 gets an ordinary review, never a read-only one through --post-review, and the finding still blocks shipping there
    const h3 = fx.commit({ 'src/app.ts': 'export function calc(x: number): number { return Number.isFinite(x) ? x + 4 : 0; }\n' }, 'fix: handle NaN');
    const nextH3 = runBin('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(fx.work, 'p4-next'), '--pass', 'p4',
      '--', '--post-review', '--adversarial-ran', '--gate-tagged', '0',
    ], fx.repo, fx.env);
    expect(nextH3.status, nextH3.stdout + nextH3.stderr).toBe(0);
    expect(nextH3.stdout).not.toContain('READ_ONLY_VERIFICATION:');
    expect(readBranchRoundSummary(fx.repo, fx.env)!.records.at(-1)!.read_only).toBeUndefined();
    const heldH3 = unresolvedCapStopAt(fx.repo, fx.env, { head: h3.head, tree: h3.tree, base: 'main' });
    expect(heldH3.blocked && heldH3.reason).toContain('unresolved cap-stop blockers');

    // Unlocated/corrupt blocking findings at R2 MUST NOT be self-cleared via --post-review on descendant H3: an ordinary full review runs and shipping stays blocked
    const fxUnloc = buildTwoRoundBranch('ro-unlocated-blocker');
    const unlocLog = branchRoundsPath(fxUnloc.repo, fxUnloc.env).reviewLog;
    fs.appendFileSync(unlocLog, JSON.stringify({
      skill: 'review', via: 'ship', pass: 2, commit: fxUnloc.h2.head.slice(0, 8), commit_full: fxUnloc.h2.head,
      completed: true, converged: false, status: 'issues_found', status_source: 'derived',
      findings_file: path.join(fxUnloc.work, 'missing-derived.jsonl'),
    }) + '\n');
    const unlocPlan = runBin('gstack-review-plan', ['--base', 'main', '--post-review', '--adversarial-ran'], fxUnloc.repo, fxUnloc.env);
    expect(unlocPlan.status).toBe(0);
    expect(unlocPlan.stdout).toMatch(/^NEXT: full /m);
    expect(unlocPlan.stdout).toContain('UNTRUSTED_EARLIER_PASS: ');
    expect(unlocPlan.stdout).toContain('EARLIER_OPEN: src/app.ts:1:r1-edge');
    expect(unlocPlan.stdout).not.toContain('READ_ONLY_VERIFICATION:');
    expect(unresolvedCapStopAt(fxUnloc.repo, fxUnloc.env, { head: fxUnloc.h3.head, tree: fxUnloc.h3.tree, base: 'main' }).blocked).toBe(true);
  }, 90_000);

  test('verified in-scope blocker fixes past round 2 and post-convergence new-HEAD fixes self-proceed via live convergence without Captain pause', () => {
    const fx = buildTwoRoundBranch('conv-fix-past-r2');
    const p3Out = path.join(fx.work, 'p3-conv');
    const p3 = runBin('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', p3Out, '--pass', 'p3',
      '--', '--gate-tagged', '0',
    ], fx.repo, fx.env);
    expect(p3.status, p3.stderr || p3.stdout).toBe(0);
    expect(p3.stdout).toContain('CONVERGENCE_CONTINUE:');
    expect(p3.stdout).toContain('decision=post_convergence_new_head');
    expect(p3.stdout).not.toContain('NEXT: stop');
  }, 90_000);

  test('checkReadOnlyReviewRejection honors custom env.GSTACK_PROJECT_SLUG mismatch and fails closed on locate() error', () => {
    const fx = buildTwoRoundBranch('ro-custom-slug-mismatch');
    const customEnv: NodeJS.ProcessEnv = { ...fx.env, GSTACK_PROJECT_SLUG: 'custom-env-slug-ro' };
    // Re-log rounds under customEnv so branch summary and approval record share custom-env-slug-ro
    const fxCustom = makeSelfProceedRepo('ro-custom-slug-only');
    const cEnv: NodeJS.ProcessEnv = { ...fxCustom.env, GSTACK_PROJECT_SLUG: 'custom-env-slug-ro' };
    const h1 = fxCustom.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 2; }\n' }, 'feat: r1');
    logReviewRow(fxCustom.repo, cEnv, 'review', {
      pass: 1, status: 'issues_found', issues_found: 1, blocking_count: 1,
      findings: [{ fingerprint: 'src/app.ts:1:r1', root_cause_id: 'src/app.ts:1:r1', severity: 'HIGH', action: 'open', blocking: true, path: 'src/app.ts', line: 1, summary: 'fix', evidence: { reproducer_type: 'test_case', reference: 'test/app.test.ts', revision_sha: h1.head } }],
    });
    const h2 = fxCustom.commit({ 'src/app.ts': 'export function calc(x: number): number { return Math.max(0, x + 2); }\n' }, 'fix: r1');
    logReviewRow(fxCustom.repo, cEnv, 'review', {
      pass: 2, status: 'clean', issues_found: 0, blocking_count: 0,
      findings: [{ fingerprint: 'src/app.ts:1:r1', root_cause_id: 'src/app.ts:1:r1', severity: 'HIGH', action: 'closed', status: 'verified_closed', blocking: true, path: 'src/app.ts', line: 1, summary: 'fix', evidence: { reproducer_type: 'test_case', reference: 'test/app.test.ts', revision_sha: h2.head } }],
    });
    const h3 = fxCustom.commit({ 'src/app.ts': 'export function calc(x: number): number { return Math.max(0, Math.round(x + 2)); }\n' }, 'fix: r3');
    expect(runBin('gstack-approvals', [
      'add', '--ask', `Reject RO at ${h3.head}`, '--scope', `read_only_review ${h3.head}`,
      '--words', 'Hold final review under custom slug', '--by', 'Captain', '--outcome', 'rejected',
    ], fxCustom.repo, cEnv).status).toBe(0);

    // Programmatic evaluateDispatchGate call where process.env.GSTACK_PROJECT_SLUG !== cEnv.GSTACK_PROJECT_SLUG must still honor rejection
    const gate = evaluateDispatchGate(fxCustom.repo, cEnv, { kind: 'plan', nextStep: 'full', readOnly: true, postReview: true, base: 'main' });
    expect(gate?.allowed).toBe(false);
    expect(gate?.reason ?? gate?.lines.join('\n')).toContain('Captain rejected read_only_review');

    // Dangling symlink at approvals directory causes locate()/probe error while hasApprovalsSource is true -> fail closed
    const validLoc = locateApprovals({ cwd: fx.repo, branch: fx.branch, env: fx.env });
    if ('code' in validLoc) throw new Error(validLoc.code);
    const appDir = path.dirname(validLoc.file);
    fs.mkdirSync(path.dirname(appDir), { recursive: true });
    fs.symlinkSync(path.join(TMP_ROOT, 'nonexistent-dangling-approvals-target'), appDir);
    const gateErr = evaluateDispatchGate(fx.repo, fx.env, { kind: 'plan', nextStep: 'full', readOnly: true, postReview: true, base: 'main' });
    expect(gateErr?.allowed).toBe(false);
  }, 90_000);

  test('read_only_review approval state matrix covers pending, standing, and pre-floor approved cells across exact_head, floor, and pre_floor', () => {
    const addRow = (repo: string, env: NodeJS.ProcessEnv, sha: string, outcome: 'approved' | 'rejected' | 'pending' | 'standing') => {
      const r = runBin('gstack-approvals', [
        'add', '--ask', `Row ${outcome} ${sha.slice(0, 8)}`, '--scope', `read_only_review ${sha}`,
        '--words', `Decision ${outcome}`, '--by', 'Captain', '--outcome', outcome,
      ], repo, env);
      expect(r.status, r.stderr).toBe(0);
    };
    const unapprovedReadOnly = (repo: string, env: NodeJS.ProcessEnv) => {
      const g = evaluateDispatchGate(repo, env, { kind: 'plan', nextStep: 'full', readOnly: true, base: 'main' })!;
      expect(g.allowed).toBe(false);
      return g.reason;
    };

    // exact_head x pending and exact_head x standing: ignored alone (an ordinary full pass, with or without fixed2, and no read-only grant) and preserves prior rejectedAtHead
    for (const action of ['pending', 'standing'] as const) {
      const fx = buildTwoRoundBranch(`ro-matrix-exact-${action}`);
      addRow(fx.repo, fx.env, fx.h3.head, action);
      const fixed = runBin('gstack-review-plan', ['--base', 'main', '--post-review', '--adversarial-ran'], fx.repo, { ...fx.env, GSTACK_REVIEW_CAP_MODE: 'fixed2' });
      expectOrdinaryFull(fixed.stdout, fx.h3.head);
      const conv = runBin('gstack-review-plan', ['--base', 'main', '--post-review', '--adversarial-ran'], fx.repo, fx.env);
      expectOrdinaryFull(conv.stdout, fx.h3.head);
      expect(unapprovedReadOnly(fx.repo, fx.env)).toBe('read_only_review authorization required for exact HEAD');

      addRow(fx.repo, fx.env, fx.h3.head, 'rejected');
      addRow(fx.repo, fx.env, fx.h3.head, action);
      const afterRej = runBin('gstack-review-plan', ['--base', 'main', '--post-review', '--adversarial-ran'], fx.repo, fx.env);
      expectRejected(afterRej.stdout, 'this HEAD');
    }

    // floor_or_post_floor_head x pending and standing: neither blocks alone nor clears prior floor rejection
    for (const action of ['pending', 'standing'] as const) {
      const fx = buildTwoRoundBranch(`ro-matrix-floor-${action}`);
      addRow(fx.repo, fx.env, fx.h2.head, action);
      const alone = runBin('gstack-review-plan', ['--base', 'main', '--post-review', '--adversarial-ran'], fx.repo, fx.env);
      expectOrdinaryFull(alone.stdout, fx.h3.head);

      addRow(fx.repo, fx.env, fx.h2.head, 'rejected');
      addRow(fx.repo, fx.env, fx.h2.head, action);
      const afterRej = runBin('gstack-review-plan', ['--base', 'main', '--post-review', '--adversarial-ran'], fx.repo, fx.env);
      expectRejected(afterRej.stdout, 'an earlier commit');
    }

    // pre_floor_head x approved: never grants HEAD a read-only pass, and clears a prior post-floor-timestamped rejection on H1
    {
      const fx = buildTwoRoundBranch('ro-matrix-prefloor-approved');
      addRow(fx.repo, fx.env, fx.h1.head, 'rejected');
      const blockedByPostFloorTsRej = runBin('gstack-review-plan', ['--base', 'main', '--post-review', '--adversarial-ran'], fx.repo, fx.env);
      expectRejected(blockedByPostFloorTsRej.stdout, 'an earlier commit');
      addRow(fx.repo, fx.env, fx.h1.head, 'approved');
      // Patch approved row timestamp strictly later than rejected row so approved supersedes rejected on H1 deterministically
      const loc = locateApprovals({ cwd: fx.repo, branch: fx.branch, env: fx.env });
      if ('code' in loc) throw new Error(loc.code);
      const rows = fs.readFileSync(loc.file, 'utf8').trim().split('\n').map(l => JSON.parse(l));
      rows[rows.length - 1].recorded_at = new Date(Date.now() + 60_000).toISOString();
      fs.writeFileSync(loc.file, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
      const fixed = runBin('gstack-review-plan', ['--base', 'main', '--post-review', '--adversarial-ran'], fx.repo, { ...fx.env, GSTACK_REVIEW_CAP_MODE: 'fixed2' });
      expectOrdinaryFull(fixed.stdout, fx.h3.head);
      const cleared = runBin('gstack-review-plan', ['--base', 'main', '--post-review', '--adversarial-ran'], fx.repo, fx.env);
      expectOrdinaryFull(cleared.stdout, fx.h3.head);
      expect(unapprovedReadOnly(fx.repo, fx.env)).toBe('read_only_review authorization required for exact HEAD');
    }

    // pre_floor_head x pending and standing: neither grants a read-only pass nor blocks the descendant's ordinary pass
    for (const action of ['pending', 'standing'] as const) {
      const fx = buildTwoRoundBranch(`ro-matrix-prefloor-${action}`);
      addRow(fx.repo, fx.env, fx.h1.head, action);
      const fixed = runBin('gstack-review-plan', ['--base', 'main', '--post-review', '--adversarial-ran'], fx.repo, { ...fx.env, GSTACK_REVIEW_CAP_MODE: 'fixed2' });
      expectOrdinaryFull(fixed.stdout, fx.h3.head);
      const conv = runBin('gstack-review-plan', ['--base', 'main', '--post-review', '--adversarial-ran'], fx.repo, fx.env);
      expectOrdinaryFull(conv.stdout, fx.h3.head);
      expect(unapprovedReadOnly(fx.repo, fx.env)).toBe('read_only_review authorization required for exact HEAD');
    }
  }, 120_000);

  test('persisted_state_corrupt_json remains recoverable, and a persisted rollback or fixed2 switch no longer blocks a clean branch or records a stop', () => {
    // 1. Corrupt convergence JSON records persisted_state_corrupt_json (NOT persisted_rollback_active) and recovers cleanly once deleted
    const fxCorrupt = buildTwoRoundBranch('ro-corrupt-conv-recover');
    const sumCorrupt = readBranchRoundSummary(fxCorrupt.repo, fxCorrupt.env)!;
    const convCorruptFile = convergenceStatePath(fxCorrupt.env, sumCorrupt.slug, fxCorrupt.branch);
    fs.mkdirSync(path.dirname(convCorruptFile), { recursive: true });
    fs.writeFileSync(convCorruptFile, '{corrupt json\n');

    const corruptDisp = runBin('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(fxCorrupt.work, 'corrupt-p3'), '--pass', 'p3-corrupt',
      '--', '--post-review', '--adversarial-ran', '--gate-tagged', '0',
    ], fxCorrupt.repo, fxCorrupt.env);
    expect(corruptDisp.status).toBe(EXIT.refused);
    expect(corruptDisp.stdout + corruptDisp.stderr).toContain('persisted_state_corrupt_json');
    expect(corruptDisp.stdout + corruptDisp.stderr).not.toContain('persisted_rollback_active');

    // Delete corrupt file -> explicit Captain approval on H3 AND clean descendant H4 recover cleanly (no permanent lock!)
    fs.rmSync(convCorruptFile, { force: true });
    expect(runBin('gstack-approvals', [
      'add', '--ask', `Approve RO at ${fxCorrupt.h3.head}`, '--scope', `read_only_review ${fxCorrupt.h3.head}`,
      '--words', 'Proceed after corrupt file cleared', '--by', 'Captain', '--outcome', 'approved',
    ], fxCorrupt.repo, fxCorrupt.env).status).toBe(0);
    const afterRepairExplicit = evaluateDispatchGate(fxCorrupt.repo, fxCorrupt.env, { kind: 'plan', nextStep: 'full', readOnly: true, postReview: true, base: 'main' });
    expect(afterRepairExplicit?.allowed).toBe(true);
    const h4Recover = fxCorrupt.commit({ 'src/app.ts': 'export function calc(x: number): number { return Number.isFinite(x) ? Math.max(0, Math.round(x + 9)) : 0; }\n' }, 'fix: clean after corrupt recovery');
    const afterRepairH4 = evaluateDispatchGate(fxCorrupt.repo, fxCorrupt.env, { kind: 'plan', nextStep: 'full', readOnly: true, postReview: true, base: 'main' });
    expect(afterRepairH4?.allowed).toBe(true);
    expect(h4Recover.head).toHaveLength(40);

    // 2. A persisted rollback record is read without error and caps nothing
    const fxRb = buildTwoRoundBranch('ro-clean-rollback');
    const sumRb = readBranchRoundSummary(fxRb.repo, fxRb.env)!;
    const rbFile = convergenceStatePath(fxRb.env, sumRb.slug, fxRb.branch);
    fs.mkdirSync(path.dirname(rbFile), { recursive: true });
    fs.writeFileSync(rbFile, JSON.stringify({
      v: 1,
      branch: fxRb.branch,
      pilot_config: {
        pilot_enabled: false,
        review_cap_mode: 'fixed2',
        rollback_state: { active: true, reason: 'explicit_rollback', activated_at: new Date().toISOString() },
      },
    }) + '\n');
    const rbPlan = runBin('gstack-review-plan', ['--base', 'main', '--post-review', '--adversarial-ran'], fxRb.repo, fxRb.env);
    expect(rbPlan.status).toBe(0);
    expectOrdinaryFull(rbPlan.stdout, fxRb.h3.head);
    expect(rbPlan.stdout).not.toContain('persisted_rollback_active');

    // 3. Dispatching --post-review under the retired fixed2 switch admits an ordinary pass and records no stop
    const fxFixed = buildTwoRoundBranch('ro-fixed2-recover');
    const fixedDisp = runBin('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(fxFixed.work, 'fixed-p3'), '--pass', 'p3-fixed',
      '--', '--post-review', '--adversarial-ran', '--gate-tagged', '0',
    ], fxFixed.repo, { ...fxFixed.env, GSTACK_REVIEW_CAP_MODE: 'fixed2' });
    expect(fixedDisp.status, fixedDisp.stderr || fixedDisp.stdout).toBe(0);
    expectOrdinaryFull(fixedDisp.stdout, fxFixed.h3.head);
    const fixedMf = readManifest(path.join(fxFixed.work, 'fixed-p3', 'pass-manifest.json'));
    expect(fixedMf.read_only).toBeUndefined();
    expect(fixedMf.bound_head).toBe(fxFixed.h3.head);
    expect(readBranchRoundSummary(fxFixed.repo, fxFixed.env)!.stops).toEqual([]);
  }, 90_000);

  test('an approved read-only --post-review pass enforces ceilings and Captain rejection across render and standalone Step 11 voices after 2 and 3 rounds, while rollback and unknown cap modes block nothing', () => {
    const fx = buildTwoRoundBranch('ro-voices-guards');
    const roOut = path.join(fx.work, 'ro-step9');
    // Dispatch the approved --post-review pass WITHOUT --adversarial-ran so Step 11 voices remain eligible
    approveReadOnly(fx.repo, fx.env, fx.h3.head);
    const disp = runBin('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', roOut, '--pass', 'p3-ro',
      '--', '--post-review', '--gate-tagged', '0',
    ], fx.repo, fx.env);
    expect(disp.status, disp.stderr || disp.stdout).toBe(0);
    expect(disp.stdout).toContain(`READ_ONLY_VERIFICATION: authorized head=${fx.h3.head.slice(0, 12)}`);

    // Active render continues cleanly under the approval and blocks under cost/elapsed ceiling
    const renderOk = evaluateDispatchGate(fx.repo, fx.env, { kind: 'render', out: roOut, role: 'red-team', base: 'main' });
    expect(renderOk?.allowed).toBe(true);
    const renderElapsedBlocked = evaluateDispatchGate(
      fx.repo,
      { ...fx.env, GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS: '0.00001' },
      { kind: 'render', out: roOut, role: 'red-team', base: 'main' },
    );
    expect(renderElapsedBlocked?.allowed).toBe(false);

    // Log clean Step 9 review on H3
    logReviewRow(fx.repo, fx.env, 'review', { pass: 3, status: 'clean', issues_found: 0, blocking_count: 0, findings: [] });

    // Standalone pass --voices & plan voices MUST block on cost cap, elapsed cap and Captain rejection; an unknown cap mode or a persisted rollback blocks nothing
    const passVoicesCost = evaluateDispatchGate(fx.repo, { ...fx.env, GSTACK_OBJECTIVE_MAX_COST_USD: '50', GSTACK_OBJECTIVE_LIST_COST_USD: '75' }, { kind: 'pass', voicesOnly: true, nextStep: 'voices', base: 'main' });
    expect(passVoicesCost?.allowed).toBe(false);
    expect(passVoicesCost?.reason).toContain('objective cost');

    const passVoicesInvalid = evaluateDispatchGate(fx.repo, { ...fx.env, GSTACK_REVIEW_CAP_MODE: 'bogus_cap_mode' }, { kind: 'pass', voicesOnly: true, nextStep: 'voices', base: 'main' });
    expect(passVoicesInvalid?.allowed, passVoicesInvalid?.reason).toBe(true);
    expect(passVoicesInvalid?.mode).toBe('non-round');

    const sumV = readBranchRoundSummary(fx.repo, fx.env)!;
    const rbFileV = convergenceStatePath(fx.env, sumV.slug, fx.branch);
    fs.mkdirSync(path.dirname(rbFileV), { recursive: true });
    fs.writeFileSync(rbFileV, JSON.stringify({
      v: 1, branch: fx.branch,
      pilot_config: { pilot_enabled: false, review_cap_mode: 'fixed2', rollback_state: { active: true, reason: 'explicit_rollback', activated_at: new Date().toISOString() } },
    }) + '\n');
    const passVoicesRb = evaluateDispatchGate(fx.repo, fx.env, { kind: 'pass', voicesOnly: true, nextStep: 'voices', base: 'main' });
    expect(passVoicesRb?.allowed, passVoicesRb?.reason).toBe(true);
    expect(passVoicesRb?.mode).toBe('non-round');
    fs.rmSync(rbFileV, { force: true });

    // Positive control: without blocks, standalone pass --voices succeeds and creates a voices_only manifest
    const voicesOut = path.join(fx.work, 'ro-voices');
    const passVoicesOk = runBin('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', voicesOut, '--pass', 'p3-voices', '--voices',
      '--', '--pass', '1', '--last', 'full', '--gate-tagged', '1',
    ], fx.repo, fx.env);
    expect(passVoicesOk.status, passVoicesOk.stderr || passVoicesOk.stdout).toBe(0);
    const voicesMf = path.join(voicesOut, 'pass-manifest.json');

    // Stage --stage voices on the voices_only manifest MUST also block under cost cap and Captain rejection
    const stageVoicesCost = evaluateDispatchGate(fx.repo, { ...fx.env, GSTACK_OBJECTIVE_MAX_COST_USD: '50', GSTACK_OBJECTIVE_LIST_COST_USD: '75' }, { kind: 'stage', manifestPath: voicesMf, stage: 'voices', base: 'main' });
    expect(stageVoicesCost?.allowed).toBe(false);
    expect(stageVoicesCost?.reason).toContain('objective cost');

    expect(runBin('gstack-approvals', [
      'add', '--ask', `Reject voices at ${fx.h3.head}`, '--scope', `read_only_review ${fx.h3.head}`,
      '--words', 'Stop Step 11 voices on this HEAD', '--by', 'Captain', '--outcome', 'rejected',
    ], fx.repo, fx.env).status).toBe(0);
    const passVoicesRej = evaluateDispatchGate(fx.repo, fx.env, { kind: 'pass', voicesOnly: true, nextStep: 'voices', base: 'main' });
    expect(passVoicesRej?.allowed).toBe(false);
    expect(passVoicesRej?.reason).toContain('Captain rejected read_only_review');
    const stageVoicesRej = evaluateDispatchGate(fx.repo, fx.env, { kind: 'stage', manifestPath: voicesMf, stage: 'voices', base: 'main' });
    expect(stageVoicesRej?.allowed).toBe(false);
    expect(stageVoicesRej?.reason).toContain('Captain rejected read_only_review');

    // After 3 rounds standalone pass --voices also blocks on Captain read_only_review rejection
    const fxR3 = buildTwoRoundBranch('ro-r3-voices-reject');
    const p3Out = path.join(fxR3.work, 'p3-conv');
    expect(runBin('gstack-review-dispatch', ['pass', '--base', 'main', '--out', p3Out, '--pass', 'p3', '--', '--gate-tagged', '0'], fxR3.repo, fxR3.env).status).toBe(0);
    logReviewRow(fxR3.repo, fxR3.env, 'review', { pass: 3, status: 'clean', issues_found: 0, blocking_count: 0, findings: [] });
    expect(runBin('gstack-approvals', [
      'add', '--ask', `Reject R3 voices at ${fxR3.h3.head}`, '--scope', `read_only_review ${fxR3.h3.head}`,
      '--words', 'Hold R3 voices', '--by', 'Captain', '--outcome', 'rejected',
    ], fxR3.repo, fxR3.env).status).toBe(0);
    const r3VoicesRej = evaluateDispatchGate(fxR3.repo, fxR3.env, { kind: 'pass', voicesOnly: true, nextStep: 'voices', base: 'main' });
    expect(r3VoicesRej?.allowed).toBe(false);
    expect(r3VoicesRej?.reason).toContain('Captain rejected read_only_review');
  }, 120_000);

  test('omitting --post-review cannot bypass Captain read_only_review rejection (exact HEAD, amend, floor, shared voices), corrupt store reports file error, dirty dispatch recovers, mixed external rounds get an ordinary pass but no read-only grant, and pre-floor/later approval order works', () => {
    // 1. Omitting --post-review after exact-HEAD, amended, or floor rejection stays blocked (cannot bypass via convergence-continue)
    const fxBypass = buildTwoRoundBranch('ro-omit-postreview-bypass');
    expect(runBin('gstack-approvals', [
      'add', '--ask', `Reject ${fxBypass.h3.head}`, '--scope', `read_only_review ${fxBypass.h3.head}`,
      '--words', 'Hold review at H3', '--by', 'Captain', '--outcome', 'rejected',
    ], fxBypass.repo, fxBypass.env).status).toBe(0);
    const convBypassExact = runBin('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(fxBypass.work, 'conv-exact'), '--pass', 'p3-conv',
      '--', '--pass', '2', '--last', 'full', '--fixed-below', '--gate-tagged', '0',
    ], fxBypass.repo, fxBypass.env);
    expect(convBypassExact.status).toBe(EXIT.refused);
    expect(convBypassExact.stdout + convBypassExact.stderr).toContain('Captain rejected read_only_review');

    // Amending H3 still blocks omitting --post-review
    fxBypass.git(['commit', '--amend', '--no-edit', '--date', '2026-12-21T05:00:00Z']);
    const convBypassAmend = runBin('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(fxBypass.work, 'conv-amend'), '--pass', 'p3-amend',
      '--', '--pass', '2', '--last', 'full', '--fixed-below', '--gate-tagged', '0',
    ], fxBypass.repo, fxBypass.env);
    expect(convBypassAmend.status).toBe(EXIT.refused);
    expect(convBypassAmend.stdout + convBypassAmend.stderr).toContain('Captain rejected read_only_review');

    // Floor rejection on H2 blocks omitting --post-review on H3
    const fxFloorConv = buildTwoRoundBranch('ro-omit-postreview-floor');
    expect(runBin('gstack-approvals', [
      'add', '--ask', `Reject floor ${fxFloorConv.h2.head}`, '--scope', `read_only_review ${fxFloorConv.h2.head}`,
      '--words', 'Hold from floor H2', '--by', 'Captain', '--outcome', 'rejected',
    ], fxFloorConv.repo, fxFloorConv.env).status).toBe(0);
    const convBypassFloor = runBin('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(fxFloorConv.work, 'conv-floor'), '--pass', 'p3-floor',
      '--', '--pass', '2', '--last', 'full', '--fixed-below', '--gate-tagged', '0',
    ], fxFloorConv.repo, fxFloorConv.env);
    expect(convBypassFloor.status).toBe(EXIT.refused);
    expect(convBypassFloor.stdout + convBypassFloor.stderr).toContain('Captain rejected read_only_review');

    // Mid-pass Captain rejection blocks shared-manifest stage --stage voices on an active convergence manifest
    const fxSharedConv = buildTwoRoundBranch('ro-shared-conv-voices-reject');
    const sharedConvOut = path.join(fxSharedConv.work, 'p3-shared-conv');
    expect(runBin('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', sharedConvOut, '--pass', 'p3-shared',
      '--', '--gate-tagged', '0',
    ], fxSharedConv.repo, fxSharedConv.env).status).toBe(0);
    logReviewRow(fxSharedConv.repo, fxSharedConv.env, 'review', { pass: 3, status: 'clean', issues_found: 0, blocking_count: 0, findings: [] });
    expect(runBin('gstack-approvals', [
      'add', '--ask', `Reject shared voices ${fxSharedConv.h3.head}`, '--scope', `read_only_review ${fxSharedConv.h3.head}`,
      '--words', 'Hold shared voices', '--by', 'Captain', '--outcome', 'rejected',
    ], fxSharedConv.repo, fxSharedConv.env).status).toBe(0);
    const sharedVoicesBlocked = evaluateDispatchGate(fxSharedConv.repo, fxSharedConv.env, {
      kind: 'stage', manifestPath: path.join(sharedConvOut, 'pass-manifest.json'), stage: 'voices', base: 'main',
    });
    expect(sharedVoicesBlocked?.allowed).toBe(false);
    expect(sharedVoicesBlocked?.reason).toContain('Captain rejected read_only_review');

    // 2. Corrupt approval JSONL line reports approval-store error (naming the file), NOT a Captain rejection
    const fxCorruptApp = buildTwoRoundBranch('ro-corrupt-approvals-msg');
    const predBranchName = 'feat/corrupt-pred-approvals';
    const locPred = locateApprovals({ cwd: fxCorruptApp.repo, branch: predBranchName, env: fxCorruptApp.env });
    if ('code' in locPred) throw new Error(locPred.code);
    fs.mkdirSync(path.dirname(locPred.file), { recursive: true });
    fs.writeFileSync(locPred.file, '{"schema_version":1,"id":"broken"\n');
    const baseCorruptSum = readBranchRoundSummary(fxCorruptApp.repo, fxCorruptApp.env)!;
    const predCorruptSum = {
      ...baseCorruptSum,
      task_continuity: {
        status: 'verified_changed' as const,
        predecessor_branch: predBranchName,
        active_holds: { blocking_dispatch: false, stop_owner_hold: false, rejected_ship_hold: false, permanent_stop_locked: false, reasons: [] },
      },
    } as unknown as typeof baseCorruptSum;
    const gateCorrupt = evaluateDispatchGate(fxCorruptApp.repo, fxCorruptApp.env, {
      kind: 'plan', nextStep: 'full', readOnly: true, postReview: true, base: 'main',
      summary: predCorruptSum,
    });
    expect(gateCorrupt?.allowed).toBe(false);
    expect(gateCorrupt?.reason ?? gateCorrupt?.lines.join('\n')).toMatch(/approval store unreadable or malformed|APPROVAL_RECORD_UNREADABLE/);
    expect(gateCorrupt?.reason ?? gateCorrupt?.lines.join('\n')).toContain(path.basename(locPred.file));
    expect(gateCorrupt?.reason ?? gateCorrupt?.lines.join('\n')).not.toContain('Captain rejected read_only_review');

    // 3. Dirty-tree --post-review dispatch records a transient refusal and recovers cleanly after committing H4
    const fxDirty = buildTwoRoundBranch('ro-dirty-dispatch-recover');
    fs.appendFileSync(path.join(fxDirty.repo, 'src/app.ts'), '// dirty line\n');
    const dirtyDisp = runBin('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(fxDirty.work, 'dirty-p3'), '--pass', 'p3-dirty',
      '--', '--post-review', '--adversarial-ran', '--gate-tagged', '0',
    ], fxDirty.repo, fxDirty.env);
    expect(dirtyDisp.status).toBe(EXIT.refused);
    expect(dirtyDisp.stdout + dirtyDisp.stderr).toContain('working_tree_dirty');
    fxDirty.commit({ 'src/app.ts': 'export function calc(x: number): number { return Number.isFinite(x) ? Math.max(0, Math.round(x + 7)) : 0; }\n' }, 'fix: commit dirty edits');
    const cleanRecover = runBin('gstack-review-plan', ['--base', 'main', '--post-review', '--adversarial-ran'], fxDirty.repo, fxDirty.env);
    expect(cleanRecover.status).toBe(0);
    expect(cleanRecover.stdout).toContain('NEXT: full (pass 1 reviews the whole diff)');
    expect(cleanRecover.stdout).toContain('decision=post_convergence_new_head');
    expect(cleanRecover.stdout).not.toContain('PR_ROUND_CAP');

    // 4. Mixed local + unverified external PR rounds (priorRounds=1, 1 local round) plan an ordinary full pass and never self-authorize a read-only one
    const fxMixed = makeSelfProceedRepo('ro-mixed-external-rounds');
    fxMixed.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 2; }\n' }, 'feat: r1');
    logReviewRow(fxMixed.repo, fxMixed.env, 'review', { pass: 1, status: 'clean', issues_found: 0, blocking_count: 0, findings: [] });
    fxMixed.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 3; }\n' }, 'fix: post-external');
    const mixedPlan = runBin('gstack-review-plan', [
      '--base', 'main', '--post-review', '--prior-rounds', '1', '--prior-full', '1', '--pass', '1', '--last', 'full', '--adversarial-ran',
    ], fxMixed.repo, fxMixed.env);
    expect(mixedPlan.status).toBe(0);
    expect(mixedPlan.stdout).toContain('NEXT: full (edits after the review bound (Step 16 stage 2.1) plan as a fix to a gate-class path, never a note: a fix touched a gate-class path: full pass on the range)');
    expect(mixedPlan.stdout).not.toContain('PR_ROUND_CAP');
    expect(mixedPlan.stdout).not.toContain('READ_ONLY_VERIFICATION:');
    const mixedReadOnly = evaluateDispatchGate(fxMixed.repo, fxMixed.env, {
      kind: 'plan', nextStep: 'full', readOnly: true, postReview: true, base: 'main', priorRounds: 1, priorFull: 1, pass: 1, last: 'full',
    })!;
    expect(mixedReadOnly.allowed).toBe(false);
    expect(mixedReadOnly.reason).toBe('read_only_review authorization required for exact HEAD');

    // 5. Finite pre-floor timestamp rejection on H1 (< floorCompletedMs) does NOT block H3; strictly-later valid approval clears H3 and H2 rejections
    const fxTs = buildTwoRoundBranch('ro-finite-prefloor-and-clear');
    expect(runBin('gstack-approvals', [
      'add', '--ask', 'Old finite rejection on H1', '--scope', `read_only_review ${fxTs.h1.head}`,
      '--words', 'Old hold', '--by', 'Captain', '--outcome', 'rejected',
    ], fxTs.repo, fxTs.env).status).toBe(0);
    const locTs = locateApprovals({ cwd: fxTs.repo, branch: fxTs.branch, env: fxTs.env });
    if ('code' in locTs) throw new Error(locTs.code);
    const tsRows = fs.readFileSync(locTs.file, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    tsRows[0].recorded_at = '2020-01-01T00:00:00.000Z';
    fs.writeFileSync(locTs.file, tsRows.map(r => JSON.stringify(r)).join('\n') + '\n');
    const preOk = runBin('gstack-review-plan', ['--base', 'main', '--post-review', '--adversarial-ran'], fxTs.repo, fxTs.env);
    expectOrdinaryFull(preOk.stdout, fxTs.h3.head);

    // Reject floor H2 then strictly-later approve H2 -> H3 gets an ordinary pass
    expect(runBin('gstack-approvals', [
      'add', '--ask', 'Reject H2', '--scope', `read_only_review ${fxTs.h2.head}`,
      '--words', 'Hold H2', '--by', 'Captain', '--outcome', 'rejected',
    ], fxTs.repo, fxTs.env).status).toBe(0);
    expect(runBin('gstack-approvals', [
      'add', '--ask', 'Approve H2', '--scope', `read_only_review ${fxTs.h2.head}`,
      '--words', 'Release H2', '--by', 'Captain', '--outcome', 'approved',
    ], fxTs.repo, fxTs.env).status).toBe(0);
    const tsRows2 = fs.readFileSync(locTs.file, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    tsRows2[tsRows2.length - 1].recorded_at = new Date(Date.now() + 60_000).toISOString();
    fs.writeFileSync(locTs.file, tsRows2.map(r => JSON.stringify(r)).join('\n') + '\n');
    const h2Cleared = runBin('gstack-review-plan', ['--base', 'main', '--post-review', '--adversarial-ran'], fxTs.repo, fxTs.env);
    expectOrdinaryFull(h2Cleared.stdout, fxTs.h3.head);

    // Reject H3 then strictly-later approve H3 -> H3 is explicitly authorized
    expect(runBin('gstack-approvals', [
      'add', '--ask', 'Reject H3', '--scope', `read_only_review ${fxTs.h3.head}`,
      '--words', 'Hold H3', '--by', 'Captain', '--outcome', 'rejected',
    ], fxTs.repo, fxTs.env).status).toBe(0);
    expect(runBin('gstack-approvals', [
      'add', '--ask', 'Approve H3', '--scope', `read_only_review ${fxTs.h3.head}`,
      '--words', 'Release H3', '--by', 'Captain', '--outcome', 'approved',
    ], fxTs.repo, fxTs.env).status).toBe(0);
    const tsRows3 = fs.readFileSync(locTs.file, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    tsRows3[tsRows3.length - 1].recorded_at = new Date(Date.now() + 120_000).toISOString();
    fs.writeFileSync(locTs.file, tsRows3.map(r => JSON.stringify(r)).join('\n') + '\n');
    const h3Cleared = runBin('gstack-review-plan', ['--base', 'main', '--post-review', '--adversarial-ran'], fxTs.repo, fxTs.env);
    expect(h3Cleared.stdout).toContain(`READ_ONLY_VERIFICATION: authorized head=${fxTs.h3.head.slice(0, 12)}`);
  }, 120_000);

  test('an unmatched standalone voice row at the head of a verified branch does not refuse the next --post-review pass', () => {
    const fx = buildTwoRoundBranch('ro-unmatched-voice-row');
    logReviewRow(fx.repo, fx.env, 'codex-review', { pass: 2, status: 'clean', issues_found: 0, blocking_count: 0, findings: [] });
    const plan = postReviewPlan(fx, fx.env);
    expect(plan.status).toBe(0);
    expectOrdinaryFull(plan.stdout, fx.h3.head);
  }, 60_000);

  test('standalone pass --voices after a clean third round succeeds and creates a voices_only manifest', () => {
    const fx = buildTwoRoundBranch('voices-after-clean-round-3');
    expect(runBin('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(fx.work, 'p3'), '--pass', 'p3', '--', '--post-review', '--gate-tagged', '0',
    ], fx.repo, fx.env).status).toBe(0);
    logReviewRow(fx.repo, fx.env, 'review', { pass: 3, status: 'clean', issues_found: 0, blocking_count: 0, findings: [] });
    const voicesOut = path.join(fx.work, 'p3-voices');
    const voices = runBin('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', voicesOut, '--pass', 'p3-voices', '--voices',
      '--', '--gate-tagged', '0',
    ], fx.repo, fx.env);
    expect(voices.status, voices.stderr || voices.stdout).toBe(0);
    expect(readManifest(path.join(voicesOut, 'pass-manifest.json')).voices_only).toBe(true);
  }, 60_000);

  test('checkExplicitConvergenceCeilings 7-variant matrix: uncapped unavailable/normal pass best-effort; explicit/inherited cap under/over/unknown/invalid and elapsed limits enforced', () => {
    const fx = buildTwoRoundBranch('ro-explicit-ceilings-matrix');
    const sum = readBranchRoundSummary(fx.repo, fx.env)!;
    const baseEnv = { ...fx.env };
    delete baseEnv.GSTACK_OBJECTIVE_MAX_COST_USD;
    delete baseEnv.GSTACK_OBJECTIVE_LIST_COST_USD;
    delete baseEnv.GSTACK_OBJECTIVE_COST_USD;
    delete baseEnv.GSTACK_OBJECTIVE_CHARGED_COST_USD;
    delete baseEnv.GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS;
    const nowMs = Date.now();

    // 1. Uncapped + LIST_COST_USD=unavailable -> pass cleanly (best-effort cost reporting)
    expect(checkExplicitConvergenceCeilings({ ...baseEnv, GSTACK_OBJECTIVE_LIST_COST_USD: 'unavailable' }, sum, nowMs)).toBeNull();
    // 2. Uncapped normal (with numeric cost and with omitted cost) -> pass cleanly
    expect(checkExplicitConvergenceCeilings({ ...baseEnv, GSTACK_OBJECTIVE_LIST_COST_USD: '45.25' }, sum, nowMs)).toBeNull();
    expect(checkExplicitConvergenceCeilings(baseEnv, sum, nowMs)).toBeNull();
    // 3. Explicit cap under ceiling -> pass
    expect(checkExplicitConvergenceCeilings({ ...baseEnv, GSTACK_OBJECTIVE_MAX_COST_USD: '100', GSTACK_OBJECTIVE_LIST_COST_USD: '45.25' }, sum, nowMs)).toBeNull();
    // 4. Explicit cap at/over ceiling -> halt
    const atCap = checkExplicitConvergenceCeilings({ ...baseEnv, GSTACK_OBJECTIVE_MAX_COST_USD: '100', GSTACK_OBJECTIVE_LIST_COST_USD: '100' }, sum, nowMs);
    expect(atCap).toContain('reached ceiling ($100.00)');
    const overCap = checkExplicitConvergenceCeilings({ ...baseEnv, GSTACK_OBJECTIVE_MAX_COST_USD: '100', GSTACK_OBJECTIVE_LIST_COST_USD: '125.5' }, sum, nowMs);
    expect(overCap).toContain('reached ceiling ($100.00)');
    // 5. Unknown/unavailable cost under explicit cap -> fail closed
    const unknownAtCap = checkExplicitConvergenceCeilings({ ...baseEnv, GSTACK_OBJECTIVE_MAX_COST_USD: '100', GSTACK_OBJECTIVE_LIST_COST_USD: 'unavailable' }, sum, nowMs);
    expect(unknownAtCap).toContain('invalid GSTACK_OBJECTIVE_LIST_COST_USD');
    // 6. Invalid explicit cap -> fail closed
    const bogusCap = checkExplicitConvergenceCeilings({ ...baseEnv, GSTACK_OBJECTIVE_MAX_COST_USD: 'not-a-cap' }, sum, nowMs);
    expect(bogusCap).toContain('invalid GSTACK_OBJECTIVE_MAX_COST_USD');
    const negCap = checkExplicitConvergenceCeilings({ ...baseEnv, GSTACK_OBJECTIVE_MAX_COST_USD: '-10' }, sum, nowMs);
    expect(negCap).toContain('invalid GSTACK_OBJECTIVE_MAX_COST_USD');
    // 7. Elapsed limit (persisted elapsed wall time over explicit max hours, plus invalid elapsed cap) -> halt / fail closed
    const convPath = convergenceStatePath(baseEnv, sum.slug, sum.branch);
    fs.mkdirSync(path.dirname(convPath), { recursive: true });
    fs.writeFileSync(convPath, JSON.stringify({
      pilot_config: { max_cumulative_cost_usd: 100 },
      lineage: { current_pr_review_cost_usd: 20, current_pr_elapsed_wall_seconds: 7200 },
    }) + '\n');
    expect(checkExplicitConvergenceCeilings({ ...baseEnv, GSTACK_OBJECTIVE_LIST_COST_USD: '50' }, sum, nowMs)).toBeNull();
    expect(checkExplicitConvergenceCeilings({ ...baseEnv, GSTACK_OBJECTIVE_LIST_COST_USD: '100' }, sum, nowMs)).toContain('reached ceiling ($100.00)');
    expect(checkExplicitConvergenceCeilings({ ...baseEnv, GSTACK_OBJECTIVE_LIST_COST_USD: 'unavailable' }, sum, nowMs)).toContain('invalid GSTACK_OBJECTIVE_LIST_COST_USD');
    expect(checkExplicitConvergenceCeilings({ ...baseEnv, GSTACK_OBJECTIVE_LIST_COST_USD: '50', GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS: '1' }, sum, nowMs)).toContain('elapsed time');
    expect(checkExplicitConvergenceCeilings({ ...baseEnv, GSTACK_OBJECTIVE_LIST_COST_USD: '50', GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS: 'bogus' }, sum, nowMs)).toContain('invalid GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS');

    // Active convergence guard matches evaluateLiveConvergenceGate: best-effort when uncapped, fail-closed under an explicit cap
    const fxUncapped = buildTwoRoundBranch('ro-active-guard-strict-env');
    const sumU = readBranchRoundSummary(fxUncapped.repo, fxUncapped.env)!;
    const uEnv = { ...fxUncapped.env };
    delete uEnv.GSTACK_OBJECTIVE_MAX_COST_USD;
    expect(checkExplicitConvergenceCeilings({ ...uEnv, GSTACK_OBJECTIVE_LIST_COST_USD: 'unavailable' }, sumU, nowMs)).toBeNull();
    const actGuardUncapped = checkActiveConvergenceGuard(fxUncapped.repo, { ...uEnv, GSTACK_OBJECTIVE_LIST_COST_USD: 'unavailable' }, {
      summary: sumU, effectiveRound: 3, cleanUnchangedTree: true, nowMs,
    });
    expect(actGuardUncapped.allowed).toBe(true);
    const actGuardCapped = checkActiveConvergenceGuard(fxUncapped.repo, { ...uEnv, GSTACK_OBJECTIVE_MAX_COST_USD: '100', GSTACK_OBJECTIVE_LIST_COST_USD: 'unavailable' }, {
      summary: sumU, effectiveRound: 3, cleanUnchangedTree: true, nowMs,
    });
    expect(actGuardCapped.allowed).toBe(false);
    expect(actGuardCapped.reason).toContain('invalid GSTACK_OBJECTIVE_LIST_COST_USD');
  }, 60_000);

  test('persisted prior_r171_stop_locked stays irrevocable across Captain read_only_review approval, and mixed external+voice rounds still require Captain approval', () => {
    // 1. Persisted prior_r171_stop_locked cannot be downgraded to softStopOnly or unlocked by Captain read_only_review <HEAD>
    const fxLock = buildTwoRoundBranch('ro-r171-hard-lock');
    const sumLock = readBranchRoundSummary(fxLock.repo, fxLock.env)!;
    const convLockPath = convergenceStatePath(fxLock.env, sumLock.slug, sumLock.branch);
    fs.mkdirSync(path.dirname(convLockPath), { recursive: true });
    fs.writeFileSync(convLockPath, JSON.stringify({
      lineage: { prior_r171_stop_locked: true },
    }) + '\n');
    const gateBefore = evaluateDispatchGate(fxLock.repo, fxLock.env, {
      kind: 'pass', base: 'main', postReview: true, nextStep: 'full', readOnly: true,
    })!;
    expect(gateBefore.allowed).toBe(false);
    expect(gateBefore.softStopOnly).toBeUndefined();
    expect(gateBefore.reason).toContain('prior_r171_stop_locked');
    expect(gateBefore.reason).toContain('stop_retroactive_unlock_forbidden');
    recordCapRefusal(fxLock.repo, fxLock.env, {
      reason: gateBefore.reason, softStopOnly: gateBefore.softStopOnly === true, base: 'main',
    });
    const locLock = branchRoundsPath(fxLock.repo, fxLock.env, sumLock.branch);
    const persistedLedger = JSON.parse(fs.readFileSync(locLock.file, 'utf8'));
    expect(persistedLedger.stops.at(-1)?.soft_stop_refusal).toBeUndefined();
    // Explicit Captain read_only_review <HEAD> approval still cannot unlock prior_r171_stop_locked
    expect(runBin('gstack-approvals', [
      'add', '--ask', 'Attempt unlock', '--scope', `read_only_review ${fxLock.h3.head}`,
      '--words', 'Approve read-only', '--by', 'Captain', '--outcome', 'approved',
    ], fxLock.repo, fxLock.env).status).toBe(0);
    const gateAfter = evaluateDispatchGate(fxLock.repo, fxLock.env, {
      kind: 'pass', base: 'main', postReview: true, nextStep: 'full', readOnly: true,
    })!;
    expect(gateAfter.allowed).toBe(false);
    expect(gateAfter.reason).toContain('prior_r171_stop_locked');

    // 2. Mixed external prior rounds + standalone review-log voice row never self-authorize read_only_review
    const fxMix = buildTwoRoundBranch('ro-mixed-ext-voice');
    const locMix = branchRoundsPath(fxMix.repo, fxMix.env, fxMix.branch);
    const mixSum = readBranchRoundSummary(fxMix.repo, fxMix.env)!;
    // Reduce to 1 local clean round + 1 standalone voice row in review-log
    const origRows = fs.readFileSync(locMix.reviewLog, 'utf8').trim().split('\n');
    fs.writeFileSync(locMix.reviewLog, origRows[0] + '\n' + JSON.stringify({
      skill: 'adversarial-review', via: 'ship', timestamp: new Date().toISOString(), status: 'clean',
      issues_found: 0, critical: 0, informational: 0, completed: true, converged: true,
      commit: fxMix.h1.head.slice(0, 7), commit_full: fxMix.h1.head, tree: fxMix.h1.tree, findings: [],
    }) + '\n');
    // 2a. External prior rounds passed via --prior-rounds/--prior-full flags
    const gateFlagExt = evaluateDispatchGate(fxMix.repo, fxMix.env, {
      kind: 'pass', base: 'main', postReview: true, nextStep: 'full', readOnly: true,
      priorRounds: 1, priorFull: 1, pass: 1, last: 'full',
    })!;
    expect(gateFlagExt.allowed).toBe(false);
    // 2b. External prior rounds persisted on ledger
    fs.mkdirSync(path.dirname(locMix.file), { recursive: true });
    fs.writeFileSync(locMix.file, JSON.stringify({
      v: 1, branch: mixSum.branch, slug: mixSum.slug, updated_at: new Date().toISOString(),
      rounds: [], stops: [], external_prior_rounds: 1, external_prior_full: 1,
    }, null, 2) + '\n');
    const gateLedExt = evaluateDispatchGate(fxMix.repo, fxMix.env, {
      kind: 'pass', base: 'main', postReview: true, nextStep: 'full', readOnly: true,
    })!;
    expect(gateLedExt.allowed).toBe(false);
    // 2c. Positive control: removing external_prior_rounds with 2 local rounds + standalone voice row still self-verifies
    const fxPos = buildTwoRoundBranch('ro-local-plus-voice');
    const locPos = branchRoundsPath(fxPos.repo, fxPos.env, fxPos.branch);
    fs.appendFileSync(locPos.reviewLog, JSON.stringify({
      skill: 'adversarial-review', via: 'ship', timestamp: new Date().toISOString(), status: 'clean',
      issues_found: 0, critical: 0, informational: 0, completed: true, converged: true,
      commit: fxPos.h2.head.slice(0, 7), commit_full: fxPos.h2.head, tree: fxPos.h2.tree, findings: [],
    }) + '\n');
    const gatePos = evaluateDispatchGate(fxPos.repo, fxPos.env, {
      kind: 'pass', base: 'main', postReview: true, nextStep: 'full', readOnly: true,
    })!;
    expect(gatePos.allowed).toBe(true);
    expect(gatePos.mode).toBe('read-only-verify');
  }, 60_000);

  test('guardActiveConvergence enforces read_only_review rejection and corrupt store on retry-incomplete, interrupted resume, and render; local PR_REVIEW_FLAGS preserve self-verify', () => {
    const setupActiveConvBranch = (slug: string, failedReader: boolean) => {
      const fx = makeSelfProceedRepo(slug);
      const h1 = fx.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 11; }\n' }, 'feat: r1');
      logReviewRow(fx.repo, fx.env, 'review', {
        pass: 1,
        status: 'issues_found',
        issues_found: 2,
        blocking_count: 2,
        findings: [
          { fingerprint: 'src/app.ts:1:testing', root_cause_id: 'src/app.ts:1:testing', severity: 'HIGH', action: 'open', blocking: true, path: 'src/app.ts', line: 1, summary: 'issue 1', evidence: { reproducer_type: 'test_case', reference: 'test/a.test.ts', revision_sha: h1.head } },
          { fingerprint: 'src/app.ts:2:testing', root_cause_id: 'src/app.ts:2:testing', severity: 'HIGH', action: 'open', blocking: true, path: 'src/app.ts', line: 2, summary: 'issue 2', evidence: { reproducer_type: 'test_case', reference: 'test/a.test.ts', revision_sha: h1.head } },
        ],
      });
      const h2 = fx.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 12; }\n' }, 'fix: r2');
      logReviewRow(fx.repo, fx.env, 'review', {
        pass: 2,
        status: 'issues_found',
        issues_found: 1,
        blocking_count: 1,
        findings: [
          { fingerprint: 'src/app.ts:1:testing', root_cause_id: 'src/app.ts:1:testing', severity: 'HIGH', action: 'fixed', status: 'verified_closed', blocking: true, path: 'src/app.ts', line: 1, summary: 'issue 1 fixed', evidence: { reproducer_type: 'test_case', reference: 'test/a.test.ts', revision_sha: h2.head } },
          { fingerprint: 'src/app.ts:2:testing', root_cause_id: 'src/app.ts:2:testing', severity: 'HIGH', action: 'open', blocking: true, path: 'src/app.ts', line: 2, summary: 'issue 2', evidence: { reproducer_type: 'test_case', reference: 'test/a.test.ts', revision_sha: h2.head } },
        ],
      });
      const h3 = fx.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 13; }\n' }, 'fix: r3');
      const baseSha = sh('git', ['merge-base', 'main', 'HEAD'], fx.repo, fx.env).stdout;
      const loc = branchRoundsPath(fx.repo, fx.env, fx.branch);
      const r3Dir = path.join(fx.root, 'p3-conv');
      const r3Ledger = path.join(r3Dir, 'review-ledger.jsonl');
      const r3Manifest = path.join(r3Dir, 'pass-manifest.json');
      fs.mkdirSync(r3Dir, { recursive: true });
      let startToken: string | undefined;
      if (!failedReader) {
        const st = runBin('gstack-review-log', ['--start', 'review'], fx.repo, fx.env);
        expect(st.status).toBe(0);
        startToken = st.stdout.split('\n')[0]!.trim();
      }
      const nowIso = new Date().toISOString();
      fs.writeFileSync(r3Ledger, JSON.stringify({ event: failedReader ? 'failed' : 'rendered', at: nowIso }) + '\n');
      fs.writeFileSync(r3Manifest, JSON.stringify({
        version: 1,
        pass: 'p3-conv',
        out: r3Dir,
        ledger: r3Ledger,
        diff_base: baseSha,
        bound_head: h3.head,
        bound_tree: h3.tree,
        convergence_mode: true,
        convergence_round: 3,
        ...(startToken ? { log_starts: { 'pass:review': startToken } } : {}),
        readers: [{
          reader: 'specialist-batched',
          stage: 'specialists',
          state: failedReader ? 'failed' : 'created',
          state_at: nowIso,
        }],
      }, null, 2) + '\n');
      fs.mkdirSync(path.dirname(loc.file), { recursive: true });
      const sum = readBranchRoundSummary(fx.repo, fx.env)!;
      fs.writeFileSync(loc.file, JSON.stringify({
        v: 1,
        branch: sum.branch,
        slug: sum.slug,
        updated_at: nowIso,
        rounds: [
          {
            id: 'r3', round_kind: 'full', source: 'dispatch', pass_id: 'p3-conv', out: r3Dir, ledger: r3Ledger,
            head: h3.head, tree: h3.tree, wtree: h3.tree, started_at: nowIso, status: 'in_progress',
            convergence_mode: true, convergence_round: 3, blocking_open: [], evidence_paths: [],
          },
        ],
        stops: [],
      }, null, 2) + '\n');
      return { fx, h3, r3Dir, r3Manifest };
    };

    const rejectHead = (repo: string, env: NodeJS.ProcessEnv, head: string) => {
      const r = runBin('gstack-approvals', [
        'add', '--ask', 'Reject active convergence HEAD', '--scope', `read_only_review ${head}`,
        '--words', 'Do not continue on this HEAD', '--by', 'Captain', '--outcome', 'rejected',
      ], repo, env);
      expect(r.status).toBe(0);
    };

    const corruptStore = (repo: string, branch: string, env: NodeJS.ProcessEnv) => {
      const loc = locateApprovals({ cwd: repo, branch, env });
      if ('code' in loc) throw new Error(loc.code);
      fs.mkdirSync(path.dirname(loc.file), { recursive: true });
      fs.writeFileSync(loc.file, '{corrupt json line\n');
    };

    // 1. retry-incomplete convergence path (lib/branch-review-rounds.ts:2883)
    const { fx: fxRetry, h3: h3Retry } = setupActiveConvBranch('conv-retry-rej', true);
    const freshOut = path.join(fxRetry.root, 'p3-fresh-retry');
    const retryPosPass = evaluateDispatchGate(fxRetry.repo, fxRetry.env, { kind: 'pass', out: freshOut, base: 'main', nextStep: 'full' })!;
    expect(retryPosPass.allowed, retryPosPass.reason).toBe(true);
    expect(retryPosPass.mode).toBe('retry-incomplete');
    const retryPosPlan = evaluateDispatchGate(fxRetry.repo, fxRetry.env, { kind: 'plan', base: 'main', nextStep: 'full' })!;
    expect(retryPosPlan.allowed, retryPosPlan.reason).toBe(true);
    expect(retryPosPlan.mode).toBe('retry-incomplete');

    rejectHead(fxRetry.repo, fxRetry.env, h3Retry.head);
    const retryRejPass = evaluateDispatchGate(fxRetry.repo, fxRetry.env, { kind: 'pass', out: freshOut, base: 'main', nextStep: 'full' })!;
    expect(retryRejPass.allowed).toBe(false);
    expect(retryRejPass.reason).toContain('Captain rejected read_only_review for this HEAD');
    const retryRejPlan = evaluateDispatchGate(fxRetry.repo, fxRetry.env, { kind: 'plan', base: 'main', nextStep: 'full' })!;
    expect(retryRejPlan.allowed).toBe(false);
    expect(retryRejPlan.reason).toContain('Captain rejected read_only_review for this HEAD');

    corruptStore(fxRetry.repo, fxRetry.branch, fxRetry.env);
    const retryCorrupt = evaluateDispatchGate(fxRetry.repo, fxRetry.env, { kind: 'pass', out: freshOut, base: 'main', nextStep: 'full' })!;
    expect(retryCorrupt.allowed).toBe(false);
    expect(retryCorrupt.reason).toMatch(/approval store unreadable or malformed|APPROVAL_RECORD_UNREADABLE/);

    // 2. Interrupted convergence manifest resume with open review start (lib/branch-review-rounds.ts:2341)
    const { fx: fxResume, h3: h3Resume, r3Manifest: mfResume } = setupActiveConvBranch('conv-resume-rej', false);
    const resumePos = evaluateDispatchGate(fxResume.repo, fxResume.env, { kind: 'stage', manifestPath: mfResume, stage: 'red-team', base: 'main' })!;
    expect(resumePos.allowed, resumePos.reason).toBe(true);
    expect(resumePos.mode).toBe('resume');

    rejectHead(fxResume.repo, fxResume.env, h3Resume.head);
    const resumeRej = evaluateDispatchGate(fxResume.repo, fxResume.env, { kind: 'stage', manifestPath: mfResume, stage: 'red-team', base: 'main' })!;
    expect(resumeRej.allowed).toBe(false);
    expect(resumeRej.reason).toContain('Captain rejected read_only_review for this HEAD');

    corruptStore(fxResume.repo, fxResume.branch, fxResume.env);
    const resumeCorrupt = evaluateDispatchGate(fxResume.repo, fxResume.env, { kind: 'stage', manifestPath: mfResume, stage: 'red-team', base: 'main' })!;
    expect(resumeCorrupt.allowed).toBe(false);
    expect(resumeCorrupt.reason).toMatch(/approval store unreadable or malformed|APPROVAL_RECORD_UNREADABLE/);

    // 3. Active convergence kind='render' path (lib/branch-review-rounds.ts:2761)
    const { fx: fxRender, h3: h3Render, r3Dir: dirRender } = setupActiveConvBranch('conv-render-rej', false);
    const renderPos = evaluateDispatchGate(fxRender.repo, fxRender.env, { kind: 'render', out: dirRender, role: 'red-team', base: 'main' })!;
    expect(renderPos.allowed, renderPos.reason).toBe(true);
    expect(renderPos.mode).toBe('resume');

    rejectHead(fxRender.repo, fxRender.env, h3Render.head);
    const renderRej = evaluateDispatchGate(fxRender.repo, fxRender.env, { kind: 'render', out: dirRender, role: 'red-team', base: 'main' })!;
    expect(renderRej.allowed).toBe(false);
    expect(renderRej.reason).toContain('Captain rejected read_only_review for this HEAD');

    corruptStore(fxRender.repo, fxRender.branch, fxRender.env);
    const renderCorrupt = evaluateDispatchGate(fxRender.repo, fxRender.env, { kind: 'render', out: dirRender, role: 'red-team', base: 'main' })!;
    expect(renderCorrupt.allowed).toBe(false);
    expect(renderCorrupt.reason).toMatch(/approval store unreadable or malformed|APPROVAL_RECORD_UNREADABLE/);

    // 4. Local multi-run PR_REVIEW_FLAGS preserve --post-review self-verify while genuine external rounds fail closed
    const fxLocalFlags = buildTwoRoundBranch('ro-local-pr-review-flags');
    const localSummary = readBranchRoundSummary(fxLocalFlags.repo, fxLocalFlags.env)!;
    expect(branchPreflightLines(localSummary, fxLocalFlags.env).join('\n')).toContain('PR_REVIEW_FLAGS: --prior-rounds 2 --prior-full 2');

    const localBoth = evaluateDispatchGate(fxLocalFlags.repo, fxLocalFlags.env, {
      kind: 'pass', base: 'main', postReview: true, nextStep: 'full', readOnly: true,
      priorRounds: 2, priorFull: 2,
    })!;
    expect(localBoth.allowed, localBoth.reason).toBe(true);
    expect(localBoth.mode).toBe('read-only-verify');
    expect(localBoth.summary?.has_external_rounds).toBeUndefined();

    const localSplit = evaluateDispatchGate(fxLocalFlags.repo, fxLocalFlags.env, {
      kind: 'pass', base: 'main', postReview: true, nextStep: 'full', readOnly: true,
      priorRounds: 1, priorFull: 1, pass: 1, last: 'full',
    })!;
    expect(localSplit.allowed, localSplit.reason).toBe(true);
    expect(localSplit.mode).toBe('read-only-verify');
    expect(localSplit.summary?.has_external_rounds).toBeUndefined();

    // Negative control A: flags exceeding local full rounds still fail closed with has_external_rounds=true
    const overFlags = evaluateDispatchGate(fxLocalFlags.repo, fxLocalFlags.env, {
      kind: 'pass', base: 'main', postReview: true, nextStep: 'full', readOnly: true,
      priorRounds: 3, priorFull: 3,
    })!;
    expect(overFlags.allowed).toBe(false);
    expect(overFlags.summary?.has_external_rounds).toBe(true);

    // Negative control B: 1 local review + 1 unmatched standalone voice row on a different commit + external prior flag still fails closed
    const fxVoiceMix = buildTwoRoundBranch('ro-unmatched-voice-plus-external-flag');
    const locVM = branchRoundsPath(fxVoiceMix.repo, fxVoiceMix.env, fxVoiceMix.branch);
    const vmOrigRows = fs.readFileSync(locVM.reviewLog, 'utf8').trim().split('\n');
    fs.writeFileSync(locVM.reviewLog, vmOrigRows[0] + '\n' + JSON.stringify({
      skill: 'adversarial-review', via: 'ship', timestamp: new Date().toISOString(), status: 'clean',
      issues_found: 0, critical: 0, informational: 0, completed: true, converged: true,
      commit: fxVoiceMix.h2.head.slice(0, 7), commit_full: fxVoiceMix.h2.head, tree: fxVoiceMix.h2.tree, findings: [],
    }) + '\n');
    const vmExt = evaluateDispatchGate(fxVoiceMix.repo, fxVoiceMix.env, {
      kind: 'pass', base: 'main', postReview: true, nextStep: 'full', readOnly: true,
      priorRounds: 1, priorFull: 1, pass: 1, last: 'full',
    })!;
    expect(vmExt.allowed).toBe(false);
    expect(vmExt.summary?.has_external_rounds).toBe(true);
  }, 60_000);

  test('authority invariants: persisted prior_r171_stop_locked blocks checkManifestGate, fix_range cannot advance convFloorRec, and read_only_review approval never escalates to mutating convergence-continue', () => {
    const addRoOutcome = (repo: string, env: NodeJS.ProcessEnv, head: string, outcome: 'approved' | 'rejected') => {
      const r = runBin('gstack-approvals', [
        'add', '--ask', `${outcome} RO ${head.slice(0, 12)}`, '--scope', `read_only_review ${head}`,
        '--words', `Captain ${outcome} read_only_review`, '--by', 'Captain', '--outcome', outcome,
      ], repo, env);
      expect(r.status, r.stderr || r.stdout).toBe(0);
    };

    // 1. Persisted prior_r171_stop_locked blocks existing manifest dispatch (stage/render/pass), including in-progress R2 and Captain-approved read_only manifests
    {
      const fx = makeSelfProceedRepo('auth-r171-manifest-lock');
      const h1 = fx.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 101; }\n' }, 'feat: r1');
      logReviewRow(fx.repo, fx.env, 'review', {
        pass: 1, status: 'issues_found', issues_found: 1, blocking_count: 1,
        findings: [{ fingerprint: 'src/app.ts:1:testing', root_cause_id: 'src/app.ts:1:testing', severity: 'HIGH', action: 'open', blocking: true, path: 'src/app.ts', line: 1, summary: 'r1 issue', evidence: { reproducer_type: 'test_case', reference: 'test/a.test.ts', revision_sha: h1.head } }],
      });
      fx.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 102; }\n' }, 'feat: r2');
      const r2Out = path.join(fx.work, 'p2');
      const disp = runBin('gstack-review-dispatch', [
        'pass', '--base', 'main', '--out', r2Out, '--pass', 'p2', '--', '--pass', '1', '--last', 'full', '--fixed-blocking', '--adversarial-ran', '--gate-tagged', '0',
      ], fx.repo, fx.env);
      expect(disp.status, disp.stderr || disp.stdout).toBe(0);
      const r2Manifest = path.join(r2Out, 'pass-manifest.json');
      expect(fs.existsSync(r2Manifest)).toBe(true);

      // Baseline without lock: existing R2 manifest can resume stage/render
      const stageBefore = evaluateDispatchGate(fx.repo, fx.env, { kind: 'stage', manifestPath: r2Manifest, stage: 'red-team', base: 'main' })!;
      expect(stageBefore.allowed).toBe(true);
      expect(stageBefore.mode).toBe('resume');

      // Persist prior_r171_stop_locked -> stage, render, and plan must all fail closed immediately
      const sum = readBranchRoundSummary(fx.repo, fx.env)!;
      const convPath = convergenceStatePath(fx.env, sum.slug, sum.branch);
      fs.mkdirSync(path.dirname(convPath), { recursive: true });
      fs.writeFileSync(convPath, JSON.stringify({ lineage: { prior_r171_stop_locked: true } }) + '\n');

      const stageLocked = evaluateDispatchGate(fx.repo, fx.env, { kind: 'stage', manifestPath: r2Manifest, stage: 'red-team', base: 'main' })!;
      expect(stageLocked.allowed).toBe(false);
      expect(stageLocked.reason).toContain('prior_r171_stop_locked');

      const renderLocked = evaluateDispatchGate(fx.repo, fx.env, { kind: 'render', manifestPath: r2Manifest, role: 'red-team', base: 'main' })!;
      expect(renderLocked.allowed).toBe(false);
      expect(renderLocked.reason).toContain('prior_r171_stop_locked');

      addRoOutcome(fx.repo, fx.env, sum.revision.head, 'approved');
      const stageEvenApproved = evaluateDispatchGate(fx.repo, fx.env, { kind: 'stage', manifestPath: r2Manifest, stage: 'red-team', base: 'main' })!;
      expect(stageEvenApproved.allowed).toBe(false);
      expect(stageEvenApproved.reason).toContain('prior_r171_stop_locked');
    }

    // 2. Clean fix_range row cannot advance convFloorRec past a Captain read_only_review rejection; ruled-clean full round floor stays enforced
    {
      const fx = makeSelfProceedRepo('auth-conv-floor-fix-range');
      fx.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 10; }\n' }, 'feat: c1');
      logReviewRow(fx.repo, fx.env, 'review', { pass: 1, status: 'clean', issues_found: 0, blocking_count: 0, findings: [] });
      fx.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 20; }\n' }, 'feat: c2');
      logReviewRow(fx.repo, fx.env, 'review', { pass: 2, status: 'clean', issues_found: 0, blocking_count: 0, findings: [] });
      const c3 = fx.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 30; }\n' }, 'feat: c3');
      addRoOutcome(fx.repo, fx.env, c3.head, 'rejected');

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

      const roGate = evaluateDispatchGate(fx.repo, fx.env, { kind: 'plan', nextStep: 'full', readOnly: true, postReview: true, base: 'main' })!;
      expect(roGate.allowed).toBe(false);
      expect(roGate.reason).toContain('Captain rejected read_only_review after the latest reviewed commit');

      const convGate = evaluateDispatchGate(fx.repo, fx.env, { kind: 'plan', nextStep: 'scoped', postReview: false, base: 'main' })!;
      expect(convGate.allowed).toBe(false);
      expect(convGate.reason).toContain('Captain rejected read_only_review after the latest reviewed commit');
    }

    // 2b. Ruled-clean full round R2 remains the rejection floor so post-rejection new HEAD still blocks mutating convergence-continue
    {
      const fx = makeSelfProceedRepo('auth-conv-floor-ruled-full');
      fx.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 201; }\n' }, 'feat: r1');
      logReviewRow(fx.repo, fx.env, 'review', { pass: 1, status: 'clean', issues_found: 0, blocking_count: 0, findings: [] });
      const c2 = fx.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 202; }\n' }, 'feat: r2');
      logReviewRow(fx.repo, fx.env, 'review', {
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
        '--owner-ref', 'RULE-202:2026-12-21T00:00:00Z',
      ], fx.repo, fx.env);
      expect(ruleRes.status, ruleRes.stderr || ruleRes.stdout).toBe(0);
      const c3 = fx.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 203; }\n' }, 'feat: c3');
      addRoOutcome(fx.repo, fx.env, c3.head, 'rejected');
      fx.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 204; }\n' }, 'feat: c4');

      const ruledConvGate = evaluateDispatchGate(fx.repo, fx.env, { kind: 'plan', nextStep: 'scoped', postReview: false, base: 'main' })!;
      expect(ruledConvGate.allowed).toBe(false);
      expect(ruledConvGate.reason).toContain('Captain rejected read_only_review after the latest reviewed commit');
    }

    // 3. Explicit read_only_review <H4> approval after post-floor rejection unlocks ONLY non-mutating read-only-verify, never mutating convergence-continue
    {
      const fx = makeSelfProceedRepo('auth-ro-approval-no-escalation');
      fx.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 301; }\n' }, 'feat: c1');
      logReviewRow(fx.repo, fx.env, 'review', { pass: 1, status: 'clean', issues_found: 0, blocking_count: 0, findings: [] });
      const c2 = fx.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 302; }\n' }, 'feat: c2');
      const loc3 = branchRoundsPath(fx.repo, fx.env, fx.branch);
      const c2Iso = new Date().toISOString();
      fs.appendFileSync(loc3.reviewLog, JSON.stringify({
        skill: 'review', via: 'ship', scope: 'scoped', review_scope: 'frozen', timestamp: c2Iso,
        pass: 2, status: 'clean', issues_found: 0, blocking_count: 0, completed: true, converged: true,
        commit: c2.head.slice(0, 7), commit_full: c2.head, tree: c2.tree,
        review_binding: { state: 'verified', started_at: c2Iso, start_wtree: c2.tree, end_wtree: c2.tree }, findings: [],
      }) + '\n');
      const c3 = fx.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 303; }\n' }, 'feat: c3');
      addRoOutcome(fx.repo, fx.env, c3.head, 'rejected');
      const c4 = fx.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 304; }\n' }, 'feat: c4');
      addRoOutcome(fx.repo, fx.env, c4.head, 'approved');
      const sum3 = readBranchRoundSummary(fx.repo, fx.env)!;
      expect(sum3.rounds).toBe(2);
      expect(sum3.full).toBe(1);

      // Non-mutating read-only verification IS authorized for c4
      const roOk = evaluateDispatchGate(fx.repo, fx.env, { kind: 'plan', nextStep: 'full', readOnly: true, postReview: true, base: 'main' })!;
      expect(roOk.allowed, roOk.reason).toBe(true);
      expect(roOk.mode).toBe('read-only-verify');

      // Mutating convergence-continue (both direct gate call and CLI gstack-review-plan without --post-review) MUST stay blocked
      const convBlocked = evaluateDispatchGate(fx.repo, fx.env, { kind: 'plan', nextStep: 'scoped', postReview: false, base: 'main' })!;
      expect(convBlocked.allowed).toBe(false);
      expect(convBlocked.reason).toContain('Captain rejected read_only_review after the latest reviewed commit');

      const cliPlan = runBin('gstack-review-plan', ['--base', 'main', '--adversarial-ran'], fx.repo, fx.env);
      expect(cliPlan.status).toBe(0);
      expect(cliPlan.stdout).toContain('NEXT: stop (Captain rejected read_only_review after the latest reviewed commit');
      expect(cliPlan.stdout).toContain('PR_ROUND_CAP:');
      expect(cliPlan.stdout).not.toContain('CONVERGENCE_CONTINUE:');
    }

    // 4. Converging issues_found branch: Captain read_only_review <C3> rejection survives git commit --amend (omitting --post-review cannot bypass into convergence-continue)
    {
      const fx = makeSelfProceedRepo('auth-conv-issues-amend-reject');
      const c1 = fx.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 401; }\n' }, 'feat: c1');
      logReviewRow(fx.repo, fx.env, 'review', {
        pass: 1, status: 'issues_found', issues_found: 2, blocking_count: 2,
        findings: [
          { fingerprint: 'src/app.ts:1:testing', root_cause_id: 'src/app.ts:1:testing', severity: 'HIGH', action: 'open', blocking: true, path: 'src/app.ts', line: 1, summary: 'issue 1', evidence: { reproducer_type: 'test_case', reference: 'test/a.test.ts', revision_sha: c1.head } },
          { fingerprint: 'src/app.ts:2:testing', root_cause_id: 'src/app.ts:2:testing', severity: 'HIGH', action: 'open', blocking: true, path: 'src/app.ts', line: 2, summary: 'issue 2', evidence: { reproducer_type: 'test_case', reference: 'test/a.test.ts', revision_sha: c1.head } },
        ],
      });
      const c2 = fx.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 402; }\n' }, 'feat: c2');
      logReviewRow(fx.repo, fx.env, 'review', {
        pass: 2, status: 'issues_found', issues_found: 1, blocking_count: 1,
        findings: [
          { fingerprint: 'src/app.ts:1:testing', root_cause_id: 'src/app.ts:1:testing', severity: 'HIGH', action: 'closed', status: 'verified_closed', blocking: true, path: 'src/app.ts', line: 1, summary: 'issue 1', evidence: { reproducer_type: 'test_case', reference: 'test/a.test.ts', revision_sha: c2.head } },
          { fingerprint: 'src/app.ts:2:testing', root_cause_id: 'src/app.ts:2:testing', severity: 'HIGH', action: 'open', blocking: true, path: 'src/app.ts', line: 2, summary: 'issue 2', evidence: { reproducer_type: 'test_case', reference: 'test/a.test.ts', revision_sha: c2.head } },
        ],
      });
      const c3 = fx.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 403; }\n' }, 'feat: c3');
      // Baseline before rejection: converging branch admits convergence-continue round 3
      const beforeRej = evaluateDispatchGate(fx.repo, fx.env, { kind: 'plan', nextStep: 'scoped', postReview: false, base: 'main' })!;
      expect(beforeRej.allowed, beforeRej.reason).toBe(true);
      expect(beforeRej.mode).toBe('convergence-continue');

      // Captain rejects read_only_review <C3>; amending C3 -> C4 MUST still block convergence-continue
      addRoOutcome(fx.repo, fx.env, c3.head, 'rejected');
      const amend = sh('git', ['commit', '--amend', '-m', 'feat: c3 amended'], fx.repo, fx.env);
      expect(amend.status, amend.stderr).toBe(0);
      const c4Head = sh('git', ['rev-parse', 'HEAD'], fx.repo, fx.env).stdout;
      expect(c4Head).not.toBe(c3.head);

      const afterAmend = evaluateDispatchGate(fx.repo, fx.env, { kind: 'plan', nextStep: 'scoped', postReview: false, base: 'main' })!;
      expect(afterAmend.allowed).toBe(false);
      expect(afterAmend.reason).toContain('Captain rejected read_only_review after the latest reviewed commit');
    }

    // 5. has_external_rounds plan-vs-dispatch parity on local full+scoped (--pass 2 --last full) and local standalone-voice/fix_range PR_REVIEW_FLAGS
    {
      // 5a. Local Pass 1 (full) + Pass 2 (scoped) -> BOTH plan and dispatch pass self-verify with --post-review --pass 2 --last full (and --prior-rounds 1 --prior-full 1 --pass 1 --last full)
      const fxFs = makeSelfProceedRepo('auth-local-full-scoped-parity');
      fxFs.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 501; }\n' }, 'feat: c1');
      logReviewRow(fxFs.repo, fxFs.env, 'review', { pass: 1, status: 'clean', issues_found: 0, blocking_count: 0, findings: [] });
      const c2Fs = fxFs.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 502; }\n' }, 'feat: c2');
      const locFs = branchRoundsPath(fxFs.repo, fxFs.env, fxFs.branch);
      const c2Iso = new Date().toISOString();
      fs.appendFileSync(locFs.reviewLog, JSON.stringify({
        skill: 'review', via: 'ship', scope: 'scoped', review_scope: 'frozen', timestamp: c2Iso,
        pass: 2, status: 'clean', issues_found: 0, blocking_count: 0, completed: true, converged: true,
        commit: c2Fs.head.slice(0, 7), commit_full: c2Fs.head, tree: c2Fs.tree,
        review_binding: { state: 'verified', started_at: c2Iso, start_wtree: c2Fs.tree, end_wtree: c2Fs.tree }, findings: [],
      }) + '\n');
      fxFs.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 503; }\n' }, 'feat: c3');

      const planFs = evaluateDispatchGate(fxFs.repo, fxFs.env, {
        kind: 'plan', base: 'main', postReview: true, nextStep: 'full', readOnly: true, pass: 2, last: 'full',
      })!;
      const passFs = evaluateDispatchGate(fxFs.repo, fxFs.env, {
        kind: 'pass', base: 'main', postReview: true, nextStep: 'full', readOnly: true, pass: 2, last: 'full',
      })!;
      expect(planFs.allowed, planFs.reason).toBe(true);
      expect(planFs.mode).toBe('read-only-verify');
      expect(passFs.allowed, passFs.reason).toBe(true);
      expect(passFs.mode).toBe('read-only-verify');
      expect(passFs.summary?.has_external_rounds).toBeUndefined();

      // Negative control (strict fail-closed Defect A): --prior-rounds 1 --prior-full 1 --pass 1 --last full claims 2 full passes on 1 local full + 1 local scoped -> fails closed to Captain approval
      const splitFs = evaluateDispatchGate(fxFs.repo, fxFs.env, {
        kind: 'pass', base: 'main', postReview: true, nextStep: 'full', readOnly: true,
        priorRounds: 1, priorFull: 1, pass: 1, last: 'full',
      })!;
      expect(splitFs.allowed).toBe(false);
      expect(splitFs.summary?.has_external_rounds).toBe(true);

      // Negative control: genuine extra full round (--prior-rounds 2 --prior-full 2 on 1 full + 1 scoped) STILL fails closed
      const extFullFs = evaluateDispatchGate(fxFs.repo, fxFs.env, {
        kind: 'pass', base: 'main', postReview: true, nextStep: 'full', readOnly: true,
        priorRounds: 2, priorFull: 2,
      })!;
      expect(extFullFs.allowed).toBe(false);
      expect(extFullFs.summary?.has_external_rounds).toBe(true);

      // 5b. Negative control (strict fail-closed Defect A): 1 local full + 1 distinct standalone voice + --prior-rounds 2 --prior-full 2 MUST NOT bypass Captain approval
      const fxV = makeSelfProceedRepo('auth-mixed-ext-voice-fail-closed');
      fxV.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 511; }\n' }, 'feat: v1');
      logReviewRow(fxV.repo, fxV.env, 'review', { pass: 1, status: 'clean', issues_found: 0, blocking_count: 0, findings: [] });
      const vVoice = fxV.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 512; }\n' }, 'feat: v-voice');
      const locV = branchRoundsPath(fxV.repo, fxV.env, fxV.branch);
      fs.appendFileSync(locV.reviewLog, JSON.stringify({
        skill: 'adversarial-review', via: 'ship', timestamp: new Date().toISOString(), status: 'clean',
        source: 'outside-voice', outside_provider: 'anthropic', outside_status: 'completed', phase: 'adversarial',
        issues_found: 0, critical: 0, informational: 0, completed: true, converged: true,
        commit: vVoice.head.slice(0, 7), commit_full: vVoice.head, tree: vVoice.tree, findings: [],
      }) + '\n');
      fxV.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 513; }\n' }, 'feat: v3');
      const gateVPlan = evaluateDispatchGate(fxV.repo, fxV.env, {
        kind: 'plan', base: 'main', postReview: true, nextStep: 'full', readOnly: true,
        priorRounds: 2, priorFull: 2,
      })!;
      expect(gateVPlan.allowed).toBe(false);
      expect(gateVPlan.summary?.has_external_rounds).toBe(true);

      // 5c. Negative control (strict fail-closed Defect A): 2 local full + 1 local fix_range + --prior-rounds 3 --prior-full 2 fails closed to Captain approval
      const fxFr = makeSelfProceedRepo('auth-fix-range-fail-closed');
      fxFr.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 521; }\n' }, 'feat: f1');
      logReviewRow(fxFr.repo, fxFr.env, 'review', { pass: 1, status: 'clean', issues_found: 0, blocking_count: 0, findings: [] });
      fxFr.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 522; }\n' }, 'feat: f2');
      logReviewRow(fxFr.repo, fxFr.env, 'review', { pass: 2, status: 'clean', issues_found: 0, blocking_count: 0, findings: [] });
      const fr3 = fxFr.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 523; }\n' }, 'feat: f3');
      const locFr = branchRoundsPath(fxFr.repo, fxFr.env, fxFr.branch);
      const frIso = new Date().toISOString();
      fs.appendFileSync(locFr.reviewLog, JSON.stringify({
        skill: 'review', via: 'ship', scope: 'fix-range', review_scope: 'fix-range', timestamp: frIso,
        pass: 3, status: 'clean', issues_found: 0, blocking_count: 0, completed: true, converged: true,
        commit: fr3.head.slice(0, 7), commit_full: fr3.head, tree: fr3.tree,
        review_binding: { state: 'verified', started_at: frIso, start_wtree: fr3.tree, end_wtree: fr3.tree }, findings: [],
      }) + '\n');
      fxFr.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 524; }\n' }, 'feat: f4');
      const gateFr = evaluateDispatchGate(fxFr.repo, fxFr.env, {
        kind: 'pass', base: 'main', postReview: true, nextStep: 'full', readOnly: true,
        priorRounds: 3, priorFull: 2,
      })!;
      expect(gateFr.allowed).toBe(false);
      expect(gateFr.summary?.has_external_rounds).toBe(true);
    }
  }, 120_000);

  test('approved read_only Step 9 PR stub reconciliation, gate-class Step 11 voices on blockers, and H4 approval ordering', () => {
    const addRoOutcome = (repo: string, env: NodeJS.ProcessEnv, sha: string, outcome: 'approved' | 'rejected') => {
      const r = runBin('gstack-approvals', [
        'add', '--ask', `RO ${outcome} ${sha.slice(0, 8)}`, '--scope', `read_only_review ${sha}`,
        '--words', `Captain ${outcome} read_only_review ${sha.slice(0, 8)}`, '--by', 'Captain', '--outcome', outcome,
      ], repo, env);
      expect(r.status, r.stderr || r.stdout).toBe(0);
    };

    // B1 (Positive): open-PR stub reconciliation after an approved read_only Step 9 keeps external_prior_rounds=0 and allows Step 11 voices (same-run --pass 3 and fresh-run --prior-rounds 2 --pass 1)
    {
      const fx = buildTwoRoundBranch('ro-pr-stub-voices-ok');
      addRoOutcome(fx.repo, fx.env, fx.h3.head, 'approved');
      const roOut = path.join(fx.work, 'ro-b1');
      const disp = runBin('gstack-review-dispatch', [
        'pass', '--base', 'main', '--out', roOut, '--pass', 'p3-ro',
        '--', '--post-review', '--gate-tagged', '0',
      ], fx.repo, fx.env);
      expect(disp.status, disp.stderr || disp.stdout).toBe(0);
      expect(disp.stdout).toContain(`READ_ONLY_VERIFICATION: authorized head=${fx.h3.head.slice(0, 12)}`);
      logReviewRow(fx.repo, fx.env, 'review', { pass: 3, status: 'clean', issues_found: 0, blocking_count: 0, findings: [] });

      // Simulate open PR body stubbed with rounds=3 (2 local fix + 1 completed local read_only Step 9 on H3)
      const stubBodySame = placeRunEntry('PR body', runStub({
        head: fx.h3.head,
        run: 'ship-run-1',
        status: 'started',
        loop: { passes: 3, rounds: 3, blocking_found: 0, deferred: 0 },
      }));
      // Reconcile against local rounds (with Run 1 open)
      const locB1 = branchRoundsPath(fx.repo, fx.env, fx.branch);
      const ledBefore = JSON.parse(fs.readFileSync(locB1.file, 'utf8'));
      for (const r of ledBefore.rounds) r.run = 'ship-run-1';
      fs.writeFileSync(locB1.file, JSON.stringify(ledBefore, null, 2) + '\n');
      expect(changeRunRecord(fx.repo, 'preflight', 'ship-run-1', {}, { env: fx.env }).ok).toBe(true);

      const recSame = reconcileExternalPrHistoryFromBody(fx.repo, fx.env, stubBodySame, { activeRun: 'ship-run-1', authoritative: true });
      expect(recSame.ok).toBe(true);
      const ledAfterSame = JSON.parse(fs.readFileSync(locB1.file, 'utf8'));
      expect(ledAfterSame.external_prior_rounds ?? 0).toBe(0);

      // Repeat plan with --pass 3 --last full AND prBody keeps Step 11 voices allowed
      const planPass3 = evaluateDispatchGate(fx.repo, fx.env, {
        kind: 'plan', base: 'main', nextStep: 'voices', pass: 3, last: 'full', prBody: stubBodySame,
      })!;
      expect(planPass3.allowed, planPass3.reason).toBe(true);
      expect(planPass3.summary?.has_external_rounds).toBeUndefined();
      expect(planPass3.summary?.rounds).toBe(2);

      // Fresh Run 2 stub (rounds=1 on H3) atop Run 1 receipt (rounds=2 on H2) also keeps external_prior_rounds=0 and allows --prior-rounds 2 --prior-full 2 --pass 1 --last full
      const ledFresh = JSON.parse(fs.readFileSync(locB1.file, 'utf8'));
      const roEntry = ledFresh.rounds.find((r: { read_only?: boolean }) => r.read_only === true);
      roEntry.run = 'ship-run-2';
      fs.writeFileSync(locB1.file, JSON.stringify(ledFresh, null, 2) + '\n');
      expect(changeRunRecord(fx.repo, 'finish', 'ship-run-1', {}, { env: fx.env }).ok).toBe(true);
      expect(changeRunRecord(fx.repo, 'preflight', 'ship-run-2', {}, { env: fx.env }).ok).toBe(true);
      const bodyR1 = placeRunEntry('PR body', runStub({
        head: fx.h2.head, run: 'ship-run-1', status: 'started',
        loop: { passes: 2, rounds: 2, blocking_found: 0, deferred: 0 },
      }));
      const bodyR2 = placeRunEntry(bodyR1, runStub({
        head: fx.h3.head, run: 'ship-run-2', status: 'started',
        loop: { passes: 1, rounds: 1, blocking_found: 0, deferred: 0 },
      }));
      const recFresh = reconcileExternalPrHistoryFromBody(fx.repo, fx.env, bodyR2, { activeRun: 'ship-run-2', authoritative: true });
      expect(recFresh.ok).toBe(true);
      expect(JSON.parse(fs.readFileSync(locB1.file, 'utf8')).external_prior_rounds ?? 0).toBe(0);

      const planFresh = evaluateDispatchGate(fx.repo, fx.env, {
        kind: 'plan', base: 'main', nextStep: 'voices', priorRounds: 2, priorFull: 2, pass: 1, last: 'full', prBody: bodyR2,
      })!;
      expect(planFresh.allowed, planFresh.reason).toBe(true);
      expect(planFresh.summary?.has_external_rounds).toBeUndefined();

      // Shared manifest Step 11 voices stage succeeds after PR stub reconciliation
      const stageVoices = runBin('gstack-review-dispatch', ['stage', '--manifest', path.join(roOut, 'pass-manifest.json'), '--stage', 'voices'], fx.repo, fx.env);
      expect(stageVoices.status, stageVoices.stderr || stageVoices.stdout).toBe(0);
      expect(stageVoices.stdout).toContain('STAGE: voices');

      // B2 (Negative control): unmatched external PR-body round on another session/head MUST NOT be masked by local read_only Step 9; it is counted and never stops the voices
      const extHead = 'a'.repeat(40);
      const bodyWithExt = placeRunEntry(bodyR2, runStub({
        head: extHead, run: 'ext-other-machine', status: 'started',
        loop: { passes: 1, rounds: 1, blocking_found: 0, deferred: 0 },
      }));
      const recExt = reconcileExternalPrHistoryFromBody(fx.repo, fx.env, bodyWithExt, { activeRun: 'ship-run-2', authoritative: true });
      expect(recExt.ok).toBe(true);
      expect(JSON.parse(fs.readFileSync(locB1.file, 'utf8')).external_prior_rounds).toBeGreaterThanOrEqual(1);
      const afterExt = evaluateDispatchGate(fx.repo, fx.env, {
        kind: 'plan', base: 'main', nextStep: 'voices', prBody: bodyWithExt,
      })!;
      expect(afterExt.summary?.has_external_rounds).toBe(true);
      expect(afterExt.allowed, afterExt.reason).toBe(true);
      expect(afterExt.mode).toBe('non-round');
    }

    // C1 (Positive): gate-class approved read_only Step 9 with blocking_open allows Step 11 voices planning & dispatch (and never escalates to convergence-continue)
    {
      const fx = buildTwoRoundBranch('ro-gate-blocking-voices');
      addRoOutcome(fx.repo, fx.env, fx.h3.head, 'approved');
      const roOut = path.join(fx.work, 'ro-c1');
      const disp = runBin('gstack-review-dispatch', [
        'pass', '--base', 'main', '--out', roOut, '--pass', 'p3-ro',
        '--', '--post-review', '--gate-tagged', '1',
      ], fx.repo, fx.env);
      expect(disp.status, disp.stderr || disp.stdout).toBe(0);
      logReviewRow(fx.repo, fx.env, 'review', {
        pass: 3, status: 'issues_found', issues_found: 1, blocking_count: 1,
        findings: [{
          id: 'p3-ro/red-team#1', ledger_id: 'p3-ro/red-team#1', fingerprint: 'src/app.ts:1:cross-cutting',
          root_cause_id: 'src/app.ts:1:cross-cutting', severity: 'HIGH', blocking: true, action: 'open',
          path: 'src/app.ts', line: 1, summary: 'blocking defect found during read-only verification',
        }],
      });

      const planPost = evaluateDispatchGate(fx.repo, fx.env, { kind: 'plan', base: 'main', nextStep: 'voices', blockingOpen: true, postReview: true })!;
      const planDefer = evaluateDispatchGate(fx.repo, fx.env, { kind: 'plan', base: 'main', nextStep: 'voices', blockingOpen: true, postReview: false })!;
      const voicesPass = evaluateDispatchGate(fx.repo, fx.env, { kind: 'pass', base: 'main', voicesOnly: true, nextStep: 'voices', blockingOpen: true })!;
      expect(planPost.allowed, planPost.reason).toBe(true);
      expect(planPost.mode).toBe('non-round');
      expect(planDefer.allowed, planDefer.reason).toBe(true);
      expect(planDefer.mode).toBe('non-round');
      expect(voicesPass.allowed, voicesPass.reason).toBe(true);
      expect(voicesPass.mode).toBe('non-round');
    }

    // C2 (Positive + Negative): H3 rejected -> H4 explicitly approved + read-only Step 9 blocking_open allows Step 11 voices plan, while unapproved H4 without Step 9 stays blocked
    {
      const fx = buildTwoRoundBranch('ro-h3-rej-h4-approved-voices');
      addRoOutcome(fx.repo, fx.env, fx.h3.head, 'rejected');
      const h4 = fx.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 604; }\n' }, 'feat: h4');

      // Negative control BEFORE H4 approval: unapproved H4 stays blocked on H3 rejection
      const unapprovedPlan = evaluateDispatchGate(fx.repo, fx.env, { kind: 'plan', base: 'main', nextStep: 'voices', blockingOpen: true, postReview: false })!;
      expect(unapprovedPlan.allowed).toBe(false);
      expect(unapprovedPlan.reason).toContain('Captain rejected read_only_review after the latest reviewed commit');

      // Explicit H4 approval + read-only Step 9 with blocking_open -> plan allows Step 11 voices (non-round)
      addRoOutcome(fx.repo, fx.env, h4.head, 'approved');
      const roOut = path.join(fx.work, 'ro-h4');
      const disp = runBin('gstack-review-dispatch', [
        'pass', '--base', 'main', '--out', roOut, '--pass', 'p3-ro',
        '--', '--post-review', '--gate-tagged', '1',
      ], fx.repo, fx.env);
      expect(disp.status, disp.stderr || disp.stdout).toBe(0);
      logReviewRow(fx.repo, fx.env, 'review', {
        pass: 3, status: 'issues_found', issues_found: 1, blocking_count: 1,
        findings: [{
          id: 'p3-ro/red-team#1', ledger_id: 'p3-ro/red-team#1', fingerprint: 'src/app.ts:1:cross-cutting',
          root_cause_id: 'src/app.ts:1:cross-cutting', severity: 'HIGH', blocking: true, action: 'open',
          path: 'src/app.ts', line: 1, summary: 'blocking defect on approved H4',
        }],
      });
      const approvedPlan = evaluateDispatchGate(fx.repo, fx.env, { kind: 'plan', base: 'main', nextStep: 'voices', blockingOpen: true, postReview: false })!;
      expect(approvedPlan.allowed, approvedPlan.reason).toBe(true);
      expect(approvedPlan.mode).toBe('non-round');
    }

    // Bug 1a & 1b (prExternalPriorRounds strict read_only isolation):
    // 1a: run-less local read_only on H3 MUST NOT erase an external run on H3
    {
      const h1 = '1'.repeat(40), h2 = '2'.repeat(40), h3 = '3'.repeat(40);
      const localBody = placeRunEntry('PR', runStub({ head: h2, run: 'local-run-1', status: 'started', loop: { passes: 2, rounds: 2, blocking_found: 0, deferred: 0 } }));
      const extBody = placeRunEntry(localBody, runStub({ head: h3, run: 'ext-other-host', status: 'started', loop: { passes: 1, rounds: 1, blocking_found: 0, deferred: 0 } }));
      const extRes = prExternalPriorRounds(extBody, {
        localRecords: [
          { run: 'local-run-1', head: h1, round_kind: 'full' },
          { run: 'local-run-1', head: h2, round_kind: 'full' },
          { head: h3, round_kind: 'full', read_only: true },
        ],
        isAncestor: (a, d) => (a === h1 && (d === h2 || d === h3)) || (a === h2 && d === h3),
      });
      expect(extRes.unmatchedRounds).toBe(1);
      expect(extRes.matchedReadOnlyRounds).toBeUndefined();

      // 1b: same-run 2-pass stub on H3 + priorMarker(H2, rounds=1) with [fix1, fix2, ro3] MUST consume fix1+fix2 first so priorMarker stays unmatched
      const bStub = placeRunEntry('PR', runStub({ head: h3, run: 'run-1', status: 'started', loop: { passes: 2, rounds: 2, blocking_found: 0, deferred: 0 } }));
      const bPrior = placeRunEntry(bStub, priorMarker({ head: h2, rounds: 1, full: 1 }));
      const priorRes = prExternalPriorRounds(bPrior, {
        localRecords: [
          { run: 'run-1', head: h1, round_kind: 'full' },
          { run: 'run-1', head: h2, round_kind: 'full' },
          { run: 'run-1', head: h3, round_kind: 'full', read_only: true },
        ],
        isAncestor: (a, d) => (a === h1 && (d === h2 || d === h3)) || (a === h2 && d === h3),
      });
      expect(priorRes.unmatchedRounds).toBe(1);
      expect(priorRes.matchedReadOnlyRounds).toBeUndefined();
    }

    // Bug 2 (excess-only roStep9InRun deduction): 2 local fix + 1 local read_only in same run with --prior-rounds 1 --prior-full 1 --pass 2 --last full MUST keep rounds=3 and has_external_rounds=true
    {
      const fx = buildTwoRoundBranch('ro-bug2-excess-only');
      addRoOutcome(fx.repo, fx.env, fx.h3.head, 'approved');
      const roOut = path.join(fx.work, 'ro-b2');
      const disp = runBin('gstack-review-dispatch', [
        'pass', '--base', 'main', '--out', roOut, '--pass', 'p3-ro',
        '--', '--post-review', '--gate-tagged', '0',
      ], fx.repo, fx.env);
      expect(disp.status, disp.stderr || disp.stdout).toBe(0);
      logReviewRow(fx.repo, fx.env, 'review', { pass: 3, status: 'clean', issues_found: 0, blocking_count: 0, findings: [] });
      const sumBug2 = readBranchRoundSummary(fx.repo, fx.env, { base: 'main', priorRounds: 1, priorFull: 1, pass: 2, last: 'full' })!;
      expect(sumBug2.rounds).toBe(3);
      expect(sumBug2.has_external_rounds).toBe(true);
      const gateBug2 = evaluateDispatchGate(fx.repo, fx.env, { kind: 'plan', base: 'main', nextStep: 'voices', priorRounds: 1, priorFull: 1, pass: 2, last: 'full' })!;
      expect(gateBug2.allowed, gateBug2.reason).toBe(true);
      expect(gateBug2.mode).toBe('non-round');
    }

    // Bug 3 (gstack-ship-receipt history cmdHistory): subtracts matched local read_only Step 9 from PR_REVIEW_FLAGS while preserving genuine unmatched external rounds
    {
      const fx = buildTwoRoundBranch('ro-bug3-cmd-history');
      addRoOutcome(fx.repo, fx.env, fx.h3.head, 'approved');
      expect(changeRunRecord(fx.repo, 'preflight', 'ship-b3-run-2', {}, { env: fx.env }).ok).toBe(true);
      const roOut = path.join(fx.work, 'ro-b3');
      const disp = runBin('gstack-review-dispatch', [
        'pass', '--base', 'main', '--out', roOut, '--pass', 'p3-ro',
        '--', '--post-review', '--gate-tagged', '0',
      ], fx.repo, fx.env);
      expect(disp.status, disp.stderr || disp.stdout).toBe(0);
      logReviewRow(fx.repo, fx.env, 'review', { pass: 3, status: 'clean', issues_found: 0, blocking_count: 0, findings: [] });

      const bodyR1 = placeRunEntry('PR body', runStub({ head: fx.h2.head, run: 'ship-b3-run-1', status: 'started', loop: { passes: 2, rounds: 2, blocking_found: 0, deferred: 0 } }));
      const bodyR2 = placeRunEntry(bodyR1, runStub({ head: fx.h3.head, run: 'ship-b3-run-2', status: 'started', loop: { passes: 1, rounds: 1, blocking_found: 0, deferred: 0 } }));
      const bodyFileOk = path.join(fx.work, 'pr-body-b3-ok.md');
      fs.writeFileSync(bodyFileOk, bodyR2);
      const histOk = runBin('gstack-ship-receipt', ['history', '--body', bodyFileOk], fx.repo, fx.env);
      expect(histOk.status, histOk.stderr || histOk.stdout).toBe(0);
      expect(histOk.stdout).toContain('PR_REVIEW_FLAGS: --prior-rounds 2 --prior-full 2');

      // Negative control: genuine unmatched external round on another host still yields --prior-rounds 3 --prior-full 3
      const bodyExt = placeRunEntry(bodyR2, runStub({ head: 'b'.repeat(40), run: 'ext-other-host', status: 'started', loop: { passes: 1, rounds: 1, blocking_found: 0, deferred: 0 } }));
      const bodyFileExt = path.join(fx.work, 'pr-body-b3-ext.md');
      fs.writeFileSync(bodyFileExt, bodyExt);
      const histExt = runBin('gstack-ship-receipt', ['history', '--body', bodyFileExt], fx.repo, fx.env);
      expect(histExt.status, histExt.stderr || histExt.stdout).toBe(0);
      expect(histExt.stdout).toContain('PR_REVIEW_FLAGS: --prior-rounds 3 --prior-full 3');
    }

    // Bug 1a & 1b (Pass 9): prExternalPriorRounds consumes ALL !readOnly (including run-less) before any readOnly,
    // and never lets a full readOnly record match a scoped-only PR entry (remF=0) or inflate matchedReadOnlyFull
    {
      const h1 = '1'.repeat(40), h2 = '2'.repeat(40), h3 = '3'.repeat(40);
      const isAnc = (a: string, d: string) => (a === h1 && (d === h2 || d === h3)) || (a === h2 && d === h3);

      // 1a-stub: activeRun stub deduction consumes run-less !readOnly fix records before same-run read_only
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
        isAncestor: isAnc,
      });
      expect(resStub.unmatchedRounds).toBe(1);
      expect(resStub.matchedReadOnlyRounds).toBeUndefined();

      // 1a-completed: completed run-2 + external run-1 with run-less fix@h2 and read_only@h2 in run-2
      const completedTwo = placeRunEntry(
        placeRunEntry('PR', { head: h2, run: 'run-2', at: '2026-12-21T00:00:00Z', review_loop: { passes: 1, rounds: 1, blocking_found: 0, deferred: 0 } }),
        { head: h2, run: 'run-1', at: '2026-12-21T00:01:00Z', review_loop: { passes: 1, rounds: 1, blocking_found: 0, deferred: 0 } },
      );
      const resComp = prExternalPriorRounds(completedTwo, {
        localRecords: [
          { head: h2, round_kind: 'full' },
          { run: 'run-2', head: h2, round_kind: 'full', read_only: true },
        ],
        isAncestor: isAnc,
      });
      expect(resComp.unmatchedRounds).toBe(1);
      expect(resComp.matchedReadOnlyRounds).toBeUndefined();

      // 1b-scoped: full read_only on (run-2, h2) MUST NOT match scoped-only PR entry (rounds=1, scoped=1, full=0)
      const scopedPr = placeRunEntry(
        placeRunEntry('PR', { head: h1, run: 'run-1', at: '2026-12-21T00:00:00Z', review_loop: { passes: 1, rounds: 1, blocking_found: 0, deferred: 0 } }),
        { head: h2, run: 'run-2', at: '2026-12-21T00:01:00Z', review_loop: { passes: 0, rounds: 1, scoped: 1, blocking_found: 0, deferred: 0 } },
      );
      const resScoped = prExternalPriorRounds(scopedPr, {
        localRecords: [
          { run: 'run-1', head: h1, round_kind: 'full' },
          { run: 'run-2', head: h2, round_kind: 'full', read_only: true },
        ],
        isAncestor: isAnc,
      });
      expect(resScoped.unmatchedRounds).toBe(1);
      expect(resScoped.unmatchedFull).toBe(0);
      expect(resScoped.matchedReadOnlyRounds).toBeUndefined();
      expect(resScoped.matchedReadOnlyFull).toBeUndefined();
    }

    // Defect 1 (Pass 10): checkManifestGate binds read_only from the authoritative ledger (matched?.read_only)
    // even when meta.read_only is stripped from pass-manifest.json, and capy-review-pass.js does not mark it NON_CONV
    {
      const fx = buildTwoRoundBranch('ro-manifest-tamper-ledger-bound');
      addRoOutcome(fx.repo, fx.env, fx.h3.head, 'approved');
      const roOut = path.join(fx.work, 'ro-d1');
      const disp = runBin('gstack-review-dispatch', [
        'pass', '--base', 'main', '--out', roOut, '--pass', 'p3-ro',
        '--', '--post-review', '--gate-tagged', '1',
      ], fx.repo, fx.env);
      expect(disp.status, disp.stderr || disp.stdout).toBe(0);

      const mfPath = path.join(roOut, 'pass-manifest.json');
      const mf = JSON.parse(fs.readFileSync(mfPath, 'utf8'));
      expect(mf.read_only).toBe(true);
      delete mf.read_only;
      fs.writeFileSync(mfPath, JSON.stringify(mf, null, 2) + '\n');

      // (a) Working-tree mutation still refused even with meta.read_only omitted
      const dirtyFile = path.join(fx.repo, 'src', 'app.ts');
      const origApp = fs.readFileSync(dirtyFile, 'utf8');
      fs.writeFileSync(dirtyFile, origApp + '// dirty\n');
      const dirtyGate = evaluateDispatchGate(fx.repo, fx.env, {
        kind: 'stage', manifestPath: mfPath, stage: 'security', base: 'main',
      })!;
      expect(dirtyGate.allowed).toBe(false);
      expect(dirtyGate.reason).toContain('working tree changed during read-only final verification');
      fs.writeFileSync(dirtyFile, origApp);

      // (b) Explicit cost cap + unavailable list cost still enforced on stripped manifest
      const costEnv = { ...fx.env, GSTACK_OBJECTIVE_MAX_COST_USD: '0.01', GSTACK_OBJECTIVE_LIST_COST_USD: 'unavailable' };
      const costGate = evaluateDispatchGate(fx.repo, costEnv, {
        kind: 'stage', manifestPath: mfPath, stage: 'security', base: 'main',
      })!;
      expect(costGate.allowed).toBe(false);
      expect(costGate.reason).toContain('invalid GSTACK_OBJECTIVE_LIST_COST_USD');

      // (c) capy-review-pass.js stage probeScript must NOT return NON_CONV when ledger has a read_only record
      const passJs = fs.readFileSync(path.join(REPO_ROOT, 'lib', 'capy-review-pass.js'), 'utf8');
      const probeMatch = passJs.match(/const probeScript = '([^']+)';/);
      expect(probeMatch?.[1]).toBeTruthy();
      const probeRun = spawnSync('bun', [
        '--no-env-file', '--config=/dev/null', '-e', probeMatch![1],
        'stage', REPO_ROOT, '', '', mfPath, 'main', 'security', '', '',
      ], { cwd: fx.repo, env: { ...fx.env, GSTACK_OBJECTIVE_MAX_COST_USD: '0.01' }, encoding: 'utf8', timeout: 30_000 });
      expect(probeRun.status, probeRun.stderr || probeRun.stdout).toBe(0);
      expect(probeRun.stdout.trim()).toBe('COST_UNAVAILABLE');

      // (d) Captain read_only_review rejection still blocks stage dispatch even with meta.read_only stripped
      addRoOutcome(fx.repo, fx.env, fx.h3.head, 'rejected');
      const rejGate = evaluateDispatchGate(fx.repo, fx.env, {
        kind: 'stage', manifestPath: mfPath, stage: 'security', base: 'main',
      })!;
      expect(rejGate.allowed).toBe(false);
      expect(rejGate.reason).toContain('rejected');
    }

    // Defect 2a (Pass 10): prExternalPriorRounds synchronous Pass 0 never double-credits a single run-less local record
    // across an earlier external receipt + open-run stub (in either order), and preserves descendant matching
    {
      const h1 = '1'.repeat(40), h2 = '2'.repeat(40), h3 = '3'.repeat(40);
      const isAnc = (a: string, d: string) => (a === h1 && (d === h2 || d === h3)) || (a === h2 && d === h3);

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
          isAncestor: isAnc,
        });
        expect(res.unmatchedRounds).toBe(1);
        expect(res.unmatchedFull).toBe(1);
      }

      // Multi-commit descendant preservation: Pass 0 picks descendant fix@h2 for run-2@h3, leaving fix@h1 for run-1@h1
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
        isAncestor: isAnc,
      });
      expect(resPreserved.unmatchedRounds).toBe(0);
      expect(resPreserved.unmatchedFull).toBe(0);
    }

    // Defect 2b (Pass 10): stubDeduct never steals local read_only records, and reconcileExternalPrHistoryFromBody
    // scopes run-less fixRecords by the open run's started_at so prior-run run-less fixes do not poison a fresh run
    {
      const h1 = '1'.repeat(40), h3 = '3'.repeat(40);
      const isAnc = (a: string, d: string) => a === h1 && d === h3;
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
        isAncestor: isAnc,
      });
      expect(resNoSteal.unmatchedRounds).toBe(1);
      expect(resNoSteal.matchedReadOnlyRounds).toBeUndefined();

      // End-to-end: run-less prior fix records older than open ship-run-2 must not inflate localFullForOpenRun
      const fx = buildTwoRoundBranch('ro-reconcile-started-at-scope');
      addRoOutcome(fx.repo, fx.env, fx.h3.head, 'approved');
      const roOut = path.join(fx.work, 'ro-d2b');
      const disp = runBin('gstack-review-dispatch', [
        'pass', '--base', 'main', '--out', roOut, '--pass', 'p3-ro',
        '--', '--post-review', '--gate-tagged', '0',
      ], fx.repo, fx.env);
      expect(disp.status, disp.stderr || disp.stdout).toBe(0);
      logReviewRow(fx.repo, fx.env, 'review', { pass: 3, status: 'clean', issues_found: 0, blocking_count: 0, findings: [] });

      const loc = branchRoundsPath(fx.repo, fx.env, fx.branch);
      const led = JSON.parse(fs.readFileSync(loc.file, 'utf8'));
      for (const r of led.rounds) {
        if (r.read_only) {
          r.run = 'ship-run-2';
        } else {
          delete r.run;
          r.started_at = '2026-01-01T00:00:00.000Z';
        }
      }
      fs.writeFileSync(loc.file, JSON.stringify(led, null, 2) + '\n');
      expect(changeRunRecord(fx.repo, 'preflight', 'ship-run-2', {}, { env: fx.env }).ok).toBe(true);

      const prBody = placeRunEntry(
        placeRunEntry('PR', { head: fx.h2.head, run: 'ship-run-1', at: '2026-01-01T00:05:00.000Z', review_loop: { passes: 2, rounds: 2, blocking_found: 0, deferred: 0 } }),
        runStub({ head: fx.h3.head, run: 'ship-run-2', status: 'started', loop: { passes: 1, rounds: 1, blocking_found: 0, deferred: 0 } }),
      );
      const rec = reconcileExternalPrHistoryFromBody(fx.repo, fx.env, prBody, { activeRun: 'ship-run-2', authoritative: true });
      expect(rec.ok).toBe(true);
      expect(JSON.parse(fs.readFileSync(loc.file, 'utf8')).external_prior_rounds ?? 0).toBe(0);
    }

    // Defect 3 (Pass 10): standalone !activeRunRo scopes fixInRun to roRun (or run-less) so prior-run fix records
    // do not zero roDeduct and falsely block standalone Step 11 voices
    {
      const fx = buildTwoRoundBranch('ro-standalone-voices-no-open-run');
      addRoOutcome(fx.repo, fx.env, fx.h3.head, 'approved');
      const roOut = path.join(fx.work, 'ro-d3');
      const disp = runBin('gstack-review-dispatch', [
        'pass', '--base', 'main', '--out', roOut, '--pass', 'p3-ro',
        '--', '--post-review', '--gate-tagged', '0',
      ], fx.repo, fx.env);
      expect(disp.status, disp.stderr || disp.stdout).toBe(0);
      logReviewRow(fx.repo, fx.env, 'review', { pass: 3, status: 'clean', issues_found: 0, blocking_count: 0, findings: [] });

      const loc = branchRoundsPath(fx.repo, fx.env, fx.branch);
      const led = JSON.parse(fs.readFileSync(loc.file, 'utf8'));
      for (const r of led.rounds) r.run = r.read_only ? 'ship-run-2' : 'ship-run-1';
      fs.writeFileSync(loc.file, JSON.stringify(led, null, 2) + '\n');

      // No .git/gstack-ship-run open; --prior-rounds 2 --prior-full 2 --pass 1 --last full succeeds cleanly
      const voicesOk = evaluateDispatchGate(fx.repo, fx.env, {
        kind: 'plan', base: 'main', nextStep: 'voices', priorRounds: 2, priorFull: 2, pass: 1, last: 'full',
      })!;
      expect(voicesOk.allowed, voicesOk.reason).toBe(true);
      expect(voicesOk.summary?.rounds).toBe(2);
      expect(voicesOk.summary?.has_external_rounds).toBeUndefined();

      // --pass 2 (1 excess pass beyond roStep9) still reaches rounds=3, which no longer blocks
      const voicesExcess = evaluateDispatchGate(fx.repo, fx.env, {
        kind: 'plan', base: 'main', nextStep: 'voices', priorRounds: 2, priorFull: 2, pass: 2, last: 'full',
      })!;
      expect(voicesExcess.allowed, voicesExcess.reason).toBe(true);
      expect(voicesExcess.mode).toBe('non-round');
      expect(voicesExcess.summary?.rounds).toBe(3);
    }
  }, 120_000);

  test('--voices on an approved read_only_review pass refuses with EXIT.usage and leaves the approval usable', () => {
    const fx = buildTwoRoundBranch('ro-voices-flag-no-slot-burn');
    approveReadOnly(fx.repo, fx.env, fx.h3.head);
    const badOut = path.join(fx.work, 'ro-voices-bad');
    const badDisp = runBin('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', badOut, '--pass', 'p3-ro', '--voices',
      '--', '--post-review', '--gate-tagged', '1',
    ], fx.repo, fx.env);
    expect(badDisp.status).toBe(EXIT.usage);
    expect(fs.existsSync(path.join(badOut, 'pass-manifest.json'))).toBe(false);

    const goodOut = path.join(fx.work, 'ro-full-good');
    const goodDisp = runBin('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', goodOut, '--pass', 'p3-ro',
      '--', '--post-review', '--gate-tagged', '1',
    ], fx.repo, fx.env);
    expect(goodDisp.status, goodDisp.stderr || goodDisp.stdout).toBe(0);
    expect(goodDisp.stdout).toContain('READ_ONLY_VERIFICATION: authorized');
    const mf = JSON.parse(fs.readFileSync(path.join(goodOut, 'pass-manifest.json'), 'utf8'));
    expect(mf.voices_only).toBeUndefined();
    expect(mf.read_only).toBe(true);
  }, 60_000);

  test('a mistaken --voices on NEXT: full after 2 rounds refuses with EXIT.usage and leaves the full pass available', () => {
    const fx = buildTwoRoundBranch('voices-on-full-no-poison');
    const badOut = path.join(fx.work, 'voices-bad');
    const badCli = runBin('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', badOut, '--pass', 'p3', '--voices',
      '--', '--post-review', '--gate-tagged', '1',
    ], fx.repo, fx.env);
    expect(badCli.status).toBe(EXIT.usage);
    expect(fs.existsSync(path.join(badOut, 'pass-manifest.json'))).toBe(false);
    const goodCli = runBin('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(fx.work, 'full-good'), '--pass', 'p3',
      '--', '--post-review', '--gate-tagged', '1',
    ], fx.repo, fx.env);
    expect(goodCli.status, goodCli.stderr || goodCli.stdout).toBe(0);
    expectOrdinaryFull(goodCli.stdout, fx.h3.head);
  }, 60_000);

  test('a transient --voices refusal on a read-only full pass records no stop against the head', () => {
    const fx = buildTwoRoundBranch('ro-self-verify-voices-no-poison');
    // Direct evaluateDispatchGate caller with voicesOnly + postReview + readOnly + nextStep=full gets transientRefusal: true
    const directBad = evaluateDispatchGate(fx.repo, fx.env, {
      kind: 'pass', base: 'main', out: path.join(fx.work, 'ro-sv-voices-bad'), passId: 'p3-ro',
      voicesOnly: true, postReview: true, readOnly: true, nextStep: 'full',
    })!;
    expect(directBad.allowed).toBe(false);
    expect(directBad.transientRefusal).toBe(true);
    recordCapRefusal(fx.repo, fx.env, { base: 'main', reason: directBad.reason, transientRefusal: directBad.transientRefusal });

    // Immediate retry WITHOUT --voices on exact same H3 still dispatches the ordinary full pass
    const goodCli = runBin('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(fx.work, 'ro-sv-full-good'), '--pass', 'p3-ro',
      '--', '--post-review', '--gate-tagged', '1',
    ], fx.repo, fx.env);
    expect(goodCli.status, goodCli.stderr || goodCli.stdout).toBe(0);
    expectOrdinaryFull(goodCli.stdout, fx.h3.head);
  }, 60_000);

  const buildConvergingBranchWithReadOnlyCritical = (name: string) => {
    const fx = makeSelfProceedRepo(name);
    fx.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 701; }\n' }, 'feat: r1');
    logReviewRow(fx.repo, fx.env, 'review', {
      pass: 1, status: 'issues_found', issues_found: 2, blocking_count: 2,
      findings: [
        { id: 'p1/r#1', ledger_id: 'p1/r#1', fingerprint: 'src/app.ts:1:testing', root_cause_id: 'src/app.ts:1:testing', severity: 'HIGH', action: 'open', blocking: true, path: 'src/app.ts', line: 1, summary: 'r1 blocker 1' },
        { id: 'p1/r#2', ledger_id: 'p1/r#2', fingerprint: 'src/app.ts:1:security', root_cause_id: 'src/app.ts:1:security', severity: 'HIGH', action: 'open', blocking: true, path: 'src/app.ts', line: 1, summary: 'r1 blocker 2' },
      ],
    });
    const h2 = fx.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 702; }\n' }, 'feat: r2');
    logReviewRow(fx.repo, fx.env, 'review', {
      pass: 2, status: 'issues_found', issues_found: 1, blocking_count: 1,
      findings: [
        { id: 'p2/r#1', ledger_id: 'p2/r#1', fingerprint: 'src/app.ts:1:testing', root_cause_id: 'src/app.ts:1:testing', severity: 'HIGH', action: 'open', blocking: true, path: 'src/app.ts', line: 1, summary: 'r2 remaining blocker' },
      ],
    });
    const ruleRes = runBin('gstack-approvals', [
      'rule', '--finding', 'src/app.ts:1:testing', '--head', h2.head,
      '--reason', 'Ship as disclosed note', '--words', 'Ship with known note', '--by', 'Captain',
      '--owner-ref', 'RULE-702:2026-12-21T00:00:00Z',
    ], fx.repo, fx.env);
    expect(ruleRes.status, ruleRes.stderr || ruleRes.stdout).toBe(0);

    const h3 = fx.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 703; }\n' }, 'feat: h3');
    approveReadOnly(fx.repo, fx.env, h3.head);
    const roOut = path.join(fx.work, 'ro-h3');
    const roDisp = runBin('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', roOut, '--pass', 'p3-ro',
      '--', '--post-review', '--gate-tagged', '1',
    ], fx.repo, fx.env);
    expect(roDisp.status, roDisp.stderr || roDisp.stdout).toBe(0);
    expect(roDisp.stdout).toContain(`READ_ONLY_VERIFICATION: authorized head=${h3.head.slice(0, 12)}`);
    logReviewRow(fx.repo, fx.env, 'review', {
      pass: 3, status: 'issues_found', issues_found: 1, blocking_count: 1,
      findings: [
        { id: 'p3-ro/rt#1', ledger_id: 'p3-ro/rt#1', fingerprint: 'src/app.ts:1:cross-cutting', root_cause_id: 'src/app.ts:1:cross-cutting', severity: 'CRITICAL', action: 'open', blocking: true, path: 'src/app.ts', line: 1, summary: 'critical defect found in read-only pass' },
      ],
    });
    return { ...fx, h3 };
  };

  test('after an approved read-only pass finds a critical, the fix commit gets an ordinary pass and a read-only one needs its own approval', () => {
    const fx = buildConvergingBranchWithReadOnlyCritical('ro-critical-then-fix');
    // Advancing to H4: a read-only pass needs its own approval, an ordinary pass does not
    const h4 = fx.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 704; }\n' }, 'feat: h4');
    const h4Conv = evaluateDispatchGate(fx.repo, fx.env, { kind: 'plan', base: 'main', nextStep: 'full', readOnly: true, postReview: false })!;
    expect(h4Conv.allowed).toBe(false);
    expect(h4Conv.reason).toBe('read_only_review authorization required for exact HEAD');
    const h4Ordinary = evaluateDispatchGate(fx.repo, fx.env, { kind: 'plan', base: 'main', nextStep: 'full', postReview: false })!;
    expect(h4Ordinary.allowed, h4Ordinary.reason).toBe(true);
    expect(h4Ordinary.mode).toBe('convergence-continue');

    // Explicit Captain read_only_review <H4> approval STILL unlocks non-mutating read-only-verify ONLY
    approveReadOnly(fx.repo, fx.env, h4.head);
    const h4ApprovedRo = evaluateDispatchGate(fx.repo, fx.env, { kind: 'plan', base: 'main', nextStep: 'full', readOnly: true, postReview: false })!;
    expect(h4ApprovedRo.allowed, h4ApprovedRo.reason).toBe(true);
    expect(h4ApprovedRo.mode).toBe('read-only-verify');
  }, 60_000);

  test('after an approved read-only pass finds a critical, another full pass on the same unfixed head is refused', () => {
    const fx = buildConvergingBranchWithReadOnlyCritical('ro-critical-same-head');
    for (const readOnly of [true, undefined]) {
      const repeat = evaluateDispatchGate(fx.repo, fx.env, { kind: 'pass', base: 'main', nextStep: 'full', readOnly, postReview: true })!;
      expect(repeat.allowed).toBe(false);
    }
  }, 60_000);

  test('a fix for a blocker an approved read-only pass found after 2 rounds gets an ordinary full pass', () => {
    const fx = buildTwoRoundBranch('ro-finding-then-fix');
    approveReadOnly(fx.repo, fx.env, fx.h3.head);
    expect(runBin('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(fx.work, 'ro-h3'), '--pass', 'p3-ro', '--', '--post-review', '--gate-tagged', '0',
    ], fx.repo, fx.env).status).toBe(0);
    logReviewRow(fx.repo, fx.env, 'review', {
      pass: 3, status: 'issues_found', issues_found: 1, blocking_count: 1,
      findings: [{
        fingerprint: 'src/app.ts:1:ro-finding', root_cause_id: 'src/app.ts:1:ro-finding', severity: 'HIGH',
        action: 'open', blocking: true, path: 'src/app.ts', line: 1, summary: 'Found during read-only verify',
      }],
    });
    const h4 = fx.commit({ 'src/app.ts': 'export function calc(x: number): number { return Number.isFinite(x) ? Math.max(0, Math.round(x + 3)) : 0; }\n' }, 'fix: read-only finding');
    const outDir = path.join(fx.work, 'h4');
    const next = runBin('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', outDir, '--pass', 'p4', '--', '--post-review', '--gate-tagged', '0',
    ], fx.repo, fx.env);
    expect(next.status, next.stderr || next.stdout).toBe(0);
    const mf = readManifest(path.join(outDir, 'pass-manifest.json'));
    expect(mf.read_only).toBeUndefined();
    expect(mf.bound_head).toBe(h4.head);
  }, 60_000);
});
