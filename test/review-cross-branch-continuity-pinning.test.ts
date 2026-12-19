/**
 * Cross-branch review continuity — revision pinning, render base & rollback invariants (Cases 10k-10m).
 * Spawns 'bin/gstack-review-dispatch', 'bin/gstack-review-plan', and 'bin/gstack-review-log'.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { branchRoundsPath, evaluateDispatchGate, readBranchRoundSummary, recordDispatchedRound } from '../lib/branch-review-rounds';
import { predecessorReviewCoversMergeBase } from '../lib/branch-review-starts';
import {
  evaluateTaskContinuity,
  recordTaskBranchTransition,
  recordTaskHold,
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

describe.skipIf(process.platform === 'win32')('cross-branch review continuity — pinning', () => {
  test('Case 10k: unified verifyContinuityRevisionPin (render, checkManifestGate, recordDispatchedRound, ignore=all dirty submodule, base-tip drift, stripped bound_*, diffBase===HEAD, resume alreadyBound), dual dispatch+review-log proof, and ledger truncation rollback', () => {
    // 1. Unlogged/unjudged dispatch round promoted to clean by inspectDispatchRound MUST fail closed (no verified review-log row)
    {
      const fx = makeFixture('feat/unlogged-promo-v1');
      fx.commitFile('src/u.ts', 'export const u = 1;\n', 'feat: u1');
      const predOut = path.join(mkTmp('cbc-unlogged-pred-'), 'p1');
      const dpPred = fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p1', '--out', predOut, '--', '--base', 'main']);
      expect(dpPred.status, String(dpPred.stderr)).toBe(0);
      // Mark all non-voice readers collected & leave merged.jsonl empty (WITHOUT logging any verified review-log row!)
      const predMfPath = path.join(predOut, 'pass-manifest.json');
      const predMf = JSON.parse(fs.readFileSync(predMfPath, 'utf8'));
      for (const r of predMf.readers) if (r.stage !== 'voices') r.state = 'collected';
      fs.writeFileSync(predMfPath, JSON.stringify(predMf, null, 2) + '\n');
      fs.writeFileSync(path.join(predOut, 'merged.jsonl'), '');
      // inspectDispatchRound promotes status to clean in memory, yet completed_at is absent and review-log is missing -> MUST refuse narrowing!
      const sumPred = readBranchRoundSummary(fx.dir, fx.env, { base: 'main' })!;
      expect(sumPred.records.some(r => r.source === 'dispatch' && r.status === 'clean' && !r.completed_at)).toBe(true);
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'TASK-UNLOGGED', base: 'main' }).ok).toBe(true);
      fx.git('checkout', '-qb', 'feat/unlogged-promo-v2');
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'TASK-UNLOGGED', fromBranch: 'feat/unlogged-promo-v1', toBranch: 'feat/unlogged-promo-v2', base: 'main' }).ok).toBe(true);
      fx.commitFile('src/u.ts', 'export const u = 2;\n', 'fix: u2');
      const ev = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
      expect(ev.carried_history?.latest_review_covers_merge_base).toBe(false);
      expect(ev.decision.review_action).toBe('full_review_required');
      expect(ev.decision.verified_diff_base).toBeUndefined();
      const pl = fx.run('gstack-review-plan', ['--base', 'main', '--json']);
      expect(pl.status, String(pl.stderr)).toBe(0);
      expect(JSON.parse(String(pl.stdout)).continuity_bounded_diff).toBe(false);
    }

    // 2. Dual-proof review-log edge controls: unconverged clean row, later failed row on same commit, and ruled_certifiable issues_found row
    {
      const fx = makeFixture('feat/dual-log-v1');
      fx.commitFile('src/d.ts', 'export const d = 1;\n', 'feat: d1');
      const head = fx.head();
      const tree = fx.tree();
      const mb = fx.git('merge-base', 'main', 'HEAD');
      const bid = createHash('sha256').update('feat/dual-log-v1').digest('hex');
      const logAbs = branchRoundsPath(fx.dir, fx.env).reviewLog;
      const snap = { head, tree, merge_base: mb };
      const resolveMb = (b: string, h: string) => fx.git('merge-base', b, h);
      const dispRound = {
        source: 'dispatch', head, tree, base: 'main', diff_base: mb, reader_diff_bases: [mb],
        completed_at: new Date().toISOString(), round_kind: 'full',
      };
      // 2a. Clean row with converged=false fails closed
      fx.logReview({ pass: 1, status: 'clean', converged: false, base: 'main', diff_base: mb, findings: [] });
      expect(predecessorReviewCoversMergeBase(fx.dir, fx.env, fx.state, logAbs, bid, snap, dispRound, resolveMb)).toBe(false);
      // 2b. Valid clean row followed by later failed row on same commit/tree fails closed
      fs.unlinkSync(logAbs);
      fx.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', diff_base: mb, findings: [] });
      expect(predecessorReviewCoversMergeBase(fx.dir, fx.env, fx.state, logAbs, bid, snap, dispRound, resolveMb)).toBe(true);
      fx.logReview({ pass: 2, status: 'issues_found', converged: false, gate: 'fail', base: 'main', diff_base: mb, findings: [] });
      expect(predecessorReviewCoversMergeBase(fx.dir, fx.env, fx.state, logAbs, bid, snap, dispRound, resolveMb)).toBe(false);
      // 2c. Strict-clean-only narrowing: issues_found row (even with ruled_certifiable: true) fails closed for diff narrowing
      fs.unlinkSync(logAbs);
      fx.logReview({
        pass: 1, status: 'issues_found', converged: false, base: 'main', diff_base: mb,
        findings: [{ fingerprint: 'src/d.ts:1:ruled', severity: 'CRITICAL', blocking: true, action: 'open' }],
      });
      expect(predecessorReviewCoversMergeBase(fx.dir, fx.env, fx.state, logAbs, bid, snap, { ...dispRound, status: 'issues_found', ruled_certifiable: true }, resolveMb)).toBe(false);
      expect(predecessorReviewCoversMergeBase(fx.dir, fx.env, fx.state, logAbs, bid, snap, dispRound, resolveMb)).toBe(false);
    }

    // 3. Unified pin enforcement across checkManifestGate, recordDispatchedRound, gstack-review-dispatch render, and resumeStage(alreadyBound)
    //    covering stripped bound_*, diff_base === bound_head, origin/main tip drift, dirty ignore=all submodule, and zero cap-refusal stop poisoning
    {
      const fx = makeFixture('feat/pin-unify-v1');
      // Add an ignore=all submodule on main so it exists across both predecessor and successor
      const subSrc = mkTmp('cbc-submod-');
      spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: subSrc, timeout: 15_000 });
      spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: subSrc, timeout: 15_000 });
      spawnSync('git', ['config', 'user.name', 'Test Author'], { cwd: subSrc, timeout: 15_000 });
      fs.writeFileSync(path.join(subSrc, 'lib.txt'), 'v1\n');
      spawnSync('git', ['add', '.'], { cwd: subSrc, timeout: 15_000 });
      spawnSync('git', ['commit', '-qm', 'init sub'], { cwd: subSrc, timeout: 15_000 });

      fx.git('checkout', '-q', 'main');
      fx.git('-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', subSrc, 'vendor/sub');
      fx.git('config', '-f', '.gitmodules', 'submodule.vendor/sub.ignore', 'all');
      fx.git('add', '.gitmodules', 'vendor/sub');
      fx.git('commit', '-qm', 'chore: add ignore=all submodule');
      fx.git('push', '-q', 'origin', 'main');
      fx.git('checkout', '-qb', 'feat/pin-unify-real');
      fx.commitFile('src/u.ts', 'export const u = 1;\n', 'feat: u1');
      const predOut = path.join(mkTmp('cbc-pin-pred-'), 'p1');
      expect(fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p1', '--out', predOut, '--', '--base', 'main']).status).toBe(0);
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [] });
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
      const snapHead = fx.head();
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'TASK-PIN-UNIFY', base: 'main' }).ok).toBe(true);
      fx.git('checkout', '-qb', 'feat/pin-unify-v2');
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'TASK-PIN-UNIFY', fromBranch: 'feat/pin-unify-real', toBranch: 'feat/pin-unify-v2', base: 'main' }).ok).toBe(true);
      fx.commitFile('src/u.ts', 'export const u = 2;\n', 'fix: u2');
      const h2 = fx.head();
      const t2 = fx.tree();
      const mb = fx.git('merge-base', 'main', 'HEAD');

      const succOut = path.join(mkTmp('cbc-pin-succ-'), 'p2');
      const dpSucc = fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p2', '--out', succOut, '--', '--base', 'main']);
      expect(dpSucc.status, String(dpSucc.stderr)).toBe(0);
      const mfPath = path.join(succOut, 'pass-manifest.json');
      const origMfRaw = fs.readFileSync(mfPath, 'utf8');
      const origMf = JSON.parse(origMfRaw);
      const targetReader = origMf.readers.find((r: any) => r.stage === 'specialists' || r.stage === 'first');
      const restoreMf = () => fs.writeFileSync(mfPath, origMfRaw);
      const stopCount = () => readBranchRoundSummary(fx.dir, fx.env, { base: 'main' })!.stops.length;

      // 3a. Stripped bound_merge_base fails closed in checkManifestGate + render + zero stops recorded
      const strippedMf = { ...origMf };
      delete strippedMf.bound_merge_base;
      fs.writeFileSync(mfPath, JSON.stringify(strippedMf, null, 2) + '\n');
      const gStripped = evaluateDispatchGate(fx.dir, fx.env, { kind: 'render', out: succOut, manifestPath: mfPath, role: 'specialist', base: 'main' })!;
      expect(gStripped.allowed).toBe(false);
      expect(gStripped.transientRefusal).toBe(true);
      const rStripped = fx.run('gstack-review-dispatch', ['render', '--role', 'specialist', '--name', 'security', '--diff-base', snapHead, '--out', succOut, '--base', 'main']);
      expect(rStripped.status).not.toBe(0);
      expect(stopCount()).toBe(0);

      // 3b. Tampered diff_base === bound_head (empty diff) fails closed in checkManifestGate + render + recordDispatchedRound
      fs.writeFileSync(mfPath, JSON.stringify({ ...origMf, diff_base: h2 }, null, 2) + '\n');
      expect(evaluateDispatchGate(fx.dir, fx.env, { kind: 'render', out: succOut, manifestPath: mfPath, role: 'specialist', base: 'main' })!.allowed).toBe(false);
      expect(fx.run('gstack-review-dispatch', ['render', '--role', 'specialist', '--name', 'security', '--diff-base', h2, '--out', succOut, '--base', 'main']).status).not.toBe(0);
      const sameHeadAdmit = recordDispatchedRound(fx.dir, fx.env, {
        out: mkTmp('cbc-samehead-'), passId: 'p3', ledger: path.join(mkTmp('cbc-samehead-l-'), 'l.jsonl'), merged: path.join(mkTmp('cbc-samehead-m-'), 'm.jsonl'),
        base: 'main', diffBase: h2, readerDiffBases: [h2], expectedHead: h2, expectedTree: t2, expectedMergeBase: mb, nextStep: 'full',
      });
      expect(sameHeadAdmit.ok).toBe(false);
      expect(sameHeadAdmit.gate.transientRefusal).toBe(true);
      expect(stopCount()).toBe(0);
      restoreMf();

      // 3c. Dirty ignore=all submodule fails closed in checkManifestGate, render, recordDispatchedRound, and resumeStage (even on alreadyBound reader!) with 0 stops written
      fs.writeFileSync(path.join(fx.dir, 'vendor/sub/lib.txt'), 'dirty-sub\n');
      const gSub = evaluateDispatchGate(fx.dir, fx.env, { kind: 'render', out: succOut, manifestPath: mfPath, role: 'specialist', base: 'main' })!;
      expect(gSub.allowed).toBe(false);
      expect(gSub.transientRefusal).toBe(true);
      expect(fx.run('gstack-review-dispatch', ['render', '--role', 'specialist', '--name', 'security', '--diff-base', snapHead, '--out', succOut, '--base', 'main']).status).not.toBe(0);
      const subAdmit = recordDispatchedRound(fx.dir, fx.env, {
        out: mkTmp('cbc-subadmit-'), passId: 'p3', ledger: path.join(mkTmp('cbc-subadmit-l-'), 'l.jsonl'), merged: path.join(mkTmp('cbc-subadmit-m-'), 'm.jsonl'),
        base: 'main', diffBase: snapHead, readerDiffBases: [snapHead], expectedHead: h2, expectedTree: t2, expectedMergeBase: mb, nextStep: 'full',
      });
      expect(subAdmit.ok).toBe(false);
      expect(subAdmit.gate.transientRefusal).toBe(true);
      // Mark reader collected (alreadyBound) -> resumeStage MUST STILL fail closed on dirty ignore=all submodule!
      const collectedMf = JSON.parse(origMfRaw);
      for (const r of collectedMf.readers) if (r.reader === targetReader.reader) r.state = 'collected';
      fs.writeFileSync(mfPath, JSON.stringify(collectedMf, null, 2) + '\n');
      const resAlreadyBound = fx.run('gstack-review-dispatch', ['resume', '--manifest', mfPath, '--reader', targetReader.reader]);
      expect(resAlreadyBound.status).not.toBe(0);
      expect(String(resAlreadyBound.stderr)).toContain('continuity-bounded revision moved during resume pre-render');
      expect(stopCount()).toBe(0);
      fs.writeFileSync(path.join(fx.dir, 'vendor/sub/lib.txt'), 'v1\n');
      restoreMf();

      // 3d. origin/main base-tip advance fails closed in checkManifestGate, render, and recordDispatchedRound with 0 stops written
      fx.git('checkout', '-q', 'main');
      fx.commitFile('README.md', '# main advanced tip\n', 'chore: advance main tip');
      fx.git('push', '-q', 'origin', 'main');
      fx.git('checkout', '-q', 'feat/pin-unify-v2');
      const gBase = evaluateDispatchGate(fx.dir, fx.env, { kind: 'render', out: succOut, manifestPath: mfPath, role: 'specialist', base: 'main' })!;
      expect(gBase.allowed).toBe(false);
      expect(gBase.transientRefusal).toBe(true);
      expect(fx.run('gstack-review-dispatch', ['render', '--role', 'specialist', '--name', 'security', '--diff-base', snapHead, '--out', succOut, '--base', 'main']).status).not.toBe(0);
      const baseAdmit = recordDispatchedRound(fx.dir, fx.env, {
        out: mkTmp('cbc-baseadmit-'), passId: 'p3', ledger: path.join(mkTmp('cbc-baseadmit-l-'), 'l.jsonl'), merged: path.join(mkTmp('cbc-baseadmit-m-'), 'm.jsonl'),
        base: 'main', diffBase: snapHead, readerDiffBases: [snapHead], expectedHead: h2, expectedTree: t2, expectedMergeBase: mb, nextStep: 'full',
      });
      expect(baseAdmit.ok).toBe(false);
      expect(baseAdmit.gate.transientRefusal).toBe(true);
      expect(stopCount()).toBe(0);
    }

    // 4. Existing ledger rollback: when pass() aborts mid-render with a pre-existing ledger, scratch-ledger staging leaves preLedger byte-for-byte untouched (no truncateSync, zero leaked rendered/cancelled events)
    {
      const fx = makeFixture('feat/ledger-trunc-v1');
      fx.commitFile('src/lt.ts', 'export const lt = 1;\n', 'feat: lt1');
      const outDir = mkTmp('cbc-trunc-out-');
      const preLedger = path.join(outDir, 'existing.jsonl');
      const preContent = JSON.stringify({ event: 'note', keep: true }) + '\n';
      fs.writeFileSync(preLedger, preContent);
      const extrasPath = path.join(mkTmp('cbc-trunc-extras-'), 'extras.json');
      fs.writeFileSync(extrasPath, JSON.stringify([{ name: 'missing-extra', prompt_file: path.join(outDir, 'no-such-prompt.md') }]) + '\n');
      const res = fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p1', '--out', outDir, '--ledger', preLedger, '--extras', extrasPath, '--', '--base', 'main']);
      expect(res.status).not.toBe(0);
      expect(fs.readFileSync(preLedger, 'utf8')).toBe(preContent);
      expect(fs.existsSync(path.join(outDir, 'pass-manifest.json'))).toBe(false);
    }
  }, 180_000);

  test('Case 10l: derived --findings clean row with noted/fixed items narrows cleanly; ruled_certifiable certifies same-tree but fails closed on changed work; render() checks per-reader r.diff_base for uncovered voices; pass resume normalizes origin/; rollback restores sidecars without truncating shared ledger', () => {
    // 1. E2E gstack-review-log --finish --findings with 1 INFORMATIONAL noted + 1 fixed item -> targeted_diff_review works (no hybrid-row rejection)
    {
      const fx = makeFixture('feat/derived-noted-v1');
      fx.commitFile('src/dn.ts', 'export const dn = 1;\n', 'feat: dn1');
      const predOut = path.join(mkTmp('cbc-dn-pred-'), 'p1');
      expect(fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p1', '--out', predOut, '--', '--base', 'main']).status).toBe(0);
      const findingsPath = path.join(fx.state, 'derived-noted-findings.jsonl');
      fs.writeFileSync(findingsPath, [
        JSON.stringify({ fingerprint: 'src/dn.ts:1:nit', severity: 'INFORMATIONAL', blocking: false, action: 'noted', summary: 'style note' }),
        JSON.stringify({ fingerprint: 'src/dn.ts:1:fixed', severity: 'CRITICAL', blocking: true, action: 'fixed', summary: 'fixed before log' }),
      ].join('\n') + '\n');
      const st = fx.run('gstack-review-log', ['--start', 'review']);
      expect(st.status, String(st.stderr)).toBe(0);
      const payload = {
        skill: 'review',
        timestamp: new Date().toISOString(),
        via: 'ship',
        pass: 1,
        review_scope: 'frozen',
        completed: true,
        converged: true,
        status: 'clean',
        base: 'main',
      };
      const fin = fx.run('gstack-review-log', [JSON.stringify(payload), '--finish', String(st.stdout).trim(), '--findings', findingsPath]);
      expect(fin.status, String(fin.stderr)).toBe(0);
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'TASK-DERIVED-NOTED', base: 'main' }).ok).toBe(true);
      fx.git('checkout', '-qb', 'feat/derived-noted-v2');
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'TASK-DERIVED-NOTED', fromBranch: 'feat/derived-noted-v1', toBranch: 'feat/derived-noted-v2', base: 'main' }).ok).toBe(true);
      fx.commitFile('src/dn.ts', 'export const dn = 2;\n', 'fix: dn2');
      const ev = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
      expect(ev.carried_history?.latest_review_covers_merge_base).toBe(true);
      expect(ev.decision.review_action).toBe('targeted_diff_review');
      expect(ev.decision.verified_diff_base).toBeTruthy();

      // Tampering findings_file breaks SHA-256 -> fails closed cleanly
      fs.appendFileSync(findingsPath, JSON.stringify({ fingerprint: 'src/dn.ts:1:tamper', severity: 'CRITICAL', blocking: true, action: 'open' }) + '\n');
      const evTampered = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
      expect(evTampered.carried_history?.latest_review_covers_merge_base).toBe(false);
      expect(evTampered.decision.review_action).toBe('full_review_required');
    }

    // 2. Real ruled-dispositioned predecessor (gstack-approvals rule):
    //    - same-tree rename certifies latest_certified=true & reuse_prior_review
    //    - changed edit fails closed to full_review_required (strict-clean-only narrowing)
    {
      const fx = makeFixture('feat/ruled-pred-v1');
      fx.commitFile('src/rp.ts', 'export const rp = 1;\n', 'feat: rp1');
      const predOut = path.join(mkTmp('cbc-rp-pred-'), 'p1');
      expect(fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p1', '--out', predOut, '--', '--base', 'main']).status).toBe(0);
      fx.logReview({
        pass: 1, status: 'issues_found', converged: false, base: 'main',
        findings: [{ fingerprint: 'src/rp.ts:1:ruled-note', severity: 'CRITICAL', blocking: true, action: 'open', summary: 'waived by owner' }],
      });
      const ruledHead = fx.head();
      const ruleRes = fx.run('gstack-approvals', [
        'rule', '--finding', 'src/rp.ts:1:ruled-note', '--head', ruledHead,
        '--reason', 'accepted for test', '--words', 'Owner ruled accepted', '--by', 'Test Owner',
      ]);
      expect(ruleRes.status, String(ruleRes.stderr)).toBe(0);
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'TASK-RULED-PRED', base: 'main' }).ok).toBe(true);
      fx.git('checkout', '-qb', 'feat/ruled-pred-v2');
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'TASK-RULED-PRED', fromBranch: 'feat/ruled-pred-v1', toBranch: 'feat/ruled-pred-v2', base: 'main' }).ok).toBe(true);
      // 2a. Same-tree rename: latest_certified=true and reuse_verified_review!
      const evSame = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
      expect(evSame.status).toBe('verified_unchanged');
      expect(evSame.carried_history?.latest_certified).toBe(true);
      expect(evSame.decision.review_action).toBe('reuse_verified_review');
      // 2b. Changed edit after ruled issues_found: fails closed to full_review_required!
      fx.commitFile('src/rp.ts', 'export const rp = 2;\n', 'fix: rp2');
      const evChanged = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
      expect(evChanged.status).toBe('verified_changed');
      expect(evChanged.carried_history?.latest_review_covers_merge_base).toBe(false);
      expect(evChanged.decision.review_action).toBe('full_review_required');
      expect(evChanged.decision.verified_diff_base).toBeUndefined();
    }

    // 3. Uncovered Step 11 voices on continuity-bounded manifest (r.diff_base=mergeBase while m.diff_base=snap.head):
    //    - render --role outside-voice --diff-base <mergeBase> succeeds
    //    - render --role outside-voice --diff-base <snap.head> refuses (cannot drop mergeBase..snap.head)
    //    - pass resume with --base origin/main succeeds when manifest was created with --base main
    //    - stage/resume rollback preserves existing shared ledger lines and restores overwritten briefs/outside-voice.diff
    {
      const fx = makeFixture('feat/voice-render-v1');
      fx.commitFile('src/vr.ts', 'export const vr = 1;\n', 'feat: vr1');
      const predOut = path.join(mkTmp('cbc-vr-pred-'), 'p1');
      expect(fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p1', '--out', predOut, '--', '--base', 'main']).status).toBe(0);
      // Log ONLY Step 9 review (NO Step 11 voices) -> voicesCovered=false -> voice r.diff_base = mergeBase!
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [] });
      const snapHead = fx.head();
      const mb = fx.git('merge-base', 'main', 'HEAD');
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'TASK-VOICE-RENDER', base: 'main' }).ok).toBe(true);
      fx.git('checkout', '-qb', 'feat/voice-render-v2');
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'TASK-VOICE-RENDER', fromBranch: 'feat/voice-render-v1', toBranch: 'feat/voice-render-v2', base: 'main' }).ok).toBe(true);
      fx.commitFile('src/vr.ts', 'export const vr = 2;\n', 'fix: vr2');

      const succOut = path.join(mkTmp('cbc-vr-succ-'), 'p2');
      const dp = fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p2', '--out', succOut, '--', '--base', 'main']);
      expect(dp.status, String(dp.stderr)).toBe(0);
      const mf = JSON.parse(fs.readFileSync(path.join(succOut, 'pass-manifest.json'), 'utf8'));
      expect(mf.continuity_bounded_diff).toBe(true);
      expect(mf.diff_base).toBe(snapHead);
      const adv = mf.readers.find((r: any) => r.role === 'adversarial-native');
      expect(adv?.diff_base).toBe(mb);

      // 3a. render --role adversarial-native and --role outside-voice with full mergeBase SUCCEED
      const rAdvFull = fx.run('gstack-review-dispatch', ['render', '--role', 'adversarial-native', '--diff-base', mb, '--out', succOut, '--base', 'main']);
      expect(rAdvFull.status, String(rAdvFull.stderr)).toBe(0);
      const rOvFull = fx.run('gstack-review-dispatch', ['render', '--role', 'outside-voice', '--diff-base', mb, '--out', succOut, '--base', 'main']);
      expect(rOvFull.status, String(rOvFull.stderr)).toBe(0);
      // 3b. render --role adversarial-native and --role outside-voice with narrowed snapHead REFUSE
      const rAdvNarrow = fx.run('gstack-review-dispatch', ['render', '--role', 'adversarial-native', '--diff-base', snapHead, '--out', succOut, '--base', 'main']);
      expect(rAdvNarrow.status).not.toBe(0);
      expect(String(rAdvNarrow.stderr)).toContain('continuity-bounded manifest diff_base mismatch on render');
      const rOvNarrow = fx.run('gstack-review-dispatch', ['render', '--role', 'outside-voice', '--diff-base', snapHead, '--out', succOut, '--base', 'main']);
      expect(rOvNarrow.status).not.toBe(0);
      expect(String(rOvNarrow.stderr)).toContain('continuity-bounded manifest diff_base mismatch on render');

      // 3c. pass resume with --base origin/main succeeds when manifest has base='main'
      const rOriginResume = fx.run('gstack-review-dispatch', ['pass', '--base', 'origin/main', '--pass', 'p2', '--out', succOut, '--', '--base', 'origin/main']);
      expect(rOriginResume.status, String(rOriginResume.stderr)).toBe(0);
      expect(String(rOriginResume.stdout)).toContain('resumed');

      // 3d. Real mid-render stage failure: reader #1 (outside-voice) overwrites briefs/outside-voice.diff and creates its brief BEFORE reader #2 (missing prompt_file) throws inside renderStage -> stageSnap.rollback() MUST restore ORIGINAL-DIFF-BYTES, remove new briefs, and leave shared m.ledger (incl. concurrent marker) byte-for-byte untouched!
      const mfPath = path.join(succOut, 'pass-manifest.json');
      const mfWithSidecarFail = JSON.parse(fs.readFileSync(mfPath, 'utf8'));
      mfWithSidecarFail.readers.push(
        { reader: 'outside-voice', role: 'outside-voice', stage: 'voices', state: 'planned', diff_base: mb },
        { reader: 'broken-voice', stage: 'voices', state: 'planned', prompt_file: path.join(succOut, 'missing-voice-prompt.md') },
      );
      fs.writeFileSync(mfPath, JSON.stringify(mfWithSidecarFail, null, 2) + '\n');
      const briefsDir = path.join(succOut, 'briefs');
      fs.mkdirSync(briefsDir, { recursive: true });
      const sidecar = path.join(briefsDir, 'outside-voice.diff');
      fs.writeFileSync(sidecar, 'ORIGINAL-DIFF-BYTES\n');
      const ledgerPath = path.join(succOut, 'review-ledger.jsonl');
      const concurrentMarker = JSON.stringify({ event: 'note', concurrent: 'keep-me' }) + '\n';
      fs.appendFileSync(ledgerPath, concurrentMarker);
      const exactLedgerBefore = fs.readFileSync(ledgerPath, 'utf8');
      const stFail = fx.run('gstack-review-dispatch', ['stage', '--manifest', mfPath, '--stage', 'voices']);
      expect(stFail.status).not.toBe(0);
      expect(String(stFail.stderr)).toContain('cannot read broken-voice');
      expect(fs.readFileSync(sidecar, 'utf8')).toBe('ORIGINAL-DIFF-BYTES\n');
      expect(fs.existsSync(path.join(briefsDir, 'outside-voice.prompt.md'))).toBe(false);
      expect(fs.readFileSync(ledgerPath, 'utf8')).toBe(exactLedgerBefore);
    }

    // 4. Even when predecessor logged BOTH Step 11 voices (voice_covered=true, under review.panel=off),
    //    verified_changed keeps Step 11 voices on full bound_merge_base..HEAD (never narrowed):
    //    render --role adversarial-native --diff-base <mb> MUST succeed, while --diff-base <snapHead> refuses!
    {
      const fx = makeFixture('feat/cov-voice-render-v1');
      fx.git('checkout', '-q', 'main');
      fx.commitFile('.gstack/ship-policy.json', JSON.stringify({ min_gstack_version: '1.94.30.0', review: { panel: 'off' } }, null, 2) + '\n', 'chore: panel=off policy');
      fx.git('push', '-q', 'origin', 'main');
      fx.git('checkout', '-q', 'feat/cov-voice-render-v1');
      fx.git('rebase', '-q', 'main');
      fx.commitFile('src/cv.ts', 'export const cv = 1;\n', 'feat: cv1');
      const predOut = path.join(mkTmp('cbc-cv-pred-'), 'p1');
      expect(fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p1', '--out', predOut, '--', '--base', 'main']).status).toBe(0);
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [] });
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
      const snapHead = fx.head();
      const mb = fx.git('merge-base', 'main', 'HEAD').toLowerCase();
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'TASK-COV-VOICE', base: 'main' }).ok).toBe(true);
      fx.git('checkout', '-qb', 'feat/cov-voice-render-v2');
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'TASK-COV-VOICE', fromBranch: 'feat/cov-voice-render-v1', toBranch: 'feat/cov-voice-render-v2', base: 'main' }).ok).toBe(true);
      fx.commitFile('src/cv.ts', 'export const cv = 2;\n', 'fix: cv2');
      const succOut = path.join(mkTmp('cbc-cv-succ-'), 'p2');
      const dp = fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p2', '--out', succOut, '--', '--base', 'main']);
      expect(dp.status, String(dp.stderr)).toBe(0);
      const mf = JSON.parse(fs.readFileSync(path.join(succOut, 'pass-manifest.json'), 'utf8'));
      expect(mf.continuity_bounded_diff).toBe(true);
      expect(mf.diff_base).toBe(snapHead);
      const adv = mf.readers.find((r: any) => r.role === 'adversarial-native');
      expect(adv).toBeTruthy();
      expect(adv.diff_base).toBe(mb);
      // Step 11 voices ALWAYS require full mergeBase and reject narrowed snapHead
      const rFullOk = fx.run('gstack-review-dispatch', ['render', '--role', 'adversarial-native', '--diff-base', mb, '--out', succOut, '--base', 'main']);
      expect(rFullOk.status, String(rFullOk.stderr)).toBe(0);
      const rNarrowRefused = fx.run('gstack-review-dispatch', ['render', '--role', 'adversarial-native', '--diff-base', snapHead, '--out', succOut, '--base', 'main']);
      expect(rNarrowRefused.status).not.toBe(0);
      expect(String(rNarrowRefused.stderr)).toContain('continuity-bounded manifest diff_base mismatch on render');

      // 5. Failed resumeStage() inside renderReader MUST NOT mutate m.ledger (zero cancelled, zero stage-resumed), MUST preserve briefs/, and MUST leave the 1/1 resume attempt slot intact!
      const mfPath = path.join(succOut, 'pass-manifest.json');
      const ledgerPath = path.join(succOut, 'review-ledger.jsonl');
      const stVoices = fx.run('gstack-review-dispatch', ['stage', '--manifest', mfPath, '--stage', 'voices']);
      expect(stVoices.status, String(stVoices.stderr)).toBe(0);
      const mfAfterStage = JSON.parse(fs.readFileSync(mfPath, 'utf8'));
      const spec = mfAfterStage.readers.find((r: any) => r.state === 'rendered');
      expect(spec).toBeTruthy();
      const origPrompt = fs.readFileSync(spec.file, 'utf8');
      const ledgerBeforeFail = fs.readFileSync(ledgerPath, 'utf8');
      // Temporarily point spec.prompt_file at a missing path so renderReader fails mid-resume
      const brokenMf = JSON.parse(fs.readFileSync(mfPath, 'utf8'));
      const brokenSpec = brokenMf.readers.find((r: any) => r.reader === spec.reader);
      brokenSpec.prompt_file = path.join(succOut, 'missing-resume-prompt.md');
      fs.writeFileSync(mfPath, JSON.stringify(brokenMf, null, 2) + '\n');
      const resFail = fx.run('gstack-review-dispatch', ['resume', '--manifest', mfPath, '--reader', spec.reader]);
      expect(resFail.status).not.toBe(0);
      expect(fs.readFileSync(ledgerPath, 'utf8')).toBe(ledgerBeforeFail);
      expect(fs.readFileSync(spec.file, 'utf8')).toBe(origPrompt);
      // Restore valid manifest (without broken prompt_file) -> real resume MUST succeed (attempt slot was NOT exhausted!)
      fs.writeFileSync(mfPath, JSON.stringify(mfAfterStage, null, 2) + '\n');
      const resOk = fx.run('gstack-review-dispatch', ['resume', '--manifest', mfPath, '--reader', spec.reader]);
      expect(resOk.status, String(resOk.stderr)).toBe(0);
      expect(String(resOk.stdout)).toContain('STAGE_RESUME:');

      // 6. checkManifestGate() enforces continuity_bounded_diff pin BEFORE unconsumed_starts early resume return!
      const stTok = fx.run('gstack-review-log', ['--start', 'review']);
      expect(stTok.status, String(stTok.stderr)).toBe(0);
      const token = String(stTok.stdout).trim();
      const mkTok = fx.run('gstack-review-dispatch', ['mark', '--manifest', mfPath, '--log-start', 'review', '--token', token]);
      expect(mkTok.status, String(mkTok.stderr)).toBe(0);
      // Dirty the worktree -> evaluateDispatchGate MUST refuse even though unconsumed_starts matches this manifest!
      fs.writeFileSync(path.join(fx.dir, 'src/cv.ts'), 'export const cv = 999;\n');
      const gDirtyStart = evaluateDispatchGate(fx.dir, fx.env, { kind: 'stage', out: succOut, manifestPath: mfPath, stage: 'voices', base: 'main' })!;
      expect(gDirtyStart.allowed).toBe(false);
      expect(gDirtyStart.transientRefusal).toBe(true);
      expect(gDirtyStart.reason).toContain('continuity-bounded revision moved during manifest gate (stage)');
      fx.git('checkout', '--', 'src/cv.ts');
      // Base mismatch with unconsumed start MUST also refuse!
      const gBaseStart = evaluateDispatchGate(fx.dir, fx.env, { kind: 'stage', out: succOut, manifestPath: mfPath, stage: 'voices', base: 'other-branch' })!;
      expect(gBaseStart.allowed).toBe(false);
      expect(gBaseStart.transientRefusal).toBe(true);
      expect(gBaseStart.reason).toContain('continuity-bounded manifest base mismatch');
    }
  }, 180_000);

  test('Case 10m: manifest-first render() on non-default base without --base, malformed manifest.base guard, rangeScope SCOPE_* union, and brand-new out commitLedger rollback ordering', () => {
    // 1. Non-default base release/1.0 while origin/HEAD remains main:
    //    - render() omitting --base loads renderManifest.base ('release/1.0') BEFORE getRenderBase()/hydrateOrRefuse() and succeeds
    //    - render() with explicit mismatched --base main refuses BEFORE hydration
    //    - render() on outside-voice / adversarial-native omitting --base requires full mergeBase (rejects narrowed snapHead)
    //    - malformed non-string manifest.base fails cleanly with BriefError (not TypeError) on render() and pass() resume
    {
      const fx = makeFixture('feat/rel-render-v1');
      fx.git('checkout', '-q', 'main');
      fx.git('checkout', '-qb', 'release/1.0');
      fx.commitFile('src/release-marker.ts', 'export const RELEASE = "1.0";\n', 'chore: release 1.0 branch');
      fx.git('push', '-q', '-u', 'origin', 'release/1.0');
      // Advance main separately so origin/HEAD (main) diverges from release/1.0
      fx.git('checkout', '-q', 'main');
      fx.commitFile('src/main-diverge.ts', 'export const MAIN_ONLY = true;\n', 'chore: advance main');
      fx.git('push', '-q', 'origin', 'main');

      fx.git('checkout', '-qb', 'feat/rel-v1', 'release/1.0');
      fx.commitFile('src/rel-work.ts', 'export const relVal = (n: number) => n + 1;\n', 'feat: rel work v1');
      const predOut = path.join(mkTmp('cbc-rel-pred-'), 'p1');
      expect(fx.run('gstack-review-dispatch', ['pass', '--base', 'release/1.0', '--pass', 'p1', '--out', predOut, '--', '--base', 'release/1.0']).status).toBe(0);
      fx.logReview({ pass: 1, status: 'clean', converged: true, base: 'release/1.0', findings: [] });
      const snapHead = fx.head();
      const relMb = fx.git('merge-base', 'release/1.0', 'HEAD').toLowerCase();
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'TASK-REL-RENDER', base: 'release/1.0' }).ok).toBe(true);
      fx.git('checkout', '-qb', 'feat/rel-v2');
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'TASK-REL-RENDER', fromBranch: 'feat/rel-v1', toBranch: 'feat/rel-v2', base: 'release/1.0' }).ok).toBe(true);
      fx.commitFile('src/rel-work.ts', 'export const relVal = (n: number) => n + 2;\n', 'fix: rel work v2');

      const succOut = path.join(mkTmp('cbc-rel-succ-'), 'p2');
      const dp = fx.run('gstack-review-dispatch', ['pass', '--base', 'release/1.0', '--pass', 'p2', '--out', succOut, '--', '--base', 'release/1.0']);
      expect(dp.status, String(dp.stderr)).toBe(0);
      const mfPath = path.join(succOut, 'pass-manifest.json');
      const mf = JSON.parse(fs.readFileSync(mfPath, 'utf8'));
      expect(mf.continuity_bounded_diff).toBe(true);
      expect(mf.base).toBe('release/1.0');
      expect(mf.diff_base).toBe(snapHead);
      expect(mf.bound_merge_base).toBe(relMb);

      // 1a. render omitting --base uses renderManifest.base ('release/1.0') instead of origin/HEAD ('main')
      const rSpecNoBase = fx.run('gstack-review-dispatch', ['render', '--role', 'specialist', '--name', 'testing', '--diff-base', snapHead, '--out', succOut]);
      expect(rSpecNoBase.status, String(rSpecNoBase.stderr)).toBe(0);
      const rOvNoBase = fx.run('gstack-review-dispatch', ['render', '--role', 'outside-voice', '--diff-base', relMb, '--out', succOut]);
      expect(rOvNoBase.status, String(rOvNoBase.stderr)).toBe(0);
      const rOvNarrowNoBase = fx.run('gstack-review-dispatch', ['render', '--role', 'outside-voice', '--diff-base', snapHead, '--out', succOut]);
      expect(rOvNarrowNoBase.status).not.toBe(0);
      expect(String(rOvNarrowNoBase.stderr)).toContain('continuity-bounded manifest diff_base mismatch on render');

      // 1b. render with explicit mismatched --base main refuses cleanly before hydration
      const rWrongBase = fx.run('gstack-review-dispatch', ['render', '--role', 'specialist', '--name', 'testing', '--diff-base', snapHead, '--out', succOut, '--base', 'main']);
      expect(rWrongBase.status).not.toBe(0);
      expect(String(rWrongBase.stderr)).toContain('continuity-bounded manifest base mismatch on render');

      // 1c. malformed non-string manifest.base fails cleanly (BriefError, not TypeError) on both render() and pass() resume
      const badMf = { ...mf, base: 12345 };
      fs.writeFileSync(mfPath, JSON.stringify(badMf, null, 2) + '\n');
      const rBadBase = fx.run('gstack-review-dispatch', ['render', '--role', 'specialist', '--name', 'testing', '--diff-base', snapHead, '--out', succOut, '--base', 'release/1.0']);
      expect(rBadBase.status).not.toBe(0);
      expect(String(rBadBase.stderr)).not.toContain('TypeError');
      expect(String(rBadBase.stderr)).toContain('continuity-bounded manifest missing bound_head/bound_tree/bound_merge_base');
      const pBadResume = fx.run('gstack-review-dispatch', ['pass', '--base', 'release/1.0', '--pass', 'p2', '--out', succOut, '--', '--base', 'release/1.0']);
      expect(pBadResume.status).not.toBe(0);
      expect(String(pBadResume.stderr)).not.toContain('TypeError');
      expect(String(pBadResume.stderr)).toContain('continuity-bounded manifest missing bound_head/bound_tree/bound_merge_base');
      fs.writeFileSync(mfPath, JSON.stringify(mf, null, 2) + '\n');
    }

    // 2. Bounded continuity diff unions rangeScope SCOPE_* flags into planBaseInput.scope:
    //    when successor reverts a predecessor UI/frontend file back to base (so full diff scope drops SCOPE_FRONTEND,
    //    but snapHead..HEAD modifies that .tsx file), plan MUST preserve the frontend checklist instead of dropping it!
    {
      const fx = makeFixture('feat/scope-union-v1');
      fx.git('checkout', '-q', 'main');
      fx.commitFile('src/ui/button.tsx', 'export const Button = () => "<button>base</button>";\n', 'chore: base button');
      fx.git('push', '-q', 'origin', 'main');
      fx.git('checkout', '-q', 'feat/scope-union-v1');
      fx.git('rebase', '-q', 'main');
      fx.commitFile('src/ui/button.tsx', 'export const Button = () => "<button>v1</button>";\n', 'feat: update button');
      fx.commitFile('src/core.ts', 'export const core = (x: number) => x + 1;\n', 'feat: core');
      fx.seedDispatchedRound('main', 'p1');
      fx.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'TASK-SCOPE-UNION', base: 'main' }).ok).toBe(true);
      fx.git('checkout', '-qb', 'feat/scope-union-v2');
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'TASK-SCOPE-UNION', fromBranch: 'feat/scope-union-v1', toBranch: 'feat/scope-union-v2', base: 'main' }).ok).toBe(true);
      // Revert src/ui/button.tsx back to base content so main..HEAD no longer touches .tsx, while snapHead..HEAD DOES!
      fx.commitFile('src/ui/button.tsx', 'export const Button = () => "<button>base</button>";\n', 'fix: revert button change');
      const planOut = fx.run('gstack-review-plan', ['--base', 'main', '--json']);
      expect(planOut.status, String(planOut.stderr)).toBe(0);
      const planJson = JSON.parse(String(planOut.stdout));
      expect(planJson.continuity_bounded_diff).toBe(true);
      const spec = planJson.dispatches.find((d: any) => d.role === 'specialist');
      expect(spec).toBeTruthy();
      expect(spec.checklists).toContain('design');
    }

    // 3. Continuity-bounded Pass 1 (--pass 0 --last none) with --adversarial-ran MUST expand to full review (keeping adversarial-native on full mergeBase) in both panel=all and panel=off!
    for (const panelMode of ['all', 'off'] as const) {
      const fx = makeFixture(`feat/adv-ran-${panelMode}-v1`);
      if (panelMode === 'off') {
        fx.git('checkout', '-q', 'main');
        fx.commitFile('.gstack/ship-policy.json', JSON.stringify({ min_gstack_version: '1.94.30.0', review: { panel: 'off' } }, null, 2) + '\n', 'chore: panel=off');
        fx.git('push', '-q', 'origin', 'main');
        fx.git('checkout', '-q', `feat/adv-ran-${panelMode}-v1`);
        fx.git('rebase', '-q', 'main');
      }
      fx.commitFile('src/adv.ts', 'export const adv = (x: number) => x + 1;\n', 'feat: adv1');
      fx.seedDispatchedRound('main', 'p1');
      fx.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
      const mb = fx.git('merge-base', 'main', 'HEAD').toLowerCase();
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: `TASK-ADV-${panelMode}`, base: 'main' }).ok).toBe(true);
      fx.git('checkout', '-qb', `feat/adv-ran-${panelMode}-v2`);
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: `TASK-ADV-${panelMode}`, fromBranch: `feat/adv-ran-${panelMode}-v1`, toBranch: `feat/adv-ran-${panelMode}-v2`, base: 'main' }).ok).toBe(true);
      fx.commitFile('src/adv.ts', 'export const adv = (x: number) => x + 2;\n', 'fix: adv2');
      const planRes = fx.run('gstack-review-plan', ['--base', 'main', '--adversarial-ran', '--json']);
      expect(planRes.status, String(planRes.stderr)).toBe(0);
      const planJson = JSON.parse(String(planRes.stdout));
      expect(planJson.continuity_bounded_diff).toBe(false);
      const outDir = path.join(mkTmp(`cbc-adv-${panelMode}-`), 'p1');
      const dispRes = fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p1', '--out', outDir, '--', '--base', 'main', '--adversarial-ran']);
      expect(dispRes.status, String(dispRes.stderr)).toBe(0);
      const mf = JSON.parse(fs.readFileSync(path.join(outDir, 'pass-manifest.json'), 'utf8'));
      expect(mf.continuity_bounded_diff).toBeUndefined();
      expect(mf.diff_base).toBe(mb);
      const adv = mf.readers.find((r: any) => r.role === 'adversarial-native');
      expect(adv).toBeTruthy();
      expect(adv.diff_base ?? mf.diff_base).toBe(mb);
    }

    // 4. checkManifestGate refuses malformed non-string meta.base without TypeError; render() checks ledgerManifest even when --out holds a non-continuity manifest; brand-new --out rolls back committed ledger when recordDispatchedRound refuses!
    {
      const fx = makeFixture('feat/p15-info-v1');
      fx.commitFile('src/p15.ts', 'export const p15 = 1;\n', 'feat: p15 v1');
      fx.seedDispatchedRound('main', 'p1');
      fx.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
      const snapHead = fx.head();
      const mb = fx.git('merge-base', 'main', 'HEAD').toLowerCase();
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'TASK-P15-INFO', base: 'main' }).ok).toBe(true);
      fx.git('checkout', '-qb', 'feat/p15-info-v2');
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'TASK-P15-INFO', fromBranch: 'feat/p15-info-v1', toBranch: 'feat/p15-info-v2', base: 'main' }).ok).toBe(true);
      fx.commitFile('src/p15.ts', 'export const p15 = 2;\n', 'fix: p15 v2');
      const boundedOut = path.join(mkTmp('cbc-p15-bounded-'), 'p2');
      const dp = fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p2', '--out', boundedOut, '--', '--base', 'main']);
      expect(dp.status, String(dp.stderr)).toBe(0);
      const boundedMfPath = path.join(boundedOut, 'pass-manifest.json');
      const boundedMf = JSON.parse(fs.readFileSync(boundedMfPath, 'utf8'));

      // 4a. checkManifestGate with non-string meta.base returns transient refusal without throwing TypeError
      const badMfPath = path.join(mkTmp('cbc-p15-badbase-'), 'pass-manifest.json');
      fs.writeFileSync(badMfPath, JSON.stringify({ ...boundedMf, base: 12345 }, null, 2) + '\n');
      const gateBad = evaluateDispatchGate(fx.dir, fx.env, { kind: 'stage', out: path.dirname(badMfPath), manifestPath: badMfPath, stage: 'voices', base: 'main' })!;
      expect(gateBad.allowed).toBe(false);
      expect(gateBad.transientRefusal).toBe(true);
      expect(gateBad.reason).toContain('continuity-bounded manifest missing');

      // 4b. render() with --out pointing at a non-continuity manifest dir while --ledger targets boundedOut's ledger MUST still enforce boundedOut's continuity diff_base/pin!
      const decoyOut = mkTmp('cbc-p15-decoy-');
      fs.writeFileSync(path.join(decoyOut, 'pass-manifest.json'), JSON.stringify({ ...boundedMf, continuity_bounded_diff: undefined, out: decoyOut }, null, 2) + '\n');
      const rShadow = fx.run('gstack-review-dispatch', ['render', '--role', 'outside-voice', '--diff-base', snapHead, '--out', decoyOut, '--ledger', path.join(boundedOut, 'review-ledger.jsonl'), '--base', 'main']);
      expect(rShadow.status).not.toBe(0);
      expect(String(rShadow.stderr)).toContain('continuity-bounded manifest diff_base mismatch on render');

      // 4c. Non-git continuity revocation between plan and recordDispatchedRound (ship_hold OR target-branch review-log activity while git HEAD/tree/mergeBase stay unchanged and clean!) MUST fail closed at admission!
      {
        const fxRev = makeFixture('feat/p16-non-git-rev-v1');
        fxRev.commitFile('src/ng.ts', 'export const ng = 1;\n', 'feat: ng v1');
        fxRev.seedDispatchedRound('main', 'p1');
        fxRev.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
        const ngSnap = fxRev.head();
        const ngMb = fxRev.git('merge-base', 'main', 'HEAD').toLowerCase();
        expect(recordTaskSnapshot(fxRev.dir, fxRev.env, { taskId: 'TASK-P16-NG', base: 'main' }).ok).toBe(true);
        fxRev.git('checkout', '-qb', 'feat/p16-non-git-rev-v2');
        expect(recordTaskBranchTransition(fxRev.dir, fxRev.env, { taskId: 'TASK-P16-NG', fromBranch: 'feat/p16-non-git-rev-v1', toBranch: 'feat/p16-non-git-rev-v2', base: 'main' }).ok).toBe(true);
        fxRev.commitFile('src/ng.ts', 'export const ng = 2;\n', 'fix: ng v2');
        const ngHead = fxRev.head();
        const ngTree = fxRev.tree();
        expect(evaluateTaskContinuity(fxRev.dir, fxRev.env, { base: 'main' })?.decision.review_action).toBe('targeted_diff_review');

        // Revoke via target-branch review-log activity while rounds < cap and git state is untouched
        fxRev.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] }, 'adversarial-review');
        const revOut1 = path.join(mkTmp('cbc-p16-ng1-'), 'p2');
        const admLog = recordDispatchedRound(fxRev.dir, fxRev.env, {
          out: revOut1, passId: 'p2', ledger: path.join(revOut1, 'review-ledger.jsonl'), merged: path.join(revOut1, 'merged.jsonl'),
          base: 'main', diffBase: ngSnap, readerDiffBases: [ngSnap, ngMb],
          expectedHead: ngHead, expectedTree: ngTree, expectedMergeBase: ngMb, nextStep: 'full',
        });
        expect(admLog.ok).toBe(false);
        if (!admLog.ok) {
          expect(admLog.gate.transientRefusal).toBe(true);
          expect(admLog.gate.reason).toContain('continuity-bounded task continuity changed during dispatch admission');
        }
        // Also verify ship_hold revocation on a fresh pristine successor branch
        const fxHold = makeFixture('feat/p16-hold-rev-v1');
        fxHold.commitFile('src/hd.ts', 'export const hd = 1;\n', 'feat: hd v1');
        fxHold.seedDispatchedRound('main', 'p1');
        fxHold.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
        const hdSnap = fxHold.head();
        const hdMb = fxHold.git('merge-base', 'main', 'HEAD').toLowerCase();
        expect(recordTaskSnapshot(fxHold.dir, fxHold.env, { taskId: 'TASK-P16-HD', base: 'main' }).ok).toBe(true);
        fxHold.git('checkout', '-qb', 'feat/p16-hold-rev-v2');
        expect(recordTaskBranchTransition(fxHold.dir, fxHold.env, { taskId: 'TASK-P16-HD', fromBranch: 'feat/p16-hold-rev-v1', toBranch: 'feat/p16-hold-rev-v2', base: 'main' }).ok).toBe(true);
        fxHold.commitFile('src/hd.ts', 'export const hd = 2;\n', 'fix: hd v2');
        const hdHead = fxHold.head();
        const hdTree = fxHold.tree();
        expect(recordTaskHold(fxHold.dir, fxHold.env, { taskId: 'TASK-P16-HD', kind: 'ship_hold', reason: 'pause', by: 'maintainer-alice' }).ok).toBe(true);
        const revOut2 = path.join(mkTmp('cbc-p16-ng2-'), 'p2');
        const admHold = recordDispatchedRound(fxHold.dir, fxHold.env, {
          out: revOut2, passId: 'p2', ledger: path.join(revOut2, 'review-ledger.jsonl'), merged: path.join(revOut2, 'merged.jsonl'),
          base: 'main', diffBase: hdSnap, readerDiffBases: [hdSnap, hdMb],
          expectedHead: hdHead, expectedTree: hdTree, expectedMergeBase: hdMb, continuityBounded: true, nextStep: 'full',
        });
        expect(admHold.ok).toBe(false);
        if (!admHold.ok) {
          expect(admHold.gate.transientRefusal).toBe(true);
          expect(admHold.gate.reason).toContain('continuity-bounded task continuity changed during dispatch admission');
        }
      }

      // 4d. Genuine post-commitLedger refusal rollback for a brand-new --out directory:
      //     A deterministic git wrapper injects an untracked file into the worktree the exact instant
      //     brandNewOut/review-ledger.jsonl is committed by renderSnap.commitLedger() (AFTER preGate & renderStage,
      //     BEFORE recordDispatchedRound's verifyContinuityRevisionPin), proving witness ledger existed AND
      //     cleanupUnadmittedOut() deleted brandNewOut + review-ledger.jsonl when !admitted.ok!
      {
        const fxRb = makeFixture('feat/p16-post-commit-rb-v1');
        fxRb.commitFile('src/rb.ts', 'export const rb = 1;\n', 'feat: rb v1');
        fxRb.seedDispatchedRound('main', 'p1');
        fxRb.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
        expect(recordTaskSnapshot(fxRb.dir, fxRb.env, { taskId: 'TASK-P16-RB', base: 'main' }).ok).toBe(true);
        fxRb.git('checkout', '-qb', 'feat/p16-post-commit-rb-v2');
        expect(recordTaskBranchTransition(fxRb.dir, fxRb.env, { taskId: 'TASK-P16-RB', fromBranch: 'feat/p16-post-commit-rb-v1', toBranch: 'feat/p16-post-commit-rb-v2', base: 'main' }).ok).toBe(true);
        fxRb.commitFile('src/rb.ts', 'export const rb = 2;\n', 'fix: rb v2');

        const brandNewOut = path.join(mkTmp('cbc-p16-newout-'), 'p2-unadmitted');
        const ledgerFile = path.join(brandNewOut, 'review-ledger.jsonl');
        const witnessFile = path.join(mkTmp('cbc-p16-witness-'), 'saw-committed-ledger.txt');
        const shimDir = mkTmp('cbc-p16-gitshim-');
        const realGit = Bun.which('git') || '/usr/bin/git';
        const shimPath = path.join(shimDir, 'git');
        fs.writeFileSync(
          shimPath,
          `#!/bin/sh\nif [ -s "${ledgerFile}" ] && [ ! -f "${witnessFile}" ]; then\n  cp "${ledgerFile}" "${witnessFile}"\n  printf 'post-commit-drift\\n' > "${fxRb.dir}/post-commit-drift.txt"\nfi\nexec "${realGit}" "$@"\n`,
          { mode: 0o755 },
        );
        expect(fs.existsSync(brandNewOut)).toBe(false);
        const resRb = fxRb.run(
          'gstack-review-dispatch',
          ['pass', '--base', 'main', '--pass', 'p2', '--out', brandNewOut, '--', '--base', 'main'],
          { PATH: shimDir + path.delimiter + (fxRb.env.PATH ?? '') },
        );
        expect(resRb.status).not.toBe(0);
        expect(String(resRb.stderr)).toContain('continuity-bounded revision moved during dispatch admission');
        // Witness proves renderStage + renderSnap.commitLedger() genuinely created non-empty brandNewOut/review-ledger.jsonl
        expect(fs.existsSync(witnessFile)).toBe(true);
        expect(fs.readFileSync(witnessFile, 'utf8')).toContain('"event":"rendered"');
        // Rollback deleted the brand-new --out directory and its committed ledger cleanly
        expect(fs.existsSync(brandNewOut)).toBe(false);
        // Zero unadmitted round persisted in branch round ledger
        expect(readBranchRoundSummary(fxRb.dir, fxRb.env, { base: 'main' })?.records.filter(r => r.pass_id === 'p2').length ?? 0).toBe(0);
        expect(mb.length).toBe(40);
      }
    }
  }, 180_000);
});
