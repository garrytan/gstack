/**
 * Cross-branch review continuity — bounded diff & Pass-1 hardening (Cases 10, 10b).
 * Spawns 'bin/gstack-review-dispatch', 'bin/gstack-review-plan', and 'bin/gstack-review-log'.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { branchRoundsPath, unresolvedCapStopAt } from '../lib/branch-review-rounds';
import {
  evaluateTaskContinuity,
  isCleanWorktreeForContinuity,
  recordExactHeadApproval,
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

describe.skipIf(process.platform === 'win32')('cross-branch review continuity — bounded diff', () => {
  test('Case 10: verified_changed bounded edit matches same-branch targeted dispatch, preserves dropped-blocker protection, and expands on substantive/risk/base changes', () => {
    const seedLarge = (branch: string, lines = 180) => {
      const fx = makeFixture(branch);
      const engine = Array.from({ length: lines }, (_, i) => `export function step${i}(v: number): number { return v + ${i}; }`).join('\n') + '\n';
      fx.commitFile('src/engine.ts', engine, 'feat: engine');
      fx.commitFile('src/parser.ts', 'export function parse(s: string) { return s.trim().split(",").map(x => x.trim()); }\n', 'feat: parser');
      fx.seedDispatchedRound('main', 'p1');
      fx.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
      return fx;
    };
    const applySurgical = (fx: ContinuityFixture) => {
      fx.commitFile('src/parser.ts', 'export function parse(s: string) {\n  if (!s.trim()) return [];\n  return s.trim().split(",").map(x => x.trim()).filter(Boolean);\n}\n', 'fix: empty input');
    };

    // Outcome 1 (light depth, 180 & 260 lines): bounded surgical fix on renamed verified_changed branch matches same-branch targeted dispatch (specialists narrowed to snap.head; Step 11 voices always read full merge_base..HEAD)
    for (const lines of [180, 260]) {
      const fxA = seedLarge(`feat/parity-${lines}`, lines);
      const h1A = fxA.head();
      applySurgical(fxA);
      const outA = mkTmp('cbc-disp-a-');
      const dA = fxA.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p2', '--out', outA, '--diff-base', h1A, '--', '--base', 'main', '--pass', '1', '--last', 'full', '--range-base', h1A, '--fixed-below']);
      expect(dA.status, String(dA.stderr)).toBe(0);
      const mfA = JSON.parse(fs.readFileSync(path.join(outA, 'pass-manifest.json'), 'utf8'));

      const fxB = seedLarge(`feat/parity-${lines}`, lines);
      const h1B = fxB.head();
      const mbB = fxB.git('merge-base', 'main', 'HEAD').toLowerCase();
      expect(recordTaskSnapshot(fxB.dir, fxB.env, { taskId: `TASK-PAR-${lines}`, base: 'main' }).ok).toBe(true);
      expect(recordExactHeadApproval(fxB.dir, fxB.env, { taskId: `TASK-PAR-${lines}`, scope: 'ship', by: 'maintainer-alice' }).ok).toBe(true);
      fxB.git('checkout', '-qb', `feat/parity-${lines}-v2`);
      expect(recordTaskBranchTransition(fxB.dir, fxB.env, { taskId: `TASK-PAR-${lines}`, fromBranch: `feat/parity-${lines}`, toBranch: `feat/parity-${lines}-v2`, base: 'main' }).ok).toBe(true);
      applySurgical(fxB);
      const evB = evaluateTaskContinuity(fxB.dir, fxB.env, { base: 'main' })!;
      expect(evB.status).toBe('verified_changed');
      expect(evB.decision.review_action).toBe('targeted_diff_review');
      expect(evB.decision.verified_diff_base).toBe(h1B);
      expect(evB.decision.approval_transferred).toBe(false);
      expect(evB.exact_head_approval.valid).toBe(false);
      expect(evB.exact_head_approval.requires_refresh).toBe(true);
      expect(evB.decision.ship_allowed).toBe(false);
      const outB = mkTmp('cbc-disp-b-');
      const dB = fxB.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p2', '--out', outB, '--', '--base', 'main']);
      expect(dB.status, String(dB.stderr)).toBe(0);
      const mfB = JSON.parse(fs.readFileSync(path.join(outB, 'pass-manifest.json'), 'utf8'));
      expect(mfB.diff_base).toBe(h1B);
      expect(mfB.readers.length).toBe(mfA.readers.length);
      expect(mfB.readers.map((r: { role: string }) => r.role)).toEqual(mfA.readers.map((r: { role: string }) => r.role));
      const voiceReaders = mfB.readers.filter((r: { role: string }) => r.role === 'adversarial-native' || r.role === 'outside-voice');
      expect(voiceReaders.length).toBeGreaterThan(0);
      for (const vr of voiceReaders) expect(vr.diff_base).toBe(mbB);
    }

    // Outcome 2 (dropped-blocker regression): carried predecessor open blocker + unlocated voice blocker + amended-tree blocker MUST still prevent targeted reuse and shipment
    const fxBlk = makeFixture('feat/drop-blk-v1');
    fxBlk.commitFile('src/parser.ts', 'export const parse = (s: string) => s.split(",");\n', 'feat: parse');
    fxBlk.logReview({ pass: 1, status: 'issues_found', converged: false, issues_found: 1, critical: 1, findings: [{ id: 'db-1', file: 'src/parser.ts', line: 1, fingerprint: 'src/parser.ts:1:bug', severity: 'CRITICAL', summary: 'bug', blocking: true, action: 'open' }] });
    expect(recordTaskSnapshot(fxBlk.dir, fxBlk.env, { taskId: 'TASK-DROP', base: 'main' }).ok).toBe(true);
    fxBlk.git('checkout', '-qb', 'feat/drop-blk-v2');
    expect(recordTaskBranchTransition(fxBlk.dir, fxBlk.env, { taskId: 'TASK-DROP', fromBranch: 'feat/drop-blk-v1', toBranch: 'feat/drop-blk-v2', base: 'main' }).ok).toBe(true);
    applySurgical(fxBlk);
    const evBlk = evaluateTaskContinuity(fxBlk.dir, fxBlk.env, { base: 'main' })!;
    expect(evBlk.decision.review_action).toBe('full_review_required');
    expect(evBlk.decision.verified_diff_base).toBeUndefined();
    expect(evBlk.active_holds.blocking_ship).toBe(true);
    expect(unresolvedCapStopAt(fxBlk.dir, fxBlk.env, { head: fxBlk.head(), tree: fxBlk.tree(), base: 'main' }).blocked).toBe(true);
    // Outcome 2b: predecessor unlocated scalar voice blocker (clean review + issues_found/critical=1/findings=[] voice) MUST also block targeted reuse and shipment
    const fxUnlV = makeFixture('feat/drop-unlv-v1');
    fxUnlV.commitFile('src/parser.ts', 'export const parse = (s: string) => s.split(",");\n', 'feat: parse');
    fxUnlV.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
    fxUnlV.logReview({ pass: 1, status: 'issues_found', converged: false, issues_found: 1, critical: 1, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
    expect(recordTaskSnapshot(fxUnlV.dir, fxUnlV.env, { taskId: 'TASK-UNLV', base: 'main' }).ok).toBe(true);
    fxUnlV.git('checkout', '-qb', 'feat/drop-unlv-v2');
    expect(recordTaskBranchTransition(fxUnlV.dir, fxUnlV.env, { taskId: 'TASK-UNLV', fromBranch: 'feat/drop-unlv-v1', toBranch: 'feat/drop-unlv-v2', base: 'main' }).ok).toBe(true);
    applySurgical(fxUnlV);
    const evUnlV = evaluateTaskContinuity(fxUnlV.dir, fxUnlV.env, { base: 'main' })!;
    expect(evUnlV.decision.review_action).toBe('full_review_required');
    expect(evUnlV.decision.verified_diff_base).toBeUndefined();
    expect(evUnlV.carried_history?.unlocated_blocking).toBe(true);
    expect(evUnlV.active_holds.blocking_ship).toBe(true);
    expect(unresolvedCapStopAt(fxUnlV.dir, fxUnlV.env, { head: fxUnlV.head(), tree: fxUnlV.tree(), base: 'main' }).blocked).toBe(true);

    // Outcome 3 (appropriate expansion): substantive (>80 lines / >3 files), security/risk edit, gate path, moved merge-base, or dirty worktree MUST expand to full_review_required at merge-base
    // 3a: security/risk path (src/auth.ts)
    const fxRisk = seedLarge('feat/exp-risk-v1', 180);
    const mainBaseRisk = fxRisk.git('merge-base', 'origin/main', 'HEAD');
    expect(recordTaskSnapshot(fxRisk.dir, fxRisk.env, { taskId: 'TASK-RISK', base: 'main' }).ok).toBe(true);
    fxRisk.git('checkout', '-qb', 'feat/exp-risk-v2');
    expect(recordTaskBranchTransition(fxRisk.dir, fxRisk.env, { taskId: 'TASK-RISK', fromBranch: 'feat/exp-risk-v1', toBranch: 'feat/exp-risk-v2', base: 'main' }).ok).toBe(true);
    fxRisk.commitFile('src/auth.ts', 'export const allow = (t: string) => t.length > 0;\n', 'feat: auth helper');
    const evRisk = evaluateTaskContinuity(fxRisk.dir, fxRisk.env, { base: 'main' })!;
    expect(evRisk.decision.review_action).toBe('full_review_required');
    expect(evRisk.decision.verified_diff_base).toBeUndefined();
    const outRisk = mkTmp('cbc-disp-risk-');
    const dRisk = fxRisk.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p2', '--out', outRisk, '--', '--base', 'main']);
    expect(dRisk.status, String(dRisk.stderr)).toBe(0);
    const mfRisk = JSON.parse(fs.readFileSync(path.join(outRisk, 'pass-manifest.json'), 'utf8'));
    expect(mfRisk.diff_base).toBe(mainBaseRisk);
    expect(mfRisk.readers.length).toBeGreaterThan(1);

    // 3b: substantive edit (>80 lines) expands to full_review_required at merge-base
    const fxBig = seedLarge('feat/exp-big-v1', 180);
    const mainBaseBig = fxBig.git('merge-base', 'origin/main', 'HEAD');
    expect(recordTaskSnapshot(fxBig.dir, fxBig.env, { taskId: 'TASK-BIG', base: 'main' }).ok).toBe(true);
    fxBig.git('checkout', '-qb', 'feat/exp-big-v2');
    expect(recordTaskBranchTransition(fxBig.dir, fxBig.env, { taskId: 'TASK-BIG', fromBranch: 'feat/exp-big-v1', toBranch: 'feat/exp-big-v2', base: 'main' }).ok).toBe(true);
    fxBig.commitFile('src/parser.ts', Array.from({ length: 95 }, (_, i) => `export const p${i} = ${i};`).join('\n') + '\n', 'feat: large parser rewrite');
    const evBig = evaluateTaskContinuity(fxBig.dir, fxBig.env, { base: 'main' })!;
    expect(evBig.decision.review_action).toBe('full_review_required');
    expect(evBig.decision.verified_diff_base).toBeUndefined();
    const outBig = mkTmp('cbc-disp-big-');
    const dBig = fxBig.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p2', '--out', outBig, '--', '--base', 'main']);
    expect(dBig.status, String(dBig.stderr)).toBe(0);
    const mfBig = JSON.parse(fs.readFileSync(path.join(outBig, 'pass-manifest.json'), 'utf8'));
    expect(mfBig.diff_base).toBe(mainBaseBig);
    expect(mfBig.readers.length).toBeGreaterThan(1);

    // 3c: moved merge-base expands to full_review_required at new merge-base
    const fxMb = seedLarge('feat/exp-mb-v1', 180);
    expect(recordTaskSnapshot(fxMb.dir, fxMb.env, { taskId: 'TASK-MB', base: 'main' }).ok).toBe(true);
    fxMb.git('checkout', '-qb', 'feat/exp-mb-v2');
    expect(recordTaskBranchTransition(fxMb.dir, fxMb.env, { taskId: 'TASK-MB', fromBranch: 'feat/exp-mb-v1', toBranch: 'feat/exp-mb-v2', base: 'main' }).ok).toBe(true);
    fxMb.git('checkout', 'main');
    fxMb.commitFile('src/main-bump.ts', 'export const bump = 1;\n', 'chore: advance main');
    fxMb.git('push', '-q', 'origin', 'main');
    fxMb.git('checkout', 'feat/exp-mb-v2');
    fxMb.git('merge', '-q', '--no-edit', 'main');
    applySurgical(fxMb);
    const evMb = evaluateTaskContinuity(fxMb.dir, fxMb.env, { base: 'main' })!;
    expect(evMb.decision.review_action).toBe('full_review_required');
    expect(evMb.decision.verified_diff_base).toBeUndefined();
  }, 120_000);
});
