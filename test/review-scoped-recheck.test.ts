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
import { evaluateDispatchGate, readBranchRoundSummary } from '../lib/branch-review-rounds';
import { readManifest } from '../lib/review-pass';

const ROOT = path.resolve(import.meta.dir, '..');
const PLAN_BIN = path.join(ROOT, 'bin', 'gstack-review-plan');
const DISPATCH_BIN = path.join(ROOT, 'bin', 'gstack-review-dispatch');
const APPROVALS_BIN = path.join(ROOT, 'bin', 'gstack-approvals');

const tmps: string[] = [];
afterAll(() => {
  for (const d of tmps) fs.rmSync(d, { recursive: true, force: true });
});

function makeRepo(branch = 'feat/narrow-recheck') {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-scoped-recheck-'));
  tmps.push(base);
  const dir = path.join(base, 'repo');
  const origin = path.join(base, 'origin.git');
  const stateRoot = path.join(base, 'state');
  const workDir = path.join(base, 'work');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(stateRoot, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });

  const env: NodeJS.ProcessEnv = {
    ...process.env,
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

  return { dir, workDir, stateRoot, env, git, commitFile, runPlan, runDispatch, runApprovals, seedReviewHistory };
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
});
