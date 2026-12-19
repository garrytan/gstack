/**
 * Cross-branch review continuity — exclusion, scope & Step-11 voice invariants (Cases 10c, 10c-2).
 * Spawns 'bin/gstack-review-dispatch', 'bin/gstack-review-plan', and 'bin/gstack-review-log'.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { branchRoundsPath, readBranchRoundSummary } from '../lib/branch-review-rounds';
import { hasUnlocatedVoiceBlocker } from '../lib/branch-review-starts';
import {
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

describe.skipIf(process.platform === 'win32')('cross-branch review continuity — hardening', () => {
  test('Case 10c: Pass-2 review hardening — review_exclude_paths & excerpt promotion, docs->code & numbers without outside-voice, symlink/mode/++ guards, voice count parity, --diff-base isolation, and single TASK_CONTINUITY line', () => {
    const seedP2 = (branch: string, taskId: string, opts?: { withVoices?: boolean; files?: Array<[string, string]>; policy?: Record<string, unknown>; symlink?: [string, string] }) => {
      const fx = makeFixture(branch);
      if (opts?.policy) {
        fx.git('checkout', 'main');
        fx.commitFile('.gstack/ship-policy.json', JSON.stringify(opts.policy, null, 2) + '\n', 'chore: policy');
        fx.git('push', '-q', 'origin', 'main');
        fx.git('checkout', branch);
        fx.git('merge', '-q', '--no-edit', 'main');
      }
      for (const [p, c] of opts?.files ?? [['src/parser.ts', 'export const parse = (s: string) => s.trim().split(",");\n']]) {
        fx.commitFile(p, c, `feat: ${p}`);
      }
      if (opts?.symlink) {
        fs.mkdirSync(path.dirname(path.join(fx.dir, opts.symlink[0])), { recursive: true });
        fs.symlinkSync(opts.symlink[1], path.join(fx.dir, opts.symlink[0]));
        fx.git('add', opts.symlink[0]);
        fx.git('commit', '-qm', 'feat: symlink');
      }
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

    // 1. review_exclude_paths promotion (excluded on v1 -> kept on v2 by full-path reference) expands to full review
    const { fx: fxExcl } = seedP2('feat/excl-p2', 'TASK-EXCL', {
      policy: { review_exclude_paths: ['receipts/**'] },
      files: [
        ['src/parser.ts', 'export const parse = (s: string) => s.trim().split(",");\n'],
        ['receipts/result.json', '{"ok":true,"count":42}\n'],
      ],
    });
    fxExcl.commitFile('src/parser.ts', 'import r from "../receipts/result.json";\nexport const parse = (s: string) => String(r.count) + s.trim();\n', 'feat: reference excluded receipt');
    const exclJson = JSON.parse(String(fxExcl.run('gstack-review-plan', ['--base', 'main', '--json']).stdout));
    expect(exclJson.continuity_bounded_diff).toBe(false);
    expect(exclJson.task_continuity.decision.review_action).toBe('full_review_required');

    // 2. Published numbers on v1 WITHOUT prior outside-voice MUST expand & dispatch outside-voice on v2
    const { fx: fxNumNoV } = seedP2('feat/num-nov', 'TASK-NUMNOV', {
      withVoices: false,
      files: [
        ['src/parser.ts', 'export const parse = (s: string) => s.trim().split(",");\n'],
        ['docs/bench.md', '# Results\n\n| Run | Pass rate | Latency |\n|---|---|---|\n| v1 | 97.5% (975/1000) | 110ms p95 |\n'],
      ],
    });
    fxNumNoV.commitFile('src/parser.ts', 'export const parse = (s: string) => s ? s.trim().split(",") : [];\n', 'fix: empty');
    const numNoVJson = JSON.parse(String(fxNumNoV.run('gstack-review-plan', ['--base', 'main', '--json']).stdout));
    expect(numNoVJson.continuity_bounded_diff).toBe(false);
    expect(numNoVJson.dispatches.some((d: { role: string }) => d.role === 'outside-voice')).toBe(true);

    // 3. Docs-only v1 -> runtime code added on v2 (class-rank promotion) expands to full review
    const { fx: fxDocCode } = seedP2('feat/doc-code', 'TASK-DOCCODE', {
      files: [['docs/guide.md', '# Guide\n\nInitial documentation.\n']],
    });
    fxDocCode.commitFile('src/helper.ts', 'export const help = (x: number) => x + 1;\n', 'feat: runtime helper');
    const docCodeJson = JSON.parse(String(fxDocCode.run('gstack-review-plan', ['--base', 'main', '--json']).stdout));
    expect(docCodeJson.continuity_bounded_diff).toBe(false);
    expect(docCodeJson.task_continuity.decision.review_action).toBe('full_review_required');
    const docCodeText = String(fxDocCode.run('gstack-review-plan', ['--base', 'main']).stdout);
    const tcLines = docCodeText.split('\n').filter(l => l.startsWith('TASK_CONTINUITY: '));
    expect(tcLines.length).toBe(1);
    expect(tcLines[0]).toContain('action=full_review_required');

    // 4. Risky ++ added line, existing symlink retarget (120000), and chmod +x (100755) all fail closed in verifiedDiffBase
    const { fx: fxPlus } = seedP2('feat/plus-risk', 'TASK-PLUS');
    fxPlus.commitFile('src/parser.ts', 'let n = 0;\nimport { execSync } from "node:child_process";\n++n; execSync("echo ok", { timeout: 5_000 });\n', 'feat: risky ++');
    expect(evaluateTaskContinuity(fxPlus.dir, fxPlus.env, { base: 'main' })!.decision.review_action).toBe('full_review_required');

    const { fx: fxSym } = seedP2('feat/sym-retarget', 'TASK-SYM', { symlink: ['src/link.ts', './parser.ts'] });
    fs.unlinkSync(path.join(fxSym.dir, 'src/link.ts'));
    fs.symlinkSync('/etc/hosts', path.join(fxSym.dir, 'src/link.ts'));
    fxSym.git('add', 'src/link.ts');
    fxSym.git('commit', '-qm', 'fix: retarget symlink');
    expect(evaluateTaskContinuity(fxSym.dir, fxSym.env, { base: 'main' })!.decision.review_action).toBe('full_review_required');

    const { fx: fxMode } = seedP2('feat/mode-exec', 'TASK-MODE');
    fs.chmodSync(path.join(fxMode.dir, 'src/parser.ts'), 0o755);
    fxMode.git('add', 'src/parser.ts');
    fxMode.git('commit', '-qm', 'chore: chmod +x');
    expect(evaluateTaskContinuity(fxMode.dir, fxMode.env, { base: 'main' })!.decision.review_action).toBe('full_review_required');

    // 5. Voice count hardening (issues_open > findings, status:issues_open with only closed findings, malformed count/findings row) + informational-only negative control
    for (const [slug, voiceExtra] of [
      ['issues-open-gt', { status: 'issues_found', converged: false, issues_open: 2, findings: [{ id: 'n1', severity: 'INFORMATIONAL', blocking: false, status: 'open' }] }],
      ['issues-open-closed', { status: 'issues_open', converged: false, findings: [{ id: 'f1', severity: 'CRITICAL', status: 'fixed' }] }],
    ] as const) {
      const fxV = makeFixture(`feat/v-${slug}-v1`);
      fxV.commitFile('src/parser.ts', 'export const p = 1;\n', 'feat: p');
      fxV.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
      fxV.logReview({ pass: 1, ...voiceExtra, outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
      expect(recordTaskSnapshot(fxV.dir, fxV.env, { taskId: `TASK-${slug.toUpperCase()}`, base: 'main' }).ok).toBe(true);
      fxV.git('checkout', '-qb', `feat/v-${slug}-v2`);
      expect(recordTaskBranchTransition(fxV.dir, fxV.env, { taskId: `TASK-${slug.toUpperCase()}`, fromBranch: `feat/v-${slug}-v1`, toBranch: `feat/v-${slug}-v2`, base: 'main' }).ok).toBe(true);
      fxV.commitFile('src/parser.ts', 'export const p = 2;\n', 'fix: p');
      const evV = evaluateTaskContinuity(fxV.dir, fxV.env, { base: 'main' })!;
      expect(evV.carried_history?.unlocated_blocking).toBe(true);
      expect(evV.decision.review_action).toBe('full_review_required');
    }
    const fxBadV = makeFixture('feat/v-bad-count-v1');
    fxBadV.commitFile('src/parser.ts', 'export const p = 1;\n', 'feat: p');
    fxBadV.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
    const badSlug = branchRoundsPath(fxBadV.dir, fxBadV.env).slug;
    const badLog = path.join(fxBadV.state, 'projects', badSlug, 'feat-v-bad-count-v1-reviews.jsonl');
    fs.appendFileSync(badLog, JSON.stringify({
      skill: 'codex-review', timestamp: new Date().toISOString(), via: 'ship', pass: 1,
      status: 'clean', completed: true, converged: true, findings_open: -1, findings: [[]],
      commit_full: fxBadV.head(), commit: fxBadV.head().slice(0, 7), tree: fxBadV.tree(),
      review_binding: { state: 'verified' }, outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic',
    }) + '\n');
    expect(recordTaskSnapshot(fxBadV.dir, fxBadV.env, { taskId: 'TASK-BADCOUNT', base: 'main' }).ok).toBe(true);
    fxBadV.git('checkout', '-qb', 'feat/v-bad-count-v2');
    expect(recordTaskBranchTransition(fxBadV.dir, fxBadV.env, { taskId: 'TASK-BADCOUNT', fromBranch: 'feat/v-bad-count-v1', toBranch: 'feat/v-bad-count-v2', base: 'main' }).ok).toBe(true);
    fxBadV.commitFile('src/parser.ts', 'export const p = 2;\n', 'fix: p');
    const evBadV = evaluateTaskContinuity(fxBadV.dir, fxBadV.env, { base: 'main' })!;
    expect(evBadV.carried_history?.unlocated_blocking).toBe(true);
    expect(evBadV.decision.review_action).toBe('full_review_required');
    // Non-blocking informational findings MUST NOT mask unresolved/findings_open>0, positive scalar findings, or unverified clean issues_found==informational
    for (const [tag, voiceRow] of [
      ['unres-note', { status: 'clean', completed: true, converged: true, unresolved: 1, findings_open: 1, findings: [{ id: 'nit-1', severity: 'INFORMATIONAL', blocking: false, action: 'noted' }], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }],
      ['scalar-pos', { status: 'clean', completed: true, converged: true, findings: 2, outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }],
      ['clean-info-empty', { status: 'clean', completed: true, converged: true, issues_found: 2, informational: 2, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }],
    ] as const) {
      const fxV = makeFixture(`feat/v-${tag}-v1`);
      fxV.commitFile('src/parser.ts', 'export const p = 1;\n', 'feat: p');
      fxV.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
      fxV.logReview({ pass: 1, ...voiceRow }, 'codex-review');
      expect(recordTaskSnapshot(fxV.dir, fxV.env, { taskId: `TASK-${tag.toUpperCase()}`, base: 'main' }).ok).toBe(true);
      fxV.git('checkout', '-qb', `feat/v-${tag}-v2`);
      expect(recordTaskBranchTransition(fxV.dir, fxV.env, { taskId: `TASK-${tag.toUpperCase()}`, fromBranch: `feat/v-${tag}-v1`, toBranch: `feat/v-${tag}-v2`, base: 'main' }).ok).toBe(true);
      fxV.commitFile('src/parser.ts', 'export const p = 2;\n', 'fix: p');
      const evV = evaluateTaskContinuity(fxV.dir, fxV.env, { base: 'main' })!;
      expect(evV.carried_history?.unlocated_blocking, tag).toBe(true);
      expect(evV.decision.review_action, tag).toBe('full_review_required');
    }

    // 6. gstack-review-dispatch --diff-base forwards --no-continuity-bounded and dispatches full unshrunk panel
    const { fx: fxDb, mb: mbDb } = seedP2('feat/db-iso', 'TASK-DBISO');
    fxDb.commitFile('src/parser.ts', 'export const parse = (s: string) => s ? s.trim().split(",") : [];\n', 'fix: empty');
    const outDb = mkTmp('cbc-dbiso-');
    const dDb = fxDb.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p1', '--out', outDb, '--diff-base', mbDb, '--', '--base', 'main']);
    expect(dDb.status, String(dDb.stderr)).toBe(0);
    const mfDb = JSON.parse(fs.readFileSync(path.join(outDb, 'pass-manifest.json'), 'utf8'));
    expect(mfDb.diff_base).toBe(mbDb);
    expect(mfDb.readers.some((r: { role: string }) => r.role === 'adversarial-native')).toBe(true);

    // 7. Edit-plus-promote on unconsumed predecessor data file expands to full review and rewrites mandatory_fresh_checks.required_checks
    const { fx: fxEditPromo, mb: mbEditPromo } = seedP2('feat/edit-promo', 'TASK-EDITPROMO', {
      files: [
        ['src/parser.ts', 'export const parse = (s: string) => s.trim().split(",");\n'],
        ['data/rates.json', '{"currency":"USD","amount":100}\n'],
      ],
    });
    fxEditPromo.commitFile('src/parser.ts', 'import r from "../data/rates.json";\nexport const parse = (s: string) => r.currency + s.trim();\n', 'feat: import rates');
    fxEditPromo.commitFile('data/rates.json', '{"currency":"USD","amount":101}\n', 'chore: tweak rates');
    const epJson = JSON.parse(String(fxEditPromo.run('gstack-review-plan', ['--base', 'main', '--json']).stdout));
    expect(epJson.continuity_bounded_diff).toBe(false);
    expect(epJson.task_continuity.decision.review_action).toBe('full_review_required');
    expect(epJson.task_continuity.mandatory_fresh_checks.required_checks).toContain('full_review');
    expect(epJson.task_continuity.mandatory_fresh_checks.required_checks).not.toContain('targeted_diff_review');
    const outEp = mkTmp('cbc-editpromo-');
    expect(fxEditPromo.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p1', '--out', outEp, '--', '--base', 'main']).status).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(outEp, 'pass-manifest.json'), 'utf8')).diff_base).toBe(mbEditPromo);

    // 8. Unmerged origin/main advance (baseSha !== mergeBase) expands to full review cleanly
    const { fx: fxBaseAdv, mb: mbBaseAdv } = seedP2('feat/base-adv', 'TASK-BASEADV');
    fxBaseAdv.git('checkout', '-q', 'main');
    fxBaseAdv.commitFile('README.md', '# Updated base policy context\n', 'chore: advance main');
    fxBaseAdv.git('push', '-q', 'origin', 'main');
    fxBaseAdv.git('checkout', '-q', 'feat/base-adv-v2');
    fxBaseAdv.commitFile('src/parser.ts', 'export const parse = (s: string) => s ? s.trim().split(",") : [];\n', 'fix: empty');
    const advJson = JSON.parse(String(fxBaseAdv.run('gstack-review-plan', ['--base', 'main', '--json']).stdout));
    expect(advJson.continuity_bounded_diff).toBe(false);
    expect(advJson.task_continuity.decision.review_action).toBe('full_review_required');
    expect(advJson.task_continuity.mandatory_fresh_checks.required_checks).toContain('full_review');
    expect(advJson.task_continuity.mandatory_fresh_checks.required_checks).not.toContain('targeted_diff_review');
    const outAdv = mkTmp('cbc-baseadv-');
    expect(fxBaseAdv.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p1', '--out', outAdv, '--', '--base', 'main']).status).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(outAdv, 'pass-manifest.json'), 'utf8')).diff_base).toBe(mbBaseAdv);

  }, 180_000);

  test('Case 10c-2: Step-11 voice count parity, derived rulings, frontendConsistent, and light native_voice_covered narrowing', () => {
    // 9. Voice count parity: hidden non-info overflow behind informational entry, null counts (clean), and unrecorded/blocking_found
    const fxInfoMask = makeFixture('feat/v-infomask-v1');
    fxInfoMask.commitFile('src/parser.ts', 'export const p = 1;\n', 'feat: p');
    fxInfoMask.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
    fxInfoMask.logReview({ pass: 1, status: 'clean', converged: true, issues_found: 2, informational: 1, findings: [{ id: 'n1', severity: 'INFORMATIONAL', blocking: false, action: 'noted' }], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
    expect(recordTaskSnapshot(fxInfoMask.dir, fxInfoMask.env, { taskId: 'TASK-INFOMASK', base: 'main' }).ok).toBe(true);
    fxInfoMask.git('checkout', '-qb', 'feat/v-infomask-v2');
    expect(recordTaskBranchTransition(fxInfoMask.dir, fxInfoMask.env, { taskId: 'TASK-INFOMASK', fromBranch: 'feat/v-infomask-v1', toBranch: 'feat/v-infomask-v2', base: 'main' }).ok).toBe(true);
    fxInfoMask.commitFile('src/parser.ts', 'export const p = 2;\n', 'fix: p');
    const evMask = evaluateTaskContinuity(fxInfoMask.dir, fxInfoMask.env, { base: 'main' })!;
    expect(evMask.carried_history?.unlocated_blocking).toBe(true);
    expect(evMask.decision.review_action).toBe('full_review_required');

    const fxNullV = makeFixture('feat/v-null-v1');
    fxNullV.commitFile('src/parser.ts', 'export const p = 1;\n', 'feat: p');
    fxNullV.seedDispatchedRound('main', 'p1');
    fxNullV.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
    fxNullV.logReview({ pass: 1, status: 'clean', converged: true, issues_found: null, critical: null, informational: null, findings: [], source: 'in-host' }, 'adversarial-review');
    expect(recordTaskSnapshot(fxNullV.dir, fxNullV.env, { taskId: 'TASK-NULLV', base: 'main' }).ok).toBe(true);
    fxNullV.git('checkout', '-qb', 'feat/v-null-v2');
    expect(recordTaskBranchTransition(fxNullV.dir, fxNullV.env, { taskId: 'TASK-NULLV', fromBranch: 'feat/v-null-v1', toBranch: 'feat/v-null-v2', base: 'main' }).ok).toBe(true);
    fxNullV.commitFile('src/parser.ts', 'export const p = 2;\n', 'fix: p');
    const evNullV = evaluateTaskContinuity(fxNullV.dir, fxNullV.env, { base: 'main' })!;
    expect(evNullV.carried_history?.unlocated_blocking).toBe(false);
    expect(evNullV.decision.review_action).toBe('targeted_diff_review');

    for (const [tag, extra] of [['unrec', { unrecorded: 1 }], ['blkf', { blocking_found: 1 }]] as const) {
      const fxExtra = makeFixture(`feat/v-${tag}-v1`);
      fxExtra.commitFile('src/parser.ts', 'export const p = 1;\n', 'feat: p');
      fxExtra.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
      fxExtra.logReview({ pass: 1, status: 'clean', converged: true, ...extra, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
      expect(recordTaskSnapshot(fxExtra.dir, fxExtra.env, { taskId: `TASK-${tag.toUpperCase()}`, base: 'main' }).ok).toBe(true);
      fxExtra.git('checkout', '-qb', `feat/v-${tag}-v2`);
      expect(recordTaskBranchTransition(fxExtra.dir, fxExtra.env, { taskId: `TASK-${tag.toUpperCase()}`, fromBranch: `feat/v-${tag}-v1`, toBranch: `feat/v-${tag}-v2`, base: 'main' }).ok).toBe(true);
      fxExtra.commitFile('src/parser.ts', 'export const p = 2;\n', 'fix: p');
      const evExtra = evaluateTaskContinuity(fxExtra.dir, fxExtra.env, { base: 'main' })!;
      expect(evExtra.carried_history?.unlocated_blocking).toBe(true);
      expect(evExtra.decision.review_action).toBe('full_review_required');
    }

    // 10. Step-11 voice count overflow flags unlocated_blocking so ruling only the located voice finding cannot clear it
    const fxRevOver = makeFixture('feat/voice-overflow');
    fxRevOver.commitFile('src/parser.ts', 'export const p = 1;\n', 'feat: p');
    fxRevOver.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
    fxRevOver.logReview({
      pass: 1, status: 'issues_found', completed: true, converged: false, critical: 2, issues_found: 2,
      findings: [{ fingerprint: 'src/parser.ts:1:bug', severity: 'CRITICAL', blocking: true, action: 'open', summary: 'located bug' }],
      outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic',
    }, 'codex-review');
    const ruledRes = fxRevOver.run('gstack-approvals', ['rule', '--finding', 'src/parser.ts:1:bug', '--head', fxRevOver.head(), '--reason', 'acknowledged', '--by', 'maintainer-alice', '--words', 'accept src/parser.ts:1:bug as note', '--owner-ref', 'TEST-1:m1']);
    expect(ruledRes.status, String(ruledRes.stderr)).toBe(0);
    const overSummary = readBranchRoundSummary(fxRevOver.dir, fxRevOver.env, { base: 'main' })!;
    expect(overSummary.records.some(r => r.unlocated_blocking === true)).toBe(true);
    expect(overSummary.evidence.valid).toBe(false);

    // 11. Step-11 voice-only unlocated blocker guard (delegates clean scalar/file checks to review-convergence-approvals)
    expect(hasUnlocatedVoiceBlocker({
      skill: 'codex-review', status: 'clean', completed: true, converged: true, blocking_count: 1,
      findings: [{ id: 'f1', severity: 'CRITICAL', blocking: true, status: 'fixed' }],
    })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({
      skill: 'codex-review', status: 'issues_found', completed: true, converged: false, blocking_count: 1,
      findings: [{ id: 'f1', severity: 'CRITICAL', blocking: true, status: 'fixed' }],
    })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({
      skill: 'codex-review', status: 'clean', blocking_found: 1, issues_found: 1,
      findings: [{ id: 'n1', severity: 'INFORMATIONAL', blocking: false, action: 'noted' }],
    })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({
      skill: 'codex-review', status: 'clean', blocking_found: 1, issues_found: 1,
      findings: [{ summary: 'untyped' }],
    })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({
      skill: 'codex-review', status: 'issues_found', blocking_found: 1, issues_found: 1,
      findings: [{ id: 'm1', severity: 'medium', blocking: false, action: 'noted' }],
    })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({
      skill: 'codex-review', status: 'issues_found', blocking_count: 1,
      findings: [{ id: 'f1', severity: 'CRITICAL', blocking: true, action: 'fixed' }],
    })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({ skill: 'codex-review', via: 'ship', status: 'clean', findings: 5 })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({ skill: 'codex-review', via: 'ship', status: 'clean', findings: 5, findings_fixed: 2 })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({ skill: 'adversarial-review', via: 'ship', status: 'clean', findings: 5, findings_fixed: 2, critical: 0 })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({ skill: 'adversarial-review', via: 'ship', status: 'clean', findings: 4, critical: 0 })).toBe(false);
    expect(hasUnlocatedVoiceBlocker({
      skill: 'codex-review', status: 'issues_open', status_source: 'derived',
      unresolved: 1, issues_found: 1, critical_gaps: 0, findings_total: 1, findings_open: 1, findings_resolved: 0,
      blocking_count: 2, critical: 2,
      findings: [{ id: 'n1', severity: 'INFORMATIONAL', blocking: false, action: 'noted' }],
    })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({
      skill: 'codex-review', status: 'clean', status_source: 'derived',
      unresolved: 0, issues_found: 1, critical_gaps: 0, findings_total: 1, findings_open: 0, findings_resolved: 1,
      critical: 2,
      findings: [{ id: 'n1', severity: 'INFORMATIONAL', blocking: false, status: 'fixed' }],
    })).toBe(true);
    expect(hasUnlocatedVoiceBlocker({ skill: 'codex-review', via: 'ship', status: 'unavailable', findings_file: null, findings_sha256: null })).toBe(false);
    expect(hasUnlocatedVoiceBlocker({ skill: 'codex-review', via: 'ship', status: 'stopped', findings_file: null })).toBe(false);
    expect(hasUnlocatedVoiceBlocker({ skill: 'codex-review', via: 'ship', status: 'clean', findings_fixed: null, findings: [] })).toBe(false);
    expect(hasUnlocatedVoiceBlocker({
      skill: 'codex-review', status: 'issues_open', status_source: 'derived',
      unresolved: 1, issues_found: 1, critical_gaps: 1, findings_total: 1, findings_open: 1, findings_resolved: 0,
      findings: [{ id: 'other.ts:1:crit', path: 'other.ts', severity: 'CRITICAL', blocking: true, action: 'deferred', locus: 'outside', scope: 'defer' }],
    }, p => p === 'other.ts')).toBe(false);
    expect(hasUnlocatedVoiceBlocker({
      skill: 'codex-review', status: 'issues_open', findings: [{ id: 'f1', severity: 'CRITICAL', blocking: true, status: 'fixed' }],
    })).toBe(true);

    // 11d. Derived --findings row with deferred CRITICAL + noted INFORMATIONAL clears via owner ruling
    const fxDer = makeFixture('feat/derived-ruled-info');
    fxDer.commitFile('src/parser.ts', 'export const p = 1;\n', 'feat: p');
    const derStart = fxDer.run('gstack-review-log', ['--start', 'review']);
    expect(derStart.status, String(derStart.stderr)).toBe(0);
    const derToken = String(derStart.stdout).trim();
    const derFile = path.join(fxDer.env.GSTACK_STATE_ROOT!, 'derived-findings.jsonl');
    fs.writeFileSync(derFile, [
      JSON.stringify({ id: 'src/parser.ts:1:crit', fingerprint: 'src/parser.ts:1:crit', severity: 'CRITICAL', blocking: true, action: 'deferred', summary: 'deferred crit' }),
      JSON.stringify({ id: 'src/parser.ts:2:note', fingerprint: 'src/parser.ts:2:note', severity: 'INFORMATIONAL', action: 'noted', summary: 'info note' }),
    ].join('\n') + '\n');
    const derLog = fxDer.run('gstack-review-log', [
      '--finish', derToken, '--findings', derFile,
      '--payload', JSON.stringify({ skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', completed: true, converged: false }),
    ]);
    expect(derLog.status, String(derLog.stderr)).toBe(0);
    const derRule = fxDer.run('gstack-approvals', ['rule', '--finding', 'src/parser.ts:1:crit', '--head', fxDer.head(), '--reason', 'acknowledged', '--by', 'maintainer-alice', '--words', 'accept src/parser.ts:1:crit as note', '--owner-ref', 'TEST-2:m1']);
    expect(derRule.status, String(derRule.stderr)).toBe(0);
    const derSum = readBranchRoundSummary(fxDer.dir, fxDer.env, { base: 'main' })!;
    expect(derSum.records.at(-1)?.unlocated_blocking).not.toBe(true);
    expect(derSum.evidence.valid).toBe(true);

    // 11g. frontendConsistent guard: adding template-UI markup to an existing .ts file expands to full review
    const fxFe = makeFixture('feat/fe-flip-v1');
    fxFe.commitFile('src/view.ts', 'export function render(name: string): string { return name; }\n', 'feat: plain ts');
    fxFe.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
    fxFe.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
    fxFe.logReview({ pass: 1, status: 'clean', converged: true, findings: [], outside_voice: true, outside_status: 'completed', outside_provider: 'anthropic' }, 'codex-review');
    expect(recordTaskSnapshot(fxFe.dir, fxFe.env, { taskId: 'TASK-FEFLIP', base: 'main' }).ok).toBe(true);
    fxFe.git('checkout', '-qb', 'feat/fe-flip-v2');
    expect(recordTaskBranchTransition(fxFe.dir, fxFe.env, { taskId: 'TASK-FEFLIP', fromBranch: 'feat/fe-flip-v1', toBranch: 'feat/fe-flip-v2', base: 'main' }).ok).toBe(true);
    fxFe.commitFile('src/view.ts', 'export const render = (name: string) => html`<div class="card">${name}</div>`;\n', 'feat: add template html');
    const fePlan = fxFe.run('gstack-review-plan', ['--base', 'main', '--json']);
    expect(fePlan.status, String(fePlan.stderr)).toBe(0);
    const feJson = JSON.parse(String(fePlan.stdout));
    expect(feJson.continuity_bounded_diff).toBe(false);
    expect(feJson.task_continuity.decision.review_action).toBe('full_review_required');

    // 11e. Light code PR even with native_voice_covered=true keeps Step-11 adversarial-native on full merge_base..HEAD (never narrowed on verified_changed)
    const fxLight = makeFixture('feat/light-native-v1');
    fxLight.commitFile('src/small.ts', 'export function small(x: number): number { return x + 1; }\n', 'feat: light code');
    fxLight.seedDispatchedRound('main', 'p1');
    fxLight.logReview({ pass: 1, status: 'clean', converged: true, base: 'main', findings: [] });
    fxLight.logReview({ pass: 1, status: 'clean', converged: true, findings: [], source: 'in-host' }, 'adversarial-review');
    const lightSnap = fxLight.head();
    const lightMb = fxLight.git('merge-base', 'main', 'HEAD').toLowerCase();
    expect(recordTaskSnapshot(fxLight.dir, fxLight.env, { taskId: 'TASK-LIGHT', base: 'main' }).ok).toBe(true);
    fxLight.git('checkout', '-qb', 'feat/light-native-v2');
    expect(recordTaskBranchTransition(fxLight.dir, fxLight.env, { taskId: 'TASK-LIGHT', fromBranch: 'feat/light-native-v1', toBranch: 'feat/light-native-v2', base: 'main' }).ok).toBe(true);
    fxLight.commitFile('src/small.ts', 'export function small(x: number): number { return x + 2; }\n', 'fix: light tweak');
    const outLight = mkTmp('cbc-light-');
    const dispLight = fxLight.run('gstack-review-dispatch', ['pass', '--base', 'main', '--pass', 'p1', '--out', outLight, '--', '--base', 'main']);
    expect(dispLight.status, String(dispLight.stderr)).toBe(0);
    const manLight = JSON.parse(fs.readFileSync(path.join(outLight, 'pass-manifest.json'), 'utf8'));
    expect(manLight.diff_base).toBe(lightSnap);
    const advLight = manLight.readers.find((r: any) => r.role === 'adversarial-native');
    expect(advLight).toBeDefined();
    expect(advLight.diff_base).toBe(lightMb);
  }, 180_000);
});
