/**
 * Behavioral regression tests for scoped recheck routing on narrow post-clean
 * follow-up edits, verified same-branch reuse, and post-round-2 continuation.
 *
 * Value: protects=narrow follow-up edits after a clean/ruled prior full review route
 *   to a focused 1-reader scoped recheck instead of restarting the full panel,
 *   verified unchanged and non-behavior HEAD moves return NEXT: done with zero
 *   discretionary restart or spurious stop, unresolved post-round-2 defects stay
 *   blocking and continue under convergence mode, and open blockers, docs/output
 *   edits, or expanded risk fail closed to full review;
 * fails_when=a post-clean narrow follow-up restarts all readers, a verified unchanged
 *   or base-merged head restarts or hits a spurious stop, an open blocker or docs/output
 *   or expanded-risk edit silently narrows or drops blockers across a scoped round;
 * why_new=existing depth/plan/convergence suites only tested full-range or synthetic
 *   stateless histories and lacked post-clean narrow scoped recheck + verified reuse +
 *   fail-closed scoped blocker retention coverage;
 * seam=lib/review-depth.ts, bin/gstack-review-plan, bin/gstack-review-dispatch,
 *   lib/branch-review-rounds.ts, lib/review-task-continuity.ts;
 * no_claim=live LLM reviewer quality (model judgment is not executed here)
 */
import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from '../lib/spawn-sync';
import { nextStep, planReview, SCOPED_RANGE_LINES, type History, type PlanInput } from '../lib/review-depth';
import { readBranchRoundLedger, readBranchRoundSummary } from '../lib/branch-review-rounds';
import { checkReviewSummary } from '../lib/review-eligibility';
import { readManifest } from '../lib/review-pass';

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
  for (const d of [dir, home, stateRoot, workDir]) fs.mkdirSync(d, { recursive: true });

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
  };
  for (const k of ['GSTACK_REVIEW_CAP_MODE', 'GSTACK_CONVERGENCE_ROLLBACK', 'GSTACK_CONVERGENCE_DISABLED', 'GSTACK_CONVERGENCE_PILOT']) {
    delete env[k];
  }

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
  const slugRes = spawnSync(path.join(ROOT, 'bin', 'gstack-slug'), [], { cwd: dir, env, encoding: 'utf8', timeout: 15_000 });
  if (slugRes.status !== 0) throw new Error(`gstack-slug failed: ${slugRes.stderr}`);

  const commitFile = (rel: string, content: string, msg: string) => {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    git(['add', '-A']);
    git(['commit', '-qm', msg]);
    return { head: git(['rev-parse', 'HEAD']), tree: git(['rev-parse', 'HEAD^{tree}']) };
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

  const runLog = (args: string[]) =>
    spawnSync('bash', [REVIEW_LOG_BIN, ...args], {
      cwd: dir, env, encoding: 'utf8', timeout: 60_000,
    });

  const seedReviewHistory = (rounds: Array<{
    pass: number;
    head: string;
    tree: string;
    status: 'clean' | 'issues_found';
    roundKind?: 'full' | 'scoped';
    mergeBase?: string | null;
    blockers?: Array<{ id: string; fingerprint: string; path: string; line: number; category: string; summary: string }>;
    unlocated?: boolean;
    voices?: boolean | 'native-only';
  }>) => {
    const summary = readBranchRoundSummary(dir, env, { base: 'main' })!;
    fs.mkdirSync(path.dirname(summary.file), { recursive: true });
    fs.mkdirSync(path.dirname(summary.review_log), { recursive: true });
    const ledger = readBranchRoundLedger(summary.file, summary.branch, summary.slug);
    ledger.rounds = [];
    ledger.stops = [];
    const logLines: string[] = [];
    const baseMs = Date.now() - rounds.length * 60_000;
    for (let idx = 0; idx < rounds.length; idx++) {
      const r = rounds[idx]!;
      const ts = new Date(baseMs + idx * 10_000).toISOString();
      const blockingOpen = (r.blockers ?? []).map(b => b.fingerprint);
      if (r.unlocated) blockingOpen.push('?::');
      ledger.rounds.push({
        id: `dispatch:${r.head.slice(0, 12)}:${r.tree.slice(0, 12)}:${r.pass}:seed${idx}`,
        round_kind: r.roundKind ?? 'full',
        source: 'dispatch',
        run: 'run-seed',
        pass_id: `p${r.pass}`,
        head: r.head,
        tree: r.tree,
        wtree: r.tree,
        base: 'main',
        ...(r.mergeBase === null ? {} : { merge_base: r.mergeBase ?? git(['merge-base', 'main', r.head]) }),
        started_at: ts,
        completed_at: ts,
        status: r.status,
        blocking_open: blockingOpen,
        ...(r.unlocated ? { unlocated_blocking: true } : {}),
        ...(r.status === 'issues_found' && blockingOpen.length > 0 && !r.unlocated ? { ruled_certifiable: true } : {}),
        evidence_paths: [],
      });
      logLines.push(JSON.stringify({
        skill: 'review',
        via: 'ship',
        timestamp: ts,
        pass: r.pass,
        status: r.status,
        review_scope: 'frozen',
        completed: true,
        converged: r.status === 'clean',
        commit: r.head.slice(0, 7),
        commit_full: r.head,
        tree: r.tree,
        wtree: r.tree,
        dirty: false,
        issues_found: (r.blockers?.length ?? 0) + (r.unlocated ? 1 : 0),
        critical: (r.blockers?.length ?? 0) + (r.unlocated ? 1 : 0),
        findings: [
          ...(r.blockers ?? []).map(b => ({
            ledger_id: b.id,
            fingerprint: b.fingerprint,
            severity: 'CRITICAL',
            path: b.path,
            line: b.line,
            category: b.category,
            summary: b.summary,
            action: 'open',
            blocking: true,
          })),
          ...(r.unlocated ? [{ severity: 'CRITICAL', category: 'reliability', summary: 'unlocated failure', action: 'open', blocking: true }] : []),
        ],
        review_binding: { state: 'verified', started_at: ts, start_wtree: r.tree, end_wtree: r.tree },
      }));
      if (r.voices) {
        logLines.push(JSON.stringify({
          skill: 'adversarial-review',
          via: 'ship',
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
        if (r.voices !== 'native-only') {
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
    }
    fs.writeFileSync(summary.file, JSON.stringify(ledger, null, 2) + '\n');
    fs.writeFileSync(summary.review_log, logLines.join('\n') + '\n');
    return summary;
  };

  return { dir, home, workDir, stateRoot, env, withEnv, git, commitFile, runPlan, runDispatch, runApprovals, runLog, seedReviewHistory };
}

const basePlanInput = (history: History, overrides: Partial<PlanInput> = {}): PlanInput => ({
  paths: ['src/formatter.ts'],
  diffLines: 18,
  perPath: [{ path: 'src/formatter.ts', lines: 18, binary: false }],
  added: { 'src/formatter.ts': ['export function fmt(x: number) { return x + 1; }'] },
  removed: { 'src/formatter.ts': ['export function fmt(x: number) { return x; }'] },
  scope: { SCOPE_BACKEND: 'true' },
  gateTagged: 0,
  numbers: { publishes: false, claims: 0, fingerprint: 'none' },
  history,
  ...overrides,
});

const bigModule = (extra = '') => [
  'export function computeValue(x: number): number {',
  '  let total = x;',
  ...Array.from({ length: 18 }, (_, i) => `  total += ${i + 1};`),
  '  return total;',
  '}',
  extra,
].join('\n') + '\n';

describe('lib/review-depth narrowRepair scoped recheck unit contracts', () => {
  test('narrowRepair routes pass 2, post-round-2, and follow-up runs to scoped recheck with 1 focused reader', () => {
    const p2 = planReview(basePlanInput(
      { fullPasses: 1, last: 'full', fixedBelow: true, narrowRepair: true, rangeRuntimeLines: 4, pass1Depth: 'light' },
      { adversarialRan: true },
    ));
    expect(p2.next.step).toBe('scoped');
    expect(p2.next.narrowRecheck).toBe(true);
    expect(p2.dispatches).toHaveLength(1);
    expect(p2.dispatches[0]!.role).toBe('specialist');
    expect(p2.dispatches[0]!.checklists).toEqual(['testing', 'reliability']);
    expect(p2.dispatches[0]!.brief_profile).toBe('light-reliability');

    const postR2 = planReview(basePlanInput(
      { priorFull: 2, fullPasses: 0, last: 'none', narrowRepair: true, rangeRuntimeLines: 3 },
      { adversarialRan: true },
    ));
    expect(postR2.next.step).toBe('scoped');
    expect(postR2.next.narrowRecheck).toBe(true);
    expect(postR2.dispatches).toHaveLength(1);

    const withNumbers = planReview(basePlanInput(
      { priorFull: 1, fullPasses: 0, last: 'none', narrowRepair: true, rangeRuntimeLines: 2 },
      { adversarialRan: true, numbers: { publishes: true, claims: 1, fingerprint: 'fp-new' }, reviewedNumbers: 'fp-old' },
    ));
    expect(withNumbers.next.step).toBe('scoped');
    expect(withNumbers.dispatches.map(d => d.role)).toEqual(['specialist', 'outside-voice']);
  });

  test('narrowRepair fails closed on open blockers, gate edits, post-review, declared risk, or oversized ranges', () => {
    expect(nextStep({ fullPasses: 1, last: 'full', fixedBelow: true, blockingOpen: true, narrowRepair: true, rangeRuntimeLines: 3 }, 'light').step).toBe('stop');
    expect(nextStep({ fullPasses: 1, last: 'full', fixedBlocking: true, narrowRepair: true, rangeRuntimeLines: 3 }, 'light').step).toBe('full');
    expect(nextStep({ fullPasses: 1, last: 'full', fixedBelow: true, touchedGate: true, narrowRepair: true, rangeRuntimeLines: 3 }, 'light').step).toBe('full');
    expect(nextStep({ fullPasses: 1, last: 'full', fixedBelow: true, postReview: true, narrowRepair: true, rangeRuntimeLines: 3 }, 'light').step).toBe('full');
    expect(nextStep({ fullPasses: 1, last: 'full', fixedBelow: true, narrowRepair: true, rangeRuntimeLines: SCOPED_RANGE_LINES + 1 }, 'light').step).toBe('full');

    const declared = planReview(basePlanInput(
      { fullPasses: 1, last: 'full', fixedBelow: true, narrowRepair: true, rangeRuntimeLines: 3 },
      { adversarialRan: true, declared: ['security'] },
    ));
    expect(declared.next.step).toBe('full');
    expect(declared.dispatches.some(d => d.role === 'red-team')).toBe(true);
  });

  test('lean mode routes narrowRepair cleanly to 1 focused scoped reader', () => {
    const leanCovered = planReview(basePlanInput(
      { fullPasses: 1, last: 'full', fixedBelow: true, narrowRepair: true, rangeRuntimeLines: 3 },
      { adversarialRan: true, shape: { panel: 'off', readerModel: 'lane', platform: 'off', head: 'a'.repeat(40), platformReview: null } },
    ));
    expect(leanCovered.next.step).toBe('scoped');
    expect(leanCovered.next.narrowRecheck).toBe(true);
    expect(leanCovered.dispatches).toHaveLength(1);
    expect(leanCovered.dispatches[0]!.role).toBe('specialist');

    const leanPendingVoices = planReview(basePlanInput(
      { fullPasses: 1, last: 'full', fixedBelow: true, narrowRepair: true, rangeRuntimeLines: 3 },
      { adversarialRan: false, shape: { panel: 'off', readerModel: 'lane', platform: 'off', head: 'a'.repeat(40), platformReview: null } },
    ));
    expect(leanPendingVoices.next.step).toBe('scoped');
    expect(leanPendingVoices.dispatches).toHaveLength(1);
    expect(leanPendingVoices.dispatches[0]!.role).toBe('adversarial-native');
  });
});

describe('CLI post-clean scoped recheck, verified reuse, post-round-2 continuation, and fail-closed guards', () => {
  test('post-clean narrow follow-up routes to 1-reader scoped recheck, completes end-to-end, and reuses verified exact HEAD as NEXT: done', () => {
    const fx = makeRepo('feat/post-clean-narrow-e2e');
    const sinceIso = new Date(Date.now() - 5_000).toISOString();
    const h1 = fx.commitFile('src/formatter.ts', bigModule(), 'feat: formatter');
    fx.seedReviewHistory([{ pass: 1, head: h1.head, tree: h1.tree, status: 'clean', voices: true }]);

    const h2 = fx.commitFile('src/formatter.ts', bigModule('export const tweak = 1;'), 'fix: narrow polish');
    const planRes = fx.runPlan(['--base', 'main', '--pass', '1', '--last', 'full', '--fixed-below', '--range-base', h1.head, '--gate-tagged', '0', '--json']);
    expect(planRes.status, planRes.stderr).toBe(0);
    const plan = JSON.parse(planRes.stdout);
    expect(plan.next.step).toBe('scoped');
    expect(plan.next.narrowRecheck).toBe(true);
    expect(plan.dispatches).toHaveLength(1);
    expect(plan.dispatches[0].role).toBe('specialist');
    expect(plan.dispatches[0].checklists).toEqual(['testing', 'reliability']);

    const p2Dir = path.join(fx.workDir, 'run-clean', 'p2');
    const dispRes = fx.runDispatch(['pass', '--base', 'main', '--out', p2Dir, '--pass', 'p2', '--', '--pass', '1', '--last', 'full', '--fixed-below', '--range-base', h1.head, '--gate-tagged', '0']);
    expect(dispRes.status, dispRes.stdout + dispRes.stderr).toBe(0);
    const mf2Path = path.join(p2Dir, 'pass-manifest.json');
    const ledger2Path = path.join(p2Dir, 'review-ledger.jsonl');
    const merged2Path = path.join(p2Dir, 'merged.jsonl');
    const judged2Path = path.join(p2Dir, 'judged.jsonl');
    const mf2 = readManifest(mf2Path)!;
    expect(mf2.next).toBe('scoped');
    expect(mf2.diff_base).toBe(h1.head);
    expect(mf2.narrow_recheck).toBe(true);
    expect(mf2.range_base).toBe(h1.head);
    expect(mf2.readers).toHaveLength(1);
    expect(mf2.readers[0]!.reader).toBe('specialist-batched');

    const sentFile = path.join(p2Dir, 'sent-spec.md');
    fs.copyFileSync(mf2.readers[0]!.file!, sentFile);
    expect(fx.runDispatch(['sent', '--ledger', ledger2Path, '--role', 'specialist-batched', '--sent', sentFile]).status).toBe(0);
    const outFile = path.join(p2Dir, 'spec.out.txt');
    fs.writeFileSync(outFile, `REVIEWED_TREE: ${h2.tree} ${fx.dir}\nREVIEW_VERDICT: blocking=0 at=none\nNO FINDINGS\n`);
    expect(fx.runDispatch(['mark', '--manifest', mf2Path, '--reader', 'specialist-batched', '--state', 'intent']).status).toBe(0);
    expect(fx.runDispatch(['mark', '--manifest', mf2Path, '--reader', 'specialist-batched', '--state', 'created', '--path', '1']).status).toBe(0);
    expect(fx.runDispatch(['collect', '--ledger', ledger2Path, '--role', 'specialist-batched', '--output', outFile, '--merged', merged2Path, '--manifest', mf2Path]).status).toBe(0);
    expect(fx.runDispatch(['mark', '--manifest', mf2Path, '--reader', 'specialist-batched', '--state', 'collected', '--path', '1']).status).toBe(0);
    expect(fx.runDispatch(['judge', '--ledger', ledger2Path, '--merged', merged2Path, '--judged', judged2Path]).status).toBe(0);

    const tok2 = fx.runLog(['--start', 'review']).stdout.trim();
    expect(tok2).toMatch(/^[0-9a-f-]{36}$/i);
    expect(fx.runDispatch(['mark', '--manifest', mf2Path, '--log-start', 'review', '--token', tok2]).status).toBe(0);
    const fin2 = fx.runLog(['--finish', tok2, '--payload', JSON.stringify({
      skill: 'review', via: 'ship', pass: 2, status: 'clean', review_scope: 'frozen', completed: true, converged: true, range_base: h1.head, findings: [],
    })]);
    expect(fin2.status, fin2.stdout + fin2.stderr).toBe(0);

    fx.withEnv(() => {
      const sum = readBranchRoundSummary(fx.dir, fx.env, { base: 'main' })!;
      expect(sum.evidence.valid).toBe(true);
      expect(sum.unresolved_blockers).toEqual([]);
      expect(sum.scoped).toBe(1);
      expect(sum.full).toBe(1);
      const logRows = fs.readFileSync(sum.review_log, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
      const lastReviewRow = [...logRows].reverse().find(r => r.skill === 'review');
      expect(lastReviewRow?.scope).toBe('scoped');
      expect(lastReviewRow?.merge_base).toBe(fx.git(['merge-base', 'main', h2.head]));
      expect(checkReviewSummary(fx.dir, ['--base', 'main', '--since', sinceIso, '--no-ledger'])).toBeUndefined();
    });

    const reusePlan = fx.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']);
    expect(reusePlan.status, reusePlan.stderr).toBe(0);
    const reuse = JSON.parse(reusePlan.stdout);
    expect(reuse.next.step).toBe('done');
    expect(reuse.dispatches).toEqual([]);
  }, 120_000);

  test('resolved unchanged HEAD (clean R1, clean R2, ruled R2) and non-behavior base merges return NEXT: done with zero restart', () => {
    const fx = makeRepo('feat/verified-reuse');
    const h1 = fx.commitFile('src/formatter.ts', bigModule(), 'feat: formatter');

    // Clean R1 with voices -> NEXT: done
    fx.seedReviewHistory([{ pass: 1, head: h1.head, tree: h1.tree, status: 'clean', voices: true }]);
    const p1 = JSON.parse(fx.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    expect(p1.next.step).toBe('done');
    expect(p1.dispatches).toEqual([]);

    // Clean R1 missing voices -> never silently done
    fx.seedReviewHistory([{ pass: 1, head: h1.head, tree: h1.tree, status: 'clean', voices: false }]);
    const p1NoV = JSON.parse(fx.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    expect(p1NoV.next.step).not.toBe('done');

    // Clean R2 -> NEXT: done (no spurious cap stop)
    const h2 = fx.commitFile('src/formatter.ts', bigModule('export const v2 = 2;'), 'fix: v2');
    fx.seedReviewHistory([
      { pass: 1, head: h1.head, tree: h1.tree, status: 'clean', voices: true },
      { pass: 2, head: h2.head, tree: h2.tree, status: 'clean', voices: true },
    ]);
    const p2 = JSON.parse(fx.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    expect(p2.next.step).toBe('done');
    expect(p2.dispatches).toEqual([]);

    // Pure base merge leaving own diff identical -> NEXT: done without restarting
    fx.git(['checkout', '-q', 'main']);
    fs.writeFileSync(path.join(fx.dir, 'docs-upstream.md'), 'Upstream note\n');
    fx.git(['add', 'docs-upstream.md']);
    fx.git(['commit', '-qm', 'docs: upstream']);
    fx.git(['push', '-q', 'origin', 'main']);
    fx.git(['checkout', '-q', 'feat/verified-reuse']);
    fx.git(['merge', '-q', '--no-edit', 'origin/main']);
    const afterMerge = JSON.parse(fx.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    expect(afterMerge.next.step).toBe('done');
    expect(afterMerge.dispatches).toEqual([]);

    // Ruled R2 -> NEXT: done on exact HEAD
    const h3 = fx.commitFile('src/formatter.ts', bigModule('export const v3 = 3;'), 'fix: v3');
    const fp = 'src/formatter.ts:1:reliability';
    fx.seedReviewHistory([
      { pass: 1, head: h1.head, tree: h1.tree, status: 'clean', voices: true },
      { pass: 2, head: h3.head, tree: h3.tree, status: 'issues_found', voices: true, blockers: [{ id: 'p2/specialist-batched#1', fingerprint: fp, path: 'src/formatter.ts', line: 1, category: 'reliability', summary: 'minor nit' }] },
    ]);
    const ruleRes = fx.runApprovals(['rule', '--finding', fp, '--head', h3.head, '--reason', 'accepted as disclosed note', '--by', 'Repo Owner', '--words', 'Ship this reliability note as disclosed', '--owner-ref', 'TEST-1:1']);
    expect(ruleRes.status, ruleRes.stderr).toBe(0);
    const ruledDone = JSON.parse(fx.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    expect(ruledDone.next.step).toBe('done');
    expect(ruledDone.dispatches).toEqual([]);
  }, 120_000);

  test('open Pass 1 blockers never narrow or drop across scoped rounds, and post-round-2 defects stay blocking while respecting fixed2 opt-out', () => {
    const fx = makeRepo('feat/open-blockers-fail-closed');
    const h1 = fx.commitFile('src/formatter.ts', bigModule(), 'feat: formatter');
    const blockerFp = 'src/formatter.ts:1:reliability';
    const secFp = 'src/formatter.ts:2:security';
    const docsFp = 'docs/guide.md:1:accuracy';
    fx.seedReviewHistory([{
      pass: 1,
      head: h1.head,
      tree: h1.tree,
      status: 'issues_found',
      voices: true,
      blockers: [{ id: 'p1/specialist-batched#1', fingerprint: blockerFp, path: 'src/formatter.ts', line: 1, category: 'reliability', summary: 'Open reliability defect' }],
    }]);

    // 3-line fix on an open blocker MUST escalate to NEXT: full (never narrow scoped recheck)
    const h2 = fx.commitFile('src/formatter.ts', bigModule('export const fixOpen = 1;'), 'fix: repair open blocker');
    const planOpen = JSON.parse(fx.runPlan(['--base', 'main', '--pass', '1', '--last', 'full', '--fixed-blocking', '--range-base', h1.head, '--gate-tagged', '0', '--json']).stdout);
    expect(planOpen.next.step).toBe('full');
    expect(planOpen.next.narrowRecheck).toBeUndefined();

    // Even if --fixed-below is passed instead of --fixed-blocking, open blocker on rangeBase forces full
    const planBelowWithOpen = JSON.parse(fx.runPlan(['--base', 'main', '--pass', '1', '--last', 'full', '--fixed-below', '--range-base', h1.head, '--gate-tagged', '0', '--json']).stdout);
    expect(planBelowWithOpen.next.step).toBe('full');
    expect(planBelowWithOpen.next.narrowRecheck).toBeUndefined();

    // Defense-in-depth: a clean scoped round after an open-blocker full round NEVER drops code, security, docs, or unlocated blockers
    fx.seedReviewHistory([
      {
        pass: 1,
        head: h1.head,
        tree: h1.tree,
        status: 'issues_found',
        voices: true,
        blockers: [
          { id: 'p1/specialist-batched#1', fingerprint: blockerFp, path: 'src/formatter.ts', line: 1, category: 'reliability', summary: 'Open code defect' },
          { id: 'p1/red-team#1', fingerprint: secFp, path: 'src/formatter.ts', line: 2, category: 'security', summary: 'Open security defect' },
          { id: 'p1/adversarial-native#1', fingerprint: docsFp, path: 'docs/guide.md', line: 1, category: 'accuracy', summary: 'Open docs defect' },
        ],
      },
      { pass: 2, head: h2.head, tree: h2.tree, status: 'clean', roundKind: 'scoped', voices: false },
    ]);
    fx.withEnv(() => {
      const sum = readBranchRoundSummary(fx.dir, fx.env, { base: 'main' })!;
      expect(sum.unresolved_blockers).toContain(blockerFp);
      expect(sum.unresolved_blockers).toContain(secFp);
      expect(sum.unresolved_blockers).toContain(docsFp);
      expect(sum.evidence.valid).toBe(false);
    });

    // Post-round-2: ruled R2 followed by new narrow follow-up continues via scoped under convergence, halts under fixed2
    fx.seedReviewHistory([
      { pass: 1, head: h1.head, tree: h1.tree, status: 'clean', voices: true },
      { pass: 2, head: h2.head, tree: h2.tree, status: 'issues_found', voices: true, blockers: [{ id: 'p2/specialist-batched#1', fingerprint: blockerFp, path: 'src/formatter.ts', line: 1, category: 'reliability', summary: 'accepted note' }] },
    ]);
    expect(fx.runApprovals(['rule', '--finding', blockerFp, '--head', h2.head, '--reason', 'disclosed note', '--by', 'Repo Owner', '--words', 'Accept this finding as a disclosed note', '--owner-ref', 'TEST-1:2']).status).toBe(0);
    const h3 = fx.commitFile('src/formatter.ts', bigModule('export const fixOpen = 2;'), 'fix: post-r2 narrow polish');
    const convPlan = JSON.parse(fx.runPlan(['--base', 'main', '--pass', '2', '--last', 'full', '--fixed-below', '--range-base', h2.head, '--gate-tagged', '0', '--json']).stdout);
    expect(convPlan.next.step).toBe('scoped');
    expect(convPlan.next.narrowRecheck).toBe(true);

    const fixed2Plan = JSON.parse(fx.runPlan(['--base', 'main', '--pass', '2', '--last', 'full', '--fixed-below', '--range-base', h2.head, '--gate-tagged', '0', '--json'], { GSTACK_REVIEW_CAP_MODE: 'fixed2' }).stdout);
    expect(fixed2Plan.next.step).toBe('stop');
  }, 120_000);

  test('genuinely expanded risk, unruled docs/output edits, base merges, and changed numeric claims fail closed', () => {
    const fx = makeRepo('feat/fail-closed-escalations');
    fx.commitFile('docs/guide.md', '# Guide\nLatency: 10 ms.\n', 'docs: add guide');
    const h1 = fx.commitFile('src/formatter.ts', bigModule(), 'feat: formatter');
    fx.seedReviewHistory([{ pass: 1, head: h1.head, tree: h1.tree, status: 'clean', voices: true }]);

    // 1. Committed docs/guide.md modified alongside 3-line code edit -> MUST NOT stay narrow (specialist-batched excludes docs)
    fs.writeFileSync(path.join(fx.dir, 'docs', 'guide.md'), '# Guide\nLatency: 12 ms.\n');
    fx.commitFile('src/formatter.ts', bigModule('export const docsFollow = 1;'), 'docs+fix: update guide latency and code');
    const docsPlan = JSON.parse(fx.runPlan(['--base', 'main', '--pass', '1', '--last', 'full', '--fixed-below', '--range-base', h1.head, '--gate-tagged', '0', '--json']).stdout);
    expect(docsPlan.next.step).toBe('full');
    expect(docsPlan.next.narrowRecheck).toBeUndefined();
    expect(docsPlan.dispatches.some((d: any) => d.role === 'outside-voice')).toBe(true);

    // 2. New code file -> full
    fx.git(['reset', '--hard', '-q', h1.head]);
    fx.commitFile('src/new-helper.ts', 'export const extra = 1;\n', 'feat: add new file');
    const newFilePlan = JSON.parse(fx.runPlan(['--base', 'main', '--pass', '1', '--last', 'full', '--fixed-below', '--range-base', h1.head, '--gate-tagged', '0', '--json']).stdout);
    expect(newFilePlan.next.step).toBe('full');

    // 3. Declared risk -> full
    fx.git(['reset', '--hard', '-q', h1.head]);
    fx.commitFile('src/formatter.ts', bigModule('export const safe = 1;'), 'fix: tiny edit');
    const declPlan = JSON.parse(fx.runPlan(['--base', 'main', '--pass', '1', '--last', 'full', '--fixed-below', '--range-base', h1.head, '--gate-tagged', '0', '--declare-risk', 'security', '--json']).stdout);
    expect(declPlan.next.step).toBe('full');

    // 4. --diff-base override on gstack-review-dispatch pass for a narrow scoped recheck -> refused fail-closed
    const badDir = path.join(fx.workDir, 'bad-diff-base');
    const diffBaseRefused = fx.runDispatch(['pass', '--base', 'main', '--out', badDir, '--pass', 'p2', '--diff-base', 'HEAD~1', '--', '--pass', '1', '--last', 'full', '--fixed-below', '--range-base', h1.head, '--gate-tagged', '0']);
    expect(diffBaseRefused.status).not.toBe(0);
    expect(diffBaseRefused.stderr + diffBaseRefused.stdout).toContain('narrow recheck requires an unchanged merge base and no --diff-base override');

    // 5. Base merge since rangeBase + tiny code edit -> full (not narrow)
    fx.git(['reset', '--hard', '-q', h1.head]);
    fx.git(['checkout', '-q', 'main']);
    fs.writeFileSync(path.join(fx.dir, 'upstream.txt'), 'upstream\n');
    fx.git(['add', 'upstream.txt']);
    fx.git(['commit', '-qm', 'chore: upstream']);
    fx.git(['push', '-q', 'origin', 'main']);
    fx.git(['checkout', '-q', 'feat/fail-closed-escalations']);
    fx.git(['merge', '-q', '--no-edit', 'origin/main']);
    fx.commitFile('src/formatter.ts', bigModule('export const afterMerge = 1;'), 'fix: tiny edit after merge');
    const mergedPlan = JSON.parse(fx.runPlan(['--base', 'main', '--pass', '1', '--last', 'full', '--fixed-below', '--range-base', h1.head, '--gate-tagged', '0', '--json']).stdout);
    expect(mergedPlan.next.step).toBe('full');
    expect(mergedPlan.next.narrowRecheck).toBeUndefined();

    // 6. >150 runtime lines -> full
    fx.git(['reset', '--hard', '-q', h1.head]);
    const bigEdit = Array.from({ length: 170 }, (_, i) => `export const line${i} = ${i};`).join('\n') + '\n';
    fx.commitFile('src/formatter.ts', bigEdit, 'feat: large edit');
    const largePlan = JSON.parse(fx.runPlan(['--base', 'main', '--pass', '1', '--last', 'full', '--fixed-below', '--range-base', h1.head, '--gate-tagged', '0', '--json']).stdout);
    expect(largePlan.next.step).toBe('full');

    // 7. Deleted code path -> full
    fx.git(['reset', '--hard', '-q', h1.head]);
    fs.unlinkSync(path.join(fx.dir, 'src', 'base.ts'));
    fx.git(['add', '-A']);
    fx.git(['commit', '-qm', 'refactor: delete base']);
    const delPlan = JSON.parse(fx.runPlan(['--base', 'main', '--pass', '1', '--last', 'full', '--fixed-below', '--range-base', h1.head, '--gate-tagged', '0', '--json']).stdout);
    expect(delPlan.next.step).toBe('full');
  }, 120_000);

  test('non-numeric light Pass 1 (native voice only, no outside voice) routes narrow follow-up to 1 reader and reuses exact HEAD', () => {
    const fx = makeRepo('feat/light-native-only');
    const h1 = fx.commitFile('src/formatter.ts', bigModule(), 'feat: formatter');

    // Genuine non-numeric light first pass intentionally skips outside-voice and logs only adversarial-native.
    const pass1Plan = JSON.parse(fx.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    expect(pass1Plan.depth).toBe('light');
    expect(pass1Plan.numbers.publishes).toBe(false);
    expect(pass1Plan.dispatches.map((d: any) => d.role)).toEqual(['specialist', 'adversarial-native']);

    fx.seedReviewHistory([{ pass: 1, head: h1.head, tree: h1.tree, status: 'clean', voices: 'native-only' }]);

    // Exact HEAD reuse returns done with 0 dispatches (no outside-voice needed).
    const exactDone = JSON.parse(fx.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    expect(exactDone.next.step).toBe('done');
    expect(exactDone.dispatches).toEqual([]);

    // Narrow follow-up on same non-numeric light PR routes to 1-reader scoped recheck without rerunning voices.
    fx.commitFile('src/formatter.ts', bigModule('export const tinyFollowup = 1;'), 'fix: tiny light follow-up');
    const scoped = JSON.parse(fx.runPlan(['--base', 'main', '--pass', '1', '--last', 'full', '--fixed-below', '--range-base', h1.head, '--gate-tagged', '0', '--json']).stdout);
    expect(scoped.next.step).toBe('scoped');
    expect(scoped.next.narrowRecheck).toBe(true);
    expect(scoped.dispatches).toHaveLength(1);
    expect(scoped.dispatches[0].role).toBe('specialist');
    expect(scoped.dispatches[0].checklists).toEqual(['testing', 'reliability']);

    // Negative control: if adversarial-native was NOT run on Pass 1, voices still run fail-closed.
    fx.seedReviewHistory([{ pass: 1, head: h1.head, tree: h1.tree, status: 'clean', voices: false }]);
    const missingNative = JSON.parse(fx.runPlan(['--base', 'main', '--pass', '1', '--last', 'full', '--fixed-below', '--range-base', h1.head, '--gate-tagged', '0', '--json']).stdout);
    expect(missingNative.next.step).toBe('scoped');
    expect(missingNative.dispatches.some((d: any) => d.role === 'adversarial-native')).toBe(true);
  }, 120_000);

  test('retargeting --base to an older branch or lacking merge_base identity fails closed on exact-HEAD reuse and narrow recheck', () => {
    const fx = makeRepo('feat/retarget-base');
    // Create an older release base before main advances.
    fx.git(['checkout', '-q', 'main']);
    fx.git(['branch', 'release-old']);
    fx.git(['push', '-q', 'origin', 'release-old']);
    fs.writeFileSync(path.join(fx.dir, 'src', 'between.ts'), 'export const between = 42;\n');
    fx.git(['add', '-A']);
    fx.git(['commit', '-qm', 'feat: main commit after release-old']);
    fx.git(['push', '-q', 'origin', 'main']);

    // Branch from current main and review cleanly against main.
    fx.git(['checkout', '-q', '-B', 'feat/retarget-base', 'main']);
    const h1 = fx.commitFile('src/formatter.ts', bigModule(), 'feat: formatter');
    fx.seedReviewHistory([{ pass: 1, head: h1.head, tree: h1.tree, status: 'clean', voices: 'native-only' }]);

    // Against main (matching merge_base): exact-HEAD reuse succeeds -> NEXT: done.
    const sameBase = JSON.parse(fx.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    expect(sameBase.next.step).toBe('done');
    expect(sameBase.dispatches).toEqual([]);

    // Retargeted to release-old on the exact same unchanged HEAD: MUST fail closed (full review, not done).
    const olderBase = JSON.parse(fx.runPlan(['--base', 'release-old', '--gate-tagged', '0', '--json']).stdout);
    expect(olderBase.next.step).toBe('full');
    expect(olderBase.dispatches.length).toBeGreaterThan(0);

    // Narrow follow-up while retargeted to release-old: MUST fail closed (full review, not narrow scoped).
    fx.commitFile('src/formatter.ts', bigModule('export const retargetFollow = 1;'), 'fix: tiny edit');
    const retargetNarrow = JSON.parse(fx.runPlan(['--base', 'release-old', '--pass', '1', '--last', 'full', '--fixed-below', '--range-base', h1.head, '--gate-tagged', '0', '--json']).stdout);
    expect(retargetNarrow.next.step).toBe('full');
    expect(retargetNarrow.next.narrowRecheck).toBeUndefined();

    // Retargeted to release-old with --pass 1 --last full: summary.evidence.valid is false so no silent done bypass.
    fx.git(['reset', '--hard', '-q', h1.head]);
    fx.seedReviewHistory([{ pass: 1, head: h1.head, tree: h1.tree, status: 'clean', voices: 'native-only' }]);
    fx.withEnv(() => {
      const retargetSum = readBranchRoundSummary(fx.dir, fx.env, { base: 'release-old' })!;
      expect(retargetSum.evidence.valid).toBe(false);
    });

    // Missing merge_base identity on an exact-HEAD record: MUST fail closed even on main.
    fx.seedReviewHistory([{ pass: 1, head: h1.head, tree: h1.tree, status: 'clean', voices: 'native-only', mergeBase: null }]);
    const missingMb = JSON.parse(fx.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    expect(missingMb.next.step).toBe('full');
    expect(missingMb.dispatches.length).toBeGreaterThan(0);
  }, 120_000);

  test('Pass 1 hardening: generated outputs, runtime-0 to runtime>0 voices, --adversarial-ran, dirty wtree, --depth-floor, risk_paths merge, review_exclude edits, redundant capped dispatch, and empty-issues blocker retention', () => {
    const fx = makeRepo('feat/hardening-pass1');
    // Set up .gstack/generated.json and ship-policy.json on main.
    fx.git(['checkout', '-q', 'main']);
    fs.mkdirSync(path.join(fx.dir, '.gstack'), { recursive: true });
    fs.writeFileSync(path.join(fx.dir, '.gstack', 'generated.json'), JSON.stringify({
      entries: [{ id: 'gen-table', command: 'gen', outputs: ['src/generated-table.ts'] }],
    }, null, 2) + '\n');
    fs.writeFileSync(path.join(fx.dir, '.gstack', 'ship-policy.json'), JSON.stringify({
      min_gstack_version: '1.109.1.0',
      review_exclude_paths: ['generated/**'],
    }, null, 2) + '\n');
    fx.git(['add', '-A']);
    fx.git(['commit', '-qm', 'chore: add generated registry and policy']);
    fx.git(['push', '-q', 'origin', 'main']);
    fx.git(['checkout', '-q', '-B', 'feat/hardening-pass1', 'main']);

    // 1. Runtime-0 scaffold Pass 1 (0 voice rows) + Pass 2 adding executable code MUST NOT skip adversarial-native.
    const hScaffold = fx.commitFile('src/scaffold.ts', '// empty scaffold\n', 'chore: scaffold');
    fx.seedReviewHistory([{ pass: 1, head: hScaffold.head, tree: hScaffold.tree, status: 'clean', voices: false }]);
    fx.commitFile('src/scaffold.ts', bigModule('export const liveCode = 1;'), 'feat: add runtime code');
    const scaffoldPlan = JSON.parse(fx.runPlan(['--base', 'main', '--pass', '1', '--last', 'full', '--fixed-below', '--range-base', hScaffold.head, '--gate-tagged', '0', '--json']).stdout);
    expect(scaffoldPlan.dispatches.some((d: any) => d.role === 'adversarial-native')).toBe(true);

    // 2. Generated output edit alongside narrow code edit MUST escalate to full (never excluded in narrow scoped).
    fx.git(['reset', '--hard', '-q', 'main']);
    const h1 = fx.commitFile('src/formatter.ts', bigModule(), 'feat: formatter');
    fx.seedReviewHistory([{ pass: 1, head: h1.head, tree: h1.tree, status: 'clean', voices: 'native-only' }]);
    fs.writeFileSync(path.join(fx.dir, 'src', 'generated-table.ts'), 'export const TABLE = [1, 2, 3];\n');
    fx.commitFile('src/formatter.ts', bigModule('export const withGen = 1;'), 'fix: touch generated output');
    const genPlan = JSON.parse(fx.runPlan(['--base', 'main', '--pass', '1', '--last', 'full', '--fixed-below', '--range-base', h1.head, '--gate-tagged', '0', '--json']).stdout);
    expect(genPlan.errors).toEqual([]);
    expect(genPlan.next.step).toBe('full');
    expect(genPlan.next.narrowRecheck).toBeUndefined();

    // 3. --depth-floor standard on light Pass 1 fails closed on both exact-HEAD reuse and narrow recheck.
    fx.git(['reset', '--hard', '-q', h1.head]);
    const floorReuse = JSON.parse(fx.runPlan(['--base', 'main', '--depth-floor', 'standard', '--gate-tagged', '0', '--json']).stdout);
    expect(floorReuse.next.step).toBe('full');
    fx.commitFile('src/formatter.ts', bigModule('export const underFloor = 1;'), 'fix: under floor');
    const floorNarrow = JSON.parse(fx.runPlan(['--base', 'main', '--pass', '1', '--last', 'full', '--fixed-below', '--range-base', h1.head, '--depth-floor', 'standard', '--gate-tagged', '0', '--json']).stdout);
    expect(floorNarrow.next.step).toBe('full');
    expect(floorNarrow.next.narrowRecheck).toBeUndefined();

    // 4. --adversarial-ran cannot bypass missing outside-voice on numeric PR at exact HEAD.
    fx.git(['reset', '--hard', '-q', h1.head]);
    const hNum = fx.commitFile('docs/bench.md', '# Bench\nLatency: 15 ms.\n', 'docs: add numeric claim');
    fx.seedReviewHistory([{ pass: 1, head: hNum.head, tree: hNum.tree, status: 'clean', voices: 'native-only' }]);
    const advBypass = JSON.parse(fx.runPlan(['--base', 'main', '--adversarial-ran', '--gate-tagged', '0', '--json']).stdout);
    expect(advBypass.next.step).not.toBe('done');
    expect(advBypass.dispatches.some((d: any) => d.role === 'outside-voice')).toBe(true);

    // 5. Dirty-tree Pass 1 (wtree !== tree) never anchors exact-HEAD reuse or narrow recheck.
    fx.git(['reset', '--hard', '-q', h1.head]);
    fx.seedReviewHistory([{ pass: 1, head: h1.head, tree: h1.tree, status: 'clean', voices: 'native-only' }]);
    const sumForDirty = readBranchRoundSummary(fx.dir, fx.env, { base: 'main' })!;
    const ledDirty = readBranchRoundLedger(sumForDirty.file, sumForDirty.branch, sumForDirty.slug);
    ledDirty.rounds[0]!.wtree = '0'.repeat(40);
    fs.writeFileSync(sumForDirty.file, JSON.stringify(ledDirty, null, 2));
    const dirtyLog = fs.readFileSync(sumForDirty.review_log, 'utf8').trim().split('\n').map(l => {
      const row = JSON.parse(l);
      row.wtree = '0'.repeat(40);
      row.dirty = true;
      if (row.review_binding) { row.review_binding.start_wtree = '0'.repeat(40); row.review_binding.end_wtree = '0'.repeat(40); }
      return JSON.stringify(row);
    }).join('\n') + '\n';
    fs.writeFileSync(sumForDirty.review_log, dirtyLog);
    fx.commitFile('src/formatter.ts', bigModule('export const afterDirty = 1;'), 'fix: after dirty pass 1');
    const dirtyNarrow = JSON.parse(fx.runPlan(['--base', 'main', '--pass', '1', '--last', 'full', '--fixed-below', '--range-base', h1.head, '--gate-tagged', '0', '--json']).stdout);
    expect(dirtyNarrow.next.step).toBe('full');
    expect(dirtyNarrow.next.narrowRecheck).toBeUndefined();

    // 6. review_exclude_paths-only edit after clean Pass 1 must not grant verifiedReuse (avoids stale-digest receipt deadlock).
    fx.git(['reset', '--hard', '-q', h1.head]);
    fx.seedReviewHistory([{ pass: 1, head: h1.head, tree: h1.tree, status: 'clean', voices: 'native-only' }]);
    fx.commitFile('generated/extra.md', 'auto-generated\n', 'chore: update excluded file');
    const exclReuse = JSON.parse(fx.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    expect(exclReuse.next.step).toBe('full');

    // 7. Redundant gstack-review-dispatch pass at verified cap on exact HEAD exits cleanly without poisoning cap.
    fx.git(['reset', '--hard', '-q', h1.head]);
    const hCap = fx.commitFile('src/formatter.ts', bigModule('export const capHead = 2;'), 'fix: r2');
    fx.seedReviewHistory([
      { pass: 1, head: h1.head, tree: h1.tree, status: 'clean', voices: 'native-only' },
      { pass: 2, head: hCap.head, tree: hCap.tree, status: 'clean', voices: 'native-only' },
    ]);
    const dupDisp = fx.runDispatch(['pass', '--base', 'main', '--out', path.join(fx.workDir, 'dup-cap'), '--pass', 'p3', '--', '--gate-tagged', '0']);
    expect(dupDisp.status).toBe(3);
    const doneDisp = fx.runDispatch(['pass', '--base', 'main', '--out', path.join(fx.workDir, 'done-cap'), '--pass', 'p3', '--', '--pass', '2', '--last', 'full', '--gate-tagged', '0']);
    expect(doneDisp.status).toBe(0);
    expect(doneDisp.stdout).toContain('PASS: none next=done');

    // 8. Base merge adding review.risk_paths fails closed (does not return done on escalated risk).
    fx.git(['reset', '--hard', '-q', h1.head]);
    fx.seedReviewHistory([{ pass: 1, head: h1.head, tree: h1.tree, status: 'clean', voices: 'native-only' }]);
    fx.git(['checkout', '-q', 'main']);
    fs.writeFileSync(path.join(fx.dir, '.gstack', 'ship-policy.json'), JSON.stringify({
      min_gstack_version: '1.109.1.0',
      review_exclude_paths: ['generated/**'],
      review: { risk_paths: ['src/formatter.ts'] },
    }, null, 2) + '\n');
    fx.git(['add', '-A']);
    fx.git(['commit', '-qm', 'chore: mark formatter as risk path']);
    fx.git(['push', '-q', 'origin', 'main']);
    fx.git(['checkout', '-q', 'feat/hardening-pass1']);
    fx.git(['merge', '-q', '--no-edit', 'origin/main']);
    const riskMerge = JSON.parse(fx.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    expect(riskMerge.depth).toBe('full');
    expect(riskMerge.next.step).toBe('full');

    // 8b. Voices logged at moved HEAD after pure base merge terminate NEXT: voices -> NEXT: done.
    fx.git(['reset', '--hard', '-q', h1.head]);
    fx.git(['checkout', '-q', 'main']);
    fs.writeFileSync(path.join(fx.dir, '.gstack', 'ship-policy.json'), JSON.stringify({
      min_gstack_version: '1.109.1.0',
      review_exclude_paths: ['generated/**'],
    }, null, 2) + '\n');
    fx.git(['add', '-A']);
    fx.git(['commit', '-qm', 'chore: restore non-risk policy']);
    fx.git(['push', '-q', 'origin', 'main']);
    fx.git(['checkout', '-q', '-B', 'feat/hardening-pass1', 'main']);
    const hBaseClean = fx.commitFile('src/formatter.ts', bigModule('export const preMergeV = 1;'), 'fix: pre-merge');
    fx.seedReviewHistory([{ pass: 1, head: hBaseClean.head, tree: hBaseClean.tree, status: 'clean', voices: false }]);
    fx.git(['checkout', '-q', 'main']);
    fs.writeFileSync(path.join(fx.dir, 'upstream-voice.md'), 'upstream note\n');
    fx.git(['add', 'upstream-voice.md']);
    fx.git(['commit', '-qm', 'docs: upstream note for voice merge']);
    fx.git(['push', '-q', 'origin', 'main']);
    fx.git(['checkout', '-q', 'feat/hardening-pass1']);
    fx.git(['merge', '-q', '--no-edit', 'origin/main']);
    const mergedHead = fx.git(['rev-parse', 'HEAD']);
    const mergedTree = fx.git(['rev-parse', 'HEAD^{tree}']);
    const needVoicesAtMerge = JSON.parse(fx.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    expect(needVoicesAtMerge.next.step).toBe('voices');
    const sumV = readBranchRoundSummary(fx.dir, fx.env, { base: 'main' })!;
    fs.appendFileSync(sumV.review_log, JSON.stringify({
      skill: 'adversarial-review', via: 'ship', timestamp: new Date().toISOString(), pass: 1, status: 'clean',
      completed: true, converged: true, commit: mergedHead.slice(0, 7), commit_full: mergedHead, tree: mergedTree,
      wtree: mergedTree, dirty: false, findings: [],
      review_binding: { state: 'verified', started_at: new Date().toISOString(), start_wtree: mergedTree, end_wtree: mergedTree },
    }) + '\n');
    const doneAfterHeadVoice = JSON.parse(fx.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    expect(doneAfterHeadVoice.next.step).toBe('done');
    expect(doneAfterHeadVoice.dispatches).toEqual([]);

    // 9. Scoped pass retains open blockers across empty-issues_found (gate:fail) rows.
    const h2 = fx.commitFile('src/formatter.ts', bigModule('export const scopedRet = 1;'), 'fix: tiny edit');
    fx.seedReviewHistory([
      { pass: 1, head: h1.head, tree: h1.tree, status: 'issues_found', voices: true, blockers: [] },
      { pass: 2, head: h2.head, tree: h2.tree, status: 'clean', roundKind: 'scoped', voices: false },
    ]);
    fx.withEnv(() => {
      const sum = readBranchRoundSummary(fx.dir, fx.env, { base: 'main' })!;
      expect(sum.has_unlocated_open).toBe(true);
      expect(sum.evidence.valid).toBe(false);
    });
  }, 120_000);
});
