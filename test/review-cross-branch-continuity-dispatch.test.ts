/**
 * Cross-branch review continuity — dispatch admission, base coverage & TOCTOU guards (Cases 10h-10j).
 * Spawns 'bin/gstack-review-dispatch', 'bin/gstack-review-plan', and 'bin/gstack-review-log'.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { branchRoundsPath, evaluateDispatchGate, readBranchRoundSummary, recordDispatchedRound } from '../lib/branch-review-rounds';
import { classifyReviewLogRowStatus, hasUnlocatedVoiceBlocker, predecessorReviewCoversMergeBase } from '../lib/branch-review-starts';
import {
  continuityPaths,
  evaluateTaskContinuity,
  recordTaskBranchTransition,
  recordTaskSnapshot,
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

describe.skipIf(process.platform === 'win32')('cross-branch review continuity — dispatch', () => {
  test('Case 10h: gate=fail unlocated blocker, predecessor base coverage, rounds cap parity, dispatch TOCTOU pinning, and v1 diff_sha256 upgrade compat', () => {
    // 1. gate: "fail" / "failed" voice rows must fail closed in hasUnlocatedVoiceBlocker, classifyReviewLogRowStatus, and evaluateTaskContinuity
    const failedGateRows: Array<Record<string, any>> = [
      { skill: 'codex-review', via: 'ship', status: 'completed', gate: 'fail', completed: true, converged: false, findings: [] },
      { skill: 'codex-review', via: 'ship', status: 'completed', gate: 'fail', completed: true, converged: true, findings: [] },
      { skill: 'adversarial-review', via: 'ship', phase: 'structured', status: 'completed', gate: 'fail', completed: true, converged: false },
      { skill: 'adversarial-review', via: 'ship', phase: 'structured', status: 'completed', gate: 'fail', completed: true, converged: true, findings: [{ fingerprint: 'a.ts:1:nit', severity: 'Low', blocking: false, action: 'noted' }] },
      { skill: 'codex-review', via: 'ship', status: 'clean', gate: 'failed', completed: true, converged: true, findings: [] },
    ];
    for (const row of failedGateRows) {
      expect(hasUnlocatedVoiceBlocker(row)).toBe(true);
      expect(classifyReviewLogRowStatus(row, [])).toBe('issues_found');
    }
    // End-to-end: predecessor with gate: "fail" voice row cannot certify or narrow
    {
      const fx = makeFixture('feat/gate-fail-v1');
      fx.commitFile('src/g.ts', 'export const g = 1;\n', 'feat: g1');
      fx.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
      fx.logReview({ pass: 1, status: 'completed', gate: 'fail', completed: true, converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'TASK-GATE-FAIL', base: 'main' }).ok).toBe(true);
      fx.git('checkout', '-qb', 'feat/gate-fail-v2');
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'TASK-GATE-FAIL', fromBranch: 'feat/gate-fail-v1', toBranch: 'feat/gate-fail-v2', base: 'main' }).ok).toBe(true);
      const evUnch = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
      expect(evUnch.carried_history?.latest_certified).toBe(false);
      expect(evUnch.carried_history?.voice_covered).toBe(false);
      expect(evUnch.decision.review_action).toBe('full_review_required');
      fx.commitFile('src/g.ts', 'export const g = 2;\n', 'fix: g2');
      const evChg = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
      expect(evChg.decision.review_action).toBe('full_review_required');
      expect(evChg.decision.verified_diff_base).toBeUndefined();
    }

    // 2. Predecessor base coverage: real dispatch pass against main succeeds on main, fails closed when retargeted to older release base or narrowed past merge-base
    {
      const fx = makeFixture('feat/base-cov-v1');
      // Create an older release branch at initial main commit, then advance main by 1 commit before branching feature
      fx.git('branch', 'release', 'origin/main');
      fx.git('push', '-q', 'origin', 'release');
      fx.git('checkout', '-q', 'main');
      fx.commitFile('src/base-only.ts', 'export const baseOnly = 1;\n', 'feat: commit between release and main');
      fx.git('push', '-q', 'origin', 'main');
      fx.git('checkout', '-qb', 'feat/base-cov-real');
      fx.commitFile('src/feat.ts', 'export const feat = 1;\n', 'feat: feature work');
      const predOut = path.join(fx.state, 'runs', 'pred-p1');
      const dpPred = fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p1', '--out', predOut, '--', '--base', 'main']);
      expect(dpPred.status, String(dpPred.stderr)).toBe(0);
      fx.completeDispatchedPass(predOut);
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [] });
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
      const snapHead = fx.head();
      // 2a. Snapshot + transition against main -> dispatch manifest proves diff_base covers main merge-base -> narrowing allowed
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'TASK-BASE-OK', base: 'main' }).ok).toBe(true);
      fx.git('checkout', '-qb', 'feat/base-cov-main-v2');
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'TASK-BASE-OK', fromBranch: 'feat/base-cov-real', toBranch: 'feat/base-cov-main-v2', base: 'main' }).ok).toBe(true);
      fx.commitFile('src/feat.ts', 'export const feat = 2;\n', 'fix: bounded edit on main');
      const evMain = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
      expect(evMain.carried_history?.latest_review_covers_merge_base).toBe(true);
      expect(evMain.decision.review_action).toBe('targeted_diff_review');
      expect(evMain.decision.verified_diff_base).toBe(snapHead);
      const plMain = fx.run('gstack-review-plan', ['--base', 'main', '--json']);
      expect(plMain.status, String(plMain.stderr)).toBe(0);
      expect(JSON.parse(String(plMain.stdout)).continuity_bounded_diff).toBe(true);

      // 3. TOCTOU pinning: continuity-bounded dispatch pins bound_head/bound_tree and rejects stage after HEAD moves
      const succOut = path.join(fx.state, 'runs', 'succ-p2');
      const dpSucc = fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p2', '--out', succOut, '--', '--base', 'main']);
      expect(dpSucc.status, String(dpSucc.stderr)).toBe(0);
      const succManifestPath = path.join(succOut, 'pass-manifest.json');
      const succManifest = JSON.parse(fs.readFileSync(succManifestPath, 'utf8'));
      expect(succManifest.diff_base).toBe(snapHead);
      expect(succManifest.bound_head).toBe(fx.head());
      expect(succManifest.bound_tree).toBe(fx.tree());
      // Mark earlier stages collected so voices stage is eligible, then dirty tree & move HEAD concurrently -> stage MUST fail closed
      for (const r of succManifest.readers) {
        if (r.stage === 'first' || r.stage === 'specialists') r.state = 'collected';
      }
      fs.writeFileSync(succManifestPath, JSON.stringify(succManifest, null, 2) + '\n');
      const voiceStage = succManifest.readers.some((r: any) => r.stage === 'voices') ? 'voices' : 'red-team';
      fs.writeFileSync(path.join(fx.dir, 'untracked-drift.ts'), 'export const drift = 1;\n');
      const stageDirty = fx.run('gstack-review-dispatch', ['stage', '--manifest', succManifestPath, '--stage', voiceStage]);
      expect(stageDirty.status).not.toBe(0);
      expect(String(stageDirty.stderr)).toContain('continuity-bounded revision moved during stage');
      fs.unlinkSync(path.join(fx.dir, 'untracked-drift.ts'));
      fx.commitFile('src/feat.ts', 'export const feat = 3;\n', 'fix: drifted commit before next stage');
      const stageDrift = fx.run('gstack-review-dispatch', ['stage', '--manifest', succManifestPath, '--stage', voiceStage]);
      expect(stageDrift.status).not.toBe(0);
      const afterDriftManifest = JSON.parse(fs.readFileSync(succManifestPath, 'utf8'));
      expect(afterDriftManifest.readers.some((r: any) => r.stage === voiceStage && r.state === 'rendered')).toBe(false);

      // 2b. Predecessor reviewed against main, then snapshotted against older release base -> commits between release and main were NOT reviewed -> MUST fail closed
      const fxRel = makeFixture('feat/base-rel-seed');
      fxRel.git('branch', 'release', 'origin/main');
      fxRel.git('push', '-q', 'origin', 'release');
      fxRel.git('checkout', '-q', 'main');
      fxRel.commitFile('src/base-only.ts', 'export const baseOnly = 1;\n', 'feat: commit between release and main');
      fxRel.git('push', '-q', 'origin', 'main');
      fxRel.git('checkout', '-qb', 'feat/base-rel-v1');
      fxRel.commitFile('src/feat.ts', 'export const feat = 1;\n', 'feat: feature work');
      const relPredOut = path.join(fxRel.state, 'runs', 'rel-pred-p1');
      const dpRelPred = fxRel.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p1', '--out', relPredOut, '--', '--base', 'main']);
      expect(dpRelPred.status, String(dpRelPred.stderr)).toBe(0);
      fxRel.logReview({ pass: 1, status: 'clean', converged: true, findings: [] });
      fxRel.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
      fxRel.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
      expect(recordTaskSnapshot(fxRel.dir, fxRel.env, { taskId: 'TASK-BASE-REL', base: 'release' }).ok).toBe(true);
      fxRel.git('checkout', '-qb', 'feat/base-rel-v2');
      expect(recordTaskBranchTransition(fxRel.dir, fxRel.env, { taskId: 'TASK-BASE-REL', fromBranch: 'feat/base-rel-v1', toBranch: 'feat/base-rel-v2', base: 'release' }).ok).toBe(true);
      fxRel.commitFile('src/feat.ts', 'export const feat = 4;\n', 'fix: bounded edit on release');
      const evRel = evaluateTaskContinuity(fxRel.dir, fxRel.env, { base: 'release' })!;
      expect(evRel.carried_history?.latest_review_covers_merge_base).toBe(false);
      expect(evRel.decision.review_action).toBe('full_review_required');
      expect(evRel.decision.verified_diff_base).toBeUndefined();
      const plRel = fxRel.run('gstack-review-plan', ['--base', 'release', '--json']);
      expect(plRel.status, String(plRel.stderr)).toBe(0);
      expect(JSON.parse(String(plRel.stdout)).continuity_bounded_diff).toBe(false);
    }

    // 2d. review-log-only predecessor without base/diff_base fails closed for narrowing
    {
      const fx = makeFixture('feat/no-base-v1');
      fx.commitFile('src/nb.ts', 'export const nb = 1;\n', 'feat: nb1');
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [] });
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'TASK-NO-BASE', base: 'main' }).ok).toBe(true);
      fx.git('checkout', '-qb', 'feat/no-base-v2');
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'TASK-NO-BASE', fromBranch: 'feat/no-base-v1', toBranch: 'feat/no-base-v2', base: 'main' }).ok).toBe(true);
      fx.commitFile('src/nb.ts', 'export const nb = 2;\n', 'fix: nb2');
      const ev = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
      expect(ev.carried_history?.latest_review_covers_merge_base).toBe(false);
      expect(ev.decision.review_action).toBe('full_review_required');
      expect(ev.decision.verified_diff_base).toBeUndefined();
    }

    // 2f. carried.rounds === 2 && carried.full === 1 (1 scoped + 1 clean full) refuses narrowing in evaluateTaskContinuity
    {
      const fx = makeFixture('feat/rounds-cap-v1');
      fx.commitFile('src/rc.ts', 'export const rc = 1;\n', 'feat: rc1');
      fx.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
      const locPred = branchRoundsPath(fx.dir, fx.env);
      fs.mkdirSync(path.dirname(locPred.file), { recursive: true });
      fs.writeFileSync(locPred.file, JSON.stringify({
        v: 1, branch: locPred.branch, slug: locPred.slug, updated_at: new Date().toISOString(),
        external_prior_rounds: 1, external_prior_full: 0,
        rounds: [], stops: [],
      }, null, 2) + '\n');
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'TASK-RCAP', base: 'main' }).ok).toBe(true);
      fx.git('checkout', '-qb', 'feat/rounds-cap-v2');
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'TASK-RCAP', fromBranch: 'feat/rounds-cap-v1', toBranch: 'feat/rounds-cap-v2', base: 'main' }).ok).toBe(true);
      fx.commitFile('src/rc.ts', 'export const rc = 2;\n', 'fix: rc2');
      const ev = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
      expect(ev.carried_history?.rounds).toBe(2);
      expect(ev.carried_history?.full).toBe(1);
      expect(ev.decision.review_action).toBe('full_review_required');
      expect(ev.decision.verified_diff_base).toBeUndefined();
    }

    // 4. Pre-upgrade v1 snapshot created under diff.noprefix=true does NOT trigger tamper hold; falls back cleanly to full_review_required,
    //    while newly written v2 snapshot (diff_digest_version: 2) supports narrowing and still rejects tampering
    {
      const fx = makeFixture('feat/noprefix-v1');
      fx.git('config', 'diff.noprefix', 'true');
      fx.commitFile('src/np.ts', 'export const np = 1;\n', 'feat: np1');
      fx.seedDispatchedRound('main', 'p1');
      fx.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
      const snapHead = fx.head();
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'TASK-NP-V2', base: 'main' }).ok).toBe(true);
      fx.git('checkout', '-qb', 'feat/noprefix-v2');
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'TASK-NP-V2', fromBranch: 'feat/noprefix-v1', toBranch: 'feat/noprefix-v2', base: 'main' }).ok).toBe(true);
      fx.commitFile('src/np.ts', 'export const np = 2;\n', 'fix: np2');
      // v2 snapshot under diff.noprefix=true works for bounded narrowing
      const evV2 = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
      expect(evV2.decision.review_action).toBe('targeted_diff_review');
      expect(evV2.decision.verified_diff_base).toBe(snapHead);

      // Rewrite task snapshot/transition/binding to simulate an authentic pre-upgrade v1 snapshot (no diff_digest_version, legacy diff_sha256 under diff.noprefix=true)
      const loc = branchRoundsPath(fx.dir, fx.env);
      const paths = continuityPaths(fx.env, loc.slug);
      const taskFile = paths.taskFile('TASK-NP-V2');
      const bindFile = paths.branchFile('feat/noprefix-v2');
      const taskObj = JSON.parse(fs.readFileSync(taskFile, 'utf8'));
      const bindObj = JSON.parse(fs.readFileSync(bindFile, 'utf8'));
      const snapObj = taskObj.snapshots[0];
      expect(snapObj.diff_digest_version).toBe(2);
      const canonJson = (v: unknown): string => v === null || typeof v !== 'object' ? JSON.stringify(v) : Array.isArray(v) ? `[${v.map(canonJson).join(',')}]` : `{${Object.keys(v as Record<string, unknown>).sort().filter(k => (v as Record<string, unknown>)[k] !== undefined).map(k => `${JSON.stringify(k)}:${canonJson((v as Record<string, unknown>)[k])}`).join(',')}}`;
      const hashTag = (tag: string, p: unknown) => createHash('sha256').update(`gstack-continuity-${tag}:v1\0${canonJson(p)}`).digest('hex');
      const legNs = spawnSync('git', ['diff', '--name-status', '--no-renames', snapObj.merge_base, snapObj.head], { cwd: fx.dir, timeout: 15_000 }).stdout;
      const legPatch = spawnSync('git', ['-c', 'diff.algorithm=default', 'diff', '--binary', '--full-index', '--no-ext-diff', '--no-textconv', '--no-renames', snapObj.merge_base, snapObj.head], { cwd: fx.dir, timeout: 15_000 }).stdout;
      const legDiffSha = createHash('sha256').update(`v1\0${snapObj.merge_base}\0${snapObj.tree}\0`).update(legNs).update('\0').update(legPatch).digest('hex');
      expect(legDiffSha).not.toBe(snapObj.diff_sha256);
      const { snapshot_digest: _sd, snapshot_id: _sid, diff_digest_version: _dv, ...snapBase } = snapObj;
      const legSnapPayload = { ...snapBase, diff_sha256: legDiffSha };
      const legSnapDigest = hashTag('snapshot', legSnapPayload);
      const legSnapId = `snap-${legSnapDigest.slice(0, 16)}`;
      taskObj.snapshots[0] = { ...legSnapPayload, snapshot_id: legSnapId, snapshot_digest: legSnapDigest };
      const { lineage_digest: _ld, transition_id: _tid, ...trBase } = taskObj.transitions[0];
      const legTrPayload = { ...trBase, snapshot_id: legSnapId, snapshot_digest: legSnapDigest, from_diff_sha256: legDiffSha };
      const legLinDigest = hashTag('transition', { ...legTrPayload, slug: loc.slug });
      const legTrId = `tr-${legLinDigest.slice(0, 16)}`;
      taskObj.transitions[0] = { ...legTrPayload, transition_id: legTrId, lineage_digest: legLinDigest };
      fs.writeFileSync(taskFile, JSON.stringify(taskObj, null, 2) + '\n');
      const { binding_sha256: _bs, ...bindBase } = bindObj;
      const legBindPayload = { ...bindBase, transition_id: legTrId, snapshot_id: legSnapId, lineage_digest: legLinDigest };
      fs.writeFileSync(bindFile, JSON.stringify({ ...legBindPayload, binding_sha256: hashTag('binding', legBindPayload) }, null, 2) + '\n');

      const evLegacy = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
      expect(evLegacy.status).toBe('verified_changed');
      expect(evLegacy.active_holds.blocking_dispatch).toBe(false);
      expect(evLegacy.active_holds.blocking_ship).toBe(false);
      expect(evLegacy.carried_history?.rounds).toBe(1);
      expect(evLegacy.decision.review_action).toBe('full_review_required');
      expect(evLegacy.decision.verified_diff_base).toBeUndefined();
      expect(evLegacy.decision.gratuitous_full_review_avoided).toBe(false);

      // Tampering a v2 snapshot's diff_sha256 MUST still fail as snapshot_git_integrity_mismatch with tamper hold
      const badV2Payload = { ...snapBase, diff_digest_version: 2, diff_sha256: legDiffSha };
      const badV2Digest = hashTag('snapshot', badV2Payload);
      const badV2Id = `snap-${badV2Digest.slice(0, 16)}`;
      taskObj.snapshots[0] = { ...badV2Payload, snapshot_id: badV2Id, snapshot_digest: badV2Digest };
      const badTrPayload = { ...trBase, snapshot_id: badV2Id, snapshot_digest: badV2Digest, from_diff_sha256: legDiffSha };
      const badLinDigest = hashTag('transition', { ...badTrPayload, slug: loc.slug });
      const badTrId = `tr-${badLinDigest.slice(0, 16)}`;
      taskObj.transitions[0] = { ...badTrPayload, transition_id: badTrId, lineage_digest: badLinDigest };
      fs.writeFileSync(taskFile, JSON.stringify(taskObj, null, 2) + '\n');
      const badBindPayload = { ...bindBase, transition_id: badTrId, snapshot_id: badV2Id, lineage_digest: badLinDigest };
      fs.writeFileSync(bindFile, JSON.stringify({ ...badBindPayload, binding_sha256: hashTag('binding', badBindPayload) }, null, 2) + '\n');
      const evTamper = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
      expect(evTamper.status).toBe('ambiguous_fail_closed');
      expect(evTamper.reason).toBe('snapshot_git_integrity_mismatch');
      expect(evTamper.active_holds.blocking_dispatch).toBe(true);
    }
  }, 180_000);

  test('Case 10i: external-out ledger diff_base, gate=fail closed blockers, resumeStage TOCTOU pin, atomic recordDispatchedRound, and receipt/range_base fail-closed', () => {
    // 1. External --out paths (outside GSTACK_STATE_ROOT: both gitignored <repo>/.gstack/tmp/... and external work dir outside repo + stateRoot) persist diff_base + reader_diff_bases in snapshot-hashed ledger
    for (const outKind of ['repo-dot-gstack', 'external-work-dir'] as const) {
      const fx = makeFixture(`feat/ext-${outKind}-v1`);
      if (outKind === 'repo-dot-gstack') {
        fx.commitFile('.gitignore', '.gstack/\n', 'chore: ignore .gstack');
      }
      fx.commitFile('src/ext.ts', 'export const ext = 1;\n', 'feat: ext1');
      const predOut = outKind === 'repo-dot-gstack'
        ? path.join(fx.dir, '.gstack', 'tmp', 'pred-ext-p1')
        : path.join(mkTmp('cbc-ext-work-'), 'pred-ext-p1');
      const dpPred = fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p1', '--out', predOut, '--', '--base', 'main']);
      expect(dpPred.status, String(dpPred.stderr)).toBe(0);
      fx.completeDispatchedPass(predOut);
      // Verify ledger persisted diff_base and reader_diff_bases
      const predLoc = branchRoundsPath(fx.dir, fx.env);
      const predLedger = JSON.parse(fs.readFileSync(predLoc.file, 'utf8'));
      const mb = fx.git('merge-base', 'main', 'HEAD');
      expect(predLedger.rounds).toHaveLength(1);
      expect(predLedger.rounds[0].diff_base).toBe(mb);
      expect(predLedger.rounds[0].reader_diff_bases).toEqual([mb]);
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [] });
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
      const snapHead = fx.head();
      const taskId = `TASK-EXT-${outKind.toUpperCase()}`;
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId, base: 'main' }).ok).toBe(true);
      fx.git('checkout', '-qb', `feat/ext-${outKind}-v2`);
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId, fromBranch: `feat/ext-${outKind}-v1`, toBranch: `feat/ext-${outKind}-v2`, base: 'main' }).ok).toBe(true);
      fx.commitFile('src/ext.ts', 'export const ext = 2;\n', 'fix: ext2');
      // External --out with verified completed reader ledger allows bounded narrowing
      const ev = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
      expect(ev.carried_history?.latest_review_covers_merge_base).toBe(true);
      expect(ev.decision.review_action).toBe('targeted_diff_review');
      expect(ev.decision.verified_diff_base).toBe(snapHead);

      // Removing external --out removes the verified reader ledger -> MUST fail closed to full review
      fs.rmSync(predOut, { recursive: true, force: true });
      const evRemoved = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
      expect(evRemoved.carried_history?.latest_review_covers_merge_base).toBe(false);
      expect(evRemoved.decision.review_action).toBe('full_review_required');

      // Post-snapshot tampering of round diff_base in ledger MUST fail snapshot integrity (ledger_sha256)
      predLedger.rounds[0].diff_base = snapHead;
      fs.writeFileSync(predLoc.file, JSON.stringify(predLedger, null, 2) + '\n');
      const evTampered = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
      expect(evTampered.status).toBe('ambiguous_fail_closed');
      expect(evTampered.reason).toBe('predecessor_artifact_modified_after_snapshot');
    }

    // 2. gate: "fail" with only closed/fixed blocking entries MUST fail closed in hasUnlocatedVoiceBlocker, readBranchRoundSummary, and evaluateTaskContinuity
    {
      const closedFailRow: Record<string, any> = {
        skill: 'codex-review', via: 'ship', status: 'completed', gate: 'fail', completed: true, converged: true,
        findings: [{ fingerprint: 'src/g.ts:1:bug', severity: 'CRITICAL', blocking: true, status: 'fixed', action: 'fixed' }],
      };
      expect(hasUnlocatedVoiceBlocker(closedFailRow)).toBe(true);
      expect(hasUnlocatedVoiceBlocker({ ...closedFailRow, gate: 'pass' })).toBe(false);

      const fx = makeFixture('feat/gate-fail-closed-v1');
      fx.commitFile('src/gf.ts', 'export const gf = 1;\n', 'feat: gf1');
      fx.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
      fx.logReview({
        pass: 1, status: 'completed', gate: 'fail', completed: true, converged: true,
        findings: [{ fingerprint: 'src/gf.ts:1:bug', severity: 'CRITICAL', blocking: true, status: 'fixed', action: 'fixed' }],
        outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic',
      }, 'codex-review');
      const sum = readBranchRoundSummary(fx.dir, fx.env, { base: 'main' })!;
      expect(sum.evidence.valid).toBe(false);
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'TASK-GF-CLOSED', base: 'main' }).ok).toBe(true);
      fx.git('checkout', '-qb', 'feat/gate-fail-closed-v2');
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'TASK-GF-CLOSED', fromBranch: 'feat/gate-fail-closed-v1', toBranch: 'feat/gate-fail-closed-v2', base: 'main' }).ok).toBe(true);
      fx.commitFile('src/gf.ts', 'export const gf = 2;\n', 'fix: gf2');
      const ev = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
      expect(ev.carried_history?.latest_certified).toBe(false);
      expect(ev.decision.review_action).toBe('full_review_required');
      expect(ev.decision.verified_diff_base).toBeUndefined();
    }

    // 3. Explicit manifest.continuity_bounded_diff = true + resumeStage() TOCTOU pinning (independent of plan_lines)
    {
      const fx = makeFixture('feat/resume-pin-v1');
      fx.commitFile('src/rp.ts', 'export const rp = 1;\n', 'feat: rp1');
      const predOut = path.join(fx.state, 'runs', 'rp-pred-p1');
      expect(fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p1', '--out', predOut, '--', '--base', 'main']).status).toBe(0);
      fx.completeDispatchedPass(predOut);
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [] });
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'TASK-RESUME-PIN', base: 'main' }).ok).toBe(true);
      fx.git('checkout', '-qb', 'feat/resume-pin-v2');
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'TASK-RESUME-PIN', fromBranch: 'feat/resume-pin-v1', toBranch: 'feat/resume-pin-v2', base: 'main' }).ok).toBe(true);
      fx.commitFile('src/rp.ts', 'export const rp = 2;\n', 'fix: rp2');

      const succOut = path.join(fx.state, 'runs', 'rp-succ-p2');
      const dpSucc = fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p2', '--out', succOut, '--', '--base', 'main']);
      expect(dpSucc.status, String(dpSucc.stderr)).toBe(0);
      const manifestPath = path.join(succOut, 'pass-manifest.json');
      const mf = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      expect(mf.continuity_bounded_diff).toBe(true);
      // Clear plan_lines completely to prove pinning uses explicit continuity_bounded_diff, not string matching on plan_lines
      mf.plan_lines = [];
      const targetReader = mf.readers.find((r: any) => r.stage === 'specialists' || r.stage === 'first');
      expect(targetReader).toBeDefined();
      const origBoundHead = mf.bound_head;
      const origBoundTree = mf.bound_tree;
      const ledgerBefore = fs.readFileSync(mf.ledger, 'utf8');

      // 3a. Missing bound_head/bound_tree on continuity-bounded manifest MUST fail closed on resume
      delete mf.bound_head;
      fs.writeFileSync(manifestPath, JSON.stringify(mf, null, 2) + '\n');
      const resMissing = fx.run('gstack-review-dispatch', ['resume', '--manifest', manifestPath, '--reader', targetReader.reader]);
      expect(resMissing.status).not.toBe(0);
      expect(String(resMissing.stderr)).toContain('missing bound_head/bound_tree');
      expect(fs.readFileSync(mf.ledger, 'utf8')).toBe(ledgerBefore);

      // Restore bound_head/bound_tree (with plan_lines still empty)
      mf.bound_head = origBoundHead;
      mf.bound_tree = origBoundTree;
      fs.writeFileSync(manifestPath, JSON.stringify(mf, null, 2) + '\n');

      // 3b. Untracked file (dirty worktree) MUST fail closed on resume without mutating ledger
      fs.writeFileSync(path.join(fx.dir, 'untracked-resume.ts'), 'export const u = 1;\n');
      const resDirty = fx.run('gstack-review-dispatch', ['resume', '--manifest', manifestPath, '--reader', targetReader.reader]);
      expect(resDirty.status).not.toBe(0);
      expect(String(resDirty.stderr)).toContain('continuity-bounded revision moved during resume pre-render');
      expect(fs.readFileSync(mf.ledger, 'utf8')).toBe(ledgerBefore);
      fs.unlinkSync(path.join(fx.dir, 'untracked-resume.ts'));

      // 3c. HEAD commit drift MUST fail closed on resume (even with plan_lines empty)
      fx.commitFile('src/rp.ts', 'export const rp = 3;\n', 'fix: drifted head before resume');
      const resMoved = fx.run('gstack-review-dispatch', ['resume', '--manifest', manifestPath, '--reader', targetReader.reader]);
      expect(resMoved.status).not.toBe(0);
      expect(fs.readFileSync(mf.ledger, 'utf8')).toBe(ledgerBefore);
    }

    // 4. recordDispatchedRound atomic expectedHead/expectedTree guard leaves zero orphaned rounds or stops on drift, and clears stale retry diff_base
    {
      const fx = makeFixture('feat/atomic-admit-v1');
      fx.commitFile('src/at.ts', 'export const at = 1;\n', 'feat: at1');
      const head1 = fx.head();
      const tree1 = fx.tree();
      const mb = fx.git('merge-base', 'main', 'HEAD');
      fx.commitFile('src/at.ts', 'export const at = 2;\n', 'feat: at2');
      const outA = path.join(fx.state, 'runs', 'atomic-drift');
      // 4a. Stale expectedHead -> refused transiently with 0 rounds and 0 stops written
      const driftRes = recordDispatchedRound(fx.dir, fx.env, {
        out: outA, passId: 'p1', ledger: path.join(outA, 'review-ledger.jsonl'), merged: path.join(outA, 'merged.jsonl'),
        base: 'main', diffBase: mb, readerDiffBases: [mb], expectedHead: head1, expectedTree: tree1, expectedMergeBase: mb, nextStep: 'full',
      });
      expect(driftRes.ok).toBe(false);
      expect(driftRes.gate.transientRefusal).toBe(true);
      expect(driftRes.gate.reason).toContain('continuity-bounded revision moved during dispatch admission');
      const sumAfterDrift = readBranchRoundSummary(fx.dir, fx.env, { base: 'main' })!;
      expect(sumAfterDrift.rounds).toBe(0);
      expect(sumAfterDrift.records).toHaveLength(0);
      expect(sumAfterDrift.stops).toHaveLength(0);

      // 4b. Dirty worktree with matching HEAD -> also refused with 0 rounds written
      const head2 = fx.head();
      const tree2 = fx.tree();
      fs.writeFileSync(path.join(fx.dir, 'src/at.ts'), 'export const at = 999;\n');
      const dirtyRes = recordDispatchedRound(fx.dir, fx.env, {
        out: outA, passId: 'p1', ledger: path.join(outA, 'review-ledger.jsonl'), merged: path.join(outA, 'merged.jsonl'),
        base: 'main', diffBase: mb, readerDiffBases: [mb], expectedHead: head2, expectedTree: tree2, expectedMergeBase: mb, nextStep: 'full',
      });
      expect(dirtyRes.ok).toBe(false);
      expect(dirtyRes.gate.transientRefusal).toBe(true);
      expect(readBranchRoundSummary(fx.dir, fx.env, { base: 'main' })!.records).toHaveLength(0);
      fx.git('checkout', '--', 'src/at.ts');

      // 4c. Matching clean HEAD/tree/merge-base succeeds and persists diff_base + reader_diff_bases; retry-incomplete clears stale diff_base if omitted
      const okRes = recordDispatchedRound(fx.dir, fx.env, {
        out: outA, passId: 'p1', ledger: path.join(outA, 'review-ledger.jsonl'), merged: path.join(outA, 'merged.jsonl'),
        base: 'main', diffBase: mb, readerDiffBases: [mb], expectedHead: head2, expectedTree: tree2, expectedMergeBase: mb, nextStep: 'full',
      });
      expect(okRes.ok).toBe(true);
      if (okRes.ok) {
        expect(okRes.round?.diff_base).toBe(mb);
        expect(okRes.round?.reader_diff_bases).toEqual([mb]);
      }
      fs.mkdirSync(outA, { recursive: true });
      fs.writeFileSync(path.join(outA, 'pass-manifest.json'), JSON.stringify({ readers: [{ stage: 'specialists', state: 'failed' }] }) + '\n');
      const outB = path.join(fx.state, 'runs', 'atomic-retry');
      const retryRes = recordDispatchedRound(fx.dir, fx.env, {
        out: outB, passId: 'p1-retry', ledger: path.join(outB, 'review-ledger.jsonl'), merged: path.join(outB, 'merged.jsonl'),
        base: 'main', nextStep: 'full',
      });
      expect(retryRes.ok).toBe(true);
      if (retryRes.ok) {
        expect(retryRes.gate.mode).toBe('retry-incomplete');
        expect(retryRes.round?.diff_base).toBeUndefined();
        expect(retryRes.round?.reader_diff_bases).toBeUndefined();
      }
    }

    // 5. Direct predecessorReviewCoversMergeBase unit matrix + end-to-end receipt & narrowed range_base/fix_base fail-closed
    {
      const fx = makeFixture('feat/cov-matrix-v1');
      fx.commitFile('src/cm.ts', 'export const cm = 1;\n', 'feat: cm1');
      const c1 = fx.head();
      fx.commitFile('src/cm.ts', 'export const cm = 2;\n', 'feat: cm2');
      const head = fx.head();
      const tree = fx.tree();
      const mb = fx.git('merge-base', 'main', 'HEAD');
      const resolveMb = (b: string, h: string) => fx.git('merge-base', b, h);
      const snap = { head, tree, merge_base: mb };
      const bid = createHash('sha256').update('feat/cov-matrix-v1').digest('hex');
      const logAbs = path.join(fx.state, 'projects', branchRoundsPath(fx.dir, fx.env).slug, 'feat-cov-matrix-v1-reviews.jsonl');

      // 5a. dispatch source without completed_at, review-log row, or verified completed reader ledger fails closed; with all three passes
      const seededCov = fx.seedDispatchedRound('main', 'p1');
      const seededLedger = path.join(seededCov.out, 'review-ledger.jsonl');
      const seededMerged = path.join(seededCov.out, 'merged.jsonl');
      const completedAt = new Date().toISOString();
      expect(predecessorReviewCoversMergeBase(fx.dir, fx.env, fx.state, logAbs, bid, snap, {
        source: 'dispatch', head, tree, base: 'main', diff_base: mb, reader_diff_bases: [mb], out: seededCov.out, ledger: seededLedger, merged: seededMerged, round_kind: 'full',
      }, resolveMb)).toBe(false);
      expect(predecessorReviewCoversMergeBase(fx.dir, fx.env, fx.state, logAbs, bid, snap, {
        source: 'dispatch', head, tree, base: 'main', diff_base: mb, reader_diff_bases: [mb], completed_at: completedAt, out: seededCov.out, ledger: seededLedger, merged: seededMerged, round_kind: 'full',
      }, resolveMb)).toBe(false);
      fx.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', diff_base: mb, findings: [] });
      // Missing/nonexistent external out + ledger MUST fail closed (cannot certify narrowing without verified completed reader ledger)
      expect(predecessorReviewCoversMergeBase(fx.dir, fx.env, fx.state, logAbs, bid, snap, {
        source: 'dispatch', head, tree, base: 'main', diff_base: mb, reader_diff_bases: [mb], completed_at: completedAt, out: '/nonexistent/outside-state', round_kind: 'full',
      }, resolveMb)).toBe(false);
      // With verified completed reader ledger + completed_at + verified review-log row -> passes!
      expect(predecessorReviewCoversMergeBase(fx.dir, fx.env, fx.state, logAbs, bid, snap, {
        source: 'dispatch', head, tree, base: 'main', diff_base: mb, reader_diff_bases: [mb], completed_at: completedAt, out: seededCov.out, ledger: seededLedger, merged: seededMerged, round_kind: 'full',
      }, resolveMb)).toBe(true);
      fs.unlinkSync(logAbs);
      // Missing diff_base, narrowed diff_base, missing/empty/narrowed reader_diff_bases all fail closed
      expect(predecessorReviewCoversMergeBase(fx.dir, fx.env, fx.state, logAbs, bid, snap, {
        source: 'dispatch', head, tree, base: 'main', reader_diff_bases: [mb], round_kind: 'full',
      }, resolveMb)).toBe(false);
      expect(predecessorReviewCoversMergeBase(fx.dir, fx.env, fx.state, logAbs, bid, snap, {
        source: 'dispatch', head, tree, base: 'main', diff_base: c1, reader_diff_bases: [mb], round_kind: 'full',
      }, resolveMb)).toBe(false);
      expect(predecessorReviewCoversMergeBase(fx.dir, fx.env, fx.state, logAbs, bid, snap, {
        source: 'dispatch', head, tree, base: 'main', diff_base: mb, round_kind: 'full',
      }, resolveMb)).toBe(false);
      expect(predecessorReviewCoversMergeBase(fx.dir, fx.env, fx.state, logAbs, bid, snap, {
        source: 'dispatch', head, tree, base: 'main', diff_base: mb, reader_diff_bases: [], round_kind: 'full',
      }, resolveMb)).toBe(false);
      expect(predecessorReviewCoversMergeBase(fx.dir, fx.env, fx.state, logAbs, bid, snap, {
        source: 'dispatch', head, tree, base: 'main', diff_base: mb, reader_diff_bases: [mb, c1], round_kind: 'full',
      }, resolveMb)).toBe(false);

      // 5b. receipt source ALWAYS fails closed (no diff_base proof)
      expect(predecessorReviewCoversMergeBase(fx.dir, fx.env, fx.state, logAbs, bid, snap, {
        source: 'receipt', head, tree, base: 'main', round_kind: 'full',
      }, resolveMb)).toBe(false);

      // 5c. review-log source with narrowed range_base or fix_base fails closed even when base === 'main'
      fx.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', range_base: c1, findings: [] });
      expect(predecessorReviewCoversMergeBase(fx.dir, fx.env, fx.state, logAbs, bid, snap, {
        source: 'review-log', head, tree, base: 'main', round_kind: 'full',
      }, resolveMb)).toBe(false);
      // End-to-end: narrowed range_base on review-log predecessor refuses narrowing
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'TASK-RANGE-BASE', base: 'main' }).ok).toBe(true);
      fx.git('checkout', '-qb', 'feat/cov-matrix-v2');
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'TASK-RANGE-BASE', fromBranch: 'feat/cov-matrix-v1', toBranch: 'feat/cov-matrix-v2', base: 'main' }).ok).toBe(true);
      fx.commitFile('src/cm.ts', 'export const cm = 3;\n', 'fix: cm3');
      const evRange = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
      expect(evRange.carried_history?.latest_review_covers_merge_base).toBe(false);
      expect(evRange.decision.review_action).toBe('full_review_required');

      // 5d. review-log source with narrowed fix_base or malformed JSON line fails closed
      const fxFix = makeFixture('feat/fix-base-v1');
      fxFix.commitFile('src/fb.ts', 'export const fb = 1;\n', 'feat: fb1');
      const fbc1 = fxFix.head();
      fxFix.commitFile('src/fb.ts', 'export const fb = 2;\n', 'feat: fb2');
      const fbHead = fxFix.head();
      const fbTree = fxFix.tree();
      const fbMb = fxFix.git('merge-base', 'main', 'HEAD');
      const fbBid = createHash('sha256').update('feat/fix-base-v1').digest('hex');
      const fbLogAbs = path.join(fxFix.state, 'projects', branchRoundsPath(fxFix.dir, fxFix.env).slug, 'feat-fix-base-v1-reviews.jsonl');
      fs.mkdirSync(path.dirname(fbLogAbs), { recursive: true });
      fs.writeFileSync(fbLogAbs, JSON.stringify({
        skill: 'review', via: 'ship', timestamp: new Date().toISOString(), completed: true, dirty: false,
        status: 'clean', converged: true, base: 'main', fix_base: fbc1, commit: fbHead.slice(0, 7), commit_full: fbHead,
        tree: fbTree, wtree: fbTree, findings: [],
        review_binding: { state: 'verified', start_wtree: fbTree, end_wtree: fbTree, branch_id: fbBid },
      }) + '\n');
      expect(predecessorReviewCoversMergeBase(fxFix.dir, fxFix.env, fxFix.state, fbLogAbs, fbBid, { head: fbHead, tree: fbTree, merge_base: fbMb }, {
        source: 'review-log', head: fbHead, tree: fbTree, base: 'main', round_kind: 'full',
      }, (b, h) => fxFix.git('merge-base', b, h))).toBe(false);
      // Even a clean review-log-only row carrying base + diff_base fails closed (must be dispatch-recorded)
      fs.unlinkSync(fbLogAbs);
      fxFix.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', diff_base: fbMb, findings: [] });
      expect(predecessorReviewCoversMergeBase(fxFix.dir, fxFix.env, fxFix.state, fbLogAbs, fbBid, { head: fbHead, tree: fbTree, merge_base: fbMb }, {
        source: 'review-log', head: fbHead, tree: fbTree, base: 'main', round_kind: 'full',
      }, (b, h) => fxFix.git('merge-base', b, h))).toBe(false);
    }
  }, 180_000);

  test('Case 10j: exact merge-base equality (strict ancestor revert fail-closed), review-log-only fail-closed, pass() resume pin + bound_merge_base + base-tip drift, retry base refresh, and explicit-ledger cleanup', () => {
    // 1. Strict ancestor C0 < snap.merge_base (M1) MUST fail closed when predecessor reverts C0..M1 and is reviewed against release (C0)
    {
      const fx = makeFixture('feat/strict-anc-seed');
      fx.git('checkout', '-q', 'main');
      fx.commitFile('src/validator.ts', 'export const valid = (x: string) => x.length > 0;\n', 'feat: baseline C0');
      fx.git('push', '-q', 'origin', 'main');
      const c0 = fx.head();
      fx.git('branch', 'release', 'main');
      fx.git('push', '-q', 'origin', 'release');
      fx.commitFile('src/validator.ts', 'export const valid = (x: string) => x.length > 0 && !x.includes("..");\n', 'fix: security check M1');
      fx.git('push', '-q', 'origin', 'main');
      const m1 = fx.head();
      expect(m1).not.toBe(c0);

      fx.git('checkout', '-qb', 'feat/strict-anc-v1');
      // Revert M1 back to C0 (so diff C0..H1 omits src/validator.ts completely) + add benign util
      fx.commitFile('src/validator.ts', 'export const valid = (x: string) => x.length > 0;\n', 'chore: revert validator');
      fx.commitFile('src/util.ts', 'export const util = 1;\n', 'feat: util');
      const predOut = path.join(mkTmp('cbc-strict-anc-'), 'p1');
      const dpPred = fx.run('gstack-review-dispatch', ['pass', '--base', 'release', '--pass', 'p1', '--out', predOut, '--', '--base', 'release']);
      expect(dpPred.status, String(dpPred.stderr)).toBe(0);
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [] });
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');

      const h1 = fx.head();
      const t1 = fx.tree();
      const bid = createHash('sha256').update('feat/strict-anc-v1').digest('hex');
      const logAbs = branchRoundsPath(fx.dir, fx.env).reviewLog;
      // Direct check: strict ancestor C0 < M1 returns false
      expect(predecessorReviewCoversMergeBase(fx.dir, fx.env, fx.state, logAbs, bid, { head: h1, tree: t1, merge_base: m1 }, {
        source: 'dispatch', head: h1, tree: t1, base: 'release', diff_base: c0, reader_diff_bases: [c0], round_kind: 'full',
      }, (b, h) => fx.git('merge-base', b, h))).toBe(false);
      // Even if lastFix.base were 'main', strict ancestor diff_base=c0 still returns false
      expect(predecessorReviewCoversMergeBase(fx.dir, fx.env, fx.state, logAbs, bid, { head: h1, tree: t1, merge_base: m1 }, {
        source: 'dispatch', head: h1, tree: t1, base: 'main', diff_base: c0, reader_diff_bases: [c0], round_kind: 'full',
      }, (b, h) => fx.git('merge-base', b, h))).toBe(false);

      // End-to-end: snapshot against main (M1), transition to v2, 1-line edit to util.ts -> MUST require full review
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'TASK-STRICT-ANC', base: 'main' }).ok).toBe(true);
      fx.git('checkout', '-qb', 'feat/strict-anc-v2');
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'TASK-STRICT-ANC', fromBranch: 'feat/strict-anc-v1', toBranch: 'feat/strict-anc-v2', base: 'main' }).ok).toBe(true);
      fx.commitFile('src/util.ts', 'export const util = 2;\n', 'fix: util 2');
      const ev = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
      expect(ev.carried_history?.latest_review_covers_merge_base).toBe(false);
      expect(ev.decision.review_action).toBe('full_review_required');
      expect(ev.decision.verified_diff_base).toBeUndefined();
      const pl = fx.run('gstack-review-plan', ['--base', 'main', '--json']);
      expect(pl.status, String(pl.stderr)).toBe(0);
      expect(JSON.parse(String(pl.stdout)).continuity_bounded_diff).toBe(false);
    }

    // 2. review-log-only predecessor (no dispatch round, caller-supplied base + diff_base) MUST fail closed end-to-end
    {
      const fx = makeFixture('feat/revlog-only-v1');
      fx.commitFile('src/a.ts', 'export const a = 1;\n', 'feat: a1');
      fx.commitFile('src/a.ts', 'export const a = 2;\n', 'feat: a2');
      const mb = fx.git('merge-base', 'main', 'HEAD');
      fx.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', diff_base: mb, findings: [] });
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'TASK-REVLOG-ONLY', base: 'main' }).ok).toBe(true);
      fx.git('checkout', '-qb', 'feat/revlog-only-v2');
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'TASK-REVLOG-ONLY', fromBranch: 'feat/revlog-only-v1', toBranch: 'feat/revlog-only-v2', base: 'main' }).ok).toBe(true);
      fx.commitFile('src/a.ts', 'export const a = 3;\n', 'fix: a3');
      const ev = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
      expect(ev.carried_history?.latest_review_covers_merge_base).toBe(false);
      expect(ev.decision.review_action).toBe('full_review_required');
      expect(ev.decision.verified_diff_base).toBeUndefined();
      const pl = fx.run('gstack-review-plan', ['--base', 'main', '--json']);
      expect(pl.status, String(pl.stderr)).toBe(0);
      expect(JSON.parse(String(pl.stdout)).continuity_bounded_diff).toBe(false);
    }

    // 3. pass() manifest resume + checkManifestGate dirty-tree refusal + bound_merge_base & origin/main tip drift refusal
    {
      const fx = makeFixture('feat/pass-resume-pin-v1');
      fx.commitFile('src/app.ts', 'export const app = 1;\n', 'feat: app1');
      const predOut = path.join(mkTmp('cbc-prp-pred-'), 'p1');
      expect(fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p1', '--out', predOut, '--', '--base', 'main']).status).toBe(0);
      fx.completeDispatchedPass(predOut);
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [] });
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'TASK-PRP', base: 'main' }).ok).toBe(true);
      fx.git('checkout', '-qb', 'feat/pass-resume-pin-v2');
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'TASK-PRP', fromBranch: 'feat/pass-resume-pin-v1', toBranch: 'feat/pass-resume-pin-v2', base: 'main' }).ok).toBe(true);
      fx.commitFile('src/app.ts', 'export const app = 2;\n', 'fix: app2');
      const mb = fx.git('merge-base', 'main', 'HEAD');

      const succOut = path.join(mkTmp('cbc-prp-succ-'), 'p2');
      const dpSucc = fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p2', '--out', succOut, '--', '--base', 'main']);
      expect(dpSucc.status, String(dpSucc.stderr)).toBe(0);
      const manifestPath = path.join(succOut, 'pass-manifest.json');
      const mf = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      expect(mf.continuity_bounded_diff).toBe(true);
      expect(mf.bound_merge_base).toBe(mb);

      // 3a. Clean pass resume succeeds
      const cleanResume = fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p2', '--out', succOut, '--', '--base', 'main']);
      expect(cleanResume.status, String(cleanResume.stderr)).toBe(0);
      expect(String(cleanResume.stdout)).toContain('resumed');

      // 3b. Dirty working tree (tracked edit + untracked gate path) refuses BOTH pass() resume and checkManifestGate()
      fs.writeFileSync(path.join(fx.dir, 'src/app.ts'), 'export const app = 999;\n');
      fs.mkdirSync(path.join(fx.dir, '.github/workflows'), { recursive: true });
      fs.writeFileSync(path.join(fx.dir, '.github/workflows/evil.yml'), 'name: evil\n');
      const dirtyPass = fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p2', '--out', succOut, '--', '--base', 'main']);
      expect(dirtyPass.status).not.toBe(0);
      expect(String(dirtyPass.stderr)).toContain('continuity-bounded revision moved during pass resume');
      const gateDirty = evaluateDispatchGate(fx.dir, fx.env, { kind: 'pass', out: succOut, passId: 'p2', manifestPath, base: 'main' })!;
      expect(gateDirty.allowed).toBe(false);
      expect(gateDirty.transientRefusal).toBe(true);
      expect(gateDirty.reason).toContain('requires a clean pinned working tree');

      // Restore clean tree; mismatched --base on pass resume also refuses
      fx.git('checkout', '--', 'src/app.ts');
      fs.rmSync(path.join(fx.dir, '.github'), { recursive: true, force: true });
      const wrongBaseResume = fx.run('gstack-review-dispatch', ['pass', '--base', 'other', '--pass', 'p2', '--out', succOut, '--', '--base', 'other']);
      expect(wrongBaseResume.status).not.toBe(0);
      expect(String(wrongBaseResume.stderr)).toContain('manifest base mismatch on pass resume');

      // 3c. Advancing origin/main (base tip moves while merge-base(main, HEAD) remains mb) refuses pass resume, stage, and resume
      fx.git('checkout', '-q', 'main');
      fx.commitFile('README.md', '# moved main tip\n', 'chore: advance main tip');
      fx.git('push', '-q', 'origin', 'main');
      fx.git('checkout', '-q', 'feat/pass-resume-pin-v2');
      const baseDriftPass = fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p2', '--out', succOut, '--', '--base', 'main']);
      expect(baseDriftPass.status).not.toBe(0);
      expect(String(baseDriftPass.stderr)).toContain('continuity-bounded revision moved during pass resume');
      const targetReader = mf.readers.find((r: any) => r.stage === 'specialists' || r.stage === 'first');
      const baseDriftResume = fx.run('gstack-review-dispatch', ['resume', '--manifest', manifestPath, '--reader', targetReader.reader]);
      expect(baseDriftResume.status).not.toBe(0);
      expect(String(baseDriftResume.stderr)).toContain('continuity-bounded revision moved during resume pre-render');
    }

    // 4. retry-incomplete refreshes existing.base alongside diff_base/reader_diff_bases when opts.base changes
    {
      const fx = makeFixture('feat/retry-base-v1');
      fx.git('branch', 'release', 'main');
      fx.git('push', '-q', 'origin', 'release');
      fx.git('checkout', '-q', 'main');
      fx.commitFile('src/m.ts', 'export const m = 1;\n', 'feat: main advance');
      fx.git('push', '-q', 'origin', 'main');
      fx.git('checkout', '-qb', 'feat/retry-base-run');
      fx.commitFile('src/r.ts', 'export const r = 1;\n', 'feat: r1');
      const mbRel = fx.git('merge-base', 'release', 'HEAD');
      const mbMain = fx.git('merge-base', 'main', 'HEAD');
      expect(mbRel).not.toBe(mbMain);

      const out1 = mkTmp('cbc-rb-1-');
      const r1 = recordDispatchedRound(fx.dir, fx.env, {
        out: out1, passId: 'p1', ledger: path.join(out1, 'review-ledger.jsonl'), merged: path.join(out1, 'merged.jsonl'),
        base: 'release', diffBase: mbRel, readerDiffBases: [mbRel], nextStep: 'full',
      });
      expect(r1.ok).toBe(true);
      fs.writeFileSync(path.join(out1, 'pass-manifest.json'), JSON.stringify({ readers: [{ stage: 'specialists', state: 'failed' }] }) + '\n');
      const out2 = mkTmp('cbc-rb-2-');
      const r2 = recordDispatchedRound(fx.dir, fx.env, {
        out: out2, passId: 'p1-retry', ledger: path.join(out2, 'review-ledger.jsonl'), merged: path.join(out2, 'merged.jsonl'),
        base: 'main', diffBase: mbMain, readerDiffBases: [mbMain], nextStep: 'full',
      });
      expect(r2.ok).toBe(true);
      if (r2.ok) {
        expect(r2.gate.mode).toBe('retry-incomplete');
        expect(r2.round?.base).toBe('main');
        expect(r2.round?.diff_base).toBe(mbMain);
        expect(r2.round?.reader_diff_bases).toEqual([mbMain]);
      }
    }

    // 5. Unadmitted pass with pre-existing --out, explicit --ledger, and pre-existing briefs/ cleans up newly created ledger and preserves prior briefs files
    {
      const fx = makeFixture('feat/cleanup-ledger-v1');
      fx.commitFile('src/cl.ts', 'export const cl = 1;\n', 'feat: cl1');
      const outDir = mkTmp('cbc-cleanup-out-');
      const customLedger = path.join(outDir, 'custom.jsonl');
      const briefsDir = path.join(outDir, 'briefs');
      fs.mkdirSync(briefsDir, { recursive: true });
      const sentinelBrief = path.join(briefsDir, 'preexisting-note.txt');
      fs.writeFileSync(sentinelBrief, 'keep-me\n');
      // Use a nonexistent --learnings-file / invalid --extras? No — trigger a real post-render failure by blocking the branch ledger lock after render?
      // Trigger renderStage failure cleanly via unreadable --extras prompt_file (after renderStage writes specialist briefs + customLedger)
      const extrasPath = path.join(mkTmp('cbc-cleanup-extras-'), 'extras.json');
      fs.writeFileSync(extrasPath, JSON.stringify([{ name: 'missing-extra', prompt_file: path.join(outDir, 'does-not-exist.md') }]) + '\n');
      const badPass = fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p1', '--out', outDir, '--ledger', customLedger, '--extras', extrasPath, '--', '--base', 'main']);
      expect(badPass.status).not.toBe(0);
      expect(fs.existsSync(customLedger)).toBe(false);
      expect(fs.existsSync(path.join(outDir, 'pass-manifest.json'))).toBe(false);
      expect(fs.readFileSync(sentinelBrief, 'utf8')).toBe('keep-me\n');
      expect(fs.readdirSync(briefsDir)).toEqual(['preexisting-note.txt']);
    }
  }, 180_000);
});
