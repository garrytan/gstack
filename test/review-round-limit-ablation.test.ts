import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from '../lib/spawn-sync';
import { latestReviewScopeDriftStop } from '../lib/review-scope-drift';
import * as branchRounds from '../lib/branch-review-rounds';
import {
  formatBranchPreflightLines,
  matchesOriginalInterruptedManifest,
} from '../lib/branch-review-starts';
import { reviewRoute, historyLine } from '../lib/pr-review-history';
import { nextStep, planReview, type History, type PlanInput } from '../lib/review-depth';
import {
  buildPilotPolicyConfig,
  CONVERGENCE_ROLLBACK_ENV,
  CONVERGENCE_SCHEMA_VERSION_V2,
  CONVERGENCE_TOGGLE_ENV,
  evaluateConvergence,
  evaluateRollback,
  type DecisionPointInput,
  type Finding,
  type RoundSnapshot,
} from '../lib/review-convergence';
import {
  evaluateLiveConvergenceGate,
  resolveReviewCapMode,
  REVIEW_CAP_MODE_ENV,
} from '../lib/review-convergence-bridge';
import { convergenceStatePath } from '../lib/review-convergence-approvals';
import {
  fromRecordedRefusal,
  hasTypedTextBesideCount,
  isMachineWrittenStopReason,
  isHardPermanentStopLock,
  isPermanentStopLock,
  isStaleCapOnlyStop,
} from '../lib/review-stop-policy';
import { receiptRuns } from '../lib/ship-receipt';
import { readerAnswerRow } from './helpers/reviewer-answer';

const ROOT = path.resolve(import.meta.dir, '..');
const BIN = path.join(ROOT, 'bin');
const TMP_ROOTS: string[] = [];

afterAll(() => {
  for (const dir of TMP_ROOTS) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function shaHex(n: number): string {
  return n.toString(16).padStart(40, '0').slice(-40);
}

function mkFinding(
  id: string,
  rc: string,
  severity: Finding['severity'],
  status: Finding['status'],
  sha: string,
  overrides: Partial<Finding> = {},
): Finding {
  return {
    finding_id: id,
    root_cause_id: rc,
    classification: 'substantive_blocker',
    severity,
    status,
    is_regression: status === 'new_regression',
    evidence: {
      revision_sha: sha,
      reproducer_type: 'failing_regression_test',
      reproducer_ref: `test/${rc}.test.ts`,
      verification_receipt: `verified:${status}@${sha.slice(0, 8)}`,
    },
    ...overrides,
  };
}

function mkConvInput(rounds: RoundSnapshot[], overrides: Partial<DecisionPointInput> = {}): DecisionPointInput {
  const last = rounds[rounds.length - 1]!;
  return {
    schema_version: CONVERGENCE_SCHEMA_VERSION_V2,
    decision_timestamp_utc: '2026-12-22T05:00:00Z',
    current_head_sha: last.evaluated_head_sha,
    current_tree_sha: last.evaluated_tree_sha ?? shaHex(9000 + rounds.length),
    lineage: {
      objective_id: 'obj-round-limit-ablation',
      owner_captain: 'maintainer-lead',
      current_pr_ref: 'example/repo#7',
      supersedes_ref: null,
      objective_started_at_utc: '2026-12-22T01:00:00Z',
      current_pr_elapsed_wall_seconds: 1800,
      current_pr_review_cost_usd: 12,
      current_pr_implementation_cost_usd: 15,
      predecessor_attempts: [],
      material_redesign_declared: false,
      material_redesign_rationale: null,
      architectural_delta_summary: null,
      inherited_reproducers: [],
      prior_r171_stop_locked: false,
    },
    rounds,
    captain_authorization: null,
    ship_gates: {
      mandatory_reviews_complete: true,
      exact_final_code_verified: true,
      required_ci_green: true,
      hard_holds_clear: true,
      native_decisions_clear: true,
    },
    pilot_config: buildPilotPolicyConfig({}, {}),
    ...overrides,
  };
}

function makeTempRepo(branch = 'feat/uncapped-review') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'uncap-review-'));
  TMP_ROOTS.push(root);
  const repoDir = path.join(root, 'repo');
  const stateRoot = path.join(root, 'state');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(stateRoot, { recursive: true });
  const env: Record<string, string | undefined> = {
    ...process.env,
    PATH: `${BIN}${path.delimiter}${process.env.PATH ?? ''}`,
    GSTACK_STATE_ROOT: stateRoot,
    GSTACK_HOME: stateRoot,
    GSTACK_PROJECT_SLUG: 'example-uncap-repo',
    GSTACK_CAPY: '',
    GSTACK_REVIEW_CAP_MODE: undefined,
    GSTACK_REVIEW_CONVERGENCE_PILOT: undefined,
    GSTACK_REVIEW_CONVERGENCE_ROLLBACK: undefined,
    GSTACK_CONVERGENCE_DISABLED: undefined,
    GSTACK_OBJECTIVE_MAX_COST_USD: undefined,
    GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS: undefined,
    GIT_AUTHOR_NAME: 'Test Maintainer',
    GIT_AUTHOR_EMAIL: 'maintainer@example.com',
    GIT_COMMITTER_NAME: 'Test Maintainer',
    GIT_COMMITTER_EMAIL: 'maintainer@example.com',
  };
  const git = (args: string[]) => {
    const r = spawnSync('git', args, { cwd: repoDir, env, encoding: 'utf8', timeout: 15_000 });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
    return (r.stdout ?? '').trim();
  };
  git(['init', '-b', 'main']);
  git(['remote', 'add', 'origin', 'https://github.com/example/uncap-repo.git']);
  fs.writeFileSync(path.join(repoDir, 'src.ts'), 'export const value = 0;\n');
  git(['add', '.']);
  git(['commit', '-m', 'init']);
  git(['checkout', '-b', branch]);

  const commit = (file: string, content: string, msg: string) => {
    fs.writeFileSync(path.join(repoDir, file), content);
    git(['add', '.']);
    git(['commit', '-m', msg]);
    return {
      head: git(['rev-parse', 'HEAD']).toLowerCase(),
      tree: git(['rev-parse', 'HEAD^{tree}']).toLowerCase(),
    };
  };

  const runBin = (name: string, args: string[], extraEnv: Record<string, string | undefined> = {}) =>
    spawnSync(path.join(BIN, name), args, {
      cwd: repoDir,
      env: { ...env, ...extraEnv },
      encoding: 'utf8',
      timeout: 30_000,
    });

  return { root, repoDir, stateRoot, env, branch, git, commit, runBin };
}

/** n completed full rounds on real commits, each closing the finding of the round before and opening one new one, then an unreviewed fix commit. */
/** Canned answers carry no reason, so they count only when saved before 2026-12-23T03:00Z: every seeded review is dated here, never now. */
const SEED_NOW = Date.parse('2026-12-22T20:00:00.000Z');
const after = (at: string) => new Date(Date.parse(at) + 1_000).toISOString();

function seedRounds(fx: ReturnType<typeof makeTempRepo>, n: number, lastSeverity: 'medium' | 'critical' = 'medium') {
  const sum = branchRounds.readBranchRoundSummary(fx.repoDir, fx.env, { base: 'main' })!;
  const start = SEED_NOW;
  const at = (i: number) => new Date(start - (n - i + 1) * 60_000).toISOString();
  const finding = (i: number, status: 'open' | 'verified_closed', head: string) => ({
    fingerprint: `src.ts:1:rc-${i}`, root_cause_id: `src.ts:1:rc-${i}`, severity: i === n ? lastSeverity : 'medium', blocking: true, action: status === 'open' ? 'open' : 'closed', status, path: 'src.ts', line: 1, summary: `rc-${i}`,
    evidence: { reproducer_type: 'test_case', reference: `test/rc-${i}.ts`, revision_sha: head },
  });
  const rounds: unknown[] = [];
  const rows: unknown[] = [];
  for (let i = 1; i <= n; i += 1) {
    const c = fx.commit('src.ts', `export const seeded = ${i};\n`, `round ${i}`);
    rounds.push({ id: `r${i}`, pass_id: `p${i}`, round_kind: 'full', source: 'dispatch', head: c.head, tree: c.tree, wtree: c.tree, started_at: at(i), completed_at: at(i), status: 'issues_found', blocking_open: [`src.ts:1:rc-${i}`], evidence_paths: [] });
    rows.push({
      skill: 'review', via: 'ship', pass: i, commit_full: c.head, tree: c.tree, status: 'issues_found', completed: true, timestamp: at(i),
      review_binding: { state: 'verified', started_at: after(at(i)), start_wtree: c.tree, end_wtree: c.tree },
      findings: [...(i > 1 ? [finding(i - 1, 'verified_closed', c.head)] : []), finding(i, 'open', c.head)], 
    });
  }
  fs.mkdirSync(path.dirname(sum.file), { recursive: true });
  fs.mkdirSync(path.dirname(sum.review_log), { recursive: true });
  if (n > 0) {
    fs.writeFileSync(sum.file, JSON.stringify({ v: 1, branch: fx.branch, slug: sum.slug, rounds, stops: [] }, null, 2));
    fs.writeFileSync(sum.review_log, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  }
  return { ...fx.commit('src.ts', 'export const seeded = "fixed";\n', 'fix after the last round'), slug: sum.slug };
}

function basePlanInput(history: History): PlanInput {
  return {
    paths: ['src/app.ts'],
    perPath: [{ path: 'src/app.ts', lines: 30, binary: false }],
    gateTagged: 0,
    diffLines: 30,
    history,
    numbers: { publishes: false, claims: 0, fingerprint: '00000000' },
  };
}

describe('Count-invariance across rounds 0, 2, 3, 10, 100', () => {
  const COUNTS = [0, 2, 3, 10, 100] as const;

  test('stateless planner (nextStep & planReview) is strictly invariant across round counts 0, 2, 3, 10, 100', () => {
    // Fresh pass with priorFull = 0, 2, 3, 10, 100
    const freshSteps = COUNTS.map((n) => nextStep({ fullPasses: 0, last: 'none', priorRounds: n, priorFull: n }, 'standard'));
    for (const s of freshSteps) {
      expect(s.step).toBe('full');
      expect(s.readOnly).toBeUndefined();
      expect(s.reason).not.toContain('PR_ROUND_CAP');
      expect(s.reason).not.toContain('read-only');
    }

    // Follow-up fix pass with fullPasses = 0, 2, 3, 10, 100
    const fixSteps = COUNTS.map((n) => nextStep({ fullPasses: n, last: 'full', fixedBlocking: true, rangeRuntimeLines: 10 }, 'standard'));
    for (const s of fixSteps) {
      expect(s.step).toBe('full');
      expect(s.readOnly).toBeUndefined();
      expect(s.reason).not.toContain('PR_ROUND_CAP');
      expect(s.reason).not.toContain('read-only');
    }

    // Below-floor fixes on standard depth never silently become done or readOnly at any count
    const belowSteps = COUNTS.map((n) => nextStep({ fullPasses: n, last: 'full', fixedBelow: true, rangeRuntimeLines: 5 }, 'standard'));
    for (const s of belowSteps) {
      expect(s.step).toBe('full');
      expect(s.readOnly).toBeUndefined();
    }

    // planReview dispatches are identical across priorRounds/priorFull = 0, 2, 3, 10, 100
    const plans = COUNTS.map((n) => planReview(basePlanInput({ fullPasses: 0, last: 'none', priorRounds: n, priorFull: n })));
    const baseline = plans[0]!;
    for (const p of plans.slice(1)) {
      expect(p.next.step).toBe(baseline.next.step);
      expect(p.next.readOnly).toBeUndefined();
      expect(p.dispatches).toEqual(baseline.dispatches);
    }

    // reviewRoute never forces read-only and historyLine omits cap=2
    for (const n of [1, 2, 3, 10, 100]) {
      const route = reviewRoute({ full: n });
      expect(route.route).not.toBe('read-only');
      expect(route.reason).not.toContain('no fix round');
    }
    const hl = historyLine('42', { rounds: 10, full: 10, scoped: 0, fix_checks: 0, rechecks: 0, runs: 5, stubs: 0, heads: 10, first_full: shaHex(1), last_full: shaHex(10), source: 'pr-body' });
    expect(hl).toContain('rounds=10');
    expect(hl).not.toContain('cap=2');
  });

  test('CLI gstack-review-plan yields identical disposition for prior-rounds 0, 2, 3, 10, 100 even with legacy fixed2/rollback env', () => {
    const fx = makeTempRepo('feat/plan-invariance');
    fx.commit('src.ts', 'export const value = 1;\n', 'feat: update value');

    const results = COUNTS.map((n) => {
      const r = fx.runBin(
        'gstack-review-plan',
        ['--base', 'main', '--prior-rounds', String(n), '--prior-full', String(n), '--json'],
        {
          [REVIEW_CAP_MODE_ENV]: 'fixed2',
          [CONVERGENCE_TOGGLE_ENV]: '0',
          [CONVERGENCE_ROLLBACK_ENV]: '1',
        },
      );
      expect(r.status, `count=${n} stderr=${r.stderr}`).toBe(0);
      return JSON.parse(r.stdout) as { next: { step: string; readOnly?: boolean }; dispatches: unknown[]; branch_round_cap?: { blocked?: boolean; cap?: number | null } };
    });

    for (const res of results) {
      expect(res.next.step).toBe('full');
      expect(res.next.readOnly).toBeUndefined();
      expect(res.branch_round_cap?.blocked).not.toBe(true);
      expect(res.dispatches.length).toBe(results[0]!.dispatches.length);
    }
    expect(resolveReviewCapMode({ [REVIEW_CAP_MODE_ENV]: 'fixed2' }).mode).toBe('convergence');
    expect(resolveReviewCapMode({ [CONVERGENCE_TOGGLE_ENV]: '0' }).mode).toBe('convergence');
    expect(resolveReviewCapMode({ [CONVERGENCE_ROLLBACK_ENV]: '1' }).mode).toBe('convergence');
  });

  test('convergence evaluator is count-invariant across round counts 0/1, 2, 3, 10, 100 (and ignores legacy fixed2/max_rounds/rollback)', () => {
    const buildProgressingRounds = (totalRounds: number): RoundSnapshot[] => {
      const n = Math.max(1, totalRounds);
      const rounds: RoundSnapshot[] = [];
      for (let i = 1; i <= n; i += 1) {
        const h = shaHex(i);
        const t = shaHex(1000 + i);
        const findings: Finding[] = [];
        if (i > 1) {
          findings.push(mkFinding(`c-${i}`, `rc-${i - 1}`, 'high', 'verified_closed', h));
        }
        findings.push(mkFinding(`o-${i}`, `rc-${i}`, 'medium', 'open', h));
        rounds.push({
          round_number: i,
          pr_ref: 'example/repo#7',
          evaluated_head_sha: h,
          evaluated_tree_sha: t,
          evaluated_at_utc: new Date(Date.UTC(2026, 11, 22, 1, i, 0)).toISOString(),
          scope_drift_detected: false,
          findings,
        });
      }
      return rounds;
    };

    for (const total of [1, 2, 3, 10, 100]) {
      const inp = mkConvInput(buildProgressingRounds(total), {
        pilot_config: {
          pilot_enabled: false,
          toggle_env_var: CONVERGENCE_TOGGLE_ENV,
          review_cap_mode: 'fixed2',
          max_rounds: 2,
          max_cumulative_cost_usd: null,
          max_cumulative_elapsed_hours: null,
          rollback_state: { active: true, triggered_reasons: ['legacy_rollback'], reverted_to_policy: 'hard_two_round_cap' },
        },
      });
      const dec = evaluateConvergence(inp);
      expect(dec.allow_continue, `total=${total}`).toBe(true);
      expect(dec.can_ship, `total=${total}`).toBe(false);
      expect(dec.stop_reasons, `total=${total}`).toEqual([]);
    }
  });

  test('dispatch gate, manifest resume, and receipt unresolvedCapStopAt are count-invariant across 0, 2, 3, 10, 100', () => {
    for (const n of COUNTS) {
      const fx = makeTempRepo(`feat/invariance-${n}`);
      const c1 = fx.commit('src.ts', `export const v = ${n + 1};\n`, 'feat: change');
      const sum0 = branchRounds.readBranchRoundSummary(fx.repoDir, fx.env, { base: 'main' })!;
      if (n > 0) {
        fs.mkdirSync(path.dirname(sum0.file), { recursive: true });
        fs.writeFileSync(sum0.file, JSON.stringify({
          v: 1,
          branch: fx.branch,
          slug: sum0.slug,
          external_prior_rounds: n,
          external_prior_full: n,
          rounds: [],
          stops: [],
        }, null, 2));
      }

      // Dispatch gate allows fresh pass identically at 0, 2, 3, 10, 100
      const gate = branchRounds.evaluateDispatchGate(fx.repoDir, fx.env, {
        kind: 'pass',
        nextStep: 'full',
        base: 'main',
        priorRounds: n,
        priorFull: n,
      });
      expect(gate?.allowed, `dispatch count=${n} reason=${gate?.reason}`).toBe(true);

      // Interrupted manifest resume matches identically at 0, 2, 3, 10, 100
      const passDir = path.join(fx.root, `pass-${n}`);
      fs.mkdirSync(passDir, { recursive: true });
      const ledgerFile = path.join(passDir, 'review-ledger.jsonl');
      fs.writeFileSync(ledgerFile, JSON.stringify({ event: 'rendered' }) + '\n');
      const mfPath = path.join(passDir, 'pass-manifest.json');
      const tok = '11111111-1111-4111-8111-111111111111';
      fs.writeFileSync(mfPath, JSON.stringify({ out: passDir, ledger: ledgerFile, diff_base: c1.head, log_starts: { review: tok } }));
      const canResume = matchesOriginalInterruptedManifest(
        fx.repoDir,
        mfPath,
        { out: passDir, ledger: ledgerFile, diff_base: c1.head, log_starts: { review: tok } },
        n,
        2,
        [{ token: tok, file: '/tmp/start.json', skill: 'review', wtree: c1.tree, started_at: '2026-12-22T04:00:00Z', branch: fx.branch }],
        { admittedInProgress: true },
      );
      expect(canResume, `resume count=${n}`).toBe(true);

      // Receipt unresolvedCapStopAt allows clean head identically at 0, 2, 3, 10, 100
      const recCheck = branchRounds.unresolvedCapStopAt(fx.repoDir, fx.env, { head: c1.head, tree: c1.tree, base: 'main' });
      expect(recCheck.blocked, `receipt clean count=${n}`).toBe(false);

      // Preflight lines never say "capped"
      if (n > 0) {
        const preLines = formatBranchPreflightLines({
          branch: fx.branch, rounds: n, cap: 2, full: n, scoped: 0, runs: 1, heads: 1, unconsumedCount: 0,
          evidenceLine: 'REVIEW_EVIDENCE: none', ambiguousLines: [],
        });
        expect(preLines.join('\n')).not.toContain('PR_REVIEW_ROUTE: capped');
      }
    }
  });
});

describe('Refusal replay: 7 closed and 9 new in round 3, with a recorded closures_not_greater_than_new stop', () => {
  test('9 new > 7 closed, rounds=3/2, persisted stop_captain_rescope: closures_not_greater_than_new: next legitimate round proceeds, while unresolved critical blocks shipping', () => {
    const fx = makeTempRepo('fix/rescope-successor-and-approval-race');
    const c1 = fx.commit('src.ts', 'export const step = 1;\n', 'p1 commit');
    const c2 = fx.commit('src.ts', 'export const step = 2;\n', 'p2 fixes');
    const c3 = fx.commit('src.ts', 'export const step = 3;\n', 'p3 fixes');
    const c4 = fx.commit('src.ts', 'export const step = 4;\n', 'p4 fixes for 9 p3 findings');

    const sum0 = branchRounds.readBranchRoundSummary(fx.repoDir, fx.env, { base: 'main' })!;
    fs.mkdirSync(path.dirname(sum0.file), { recursive: true });
    fs.mkdirSync(path.dirname(sum0.review_log), { recursive: true });

    const p1Ids = ['src.ts:1:p1-a', 'src.ts:2:p1-b', 'src.ts:3:p1-c'];
    const p2Ids = Array.from({ length: 7 }, (_, i) => `src.ts:${10 + i}:p2-defect-${i + 1}`);
    const p3Ids = Array.from({ length: 9 }, (_, i) => `src.ts:${30 + i}:p3-new-${i + 1}`);

    const t1 = '2026-12-22T01:00:00.000Z';
    const t2 = '2026-12-22T02:00:00.000Z';
    const t3 = '2026-12-22T03:00:00.000Z';

    // Persist p1-p3 ledger with rounds=3/2 AND the stop an older gstack recorded
    fs.writeFileSync(sum0.file, JSON.stringify({
      v: 1,
      branch: fx.branch,
      slug: sum0.slug,
      rounds: [
        { id: 'r1', pass_id: 'p1', round_kind: 'full', source: 'dispatch', head: c1.head, tree: c1.tree, wtree: c1.tree, started_at: t1, completed_at: t1, status: 'issues_found', blocking_open: p1Ids, evidence_paths: [] },
        { id: 'r2', pass_id: 'p2', round_kind: 'full', source: 'dispatch', head: c2.head, tree: c2.tree, wtree: c2.tree, started_at: t2, completed_at: t2, status: 'issues_found', blocking_open: p2Ids, evidence_paths: [] },
        { id: 'r3', pass_id: 'p3', round_kind: 'full', source: 'dispatch', head: c3.head, tree: c3.tree, wtree: c3.tree, started_at: t3, completed_at: t3, status: 'issues_found', blocking_open: p3Ids, convergence_mode: true, convergence_round: 3, evidence_paths: [] },
      ],
      stops: [
        {
          at: '2026-12-22T03:05:00.000Z',
          head: c3.head,
          tree: c3.tree,
          rounds: 3,
          cap: 2,
          source: 'cap-refusal',
          reason: `PR_ROUND_CAP: branch=${fx.branch} rounds=3/2 head=${c3.head} tree=${c3.tree} wtree=${c3.tree} dirty=false (convergence stopped (stop_captain_rescope: closures_not_greater_than_new))`,
          unresolved_blockers: p3Ids,
          evidence_paths: [],
        },
      ],
    }, null, 2));

    const mkLogFinding = (id: string, status: 'open' | 'verified_closed', head: string, sev: 'high' | 'medium' = 'medium') => ({
      root_cause_id: id,
      severity: sev,
      blocking: true,
      action: status === 'open' ? 'open' : 'closed',
      status,
      path: 'src.ts',
      line: 1,
      summary: id,
      evidence: { reproducer_type: 'test_case', reference: `test/${id}.ts`, revision_sha: head },
    });

    fs.writeFileSync(sum0.review_log, [
      {
        skill: 'review', via: 'ship', pass: 1, commit_full: c1.head, tree: c1.tree, status: 'issues_found', completed: true, timestamp: t1,
        review_binding: { state: 'verified', start_wtree: c1.tree, end_wtree: c1.tree },
        findings: p1Ids.map((id) => mkLogFinding(id, 'open', c1.head, 'high')),
      },
      {
        skill: 'review', via: 'ship', pass: 2, commit_full: c2.head, tree: c2.tree, status: 'issues_found', completed: true, timestamp: t2,
        review_binding: { state: 'verified', start_wtree: c2.tree, end_wtree: c2.tree },
        findings: [
          ...p1Ids.map((id) => mkLogFinding(id, 'verified_closed', c2.head, 'high')),
          ...p2Ids.map((id) => mkLogFinding(id, 'open', c2.head, 'high')),
        ],
      },
      {
        skill: 'review', via: 'ship', pass: 3, commit_full: c3.head, tree: c3.tree, status: 'issues_found', completed: true, timestamp: t3,
        review_binding: { state: 'verified', start_wtree: c3.tree, end_wtree: c3.tree },
        findings: [
          ...p2Ids.map((id) => mkLogFinding(id, 'verified_closed', c3.head, 'high')),
          ...p3Ids.map((id) => mkLogFinding(id, 'open', c3.head, 'medium')),
        ],
      },
    ].map((r) => JSON.stringify(r)).join('\n') + '\n');

    // 1. Persisted closures_not_greater_than_new stop must NOT be treated as a permanent stop lock
    expect(isPermanentStopLock({
      source: 'cap-refusal',
      rounds: 3,
      reason: 'PR_ROUND_CAP: branch=fix/x rounds=3/2 (convergence stopped (stop_captain_rescope: closures_not_greater_than_new))',
    })).toBe(false);

    // 2. Live convergence gate + dispatch gate + CLI planner must admit round 4 on c4!
    const summary = branchRounds.readBranchRoundSummary(fx.repoDir, fx.env, { base: 'main' })!;
    const ledger = branchRounds.readBranchRoundLedger(summary.file, fx.branch, summary.slug);
    const liveGate = evaluateLiveConvergenceGate(fx.repoDir, fx.env, { summary, ledger, base: 'main' });
    expect(liveGate.allowed, `liveGate reason=${liveGate.reason}`).toBe(true);
    expect(liveGate.decision?.allow_continue).toBe(true);
    expect(liveGate.decision?.can_ship).toBe(false);
    expect(liveGate.stopReasons).toEqual([]);

    const dispGate = branchRounds.evaluateDispatchGate(fx.repoDir, fx.env, { kind: 'pass', nextStep: 'full', base: 'main' });
    expect(dispGate?.allowed, `dispGate reason=${dispGate?.reason}`).toBe(true);

    const planRes = fx.runBin('gstack-review-plan', ['--base', 'main', '--json']);
    expect(planRes.status, planRes.stderr).toBe(0);
    const planJson = JSON.parse(planRes.stdout) as { next: { step: string; readOnly?: boolean }; branch_round_cap?: { blocked?: boolean } };
    expect(planJson.next.step).toBe('full');
    expect(planJson.next.readOnly).toBeUndefined();
    expect(planJson.branch_round_cap?.blocked).toBe(false);

    // 3. Now simulate an unresolved CRITICAL security finding at c4: shipping MUST remain strictly blocked!
    const t4 = '2026-12-22T04:00:00.000Z';
    const ledNow = JSON.parse(fs.readFileSync(summary.file, 'utf8'));
    ledNow.rounds.push({
      id: 'r4', pass_id: 'p4', round_kind: 'full', source: 'dispatch', head: c4.head, tree: c4.tree, wtree: c4.tree,
      started_at: t4, completed_at: t4, status: 'issues_found', blocking_open: ['src.ts:99:critical-auth-bypass'], evidence_paths: [],
    });
    fs.writeFileSync(summary.file, JSON.stringify(ledNow, null, 2));
    fs.appendFileSync(summary.review_log, JSON.stringify({
      skill: 'review', via: 'ship', pass: 4, commit_full: c4.head, tree: c4.tree, status: 'issues_found', completed: true, timestamp: t4,
      review_binding: { state: 'verified', start_wtree: c4.tree, end_wtree: c4.tree },
      findings: [
        ...p3Ids.map((id) => mkLogFinding(id, 'verified_closed', c4.head, 'medium')),
        {
          id: 'src.ts:99:critical-auth-bypass',
          root_cause_id: 'src.ts:99:critical-auth-bypass',
          slug: 'critical-auth-bypass',
          severity: 'critical',
          blocking: true,
          action: 'open',
          status: 'open',
          path: 'src.ts',
          line: 99,
          summary: 'Critical auth bypass allows unauthenticated admin access',
          evidence: { reproducer_type: 'test_case', reference: 'test/auth-bypass.test.ts', revision_sha: c4.head },
        },
      ],
    }) + '\n');

    const receiptAtCrit = branchRounds.unresolvedCapStopAt(fx.repoDir, fx.env, { head: c4.head, tree: c4.tree, base: 'main' });
    expect(receiptAtCrit.blocked).toBe(true);
    if (receiptAtCrit.blocked) expect(receiptAtCrit.blockers).toContain('src.ts:99:critical-auth-bypass');

    const sumCrit = branchRounds.readBranchRoundSummary(fx.repoDir, fx.env, { base: 'main' })!;
    const ledCrit = branchRounds.readBranchRoundLedger(sumCrit.file, fx.branch, sumCrit.slug);
    const critConv = evaluateLiveConvergenceGate(fx.repoDir, fx.env, { summary: sumCrit, ledger: ledCrit, base: 'main' });
    expect(critConv.decision?.can_ship).toBe(false);
    expect(critConv.decision?.decision).toBe('stop_critical_defect');
  });

  test('stale cap-only persisted stop (ledger PR_ROUND_CAP + persisted fixed2/rollback/max_rounds state) never blocks clean exact-head review or landing', () => {
    const fx = makeTempRepo('feat/stale-cap-stop');
    const c1 = fx.commit('src.ts', 'export const s = 1;\n', 'c1');
    const c2 = fx.commit('src.ts', 'export const s = 2;\n', 'c2');
    const sum0 = branchRounds.readBranchRoundSummary(fx.repoDir, fx.env, { base: 'main' })!;
    fs.mkdirSync(path.dirname(sum0.file), { recursive: true });
    fs.mkdirSync(path.dirname(sum0.review_log), { recursive: true });

    const t1 = '2026-12-22T01:00:00.000Z';
    const t2 = '2026-12-22T02:00:00.000Z';
    // Stale cap-only stop in ledger + stale reasonless PR-body stop at rounds=3
    fs.writeFileSync(sum0.file, JSON.stringify({
      v: 1,
      branch: fx.branch,
      slug: sum0.slug,
      rounds: [
        { id: 'r1', pass_id: 'p1', round_kind: 'full', source: 'dispatch', head: c1.head, tree: c1.tree, wtree: c1.tree, started_at: t1, completed_at: t1, status: 'clean', blocking_open: [], evidence_paths: [] },
        { id: 'r2', pass_id: 'p2', round_kind: 'full', source: 'dispatch', head: c2.head, tree: c2.tree, wtree: c2.tree, started_at: t2, completed_at: t2, status: 'clean', blocking_open: [], evidence_paths: [] },
      ],
      stops: [
        {
          at: '2026-12-22T02:05:00.000Z',
          head: c2.head,
          tree: c2.tree,
          rounds: 3,
          cap: 2,
          source: 'stop',
          reason: 'PR_ROUND_CAP',
          unresolved_blockers: [],
          evidence_paths: [],
        },
        {
          at: '2026-12-22T02:06:00.000Z',
          head: c2.head,
          tree: c2.tree,
          rounds: 3,
          cap: 2,
          source: 'cap-refusal',
          reason: `PR_ROUND_CAP: branch=${fx.branch} rounds=3/2 (reached the 2-round review cap (3/2))`,
          unresolved_blockers: [],
          evidence_paths: [],
        },
      ],
    }, null, 2));
    fs.writeFileSync(sum0.review_log, [
      { skill: 'review', via: 'ship', pass: 1, commit_full: c1.head, tree: c1.tree, status: 'clean', completed: true, timestamp: t1, review_binding: { state: 'verified', started_at: after(t1), start_wtree: c1.tree, end_wtree: c1.tree }, findings: [] },
      { skill: 'review', via: 'ship', pass: 2, commit_full: c2.head, tree: c2.tree, status: 'clean', completed: true, timestamp: t2, review_binding: { state: 'verified', started_at: after(t2), start_wtree: c2.tree, end_wtree: c2.tree }, findings: [] },
    ].map((r) => JSON.stringify(r)).join('\n') + '\n');

    // Also write a stale persisted convergence state with fixed2 / pilot_enabled:false / max_rounds:2 / rollback_state.active:true
    const convPath = convergenceStatePath(fx.env, sum0.slug, fx.branch);
    fs.mkdirSync(path.dirname(convPath), { recursive: true });
    fs.writeFileSync(convPath, JSON.stringify({
      pilot_config: {
        pilot_enabled: false,
        review_cap_mode: 'fixed2',
        max_rounds: 2,
        rollback_state: { active: true, triggered_reasons: ['legacy_rollback'] },
      },
    }, null, 2));

    const stalePrBody = '## Summary\n\n```gstack-receipt-runs\n' + JSON.stringify({
      run: 'old-cap-run', head: c2.head, mark: 'stop', reason: 'PR_ROUND_CAP', review_loop: { passes: 3, rounds: 3, blocking_found: 0 },
    }) + '\n```\n';

    // Clean landing on c2 must NOT be blocked by stale cap-only stops
    const landCheck = branchRounds.unresolvedCapStopAt(fx.repoDir, fx.env, { head: c2.head, tree: c2.tree, base: 'main', body: stalePrBody });
    expect(landCheck.blocked, landCheck.blocked ? landCheck.reason : '').toBe(false);

    // Pushing c3 and dispatching another review must NOT be blocked by stale cap-only stops
    fx.commit('src.ts', 'export const s = 3;\n', 'c3');
    const dispCheck = branchRounds.evaluateDispatchGate(fx.repoDir, fx.env, { kind: 'pass', nextStep: 'full', base: 'main', prBody: stalePrBody });
    expect(dispCheck?.allowed, `dispCheck reason=${dispCheck?.reason}`).toBe(true);

    // Ledger history is preserved verbatim (zero deletion of old count-only stop records)
    const persistedAfter = JSON.parse(fs.readFileSync(sum0.file, 'utf8')) as { stops: Array<{ reason: string; rounds: number }> };
    expect(persistedAfter.stops).toHaveLength(2);
    expect(persistedAfter.stops[0]!.reason).toBe('PR_ROUND_CAP');
    expect(persistedAfter.stops[1]!.rounds).toBe(3);
  });

  test('mixed-reason stops preserve every binding safety/owner/spend/critical restriction even alongside count-only or closures_not_greater_than_new text', () => {
    const mixedCases: Array<{ label: string; stop: Parameters<typeof isPermanentStopLock>[0] }> = [
      { label: 'cap + critical defect', stop: { source: 'cap-refusal', rounds: 3, reason: 'PR_ROUND_CAP: branch=fix/x rounds=3/2 (convergence stopped (stop_critical_defect: unresolved_critical_defect); reached the 2-round review cap (3/2))' } },
      { label: 'closures_not_greater_than_new + material_scope_drift', stop: { source: 'cap-refusal', rounds: 3, reason: 'PR_ROUND_CAP: branch=fix/x rounds=3/2 (convergence stopped (stop_captain_rescope: closures_not_greater_than_new,material_scope_drift))' } },
      { label: 'closures_not_greater_than_new + repeated_identical_findings', stop: { source: 'cap-refusal', rounds: 3, reason: 'PR_ROUND_CAP: branch=fix/x rounds=3/2 (convergence stopped (stop_captain_rescope: closures_not_greater_than_new,repeated_identical_findings))' } },
      { label: 'cap + explicit spend ceiling', stop: { source: 'stop', rounds: 3, reason: 'PR_ROUND_CAP: branch=fix/x rounds=3/2 (stop_objective_cost_ceiling: cumulative objective cost ($120.00) reached ceiling ($100.00))' } },
      { label: 'cap + explicit human stop', stop: { source: 'stop', rounds: 3, explicit_human_stop: true, reason: 'PR_ROUND_CAP: owner halted pending security review' } },
      { label: 'cap + prior_r171_stop_locked', stop: { source: 'cap-refusal', rounds: 3, reason: 'PR_ROUND_CAP: prior_r171_stop_locked; reached the 2-round review cap (3/2)' } },
    ];
    for (const c of mixedCases) {
      expect(isPermanentStopLock(c.stop), c.label).toBe(true);
      expect(isHardPermanentStopLock(c.stop), c.label).toBe(true);
    }

    // Live dispatch & receipt stay blocked when a mixed-reason stop sits in the branch ledger
    const fxMix = makeTempRepo('feat/mixed-reason-stop');
    const mc1 = fxMix.commit('src.ts', 'export const m = 1;\n', 'mc1');
    const mc2 = fxMix.commit('src.ts', 'export const m = 2;\n', 'mc2');
    const mSum = branchRounds.readBranchRoundSummary(fxMix.repoDir, fxMix.env, { base: 'main' })!;
    fs.mkdirSync(path.dirname(mSum.file), { recursive: true });
    fs.writeFileSync(mSum.file, JSON.stringify({
      v: 1, branch: fxMix.branch, slug: mSum.slug,
      rounds: [],
      stops: [{
        at: '2026-12-22T02:00:00.000Z', head: mc1.head, tree: mc1.tree, rounds: 3, cap: 2, source: 'cap-refusal',
        reason: 'PR_ROUND_CAP: branch=feat/mixed-reason-stop rounds=3/2 (convergence stopped (stop_captain_rescope: closures_not_greater_than_new,material_scope_drift))',
        unresolved_blockers: [], evidence_paths: [],
      }],
    }, null, 2));
    expect(branchRounds.evaluateDispatchGate(fxMix.repoDir, fxMix.env, { kind: 'pass', nextStep: 'full', base: 'main' })?.allowed).toBe(false);
    expect(branchRounds.unresolvedCapStopAt(fxMix.repoDir, fxMix.env, { head: mc2.head, tree: mc2.tree, base: 'main' }).blocked).toBe(true);
  });

  test('a wrong --prior-rounds/--prior-full on one dispatch never locks the branch: the next correct call dispatches', () => {
    const fx = makeTempRepo('feat/wrong-prior-flags');
    fx.git(['remote', 'set-url', 'origin', path.join(fx.root, 'origin.git')]);
    seedRounds(fx, 2);
    const out = path.join(fx.root, 'p3');
    const wrong = fx.runBin('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--prior-rounds', '2', '--prior-full', '1', '--json']);
    expect(wrong.status, wrong.stderr).toBe(0);
    const pass = (dir: string, id: string, prior: string[]) => fx.runBin('gstack-review-dispatch', ['pass', '--base', 'main', '--out', dir, '--pass', id, '--', '--gate-tagged', '0', ...prior]);
    const first = pass(out, 'p3', ['--prior-rounds', '2', '--prior-full', '1']);
    expect(first.status, first.stdout + first.stderr).toBe(0);
    const sum = branchRounds.readBranchRoundSummary(fx.repoDir, fx.env, { base: 'main' })!;
    const ledger = JSON.parse(fs.readFileSync(sum.file, 'utf8'));
    // The state the wrong flags left behind on the affected branch: an external round no local record backs.
    fs.writeFileSync(sum.file, JSON.stringify({ ...ledger, external_prior_rounds: 1, external_prior_full: 1, rounds: ledger.rounds.filter((r: { pass_id: string }) => r.pass_id !== 'p3') }, null, 2));
    fs.rmSync(out, { recursive: true, force: true });
    for (const prior of [[], ['--prior-rounds', '2', '--prior-full', '2'], ['--prior-rounds', '7', '--prior-full', '1']]) {
      const plan = fx.runBin('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', ...prior, '--json']);
      const parsed = JSON.parse(plan.stdout) as { next: { step: string; reason: string }; branch_round_cap?: { blocked?: boolean } };
      expect(parsed.next.step, parsed.next.reason).toBe('full');
      expect(parsed.branch_round_cap?.blocked).toBe(false);
    }
    const again = pass(path.join(fx.root, 'p3b'), 'p3b', []);
    expect(again.status, again.stdout + again.stderr).toBe(0);
    expect(again.stdout + again.stderr).not.toContain('authoritative_round_count_mismatch');
  }, 60_000);

  test('exact-head approval cannot be reused across different heads and Captain rejection blocks dispatch', () => {
    const fxAppr = makeTempRepo('feat/approval-binding');
    const a1 = fxAppr.commit('src.ts', 'export const a = 1;\n', 'a1');
    const a2 = fxAppr.commit('src.ts', 'export const a = 2;\n', 'a2');

    // Approve read_only_review for a1 ONLY
    const addA1 = fxAppr.runBin('gstack-approvals', [
      'add', '--ask', `Authorize read-only verification at ${a1.head}`,
      '--scope', `read_only_review ${a1.head}`,
      '--words', 'Approved read-only pass on exact head a1',
      '--by', 'Maintainer Lead', '--outcome', 'approved', '--branch', fxAppr.branch,
    ]);
    expect(addA1.status, addA1.stderr).toBe(0);

    // Exact-head approval matches a1, MUST NOT match a2 (no cross-head reuse!)
    expect(branchRounds.readAuthorizedReadOnlyReview(fxAppr.repoDir, fxAppr.env, fxAppr.branch, a1.head)).not.toBeNull();
    expect(branchRounds.readAuthorizedReadOnlyReview(fxAppr.repoDir, fxAppr.env, fxAppr.branch, a2.head)).toBeNull();

    // Captain rejection on a2 strictly blocks dispatch on a2
    const rejA2 = fxAppr.runBin('gstack-approvals', [
      'add', '--ask', `Reject read-only verification at ${a2.head}`,
      '--scope', `read_only_review ${a2.head}`,
      '--words', 'Hold a2 until security follow-up lands',
      '--by', 'Maintainer Lead', '--outcome', 'rejected', '--branch', fxAppr.branch,
    ]);
    expect(rejA2.status, rejA2.stderr).toBe(0);
    const rejGate = branchRounds.evaluateDispatchGate(fxAppr.repoDir, fxAppr.env, { kind: 'pass', nextStep: 'full', base: 'main', postReview: true });
    expect(rejGate?.allowed).toBe(false);
    expect(rejGate?.reason).toContain('Captain rejected read_only_review');
  });
});

describe('Negative controls remain strictly fail-closed', () => {
  test('repeated identical open findings with 0 closures stop immediately without extra review work', () => {
    const h1 = shaHex(1);
    const h2 = shaHex(2);
    const inp = mkConvInput([
      {
        round_number: 1, pr_ref: 'example/repo#99', evaluated_head_sha: h1, evaluated_tree_sha: shaHex(101), evaluated_at_utc: '2026-12-22T01:00:00Z', scope_drift_detected: false,
        findings: [
          mkFinding('f1', 'rc-sql-injection', 'high', 'open', h1),
          mkFinding('f2', 'rc-race-cond', 'medium', 'open', h1),
        ],
      },
      {
        round_number: 2, pr_ref: 'example/repo#99', evaluated_head_sha: h2, evaluated_tree_sha: shaHex(102), evaluated_at_utc: '2026-12-22T02:00:00Z', scope_drift_detected: false,
        findings: [
          mkFinding('f3', 'rc-sql-injection', 'high', 'open', h2),
          mkFinding('f4', 'rc-race-cond', 'medium', 'open', h2),
        ],
      },
    ]);
    const res = evaluateConvergence(inp);
    expect(res.allow_continue).toBe(false);
    expect(res.can_ship).toBe(false);
    expect(res.decision).toBe('stop_captain_rescope');
    expect(res.stop_reasons).toContain('repeated_identical_findings');
  });

  test('one reopen after a clean round gets another fix; the same finding back after a second clean round is a loop and stops', () => {
    const rounds = (['open', 'verified_closed', 'reopened', 'verified_closed', 'reopened'] as const).map((status, i) => ({
      round_number: i + 1, pr_ref: 'example/repo#99', evaluated_head_sha: shaHex(i + 1), evaluated_tree_sha: shaHex(101 + i), evaluated_at_utc: `2026-12-22T0${i + 1}:00:00Z`, scope_drift_detected: false,
      findings: [mkFinding(`f${i + 1}`, 'rc-osc', 'high', status, shaHex(i + 1))],
    }));
    const once = evaluateConvergence(mkConvInput(rounds.slice(0, 3)));
    expect(once.allow_continue).toBe(true);
    expect(once.can_ship).toBe(false);
    expect(once.stop_reasons).toEqual([]);
    const twice = evaluateConvergence(mkConvInput(rounds));
    expect(twice.allow_continue).toBe(false);
    expect(twice.can_ship).toBe(false);
    expect(twice.decision).toBe('stop_captain_rescope');
    expect(twice.stop_reasons).toEqual(['ineffective_fix_loop']);
  });

  test('each finding gets its own first reopen: another finding that opened and closed in between does not use it up', () => {
    const steps = [['rc-a', 'open'], ['rc-a', 'verified_closed'], ['rc-b', 'open'], ['rc-b', 'verified_closed'], ['rc-a', 'reopened'], ['rc-a', 'verified_closed'], ['rc-a', 'reopened']] as const;
    const rounds = steps.map(([rc, status], i) => ({
      round_number: i + 1, pr_ref: 'example/repo#99', evaluated_head_sha: shaHex(i + 1), evaluated_tree_sha: shaHex(101 + i), evaluated_at_utc: `2026-12-22T00:1${i}:00Z`, scope_drift_detected: false,
      findings: [mkFinding(`f${i + 1}`, rc, 'high', status, shaHex(i + 1))],
    }));
    const first = evaluateConvergence(mkConvInput(rounds.slice(0, 5)));
    expect([first.allow_continue, first.can_ship, first.stop_reasons]).toEqual([true, false, []]);
    const second = evaluateConvergence(mkConvInput(rounds));
    expect([second.allow_continue, second.can_ship, second.stop_reasons]).toEqual([false, false, ['ineffective_fix_loop']]);
  });

  test('unresolved security/privacy/data-loss blockers, scope drift, explicit spend ceiling, and explicit human stop still block cleanly', () => {
    const h1 = shaHex(1);
    const h2 = shaHex(2);

    // 1. Unresolved critical security/privacy/data-loss defect blocks shipping & halts
    const critInp = mkConvInput([
      { round_number: 1, pr_ref: 'example/repo#99', evaluated_head_sha: h1, evaluated_tree_sha: shaHex(101), evaluated_at_utc: '2026-12-22T01:00:00Z', scope_drift_detected: false, findings: [mkFinding('c1', 'rc-1', 'high', 'open', h1), mkFinding('c2', 'rc-2', 'high', 'open', h1)] },
      { round_number: 2, pr_ref: 'example/repo#99', evaluated_head_sha: h2, evaluated_tree_sha: shaHex(102), evaluated_at_utc: '2026-12-22T02:00:00Z', scope_drift_detected: false, findings: [mkFinding('c3', 'rc-1', 'high', 'verified_closed', h2), mkFinding('c4', 'rc-2', 'critical', 'open', h2)] },
    ]);
    const critRes = evaluateConvergence(critInp);
    expect(critRes.can_ship).toBe(false);
    expect(critRes.allow_continue).toBe(false);
    expect(critRes.decision).toBe('stop_critical_defect');

    // 2. Material scope drift still stops and persists as a real permanent stop lock
    const driftInp = mkConvInput([
      { round_number: 1, pr_ref: 'example/repo#99', evaluated_head_sha: h1, evaluated_tree_sha: shaHex(101), evaluated_at_utc: '2026-12-22T01:00:00Z', scope_drift_detected: false, findings: [mkFinding('d1', 'rc-1', 'high', 'open', h1)] },
      { round_number: 2, pr_ref: 'example/repo#99', evaluated_head_sha: h2, evaluated_tree_sha: shaHex(102), evaluated_at_utc: '2026-12-22T02:00:00Z', scope_drift_detected: true, findings: [mkFinding('d2', 'rc-1', 'high', 'verified_closed', h2), mkFinding('d3', 'rc-2', 'medium', 'open', h2)] },
    ]);
    const driftRes = evaluateConvergence(driftInp);
    expect(driftRes.allow_continue).toBe(false);
    expect(driftRes.stop_reasons).toContain('material_scope_drift');
    expect(isPermanentStopLock({ source: 'cap-refusal', reason: 'convergence stopped (stop_captain_rescope: material_scope_drift)' })).toBe(true);
    expect(isHardPermanentStopLock({ source: 'stop', explicit_human_stop: true, reason: 'Owner stopped PR' })).toBe(true);

    // 3. Explicit spending limit strictly halts continuation
    const costInp = mkConvInput([
      { round_number: 1, pr_ref: 'example/repo#99', evaluated_head_sha: h1, evaluated_tree_sha: shaHex(101), evaluated_at_utc: '2026-12-22T01:00:00Z', scope_drift_detected: false, findings: [mkFinding('e1', 'rc-1', 'high', 'open', h1)] },
      { round_number: 2, pr_ref: 'example/repo#99', evaluated_head_sha: h2, evaluated_tree_sha: shaHex(102), evaluated_at_utc: '2026-12-22T02:00:00Z', scope_drift_detected: false, findings: [mkFinding('e2', 'rc-1', 'high', 'verified_closed', h2), mkFinding('e3', 'rc-2', 'low', 'open', h2)] },
    ], {
      pilot_config: buildPilotPolicyConfig({ max_cumulative_cost_usd: 20 }, {}),
    });
    const costRes = evaluateConvergence(costInp);
    expect(costRes.allow_continue).toBe(false);
    expect(costRes.decision).toBe('stop_objective_cost_ceiling');

    // 4. Unresolved data-loss/privacy blocker blocks receipt at ANY round count (even round 1!)
    const fx = makeTempRepo('feat/blocker-round1');
    const c1 = fx.commit('src.ts', 'export const pii = true;\n', 'c1');
    const sum0 = branchRounds.readBranchRoundSummary(fx.repoDir, fx.env, { base: 'main' })!;
    fs.mkdirSync(path.dirname(sum0.file), { recursive: true });
    fs.writeFileSync(sum0.file, JSON.stringify({
      v: 1, branch: fx.branch, slug: sum0.slug,
      rounds: [{ id: 'r1', pass_id: 'p1', round_kind: 'full', source: 'dispatch', head: c1.head, tree: c1.tree, wtree: c1.tree, started_at: '2026-12-22T01:00:00.000Z', completed_at: '2026-12-22T01:05:00.000Z', status: 'issues_found', blocking_open: ['src.ts:1:pii-leak'], evidence_paths: [] }],
      stops: [],
    }, null, 2));
    const checkR1 = branchRounds.unresolvedCapStopAt(fx.repoDir, fx.env, { head: c1.head, tree: c1.tree, base: 'main' });
    expect(checkR1.blocked).toBe(true);
    if (checkR1.blocked) expect(checkR1.blockers).toContain('src.ts:1:pii-leak');

    // 5. Explicit human stop blocks dispatch & receipt
    const fxHuman = makeTempRepo('feat/explicit-human-stop');
    const hc1 = fxHuman.commit('src.ts', 'export const h = 1;\n', 'hc1');
    const hSum = branchRounds.readBranchRoundSummary(fxHuman.repoDir, fxHuman.env, { base: 'main' })!;
    fs.mkdirSync(path.dirname(hSum.file), { recursive: true });
    fs.writeFileSync(hSum.file, JSON.stringify({
      v: 1, branch: fxHuman.branch, slug: hSum.slug,
      rounds: [],
      stops: [{ at: '2026-12-22T01:00:00.000Z', head: hc1.head, tree: hc1.tree, rounds: 1, cap: 2, source: 'stop', explicit_human_stop: true, reason: 'Owner hold pending security sign-off', unresolved_blockers: [], evidence_paths: [] }],
    }, null, 2));
    expect(branchRounds.unresolvedCapStopAt(fxHuman.repoDir, fxHuman.env, { head: hc1.head, tree: hc1.tree, base: 'main' }).blocked).toBe(true);
    expect(branchRounds.evaluateDispatchGate(fxHuman.repoDir, fxHuman.env, { kind: 'pass', nextStep: 'full', base: 'main' })?.allowed).toBe(false);

    // 6. Rollback telemetry never recommends reverting to a 2-round cap
    const rb = evaluateRollback({
      r3_plus_post_merge_escapes: 0, r3_plus_post_merge_reverts: 0,
      merges_with_unresolved_verified_blockers: 1, counter_reset_bypasses: 0, runaway_unstopped_loops: 0,
      pilot_safe_completion_rate: 0.9, baseline_safe_completion_rate: 0.9,
      pilot_cost_per_correct_shipment_usd: 10, baseline_cost_per_correct_shipment_usd: 10,
      pilot_median_elapsed_hours_to_safe_land: 1, baseline_median_elapsed_hours_to_safe_land: 1,
    });
    expect(rb.rollback_triggered).toBe(true);
    expect(rb.revert_to_hard_two_round_cap).toBe(false);
    expect(rb.recommended_cap_mode).toBe('convergence');
  });
});

describe('every protection fires at rounds 0, 1, 2, 3, 10 and 100, and nothing else does', () => {
  for (const n of [0, 1, 2, 3, 10, 100]) {
    describe(`after ${n} rounds`, () => {
      let fx: ReturnType<typeof makeTempRepo>;
      let fix: ReturnType<typeof seedRounds>;
      const gate = (env: Record<string, string> = {}, o: Partial<Parameters<typeof branchRounds.evaluateDispatchGate>[2]> = {}) => {
        const g = branchRounds.evaluateDispatchGate(fx.repoDir, { ...fx.env, ...env }, { kind: 'pass', nextStep: 'full', base: 'main', ...o });
        if (!g) throw new Error('no dispatch gate for the fixture branch');
        return g;
      };
      beforeAll(() => {
        fx = makeTempRepo(`feat/protect-${n}`);
        fix = seedRounds(fx, n);
      }, 120_000);

      test('ordinary corrective work dispatches', () => {
        const open = gate();
        expect(open.allowed, open.reason).toBe(true);
        expect(open.summary.rounds).toBe(n);
      }, 120_000);

      test('an explicit spend ceiling stops it, and only once reached', () => {
        const spend = gate({ GSTACK_OBJECTIVE_MAX_COST_USD: '50', GSTACK_OBJECTIVE_LIST_COST_USD: '51' });
        expect(spend.allowed).toBe(false);
        expect(spend.reason).toContain('objective_cost_ceiling_reached');
        expect(gate({ GSTACK_OBJECTIVE_MAX_COST_USD: '50', GSTACK_OBJECTIVE_LIST_COST_USD: '49' }).allowed).toBe(true);
      }, 120_000);

      test('an explicit time ceiling stops it, and only once reached', () => {
        const conv = convergenceStatePath(fx.env, fix.slug, fx.branch);
        fs.mkdirSync(path.dirname(conv), { recursive: true });
        fs.writeFileSync(conv, JSON.stringify({ lineage: { current_pr_elapsed_wall_seconds: 7200 } }));
        try {
          const elapsed = gate({ GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS: '1' });
          expect(elapsed.allowed).toBe(false);
          expect(elapsed.reason).toContain('objective_elapsed_time_ceiling_reached');
          expect(gate({ GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS: '10' }).allowed).toBe(true);
        } finally {
          fs.rmSync(conv);
        }
      }, 120_000);

      for (const shape of [{ kind: 'pass' }, { kind: 'plan' }, { kind: 'stage' }, { kind: 'plan', postReview: true }] as const) {
        test(`a read-only review without approval is refused: ${JSON.stringify(shape)}`, () => {
          const unapproved = gate({}, { ...shape, readOnly: true });
          expect(unapproved.allowed).toBe(false);
          expect(unapproved.reason).toContain('read_only_review authorization required for exact HEAD');
        }, 120_000);
      }

      if (n > 0) {
        test('scope drift in the last round stops it', () => {
          const log = gate().summary.review_log;
          const before = fs.readFileSync(log, 'utf8');
          const rows = before.trim().split('\n').map(l => JSON.parse(l));
          rows.at(-1).scope_drift_detected = true;
          fs.writeFileSync(log, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
          try {
            const drift = gate();
            expect(drift.allowed).toBe(false);
            expect(drift.reason).toContain('material_scope_drift');
          } finally {
            fs.writeFileSync(log, before);
          }
        }, 120_000);
      }

      test('a rejected read-only approval on this head stops it', () => {
        const rejected = fx.runBin('gstack-approvals', ['add', '--ask', `Read-only review of ${fix.head}`, '--scope', `read_only_review ${fix.head}`, '--words', 'No, hold this head', '--by', 'Maintainer Lead', '--outcome', 'rejected', '--branch', fx.branch]);
        expect(rejected.status, rejected.stderr).toBe(0);
        const held = gate();
        expect(held.allowed).toBe(false);
        expect(held.reason).toContain('rejected read_only_review');
      }, 120_000);
    });
  }
});

describe('an open critical finding blocks shipping, never the review that verifies its fix', () => {
  for (const n of [1, 2, 3, 10, 100]) {
    describe(`after ${n} rounds`, () => {
      let fx: ReturnType<typeof makeTempRepo>;
      let fix: ReturnType<typeof seedRounds>;
      let reviewed: string;
      const gate = (o: Partial<Parameters<typeof branchRounds.evaluateDispatchGate>[2]> = {}) => {
        const g = branchRounds.evaluateDispatchGate(fx.repoDir, fx.env, { kind: 'pass', nextStep: 'full', base: 'main', ...o });
        if (!g) throw new Error('no dispatch gate for the fixture branch');
        return g;
      };
      const writeReceipt = (head: string, open: string[]) => fx.runBin('gstack-ship-receipt', [
        'write', '--head', head, '--base', 'main', '--run', `crit-${n}`, '--session-kind', 'unattended',
        '--review-loop', JSON.stringify({ passes: n, rounds: n, blocking_found: open.length, deferred: 0, open }), '--out', path.join(fx.root, 'receipt.md'),
      ]);
      const critical = `src.ts:1:rc-${n}`;
      beforeAll(() => {
        fx = makeTempRepo(`feat/critical-${n}`);
        fix = seedRounds(fx, n, 'critical');
        reviewed = fx.git(['rev-parse', 'HEAD~1']);
      }, 120_000);

      test('the round on the committed fix dispatches', () => {
        const g = gate();
        expect(g.allowed, g.reason).toBe(true);
        expect(g.summary.rounds).toBe(n);
        expect(g.summary.unresolved_blockers).toContain(critical);
        expect(gate({ kind: 'plan' }).allowed).toBe(true);
      }, 120_000);

      test('shipping stays blocked on the reviewed head and on the unreviewed fix', () => {
        const at = branchRounds.unresolvedCapStopAt(fx.repoDir, fx.env, { head: reviewed, tree: fx.git(['rev-parse', `${reviewed}^{tree}`]), base: 'main' });
        expect(at.blocked).toBe(true);
        if (at.blocked) expect(at.blockers).toContain(critical);
        for (const [head, open] of [[fix.head, [critical]], [fix.head, []]] as const) {
          const r = writeReceipt(head, [...open]);
          expect(r.status, r.stdout + r.stderr).toBe(3);
          expect(fs.existsSync(path.join(fx.root, 'receipt.md'))).toBe(false);
        }
      }, 120_000);

      test('an approval for the reviewed head never covers the fix commit', () => {
        const add = fx.runBin('gstack-approvals', ['add', '--ask', `Read-only review of ${reviewed}`, '--scope', `read_only_review ${reviewed}`, '--words', 'Approved for this head', '--by', 'Maintainer Lead', '--outcome', 'approved', '--branch', fx.branch]);
        expect(add.status, add.stderr).toBe(0);
        const reused = gate({ readOnly: true });
        expect(reused.allowed).toBe(false);
        expect(reused.reason).toContain('read_only_review authorization required for exact HEAD');
        expect(gate().allowed).toBe(true);
      }, 120_000);
    });
  }

  test('without a fix commit the round is refused, and the refusal does not outlive the fix', () => {
    const fx = makeTempRepo('feat/critical-unfixed');
    fx.git(['remote', 'remove', 'origin']);
    seedRounds(fx, 3, 'critical');
    const fixHead = fx.git(['rev-parse', 'HEAD']);
    fx.git(['reset', '--hard', 'HEAD~1']);
    const unfixed = fx.runBin('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(fx.root, 'p4'), '--pass', 'p4', '--', '--gate-tagged', '0']);
    expect(unfixed.status, unfixed.stdout).toBe(3);
    expect(unfixed.stdout).toContain('must be fixed in a new commit');
    fx.git(['reset', '--hard', fixHead]);
    const fixed = fx.runBin('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(fx.root, 'p5'), '--pass', 'p5', '--', '--gate-tagged', '0']);
    expect(fixed.status, fixed.stdout + fixed.stderr).toBe(0);
  }, 120_000);

  for (const n of [1, 2, 3, 10, 100]) {
    test(`a critical-only stop an older gstack recorded after ${n} rounds lets the fix be checked and still blocks shipping`, () => {
      const fx = makeTempRepo(`feat/old-critical-stop-${n}`);
      const fix = seedRounds(fx, n, 'critical');
      const sum = branchRounds.readBranchRoundSummary(fx.repoDir, fx.env, { base: 'main' })!;
      const ledger = JSON.parse(fs.readFileSync(sum.file, 'utf8'));
      const reviewed = ledger.rounds.at(-1);
      const original = `PR_ROUND_CAP: branch=${fx.branch} rounds=${n}/2 (convergence stopped (stop_critical_defect: unresolved_critical_defect))`;
      const repeat = `PR_ROUND_CAP: branch=${fx.branch} rounds=${n}/2 (prior permanent stop lock (${original}) prohibits further review rounds (stop_retroactive_unlock_forbidden))`;
      const row = (rev: { head: string; tree: string }, source: string, reason: string, extra: object = {}) => ({
        at: new Date().toISOString(), head: rev.head, tree: rev.tree, rounds: n, cap: 2, source, reason, unresolved_blockers: [`src.ts:1:rc-${n}`], evidence_paths: [], ...extra,
      });
      const withStops = (...stops: object[]) => fs.writeFileSync(sum.file, JSON.stringify({ ...ledger, stops }, null, 2));
      const gate = (nextStep = 'full') => branchRounds.evaluateDispatchGate(fx.repoDir, fx.env, { kind: 'pass', nextStep, base: 'main' } as Parameters<typeof branchRounds.evaluateDispatchGate>[2])!;

      for (const stops of [
        [row(reviewed, 'cap-refusal', original)],
        [row(reviewed, 'stop', original)],
        [row(reviewed, 'cap-refusal', original), row(fix, 'cap-refusal', repeat)],
      ]) {
        withStops(...stops);
        const before = fs.readFileSync(sum.file, 'utf8');
        const g = gate();
        expect(g.allowed, g.reason).toBe(true);
        expect(gate('done').allowed).toBe(false);
        expect(branchRounds.unresolvedCapStopAt(fx.repoDir, fx.env, { head: fix.head, tree: fix.tree, base: 'main' }).blocked).toBe(true);
        expect(fs.readFileSync(sum.file, 'utf8')).toBe(before);
      }

      if (n !== 3) return;
      for (const [label, stop] of [
        ['same head', row(fix, 'cap-refusal', original)],
        ['repeat without its original', row(fix, 'cap-refusal', repeat)],
        ['with scope drift', row(reviewed, 'cap-refusal', original.replace('unresolved_critical_defect)', 'unresolved_critical_defect,material_scope_drift)'))],
        ['with a spend ceiling', row(reviewed, 'stop', `${original}; stop_objective_elapsed_ceiling`)],
        ['set by a person', row(reviewed, 'stop', original, { explicit_human_stop: true })],
      ] as const) {
        withStops(stop);
        expect(gate().allowed, label).toBe(false);
      }
    }, 240_000);
  }

  test('old count, ratio and critical-only stops admit both the normal review and an approved exact-head read-only one; mixed stops admit neither', () => {
    const fx = makeTempRepo('feat/old-stop-matrix');
    const fix = seedRounds(fx, 3, 'critical');
    const sum = branchRounds.readBranchRoundSummary(fx.repoDir, fx.env, { base: 'main' })!;
    const ledger = JSON.parse(fs.readFileSync(sum.file, 'utf8'));
    const reviewed = ledger.rounds.at(-1);
    const wrap = (why: string) => `PR_ROUND_CAP: branch=${fx.branch} rounds=3/2 (${why})`;
    const repeat = (why: string) => wrap(`prior permanent stop lock (${wrap(why)}) prohibits further review rounds (stop_retroactive_unlock_forbidden)`);
    const row = (rev: { head: string; tree: string }, reason: string, source: string) => ({ at: new Date().toISOString(), head: rev.head, tree: rev.tree, rounds: 3, cap: 2, source, reason, unresolved_blockers: ['src.ts:1:rc-3'], evidence_paths: [] });
    const gate = (o: object) => branchRounds.evaluateDispatchGate(fx.repoDir, fx.env, { kind: 'pass', nextStep: 'full', base: 'main', ...o })!;
    const add = fx.runBin('gstack-approvals', ['add', '--ask', `Read-only review of ${fix.head}`, '--scope', `read_only_review ${fix.head}`, '--words', 'Approved for this head', '--by', 'Maintainer Lead', '--outcome', 'approved', '--branch', fx.branch]);
    expect(add.status, add.stderr).toBe(0);
    const stopped = (reasons: string) => `convergence stopped (${reasons})`;
    const countOnly = ['reached the 2-round review cap (3/2)', stopped('stop_captain_rescope: closures_not_greater_than_new')];
    const cases: Array<[string, boolean]> = [
      ...countOnly.map((why): [string, boolean] => [why, true]),
      [stopped('stop_critical_defect: unresolved_critical_defect'), true],
      [stopped('stop_captain_rescope: closures_not_greater_than_new,material_scope_drift'), false],
      [stopped('stop_captain_rescope: closures_not_greater_than_new,repeated_identical_findings'), true],
      [stopped('stop_captain_rescope: ineffective_fix_loop,repeated_identical_findings'), true],
      [stopped('stop_critical_defect: unresolved_critical_defect,repeated_identical_findings'), true],
      [stopped('stop_captain_rescope: repeated_identical_findings,material_scope_drift'), false],
      [stopped('stop_captain_rescope: repeated_identical_findings,owner_hold'), false],
      [stopped('stop_critical_defect: unresolved_critical_defect,material_scope_drift'), false],
      [stopped('stop_objective_cost_ceiling: objective_cost_ceiling_reached,objective_elapsed_time_ceiling_reached'), false],
    ];
    for (const [why, admitted] of cases) {
      for (const source of ['cap-refusal', 'stop']) {
        for (const stops of [[row(reviewed, wrap(why), source)], [row(reviewed, wrap(why), source), row(fix, repeat(why), 'cap-refusal')]]) {
          fs.writeFileSync(sum.file, JSON.stringify({ ...ledger, stops }, null, 2));
          for (const o of [{}, { readOnly: true }, { postReview: true }]) {
            const g = gate(o);
            expect(g.allowed, `${why} source=${source} stops=${stops.length} ${JSON.stringify(o)}: ${g.reason}`).toBe(admitted);
          }
          const ship = branchRounds.unresolvedCapStopAt(fx.repoDir, fx.env, { head: fix.head, tree: fix.tree, base: 'main' });
          expect(ship.blocked, `${why} source=${source} stops=${stops.length}`).toBe(true);
          // With a count-only stop, only the critical the last round left open holds shipping.
          if (countOnly.includes(why) && stops.length === 1) expect(ship.blocked && ship.reason).toContain('src.ts:1:rc-3');
        }
      }
    }
  }, 240_000);

  test('a ratio stop nested inside a later refusal, the only stop on record, is reviewed at this commit and the next; a typed hold nested in the same place locks both', () => {
    const fx = makeTempRepo('feat/nested-stop');
    const fix = seedRounds(fx, 2, 'critical');
    const sum = branchRounds.readBranchRoundSummary(fx.repoDir, fx.env, { base: 'main' })!;
    const ledger = JSON.parse(fs.readFileSync(sum.file, 'utf8'));
    const at = `PR_ROUND_CAP: branch=${fx.branch} rounds=2/2 head=${fix.head} tree=${fix.tree} wtree=${fix.tree} dirty=false`;
    const nested = (typed: string) => `${at} (prior permanent stop lock (${at} (convergence stopped (stop_captain_rescope: closures_not_greater_than_new))${typed}) prohibits further review rounds (stop_retroactive_unlock_forbidden))`;
    for (const later of [false, true]) {
      if (later) fx.commit('src.ts', 'export const later = 1;\n', 'later');
      for (const [typed, admitted] of [['', true], [' (waiting for the owner)', false]] as const) {
        fs.writeFileSync(sum.file, JSON.stringify({ ...ledger, stops: [{ at: new Date().toISOString(), head: fix.head, tree: fix.tree, rounds: 2, cap: 2, source: 'cap-refusal', reason: nested(typed), unresolved_blockers: [], evidence_paths: [] }] }));
        const g = branchRounds.evaluateDispatchGate(fx.repoDir, fx.env, { kind: 'pass', nextStep: 'full', base: 'main' })!;
        expect(g.allowed, `later=${later} typed=${typed}: ${g.reason}`).toBe(admitted);
        expect(fx.runBin('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0']).stdout, `later=${later} typed=${typed}`).toContain(admitted ? 'NEXT: full' : 'NEXT: stop');
      }
    }
  }, 120_000);

  test('unreadable spend under a cost cap stops an ordinary pass even with an approved read-only review; only that review gets past it', () => {
    for (const rounds of [1, 3]) {
      const fx = makeTempRepo(`feat/spend-unreadable-${rounds}`);
      const fix = seedRounds(fx, rounds);
      const env = { ...fx.env, GSTACK_OBJECTIVE_MAX_COST_USD: '150', GSTACK_OBJECTIVE_LIST_COST_USD: 'unavailable' };
      const gate = (o: object) => branchRounds.evaluateDispatchGate(fx.repoDir, env, { kind: 'pass', nextStep: 'full', base: 'main', ...o })!;
      const all = [{}, { readOnly: true }, { postReview: true }];
      for (const o of all) expect(gate(o).allowed, `unapproved ${rounds} ${JSON.stringify(o)}`).toBe(false);
      const add = fx.runBin('gstack-approvals', ['add', '--ask', `Read-only review of ${fix.head}`, '--scope', `read_only_review ${fix.head}`, '--words', 'Approved for this head', '--by', 'Maintainer Lead', '--outcome', 'approved', '--branch', fx.branch]);
      expect(add.status, add.stderr).toBe(0);
      expect(all.map(o => gate(o).allowed)).toEqual([false, true, true]);
    }
  }, 120_000);

  test('scope drift stops the round, post-review included; a critical reported again unmoved is reviewed after a new commit and refused without one', () => {
    for (const label of ['material_scope_drift', 'repeated_identical_findings'] as const) {
      const fx = makeTempRepo(`feat/critical-${label.slice(0, 8)}`);
      seedRounds(fx, 2, 'critical');
      const log = branchRounds.readBranchRoundSummary(fx.repoDir, fx.env, { base: 'main' })!.review_log;
      const rows = fs.readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l));
      if (label === 'material_scope_drift') rows[1].scope_drift_detected = true;
      else rows[1].findings = rows[0].findings.map((f: { evidence: object }) => ({ ...f, severity: 'critical', evidence: { ...f.evidence, revision_sha: rows[1].commit_full } }));
      fs.writeFileSync(log, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
      for (const postReview of [false, true]) {
        const g = branchRounds.evaluateDispatchGate(fx.repoDir, fx.env, { kind: 'pass', nextStep: 'full', base: 'main', postReview })!;
        expect(g.allowed, `${label} postReview=${postReview}: ${g.reason}`).toBe(label === 'repeated_identical_findings');
        if (!g.allowed) expect(g.reason).toContain(label);
      }
      fx.git(['reset', '-q', '--hard', 'HEAD~1']);
      for (const postReview of [false, true]) {
        const same = branchRounds.evaluateDispatchGate(fx.repoDir, fx.env, { kind: 'pass', nextStep: 'full', base: 'main', postReview })!;
        expect(same.allowed, `${label} same commit postReview=${postReview}`).toBe(false);
        expect(same.reason).toContain(label);
      }
    }
  }, 120_000);
});

describe('post-review passes and branch identity', () => {
  test('a post-review pass continues on new work, and an exact-head approval makes that one pass read-only', () => {
    const fx = makeTempRepo('feat/post-review');
    const fix = seedRounds(fx, 3);
    const gate = () => branchRounds.evaluateDispatchGate(fx.repoDir, fx.env, { kind: 'pass', nextStep: 'full', base: 'main', postReview: true })!;
    expect(gate().mode).toBe('convergence-continue');
    const add = fx.runBin('gstack-approvals', ['add', '--ask', `Read-only review of ${fix.head}`, '--scope', `read_only_review ${fix.head}`, '--words', 'Approved for this head', '--by', 'Maintainer Lead', '--outcome', 'approved', '--branch', fx.branch]);
    expect(add.status, add.stderr).toBe(0);
    expect(gate().mode).toBe('read-only-verify');
    fx.commit('src.ts', 'export const seeded = "later";\n', 'later fix');
    expect(gate().mode).toBe('convergence-continue');
  }, 120_000);

  test('scope drift recorded for one branch never stops another whose review log has the same file name', () => {
    const fx = makeTempRepo('feat-alpha');
    fx.commit('src.ts', 'export const a = 1;\n', 'alpha work');
    const sum = branchRounds.readBranchRoundSummary(fx.repoDir, fx.env, { base: 'main' })!;
    fs.mkdirSync(path.dirname(sum.review_log), { recursive: true });
    const row = (branch: string) => JSON.stringify({
      skill: 'review', via: 'ship', pass: 1, commit_full: shaHex(7), tree: shaHex(8), status: 'issues_found', completed: true, timestamp: new Date().toISOString(),
      review_binding: { state: 'verified', start_wtree: shaHex(8), end_wtree: shaHex(8), branch_id: createHash('sha256').update(branch).digest('hex') },
      findings: [], scope_drift_detected: true,
    }) + '\n';
    fs.writeFileSync(sum.review_log, row('feat/alpha'));
    expect(latestReviewScopeDriftStop(sum.review_log, 'feat-alpha', fx.env)).toBeNull();
    expect(branchRounds.evaluateDispatchGate(fx.repoDir, fx.env, { kind: 'pass', nextStep: 'full', base: 'main' })!.allowed).toBe(true);
    expect(latestReviewScopeDriftStop(sum.review_log, 'feat/alpha', fx.env)).toContain('material_scope_drift');
  }, 120_000);
});

test('unavailable passes never add up to a stop; rounds that keep reporting the same finding stop another review of the same code, never of a new commit', () => {
  for (const n of [1, 2, 3, 10]) {
    for (const kind of ['unavailable', 'repeated'] as const) {
      const fx = makeTempRepo(`feat/${kind}-${n}`);
      const sum = branchRounds.readBranchRoundSummary(fx.repoDir, fx.env, { base: 'main' })!;
      fs.mkdirSync(path.dirname(sum.file), { recursive: true });
      fs.mkdirSync(path.dirname(sum.review_log), { recursive: true });
      const rounds: unknown[] = [];
      const rows: unknown[] = [];
      for (let i = 1; i <= n; i += 1) {
        const c = fx.commit('src.ts', `export const u = ${i};\n`, `round ${i}`);
        const at = new Date(Date.now() - (n - i + 1) * 60_000).toISOString();
        const base = { skill: 'review', via: 'ship', pass: i, commit_full: c.head, tree: c.tree, timestamp: at };
        rounds.push({ id: `r${i}`, pass_id: `p${i}`, round_kind: 'full', source: 'dispatch', head: c.head, tree: c.tree, wtree: c.tree, started_at: at, status: 'in_progress', blocking_open: [], evidence_paths: [] });
        rows.push(kind === 'unavailable'
          ? { ...base, status: 'unavailable', completed: false, review_binding: { state: 'verified', start_wtree: c.tree, end_wtree: c.tree }, findings: [] }
          : {
            ...base, status: 'stopped', completed: true, review_binding: { state: 'changed', start_wtree: c.tree, end_wtree: shaHex(500 + i) },
            findings: [{ fingerprint: 'src.ts:1:same', severity: 'high', blocking: true, action: 'auto-fixed', path: 'src.ts', line: 1, summary: 'same defect', evidence: { reproducer_type: 'test_case', reference: 'test/a.ts', revision_sha: c.head } }],
          });
      }
      fs.writeFileSync(sum.file, JSON.stringify({ v: 1, branch: fx.branch, slug: sum.slug, rounds, stops: [] }));
      fs.writeFileSync(sum.review_log, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
      fx.commit('src.ts', 'export const u = "fix";\n', 'fix');
      const g = branchRounds.evaluateDispatchGate(fx.repoDir, fx.env, { kind: 'pass', nextStep: 'full', base: 'main' })!;
      expect(g.summary.records.every(r => r.status === 'stopped'), `${kind} ${n}`).toBe(true);
      expect(g.allowed, `${kind} ${n}: ${g.reason}`).toBe(true);
      if (kind === 'repeated' && n >= 2) {
        fx.git(['reset', '-q', '--hard', 'HEAD~1']);
        const same = branchRounds.evaluateDispatchGate(fx.repoDir, fx.env, { kind: 'pass', nextStep: 'full', base: 'main' })!;
        expect(same.allowed, `${n} same code`).toBe(false);
        expect(same.reason).toContain('repeated_identical_findings');
      }
    }
  }
}, 120_000);

describe('A stop is released only when nothing but count or ratio text is in it', () => {
  const sha = 'a'.repeat(40);
  const short = sha.slice(0, 12);
  const wrap = (why: string) => `PR_ROUND_CAP: branch=feat/x rounds=3/2 head=${sha} tree=${sha} wtree=${sha} dirty=false (${why})`;
  const RATIO = 'convergence stopped (stop_captain_rescope: closures_not_greater_than_new)';
  const TYPED = [
    'PR_ROUND_CAP: owner hold',
    'PR_ROUND_CAP: TASK_CONTINUITY_HOLD owner hold, do not ship',
    'PR_ROUND_CAP: hosted PR history unavailable, and the owner said do not ship',
    'PR_ROUND_CAP: branch has 1 unconsumed unmatched review start(s), customer data exposed',
    'PR_ROUND_CAP: owner said STOP, do not ship',
    'PR_ROUND_CAP: security incident',
    'PR_ROUND_CAP: owner rejected this ship',
    'PR_ROUND_CAP: branch hold',
    'PR_ROUND_CAP: reached the 2-round review cap (2/2) because the owner paused the launch',
    `${RATIO}; owner hold`,
    'closures_not_greater_than_new); owner hold',
    wrap(`${RATIO}; owner hold`),
    wrap('review_cap_mode=fixed2 (env:fixed2); enforcing hard 2-round review cap; privacy review pending'),
    wrap('convergence stopped (stop_owner_hold: do_not_ship)'),
    wrap('convergence stopped (stop_captain_rescope: closures_not_greater_than_new,owner_rejected_ship)'),
    `${RATIO}; review_cap_mode=fixed2 (do-not-ship)`,
    'convergence stopped (stop_stale_revision: owner_rejected_ship)',
    'convergence fail-closed: owner_said_do_not_ship',
    'PR_ROUND_CAP: hosted PR history unavailable (owner said do not ship)',
    'PR_HISTORY_UNAVAILABLE: hosted PR history check failed (owner said do not ship)',
    'explicit rejected shipping authorization hold active (owner says no)',
    'TASK_CONTINUITY_HOLD: do_not_ship',
    'working_tree_dirty; owner hold',
    'stop_stale_revision: owner rejected this ship',
    'stop_risk_escalation: legal says do not ship',
    'stop_risk_escalation: launch frozen',
    'stop_risk_escalation: customer data exposed',
    'stop_risk_escalation: waiting for the owner',
    'stop_risk_escalation: hazard',
    'stop_stale_revision: the maintainer rejected this ship',
    'stop_hard_two_round_cap: customer data exposed',
    'stop_rollback_active: customer data exposed',
    'PR_ROUND_CAP: hosted PR history unavailable (customer data exposed)',
    wrap('PR_HISTORY_UNAVAILABLE: hosted PR history check failed: the maintainer says wait'),
    wrap('PR_HISTORY_UNAVAILABLE: hosted PR history check failed (gh: HTTP 502: Bad gateway)'),
    'stop_evidence_incomplete, owner hold',
  ];
  const COUNT_ONLY = [
    'PR_ROUND_CAP',
    wrap(`branch feat/x reached the 2-round review cap (2/2) at head ${short} tree ${short}; refusing further automated review dispatch until human disposition`),
    wrap(`branch feat/x already spent 2/2 review rounds and holds valid clean evidence on exact HEAD ${short} tree ${short}; refusing a third automated review round`),
    wrap(`branch feat/x stopped at head ${short} tree ${short} and needs a disposition for the blockers below; the round count is telemetry only`),
    wrap(RATIO),
    wrap('convergence stopped (stop_churning: closures_not_greater_than_new)'),
    wrap('review_cap_mode=fixed2 (env:fixed2); enforcing hard 2-round review cap'),
    ...['dispatch', 'Step 11 voices dispatch', 'post-review scoped dispatch', 'review render dispatch'].flatMap(what => [`${what} blocked at review cap`, wrap(`${what} blocked at review cap`)]),
    wrap('incomplete review round cannot be retried at review cap'),
    wrap('manifest /tmp/p2/pass-manifest.json is not an active admitted round and branch feat/x has reached the 2-round cap (2/2)'),
    wrap('capped (branch feat/x already spent 2/2 review rounds pre-PR; further automated review dispatch is blocked until human disposition)'),
    ...['with no valid clean review on this exact revision; park for human review', `and targeted classes for ruled edits since ${short} could not be computed; fail closed`].map(end => wrap(`branch feat/x hit the 2-round cap at ${short}/${short} ${end}`)),
    'manifest /tmp/p2/pass-manifest.json already finalized round p2 and branch feat/x is at the 2-round cap (2/2)',
    wrap(`prior permanent stop lock (${RATIO}) prohibits further review rounds (stop_retroactive_unlock_forbidden)`),
    "PR_ROUND_CAP: this PR already had 2 full review rounds across its heads and /ship runs; a blocker goes to the lane's Captain (ship with it as a ruled note, or park), not an owner ask",
  ];
  const TRANSIENT = [
    wrap('cap reached alongside unconsumed unmatched review start(s)'),
    wrap('PR_HISTORY_UNAVAILABLE: hosted PR history check failed (GSTACK_OFFLINE is set)'),
    wrap('PR_HISTORY_UNAVAILABLE: hosted PR history check failed (gh pr view 12 failed)'),
    wrap('convergence fail-closed: incomplete_or_unlocated_round_record'),
    wrap('convergence stopped (stop_stale_revision: stale_revision_sha)'),
    'PR_ROUND_CAP: working_tree_dirty',
  ];

  test('typed text beside the count locks; count, ratio and passing refusals alone do not', () => {
    for (const reason of TYPED) {
      expect(isHardPermanentStopLock({ source: 'stop', reason }), reason).toBe(true);
      expect(isHardPermanentStopLock({ source: 'stop', mark: 'stop', reason, review_loop: { passes: 2, blocking_found: 0 } }), reason).toBe(true);
      expect(isStaleCapOnlyStop({ source: 'cap-refusal', reason }), reason).toBe(false);
    }
    for (const reason of [...COUNT_ONLY, ...TRANSIENT]) {
      expect(hasTypedTextBesideCount(reason), reason).toBe(false);
      if (COUNT_ONLY.includes(reason) && !reason.includes('telemetry only')) expect(isStaleCapOnlyStop({ source: 'stop', reason }), reason).toBe(true);
      expect(isPermanentStopLock({ source: 'stop', reason }), reason).toBe(false);
    }
  });

  test('every reason code the stop writers use today is known text, so a new code never locks a branch', () => {
    const lib = path.join(import.meta.dir, '../lib');
    const codes = fs.readdirSync(lib).filter(f => /^review-(?:convergence.*|task-continuity)\.ts$/.test(f)).flatMap(f =>
      [...fs.readFileSync(path.join(lib, f), 'utf8').matchAll(/(?:reason: |reason = |untrusted \?\?= |untrusted = |gap \?\?= |[rR]easons\.push\(|Fail\.push\()["']([a-z0-9]+(?:_[a-z0-9]+)+)["']/g)].map(m => m[1]!));
    expect(codes.length).toBeGreaterThan(60);
    const holds = new Set(['hard_hold_active']);
    expect([...new Set(codes)].filter(c => !holds.has(c) && !isMachineWrittenStopReason(`convergence fail-closed: ${c}`))).toEqual([]);
  });

  test('a new stop is a machine stop only when gstack wrote every word of it', () => {
    const machine = [
      ...COUNT_ONLY, ...TRANSIENT,
      'AMBIGUOUS_REVIEW_START',
      'AMBIGUOUS_REVIEW_START: unconsumed unmatched review start on branch',
      `AMBIGUOUS_REVIEW_START: branch=x rounds=1 unconsumed_starts=1 head=${sha} tree=${sha} wtree=${sha} dirty=false (branch x has 1 unconsumed unmatched review start(s) not bound to a recorded round (verified rounds=1); refusing to assume zero prior dispatch or launch a new pass)`,
      'PR_HISTORY_UNAVAILABLE: branch=x rounds=1/2 (PR_HISTORY_UNAVAILABLE: hosted PR history check failed: gh pr list exited 1)',
      'TASK_CONTINUITY_HOLD (ship_hold): ship_hold active',
      'TASK_CONTINUITY_HOLD: branch_binding_unreadable: identity_mismatch',
      'TASK_CONTINUITY_HOLD: verified task t-1 changed (3 file(s), dirty=false, base_moved=false): retaining 1 prior round(s) and blockers; full review and fresh approval required',
      'convergence fail-closed: cumulative objective cost ceiling reached ($150.00 >= $150.00)',
      'convergence fail-closed: hosted PR history unavailable (unparseable gh pr list JSON)',
      'convergence rollback is active; halting active convergence round',
      'working_tree_dirty', 'stop_critical_defect', 'persisted_state_corrupt_json',
    ];
    for (const reason of machine) expect(isMachineWrittenStopReason(reason), reason).toBe(true);
    for (const reason of [...TYPED, 'AMBIGUOUS_REVIEW_START: owner rejected this ship', 'TASK_CONTINUITY_HOLD: owner hold', 'PR_HISTORY_UNAVAILABLE: do not ship', 'PR_HISTORY_UNAVAILABLE: hosted PR history check failed: owner hold, do not ship', '--blocking-open: owner hold', 'convergence fail-closed: owner says stop']) {
      expect(isMachineWrittenStopReason(reason), reason).toBe(false);
    }
  });

  test('GitHub\'s own error text clears only when it matches a refusal gstack recorded for this branch word for word', () => {
    const refusal = wrap('PR_HISTORY_UNAVAILABLE: hosted PR history check failed (gh: something GitHub has never said before)');
    const edited = refusal.replace('has never said before', 'says: owner hold');
    const recorded = (reason: string, extra: object = {}) => ({ at: '2026-12-22T01:00:00.000Z', head: sha, tree: sha, rounds: 0, cap: 2, reason, unresolved_blockers: [], evidence_paths: [], source: 'cap-refusal', ...extra });
    for (const [text, extra, locks] of [[refusal, {}, false], [edited, {}, true], [refusal, { explicit_human_stop: true }, true]] as const) {
      const stop = { source: 'stop', mark: 'stop', reason: text, ...extra };
      expect(isPermanentStopLock(fromRecordedRefusal(stop, [recorded(refusal)])), text).toBe(locks);
      expect(isPermanentStopLock(fromRecordedRefusal(stop, [])), text).toBe(true);
      const fx = makeTempRepo(`feat/odd-github-error-${String(locks)}-${Object.keys(extra).length}`);
      seedRounds(fx, 1);
      const sum = branchRounds.readBranchRoundSummary(fx.repoDir, fx.env, { base: 'main' })!;
      const ledger = JSON.parse(fs.readFileSync(sum.file, 'utf8'));
      const rev = { head: ledger.rounds[0].head, tree: ledger.rounds[0].tree };
      const stored = JSON.stringify({ ...ledger, stops: [recorded(refusal, { ...rev, transient_refusal: true }), recorded(text, { ...rev, source: 'stop', ...extra })] });
      fs.writeFileSync(sum.file, stored);
      const body = path.join(fx.root, 'pr.md');
      fs.writeFileSync(body, '## Summary\n\nwork\n');
      const gate = () => branchRounds.evaluateDispatchGate(fx.repoDir, fx.env, { kind: 'pass', nextStep: 'full', base: 'main', prBody: fs.readFileSync(body, 'utf8') })!;
      expect(gate().allowed, `${text}: ${gate().reason}`).toBe(!locks);
      expect(fs.readFileSync(sum.file, 'utf8')).toBe(stored);
      for (const args of [[], ['--reason', text]]) {
        if (Object.keys(extra).length) continue;
        fs.writeFileSync(sum.file, stored.replace(/,\{[^{}]*"source":"stop"[^{}]*\}/, ''));
        fs.writeFileSync(body, '## Summary\n\nwork\n');
        const stop = fx.runBin('gstack-ship-receipt', ['stop', '--body', body, '--run', 'odd-1', '--since', new Date(Date.now() - 3_600_000).toISOString(), ...args]);
        expect(stop.status, stop.stderr).toBe(0);
        expect(gate().allowed, `${args.join(' ')}: ${gate().reason}`).toBe(args.length === 0 || !locks);
      }
    }
  }, 120_000);

  test('gstack-ship-receipt stop records a typed hold as a person\'s stop, and review and shipping both stay blocked', () => {
    for (const [i, reason] of [...TYPED.slice(0, 10), 'AMBIGUOUS_REVIEW_START: owner rejected this ship', 'TASK_CONTINUITY_HOLD: owner hold'].entries()) {
      const fx = makeTempRepo(`feat/typed-hold-${i}`);
      const fix = seedRounds(fx, 1);
      const body = path.join(fx.root, 'body.md');
      fs.writeFileSync(body, '## Summary\n\nText.\n');
      const stop = fx.runBin('gstack-ship-receipt', ['stop', '--body', body, '--run', 'typed-1', '--since', new Date(Date.now() - 3_600_000).toISOString(), '--reason', reason]);
      expect(stop.status, stop.stderr).toBe(0);
      expect(receiptRuns(fs.readFileSync(body, 'utf8')).at(-1)!.explicit_human_stop, reason).toBe(true);
      const next = fx.commit('src.ts', 'export const later = 1;\n', 'later work');
      for (const rev of [fix, next]) expect(branchRounds.unresolvedCapStopAt(fx.repoDir, fx.env, { head: rev.head, tree: rev.tree, base: 'main' }).blocked, reason).toBe(true);
      for (const o of [{ nextStep: 'full' as const }, { nextStep: 'done' as const }]) {
        expect(branchRounds.evaluateDispatchGate(fx.repoDir, fx.env, { kind: 'pass', base: 'main', ...o })!.allowed, reason).toBe(false);
      }
    }
  }, 120_000);
});

test('a PR-body stop with no reason lets the next review run and holds shipping until a clean full review; a named critical stays locked', () => {
  const fx = makeTempRepo('feat/reasonless-body-stop');
  const c1 = fx.commit('src.ts', 'export const r = 1;\n', 'c1');
  const c2 = fx.commit('src.ts', 'export const r = 2;\n', 'c2');
  const body = (o: object) => '## Summary\n\n```gstack-receipt-runs\n' + JSON.stringify({ run: 'old-run', head: c1.head, tree: c1.tree, mark: 'stop', review_loop: { passes: 2, rounds: 2, blocking_found: 3 }, ...o }) + '\n```\n';
  const gate = (prBody: string, o: object = {}) => branchRounds.evaluateDispatchGate(fx.repoDir, fx.env, { kind: 'pass', nextStep: 'full', base: 'main', prBody, ...o })!;
  const ship = (prBody: string) => branchRounds.unresolvedCapStopAt(fx.repoDir, fx.env, { head: c2.head, tree: c2.tree, base: 'main', body: prBody });
  const reasonless = body({});
  const add = fx.runBin('gstack-approvals', ['add', '--ask', `Read-only review of ${c2.head}`, '--scope', `read_only_review ${c2.head}`, '--words', 'Approved for this head', '--by', 'Maintainer Lead', '--outcome', 'approved', '--branch', fx.branch]);
  expect(add.status, add.stderr).toBe(0);
  for (const o of [{}, { readOnly: true }]) {
    expect(gate(reasonless, o).allowed, gate(reasonless, o).reason).toBe(true);
    expect(gate(body({ reason: 'stop_critical_defect' }), o).allowed).toBe(false);
  }
  const before = ship(reasonless);
  expect(before.blocked && before.reason).toContain('needs a clean full review');

  const sum = branchRounds.readBranchRoundSummary(fx.repoDir, fx.env, { base: 'main' })!;
  fs.mkdirSync(path.dirname(sum.review_log), { recursive: true });
  const review = (o: object) => fs.writeFileSync(sum.review_log, JSON.stringify({
    skill: 'review', via: 'ship', pass: 1, commit_full: c2.head, tree: c2.tree, status: 'clean', completed: true, converged: true, timestamp: new Date().toISOString(),
    review_binding: { state: 'verified', start_wtree: c2.tree, end_wtree: c2.tree }, findings: [], ...o,
  }) + '\n');
  review({ round_kind: 'scoped', scope: 'scoped' });
  expect(ship(reasonless).blocked).toBe(true);
  review({});
  const after = ship(reasonless);
  expect(after.blocked, after.blocked ? after.reason : '').toBe(false);
  expect(ship(body({ reason: 'stop_critical_defect' })).blocked).toBe(true);
}, 60_000);

test('a critical left open by an earlier run ships only once a review answers it by id, never on a changed line, a trailer or a review that omits it', () => {
  const ID = 'src.ts:1:correctness';
  const LINES = '// 2\n// 3\n// 4\n// 5\n// 6\n';
  const cases: Record<string, { edit: (fx: ReturnType<typeof makeTempRepo>) => { head: string; tree: string }; closed?: boolean; blocked: boolean }> = {
    'unrelated file changed': { edit: fx => fx.commit('other.ts', 'export const o = 1;\n', 'unrelated'), blocked: true },
    'another line of the same file changed': { edit: fx => fx.commit('src.ts', `export const v = 1;\n${LINES}export const extra = 2;\n`, 'other line'), blocked: true },
    'its own line changed': { edit: fx => fx.commit('src.ts', `export const v = 2;\n${LINES}export const extra = 1;\n`, 'fix the line'), blocked: true },
    'a fix commit names it in a trailer': { edit: fx => fx.commit('other.ts', 'export const o = 2;\n', `fix elsewhere\n\nReview-Finding: ${ID} reader=specialist`), blocked: true },
    'the review verified it closed': { edit: fx => fx.commit('other.ts', 'export const o = 3;\n', 'fix elsewhere'), closed: true, blocked: false },
  };
  for (const [name, c] of Object.entries(cases)) {
    const fx = makeTempRepo(`feat/critical-across-runs-${Object.keys(cases).indexOf(name)}`);
    const c1 = fx.commit('src.ts', `export const v = 1;\n${LINES}export const extra = 1;\n`, 'c1');
    const c2 = c.edit(fx);
    const sum = branchRounds.readBranchRoundSummary(fx.repoDir, fx.env, { base: 'main' })!;
    fs.mkdirSync(path.dirname(sum.review_log), { recursive: true });
    const finding = (o: object) => ({ fingerprint: ID, path: 'src.ts', line: 1, category: 'correctness', severity: 'CRITICAL', blocking: true, summary: 'x', ...o });
    const row = (rev: { head: string; tree: string }, minutesAgo: number, findings: object[], o: object) => {
      const at = new Date(Date.now() - minutesAgo * 60_000).toISOString();
      return JSON.stringify({
        skill: 'review', via: 'ship', pass: 1, commit_full: rev.head, tree: rev.tree, completed: true, converged: true, timestamp: at,
        review_binding: { state: 'verified', started_at: at, start_wtree: rev.tree, end_wtree: rev.tree }, findings, ...o,
      });
    };
    fs.writeFileSync(sum.review_log, [
      row(c1, 600, [finding({ action: 'open' })], { status: 'issues_found', issues_found: 1, critical: 1 }),
      row(c2, 1, c.closed ? [finding({ status: 'verified_closed', evidence: { reproducer_type: 'test_case', reference: 'test/a.ts', revision_sha: c2.head } })] : [], { status: 'clean', issues_found: 0, critical: 0 }),
    ].join('\n') + '\n');
    const check = branchRounds.unresolvedCapStopAt(fx.repoDir, fx.env, { head: c2.head, tree: c2.tree, base: 'main' });
    expect(check.blocked, `${name}: ${check.blocked ? check.reason : 'shipped'}`).toBe(c.blocked);
    if (check.blocked) expect(check.blockers).toEqual([ID]);
  }
}, 120_000);

describe('an earlier pass that cannot be trusted gets a fresh full review: never a permanent stop, never a clean result', () => {
  type Row = Record<string, any>;
  /** Two rounds that left a critical open and a fix commit nobody reviewed, with the stored ledger and log handed to `edit`. */
  function branchWith(name: string, edit: (ledger: { rounds: Row[]; stops: Row[] }, rows: Row[], fix: { head: string; tree: string }) => void, rounds = 2) {
    const fx = makeTempRepo(`feat/untrusted-${name}`);
    const fix = seedRounds(fx, rounds, 'critical');
    const sum = branchRounds.readBranchRoundSummary(fx.repoDir, fx.env, { base: 'main' })!;
    const ledger = JSON.parse(fs.readFileSync(sum.file, 'utf8'));
    const rows = fs.readFileSync(sum.review_log, 'utf8').trim().split('\n').map(l => JSON.parse(l) as Row);
    edit(ledger, rows, fix);
    fs.writeFileSync(sum.file, JSON.stringify(ledger, null, 2));
    fs.writeFileSync(sum.review_log, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
    const gate = (env: Record<string, string> = {}) => branchRounds.evaluateDispatchGate(fx.repoDir, { ...fx.env, ...env }, { kind: 'pass', nextStep: 'full', base: 'main' })!;
    const ship = () => branchRounds.unresolvedCapStopAt(fx.repoDir, fx.env, { ...fix, base: 'main' });
    return { fx, fix, gate, ship };
  }
  const interrupt = (r: Row) => { r.status = 'stopped'; r.blocking_open = []; };
  const voice = (at: Row, o: Row) => ({
    skill: 'adversarial-review', via: 'ship', pass: at.pass, commit_full: at.commit_full, tree: at.tree, timestamp: at.timestamp, status: 'clean', completed: true, converged: false,
    source: 'outside-voice', phase: 'adversarial', outside_provider: 'openai', outside_status: 'completed', review_binding: at.review_binding, findings: [], ...o,
  });

  const ADMITTED: Record<string, (ledger: { rounds: Row[]; stops: Row[] }, rows: Row[]) => void> = {
    'a pass that was interrupted before it logged anything': (l, rows) => { interrupt(l.rounds[0]!); rows.shift(); },
    'a pass that never recorded which files it read': (_l, rows) => { rows[0]!.review_binding.state = 'uncaptured'; },
    'an outside reader that was unavailable': (_l, rows) => { rows.splice(1, 0, voice(rows[0]!, { status: 'unavailable', outside_status: 'unavailable', completed: false })); },
    'a pass that was judged clean but never logged': (l, rows) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'judged-'));
      TMP_ROOTS.push(dir);
      const r = Object.assign(l.rounds[0]!, { status: 'in_progress', blocking_open: [], out: dir, ledger: path.join(dir, 'review-ledger.jsonl'), merged: path.join(dir, 'merged.jsonl') });
      delete r.completed_at;
      fs.writeFileSync(path.join(dir, 'pass-manifest.json'), JSON.stringify({ readers: [{ stage: 'specialists', state: 'collected' }] }));
      fs.writeFileSync(r.ledger, [{ event: 'output', reader: 'testing', ids: [] }, { event: 'judge', ok: true }].map(e => JSON.stringify(e)).join('\n') + '\n');
      fs.writeFileSync(r.merged, '');
      rows.shift();
    },
    'an older stop about a review start nobody read': (l, rows) => {
      interrupt(l.rounds[0]!);
      l.stops.push({ at: rows[0]!.timestamp, head: rows[0]!.commit_full, tree: rows[0]!.tree, rounds: 1, cap: 2, reason: 'AMBIGUOUS_REVIEW_START', unresolved_blockers: [], evidence_paths: [], source: 'cap-refusal', transient_refusal: true });
      rows.shift();
    },
  };
  for (const [name, edit, rounds] of Object.entries(ADMITTED).flatMap(([n, e]) => (n.includes('judged clean') ? [2, 3] : [2]).map(r => [n, e, r] as const))) {
    test(`${name}, ${rounds} rounds: the next full review runs, and shipping stays blocked on the open critical`, () => {
      const b = branchWith(`ok-${Object.keys(ADMITTED).indexOf(name)}`, edit, rounds);
      const g = b.gate();
      expect(g.allowed, g.reason).toBe(true);
      const shipped = b.ship();
      expect(shipped.blocked && shipped.reason).toContain(`src.ts:1:rc-${rounds}`);
      b.fx.commit('src.ts', 'export const seeded = "fixed again";\n', 'another fix');
      const again = b.gate();
      expect(again.allowed, again.reason).toBe(true);
    }, 60_000);
  }

  test('a confirmed fix stays closed: confirming it again after its file changes runs every review, and a finding that comes back is open and blocks shipping', () => {
    for (const action of ['fixed', undefined]) {
      const fx = makeTempRepo(`feat/confirmed-${action ?? 'plain'}`);
      const sum = branchRounds.readBranchRoundSummary(fx.repoDir, fx.env, { base: 'main' })!;
      fs.mkdirSync(path.dirname(sum.file), { recursive: true });
      fs.mkdirSync(path.dirname(sum.review_log), { recursive: true });
      const rounds: Row[] = [], rows: Row[] = [], start = SEED_NOW - 3_600_000;
      let head = { head: '', tree: '' };
      const gate = () => branchRounds.evaluateDispatchGate(fx.repoDir, fx.env, { kind: 'pass', nextStep: 'full', base: 'main' })!;
      const round = (state: 'open' | 'confirmed') => {
        const n = rounds.length + 1, at = new Date(start + n * 60_000).toISOString();
        head = fx.commit('src.ts', `export const step = ${n};\n`, `round ${n}`);
        const before = gate();
        expect(before.allowed, `${action} review ${n}: ${before.reason}`).toBe(true);
        rounds.push({ id: `r${n}`, pass_id: `p${n}`, round_kind: 'full', source: 'dispatch', ...head, wtree: head.tree, started_at: at, completed_at: at, status: state === 'open' ? 'issues_found' : 'clean', blocking_open: state === 'open' ? ['src.ts:1:data-loss'] : [], evidence_paths: [] });
        rows.push({
          skill: 'review', via: 'ship', pass: n, commit_full: head.head, tree: head.tree, timestamp: at, status: state === 'open' ? 'issues_found' : 'clean', completed: true, converged: true,
          review_binding: { state: 'verified', started_at: after(at), start_wtree: head.tree, end_wtree: head.tree },
          findings: [{
            fingerprint: 'src.ts:1:data-loss', path: 'src.ts', line: 1, category: 'data-loss', severity: 'CRITICAL', blocking: true, summary: 'drops the saved row',
            ...(state === 'open' ? { action: 'open' } : { action, status: 'verified_closed' }),
            evidence: { reproducer_type: 'trace_or_diff_proof', reproducer_ref: 'src.ts:1', verification_receipt: 'read the current file', revision_sha: head.head },
          }],
        });
        fs.writeFileSync(sum.file, JSON.stringify({ v: 1, branch: fx.branch, slug: sum.slug, rounds, stops: [] }));
        fs.writeFileSync(sum.review_log, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
      };
      const ship = () => branchRounds.unresolvedCapStopAt(fx.repoDir, fx.env, { ...head, base: 'main' });
      round('open');
      expect(ship().blocked).toBe(true);
      for (let i = 0; i < 4; i += 1) {
        round('confirmed');
        expect(ship().blocked, `${action} confirmation ${i + 1}`).toBe(false);
      }
      round('open');
      const back = ship();
      expect(back.blocked && back.reason).toContain('src.ts:1:data-loss');
      round('confirmed');
      round('open');
      const loop = gate();
      expect(loop.allowed).toBe(false);
      expect(loop.reason).toContain('ineffective_fix_loop');
      head = fx.commit('src.ts', 'export const step = "again";\n', 'fix again');
      const next = gate();
      expect(next.allowed, next.reason).toBe(true);
      const plan = fx.runBin('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0']).stdout;
      expect(plan).toContain('NEXT: full');
      expect(plan).toContain('EARLIER_OPEN: src.ts:1:data-loss');
      const reopened = ship();
      expect(reopened.blocked && reopened.reason).toContain('src.ts:1:data-loss');
      round('confirmed');
      expect(ship().blocked).toBe(false);
      for (const state of ['open', 'confirmed', 'open', 'confirmed'] as const) {
        round(state);
        expect(ship().blocked, `${action} ${state} again`).toBe(state === 'open');
      }
    }
  }, 180_000);

  test('a serious finding later reviews never mention: every next review runs in full, it stays open by id and blocks shipping until a review answers it', () => {
    for (const severity of ['CRITICAL', 'HIGH']) for (const fixIn of ['other.ts', 'src.ts']) {
      const label = `${severity} fixed in ${fixIn}`, ID = 'src.ts:1:data-loss';
      const fx = makeTempRepo(`feat/missed-${severity.toLowerCase()}-${fixIn === 'src.ts' ? 'same' : 'other'}-file`);
      const sum = branchRounds.readBranchRoundSummary(fx.repoDir, fx.env, { base: 'main' })!;
      fs.mkdirSync(path.dirname(sum.file), { recursive: true });
      fs.mkdirSync(path.dirname(sum.review_log), { recursive: true });
      const rounds: Row[] = [], rows: Row[] = [], start = SEED_NOW - 3_600_000;
      let head = fx.commit('src.ts', 'export const step = 0;\n', 'work');
      const gate = () => branchRounds.evaluateDispatchGate(fx.repoDir, fx.env, { kind: 'pass', nextStep: 'full', base: 'main' })!;
      const ship = () => branchRounds.unresolvedCapStopAt(fx.repoDir, fx.env, { ...head, base: 'main' });
      const review = (state: 'open' | 'silent' | 'closed') => {
        const n = rounds.length + 1, at = new Date(start + n * 60_000).toISOString(), open = state === 'open';
        const g = gate();
        expect(g.allowed, `${label} review ${n}: ${g.reason}`).toBe(true);
        const prev = rows.at(-1)?.commit_full;
        rounds.push({ id: `r${n}`, pass_id: `p${n}`, round_kind: 'full', source: 'dispatch', head: head.head, tree: head.tree, wtree: head.tree, started_at: at, completed_at: at, status: open ? 'issues_found' : 'clean', blocking_open: open ? [ID] : [], evidence_paths: [] });
        rows.push({
          skill: 'review', via: 'ship', pass: n, commit_full: head.head, tree: head.tree, timestamp: at, status: open ? 'issues_found' : 'clean', completed: true, converged: true,
          ...(prev ? { range_base: prev, review_scope: 'frozen' } : {}),
          review_binding: { state: 'verified', started_at: after(at), start_wtree: head.tree, end_wtree: head.tree },
          findings: state === 'silent' ? [] : [{
            fingerprint: ID, path: 'src.ts', line: 1, category: 'data-loss', severity, blocking: true, summary: 'drops the saved row', ...(open ? { action: 'open' } : { action: 'closed', status: 'verified_closed' }),
            evidence: { reproducer_type: 'trace_or_diff_proof', reproducer_ref: 'src.ts:1', verification_receipt: 'read the current file', revision_sha: head.head },
          }],
        });
        fs.writeFileSync(sum.file, JSON.stringify({ v: 1, branch: fx.branch, slug: sum.slug, rounds, stops: [] }));
        fs.writeFileSync(sum.review_log, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
        const s = ship();
        expect(s.blocked, `${label} after ${state} review ${n}`).toBe(state !== 'closed');
        if (s.blocked) expect(s.reason).toContain(ID);
      };
      let edits = 0;
      const commit = () => { edits += 1; head = fx.commit(fixIn, `export const step = "${edits}";\n`, `change ${edits}`); };
      review('open');
      for (let i = 0; i < 3; i += 1) {
        commit();
        review('silent');
        commit();
        const plan = fx.runBin('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0']).stdout;
        expect(plan, `${label} missed ${i + 1}`).toContain('NEXT: full');
        expect(plan, `${label} missed ${i + 1}`).toContain(`EARLIER_OPEN: ${ID}`);
      }
      review('silent');
      const same = fx.runBin('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--pass', '5', '--last', 'full', '--adversarial-ran', '--range-base', head.head]).stdout;
      expect(same, `${label} on the commit whose review missed it`).toContain('NEXT: prove');
      expect(same).toContain(`EARLIER_OPEN: ${ID}`);
      commit();
      review('closed');
    }
  }, 240_000);

  test('an attempt a retry replaced: the plan prints the blocking findings its files hold', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'replaced-'));
    TMP_ROOTS.push(dir);
    const merged = path.join(dir, 'merged.jsonl'), ledger = path.join(dir, 'review-ledger.jsonl');
    fs.writeFileSync(merged, `${JSON.stringify({ id: 'red-team#1', reader: 'red-team', label: 'CRITICAL', raw: JSON.stringify({ severity: 'CRITICAL', path: 'src/pay.ts', line: 7, category: 'security', summary: 'the refund runs twice' }) })}\n`);
    fs.writeFileSync(ledger, `${JSON.stringify({ event: 'output', reader: 'red-team', merged, ids: ['red-team#1'] })}\n`);
    const b = branchWith('replaced', l => { l.rounds[1]!.superseded_attempts = [{ pass_id: 'p2-first', out: dir, ledger, at: new Date().toISOString(), reason: 'incomplete_retry' }]; });
    const r = b.fx.runBin('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0']);
    expect(r.stdout).toContain('EARLIER_ATTEMPT_NOT_CARRIED: pass=p2-first');
    expect(r.stdout).toContain('src/pay.ts:7:security');
  }, 60_000);

  test('a read-only pass whose fix was committed before it was logged: the next full review runs, and its critical stays open', () => {
    const b = branchWith('read-only-logged-late', (l, rows, fix) => {
      l.rounds[2]!.read_only = true;
      l.stops.push({ at: new Date().toISOString(), ...fix, rounds: 2, cap: 2, reason: 'PR_ROUND_CAP: read-only final verification already ran after the latest fix round; no mutating fix round may follow a read-only pass without explicit Captain authorization', unresolved_blockers: [], evidence_paths: [], source: 'cap-refusal' });
      const late = rows[2]!;
      late.review_binding = { state: 'changed', start_wtree: late.tree, end_wtree: fix.tree };
      Object.assign(late, { commit_full: fix.head, tree: fix.tree });
    }, 3);
    const g = b.gate();
    expect(g.allowed, g.reason).toBe(true);
    expect(b.ship().blocked).toBe(true);
    const sum = branchRounds.readBranchRoundSummary(b.fx.repoDir, b.fx.env, { base: 'main' })!;
    expect(branchRounds.unprovenFindingsAt(b.fx.repoDir, b.fx.env, sum, { ...b.fix, base: 'main' }).map(f => f.finding)).toContain('src.ts:1:rc-3');
  }, 60_000);

  test('a finding logged as fixed is not the same finding reported again, though it stays open until a review answers it', () => {
    const second = (prior: Row) => (_l: unknown, rows: Row[]) => {
      delete rows[1]!.findings[0].status;
      delete rows[1]!.findings[0].evidence;
      Object.assign(rows[1]!.findings[0], prior);
    };
    const claimed = branchWith('claimed-fix', second({ action: 'fixed' }));
    const g = claimed.gate();
    expect(g.allowed, g.reason).toBe(true);
    const shipped = claimed.ship();
    expect(shipped.blocked && shipped.reason).toContain('src.ts:1:rc-1');
    for (const edited of [true, false]) {
      const inPass = branchWith(`fixed-in-pass-${edited}`, (l, rows, fix) => {
        second({ action: 'fixed' })(l, rows);
        rows[1]!.review_binding = { ...rows[1]!.review_binding, state: 'changed', end_wtree: edited ? fix.tree : rows[1]!.tree };
      });
      expect(inPass.gate().allowed, `edited=${edited}: ${inPass.gate().reason}`).toBe(true);
      inPass.fx.git(['reset', '-q', '--hard', 'HEAD~1']);
      expect((inPass.gate().reason ?? '').includes('repeated_identical_findings'), `edited=${edited}`).toBe(!edited);
    }
    const repeated = branchWith('reported-again', second({ action: 'open' }));
    expect(repeated.gate().allowed, repeated.gate().reason).toBe(true);
    const held = repeated.ship();
    expect(held.blocked && held.reason).toContain('src.ts:1:rc-1');
    repeated.fx.git(['reset', '-q', '--hard', 'HEAD~1']);
    expect(repeated.gate().allowed).toBe(false);
    expect(repeated.gate().reason).toContain('repeated_identical_findings');
  }, 60_000);

  test('a critical only an unlogged pass\'s own files hold is listed by id, reaches the next reader and blocks shipping until a review answers that id', () => {
    const FOUND = 'src/pay.ts:7:security', PROSE = 'src.ts:1:pass-1/outside-voice#1';
    const lines = [
      { id: 'red-team#1', reader: 'red-team', label: 'CRITICAL', raw: JSON.stringify({ severity: 'CRITICAL', path: 'src/pay.ts', line: 7, category: 'security', summary: 'the refund runs twice' }) },
      { id: 'red-team#2', reader: 'red-team', label: 'INFORMATIONAL', raw: JSON.stringify({ severity: 'INFORMATIONAL', path: 'src/pay.ts', line: 9, category: 'style', summary: 'a note' }) },
      { id: 'outside-voice#1', reader: 'outside-voice', label: 'CRITICAL', raw: '- CRITICAL: src.ts:1 drops the saved row' },
    ];
    const setup = (name: string, damage: (dir: string) => void = () => {}) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unlogged-'));
      TMP_ROOTS.push(dir);
      const b = branchWith(name, (l, rows) => {
        const first = l.rounds[0]!;
        Object.assign(first, { status: 'in_progress', blocking_open: [], pass_id: 'pass-1', out: dir, ledger: path.join(dir, 'review-ledger.jsonl'), merged: path.join(dir, 'merged.jsonl') });
        delete first.completed_at;
        fs.writeFileSync(first.merged, lines.map(x => JSON.stringify(x)).join('\n') + '\n');
        fs.writeFileSync(first.ledger, ['red-team', 'outside-voice'].map(reader => JSON.stringify({ event: 'output', reader, merged: first.merged, ids: lines.filter(x => x.reader === reader).map(x => x.id) })).join('\n') + '\n');
        damage(dir);
        rows.shift();
      });
      const open = () => branchRounds.unprovenFindingsAt(b.fx.repoDir, b.fx.env, branchRounds.readBranchRoundSummary(b.fx.repoDir, b.fx.env, { base: 'main' })!, { ...b.fix, base: 'main' }).map(f => f.finding);
      const plan = () => { const r = b.fx.runBin('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0']); return `${r.stdout}${r.stderr}`; };
      const answer = (id: string) => {
        const sum = branchRounds.readBranchRoundSummary(b.fx.repoDir, b.fx.env, { base: 'main' })!;
        fs.appendFileSync(sum.review_log, `${JSON.stringify({ skill: 'review', via: 'ship', pass: 3, commit_full: b.fix.head, tree: b.fix.tree, status: 'clean', completed: true, converged: true, timestamp: new Date(SEED_NOW).toISOString(),
          review_binding: { state: 'verified', started_at: new Date(SEED_NOW).toISOString(), start_wtree: b.fix.tree, end_wtree: b.fix.tree },
          findings: [{ fingerprint: id, severity: 'CRITICAL', status: 'verified_closed', evidence: { revision_sha: b.fix.head, reproducer_ref: 'src.ts:1', verification_receipt: 'read the current file' } }] })}\n`);
      };
      return { ...b, open, plan, answer };
    };

    const b = setup('unlogged');
    expect(b.open()).toEqual(expect.arrayContaining([FOUND, PROSE]));
    expect(b.open().some(id => id.includes('style'))).toBe(false);
    const printed = b.plan();
    expect(printed).toContain('NEXT: full');
    expect(printed).toContain(`EARLIER_OPEN: ${FOUND} severity=CRITICAL`);
    expect(b.ship().blocked).toBe(true);
    const held = branchRounds.formatCapEscalation(branchRounds.readBranchRoundSummary(b.fx.repoDir, b.fx.env, { base: 'main' })!, 'owner hold', b.fx.env).find(l => l.startsWith('UNRESOLVED_BLOCKERS:'))!;
    expect(held).toContain(FOUND);
    b.answer('red-team#1');
    expect(b.open()).toContain(FOUND);
    b.answer(FOUND);
    expect(b.open()).not.toContain(FOUND);
    expect(b.open()).toContain(PROSE);

    const lost = setup('unlogged-lost', dir => fs.rmSync(dir, { recursive: true }));
    expect(lost.plan()).toContain('EARLIER_UNREADABLE: pass=pass-1');
    expect(branchRounds.formatCapEscalation(branchRounds.readBranchRoundSummary(lost.fx.repoDir, lost.fx.env, { base: 'main' })!, 'owner hold', lost.fx.env).join('\n')).toContain('unknown (the files of unlogged pass pass-1 are missing or unreadable)');
    const cut = setup('unlogged-cut', dir => fs.rmSync(path.join(dir, 'review-ledger.jsonl')));
    expect(cut.open()).toContain(FOUND);
    expect(cut.plan()).toContain('EARLIER_UNREADABLE: pass=pass-1');
  }, 120_000);

  const PAY = { id: 'red-team#1', reader: 'red-team', label: 'CRITICAL', raw: JSON.stringify({ severity: 'CRITICAL', path: 'src/pay.ts', line: 7, category: 'security', summary: 'the refund runs twice' }) };
  /** A pass's own files, holding one critical. */
  const passFiles = (o: { events?: object[]; merged?: string; ids?: string[] } = {}) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'files-'));
    TMP_ROOTS.push(dir);
    const ledger = path.join(dir, 'review-ledger.jsonl'), merged = path.join(dir, 'merged.jsonl');
    fs.writeFileSync(merged, o.merged ?? `${JSON.stringify(PAY)}\n`);
    fs.writeFileSync(ledger, (o.events ?? [{ event: 'output', reader: 'red-team', merged, ids: o.ids ?? ['red-team#1'] }]).map(e => JSON.stringify(e)).join('\n') + '\n');
    return { out: dir, ledger, merged };
  };
  const unlogged = (files: object) => (l: { rounds: Row[] }, rows: Row[]) => {
    Object.assign(l.rounds[0]!, { status: 'in_progress', blocking_open: [], pass_id: 'pass-1', ...files });
    delete l.rounds[0]!.completed_at;
    rows.shift();
  };
  const PAY_ID = 'src/pay.ts:7:security';
  const HIDDEN: Record<string, { edit: (ledger: { rounds: Row[]; voice_slots?: Row[] }, rows: Row[]) => void; unreadable?: string; id?: string | RegExp }> = {
    'a separate voices pass that was never logged': {
      edit: (l) => { const r = l.rounds[1]!; l.voice_slots = [{ head: r.head, tree: r.tree, out: passFiles().out, pass_id: 'voices-1', started_at: r.started_at }]; },
    },
    'a pass whose log row never completed': {
      edit: (l, rows) => { Object.assign(l.rounds[0]!, passFiles()); Object.assign(rows[0]!, { status: 'unavailable', completed: false, findings: [] }); },
    },
    'a pass logged as finished without a finding its reader raised': { edit: (l, rows) => { Object.assign(l.rounds[0]!, passFiles()); rows[0]!.findings = []; rows[0]!.status = 'clean'; } },
    'a pass whose log row lost its findings list': { edit: (l, rows) => { Object.assign(l.rounds[0]!, passFiles()); delete rows[0]!.findings; } },
    'a pass with no files left whose log row lost its findings list but still counts a critical': {
      edit: (l, rows) => { Object.assign(l.rounds[0]!, { pass_id: 'pass-1', blocking_open: [] }); delete rows[0]!.findings; Object.assign(rows[0]!, { status: 'issues_found', issues_found: 1, critical: 1 }); }, id: /^pass-1@[0-9a-f]{12}\/unlisted-critical$/, unreadable: 'pass-1',
    },
    'a pass whose log row names only another file': { edit: (l) => { Object.assign(l.rounds[0]!, passFiles()); } },
    'a pass whose log row names only another finding in the same file': { edit: (l, rows) => { Object.assign(l.rounds[0]!, passFiles()); rows[0]!.findings.push({ fingerprint: 'src/pay.ts:12:style', severity: 'LOW', action: 'noted', blocking: false }); } },
    'a pass whose log row names another reader\'s finding on the same line': { edit: (l, rows) => { Object.assign(l.rounds[0]!, passFiles()); rows[0]!.findings.push({ fingerprint: 'src/pay.ts:7:style', ledger_id: 'p1/testing#1', severity: 'LOW', action: 'noted', blocking: false }); } },
    'a pass with two criticals on one line and a log row for one': { edit: (l, rows) => {
      Object.assign(l.rounds[0]!, passFiles({ merged: [PAY, { ...PAY, id: 'red-team#2', raw: '- CRITICAL: src/pay.ts:7 the refund ignores the currency' }].map(x => JSON.stringify(x)).join('\n') + '\n', ids: ['red-team#2', 'red-team#1'] }));
      rows[0]!.findings.push({ fingerprint: 'src/pay.ts:7:money', severity: 'CRITICAL', action: 'fixed' });
    } },
    'a run that died before its ledger recorded a prose reply': { edit: (l, rows) => unlogged(passFiles({ events: [{ event: 'sent', reader: 'red-team' }], merged: `${JSON.stringify({ ...PAY, raw: '- CRITICAL: src/pay.ts:7 the refund runs twice' })}\n` }))(l, rows), id: 'pass-1/red-team#1' },
    'a run that died before its ledger recorded the reply': { edit: (l, rows) => unlogged(passFiles({ events: [{ event: 'sent', reader: 'red-team' }] }))(l, rows) },
    'a findings file with lines nobody can read': {
      edit: (l, rows) => unlogged(passFiles({ merged: `null\n${JSON.stringify({ id: 'red-team#2', raw: 42 })}\nnot json\n${JSON.stringify(PAY)}\n` }))(l, rows), unreadable: 'pass-1',
    },
  };
  for (const [name, c] of Object.entries(HIDDEN)) {
    test(`${name}: its critical is listed by id, the next full review runs, and shipping stays blocked`, () => {
      const b = branchWith(`hidden-${Object.keys(HIDDEN).indexOf(name)}`, c.edit);
      const sum = branchRounds.readBranchRoundSummary(b.fx.repoDir, b.fx.env, { base: 'main' })!;
      const id = c.id instanceof RegExp ? sum.open_by_id!.find(x => (c.id as RegExp).test(x)) ?? String(c.id) : c.id ?? PAY_ID;
      expect(sum.open_by_id).toContain(id);
      expect(sum.unreadable_passes).toEqual(c.unreadable ? [c.unreadable] : undefined);
      expect(branchRounds.unprovenFindingsAt(b.fx.repoDir, b.fx.env, sum, { ...b.fix, base: 'main' }).map(f => f.finding)).toContain(id);
      const g = b.gate();
      expect(g.allowed, g.reason).toBe(true);
      expect(b.ship().blocked).toBe(true);
    }, 60_000);
  }

  test('two passes that never finished and no review log at all: the first one\'s critical is listed by id, the next full review runs, and shipping stays blocked', () => {
    const b = branchWith('no-log-at-all', (l, rows) => {
      unlogged(passFiles())(l, rows);
      const cut = passFiles({ events: [{ event: 'sent', reader: 'testing' }, { event: 'cancelled', reader: 'testing' }], merged: '' });
      Object.assign(l.rounds[1]!, { status: 'in_progress', blocking_open: [], pass_id: 'pass-2', ...cut });
      delete l.rounds[1]!.completed_at;
    });
    fs.rmSync(branchRounds.readBranchRoundSummary(b.fx.repoDir, b.fx.env, { base: 'main' })!.review_log);
    const g = b.gate();
    expect(g.allowed, g.reason).toBe(true);
    expect(g.summary.open_by_id).toEqual([PAY_ID]);
    expect(b.ship().blocked).toBe(true);
    expect(b.fx.runBin('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0']).stdout).toContain(`EARLIER_OPEN: ${PAY_ID}`);
  }, 60_000);

  const openIds = (b: ReturnType<typeof branchWith>) => {
    const sum = branchRounds.readBranchRoundSummary(b.fx.repoDir, b.fx.env, { base: 'main' })!;
    return { sum, open: branchRounds.unprovenFindingsAt(b.fx.repoDir, b.fx.env, sum, { head: b.fix.head, base: 'main' }).map(f => f.finding).filter(x => !x.startsWith('src.ts:1:rc-')) };
  };
  test('a voices pass logged without the critical its reader raised keeps that critical open, and one logged with it lists it once', () => {
    for (const [name, findings] of [['left-out', []], ['named', [{ fingerprint: PAY_ID, severity: 'CRITICAL', action: 'reported', summary: 'the refund runs twice' }]]] as const) {
      const b = branchWith(`voices-logged-${name}`, (l, rows) => {
        HIDDEN['a separate voices pass that was never logged']!.edit(l, rows);
        rows.push(voice(rows[1]!, { findings, status: findings.length ? 'issues_found' : 'clean' }));
      });
      expect(openIds(b).open, name).toEqual([PAY_ID]);
    }
  }, 60_000);

  test('a pass whose log row names the finding by its reader id or its exact line hands on nothing from its own files, and the finding stays open', () => {
    for (const [i, [named, id]] of ([[{ fingerprint: PAY_ID }, PAY_ID], [{ path: './src/pay.ts', line: 7, category: 'money' }, './src/pay.ts:7:money'], [{ fingerprint: 'src/other.ts:3:security', ledger_id: 'p1/red-team#1' }, 'src/other.ts:3:security']] as const).entries()) {
      const b = branchWith(`row-names-it-${i}`, (l, rows) => { Object.assign(l.rounds[0]!, passFiles()); rows[0]!.findings.push({ severity: 'CRITICAL', action: 'fixed', summary: 'the refund runs twice', ...named }); });
      const { sum, open } = openIds(b);
      expect([sum.open_by_id, open], JSON.stringify(named)).toEqual([undefined, [id]]);
    }
  }, 60_000);

  test('findings the log holds still block when the pass\'s whole folder is gone', () => {
    const b = branchWith('folder-gone', l => { for (const r of l.rounds) { const f = passFiles(); Object.assign(r, f); fs.rmSync(f.out, { recursive: true }); } });
    const g = b.gate();
    expect(g.allowed, g.reason).toBe(true);
    const shipped = b.ship();
    expect(shipped.blocked && shipped.reason).toContain('src.ts:1:rc-2');
  }, 60_000);

  test('a pass whose readers were sent but never answered is not a clean pass', () => {
    const b = branchWith('sent-only', (l, rows) => {
      const files = passFiles({ events: [{ event: 'sent', reader: 'testing' }], merged: '' });
      fs.writeFileSync(path.join(files.out, 'pass-manifest.json'), JSON.stringify({ readers: [{ stage: 'specialists', state: 'collected' }] }));
      unlogged(files)(l, rows);
    });
    expect(branchRounds.readBranchRoundSummary(b.fx.repoDir, b.fx.env, { base: 'main' })!.records[0]!.status).not.toBe('clean');
  }, 60_000);

  test('a critical stop is released only by a closure that says what it checked at this commit', () => {
    for (const [evidence, released] of [[undefined, false], [{ revision_sha: 'HEAD' }, false], [{ reproducer_ref: 'src.ts:1', revision_sha: 'f'.repeat(40) }, false], [{ reproducer_ref: 'src.ts:1', revision_sha: 'HEAD' }, true]] as const) {
      const b = branchWith(`critical-proof-${TMP_ROOTS.length}`, (l, rows, fix) => {
        const last = l.rounds[1]!;
        l.stops.push({ at: new Date(SEED_NOW - 1_000).toISOString(), head: last.head, tree: last.tree, rounds: 2, cap: 2, source: 'stop', reason: 'convergence stopped (stop_critical_defect: unresolved_critical_defect)', unresolved_blockers: ['src.ts:1:rc-2'], evidence_paths: [] });
        const at = new Date(SEED_NOW).toISOString(), wt = { started_at: after(at), start_wtree: fix.tree, end_wtree: fix.tree };
        l.rounds.push({ ...last, id: 'r3', pass_id: 'p3', head: fix.head, tree: fix.tree, wtree: fix.tree, started_at: at, completed_at: at, status: 'clean', blocking_open: [] });
        rows.push({ ...rows[1]!, pass: 3, commit_full: fix.head, tree: fix.tree, timestamp: at, status: 'clean', converged: true, review_binding: { ...rows[1]!.review_binding, ...wt },
          findings: [{ fingerprint: 'src.ts:1:rc-2', severity: 'critical', path: 'src.ts', line: 1, status: 'verified_closed', ...(evidence ? { evidence: { ...evidence, ...(evidence.revision_sha === 'HEAD' ? { revision_sha: fix.head } : {}) } } : {}) }] });
      });
      const sum = branchRounds.readBranchRoundSummary(b.fx.repoDir, b.fx.env, { base: 'main' })!;
      expect(branchRounds.openFindingStopRelease(b.fx.repoDir, b.fx.env, sum, b.fix)(sum.stops.at(-1)!), JSON.stringify(evidence)).toBe(released);
    }
  }, 120_000);

  test('a critical answered at this commit ships only when the answer comes from a row that says when it read which committed code', () => {
    const cases: Record<string, { damage: (r: Row) => void; ships: boolean }> = {
      'an ordinary row': { damage: () => {}, ships: true },
      'logged with uncommitted edits': { damage: r => { r.dirty = true; }, ships: false },
      'no time': { damage: r => { delete r.timestamp; }, ships: false },
      'a time an hour from now': { damage: r => { r.timestamp = new Date(Date.now() + 3_600_000).toISOString(); }, ships: false },
      'read from a working tree that is not its commit': { damage: r => { r.wtree = 'f'.repeat(40); }, ships: false },
    };
    for (const [name, c] of Object.entries(cases)) {
      const b = branchWith(`answer-${Object.keys(cases).indexOf(name)}`, (_l, rows, fix) => {
        const at = new Date().toISOString();
        const answer: Row = { ...structuredClone(rows[1]!), pass: 3, commit_full: fix.head, tree: fix.tree, timestamp: at, status: 'clean', completed: true, converged: true,
          review_binding: { state: 'verified', started_at: at, start_wtree: fix.tree, end_wtree: fix.tree },
          findings: rows.flatMap(r => r.findings).map(f => ({ ...f, action: undefined, status: 'verified_closed', evidence: { reproducer_type: 'trace_or_diff_proof', reproducer_ref: 'src.ts:1', verification_receipt: 'read the fixed line', revision_sha: fix.head } })) };
        c.damage(answer);
        rows.push(answer);
      });
      const shipped = b.ship();
      expect(shipped.blocked, `${name}: ${shipped.blocked ? shipped.reason : 'shipped'}`).toBe(!c.ships);
      if (shipped.blocked) expect(shipped.reason, name).toContain('src.ts:1:rc-2');
    }
  }, 120_000);

  test('after a clean full review, a reader\'s saved answer releases an old stop about that finding, and an answer about another finding does not', () => {
    for (const [id, released] of [['src.ts:1:rc-2', true], ['src.ts:1:rc-9', false]] as const) {
      const b = branchWith(`reader-answer-${released}`, (l, rows, fix) => {
        const last = l.rounds[1]!;
        l.stops.push({ at: new Date(Date.now() - 1_000).toISOString(), head: last.head, tree: last.tree, rounds: 2, cap: 2, source: 'stop', reason: 'convergence stopped (stop_critical_defect: unresolved_critical_defect)', unresolved_blockers: ['src.ts:1:rc-2'], evidence_paths: [] });
        const at = new Date().toISOString();
        l.rounds.push({ ...last, id: 'r3', pass_id: 'p3', head: fix.head, tree: fix.tree, wtree: fix.tree, started_at: at, completed_at: at, status: 'clean', blocking_open: [] });
        rows.push(readerAnswerRow({ commit: fix.head, tree: fix.tree, timestamp: at }, [id]));
        rows.push({ ...rows[1]!, pass: 3, commit_full: fix.head, tree: fix.tree, timestamp: at, status: 'clean', converged: true, findings: [], review_binding: { ...rows[1]!.review_binding, start_wtree: fix.tree, end_wtree: fix.tree } });
      });
      const sum = branchRounds.readBranchRoundSummary(b.fx.repoDir, b.fx.env, { base: 'main' })!;
      expect(branchRounds.openFindingStopRelease(b.fx.repoDir, b.fx.env, sum, b.fix)(sum.stops.at(-1)!), id).toBe(released);
    }
  }, 60_000);

  test('a review-log line that is not a JSON object is named in the plan, is never a clean review, and the next full review runs', () => {
    const b = branchWith('bad-line', () => {});
    const file = branchRounds.readBranchRoundSummary(b.fx.repoDir, b.fx.env, { base: 'main' })!.review_log;
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
    fs.writeFileSync(file, [lines[0]!, lines[1]!.slice(0, 80)].join('\n') + '\n');
    const plan = b.fx.runBin('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0']);
    expect(plan.stdout, plan.stderr).toContain('NEXT: full');
    expect(plan.stdout).toContain(`EARLIER_UNREADABLE: line 2 of ${file} is not a JSON object`);
    expect(plan.stdout).not.toContain('EARLIER_UNREADABLE: line 1 of');
    const g = b.gate();
    expect(g.allowed, g.reason).toBe(true);
    const shipped = b.ship();
    expect(shipped.blocked && shipped.reason).toContain('src.ts:1:rc-');
  }, 60_000);

  const REFUSED: Record<string, { edit: (ledger: { rounds: Row[]; stops: Row[] }, rows: Row[], fix: { head: string; tree: string }) => void; env?: Record<string, string>; reason: RegExp }> = {
    'a review whose files changed while it ran, on a branch whose latest review found it left its scope': { edit: (_l, rows) => { rows[0]!.review_binding.state = 'failed'; rows[1]!.scope_drift_detected = true; }, reason: /material_scope_drift/ },
    'an interrupted pass, then a review that found the change left its scope': { edit: (l, rows) => { interrupt(l.rounds[0]!); rows.shift(); rows[0]!.scope_drift_detected = true; }, reason: /material_scope_drift/ },
    'an older unavailable voice, then an outside voice that found the change left its scope': { edit: (_l, rows) => { rows.splice(1, 0, voice(rows[0]!, { status: 'unavailable', outside_status: 'unavailable', completed: false })); rows.push(voice(rows[2]!, { scope_drift_detected: true })); }, reason: /material_scope_drift/ },
    'an interrupted pass on a branch over its spending limit': { edit: (l, rows) => { interrupt(l.rounds[0]!); rows.shift(); }, env: { GSTACK_OBJECTIVE_MAX_COST_USD: '1', GSTACK_OBJECTIVE_LIST_COST_USD: '5' }, reason: /cost/ },
    'an interrupted pass on a branch its owner stopped': { edit: (l, rows, fix) => { interrupt(l.rounds[0]!); rows.shift(); l.stops.push({ at: new Date().toISOString(), head: fix.head, tree: fix.tree, rounds: 2, cap: null, reason: 'owner hold', unresolved_blockers: [], evidence_paths: [], source: 'stop', explicit_human_stop: true }); }, reason: /./ },
  };
  for (const [name, c] of Object.entries(REFUSED)) {
    test(`${name} still refuses`, () => {
      const g = branchWith(`no-${Object.keys(REFUSED).indexOf(name)}`, c.edit).gate(c.env);
      expect(g.allowed).toBe(false);
      expect(g.reason).toMatch(c.reason);
    }, 60_000);
  }

  const BAD = 'f'.repeat(40);
  const DAMAGED: Record<string, (rows: Row[]) => void> = {
    'names the wrong tree': rows => { const r = rows.at(-1)!; r.tree = BAD; r.review_binding = { state: 'verified', start_wtree: BAD, end_wtree: BAD }; },
    'has a failed binding': rows => { rows.at(-1)!.review_binding.state = 'failed'; },
    'is gone from the log': rows => { rows.pop(); },
    'has a time in the future': rows => { rows.at(-1)!.timestamp = new Date(Date.now() + 86_400_000).toISOString(); },
    'names a commit that is not in the branch': rows => { rows.at(-1)!.commit_full = BAD; },
    'has findings without evidence': rows => { for (const f of rows.at(-1)!.findings) delete f.evidence; },
    'sits beside a clean row no round matches': rows => { const r = structuredClone(rows[0]!); r.review_binding.end_wtree = BAD; rows.splice(-1, 0, { ...r, pass: 9, status: 'clean', findings: [] }); },
    'was logged from a working tree that is not its commit': rows => { rows.at(-1)!.wtree = BAD; },
    'was logged with uncommitted edits': rows => { rows.at(-1)!.dirty = true; },
    'has no time': rows => { delete rows.at(-1)!.timestamp; },
    'has outside readers at a commit no review read': rows => { rows.push({ ...structuredClone(rows.at(-1)!), skill: 'adversarial-review', source: 'codex', commit_full: BAD, tree: BAD, review_binding: { state: 'verified', start_wtree: BAD, end_wtree: BAD }, status: 'clean', findings: [] }); },
  };
  for (const [name, damage] of Object.entries(DAMAGED)) {
    test(`a review record that ${name}, however many rounds came before: the next full review runs, the damaged pass is never clean, and its critical stays open until a sound review answers it`, () => {
      for (const n of ['names the wrong tree', 'is gone from the log', 'sits beside a clean row no round matches'].includes(name) ? [1, 2, 3, 10] : [2]) for (const last of n > 3 ? ['open'] as const : ['open', 'closed'] as const) {
        const ID = last === 'open' ? `src.ts:1:rc-${n}` : `src.ts:1:rc-${n - 1}`, label = `${n} rounds, ${last}`;
        if (n === 1 && last === 'closed') continue;
        const b = branchWith(`damaged-${Object.keys(DAMAGED).indexOf(name)}-${n}-${last}`, (l, rows) => {
          if (last === 'closed') {
            rows.at(-1)!.findings.pop();
            Object.assign(rows.at(-1)!, { status: 'clean', converged: true });
            for (const f of [...rows.at(-2)!.findings, ...rows.at(-1)!.findings]) if (f.fingerprint === ID) f.severity = 'critical';
            Object.assign(l.rounds.at(-1)!, { status: 'clean', blocking_open: [] });
          }
          damage(rows);
        }, n);
        const g = b.gate();
        expect(g.allowed, `${label}: ${g.reason}`).toBe(true);
        const held = b.ship();
        expect(held.blocked && held.reason, label).toContain(ID);
        if (n === 2) {
          const plan = b.fx.runBin('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0']);
          expect(plan.stdout, plan.stderr).toContain('NEXT: full');
          expect(plan.stdout, label).toContain(`EARLIER_OPEN: ${ID}`);
        }
        const sum = branchRounds.readBranchRoundSummary(b.fx.repoDir, b.fx.env, { base: 'main' })!;
        const at = new Date(Date.now() + 1000).toISOString();
        fs.appendFileSync(sum.review_log, JSON.stringify({
          skill: 'review', via: 'ship', pass: n + 1, commit_full: b.fix.head, tree: b.fix.tree, timestamp: at, status: 'clean', completed: true, converged: true,
          review_binding: { state: 'verified', started_at: at, start_wtree: b.fix.tree, end_wtree: b.fix.tree },
          findings: branchRounds.unprovenFindingsAt(b.fx.repoDir, b.fx.env, sum, { ...b.fix, base: 'main' }).map(f => ({
            fingerprint: f.finding, path: 'src.ts', line: 1, severity: 'critical', blocking: true, action: 'closed', status: 'verified_closed',
            evidence: { reproducer_type: 'trace_or_diff_proof', reproducer_ref: 'src.ts:1', verification_receipt: 'read the current file', revision_sha: b.fix.head },
          })),
        }) + '\n');
        const after = b.ship();
        expect(after.blocked, `${label}: ${after.blocked ? after.reason : ''}`).toBe(false);
      }
    }, 240_000);
  }

  test('an interrupted review whose folder is gone never blocks the next full review; one whose folder is still there does', () => {
    const fx = makeTempRepo('feat/start-folder-gone');
    fx.git(['remote', 'remove', 'origin']);
    fx.commit('src.ts', 'export const n = 1;\n', 'c1');
    const pass = (dir: string) => fx.runBin('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(fx.root, dir, 'p1'), '--pass', 'p1', '--', '--gate-tagged', '0']);
    const first = pass('run');
    expect(first.status, first.stderr + first.stdout).toBe(0);
    expect(fx.runBin('gstack-review-log', ['--start', 'review']).status).toBe(0);
    const running = pass('while-running');
    expect(running.stdout + running.stderr).toContain('AMBIGUOUS_REVIEW_START');
    expect(running.stdout).toContain('CLEARED_BY: finish that review and log it, or run gstack-review-log --abort-start');
    fs.rmSync(path.join(fx.root, 'run'), { recursive: true });
    const next = pass('again');
    expect(next.status, next.stderr + next.stdout).toBe(0);
    expect(next.stdout).toContain('NEXT: full');
    expect(branchRounds.readBranchRoundSummary(fx.repoDir, fx.env, { base: 'main' })!.evidence.valid).toBe(false);
  }, 60_000);

  test('an interrupted pass never excuses the commit whose blockers are still unfixed', () => {
    const b = branchWith('unfixed', (l, rows) => { interrupt(l.rounds[0]!); rows.shift(); });
    b.fx.git(['reset', '--hard', 'HEAD~1']);
    const g = b.gate();
    expect(g.allowed).toBe(false);
    expect(g.reason).toContain('must be fixed in a new commit');
  }, 60_000);
});

test('stop flags copied from the PR body clear only when every stop in a readable body is about the round count or the ratio', () => {
  const RATIO = 'convergence stopped (stop_captain_rescope: closures_not_greater_than_new)';
  const cases: Record<string, { reasons: Array<string | undefined> | 'unreadable'; clears: boolean }> = {
    'count and ratio only': { reasons: ['PR_ROUND_CAP', RATIO], clears: true },
    'one typed hold beside a count stop': { reasons: ['PR_ROUND_CAP', 'owner hold'], clears: false },
    'one stop with no reason': { reasons: ['PR_ROUND_CAP', undefined], clears: false },
    'no stop left in the body': { reasons: [], clears: false },
    'a body that cannot be read': { reasons: 'unreadable', clears: false },
  };
  for (const [name, c] of Object.entries(cases)) {
    const fx = makeTempRepo(`feat/body-flags-${Object.keys(cases).indexOf(name)}`);
    const c1 = fx.commit('src.ts', 'export const b = 1;\n', 'c1');
    fx.commit('src.ts', 'export const b = 2;\n', 'c2');
    const sum = branchRounds.readBranchRoundSummary(fx.repoDir, fx.env, { base: 'main' })!;
    fs.mkdirSync(path.dirname(sum.file), { recursive: true });
    fs.writeFileSync(sum.file, JSON.stringify({ v: 1, branch: fx.branch, slug: sum.slug, rounds: [], stops: [], external_prior_rounds: 2, external_prior_full: 2, external_prior_stop_locked: true, external_prior_hard_stop_locked: true }));
    const bin = path.join(fx.root, 'fake-bin');
    fs.mkdirSync(bin, { recursive: true });
    const list = path.join(fx.root, 'prs.json');
    const runs = c.reasons === 'unreadable' ? [] : c.reasons.map((reason, i) => JSON.stringify({ run: `old-${i}`, head: c1.head, tree: c1.tree, mark: 'stop', ...(reason ? { reason } : {}), review_loop: { passes: 1, rounds: 1, blocking_found: 0 } }));
    fs.writeFileSync(list, c.reasons === 'unreadable' ? 'not json' : JSON.stringify([{ number: 7, state: 'OPEN', isCrossRepository: false, body: '## Summary\n\n```gstack-receipt-runs\n' + runs.join('\n') + '\n```\n' }]));
    fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\ncat '${list}'\n`, { mode: 0o755 });
    branchRounds.hydrateExternalPrHistory(fx.repoDir, 'main', { ...fx.env, PATH: `${bin}${path.delimiter}${fx.env.PATH}` });
    const after = JSON.parse(fs.readFileSync(sum.file, 'utf8'));
    expect(after.external_prior_stop_locked, name).toBe(c.clears ? undefined : true);
    expect(after.external_prior_hard_stop_locked, name).toBe(c.clears ? undefined : true);
  }
}, 60_000);
