/**
 * Cross-branch review continuity — voice blocker, submodule & pristine-branch guards (Case 10g).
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

describe.skipIf(process.platform === 'win32')('cross-branch review continuity — pristine branch', () => {
  test('Case 10g: Pristine-target-branch invariant blocks narrowing on located snap.tree voice blockers, intermediate H2/T2 failures, read_only/scoped/voice overrides, and corrupt/symlink logs', () => {
    // 8. Unruled located target-branch voice blockers at snap.tree before bounded edit to another file block narrowing
    const mkEngineParser = (slug: string) => {
      const fx = makeFixture(`feat/${slug}-v1`);
      fx.commitFile('src/engine.ts', 'export const engine = 1;\n', 'feat: engine');
      fx.commitFile('src/parser.ts', 'export const parser = 1;\n', 'feat: parser');
      fx.seedDispatchedRound('main', 'p1');
      fx.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
      fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
      const mainBase = fx.git('merge-base', 'origin/main', 'HEAD');
      const snapHead = fx.head();
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: `TASK-${slug.toUpperCase()}`, base: 'main' }).ok).toBe(true);
      fx.git('checkout', '-qb', `feat/${slug}-v2`);
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: `TASK-${slug.toUpperCase()}`, fromBranch: `feat/${slug}-v1`, toBranch: `feat/${slug}-v2`, base: 'main' }).ok).toBe(true);
      return { fx, mainBase, snapHead };
    };
    const assertFullUnnarrowed = (fx: ReturnType<typeof makeFixture>, mainBase: string, tag: string) => {
      const ev = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
      expect(ev.decision.review_action).toBe('full_review_required');
      expect(ev.decision.verified_diff_base).toBeUndefined();
      const pl = fx.run('gstack-review-plan', ['--base', 'main', '--json']);
      expect(pl.status, String(pl.stderr)).toBe(0);
      expect(JSON.parse(String(pl.stdout)).continuity_bounded_diff).toBe(false);
      const outDir = mkTmp(`cbc-${tag}-`);
      const dp = fx.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p2', '--out', outDir, '--', '--base', 'main']);
      expect(dp.status, String(dp.stderr)).toBe(0);
      expect(JSON.parse(fs.readFileSync(path.join(outDir, 'pass-manifest.json'), 'utf8')).diff_base).toBe(mainBase);
    };
    // 8a. non-standalone adversarial-review without source/pass logging open CRITICAL on engine.ts at snap.tree
    {
      const { fx, mainBase } = mkEngineParser('loc-ns-adv');
      fx.logReview({
        status: 'issues_found', converged: false, issues_found: 1, critical: 1,
        findings: [{ id: 'src/engine.ts:1:race', file: 'src/engine.ts', line: 1, fingerprint: 'src/engine.ts:1:race', severity: 'CRITICAL', summary: 'race', blocking: true, action: 'open' }],
      }, 'adversarial-review');
      fx.commitFile('src/parser.ts', 'export const parser = 2;\n', 'fix: parser');
      assertFullUnnarrowed(fx, mainBase, 'loc-ns-adv');
    }
    // 8b. codex-review pass 1 open CRITICAL on engine.ts followed by clean adversarial-review pass 2 at snap.tree
    {
      const { fx, mainBase } = mkEngineParser('loc-codex-then-clean');
      fx.logReview({
        pass: 1, status: 'issues_found', converged: false, issues_found: 1, critical: 1,
        findings: [{ id: 'src/engine.ts:1:race', file: 'src/engine.ts', line: 1, fingerprint: 'src/engine.ts:1:race', severity: 'CRITICAL', summary: 'race', blocking: true, action: 'open' }],
        outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic',
      }, 'codex-review');
      fx.logReview({ pass: 2, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
      fx.commitFile('src/parser.ts', 'export const parser = 2;\n', 'fix: parser');
      assertFullUnnarrowed(fx, mainBase, 'loc-codex-clean');
    }

    // 9. Target-branch failures at intermediate commit H2/T2 strictly between snap.head (H1/T1) and rev.head (H3/T3) block narrowing
    // 9a. non-standalone adversarial-review unlocated blocker at H2/T2
    {
      const { fx, mainBase } = mkEngineParser('mid-ns-unloc');
      fx.commitFile('src/parser.ts', 'export const parser = 2;\n', 'fix: parser h2');
      fx.logReview({ status: 'issues_found', converged: false, blocking_count: 1, issues_found: 0, critical: 0, findings: [] }, 'adversarial-review');
      fx.commitFile('src/parser.ts', 'export const parser = 3;\n', 'fix: parser h3');
      assertFullUnnarrowed(fx, mainBase, 'mid-ns-unloc');
    }
    // 9b. non-standalone adversarial-review located CRITICAL on untouched engine.ts at H2/T2
    {
      const { fx, mainBase } = mkEngineParser('mid-ns-loc');
      fx.commitFile('src/parser.ts', 'export const parser = 2;\n', 'fix: parser h2');
      fx.logReview({
        status: 'issues_found', converged: false, issues_found: 1, critical: 1,
        findings: [{ id: 'src/engine.ts:1:overflow', file: 'src/engine.ts', line: 1, fingerprint: 'src/engine.ts:1:overflow', severity: 'CRITICAL', summary: 'overflow', blocking: true, action: 'open' }],
      }, 'adversarial-review');
      fx.commitFile('src/parser.ts', 'export const parser = 3;\n', 'fix: parser h3');
      assertFullUnnarrowed(fx, mainBase, 'mid-ns-loc');
    }
    // 9c. read_only stopped ledger record with unlocated_blocking=true at H2/T2
    {
      const { fx, mainBase } = mkEngineParser('mid-ro-stop');
      fx.commitFile('src/parser.ts', 'export const parser = 2;\n', 'fix: parser h2');
      const loc = branchRoundsPath(fx.dir, fx.env);
      fs.mkdirSync(path.dirname(loc.file), { recursive: true });
      fs.writeFileSync(loc.file, JSON.stringify({
        v: 1, branch: loc.branch, slug: loc.slug, updated_at: new Date().toISOString(),
        rounds: [{
          id: 'ro-stop-h2', round_kind: 'full', source: 'review-log', read_only: true,
          head: fx.head(), tree: fx.tree(), started_at: new Date().toISOString(), completed_at: new Date().toISOString(),
          status: 'stopped', blocking_open: [], unlocated_blocking: true, evidence_paths: [loc.file],
        }],
        stops: [],
      }, null, 2) + '\n');
      fx.commitFile('src/parser.ts', 'export const parser = 3;\n', 'fix: parser h3');
      assertFullUnnarrowed(fx, mainBase, 'mid-ro-stop');
    }
    // 9d. standalone codex-review unlocated blocker at H2/T2
    {
      const { fx, mainBase } = mkEngineParser('mid-codex-unloc');
      fx.commitFile('src/parser.ts', 'export const parser = 2;\n', 'fix: parser h2');
      fx.logReview({ status: 'issues_found', converged: false, issues_found: 1, critical: 1, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
      fx.commitFile('src/parser.ts', 'export const parser = 3;\n', 'fix: parser h3');
      const ev = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
      expect(ev.decision.review_action).toBe('full_review_required');
      expect(ev.decision.verified_diff_base).toBeUndefined();
      const pl = fx.run('gstack-review-plan', ['--base', 'main', '--json']);
      expect(pl.status, String(pl.stderr)).toBe(0);
      expect(JSON.parse(String(pl.stdout)).continuity_bounded_diff).toBe(false);
    }

    // 10. Clean read_only, scoped, or standalone codex-review at H2/T2 after snap.tree voice blocker never unlocks bounded narrowing
    for (const [slug, mode] of [['ev-ro', 'read_only'], ['ev-scoped', 'scoped'], ['ev-voice', 'codex']] as const) {
      const { fx, mainBase } = mkEngineParser(slug);
      fx.logReview({ status: 'issues_found', converged: false, blocking_count: 1, issues_found: 0, critical: 0, findings: [] }, 'adversarial-review');
      fx.commitFile('src/parser.ts', 'export const parser = 2;\n', 'fix: parser h2');
      if (mode === 'read_only') {
        const loc = branchRoundsPath(fx.dir, fx.env);
        fs.mkdirSync(path.dirname(loc.file), { recursive: true });
        fs.writeFileSync(loc.file, JSON.stringify({
          v: 1, branch: loc.branch, slug: loc.slug, updated_at: new Date().toISOString(),
          rounds: [{
            id: 'ro-clean-h2', round_kind: 'full', source: 'review-log', read_only: true,
            head: fx.head(), tree: fx.tree(), started_at: new Date().toISOString(), completed_at: new Date().toISOString(),
            status: 'clean', blocking_open: [], evidence_paths: [loc.file],
          }],
          stops: [],
        }, null, 2) + '\n');
        assertFullUnnarrowed(fx, mainBase, slug);
      } else if (mode === 'scoped') {
        fx.logReview({ pass: 2, scope: 'scoped', status: 'clean', converged: true, findings: [] });
        const ev = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
        expect(ev.decision.review_action).toBe('full_review_required');
        expect(ev.decision.verified_diff_base).toBeUndefined();
      } else {
        fx.logReview({ pass: 2, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
        const ev = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
        expect(ev.decision.review_action).toBe('full_review_required');
        expect(ev.decision.verified_diff_base).toBeUndefined();
      }
    }

    // 11. Pristine-target-branch isolation: non-review skills allow narrowing; malformed/symlink target review logs fail closed
    {
      const { fx, snapHead } = mkEngineParser('nonrev-ok');
      const loc = branchRoundsPath(fx.dir, fx.env);
      fs.mkdirSync(path.dirname(loc.reviewLog), { recursive: true });
      fs.appendFileSync(loc.reviewLog, JSON.stringify({ skill: 'plan-eng-review', status: 'clean', commit: fx.head(), timestamp: new Date().toISOString() }) + '\n');
      fx.commitFile('src/parser.ts', 'export const parser = 2;\n', 'fix: parser');
      const ev = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' })!;
      expect(ev.decision.review_action).toBe('targeted_diff_review');
      expect(ev.decision.verified_diff_base).toBe(snapHead);
    }
    {
      const { fx, mainBase } = mkEngineParser('corrupt-log');
      const loc = branchRoundsPath(fx.dir, fx.env);
      fs.mkdirSync(path.dirname(loc.reviewLog), { recursive: true });
      fs.writeFileSync(loc.reviewLog, '{not valid json\n');
      fx.commitFile('src/parser.ts', 'export const parser = 2;\n', 'fix: parser');
      assertFullUnnarrowed(fx, mainBase, 'corrupt-log');
    }
    {
      const { fx, mainBase } = mkEngineParser('symlink-log');
      const loc = branchRoundsPath(fx.dir, fx.env);
      fs.mkdirSync(path.dirname(loc.reviewLog), { recursive: true });
      const outside = path.join(mkTmp('cbc-sym-outside-'), 'ext.jsonl');
      fs.writeFileSync(outside, '');
      fs.symlinkSync(outside, loc.reviewLog);
      fx.commitFile('src/parser.ts', 'export const parser = 2;\n', 'fix: parser');
      assertFullUnnarrowed(fx, mainBase, 'symlink-log');
    }
  }, 180_000);
});
