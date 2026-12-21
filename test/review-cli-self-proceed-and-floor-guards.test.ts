/**
 * Deterministic end-to-end CLI replay and fail-closed countertests for:
 *  (a) Default-ON exact-head read_only_review self-verification on --post-review
 *  (b) Live convergence continuation for verified in-scope fixes past round 2
 *  (c) Non-claim plain-docs and pure base-merge stage-resume carry
 *  (d) Scoped --minor-note recording during open /ship runs with strict floor guards
 *
 * Uses isolated temporary git repositories, bare remotes, and GSTACK_STATE_ROOT
 * directories executing the real bin/ executables end to end.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EXIT } from '../lib/headless-artifacts';
import { branchRoundsPath, readBranchRoundSummary } from '../lib/branch-review-rounds';
import { convergenceStatePath } from '../lib/review-convergence-approvals';
import { checkoutTree } from '../lib/review-brief';
import { readManifest } from '../lib/review-pass';


const REPO_ROOT = path.resolve(import.meta.dir, '..');
const BIN = (name: string) => path.join(REPO_ROOT, 'bin', name);
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-cli-self-proceed-'));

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

function makeEnv(stateDir: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GSTACK_STATE_ROOT: stateDir,
    GSTACK_HOME: stateDir,
    GSTACK_STATE_DIR: stateDir,
    GSTACK_SESSION_KIND: 'interactive',
    GSTACK_CAPY: '0',
    GSTACK_APPROVALS_MIRROR: '0',
    GIT_TERMINAL_PROMPT: '0',
    ...extra,
  };
  for (const k of [
    'GSTACK_REVIEW_CAP_MODE',
    'GSTACK_REVIEW_CONVERGENCE_ROLLBACK',
    'GSTACK_REVIEW_CONVERGENCE_PILOT',
    'GSTACK_OBJECTIVE_MAX_COST_USD',
    'GSTACK_OBJECTIVE_LIST_COST_USD',
    'GSTACK_LAB',
    'GSTACK_CAPY_DEV',
  ]) {
    if (!(k in extra)) delete env[k];
  }
  return env;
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

function makeRepo(name: string, branch = 'feat/self-proceed') {
  const root = path.join(TMP_ROOT, name);
  const remote = path.join(root, 'origin.git');
  const repo = path.join(root, 'repo');
  const state = path.join(root, 'state');
  const work = path.join(root, 'work');
  for (const d of [remote, repo, state, work]) fs.mkdirSync(d, { recursive: true });
  const env = makeEnv(state);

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

describe.skipIf(process.platform === 'win32')('CLI self-proceed for mechanical stops with strict fail-closed floor guards', () => {
  test('(a) positive + countertests: exact-head --post-review read_only_review self-verifies once and stays fail-closed on opt-out, rejection, dirty tree, ceiling, or duplicate', () => {
    const fx = buildTwoRoundBranch('ro-self-verify');

    // 1. Default convergence mode self-verifies --post-review without Captain approval
    const plan = runBin('gstack-review-plan', ['--base', 'main', '--post-review', '--adversarial-ran'], fx.repo, fx.env);
    expect(plan.status, plan.stderr).toBe(0);
    expect(plan.stdout).toContain('NEXT: full (read-only final review (R51):');
    expect(plan.stdout).toContain(`READ_ONLY_VERIFICATION: self-verified head=${fx.h3.head.slice(0, 12)}`);
    expect(plan.stdout).toContain('mode=convergence');

    // 2. Negative control: explicit fixed2 opt-out refuses and prompts read_only_review
    const fixedPlan = runBin(
      'gstack-review-plan',
      ['--base', 'main', '--post-review', '--adversarial-ran'],
      fx.repo,
      { ...fx.env, GSTACK_REVIEW_CAP_MODE: 'fixed2' },
    );
    expect(fixedPlan.status).toBe(0);
    expect(fixedPlan.stdout).toContain('NEXT: stop (PR_ROUND_CAP:');
    expect(fixedPlan.stdout).not.toContain('READ_ONLY_VERIFICATION:');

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

    // 4. Dispatch the single self-verified read-only pass on H3 cleanly end-to-end
    const roOut = path.join(fx.work, 'ro-h3');
    const disp = runBin('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', roOut, '--pass', 'p3-ro',
      '--', '--post-review', '--adversarial-ran', '--gate-tagged', '0',
    ], fx.repo, fx.env);
    expect(disp.status, disp.stderr || disp.stdout).toBe(0);
    expect(disp.stdout).toContain(`READ_ONLY_VERIFICATION: self-verified head=${fx.h3.head.slice(0, 12)}`);
    expect(disp.stdout).toContain('READ_ONLY:');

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
    const specRo = mf.readers.find(r => r.stage === 'specialists')!;
    const sentRo = runBin('gstack-review-dispatch', [
      'sent', '--ledger', mf.ledger, '--role', specRo.role!, ...(specRo.name ? ['--name', specRo.name] : []), '--sent', specRo.file!,
    ], fx.repo, fx.env);
    expect(sentRo.status, sentRo.stderr || sentRo.stdout).toBe(0);
    const cancelRo = runBin('gstack-review-dispatch', [
      'cancel', '--ledger', mf.ledger, '--role', specRo.role!, ...(specRo.name ? ['--name', specRo.name] : []), '--reason', 'transient timeout',
    ], fx.repo, fx.env);
    expect(cancelRo.status, cancelRo.stderr || cancelRo.stdout).toBe(0);
    const resumeRo = runBin('gstack-review-dispatch', ['resume', '--manifest', mfPathRo, '--reader', specRo.reader], fx.repo, fx.env);
    expect(resumeRo.status, resumeRo.stderr || resumeRo.stdout).toBe(0);
    expect(resumeRo.stdout).toContain('STAGE_RESUME:');

    // 6. Negative control: completing the read-only pass (even issues_found) and committing H4 MUST NOT chain another self-verified --post-review pass
    logReview(fx.repo, fx.env, 'review', {
      pass: 3,
      status: 'issues_found',
      findings: [{ fingerprint: 'src/app.ts:1:ro-finding', severity: 'HIGH', action: 'open', blocking: true, summary: 'Found during read-only verify' }],
    });
    const h4 = fx.commit({ 'src/app.ts': 'export function calc(x: number): number { return Number.isFinite(x) ? Math.max(0, Math.round(x + 3)) : 0; }\n' }, 'fix: follow up after read-only');
    const chain = runBin('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(fx.work, 'ro-h4-chain'), '--pass', 'p4-chain',
      '--', '--post-review', '--adversarial-ran', '--gate-tagged', '0',
    ], fx.repo, fx.env);
    expect(chain.status).toBe(EXIT.refused);
    expect(chain.stdout).not.toContain('READ_ONLY_VERIFICATION:');
    expect(h4.head).toHaveLength(40);

    // 7. Negative control on a fresh branch: explicit Captain rejection of read_only_review <H3> blocks H3 (suppressing hint) AND cannot be bypassed by committing H4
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
    expect(rejPlan.stdout).toContain('NEXT: stop (PR_ROUND_CAP:');
    expect(rejPlan.stdout).not.toContain('READ_ONLY_VERIFICATION:');
    const rejHdr = rejPlan.stdout.split('\n').find(l => l.startsWith('HUMAN_DISPOSITION_REQUIRED: ')) ?? '';
    expect(rejHdr).not.toContain('read_only_review');

    // Amending H3 (zero code changes, sibling commit) MUST NOT bypass Captain rejection
    fxRej.git(['commit', '--amend', '--no-edit', '--date', '2026-12-21T03:00:00Z']);
    const amendBypass = runBin('gstack-review-plan', ['--base', 'main', '--post-review', '--adversarial-ran'], fxRej.repo, fxRej.env);
    expect(amendBypass.status).toBe(0);
    expect(amendBypass.stdout).toContain('NEXT: stop (PR_ROUND_CAP:');
    expect(amendBypass.stdout).not.toContain('READ_ONLY_VERIFICATION:');

    const h4Rej = fxRej.commit({ 'src/app.ts': 'export function calc(x: number): number { return Number.isFinite(x) ? Math.max(0, Math.round(x + 4)) : 0; }\n' }, 'fix: try bypassing rejection');
    const rejBypass = runBin('gstack-review-plan', ['--base', 'main', '--post-review', '--adversarial-ran'], fxRej.repo, fxRej.env);
    expect(rejBypass.status).toBe(0);
    expect(rejBypass.stdout).toContain('NEXT: stop (PR_ROUND_CAP:');
    expect(rejBypass.stdout).not.toContain('READ_ONLY_VERIFICATION:');

    // Floor-commit rejection (rejecting read_only_review <h2.head>) also blocks descendant h3 self-verification
    const fxFloorRej = buildTwoRoundBranch('ro-floor-reject');
    expect(runBin('gstack-approvals', [
      'add', '--ask', `Reject RO at floor ${fxFloorRej.h2.head}`,
      '--scope', `read_only_review ${fxFloorRej.h2.head}`,
      '--words', 'Hold read-only verification at floor commit',
      '--by', 'Captain', '--outcome', 'rejected',
    ], fxFloorRej.repo, fxFloorRej.env).status).toBe(0);
    const floorRejPlan = runBin('gstack-review-plan', ['--base', 'main', '--post-review', '--adversarial-ran'], fxFloorRej.repo, fxFloorRej.env);
    expect(floorRejPlan.status).toBe(0);
    expect(floorRejPlan.stdout).toContain('NEXT: stop (PR_ROUND_CAP:');
    expect(floorRejPlan.stdout).not.toContain('READ_ONLY_VERIFICATION:');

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

  test('(a/b) fail-closed countertest: active same-head cap-refusal stop cannot be bypassed with --post-review, and persisted rollback stays blocked', () => {
    const fx = makeRepo('ro-same-head-refusal');
    const h1 = fx.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 2; }\n' }, 'feat: v1');
    logReview(fx.repo, fx.env, 'review', {
      pass: 1,
      status: 'issues_found',
      findings: [{ root_cause_id: 'src/app.ts:1:nan', severity: 'HIGH', action: 'open', blocking: true, path: 'src/app.ts', line: 1, summary: 'NaN', evidence: { reproducer_type: 'test_case', reference: 'test/app.test.ts', revision_sha: h1.head } }],
    });
    const h2 = fx.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 3; }\n' }, 'fix: still broken');
    // Same blocker reopened/unclosed at R2 -> convergence must stop at 2 rounds
    logReview(fx.repo, fx.env, 'review', {
      pass: 2,
      status: 'issues_found',
      findings: [{ root_cause_id: 'src/app.ts:1:nan', severity: 'HIGH', action: 'open', blocking: true, reopened: true, path: 'src/app.ts', line: 1, summary: 'NaN still present', evidence: { reproducer_type: 'test_case', reference: 'test/app.test.ts', revision_sha: h2.head } }],
    });
    const h3 = fx.commit({ 'src/app.ts': 'export function calc(x: number): number { return x + 4; }\n' }, 'fix: third try');

    // Non-converging pass 3 refuses with PR_ROUND_CAP and records cap-refusal stop at H3
    const p3 = runBin('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(fx.work, 'p3-fail'), '--pass', 'p3',
      '--', '--pass', '2', '--last', 'full', '--fixed-blocking', '--gate-tagged', '0',
    ], fx.repo, fx.env);
    expect(p3.status).toBe(EXIT.refused);
    expect(p3.stdout + p3.stderr).toContain('PR_ROUND_CAP');

    // Slapping --post-review on the exact same refused HEAD H3 MUST NOT bypass the same-head cap-refusal stop
    const bypass = runBin('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(fx.work, 'p3-bypass'), '--pass', 'p3-ro',
      '--', '--pass', '2', '--last', 'full', '--fixed-blocking', '--post-review', '--gate-tagged', '0',
    ], fx.repo, fx.env);
    expect(bypass.status).toBe(EXIT.refused);
    expect(bypass.stdout + bypass.stderr).toContain('PR_ROUND_CAP');

    // Committing a new descendant H4 after convergence stopped at H3 MUST NOT bypass the convergence stop via --post-review!
    const h4 = fx.commit({ 'src/app.ts': 'export function calc(x: number): number { return Number.isFinite(x) ? x + 4 : 0; }\n' }, 'fix: handle NaN');
    const convBypassH4 = runBin('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(fx.work, 'p4-conv-bypass'), '--pass', 'p4-ro',
      '--', '--post-review', '--adversarial-ran', '--gate-tagged', '0',
    ], fx.repo, fx.env);
    expect(convBypassH4.status).toBe(EXIT.refused);
    expect(convBypassH4.stdout).not.toContain('READ_ONLY_VERIFICATION:');

    // Persisted convergence rollback also blocks clean descendant H4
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
    expect(rbPlan.stdout).not.toContain('READ_ONLY_VERIFICATION:');
    expect(h4.head).toHaveLength(40);

    // Unlocated/corrupt blocking findings at R2 MUST NOT be self-cleared via --post-review on descendant H3
    const fxUnloc = buildTwoRoundBranch('ro-unlocated-blocker');
    const unlocLog = branchRoundsPath(fxUnloc.repo, fxUnloc.env).reviewLog;
    fs.appendFileSync(unlocLog, JSON.stringify({
      skill: 'review', via: 'ship', pass: 2, commit: fxUnloc.h2.head.slice(0, 8), commit_full: fxUnloc.h2.head,
      completed: true, converged: false, status: 'issues_found', status_source: 'derived',
      findings_file: path.join(fxUnloc.work, 'missing-derived.jsonl'),
    }) + '\n');
    const unlocPlan = runBin('gstack-review-plan', ['--base', 'main', '--post-review', '--adversarial-ran'], fxUnloc.repo, fxUnloc.env);
    expect(unlocPlan.status).toBe(0);
    expect(unlocPlan.stdout).toContain('NEXT: stop (PR_ROUND_CAP:');
    expect(unlocPlan.stdout).not.toContain('READ_ONLY_VERIFICATION:');
  }, 90_000);

  test('(c) positive + countertests: non-claim plain-docs carry passes stage-status, resume, and verify; claimed docs, runtime code, agent Markdown, and dirty tree fail closed', () => {
    const fx = makeRepo('doc-carry-resume');
    fx.commit({ 'src/app.ts': 'export function calc(x: number): number { return x * 2; }\n' }, 'feat: double');

    const outDir = path.join(fx.work, 'p1');
    const passRes = runBin('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', outDir, '--pass', 'p1',
      '--', '--gate-tagged', '0', '--depth-floor', 'full',
    ], fx.repo, fx.env);
    expect(passRes.status, passRes.stderr || passRes.stdout).toBe(0);
    const mfPath = path.join(outDir, 'pass-manifest.json');
    const mf = readManifest(mfPath);
    const tree1 = checkoutTree(fx.repo);
    const firstReader = mf.readers.find(r => r.stage === 'specialists')!;
    const secondReader = mf.readers.find(r => r.stage === 'red-team') ?? mf.readers.find(r => r.reader !== firstReader.reader)!;
    // Complete firstReader cleanly at T1 via real CLI sent + collect + mark, leaving secondReader pending
    const sentArgs = ['sent', '--ledger', mf.ledger, '--role', firstReader.role!, ...(firstReader.name ? ['--name', firstReader.name] : []), '--sent', firstReader.file!];
    expect(runBin('gstack-review-dispatch', sentArgs, fx.repo, fx.env).status).toBe(0);
    const outFile = path.join(outDir, 'out', `${firstReader.reader}.txt`);
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, `REVIEWED_TREE: ${tree1}\nNO FINDINGS\n`);
    const collectArgs = ['collect', '--ledger', mf.ledger, '--role', firstReader.role!, ...(firstReader.name ? ['--name', firstReader.name] : []), '--output', outFile, '--merged', mf.merged];
    expect(runBin('gstack-review-dispatch', collectArgs, fx.repo, fx.env).status).toBe(0);
    expect(runBin('gstack-review-dispatch', ['mark', '--manifest', mfPath, '--reader', firstReader.reader, '--state', 'intent'], fx.repo, fx.env).status).toBe(0);
    expect(runBin('gstack-review-dispatch', ['mark', '--manifest', mfPath, '--reader', firstReader.reader, '--state', 'created', '--path', '2'], fx.repo, fx.env).status).toBe(0);
    expect(runBin('gstack-review-dispatch', ['mark', '--manifest', mfPath, '--reader', firstReader.reader, '--state', 'collected'], fx.repo, fx.env).status).toBe(0);

    // 1. Positive: 2-line plain-docs edit committed cleanly -> stage-status sees bound=1 stale=0 and resume carries without STAGE_RESUME_STALE_TREE
    fs.appendFileSync(path.join(fx.repo, 'docs/guide.md'), 'Two lines of plain documentation.\nNo numeric claims here.\n');
    fx.git(['add', 'docs/guide.md']);
    fx.git(['commit', '-m', 'docs: add two plain prose lines']);
    const tree2 = checkoutTree(fx.repo);
    expect(tree2).not.toBe(tree1);

    const statusDoc = runBin('gstack-review-dispatch', ['stage-status', '--manifest', mfPath], fx.repo, fx.env);
    expect(statusDoc.stdout).toContain('bound=1');
    expect(statusDoc.stdout).toContain('stale=0');
    expect(statusDoc.stdout).not.toContain('STAGE_RESUME_STALE_TREE');

    const resumeDoc = runBin('gstack-review-dispatch', ['resume', '--manifest', mfPath, '--reader', secondReader.reader], fx.repo, fx.env);
    expect(resumeDoc.status, resumeDoc.stderr || resumeDoc.stdout).toBe(0);
    expect(resumeDoc.stderr).not.toContain('STAGE_RESUME_STALE_TREE');

    // 2. Negative control: dirty working tree refuses STAGE_RESUME_STALE_TREE
    fs.appendFileSync(path.join(fx.repo, 'docs/guide.md'), 'uncommitted edit\n');
    const dirtyRes = runBin('gstack-review-dispatch', ['resume', '--manifest', mfPath, '--reader', secondReader.reader], fx.repo, fx.env);
    expect(dirtyRes.status).toBe(EXIT.refused);
    expect(dirtyRes.stderr).toContain('STAGE_RESUME_STALE_TREE');
    fx.git(['checkout', '--', 'docs/guide.md']);

    // 3. Negative control: docs edit with factual numeric claim refuses STAGE_RESUME_STALE_TREE (docs_claim_changed)
    fs.appendFileSync(path.join(fx.repo, 'docs/guide.md'), 'Benchmark throughput improved by 42.5% with p99 latency under 12ms.\n');
    fx.git(['add', 'docs/guide.md']);
    fx.git(['commit', '-m', 'docs: add numeric benchmark claim']);
    const claimRes = runBin('gstack-review-dispatch', ['resume', '--manifest', mfPath, '--reader', secondReader.reader], fx.repo, fx.env);
    expect(claimRes.status).toBe(EXIT.refused);
    expect(claimRes.stderr).toContain('STAGE_RESUME_STALE_TREE');

    // Revert numeric claim and verify agent Markdown (SKILL.md) and runtime code edits also refuse
    fx.git(['reset', '--hard', 'HEAD~1']);
    fx.commit({ 'ship/SKILL.md': '# Agent instructions\n' }, 'docs: touch agent markdown');
    const agentMdRes = runBin('gstack-review-dispatch', ['resume', '--manifest', mfPath, '--reader', secondReader.reader], fx.repo, fx.env);
    expect(agentMdRes.status).toBe(EXIT.refused);
    expect(agentMdRes.stderr).toContain('STAGE_RESUME_STALE_TREE');

    fx.git(['reset', '--hard', 'HEAD~1']);
    fx.commit({ 'src/app.ts': 'export function calc(x: number): number { return x * 3; }\n' }, 'feat: change runtime code');
    const codeRes = runBin('gstack-review-dispatch', ['resume', '--manifest', mfPath, '--reader', secondReader.reader], fx.repo, fx.env);
    expect(codeRes.status).toBe(EXIT.refused);
    expect(codeRes.stderr).toContain('STAGE_RESUME_STALE_TREE');

    // 4. Negative control: mid-pass base merge moves merge-base (stale diff_base) and MUST refuse STAGE_RESUME_STALE_TREE
    fx.git(['reset', '--hard', 'HEAD~1']);
    const curBranch = fx.branch;
    fx.git(['checkout', 'main']);
    fs.writeFileSync(path.join(fx.repo, 'docs/upstream.md'), '# Upstream change on main\n');
    fx.git(['add', 'docs/upstream.md']);
    fx.git(['commit', '-m', 'docs: upstream main advance']);
    fx.git(['push', 'origin', 'main']);
    fx.git(['checkout', curBranch]);
    fx.git(['merge', '--no-edit', 'origin/main']);
    const baseMergeStatus = runBin('gstack-review-dispatch', ['stage-status', '--manifest', mfPath], fx.repo, fx.env);
    expect(baseMergeStatus.stdout).toMatch(/stale=[1-9]/);
    const unblockLine = baseMergeStatus.stdout.split('\n').find(l => l.startsWith('REVIEW_UNBLOCK:')) ?? '';
    expect(unblockLine).toContain('start a fresh review pass');
    expect(unblockLine).not.toContain('gstack-review-dispatch resume');
    const baseMergeRes = runBin('gstack-review-dispatch', ['resume', '--manifest', mfPath, '--reader', secondReader.reader], fx.repo, fx.env);
    expect(baseMergeRes.status).toBe(EXIT.refused);
    expect(baseMergeRes.stderr).toContain('STAGE_RESUME_STALE_TREE');
  }, 90_000);

  test('(d) positive + countertests: gstack-approvals rule --minor-note records verified non-blocking minor notes during open /ship runs while refusing security, gate, catastrophic, reopened, blocking, unlogged, edit:<path>, and bare reasons', () => {
    const fx = makeRepo('minor-note-floor');
    const h1 = fx.commit({
      'src/app.ts': 'export function calc(x: number): number { return Number.isFinite(x) ? x + 1 : 0; }\n',
    }, 'feat: safe calc');

    // Open an active /ship run marker so non-minor-note rulings without --owner-ref hit APPROVAL_RULING_RUN_OPEN
    const runFile = path.resolve(fx.repo, fx.git(['rev-parse', '--git-path', 'gstack-ship-run']));
    const nowIso = new Date().toISOString();
    fs.writeFileSync(runFile, JSON.stringify({
      v: 1, run: 'ship-minor-note-1', state: 'open', head: h1.head, started_at: nowIso, beat_at: nowIso,
    }) + '\n');

    // Log verified review findings covering every positive and negative class
    logReview(fx.repo, fx.env, 'review', {
      pass: 1,
      status: 'issues_found',
      findings: [
        { fingerprint: 'src/app.ts:1:style-naming', severity: 'LOW', action: 'noted', blocking: false, summary: 'Variable naming polish' },
        { fingerprint: 'src/app.ts:1:minor-doc', severity: 'MEDIUM', action: 'noted', blocking: false, summary: 'Could clarify JSDoc comment' },
        { fingerprint: 'src/app.ts:1:security', severity: 'LOW', action: 'noted', blocking: false, summary: 'Potential auth token check bypass' },
        { fingerprint: 'src/app.ts:1:gate', severity: 'LOW', action: 'noted', blocking: false, summary: 'Gate policy tag mismatch' },
        { fingerprint: 'src/app.ts:1:data-loss', severity: 'MEDIUM', action: 'noted', blocking: false, summary: 'Irreversible data loss on drop table' },
        { fingerprint: 'src/app.ts:1:reopened-bug', severity: 'LOW', action: 'noted', blocking: false, reopened: true, summary: 'Previously closed edge case recurred' },
        { fingerprint: 'src/app.ts:1:real-blocker', severity: 'HIGH', action: 'open', blocking: true, summary: 'Real blocking correctness defect' },
        { fingerprint: 'src/app.ts:1:crit-bug', severity: 'CRITICAL', action: 'noted', blocking: false, summary: 'Critical defect' },
        { fingerprint: 'src/app.ts:1:unknown-sev', severity: 'UNKNOWN', action: 'noted', blocking: false, summary: 'Unclassified severity finding' },
        { fingerprint: 'src/app.ts:1:status-open', severity: 'MEDIUM', status: 'open', blocking: false, summary: 'Open status without action field' },
        { fingerprint: 'src/app.ts:1:disp-open', severity: 'MEDIUM', disposition: 'open', blocking: false, summary: 'Open disposition without action field' },
        { fingerprint: 'src/app.ts:1:tier-high', severity: 'LOW', severity_tier: 'high', action: 'deferred', summary: 'Elevated via severity_tier high' },
        { fingerprint: 'src/app.ts:1:masked-crit', severity: 'CRITICAL', action: 'open', blocking: true, summary: 'Earlier critical finding on same commit' },
        { fingerprint: 'src/app.ts:1:masked-crit', severity: 'LOW', action: 'noted', blocking: false, summary: 'Later low entry on same commit must not mask critical' },
        { fingerprint: 'src/app.ts:1:misc-prod', severity: 'LOW', action: 'noted', blocking: false, summary: 'Could trigger broken prod outage under load' },
        { fingerprint: 'src/app.ts:1:misc-sec', severity: 'LOW', category: 'security', action: 'noted', blocking: false, summary: 'Benign fp with security category' },
        { fingerprint: 'src/app.ts:1:voice-hidden', severity: 'LOW', action: 'noted', blocking: false, summary: 'Review row says low' },
      ],
    });
    // Covered voice row on same commit H1 flags voice-hidden as blocking CRITICAL (must NOT be hidden by review row!)
    logReview(fx.repo, fx.env, 'codex-review', {
      pass: 1,
      status: 'issues_found',
      findings: [
        { fingerprint: 'src/app.ts:1:voice-hidden', severity: 'CRITICAL', action: 'open', blocking: true, summary: 'Voice row flags critical bug' },
      ],
    });

    // 1. Positive: without --minor-note, open /ship run without --owner-ref still refuses APPROVAL_RULING_RUN_OPEN
    const withoutFlag = runBin('gstack-approvals', [
      'rule', '--finding', 'src/app.ts:1:style-naming', '--head', h1.head,
      '--reason', 'Reversible style note tracked for follow-up', '--words', 'Keep naming note visible', '--by', 'lane',
    ], fx.repo, fx.env);
    expect(withoutFlag.status).toBe(EXIT.usage);
    expect(withoutFlag.stderr).toContain('APPROVAL_RULING_RUN_OPEN');

    // Seed payload-less skipped and aborted (completed: false) audit rows at H1 — they MUST NOT break valid --minor-note lookups
    const logFileInit = branchRoundsPath(fx.repo, fx.env).reviewLog;
    fs.appendFileSync(logFileInit, JSON.stringify({ skill: 'review', via: 'ship', commit: h1.head.slice(0, 8), commit_full: h1.head, completed: false, status: 'skipped' }) + '\n');
    fs.appendFileSync(logFileInit, JSON.stringify({ skill: 'review', via: 'ship', commit: h1.head.slice(0, 8), commit_full: h1.head, completed: false, status: 'aborted' }) + '\n');
    fs.appendFileSync(logFileInit, JSON.stringify({ skill: 'ship', commit: h1.head.slice(0, 8), commit_full: h1.head, status: 'complete' }) + '\n');

    // 2. Positive: --minor-note records verified LOW and MEDIUM non-blocking notes without --owner-ref
    const okLow = runBin('gstack-approvals', [
      'rule', '--minor-note', '--finding', 'src/app.ts:1:style-naming', '--head', h1.head,
      '--reason', 'Reversible naming polish deferred to cleanup follow-up',
      '--words', 'Tracked non-blocking naming note at verified head', '--by', 'lane',
    ], fx.repo, fx.env);
    expect(okLow.status, okLow.stderr || okLow.stdout).toBe(0);
    expect(okLow.stdout).toContain('APPROVAL_RECORDED:');
    const rowsAfterLow = JSON.parse(runBin('gstack-approvals', ['list', '--json'], fx.repo, fx.env).stdout).rows as Array<{ source?: string }>;
    expect(rowsAfterLow.some(r => String(r.source ?? '').includes('minor-note'))).toBe(true);

    const okMed = runBin('gstack-approvals', [
      'rule', '--minor-note', '--finding', 'src/app.ts:1:minor-doc', '--head', h1.head,
      '--reason', 'Optional JSDoc clarification deferred without runtime impact',
      '--words', 'Tracked non-blocking doc comment note', '--by', 'lane',
    ], fx.repo, fx.env);
    expect(okMed.status, okMed.stderr || okMed.stdout).toBe(0);

    // 3. Negative countertests: EVERY protected/floor/invalid class MUST refuse (exit 2) and write 0 rows
    const listBefore = JSON.parse(runBin('gstack-approvals', ['list', '--json'], fx.repo, fx.env).stdout).rows.length;
    expect(listBefore).toBe(2);

    const mustRefuse: Array<{ label: string; args: string[]; expectErr: RegExp }> = [
      {
        label: 'security finding',
        args: ['rule', '--minor-note', '--finding', 'src/app.ts:1:security', '--head', h1.head, '--reason', 'Attempting minor note on security finding', '--words', 'skip security', '--by', 'lane'],
        expectErr: /security/i,
      },
      {
        label: '--not-security override with --minor-note',
        args: ['rule', '--minor-note', '--not-security', '--finding', 'src/app.ts:1:security', '--head', h1.head, '--reason', 'Attempting --not-security bypass', '--words', 'override', '--by', 'lane'],
        expectErr: /--not-security/i,
      },
      {
        label: 'gate finding',
        args: ['rule', '--minor-note', '--finding', 'src/app.ts:1:gate', '--head', h1.head, '--reason', 'Attempting minor note on gate finding', '--words', 'skip gate', '--by', 'lane'],
        expectErr: /gate/i,
      },
      {
        label: 'catastrophic / data-loss finding',
        args: ['rule', '--minor-note', '--finding', 'src/app.ts:1:data-loss', '--head', h1.head, '--reason', 'Attempting minor note on data loss', '--words', 'skip loss', '--by', 'lane'],
        expectErr: /catastrophic|one-way/i,
      },
      {
        label: 'reopened finding',
        args: ['rule', '--minor-note', '--finding', 'src/app.ts:1:reopened-bug', '--head', h1.head, '--reason', 'Attempting minor note on reopened finding', '--words', 'skip reopened', '--by', 'lane'],
        expectErr: /reopened/i,
      },
      {
        label: 'blocking HIGH finding',
        args: ['rule', '--minor-note', '--finding', 'src/app.ts:1:real-blocker', '--head', h1.head, '--reason', 'Attempting minor note on blocking high finding', '--words', 'skip blocker', '--by', 'lane'],
        expectErr: /blocking/i,
      },
      {
        label: 'CRITICAL finding',
        args: ['rule', '--minor-note', '--finding', 'src/app.ts:1:crit-bug', '--head', h1.head, '--reason', 'Attempting minor note on critical finding', '--words', 'skip critical', '--by', 'lane'],
        expectErr: /CRITICAL|rank-4|severity/i,
      },
      {
        label: 'unknown severity finding',
        args: ['rule', '--minor-note', '--finding', 'src/app.ts:1:unknown-sev', '--head', h1.head, '--reason', 'Attempting minor note on unknown severity', '--words', 'skip unknown', '--by', 'lane'],
        expectErr: /unknown|severity/i,
      },
      {
        label: 'unlogged finding not in review log',
        args: ['rule', '--minor-note', '--finding', 'src/app.ts:99:invented', '--head', h1.head, '--reason', 'Attempting minor note on invented finding', '--words', 'not logged', '--by', 'lane'],
        expectErr: /found no completed branch review-log entry/i,
      },
      {
        label: 'edit:<path> ruling',
        args: ['rule', '--minor-note', '--finding', 'edit:src/app.ts', '--head', h1.head, '--reason', 'Attempting minor note on post-review code edit', '--words', 'edit bypass', '--by', 'lane'],
        expectErr: /edit:<path>/i,
      },
      {
        label: 'bare kept reason',
        args: ['rule', '--minor-note', '--finding', 'src/app.ts:1:style-naming', '--head', h1.head, '--reason', 'kept', '--words', 'kept', '--by', 'lane'],
        expectErr: /bare kept\/skip\/ok/i,
      },
      {
        label: 'hard-block floor text (test fail)',
        args: ['rule', '--minor-note', '--finding', 'src/app.ts:1:style-naming', '--head', h1.head, '--reason', 'Accepting known test fail to ship faster', '--words', 'ship despite test fail', '--by', 'lane'],
        expectErr: /hard-block harm/i,
      },
      {
        label: 'hard-block floor text (wrong published numbers)',
        args: ['rule', '--minor-note', '--finding', 'src/app.ts:1:style-naming', '--head', h1.head, '--reason', 'Minor note on wrong published numbers in table', '--words', 'ship wrong numbers', '--by', 'lane'],
        expectErr: /hard-block harm/i,
      },
      {
        label: 'status=open finding without action field',
        args: ['rule', '--minor-note', '--finding', 'src/app.ts:1:status-open', '--head', h1.head, '--reason', 'Attempting minor note on status open finding', '--words', 'skip open status', '--by', 'lane'],
        expectErr: /blocking or open/i,
      },
      {
        label: 'disposition=open finding without action field',
        args: ['rule', '--minor-note', '--finding', 'src/app.ts:1:disp-open', '--head', h1.head, '--reason', 'Attempting minor note on disposition open finding', '--words', 'skip open disposition', '--by', 'lane'],
        expectErr: /blocking or open/i,
      },
      {
        label: 'LOW finding elevated via severity_tier=high without authorized nonblocking note',
        args: ['rule', '--minor-note', '--finding', 'src/app.ts:1:tier-high', '--head', h1.head, '--reason', 'Attempting minor note on severity_tier high finding', '--words', 'skip high tier', '--by', 'lane'],
        expectErr: /blocking HIGH\/P1/i,
      },
      {
        label: 'same-commit CRITICAL finding masked by a later LOW entry',
        args: ['rule', '--minor-note', '--finding', 'src/app.ts:1:masked-crit', '--head', h1.head, '--reason', 'Attempting minor note on masked critical finding', '--words', 'skip masked critical', '--by', 'lane'],
        expectErr: /CRITICAL|blocking/i,
      },
      {
        label: 'benign fingerprint with hard-block harm phrase in review-log summary',
        args: ['rule', '--minor-note', '--finding', 'src/app.ts:1:misc-prod', '--head', h1.head, '--reason', 'Reversible logging adjustment deferred', '--words', 'defer minor item', '--by', 'lane'],
        expectErr: /hard-block harm/i,
      },
      {
        label: 'benign fingerprint with security category in review-log entry',
        args: ['rule', '--minor-note', '--finding', 'src/app.ts:1:misc-sec', '--head', h1.head, '--reason', 'Reversible logging adjustment deferred', '--words', 'defer minor item', '--by', 'lane'],
        expectErr: /security/i,
      },
      {
        label: 'covered Step 11 voice row CRITICAL finding masked by LOW review row',
        args: ['rule', '--minor-note', '--finding', 'src/app.ts:1:voice-hidden', '--head', h1.head, '--reason', 'Reversible logging adjustment deferred', '--words', 'defer minor item', '--by', 'lane'],
        expectErr: /CRITICAL|blocking/i,
      },
    ];

    for (const c of mustRefuse) {
      const r = runBin('gstack-approvals', c.args, fx.repo, fx.env);
      expect(r.status, `expected refusal for ${c.label}: ${r.stdout} ${r.stderr}`).toBe(EXIT.usage);
      expect(r.stderr, `unexpected stderr for ${c.label}`).toMatch(c.expectErr);
    }

    const listAfter = JSON.parse(runBin('gstack-approvals', ['list', '--json'], fx.repo, fx.env).stdout).rows.length;
    expect(listAfter).toBe(2);

    // Verify receipt write still refuses with RECEIPT_BLOCKER_OPEN while src/app.ts:1:real-blocker remains open (open > 0)
    const rulingsOut = runBin('gstack-approvals', ['rulings'], fx.repo, fx.env);
    expect(rulingsOut.status, rulingsOut.stderr).toBe(0);
    const prBody = path.join(fx.work, 'pr-body.md');
    fs.writeFileSync(prBody, `## Pre-Landing Review\n\n${rulingsOut.stdout}\n`);
    const receiptBlocked = runBin('gstack-ship-receipt', [
      'write', '--pr', '991', '--base', 'main', '--version', '1.0.0',
      '--session-kind', 'unattended', '--body', prBody,
    ], fx.repo, fx.env);
    expect(receiptBlocked.status).toBe(EXIT.refused);
    expect(receiptBlocked.stderr).toContain('RECEIPT_BLOCKER_OPEN');
    expect(branchRoundsPath(fx.repo, fx.env)).toBeTruthy();

    // Positive: once the sole blocking defect is fixed on H2 and only a non-blocking minor note remains,
    // gstack-ship-receipt write succeeds and emits NONBLOCKING_NOTE: on stderr without vetoing release.
    const h2 = fx.commit({
      'src/app.ts': 'export function calc(x: number): number { return Number.isFinite(x) ? Math.max(0, x + 1) : 0; }\n',
    }, 'fix: resolve real-blocker');
    logReview(fx.repo, fx.env, 'review', {
      pass: 2,
      status: 'clean',
      findings: [
        { fingerprint: 'src/app.ts:1:minor-comment', severity: 'LOW', action: 'noted', blocking: false, summary: 'Optional inline doc wording' },
      ],
    });
    logReview(fx.repo, fx.env, 'codex-review', { pass: 2, status: 'clean', findings: [] });
    // Also record a --minor-note directly at HEAD H2 and verify receipt write emits BOTH review-log and minor_note NONBLOCKING_NOTE lines
    const okH2Note = runBin('gstack-approvals', [
      'rule', '--minor-note', '--finding', 'src/app.ts:1:minor-comment', '--head', h2.head,
      '--reason', 'Optional inline doc wording tracked at final head',
      '--words', 'Tracked minor wording note at H2', '--by', 'lane',
    ], fx.repo, fx.env);
    expect(okH2Note.status, okH2Note.stderr || okH2Note.stdout).toBe(0);
    const receiptWithNote = runBin('gstack-ship-receipt', [
      'write', '--pr', '991', '--base', 'main', '--version', '1.0.0',
      '--session-kind', 'unattended', '--body', prBody,
    ], fx.repo, fx.env);
    expect(receiptWithNote.status, receiptWithNote.stderr || receiptWithNote.stdout).toBe(EXIT.ok);
    expect(receiptWithNote.stderr).toContain('NONBLOCKING_NOTE: src/app.ts:1:minor-comment');
    expect(receiptWithNote.stderr).toContain('NONBLOCKING_NOTE: src/app.ts:1:minor-comment (minor_note by lane:');
    expect(h2.head).toHaveLength(40);

    // Plain-docs carry to H3: receipt write at H3 MUST STILL emit H2's carried NONBLOCKING_NOTE via evidence.reviewed_head
    fs.appendFileSync(path.join(fx.repo, 'docs/guide.md'), 'Plain docs carry after clean review.\n');
    fx.git(['add', 'docs/guide.md']);
    fx.git(['commit', '-m', 'docs: plain carry after clean review']);
    const h3Head = fx.git(['rev-parse', 'HEAD']);
    const receiptCarried = runBin('gstack-ship-receipt', [
      'write', '--pr', '991', '--base', 'main', '--version', '1.0.0',
      '--session-kind', 'unattended', '--body', prBody,
    ], fx.repo, fx.env);
    expect(receiptCarried.status, receiptCarried.stderr || receiptCarried.stdout).toBe(EXIT.ok);
    expect(receiptCarried.stderr).toContain('NONBLOCKING_NOTE: src/app.ts:1:minor-comment');
    expect(receiptCarried.stderr).toContain('NONBLOCKING_NOTE: src/app.ts:1:minor-comment (minor_note by lane:');

    // Negative control: older standalone voice row (LOW) appended later in JSONL MUST NOT shadow newer commit CRITICAL review row
    const logFile = branchRoundsPath(fx.repo, fx.env).reviewLog;
    fs.appendFileSync(logFile, JSON.stringify({
      skill: 'review', via: 'ship', commit: h3Head.slice(0, 8), commit_full: h3Head, completed: true, converged: false,
      status: 'issues_found', findings: [{ fingerprint: 'src/app.ts:1:ancestry-order', severity: 'CRITICAL', action: 'open', blocking: true, summary: 'Newer commit critical' }],
    }) + '\n');
    fs.appendFileSync(logFile, JSON.stringify({
      skill: 'adversarial-review', via: 'ship', commit: h1.head.slice(0, 8), commit_full: h1.head, completed: true, converged: true,
      status: 'clean', findings: [{ fingerprint: 'src/app.ts:1:ancestry-order', severity: 'LOW', action: 'noted', blocking: false, summary: 'Older commit standalone voice low' }],
    }) + '\n');
    const ancBlocked = runBin('gstack-approvals', [
      'rule', '--minor-note', '--finding', 'src/app.ts:1:ancestry-order', '--head', h3Head,
      '--reason', 'Attempt minor note shadowed by older standalone voice row', '--words', 'shadow', '--by', 'lane',
    ], fx.repo, fx.env);
    expect(ancBlocked.status).toBe(EXIT.usage);
    expect(ancBlocked.stderr).toMatch(/CRITICAL|blocking/i);

    // Negative control: tampered/hybrid derived row (fails resolveAuthoritativeRowFindings) fails closed immediately
    fs.appendFileSync(logFile, JSON.stringify({
      skill: 'review',
      via: 'ship',
      commit: h3Head.slice(0, 8),
      commit_full: h3Head,
      completed: true,
      converged: true,
      status: 'clean',
      status_source: 'derived',
      findings_file: path.join(fx.work, 'nonexistent-findings.jsonl'),
      findings: [{ fingerprint: 'src/app.ts:1:tampered-low', severity: 'LOW', action: 'noted', blocking: false, summary: 'Injected inline row' }],
    }) + '\n');
    const tampered = runBin('gstack-approvals', [
      'rule', '--minor-note', '--finding', 'src/app.ts:1:tampered-low', '--head', h3Head,
      '--reason', 'Attempt minor note from tampered hybrid derived row', '--words', 'tampered', '--by', 'lane',
    ], fx.repo, fx.env);
    expect(tampered.status).toBe(EXIT.usage);
    expect(tampered.stderr).toMatch(/failed findings validation/i);
  }, 90_000);

  test('(d-regression) historical --minor-note cannot close newer blocking/reopened findings and cannot bind to ancestor HEAD or be forged via add', () => {
    const fx = makeRepo('minor-note-temporal-guard');
    const h1 = fx.commit({
      'src/app.ts': 'export function calc(x: number): number { return Number.isFinite(x) ? x + 1 : 0; }\n',
    }, 'feat: h1 baseline');
    const fp = 'src/app.ts:1:edge-check';
    logReview(fx.repo, fx.env, 'review', {
      pass: 1,
      status: 'clean',
      findings: [{ fingerprint: fp, severity: 'LOW', action: 'noted', blocking: false, summary: 'Minor edge case note at h1' }],
    });

    // Legitimately record --minor-note at current HEAD H1
    const recH1 = runBin('gstack-approvals', [
      'rule', '--minor-note', '--finding', fp, '--head', h1.head,
      '--reason', 'Minor non-blocking polish tracked at h1',
      '--words', 'Track minor polish note at h1', '--by', 'lane',
    ], fx.repo, fx.env);
    expect(recH1.status, recH1.stderr || recH1.stdout).toBe(0);
    const listRows = JSON.parse(runBin('gstack-approvals', ['list', '--json'], fx.repo, fx.env).stdout).rows as Array<{ scope: string; source?: string }>;
    expect(listRows.some(r => r.scope === `minor_note ${fp} ${h1.head}`)).toBe(true);
    // Must NEVER be stored under owner ruled_note scope
    expect(listRows.some(r => r.scope.startsWith('ruled_note '))).toBe(false);

    // Forging minor_note via gstack-approvals add must refuse
    const forgeAdd = runBin('gstack-approvals', [
      'add', '--ask', 'forged minor note', '--scope', `minor_note ${fp} ${h1.head}`,
      '--words', 'forged', '--by', 'lane', '--outcome', 'approved',
    ], fx.repo, fx.env);
    expect(forgeAdd.status).toBe(EXIT.usage);
    expect(forgeAdd.stderr).toContain('gstack-approvals rule --minor-note');

    // Now advance to H2 and log the SAME fingerprint as a blocking/reopened finding
    const h2 = fx.commit({
      'src/app.ts': 'export function calc(x: number): number { return x + 1; }\n',
    }, 'refactor: accidentally regress edge check');
    logReview(fx.repo, fx.env, 'review', {
      pass: 2,
      status: 'issues_found',
      issues_found: 1,
      blocking_count: 1,
      findings: [{
        fingerprint: fp,
        root_cause_id: fp,
        severity: 'HIGH',
        action: 'open',
        blocking: true,
        reopened: true,
        path: 'src/app.ts',
        line: 1,
        summary: 'Edge check regressed into blocking defect',
        evidence: { reproducer_type: 'test_case', reference: 'test/app.test.ts', revision_sha: h2.head },
      }],
    });

    // 1. Attempting rule --minor-note --head H1 while checkout is at H2 MUST refuse
    const staleHead = runBin('gstack-approvals', [
      'rule', '--minor-note', '--finding', fp, '--head', h1.head,
      '--reason', 'Attempt historical minor note on ancestor h1',
      '--words', 'approve h1', '--by', 'lane',
    ], fx.repo, fx.env);
    expect(staleHead.status).toBe(EXIT.usage);
    expect(staleHead.stderr).toContain('current checkout HEAD');

    // 2. Attempting rule --minor-note --head H2 MUST refuse (reopened/blocking)
    const curHead = runBin('gstack-approvals', [
      'rule', '--minor-note', '--finding', fp, '--head', h2.head,
      '--reason', 'Attempt minor note on reopened blocker at h2',
      '--words', 'approve h2', '--by', 'lane',
    ], fx.repo, fx.env);
    expect(curHead.status).toBe(EXIT.usage);
    expect(curHead.stderr).toMatch(/reopened|blocking/i);

    // 3. Crucially, the legitimate H1 minor_note MUST NOT close the newer H2 blocking finding
    //    in branch round summary OR gstack-ship-receipt write!
    const sum = readBranchRoundSummary(fx.repo, fx.env)!;
    expect(sum.unresolved_blockers).toContain(fp);

    const prBody = path.join(fx.work, 'pr-body-h2.md');
    fs.writeFileSync(prBody, '## Pre-Landing Review\n\nTest body.\n');
    const receiptBlocked = runBin('gstack-ship-receipt', [
      'write', '--pr', '992', '--base', 'main', '--version', '1.0.0',
      '--session-kind', 'unattended', '--body', prBody,
    ], fx.repo, fx.env);
    expect(receiptBlocked.status).toBe(EXIT.refused);
    expect(receiptBlocked.stderr).toContain('RECEIPT_BLOCKER_OPEN');
  }, 90_000);

  test('(c-regression) docs-carried stage resume at round 2/2 advances cleanly through stage --stage red-team and stage --stage voices while preserving original evidence bindings', () => {
    const fx = makeRepo('stage-carry-at-cap');
    const h1 = fx.commit({ 'src/app.ts': 'export function calc(x: number): number { return x * 2; }\n' }, 'feat: round 1');
    logReview(fx.repo, fx.env, 'review', {
      pass: 1,
      status: 'issues_found',
      issues_found: 1,
      blocking_count: 1,
      findings: [{
        fingerprint: 'src/app.ts:1:r1-bug',
        root_cause_id: 'src/app.ts:1:r1-bug',
        severity: 'HIGH',
        action: 'open',
        blocking: true,
        path: 'src/app.ts',
        line: 1,
        summary: 'Multiply bug',
        evidence: { reproducer_type: 'test_case', reference: 'test/app.test.ts', revision_sha: h1.head },
      }],
    });
    const h2 = fx.commit({ 'src/app.ts': 'export function calc(x: number): number { return Number.isFinite(x) ? x * 2 : 0; }\n' }, 'fix: round 1');

    // Start round 2 (reaches 2/2 cap) at H2 / T2
    const p2Out = path.join(fx.work, 'p2');
    const p2 = runBin('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', p2Out, '--pass', 'p2',
      '--', '--pass', '1', '--last', 'full', '--fixed-blocking', '--range-base', h1.head, '--gate-tagged', '0', '--depth-floor', 'full',
    ], fx.repo, fx.env);
    expect(p2.status, p2.stderr || p2.stdout).toBe(0);
    const mfPath = path.join(p2Out, 'pass-manifest.json');
    const mf0 = readManifest(mfPath);
    const tree2 = checkoutTree(fx.repo)!;
    expect(mf0.bound_head).toBe(h2.head);
    expect(mf0.bound_tree).toBe(h2.tree);

    // Complete specialist-batched at T2
    const spec = mf0.readers.find(r => r.stage === 'specialists')!;
    expect(runBin('gstack-review-dispatch', ['sent', '--ledger', mf0.ledger, '--role', spec.role!, ...(spec.name ? ['--name', spec.name] : []), '--sent', spec.file!], fx.repo, fx.env).status).toBe(0);
    const specOut = path.join(p2Out, 'out', `${spec.reader}.txt`);
    fs.mkdirSync(path.dirname(specOut), { recursive: true });
    fs.writeFileSync(specOut, `REVIEWED_TREE: ${tree2}\nNO FINDINGS\n`);
    expect(runBin('gstack-review-dispatch', ['collect', '--ledger', mf0.ledger, '--role', spec.role!, ...(spec.name ? ['--name', spec.name] : []), '--output', specOut, '--merged', mf0.merged], fx.repo, fx.env).status).toBe(0);
    expect(runBin('gstack-review-dispatch', ['mark', '--manifest', mfPath, '--reader', spec.reader, '--state', 'intent'], fx.repo, fx.env).status).toBe(0);
    expect(runBin('gstack-review-dispatch', ['mark', '--manifest', mfPath, '--reader', spec.reader, '--state', 'created', '--path', '2'], fx.repo, fx.env).status).toBe(0);
    expect(runBin('gstack-review-dispatch', ['mark', '--manifest', mfPath, '--reader', spec.reader, '--state', 'collected'], fx.repo, fx.env).status).toBe(0);

    // Commit a 2-line plain-docs edit -> H3 / T3
    fs.appendFileSync(path.join(fx.repo, 'docs/guide.md'), 'Plain documentation clarification at round 2.\n');
    fx.git(['add', 'docs/guide.md']);
    fx.git(['commit', '-m', 'docs: clarify guide during round 2']);
    expect(checkoutTree(fx.repo)).not.toBe(tree2);

    // Subsequent stage --stage red-team and stage --stage voices at 2/2 MUST succeed while keeping original bound_head/bound_tree
    const stRed = runBin('gstack-review-dispatch', ['stage', '--manifest', mfPath, '--stage', 'red-team'], fx.repo, fx.env);
    expect(stRed.status, stRed.stderr || stRed.stdout).toBe(0);
    expect(stRed.stdout).toContain('STAGE: red-team rendered=');

    const stVoices = runBin('gstack-review-dispatch', ['stage', '--manifest', mfPath, '--stage', 'voices'], fx.repo, fx.env);
    expect(stVoices.status, stVoices.stderr || stVoices.stdout).toBe(0);
    expect(stVoices.stdout).toContain('STAGE: voices rendered=');

    const mfAfter = readManifest(mfPath);
    expect(mfAfter.bound_head).toBe(h2.head);
    expect(mfAfter.bound_tree).toBe(h2.tree);

    // Completing the plain-docs-carried Pass 2 with a verified review-log row at H3 matches the H2 dispatch round (2 rounds total, not 3)
    logReview(fx.repo, fx.env, 'review', { pass: 2, status: 'clean', findings: [] });
    const carriedSum = readBranchRoundSummary(fx.repo, fx.env)!;
    expect(carriedSum.rounds).toBe(2);

    // Negative control: committing a runtime code edit at 2/2 causes resume AND stage to refuse fail-closed
    fx.commit({ 'src/app.ts': 'export function calc(x: number): number { return Number.isFinite(x) ? x * 3 : 0; }\n' }, 'feat: runtime mutation at cap');
    const codeResume = runBin('gstack-review-dispatch', ['resume', '--manifest', mfPath, '--reader', 'red-team'], fx.repo, fx.env);
    expect(codeResume.status).toBe(EXIT.refused);
    expect(codeResume.stderr).toContain('STAGE_RESUME_STALE_TREE');
  }, 90_000);

  test('(b) positive: verified in-scope blocker fixes past round 2 and post-convergence new-HEAD fixes self-proceed via live convergence without Captain pause', () => {
    const fx = buildTwoRoundBranch('conv-fix-past-r2');
    // H2 closed clean at round 2 -> H3 fixes a CI/review defect -> pass 3 enters live convergence (post_convergence_new_head)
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
});
