/**
 * Cross-branch review continuity — voice blocker, submodule & pristine-branch guards (Cases 10d-10g).
 * Spawns 'bin/gstack-review-dispatch', 'bin/gstack-review-plan', and 'bin/gstack-review-log'.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { branchKey } from '../lib/approval-record';
import { branchRoundsPath, readBranchRoundSummary, recordDispatchedRound, unresolvedCapStopAt } from '../lib/branch-review-rounds';
import { hasUnlocatedVoiceBlocker, rowOpenBlockers } from '../lib/branch-review-starts';
import {
  evaluateTaskContinuity,
  isCleanWorktreeForContinuity,
  recordExactHeadApproval,
  recordTaskBranchTransition,
  recordTaskSnapshot,
  recordTaskTestReceipt,
} from '../lib/review-task-continuity';
import {
  BIN,
  ROOT,
  countManifests,
  createContinuityHarness,
  seedThreeCleanRounds,
  type ContinuityFixture,
} from './helpers/cross-branch-continuity-fixture';

const { mkTmp, makeFixture, cleanup } = createContinuityHarness();
afterEach(cleanup);

describe.skipIf(process.platform === 'win32')('cross-branch review continuity — guards', () => {
  test('Case 10d: Pass-2 voice-parity, severity_tier, outsideDiff, changelog bounded-diff, and negative delta regressions', () => {
    // 11h. Pass-2 regressions: findings_file:null + scalar findings, severity_tier critical/p0, claimed outside-diff voice bypass,
    // anonymous blocker in findings_file, allowBareIssuesStatus + tampered findings_file, omitted status scalar clean, voice-blocked step9Clean
    const fxP2 = makeFixture('feat/p2-null-scalar');
    fxP2.commitFile('src/p2.ts', 'export const p2 = 1;\n', 'feat: p2');
    fxP2.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
    fxP2.logReview({ pass: 1, status: 'clean', converged: true, findings: 5, findings_file: null, outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
    const p2NullSum = readBranchRoundSummary(fxP2.dir, fxP2.env, { base: 'main' })!;
    expect(p2NullSum.evidence.valid).toBe(false);
    expect(p2NullSum.records.at(-1)?.unlocated_blocking).toBe(true);
    expect(p2NullSum.records.at(-1)?.status).toBe('issues_found');

    // Unlocated voice blocker on a clean Step 9 round flips status to issues_found and invalidates evidence at H1
    const fxVb = makeFixture('feat/p2-voice-blocked-clean');
    fxVb.commitFile('src/vb.ts', 'export const vb = 1;\n', 'feat: vb1');
    fxVb.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
    fxVb.logReview({ pass: 1, status: 'issues_found', converged: false, blocking_count: 1, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
    const vbSum1 = readBranchRoundSummary(fxVb.dir, fxVb.env, { base: 'main' })!;
    expect(vbSum1.records.at(-1)?.status).toBe('issues_found');
    expect(vbSum1.records.at(-1)?.unlocated_blocking).toBe(true);
    expect(vbSum1.evidence.valid).toBe(false);

    // Claimed Step 11 voice row with status:'issues_open' and only an outside-diff deferred CRITICAL still fails closed with outsideDiff
    expect(hasUnlocatedVoiceBlocker({
      skill: 'adversarial-review', status: 'issues_open', blocking_count: 1, critical_gaps: 1, findings_open: 1, unresolved: 1,
      findings: [{ id: 'other.ts:1:crit', path: 'other.ts', severity: 'CRITICAL', blocking: true, action: 'deferred', locus: 'outside', scope: 'defer' }],
    }, p => p === 'other.ts')).toBe(true);

    // Missing/tampered findings_file on a clean voice row or without findingsCtx fails closed
    const anonDir = mkTmp('cbc-anon-');
    expect(hasUnlocatedVoiceBlocker({
      skill: 'codex-review', status: 'clean', status_source: 'derived',
      findings_file: path.join(anonDir, 'missing.jsonl'), findings_sha256: '0'.repeat(64),
    }, undefined, { stateRoot: anonDir, cwd: anonDir })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({
      skill: 'codex-review', status: 'clean', status_source: 'derived',
      findings_file: path.join(anonDir, 'missing.jsonl'), findings_sha256: '0'.repeat(64),
    })).toBe(true);
    // action: 'auto-fixed' stays closed (origin/main CLOSED_BLOCKER_TOKENS parity)
    expect(rowOpenBlockers({
      skill: 'review', status: 'clean', findings_open: 0,
      findings: [{ id: 'src/a.ts:1:bug', severity: 'CRITICAL', blocking: true, action: 'auto-fixed' }],
    })).toEqual([]);

    // Pass-1 regressions on hasUnlocatedVoiceBlocker & findingBlocks:
    // non-clean issues_found/findings_total overflow, non-object/array findings, derived CRITICAL blocking:false, severity_tier critical, completed+gate passed
    expect(hasUnlocatedVoiceBlocker({ status: 'issues_found', issues_found: 2, findings: [{ id: 'n1', severity: 'INFORMATIONAL', blocking: false, action: 'noted' }] })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({ status: 'completed', converged: false, issues_found: 2, findings: [] })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({ status: 'issues_found', findings: ['CRITICAL'] })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({ status: 'issues_found', findings: [null] })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({ status: 'issues_open', findings_open: 1, unresolved: 1, issues_open: 1, findings: [[]] })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({
      skill: 'codex-review', status: 'issues_open', status_source: 'derived',
      critical_gaps: 1, findings_open: 1, unresolved: 1, issues_found: 1, findings_total: 1, findings_resolved: 0,
      findings: [{ id: 'crit-noted-1', severity: 'CRITICAL', action: 'noted', blocking: false }],
    })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({
      skill: 'adversarial-review', status: 'issues_found', critical: 1,
      findings: [{ id: 'adv-1', severity: 'CRITICAL', blocking: false, status: 'open' }],
    })).toBe(true);
    expect(rowOpenBlockers({
      skill: 'adversarial-review', status: 'issues_found', critical: 1,
      findings: [{ id: 'tier-crit-1', severity: 'HIGH', severity_tier: 'critical', status: 'open' }],
    })).toEqual(['tier-crit-1']);
    expect(hasUnlocatedVoiceBlocker({ skill: 'adversarial-review', via: 'ship', status: 'completed', gate: 'passed', findings: [] })).toBe(false);
    expect(hasUnlocatedVoiceBlocker({ skill: 'adversarial-review', via: 'ship', status: 'completed', converged: true })).toBe(false);

    // Standalone Step 11 voice row (no Step 9 row) with unlocated blocker fails closed
    const fxSoloV = makeFixture('feat/p2-standalone-voice-unloc');
    fxSoloV.commitFile('src/solo.ts', 'export const solo = 1;\n', 'feat: solo');
    fxSoloV.logReview({ pass: 1, status: 'issues_found', converged: false, issues_found: 2, findings: [{ id: 'n1', severity: 'INFORMATIONAL', blocking: false, action: 'noted' }], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
    const soloSum = readBranchRoundSummary(fxSoloV.dir, fxSoloV.env, { base: 'main' })!;
    expect(soloSum.records.at(-1)?.unlocated_blocking).toBe(true);
    expect(soloSum.evidence.valid).toBe(false);

    // 11i. Bounded-delta negative & changelog tests: untouched main file (src/base.ts), dirty worktree, amended non-ancestor v2, docs-only delta, changelog.d PR
    const fxMainTouch = makeFixture('feat/p2-untouched-main-v1');
    fxMainTouch.commitFile('src/existing.ts', 'export const x = 1;\n', 'feat: existing');
    fxMainTouch.seedDispatchedRound('main', 'p1');
    fxMainTouch.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
    fxMainTouch.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
    fxMainTouch.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
    expect(recordTaskSnapshot(fxMainTouch.dir, fxMainTouch.env, { taskId: 'TASK-UNTOUCHED', base: 'main' }).ok).toBe(true);
    fxMainTouch.git('checkout', '-qb', 'feat/p2-untouched-main-v2');
    expect(recordTaskBranchTransition(fxMainTouch.dir, fxMainTouch.env, { taskId: 'TASK-UNTOUCHED', fromBranch: 'feat/p2-untouched-main-v1', toBranch: 'feat/p2-untouched-main-v2', base: 'main' }).ok).toBe(true);
    fxMainTouch.commitFile('src/base.ts', 'export const base = 2;\n', 'fix: touch pre-existing main file');
    const untouchedEv = evaluateTaskContinuity(fxMainTouch.dir, fxMainTouch.env, { base: 'main' })!;
    expect(untouchedEv.decision.review_action).toBe('targeted_diff_review');
    const untouchedPlan = fxMainTouch.run('gstack-review-plan', ['--base', 'main', '--json']);
    expect(untouchedPlan.status, String(untouchedPlan.stderr)).toBe(0);
    const untouchedJson = JSON.parse(String(untouchedPlan.stdout));
    expect(untouchedJson.continuity_bounded_diff).toBe(false);
    expect(untouchedJson.task_continuity.decision.review_action).toBe('full_review_required');

    // Dirty tracked worktree and amended non-ancestor commit both fail closed to full review
    const fxDirtyAm = makeFixture('feat/p2-dirty-amend-v1');
    fxDirtyAm.commitFile('src/da.ts', 'export const da = 1;\n', 'feat: da');
    fxDirtyAm.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
    fxDirtyAm.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
    fxDirtyAm.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
    expect(recordTaskSnapshot(fxDirtyAm.dir, fxDirtyAm.env, { taskId: 'TASK-DA', base: 'main' }).ok).toBe(true);
    fxDirtyAm.git('checkout', '-qb', 'feat/p2-dirty-amend-v2');
    expect(recordTaskBranchTransition(fxDirtyAm.dir, fxDirtyAm.env, { taskId: 'TASK-DA', fromBranch: 'feat/p2-dirty-amend-v1', toBranch: 'feat/p2-dirty-amend-v2', base: 'main' }).ok).toBe(true);
    fxDirtyAm.commitFile('src/da.ts', 'export const da = 2;\n', 'fix: da2');
    fs.writeFileSync(path.join(fxDirtyAm.dir, 'src/da.ts'), 'export const da = 99;\n');
    const dirtyEv = evaluateTaskContinuity(fxDirtyAm.dir, fxDirtyAm.env, { base: 'main' })!;
    expect(dirtyEv.decision.review_action).toBe('full_review_required');
    fxDirtyAm.git('checkout', '--', 'src/da.ts');
    fxDirtyAm.git('reset', '--soft', 'HEAD~2');
    fxDirtyAm.git('commit', '-m', 'squash: non-ancestor rewrite');
    const amendEv = evaluateTaskContinuity(fxDirtyAm.dir, fxDirtyAm.env, { base: 'main' })!;
    expect(amendEv.decision.review_action).toBe('full_review_required');

    const fxDocDelta = makeFixture('feat/p2-doc-delta-v1');
    fxDocDelta.commitFile('src/code.ts', 'export const c = 1;\n', 'feat: code');
    fxDocDelta.commitFile('docs/note.md', '# Note\n', 'docs: note');
    fxDocDelta.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
    fxDocDelta.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
    fxDocDelta.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
    expect(recordTaskSnapshot(fxDocDelta.dir, fxDocDelta.env, { taskId: 'TASK-DOCDELTA', base: 'main' }).ok).toBe(true);
    fxDocDelta.git('checkout', '-qb', 'feat/p2-doc-delta-v2');
    expect(recordTaskBranchTransition(fxDocDelta.dir, fxDocDelta.env, { taskId: 'TASK-DOCDELTA', fromBranch: 'feat/p2-doc-delta-v1', toBranch: 'feat/p2-doc-delta-v2', base: 'main' }).ok).toBe(true);
    fxDocDelta.commitFile('docs/note.md', '# Note\n\nUpdated prose.\n', 'docs: update');
    const docDeltaPlan = fxDocDelta.run('gstack-review-plan', ['--base', 'main', '--json']);
    expect(docDeltaPlan.status, String(docDeltaPlan.stderr)).toBe(0);
    expect(JSON.parse(String(docDeltaPlan.stdout)).continuity_bounded_diff).toBe(false);

    const fxChg = makeFixture('feat/p2-changelog-v1');
    fxChg.commitFile('src/core.ts', 'export function core(n: number): number { return n + 1; }\n', 'feat: core');
    fxChg.commitFile('changelog.d/feat-p2-changelog.md', '- Added core helper.\n', 'docs: changelog');
    fxChg.seedDispatchedRound('main', 'p1');
    fxChg.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
    fxChg.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
    fxChg.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
    expect(recordTaskSnapshot(fxChg.dir, fxChg.env, { taskId: 'TASK-CHG', base: 'main' }).ok).toBe(true);
    fxChg.git('checkout', '-qb', 'feat/p2-changelog-v2');
    expect(recordTaskBranchTransition(fxChg.dir, fxChg.env, { taskId: 'TASK-CHG', fromBranch: 'feat/p2-changelog-v1', toBranch: 'feat/p2-changelog-v2', base: 'main' }).ok).toBe(true);
    fxChg.commitFile('src/core.ts', 'export function core(n: number): number { return n + 2; }\n', 'fix: core tweak');
    const chgPlan = fxChg.run('gstack-review-plan', ['--base', 'main', '--json']);
    expect(chgPlan.status, String(chgPlan.stderr)).toBe(0);
    const chgJson = JSON.parse(String(chgPlan.stdout));
    expect(chgJson.continuity_bounded_diff).toBe(true);
    expect(chgJson.dispatches.map((d: any) => d.role)).toEqual(['specialist', 'adversarial-native']);
    expect(chgJson.dispatches[0].exclude).toEqual([]);
  }, 180_000);

  test('Case 10e: Submodule ignore=all 160000 gitlink guard, integer voice counts, derived status mismatch, and findings_file hydration', () => {
    // 1. 160000 submodule gitlink bump with .gitmodules ignore=all (and diff.ignoreSubmodules=all) MUST fail closed to full review
    const subDir = mkTmp('cbc-submod-src-');
    const gitSub = (...args: string[]) => {
      const r = spawnSync('git', args, { cwd: subDir, encoding: 'utf8', timeout: 15_000 });
      if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
      return r.stdout.trim();
    };
    gitSub('init', '-q', '-b', 'main');
    gitSub('config', 'user.email', 'test@example.com');
    gitSub('config', 'user.name', 'Test User');
    gitSub('config', 'commit.gpgsign', 'false');
    fs.writeFileSync(path.join(subDir, 'lib.ts'), 'export const s = 1;\n');
    gitSub('add', 'lib.ts');
    gitSub('commit', '-qm', 'sub: v1');
    const subC1 = gitSub('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(subDir, 'lib.ts'), 'export const s = 2;\n');
    gitSub('add', 'lib.ts');
    gitSub('commit', '-qm', 'sub: v2');
    const subC2 = gitSub('rev-parse', 'HEAD');

    const fxSub = makeFixture('feat/submod-v1');
    fxSub.git('checkout', 'main');
    fxSub.commitFile('.gitmodules', `[submodule "vendor/sub"]\n\tpath = vendor/sub\n\turl = ${subDir}\n\tignore = all\n`, 'chore: add gitmodules ignore=all');
    fxSub.git('update-index', '--add', '--cacheinfo', `160000,${subC1},vendor/sub`);
    fxSub.git('commit', '-qm', 'chore: add 160000 gitlink');
    fxSub.git('push', '-q', 'origin', 'main');
    fxSub.git('checkout', 'feat/submod-v1');
    fxSub.git('merge', '-q', '--no-edit', 'main');
    fxSub.commitFile('src/code.ts', 'export const code = 1;\n', 'feat: code');
    fxSub.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
    fxSub.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
    fxSub.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
    expect(recordTaskSnapshot(fxSub.dir, fxSub.env, { taskId: 'TASK-SUBMOD', base: 'main' }).ok).toBe(true);
    fxSub.git('checkout', '-qb', 'feat/submod-v2');
    expect(recordTaskBranchTransition(fxSub.dir, fxSub.env, { taskId: 'TASK-SUBMOD', fromBranch: 'feat/submod-v1', toBranch: 'feat/submod-v2', base: 'main' }).ok).toBe(true);
    fxSub.git('config', 'diff.ignoreSubmodules', 'all');
    fxSub.git('update-index', '--cacheinfo', `160000,${subC2},vendor/sub`);
    fs.writeFileSync(path.join(fxSub.dir, 'src/code.ts'), 'export const code = 2;\n');
    fxSub.git('add', 'src/code.ts');
    fxSub.git('commit', '-qm', 'fix: bump submodule gitlink with 1-line code edit');
    const subEv = evaluateTaskContinuity(fxSub.dir, fxSub.env, { base: 'main' })!;
    expect(subEv.status).toBe('verified_changed');
    expect(subEv.decision.review_action).toBe('full_review_required');
    expect(subEv.decision.verified_diff_base).toBeUndefined();
    const subPlan = fxSub.run('gstack-review-plan', ['--base', 'main', '--json']);
    expect(subPlan.status, String(subPlan.stderr)).toBe(0);
    expect(JSON.parse(String(subPlan.stdout)).continuity_bounded_diff).toBe(false);

    // 2. Fractional counts fail closed, derived status:'completed' never masks mismatch, and findings_file hydrates consistently
    expect(hasUnlocatedVoiceBlocker({ skill: 'adversarial-review', via: 'ship', status: 'clean', findings: 5, findings_fixed: 2.5 })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({ skill: 'adversarial-review', via: 'ship', status: 'clean', informational: 1.5, findings: [] })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({ skill: 'adversarial-review', via: 'ship', status: 'completed', converged: true, status_source: 'derived', findings: [] })).toBe(true);

    const hydDir = mkTmp('cbc-hyd-');
    const validFile = path.join(hydDir, 'valid.jsonl');
    const validBody = JSON.stringify({ id: 'src/a.ts:1:nit', severity: 'INFORMATIONAL', blocking: false, action: 'noted' }) + '\n';
    fs.writeFileSync(validFile, validBody);
    const validSha = createHash('sha256').update(validBody).digest('hex');
    expect(hasUnlocatedVoiceBlocker({
      skill: 'codex-review', status: 'clean', status_source: 'derived',
      unresolved: 0, issues_found: 1, critical_gaps: 0, findings_total: 1, findings_open: 0, findings_resolved: 1,
      informational: null, findings_fixed: null,
      findings_file: validFile, findings_sha256: validSha,
    }, undefined, { stateRoot: hydDir, cwd: hydDir })).toBe(false);
    // Hybrid row (findings_file + inline findings) fails closed
    expect(hasUnlocatedVoiceBlocker({
      skill: 'codex-review', status: 'clean', status_source: 'derived',
      findings: [{ id: 'src/a.ts:1:nit', severity: 'INFORMATIONAL', blocking: false, action: 'noted' }],
      findings_file: validFile, findings_sha256: validSha,
    }, undefined, { stateRoot: hydDir, cwd: hydDir })).toBe(true);

    // 3. Dispatch continuity verification tolerates untracked wtree cache files (.DS_Store, __pycache__, .bun/) and fails closed on non-cache untracked/tracked changes
    const mkBoundedBranch = (slug: string, taskId: string) => {
      const fx = makeFixture(`feat/${slug}-v1`);
      fx.commitFile('src/cache-ok.ts', 'export const ok = 1;\n', 'feat: cache ok');
      fx.seedDispatchedRound('main', 'p1');
      fx.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
      const snap = fx.head();
      const mainBase = fx.git('merge-base', 'origin/main', 'HEAD');
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId, base: 'main' }).ok).toBe(true);
      fx.git('checkout', '-qb', `feat/${slug}-v2`);
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId, fromBranch: `feat/${slug}-v1`, toBranch: `feat/${slug}-v2`, base: 'main' }).ok).toBe(true);
      fx.commitFile('src/cache-ok.ts', 'export const ok = 2;\n', 'fix: bounded edit');
      return { fx, snap, mainBase };
    };
    const bCache = mkBoundedBranch('disp-cache', 'TASK-CACHE');
    fs.writeFileSync(path.join(bCache.fx.dir, '.DS_Store'), 'finder');
    fs.mkdirSync(path.join(bCache.fx.dir, '__pycache__'), { recursive: true });
    fs.writeFileSync(path.join(bCache.fx.dir, '__pycache__', 'mod.pyc'), 'pyc');
    fs.mkdirSync(path.join(bCache.fx.dir, '.bun'), { recursive: true });
    fs.writeFileSync(path.join(bCache.fx.dir, '.bun', 'cache.bin'), 'bun');
    const outCache = mkTmp('cbc-disp-cache-');
    const dCache = bCache.fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p2', '--out', outCache, '--', '--base', 'main']);
    expect(dCache.status, String(dCache.stderr)).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(outCache, 'pass-manifest.json'), 'utf8')).diff_base).toBe(bCache.snap);

    // Bare .pyc outside __pycache__/ fails closed to full merge-base
    const bPyc = mkBoundedBranch('disp-pyc', 'TASK-PYC');
    fs.writeFileSync(path.join(bPyc.fx.dir, 'src/stray.pyc'), 'pyc');
    const outPyc = mkTmp('cbc-disp-pyc-');
    const dPyc = bPyc.fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p2', '--out', outPyc, '--', '--base', 'main']);
    expect(dPyc.status, String(dPyc.stderr)).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(outPyc, 'pass-manifest.json'), 'utf8')).diff_base).toBe(bPyc.mainBase);

    // Tracked modification fails closed to full merge-base
    const bDirty = mkBoundedBranch('disp-dirty', 'TASK-DIRTY');
    fs.writeFileSync(path.join(bDirty.fx.dir, 'src/cache-ok.ts'), 'export const ok = 3;\n');
    const outDirty = mkTmp('cbc-disp-dirty-');
    const dDirty = bDirty.fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p2', '--out', outDirty, '--', '--base', 'main']);
    expect(dDirty.status, String(dDirty.stderr)).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(outDirty, 'pass-manifest.json'), 'utf8')).diff_base).toBe(bDirty.mainBase);
  }, 120_000);

  test('Case 10f: Voice noted-info mask, hybrid scalar findings_file, plan/dispatch cleanliness parity, merge-base parity, and 80/81-line boundary', () => {
    // 1. Non-clean Step 11 voice row with only closed non-blocking note cannot mask unresolved/findings_open/issues_open>0
    expect(hasUnlocatedVoiceBlocker({
      skill: 'codex-review', status: 'issues_open', converged: false, unresolved: 1, findings_open: 1, issues_open: 1,
      findings: [{ id: 'nit-1', severity: 'INFORMATIONAL', blocking: false, action: 'noted' }],
    })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({
      skill: 'codex-review', status: 'issues_open', converged: false, unresolved: 1, findings_open: 1, issues_open: 1,
      findings: [{ id: 'nit-2', severity: 'INFORMATIONAL', blocking: false, action: 'deferred' }],
    })).toBe(true);
    const fxNote = makeFixture('feat/voice-note-mask-v1');
    fxNote.commitFile('src/v.ts', 'export const v = 1;\n', 'feat: v');
    fxNote.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
    fxNote.logReview({
      pass: 1, status: 'issues_open', converged: false, unresolved: 1, findings_open: 1, issues_open: 1,
      findings: [{ id: 'nit-1', severity: 'INFORMATIONAL', blocking: false, action: 'noted' }],
      outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic',
    }, 'codex-review');
    expect(recordTaskSnapshot(fxNote.dir, fxNote.env, { taskId: 'TASK-NOTE-MASK', base: 'main' }).ok).toBe(true);
    fxNote.git('checkout', '-qb', 'feat/voice-note-mask-v2');
    expect(recordTaskBranchTransition(fxNote.dir, fxNote.env, { taskId: 'TASK-NOTE-MASK', fromBranch: 'feat/voice-note-mask-v1', toBranch: 'feat/voice-note-mask-v2', base: 'main' }).ok).toBe(true);
    fxNote.commitFile('src/v.ts', 'export const v = 2;\n', 'fix: v');
    const evNote = evaluateTaskContinuity(fxNote.dir, fxNote.env, { base: 'main' })!;
    expect(evNote.carried_history?.unlocated_blocking).toBe(true);
    expect(evNote.active_holds.blocking_ship).toBe(true);
    expect(evNote.decision.review_action).toBe('full_review_required');
    expect(unresolvedCapStopAt(fxNote.dir, fxNote.env, { head: fxNote.head(), tree: fxNote.tree(), base: 'main' }).blocked).toBe(true);

    // 2. Hybrid derived voice row with findings_file + scalar/corrupt inline findings fails closed
    const hybDir = mkTmp('cbc-hyb-');
    const emptyFile = path.join(hybDir, 'empty.jsonl');
    fs.writeFileSync(emptyFile, '');
    const emptySha = createHash('sha256').update('').digest('hex');
    expect(hasUnlocatedVoiceBlocker({
      skill: 'codex-review', status: 'clean', status_source: 'derived',
      findings: 5, findings_file: emptyFile, findings_sha256: emptySha,
    }, undefined, { stateRoot: hybDir, cwd: hybDir })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({
      skill: 'codex-review', status: 'clean', status_source: 'derived',
      findings: 'corrupt', findings_file: emptyFile, findings_sha256: emptySha,
    }, undefined, { stateRoot: hybDir, cwd: hybDir })).toBe(true);

    // 3. Plan/dispatch cleanliness parity: MM staged-then-reverted index and dirty/untracked submodule expand cleanly without exit-1 crash
    const mkCleanPair = (slug: string, taskId: string) => {
      const fx = makeFixture(`feat/${slug}-v1`);
      fx.commitFile('src/p.ts', 'export const p = 1;\n', 'feat: p');
      fx.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
      const mainBase = fx.git('merge-base', 'origin/main', 'HEAD');
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId, base: 'main' }).ok).toBe(true);
      fx.git('checkout', '-qb', `feat/${slug}-v2`);
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId, fromBranch: `feat/${slug}-v1`, toBranch: `feat/${slug}-v2`, base: 'main' }).ok).toBe(true);
      fx.commitFile('src/p.ts', 'export const p = 2;\n', 'fix: p2');
      return { fx, mainBase };
    };
    const mm = mkCleanPair('mm-idx', 'TASK-MM');
    expect(isCleanWorktreeForContinuity(mm.fx.dir)).toBe(true);
    fs.writeFileSync(path.join(mm.fx.dir, 'src/p.ts'), 'export const p = 99;\n');
    mm.fx.git('add', 'src/p.ts');
    fs.writeFileSync(path.join(mm.fx.dir, 'src/p.ts'), 'export const p = 2;\n');
    expect(isCleanWorktreeForContinuity(mm.fx.dir)).toBe(false);
    const mmPlan = mm.fx.run('gstack-review-plan', ['--base', 'main', '--json']);
    expect(mmPlan.status, String(mmPlan.stderr)).toBe(0);
    expect(JSON.parse(String(mmPlan.stdout)).continuity_bounded_diff).toBe(false);
    const mmOut = mkTmp('cbc-mm-');
    const mmDisp = mm.fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p2', '--out', mmOut, '--', '--base', 'main']);
    expect(mmDisp.status, String(mmDisp.stderr)).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(mmOut, 'pass-manifest.json'), 'utf8')).diff_base).toBe(mm.mainBase);

    const subDirty = makeFixture('feat/sub-untr-v1');
    const subRepo = mkTmp('cbc-sub-untr-');
    const runSub = (...args: string[]) => {
      const r = spawnSync('git', args, { cwd: subRepo, encoding: 'utf8', timeout: 15_000 });
      if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
      return String(r.stdout ?? '').trim();
    };
    runSub('init', '-q', '-b', 'main');
    runSub('config', 'user.email', 'test@example.com');
    runSub('config', 'user.name', 'Test');
    fs.writeFileSync(path.join(subRepo, 'a.txt'), 'v1\n');
    runSub('add', 'a.txt');
    runSub('commit', '-qm', 'sub v1');
    const subHead = runSub('rev-parse', 'HEAD');
    subDirty.git('checkout', 'main');
    subDirty.commitFile('.gitmodules', `[submodule "vendor/sub"]\n\tpath = vendor/sub\n\turl = ${subRepo}\n\tignore = all\n`, 'chore: add submodule');
    subDirty.git('update-index', '--add', '--cacheinfo', `160000,${subHead},vendor/sub`);
    subDirty.git('commit', '-qm', 'chore: pin submodule');
    subDirty.git('push', '-q', 'origin', 'main');
    subDirty.git('checkout', 'feat/sub-untr-v1');
    subDirty.git('merge', '-q', '--no-edit', 'main');
    const subMainBase = subDirty.git('merge-base', 'origin/main', 'HEAD');
    fs.cpSync(subRepo, path.join(subDirty.dir, 'vendor/sub'), { recursive: true });
    subDirty.commitFile('src/s.ts', 'export const s = 1;\n', 'feat: s');
    subDirty.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
    subDirty.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
    subDirty.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
    expect(recordTaskSnapshot(subDirty.dir, subDirty.env, { taskId: 'TASK-SUB-UNTR', base: 'main' }).ok).toBe(true);
    subDirty.git('checkout', '-qb', 'feat/sub-untr-v2');
    expect(recordTaskBranchTransition(subDirty.dir, subDirty.env, { taskId: 'TASK-SUB-UNTR', fromBranch: 'feat/sub-untr-v1', toBranch: 'feat/sub-untr-v2', base: 'main' }).ok).toBe(true);
    subDirty.commitFile('src/s.ts', 'export const s = 2;\n', 'fix: s2');
    fs.writeFileSync(path.join(subDirty.dir, 'vendor/sub/untracked.txt'), 'dirty\n');
    expect(isCleanWorktreeForContinuity(subDirty.dir)).toBe(false);
    const subDirtyPlan = subDirty.run('gstack-review-plan', ['--base', 'main', '--json']);
    expect(subDirtyPlan.status, String(subDirtyPlan.stderr)).toBe(0);
    expect(JSON.parse(String(subDirtyPlan.stdout)).continuity_bounded_diff).toBe(false);
    const subDirtyOut = mkTmp('cbc-sub-dirty-');
    const subDirtyDisp = subDirty.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p2', '--out', subDirtyOut, '--', '--base', 'main']);
    expect(subDirtyDisp.status, String(subDirtyDisp.stderr)).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(subDirtyOut, 'pass-manifest.json'), 'utf8')).diff_base).toBe(subMainBase);

    // 4. Merge-base parity across continuity, plan, and dispatch: M1 (refs/heads/main) -> M2 (origin/main) -> H1 -> H2 never skips M1..M2
    const fxMb = makeFixture('feat/mb-div-v1');
    fxMb.git('checkout', 'main');
    const m1 = fxMb.head();
    const unrevLines = Array.from({ length: 100 }, (_, i) => `export const u${i} = ${i};`).join('\n') + '\n';
    fxMb.commitFile('src/unreviewed.ts', unrevLines, 'feat: unreviewed upstream');
    const m2 = fxMb.head();
    fxMb.git('push', '-q', 'origin', 'main');
    fxMb.git('reset', '--hard', m1); // refs/heads/main at M1 while refs/remotes/origin/main stays at M2
    fxMb.git('checkout', '-qb', 'feat/mb-orig', m2);
    fxMb.commitFile('src/app.ts', 'export const app = 1;\n', 'feat: app');
    fxMb.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
    fxMb.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
    fxMb.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
    expect(recordTaskSnapshot(fxMb.dir, fxMb.env, { taskId: 'TASK-MB-DIV', base: 'main' }).ok).toBe(true);
    fxMb.git('checkout', '-qb', 'feat/mb-ren');
    expect(recordTaskBranchTransition(fxMb.dir, fxMb.env, { taskId: 'TASK-MB-DIV', fromBranch: 'feat/mb-orig', toBranch: 'feat/mb-ren', base: 'main' }).ok).toBe(true);
    fxMb.commitFile('src/app.ts', 'export const app = 2;\n', 'fix: app');
    const mbPlanRef = fxMb.run('gstack-review-plan', ['--base', 'refs/heads/main', '--json']);
    expect(mbPlanRef.status, String(mbPlanRef.stderr)).toBe(0);
    const mbPlanRefJson = JSON.parse(String(mbPlanRef.stdout));
    expect(mbPlanRefJson.continuity_bounded_diff).toBe(false);
    expect(mbPlanRefJson.task_continuity.decision.review_action).toBe('full_review_required');
    const mbOutRef = mkTmp('cbc-mb-ref-');
    const mbDispRef = fxMb.run('gstack-review-dispatch', ['pass', '--base', 'refs/heads/main', '--pass', 'p2', '--out', mbOutRef, '--', '--base', 'refs/heads/main']);
    expect(mbDispRef.status, String(mbDispRef.stderr)).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(mbOutRef, 'pass-manifest.json'), 'utf8')).diff_base).toBe(m1);

    // Without origin remote (stale refs/remotes/origin/main at M2), --base main also resolves M1 and expands to full review
    const fxNoOrig = makeFixture('feat/no-orig-v1');
    fxNoOrig.git('checkout', 'main');
    const m1b = fxNoOrig.head();
    fxNoOrig.commitFile('src/unreviewed.ts', unrevLines, 'feat: unreviewed upstream');
    const m2b = fxNoOrig.head();
    fxNoOrig.git('push', '-q', 'origin', 'main');
    fxNoOrig.git('reset', '--hard', m1b);
    fxNoOrig.git('checkout', '-qb', 'feat/no-orig-a', m2b);
    fxNoOrig.commitFile('src/app.ts', 'export const app = 1;\n', 'feat: app');
    fxNoOrig.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
    fxNoOrig.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
    fxNoOrig.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
    expect(recordTaskSnapshot(fxNoOrig.dir, fxNoOrig.env, { taskId: 'TASK-NO-ORIG', base: 'main' }).ok).toBe(true);
    fxNoOrig.git('checkout', '-qb', 'feat/no-orig-b');
    expect(recordTaskBranchTransition(fxNoOrig.dir, fxNoOrig.env, { taskId: 'TASK-NO-ORIG', fromBranch: 'feat/no-orig-a', toBranch: 'feat/no-orig-b', base: 'main' }).ok).toBe(true);
    fxNoOrig.commitFile('src/app.ts', 'export const app = 2;\n', 'fix: app');
    fxNoOrig.git('remote', 'remove', 'origin');
    fxNoOrig.git('update-ref', 'refs/remotes/origin/main', m2b);
    const noOrigPlan = fxNoOrig.run('gstack-review-plan', ['--base', 'main', '--json']);
    expect(noOrigPlan.status, String(noOrigPlan.stderr)).toBe(0);
    const noOrigJson = JSON.parse(String(noOrigPlan.stdout));
    expect(noOrigJson.continuity_bounded_diff).toBe(false);
    expect(noOrigJson.task_continuity.decision.review_action).toBe('full_review_required');
    const noOrigOut = mkTmp('cbc-no-orig-');
    const noOrigDisp = fxNoOrig.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p2', '--out', noOrigOut, '--', '--base', 'main']);
    expect(noOrigDisp.status, String(noOrigDisp.stderr)).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(noOrigOut, 'pass-manifest.json'), 'utf8')).diff_base).toBe(m1b);

    // 5. Exact 80-line allowed vs 81-line rejected boundary in verifiedDiffBase
    const runLineBoundary = (n: number) => {
      const fx = makeFixture(`feat/bound-${n}-v1`);
      fx.commitFile('src/b.ts', 'export const b0 = 0;\n', 'feat: b0');
      fx.seedDispatchedRound('main', 'p1');
      fx.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
      const snapHead = fx.head();
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: `TASK-BND-${n}`, base: 'main' }).ok).toBe(true);
      fx.git('checkout', '-qb', `feat/bound-${n}-v2`);
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: `TASK-BND-${n}`, fromBranch: `feat/bound-${n}-v1`, toBranch: `feat/bound-${n}-v2`, base: 'main' }).ok).toBe(true);
      const extra = Array.from({ length: n }, (_, i) => `export const l${i} = ${i};`).join('\n') + '\n';
      fx.commitFile('src/b.ts', 'export const b0 = 0;\n' + extra, `fix: add ${n} lines`);
      return { ev: evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!, snapHead };
    };
    const b80 = runLineBoundary(80);
    expect(b80.ev.decision.review_action).toBe('targeted_diff_review');
    expect(b80.ev.decision.verified_diff_base).toBe(b80.snapHead);
    const b81 = runLineBoundary(81);
    expect(b81.ev.decision.review_action).toBe('full_review_required');
    expect(b81.ev.decision.verified_diff_base).toBeUndefined();

    // 6. Target-branch standalone voice failure (unlocated blocker or stopped run) logged at snap.tree before bounded edit blocks narrowing without deadlocking later clean certification
    for (const [slug, voiceRow] of [
      ['tgt-unlv', { status: 'issues_found', converged: false, issues_found: 1, critical: 1, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }],
      ['tgt-stop', { status: 'stopped', completed: false, converged: false, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }],
    ] as const) {
      const fx = makeFixture(`feat/${slug}-v1`);
      fx.commitFile('src/t.ts', 'export const t = 1;\n', 'feat: t1');
      fx.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
      const mainBase = fx.git('merge-base', 'origin/main', 'HEAD');
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: `TASK-${slug.toUpperCase()}`, base: 'main' }).ok).toBe(true);
      fx.git('checkout', '-qb', `feat/${slug}-v2`);
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: `TASK-${slug.toUpperCase()}`, fromBranch: `feat/${slug}-v1`, toBranch: `feat/${slug}-v2`, base: 'main' }).ok).toBe(true);
      fx.logReview(voiceRow, 'codex-review');
      fx.commitFile('src/t.ts', 'export const t = 2;\n', 'fix: surgical v2');
      const ev = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
      expect(ev.decision.review_action).toBe('full_review_required');
      expect(ev.decision.verified_diff_base).toBeUndefined();
      expect(ev.decision.ship_allowed).toBe(false);
      expect(readBranchRoundSummary(fx.dir, fx.env, { base: 'main' })?.evidence.valid).toBe(false);
      const pl = fx.run('gstack-review-plan', ['--base', 'main', '--json']);
      expect(pl.status, String(pl.stderr)).toBe(0);
      expect(JSON.parse(String(pl.stdout)).continuity_bounded_diff).toBe(false);
      const outDir = mkTmp(`cbc-${slug}-`);
      const dp = fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p2', '--out', outDir, '--', '--base', 'main']);
      expect(dp.status, String(dp.stderr)).toBe(0);
      expect(JSON.parse(fs.readFileSync(path.join(outDir, 'pass-manifest.json'), 'utf8')).diff_base).toBe(mainBase);
      // After a clean review at v2, shipping is unblocked (no permanent deadlock)
      fx.logReview({ pass: 2, status: 'clean', converged: true, findings: [] });
      const evCleared = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
      expect(evCleared.active_holds.blocking_ship).toBe(false);
      expect(unresolvedCapStopAt(fx.dir, fx.env, { head: fx.head(), tree: fx.tree(), base: 'main' }).blocked).toBe(false);
    }

    // 7. Regressions: owner-ruled target-branch voice blocker never deadlocks verified_unchanged or verified_changed,
    //    and clean read_only at cap or clean scoped review at H2/T2 never deadlocks TASK_CONTINUITY_HOLD
    // 7a. verified_unchanged + target-branch codex-review located blocker ruled via gstack-approvals rule at snap.head
    const fxRuledUnch = makeFixture('feat/ruled-unch-v1');
    fxRuledUnch.commitFile('src/r.ts', 'export const r = 1;\n', 'feat: r1');
    fxRuledUnch.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
    fxRuledUnch.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
    fxRuledUnch.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
    const hUnch = fxRuledUnch.head();
    expect(recordTaskSnapshot(fxRuledUnch.dir, fxRuledUnch.env, { taskId: 'TASK-RULED-UNCH', base: 'main' }).ok).toBe(true);
    expect(recordExactHeadApproval(fxRuledUnch.dir, fxRuledUnch.env, { taskId: 'TASK-RULED-UNCH', scope: 'ship', by: 'maintainer-alice' }).ok).toBe(true);
    expect(recordTaskTestReceipt(fxRuledUnch.dir, fxRuledUnch.env, { taskId: 'TASK-RULED-UNCH', command: 'bun test', status: 'pass', base: 'main' }).ok).toBe(true);
    fxRuledUnch.git('checkout', '-qb', 'feat/ruled-unch-v2');
    expect(recordTaskBranchTransition(fxRuledUnch.dir, fxRuledUnch.env, { taskId: 'TASK-RULED-UNCH', fromBranch: 'feat/ruled-unch-v1', toBranch: 'feat/ruled-unch-v2', base: 'main' }).ok).toBe(true);
    fxRuledUnch.logReview({
      pass: 1, status: 'issues_found', converged: false, issues_found: 1, critical: 1,
      findings: [{ id: 'src/r.ts:1:edge-case', file: 'src/r.ts', line: 1, fingerprint: 'src/r.ts:1:edge-case', severity: 'CRITICAL', summary: 'edge', blocking: true, action: 'open' }],
      outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic',
    }, 'codex-review');
    const ruleUnch = fxRuledUnch.run('gstack-approvals', ['rule', '--finding', 'src/r.ts:1:edge-case', '--head', hUnch, '--reason', 'accepted edge case', '--words', 'ship with note', '--by', 'maintainer-alice']);
    expect(ruleUnch.status, String(ruleUnch.stderr)).toBe(0);
    const evRuledUnch = evaluateTaskContinuity(fxRuledUnch.dir, fxRuledUnch.env, { base: 'main' })!;
    expect(evRuledUnch.status).toBe('verified_unchanged');
    expect(evRuledUnch.active_holds.blocking_ship).toBe(false);
    expect(evRuledUnch.exact_head_approval.valid).toBe(true);
    expect(evRuledUnch.decision.review_action).toBe('reuse_verified_review');
    expect(evRuledUnch.decision.ship_allowed).toBe(true);
    expect(unresolvedCapStopAt(fxRuledUnch.dir, fxRuledUnch.env, { head: hUnch, tree: fxRuledUnch.tree(), base: 'main' }).blocked).toBe(false);

    // 7b. verified_changed after ruling target-branch located voice blocker at H1 does not deadlock ship and conservatively requires full review once target branch has review activity
    fxRuledUnch.commitFile('src/r.ts', 'export const r = 2;\n', 'fix: r2');
    const evRuledChg = evaluateTaskContinuity(fxRuledUnch.dir, fxRuledUnch.env, { base: 'main' })!;
    expect(evRuledChg.status).toBe('verified_changed');
    expect(evRuledChg.active_holds.blocking_ship).toBe(false);
    expect(evRuledChg.decision.review_action).toBe('full_review_required');
    expect(evRuledChg.decision.verified_diff_base).toBeUndefined();
    expect(unresolvedCapStopAt(fxRuledUnch.dir, fxRuledUnch.env, { head: fxRuledUnch.head(), tree: fxRuledUnch.tree(), base: 'main' }).blocked).toBe(false);

    // 7c. verified_changed fixed at H2/T2 and certified via Captain-authorized read_only verification at fixed2 cap clears shipping
    const fxRoCap = makeFixture('feat/ro-cap-v1');
    const roCapEnv = { ...fxRoCap.env, GSTACK_REVIEW_CAP_MODE: 'fixed2' };
    fxRoCap.commitFile('src/c.ts', 'export const c = 1;\n', 'feat: c1');
    fxRoCap.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
    fxRoCap.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
    fxRoCap.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
    expect(recordTaskSnapshot(fxRoCap.dir, roCapEnv, { taskId: 'TASK-RO-CAP', base: 'main' }).ok).toBe(true);
    fxRoCap.git('checkout', '-qb', 'feat/ro-cap-v2');
    expect(recordTaskBranchTransition(fxRoCap.dir, roCapEnv, { taskId: 'TASK-RO-CAP', fromBranch: 'feat/ro-cap-v1', toBranch: 'feat/ro-cap-v2', base: 'main' }).ok).toBe(true);
    fxRoCap.logReview({ status: 'issues_found', converged: false, issues_found: 1, critical: 1, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
    fxRoCap.commitFile('src/c.ts', 'export const c = 2;\n', 'fix: c2');
    const h2Ro = fxRoCap.head();
    const roAppr = fxRoCap.run('gstack-approvals', ['add', '--ask', 'authorize read-only verify', '--words', 'approved read-only', '--by', 'maintainer-alice', '--scope', `read_only_review ${h2Ro}`], roCapEnv);
    expect(roAppr.status, String(roAppr.stderr)).toBe(0);
    fxRoCap.logReview({ pass: 2, status: 'clean', converged: true, findings: [], read_only: true });
    const evRoCap = evaluateTaskContinuity(fxRoCap.dir, roCapEnv, { base: 'main' })!;
    expect(evRoCap.status).toBe('verified_changed');
    expect(evRoCap.active_holds.blocking_ship).toBe(false);
    expect(unresolvedCapStopAt(fxRoCap.dir, roCapEnv, { head: h2Ro, tree: fxRoCap.tree(), base: 'main' }).blocked).toBe(false);

    // 7d. verified_changed fixed at H2/T2 and certified via clean scoped review clears shipping
    const fxScoped = makeFixture('feat/scoped-clr-v1');
    fxScoped.commitFile('src/sc.ts', 'export const sc = 1;\n', 'feat: sc1');
    fxScoped.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
    fxScoped.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
    fxScoped.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
    expect(recordTaskSnapshot(fxScoped.dir, fxScoped.env, { taskId: 'TASK-SCOPED-CLR', base: 'main' }).ok).toBe(true);
    fxScoped.git('checkout', '-qb', 'feat/scoped-clr-v2');
    expect(recordTaskBranchTransition(fxScoped.dir, fxScoped.env, { taskId: 'TASK-SCOPED-CLR', fromBranch: 'feat/scoped-clr-v1', toBranch: 'feat/scoped-clr-v2', base: 'main' }).ok).toBe(true);
    fxScoped.logReview({ status: 'issues_found', converged: false, issues_found: 1, critical: 1, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
    fxScoped.commitFile('src/sc.ts', 'export const sc = 2;\n', 'fix: sc2');
    fxScoped.logReview({ pass: 2, scope: 'scoped', status: 'clean', converged: true, findings: [] });
    const evScoped = evaluateTaskContinuity(fxScoped.dir, fxScoped.env, { base: 'main' })!;
    expect(evScoped.status).toBe('verified_changed');
    expect(evScoped.active_holds.blocking_ship).toBe(false);
    expect(unresolvedCapStopAt(fxScoped.dir, fxScoped.env, { head: fxScoped.head(), tree: fxScoped.tree(), base: 'main' }).blocked).toBe(false);

  }, 180_000);
});
