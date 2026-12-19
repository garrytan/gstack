/**
 * Cross-branch review continuity — bounded diff & Pass-1 hardening (Case 10b).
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

describe.skipIf(process.platform === 'win32')('cross-branch review continuity — Pass-1 hardening', () => {
  test('Case 10b: Pass-1 review hardening — mixed voice scalar blockers, dispatch flag isolation, numeric claims, diff.noprefix/space-b paths, promotions, escalations, and round-cap read-only preservation', () => {
    const seedBounded = (branch: string, taskId: string, opts?: { withVoices?: boolean; extraFile?: [string, string] }) => {
      const fx = makeFixture(branch);
      const engine = Array.from({ length: 180 }, (_, i) => `export function step${i}(v: number): number { return v + ${i}; }`).join('\n') + '\n';
      fx.commitFile('src/engine.ts', engine, 'feat: engine');
      fx.commitFile('src/parser.ts', 'export function parse(s: string) { return s.trim().split(","); }\n', 'feat: parser');
      if (opts?.extraFile) fx.commitFile(opts.extraFile[0], opts.extraFile[1], 'feat: extra');
      fx.seedDispatchedRound('main', 'p1');
      fx.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
      if (opts?.withVoices !== false) {
        fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
        fx.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
      }
      const h1 = fx.head();
      const mb = fx.git('merge-base', 'origin/main', 'HEAD');
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId, base: 'main' }).ok).toBe(true);
      fx.git('checkout', '-qb', `${branch}-v2`);
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId, fromBranch: branch, toBranch: `${branch}-v2`, base: 'main' }).ok).toBe(true);
      return { fx, h1, mb };
    };

    // 1. Voice row declaring critical=1/findings_open=1 alongside an informational-only finding still blocks continuity and ship
    const fxMixedV = makeFixture('feat/mixed-voice-v1');
    fxMixedV.commitFile('src/parser.ts', 'export const parse = (s: string) => s.split(",");\n', 'feat: parse');
    fxMixedV.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
    fxMixedV.logReview({
      pass: 1, status: 'issues_found', converged: false, critical: 1, findings_open: 1,
      findings: [{ id: 'nit-1', severity: 'INFORMATIONAL', blocking: false, summary: 'minor style nit' }],
      outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic',
    }, 'codex-review');
    expect(recordTaskSnapshot(fxMixedV.dir, fxMixedV.env, { taskId: 'TASK-MIXEDV', base: 'main' }).ok).toBe(true);
    fxMixedV.git('checkout', '-qb', 'feat/mixed-voice-v2');
    expect(recordTaskBranchTransition(fxMixedV.dir, fxMixedV.env, { taskId: 'TASK-MIXEDV', fromBranch: 'feat/mixed-voice-v1', toBranch: 'feat/mixed-voice-v2', base: 'main' }).ok).toBe(true);
    fxMixedV.commitFile('src/parser.ts', 'export const parse = (s: string) => s ? s.split(",") : [];\n', 'fix: empty');
    const evMixedV = evaluateTaskContinuity(fxMixedV.dir, fxMixedV.env, { base: 'main' })!;
    expect(evMixedV.decision.review_action).toBe('full_review_required');
    expect(evMixedV.decision.verified_diff_base).toBeUndefined();
    expect(evMixedV.carried_history?.unlocated_blocking).toBe(true);
    expect(evMixedV.active_holds.blocking_ship).toBe(true);
    expect(unresolvedCapStopAt(fxMixedV.dir, fxMixedV.env, { head: fxMixedV.head(), tree: fxMixedV.tree(), base: 'main' }).blocked).toBe(true);

    // 2. Dispatch ignores continuityDiffBase on --post-review, --force, and explicit --range-base <snap.head>
    for (const [tag, makeArgs] of [
      ['post', (h1: string) => ['--base', 'main', '--post-review', '--range-base', h1]],
      ['force', () => ['--base', 'main', '--force', 'all']],
      ['explicit-rb', (h1: string) => ['--base', 'main', '--range-base', h1]],
    ] as const) {
      const { fx: fxFlags, h1: h1Flags, mb: mbFlags } = seedBounded(`feat/flags-${tag}`, `TASK-FLAGS-${tag.toUpperCase()}`);
      fxFlags.commitFile('src/parser.ts', 'export function parse(s: string) { return s ? s.trim().split(",") : []; }\n', 'fix: empty');
      const out = mkTmp(`cbc-flag-${tag}-`);
      const d = fxFlags.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p1', '--out', out, '--', ...makeArgs(h1Flags)]);
      expect(d.status, String(d.stderr)).toBe(0);
      const mf = JSON.parse(fs.readFileSync(path.join(out, 'pass-manifest.json'), 'utf8'));
      expect(mf.diff_base).toBe(mbFlags);
    }

    // 3. Bounded edit publishing numeric claims expands to full review and dispatches outside-voice
    const { fx: fxNum, mb: mbNum } = seedBounded('feat/num', 'TASK-NUM');
    fxNum.commitFile('src/parser.ts', 'export function parse(s: string) { return s ? s.trim().split(",") : []; }\n', 'fix: empty');
    fxNum.commitFile('docs/bench.md', '# Benchmark\n\n| Model | Pass rate | Latency |\n|---|---|---|\n| v2 | 98.4% (984/1000) | 120ms p95 |\n', 'docs: benchmark results');
    const numPlan = fxNum.run('gstack-review-plan', ['--base', 'main', '--json']);
    expect(numPlan.status, String(numPlan.stderr)).toBe(0);
    const numJson = JSON.parse(String(numPlan.stdout));
    expect(numJson.continuity_bounded_diff).toBe(false);
    expect(numJson.task_continuity.decision.review_action).toBe('full_review_required');
    expect(numJson.task_continuity.decision.verified_diff_base).toBeUndefined();
    expect(numJson.dispatches.some((d: { role: string }) => d.role === 'outside-voice')).toBe(true);
    const outNum = mkTmp('cbc-num-');
    expect(fxNum.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p1', '--out', outNum, '--', '--base', 'main']).status).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(outNum, 'pass-manifest.json'), 'utf8')).diff_base).toBe(mbNum);

    // 4. verifiedDiffBase handles benign " b/" edits under diff.noprefix=true and fails closed when the same existing path adds risky code
    const { fx: fxCfg } = seedBounded('feat/cfg', 'TASK-CFG', {
      extraFile: ['src/foo b/bar.ts', 'export const run = (s: string) => s.trim();\n'],
    });
    fxCfg.git('config', 'diff.noprefix', 'true');
    fxCfg.commitFile('src/foo b/bar.ts', 'export const run = (s: string) => s.trim().toLowerCase();\n', 'fix: benign path with space-b');
    expect(evaluateTaskContinuity(fxCfg.dir, fxCfg.env, { base: 'main' })!.decision.review_action).toBe('targeted_diff_review');
    fxCfg.commitFile('src/foo b/bar.ts', 'import { execSync } from "node:child_process";\nexport const run = (c: string) => execSync(c, { timeout: 5_000 });\n', 'feat: risky path');
    const evCfg = evaluateTaskContinuity(fxCfg.dir, fxCfg.env, { base: 'main' })!;
    expect(evCfg.decision.review_action).toBe('full_review_required');
    expect(evCfg.decision.verified_diff_base).toBeUndefined();

    // 5. Consumer promotion (unconsumed predecessor data file referenced on successor) + caller escalations (--depth-floor, --declare-risk, --critical-found) + effectivePriorFull>=3 read-only verification
    const { fx: fxPromo, mb: mbPromo } = seedBounded('feat/promo', 'TASK-PROMO', {
      extraFile: ['data/rates.json', '{"currency":"USD","amount":100}\n'],
    });
    fxPromo.commitFile('src/parser.ts', 'import rates from "../data/rates.json";\nexport function parse(s: string) { return rates.currency + ":" + s.trim(); }\n', 'feat: consume data');
    const promoPlan = fxPromo.run('gstack-review-plan', ['--base', 'main', '--json']);
    expect(promoPlan.status, String(promoPlan.stderr)).toBe(0);
    const promoJson = JSON.parse(String(promoPlan.stdout));
    expect(promoJson.continuity_bounded_diff).toBe(false);
    expect(promoJson.task_continuity.decision.review_action).toBe('full_review_required');
    const outPromo = mkTmp('cbc-promo-');
    expect(fxPromo.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p1', '--out', outPromo, '--', '--base', 'main']).status).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(outPromo, 'pass-manifest.json'), 'utf8')).diff_base).toBe(mbPromo);

    const { fx: fxEsc, mb: mbEsc } = seedBounded('feat/esc', 'TASK-ESC');
    fxEsc.commitFile('src/parser.ts', 'export function parse(s: string) { return s ? s.trim().split(",") : []; }\n', 'fix: empty');
    for (const escFlags of [
      ['--base', 'main', '--depth-floor', 'full'],
      ['--base', 'main', '--declare-risk', 'security'],
      ['--base', 'main', '--critical-found'],
      ['--base', 'main', '--fixed-blocking'],
      ['--base', 'main', '--touched-gate'],
    ]) {
      const r = fxEsc.run('gstack-review-plan', [...escFlags, '--json']);
      expect(r.status, String(r.stderr)).toBe(0);
      const j = JSON.parse(String(r.stdout));
      expect(j.continuity_bounded_diff).toBe(false);
      expect(j.task_continuity.decision.review_action).toBe('full_review_required');
    }
    const outFb = mkTmp('cbc-fb-');
    expect(fxEsc.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p1', '--out', outFb, '--', '--base', 'main', '--fixed-blocking']).status).toBe(0);
    const mfFb = JSON.parse(fs.readFileSync(path.join(outFb, 'pass-manifest.json'), 'utf8'));
    expect(mfFb.diff_base).toBe(mbEsc);
    expect(mfFb.readers.map((r: { role: string }) => r.role)).toContain('outside-voice');
    // Captain-authorized read-only final verification MUST remain reachable when --prior-full 3 --prior-rounds 3
    const roAuth = fxEsc.run('gstack-approvals', ['add', '--ask', 'read-only verify', '--words', 'approve read-only', '--by', 'Captain', '--scope', `read_only_review ${fxEsc.head()}`, '--outcome', 'approved']);
    expect(roAuth.status, String(roAuth.stderr)).toBe(0);
    const roRes = fxEsc.run('gstack-review-plan', ['--base', 'main', '--prior-full', '3', '--prior-rounds', '3', '--json']);
    expect(roRes.status, String(roRes.stderr)).toBe(0);
    const roJson = JSON.parse(String(roRes.stdout));
    expect(roJson.continuity_bounded_diff).toBe(false);
    expect(roJson.next.step).toBe('full');
    expect(roJson.next.readOnly).toBe(true);
    expect(roJson.branch_round_cap?.mode).toBe('read-only-verify');
    expect(roJson.dispatches.length).toBeGreaterThan(0);

    // 6. Boundary guards: >3 files, binary delta, active ship_hold, docs-only delta, and voice_covered=false voiceBase preservation
    const { fx: fxNoV, h1: h1NoV, mb: mbNoV } = seedBounded('feat/novoice', 'TASK-NOVOICE', { withVoices: false });
    fxNoV.commitFile('src/parser.ts', 'export function parse(s: string) { return s ? s.trim().split(",") : []; }\n', 'fix: empty');
    const outNoV = mkTmp('cbc-novoice-');
    expect(fxNoV.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p2', '--out', outNoV, '--', '--base', 'main']).status).toBe(0);
    const mfNoV = JSON.parse(fs.readFileSync(path.join(outNoV, 'pass-manifest.json'), 'utf8'));
    expect(mfNoV.diff_base).toBe(h1NoV);
    const voiceReaders = mfNoV.readers.filter((r: { stage: string }) => r.stage === 'voices');
    expect(voiceReaders.length).toBeGreaterThan(0);
    for (const vr of voiceReaders) expect(vr.diff_base).toBe(mbNoV);

    // Early continuityRangeBase fallback (untracked .context/plan.md ignored by gstack-wtree --review) clears fix_range cleanly
    const { fx: fxUntr } = seedBounded('feat/untr', 'TASK-UNTR');
    fxUntr.commitFile('src/parser.ts', 'export function parse(s: string) { return s ? s.trim().split(",") : []; }\n', 'fix: empty');
    fs.mkdirSync(path.join(fxUntr.dir, '.context'), { recursive: true });
    fs.writeFileSync(path.join(fxUntr.dir, '.context/plan.md'), '# notes\n');
    const untrJson = JSON.parse(String(fxUntr.run('gstack-review-plan', ['--base', 'main', '--json']).stdout));
    expect(untrJson.continuity_bounded_diff).toBe(false);
    expect(untrJson.fix_range).toBeNull();
    expect(String(fxUntr.run('gstack-review-plan', ['--base', 'main']).stdout)).not.toContain('FIX_RANGE:');

    // >3 modified existing 100644 files (reaches rawEntries > 3 check, not A-mode short-circuit) + docs-only delta
    const fxBound = makeFixture('feat/bound');
    for (const [f, c] of [['src/parser.ts', 'export const p = 1;\n'], ['src/a.ts', 'export const a = 1;\n'], ['src/b.ts', 'export const b = 1;\n'], ['src/c.ts', 'export const c = 1;\n']] as const) {
      fxBound.commitFile(f, c, `feat: ${f}`);
    }
    fxBound.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
    fxBound.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
    fxBound.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
    expect(recordTaskSnapshot(fxBound.dir, fxBound.env, { taskId: 'TASK-BOUND', base: 'main' }).ok).toBe(true);
    fxBound.git('checkout', '-qb', 'feat/bound-v2');
    expect(recordTaskBranchTransition(fxBound.dir, fxBound.env, { taskId: 'TASK-BOUND', fromBranch: 'feat/bound', toBranch: 'feat/bound-v2', base: 'main' }).ok).toBe(true);
    for (const [f, c] of [['src/parser.ts', 'export const p = 2;\n'], ['src/a.ts', 'export const a = 2;\n'], ['src/b.ts', 'export const b = 2;\n'], ['src/c.ts', 'export const c = 2;\n']] as const) {
      fxBound.commitFile(f, c, `fix: ${f}`);
    }
    expect(evaluateTaskContinuity(fxBound.dir, fxBound.env, { base: 'main' })!.decision.review_action).toBe('full_review_required');

    const { fx: fxGate } = seedBounded('feat/gateb', 'TASK-GATEB');
    fxGate.commitFile('.github/workflows/ci.yml', 'name: ci\non: [push]\n', 'feat: workflow');
    expect(evaluateTaskContinuity(fxGate.dir, fxGate.env, { base: 'main' })!.decision.review_action).toBe('full_review_required');

    // Existing 100644 binary file modified in place on v2 reaches rawNs binary check
    const fxBin = makeFixture('feat/binb');
    fxBin.commitFile('src/parser.ts', 'export const p = 1;\n', 'feat: parser');
    fs.writeFileSync(path.join(fxBin.dir, 'assets.bin'), Buffer.from([0, 1, 2, 0, 255, 42]));
    fxBin.git('add', 'assets.bin');
    fxBin.git('commit', '-qm', 'feat: binary asset');
    fxBin.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
    fxBin.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
    expect(recordTaskSnapshot(fxBin.dir, fxBin.env, { taskId: 'TASK-BINB', base: 'main' }).ok).toBe(true);
    fxBin.git('checkout', '-qb', 'feat/binb-v2');
    expect(recordTaskBranchTransition(fxBin.dir, fxBin.env, { taskId: 'TASK-BINB', fromBranch: 'feat/binb', toBranch: 'feat/binb-v2', base: 'main' }).ok).toBe(true);
    fs.writeFileSync(path.join(fxBin.dir, 'assets.bin'), Buffer.from([0, 1, 2, 0, 255, 99]));
    fxBin.git('add', 'assets.bin');
    fxBin.git('commit', '-qm', 'fix: binary asset');
    expect(evaluateTaskContinuity(fxBin.dir, fxBin.env, { base: 'main' })!.decision.review_action).toBe('full_review_required');

    const { fx: fxHold } = seedBounded('feat/holdb', 'TASK-HOLDB');
    expect(recordTaskHold(fxHold.dir, fxHold.env, { taskId: 'TASK-HOLDB', kind: 'ship_hold', reason: 'awaiting check', by: 'maintainer-alice' }).ok).toBe(true);
    fxHold.commitFile('src/parser.ts', 'export function parse(s: string) { return s ? s.trim().split(",") : []; }\n', 'fix: empty');
    const evHold = evaluateTaskContinuity(fxHold.dir, fxHold.env, { base: 'main' })!;
    expect(evHold.decision.review_action).toBe('full_review_required');
    expect(evHold.decision.verified_diff_base).toBeUndefined();
    expect(evHold.active_holds.blocking_ship).toBe(true);
    expect(mbEsc).toMatch(/^[0-9a-f]{40}$/);
  }, 180_000);
});
