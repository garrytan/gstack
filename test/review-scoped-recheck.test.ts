/**
 * Behavioral regression tests for scoped recheck routing after narrow review fixes
 * and same-branch verified review reuse without blanket full-panel restarts.
 *
 * Value: protects=narrow follow-up repairs route to scoped recheck instead of blanket
 *   5-reader restarts, resolved/ruled/non-behavior HEAD moves do not trigger discretionary
 *   restarts or spurious stops, unresolved post-round-2 defects stay blocking and continue
 *   targeted verification, and genuinely expanded risk escalates fail-closed to full review;
 * fails_when=a narrow repair restarts the full panel, a clean/ruled unchanged head or pure
 *   base merge triggers full review or spurious stop, or expanded risk/security/gate/new-file
 *   changes silently stay scoped;
 * why_new=existing depth/plan/convergence suites only tested synthetic stateless ranges or
 *   broadened new-file fixtures and lacked same-branch reuse + narrow scoped recheck coverage;
 * seam=lib/review-depth.ts, bin/gstack-review-plan, bin/gstack-review-dispatch, lib/branch-review-rounds.ts;
 * no_claim=live LLM reviewer quality (model judgment is not executed here)
 */
import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from '../lib/spawn-sync';
import { nextStep, planReview, SCOPED_RANGE_LINES, type History, type PlanInput } from '../lib/review-depth';
import { evaluateDispatchGate, readBranchRoundLedger, readBranchRoundSummary } from '../lib/branch-review-rounds';
import { deriveAuthoritativeConvergenceInput } from '../lib/review-convergence-log';
import { checkReviewSummary } from '../lib/review-eligibility';
import { evaluateConvergence } from '../lib/review-convergence';
import { computeExactHeadClearedPasses, resolveNarrowManifestPair, verifyNarrowRecheckManifest } from '../lib/review-exact-head-clearing';
import { evaluateReviewStages } from '../lib/review-stages';
import { readManifest } from '../lib/review-pass';
import { summarizeReviewLoop } from '../lib/review-scope';
import { clearByReview, clearByTrailer } from '../lib/review-trailer-clearing';

const ROOT = path.resolve(import.meta.dir, '..');
const PLAN_BIN = path.join(ROOT, 'bin', 'gstack-review-plan');
const DISPATCH_BIN = path.join(ROOT, 'bin', 'gstack-review-dispatch');
const APPROVALS_BIN = path.join(ROOT, 'bin', 'gstack-approvals');
const REVIEW_LOG_BIN = path.join(ROOT, 'bin', 'gstack-review-log');

const tmps: string[] = [];
afterAll(() => {
  for (const d of tmps) fs.rmSync(d, { recursive: true, force: true });
});

function makeRepo(branch = 'feat/narrow-recheck') {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-scoped-recheck-'));
  tmps.push(base);
  const dir = path.join(base, 'repo');
  const origin = path.join(base, 'origin.git');
  const home = path.join(base, 'home');
  const stateRoot = path.join(base, 'state');
  const workDir = path.join(base, 'work');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(stateRoot, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    GSTACK_STATE_ROOT: stateRoot,
    GSTACK_HOME: stateRoot,
    GIT_AUTHOR_NAME: 'Test Dev',
    GIT_AUTHOR_EMAIL: 'dev@example.com',
    GIT_COMMITTER_NAME: 'Test Dev',
    GIT_COMMITTER_EMAIL: 'dev@example.com',
    GIT_TERMINAL_PROMPT: '0',
    GSTACK_REVIEW_CAP_MODE: undefined,
    GSTACK_CONVERGENCE_ROLLBACK: undefined,
    GSTACK_CONVERGENCE_DISABLED: undefined,
    GSTACK_CONVERGENCE_PILOT: undefined,
  };
  for (const k of ['GSTACK_REVIEW_CAP_MODE', 'GSTACK_CONVERGENCE_ROLLBACK', 'GSTACK_CONVERGENCE_DISABLED', 'GSTACK_CONVERGENCE_PILOT']) {
    delete env[k];
  }

  const git = (args: string[], cwd = dir) => {
    const r = spawnSync('git', args, { cwd, env, encoding: 'utf8', timeout: 30_000 });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
    return (r.stdout ?? '').trim();
  };

  git(['init', '--bare', '-q', origin], base);
  git(['init', '-q', '-b', 'main']);
  git(['remote', 'add', 'origin', origin]);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'README.md'), '# Sample App\n');
  fs.writeFileSync(path.join(dir, 'src', 'base.ts'), 'export const VERSION = 1;\n');
  git(['add', '-A']);
  git(['commit', '-qm', 'init']);
  git(['push', '-q', '-u', 'origin', 'main']);
  git(['checkout', '-q', '-b', branch]);
  const slugRes = spawnSync(path.join(ROOT, 'bin', 'gstack-slug'), [], {
    cwd: dir, env, encoding: 'utf8', timeout: 15_000,
  });
  if (slugRes.status !== 0) throw new Error(`gstack-slug failed: ${slugRes.stderr}`);

  const commitFile = (rel: string, content: string, msg: string) => {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    git(['add', '-A']);
    git(['commit', '-qm', msg]);
    const head = git(['rev-parse', 'HEAD']);
    const tree = git(['rev-parse', 'HEAD^{tree}']);
    return { head, tree };
  };

  const runPlan = (args: string[], extraEnv: Record<string, string | undefined> = {}) => {
    const mergedEnv = { ...env, ...extraEnv };
    for (const [k, v] of Object.entries(extraEnv)) if (v === undefined) delete mergedEnv[k];
    return spawnSync('bun', ['--no-env-file', '--config=/dev/null', PLAN_BIN, ...args], {
      cwd: dir, env: mergedEnv, encoding: 'utf8', timeout: 60_000,
    });
  };

  const runDispatch = (args: string[], extraEnv: Record<string, string | undefined> = {}) => {
    const mergedEnv = { ...env, ...extraEnv };
    for (const [k, v] of Object.entries(extraEnv)) if (v === undefined) delete mergedEnv[k];
    return spawnSync('bun', ['--no-env-file', '--config=/dev/null', DISPATCH_BIN, ...args], {
      cwd: dir, env: mergedEnv, encoding: 'utf8', timeout: 60_000,
    });
  };

  const runApprovals = (args: string[]) =>
    spawnSync('bun', ['--no-env-file', '--config=/dev/null', APPROVALS_BIN, ...args], {
      cwd: dir, env, encoding: 'utf8', timeout: 30_000,
    });

  const seedReviewHistory = (opts: {
    rounds: Array<{
      id: string;
      pass: number;
      head: string;
      tree: string;
      status: 'clean' | 'issues_found';
      round_kind?: 'full' | 'scoped';
      findings?: Array<Record<string, unknown>>;
      blocking_open?: string[];
      voices?: boolean;
      nativeVoiceOnly?: boolean;
      range_base?: string | null;
      tsOffsetMs?: number;
    }>;
  }) => {
    const summary = readBranchRoundSummary(dir, env, { base: 'main' })!;
    fs.mkdirSync(path.dirname(summary.file), { recursive: true });
    fs.mkdirSync(path.dirname(summary.review_log), { recursive: true });
    const now = Date.now();
    const ledgerRounds = opts.rounds.map((r, i) => {
      const ts = new Date(now - (r.tsOffsetMs ?? (opts.rounds.length - i + 1) * 60_000)).toISOString();
      return {
        id: r.id,
        pass_id: `p${r.pass}`,
        round_kind: r.round_kind ?? 'full',
        source: 'dispatch',
        head: r.head,
        tree: r.tree,
        wtree: r.tree,
        started_at: ts,
        completed_at: ts,
        status: r.status,
        blocking_open: r.blocking_open ?? [],
        evidence_paths: [],
      };
    });
    fs.writeFileSync(summary.file, JSON.stringify({
      v: 1, branch: summary.branch, slug: summary.slug, rounds: ledgerRounds, stops: [],
    }, null, 2));

    const logLines: string[] = [];
    for (let i = 0; i < opts.rounds.length; i++) {
      const r = opts.rounds[i]!;
      const ts = new Date(now - (r.tsOffsetMs ?? (opts.rounds.length - i + 1) * 60_000)).toISOString();
      logLines.push(JSON.stringify({
        skill: 'review',
        via: 'ship',
        timestamp: ts,
        pass: r.pass,
        status: r.status,
        completed: true,
        converged: r.status === 'clean',
        commit: r.head.slice(0, 7),
        commit_full: r.head,
        tree: r.tree,
        wtree: r.tree,
        dirty: false,
        review_scope: 'frozen',
        ...(r.range_base !== undefined ? { range_base: r.range_base } : {}),
        findings: r.findings ?? [],
        review_binding: { state: 'verified', started_at: ts, start_wtree: r.tree, end_wtree: r.tree },
      }));
      if (r.voices || r.nativeVoiceOnly) {
        logLines.push(JSON.stringify({
          skill: 'adversarial-review',
          via: 'ship',
          source: 'in-host',
          timestamp: ts,
          pass: r.pass,
          status: 'clean',
          completed: true,
          converged: true,
          commit: r.head.slice(0, 7),
          commit_full: r.head,
          tree: r.tree,
          wtree: r.tree,
          dirty: false,
          findings: [],
          review_binding: { state: 'verified', started_at: ts, start_wtree: r.tree, end_wtree: r.tree },
        }));
      }
      if (r.voices) {
        logLines.push(JSON.stringify({
          skill: 'codex-review',
          via: 'ship',
          source: 'outside',
          outside_provider: 'anthropic',
          outside_status: 'completed',
          timestamp: ts,
          pass: r.pass,
          status: 'clean',
          completed: true,
          converged: true,
          commit: r.head.slice(0, 7),
          commit_full: r.head,
          tree: r.tree,
          wtree: r.tree,
          dirty: false,
          findings: [],
          review_binding: { state: 'verified', started_at: ts, start_wtree: r.tree, end_wtree: r.tree },
        }));
      }
    }
    fs.writeFileSync(summary.review_log, logLines.join('\n') + '\n');
    return summary;
  };

  const withEnv = <T>(fn: () => T): T => {
    const prev = { HOME: process.env.HOME, GSTACK_STATE_ROOT: process.env.GSTACK_STATE_ROOT, GSTACK_HOME: process.env.GSTACK_HOME };
    process.env.HOME = home;
    process.env.GSTACK_STATE_ROOT = stateRoot;
    process.env.GSTACK_HOME = stateRoot;
    try { return fn(); } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
    }
  };

  return { dir, home, workDir, stateRoot, env, withEnv, git, commitFile, runPlan, runDispatch, runApprovals, seedReviewHistory };
}

const basePlanInput = (history: History, overrides: Partial<PlanInput> = {}): PlanInput => ({
  paths: ['src/formatter.ts'],
  perPath: [{ path: 'src/formatter.ts', lines: 120, binary: false }],
  diffLines: 120,
  gateTagged: 0,
  numbers: { publishes: false, claims: 0, fingerprint: '00000000' },
  adversarialRan: true,
  history,
  ...overrides,
});

describe('lib/review-depth narrowRepair scoped recheck unit contracts', () => {

  test('narrowRepair routes pass 2, post-round-2, and follow-up runs to scoped recheck with 1 focused reader', () => {
    for (const history of [
      { fullPasses: 1, last: 'full' as const, fixedBlocking: true, rangeRuntimeLines: 3, narrowRepair: true },
      { fullPasses: 2, last: 'full' as const, fixedBlocking: true, rangeRuntimeLines: 5, narrowRepair: true },
      { fullPasses: 0, last: 'none' as const, priorFull: 1, rangeRuntimeLines: 3, narrowRepair: true },
      { fullPasses: 0, last: 'none' as const, priorFull: 2, rangeRuntimeLines: 3, narrowRepair: true },
    ]) {
      const n = nextStep(history, 'standard');
      expect(n.step).toBe('scoped');
      expect(n.narrowRecheck).toBe(true);

      const plan = planReview(basePlanInput(history));
      expect(plan.next.step).toBe('scoped');
      expect(plan.dispatches).toHaveLength(1);
      expect(plan.dispatches[0]).toMatchObject({
        role: 'specialist',
        name: 'batched',
        effort: 'full',
        checklists: ['testing', 'reliability'],
      });
      expect(plan.dispatches[0]?.brief_profile).toBe(history.fixedBlocking ? undefined : 'light-reliability');
    }
  });

  test('narrowRepair fails closed on open blockers, gate edits, post-review, or oversized ranges', () => {
    expect(nextStep({ fullPasses: 1, last: 'full', fixedBlocking: true, blockingOpen: true, rangeRuntimeLines: 3, narrowRepair: true }, 'standard').step).toBe('stop');
    expect(nextStep({ fullPasses: 1, last: 'full', fixedBlocking: true, touchedGate: true, rangeRuntimeLines: 3, narrowRepair: true }, 'standard').step).toBe('full');
    expect(nextStep({ fullPasses: 1, last: 'full', fixedBelow: true, postReview: true, rangeRuntimeLines: 3, narrowRepair: true }, 'standard').step).toBe('full');
    expect(nextStep({ fullPasses: 1, last: 'full', fixedBlocking: true, rangeRuntimeLines: SCOPED_RANGE_LINES + 1, narrowRepair: true }, 'standard').step).toBe('full');
  });

  test('lean mode routes narrowRepair cleanly to 1 focused scoped reader', () => {
    const plan = planReview(basePlanInput(
      { fullPasses: 1, last: 'full', fixedBlocking: true, rangeRuntimeLines: 4, narrowRepair: true },
      { shape: { panel: 'off', readerModel: 'lane', platform: 'off', head: 'a'.repeat(40), platformReview: null } },
    ));
    expect(plan.mode).toBe('lean');
    expect(plan.next.step).toBe('scoped');
    expect(plan.dispatches).toHaveLength(1);
    expect(plan.dispatches[0]).toMatchObject({ role: 'specialist', name: 'batched', brief_profile: 'light-reliability' });
  });
});

describe('CLI scoped recheck, same-branch reuse, post-round-2 continuation, and fail-closed escalation', () => {
  const bigModule = (extra = '') =>
    Array.from({ length: 120 }, (_, i) => `export function fn${i}(x: number): number { return x + ${i}; }`).join('\n') + '\n' + extra;

  test('narrow 3-line single-function repair after prior full clean review routes to scoped recheck (1 reader on rangeBase)', () => {
    const fx = makeRepo('feat/narrow-3line-fix');
    const h1 = fx.commitFile('src/formatter.ts', bigModule(), 'feat: add formatter module');
    fx.seedReviewHistory({
      rounds: [{ id: 'r1', pass: 1, head: h1.head, tree: h1.tree, status: 'clean', voices: true }],
    });

    // Narrow 3-line repair touching only the already-reviewed module + its unit test.
    fx.commitFile('src/formatter.ts', bigModule('export function trimSafe(s: string): string {\n  return s ? s.trim() : "";\n}\n'), 'fix: guard empty string in formatter');
    fx.commitFile('test/formatter.test.ts', 'import { expect, test } from "bun:test";\ntest("trim", () => expect(true).toBe(true));\n', 'test: cover trimSafe');

    const planRes = fx.runPlan([
      '--base', 'main', '--pass', '1', '--last', 'full', '--fixed-blocking', '--adversarial-ran', '--range-base', h1.head, '--gate-tagged', '0', '--json',
    ]);
    expect(planRes.status, planRes.stderr).toBe(0);
    const plan = JSON.parse(planRes.stdout);
    expect(plan.next.step).toBe('scoped');
    expect(plan.next.narrowRecheck).toBe(true);
    expect(plan.dispatches).toHaveLength(1);
    expect(plan.dispatches[0]).toMatchObject({
      role: 'specialist',
      name: 'batched',
      effort: 'full',
      checklists: ['testing', 'reliability'],
    });
    expect(plan.dispatches[0]?.brief_profile).toBeUndefined();

    // Follow-up invocation with --pass 0 --last none --range-base also routes to scoped (never 5-reader full restart).
    const followUp = fx.runPlan(['--base', 'main', '--range-base', h1.head, '--gate-tagged', '0', '--json']);
    expect(followUp.status, followUp.stderr).toBe(0);
    const followPlan = JSON.parse(followUp.stdout);
    expect(followPlan.next.step).toBe('scoped');
    expect(followPlan.dispatches).toHaveLength(1);

    // gstack-review-dispatch stages the scoped manifest on rangeBase (not mergeBase) and records round_kind: 'scoped'.
    const outDir = path.join(fx.workDir, 'p2-scoped');
    const disp = fx.runDispatch([
      'pass', '--base', 'main', '--out', outDir, '--pass', 'p2',
      '--', '--pass', '1', '--last', 'full', '--fixed-blocking', '--adversarial-ran', '--range-base', h1.head, '--gate-tagged', '0',
    ]);
    expect(disp.status, disp.stdout + disp.stderr).toBe(0);
    const mf = readManifest(path.join(outDir, 'pass-manifest.json'));
    expect(mf.next).toBe('scoped');
    expect(mf.diff_base).toBe(h1.head);
    expect(mf.readers).toHaveLength(1);
    expect(mf.readers[0]?.reader).toBe('specialist-batched');
    const summary = readBranchRoundSummary(fx.dir, fx.env, { base: 'main' })!;
    expect(summary.scoped).toBe(1);
    expect(summary.full).toBe(1);
    expect(summary.rounds).toBe(2);
  }, 60_000);

  test('resolved unchanged HEAD (clean R1, clean R2, ruled R2) and non-behavior HEAD moves return NEXT: done with zero restart or spurious stop', () => {
    const fx = makeRepo('feat/same-branch-reuse');
    const h1 = fx.commitFile('src/formatter.ts', bigModule(), 'feat: formatter');

    // 1) Clean R1 with voices covered -> bare plan returns NEXT: done (no blanket 5-reader restart)
    fx.seedReviewHistory({
      rounds: [{ id: 'r1', pass: 1, head: h1.head, tree: h1.tree, status: 'clean', voices: true }],
    });
    const planR1 = JSON.parse(fx.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    expect(planR1.next.step).toBe('done');
    expect(planR1.dispatches).toEqual([]);
    const passR1 = fx.runDispatch(['pass', '--base', 'main', '--out', path.join(fx.workDir, 'noop-r1'), '--pass', 'p-noop', '--', '--gate-tagged', '0']);
    expect(passR1.status, passR1.stderr).toBe(0);
    expect(passR1.stdout).toContain('PASS: none next=done');

    // 2) Clean R1 WITHOUT voices -> never returns NEXT: done and keeps required Step 11 voices
    fx.seedReviewHistory({
      rounds: [{ id: 'r1', pass: 1, head: h1.head, tree: h1.tree, status: 'clean', voices: false }],
    });
    const planMissingVoices = JSON.parse(fx.runPlan(['--base', 'main', '--depth-floor', 'standard', '--gate-tagged', '0', '--json']).stdout);
    expect(planMissingVoices.next.step).not.toBe('done');
    expect(planMissingVoices.dispatches.some((d: { role: string }) => d.role === 'adversarial-native')).toBe(true);
    expect(planMissingVoices.dispatches.some((d: { role: string }) => d.role === 'outside-voice')).toBe(true);

    // 3) Clean R2 with voices covered -> returns NEXT: done (NOT spurious NEXT: stop / converged_zero_blockers!)
    const h2 = fx.commitFile('src/formatter.ts', bigModule('export const rev = 2;\n'), 'fix: r2 polish');
    fx.seedReviewHistory({
      rounds: [
        { id: 'r1', pass: 1, head: h1.head, tree: h1.tree, status: 'issues_found', blocking_open: ['src/formatter.ts:1:init'], findings: [{ root_cause_id: 'rc-1', fingerprint: 'src/formatter.ts:1:init', severity: 'high', blocking: true, action: 'open', path: 'src/formatter.ts', line: 1, summary: 'Init issue' }] },
        { id: 'r2', pass: 2, head: h2.head, tree: h2.tree, status: 'clean', voices: true },
      ],
    });
    const planR2 = JSON.parse(fx.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    expect(planR2.next.step).toBe('done');
    expect(planR2.dispatches).toEqual([]);

    // 4) Non-overlapping base merge on top of clean R2 -> HEAD moved with zero PR-own changes -> NEXT: done
    fx.git(['checkout', '-q', 'main']);
    fx.commitFile('docs/release-note.md', '# Unrelated main doc\n', 'docs: main advance');
    fx.git(['push', '-q', 'origin', 'main']);
    fx.git(['checkout', '-q', 'feat/same-branch-reuse']);
    fx.git(['merge', '-q', '--no-edit', 'origin/main']);
    const planMerged = JSON.parse(fx.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    expect(planMerged.next.step).toBe('done');
    expect(planMerged.dispatches).toEqual([]);

    // 5) Owner-ruled edit:<path> commit on top of clean R2 -> NEXT: done (no restart just because HEAD moved)
    const h3 = fx.commitFile('src/formatter.ts', bigModule('export const rev = 3;\n'), 'chore: ruled constant update');
    const ruleEdit = fx.runApprovals([
      'rule', '--finding', 'edit:src/formatter.ts', '--head', h3.head,
      '--reason', 'Approved minor constant tweak', '--by', 'Project Owner',
      '--words', 'Ship this constant update as a ruled edit',
    ]);
    expect(ruleEdit.status, ruleEdit.stderr).toBe(0);
    const planRuledEdit = JSON.parse(fx.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    expect(planRuledEdit.next.step).toBe('done');
    expect(planRuledEdit.dispatches).toEqual([]);

    // 6) Ruled-dispositioned R2 (issues_found with all blockers closed by owner ruling) -> unchanged HEAD returns NEXT: done
    const fxRuled = makeRepo('feat/ruled-r2-reuse');
    const rh1 = fxRuled.commitFile('src/formatter.ts', bigModule(), 'feat: formatter');
    const rh2 = fxRuled.commitFile('src/formatter.ts', bigModule('export const ok = true;\n'), 'fix: r1');
    fxRuled.seedReviewHistory({
      rounds: [
        { id: 'r1', pass: 1, head: rh1.head, tree: rh1.tree, status: 'issues_found', blocking_open: ['src/formatter.ts:1:b1'], findings: [{ root_cause_id: 'rc-r1', fingerprint: 'src/formatter.ts:1:b1', severity: 'high', blocking: true, action: 'open', path: 'src/formatter.ts', line: 1, summary: 'R1 issue' }] },
        { id: 'r2', pass: 2, head: rh2.head, tree: rh2.tree, status: 'issues_found', voices: true, blocking_open: ['src/formatter.ts:2:b2'], findings: [{ root_cause_id: 'rc-r2', fingerprint: 'src/formatter.ts:2:b2', severity: 'high', blocking: true, action: 'open', path: 'src/formatter.ts', line: 2, summary: 'R2 ruled issue' }] },
      ],
    });
    const ruleB2 = fxRuled.runApprovals([
      'rule', '--finding', 'src/formatter.ts:2:b2', '--head', rh2.head,
      '--reason', 'Confirmed intentional behavior', '--by', 'Project Owner',
      '--words', 'Ship with b2 ruled as intentional note',
    ]);
    expect(ruleB2.status, ruleB2.stderr).toBe(0);
    const planRuledR2 = JSON.parse(fxRuled.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    expect(planRuledR2.next.step).toBe('done');
    expect(planRuledR2.dispatches).toEqual([]);
  }, 90_000);

  test('post-round-2 unresolved defect stays blocking until fixed, then continues via targeted scoped verification (respecting fixed2 opt-out)', () => {
    const fx = makeRepo('feat/post-r2-targeted-verify');
    const h1 = fx.commitFile('src/formatter.ts', bigModule(), 'feat: formatter');
    const h2 = fx.commitFile('src/formatter.ts', bigModule('export const step = 2;\n'), 'fix: close first defect');
    fx.seedReviewHistory({
      rounds: [
        {
          id: 'r1', pass: 1, head: h1.head, tree: h1.tree, status: 'issues_found',
          blocking_open: ['src/formatter.ts:1:d1', 'src/formatter.ts:2:d2'],
          findings: [
            { root_cause_id: 'rc-d1', fingerprint: 'src/formatter.ts:1:d1', severity: 'high', blocking: true, action: 'open', path: 'src/formatter.ts', line: 1, summary: 'Defect 1' },
            { root_cause_id: 'rc-d2', fingerprint: 'src/formatter.ts:2:d2', severity: 'high', blocking: true, action: 'open', path: 'src/formatter.ts', line: 2, summary: 'Defect 2' },
          ],
        },
        {
          id: 'r2', pass: 2, head: h2.head, tree: h2.tree, status: 'issues_found', voices: true,
          blocking_open: ['src/formatter.ts:2:d2'],
          findings: [
            { root_cause_id: 'rc-d1', fingerprint: 'src/formatter.ts:1:d1', severity: 'high', blocking: true, action: 'closed', status: 'verified_closed', path: 'src/formatter.ts', line: 1, summary: 'Defect 1 fixed' },
            { root_cause_id: 'rc-d2', fingerprint: 'src/formatter.ts:2:d2', severity: 'high', blocking: true, action: 'open', path: 'src/formatter.ts', line: 2, summary: 'Defect 2 still open' },
          ],
        },
      ],
    });

    // Unfixed H2 keeps the unresolved blocker open and blocks shipping (fail-closed)
    const unfixedSummary = readBranchRoundSummary(fx.dir, fx.env, { base: 'main' })!;
    expect(unfixedSummary.evidence.valid).toBe(false);
    expect(unfixedSummary.unresolved_blockers).toEqual(['src/formatter.ts:2:d2']);

    // Narrow targeted repair commit H3 fixes the remaining defect -> continues with scoped recheck (1 reader on H2..H3)
    fx.commitFile('src/formatter.ts', bigModule('export const step = 3;\nexport const clean = true;\n'), 'fix: resolve defect 2');
    const planR3Res = fx.runPlan([
      '--base', 'main', '--pass', '2', '--last', 'full', '--fixed-blocking', '--adversarial-ran', '--range-base', h2.head, '--gate-tagged', '0', '--json',
    ]);
    expect(planR3Res.status, planR3Res.stderr).toBe(0);
    const planR3 = JSON.parse(planR3Res.stdout);
    expect(planR3.branch_round_cap.blocked).toBe(false);
    expect(planR3.branch_round_cap.mode).toBe('convergence-continue');
    expect(planR3.next.step).toBe('scoped');
    expect(planR3.dispatches).toHaveLength(1);

    // Explicit fixed2 rollback still refuses round 3 cleanly
    const fixed2Plan = JSON.parse(fx.runPlan([
      '--base', 'main', '--pass', '2', '--last', 'full', '--fixed-blocking', '--adversarial-ran', '--range-base', h2.head, '--gate-tagged', '0', '--json',
    ], { GSTACK_REVIEW_CAP_MODE: 'fixed2' }).stdout);
    expect(fixed2Plan.next.step).toBe('stop');
    expect(fixed2Plan.branch_round_cap.blocked).toBe(true);

    // Narrow follow-up edit after ruled-dispositioned R2 (stagnating count closed by verified owner ruling) also admits scoped recheck
    const fxRuled = makeRepo('feat/post-ruled-r2-narrow');
    const rh1 = fxRuled.commitFile('src/formatter.ts', bigModule(), 'feat: formatter');
    const rh2 = fxRuled.commitFile('src/formatter.ts', bigModule('export const v = 2;\n'), 'fix: r1');
    fxRuled.seedReviewHistory({
      rounds: [
        { id: 'r1', pass: 1, head: rh1.head, tree: rh1.tree, status: 'issues_found', blocking_open: ['src/formatter.ts:1:r1'], findings: [{ root_cause_id: 'rc-1', fingerprint: 'src/formatter.ts:1:r1', severity: 'high', blocking: true, action: 'open', path: 'src/formatter.ts', line: 1, summary: 'R1 issue' }] },
        { id: 'r2', pass: 2, head: rh2.head, tree: rh2.tree, status: 'issues_found', voices: true, blocking_open: ['src/formatter.ts:2:r2'], findings: [{ root_cause_id: 'rc-2', fingerprint: 'src/formatter.ts:2:r2', severity: 'high', blocking: true, action: 'open', path: 'src/formatter.ts', line: 2, summary: 'R2 issue' }] },
      ],
    });
    expect(fxRuled.runApprovals([
      'rule', '--finding', 'src/formatter.ts:2:r2', '--head', rh2.head,
      '--reason', 'Accepted tradeoff', '--by', 'Project Owner',
      '--words', 'Accept r2 as a ruled note',
    ]).status).toBe(0);
    fxRuled.commitFile('src/formatter.ts', bigModule('export const v = 3;\n'), 'fix: tiny follow-up tweak');
    const ruledR3 = JSON.parse(fxRuled.runPlan([
      '--base', 'main', '--pass', '2', '--last', 'full', '--fixed-below', '--adversarial-ran', '--range-base', rh2.head, '--gate-tagged', '0', '--json',
    ]).stdout);
    expect(ruledR3.branch_round_cap.blocked).toBe(false);
    expect(ruledR3.next.step).toBe('scoped');
    expect(ruledR3.dispatches).toHaveLength(1);
  }, 90_000);

  test('genuinely expanded risk (new code file, security/secret risk, gate path, deletion, or >150 runtime lines) escalates fail-closed to full review', () => {
    const scenarios: Array<{ name: string; mutate: (fx: ReturnType<typeof makeRepo>) => void }> = [
      {
        name: 'new production code file outside prior reviewed surface',
        mutate: fx => { fx.commitFile('src/new-subsystem.ts', 'export const extra = 1;\n', 'feat: add new subsystem'); },
      },
      {
        name: 'security/secret risk signal introduced in follow-up edit',
        mutate: fx => { fx.commitFile('src/formatter.ts', bigModule('import { execSync } from "node:child_process";\nexport const run = () => execSync("echo ok", { timeout: 30_000 });\n'), 'feat: shell call'); },
      },
      {
        name: 'gate-class workflow path touched',
        mutate: fx => { fx.commitFile('.github/workflows/ci.yml', 'name: ci\non: push\n', 'ci: add workflow'); },
      },
      {
        name: 'runtime lines exceed SCOPED_RANGE_LINES',
        mutate: fx => {
          const added = Array.from({ length: SCOPED_RANGE_LINES + 10 }, (_, i) => `export const extra${i} = ${i};`).join('\n') + '\n';
          fx.commitFile('src/formatter.ts', bigModule(added), 'feat: large expansion');
        },
      },
      {
        name: 'tracked file deletion escalates to full',
        mutate: fx => {
          fx.git(['rm', '-q', 'src/base.ts']);
          fx.git(['commit', '-qm', 'chore: delete tracked module']);
        },
      },
      {
        name: 'executable script addition escalates to full',
        mutate: fx => {
          const scriptPath = path.join(fx.dir, 'scripts', 'helper.sh');
          fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
          fs.writeFileSync(scriptPath, '#!/bin/sh\necho ok\n', { mode: 0o755 });
          fx.git(['add', '-A']);
          fx.git(['commit', '-qm', 'chore: add executable script']);
        },
      },
    ];

    for (const sc of scenarios) {
      const fx = makeRepo(`feat/escalate-${sc.name.slice(0, 12).replace(/[^a-z0-9]+/gi, '-')}`);
      const h1 = fx.commitFile('src/formatter.ts', bigModule(), 'feat: formatter');
      fx.seedReviewHistory({
        rounds: [{ id: 'r1', pass: 1, head: h1.head, tree: h1.tree, status: 'clean', voices: true }],
      });
      sc.mutate(fx);
      const res = fx.runPlan([
        '--base', 'main', '--pass', '1', '--last', 'full', '--fixed-blocking', '--adversarial-ran', '--range-base', h1.head, '--gate-tagged', '0', '--json',
      ]);
      expect(res.status, `${sc.name}: ${res.stderr}`).toBe(0);
      const plan = JSON.parse(res.stdout);
      expect(plan.next.step, sc.name).toBe('full');
      expect(plan.next.narrowRecheck, sc.name).toBeUndefined();
    }

    // Explicit --declare-risk escalates fail-closed to full review (both library and CLI)
    const fxDeclared = makeRepo('feat/escalate-declared-risk');
    const dh1 = fxDeclared.commitFile('src/formatter.ts', bigModule(), 'feat: formatter');
    fxDeclared.seedReviewHistory({
      rounds: [{ id: 'r1', pass: 1, head: dh1.head, tree: dh1.tree, status: 'clean', voices: true }],
    });
    fxDeclared.commitFile('src/formatter.ts', bigModule('export const tweak = 1;\n'), 'fix: tiny edit');
    const declaredPlan = JSON.parse(fxDeclared.runPlan([
      '--base', 'main', '--pass', '1', '--last', 'full', '--fixed-blocking', '--adversarial-ran', '--range-base', dh1.head, '--declare-risk', 'security', '--gate-tagged', '0', '--json',
    ]).stdout);
    expect(declaredPlan.next.step).toBe('full');
    expect(declaredPlan.next.narrowRecheck).toBeUndefined();
    expect(declaredPlan.dispatches.some((d: any) => d.role === 'red-team')).toBe(true);
    const libDeclared = planReview(basePlanInput(
      { fullPasses: 1, last: 'full', fixedBlocking: true, rangeRuntimeLines: 4, narrowRepair: true },
      { declared: ['security'] },
    ));
    expect(libDeclared.next.step).toBe('full');
    expect(libDeclared.next.narrowRecheck).toBeUndefined();
  }, 90_000);

  test('follow-up runs keep outside-voice coverage when numeric claims change or lack verified fingerprint coverage', () => {
    // Unit: panel & lean scoped rechecks dispatch outside-voice when numbers.publishes is true and reviewedNumbers is absent or mismatched
    const numbers = { publishes: true, claims: 1, fingerprint: 'fp-new' };
    const panelUncovered = planReview(basePlanInput(
      { fullPasses: 1, last: 'full', fixedBlocking: true, rangeRuntimeLines: 4, narrowRepair: true },
      { numbers },
    ));
    expect(panelUncovered.next.step).toBe('scoped');
    expect(panelUncovered.dispatches.some(d => d.role === 'outside-voice')).toBe(true);
    const panelCovered = planReview(basePlanInput(
      { fullPasses: 1, last: 'full', fixedBlocking: true, rangeRuntimeLines: 4, narrowRepair: true },
      { numbers, reviewedNumbers: 'fp-new' },
    ));
    expect(panelCovered.next.step).toBe('scoped');
    expect(panelCovered.dispatches.some(d => d.role === 'outside-voice')).toBe(false);
    const leanUncovered = planReview(basePlanInput(
      { fullPasses: 1, last: 'full', fixedBlocking: true, rangeRuntimeLines: 4, narrowRepair: true },
      { numbers, shape: { panel: 'off', readerModel: 'lane', platform: 'off', head: 'a'.repeat(40), platformReview: null } },
    ));
    expect(leanUncovered.next.step).toBe('scoped');
    expect(leanUncovered.dispatches.some(d => d.role === 'outside-voice')).toBe(true);

    // CLI: fresh plan with --range-base (no --reviewed-numbers) detects changed numeric claims in docs and dispatches outside-voice
    const fx = makeRepo('feat/scoped-numbers-claim');
    fx.commitFile('src/formatter.ts', bigModule(), 'feat: formatter');
    const h1 = fx.commitFile('docs/bench.md', '# Bench\n\nLatency is 14.2 ms at p99 across 100 runs.\n', 'docs: initial latency claim');
    fx.seedReviewHistory({
      rounds: [{ id: 'r1', pass: 1, head: h1.head, tree: h1.tree, status: 'clean', voices: true }],
    });

    // Narrow non-claim code fix keeps prior verified fingerprint -> outside-voice stays skipped
    const h2 = fx.commitFile('src/formatter.ts', bigModule('export const cleanFix = 1;\n'), 'fix: narrow code fix');
    const unchangedNumbers = JSON.parse(fx.runPlan([
      '--base', 'main', '--range-base', h1.head, '--gate-tagged', '0', '--json',
    ]).stdout);
    expect(unchangedNumbers.next.step).toBe('scoped');
    expect(unchangedNumbers.dispatches.map((d: any) => d.role)).toEqual(['specialist']);

    // Changing the numeric claim in docs without --reviewed-numbers -> outside-voice is dispatched
    fx.commitFile('docs/bench.md', '# Bench\n\nLatency dropped to 3.1 ms (4.6x faster) at p99 across 500 runs.\n', 'docs: update latency claim');
    const changedNumbers = JSON.parse(fx.runPlan([
      '--base', 'main', '--range-base', h1.head, '--gate-tagged', '0', '--json',
    ]).stdout);
    expect(changedNumbers.next.step).toBe('scoped');
    expect(changedNumbers.dispatches.some((d: any) => d.role === 'outside-voice')).toBe(true);
    expect(h2.head).not.toBe(h1.head);
  }, 90_000);

  test('fail-closed hardening: whole-PR risk/full/targeted/errors, lean voices, single native voice, empty issues_found, base-merge targeted, [skip ci], and ruled numeric claims', () => {
    // 1) Whole-PR risk, gate, full depth, pass1Depth=full, targeted classes, or classifier errors never downgrade to narrowRecheck
    const riskyWhole = planReview(basePlanInput(
      { fullPasses: 1, last: 'full', fixedBlocking: true, rangeRuntimeLines: 3, narrowRepair: true },
      { added: { 'src/formatter.ts': ['export const run = () => execSync("echo 1", { timeout: 1000 });'] } },
    ));
    expect(riskyWhole.next.step).toBe('full');
    expect(riskyWhole.next.narrowRecheck).toBeUndefined();

    const pass1Full = planReview(basePlanInput(
      { fullPasses: 1, last: 'full', fixedBlocking: true, pass1Depth: 'full', rangeRuntimeLines: 3, narrowRepair: true },
    ));
    expect(pass1Full.next.step).toBe('full');
    expect(pass1Full.next.narrowRecheck).toBeUndefined();

    const targetedPr = planReview(basePlanInput(
      { fullPasses: 1, last: 'full', fixedBlocking: true, rangeRuntimeLines: 3, narrowRepair: true },
      { targeted: { classes: ['auth'], ran: true } },
    ));
    expect(targetedPr.next.step).toBe('full');
    expect(targetedPr.next.narrowRecheck).toBeUndefined();

    // 2) leanPlan dispatches native voice reader when adversarialRan is false on narrowRecheck
    const leanPendingVoices = planReview(basePlanInput(
      { fullPasses: 1, last: 'full', fixedBlocking: true, rangeRuntimeLines: 4, narrowRepair: true },
      { adversarialRan: false, shape: { panel: 'off', readerModel: 'lane', platform: 'off', head: 'a'.repeat(40), platformReview: null } },
    ));
    expect(leanPendingVoices.mode).toBe('lean');
    expect(leanPendingVoices.next.step).toBe('scoped');
    expect(leanPendingVoices.dispatches.some(d => d.role === 'adversarial-native')).toBe(true);

    // 3) Single native voice (adversarial-review clean only) covers native voice but NOT outside-voice;
    //    a clean voices_only ledger record without a verified outside-voice row never marks outside-voice covered either.
    const fxVoice = makeRepo('feat/single-voice-no-outside');
    const vh1 = fxVoice.commitFile('src/formatter.ts', bigModule(), 'feat: formatter');
    const voiceSummary = fxVoice.seedReviewHistory({
      rounds: [{ id: 'r1', pass: 1, head: vh1.head, tree: vh1.tree, status: 'clean', nativeVoiceOnly: true }],
    });
    fxVoice.git(['commit', '--allow-empty', '-m', 'chore: empty marker']);
    const planOnlyNative = JSON.parse(fxVoice.runPlan(['--base', 'main', '--depth-floor', 'standard', '--gate-tagged', '0', '--json']).stdout);
    expect(planOnlyNative.next.step).toBe('voices');
    expect(planOnlyNative.dispatches.some((d: any) => d.role === 'outside-voice')).toBe(true);
    expect(planOnlyNative.dispatches.some((d: any) => d.role === 'adversarial-native')).toBe(false);
    // Even if a clean voices_only ledger record exists on the same pass without a verified outside-voice row,
    // voicesCoveredAt still refuses to treat outside-voice as covered (never returns NEXT: done).
    const ledgerObj = JSON.parse(fs.readFileSync(voiceSummary.file, 'utf8'));
    const r0Ts = ledgerObj.rounds[0].started_at;
    ledgerObj.rounds[0].run = 'run-v';
    ledgerObj.rounds.push({
      id: 'v1', run: 'run-v', pass_id: 'adversarial-review', round_kind: 'full', source: 'review-log', voices_only: true,
      head: vh1.head, tree: vh1.tree, wtree: vh1.tree, started_at: r0Ts, completed_at: r0Ts,
      status: 'clean', blocking_open: [], evidence_paths: [],
    });
    fs.writeFileSync(voiceSummary.file, JSON.stringify(ledgerObj, null, 2));
    const planWithLedgerVoicesOnly = JSON.parse(fxVoice.runPlan(['--base', 'main', '--depth-floor', 'standard', '--gate-tagged', '0', '--json']).stdout);
    expect(planWithLedgerVoicesOnly.next.step).not.toBe('done');

    // 4) Unruled issues_found with empty blocking_open stays NEXT: full after a base merge
    const fxEmpty = makeRepo('feat/empty-issues-found');
    const eh1 = fxEmpty.commitFile('src/formatter.ts', bigModule(), 'feat: formatter');
    fxEmpty.seedReviewHistory({
      rounds: [{ id: 'r1', pass: 1, head: eh1.head, tree: eh1.tree, status: 'issues_found', blocking_open: [], voices: true }],
    });
    fxEmpty.git(['checkout', '-q', 'main']);
    fxEmpty.commitFile('docs/unrelated.md', '# Main doc\n', 'docs: advance main');
    fxEmpty.git(['push', '-q', 'origin', 'main']);
    fxEmpty.git(['checkout', '-q', 'feat/empty-issues-found']);
    fxEmpty.git(['merge', '-q', '--no-edit', 'origin/main']);
    const planEmptyIssues = JSON.parse(fxEmpty.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    expect(planEmptyIssues.next.step).toBe('full');

    // 5) Base merge on targeted PR without --targeted-ran keeps targeted; empty [skip ci] commit escalates to full
    const fxSkip = makeRepo('feat/skip-ci-empty');
    const sh1 = fxSkip.commitFile('src/formatter.ts', bigModule(), 'feat: formatter');
    fxSkip.seedReviewHistory({
      rounds: [{ id: 'r1', pass: 1, head: sh1.head, tree: sh1.tree, status: 'clean', voices: true }],
    });
    fxSkip.git(['commit', '--allow-empty', '-qm', 'chore: trigger [skip ci]']);
    const planSkipCi = JSON.parse(fxSkip.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    expect(planSkipCi.next.step).toBe('full');

    // 6) Ruled edit changing published numeric claims on bare plan keeps outside-voice (never NEXT: done)
    const fxNum = makeRepo('feat/ruled-numbers-moved');
    fxNum.commitFile('src/formatter.ts', bigModule(), 'feat: formatter');
    const nh1 = fxNum.commitFile('docs/bench.md', '# Bench\n\nLatency is 14.2 ms at p99.\n', 'docs: v1 numbers');
    fxNum.seedReviewHistory({
      rounds: [{ id: 'r1', pass: 1, head: nh1.head, tree: nh1.tree, status: 'clean', voices: true }],
    });
    const nh2 = fxNum.commitFile('docs/bench.md', '# Bench\n\nLatency is 2.1 ms (6.7x faster) at p99.\n', 'docs: v2 numbers');
    expect(fxNum.runApprovals([
      'rule', '--finding', 'edit:docs/bench.md', '--head', nh2.head,
      '--reason', 'Doc text update', '--by', 'Project Owner', '--words', 'Approve bench doc update',
    ]).status).toBe(0);
    const planRuledNum = JSON.parse(fxNum.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    expect(planRuledNum.next.step).toBe('voices');
    expect(planRuledNum.dispatches.some((d: any) => d.role === 'outside-voice')).toBe(true);
  }, 120_000);

  test('convergence & dispatch parity: unaccounted prior blocker stays blocked, clean scoped pass inherits voices without cap deadlock, and moved-HEAD reuse agrees across plan & pass', () => {
    // 1) Ruled R2 with an unaccounted R1 blocker in another file stays BLOCKED (stop_evidence_incomplete)
    const fxUnacc = makeRepo('feat/unaccounted-r1-blocker');
    fxUnacc.commitFile('src/other.ts', 'export const other = 1;\n', 'feat: other module');
    const uh1 = fxUnacc.commitFile('src/formatter.ts', bigModule(), 'feat: formatter');
    const uh2 = fxUnacc.commitFile('src/formatter.ts', bigModule('export const v = 2;\n'), 'fix: formatter only');
    fxUnacc.seedReviewHistory({
      rounds: [
        {
          id: 'r1', pass: 1, head: uh1.head, tree: uh1.tree, status: 'issues_found',
          blocking_open: ['src/other.ts:1:missing-guard'],
          findings: [{ root_cause_id: 'rc-other', fingerprint: 'src/other.ts:1:missing-guard', severity: 'high', blocking: true, action: 'open', path: 'src/other.ts', line: 1, summary: 'Other blocker' }],
        },
        {
          id: 'r2', pass: 2, head: uh2.head, tree: uh2.tree, status: 'issues_found', voices: true,
          blocking_open: ['src/formatter.ts:2:fmt-issue'],
          findings: [{ root_cause_id: 'rc-fmt', fingerprint: 'src/formatter.ts:2:fmt-issue', severity: 'high', blocking: true, action: 'open', path: 'src/formatter.ts', line: 2, summary: 'Formatter blocker' }],
        },
      ],
    });
    expect(fxUnacc.runApprovals([
      'rule', '--finding', 'src/formatter.ts:2:fmt-issue', '--head', uh2.head,
      '--reason', 'Accepted formatter behavior', '--by', 'Project Owner', '--words', 'Ship with fmt-issue ruled',
    ]).status).toBe(0);
    fxUnacc.commitFile('src/formatter.ts', bigModule('export const v = 3;\n'), 'fix: tiny tweak');
    const gateRes = evaluateDispatchGate(fxUnacc.dir, fxUnacc.env, {
      kind: 'plan', nextStep: 'full', pass: 2, last: 'full', base: 'main',
    });
    expect(gateRes?.allowed).toBe(false);

    // 2) Clean anchored scoped Pass 2 (voices covered on Pass 1) returns NEXT: done on H2 AND after pure base merge H3 with zero cap-refusal poisoning
    const fxScoped = makeRepo('feat/scoped-voice-inherit-and-parity');
    const sh1 = fxScoped.commitFile('src/formatter.ts', bigModule(), 'feat: formatter');
    const sh2 = fxScoped.commitFile('src/formatter.ts', bigModule('export const safe = true;\n'), 'fix: narrow fix');
    fxScoped.seedReviewHistory({
      rounds: [
        { id: 'r1', pass: 1, head: sh1.head, tree: sh1.tree, status: 'clean', voices: true },
        { id: 'r2', pass: 2, head: sh2.head, tree: sh2.tree, status: 'clean', round_kind: 'scoped', range_base: sh1.head, voices: false },
      ],
    });
    const planAtH2 = JSON.parse(fxScoped.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    expect(planAtH2.next.step).toBe('done');
    expect(planAtH2.dispatches).toEqual([]);

    // Pure base merge H3 on top of clean anchored scoped Pass 2 at 2/2: both plan and dispatch pass return done/PASS: none without poisoning ledger
    fxScoped.git(['checkout', '-q', 'main']);
    fxScoped.commitFile('docs/main-only.md', '# Main\n', 'docs: main');
    fxScoped.git(['push', '-q', 'origin', 'main']);
    fxScoped.git(['checkout', '-q', 'feat/scoped-voice-inherit-and-parity']);
    fxScoped.git(['merge', '-q', '--no-edit', 'origin/main']);
    const planAtH3 = JSON.parse(fxScoped.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    expect(planAtH3.next.step).toBe('done');
    const passAtH3 = fxScoped.runDispatch(['pass', '--base', 'main', '--out', path.join(fxScoped.workDir, 'p3-noop'), '--pass', 'p3', '--', '--gate-tagged', '0']);
    expect(passAtH3.status, passAtH3.stdout + passAtH3.stderr).toBe(0);
    expect(passAtH3.stdout).toContain('PASS: none next=done');
    expect(readBranchRoundSummary(fxScoped.dir, fxScoped.env, { base: 'main' })!.stops).toEqual([]);

    // 3) Clean Step 9 Pass 2 at cap 2/2 BEFORE voices returns NEXT: voices (not NEXT: full / stop)
    const fxVoicesAtCap = makeRepo('feat/voices-at-cap');
    const ch1 = fxVoicesAtCap.commitFile('src/formatter.ts', bigModule(), 'feat: formatter');
    const ch2 = fxVoicesAtCap.commitFile('src/formatter.ts', bigModule('export const v2 = 2;\n'), 'fix: r2');
    fxVoicesAtCap.seedReviewHistory({
      rounds: [
        { id: 'r1', pass: 1, head: ch1.head, tree: ch1.tree, status: 'clean', voices: false },
        { id: 'r2', pass: 2, head: ch2.head, tree: ch2.tree, status: 'clean', voices: false },
      ],
    });
    const planCapVoices = JSON.parse(fxVoicesAtCap.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    expect(planCapVoices.next.step).toBe('voices');
    expect(planCapVoices.branch_round_cap.blocked).toBe(false);

    // 4) Scoped clean round retains untouched prior-round blocker in another file (fail-closed)
    const fxUntouched = makeRepo('feat/scoped-retains-untouched');
    fxUntouched.commitFile('src/other.ts', 'export const y = 1;\n', 'feat: other');
    const th1 = fxUntouched.commitFile('src/formatter.ts', bigModule(), 'feat: formatter');
    const th2 = fxUntouched.commitFile('src/formatter.ts', bigModule('export const z = 2;\n'), 'fix: formatter only');
    fxUntouched.seedReviewHistory({
      rounds: [
        { id: 'r1', pass: 1, head: th1.head, tree: th1.tree, status: 'issues_found', blocking_open: ['src/other.ts:1:open-bug'], findings: [{ root_cause_id: 'rc-o', fingerprint: 'src/other.ts:1:open-bug', severity: 'high', blocking: true, action: 'open', path: 'src/other.ts', line: 1, summary: 'Untouched bug' }] },
        { id: 'r2', pass: 2, head: th2.head, tree: th2.tree, status: 'clean', round_kind: 'scoped', range_base: th1.head },
      ],
    });
    const retainedSummary = readBranchRoundSummary(fxUntouched.dir, fxUntouched.env, { base: 'main' })!;
    expect(retainedSummary.unresolved_blockers).toContain('src/other.ts:1:open-bug');
    expect(retainedSummary.evidence.valid).toBe(false);
  }, 120_000);

  test('narrow-recheck clearing end-to-end: authoritative scoped log, verifyNarrowRecheckManifest, clearByReview/Trailer, checkReviewSummary, delegated voices, lean mode, and security/exclude rejections', () => {
    const fx = makeRepo('feat/narrow-clearing-e2e');
    const runLog = (args: string[]) => spawnSync(REVIEW_LOG_BIN, args, { cwd: fx.dir, env: fx.env, encoding: 'utf8', timeout: 60_000 });
    const sinceIso = new Date(Date.now() - 5_000).toISOString();

    fx.commitFile('src/other.ts', 'export const otherVal = 1;\n', 'feat: other module');
    const h1 = fx.commitFile('src/formatter.ts', bigModule(), 'feat: formatter');
    const p1Dir = path.join(fx.workDir, 'run-e2e', 'p1');
    const p2Dir = path.join(fx.workDir, 'run-e2e', 'p2');
    const pass1 = fx.runDispatch(['pass', '--base', 'main', '--out', p1Dir, '--pass', 'p1', '--', '--gate-tagged', '0']);
    expect(pass1.status, pass1.stdout + pass1.stderr).toBe(0);

    const mf1Path = path.join(p1Dir, 'pass-manifest.json');
    const ledger1Path = path.join(p1Dir, 'review-ledger.jsonl');
    const merged1Path = path.join(p1Dir, 'merged.jsonl');
    const judged1Path = path.join(p1Dir, 'judged.jsonl');
    const mf1 = readManifest(mf1Path)!;
    const spec1 = mf1.readers.find(r => r.reader === 'specialist-batched')!;
    const spec1Sent = path.join(p1Dir, 'sent-spec.md');
    fs.copyFileSync(spec1.file!, spec1Sent);
    expect(fx.runDispatch(['sent', '--ledger', ledger1Path, '--role', 'specialist-batched', '--sent', spec1Sent]).status).toBe(0);
    const spec1Out = path.join(p1Dir, 'spec1.out.txt');
    const blockerFp = 'src/formatter.ts:1:reliability';
    const blockerJson = JSON.stringify({ severity: 'CRITICAL', confidence: 9, path: 'src/formatter.ts', line: 1, category: 'reliability', summary: 'Fix formatter guard', fix: 'Add guard', fingerprint: blockerFp, specialist: 'reliability' });
    fs.writeFileSync(spec1Out, 'REVIEWED_TREE: ' + h1.tree + ' ' + fx.dir + '\nREVIEW_VERDICT: blocking=1 at=src/formatter.ts:1\n' + blockerJson + '\n');
    expect(fx.runDispatch(['mark', '--manifest', mf1Path, '--reader', 'specialist-batched', '--state', 'intent']).status).toBe(0);
    expect(fx.runDispatch(['mark', '--manifest', mf1Path, '--reader', 'specialist-batched', '--state', 'created', '--path', '1']).status).toBe(0);
    expect(fx.runDispatch(['collect', '--ledger', ledger1Path, '--role', 'specialist-batched', '--output', spec1Out, '--merged', merged1Path, '--manifest', mf1Path]).status).toBe(0);
    expect(fx.runDispatch(['mark', '--manifest', mf1Path, '--reader', 'specialist-batched', '--state', 'collected', '--path', '1']).status).toBe(0);
    fs.writeFileSync(judged1Path, JSON.stringify({ id: 'specialist-batched#1', severity: 'CRITICAL' }) + '\n');
    expect(fx.runDispatch(['judge', '--ledger', ledger1Path, '--merged', merged1Path, '--judged', judged1Path]).status).toBe(0);

    const tok1 = runLog(['--start', 'review']).stdout.trim();
    expect(tok1).toMatch(/^[0-9a-f-]{36}$/i);
    expect(fx.runDispatch(['mark', '--manifest', mf1Path, '--log-start', 'review', '--token', tok1]).status).toBe(0);
    const fin1 = runLog(['--finish', tok1, '--payload', JSON.stringify({
      skill: 'review', via: 'ship', pass: 1, status: 'issues_found', review_scope: 'frozen', completed: true, converged: false,
      findings: [{ ledger_id: 'p1/specialist-batched#1', severity: 'CRITICAL', path: 'src/formatter.ts', line: 1, category: 'reliability', fingerprint: blockerFp, summary: 'Fix formatter guard', action: 'open', blocking: true }],
    })]);
    expect(fin1.status, fin1.stdout + fin1.stderr).toBe(0);

    const h2 = fx.commitFile('src/formatter.ts', bigModule('export const fixedGuard = true;\n').replace('return x + 0;', 'return x + 100;'), 'fix: repair formatter guard');

    const pass2 = fx.runDispatch(['pass', '--base', 'main', '--out', p2Dir, '--pass', 'p2', '--', '--pass', '1', '--last', 'full', '--fixed-blocking', '--range-base', h1.head, '--gate-tagged', '0', '--adversarial-ran']);
    expect(pass2.status, pass2.stdout + pass2.stderr).toBe(0);
    const mf2Path = path.join(p2Dir, 'pass-manifest.json');
    const ledger2Path = path.join(p2Dir, 'review-ledger.jsonl');
    const merged2Path = path.join(p2Dir, 'merged.jsonl');
    const judged2Path = path.join(p2Dir, 'judged.jsonl');
    const mf2 = readManifest(mf2Path)!;
    expect(mf2.next).toBe('scoped');
    expect((mf2 as any).narrow_recheck).toBe(true);
    expect((mf2 as any).range_base).toBe(h1.head);
    const spec2 = mf2.readers.find(r => r.reader === 'specialist-batched')!;
    const spec2Sent = path.join(p2Dir, 'sent-spec2.md');
    fs.copyFileSync(spec2.file!, spec2Sent);
    expect(fx.runDispatch(['sent', '--ledger', ledger2Path, '--role', 'specialist-batched', '--sent', spec2Sent]).status).toBe(0);
    const spec2Out = path.join(p2Dir, 'spec2.out.txt');
    fs.writeFileSync(spec2Out, 'REVIEWED_TREE: ' + h2.tree + ' ' + fx.dir + '\nREVIEW_VERDICT: blocking=0 at=none\nNO FINDINGS\n');
    expect(fx.runDispatch(['mark', '--manifest', mf2Path, '--reader', 'specialist-batched', '--state', 'intent']).status).toBe(0);
    expect(fx.runDispatch(['mark', '--manifest', mf2Path, '--reader', 'specialist-batched', '--state', 'created', '--path', '2']).status).toBe(0);
    expect(fx.runDispatch(['collect', '--ledger', ledger2Path, '--role', 'specialist-batched', '--output', spec2Out, '--merged', merged2Path, '--manifest', mf2Path]).status).toBe(0);
    expect(fx.runDispatch(['mark', '--manifest', mf2Path, '--reader', 'specialist-batched', '--state', 'collected', '--path', '2']).status).toBe(0);
    expect(fx.runDispatch(['judge', '--ledger', ledger2Path, '--merged', merged2Path, '--judged', judged2Path]).status).toBe(0);

    const tok2 = runLog(['--start', 'review']).stdout.trim();
    expect(tok2).toMatch(/^[0-9a-f-]{36}$/i);
    expect(fx.runDispatch(['mark', '--manifest', mf2Path, '--log-start', 'review', '--token', tok2]).status).toBe(0);
    const fin2 = runLog(['--finish', tok2, '--payload', JSON.stringify({
      skill: 'review', via: 'ship', pass: 2, status: 'clean', review_scope: 'frozen', completed: true, converged: true, range_base: h1.head, findings: [],
    })]);
    expect(fin2.status, fin2.stdout + fin2.stderr).toBe(0);

    fx.withEnv(() => {
      const sum = readBranchRoundSummary(fx.dir, fx.env, { base: 'main' })!;
      const rows = fs.readFileSync(sum.review_log, 'utf8').trim().split('\n').map(l => JSON.parse(l));
      const p2Row = rows.filter((r: any) => r.skill === 'review').at(-1);
      expect(p2Row.scope).toBe('scoped');
      const loop = summarizeReviewLoop(rows, sinceIso);
      expect(loop.scoped).toBe(1);

      const resolvedPair = resolveNarrowManifestPair(undefined, ledger2Path);
      expect(resolvedPair).toEqual({ manifestPath: mf2Path, ledgerPath: ledger2Path });
      const verified = verifyNarrowRecheckManifest(fx.dir, 'main', h2.head, h2.tree, mf2Path, ledger2Path);
      expect(verified).not.toBeNull();
      expect(verified!.anchorHead).toBe(h1.head);
      expect(verified!.rangeChangedPaths.has('src/formatter.ts')).toBe(true);

      const openList = [{ id: 'p1/specialist-batched#1', fingerprint: blockerFp }];
      expect(clearByReview(fx.dir, { head: h2.head, baseRef: 'origin/main', rows, open: openList })).toEqual([]);
      expect(clearByReview(fx.dir, { head: h2.head, baseRef: 'origin/main', rows, open: openList, verifiedNarrowRecheck: verified! })).toHaveLength(1);

      // Verify computeExactHeadClearedPasses clears Pass 1 via Pass 2 narrow recheck on exact HEAD h2
      const mf2Final = readManifest(mf2Path)!;
      const p2Stages = evaluateReviewStages({ ledger: ledger2Path, manifest: mf2Final, workdir: fx.dir, workdirClean: true, base: 'main', head: h2.head });
      expect(p2Stages.review_complete, JSON.stringify(p2Stages)).toBe(true);
      const exactCleared = computeExactHeadClearedPasses({
        workdir: fx.dir,
        head: h2.head,
        base: 'main',
        since: sinceIso,
        run: path.join(fx.workDir, 'run-e2e'),
        files: [ledger1Path, ledger2Path],
        rows,
        ledgers: [[{ id: 'specialist-batched#1', key: 'p1/specialist-batched#1', locus: 'src/formatter.ts:1' }], []],
        ledgerPasses: [{ name: 'p1', started: Date.now() - 2000, judged: true, ids: ['p1/specialist-batched#1'] }, { name: 'p2', started: Date.now() - 1000, judged: true, ids: [] }],
        runStages: p2Stages,
        reviewedTree: h2.tree,
      });
      expect(exactCleared.clearedFileIndices.has(0)).toBe(true);
      expect(exactCleared.clearedPassNumbers.has(1)).toBe(true);
      expect(checkReviewSummary(fx.dir, ['--base', 'main', '--since', sinceIso, '--no-ledger'])).toBeUndefined();

      const secFp = 'src/formatter.ts:1:security';
      const secRows = [
        { ...rows[0], findings: [{ ledger_id: 'sf-a1b2c3d4e5f6', severity: 'CRITICAL', path: 'src/formatter.ts', line: 1, category: 'security', fingerprint: secFp, summary: 'Sec issue', action: 'open', blocking: true }] },
        p2Row,
      ];
      expect(clearByReview(fx.dir, { head: h2.head, baseRef: 'origin/main', rows: secRows, open: [{ id: 'sf-a1b2c3d4e5f6', fingerprint: secFp }], verifiedNarrowRecheck: verified! })).toEqual([]);

      const docsFp = 'docs/guide.md:1:accuracy';
      const docsManifest = { ...mf2, readers: [{ ...spec2, exclude: ':(exclude)docs/guide.md' }] };
      expect(clearByReview(fx.dir, {
        head: h2.head, baseRef: 'origin/main',
        rows: [{ ...rows[0], findings: [{ ledger_id: 'p1/red-team#1', severity: 'CRITICAL', path: 'docs/guide.md', line: 1, category: 'accuracy', fingerprint: docsFp, summary: 'Doc bug', action: 'open', blocking: true }] }, p2Row],
        open: [{ id: 'p1/red-team#1', fingerprint: docsFp }],
        verifiedNarrowRecheck: { ...verified!, rangeChangedPaths: new Set(['docs/guide.md']), excludedManifests: [docsManifest] },
      })).toEqual([]);

      const untouchedFp = 'src/other.ts:1:reliability';
      const trailerCommit = fx.commitFile('src/formatter.ts', bigModule('export const fixedGuard = 2;\n').replace('return x + 0;', 'return x + 101;'), 'fix: touch formatter only\n\nReview-Finding: p1/specialist-batched#2');
      const scopedAtH3 = { ...p2Row, commit: trailerCommit.head.slice(0, 7), commit_full: trailerCommit.head, tree: trailerCommit.tree, wtree: trailerCommit.tree, review_binding: { ...p2Row.review_binding, start_wtree: trailerCommit.tree, end_wtree: trailerCommit.tree } };
      const untouchedRows = [
        { ...rows[0], findings: [{ ledger_id: 'p1/specialist-batched#2', severity: 'CRITICAL', path: 'src/other.ts', line: 1, category: 'reliability', fingerprint: untouchedFp, summary: 'Untouched bug', action: 'open', blocking: true }] },
        scopedAtH3,
      ];
      expect(clearByTrailer(fx.dir, { head: trailerCommit.head, baseRef: 'origin/main', rows: untouchedRows, open: [{ id: 'p1/specialist-batched#2', fingerprint: untouchedFp }] })).toEqual([]);
      expect(clearByTrailer(fx.dir, { head: trailerCommit.head, baseRef: 'origin/main', rows: untouchedRows, open: [{ id: 'p1/specialist-batched#2', fingerprint: untouchedFp }], verifiedNarrowRecheck: { ...verified!, reviewHead: trailerCommit.head, reviewTree: trailerCommit.tree } })).toEqual([]);

      const badDir = path.join(fx.workDir, 'bad-mf');
      fs.mkdirSync(badDir, { recursive: true });
      fs.symlinkSync(mf2Path, path.join(badDir, 'pass-manifest.json'));
      fs.copyFileSync(ledger2Path, path.join(badDir, 'review-ledger.jsonl'));
      expect(verifyNarrowRecheckManifest(fx.dir, 'main', h2.head, h2.tree, path.join(badDir, 'pass-manifest.json'), path.join(badDir, 'review-ledger.jsonl'))).toBeNull();

      const mfCopyDir = path.join(fx.workDir, 'delegated-test', 'p2');
      fs.mkdirSync(mfCopyDir, { recursive: true });
      const mfCopy = JSON.parse(fs.readFileSync(mf2Path, 'utf8'));
      mfCopy.out = mfCopyDir;
      mfCopy.ledger = path.join(mfCopyDir, 'review-ledger.jsonl');
      mfCopy.readers.push({ reader: 'outside-voice', stage: 'voices', state: 'planned', role: 'outside-voice', effort: 'host' });
      fs.writeFileSync(path.join(mfCopyDir, 'pass-manifest.json'), JSON.stringify(mfCopy, null, 2));
      fs.copyFileSync(ledger2Path, path.join(mfCopyDir, 'review-ledger.jsonl'));
      expect(verifyNarrowRecheckManifest(fx.dir, 'main', h2.head, h2.tree, path.join(mfCopyDir, 'pass-manifest.json'), path.join(mfCopyDir, 'review-ledger.jsonl'))).toBeNull();

      const leanDir = path.join(fx.workDir, 'lean-test', 'p2');
      fs.mkdirSync(leanDir, { recursive: true });
      const leanMf = JSON.parse(fs.readFileSync(mf2Path, 'utf8'));
      leanMf.out = leanDir;
      leanMf.ledger = path.join(leanDir, 'review-ledger.jsonl');
      leanMf.readers = [{ ...leanMf.readers[0], reader: 'adversarial-native', role: 'adversarial-native', checklists: ['testing', 'state-machines', 'reliability'] }];
      fs.writeFileSync(path.join(leanDir, 'pass-manifest.json'), JSON.stringify(leanMf, null, 2));
      const leanLedgerLines = fs.readFileSync(ledger2Path, 'utf8').trim().split('\n').map(l => {
        const ev = JSON.parse(l);
        if (ev.reader === 'specialist-batched') ev.reader = 'adversarial-native';
        if (ev.role === 'specialist-batched') ev.role = 'adversarial-native';
        if (ev.merged) ev.merged = path.join(leanDir, 'merged.jsonl');
        if (ev.judged) ev.judged = path.join(leanDir, 'judged.jsonl');
        return JSON.stringify(ev);
      });
      fs.writeFileSync(path.join(leanDir, 'review-ledger.jsonl'), leanLedgerLines.join('\n') + '\n');
      fs.copyFileSync(merged2Path, path.join(leanDir, 'merged.jsonl'));
      fs.copyFileSync(judged2Path, path.join(leanDir, 'judged.jsonl'));
      const leanVerified = verifyNarrowRecheckManifest(fx.dir, 'main', h2.head, h2.tree, path.join(leanDir, 'pass-manifest.json'), path.join(leanDir, 'review-ledger.jsonl'));
      expect(leanVerified).not.toBeNull();
    });

  }, 120_000);

  test('fail-closed routing and convergence guards: base-merge narrow fix, docs/security blocker escalation, chained scoped anchor, chained untouched retention, unlocated base merge, empty issues_found, targeted base merge, and convergence-log scoped closure', () => {
    const fxMerge = makeRepo('feat/base-merge-narrow-fix');
    const mh1 = fxMerge.commitFile('src/formatter.ts', bigModule(), 'feat: formatter');
    fxMerge.seedReviewHistory({
      rounds: [{ id: 'r1', pass: 1, head: mh1.head, tree: mh1.tree, status: 'issues_found', voices: true, blocking_open: ['src/formatter.ts:1:fmt-bug'], findings: [{ root_cause_id: 'rc-m', fingerprint: 'src/formatter.ts:1:fmt-bug', severity: 'high', blocking: true, action: 'open', path: 'src/formatter.ts', line: 1, summary: 'Bug' }] }],
    });
    fxMerge.git(['checkout', '-q', 'main']);
    fxMerge.commitFile('docs/upstream.md', '# Upstream\n', 'docs: upstream');
    fxMerge.git(['push', '-q', 'origin', 'main']);
    fxMerge.git(['checkout', '-q', 'feat/base-merge-narrow-fix']);
    fxMerge.git(['merge', '-q', '--no-edit', 'origin/main']);
    fxMerge.commitFile('src/formatter.ts', bigModule('export const fixed = 1;\n'), 'fix: 1-line fix after merge');
    const planAfterMerge = JSON.parse(fxMerge.runPlan(['--base', 'main', '--pass', '1', '--last', 'full', '--fixed-blocking', '--range-base', mh1.head, '--gate-tagged', '0', '--json']).stdout);
    expect(planAfterMerge.next.step).toBe('full');
    expect(planAfterMerge.next.narrowRecheck).toBeUndefined();

    const fxDocSec = makeRepo('feat/docs-and-sec-blockers');
    fxDocSec.commitFile('docs/guide.md', '# Guide\nLine 2\n', 'docs: guide');
    const dh1 = fxDocSec.commitFile('src/formatter.ts', bigModule(), 'feat: formatter');
    fxDocSec.seedReviewHistory({
      rounds: [{ id: 'r1', pass: 1, head: dh1.head, tree: dh1.tree, status: 'issues_found', voices: true, blocking_open: ['docs/guide.md:2:accuracy'], findings: [{ root_cause_id: 'rc-d', fingerprint: 'docs/guide.md:2:accuracy', severity: 'high', blocking: true, action: 'open', path: 'docs/guide.md', line: 2, summary: 'Doc accuracy' }] }],
    });
    fxDocSec.commitFile('docs/guide.md', '# Guide\nLine 2 fixed\n', 'fix: docs');
    const planDocsBlocker = JSON.parse(fxDocSec.runPlan(['--base', 'main', '--pass', '1', '--last', 'full', '--fixed-blocking', '--range-base', dh1.head, '--gate-tagged', '0', '--json']).stdout);
    expect(planDocsBlocker.next.step).toBe('full');

    const fxSecBlk = makeRepo('feat/sec-blocker-narrow');
    const sbh1 = fxSecBlk.commitFile('src/formatter.ts', bigModule(), 'feat: formatter');
    fxSecBlk.seedReviewHistory({
      rounds: [{ id: 'r1', pass: 1, head: sbh1.head, tree: sbh1.tree, status: 'issues_found', voices: true, blocking_open: ['src/formatter.ts:1:security'], findings: [{ root_cause_id: 'rc-s', fingerprint: 'src/formatter.ts:1:security', severity: 'high', blocking: true, action: 'open', path: 'src/formatter.ts', line: 1, summary: 'Sec finding' }] }],
    });
    fxSecBlk.commitFile('src/formatter.ts', bigModule('export const secFix = 1;\n'), 'fix: sec');
    const planSecBlocker = JSON.parse(fxSecBlk.runPlan(['--base', 'main', '--pass', '1', '--last', 'full', '--fixed-blocking', '--range-base', sbh1.head, '--gate-tagged', '0', '--json']).stdout);
    expect(planSecBlocker.next.step).toBe('full');

    const fxChain = makeRepo('feat/chained-scoped-anchor');
    const ch1 = fxChain.commitFile('src/formatter.ts', bigModule(), 'feat: formatter');
    const ch2 = fxChain.commitFile('src/formatter.ts', bigModule('export const v2 = 2;\n'), 'fix: pass 2');
    fxChain.seedReviewHistory({
      rounds: [
        {
          id: 'r1', pass: 1, head: ch1.head, tree: ch1.tree, status: 'issues_found', voices: true,
          blocking_open: ['src/formatter.ts:1:bug1a', 'src/formatter.ts:2:bug1b'],
          findings: [
            { root_cause_id: 'rc-1a', fingerprint: 'src/formatter.ts:1:bug1a', severity: 'high', blocking: true, action: 'open', path: 'src/formatter.ts', line: 1, summary: 'Bug 1a' },
            { root_cause_id: 'rc-1b', fingerprint: 'src/formatter.ts:2:bug1b', severity: 'high', blocking: true, action: 'open', path: 'src/formatter.ts', line: 2, summary: 'Bug 1b' },
          ],
        },
        {
          id: 'r2', pass: 2, head: ch2.head, tree: ch2.tree, status: 'issues_found', round_kind: 'scoped', range_base: ch1.head,
          blocking_open: ['src/formatter.ts:2:bug1b'],
          findings: [{ root_cause_id: 'rc-1b', fingerprint: 'src/formatter.ts:2:bug1b', severity: 'high', blocking: true, action: 'open', path: 'src/formatter.ts', line: 2, summary: 'Bug 1b still open' }],
        },
      ],
    });
    fxChain.commitFile('src/formatter.ts', bigModule('export const v3 = 3;\n'), 'fix: pass 3');
    const planChained = JSON.parse(fxChain.runPlan(['--base', 'main', '--pass', '2', '--last', 'full', '--fixed-blocking', '--range-base', ch2.head, '--gate-tagged', '0', '--json']).stdout);
    expect(planChained.next.step).toBe('full');
    expect(planChained.next.narrowRecheck).toBeUndefined();

    const fxRetChain = makeRepo('feat/chained-retention');
    fxRetChain.commitFile('src/a.ts', 'export const a = 1;\n', 'feat: a');
    fxRetChain.commitFile('src/b.ts', 'export const b = 1;\n', 'feat: b');
    const rh1 = fxRetChain.commitFile('src/formatter.ts', bigModule(), 'feat: formatter');
    const rh2 = fxRetChain.commitFile('src/a.ts', 'export const a = 2;\n', 'fix: a');
    const rh3 = fxRetChain.commitFile('src/b.ts', 'export const b = 2;\n', 'fix: b');
    fxRetChain.seedReviewHistory({
      rounds: [
        { id: 'r1', pass: 1, head: rh1.head, tree: rh1.tree, status: 'clean', voices: true },
        { id: 'r2', pass: 2, head: rh2.head, tree: rh2.tree, status: 'issues_found', round_kind: 'scoped', range_base: rh1.head, blocking_open: ['src/a.ts:1:open-a'], findings: [{ root_cause_id: 'rc-a', fingerprint: 'src/a.ts:1:open-a', severity: 'high', blocking: true, action: 'open', path: 'src/a.ts', line: 1, summary: 'A open' }] },
        { id: 'r3', pass: 3, head: rh3.head, tree: rh3.tree, status: 'clean', round_kind: 'scoped', range_base: rh2.head },
      ],
    });
    const retChainSum = readBranchRoundSummary(fxRetChain.dir, fxRetChain.env, { base: 'main' })!;
    expect(retChainSum.unresolved_blockers).toContain('src/a.ts:1:open-a');
    expect(retChainSum.evidence.valid).toBe(false);

    const fxRetIssues = makeRepo('feat/issues-found-retention');
    fxRetIssues.commitFile('src/other.ts', 'export const o = 1;\n', 'feat: other');
    const ih1 = fxRetIssues.commitFile('src/formatter.ts', bigModule(), 'feat: formatter');
    const ih2 = fxRetIssues.commitFile('src/formatter.ts', bigModule('export const v = 2;\n'), 'fix: formatter');
    fxRetIssues.seedReviewHistory({
      rounds: [
        { id: 'r1', pass: 1, head: ih1.head, tree: ih1.tree, status: 'issues_found', blocking_open: ['src/other.ts:1:other-bug', 'src/formatter.ts:1:fmt-bug'], findings: [{ root_cause_id: 'rc-o', fingerprint: 'src/other.ts:1:other-bug', severity: 'high', blocking: true, action: 'open', path: 'src/other.ts', line: 1, summary: 'Other' }, { root_cause_id: 'rc-f', fingerprint: 'src/formatter.ts:1:fmt-bug', severity: 'high', blocking: true, action: 'open', path: 'src/formatter.ts', line: 1, summary: 'Fmt' }] },
        { id: 'r2', pass: 2, head: ih2.head, tree: ih2.tree, status: 'issues_found', round_kind: 'scoped', range_base: ih1.head, blocking_open: ['src/formatter.ts:2:fmt-bug2'], findings: [{ root_cause_id: 'rc-f2', fingerprint: 'src/formatter.ts:2:fmt-bug2', severity: 'high', blocking: true, action: 'open', path: 'src/formatter.ts', line: 2, summary: 'Fmt 2' }] },
      ],
    });
    const retIssuesSum = readBranchRoundSummary(fxRetIssues.dir, fxRetIssues.env, { base: 'main' })!;
    expect(retIssuesSum.unresolved_blockers).toContain('src/other.ts:1:other-bug');
    expect(retIssuesSum.unresolved_blockers).toContain('src/formatter.ts:2:fmt-bug2');

    const fxUnloc = makeRepo('feat/unlocated-base-merge');
    const ulh1 = fxUnloc.commitFile('src/formatter.ts', bigModule(), 'feat: formatter');
    const ulh2 = fxUnloc.commitFile('src/formatter.ts', bigModule('export const u = 2;\n'), 'fix: formatter');
    fxUnloc.seedReviewHistory({
      rounds: [
        { id: 'r1', pass: 1, head: ulh1.head, tree: ulh1.tree, status: 'issues_found', voices: true, blocking_open: ['?::'], findings: [{ severity: 'CRITICAL', blocking: true, action: 'open', summary: 'Unlocated defect' }] },
        { id: 'r2', pass: 2, head: ulh2.head, tree: ulh2.tree, status: 'clean', round_kind: 'scoped', range_base: ulh1.head },
      ],
    });
    const unlocSum = readBranchRoundSummary(fxUnloc.dir, fxUnloc.env, { base: 'main' })!;
    expect(unlocSum.has_unlocated_open).toBe(true);
    expect(unlocSum.evidence.valid).toBe(false);
    fxUnloc.git(['checkout', '-q', 'main']);
    fxUnloc.commitFile('docs/main-ul.md', '# Main\n', 'docs: main');
    fxUnloc.git(['push', '-q', 'origin', 'main']);
    fxUnloc.git(['checkout', '-q', 'feat/unlocated-base-merge']);
    fxUnloc.git(['merge', '-q', '--no-edit', 'origin/main']);
    const planUnlocMerge = JSON.parse(fxUnloc.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    expect(['full', 'stop']).toContain(planUnlocMerge.next.step);

    const fxEmptyBlk = makeRepo('feat/empty-blocking-narrow');
    const ebh1 = fxEmptyBlk.commitFile('src/formatter.ts', bigModule(), 'feat: formatter');
    fxEmptyBlk.seedReviewHistory({
      rounds: [{ id: 'r1', pass: 1, head: ebh1.head, tree: ebh1.tree, status: 'issues_found', voices: true, blocking_open: [], findings: [] }],
    });
    fxEmptyBlk.commitFile('src/formatter.ts', bigModule('export const eb = 2;\n'), 'fix: 1-line tweak');
    const planEmptyBlk = JSON.parse(fxEmptyBlk.runPlan(['--base', 'main', '--pass', '1', '--last', 'full', '--fixed-blocking', '--range-base', ebh1.head, '--gate-tagged', '0', '--json']).stdout);
    expect(planEmptyBlk.next.step).toBe('full');
    expect(planEmptyBlk.next.narrowRecheck).toBeUndefined();

    const fxTgtMerge = makeRepo('feat/targeted-base-merge');
    const tmh1 = fxTgtMerge.commitFile('src/billing.ts', 'export function charge(cents: number) { return cents * 100; }\n', 'feat: billing');
    fxTgtMerge.seedReviewHistory({
      rounds: [{ id: 'r1', pass: 1, head: tmh1.head, tree: tmh1.tree, status: 'clean', voices: true }],
    });
    fxTgtMerge.git(['checkout', '-q', 'main']);
    fxTgtMerge.commitFile('docs/main-tgt.md', '# Main\n', 'docs: main');
    fxTgtMerge.git(['push', '-q', 'origin', 'main']);
    fxTgtMerge.git(['checkout', '-q', 'feat/targeted-base-merge']);
    fxTgtMerge.git(['merge', '-q', '--no-edit', 'origin/main']);
    const planTgtMerge = JSON.parse(fxTgtMerge.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    expect(planTgtMerge.next.step).toBe('targeted');

    const fxConv = makeRepo('feat/conv-scoped-closure');
    fxConv.commitFile('src/other.ts', 'export const otherC = 1;\n', 'feat: other');
    const cvh1 = fxConv.commitFile('src/formatter.ts', bigModule(), 'feat: formatter');
    const cvh2 = fxConv.commitFile('src/formatter.ts', bigModule('export const cvFix = 1;\n'), 'fix: formatter only');
    fxConv.seedReviewHistory({
      rounds: [
        {
          id: 'r1', pass: 1, head: cvh1.head, tree: cvh1.tree, status: 'issues_found', voices: true,
          blocking_open: ['src/formatter.ts:1:fmt-c', 'src/other.ts:1:other-c'],
          findings: [
            { root_cause_id: 'rc-fmt-c', fingerprint: 'src/formatter.ts:1:fmt-c', severity: 'high', blocking: true, action: 'open', path: 'src/formatter.ts', line: 1, summary: 'Fmt C' },
            { root_cause_id: 'rc-other-c', fingerprint: 'src/other.ts:1:other-c', severity: 'high', blocking: true, action: 'open', path: 'src/other.ts', line: 1, summary: 'Other C' },
          ],
        },
        { id: 'r2', pass: 2, head: cvh2.head, tree: cvh2.tree, status: 'clean', round_kind: 'scoped', range_base: cvh1.head },
      ],
    });
    const convSum = readBranchRoundSummary(fxConv.dir, fxConv.env, { base: 'main' })!;
    const convLedger = readBranchRoundLedger(convSum.file, convSum.branch, convSum.slug);
    const derived = deriveAuthoritativeConvergenceInput(fxConv.dir, fxConv.env, {
      summary: convSum, ledger: convLedger, base: 'main', persistedState: null, priorStopLocked: false,
    });
    expect(derived.ok).toBe(true);
    if (derived.ok && derived.input) {
      const r2Findings = derived.input.rounds[1]!.findings;
      expect(r2Findings.find(f => f.root_cause_id === 'rc-fmt-c')?.status).toBe('verified_closed');
      expect(r2Findings.find(f => f.root_cause_id === 'rc-other-c')).toBeUndefined();
      const convDec = evaluateConvergence(derived.input);
      expect(convDec.decision).toBe('stop_evidence_incomplete');
      expect(convDec.stop_reasons).toContain('unaccounted_prior_blocker');
    }
    fxConv.seedReviewHistory({
      rounds: [
        {
          id: 'r1', pass: 1, head: cvh1.head, tree: cvh1.tree, status: 'issues_found', voices: true,
          blocking_open: ['src/formatter.ts:1:fmt-c'],
          findings: [{ root_cause_id: 'rc-fmt-c', fingerprint: 'src/formatter.ts:1:fmt-c', severity: 'high', blocking: true, action: 'open', path: 'src/formatter.ts', line: 1, summary: 'Fmt C' }],
        },
        { id: 'r2', pass: 2, head: cvh2.head, tree: cvh2.tree, status: 'clean', round_kind: 'scoped', range_base: null },
      ],
    });
    const convSumNoRb = readBranchRoundSummary(fxConv.dir, fxConv.env, { base: 'main' })!;
    const convLedgerNoRb = readBranchRoundLedger(convSumNoRb.file, convSumNoRb.branch, convSumNoRb.slug);
    const derivedNoRb = deriveAuthoritativeConvergenceInput(fxConv.dir, fxConv.env, {
      summary: convSumNoRb, ledger: convLedgerNoRb, base: 'main', persistedState: null, priorStopLocked: false,
    });
    expect(derivedNoRb.ok).toBe(true);
    if (derivedNoRb.ok && derivedNoRb.input) {
      expect(derivedNoRb.input.rounds[1]!.findings.find(f => f.root_cause_id === 'rc-fmt-c')).toBeUndefined();
      const convDecNoRb = evaluateConvergence(derivedNoRb.input);
      expect(convDecNoRb.decision).toBe('stop_evidence_incomplete');
      expect(convDecNoRb.stop_reasons).toContain('unaccounted_prior_blocker');
    }
  }, 120_000);
});
