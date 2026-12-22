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
import { evaluateDispatchGate, foldAuthoritativeReviewLogBlockers, hasAnchoredFullPrior, isVerifiedResolvedRound, readBranchRoundLedger, readBranchRoundSummary, recordDispatchedRound, unresolvedCapStopAt } from '../lib/branch-review-rounds';
import { bindReview } from '../lib/review-evidence';
import { checkReviewSummary } from '../lib/review-eligibility';
import { readManifest } from '../lib/review-pass';
import { verifyNarrowRecheckManifest } from '../lib/gate-review-dead-removal';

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
  for (const k of ['GSTACK_REVIEW_CAP_MODE', 'GSTACK_CONVERGENCE_ROLLBACK', 'GSTACK_CONVERGENCE_DISABLED', 'GSTACK_CONVERGENCE_PILOT', 'GSTACK_LAB_ACTIVE', 'GSTACK_LAB_HEAD', 'GSTACK_TOOL_SHA']) {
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
    rangeBase?: string;
    diffBase?: string;
    omitManifest?: boolean;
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
    let lastFullHead: string | undefined;
    for (let idx = 0; idx < rounds.length; idx++) {
      const r = rounds[idx]!;
      const ts = new Date(baseMs + idx * 10_000).toISOString();
      const blockingOpen = (r.blockers ?? []).map(b => b.fingerprint);
      if (r.unlocated) blockingOpen.push('?::');
      const resolvedMb = r.mergeBase === null ? undefined : (r.mergeBase ?? git(['merge-base', 'main', r.head]));
      const roundKind = r.roundKind ?? 'full';
      let outDir: string | undefined;
      const evidencePaths: string[] = [];
      if (roundKind === 'scoped' && !r.omitManifest) {
        const mfRange = r.rangeBase ?? lastFullHead;
        const mfDiff = r.diffBase ?? mfRange;
        if (mfRange && mfDiff) {
          outDir = path.join(workDir, `seed-scoped-p${r.pass}-${idx}`);
          fs.mkdirSync(outDir, { recursive: true });
          const manifestPath = path.join(outDir, 'pass-manifest.json');
          fs.writeFileSync(manifestPath, JSON.stringify({
            version: 1,
            pass: `p${r.pass}`,
            out: outDir,
            ledger: path.join(outDir, 'review-ledger.jsonl'),
            merged: path.join(outDir, 'merged.jsonl'),
            base: 'main',
            diff_base: mfDiff,
            next: 'scoped',
            narrow_recheck: true,
            range_base: mfRange,
            merge_base: resolvedMb,
            bound_head: r.head,
            bound_tree: r.tree,
            readers: [{ reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', diff_base: mfDiff }],
          }, null, 2) + '\n');
          evidencePaths.push(manifestPath);
        }
      } else if (roundKind === 'full') {
        lastFullHead = r.head;
      }
      ledger.rounds.push({
        id: `dispatch:${r.head.slice(0, 12)}:${r.tree.slice(0, 12)}:${r.pass}:seed${idx}`,
        round_kind: roundKind,
        source: 'dispatch',
        run: 'run-seed',
        pass_id: `p${r.pass}`,
        ...(outDir ? { out: outDir } : {}),
        head: r.head,
        tree: r.tree,
        wtree: r.tree,
        base: 'main',
        ...(resolvedMb ? { merge_base: resolvedMb } : {}),
        started_at: ts,
        completed_at: ts,
        status: r.status,
        blocking_open: blockingOpen,
        ...(r.unlocated ? { unlocated_blocking: true } : {}),
        ...(r.status === 'issues_found' && blockingOpen.length > 0 && !r.unlocated ? { ruled_certifiable: true } : {}),
        evidence_paths: evidencePaths,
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
          ...(r.unlocated ? [{ severity: 'CRITICAL', summary: 'unlocated failure', action: 'open', blocking: true }] : []),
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

  test('open Pass 1 blockers never narrow or drop across scoped rounds, and post-round-2 defects stay blocking while the retired fixed2 switch changes nothing', () => {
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

    // Post-round-2: ruled R2 followed by new narrow follow-up continues via scoped, with or without the retired fixed2 switch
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
    expect(fixed2Plan.next.step).toBe('scoped');
    expect(fixed2Plan.next.narrowRecheck).toBe(true);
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

  test('Pass 1 hardening: generated outputs, runtime-0 to runtime>0 voices, --adversarial-ran, dirty wtree, --depth-floor, risk_paths merge, review_exclude edits, redundant dispatch at a verified HEAD, and empty-issues blocker retention', () => {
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

    // 7. Redundant gstack-review-dispatch pass on a verified exact HEAD launches no reader and records no stop, with or without history flags.
    fx.git(['reset', '--hard', '-q', h1.head]);
    const hCap = fx.commitFile('src/formatter.ts', bigModule('export const capHead = 2;'), 'fix: r2');
    fx.seedReviewHistory([
      { pass: 1, head: h1.head, tree: h1.tree, status: 'clean', voices: 'native-only' },
      { pass: 2, head: hCap.head, tree: hCap.tree, status: 'clean', voices: 'native-only' },
    ]);
    const dupDisp = fx.runDispatch(['pass', '--base', 'main', '--out', path.join(fx.workDir, 'dup-cap'), '--pass', 'p3', '--', '--gate-tagged', '0']);
    expect(dupDisp.status, dupDisp.stderr).toBe(0);
    expect(dupDisp.stdout).toContain('PASS: none next=done');
    expect(fs.existsSync(path.join(fx.workDir, 'dup-cap', 'pass-manifest.json'))).toBe(false);
    expect(readBranchRoundSummary(fx.dir, fx.env, { base: 'main' })!.stops).toEqual([]);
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

    // 9. Scoped pass retains unlocated/anonymous open blockers from prior full passes.
    const h2 = fx.commitFile('src/formatter.ts', bigModule('export const scopedRet = 1;'), 'fix: tiny edit');
    fx.seedReviewHistory([
      { pass: 1, head: h1.head, tree: h1.tree, status: 'issues_found', voices: true, unlocated: true },
      { pass: 2, head: h2.head, tree: h2.tree, status: 'clean', roundKind: 'scoped', voices: false },
    ]);
    fx.withEnv(() => {
      const sum = readBranchRoundSummary(fx.dir, fx.env, { base: 'main' })!;
      expect(sum.unlocated_blocking).toBe(true);
      expect(sum.evidence.valid).toBe(false);
    });
  }, 120_000);

  test('cross-cutting regressions: standalone voices keep scoped blockers, pass:review start stamping & lab isolation, ranged outside-voice base, shrunk exclusions, moved-HEAD voices after 1 and 2 rounds, exact-HEAD reuse past 2 rounds, and ruled-to-scoped Round 3 convergence', () => {
    const fx = makeRepo('feat/scoped-cross-cutting');
    const h1 = fx.commitFile('src/formatter.ts', bigModule(), 'feat: initial formatter');
    const h2 = fx.commitFile('src/formatter.ts', bigModule('export const scopedEdit = 1;'), 'fix: narrow polish');
    const secFp = 'src/formatter.ts:1:security';

    // 1. Standalone clean voice row after clean scoped pass MUST retain Pass 1 open blockers.
    fx.seedReviewHistory([
      { pass: 1, head: h1.head, tree: h1.tree, status: 'issues_found', voices: true, blockers: [{ id: 'p1/sec#1', fingerprint: secFp, path: 'src/formatter.ts', line: 1, category: 'security', summary: 'open sec defect' }] },
      { pass: 2, head: h2.head, tree: h2.tree, status: 'clean', roundKind: 'scoped', voices: true },
    ]);
    fx.withEnv(() => {
      const sum = readBranchRoundSummary(fx.dir, fx.env, { base: 'main' })!;
      expect(sum.unresolved_blockers).toContain(secFp);
      expect(sum.evidence.valid).toBe(false);
    });

    // 2. mark --log-start pass:review stamps scoped_recheck + merge_base on production start token; lab channel refuses mutating stable token.
    fx.seedReviewHistory([{ pass: 1, head: h1.head, tree: h1.tree, status: 'clean', voices: true }]);
    const p2Out = path.join(fx.workDir, 'p2-mark');
    const dispRes = fx.runDispatch([
      'pass', '--base', 'main', '--out', p2Out, '--pass', 'p2', '--',
      '--pass', '1', '--last', 'full', '--fixed-below', '--range-base', h1.head, '--gate-tagged', '0',
    ]);
    expect(dispRes.status, dispRes.stderr).toBe(0);
    const mfPath = path.join(p2Out, 'pass-manifest.json');
    const mf = JSON.parse(fs.readFileSync(mfPath, 'utf8'));
    expect(mf.next).toBe('scoped');
    expect(mf.narrow_recheck).toBe(true);
    const mb = fx.git(['merge-base', 'main', 'HEAD']);

    const startRes = fx.runLog(['--start', 'review']);
    expect(startRes.status, startRes.stderr).toBe(0);
    const tok = startRes.stdout.trim();
    const startsDir = path.join(path.dirname(readBranchRoundSummary(fx.dir, fx.env, { base: 'main' })!.review_log), '.review-starts');
    const startFile = path.join(startsDir, `${tok}.json`);

    // Lab channel MUST fail closed without mutating stable start token or manifest log_starts
    const labMark = fx.runDispatch(['mark', '--manifest', mfPath, '--log-start', 'pass:review', '--token', tok], { GSTACK_LAB_ACTIVE: 'exp-1' });
    expect(labMark.status).not.toBe(0);
    expect(labMark.stderr).toContain('scoped_recheck');
    const afterLab = JSON.parse(fs.readFileSync(startFile, 'utf8'));
    expect(afterLab.scoped_recheck).toBeUndefined();
    const mfAfterLab = JSON.parse(fs.readFileSync(mfPath, 'utf8'));
    expect(mfAfterLab.log_starts?.['pass:review']).toBeUndefined();

    // Production pass:review mark stamps scoped_recheck + merge_base onto start token -> review-log row carries scope='scoped' & merge_base
    const prodMark = fx.runDispatch(['mark', '--manifest', mfPath, '--log-start', 'pass:review#1', '--token', tok]);
    expect(prodMark.status, prodMark.stderr).toBe(0);
    const afterProd = JSON.parse(fs.readFileSync(startFile, 'utf8'));
    expect(afterProd.scoped_recheck).toBe(true);
    expect(afterProd.merge_base).toBe(mb);
    const finRes = fx.runLog([
      '--finish', tok, '--payload', JSON.stringify({
        skill: 'review', status: 'clean', pass: 2, review_scope: 'frozen',
        completed: true, converged: true, commit: h2.head, issues_found: 0, critical: 0, informational: 0, findings: [],
      }),
    ]);
    expect(finRes.status, finRes.stderr).toBe(0);
    const lastRow = fs.readFileSync(readBranchRoundSummary(fx.dir, fx.env, { base: 'main' })!.review_log, 'utf8')
      .trim().split('\n').filter(Boolean).map(l => JSON.parse(l)).at(-1);
    expect(lastRow.scope).toBe('scoped');
    expect(lastRow.merge_base).toBe(mb);

    // 3. Exact-HEAD verifiedReuse after 2 rounds: --pass p1 and an explicit --pass p3 both return EXIT 0 PASS: none next=done and launch no reader.
    fx.seedReviewHistory([
      { pass: 1, head: h1.head, tree: h1.tree, status: 'clean', voices: true },
      { pass: 2, head: h2.head, tree: h2.tree, status: 'clean', roundKind: 'scoped', voices: true },
    ]);
    const reuseP1 = fx.runDispatch(['pass', '--base', 'main', '--out', path.join(fx.workDir, 'reuse-p1'), '--pass', 'p1', '--', '--gate-tagged', '0']);
    expect(reuseP1.status, reuseP1.stderr).toBe(0);
    expect(reuseP1.stdout).toContain('PASS: none next=done');
    const overCapP3 = fx.runDispatch(['pass', '--base', 'main', '--out', path.join(fx.workDir, 'overcap-p3'), '--pass', 'p3', '--', '--gate-tagged', '0']);
    expect(overCapP3.status, overCapP3.stderr).toBe(0);
    expect(overCapP3.stdout).toContain('PASS: none next=done');
    expect(overCapP3.stdout + overCapP3.stderr).not.toContain('PR_ROUND_CAP');
    expect(fs.existsSync(path.join(fx.workDir, 'overcap-p3', 'pass-manifest.json'))).toBe(false);

    // 4. Narrow scoped dispatch with --adversarial-ran preserves outside-voice diff_base=mergeBase when Pass 1 published numbers without outside-voice.
    const fxNum = makeRepo('feat/scoped-num-voice');
    fxNum.commitFile('docs/bench.md', '# Bench\nLatency: 12 ms.\n', 'docs: add bench claim');
    const hn1 = fxNum.commitFile('src/formatter.ts', bigModule(), 'feat: formatter');
    const hn2 = fxNum.commitFile('src/formatter.ts', bigModule('export const numFix = 1;'), 'fix: narrow edit');
    fxNum.seedReviewHistory([{ pass: 1, head: hn1.head, tree: hn1.tree, status: 'clean', voices: 'native-only' }]);
    const numOut = path.join(fxNum.workDir, 'num-p2');
    const numDisp = fxNum.runDispatch([
      'pass', '--base', 'main', '--out', numOut, '--pass', 'p2', '--',
      '--pass', '1', '--last', 'full', '--fixed-below', '--adversarial-ran', '--range-base', hn1.head, '--gate-tagged', '0',
    ]);
    expect(numDisp.status, numDisp.stderr).toBe(0);
    const numMf = JSON.parse(fs.readFileSync(path.join(numOut, 'pass-manifest.json'), 'utf8'));
    const ovReader = numMf.readers.find((r: any) => r.role === 'outside-voice');
    expect(ovReader).toBeDefined();
    expect(ovReader.diff_base).toBe(fxNum.git(['merge-base', 'main', 'HEAD']));

    // 5. Moved-HEAD verifiedReuse needing NEXT: voices works after 1 round (routes to voice_slots without adding a round) AND after 2 rounds (stays NEXT: voices, pass --voices exits 0, with or without the retired fixed2 switch), then terminates at NEXT: done after scoped HEAD voices.
    const fxMv = makeRepo('feat/moved-head-voices');
    const mv1 = fxMv.commitFile('src/formatter.ts', bigModule(), 'feat: formatter');
    const mv2 = fxMv.commitFile('src/formatter.ts', bigModule('export const mvScoped = 1;'), 'fix: narrow edit');
    fxMv.seedReviewHistory([{ pass: 1, head: mv1.head, tree: mv1.tree, status: 'clean', voices: false }]);
    // Base merge onto main without touching PR files
    fxMv.git(['checkout', '-q', 'main']);
    fs.writeFileSync(path.join(fxMv.dir, 'upstream-only.txt'), 'upstream\n');
    fxMv.git(['add', 'upstream-only.txt']);
    fxMv.git(['commit', '-qm', 'chore: upstream only']);
    fxMv.git(['push', '-q', 'origin', 'main']);
    fxMv.git(['checkout', '-q', 'feat/moved-head-voices']);
    fxMv.git(['reset', '--hard', '-q', mv1.head]);
    fxMv.git(['merge', '-q', '--no-edit', 'origin/main']);
    const mvMerged1 = fxMv.git(['rev-parse', 'HEAD']);
    const mvMerged1Tree = fxMv.git(['rev-parse', 'HEAD^{tree}']);

    // After 1 round, pass --voices routes to voice_slots and does NOT push a full round into ledger.rounds
    const v1Out = path.join(fxMv.workDir, 'mv-v1');
    const v1Res = fxMv.runDispatch(['pass', '--base', 'main', '--out', v1Out, '--pass', 'p1-voices', '--voices', '--', '--gate-tagged', '0']);
    expect(v1Res.status, v1Res.stderr).toBe(0);
    const sumAfterV1 = readBranchRoundSummary(fxMv.dir, fxMv.env, { base: 'main' })!;
    expect(sumAfterV1.rounds).toBe(1);
    expect(sumAfterV1.full).toBe(1);
    const ledAfterV1 = readBranchRoundLedger(sumAfterV1.file, sumAfterV1.branch, sumAfterV1.slug);
    expect(ledAfterV1.voice_slots?.length ?? 0).toBe(1);

    // After 2 rounds (scoped Pass 2 + pure base merge, no voices), plan stays NEXT: voices with or without the retired fixed2 switch, pass --voices exits 0, and logging HEAD voices yields NEXT: done
    fxMv.git(['reset', '--hard', '-q', mv2.head]);
    fxMv.seedReviewHistory([
      { pass: 1, head: mv1.head, tree: mv1.tree, status: 'clean', voices: false },
      { pass: 2, head: mv2.head, tree: mv2.tree, status: 'clean', roundKind: 'scoped', voices: false },
    ]);
    fxMv.git(['merge', '-q', '--no-edit', 'origin/main']);
    const mvMerged2 = fxMv.git(['rev-parse', 'HEAD']);
    const mvMerged2Tree = fxMv.git(['rev-parse', 'HEAD^{tree}']);
    const p2ConvVoices = JSON.parse(fxMv.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    expect(p2ConvVoices.next.step).toBe('voices');
    const p2FixedVoices = JSON.parse(fxMv.runPlan(['--base', 'main', '--gate-tagged', '0', '--json'], { GSTACK_REVIEW_CAP_MODE: 'fixed2' }).stdout);
    expect(p2FixedVoices.next.step).toBe('voices');
    const v2Out = path.join(fxMv.workDir, 'mv-v2');
    const v2Res = fxMv.runDispatch(['pass', '--base', 'main', '--out', v2Out, '--pass', 'p2-voices', '--voices', '--', '--gate-tagged', '0']);
    expect(v2Res.status, v2Res.stderr).toBe(0);
    // Log clean HEAD voices -> MUST finish NEXT: done (no infinite loop when anchorRec runs)
    const mvSum = readBranchRoundSummary(fxMv.dir, fxMv.env, { base: 'main' })!;
    fs.appendFileSync(mvSum.review_log, JSON.stringify({
      skill: 'adversarial-review', via: 'ship', timestamp: new Date().toISOString(), pass: 2, status: 'clean',
      completed: true, converged: true, commit: mvMerged2.slice(0, 7), commit_full: mvMerged2, tree: mvMerged2Tree,
      wtree: mvMerged2Tree, dirty: false, findings: [],
      review_binding: { state: 'verified', started_at: new Date().toISOString(), start_wtree: mvMerged2Tree, end_wtree: mvMerged2Tree },
    }) + '\n');
    const mvDone = JSON.parse(fxMv.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    expect(mvDone.next.step).toBe('done');
    expect(mvDone.dispatches).toEqual([]);
    expect(mvMerged1).not.toBe(mvMerged2);
    expect(mvMerged1Tree).not.toBe(mvMerged2Tree);

    // 6. Shrinking review_exclude_paths on main fails closed on moved-HEAD verifiedReuse.
    const fxEx = makeRepo('feat/shrink-exclude');
    fxEx.git(['checkout', '-q', 'main']);
    fs.mkdirSync(path.join(fxEx.dir, '.gstack'), { recursive: true });
    fs.writeFileSync(path.join(fxEx.dir, '.gstack', 'ship-policy.json'), JSON.stringify({
      min_gstack_version: '1.109.1.0',
      review_exclude_paths: ['generated/**'],
    }, null, 2) + '\n');
    fxEx.git(['add', '-A']);
    fxEx.git(['commit', '-qm', 'chore: exclude generated']);
    fxEx.git(['push', '-q', 'origin', 'main']);
    fxEx.git(['checkout', '-q', '-B', 'feat/shrink-exclude', 'main']);
    fxEx.commitFile('generated/snapshot.json', '{"rows":[1,2,3]}\n', 'feat: excluded generated snapshot');
    const hex1 = fxEx.commitFile('src/formatter.ts', bigModule(), 'feat: formatter');
    const beforeShrinkPlan = JSON.parse(fxEx.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    expect(beforeShrinkPlan.review_exclude?.state).toBe('active');
    fxEx.seedReviewHistory([{ pass: 1, head: hex1.head, tree: hex1.tree, status: 'clean', voices: true }]);
    // Remove generated/** from review_exclude_paths on main and merge
    fxEx.git(['checkout', '-q', 'main']);
    fs.writeFileSync(path.join(fxEx.dir, '.gstack', 'ship-policy.json'), JSON.stringify({
      min_gstack_version: '1.109.1.0',
      review_exclude_paths: [],
    }, null, 2) + '\n');
    fxEx.git(['add', '-A']);
    fxEx.git(['commit', '-qm', 'chore: unexclude generated']);
    fxEx.git(['push', '-q', 'origin', 'main']);
    fxEx.git(['checkout', '-q', 'feat/shrink-exclude']);
    fxEx.git(['merge', '-q', '--no-edit', 'origin/main']);
    const shrunkPlan = JSON.parse(fxEx.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    expect(shrunkPlan.next.step).toBe('full');

    // 7. Owner-ruled Round 1 -> clean scoped Round 2 -> new edit at HEAD3 authorizes Round 3 under convergence (no unaccounted_prior_blocker deadlock).
    const fxR3 = makeRepo('feat/ruled-then-scoped-r3');
    const r3h1 = fxR3.commitFile('src/formatter.ts', bigModule(), 'feat: r1');
    const r3h2 = fxR3.commitFile('src/formatter.ts', bigModule('export const r2Scoped = 1;'), 'fix: r2 narrow');
    const r3Fp = 'src/formatter.ts:2:reliability';
    fxR3.seedReviewHistory([
      { pass: 1, head: r3h1.head, tree: r3h1.tree, status: 'issues_found', voices: true, blockers: [{ id: 'p1/sp#1', fingerprint: r3Fp, path: 'src/formatter.ts', line: 2, category: 'reliability', summary: 'ruled note' }] },
      { pass: 2, head: r3h2.head, tree: r3h2.tree, status: 'clean', roundKind: 'scoped', voices: false },
    ]);
    expect(fxR3.runApprovals(['rule', '--finding', r3Fp, '--head', r3h1.head, '--reason', 'accepted edge', '--by', 'Repo Owner', '--words', 'Accept this edge behavior', '--owner-ref', 'TEST-3:1']).status).toBe(0);
    fxR3.commitFile('src/formatter.ts', bigModule('export const r3Follow = 2;'), 'fix: r3 edit');
    const r3Plan = JSON.parse(fxR3.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    expect(r3Plan.next.step).toBe('full');
    expect(r3Plan.branch_round_cap?.blocked).toBe(false);
    expect(r3Plan.branch_round_cap?.convergence_round).toBe(3);

    // 8. Intermediate unlocated failure after --range-base fails closed to full review.
    const fxMid = makeRepo('feat/intermediate-unlocated');
    const m1 = fxMid.commitFile('src/formatter.ts', bigModule(), 'feat: m1');
    const m2 = fxMid.commitFile('src/formatter.ts', bigModule('export const mid2 = 1;'), 'fix: m2');
    fxMid.seedReviewHistory([
      { pass: 1, head: m1.head, tree: m1.tree, status: 'clean', voices: true },
      { pass: 2, head: m2.head, tree: m2.tree, status: 'issues_found', voices: false, unlocated: true },
    ]);
    fxMid.commitFile('src/formatter.ts', bigModule('export const mid3 = 2;'), 'fix: m3 narrow');
    const midPlan = JSON.parse(fxMid.runPlan(['--base', 'main', '--pass', '1', '--last', 'full', '--fixed-below', '--range-base', m1.head, '--gate-tagged', '0', '--json']).stdout);
    expect(midPlan.next.step).not.toBe('scoped');
  }, 180_000);

  test('targeted gate hardening: consumer-introduced unexclusion on base merge, fix-range non-certifiability & anchor merge_base check, and rev.head ruled Round 3 convergence', () => {
    // A. Base merge introducing a code consumer for a previously excluded generated file fails closed to full review (priorMoveExclusion scans lastReviewed.head, not HEAD).
    const fxCons = makeRepo('feat/consumer-unexclude');
    fxCons.git(['checkout', '-q', 'main']);
    fs.mkdirSync(path.join(fxCons.dir, '.gstack'), { recursive: true });
    fs.writeFileSync(path.join(fxCons.dir, '.gstack', 'ship-policy.json'), JSON.stringify({
      min_gstack_version: '1.109.1.0',
      review_exclude_paths: ['generated/**'],
    }, null, 2) + '\n');
    fxCons.git(['add', '-A']);
    fxCons.git(['commit', '-qm', 'chore: exclude generated']);
    fxCons.git(['push', '-q', 'origin', 'main']);
    fxCons.git(['checkout', '-q', '-B', 'feat/consumer-unexclude', 'main']);
    fxCons.commitFile('generated/snapshot.json', '{"rows":[1,2,3]}\n', 'feat: add generated snapshot');
    const hc1 = fxCons.commitFile('src/formatter.ts', bigModule(), 'feat: formatter');
    const preConsPlan = JSON.parse(fxCons.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    expect(preConsPlan.review_exclude?.state).toBe('active');
    fxCons.seedReviewHistory([{ pass: 1, head: hc1.head, tree: hc1.tree, status: 'clean', voices: true }]);
    fxCons.git(['checkout', '-q', 'main']);
    fs.mkdirSync(path.join(fxCons.dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(fxCons.dir, 'src', 'loader.ts'), 'export const snapPath = "generated/snapshot.json";\n');
    fxCons.git(['add', 'src/loader.ts']);
    fxCons.git(['commit', '-qm', 'feat: consume generated snapshot']);
    fxCons.git(['push', '-q', 'origin', 'main']);
    fxCons.git(['checkout', '-q', 'feat/consumer-unexclude']);
    fxCons.git(['merge', '-q', '--no-edit', 'origin/main']);
    const afterConsPlan = JSON.parse(fxCons.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    expect(afterConsPlan.next.step).toBe('full');

    // B. fix-range review-log row after full pass NEVER certifies evidence, hasAnchoredFullPrior, or verifiedReuse; mismatched anchor merge_base fails closed.
    const fxFix = makeRepo('feat/fix-range-noncert');
    const hf1 = fxFix.commitFile('src/formatter.ts', bigModule(), 'feat: f1');
    const hf2 = fxFix.commitFile('src/formatter.ts', bigModule('export const fxEdit = 1;'), 'fix: f2');
    fxFix.seedReviewHistory([{ pass: 1, head: hf1.head, tree: hf1.tree, status: 'clean', voices: true }]);
    const sumFix0 = readBranchRoundSummary(fxFix.dir, fxFix.env, { base: 'main' })!;
    const mbFix = fxFix.git(['merge-base', 'main', 'HEAD']);
    fs.appendFileSync(sumFix0.review_log, JSON.stringify({
      skill: 'review', via: 'ship', scope: 'fix-range', timestamp: new Date().toISOString(), pass: 2, status: 'clean',
      completed: true, converged: true, commit: hf2.head.slice(0, 7), commit_full: hf2.head, tree: hf2.tree,
      wtree: hf2.tree, dirty: false, merge_base: mbFix, findings: [],
      review_binding: { state: 'fix-range', started_at: new Date().toISOString(), range_start_wtree: hf1.tree, range_end_wtree: hf2.tree },
    }) + '\n');
    fxFix.withEnv(() => {
      const sumFix = readBranchRoundSummary(fxFix.dir, fxFix.env, { base: 'main' })!;
      expect(sumFix.evidence.valid).toBe(false);
      const frRec = sumFix.records.find(r => r.fix_range === true);
      expect(frRec).toBeDefined();
      expect(hasAnchoredFullPrior(fxFix.dir, sumFix.records, frRec!, 'main')).toBe(false);
      expect(isVerifiedResolvedRound(fxFix.dir, fxFix.env, sumFix.branch, hf2.head, frRec!)).toBe(false);
      // Anchor merge_base mismatch on a non-fix-range scoped record fails closed.
      const fakeScoped = { ...frRec!, fix_range: undefined, merge_base: 'a'.repeat(40) };
      expect(hasAnchoredFullPrior(fxFix.dir, sumFix.records, fakeScoped, 'main')).toBe(false);
    });
    const fixRangePlan = JSON.parse(fxFix.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    expect(['full', 'stop']).toContain(fixRangePlan.next.step);
    expect(fixRangePlan.next.step).not.toBe('done');
    expect(fixRangePlan.next.step).not.toBe('scoped');

    // C. Owner ruling recorded at rev.head after Round 2 issues_found unlocks Round 3 under convergence.
    const fxTail = makeRepo('feat/ruled-at-rev-head');
    const ht1 = fxTail.commitFile('src/formatter.ts', bigModule(), 'feat: t1');
    const ht2 = fxTail.commitFile('src/formatter.ts', bigModule('export const t2 = 1;'), 'fix: t2');
    const tailFp = 'src/formatter.ts:3:reliability';
    fxTail.seedReviewHistory([
      { pass: 1, head: ht1.head, tree: ht1.tree, status: 'clean', voices: true },
      { pass: 2, head: ht2.head, tree: ht2.tree, status: 'issues_found', voices: true, blockers: [{ id: 'p2/sp#1', fingerprint: tailFp, path: 'src/formatter.ts', line: 3, category: 'reliability', summary: 'ruled at h3' }] },
    ]);
    const ht3 = fxTail.commitFile('src/formatter.ts', bigModule('export const t3 = 2;'), 'fix: t3');
    expect(fxTail.runApprovals(['rule', '--finding', tailFp, '--head', ht3.head, '--reason', 'accepted at h3', '--by', 'Repo Owner', '--words', 'Accept edge behavior at h3', '--owner-ref', 'TEST-4:1']).status).toBe(0);
    const tailPlan = JSON.parse(fxTail.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    expect(tailPlan.next.step).toBe('full');
    expect(tailPlan.branch_round_cap?.blocked).toBe(false);
    expect(tailPlan.branch_round_cap?.convergence_round).toBe(3);

  }, 120_000);

  test('gate-integrity regression 1: Pass-2 consumer for excluded snapshot or unconsumed data escalates narrowRepair to full', () => {
    const fxP2Unexcl = makeRepo('feat/p2-consumer-unexcl');
    fxP2Unexcl.git(['checkout', '-q', 'main']);
    fs.mkdirSync(path.join(fxP2Unexcl.dir, '.gstack'), { recursive: true });
    fs.writeFileSync(path.join(fxP2Unexcl.dir, '.gstack', 'ship-policy.json'), JSON.stringify({
      min_gstack_version: '1.109.1.0',
      review_exclude_paths: ['generated/**'],
    }, null, 2) + '\n');
    fxP2Unexcl.git(['add', '-A']);
    fxP2Unexcl.git(['commit', '-qm', 'chore: exclude generated']);
    fxP2Unexcl.git(['push', '-q', 'origin', 'main']);
    fxP2Unexcl.git(['checkout', '-q', '-B', 'feat/p2-consumer-unexcl', 'main']);
    fxP2Unexcl.commitFile('generated/snapshot.json', '{"rows":[1,2,3]}\n', 'feat: add excluded snapshot');
    fxP2Unexcl.commitFile('data/rules.json', '{"allow":[1,2]}\n', 'feat: add unconsumed data file');
    const hp1 = fxP2Unexcl.commitFile('src/formatter.ts', bigModule(), 'feat: formatter');
    fxP2Unexcl.seedReviewHistory([{ pass: 1, head: hp1.head, tree: hp1.tree, status: 'clean', voices: true }]);
    // Pass 2 consumes review_exclude_paths file
    fxP2Unexcl.commitFile('src/formatter.ts', bigModule('export const refSnap = "generated/snapshot.json";'), 'fix: consume snapshot');
    const d1Plan = JSON.parse(fxP2Unexcl.runPlan(['--base', 'main', '--pass', '1', '--last', 'full', '--fixed-below', '--range-base', hp1.head, '--gate-tagged', '0', '--json']).stdout);
    expect(d1Plan.next.step).toBe('full');
    expect(d1Plan.next.narrowRecheck).toBeUndefined();
    // Pass 2 consumes previously unconsumed data/rules.json
    fxP2Unexcl.git(['reset', '--hard', '-q', hp1.head]);
    fxP2Unexcl.commitFile('src/formatter.ts', bigModule('export const refRules = "data/rules.json";'), 'fix: consume data rules');
    const d2Plan = JSON.parse(fxP2Unexcl.runPlan(['--base', 'main', '--pass', '1', '--last', 'full', '--fixed-below', '--range-base', hp1.head, '--gate-tagged', '0', '--json']).stdout);
    expect(d2Plan.next.step).toBe('full');
    expect(d2Plan.next.narrowRecheck).toBeUndefined();
  }, 60_000);

  test('gate-integrity regression 2: narrowRepair ignores spoofed --adversarial-ran + matching --reviewed-numbers yet converges once voice logs at HEAD', () => {
    const fxNoBypass = makeRepo('feat/narrow-voice-no-bypass');
    fxNoBypass.commitFile('docs/metrics.md', '# Metrics\nLatency: 14 ms.\n', 'docs: metrics');
    const nb1 = fxNoBypass.commitFile('src/formatter.ts', bigModule(), 'feat: formatter');
    const p1Plan = JSON.parse(fxNoBypass.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    const actualFp: string = p1Plan.numbers?.fingerprint;
    expect(actualFp).toBeTruthy();
    fxNoBypass.seedReviewHistory([{ pass: 1, head: nb1.head, tree: nb1.tree, status: 'clean', voices: 'native-only' }]);
    const nb2 = fxNoBypass.commitFile('src/formatter.ts', bigModule('export const nbFix = 1;'), 'fix: narrow polish');
    const nbPlan = JSON.parse(fxNoBypass.runPlan([
      '--base', 'main', '--pass', '1', '--last', 'full', '--fixed-below', '--adversarial-ran', '--reviewed-numbers', actualFp, '--range-base', nb1.head, '--gate-tagged', '0', '--json',
    ]).stdout);
    expect(nbPlan.dispatches.some((d: any) => d.role === 'outside-voice')).toBe(true);
    // Once outside-voice actually runs and logs verified clean at current HEAD, re-planning converges without looping outside-voice.
    const sumNb = readBranchRoundSummary(fxNoBypass.dir, fxNoBypass.env, { base: 'main' })!;
    fs.appendFileSync(sumNb.review_log, JSON.stringify({
      skill: 'codex-review', via: 'ship', source: 'outside', outside_provider: 'anthropic', outside_status: 'completed',
      timestamp: new Date().toISOString(), pass: 2, status: 'clean', completed: true, converged: true,
      commit: nb2.head.slice(0, 7), commit_full: nb2.head, tree: nb2.tree, wtree: nb2.tree, dirty: false, findings: [],
      review_binding: { state: 'verified', started_at: new Date().toISOString(), start_wtree: nb2.tree, end_wtree: nb2.tree },
    }) + '\n');
    const nbAfterVoice = JSON.parse(fxNoBypass.runPlan([
      '--base', 'main', '--pass', '1', '--last', 'full', '--fixed-below', '--adversarial-ran', '--range-base', nb1.head, '--gate-tagged', '0', '--json',
    ]).stdout);
    expect(nbAfterVoice.dispatches.some((d: any) => d.role === 'outside-voice')).toBe(false);
  }, 60_000);

  test('gate-integrity regression 3: moved-HEAD verifiedReuse fails closed when main removes a valid generated.json glob output', () => {
    const fxGlob = makeRepo('feat/glob-unexclude');
    fxGlob.git(['checkout', '-q', 'main']);
    fs.mkdirSync(path.join(fxGlob.dir, '.gstack'), { recursive: true });
    fs.writeFileSync(path.join(fxGlob.dir, '.gstack', 'generated.json'), JSON.stringify({
      entries: [{ id: 'gen-ts', inputs: ['schema/**'], outputs: ['gen/*.ts'], command: 'echo gen' }],
    }, null, 2) + '\n');
    fxGlob.git(['add', '-A']);
    fxGlob.git(['commit', '-qm', 'chore: register gen glob output']);
    fxGlob.git(['push', '-q', 'origin', 'main']);
    fxGlob.git(['checkout', '-q', '-B', 'feat/glob-unexclude', 'main']);
    fxGlob.commitFile('gen/out.ts', 'export const generated = 1;\n', 'feat: generated output');
    const hg1 = fxGlob.commitFile('src/formatter.ts', bigModule(), 'feat: formatter');
    fxGlob.seedReviewHistory([{ pass: 1, head: hg1.head, tree: hg1.tree, status: 'clean', voices: true }]);
    fxGlob.git(['checkout', '-q', 'main']);
    fs.writeFileSync(path.join(fxGlob.dir, '.gstack', 'generated.json'), JSON.stringify({ entries: [] }, null, 2) + '\n');
    fxGlob.git(['add', '-A']);
    fxGlob.git(['commit', '-qm', 'chore: remove gen glob output']);
    fxGlob.git(['push', '-q', 'origin', 'main']);
    fxGlob.git(['checkout', '-q', 'feat/glob-unexclude']);
    fxGlob.git(['merge', '-q', '--no-edit', 'origin/main']);
    const globPlan = JSON.parse(fxGlob.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    expect(globPlan.errors).toEqual([]);
    expect(globPlan.next.step).toBe('full');
  }, 60_000);

  test('gate-integrity regression 4: hasAnchoredFullPrior fails closed when scopedRec lacks merge_base across moved base and omitted base arg', () => {
    const fxMb = makeRepo('feat/anchor-missing-mb');
    const h1 = fxMb.commitFile('src/formatter.ts', bigModule(), 'feat: h1');
    const mb1 = fxMb.git(['merge-base', 'main', h1.head]);
    fxMb.git(['checkout', '-q', 'main']);
    fs.writeFileSync(path.join(fxMb.dir, 'upstream-mb.txt'), 'upstream\n');
    fxMb.git(['add', 'upstream-mb.txt']);
    fxMb.git(['commit', '-qm', 'chore: upstream']);
    fxMb.git(['push', '-q', 'origin', 'main']);
    fxMb.git(['checkout', '-q', 'feat/anchor-missing-mb']);
    fxMb.git(['merge', '-q', '--no-edit', 'origin/main']);
    const h2 = fxMb.commitFile('src/formatter.ts', bigModule('export const mbEdit = 2;'), 'fix: h2');
    const fullRec = { id: 'r1', round_kind: 'full' as const, source: 'dispatch' as const, head: h1.head, tree: h1.tree, wtree: h1.tree, merge_base: mb1, started_at: new Date().toISOString(), status: 'clean' as const, blocking_open: [], evidence_paths: [] };
    const scopedNoMb = { id: 'r2', round_kind: 'scoped' as const, source: 'review-log' as const, head: h2.head, tree: h2.tree, wtree: h2.tree, started_at: new Date().toISOString(), status: 'clean' as const, blocking_open: [], evidence_paths: [] };
    expect(hasAnchoredFullPrior(fxMb.dir, [fullRec, scopedNoMb], scopedNoMb)).toBe(false);
  }, 30_000);

  test('gate-integrity regression 5: unanchored scoped round (full=0) never certifies evidence.valid', () => {
    const fxUnanch = makeRepo('feat/unanchored-scoped');
    const hu1 = fxUnanch.commitFile('src/formatter.ts', bigModule(), 'feat: hu1');
    fxUnanch.seedReviewHistory([{ pass: 1, head: hu1.head, tree: hu1.tree, status: 'clean', roundKind: 'scoped', voices: true }]);
    fxUnanch.withEnv(() => {
      const sumU = readBranchRoundSummary(fxUnanch.dir, fxUnanch.env, { base: 'main' })!;
      expect(sumU.evidence.valid).toBe(false);
    });
  }, 30_000);

  test('gate-integrity regression 6: recordDispatchedRound retry-incomplete updates existing.round_kind full -> scoped', () => {
    const fxRetry = makeRepo('feat/retry-round-kind');
    const hr1 = fxRetry.commitFile('src/formatter.ts', bigModule(), 'feat: hr1');
    const retryOut1 = path.join(fxRetry.workDir, 'retry-p1');
    const retryOut2 = path.join(fxRetry.workDir, 'retry-p2');
    fs.mkdirSync(retryOut1, { recursive: true });
    fs.mkdirSync(retryOut2, { recursive: true });
    fxRetry.withEnv(() => {
      const r1 = recordDispatchedRound(fxRetry.dir, fxRetry.env, { out: retryOut1, passId: 'p1', ledger: path.join(retryOut1, 'review-ledger.jsonl'), merged: path.join(retryOut1, 'merged.jsonl'), base: 'main', nextStep: 'full' });
      expect(r1.ok).toBe(true);
      fs.writeFileSync(path.join(retryOut1, 'pass-manifest.json'), JSON.stringify({
        version: 1, pass: 'p1', out: retryOut1, ledger: path.join(retryOut1, 'review-ledger.jsonl'), merged: path.join(retryOut1, 'merged.jsonl'), base: 'main',
        readers: [{ reader: 'specialist-batched', stage: 'specialists', state: 'failed', role: 'specialist-batched' }],
      }) + '\n');
      fs.writeFileSync(path.join(retryOut1, 'review-ledger.jsonl'), JSON.stringify({ event: 'sent', reader: 'specialist-batched', ts: new Date().toISOString() }) + '\n');
      const r2 = recordDispatchedRound(fxRetry.dir, fxRetry.env, { out: retryOut2, passId: 'p1-retry', ledger: path.join(retryOut2, 'review-ledger.jsonl'), merged: path.join(retryOut2, 'merged.jsonl'), base: 'main', nextStep: 'scoped' });
      expect(r2.ok).toBe(true);
      expect(r2.ok && r2.gate.mode).toBe('retry-incomplete');
      expect(r2.ok && r2.round?.round_kind).toBe('scoped');
    });
    expect(hr1.head).toBeTruthy();
  }, 30_000);

  test('gate-integrity regression 7: hasMovedHeadVerifiedStep9 refuses free non-round moved-HEAD --voices when nextStep=full', () => {
    const fxEscV = makeRepo('feat/moved-voices-full-escalated');
    const he1 = fxEscV.commitFile('src/formatter.ts', bigModule(), 'feat: he1');
    fxEscV.seedReviewHistory([{ pass: 1, head: he1.head, tree: he1.tree, status: 'clean', voices: false }]);
    fxEscV.git(['checkout', '-q', 'main']);
    fs.writeFileSync(path.join(fxEscV.dir, 'upstream-esc.txt'), 'upstream\n');
    fxEscV.git(['add', 'upstream-esc.txt']);
    fxEscV.git(['commit', '-qm', 'chore: upstream']);
    fxEscV.git(['push', '-q', 'origin', 'main']);
    fxEscV.git(['checkout', '-q', 'feat/moved-voices-full-escalated']);
    fxEscV.git(['merge', '-q', '--no-edit', 'origin/main']);
    fxEscV.withEnv(() => {
      const gateFull1 = evaluateDispatchGate(fxEscV.dir, fxEscV.env, { kind: 'pass', base: 'main', voicesOnly: true, nextStep: 'full' });
      expect(gateFull1?.mode).not.toBe('non-round');
    });
    fxEscV.seedReviewHistory([
      { pass: 1, head: he1.head, tree: he1.tree, status: 'clean', voices: false },
      { pass: 2, head: he1.head, tree: he1.tree, status: 'clean', voices: false },
    ]);
    fxEscV.withEnv(() => {
      const gateFull2 = evaluateDispatchGate(fxEscV.dir, { ...fxEscV.env, GSTACK_REVIEW_CAP_MODE: 'fixed2' }, { kind: 'pass', base: 'main', voicesOnly: true, nextStep: 'full' });
      expect(gateFull2?.mode).not.toBe('non-round');
    });
  }, 30_000);

  test('gate-integrity regression 8: dispatch mark --log-start fails closed when narrow scoped_recheck cannot be stamped (moved HEAD or missing token)', () => {
    const fxStamp = makeRepo('feat/narrow-mark-fail-closed');
    const hs1 = fxStamp.commitFile('src/formatter.ts', bigModule(), 'feat: hs1');
    fxStamp.seedReviewHistory([{ pass: 1, head: hs1.head, tree: hs1.tree, status: 'clean', voices: true }]);
    fxStamp.commitFile('src/formatter.ts', bigModule('export const hs2 = 1;'), 'fix: narrow edit');
    const outDir = path.join(fxStamp.workDir, 'p2-narrow-fc');
    const disp = fxStamp.runDispatch([
      'pass', '--base', 'main', '--out', outDir, '--pass', 'p2', '--',
      '--pass', '1', '--last', 'full', '--fixed-below', '--range-base', hs1.head, '--gate-tagged', '0',
    ]);
    expect(disp.status, disp.stderr).toBe(0);
    const mfPath = path.join(outDir, 'pass-manifest.json');
    // Missing start token file MUST fail closed instead of silently skipping scoped_recheck
    const missMark = fxStamp.runDispatch(['mark', '--manifest', mfPath, '--log-start', 'pass:review', '--token', '00000000-0000-4000-8000-000000000001']);
    expect(missMark.status).not.toBe(0);
    expect(missMark.stderr).toContain('scoped_recheck');
    expect(JSON.parse(fs.readFileSync(mfPath, 'utf8')).log_starts?.['pass:review']).toBeUndefined();
    // HEAD moved between dispatch and --start review MUST fail closed instead of leaving scoped_recheck unstamped
    fxStamp.commitFile('src/formatter.ts', bigModule('export const hs3 = 2;'), 'fix: move head after dispatch');
    const movedStart = fxStamp.runLog(['--start', 'review']);
    expect(movedStart.status, movedStart.stderr).toBe(0);
    const movedTok = movedStart.stdout.trim();
    const movedMark = fxStamp.runDispatch(['mark', '--manifest', mfPath, '--log-start', 'pass:review', '--token', movedTok]);
    expect(movedMark.status).not.toBe(0);
    expect(movedMark.stderr).toContain('scoped_recheck');
    expect(JSON.parse(fs.readFileSync(mfPath, 'utf8')).log_starts?.['pass:review']).toBeUndefined();
  }, 60_000);

  test('parity gate-integrity regression 1: narrow dispatch with --adversarial-ran binds adversarial-native diff_base to mergeBase when Pass 1 lacked voices', () => {
    const fx = makeRepo('feat/narrow-voice-base-flag');
    const h1 = fx.commitFile('src/formatter.ts', bigModule(), 'feat: formatter');
    const mb = fx.git(['merge-base', 'main', h1.head]);
    fx.seedReviewHistory([{ pass: 1, head: h1.head, tree: h1.tree, status: 'clean', voices: false }]);
    fx.commitFile('src/formatter.ts', bigModule('export const vbFix = 1;'), 'fix: narrow edit');
    const outDir = path.join(fx.workDir, 'p2-voice-base');
    const planJson = JSON.parse(fx.runPlan([
      '--base', 'main', '--pass', '1', '--last', 'full', '--fixed-below', '--adversarial-ran', '--range-base', h1.head, '--gate-tagged', '0', '--json',
    ]).stdout);
    const disp = fx.runDispatch([
      'pass', '--base', 'main', '--out', outDir, '--pass', 'p2', '--',
      '--pass', '1', '--last', 'full', '--fixed-below', '--adversarial-ran', '--range-base', h1.head, '--gate-tagged', '0',
    ]);
    expect(disp.status, disp.stderr).toBe(0);
    const mf = readManifest(path.join(outDir, 'pass-manifest.json'));
    const nativeReader = mf.readers.find(r => r.role === 'adversarial-native');
    expect(nativeReader).toBeDefined();
    expect(nativeReader!.diff_base).toBe(mb);
    expect(planJson.scope_decision).toMatchObject({
      mode: 'narrow-recheck',
      narrow_recheck: true,
      merge_base: mb,
      range_base: h1.head,
      diff_base: h1.head,
      native_voice_base: mb,
      outside_voice_base: mb,
    });
  }, 60_000);

  test('parity gate-integrity regression 2: narrowRepair ignores spoofed --reviewed-numbers when Pass 2 changes consumed JSON numeric claim after voices=true Pass 1', () => {
    const fx = makeRepo('feat/narrow-numbers-spoof');
    fx.commitFile('src/metrics.json', '{"latency": "14 ms"}\n', 'feat: metrics json');
    const h1 = fx.commitFile('src/formatter.ts', bigModule('export const metricsRef = "src/metrics.json";'), 'feat: consume metrics');
    fx.seedReviewHistory([{ pass: 1, head: h1.head, tree: h1.tree, status: 'clean', voices: true }]);
    fx.commitFile('src/metrics.json', '{"latency": "99 ms"}\n', 'fix: bump latency metric');
    const headPlan = JSON.parse(fx.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    const headFp: string = headPlan.numbers?.fingerprint;
    expect(headFp).toBeTruthy();
    const p = JSON.parse(fx.runPlan([
      '--base', 'main', '--pass', '1', '--last', 'full', '--fixed-below', '--reviewed-numbers', headFp, '--range-base', h1.head, '--gate-tagged', '0', '--json',
    ]).stdout);
    expect(p.dispatches.some((d: any) => d.role === 'outside-voice')).toBe(true);
  }, 60_000);

  test('parity gate-integrity regression 3: narrowRepair fails closed when origin/main drops review_exclude_paths while branch mergeBase stays resolvedBase', () => {
    const fx = makeRepo('feat/narrow-base-drops-excl');
    fx.git(['checkout', '-q', 'main']);
    fs.mkdirSync(path.join(fx.dir, '.gstack'), { recursive: true });
    fs.writeFileSync(path.join(fx.dir, '.gstack', 'ship-policy.json'), JSON.stringify({
      min_gstack_version: '1.109.1.0',
      review_exclude_paths: ['generated/**'],
    }, null, 2) + '\n');
    fx.git(['add', '-A']);
    fx.git(['commit', '-qm', 'chore: exclude generated on main']);
    fx.git(['push', '-q', 'origin', 'main']);
    fx.git(['checkout', '-q', '-B', 'feat/narrow-base-drops-excl', 'main']);
    fx.commitFile('generated/snapshot.json', '{"rows":[1,2,3]}\n', 'feat: add snapshot');
    const h1 = fx.commitFile('src/formatter.ts', bigModule(), 'feat: formatter');
    fx.seedReviewHistory([{ pass: 1, head: h1.head, tree: h1.tree, status: 'clean', voices: true }]);
    // origin/main advances and removes review_exclude_paths without feature branch merging origin/main
    fx.git(['checkout', '-q', 'main']);
    fs.writeFileSync(path.join(fx.dir, '.gstack', 'ship-policy.json'), JSON.stringify({
      min_gstack_version: '1.109.1.0',
    }, null, 2) + '\n');
    fx.git(['add', '-A']);
    fx.git(['commit', '-qm', 'chore: remove review_exclude_paths on main']);
    fx.git(['push', '-q', 'origin', 'main']);
    fx.git(['checkout', '-q', 'feat/narrow-base-drops-excl']);
    fx.commitFile('src/formatter.ts', bigModule('export const narrowAfterDrop = 1;'), 'fix: narrow edit');
    const p = JSON.parse(fx.runPlan([
      '--base', 'main', '--pass', '1', '--last', 'full', '--fixed-below', '--range-base', h1.head, '--gate-tagged', '0', '--json',
    ]).stdout);
    expect(p.next.step).toBe('full');
    expect(p.next.narrowRecheck).toBeUndefined();
  }, 60_000);

  test('parity gate-integrity regression 4: non-narrowRepair light rangeRuntimeLines===0 ships below-floor fixes as notes at any fullPasses count, and changed runtime lines get another full pass', () => {
    for (const fullPasses of [1, 2, 3, 9]) {
      expect(nextStep({ last: 'full', fullPasses, fixedBelow: true, rangeRuntimeLines: 0 }, 'light').step).toBe('done');
      const runtimeFix = nextStep({ last: 'full', fullPasses, fixedBelow: true, rangeRuntimeLines: 4 }, 'light');
      expect(runtimeFix.step).toBe('full');
      expect(runtimeFix.readOnly).toBeUndefined();
    }
  });

  test('parity gate-integrity regression 5: narrowRepair escalates to full when follow-up changes a path excluded under whole-PR collected docsAndOutputs', () => {
    const fx = makeRepo('feat/narrow-whole-pr-excl');
    fx.commitFile('data/rules.json', '{"allow":[1,2]}\n', 'feat: data rules');
    const h1 = fx.commitFile('src/formatter.ts', bigModule('export const rulesRef = "data/rules.json";'), 'feat: consume rules');
    fx.seedReviewHistory([{ pass: 1, head: h1.head, tree: h1.tree, status: 'clean', voices: true }]);
    // Pass 2 removes the consumer reference and edits data/rules.json -> unconsumed under whole-PR collected
    fs.writeFileSync(path.join(fx.dir, 'data', 'rules.json'), '{"allow":[1,2,3]}\n');
    fx.git(['add', 'data/rules.json']);
    fx.commitFile('src/formatter.ts', bigModule('export const rulesRef = "none";'), 'fix: drop rules ref and edit data');
    const p = JSON.parse(fx.runPlan([
      '--base', 'main', '--pass', '1', '--last', 'full', '--fixed-below', '--range-base', h1.head, '--gate-tagged', '0', '--json',
    ]).stdout);
    expect(p.next.step).toBe('full');
    expect(p.next.narrowRecheck).toBeUndefined();
  }, 60_000);

  test('moved-HEAD verifiedReuse with ruled edit:<path> still dispatches outside-voice when published numbers change', () => {
    const fx = makeRepo('feat/moved-ruled-numbers');
    fx.commitFile('docs/bench.md', '# Bench\nLatency: 14 ms.\n', 'docs: bench');
    const h1 = fx.commitFile('src/formatter.ts', bigModule(), 'feat: formatter');
    fx.seedReviewHistory([{ pass: 1, head: h1.head, tree: h1.tree, status: 'clean', voices: true }]);
    const h2 = fx.commitFile('docs/bench.md', '# Bench\nLatency: 99 ms.\n', 'docs: update bench number');
    expect(fx.runApprovals(['rule', '--finding', 'edit:docs/bench.md', '--head', h2.head, '--reason', 'bench doc edit', '--by', 'Repo Owner', '--words', 'Ruled doc update', '--owner-ref', 'TEST-5:1']).status).toBe(0);
    const p = JSON.parse(fx.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    expect(p.next.step).toBe('voices');
    expect(p.dispatches.some((d: any) => d.role === 'outside-voice')).toBe(true);
  }, 60_000);

  test('base-policy & upgrade-compat regression 1: exact-HEAD verifiedReuse fails closed when origin/main advances without merge to drop exclusions or add risk_paths (including post-fork base_sha), while unrelated main commits stay done', () => {
    const fx = makeRepo('feat/exact-head-base-advance');
    fx.git(['checkout', '-q', 'main']);
    fs.mkdirSync(path.join(fx.dir, '.gstack'), { recursive: true });
    fs.writeFileSync(path.join(fx.dir, '.gstack', 'ship-policy.json'), JSON.stringify({
      min_gstack_version: '1.109.1.0',
      review_exclude_paths: ['generated/**'],
    }, null, 2) + '\n');
    fx.git(['add', '-A']);
    fx.git(['commit', '-qm', 'chore: exclude generated on main']);
    fx.git(['push', '-q', 'origin', 'main']);
    const b1 = fx.git(['rev-parse', 'main']);
    fx.git(['checkout', '-q', '-B', 'feat/exact-head-base-advance', 'main']);
    fx.commitFile('generated/snapshot.json', '{"rows":[1,2,3]}\n', 'feat: add snapshot');
    const h1 = fx.commitFile('src/formatter.ts', bigModule(), 'feat: formatter');
    fx.seedReviewHistory([{ pass: 1, head: h1.head, tree: h1.tree, status: 'clean', voices: true }]);
    // Stamp base_sha=b1 on the seeded round to test explicit base_sha tracking, then also verify unrelated main advance stays done
    const sum0 = readBranchRoundSummary(fx.dir, fx.env, { base: 'main' })!;
    const led0 = readBranchRoundLedger(sum0.file, sum0.branch, sum0.slug);
    led0.rounds[0]!.base_sha = b1;
    fs.writeFileSync(sum0.file, JSON.stringify(led0, null, 2));
    // Unrelated main advance (no ship-policy or generated.json touch) -> exact-HEAD stays done
    fx.git(['checkout', '-q', 'main']);
    fs.writeFileSync(path.join(fx.dir, 'README.md'), '# unrelated update\n');
    fx.git(['add', 'README.md']);
    fx.git(['commit', '-qm', 'docs: unrelated readme']);
    fx.git(['push', '-q', 'origin', 'main']);
    fx.git(['checkout', '-q', 'feat/exact-head-base-advance']);
    const unrelatedPlan = JSON.parse(fx.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    expect(unrelatedPlan.next.step).toBe('done');
    // Now origin/main advances (without branch merge) to drop review_exclude_paths and add review.risk_paths -> exact-HEAD MUST escalate to full
    fx.git(['checkout', '-q', 'main']);
    fs.writeFileSync(path.join(fx.dir, '.gstack', 'ship-policy.json'), JSON.stringify({
      min_gstack_version: '1.109.1.0',
      review: { risk_paths: ['src/formatter.ts'] },
    }, null, 2) + '\n');
    fx.git(['add', '-A']);
    fx.git(['commit', '-qm', 'chore: drop exclusion and add risk path on main']);
    fx.git(['push', '-q', 'origin', 'main']);
    fx.git(['checkout', '-q', 'feat/exact-head-base-advance']);
    const escalatedPlan = JSON.parse(fx.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    expect(escalatedPlan.next.step).toBe('full');
    expect(escalatedPlan.dispatches.length).toBeGreaterThan(0);

    // Post-fork exclusion added at B1 after branch forked at M0, reviewed at B1 (base_sha=B1), then dropped at B2 -> MUST escalate to full
    const fxPost = makeRepo('feat/post-fork-base-sha');
    fxPost.commitFile('generated/snapshot.json', '{"rows":[4,5,6]}\n', 'feat: add snapshot');
    const hp1 = fxPost.commitFile('src/formatter.ts', bigModule(), 'feat: formatter');
    fxPost.git(['checkout', '-q', 'main']);
    fs.mkdirSync(path.join(fxPost.dir, '.gstack'), { recursive: true });
    fs.writeFileSync(path.join(fxPost.dir, '.gstack', 'ship-policy.json'), JSON.stringify({
      min_gstack_version: '1.109.1.0',
      review_exclude_paths: ['generated/**'],
    }, null, 2) + '\n');
    fxPost.git(['add', '-A']);
    fxPost.git(['commit', '-qm', 'chore: post-fork exclude generated']);
    fxPost.git(['push', '-q', 'origin', 'main']);
    const postB1 = fxPost.git(['rev-parse', 'main']);
    fxPost.git(['checkout', '-q', 'feat/post-fork-base-sha']);
    fxPost.seedReviewHistory([{ pass: 1, head: hp1.head, tree: hp1.tree, status: 'clean', voices: true }]);
    const sumPost = readBranchRoundSummary(fxPost.dir, fxPost.env, { base: 'main' })!;
    const ledPost = readBranchRoundLedger(sumPost.file, sumPost.branch, sumPost.slug);
    ledPost.rounds[0]!.base_sha = postB1;
    fs.writeFileSync(sumPost.file, JSON.stringify(ledPost, null, 2));
    fxPost.git(['checkout', '-q', 'main']);
    fs.writeFileSync(path.join(fxPost.dir, '.gstack', 'ship-policy.json'), JSON.stringify({
      min_gstack_version: '1.109.1.0',
    }, null, 2) + '\n');
    fxPost.git(['add', '-A']);
    fxPost.git(['commit', '-qm', 'chore: drop post-fork exclusion']);
    fxPost.git(['push', '-q', 'origin', 'main']);
    fxPost.git(['checkout', '-q', 'feat/post-fork-base-sha']);
    const postPlan = JSON.parse(fxPost.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    expect(postPlan.next.step).toBe('full');
  }, 60_000);

  test('base-policy & upgrade-compat regression 2: legacy Pass 2 full manifest with diff_base=c1 and no merge_base/range_base keeps evidence.valid true', () => {
    const fx = makeRepo('feat/legacy-p2-manifest');
    const c1 = fx.commitFile('src/formatter.ts', bigModule(), 'feat: c1');
    const c2 = fx.commitFile('src/formatter.ts', bigModule('export const c2 = 1;'), 'fix: c2');
    const p2Out = path.join(fx.workDir, 'legacy-p2');
    fs.mkdirSync(p2Out, { recursive: true });
    // Legacy pre-upgrade pass-manifest.json: next='full', diff_base=c1.head, NO merge_base and NO range_base
    fs.writeFileSync(path.join(p2Out, 'pass-manifest.json'), JSON.stringify({
      version: 1, pass: 'p2', out: p2Out, ledger: path.join(p2Out, 'review-ledger.jsonl'),
      merged: path.join(p2Out, 'merged.jsonl'), base: 'main', diff_base: c1.head, next: 'full',
      readers: [{ reader: 'specialist-batched', stage: 'specialists', state: 'collected', role: 'specialist-batched' }],
    }, null, 2) + '\n');
    fs.writeFileSync(path.join(p2Out, 'review-ledger.jsonl'), '');
    fs.writeFileSync(path.join(p2Out, 'merged.jsonl'), '');
    fx.withEnv(() => {
      const s0 = readBranchRoundSummary(fx.dir, fx.env, { base: 'main' })!;
      fs.mkdirSync(path.dirname(s0.file), { recursive: true });
      fs.mkdirSync(path.dirname(s0.review_log), { recursive: true });
      const led = readBranchRoundLedger(s0.file, s0.branch, s0.slug);
      const t1 = new Date(Date.now() - 60_000).toISOString();
      const t2 = new Date(Date.now() - 30_000).toISOString();
      led.rounds = [
        {
          id: `dispatch:${c1.head.slice(0, 12)}:${c1.tree.slice(0, 12)}:1:legacy1`,
          round_kind: 'full', source: 'dispatch', run: 'run-legacy', pass_id: 'p1',
          head: c1.head, tree: c1.tree, wtree: c1.tree, base: 'main',
          started_at: t1, completed_at: t1, status: 'issues_found', blocking_open: [], evidence_paths: [],
        },
        {
          id: `dispatch:${c2.head.slice(0, 12)}:${c2.tree.slice(0, 12)}:2:legacy2`,
          round_kind: 'full', source: 'dispatch', run: 'run-legacy', pass_id: 'p2',
          out: p2Out, ledger: path.join(p2Out, 'review-ledger.jsonl'), merged: path.join(p2Out, 'merged.jsonl'),
          head: c2.head, tree: c2.tree, wtree: c2.tree, base: 'main',
          started_at: t2, completed_at: t2, status: 'clean', blocking_open: [], evidence_paths: [],
        },
      ];
      led.stops = [];
      fs.writeFileSync(s0.file, JSON.stringify(led, null, 2));
      fs.writeFileSync(s0.review_log, JSON.stringify({
        skill: 'review', via: 'ship', timestamp: t2, pass: 2, status: 'clean', review_scope: 'frozen',
        completed: true, converged: true, commit: c2.head.slice(0, 7), commit_full: c2.head, tree: c2.tree, wtree: c2.tree, dirty: false,
        issues_found: 0, critical: 0, findings: [],
        review_binding: { state: 'verified', started_at: t2, start_wtree: c2.tree, end_wtree: c2.tree },
      }) + '\n');
      const s = readBranchRoundSummary(fx.dir, fx.env, { base: 'main' })!;
      expect(s.evidence.valid).toBe(true);
      const p2Rec = s.records.find(r => r.pass_id === 'p2');
      expect(p2Rec).toBeDefined();
      expect(p2Rec!.merge_base).not.toBe(c1.head);
    });
  }, 30_000);

  test('base-sha & scoped-supersede regression 1: bindReview strips caller-supplied base_sha so spoofed review-log rows cannot bypass base-policy escalation', () => {
    const fx = makeRepo('feat/spoof-base-sha');
    const unitStartDir = path.join(fx.stateRoot, 'unit-review', '.review-starts');
    fs.mkdirSync(unitStartDir, { recursive: true });
    const unitTok = '11111111-1111-4111-8111-111111111111';
    fs.writeFileSync(path.join(unitStartDir, `${unitTok}.json`), JSON.stringify({
      skill: 'review', repo: fx.dir, branch: 'feat/spoof-base-sha', wtree: 'a'.repeat(40), started_at: new Date().toISOString(),
    }));
    const unitBound = bindReview(
      {
        skill: 'review', via: 'ship', pass: 1, status: 'clean', review_scope: 'frozen',
        completed: true, converged: true, findings: [], base_sha: 'b'.repeat(40),
      },
      unitTok,
      { GSTACK_REVIEW_DIR: path.join(fx.stateRoot, 'unit-review'), GSTACK_REVIEW_REPO: fx.dir, GSTACK_REVIEW_BRANCH: 'feat/spoof-base-sha', GSTACK_STAMP_WTREE: 'a'.repeat(40) },
    );
    expect(unitBound.base_sha).toBeUndefined();

    // End-to-end: main initially excludes src/formatter.ts; legacy Pass 1 has no base_sha;
    // origin/main then drops the exclusion and adds src/formatter.ts to review.risk_paths.
    fx.git(['checkout', '-q', 'main']);
    fs.mkdirSync(path.join(fx.dir, '.gstack'), { recursive: true });
    fs.writeFileSync(path.join(fx.dir, '.gstack', 'ship-policy.json'), JSON.stringify({
      min_gstack_version: '1.109.1.0',
      review_exclude_paths: ['src/formatter.ts'],
    }, null, 2) + '\n');
    fx.git(['add', '-A']);
    fx.git(['commit', '-qm', 'chore: add review_exclude_paths']);
    fx.git(['push', '-q', 'origin', 'main']);
    fx.git(['checkout', '-q', 'feat/spoof-base-sha']);
    fx.git(['merge', '-q', '--no-edit', 'main']);

    const c1 = fx.commitFile('src/formatter.ts', bigModule(), 'feat: formatter');
    fx.seedReviewHistory([{ pass: 1, head: c1.head, tree: c1.tree, status: 'clean', voices: true }]);
    // Remove base_sha to simulate a legacy pre-upgrade round.
    const sumBefore = readBranchRoundSummary(fx.dir, fx.env, { base: 'main' })!;
    const ledBefore = readBranchRoundLedger(sumBefore.file, sumBefore.branch, sumBefore.slug);
    for (const r of ledBefore.rounds) delete r.base_sha;
    fs.writeFileSync(sumBefore.file, JSON.stringify(ledBefore, null, 2));

    // Advance origin/main tightening policy.
    fx.git(['checkout', '-q', 'main']);
    fs.writeFileSync(path.join(fx.dir, '.gstack', 'ship-policy.json'), JSON.stringify({
      min_gstack_version: '1.109.1.0',
      review: { risk_paths: ['src/formatter.ts'] },
    }, null, 2) + '\n');
    fx.git(['add', '-A']);
    fx.git(['commit', '-qm', 'chore: tighten ship policy']);
    fx.git(['push', '-q', 'origin', 'main']);
    const newOriginMain = fx.git(['rev-parse', 'origin/main']);
    fx.git(['checkout', '-q', 'feat/spoof-base-sha']);

    // Standalone gstack-review-log --start / --finish attempts to spoof base_sha=origin/main.
    const startRes = fx.runLog(['--start', 'review']);
    expect(startRes.status).toBe(0);
    const tok = startRes.stdout.trim();
    expect(tok).toMatch(/^[0-9a-f-]{36}$/);
    const finRes = fx.runLog([
      '--finish', tok,
      JSON.stringify({
        skill: 'review', via: 'ship', pass: 1, status: 'clean', review_scope: 'frozen',
        completed: true, converged: true, issues_found: 0, critical: 0, findings: [],
        base_sha: newOriginMain,
      }),
    ]);
    expect(finRes.status).toBe(0);

    const logLines = fs.readFileSync(sumBefore.review_log, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
    const latestRow = logLines.at(-1);
    expect(latestRow?.base_sha).toBeUndefined();

    const plan = JSON.parse(fx.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    expect(plan.next.step).toBe('full');
  }, 60_000);

  test('base-sha & scoped-supersede regression 2: foldAuthoritativeReviewLogBlockers and stop-clearing guards preserve full-round gate blockers across clean scoped rows and non-gate rulings', () => {
    const fx = makeRepo('feat/scoped-stop-preserve');
    const c1 = fx.commitFile('src/formatter.ts', bigModule(), 'feat: formatter');
    const c2 = fx.commitFile('src/formatter.ts', bigModule('export const tweak = 1;'), 'fix: tiny tweak');
    const gateFp = 'src/formatter.ts:12:security-guard';

    // Record a regular non-gate ruled_note (must NOT close a protected gate finding).
    const ruleRes = fx.runApprovals([
      'rule',
      '--finding', gateFp,
      '--head', c2.head,
      '--reason', 'non-gate ruling must not clear a gate finding',
      '--by', 'Repo Owner',
      '--words', 'Accept as regular note only',
      '--owner-ref', 'TEST-6:1',
    ]);
    expect(ruleRes.status).toBe(0);

    const t1 = new Date(Date.now() - 60_000).toISOString();
    const t2 = new Date(Date.now() - 30_000).toISOString();
    const fullGateRow = {
      skill: 'review', via: 'ship', timestamp: t1, pass: 1, status: 'issues_found', review_scope: 'frozen',
      completed: true, converged: false, commit: c1.head.slice(0, 7), commit_full: c1.head, tree: c1.tree, wtree: c1.tree, dirty: false,
      issues_found: 1, critical: 1,
      findings: [{
        fingerprint: gateFp, path: 'src/formatter.ts', line: 12, category: 'security-guard',
        severity: 'CRITICAL', action: 'open', gate: true, gate_id: 'security-guard',
        summary: 'protected gate violation',
      }],
      review_binding: { state: 'incomplete', started_at: t1, start_wtree: c1.tree, end_wtree: c1.tree },
    };
    const cleanScopedRow = {
      skill: 'review', via: 'ship', timestamp: t2, pass: 2, status: 'clean', scope: 'scoped', review_scope: 'frozen',
      completed: true, converged: true, commit: c2.head.slice(0, 7), commit_full: c2.head, tree: c2.tree, wtree: c2.tree, dirty: false,
      issues_found: 0, critical: 0, findings: [],
      review_binding: { state: 'verified', started_at: t2, start_wtree: c2.tree, end_wtree: c2.tree },
    };

    const s0 = readBranchRoundSummary(fx.dir, fx.env, { base: 'main' })!;
    fs.mkdirSync(path.dirname(s0.file), { recursive: true });
    fs.mkdirSync(path.dirname(s0.review_log), { recursive: true });
    fs.writeFileSync(s0.review_log, [JSON.stringify(fullGateRow), JSON.stringify(cleanScopedRow)].join('\n') + '\n');
    const preBranch = readBranchRoundSummary(fx.dir, fx.env, { base: 'main' })!;
    expect(preBranch.gate_blocker_ids).toContain(gateFp);

    // 1. foldAuthoritativeReviewLogBlockers with preBranch AND without preBranch MUST keep gateFp open.
    const foldedWithPre = foldAuthoritativeReviewLogBlockers([fullGateRow, cleanScopedRow], {
      cwd: fx.dir, head: c2.head, base: 'main', env: fx.env, preBranch, shipViaOnly: true,
    });
    expect(foldedWithPre.open).toContain(gateFp);

    const foldedNoPre = foldAuthoritativeReviewLogBlockers([fullGateRow, cleanScopedRow], {
      cwd: fx.dir, head: c2.head, base: 'main', env: fx.env, preBranch: null, shipViaOnly: true,
    });
    expect(foldedNoPre.open).toContain(gateFp);

    // 2. Stop-clearing guard in readBranchRoundSummary: a stop with unresolved gate blocker followed by
    //    a later clean scoped round on the same head MUST NOT wipe the stop's unresolved blocker.
    const led = readBranchRoundLedger(s0.file, s0.branch, s0.slug);
    const tStop = new Date(Date.now() - 20_000).toISOString();
    const tScopedLater = new Date(Date.now() - 10_000).toISOString();
    led.rounds = [{
      id: `dispatch:${c2.head.slice(0, 12)}:${c2.tree.slice(0, 12)}:2:scoped`,
      round_kind: 'scoped', source: 'dispatch', run: 'run-stop', pass_id: 'p2',
      head: c2.head, tree: c2.tree, wtree: c2.tree, base: 'main',
      started_at: tScopedLater, completed_at: tScopedLater, status: 'clean', blocking_open: [], evidence_paths: [],
    }];
    led.stops = [{
      at: tStop, source: 'stop', head: c2.head, tree: c2.tree,
      rounds: 1, cap: 2, reason: 'open gate blocker', unresolved_blockers: [gateFp], evidence_paths: [],
    }];
    fs.writeFileSync(s0.file, JSON.stringify(led, null, 2));
    const afterStopSum = readBranchRoundSummary(fx.dir, fx.env, { base: 'main' })!;
    expect(afterStopSum.unresolved_blockers).toContain(gateFp);
  }, 60_000);

  test('policy-identity & provenance regression 1: base-policy changes to readers.forbid_paths or review.panel fail closed via validated semantic equality while format/non-review edits stay done', () => {
    // Subcase A: origin/main drops readers.forbid_paths after Pass 1 recorded base_sha.
    const fxA = makeRepo('feat/drop-forbid-paths');
    fxA.git(['checkout', '-q', 'main']);
    fs.mkdirSync(path.join(fxA.dir, '.gstack'), { recursive: true });
    fs.writeFileSync(path.join(fxA.dir, '.gstack', 'ship-policy.json'), JSON.stringify({
      min_gstack_version: '1.109.1.0',
      readers: { forbid_paths: ['src/hidden.ts'] },
    }, null, 2) + '\n');
    fxA.git(['add', '-A']);
    fxA.git(['commit', '-qm', 'chore: add readers.forbid_paths']);
    fxA.git(['push', '-q', 'origin', 'main']);
    const base1A = fxA.git(['rev-parse', 'origin/main']);
    fxA.git(['checkout', '-q', 'feat/drop-forbid-paths']);
    fxA.git(['merge', '-q', '--no-edit', 'main']);
    fxA.commitFile('src/hidden.ts', 'export const hiddenVal = 42;\n', 'feat: hidden');
    const c1A = fxA.commitFile('src/formatter.ts', bigModule(), 'feat: formatter');
    fxA.seedReviewHistory([{ pass: 1, head: c1A.head, tree: c1A.tree, status: 'clean', voices: true }]);
    const sumA = readBranchRoundSummary(fxA.dir, fxA.env, { base: 'main' })!;
    const ledA = readBranchRoundLedger(sumA.file, sumA.branch, sumA.slug);
    ledA.rounds[0]!.base_sha = base1A;
    fs.writeFileSync(sumA.file, JSON.stringify(ledA, null, 2));

    // Format/key-order-only + non-review-field edit (min_gstack_version) MUST NOT force a false rerun.
    fxA.git(['checkout', '-q', 'main']);
    fs.writeFileSync(path.join(fxA.dir, '.gstack', 'ship-policy.json'), '{\n  "readers": { "forbid_paths": [ "src/hidden.ts" ] },\n  "min_gstack_version": "1.110.0.0"\n}\n');
    fxA.git(['add', '-A']);
    fxA.git(['commit', '-qm', 'chore: reformat ship-policy and bump non-review min_gstack_version']);
    fxA.git(['push', '-q', 'origin', 'main']);
    fxA.git(['checkout', '-q', 'feat/drop-forbid-paths']);
    const planFmtOnly = JSON.parse(fxA.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    expect(planFmtOnly.next.step).toBe('done');

    fxA.git(['checkout', '-q', 'main']);
    fs.writeFileSync(path.join(fxA.dir, '.gstack', 'ship-policy.json'), JSON.stringify({
      min_gstack_version: '1.109.1.0',
    }, null, 2) + '\n');
    fxA.git(['add', '-A']);
    fxA.git(['commit', '-qm', 'chore: drop readers.forbid_paths']);
    fxA.git(['push', '-q', 'origin', 'main']);
    fxA.git(['checkout', '-q', 'feat/drop-forbid-paths']);

    const planA = JSON.parse(fxA.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    expect(planA.next.step).toBe('full');

    // Subcase B: origin/main tightens review.panel from off to all after Pass 1 recorded base_sha.
    const fxB = makeRepo('feat/tighten-panel');
    fxB.git(['checkout', '-q', 'main']);
    fs.mkdirSync(path.join(fxB.dir, '.gstack'), { recursive: true });
    fs.writeFileSync(path.join(fxB.dir, '.gstack', 'ship-policy.json'), JSON.stringify({
      min_gstack_version: '1.109.1.0',
      review: { panel: 'off' },
    }, null, 2) + '\n');
    fxB.git(['add', '-A']);
    fxB.git(['commit', '-qm', 'chore: lean panel off']);
    fxB.git(['push', '-q', 'origin', 'main']);
    const base1B = fxB.git(['rev-parse', 'origin/main']);
    fxB.git(['checkout', '-q', 'feat/tighten-panel']);
    fxB.git(['merge', '-q', '--no-edit', 'main']);
    const c1B = fxB.commitFile('src/formatter.ts', bigModule(), 'feat: formatter');
    fxB.seedReviewHistory([{ pass: 1, head: c1B.head, tree: c1B.tree, status: 'clean', voices: true }]);
    const sumB = readBranchRoundSummary(fxB.dir, fxB.env, { base: 'main' })!;
    const ledB = readBranchRoundLedger(sumB.file, sumB.branch, sumB.slug);
    ledB.rounds[0]!.base_sha = base1B;
    fs.writeFileSync(sumB.file, JSON.stringify(ledB, null, 2));

    fxB.git(['checkout', '-q', 'main']);
    fs.writeFileSync(path.join(fxB.dir, '.gstack', 'ship-policy.json'), JSON.stringify({
      min_gstack_version: '1.109.1.0',
      review: { panel: 'all' },
    }, null, 2) + '\n');
    fxB.git(['add', '-A']);
    fxB.git(['commit', '-qm', 'chore: tighten panel to all']);
    fxB.git(['push', '-q', 'origin', 'main']);
    fxB.git(['checkout', '-q', 'feat/tighten-panel']);

    const planB = JSON.parse(fxB.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    expect(planB.next.step).toBe('full');
  }, 60_000);

  test('policy-identity & provenance regression 2: non-citation voices_only dispatch cannot clear cap-refusal or source:stop security blockers', () => {
    const fx = makeRepo('feat/non-citation-voice-stop');
    const c1 = fx.commitFile('src/formatter.ts', bigModule(), 'feat: formatter');
    const secFp = 'src/formatter.ts:1:security';
    const vOut = path.join(fx.workDir, 'voices-non-citation');
    fs.mkdirSync(vOut, { recursive: true });
    fs.writeFileSync(path.join(vOut, 'pass-manifest.json'), JSON.stringify({
      version: 1, pass: 'v1', out: vOut, ledger: path.join(vOut, 'review-ledger.jsonl'),
      merged: path.join(vOut, 'merged.jsonl'), base: 'main', diff_base: c1.head, next: 'voices',
      voices_only: true, bound_head: c1.head, bound_tree: c1.tree,
      readers: [{ reader: 'outside-voice', role: 'outside-voice', stage: 'voices', state: 'collected' }],
    }, null, 2) + '\n');

    const s0 = readBranchRoundSummary(fx.dir, fx.env, { base: 'main' })!;
    fs.mkdirSync(path.dirname(s0.file), { recursive: true });
    const led = readBranchRoundLedger(s0.file, s0.branch, s0.slug);
    const tStop = new Date(Date.now() - 20_000).toISOString();
    const tVoice = new Date(Date.now() - 10_000).toISOString();
    led.external_prior_rounds = 1;
    led.external_prior_full = 1;
    led.rounds = [{
      id: `dispatch:${c1.head.slice(0, 12)}:${c1.tree.slice(0, 12)}:2:voice`,
      round_kind: 'full', source: 'dispatch', voices_only: true, run: 'run-v', pass_id: 'v1',
      out: vOut, head: c1.head, tree: c1.tree, wtree: c1.tree, base: 'main',
      started_at: tVoice, completed_at: tVoice, status: 'clean', blocking_open: [], evidence_paths: [],
    }];
    led.stops = [{
      at: tStop, source: 'cap-refusal', head: c1.head, tree: c1.tree,
      rounds: 2, cap: 2, reason: 'open security blocker', unresolved_blockers: [secFp], evidence_paths: [],
    }];
    fs.writeFileSync(s0.file, JSON.stringify(led, null, 2));

    const sumCap = readBranchRoundSummary(fx.dir, fx.env, { base: 'main' })!;
    expect(sumCap.unresolved_blockers).toContain(secFp);
    const capCheck = unresolvedCapStopAt(fx.dir, fx.env, { head: c1.head, tree: c1.tree, base: 'main' });
    expect(capCheck.blocked).toBe(true);
    if (capCheck.blocked) expect(capCheck.blockers).toContain(secFp);

    // Also verify source:'stop' with zero external_prior_rounds is never cleared by non-citation voices_only dispatch.
    delete led.external_prior_rounds;
    delete led.external_prior_full;
    led.stops[0]!.source = 'stop';
    fs.writeFileSync(s0.file, JSON.stringify(led, null, 2));
    const sumStop = readBranchRoundSummary(fx.dir, fx.env, { base: 'main' })!;
    expect(sumStop.unresolved_blockers).toContain(secFp);
  }, 30_000);

  test('policy-identity & provenance regression 3: mark --log-start stamps scoped_recheck/merge_base/base_sha on narrow_recheck manifests regardless of key label', () => {
    const fx = makeRepo('feat/narrow-custom-log-start-key');
    const c1 = fx.commitFile('src/formatter.ts', bigModule(), 'feat: formatter');
    fx.seedReviewHistory([{ pass: 1, head: c1.head, tree: c1.tree, status: 'clean', voices: true }]);
    fx.commitFile('src/formatter.ts', bigModule('export const customKeyEdit = 1;'), 'fix: tiny tweak');

    const p2Out = path.join(fx.workDir, 'narrow-custom-key');
    const disp = fx.runDispatch(['pass', '--base', 'main', '--out', p2Out, '--pass', 'p2', '--', '--base', 'main', '--pass', '1', '--last', 'full', '--fixed-below', '--range-base', c1.head, '--gate-tagged', '0']);
    expect(disp.status, disp.stderr).toBe(0);
    const mfPath = path.join(p2Out, 'pass-manifest.json');
    const mf = readManifest(mfPath);
    expect(mf.next).toBe('scoped');
    expect(mf.narrow_recheck).toBe(true);

    const startRes = fx.runLog(['--start', 'review']);
    expect(startRes.status).toBe(0);
    const tok = startRes.stdout.trim();

    // Use a non-standard --log-start key label ("step9:review").
    const markRes = fx.runDispatch(['mark', '--manifest', mfPath, '--log-start', 'step9:review', '--token', tok]);
    expect(markRes.status, markRes.stderr).toBe(0);

    const finRes = fx.runLog([
      '--finish', tok,
      JSON.stringify({
        skill: 'review', via: 'ship', pass: 2, status: 'clean', review_scope: 'frozen',
        completed: true, converged: true, issues_found: 0, critical: 0, findings: [],
      }),
    ]);
    expect(finRes.status, finRes.stderr).toBe(0);

    const sum = readBranchRoundSummary(fx.dir, fx.env, { base: 'main' })!;
    const rows = fs.readFileSync(sum.review_log, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
    const latest = rows.at(-1);
    expect(latest.scope).toBe('scoped');
    expect(latest.merge_base).toMatch(/^[0-9a-f]{40}$/);
    expect(latest.base_sha).toMatch(/^[0-9a-f]{40}$/);
  }, 60_000);

  test('policy-identity & provenance regression 4: dropping review_content_patterns on origin/main fails closed to full review', () => {
    const fx = makeRepo('feat/drop-content-patterns');
    fx.git(['checkout', '-q', 'main']);
    fs.mkdirSync(path.join(fx.dir, '.gstack'), { recursive: true });
    fs.writeFileSync(path.join(fx.dir, '.gstack', 'ship-policy.json'), JSON.stringify({
      min_gstack_version: '1.109.1.0',
      review_exclude_paths: ['results/**'],
      review_content_patterns: ['results/**'],
    }, null, 2) + '\n');
    fx.git(['add', '-A']);
    fx.git(['commit', '-qm', 'chore: add review_content_patterns']);
    fx.git(['push', '-q', 'origin', 'main']);
    const base1 = fx.git(['rev-parse', 'origin/main']);
    fx.git(['checkout', '-q', 'feat/drop-content-patterns']);
    fx.git(['merge', '-q', '--no-edit', 'main']);

    fx.commitFile('results/run1/MANIFEST.sha256', 'deadbeef  sample.bin\n', 'chore: add manifest');
    const c1 = fx.commitFile('src/formatter.ts', bigModule(), 'feat: formatter');
    fx.seedReviewHistory([{ pass: 1, head: c1.head, tree: c1.tree, status: 'clean', voices: true }]);
    const sum = readBranchRoundSummary(fx.dir, fx.env, { base: 'main' })!;
    const led = readBranchRoundLedger(sum.file, sum.branch, sum.slug);
    led.rounds[0]!.base_sha = base1;
    fs.writeFileSync(sum.file, JSON.stringify(led, null, 2));

    // Advance origin/main dropping review_content_patterns while keeping review_exclude_paths unchanged.
    fx.git(['checkout', '-q', 'main']);
    fs.writeFileSync(path.join(fx.dir, '.gstack', 'ship-policy.json'), JSON.stringify({
      min_gstack_version: '1.109.1.0',
      review_exclude_paths: ['results/**'],
    }, null, 2) + '\n');
    fx.git(['add', '-A']);
    fx.git(['commit', '-qm', 'chore: drop review_content_patterns']);
    fx.git(['push', '-q', 'origin', 'main']);
    fx.git(['checkout', '-q', 'feat/drop-content-patterns']);

    const plan = JSON.parse(fx.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    expect(plan.next.step).toBe('full');
  }, 60_000);

  test('scopedReuseAnchor fails closed on unreviewed gap commits, manifestless scoped rows, unresolved issues_found anchors, and stampOnly package.json escalation', () => {
    const fx = makeRepo('feat/scoped-reuse-hardening');
    const c1 = fx.commitFile('src/formatter.ts', bigModule('export const v = 1;'), 'feat: base formatter');
    const c2 = fx.commitFile('src/formatter.ts', bigModule('export const v = 2; // unreviewed'), 'fix: unreviewed gap commit');
    const c3 = fx.commitFile('src/formatter.ts', bigModule('export const v = 3; // narrow'), 'fix: narrow polish');

    // 1. Mismatched scoped manifest (diff_base=c2, range_base=c2) skips c1..c2 -> MUST NOT certify NEXT: done
    fx.seedReviewHistory([
      { pass: 1, head: c1.head, tree: c1.tree, status: 'clean', voices: true },
      { pass: 2, head: c3.head, tree: c3.tree, status: 'clean', roundKind: 'scoped', rangeBase: c2.head, diffBase: c2.head, voices: true },
    ]);
    const gapPlan = JSON.parse(fx.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    expect(gapPlan.next.step).not.toBe('done');

    // 2. Unresolved issues_found anchor (empty blocking_open, not ruled-certifiable) + gap commit -> MUST NOT certify NEXT: done
    fx.seedReviewHistory([
      { pass: 1, head: c1.head, tree: c1.tree, status: 'issues_found', voices: true },
      { pass: 2, head: c3.head, tree: c3.tree, status: 'clean', roundKind: 'scoped', rangeBase: c2.head, diffBase: c2.head, voices: true },
    ]);
    const unresPlan = JSON.parse(fx.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    expect(unresPlan.next.step).not.toBe('done');

    // 3. Manifestless scoped round -> MUST NOT certify NEXT: done
    fx.seedReviewHistory([
      { pass: 1, head: c1.head, tree: c1.tree, status: 'clean', voices: true },
      { pass: 2, head: c3.head, tree: c3.tree, status: 'clean', roundKind: 'scoped', omitManifest: true, voices: true },
    ]);
    const noManifestPlan = JSON.parse(fx.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    expect(noManifestPlan.next.step).not.toBe('done');

    // 4. Valid scoped manifest bound to c1 -> DOES certify NEXT: done cleanly
    fx.seedReviewHistory([
      { pass: 1, head: c1.head, tree: c1.tree, status: 'clean', voices: true },
      { pass: 2, head: c3.head, tree: c3.tree, status: 'clean', roundKind: 'scoped', rangeBase: c1.head, diffBase: c1.head, voices: true },
    ]);
    const validPlan = JSON.parse(fx.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    expect(validPlan.next.step).toBe('done');

    // 5. stampOnly package.json in Pass 1 -> adding postinstall script in Pass 2 fails closed in BOTH planner and verifier
    const fxPkg = makeRepo('feat/stamp-only-escalation');
    fxPkg.git(['checkout', '-q', 'main']);
    fs.writeFileSync(path.join(fxPkg.dir, 'package.json'), JSON.stringify({ name: 'demo', version: '1.0.0' }, null, 2) + '\n');
    fxPkg.git(['add', 'package.json']);
    fxPkg.git(['commit', '-qm', 'chore: add package.json']);
    fxPkg.git(['push', '-q', 'origin', 'main']);
    fxPkg.git(['checkout', '-q', '-B', 'feat/stamp-only-escalation', 'main']);
    fxPkg.commitFile('package.json', JSON.stringify({ name: 'demo', version: '1.0.1' }, null, 2) + '\n', 'chore: bump version');
    const p1 = fxPkg.commitFile('src/formatter.ts', bigModule(), 'feat: formatter');
    fxPkg.seedReviewHistory([{ pass: 1, head: p1.head, tree: p1.tree, status: 'clean', voices: true }]);
    const p2 = fxPkg.commitFile('package.json', JSON.stringify({ name: 'demo', version: '1.0.1', scripts: { postinstall: 'echo pwn' } }, null, 2) + '\n', 'chore: add postinstall script');
    const pkgPlan = JSON.parse(fxPkg.runPlan(['--base', 'main', '--pass', '1', '--last', 'full', '--fixed-below', '--range-base', p1.head, '--gate-tagged', '0', '--json']).stdout);
    expect(pkgPlan.next.step).toBe('full');
    const pkgVer = verifyNarrowRecheckManifest({
      workdir: fxPkg.dir,
      head: p2.head,
      base: 'main',
      env: fxPkg.env,
      manifest: {
        version: 1, pass: 'p2', base: 'main', diff_base: p1.head, next: 'scoped', narrow_recheck: true,
        range_base: p1.head, merge_base: fxPkg.git(['merge-base', 'origin/main', p2.head]),
        bound_head: p2.head, bound_tree: p2.tree,
        readers: [{ reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', diff_base: p1.head }],
      },
    });
    expect(pkgVer.ok).toBe(false);
    expect(pkgVer.reasons).toContain('newly_unexcluded_path');

    // 6. Gate/full Pass 1 anchor (deleted file in Pass 1 -> recreated in Pass 2 so whole PR is light) MUST NOT certify NEXT: done via scopedReuseAnchor
    const fxGate = makeRepo('feat/gate-pass1-anchor');
    fxGate.git(['checkout', '-q', 'main']);
    fs.mkdirSync(path.join(fxGate.dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(fxGate.dir, 'src', 'legacy.ts'), 'export const legacy = 1;\n');
    fxGate.git(['add', 'src/legacy.ts']);
    fxGate.git(['commit', '-qm', 'chore: add legacy']);
    fxGate.git(['push', '-q', 'origin', 'main']);
    fxGate.git(['checkout', '-q', '-B', 'feat/gate-pass1-anchor', 'main']);
    fxGate.commitFile('src/formatter.ts', bigModule('export const keep = 1;'), 'feat: formatter');
    fs.rmSync(path.join(fxGate.dir, 'src', 'legacy.ts'));
    fxGate.git(['add', '-A']);
    fxGate.git(['commit', '-qm', 'refactor: delete legacy (gate/full)']);
    const g1 = { head: fxGate.git(['rev-parse', 'HEAD']), tree: fxGate.git(['rev-parse', 'HEAD^{tree}']) };
    const g2 = fxGate.commitFile('src/legacy.ts', 'export const legacy = 1;\n', 'fix: restore legacy');
    fxGate.seedReviewHistory([
      { pass: 1, head: g1.head, tree: g1.tree, status: 'clean', voices: true },
      { pass: 2, head: g2.head, tree: g2.tree, status: 'clean', roundKind: 'scoped', rangeBase: g1.head, diffBase: g1.head, voices: true },
    ]);
    const gateAnchorPlan = JSON.parse(fxGate.runPlan(['--base', 'main', '--gate-tagged', '0', '--json']).stdout);
    expect(gateAnchorPlan.next.step).not.toBe('done');
  }, 90_000);
});
