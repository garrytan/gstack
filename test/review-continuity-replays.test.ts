/**
 * Offline review-continuity replay suites and linked-objective change metrics tests.
 *
 * Covers:
 *   (i)   Multi-PR supersession chain (#5626 -> #5632 -> #5635 -> #5637) and
 *         synthetic rebase-onto-new-main proving unresolved findings persist
 *         while approval transfer across a changed HEAD^{tree} is refused.
 *   (ii)  Derived --findings writer/reader contract (#5630 -> #5633) and
 *         historical unavailable voice-row reconciliation.
 *   (iii) Multi-pass stop-loop oscillation regressions (11->6->2->4->5->5,
 *         2->1->4->3) and the 24-cell stop-clearing parity matrix.
 *   (iv)  Unfinished-obligation counterexample (#5544), successor-PR objective
 *         linker, competing-outcome estimator (Aalen-Johansen), disjoint 3-way
 *         interval-union validator, and gstack-review-continuity metrics CLI.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { remoteSlug } from '../lib/remote-identity';
import {
  branchRoundsPath,
  readBranchRoundSummary,
  recordBranchStop,
  recordCapRefusal,
  unresolvedCapStopAt,
} from '../lib/branch-review-rounds';
import { bunIsolationArgs } from '../lib/bun-isolation';
import {
  computeDisjointTiming,
  formatChangeMetricsScorecard,
  linkObjectiveLineages,
  nearestRank,
  projectRepoChangeMetrics,
  summarizeCompetingOutcomes,
  validateWholeChangeRecord,
  type ChangeAttemptInput,
  type WholeChangeRecordV1,
} from '../lib/change-metrics';
import { EXIT } from '../lib/headless-artifacts';
import {
  buildPilotPolicyConfig,
  evaluateConvergence,
  type DecisionPointInput,
  type Finding,
  type RoundSnapshot,
} from '../lib/review-convergence';
import {
  reconcileScannedVoiceRows,
  resolveAuthoritativeRowFindings,
  type ReconcileRoundLike,
  type ReconcileVoiceLike,
} from '../lib/review-convergence-approvals';
import { convergenceShadowPath } from '../lib/review-convergence-shadow';
import { isStopPermanentWithLedger } from '../lib/review-convergence-voices';
import { recordTaskBranchTransition, recordTaskSnapshot } from '../lib/review-task-continuity';
import { deriveFromFindings, withCollectedFindings } from '../lib/review-evidence';
import {
  isHardPermanentStopLock,
  isPermanentStopLock,
  isPreservedMachineLocalStopReason,
  isReversibleTwoRoundCapReason,
} from '../lib/review-stop-policy';
import { evaluateTaskContinuity } from '../lib/review-task-continuity';

const ROOT = path.resolve(import.meta.dir, '..');
const FIXTURES = path.join(import.meta.dir, 'fixtures', 'review-continuity-replays');
const BIN = (name: string) => path.join(ROOT, 'bin', name);
const loadFixture = <T>(name: string): T => JSON.parse(fs.readFileSync(path.join(FIXTURES, name), 'utf8')) as T;

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

interface RepoFixture {
  bare: string;
  dir: string;
  state: string;
  env: NodeJS.ProcessEnv;
  git: (...args: string[]) => string;
  runBunBin: (binName: string, args: string[], extraEnv?: Record<string, string>) => ReturnType<typeof spawnSync>;
  runBin: (binName: string, args: string[], extraEnv?: Record<string, string>) => ReturnType<typeof spawnSync>;
  commitFile: (rel: string, content: string, msg: string) => { head: string; tree: string };
  logReview: (row: Record<string, unknown>, skill?: string, startArgs?: string[]) => void;
  head: () => string;
  tree: () => string;
}

function makeRepoFixture(branch = 'feat/replay-branch'): RepoFixture {
  const bare = mkTmp('rcr-bare-');
  const dir = mkTmp('rcr-repo-');
  const state = mkTmp('rcr-state-');

  const runGit = (cwd: string, args: string[]) => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 15_000 });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
    return (r.stdout ?? '').trim();
  };

  runGit(bare, ['init', '-q', '--bare', '-b', 'main']);
  runGit(dir, ['init', '-q', '-b', 'main']);
  runGit(dir, ['config', 'user.email', 'replay-test@example.com']);
  runGit(dir, ['config', 'user.name', 'Replay Test']);
  runGit(dir, ['config', 'commit.gpgsign', 'false']);
  runGit(dir, ['remote', 'add', 'origin', bare]);

  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'base.ts'), 'export const BASE = 1;\n');
  runGit(dir, ['add', '.']);
  runGit(dir, ['commit', '-qm', 'chore: initial base']);
  runGit(dir, ['push', '-q', '-u', 'origin', 'main']);
  runGit(dir, ['checkout', '-qb', branch]);

  const cleanEnv: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith('GSTACK_')),
  );
  const env: NodeJS.ProcessEnv = {
    ...cleanEnv,
    PATH: path.join(ROOT, 'bin') + path.delimiter + (process.env.PATH ?? ''),
    GSTACK_STATE_ROOT: state,
    GSTACK_APPROVALS_MIRROR: '0',
    GSTACK_CAPY: '',
  };

  const runBunBin = (binName: string, args: string[], extraEnv: Record<string, string> = {}) =>
    spawnSync(process.execPath, [...bunIsolationArgs(), BIN(binName), ...args], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 30_000,
      env: { ...env, ...extraEnv },
    });

  const runBin = (binName: string, args: string[], extraEnv: Record<string, string> = {}) =>
    spawnSync(BIN(binName), args, {
      cwd: dir,
      encoding: 'utf8',
      timeout: 30_000,
      env: { ...env, ...extraEnv },
    });

  const git = (...args: string[]) => runGit(dir, args);
  const head = () => git('rev-parse', 'HEAD').toLowerCase();
  const tree = () => git('rev-parse', 'HEAD^{tree}').toLowerCase();

  const commitFile = (rel: string, content: string, msg: string) => {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    git('add', rel);
    git('commit', '-qm', msg);
    return { head: head(), tree: tree() };
  };

  const logReview = (row: Record<string, unknown>, skill = 'review', startArgs: string[] = []) => {
    const start = runBin('gstack-review-log', ['--start', skill, ...startArgs]);
    expect(start.status, String(start.stderr)).toBe(0);
    const payload = {
      skill,
      timestamp: new Date().toISOString(),
      via: 'ship',
      ...(skill === 'review' ? { pass: 1, review_scope: 'frozen' } : {}),
      completed: true,
      converged: true,
      status: 'clean',
      issues_found: 0,
      critical: 0,
      informational: 0,
      findings: [],
      ...row,
    };
    const fin = runBin('gstack-review-log', [JSON.stringify(payload), '--finish', String(start.stdout).trim()]);
    expect(fin.status, String(fin.stderr)).toBe(0);
  };

  return { bare, dir, state, env, git, runBunBin, runBin, commitFile, logReview, head, tree };
}

function mkConvergenceFinding(id: string, rc: string, status: Finding['status'], sha: string): Finding {
  return {
    finding_id: id,
    root_cause_id: rc,
    classification: 'substantive_blocker',
    severity: 'high',
    status,
    is_regression: false,
    summary: `blocker ${id} (${rc})`,
    evidence: {
      revision_sha: sha,
      reproducer_type: 'failing_regression_test',
      reproducer_ref: `test/${rc}.test.ts::${id}`,
      verification_receipt: `verified:${status}@${sha.slice(0, 8)}`,
    },
  };
}

function buildOscillationInput(blockingCounts: readonly number[], recurringRootCause = false): DecisionPointInput {
  const rounds: RoundSnapshot[] = [];
  let prevOpenKeys: string[] = [];
  let seq = 1;
  for (let idx = 0; idx < blockingCounts.length; idx += 1) {
    const roundNumber = idx + 1;
    const sha = String(roundNumber).repeat(40).slice(0, 40);
    const tree = 'a'.repeat(39) + String(roundNumber % 10);
    const targetOpen = blockingCounts[idx]!;
    const findings: Finding[] = [];
    const nextOpenKeys: string[] = [];

    if (idx === 0) {
      for (let k = 0; k < targetOpen; k += 1) {
        const rc = `rc_${seq++}`;
        nextOpenKeys.push(rc);
        findings.push(mkConvergenceFinding(`f_p${roundNumber}_${k + 1}`, rc, 'open', sha));
      }
    } else if (targetOpen < prevOpenKeys.length) {
      const keepCount = targetOpen;
      for (let k = 0; k < prevOpenKeys.length; k += 1) {
        const rc = prevOpenKeys[k]!;
        if (k < keepCount) {
          nextOpenKeys.push(rc);
          findings.push(mkConvergenceFinding(`f_p${roundNumber}_o${k + 1}`, rc, 'open', sha));
        } else {
          findings.push(mkConvergenceFinding(`f_p${roundNumber}_c${k + 1}`, rc, 'verified_closed', sha));
        }
      }
    } else {
      const closedOne = prevOpenKeys.length > 0 ? prevOpenKeys[prevOpenKeys.length - 1]! : null;
      const kept = closedOne ? prevOpenKeys.slice(0, -1) : [];
      for (let k = 0; k < kept.length; k += 1) {
        const rc = kept[k]!;
        nextOpenKeys.push(rc);
        findings.push(mkConvergenceFinding(`f_p${roundNumber}_o${k + 1}`, rc, 'open', sha));
      }
      if (closedOne) {
        findings.push(mkConvergenceFinding(`f_p${roundNumber}_closed`, closedOne, 'verified_closed', sha));
      }
      const needNew = targetOpen - nextOpenKeys.length;
      for (let k = 0; k < needNew; k += 1) {
        const rc = recurringRootCause && k === 0 && closedOne ? closedOne : `rc_${seq++}`;
        nextOpenKeys.push(rc);
        const st: Finding['status'] = recurringRootCause && k === 0 && closedOne ? 'reopened' : 'open';
        findings.push(mkConvergenceFinding(`f_p${roundNumber}_n${k + 1}`, rc, st, sha));
      }
    }

    prevOpenKeys = nextOpenKeys;
    rounds.push({
      round_number: roundNumber,
      pr_ref: 'garrytan/gstack#5635',
      evaluated_head_sha: sha,
      evaluated_tree_sha: tree,
      evaluated_at_utc: `2026-12-18T1${idx}:00:00Z`,
      review_roles_completed: ['specialist', 'red-team', 'outside-voice', 'adversarial-native'],
      model_families_used: ['gemini-4-neon', 'claude-opus-5-5'],
      scope_drift_detected: false,
      scope_drift_details: null,
      round_review_cost_usd: 8,
      round_implementation_cost_usd: 10,
      findings,
    });
  }

  const last = rounds[rounds.length - 1]!;
  return {
    schema_version: '1.0.0',
    decision_timestamp_utc: '2026-12-18T23:00:00Z',
    current_head_sha: last.evaluated_head_sha,
    current_tree_sha: last.evaluated_tree_sha ?? null,
    lineage: {
      objective_id: 'obj-stop-loop-replay',
      owner_captain: 'maintainer-alpha',
      objective_started_at_utc: '2026-12-18T09:00:00Z',
      checkpoint_utc: '2026-12-19T09:00:00Z',
      observable_trigger: 'convergence_gate_or_captain_rescope',
      current_pr_ref: 'garrytan/gstack#5635',
      current_pr_elapsed_wall_seconds: 3600 * rounds.length,
      current_pr_review_cost_usd: 8 * rounds.length,
      current_pr_implementation_cost_usd: 10 * rounds.length,
      predecessor_attempts: [],
      supersedes_ref: null,
      material_redesign_declared: false,
      material_redesign_rationale: null,
      architectural_delta_summary: null,
      redesign_approved_by_captain: null,
      inherited_reproducers: [],
      claimed_cumulative_rounds: null,
      prior_r171_stop_locked: false,
      prior_stopped_attempt_exists: false,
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
    pilot_config: buildPilotPolicyConfig({ pilot_enabled: true }),
  };
}

describe('Suite (i): multi-PR supersession chain (#5626 -> #5632 -> #5635 -> #5637) and rebase continuity', () => {
  const fx1 = loadFixture<{
    attempts: ChangeAttemptInput[];
    rebase_scenario: {
      task_id: string;
      origin_branch: string;
      successor_branch: string;
      feature_file: string;
      main_advance_file: string;
      unresolved_finding: Record<string, unknown>;
    };
  }>('pr-chain-5626-5637.json');

  test('links #5626 -> #5632 -> #5635 -> #5637 into one merged objective instead of 3 abandoned objectives', () => {
    const linked = linkObjectiveLineages(fx1.attempts);
    expect(linked).toHaveLength(1);
    const rec = linked[0]!;
    expect(rec.outcome).toBe('merged');
    expect(rec.attempts.map((a) => a.pr_number)).toEqual([5626, 5632, 5635, 5637]);
    expect(rec.retries.superseded_attempt_count).toBe(3);
    expect(rec.retries.total_review_passes).toBe(8);
    expect(rec.cost.list_usd).toBe(165);
    expect(rec.cost.charged_usd).toBe(3.6);
    expect(validateWholeChangeRecord(rec)).toEqual({ ok: true, errors: [] });

    const summary = summarizeCompetingOutcomes(linked);
    expect(summary.total_objectives).toBe(1);
    expect(summary.counts.merged).toBe(1);
    expect(summary.counts.abandoned).toBe(0);
    expect(summary.completion_probability).toBe(1);
    expect(summary.abandonment_rate).toBe(0);
  });

  describe.skipIf(process.platform === 'win32')('synthetic rebase-onto-new-main continuity guards', () => {
    test('unresolved findings persist across rebase onto new main while approval transfer across changed HEAD^{tree} is refused', () => {
      const sc = fx1.rebase_scenario;
      const fx = makeRepoFixture(sc.origin_branch);

      const h1 = fx.commitFile(
        sc.feature_file,
        'export function loadItem(v: { id: string } | null): string {\n  return v!.id;\n}\n',
        'feat: initial service helper',
      );
      fx.logReview({
        pass: 1,
        status: 'issues_found',
        converged: false,
        issues_found: 1,
        critical: 1,
        findings: [sc.unresolved_finding],
      });

      const snap = fx.runBunBin('gstack-review-continuity', ['snapshot', '--task', sc.task_id, '--base', 'main', '--json']);
      expect(snap.status, String(snap.stderr)).toBe(0);
      const appr = fx.runBunBin('gstack-review-continuity', [
        'approve-head', '--task', sc.task_id, '--scope', 'ship-main', '--by', 'maintainer-alice', '--json',
      ]);
      expect(appr.status, String(appr.stderr)).toBe(0);

      // Advance main with a new commit so rebasing changes HEAD^{tree} and merge-base
      fx.git('checkout', 'main');
      fx.commitFile(sc.main_advance_file, '# Release Notes\n- Added base commit\n', 'docs: advance main');
      fx.git('push', '-q', 'origin', 'main');

      // Create successor branch from origin commit and rebase onto new main
      fx.git('checkout', '-qb', sc.successor_branch, h1.head);
      fx.git('rebase', 'main');
      const h2 = { head: fx.head(), tree: fx.tree() };
      expect(h2.head).not.toBe(h1.head);
      expect(h2.tree).not.toBe(h1.tree);

      const tr = fx.runBunBin('gstack-review-continuity', [
        'transition', '--task', sc.task_id, '--from', sc.origin_branch, '--to', sc.successor_branch, '--base', 'main', '--json',
      ]);
      expect(tr.status, String(tr.stderr)).toBe(0);

      const ev = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' });
      expect(ev?.status).toBe('verified_changed');
      expect(ev?.exact_head_matches).toBe(false);
      expect(ev?.exact_content_matches).toBe(false);
      expect(ev?.current_tree).not.toBe(ev?.predecessor_tree);
      expect(ev?.current_merge_base).not.toBe(ev?.predecessor_merge_base);
      // Unresolved findings persist across the rebase
      expect(ev?.carried_history?.unresolved_blockers.length).toBeGreaterThan(0);
      expect(ev?.active_holds.blocking_ship).toBe(true);
      // Approval transfer across changed HEAD^{tree} is refused
      expect(ev?.exact_head_approval.present).toBe(true);
      expect(ev?.exact_head_approval.valid).toBe(false);
      expect(ev?.exact_head_approval.requires_refresh).toBe(true);
      expect(ev?.decision.approval_transferred).toBe(false);
      expect(ev?.decision.ship_allowed).toBe(false);
      expect(ev?.decision.review_action).toBe('full_review_required');
    }, 30_000);

    test('clean verified predecessor also refuses approval transfer after rebase onto new main changes HEAD^{tree}', () => {
      const sc = fx1.rebase_scenario;
      const fx = makeRepoFixture('feat/clean-rebase-origin');
      const h1 = fx.commitFile(sc.feature_file, 'export const safe = (v: string | null) => v ?? "";\n', 'feat: guarded helper');
      fx.logReview({ pass: 1, status: 'clean', converged: true, issues_found: 0, critical: 0, findings: [] });
      fx.logReview({ status: 'clean', converged: true, issues_found: 0, critical: 0, findings: [] }, 'adversarial-review');
      fx.logReview({ status: 'clean', converged: true, issues_found: 0, critical: 0, findings: [], outside_voice: true, outside_status: 'completed' }, 'codex-review');

      expect(fx.runBunBin('gstack-review-continuity', ['snapshot', '--task', 'TASK-CLEAN-REBASE', '--base', 'main']).status).toBe(0);
      expect(fx.runBunBin('gstack-review-continuity', ['approve-head', '--task', 'TASK-CLEAN-REBASE', '--scope', 'ship-main', '--by', 'maintainer-alice']).status).toBe(0);

      fx.git('checkout', 'main');
      fx.commitFile(sc.main_advance_file, '# Notes\n- Main moved\n', 'docs: advance main');
      fx.git('push', '-q', 'origin', 'main');

      fx.git('checkout', '-qb', 'feat/clean-rebase-successor', h1.head);
      fx.git('rebase', 'main');
      expect(fx.tree()).not.toBe(h1.tree);

      expect(fx.runBunBin('gstack-review-continuity', [
        'transition', '--task', 'TASK-CLEAN-REBASE', '--from', 'feat/clean-rebase-origin', '--to', 'feat/clean-rebase-successor', '--base', 'main',
      ]).status).toBe(0);

      const ev = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main' });
      expect(ev?.status).toBe('verified_changed');
      expect(ev?.exact_head_approval.present).toBe(true);
      expect(ev?.exact_head_approval.valid).toBe(false);
      expect(ev?.exact_head_approval.requires_refresh).toBe(true);
      expect(ev?.decision.approval_transferred).toBe(false);
      expect(ev?.decision.ship_allowed).toBe(false);
      expect(ev?.mandatory_fresh_checks.required).toBe(true);
    }, 30_000);
  });
});

describe('Suite (ii): #5630 -> #5633 --findings contract replay and unavailable voice-row reconciliation', () => {
  const fx2 = loadFixture<{
    findings_rows: Array<Record<string, unknown>>;
    commit_trailers: string[];
    voice_reconciliation: { head1: string; tree1: string; head2: string; tree2: string };
  }>('findings-contract-5630-5633.json');

  test('derives clean status from findings file, hydrates authoritatively, and rejects hybrid or tampered rows fail-closed', () => {
    const tmp = mkTmp('rcr-findings-');
    const findingsPath = path.join(tmp, 'findings.jsonl');
    fs.writeFileSync(findingsPath, fx2.findings_rows.map((r) => JSON.stringify(r)).join('\n') + '\n');

    const derived = deriveFromFindings({ skill: 'review', via: 'ship', pass: 1, completed: true, converged: true }, findingsPath);
    expect(derived.status).toBe('clean');
    expect(derived.status_source).toBe('derived');
    expect(derived.findings_total).toBe(2);
    expect(derived.findings_open).toBe(0);
    expect(derived.findings_resolved).toBe(2);
    expect(typeof derived.findings_sha256).toBe('string');

    // Clean derived row without inline findings resolves both ledger IDs authoritatively
    const resolved = resolveAuthoritativeRowFindings(derived, tmp, tmp);
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.findings.map((f) => f.ledger_id)).toEqual(['p1/specialist-batched#1', 'p1/red-team#1']);
    }

    // Baseline characterization: withCollectedFindings currently leaves clean derived rows unhydrated
    const copyRow = { ...derived };
    withCollectedFindings([copyRow]);
    expect(copyRow.findings).toBeUndefined();

    // Hybrid row (both findings_file and non-empty inline findings) is rejected fail-closed
    const hybrid = resolveAuthoritativeRowFindings({ ...derived, findings: fx2.findings_rows }, tmp, tmp);
    expect(hybrid).toEqual({ ok: false, reason: 'hybrid_derived_findings_row' });

    // Tampering with findings_file after derivation fails closed with digest mismatch
    fs.appendFileSync(findingsPath, JSON.stringify({ id: 'p1/tamper#1', severity: 'critical', action: 'open' }) + '\n');
    const tampered = resolveAuthoritativeRowFindings(derived, tmp, tmp);
    expect(tampered).toEqual({ ok: false, reason: 'findings_file_digest_mismatch' });
  });

  test('reconciles same-round superseded voice rows, keeps HEAD unavailability fail-closed, and pins historical ancestor fixture', () => {
    const { head1, tree1, head2, tree2 } = fx2.voice_reconciliation;
    const mkRound = (pass: number, head: string, tree: string): ReconcileRoundLike => ({
      pass,
      head,
      tree,
      bindingState: 'verified',
      startWtree: tree,
      endWtree: tree,
      findings: [],
    });
    const mkVoice = (overrides: Partial<ReconcileVoiceLike>): ReconcileVoiceLike => ({
      skill: 'codex-review',
      idx: 1,
      pass: 1,
      head: head1,
      tree: tree1,
      bindingState: 'verified',
      startWtree: tree1,
      endWtree: tree1,
      source: 'codex',
      outsideProvider: 'anthropic',
      outsideStatus: 'completed',
      completed: true,
      ...overrides,
    });

    // Same-round supersession clears an earlier unavailable attempt on the same pass/head
    const sameRound = reconcileScannedVoiceRows(
      [mkRound(1, head1, tree1)],
      [mkVoice({ idx: 2, pass: 1, head: head1, tree: tree1, outsideStatus: 'completed' })],
      [mkVoice({ idx: 1, pass: 1, head: head1, tree: tree1, outsideStatus: 'unavailable', completed: false })],
    );
    expect(sameRound).toEqual({ ok: true });

    // Unsuperseded unavailability at HEAD (H2) must remain fail-closed
    const headUnavailable = reconcileScannedVoiceRows(
      [mkRound(1, head1, tree1), mkRound(2, head2, tree2)],
      [mkVoice({ idx: 1, pass: 1, head: head1, tree: tree1, outsideStatus: 'completed' })],
      [mkVoice({ idx: 2, pass: 2, head: head2, tree: tree2, outsideStatus: 'unavailable', completed: false })],
    );
    expect(headUnavailable).toEqual({ ok: false, reason: 'unavailable_authoritative_voice_row' });

    // Historical ancestor unavailability (H1 pass 1) followed by completed voice on descendant H2 (pass 2)
    const historicalAncestor = reconcileScannedVoiceRows(
      [mkRound(1, head1, tree1), mkRound(2, head2, tree2)],
      [mkVoice({ idx: 2, pass: 2, head: head2, tree: tree2, outsideStatus: 'completed' })],
      [mkVoice({ idx: 1, pass: 1, head: head1, tree: tree1, outsideStatus: 'unavailable', completed: false })],
    );
    expect(historicalAncestor).toEqual({ ok: false, reason: 'unavailable_authoritative_voice_row' });
  });
});

describe('Suite (iii): multi-pass stop-loop regressions and 24-cell parity matrix', () => {
  const fx3 = loadFixture<{
    oscillating_sequences: { six_pass_oscillation: number[]; four_pass_rebound: number[] };
    stop_kinds: Array<{
      id: string;
      source: string;
      reason: string;
      explicit_human_stop: boolean;
      reversible_opt_out: boolean;
      expect_hard_permanent_baseline: boolean;
      expect_hard_permanent_invariant: boolean;
      expect_permanent_baseline: boolean;
      expect_reversible_cap: boolean;
    }>;
    candidate_relations: string[];
    parity_cells: Array<{
      stop_kind: string;
      candidate_relation: string;
      expect_hard_permanent_baseline: boolean;
      expect_hard_permanent_invariant: boolean;
      expect_permanent_baseline: boolean;
      expect_reversible_cap: boolean;
      may_clear_only_if_descendant_new_tree: boolean;
      expect_unresolved_blocked: boolean;
    }>;
  }>('stop-loop-parity-matrix.json');

  test('reproduces 11->6->2->4->5->5 oscillation and 2->1->4->3 non-convergence stop triggers', () => {
    const seq6 = fx3.oscillating_sequences.six_pass_oscillation;
    expect(seq6).toEqual([11, 6, 2, 4, 5, 5]);

    // Converging prefix [11, 6, 2] allows continuation
    const prefixDecision = evaluateConvergence(buildOscillationInput(seq6.slice(0, 3)));
    expect(prefixDecision.allow_continue).toBe(true);
    expect(prefixDecision.decision).toBe('allow_converging_continue');

    // Rebound [11, 6, 2, 4] and full [11, 6, 2, 4, 5, 5] stop for rescope
    const reboundDecision = evaluateConvergence(buildOscillationInput(seq6.slice(0, 4)));
    expect(reboundDecision.allow_continue).toBe(false);
    expect(reboundDecision.decision).toBe('stop_captain_rescope');

    const fullSixDecision = evaluateConvergence(buildOscillationInput(seq6));
    expect(fullSixDecision.allow_continue).toBe(false);
    expect(fullSixDecision.decision).toBe('stop_captain_rescope');

    // True non-convergence rebound [2, 1, 4, 3]: pass 2 converges, pass 3 rebound (1 -> 4) stops for rescope,
    // and continuing onto pass 4 with the prior stop locked refuses retroactive unlock while open blockers prevent ship.
    const seq4 = fx3.oscillating_sequences.four_pass_rebound;
    expect(seq4).toEqual([2, 1, 4, 3]);
    expect(evaluateConvergence(buildOscillationInput(seq4.slice(0, 2))).allow_continue).toBe(true);
    const pass3Rebound = evaluateConvergence(buildOscillationInput(seq4.slice(0, 3), true));
    expect(pass3Rebound.allow_continue).toBe(false);
    expect(pass3Rebound.can_ship).toBe(false);
    expect(pass3Rebound.decision).toBe('stop_captain_rescope');
    expect(pass3Rebound.stop_reasons).toContain('closures_not_greater_than_new');
    const pass4AfterStop = buildOscillationInput(seq4, true);
    pass4AfterStop.lineage.prior_r171_stop_locked = true;
    const pass4Locked = evaluateConvergence(pass4AfterStop);
    expect(pass4Locked.allow_continue).toBe(false);
    expect(pass4Locked.can_ship).toBe(false);
    expect(pass4Locked.decision).toBe('stop_retroactive_unlock_forbidden');
  });

  test('validates all 24 cells (6 stop kinds x 4 candidate relations) across stop-policy classifiers', () => {
    expect(fx3.stop_kinds).toHaveLength(6);
    expect(fx3.candidate_relations).toHaveLength(4);
    expect(fx3.parity_cells).toHaveLength(24);

    const uniqueCells = new Set(fx3.parity_cells.map((c) => `${c.stop_kind}::${c.candidate_relation}`));
    expect(uniqueCells.size).toBe(24);

    const kindMap = new Map(fx3.stop_kinds.map((k) => [k.id, k]));
    for (const kind of fx3.stop_kinds) {
      const stop = {
        source: kind.source,
        reason: kind.reason,
        ...(kind.explicit_human_stop ? { explicit_human_stop: true as const } : {}),
        ...(kind.reversible_opt_out ? { reversible_opt_out: true as const } : {}),
      };
      const sample = fx3.parity_cells.find((c) => c.stop_kind === kind.id)!;
      expect(isHardPermanentStopLock(stop)).toBe(sample.expect_hard_permanent_baseline);
      expect(isPermanentStopLock(stop)).toBe(sample.expect_permanent_baseline);
      expect(isStopPermanentWithLedger(stop)).toBe(sample.expect_permanent_baseline);
      expect(isReversibleTwoRoundCapReason(kind.reason)).toBe(sample.expect_reversible_cap);
      if (kind.id === 'stop_churning') expect(isPreservedMachineLocalStopReason(kind.reason)).toBe(true);
    }
    for (const cell of fx3.parity_cells) {
      expect(kindMap.has(cell.stop_kind)).toBe(true);
      if (cell.candidate_relation !== 'strict_descendant_new_tree_clean') {
        expect(cell.may_clear_only_if_descendant_new_tree).toBe(false);
      }
    }
  });

  describe.skipIf(process.platform === 'win32')('git-backed stop-clearing controls across all 24 parity cells (6 stop kinds x 4 candidate relations)', () => {
    test('parameterizes unresolvedCapStopAt over all 6 stop_kinds and all 4 candidate_relations on actual candidate heads/trees', () => {
      const cellMap = new Map(fx3.parity_cells.map((c) => [`${c.stop_kind}::${c.candidate_relation}`, c]));
      for (const kind of fx3.stop_kinds) {
        const fx = makeRepoFixture(`feat/parity-${kind.id}`);
        const baseSha = fx.head();
        const r1 = fx.commitFile('src/mod.ts', `export const v = ${JSON.stringify(kind.id)};\n`, 'feat: initial');
        if (kind.source === 'cap-refusal') {
          fx.logReview({ pass: 1, status: 'issues_found', converged: false, issues_found: 1, critical: 1, findings: [{ fingerprint: 'src/mod.ts:1:open-bug', severity: 'CRITICAL', action: 'open' }] });
          fx.logReview({ pass: 2, status: 'issues_found', converged: false, issues_found: 1, critical: 1, findings: [{ fingerprint: 'src/mod.ts:1:open-bug', severity: 'CRITICAL', action: 'open' }] });
          expect(recordCapRefusal(fx.dir, fx.env, {
            run: `run-${kind.id}`, base: 'main', reason: kind.reason,
            ...(kind.reversible_opt_out ? { reversibleOptOut: true } : {}),
          }), kind.id).not.toBeNull();
        } else {
          expect(recordBranchStop(fx.dir, fx.env, {
            run: `run-${kind.id}`, head: r1.head, tree: r1.tree, passes: 2, unresolvedBlockers: ['src/mod.ts:1:open-bug'],
            reason: kind.reason,
            ...(kind.explicit_human_stop ? { explicitHumanStop: true } : {}),
            ...(kind.reversible_opt_out ? { reversibleOptOut: true } : {}),
          }).ok, kind.id).toBe(true);
        }

        // 1. same_head_same_tree
        expect(unresolvedCapStopAt(fx.dir, fx.env, { head: r1.head, tree: r1.tree, base: 'main' }).blocked, `${kind.id}::same_head_same_tree`)
          .toBe(cellMap.get(`${kind.id}::same_head_same_tree`)!.expect_unresolved_blocked);

        // 2. new_head_same_tree_amend
        fx.git('commit', '--amend', '--no-edit', '-m', 'feat: amended message only');
        expect(fx.tree()).toBe(r1.tree);
        expect(unresolvedCapStopAt(fx.dir, fx.env, { head: fx.head(), tree: fx.tree(), base: 'main' }).blocked, `${kind.id}::new_head_same_tree_amend`)
          .toBe(cellMap.get(`${kind.id}::new_head_same_tree_amend`)!.expect_unresolved_blocked);

        // 3. unrelated_non_ancestor_clean (evaluated on revSib.head/revSib.tree directly)
        fx.git('reset', '--hard', baseSha);
        const revSib = fx.commitFile('src/mod.ts', `export const v = 'sibling';\n`, 'feat: unrelated non-ancestor');
        fx.logReview({ pass: 3, status: 'clean', converged: true, issues_found: 0, critical: 0, findings: [] });
        expect(unresolvedCapStopAt(fx.dir, fx.env, { head: revSib.head, tree: revSib.tree, base: 'main' }).blocked, `${kind.id}::unrelated_non_ancestor_clean`)
          .toBe(cellMap.get(`${kind.id}::unrelated_non_ancestor_clean`)!.expect_unresolved_blocked);

        // 4. strict_descendant_new_tree_clean
        fx.git('reset', '--hard', r1.head);
        const desc = fx.commitFile('src/mod.ts', `export const v = 'descendant';\n`, 'fix: strict descendant repair');
        fx.logReview({ pass: 4, status: 'clean', converged: true, issues_found: 0, critical: 0, findings: [] });
        expect(unresolvedCapStopAt(fx.dir, fx.env, { head: desc.head, tree: desc.tree, base: 'main' }).blocked, `${kind.id}::strict_descendant_new_tree_clean`)
          .toBe(cellMap.get(`${kind.id}::strict_descendant_new_tree_clean`)!.expect_unresolved_blocked);
      }
    }, 30_000);
  });
});

describe('Suite (iv): #5544 unfinished-obligation fixture, objective linker, competing-outcome stats, and disjoint timing', () => {
  const fx4 = loadFixture<{
    unfinished_obligation_5544: {
      branch: string;
      feature_file: string;
      sync_conflict_file: string;
      open_finding: Record<string, unknown>;
    };
    linker_cohort: ChangeAttemptInput[];
    disjoint_timing_case: {
      start_utc: string;
      end_utc: string;
      active_intervals: Array<{ start_utc: string; end_utc: string; bucket: 'productive_core' | 'scope_rework' | 'avoidable_active' }>;
      mechanical_wait_intervals: Array<{ start_utc: string; end_utc: string }>;
      expected: {
        total_elapsed_s: number;
        productive_core_s: number;
        scope_rework_s: number;
        avoidable_active_s: number;
        active_execution_union_s: number;
        measured_mechanical_wait_s: number;
        unexplained_gap_s: number;
        avoidable_total_s: number;
      };
    };
  }>('unfinished-obligation-5544-and-metrics.json');

  describe.skipIf(process.platform === 'win32')('#5544 unfinished-obligation counterexample', () => {
    test('small 1-file main-sync resolution after incomplete prior pass never shortcuts review obligations', () => {
      const cfg = fx4.unfinished_obligation_5544;
      const fx = makeRepoFixture(cfg.branch);
      fx.commitFile(cfg.feature_file, 'export function runAudit() { return 0; }\n', 'feat: add auditor');
      fx.logReview({
        pass: 1,
        status: 'issues_found',
        converged: false,
        issues_found: 1,
        critical: 1,
        findings: [cfg.open_finding],
      });
      // Leave an unfinished review start open (simulating aborted pass before main sync)
      const unfinishedStart = fx.runBin('gstack-review-log', ['--start', 'review']);
      expect(unfinishedStart.status, String(unfinishedStart.stderr)).toBe(0);

      // Small 1-file main-sync conflict resolution commit does NOT clear unfinished obligations
      fx.commitFile(cfg.sync_conflict_file, '{"newModules": [], "residualFiles": [], "allowlist": []}\n', 'chore: resolve ratchet file after main sync');

      const summary = readBranchRoundSummary(fx.dir, fx.env, { base: 'main' });
      expect(summary?.evidence.valid).toBe(false);
      expect(summary?.unconsumed_starts.length).toBeGreaterThan(0);
      expect(summary?.unresolved_blockers.length).toBeGreaterThan(0);

      const planOut = fx.runBunBin('gstack-review-plan', ['--base', 'main', '--json']);
      expect(planOut.status, String(planOut.stderr)).toBe(0);
      const plan = JSON.parse(String(planOut.stdout));
      expect(plan.next.step).not.toBe('done');
    }, 30_000);
  });

  test('links successor PRs into objectives, isolates repos/reused branch names, and handles cycles safely', () => {
    const records = linkObjectiveLineages(fx4.linker_cohort);
    // 10 raw PRs link into 5 engineering objectives (NOT 6 raw closed-unmerged PRs == 6 abandoned)
    expect(records).toHaveLength(5);
    const summary = summarizeCompetingOutcomes(records);
    expect(summary.total_objectives).toBe(5);
    expect(summary.counts).toEqual({ merged: 3, abandoned: 1, open_right_censored: 1, reverted: 0 });
    expect(
      summary.counts.merged + summary.counts.abandoned + summary.counts.open_right_censored + summary.counts.reverted,
    ).toBe(summary.total_objectives);
    // Missing intent timestamp stays null (never coerced to 0 or created_at_utc)
    const missingRec = records.find((r) => r.attempts.some((a) => a.pr_number === 5645))!;
    expect(missingRec.timestamps.t_intent_or_first_edit_utc).toBeNull();
    expect(missingRec.timing.total_elapsed_s).toBeNull();
    expect(missingRec.timing.unexplained_gap_s).toBeNull();
    expect(missingRec.cost.list_usd).toBeNull();
    expect(missingRec.cost.charged_usd).toBeNull();
    expect(missingRec.observation_status).toBe('incomplete');
    expect(summary.unknown_handoff_count).toBe(1);
    expect(summary.unknown_duration_count).toBe(1);
    expect(summary.observed_duration_count).toBe(4);

    // Cross-repo PR number collision isolation & unrelated reused branch name isolation
    const isolated = linkObjectiveLineages([
      { pr_number: 10, branch: 'fix/docs-typo', state: 'merged', repo: 'org/repo-a', t_intent_or_first_edit_utc: '2026-12-18T00:00:00Z', closed_or_merged_at_utc: '2026-12-18T00:10:00Z' },
      { pr_number: 10, branch: 'fix/docs-typo', state: 'closed_abandoned', repo: 'org/repo-b', t_intent_or_first_edit_utc: '2026-12-18T00:00:00Z', closed_or_merged_at_utc: '2026-12-18T00:20:00Z' },
      { pr_number: 50, branch: 'fix/docs-typo', state: 'merged', repo: 'org/repo-a', t_intent_or_first_edit_utc: '2026-12-18T05:00:00Z', closed_or_merged_at_utc: '2026-12-18T05:10:00Z' },
    ]);
    expect(isolated).toHaveLength(3);

    // Cyclic supersedes_pr references and branching/parallel multi-frontier topologies fail closed
    expect(() => linkObjectiveLineages([
      { pr_number: 7001, branch: 'feat/cycle-a', state: 'closed_abandoned', repo: 'garrytan/gstack', supersedes_pr: 7002 },
      { pr_number: 7002, branch: 'feat/cycle-b', state: 'merged', repo: 'garrytan/gstack', supersedes_pr: 7001 },
    ])).toThrow(/cycle_detected/);
    expect(() => linkObjectiveLineages([
      { pr_number: 7010, branch: 'feat/root', state: 'closed_superseded', repo: 'garrytan/gstack' },
      { pr_number: 7011, branch: 'feat/fork-a', state: 'merged', repo: 'garrytan/gstack', supersedes_pr: 7010 },
      { pr_number: 7012, branch: 'feat/fork-b', state: 'open', repo: 'garrytan/gstack', supersedes_pr: 7010 },
    ])).toThrow(/ambiguous_multi_frontier/);
  });

  test('competing-outcome estimator treats permanent abandonment as a competing risk (Aalen-Johansen), never right-censoring', () => {
    const mkAttempt = (pr: number, state: ChangeAttemptInput['state'], durSec: number, listUsd: number, chargedUsd: number): ChangeAttemptInput => {
      const start = Date.parse('2026-12-18T00:00:00Z');
      const endIso = new Date(start + durSec * 1000).toISOString();
      return {
        pr_number: pr,
        branch: `feat/pr-${pr}`,
        state,
        repo: 'garrytan/gstack',
        t_intent_or_first_edit_utc: '2026-12-18T00:00:00Z',
        closed_or_merged_at_utc: state === 'open' ? null : endIso,
        observed_at_utc: state === 'open' ? endIso : null,
        list_usd: listUsd,
        charged_usd: chargedUsd,
      };
    };

    // Case A: 3 permanently abandoned (10s, 20s, 30s) + 1 merged (40s).
    // Right-censoring abandonment would falsely report completion_probability=1.0 and median=40s.
    // Aalen-Johansen reports completion_probability=0.25, abandonment_rate=0.75, competing_risk_median_s=null.
    const recsA = linkObjectiveLineages([
      mkAttempt(1, 'closed_abandoned', 10, 5, 0.1),
      mkAttempt(2, 'closed_abandoned', 20, 10, 0.2),
      mkAttempt(3, 'closed_abandoned', 30, 15, 0.3),
      mkAttempt(4, 'merged', 40, 20, 0.4),
    ]);
    const sumA = summarizeCompetingOutcomes(recsA);
    expect(sumA.completion_probability).toBe(0.25);
    expect(sumA.abandonment_rate).toBe(0.75);
    expect(sumA.completed_time_s.competing_risk_median_s).toBeNull();
    expect(sumA.completed_time_s.p50).toBe(40);
    expect(sumA.cost.list_usd.total).toBe(50);
    expect(sumA.cost.charged_usd.total).toBe(1);

    // Case B: mixed with still-open right-censored at 150s:
    // t=50 (abandoned, n=4 -> cifAband=0.25, S=0.75), t=100 (merged, n=3 -> cifComp=0.25, S=0.50),
    // t=150 (open right-censored leaves risk set), t=200 (merged, n=1 -> cifComp=0.75, median=200).
    const recsB = linkObjectiveLineages([
      mkAttempt(11, 'closed_abandoned', 50, 10, 0.2),
      mkAttempt(12, 'merged', 100, 20, 0.4),
      mkAttempt(13, 'open', 150, 30, 0.6),
      mkAttempt(14, 'merged', 200, 40, 0.8),
    ]);
    const sumB = summarizeCompetingOutcomes(recsB);
    expect(sumB.completion_probability).toBe(0.75);
    expect(sumB.abandonment_rate).toBe(0.25);
    expect(sumB.completed_time_s.competing_risk_median_s).toBe(200);
    expect(sumB.counts.open_right_censored).toBe(1);

    // Nearest-rank exact ceil(p * N) verification on N=50
    const fifty = Array.from({ length: 50 }, (_, i) => (i + 1) * 10);
    expect(nearestRank(fifty, 0.5)).toBe(250); // ceil(25) = 25th element
    expect(nearestRank(fifty, 0.9)).toBe(450); // ceil(45) = 45th element
    expect(nearestRank([42], 0.5)).toBe(42);
    expect(nearestRank([], 0.5)).toBeNull();
  });

  test('disjoint 3-way interval-union eliminates overlap/double-counting and validator rejects invalid records', () => {
    const tc = fx4.disjoint_timing_case;
    const timing = computeDisjointTiming({
      startMs: Date.parse(tc.start_utc),
      endMs: Date.parse(tc.end_utc),
      activeIntervals: tc.active_intervals,
      waitIntervals: tc.mechanical_wait_intervals,
    });
    expect(timing.total_elapsed_s).toBe(tc.expected.total_elapsed_s);
    expect(timing.productive_core_s).toBe(tc.expected.productive_core_s);
    expect(timing.scope_rework_s).toBe(tc.expected.scope_rework_s);
    expect(timing.avoidable_active_s).toBe(tc.expected.avoidable_active_s);
    expect(timing.active_execution_union_s).toBe(tc.expected.active_execution_union_s);
    expect(timing.measured_mechanical_wait_s).toBe(tc.expected.measured_mechanical_wait_s);
    expect(timing.unexplained_gap_s).toBe(tc.expected.unexplained_gap_s);
    expect(timing.avoidable_total_s).toBe(tc.expected.avoidable_total_s);
    expect(timing.active_execution_union_s + timing.measured_mechanical_wait_s + (timing.unexplained_gap_s ?? 0)).toBe(
      timing.total_elapsed_s!,
    );

    const validRec: WholeChangeRecordV1 = {
      schema_version: 1,
      objective_id: 'garrytan/gstack#9999',
      repo: 'garrytan/gstack',
      outcome: 'merged',
      attempts: [{ pr_number: 9999, branch: 'feat/timing-check', state: 'merged', supersedes_pr: null, created_at_utc: tc.start_utc, closed_or_merged_at_utc: tc.end_utc, review_passes: 1, stop_reasons: [], list_usd: 12, charged_usd: 0.3 }],
      timestamps: {
        t_intent_or_first_edit_utc: tc.start_utc,
        t_complete_or_censor_utc: tc.end_utc,
        t_merged_utc: tc.end_utc,
        t_usable_release_utc: null,
      },
      timing,
      cost: { list_usd: 12, charged_usd: 0.3 },
      retries: { superseded_attempt_count: 0, total_review_passes: 1, focused_verdict_unknown_treated_as_green: 0 },
      observation_status: 'complete',
      missing_fields: [],
    };
    expect(validateWholeChangeRecord(validRec)).toEqual({ ok: true, errors: [] });
    expect(validateWholeChangeRecord({ ...validRec, attempts: [] }).errors).toContain('outcome_evidence_mismatch');
    expect(validateWholeChangeRecord({ ...validRec, attempts: [{ ...validRec.attempts[0]!, state: 'open' }] }).errors).toContain('outcome_evidence_mismatch');
    expect(validateWholeChangeRecord({ ...validRec, attempts: [validRec.attempts[0]!, validRec.attempts[0]!] }).errors).toContain('duplicate_pr_in_record');

    // Negative controls: double-counted wait, unexplained gap folded into avoidable, coerced missing timestamp, unknown treated as green
    const doubleCounted = structuredClone(validRec);
    doubleCounted.timing.measured_mechanical_wait_s += 300;
    doubleCounted.timing.avoidable_total_s += 300;
    expect(validateWholeChangeRecord(doubleCounted).errors).toContain('three_way_timing_partition_mismatch');

    const gapLabeledAvoidable = structuredClone(validRec);
    gapLabeledAvoidable.timing.avoidable_total_s += gapLabeledAvoidable.timing.unexplained_gap_s!;
    expect(validateWholeChangeRecord(gapLabeledAvoidable).errors).toContain('avoidable_total_mismatch');

    const coercedMissing = structuredClone(validRec);
    coercedMissing.timestamps.t_intent_or_first_edit_utc = null;
    coercedMissing.timing.total_elapsed_s = 0;
    expect(validateWholeChangeRecord(coercedMissing).errors).toContain('missing_timestamp_coerced');

    const unknownGreen = structuredClone(validRec);
    unknownGreen.retries.focused_verdict_unknown_treated_as_green = 1;
    expect(validateWholeChangeRecord(unknownGreen).errors).toContain('focused_verdict_unknown_treated_as_green');
  });

  test('gstack-review-continuity metrics CLI formats disjoint scorecard, emits JSON, and stays strictly read-only', () => {
    const fx = makeRepoFixture('feat/metrics-cli-test');
    const cohortPath = path.join(fx.dir, 'cohort.json');
    fs.writeFileSync(cohortPath, JSON.stringify({ attempts: fx4.linker_cohort }, null, 2));

    const textRun = fx.runBunBin('gstack-review-continuity', ['metrics', '--input', cohortPath]);
    expect(textRun.status, String(textRun.stderr)).toBe(0);
    const out = String(textRun.stdout);
    expect(out).toContain('CHANGE_METRICS: objectives=5 merged=3 abandoned=1 open=1 reverted=0 unknown_handoff=1');
    expect(out).toContain('COMPETING_OUTCOMES:');
    expect(out).toContain('DISJOINT_TIMING_TOTALS_S:');
    expect(out).toContain('COST_USD:');

    const jsonRun = fx.runBunBin('gstack-review-continuity', ['metrics', '--input', cohortPath, '--json']);
    expect(jsonRun.status, String(jsonRun.stderr)).toBe(0);
    const parsed = JSON.parse(String(jsonRun.stdout));
    expect(parsed.ok).toBe(true);
    expect(parsed.records).toHaveLength(5);
    expect(parsed.summary.total_objectives).toBe(5);
    expect(formatChangeMetricsScorecard(parsed.summary)).toBe(out.trim());

    // JSONL input also parses cleanly
    const jsonlPath = path.join(fx.dir, 'cohort.jsonl');
    fs.writeFileSync(jsonlPath, fx4.linker_cohort.map((row) => JSON.stringify(row)).join('\n') + '\n');
    const jsonlRun = fx.runBunBin('gstack-review-continuity', ['metrics', '--input', jsonlPath, '--json']);
    expect(jsonlRun.status, String(jsonlRun.stderr)).toBe(0);
    expect(JSON.parse(String(jsonlRun.stdout)).records).toHaveLength(5);

    // Live read-only repo projection reads shadow telemetry without mutating stateRoot
    const loc = branchRoundsPath(fx.dir, fx.env);
    const shadowFile = convergenceShadowPath(fx.env, loc.slug, loc.branch);
    fs.mkdirSync(path.dirname(shadowFile), { recursive: true });
    fs.writeFileSync(
      shadowFile,
      JSON.stringify({
        recorded_at_utc: '2026-12-18T12:00:00Z',
        completed_rounds: 2,
        timing: {
          observed: true,
          objective_started_at_utc: '2026-12-18T11:00:00Z',
          active_execution_ms: 900_000,
          wall_clock_elapsed_ms: 3_600_000,
          cumulative_wall_clock_hours: 1,
          cumulative_active_execution_hours: 0.25,
        },
        cost: {
          observed: true,
          source: 'env',
          decision_point_cumulative_list_usd: 18.5,
          decision_point_cumulative_charged_usd: 0.45,
          round_review_cost_usd: null,
          round_implementation_cost_usd: null,
          parse_errors: [],
        },
        lineage: {
          objective_id: 'obj-live-shadow',
          repo: loc.slug,
          pr_number: 5700,
          supersedes_pr: null,
          branch: loc.branch,
        },
      }) + '\n',
    );
    const beforeFiles = fs.readdirSync(fx.state, { recursive: true });
    const liveProj = projectRepoChangeMetrics(fx.dir, fx.env, { base: 'main' });
    expect(liveProj.ok).toBe(true);
    if (liveProj.ok) {
      expect(liveProj.records).toHaveLength(1);
      expect(liveProj.records[0]!.timestamps.t_intent_or_first_edit_utc).toBeNull();
      expect(liveProj.records[0]!.timing.total_elapsed_s).toBeNull();
      expect(liveProj.records[0]!.timing.active_execution_union_s).toBe(900);
      expect(liveProj.records[0]!.timing.unexplained_gap_s).toBeNull();
      expect(liveProj.records[0]!.cost.list_usd).toBe(18.5);
      expect(liveProj.records[0]!.observation_status).toBe('incomplete');
      expect(liveProj.records[0]!.missing_fields).toEqual(expect.arrayContaining(['timestamps.t_intent_or_first_edit_utc', 'timing.active_execution_union_s']));
    }
    const afterFiles = fs.readdirSync(fx.state, { recursive: true });
    expect(afterFiles).toEqual(beforeFiles);

    // Removed --cutoff and dangling/empty flags fail closed with EXIT.usage; live --branch targets the branch cleanly
    expect(fx.runBunBin('gstack-review-continuity', ['metrics', '--cutoff', '2026-12-18T12:00:00Z']).status).toBe(EXIT.usage);
    expect(fx.runBunBin('gstack-review-continuity', ['metrics', '--input']).status).toBe(EXIT.usage);
    expect(fx.runBunBin('gstack-review-continuity', ['metrics', '--input', '']).status).toBe(EXIT.usage);
    expect(fx.runBunBin('gstack-review-continuity', ['metrics', '--cutoff']).status).toBe(EXIT.usage);
    expect(fx.runBunBin('gstack-review-continuity', ['metrics', '--base']).status).toBe(EXIT.usage);
    const liveBranchCli = fx.runBunBin('gstack-review-continuity', ['metrics', '--branch', loc.branch, '--json']);
    expect(liveBranchCli.status, String(liveBranchCli.stderr)).toBe(0);
    expect(JSON.parse(String(liveBranchCli.stdout)).records).toHaveLength(1);
    const refCli = fx.runBunBin('gstack-review-continuity', ['metrics', '--input', '/nonexistent-metrics-input.json']);
    expect(refCli.status).toBe(EXIT.refused);
    expect(String(refCli.stderr)).toContain('gstack-review-continuity metrics:');

    // Relative --input resolves from caller process.cwd() (subdirectory), and offline --input works outside a git repo
    const subDir = path.join(fx.dir, 'nested', 'sub');
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(subDir, 'rel.json'), JSON.stringify({ records: parsed.records }));
    const relProc = spawnSync(process.execPath, [...bunIsolationArgs(), path.join(ROOT, 'bin/gstack-review-continuity'), 'metrics', '--input', 'rel.json', '--json'], { cwd: subDir, env: fx.env, encoding: 'utf8', timeout: 30_000 });
    expect(relProc.status, String(relProc.stderr)).toBe(0);
    expect(JSON.parse(String(relProc.stdout)).records).toHaveLength(5);

    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-metrics-nogit-'));
    try {
      fs.writeFileSync(path.join(outsideDir, 'one.jsonl'), JSON.stringify(parsed.records[0]) + '\n');
      const outProc = spawnSync(process.execPath, [...bunIsolationArgs(), path.join(ROOT, 'bin/gstack-review-continuity'), 'metrics', '--input', 'one.jsonl', '--json'], { cwd: outsideDir, env: fx.env, encoding: 'utf8', timeout: 30_000 });
      expect(outProc.status, String(outProc.stderr)).toBe(0);
      const oneOut = JSON.parse(String(outProc.stdout));
      expect(oneOut.records).toHaveLength(1);
      expect(oneOut.records[0].objective_id).toBe(parsed.records[0].objective_id);
      expect(oneOut.records[0].timing.total_elapsed_s).toBe(parsed.records[0].timing.total_elapsed_s);

      // 1-row ChangeAttemptInput JSONL also works cleanly
      fs.writeFileSync(path.join(outsideDir, 'attempt.jsonl'), JSON.stringify(fx4.linker_cohort[0]) + '\n');
      const attProc = spawnSync(process.execPath, [...bunIsolationArgs(), path.join(ROOT, 'bin/gstack-review-continuity'), 'metrics', '--input', 'attempt.jsonl', '--json'], { cwd: outsideDir, env: fx.env, encoding: 'utf8', timeout: 30_000 });
      expect(attProc.status, String(attProc.stderr)).toBe(0);
      expect(JSON.parse(String(attProc.stdout)).records).toHaveLength(1);

      // Empty file, symlink, and directory fail closed
      const emptyFile = path.join(outsideDir, 'empty.jsonl');
      fs.writeFileSync(emptyFile, '   \n');
      expect(projectRepoChangeMetrics(outsideDir, fx.env, { inputPath: emptyFile }).ok).toBe(false);
      expect(projectRepoChangeMetrics(outsideDir, fx.env, { inputPath: '' }).ok).toBe(false);
      expect(projectRepoChangeMetrics(outsideDir, fx.env, { inputPath: outsideDir }).ok).toBe(false);
      if (process.platform !== 'win32') {
        const linkPath = path.join(outsideDir, 'link.jsonl');
        fs.symlinkSync(path.join(outsideDir, 'one.jsonl'), linkPath);
        expect(projectRepoChangeMetrics(outsideDir, fx.env, { inputPath: linkPath }).ok).toBe(false);
      }
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  }, 30_000);

  test('cumulative shadow cost, carried review_passes, observed_at_utc censor, unknown elapsed active timing, reverted CIF, and fail-closed guards', () => {
    // 1. Multi-attempt shadow-only lineage takes tail cumulative shadow cost (never 2x double-counted) and marks scalar active_execution_ms incomplete
    const shLinked = linkObjectiveLineages([
      { pr_number: 1, branch: 'a', state: 'closed_superseded', repo: 'r/x', t_intent_or_first_edit_utc: '2026-12-18T00:00:00Z', shadow: { recorded_at_utc: '2026-12-18T01:00:00Z', completed_rounds: 2, timing: { objective_started_at_utc: '2026-12-18T00:00:00Z', active_execution_ms: 600_000 }, cost: { decision_point_cumulative_list_usd: 40, decision_point_cumulative_charged_usd: 1.2 }, lineage: { repo: 'r/x', pr_number: 1, supersedes_pr: null } } as any },
      { pr_number: 2, branch: 'b', state: 'open', repo: 'r/x', supersedes_pr: 1, observed_at_utc: '2026-12-18T02:00:00Z', shadow: { recorded_at_utc: '2026-12-18T01:30:00Z', completed_rounds: 3, timing: { objective_started_at_utc: '2026-12-18T00:00:00Z', active_execution_ms: 900_000 }, cost: { decision_point_cumulative_list_usd: 65, decision_point_cumulative_charged_usd: 2.0 }, lineage: { repo: 'r/x', pr_number: 2, supersedes_pr: 1 } } as any },
    ]);
    expect(shLinked).toHaveLength(1);
    expect(shLinked[0]!.cost.list_usd).toBe(65);
    expect(shLinked[0]!.cost.charged_usd).toBe(2.0);
    expect(shLinked[0]!.timestamps.t_complete_or_censor_utc).toBe('2026-12-18T02:00:00.000Z');
    expect(shLinked[0]!.timing.total_elapsed_s).toBe(7200);
    expect(shLinked[0]!.observation_status).toBe('incomplete');
    expect(shLinked[0]!.missing_fields).toContain('timing.active_execution_union_s');
    expect(validateWholeChangeRecord(shLinked[0]!).ok).toBe(true);
    // Single-attempt huge shadow active_execution_ms clamps cleanly to total_elapsed_s and stays marked incomplete without explicit intervals
    const [singleClamp] = linkObjectiveLineages([{
      pr_number: 3, branch: 'c', state: 'open', repo: 'r/x', t_intent_or_first_edit_utc: '2026-12-18T00:00:00Z', observed_at_utc: '2026-12-18T02:00:00Z',
      shadow: { recorded_at_utc: '2026-12-18T01:30:00Z', timing: { objective_started_at_utc: '2026-12-18T00:00:00Z', active_execution_ms: 1e20 }, cost: { decision_point_cumulative_list_usd: 10, decision_point_cumulative_charged_usd: 0.5 } } as any,
    }]);
    expect(singleClamp!.timing.active_execution_union_s).toBe(7200);
    expect(singleClamp!.observation_status).toBe('incomplete');
    expect(singleClamp!.missing_fields).toContain('timing.active_execution_union_s');
    expect(validateWholeChangeRecord(singleClamp!).ok).toBe(true);

    // 2. Inverted terminal or open observation windows clip intervals to empty & fail validation
    const invRec = linkObjectiveLineages([{
      pr_number: 9, branch: 'inv', state: 'merged', repo: 'r/x',
      t_intent_or_first_edit_utc: '2026-12-18T04:00:00Z',
      closed_or_merged_at_utc: '2026-12-18T02:00:00Z',
      active_intervals: [{ start_utc: '2026-12-18T04:10:00Z', end_utc: '2026-12-18T04:40:00Z' }],
    }])[0]!;
    expect(invRec.timing.active_execution_union_s).toBe(0);
    expect(invRec.timing.total_elapsed_s).toBeNull();
    expect(validateWholeChangeRecord(invRec).errors).toContain('inverted_timestamps');
    const invOpen = linkObjectiveLineages([{
      pr_number: 9, branch: 'inv', state: 'open', repo: 'r/x',
      t_intent_or_first_edit_utc: '2026-12-18T04:00:00Z',
      observed_at_utc: '2026-12-18T02:00:00Z',
    }])[0]!;
    expect(validateWholeChangeRecord(invOpen).errors).toContain('inverted_timestamps');

    // 3. Unknown total_elapsed_s preserves independently observed active & wait timing while keeping cohort total/gap null
    const unkRecs = linkObjectiveLineages([
      { pr_number: 20, branch: 'k1', state: 'merged', repo: 'r/x', t_intent_or_first_edit_utc: '2026-12-18T00:00:00Z', closed_or_merged_at_utc: '2026-12-18T01:00:00Z', active_intervals: [{ start_utc: '2026-12-18T00:00:00Z', end_utc: '2026-12-18T00:15:00Z' }] },
      { pr_number: 21, branch: 'u1', state: 'open', repo: 'r/x', active_intervals: [{ start_utc: '2026-12-18T00:00:00Z', end_utc: '2026-12-18T00:10:00Z' }], mechanical_wait_intervals: [{ start_utc: '2026-12-18T00:10:00Z', end_utc: '2026-12-18T00:15:00Z' }] },
    ]);
    const unkSum = summarizeCompetingOutcomes(unkRecs);
    expect(unkSum.unknown_duration_count).toBe(1);
    expect(unkSum.timing_totals_s.active_execution_union_s).toBe(1500);
    expect(unkSum.timing_totals_s.measured_mechanical_wait_s).toBe(300);
    expect(unkSum.timing_totals_s.total_elapsed_s).toBeNull();
    expect(unkSum.timing_totals_s.unexplained_gap_s).toBeNull();

    // 4. Reverted competing risk lowers completion probability; re-landed reverted PR supersedes to merged; duplicate repo#pr fails closed
    const revRecs = linkObjectiveLineages([
      { pr_number: 30, branch: 'rev', state: 'reverted', repo: 'r/x', t_intent_or_first_edit_utc: '2026-12-18T00:00:00Z', closed_or_merged_at_utc: '2026-12-18T00:10:00Z' },
      { pr_number: 31, branch: 'ok', state: 'merged', repo: 'r/x', t_intent_or_first_edit_utc: '2026-12-18T00:00:00Z', closed_or_merged_at_utc: '2026-12-18T00:20:00Z' },
      { pr_number: 32, branch: 'reland-1', state: 'reverted', repo: 'r/x', t_intent_or_first_edit_utc: '2026-12-18T00:00:00Z', closed_or_merged_at_utc: '2026-12-18T00:05:00Z' },
      { pr_number: 33, branch: 'reland-2', state: 'merged', repo: 'r/x', supersedes_pr: 32, t_intent_or_first_edit_utc: '2026-12-18T00:06:00Z', closed_or_merged_at_utc: '2026-12-18T00:30:00Z' },
    ]);
    expect(revRecs).toHaveLength(3);
    expect(revRecs.find((r) => r.attempts.some((a) => a.pr_number === 33))!.outcome).toBe('merged');
    const revSum = summarizeCompetingOutcomes(revRecs);
    expect(revSum.counts.reverted).toBe(1);
    expect(revSum.counts.merged).toBe(2);
    expect(revSum.completion_probability).toBeCloseTo(2 / 3, 5);

    // 5. Validation rejects primitive timestamps/cost, orphan gap, negative cost, bad bucket, and cancelling +1/-1 unknown-green
    expect(validateWholeChangeRecord({ ...shLinked[0]!, timestamps: 'bad' as any }).ok).toBe(false);
    expect(validateWholeChangeRecord({ ...shLinked[0]!, cost: { list_usd: -5, charged_usd: null } }).errors).toContain('invalid_cost');
    expect(validateWholeChangeRecord({ ...unkRecs[1]!, timing: { ...unkRecs[1]!.timing, unexplained_gap_s: 10 } }).errors).toContain('orphan_unexplained_gap');
    expect(() => computeDisjointTiming({ startMs: 0, endMs: 1000, activeIntervals: [{ start_utc: '1970-01-01T00:00:00Z', end_utc: '1970-01-01T00:00:01Z', bucket: 'bogus' as any }], waitIntervals: [] })).toThrow();
    const cancelRec = linkObjectiveLineages([
      { pr_number: 40, branch: 'c1', state: 'closed_superseded', repo: 'r/x', focused_verdict_unknown_treated_as_green: 1 },
      { pr_number: 41, branch: 'c2', state: 'merged', repo: 'r/x', supersedes_pr: 40, focused_verdict_unknown_treated_as_green: -1 },
    ])[0]!;
    expect(cancelRec.retries.focused_verdict_unknown_treated_as_green).toBeGreaterThan(0);
    expect(validateWholeChangeRecord(cancelRec).ok).toBe(false);

    // 6. Pass 2 edge cases: duplicate PR spend deduplication, incremental shadow cost deltas, unobserved successor shadow cost,
    //    superseded timestamp isolation, superseded_by_pr normalization, iterative union-find on deep chains, MAX_DATE_MS 4-digit year,
    //    and non-string state/bucket/repo + elapsed_timestamp_mismatch validation
    expect(shLinked[0]!.attempts.map((a) => a.list_usd)).toEqual([40, 25]);
    expect(shLinked[0]!.attempts.map((a) => a.charged_usd)).toEqual([1.2, 0.8]);

    expect(() => linkObjectiveLineages([
      { pr_number: 33, branch: 'b', state: 'merged', repo: 'r/x', list_usd: 25, charged_usd: 0.5 },
      { pr_number: 33, branch: 'b', state: 'merged', repo: 'r/x', list_usd: 25, charged_usd: 0.5 },
    ])).toThrow(/duplicate attempt for PR/);

    const [unobsSucc] = linkObjectiveLineages([
      { pr_number: 51, branch: 'a', state: 'closed_superseded', repo: 'r/x', shadow: { cost: { decision_point_cumulative_list_usd: 80, decision_point_cumulative_charged_usd: 2 } } as any },
      { pr_number: 52, branch: 'b', state: 'open', repo: 'r/x', supersedes_pr: 51, shadow: { cost: { decision_point_cumulative_list_usd: null, decision_point_cumulative_charged_usd: null } } as any },
    ]);
    expect(unobsSucc!.cost).toEqual({ list_usd: null, charged_usd: null });
    expect(unobsSucc!.observation_status).toBe('incomplete');

    expect(() => linkObjectiveLineages([
      { pr_number: 53, branch: 'a', state: 'closed_superseded', repo: 'r/x', shadow: { cost: { decision_point_cumulative_list_usd: 80 } } as any },
      { pr_number: 54, branch: 'b', state: 'merged', repo: 'r/x', supersedes_pr: 53, shadow: { cost: { decision_point_cumulative_list_usd: 60 } } as any },
    ])).toThrow(/non-monotonic/);

    // Superseded predecessor timestamps never fabricate terminal endMs or clip successor active intervals; pre-PR superseded_by_pr normalizes
    const [tailIso] = linkObjectiveLineages([
      { pr_number: 60, branch: 'a', state: 'closed_superseded', repo: 'r/x', t_intent_or_first_edit_utc: '2026-01-01T00:00:00Z', closed_or_merged_at_utc: '2026-01-01T01:00:00Z' },
      { pr_number: 61, branch: 'b', state: 'closed_abandoned', supersedes_pr: 60, repo: 'r/x', t_intent_or_first_edit_utc: '2026-01-02T00:00:00Z', closed_or_merged_at_utc: null, active_intervals: [{ start_utc: '2026-01-02T00:00:00Z', end_utc: '2026-01-02T00:30:00Z' }] },
    ]);
    expect(tailIso!.timestamps.t_complete_or_censor_utc).toBeNull();
    expect(tailIso!.timing.active_execution_union_s).toBe(1800);

    const [prePrSup] = linkObjectiveLineages([
      { pr_number: null, branch: 'pre', state: 'closed_abandoned', superseded_by_pr: 62, repo: 'r/x' },
      { pr_number: 62, branch: 'cur', state: 'merged', repo: 'r/x', t_intent_or_first_edit_utc: '2026-01-01T00:00:00Z', closed_or_merged_at_utc: '2026-01-01T01:00:00Z' },
    ]);
    expect(prePrSup!.retries.superseded_attempt_count).toBe(1);

    // Explicit chain handles missing created_at_utc on earlier reverted PR without flipping to reverted
    const [relandOrder] = linkObjectiveLineages([
      { pr_number: 70, branch: 'a', state: 'reverted', objective_id: 'O-SORT', repo: 'r/x', closed_or_merged_at_utc: '2026-01-01T01:00:00Z' },
      { pr_number: 71, branch: 'b', state: 'merged', supersedes_pr: 70, objective_id: 'O-SORT', repo: 'r/x', created_at_utc: '2026-01-01T02:00:00Z', closed_or_merged_at_utc: '2026-01-01T03:00:00Z' },
    ]);
    expect(relandOrder!.outcome).toBe('merged');

    // Huge active_execution_ms with null endMs clamps to 4-digit ISO year ceiling (never dropped to 0)
    const [hugeAct] = linkObjectiveLineages([{
      pr_number: 72, branch: 'huge', state: 'open', repo: 'r/x',
      t_intent_or_first_edit_utc: '2026-01-01T00:00:00Z',
      shadow: { timing: { active_execution_ms: 1e15 } } as any,
    }]);
    expect(hugeAct!.timing.active_execution_union_s).toBeGreaterThan(0);

    // Elapsed timestamp span mismatch caught by validator
    const badElapsed = structuredClone(shLinked[0]!);
    badElapsed.timing.total_elapsed_s = 10;
    badElapsed.timing.active_execution_union_s = 10;
    badElapsed.timing.productive_core_s = 10;
    badElapsed.timing.unexplained_gap_s = 0;
    expect(validateWholeChangeRecord(badElapsed).errors).toContain('elapsed_timestamp_mismatch');

    // Deep superseded_by_pr chain does not overflow call stack
    const deepChain: ChangeAttemptInput[] = Array.from({ length: 12_000 }, (_, i) => ({
      pr_number: i + 1, branch: `b-${i}`, state: i === 11_999 ? 'merged' : 'closed_superseded', repo: 'r/deep', superseded_by_pr: i === 11_999 ? null : i + 2,
    }));
    expect(linkObjectiveLineages(deepChain)).toHaveLength(1);

    // 7. Pass 3 regressions: strict single-chain ordering, mixed explicit+shadow monotonicity & non-negative attempt costs, continuity predecessor_branch supersession
    const [trans1] = linkObjectiveLineages([
      { pr_number: 5, branch: 'a', state: 'reverted', supersedes_pr: 20, objective_id: 'O-TR1', repo: 'r/x', t_intent_or_first_edit_utc: '2026-01-01T02:00:00Z', closed_or_merged_at_utc: '2026-01-01T02:00:00Z' },
      { pr_number: 10, branch: 'b', state: 'closed_superseded', objective_id: 'O-TR1', repo: 'r/x' },
      { pr_number: 20, branch: 'c', state: 'merged', supersedes_pr: 10, objective_id: 'O-TR1', repo: 'r/x', t_intent_or_first_edit_utc: '2026-01-01T01:00:00Z', closed_or_merged_at_utc: '2026-01-01T01:00:00Z' },
    ]);
    expect(trans1!.outcome).toBe('reverted');

    const [dagOrd] = linkObjectiveLineages([
      { pr_number: 10, branch: 'f1', state: 'closed_superseded', repo: 'r/x', created_at_utc: '2026-01-01T01:00:00Z', shadow: { cost: { decision_point_cumulative_list_usd: 40 } } as any },
      { pr_number: 11, branch: 'f2', state: 'closed_superseded', supersedes_pr: 10, repo: 'r/x', t_intent_or_first_edit_utc: '2026-01-01T00:00:00Z', created_at_utc: '2026-01-01T02:00:00Z', shadow: { cost: { decision_point_cumulative_list_usd: 80 } } as any },
      { pr_number: 12, branch: 'f3', state: 'merged', supersedes_pr: 11, repo: 'r/x', created_at_utc: '2026-01-01T03:00:00Z', closed_or_merged_at_utc: '2026-01-01T04:00:00Z', shadow: { cost: { decision_point_cumulative_list_usd: 120 } } as any },
    ]);
    expect(dagOrd!.cost.list_usd).toBe(120);
    expect(dagOrd!.attempts.map((a) => a.list_usd)).toEqual([40, 40, 40]);

    // Mixed explicit + shadow checks monotonicity and never emits negative or double-counted per-attempt deltas
    expect(() => linkObjectiveLineages([
      { pr_number: 81, branch: 'a', state: 'closed_superseded', repo: 'r/x', list_usd: 40 },
      { pr_number: 82, branch: 'b', state: 'closed_superseded', supersedes_pr: 81, repo: 'r/x', shadow: { cost: { decision_point_cumulative_list_usd: 65 } } as any },
      { pr_number: 83, branch: 'c', state: 'merged', supersedes_pr: 82, repo: 'r/x', shadow: { cost: { decision_point_cumulative_list_usd: 50 } } as any },
    ])).toThrow(/non-monotonic/);
    const [mixedOk] = linkObjectiveLineages([
      { pr_number: 84, branch: 'a', state: 'closed_superseded', repo: 'r/x', list_usd: 40 },
      { pr_number: 85, branch: 'b', state: 'merged', supersedes_pr: 84, repo: 'r/x', shadow: { cost: { decision_point_cumulative_list_usd: 65 } } as any },
    ]);
    expect(mixedOk!.attempts.map((a) => a.list_usd)).toEqual([40, null]);
    expect(validateWholeChangeRecord({ ...mixedOk!, attempts: [{ ...mixedOk!.attempts[0]!, list_usd: -5 }] }).errors).toContain('invalid_cost');
    expect(validateWholeChangeRecord({ ...shLinked[0]!, timestamps: { ...shLinked[0]!.timestamps, t_merged_utc: 'bad' } }).errors).toContain('invalid_timestamp');

    // Duplicate PR and duplicate pre-PR branch attempts fail closed instead of merging conflicting snapshots
    expect(() => linkObjectiveLineages([
      { pr_number: 90, branch: 'f', state: 'open', repo: 'r/x', list_usd: 25 },
      { pr_number: 90, branch: 'f', state: 'merged', repo: 'r/x', list_usd: 25 },
    ])).toThrow(/duplicate attempt for PR/);
    expect(() => linkObjectiveLineages([
      { pr_number: null, branch: 'refs/heads/feat/pre', state: 'open', repo: 'r/x', list_usd: 10 },
      { pr_number: null, branch: 'feat/pre', state: 'closed_abandoned', repo: 'r/x', list_usd: 20 },
    ])).toThrow(/duplicate pre-PR attempt/);

    // Active open predecessor with abandoned alternative successor remains open_right_censored; closed_superseded predecessor yields abandoned
    const [contOpen] = linkObjectiveLineages([
      { pr_number: null, branch: 'feat/old', state: 'open', repo: 'r/x' },
      { pr_number: null, branch: 'feat/new', state: 'closed_abandoned', repo: 'r/x', closed_or_merged_at_utc: '2026-12-18T02:00:00Z', continuity: { predecessor_branch: 'feat/old', task_id: 'T-C' } as any },
    ]);
    expect(contOpen!.outcome).toBe('open_right_censored');
    expect(contOpen!.timestamps.t_complete_or_censor_utc).toBe('2026-12-18T02:00:00.000Z');
    const [contSup] = linkObjectiveLineages([
      { pr_number: null, branch: 'feat/old', state: 'closed_superseded', repo: 'r/x' },
      { pr_number: null, branch: 'feat/new', state: 'closed_abandoned', repo: 'r/x', continuity: { predecessor_branch: 'feat/old', task_id: 'T-C2' } as any },
    ]);
    expect(contSup!.outcome).toBe('abandoned');
  });

  describe.skipIf(process.platform === 'win32')('live cross-branch continuity metrics and strict CLI/input negative guards', () => {
    test('carried review_passes, monotonic & negative shadow costs, strict --input/CLI guards, and tampered continuity fail closed', () => {
      const fx = makeRepoFixture('feat/live-pred');
      fx.git('remote', 'set-url', 'origin', 'https://github.com/garrytan/gstack.git');
      fx.commitFile('src/a.ts', 'export const x = 1;\n', 'feat: pred');
      fx.logReview({ pass: 1, status: 'issues_found', converged: false, issues_found: 1, critical: 1, findings: [{ fingerprint: 'src/a.ts:1:bug', severity: 'CRITICAL', action: 'fixed' }] });
      fx.logReview({ pass: 2, status: 'clean', converged: true, issues_found: 0, critical: 0, findings: [] });
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'TASK-LIVE-METRICS', base: 'main' }).ok).toBe(true);
      const predLoc = branchRoundsPath(fx.dir, fx.env, 'feat/live-pred');
      const predSf = convergenceShadowPath(fx.env, predLoc.slug, 'feat/live-pred');
      fs.mkdirSync(path.dirname(predSf), { recursive: true });
      const mkShadow = (branch: string, rounds: number, listUsd: number | null, recAt: string) => JSON.stringify({
        recorded_at_utc: recAt, completed_rounds: rounds,
        timing: { objective_started_at_utc: '2026-12-18T00:00:00Z', active_execution_ms: 600_000 },
        cost: { decision_point_cumulative_list_usd: listUsd, decision_point_cumulative_charged_usd: null },
        lineage: { repo: predLoc.slug, pr_number: branch === 'feat/live-pred' ? 5801 : 5802, supersedes_pr: branch === 'feat/live-pred' ? null : 5801 },
      }) + '\n';
      fs.writeFileSync(predSf, mkShadow('feat/live-pred', 2, null, '2026-12-18T01:00:00Z'));

      fx.git('checkout', '-b', 'feat/live-succ');
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'TASK-LIVE-METRICS', fromBranch: 'feat/live-pred', toBranch: 'feat/live-succ', base: 'main' }).ok).toBe(true);
      const curSf = convergenceShadowPath(fx.env, predLoc.slug, 'feat/live-succ');
      // 2 carried rounds + 0 local rounds -> total_review_passes=2 (not 4); predL=null + curL=120 -> 120; live censors at latest observed shadow time (01:30Z)
      fs.writeFileSync(curSf, mkShadow('feat/live-succ', 2, 120, '2026-12-18T01:30:00Z'));
      const liveCarry = projectRepoChangeMetrics(fx.dir, fx.env, { base: 'main' });
      expect(liveCarry.ok).toBe(true);
      if (liveCarry.ok) {
        expect(liveCarry.records).toHaveLength(1);
        expect(liveCarry.records[0]!.retries.total_review_passes).toBe(2);
        expect(liveCarry.records[0]!.cost.list_usd).toBe(120);
        expect(liveCarry.records[0]!.timestamps.t_intent_or_first_edit_utc).toBeNull();
        expect(liveCarry.records[0]!.timestamps.t_complete_or_censor_utc).toBe('2026-12-18T01:30:00.000Z');
        expect(liveCarry.records[0]!.timing.total_elapsed_s).toBeNull();
      }

      // 2 carried + 1 local round -> total_review_passes=3; predL=80 + curL=120 -> 120
      fs.writeFileSync(predSf, mkShadow('feat/live-pred', 2, 80, '2026-12-18T01:00:00Z'));
      fs.writeFileSync(curSf, mkShadow('feat/live-succ', 3, 120, '2026-12-18T02:00:00Z'));
      const liveInc = projectRepoChangeMetrics(fx.dir, fx.env, { base: 'main' });
      expect(liveInc.ok).toBe(true);
      if (liveInc.ok) {
        expect(liveInc.records[0]!.retries.total_review_passes).toBe(3);
        expect(liveInc.records[0]!.cost.list_usd).toBe(120);
        expect(liveInc.records[0]!.attempts.map((a) => a.list_usd)).toEqual([80, 40]);
      }

      // Non-monotonic curL < predL, negative shadow cost, corrupt trailing JSONL, and malformed shadow fail closed
      fs.writeFileSync(curSf, mkShadow('feat/live-succ', 3, 60, '2026-12-18T02:00:00Z'));
      expect(projectRepoChangeMetrics(fx.dir, fx.env, { base: 'main' }).ok).toBe(false);
      fs.writeFileSync(curSf, mkShadow('feat/live-succ', 3, -50, '2026-12-18T02:00:00Z'));
      expect(projectRepoChangeMetrics(fx.dir, fx.env, { base: 'main' }).ok).toBe(false);
      fs.writeFileSync(curSf, mkShadow('feat/live-succ', 3, 120, '2026-12-18T02:00:00Z') + '{corrupt\n');
      expect(projectRepoChangeMetrics(fx.dir, fx.env, { base: 'main' }).ok).toBe(false);
      fs.writeFileSync(curSf, '{"cost":"not-an-object"}\n');
      expect(projectRepoChangeMetrics(fx.dir, fx.env, { base: 'main' }).ok).toBe(false);

      // Strict CLI flags: unknown flag, --flag=value, flag-as-value, duplicate flag, --input+--base/--branch all return EXIT.usage
      expect(fx.runBunBin('gstack-review-continuity', ['metrics', '--inptu', 'foo.json']).status).toBe(EXIT.usage);
      expect(fx.runBunBin('gstack-review-continuity', ['metrics', '--input=foo.json']).status).toBe(EXIT.usage);
      expect(fx.runBunBin('gstack-review-continuity', ['metrics', '--input', '--json']).status).toBe(EXIT.usage);
      expect(fx.runBunBin('gstack-review-continuity', ['metrics', '--base', 'main', '--base', 'dev']).status).toBe(EXIT.usage);
      expect(fx.runBunBin('gstack-review-continuity', ['metrics', '--input', 'a.json', '--base', 'main']).status).toBe(EXIT.usage);
      expect(fx.runBunBin('gstack-review-continuity', ['metrics', '--input', 'a.json', '--branch', 'feat/x']).status).toBe(EXIT.usage);

      // Strict --input validation: array state, non-string repo, bad timestamps/PR/continuity, inverted interval, legacy cutoff_utc fail closed; valid v1 record passes
      const badDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-metrics-bad-'));
      try {
        for (const [name, body] of [
          ['arr-state.json', JSON.stringify([{ branch: 'a', state: ['merged'] }])],
          ['bad-repo.json', JSON.stringify([{ branch: 'a', state: 'merged', shadow: { lineage: { repo: { evil: 1 } } } }])],
          ['bad-ts.json', JSON.stringify([{ branch: 'a', state: 'merged', created_at_utc: 'not-iso' }])],
          ['bad-pr.json', JSON.stringify([{ branch: 'a', state: 'merged', pr_number: -5 }])],
          ['bad-cont.json', JSON.stringify([{ branch: 'a', state: 'merged', continuity: { task_id: 123 } }])],
          ['inv-iv.json', JSON.stringify([{ branch: 'a', state: 'open', active_intervals: [{ start_utc: '2026-12-18T02:00:00Z', end_utc: '2026-12-18T01:00:00Z' }] }])],
          ['neg-cost.json', JSON.stringify([{ branch: 'a', state: 'merged', list_usd: -5 }])],
          ['legacy-cutoff.json', JSON.stringify([{ branch: 'a', state: 'open', cutoff_utc: '2026-12-18T01:00:00Z' }])],
        ] as const) {
          const p = path.join(badDir, name);
          fs.writeFileSync(p, body);
          expect(projectRepoChangeMetrics(badDir, fx.env, { inputPath: p }).ok, name).toBe(false);
        }
        const v1Rec = linkObjectiveLineages([{ pr_number: 99, branch: 'v1', state: 'open', repo: 'r/x', t_intent_or_first_edit_utc: '2026-12-18T00:00:00Z', observed_at_utc: '2026-12-18T01:00:00Z' }])[0]!;
        const v1Path = path.join(badDir, 'v1.json');
        fs.writeFileSync(v1Path, JSON.stringify([v1Rec]));
        expect(projectRepoChangeMetrics(badDir, fx.env, { inputPath: v1Path }).ok).toBe(true);
      } finally {
        fs.rmSync(badDir, { recursive: true, force: true });
      }

      // Live carryUnchanged: verified_unchanged without curSh and zero local review preserves predL; local review without shadow or changed tree reports null
      fs.unlinkSync(curSf);
      const unchNoLocal = projectRepoChangeMetrics(fx.dir, fx.env, { base: 'main' });
      expect(unchNoLocal.ok).toBe(true);
      if (unchNoLocal.ok) expect(unchNoLocal.records[0]!.cost.list_usd).toBe(80);
      fx.logReview({ pass: 3, status: 'clean', converged: true, issues_found: 0, critical: 0, findings: [] });
      const unchWithLocal = projectRepoChangeMetrics(fx.dir, fx.env, { base: 'main' });
      expect(unchWithLocal.ok).toBe(true);
      if (unchWithLocal.ok) {
        expect(unchWithLocal.records[0]!.cost.list_usd).toBeNull();
        expect(unchWithLocal.records[0]!.retries.total_review_passes).toBe(3);
      }

      // Intra-branch shadow cost drop (120 -> 40) fails closed; URL supersedes_pr accepted; parse_errors yields unknown cost
      fs.writeFileSync(curSf, mkShadow('feat/live-succ', 3, 120, '2026-12-18T02:00:00Z') + mkShadow('feat/live-succ', 4, 40, '2026-12-18T03:00:00Z'));
      expect(projectRepoChangeMetrics(fx.dir, fx.env, { base: 'main' }).ok).toBe(false);
      fs.writeFileSync(curSf, JSON.stringify({
        recorded_at_utc: '2026-12-18T02:00:00Z', completed_rounds: 3,
        timing: { objective_started_at_utc: '2026-12-18T00:00:00Z', active_execution_ms: 600_000 },
        cost: { decision_point_cumulative_list_usd: 120, decision_point_cumulative_charged_usd: 3, parse_errors: ['GSTACK_OBJECTIVE_CHARGED_COST_USD'] },
        lineage: { repo: predLoc.slug, pr_number: 5802, supersedes_pr: 'https://github.com/garrytan/gstack/pull/5801' },
      }) + '\n');
      const urlAndErr = projectRepoChangeMetrics(fx.dir, fx.env, { base: 'main' });
      expect(urlAndErr.ok).toBe(true);
      if (urlAndErr.ok) {
        expect(urlAndErr.records[0]!.attempts[1]!.supersedes_pr).toBe(5801);
        expect(urlAndErr.records[0]!.cost).toEqual({ list_usd: null, charged_usd: null });
      }

      // Live carryUnchanged returns null on local stop even with zero fix rounds and no shadow file
      const fxStop = makeRepoFixture('feat/carry-pred');
      fxStop.commitFile('src/c.ts', 'export const c = 1;\n', 'feat: carry pred');
      fxStop.logReview({ pass: 1, status: 'clean', converged: true, issues_found: 0, critical: 0, findings: [] });
      expect(recordTaskSnapshot(fxStop.dir, fxStop.env, { taskId: 'TASK-CARRY-STOP', base: 'main' }).ok).toBe(true);
      const cpLoc = branchRoundsPath(fxStop.dir, fxStop.env, 'feat/carry-pred');
      const cpSf = convergenceShadowPath(fxStop.env, cpLoc.slug, 'feat/carry-pred');
      fs.mkdirSync(path.dirname(cpSf), { recursive: true });
      fs.writeFileSync(cpSf, JSON.stringify({
        recorded_at_utc: '2026-12-18T01:00:00Z', completed_rounds: 1,
        timing: { objective_started_at_utc: '2026-12-18T00:00:00Z', active_execution_ms: 300_000 },
        cost: { decision_point_cumulative_list_usd: 50, decision_point_cumulative_charged_usd: 1.5 },
        lineage: { repo: cpLoc.slug, pr_number: 5901, supersedes_pr: null },
      }) + '\n');
      fxStop.git('checkout', '-b', 'feat/carry-succ');
      expect(recordTaskBranchTransition(fxStop.dir, fxStop.env, { taskId: 'TASK-CARRY-STOP', fromBranch: 'feat/carry-pred', toBranch: 'feat/carry-succ', base: 'main' }).ok).toBe(true);
      expect(recordBranchStop(fxStop.dir, fxStop.env, {
        run: 'run-local-stop', head: fxStop.head(), tree: fxStop.tree(), passes: 0, unresolvedBlockers: [],
        reason: 'transient stop on unchanged successor', transientRefusal: true,
      }).ok).toBe(true);
      const carryStopped = projectRepoChangeMetrics(fxStop.dir, fxStop.env, { base: 'main' });
      expect(carryStopped.ok).toBe(true);
      if (carryStopped.ok) expect(carryStopped.records[0]!.cost).toEqual({ list_usd: null, charged_usd: null });

      // Tampered task continuity fails closed on live metrics
      fs.writeFileSync(curSf, mkShadow('feat/live-succ', 3, 120, '2026-12-18T02:00:00Z'));
      const tasksDir = path.join(fx.state, 'projects', predLoc.slug, 'review-continuity', 'tasks');
      for (const f of fs.readdirSync(tasksDir)) {
        const p = path.join(tasksDir, f);
        fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replace('TASK-LIVE-METRICS', 'TASK-TAMPERED'));
      }
      expect(projectRepoChangeMetrics(fx.dir, fx.env, { base: 'main' }).ok).toBe(false);
    }, 30_000);
  });

  test('lineage ordering, monotonic shadow HWM, scoped reused branches, envelope/prebuilt checks, observation censor, and non-overlapping shadow active time', () => {
    // 1. Out-of-order supersession DAG sorts predecessors before successors, checks cumulative shadow monotonicity, and explicit null overrides shadow
    const [dagMon] = linkObjectiveLineages([
      { pr_number: 11, branch: 'b', state: 'merged', objective_id: 'O-D1', supersedes_pr: 10, repo: 'r/x', shadow: { recorded_at_utc: '2026-01-01T03:00:00Z', cost: { decision_point_cumulative_list_usd: 40, decision_point_cumulative_charged_usd: 1.2 } } as any },
      { pr_number: 10, branch: 'a', state: 'closed_superseded', objective_id: 'O-D1', repo: 'r/x', shadow: { recorded_at_utc: '2026-01-01T02:00:00Z', cost: { decision_point_cumulative_list_usd: 25, decision_point_cumulative_charged_usd: 0.8 } } as any },
    ]);
    expect(dagMon!.attempts.map((a) => a.pr_number)).toEqual([10, 11]);
    expect(dagMon!.cost).toEqual({ list_usd: 40, charged_usd: 1.2 });
    expect(dagMon!.attempts.map((a) => a.list_usd)).toEqual([25, 15]);
    expect(() => linkObjectiveLineages([
      { pr_number: 31, branch: 's', state: 'closed_superseded', repo: 'r/x', shadow: { recorded_at_utc: '2026-01-01T02:00:00Z', cost: { decision_point_cumulative_list_usd: 80, decision_point_cumulative_charged_usd: 1.5 } } as any },
      { pr_number: 32, branch: 's2', state: 'merged', supersedes_pr: 31, repo: 'r/x', shadow: { recorded_at_utc: '2026-01-01T03:00:00Z', cost: { decision_point_cumulative_list_usd: 100, decision_point_cumulative_charged_usd: 0.9 } } as any },
    ])).toThrow(/non-monotonic/);
    const [expNullSym] = linkObjectiveLineages([
      { pr_number: 33, branch: 'n', state: 'merged', repo: 'r/x', list_usd: null, shadow: { cost: { decision_point_cumulative_list_usd: 50 } } as any },
    ]);
    expect(expNullSym!.cost.list_usd).toBeNull();

    // 3. Reused branch names stay isolated across objectives with continuity.predecessor_branch, and self-references do not self-supersede
    const scoped = linkObjectiveLineages([
      { pr_number: 101, branch: 'fix/a', state: 'closed_abandoned', repo: 'r/x', list_usd: 10 },
      { pr_number: 201, branch: 'fix/a', state: 'closed_abandoned', repo: 'r/x', task_id: 'T2', list_usd: 20 },
      { pr_number: 202, branch: 'fix/a-v2', state: 'merged', repo: 'r/x', task_id: 'T2', list_usd: 30, continuity: { predecessor_branch: 'fix/a', task_id: 'T2' } as any },
    ]);
    expect(scoped).toHaveLength(2);
    const obj101 = scoped.find((r) => r.attempts.some((a) => a.pr_number === 101))!;
    const objT2 = scoped.find((r) => r.objective_id === 'T2')!;
    expect(obj101.outcome).toBe('abandoned');
    expect(obj101.attempts[0]!.state).toBe('closed_abandoned');
    expect(obj101.cost.list_usd).toBe(10);
    expect(objT2.outcome).toBe('merged');
    expect(objT2.cost.list_usd).toBe(50);
    expect(() => linkObjectiveLineages([
      { pr_number: 301, branch: 'same', state: 'closed_abandoned', supersedes_pr: 301, repo: 'r/x', continuity: { predecessor_branch: 'same', task_id: 'TS' } as any },
    ])).toThrow(/cycle_detected/);

    // 4. Merged + closed_abandoned follow-up stays merged; dangling closed_superseded is open_right_censored; observed_at_utc censors open objectives; synthetic shadow active never steals wait intervals
    const [mergedFollow] = linkObjectiveLineages([
      { pr_number: 401, branch: 'a', state: 'merged', repo: 'r/x', t_intent_or_first_edit_utc: '2026-01-01T00:00:00Z', closed_or_merged_at_utc: '2026-01-01T01:00:00Z' },
      { pr_number: 402, branch: 'b', state: 'closed_abandoned', supersedes_pr: 401, repo: 'r/x', closed_or_merged_at_utc: '2026-01-01T02:00:00Z' },
    ]);
    expect(mergedFollow!.outcome).toBe('merged');
    const [danglingSup] = linkObjectiveLineages([
      { pr_number: 403, branch: 'a', state: 'closed_superseded', repo: 'r/x', t_intent_or_first_edit_utc: '2026-01-01T00:00:00Z', closed_or_merged_at_utc: '2026-01-01T01:00:00Z' },
    ]);
    expect(danglingSup!.outcome).toBe('open_right_censored');
    const [obsOpen] = linkObjectiveLineages([
      { pr_number: 404, branch: 'a', state: 'open', repo: 'r/x', t_intent_or_first_edit_utc: '2026-01-01T00:00:00Z', created_at_utc: '2026-01-01T01:00:00Z', observed_at_utc: '2026-01-15T00:00:00Z' },
    ]);
    expect(obsOpen!.outcome).toBe('open_right_censored');
    expect(obsOpen!.timestamps.t_merged_utc).toBeNull();
    expect(obsOpen!.timestamps.t_complete_or_censor_utc).toBe('2026-01-15T00:00:00.000Z');
    const [noWaitSteal] = linkObjectiveLineages([{
      pr_number: 405, branch: 'w', state: 'merged', repo: 'r/x',
      t_intent_or_first_edit_utc: '2026-01-01T00:00:00Z', closed_or_merged_at_utc: '2026-01-01T00:01:00Z',
      mechanical_wait_intervals: [{ start_utc: '2026-01-01T00:00:00Z', end_utc: '2026-01-01T00:00:10Z' }],
      shadow: { timing: { active_execution_ms: 20_000 } } as any,
    }]);
    expect(noWaitSteal!.timing.active_execution_union_s).toBe(20);
    expect(noWaitSteal!.timing.measured_mechanical_wait_s).toBe(10);
    expect(noWaitSteal!.timing.unexplained_gap_s).toBe(30);
    expect(formatChangeMetricsScorecard(summarizeCompetingOutcomes([noWaitSteal!]))).toContain('observed_n=1 unknown_duration=0');

    // 5. Versioned { schema_version: 1, records: [...] } envelope and non-PR string shadow supersedes_pr accepted by projectRepoChangeMetrics
    const envDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-metrics-env-'));
    try {
      const envPath = path.join(envDir, 'records-envelope.json');
      fs.writeFileSync(envPath, JSON.stringify({ schema_version: 1, records: [noWaitSteal!] }));
      const envRes = projectRepoChangeMetrics(envDir, process.env, { inputPath: envPath });
      expect(envRes.ok).toBe(true);
      if (envRes.ok) expect(envRes.records).toHaveLength(1);
      // Duplicate objective_id across pre-built schema_version:1 records fails closed
      const dupRecPath = path.join(envDir, 'dup-recs.json');
      fs.writeFileSync(dupRecPath, JSON.stringify({ schema_version: 1, records: [noWaitSteal!, noWaitSteal!] }));
      const dupRecRes = projectRepoChangeMetrics(envDir, process.env, { inputPath: dupRecPath });
      expect(dupRecRes.ok).toBe(false);
      if (!dupRecRes.ok) expect(dupRecRes.error).toMatch(/duplicate objective_id/);

      const branchSupPath = path.join(envDir, 'branch-sup.json');
      fs.writeFileSync(branchSupPath, JSON.stringify([{
        pr_number: 406, branch: 'b', state: 'open', repo: 'r/x',
        shadow: { recorded_at_utc: '2026-01-01T01:00:00Z', lineage: { repo: 'r/x', pr_number: 406, supersedes_pr: 'feat/prior-branch' } },
      }]));
      expect(projectRepoChangeMetrics(envDir, process.env, { inputPath: branchSupPath }).ok).toBe(true);

      // 6. Strict schema_version:1 validation rejects malformed pre-built records (bad state, negative walls/retries, missing ids, unexpected merge/release ts)
      for (const mut of [
        { ...noWaitSteal!, objective_id: '' },
        { ...noWaitSteal!, attempts: [{ ...noWaitSteal!.attempts[0]!, state: 'NOT_A_STATE' as any }] },
        { ...noWaitSteal!, timing: { ...noWaitSteal!.timing, ci_wall_s: -10 } },
        { ...noWaitSteal!, retries: { ...noWaitSteal!.retries, total_review_passes: -1 } },
        { ...noWaitSteal!, outcome: 'open_right_censored' as const, timestamps: { ...noWaitSteal!.timestamps, t_merged_utc: '2026-01-01T00:01:00.000Z' } },
        { ...noWaitSteal!, outcome: 'open_right_censored' as const, timestamps: { ...noWaitSteal!.timestamps, t_merged_utc: null, t_usable_release_utc: '2026-01-01T00:02:00.000Z' } },
      ]) {
        const bp = path.join(envDir, `bad-v1-${Math.random().toString(36).slice(2)}.json`);
        fs.writeFileSync(bp, JSON.stringify([mut]));
        expect(projectRepoChangeMetrics(envDir, process.env, { inputPath: bp }).ok).toBe(false);
      }
    } finally {
      fs.rmSync(envDir, { recursive: true, force: true });
    }

    // 7. Offline shadow incremental rounds, attemptPr fallback, prospective --cutoff across mixed cohort, effState consistency, and startMs=null active_execution_ms
    const [shadowRoundsAndPr] = linkObjectiveLineages([
      { pr_number: null, branch: 'a', state: 'closed_superseded', repo: 'r/x', shadow: { completed_rounds: 2, timing: { active_execution_ms: 15_000 }, lineage: { repo: 'r/x', pr_number: 5626, supersedes_pr: null } } as any },
      { pr_number: 5627, branch: 'b', state: 'merged', supersedes_pr: 5626, repo: 'r/x', shadow: { completed_rounds: 3, lineage: { repo: 'r/x', pr_number: 5627, supersedes_pr: 5626 } } as any },
    ]);
    expect(shadowRoundsAndPr!.attempts).toHaveLength(2);
    expect(shadowRoundsAndPr!.retries.total_review_passes).toBe(5);
    expect(shadowRoundsAndPr!.timing.active_execution_union_s).toBe(15);
    expect(shadowRoundsAndPr!.observation_status).toBe('incomplete');

    // Observation timestamp on genuinely open objective preserves merged terminal timestamp while right-censoring open objective
    const cohortProsp = linkObjectiveLineages([
      { pr_number: 601, branch: 'a1', state: 'merged', repo: 'r/x', t_intent_or_first_edit_utc: '2026-12-01T10:00:00Z', closed_or_merged_at_utc: '2026-12-01T12:00:00Z', list_usd: 10, charged_usd: 0.2, review_passes: 2 },
      { pr_number: 603, branch: 'b1', state: 'open', repo: 'r/x', t_intent_or_first_edit_utc: '2026-12-01T11:00:00Z', observed_at_utc: '2026-12-01T14:00:00Z', list_usd: 5, charged_usd: 0.1 },
    ]);
    expect(cohortProsp).toHaveLength(2);
    expect(cohortProsp[0]!.outcome).toBe('merged');
    expect(cohortProsp[0]!.timestamps.t_complete_or_censor_utc).toBe('2026-12-01T12:00:00.000Z');
    expect(cohortProsp[1]!.outcome).toBe('open_right_censored');
    expect(cohortProsp[1]!.timestamps.t_complete_or_censor_utc).toBe('2026-12-01T14:00:00.000Z');
    expect(cohortProsp.every((r) => validateWholeChangeRecord(r).ok)).toBe(true);

    // effState consistency: dangling closed_abandoned + superseded_by_pr -> open_right_censored; reverted + open successor -> open_right_censored
    const [danglingEff] = linkObjectiveLineages([
      { pr_number: 606, branch: 'd', state: 'closed_abandoned', superseded_by_pr: 607, repo: 'r/x', t_intent_or_first_edit_utc: '2026-12-01T10:00:00Z', closed_or_merged_at_utc: '2026-12-01T12:00:00Z' },
    ]);
    expect(danglingEff!.outcome).toBe('open_right_censored');
    expect(danglingEff!.attempts[0]!.state).toBe('closed_superseded');
    const [revOpenSucc] = linkObjectiveLineages([
      { pr_number: 608, branch: 'r1', state: 'reverted', repo: 'r/x', closed_or_merged_at_utc: '2026-12-01T10:00:00Z' },
      { pr_number: 609, branch: 'r2', state: 'open', supersedes_pr: 608, repo: 'r/x' },
    ]);
    expect(revOpenSucc!.outcome).toBe('open_right_censored');
  });

  describe.skipIf(process.platform === 'win32')('live shadow HWM carry across pre-PR->PR, trailing null/parse_errors, symlink guard, and non-git CLI', () => {
    test('enforces live shadow HWM across pre-PR->PR, PR->null, predecessor trailing null/parse_errors, symlink shadow file, and non-git CLI exit', () => {
      const fx = makeRepoFixture('feat/hwm-pred');
      fx.commitFile('src/h.ts', 'export const h = 1;\n', 'feat: hwm pred');
      fx.logReview({ pass: 1, status: 'clean', converged: true, issues_found: 0, critical: 0, findings: [] });
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'TASK-HWM-LIVE', base: 'main' }).ok).toBe(true);
      const loc = branchRoundsPath(fx.dir, fx.env, 'feat/hwm-pred');
      const predSf = convergenceShadowPath(fx.env, loc.slug, 'feat/hwm-pred');
      fs.mkdirSync(path.dirname(predSf), { recursive: true });
      const row = (pr: number | null, list: number | null, chg: number | null, rec: string, errs: string[] = []) => JSON.stringify({
        recorded_at_utc: rec, completed_rounds: 1,
        timing: { objective_started_at_utc: '2026-12-18T00:00:00Z', active_execution_ms: 100_000 },
        cost: { decision_point_cumulative_list_usd: list, decision_point_cumulative_charged_usd: chg, parse_errors: errs },
        lineage: { repo: loc.slug, pr_number: pr, supersedes_pr: null },
      }) + '\n';

      // 1. Pre-PR ($150, pr=null) -> PR ($20, pr=5642) drop fails closed; PR ($150) -> CLI (pr=null, $20) drop fails closed
      fs.writeFileSync(predSf, row(null, 150, 2.0, '2026-12-18T01:00:00Z') + row(5642, 20, 0.5, '2026-12-18T02:00:00Z'));
      expect(projectRepoChangeMetrics(fx.dir, fx.env, { base: 'main' }).ok).toBe(false);
      fs.writeFileSync(predSf, row(5642, 150, 2.0, '2026-12-18T01:00:00Z') + row(null, 20, 0.5, '2026-12-18T02:00:00Z'));
      expect(projectRepoChangeMetrics(fx.dir, fx.env, { base: 'main' }).ok).toBe(false);

      // 2. Predecessor trailing null charged cost (1.5 -> null) still catches successor charged drop (0.9); trailing parse_errors catches list drop (150 -> 40)
      fs.writeFileSync(predSf, row(5642, 150, 1.5, '2026-12-18T01:00:00Z') + row(5642, 150, null, '2026-12-18T01:30:00Z'));
      fx.git('checkout', '-b', 'feat/hwm-succ');
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'TASK-HWM-LIVE', fromBranch: 'feat/hwm-pred', toBranch: 'feat/hwm-succ', base: 'main' }).ok).toBe(true);
      const succSf = convergenceShadowPath(fx.env, loc.slug, 'feat/hwm-succ');
      fs.writeFileSync(succSf, row(5643, 180, 0.9, '2026-12-18T02:00:00Z'));
      expect(projectRepoChangeMetrics(fx.dir, fx.env, { base: 'main' }).ok).toBe(false);
      fs.writeFileSync(predSf, row(5642, 150, 1.5, '2026-12-18T01:00:00Z') + row(5642, 150, 1.5, '2026-12-18T01:30:00Z', ['GSTACK_OBJECTIVE_LIST_COST_USD']));
      fs.writeFileSync(succSf, row(5643, 40, 2.0, '2026-12-18T02:00:00Z'));
      expect(projectRepoChangeMetrics(fx.dir, fx.env, { base: 'main' }).ok).toBe(false);

      // 3. Symlink shadow file fails closed; non-git directory live CLI fails with EXIT.fail
      const targetFile = path.join(fx.state, 'target-shadow.jsonl');
      fs.writeFileSync(targetFile, row(5643, 200, 2.5, '2026-12-18T02:00:00Z'));
      fs.unlinkSync(succSf);
      fs.symlinkSync(targetFile, succSf);
      expect(projectRepoChangeMetrics(fx.dir, fx.env, { base: 'main' }).ok).toBe(false);
      const nonGit = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-nongit-metrics-'));
      try {
        const res = spawnSync(process.execPath, [...bunIsolationArgs(), path.join(ROOT, 'bin', 'gstack-review-continuity'), 'metrics'], { cwd: nonGit, env: fx.env, encoding: 'utf8', timeout: 15_000 });
        expect(res.status).toBe(EXIT.fail);
      } finally {
        fs.rmSync(nonGit, { recursive: true, force: true });
      }
    }, 30_000);
  });
  test('Pass 3 regressions: strict single-chain ordering, overlapping wait union, cross-repo prRef, shadow objective_id, fail-closed multi-frontier/cycles, and O(n) scale', () => {
    // 1. Direct predecessor_branch chain orders [10, 11, 12] even when input & clocks are skewed
    const [kahnPred] = linkObjectiveLineages([
      { pr_number: 12, branch: 'c', state: 'merged', supersedes_pr: 11, objective_id: 'O-KAHN', repo: 'r/x', created_at_utc: '2026-12-18T09:00:00Z', closed_or_merged_at_utc: '2026-12-18T11:00:00Z', shadow: { cost: { decision_point_cumulative_list_usd: 120, decision_point_cumulative_charged_usd: 3.0 } } as any },
      { pr_number: 10, branch: 'a', state: 'closed_superseded', objective_id: 'O-KAHN', repo: 'r/x', created_at_utc: '2026-12-18T10:00:00Z', shadow: { cost: { decision_point_cumulative_list_usd: 40, decision_point_cumulative_charged_usd: 1.0 } } as any },
      { pr_number: 11, branch: 'b', state: 'closed_superseded', objective_id: 'O-KAHN', repo: 'r/x', created_at_utc: '2026-12-18T09:30:00Z', continuity: { predecessor_branch: 'a', task_id: 'O-KAHN' } as any, shadow: { cost: { decision_point_cumulative_list_usd: 80, decision_point_cumulative_charged_usd: 2.0 } } as any },
    ]);
    expect(kahnPred!.attempts.map((a) => a.pr_number)).toEqual([10, 11, 12]);
    expect(kahnPred!.outcome).toBe('merged');
    expect(kahnPred!.cost).toEqual({ list_usd: 120, charged_usd: 3.0 });

    // Explicit chain 1 -> 2 -> 3 upgrades abandoned predecessor to closed_superseded; unlinked parallel attempt fails closed
    const [chronoOrder] = linkObjectiveLineages([
      { pr_number: 2, branch: 'b', state: 'closed_superseded', supersedes_pr: 1, objective_id: 'O-CHR', repo: 'r/x', created_at_utc: '2026-12-18T09:00:00Z', shadow: { cost: { decision_point_cumulative_list_usd: 80 } } as any },
      { pr_number: 1, branch: 'a', state: 'closed_abandoned', objective_id: 'O-CHR', repo: 'r/x', created_at_utc: '2026-12-18T08:00:00Z', shadow: { cost: { decision_point_cumulative_list_usd: 30 } } as any },
      { pr_number: 3, branch: 'c', state: 'merged', supersedes_pr: 2, objective_id: 'O-CHR', repo: 'r/x', created_at_utc: '2026-12-18T10:00:00Z', closed_or_merged_at_utc: '2026-12-18T11:00:00Z', shadow: { cost: { decision_point_cumulative_list_usd: 120 } } as any },
    ]);
    expect(chronoOrder!.attempts.map((a) => a.pr_number)).toEqual([1, 2, 3]);
    expect(chronoOrder!.outcome).toBe('merged');
    expect(chronoOrder!.cost.list_usd).toBe(120);
    expect(() => linkObjectiveLineages([
      { pr_number: 1, branch: 'a', state: 'closed_abandoned', objective_id: 'O-UNL', repo: 'r/x' },
      { pr_number: 2, branch: 'b', state: 'merged', objective_id: 'O-UNL', repo: 'r/x' },
    ])).toThrow(/ambiguous_multi_frontier/);

    // 2. Single-sided clipping in computeDisjointTiming (null startMs or null endMs) + shadow active-over-wait priority
    const clipEndOnly = computeDisjointTiming({
      startMs: null, endMs: Date.parse('2026-12-18T14:00:00Z'),
      activeIntervals: [
        { start_utc: '2026-12-18T10:00:00Z', end_utc: '2026-12-18T11:00:00Z' },
        { start_utc: '2026-12-18T15:00:00Z', end_utc: '2026-12-18T16:00:00Z' },
      ], waitIntervals: [],
    });
    expect(clipEndOnly.active_execution_union_s).toBe(3600);
    const clipStartOnly = computeDisjointTiming({
      startMs: Date.parse('2026-12-18T10:00:00Z'), endMs: null,
      activeIntervals: [
        { start_utc: '2026-12-18T08:00:00Z', end_utc: '2026-12-18T09:00:00Z' },
        { start_utc: '2026-12-18T10:00:00Z', end_utc: '2026-12-18T11:00:00Z' },
      ], waitIntervals: [],
    });
    expect(clipStartOnly.active_execution_union_s).toBe(3600);
    const [actOverWait] = linkObjectiveLineages([{
      pr_number: 15, branch: 'aow', state: 'merged', repo: 'r/x',
      t_intent_or_first_edit_utc: '2026-12-18T09:00:00Z', closed_or_merged_at_utc: '2026-12-18T10:00:00Z',
      mechanical_wait_intervals: [{ start_utc: '2026-12-18T09:00:00Z', end_utc: '2026-12-18T10:00:00Z' }],
      shadow: { timing: { objective_started_at_utc: '2026-12-18T09:00:00Z', active_execution_ms: 1_800_000 } } as any,
    }]);
    expect(actOverWait!.timing.active_execution_union_s).toBe(1800);
    expect(actOverWait!.timing.measured_mechanical_wait_s).toBe(1800);

    // 3. objective_rounds_total, non-carried branch-local completed_rounds, and mixed explicit+shadow review_passes
    const [objTotRec] = linkObjectiveLineages([
      { pr_number: 200, branch: 'r1', state: 'closed_superseded', repo: 'r/x', shadow: { completed_rounds: 2, lineage: { repo: 'r/x', pr_number: 200, objective_rounds_total: 2 } } as any },
      { pr_number: 201, branch: 'r2', state: 'merged', repo: 'r/x', supersedes_pr: 200, shadow: { completed_rounds: 1, lineage: { repo: 'r/x', pr_number: 201, supersedes_pr: 200, objective_rounds_total: 3 } } as any },
    ]);
    expect(objTotRec!.attempts.map((a) => a.review_passes)).toEqual([2, 1]);
    expect(objTotRec!.retries.total_review_passes).toBe(3);
    const [nonCarRec] = linkObjectiveLineages([
      { pr_number: 210, branch: 'nc1', state: 'closed_superseded', repo: 'r/x', shadow: { completed_rounds: 3 } as any },
      { pr_number: 211, branch: 'nc2', state: 'merged', repo: 'r/x', supersedes_pr: 210, shadow: { completed_rounds: 1 } as any },
    ]);
    expect(nonCarRec!.attempts.map((a) => a.review_passes)).toEqual([3, 1]);
    expect(nonCarRec!.retries.total_review_passes).toBe(4);
    const [mixedRounds] = linkObjectiveLineages([
      { pr_number: 220, branch: 'mr1', state: 'closed_superseded', repo: 'r/x', review_passes: 2 },
      { pr_number: 221, branch: 'mr2', state: 'merged', repo: 'r/x', supersedes_pr: 220, shadow: { lineage: { repo: 'r/x', pr_number: 221, objective_rounds_total: 5 } } as any },
    ]);
    expect(mixedRounds!.attempts.map((a) => a.review_passes)).toEqual([2, 3]);
    expect(mixedRounds!.retries.total_review_passes).toBe(5);

    // 4. Overlapping mechanical_wait_intervals with shadow active fallback (zero double-spend), cross-repo prRef isolation, shadow objective_id linking, and carried_history.rounds validation
    const [overlapWait] = linkObjectiveLineages([{
      pr_number: 300, branch: 'ow', state: 'merged', repo: 'r/x',
      t_intent_or_first_edit_utc: '2026-12-18T09:00:00Z', closed_or_merged_at_utc: '2026-12-18T10:00:00Z',
      mechanical_wait_intervals: [
        { start_utc: '2026-12-18T09:00:00Z', end_utc: '2026-12-18T09:20:00Z' },
        { start_utc: '2026-12-18T09:10:00Z', end_utc: '2026-12-18T09:30:00Z' },
      ],
      shadow: { timing: { objective_started_at_utc: '2026-12-18T09:00:00Z', active_execution_ms: 1_200_000 } } as any,
    }]);
    expect(overlapWait!.timing.active_execution_union_s).toBe(1200);
    expect(overlapWait!.timing.measured_mechanical_wait_s).toBe(1800);
    expect(overlapWait!.timing.unexplained_gap_s).toBe(600);
    expect(validateWholeChangeRecord(overlapWait!).ok).toBe(true);

    // Cross-repo qualified supersedes_pr does not false-link to same-number PR in another repo; shadow.lineage.objective_id links when non-branch-derived
    const crossRepo = linkObjectiveLineages([
      { pr_number: 55, branch: 'a', state: 'closed_abandoned', repo: 'garrytan/gstack' },
      { pr_number: 56, branch: 'b', state: 'merged', repo: 'garrytan/gstack', supersedes_pr: 'other/repo#55' },
    ]);
    expect(crossRepo).toHaveLength(2);
    expect(crossRepo.find((r) => r.attempts[0]!.pr_number === 56)!.attempts[0]!.supersedes_pr).toBeNull();
    const shObjLinked = linkObjectiveLineages([
      { pr_number: 310, branch: 'a', state: 'closed_superseded', repo: 'r/x', shadow: { lineage: { repo: 'r/x', pr_number: 310, objective_id: 'OBJ-SH-LINK' } } as any },
      { pr_number: 311, branch: 'b', state: 'merged', supersedes_pr: 310, repo: 'r/x', shadow: { lineage: { repo: 'r/x', pr_number: 311, objective_id: 'OBJ-SH-LINK' } } as any },
    ]);
    expect(shObjLinked).toHaveLength(1);
    expect(shObjLinked[0]!.objective_id).toBe('OBJ-SH-LINK');
    const badCarryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-bad-carry-'));
    try {
      const badCarryPath = path.join(badCarryDir, 'bad-carry.json');
      fs.writeFileSync(badCarryPath, JSON.stringify([{ pr_number: 312, branch: 'x', state: 'open', repo: 'r/x', continuity: { carried_history: { rounds: -3 } } }]));
      expect(projectRepoChangeMetrics(badCarryDir, process.env, { inputPath: badCarryPath }).ok).toBe(false);
    } finally {
      fs.rmSync(badCarryDir, { recursive: true, force: true });
    }

    // 5. Reverted release timestamp isolation + reused branch supersession + untagged pre-PR+PR predecessor linking
    const [relandRel] = linkObjectiveLineages([
      { pr_number: 400, branch: 'rl1', state: 'reverted', repo: 'r/x', t_intent_or_first_edit_utc: '2026-12-10T09:00:00Z', closed_or_merged_at_utc: '2026-12-10T10:00:00Z', t_usable_release_utc: '2026-12-10T11:00:00Z' },
      { pr_number: 401, branch: 'rl2', state: 'merged', repo: 'r/x', supersedes_pr: 400, closed_or_merged_at_utc: '2026-12-11T10:00:00Z', t_usable_release_utc: null },
    ]);
    expect(relandRel!.outcome).toBe('merged');
    expect(relandRel!.timestamps.t_usable_release_utc).toBeNull();
    expect(validateWholeChangeRecord({ ...relandRel!, timestamps: { ...relandRel!.timestamps, t_usable_release_utc: '2026-12-10T11:00:00.000Z' } }).errors).toContain('release_before_merge');
    const [reusedBr] = linkObjectiveLineages([
      { pr_number: 100, branch: 'feat/a', state: 'closed_superseded', repo: 'r/x' },
      { pr_number: 101, branch: 'feat/b', state: 'reverted', repo: 'r/x', continuity: { predecessor_branch: 'feat/a' } as any },
      { pr_number: 102, branch: 'feat/a', state: 'open', repo: 'r/x', supersedes_pr: 101 },
    ]);
    expect(reusedBr!.outcome).toBe('open_right_censored');
    const untLinked = linkObjectiveLineages([
      { pr_number: null, branch: 'feat/old', state: 'closed_superseded', repo: 'r/x' },
      { pr_number: 101, branch: 'feat/new', state: 'merged', repo: 'r/x', continuity: { predecessor_branch: 'feat/old' } as any },
    ]);
    expect(untLinked).toHaveLength(1);
    expect(untLinked[0]!.outcome).toBe('merged');

    // 6. Strict direct-API / validator / empty & tied cohort / nearestRank guards + O(n) linear chain & indexed reused-branch resolution
    expect(() => linkObjectiveLineages([
      { pr_number: 500, branch: 'neg', state: 'merged', repo: 'r/x', list_usd: -5 },
    ])).toThrow(/invalid list_usd/);
    const emptySum = summarizeCompetingOutcomes([]);
    expect(emptySum.total_objectives).toBe(0);
    expect(emptySum.completion_probability).toBeNull();
    expect(emptySum.timing_totals_s.total_elapsed_s).toBeNull();
    const tiedRecs = linkObjectiveLineages([
      { pr_number: 601, branch: 't1', state: 'merged', repo: 'r/x', t_intent_or_first_edit_utc: '2026-12-18T00:00:00Z', closed_or_merged_at_utc: '2026-12-18T01:00:00Z' },
      { pr_number: 602, branch: 't2', state: 'closed_abandoned', repo: 'r/x', t_intent_or_first_edit_utc: '2026-12-18T00:00:00Z', closed_or_merged_at_utc: '2026-12-18T01:00:00Z' },
      { pr_number: 603, branch: 't3', state: 'open', repo: 'r/x', t_intent_or_first_edit_utc: '2026-12-18T00:00:00Z', observed_at_utc: '2026-12-18T01:00:00Z' },
      { pr_number: 604, branch: 't4', state: 'merged', repo: 'r/x', t_intent_or_first_edit_utc: '2026-12-18T00:00:00Z', closed_or_merged_at_utc: '2026-12-18T02:00:00Z' },
    ]);
    const tiedSum = summarizeCompetingOutcomes(tiedRecs);
    expect(tiedSum.completion_probability).toBeCloseTo(0.25 + 0.5 * 1, 6);
    expect(tiedSum.abandonment_rate).toBeCloseTo(0.25, 6);
    expect(nearestRank([1, 2, 3], 0)).toBeNull();
    expect(nearestRank([1, 2, 3], 1.5)).toBeNull();
    expect(nearestRank([1, 2, 3], Number.NaN)).toBeNull();
    expect(validateWholeChangeRecord({ ...tiedRecs[0]!, timing: { ...tiedRecs[0]!.timing, productive_core_s: 100 } }).errors).toContain('active_union_partition_mismatch');
    expect(validateWholeChangeRecord({ ...tiedRecs[0]!, observation_status: 'complete', missing_fields: [] }).errors).toContain('inconsistent_observation_status');
    const bigChain: any[] = [{ pr_number: 700, branch: 'shared-a', state: 'closed_superseded', repo: 'r/x' }];
    for (let i = 1; i <= 2000; i++) {
      bigChain.push({ pr_number: 700 + i, branch: 'shared-a', state: 'closed_superseded', supersedes_pr: 699 + i, repo: 'r/x' });
    }
    bigChain.push({ pr_number: 2701, branch: 'succ-tail', state: 'merged', repo: 'r/x', continuity: { predecessor_branch: 'shared-a' } });
    const bigOut = linkObjectiveLineages(bigChain);
    expect(bigOut).toHaveLength(1);
    expect(bigOut[0]!.attempts).toHaveLength(2002);
    expect(bigOut[0]!.attempts[0]!.pr_number).toBe(700);
    expect(bigOut[0]!.attempts[2001]!.pr_number).toBe(2701);
  });

  test('Pass 4 regressions: permutation-invariant chain order, deterministic predecessor_branch, anchored prRef, cohort uniqueness, outcome/chain tail, carried rounds, aggChainCost, mixed active timing, and canonical repo keys', () => {
    // 1. Permutation-invariant strict chain 3 -> 1 -> 2: all 6 permutations yield identical outcome='reverted' & attempt order
    const permBase: any[] = [
      { pr_number: 1, branch: 'a', state: 'merged', supersedes_pr: 3, objective_id: 'O-PERM', repo: 'r/x', created_at_utc: '2026-12-18T01:00:00Z', closed_or_merged_at_utc: '2026-12-18T01:30:00Z' },
      { pr_number: 2, branch: 'b', state: 'reverted', supersedes_pr: 1, objective_id: 'O-PERM', repo: 'r/x', superseded_by_pr: 999, created_at_utc: '2026-12-18T02:00:00Z', closed_or_merged_at_utc: '2026-12-18T02:30:00Z' },
      { pr_number: 3, branch: 'c', state: 'closed_superseded', objective_id: 'O-PERM', repo: 'r/x' },
    ];
    for (const ord of [[0,1,2],[0,2,1],[1,0,2],[1,2,0],[2,0,1],[2,1,0]]) {
      const r = linkObjectiveLineages(ord.map((i) => permBase[i]))[0]!;
      expect(r.outcome).toBe('reverted');
      expect(r.attempts.map((a) => a.pr_number)).toEqual([3, 1, 2]);
    }

    // 2. Deterministic predecessor_branch resolution (reversed chain resolves to active head; ambiguous unlinked pool fails closed)
    const revPred = linkObjectiveLineages([
      { pr_number: 101, branch: 'feat/x', state: 'closed_superseded', repo: 'r/x', task_id: 'T-P', objective_id: 'O-P', supersedes_pr: 100 },
      { pr_number: 100, branch: 'feat/x', state: 'closed_superseded', repo: 'r/x', task_id: 'T-P', objective_id: 'O-P' },
      { pr_number: 102, branch: 'feat/y', state: 'merged', repo: 'r/x', task_id: 'T-P', objective_id: 'O-P', continuity: { predecessor_branch: 'feat/x', task_id: 'T-P' } as any },
    ]);
    expect(revPred[0]!.attempts.map((a) => a.pr_number)).toEqual([100, 101, 102]);
    expect(() => linkObjectiveLineages([
      { pr_number: 200, branch: 'feat/amb', state: 'closed_abandoned', repo: 'r/x' },
      { pr_number: 201, branch: 'feat/amb', state: 'closed_abandoned', repo: 'r/x' },
      { pr_number: 202, branch: 'feat/next', state: 'open', repo: 'r/x', continuity: { predecessor_branch: 'feat/amb' } as any },
    ])).toThrow(/ambiguous predecessor_branch/);

    // 3. Anchored prRef rejects SSH / multi-segment URLs / free-form prose; isShadowObj rejects invalid pr_number
    for (const badRef of ['git@github.com:other/repo#55', 'https://example.com/a/b/c/pull/55', 'see commit #55']) {
      const sep = linkObjectiveLineages([
        { pr_number: 55, branch: 'p55', state: 'closed_abandoned', repo: 'garrytan/gstack' },
        { pr_number: 56, branch: 'p56', state: 'merged', repo: 'garrytan/gstack', supersedes_pr: badRef },
      ]);
      expect(sep, badRef).toHaveLength(2);
    }

    // 4. Open successor with earlier observed_at_utc still advances censor past observed predecessor activity/close
    const [advOpen] = linkObjectiveLineages([
      { pr_number: 1, branch: 'a', state: 'closed_superseded', repo: 'r/x', t_intent_or_first_edit_utc: '2026-12-18T00:00:00Z', closed_or_merged_at_utc: '2026-12-18T02:00:00Z', active_intervals: [{ start_utc: '2026-12-18T00:00:00Z', end_utc: '2026-12-18T02:00:00Z' }] },
      { pr_number: 2, branch: 'b', state: 'open', repo: 'r/x', supersedes_pr: 1, observed_at_utc: '2026-12-18T01:00:00Z' },
    ]);
    expect(advOpen!.timestamps.t_complete_or_censor_utc).toBe('2026-12-18T02:00:00.000Z');
    expect(validateWholeChangeRecord(advOpen!).ok).toBe(true);

    // 5. Cohort uniqueness (fallback objective_id collision + prebuilt duplicate PR across records + cost-sum mismatch)
    expect(() => linkObjectiveLineages([
      { pr_number: 500, branch: 'a', state: 'merged', repo: 'r/x' },
      { pr_number: 501, branch: 'b', state: 'merged', repo: 'r/x', objective_id: 'r/x#500' },
    ])).toThrow(/duplicate objective_id/);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-p4-'));
    try {
      const r1 = linkObjectiveLineages([{ pr_number: 601, branch: 'a', state: 'merged', repo: 'r/x', objective_id: 'O-1', t_intent_or_first_edit_utc: '2026-12-18T00:00:00Z', closed_or_merged_at_utc: '2026-12-18T01:00:00Z', list_usd: 10, charged_usd: 1 }])[0]!;
      const r2 = { ...structuredClone(r1), objective_id: 'O-2' };
      const dupPrFile = path.join(tmp, 'dup-pr.json');
      fs.writeFileSync(dupPrFile, JSON.stringify([r1, r2]));
      expect(projectRepoChangeMetrics(tmp, process.env, { inputPath: dupPrFile }).ok).toBe(false);
      const badShPr = path.join(tmp, 'bad-sh-pr.json');
      fs.writeFileSync(badShPr, JSON.stringify([{ pr_number: null, branch: 'a', state: 'open', repo: 'r/x', shadow: { lineage: { pr_number: -5 } } }]));
      expect(projectRepoChangeMetrics(tmp, process.env, { inputPath: badShPr }).ok).toBe(false);
      const blankBr = path.join(tmp, 'blank-br.json');
      fs.writeFileSync(blankBr, JSON.stringify([{ pr_number: 700, branch: '   ', state: 'merged', repo: 'r/x' }]));
      expect(projectRepoChangeMetrics(tmp, process.env, { inputPath: blankBr }).ok).toBe(false);
      expect(validateWholeChangeRecord({ ...structuredClone(r1), cost: { list_usd: 500, charged_usd: 1 } }).errors).toContain('cost_attempt_sum_mismatch');
      expect(validateWholeChangeRecord({ ...structuredClone(r1), attempts: [null as any] }).errors).toContain('malformed_record');
      expect(validateWholeChangeRecord({ ...structuredClone(r1), attempts: [{ ...r1.attempts[0]!, branch: '  ' }] }).errors).toContain('invalid_cost');
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }

    // 6. merged->reverted->closed_abandoned yields 'reverted'; unlinked closed_superseded excluded from frontier & openCut
    const revAband = linkObjectiveLineages([
      { pr_number: 1, branch: 'a', state: 'merged', repo: 'r/x', closed_or_merged_at_utc: '2026-12-18T01:00:00Z' },
      { pr_number: 2, branch: 'b', state: 'reverted', repo: 'r/x', supersedes_pr: 1, closed_or_merged_at_utc: '2026-12-18T02:00:00Z' },
      { pr_number: 3, branch: 'c', state: 'closed_abandoned', repo: 'r/x', supersedes_pr: 2, closed_or_merged_at_utc: '2026-12-18T03:00:00Z' },
    ])[0]!;
    expect(revAband.outcome).toBe('reverted');
    expect(validateWholeChangeRecord(revAband).ok).toBe(true);
    const chainAband = linkObjectiveLineages([
      { pr_number: 11, branch: 'a', state: 'closed_superseded', objective_id: 'O-UA', repo: 'r/x', t_intent_or_first_edit_utc: '2026-12-18T00:00:00Z', closed_or_merged_at_utc: '2026-12-18T02:00:00Z' },
      { pr_number: 12, branch: 'b', state: 'closed_abandoned', supersedes_pr: 11, objective_id: 'O-UA', repo: 'r/x', closed_or_merged_at_utc: '2026-12-18T04:00:00Z', active_intervals: [{ start_utc: '2026-12-18T03:00:00Z', end_utc: '2026-12-18T04:00:00Z' }] },
    ])[0]!;
    expect(chainAband.outcome).toBe('abandoned');
    expect(chainAband.timestamps.t_complete_or_censor_utc).toBe('2026-12-18T04:00:00.000Z');
    expect(chainAband.timing.active_execution_union_s).toBe(3600);
    const chainOpen = linkObjectiveLineages([
      { pr_number: 13, branch: 'a', state: 'closed_superseded', objective_id: 'O-UO', repo: 'r/x', closed_or_merged_at_utc: '2026-12-18T02:00:00Z' },
      { pr_number: 14, branch: 'b', state: 'open', supersedes_pr: 13, objective_id: 'O-UO', repo: 'r/x', t_intent_or_first_edit_utc: '2026-12-18T03:00:00Z' },
    ])[0]!;
    expect(chainOpen.outcome).toBe('open_right_censored');
    expect(chainOpen.timestamps.t_complete_or_censor_utc).toBeNull();
    expect(validateWholeChangeRecord(chainOpen).ok).toBe(true);

    // 7. predecessor_count:0 with carried_history.rounds avoids double-counting objective_rounds_total
    const carriedZero = linkObjectiveLineages([
      { pr_number: 21, branch: 'a', state: 'closed_superseded', repo: 'r/x', shadow: { lineage: { repo: 'r/x', pr_number: 21, objective_rounds_total: 2, predecessor_count: 0 } } as any },
      { pr_number: 22, branch: 'b', state: 'merged', repo: 'r/x', supersedes_pr: 21, continuity: { carried_history: { rounds: 2 } } as any, shadow: { lineage: { repo: 'r/x', pr_number: 22, objective_rounds_total: 3, predecessor_count: 0 } } as any },
    ])[0]!;
    expect(carriedZero.attempts.map((a) => a.review_passes)).toEqual([2, 1]);
    expect(carriedZero.retries.total_review_passes).toBe(3);

    // 8. Tail parse_errors fails closed to null; unlinked multi-frontier and cyclic topologies throw fail-closed
    const tailParseErr = linkObjectiveLineages([
      { pr_number: 102, branch: 'b', state: 'closed_abandoned', objective_id: 'O-MF', repo: 'r/x', created_at_utc: '2026-12-18T10:00:00Z', closed_or_merged_at_utc: '2026-12-18T11:00:00Z', shadow: { cost: { decision_point_cumulative_list_usd: 80, decision_point_cumulative_charged_usd: 2 } } as any },
      { pr_number: 101, branch: 'a', state: 'merged', supersedes_pr: 102, objective_id: 'O-MF', repo: 'r/x', created_at_utc: '2026-12-18T14:00:00Z', closed_or_merged_at_utc: '2026-12-18T15:00:00Z', shadow: { cost: { parse_errors: ['bad'], decision_point_cumulative_list_usd: null, decision_point_cumulative_charged_usd: null } } as any },
    ])[0]!;
    expect(tailParseErr.cost).toEqual({ list_usd: null, charged_usd: null });
    expect(tailParseErr.observation_status).toBe('incomplete');
    expect(() => linkObjectiveLineages([
      { pr_number: 101, branch: 'a', state: 'merged', objective_id: 'O-MF2', repo: 'r/x' },
      { pr_number: 102, branch: 'b', state: 'closed_abandoned', objective_id: 'O-MF2', repo: 'r/x' },
    ])).toThrow(/ambiguous_multi_frontier/);
    expect(() => linkObjectiveLineages([
      { pr_number: 111, branch: 's1', state: 'closed_abandoned', objective_id: 'O-CYC', repo: 'r/x', supersedes_pr: 112 },
      { pr_number: 112, branch: 's2', state: 'merged', objective_id: 'O-CYC', repo: 'r/x', supersedes_pr: 111 },
    ])).toThrow(/cycle_detected/);
    expect(() => linkObjectiveLineages([
      { pr_number: 120, branch: 'c1', state: 'closed_abandoned', repo: 'r/x', supersedes_pr: 121 },
      { pr_number: 121, branch: 'c2', state: 'closed_abandoned', repo: 'r/x', supersedes_pr: 120 },
    ])).toThrow(/cycle_detected/);

    // 9. Mixed explicit active_intervals + unintervaled predecessor shadow active_execution_ms marks incomplete; inverted merged release caught
    const mixedAct = linkObjectiveLineages([
      { pr_number: 130, branch: 'a', state: 'closed_superseded', repo: 'r/x', list_usd: 10, charged_usd: 0.5, shadow: { timing: { objective_started_at_utc: '2026-12-18T00:00:00Z', active_execution_ms: 1_800_000 } } as any },
      { pr_number: 131, branch: 'b', state: 'merged', repo: 'r/x', supersedes_pr: 130, list_usd: 20, charged_usd: 1.0, closed_or_merged_at_utc: '2026-12-18T03:00:00Z', active_intervals: [{ start_utc: '2026-12-18T01:00:00Z', end_utc: '2026-12-18T02:00:00Z' }] },
    ])[0]!;
    expect(mixedAct.observation_status).toBe('incomplete');
    expect(mixedAct.missing_fields).toContain('timing.active_execution_union_s');
    const badRel = linkObjectiveLineages([{ pr_number: 140, branch: 'r', state: 'merged', repo: 'r/x', t_intent_or_first_edit_utc: '2026-12-18T00:00:00Z', closed_or_merged_at_utc: '2026-12-18T02:00:00Z', t_usable_release_utc: '2026-12-18T01:00:00Z' }])[0]!;
    expect(validateWholeChangeRecord(badRel).errors).toContain('release_before_merge');

    // 10. Case-insensitive canonical repo keys unify mixed-case attempts and catch duplicates
    const mixedCase = linkObjectiveLineages([
      { pr_number: 301, branch: 'a', state: 'closed_superseded', repo: 'GarryTan/GStack', list_usd: 10, charged_usd: 0.2 },
      { pr_number: 302, branch: 'b', state: 'merged', repo: 'garrytan/gstack', supersedes_pr: 'GARRYTAN/GSTACK#301', list_usd: 15, charged_usd: 0.3 },
    ]);
    expect(mixedCase).toHaveLength(1);
    expect(mixedCase[0]!.attempts.map((a) => a.pr_number)).toEqual([301, 302]);
    expect(() => linkObjectiveLineages([
      { pr_number: 305, branch: 'a', state: 'merged', repo: 'GarryTan/GStack' },
      { pr_number: 305, branch: 'b', state: 'merged', repo: 'garrytan/gstack' },
    ])).toThrow(/duplicate attempt/);
  });

  describe.skipIf(process.platform === 'win32')('live shadow rotated .1 archive, single-PR branch guard, pr_number preservation, and same-PR continuity', () => {
    test('live observation time censoring succeeds, multi-PR reused shadow fails closed, rotated .1 archive carries HWM & start time, pr_number=null preserves lineage, and same-PR continuity succeeds', () => {
      const fx = makeRepoFixture('feat/p2-pred');
      fx.commitFile('src/p2.ts', 'export const p2 = 1;\n', 'feat: p2');
      fx.logReview({ pass: 1, status: 'clean', converged: true, issues_found: 0, critical: 0, findings: [] });
      expect(recordTaskSnapshot(fx.dir, fx.env, { taskId: 'TASK-P2-LIVE', base: 'main' }).ok).toBe(true);
      const loc = branchRoundsPath(fx.dir, fx.env, 'feat/p2-pred');
      const predSf = convergenceShadowPath(fx.env, loc.slug, 'feat/p2-pred');
      fs.mkdirSync(path.dirname(predSf), { recursive: true });
      const mk = (pr: number | null, sup: string | null, rounds: number, list: number | null, chg: number | null, rec: string, actMs = 600_000, started = '2026-12-18T09:00:00Z', objId?: string, br = 'feat/p2-pred') => JSON.stringify({
        recorded_at_utc: rec, completed_rounds: rounds,
        timing: { objective_started_at_utc: started, active_execution_ms: actMs },
        cost: { decision_point_cumulative_list_usd: list, decision_point_cumulative_charged_usd: chg },
        lineage: { repo: loc.slug, branch: br, pr_number: pr, supersedes_pr: sup, ...(objId !== undefined ? { objective_id: objId } : {}) },
      }) + '\n';

      // 1. Live mode censors open objective at latest observed shadow timestamp
      fs.writeFileSync(predSf, mk(500, '#499', 1, 40, 1.0, '2026-12-18T10:00:00Z', 600_000) + mk(500, '#499', 4, 220, 5.0, '2026-12-18T15:00:00Z', 7_200_000));
      const liveObs = projectRepoChangeMetrics(fx.dir, fx.env, { base: 'main' });
      expect(liveObs.ok).toBe(true);
      if (liveObs.ok) {
        expect(liveObs.records[0]!.cost.list_usd).toBe(220);
        expect(liveObs.records[0]!.retries.total_review_passes).toBe(4);
        expect(liveObs.records[0]!.timestamps.t_complete_or_censor_utc).toBe('2026-12-18T15:00:00.000Z');
      }

      // 2. Multi-PR reused branch shadow fails closed; rotated .1 archive carries start timestamp & monotonic HWM
      fs.writeFileSync(predSf, mk(null, null, 1, 150, 2.0, '2026-12-18T10:00:00Z') + mk(100, null, 2, 200, 3.0, '2026-12-18T11:00:00Z') + mk(200, null, 1, 20, 0.5, '2026-12-18T12:00:00Z'));
      const reusedFail = projectRepoChangeMetrics(fx.dir, fx.env, { base: 'main' });
      expect(reusedFail.ok).toBe(false);
      if (!reusedFail.ok) expect(reusedFail.error).toMatch(/reused branch shadow/);
      fs.writeFileSync(predSf + '.1', mk(500, '#499', 1, 150, 2.0, '2026-12-18T10:00:00Z', 600_000, '2026-12-18T08:00:00Z'));
      fs.writeFileSync(predSf, mk(500, '#499', 2, 40, 0.5, '2026-12-18T11:00:00Z', 900_000, '2026-12-18T09:00:00Z'));
      expect(projectRepoChangeMetrics(fx.dir, fx.env, { base: 'main' }).ok).toBe(false);
      fs.writeFileSync(predSf, mk(500, '#499', 2, 210, 3.0, '2026-12-18T11:00:00Z', 900_000, '2026-12-18T09:00:00Z'));
      const rotOk = projectRepoChangeMetrics(fx.dir, fx.env, { base: 'main' });
      expect(rotOk.ok).toBe(true);
      if (rotOk.ok) {
        expect(rotOk.records[0]!.cost).toEqual({ list_usd: 210, charged_usd: 3.0 });
        expect(rotOk.records[0]!.timestamps.t_intent_or_first_edit_utc).toBeNull();
      }
      fs.rmSync(predSf + '.1', { force: true });
      // Branch-derived fallback objective_id upgrading to explicit objective_id succeeds, while distinct explicit objective_ids fail closed
      fs.writeFileSync(predSf, mk(500, null, 1, 50, 1.0, '2026-12-18T10:00:00Z', 600_000, '2026-12-18T09:00:00Z', `${loc.slug}:feat/p2-pred`) + mk(500, null, 2, 80, 1.5, '2026-12-18T11:00:00Z', 900_000, '2026-12-18T09:00:00Z', 'OBJ-UPGRADED'));
      expect(projectRepoChangeMetrics(fx.dir, fx.env, { base: 'main' }).ok).toBe(true);
      fs.writeFileSync(predSf, mk(500, null, 1, 50, 1.0, '2026-12-18T10:00:00Z', 600_000, '2026-12-18T09:00:00Z', 'OBJ-ONE') + mk(500, null, 2, 80, 1.5, '2026-12-18T11:00:00Z', 900_000, '2026-12-18T09:00:00Z', 'OBJ-TWO'));
      expect(projectRepoChangeMetrics(fx.dir, fx.env, { base: 'main' }).ok).toBe(false);

      // 3. Follow-up row with pr_number: null preserves active PR 500 + supersedes_pr #499 (and #500 objective_id without taskId)
      fs.writeFileSync(predSf, mk(500, '#499', 1, 40, 1.0, '2026-12-18T10:00:00Z') + mk(null, null, 2, 60, 1.5, '2026-12-18T11:00:00Z'));
      const keepPr = projectRepoChangeMetrics(fx.dir, fx.env, { base: 'main' });
      expect(keepPr.ok).toBe(true);
      if (keepPr.ok) {
        expect(keepPr.records[0]!.attempts[0]!.pr_number).toBe(500);
        expect(keepPr.records[0]!.attempts[0]!.supersedes_pr).toBe(499);
      }
      const fxNoTask = makeRepoFixture('feat/p2-prdrop');
      const dropLoc = branchRoundsPath(fxNoTask.dir, fxNoTask.env, 'feat/p2-prdrop');
      const dropSf = convergenceShadowPath(fxNoTask.env, dropLoc.slug, 'feat/p2-prdrop');
      fs.mkdirSync(path.dirname(dropSf), { recursive: true });
      const mkDrop = (pr: number | null, sup: string | null, rounds: number, list: number, chg: number, rec: string) => JSON.stringify({
        recorded_at_utc: rec, completed_rounds: rounds, timing: { objective_started_at_utc: '2026-12-18T09:00:00Z', active_execution_ms: 600_000 },
        cost: { decision_point_cumulative_list_usd: list, decision_point_cumulative_charged_usd: chg },
        lineage: { repo: dropLoc.slug, branch: 'feat/p2-prdrop', pr_number: pr, supersedes_pr: sup },
      }) + '\n';
      fs.writeFileSync(dropSf, mkDrop(500, '#499', 1, 40, 1.0, '2026-12-18T10:00:00Z') + mkDrop(null, null, 2, 60, 1.5, '2026-12-18T11:00:00Z'));
      const keepPrId = projectRepoChangeMetrics(fxNoTask.dir, fxNoTask.env, { base: 'main' });
      expect(keepPrId.ok).toBe(true);
      if (keepPrId.ok) {
        expect(keepPrId.records[0]!.objective_id).toBe(`${dropLoc.slug}#500`);
        expect(keepPrId.records[0]!.attempts[0]!.pr_number).toBe(500);
        expect(keepPrId.records[0]!.attempts[0]!.supersedes_pr).toBe(499);
      }

      // 4. Successor counter reset (pred $150 -> succ [$40, $180]) fails closed; same-PR continuity succeeds
      fs.writeFileSync(predSf, mk(500, null, 1, 150, 2.0, '2026-12-18T10:00:00Z'));
      fx.git('checkout', '-b', 'feat/p2-succ');
      expect(recordTaskBranchTransition(fx.dir, fx.env, { taskId: 'TASK-P2-LIVE', fromBranch: 'feat/p2-pred', toBranch: 'feat/p2-succ', base: 'main' }).ok).toBe(true);
      const succSf = convergenceShadowPath(fx.env, loc.slug, 'feat/p2-succ');
      fs.writeFileSync(succSf, mk(501, '#500', 1, 40, 0.5, '2026-12-18T11:00:00Z', 600_000, '2026-12-18T09:00:00Z', undefined, 'feat/p2-succ') + mk(501, '#500', 2, 180, 2.5, '2026-12-18T12:00:00Z', 600_000, '2026-12-18T09:00:00Z', undefined, 'feat/p2-succ'));
      expect(projectRepoChangeMetrics(fx.dir, fx.env, { base: 'main' }).ok).toBe(false);
      fs.writeFileSync(succSf, mk(500, null, 2, 180, 2.5, '2026-12-18T12:00:00Z', 600_000, '2026-12-18T09:00:00Z', undefined, 'feat/p2-succ'));
      const samePrOk = projectRepoChangeMetrics(fx.dir, fx.env, { base: 'main' });
      expect(samePrOk.ok).toBe(true);
      if (samePrOk.ok) {
        expect(samePrOk.records[0]!.attempts).toHaveLength(1);
        expect(samePrOk.records[0]!.cost.list_usd).toBe(180);
      }

      // 5. Implicit observation fallback advances censor past skewed predecessor shadow without crashing
      fs.writeFileSync(predSf, mk(500, null, 1, 100, 2.0, '2026-12-18T12:00:00Z'));
      fs.writeFileSync(succSf, mk(501, '#500', 2, 140, 3.0, '2026-12-18T11:00:00Z', 600_000, '2026-12-18T09:00:00Z', undefined, 'feat/p2-succ'));
      const implicitAdv = projectRepoChangeMetrics(fx.dir, fx.env, { base: 'main' });
      expect(implicitAdv.ok, implicitAdv.ok ? '' : implicitAdv.error).toBe(true);
      if (implicitAdv.ok) expect(implicitAdv.records[0]!.timestamps.t_complete_or_censor_utc).toBe('2026-12-18T12:00:00.000Z');

      // 6. Verified deleted-predecessor continuity projects chain cleanly; unverified raw task.transitions splice to foreign task branch is never honored
      const fxDel = makeRepoFixture('feat/hop-a');
      fxDel.commitFile('src/h.ts', 'export const h = 1;\n', 'feat: hop a');
      fxDel.logReview({ pass: 1, status: 'clean', converged: true, issues_found: 0, critical: 0, findings: [] });
      expect(recordTaskSnapshot(fxDel.dir, fxDel.env, { taskId: 'TASK-DEL', base: 'main' }).ok).toBe(true);
      const loc3 = branchRoundsPath(fxDel.dir, fxDel.env, 'feat/hop-a');
      const sfA = convergenceShadowPath(fxDel.env, loc3.slug, 'feat/hop-a');
      const sfB = convergenceShadowPath(fxDel.env, loc3.slug, 'feat/hop-b');
      const sfForeign = convergenceShadowPath(fxDel.env, loc3.slug, 'feat/foreign-task');
      fs.mkdirSync(path.dirname(sfA), { recursive: true });
      const mk3 = (br: string, pr: number, sup: number | null, r: number, l: number, c: number, rec: string, start?: string) => JSON.stringify({
        recorded_at_utc: rec, completed_rounds: r,
        timing: { ...(start ? { objective_started_at_utc: start } : {}), active_execution_ms: r * 300_000 },
        cost: { decision_point_cumulative_list_usd: l, decision_point_cumulative_charged_usd: c },
        lineage: { repo: loc3.slug, branch: br, pr_number: pr, supersedes_pr: sup },
      }) + '\n';
      fs.writeFileSync(sfA, mk3('feat/hop-a', 6001, null, 1, 30, 1.0, '2026-12-18T10:00:00Z', '2026-12-18T09:00:00Z'));
      fxDel.git('checkout', '-b', 'feat/hop-b');
      expect(recordTaskBranchTransition(fxDel.dir, fxDel.env, { taskId: 'TASK-DEL', fromBranch: 'feat/hop-a', toBranch: 'feat/hop-b', base: 'main' }).ok).toBe(true);
      fxDel.commitFile('src/h.ts', 'export const h = 2;\n', 'feat: hop b');
      fxDel.logReview({ pass: 2, status: 'clean', converged: true, issues_found: 0, critical: 0, findings: [] });
      fs.writeFileSync(sfB, mk3('feat/hop-b', 6002, 6001, 2, 70, 2.0, '2026-12-18T11:00:00Z'));
      fxDel.git('branch', '-D', 'feat/hop-a');
      // Forged unverified transition in task file pointing to another task's shadow must NOT splice
      fs.writeFileSync(sfForeign, mk3('feat/foreign-task', 9999, null, 9, 999, 99.0, '2026-12-18T10:30:00Z'));
      const taskDir = path.join(fxDel.state, 'projects', loc3.slug, 'review-continuity', 'tasks');
      if (fs.existsSync(taskDir)) {
        for (const f of fs.readdirSync(taskDir).filter((x) => x.endsWith('.json'))) {
          const fp = path.join(taskDir, f);
          const doc = JSON.parse(fs.readFileSync(fp, 'utf8'));
          if (Array.isArray(doc.transitions)) {
            doc.transitions.unshift({ from_branch: 'feat/other', to_branch: 'feat/foreign-task' });
            fs.writeFileSync(fp, JSON.stringify(doc));
          }
        }
      }
      const delOk = projectRepoChangeMetrics(fxDel.dir, fxDel.env, { base: 'main' });
      expect(delOk.ok, delOk.ok ? '' : delOk.error).toBe(true);
      if (delOk.ok) {
        expect(delOk.records).toHaveLength(1);
        expect(delOk.records[0]!.attempts.map((a) => a.pr_number)).toEqual([6001, 6002]);
        expect(delOk.records[0]!.cost).toEqual({ list_usd: 70, charged_usd: 2.0 });
        expect(delOk.records[0]!.timestamps.t_intent_or_first_edit_utc).toBeNull();
      }

      // 7. Same-PR branch collapse sums local rounds (2 + 1 = 3, never drops to 2) across continuity transition without duplicate PR crash
      const fxSame = makeRepoFixture('feat/same-pr-1');
      fxSame.commitFile('src/s.ts', 'export const s = 1;\n', 'feat: same 1');
      fxSame.logReview({ pass: 1, status: 'clean', converged: true, issues_found: 0, critical: 0, findings: [] });
      fxSame.commitFile('src/s.ts', 'export const s = 11;\n', 'feat: same 1b');
      fxSame.logReview({ pass: 2, status: 'clean', converged: true, issues_found: 0, critical: 0, findings: [] });
      expect(recordTaskSnapshot(fxSame.dir, fxSame.env, { taskId: 'TASK-SAME-PR', base: 'main' }).ok).toBe(true);
      const locS = branchRoundsPath(fxSame.dir, fxSame.env, 'feat/same-pr-1');
      const mkS = (br: string, pr: number | null, r: number, l: number, c: number, rec: string) => JSON.stringify({
        recorded_at_utc: rec, completed_rounds: r, timing: { objective_started_at_utc: '2026-12-18T09:00:00Z', active_execution_ms: r * 300_000 },
        cost: { decision_point_cumulative_list_usd: l, decision_point_cumulative_charged_usd: c },
        lineage: { repo: locS.slug, branch: br, pr_number: pr, supersedes_pr: null },
      }) + '\n';
      const sfS1 = convergenceShadowPath(fxSame.env, locS.slug, 'feat/same-pr-1');
      fs.mkdirSync(path.dirname(sfS1), { recursive: true });
      fs.writeFileSync(sfS1, mkS('feat/same-pr-1', 700, 2, 50, 1.0, '2026-12-18T10:00:00Z'));
      fxSame.git('checkout', '-b', 'feat/same-pr-2');
      expect(recordTaskBranchTransition(fxSame.dir, fxSame.env, { taskId: 'TASK-SAME-PR', fromBranch: 'feat/same-pr-1', toBranch: 'feat/same-pr-2', base: 'main' }).ok).toBe(true);
      fxSame.commitFile('src/s.ts', 'export const s = 2;\n', 'feat: same 2');
      fxSame.logReview({ pass: 3, status: 'clean', converged: true, issues_found: 0, critical: 0, findings: [] });
      expect(recordTaskSnapshot(fxSame.dir, fxSame.env, { taskId: 'TASK-SAME-PR', base: 'main' }).ok).toBe(true);
      const sfS2 = convergenceShadowPath(fxSame.env, locS.slug, 'feat/same-pr-2');
      fs.writeFileSync(sfS2, mkS('feat/same-pr-2', 700, 3, 90, 2.0, '2026-12-18T11:00:00Z'));
      const sameRes = projectRepoChangeMetrics(fxSame.dir, fxSame.env, { base: 'main' });
      expect(sameRes.ok, sameRes.ok ? '' : sameRes.error).toBe(true);
      if (sameRes.ok) {
        expect(sameRes.records[0]!.attempts).toHaveLength(1);
        expect(sameRes.records[0]!.retries.total_review_passes).toBe(3);
      }
      // Even when shadow omits completed_rounds on successor, summed branch-local rounds (2 + 1 = 3) are preserved without loss
      fs.writeFileSync(sfS2, JSON.stringify({ recorded_at_utc: '2026-12-18T11:00:00Z', cost: { decision_point_cumulative_list_usd: 90, decision_point_cumulative_charged_usd: 2.0 }, lineage: { repo: locS.slug, branch: 'feat/same-pr-2', pr_number: 700, supersedes_pr: null } }) + '\n');
      const sameNoShR = projectRepoChangeMetrics(fxSame.dir, fxSame.env, { base: 'main' });
      expect(sameNoShR.ok, sameNoShR.ok ? '' : sameNoShR.error).toBe(true);
      if (sameNoShR.ok) {
        expect(sameNoShR.records[0]!.attempts).toHaveLength(1);
        expect(sameNoShR.records[0]!.retries.total_review_passes).toBe(3);
      }

      // 8. Guarded branch review-rounds ledger: symlink or corrupt JSON fails closed; omitted trailing shadow cost marks cost unknown
      const fxGuard = makeRepoFixture('feat/ledger-guard');
      fxGuard.commitFile('src/g.ts', 'export const g = 1;\n', 'feat: guard');
      const locG = branchRoundsPath(fxGuard.dir, fxGuard.env, 'feat/ledger-guard');
      fs.mkdirSync(path.dirname(locG.file), { recursive: true });
      fs.writeFileSync(locG.file, '{corrupt json');
      expect(projectRepoChangeMetrics(fxGuard.dir, fxGuard.env, { base: 'main' }).ok).toBe(false);
      const symTarget = path.join(fxGuard.state, 'outside-ledger.json');
      fs.writeFileSync(symTarget, '{"schema_version":1,"rounds":[],"stops":[]}');
      fs.unlinkSync(locG.file);
      fs.symlinkSync(symTarget, locG.file);
      expect(projectRepoChangeMetrics(fxGuard.dir, fxGuard.env, { base: 'main' }).ok).toBe(false);
      fs.unlinkSync(locG.file);
      const sfG = convergenceShadowPath(fxGuard.env, locG.slug, 'feat/ledger-guard');
      fs.mkdirSync(path.dirname(sfG), { recursive: true });
      fs.writeFileSync(sfG,
        JSON.stringify({ recorded_at_utc: '2026-12-18T10:00:00Z', completed_rounds: 1, timing: { objective_started_at_utc: '2026-12-18T09:00:00Z' }, cost: { decision_point_cumulative_list_usd: 150, decision_point_cumulative_charged_usd: 2.0 }, lineage: { repo: locG.slug, pr_number: 801 } }) + '\n' +
        JSON.stringify({ recorded_at_utc: '2026-12-18T11:00:00Z', completed_rounds: 2, lineage: { repo: locG.slug, pr_number: 801 } }) + '\n',
      );
      const omittedCost = projectRepoChangeMetrics(fxGuard.dir, fxGuard.env, { base: 'main' });
      expect(omittedCost.ok, omittedCost.ok ? '' : omittedCost.error).toBe(true);
      if (omittedCost.ok) {
        expect(omittedCost.records[0]!.cost).toEqual({ list_usd: null, charged_usd: null });
        expect(omittedCost.records[0]!.observation_status).toBe('incomplete');
      }
    }, 30_000);
  });

  test('Pass 5 regressions: observation fallback, single-chain ordering/effState/aggChainCost, terminal tail timestamps, reland chain, shadow identity mismatch, prebuilt validation, offline rounds, and cost quantization', () => {
    // 1. Implicit shadow.recorded_at_utc earlier than created_at_utc or active_intervals advances to latest observed timestamp cleanly
    const [preCreateOpen] = linkObjectiveLineages([{
      pr_number: 1, branch: 'feat/open', state: 'open', repo: 'r/x',
      t_intent_or_first_edit_utc: '2026-12-18T09:00:00Z', created_at_utc: '2026-12-18T10:30:00Z',
      active_intervals: [{ start_utc: '2026-12-18T09:00:00Z', end_utc: '2026-12-18T11:00:00Z' }],
      shadow: { recorded_at_utc: '2026-12-18T10:00:00Z', cost: { decision_point_cumulative_list_usd: 20, decision_point_cumulative_charged_usd: 0.5 } } as any,
    }]);
    expect(preCreateOpen!.timestamps.t_complete_or_censor_utc).toBe('2026-12-18T11:00:00.000Z');
    expect(validateWholeChangeRecord(preCreateOpen!).ok).toBe(true);

    // 2. Single-chain predecessor ordering & effState upgrade
    const [untSup] = linkObjectiveLineages([
      { pr_number: 2, branch: 'b', state: 'merged', supersedes_pr: 1, objective_id: 'O-US', repo: 'r/x', created_at_utc: '2026-12-18T02:00:00Z', closed_or_merged_at_utc: '2026-12-18T03:00:00Z', shadow: { cost: { decision_point_cumulative_list_usd: 100, decision_point_cumulative_charged_usd: 2.0 } } as any },
      { pr_number: 1, branch: 'a', state: 'closed_superseded', objective_id: 'O-US', repo: 'r/x', shadow: { cost: { decision_point_cumulative_list_usd: 40, decision_point_cumulative_charged_usd: 0.8 } } as any },
    ]);
    expect(untSup!.attempts.map((a) => a.pr_number)).toEqual([1, 2]);
    expect(untSup!.cost).toEqual({ list_usd: 100, charged_usd: 2.0 });
    const [concSide] = linkObjectiveLineages([
      { pr_number: 10, branch: 'win', state: 'merged', supersedes_pr: 11, objective_id: 'O-CS', repo: 'r/x', created_at_utc: '2026-12-18T10:00:00Z', closed_or_merged_at_utc: '2026-12-18T12:00:00Z', shadow: { cost: { decision_point_cumulative_list_usd: 25, decision_point_cumulative_charged_usd: 0.5 } } as any },
      { pr_number: 11, branch: 'side', state: 'closed_superseded', objective_id: 'O-CS', repo: 'r/x', created_at_utc: '2026-12-18T10:30:00Z', closed_or_merged_at_utc: '2026-12-18T11:00:00Z', shadow: { cost: { decision_point_cumulative_list_usd: 12, decision_point_cumulative_charged_usd: 0.2 } } as any },
    ]);
    expect(concSide!.attempts.map((a) => a.pr_number)).toEqual([11, 10]);
    expect(concSide!.cost).toEqual({ list_usd: 25, charged_usd: 0.5 });
    const [extSupEff] = linkObjectiveLineages([
      { pr_number: 20, branch: 'old', state: 'closed_abandoned', superseded_by_pr: 21, objective_id: 'O-ES', repo: 'r/x' },
      { pr_number: 21, branch: 'win', state: 'merged', objective_id: 'O-ES', repo: 'r/x', t_intent_or_first_edit_utc: '2026-12-18T01:00:00Z', closed_or_merged_at_utc: '2026-12-18T02:00:00Z', shadow: { cost: { decision_point_cumulative_list_usd: 50, decision_point_cumulative_charged_usd: 1.0 } } as any },
    ]);
    expect(extSupEff!.outcome).toBe('merged');
    expect(extSupEff!.cost).toEqual({ list_usd: 50, charged_usd: 1.0 });

    // 3. Superseded merged predecessor timestamps/releases never leak into terminal tail; reland-after-revert selects terminal closed_or_merged_at_utc
    const [missTermMerge] = linkObjectiveLineages([
      { pr_number: 30, branch: 'm1', state: 'merged', repo: 'r/x', t_intent_or_first_edit_utc: '2026-12-18T09:00:00Z', closed_or_merged_at_utc: '2026-12-18T10:00:00Z', t_usable_release_utc: '2026-12-18T10:30:00Z' },
      { pr_number: 31, branch: 'm2', state: 'merged', repo: 'r/x', supersedes_pr: 30, closed_or_merged_at_utc: null, active_intervals: [{ start_utc: '2026-12-18T10:30:00Z', end_utc: '2026-12-18T11:00:00Z' }] },
    ]);
    expect(missTermMerge!.timestamps.t_merged_utc).toBeNull();
    expect(missTermMerge!.timestamps.t_usable_release_utc).toBeNull();
    expect(missTermMerge!.timing.active_execution_union_s).toBe(1800);
    expect(validateWholeChangeRecord(missTermMerge!).ok).toBe(true);
    const [staleRel] = linkObjectiveLineages([
      { pr_number: 32, branch: 'm1', state: 'merged', repo: 'r/x', t_intent_or_first_edit_utc: '2026-12-18T09:00:00Z', closed_or_merged_at_utc: '2026-12-18T10:00:00Z', t_usable_release_utc: '2026-12-18T10:30:00Z' },
      { pr_number: 33, branch: 'm2', state: 'merged', repo: 'r/x', supersedes_pr: 32, closed_or_merged_at_utc: '2026-12-18T12:00:00Z' },
    ]);
    expect(staleRel!.timestamps.t_merged_utc).toBe('2026-12-18T12:00:00.000Z');
    expect(staleRel!.timestamps.t_usable_release_utc).toBeNull();
    expect(validateWholeChangeRecord(staleRel!).ok).toBe(true);
    const [relandWin] = linkObjectiveLineages([
      { pr_number: 40, branch: 'rev', state: 'reverted', objective_id: 'O-REL', repo: 'r/x', created_at_utc: '2026-12-18T03:00:00Z', closed_or_merged_at_utc: '2026-12-18T04:00:00Z' },
      { pr_number: 41, branch: 'land', state: 'merged', supersedes_pr: 40, objective_id: 'O-REL', repo: 'r/x', created_at_utc: '2026-12-18T02:00:00Z', closed_or_merged_at_utc: '2026-12-18T06:00:00Z' },
    ]);
    expect(relandWin!.outcome).toBe('merged');
    expect(relandWin!.timestamps.t_merged_utc).toBe('2026-12-18T06:00:00.000Z');

    // 4. Mismatched shadow lineage identity (repo or PR) fails closed; offline predecessor_count:0 without continuity does not double-count; 25-attempt quantized costs reconcile
    expect(() => linkObjectiveLineages([
      { pr_number: 20, branch: 'a', state: 'merged', repo: 'other/y' },
      { pr_number: 21, branch: 'b', state: 'open', repo: 'r/x', shadow: { lineage: { repo: 'other/y', pr_number: 20, supersedes_pr: 20 } } as any },
    ])).toThrow(/mismatched shadow lineage identity/);
    const [branchLocalZero] = linkObjectiveLineages([
      { pr_number: 50, branch: 'a', state: 'closed_superseded', repo: 'r/x', shadow: { lineage: { repo: 'r/x', pr_number: 50, objective_rounds_total: 3, predecessor_count: 0 } } as any },
      { pr_number: 51, branch: 'b', state: 'merged', repo: 'r/x', supersedes_pr: 50, shadow: { lineage: { repo: 'r/x', pr_number: 51, objective_rounds_total: 3, predecessor_count: 0 } } as any },
    ]);
    expect(branchLocalZero!.attempts.map((a) => a.review_passes)).toEqual([3, 3]);
    expect(branchLocalZero!.retries.total_review_passes).toBe(6);
    const [carriedNoDup] = linkObjectiveLineages([
      { pr_number: 50, branch: 'a', state: 'closed_superseded', repo: 'r/x', shadow: { lineage: { repo: 'r/x', pr_number: 50, objective_rounds_total: 3, predecessor_count: 0 } } as any },
      { pr_number: 51, branch: 'b', state: 'merged', repo: 'r/x', supersedes_pr: 50, continuity: { carried_history: { rounds: 3 } } as any, shadow: { lineage: { repo: 'r/x', pr_number: 51, objective_rounds_total: 3, predecessor_count: 0 } } as any },
    ]);
    expect(carriedNoDup!.attempts.map((a) => a.review_passes)).toEqual([3, 0]);
    expect(carriedNoDup!.retries.total_review_passes).toBe(3);
    const [hop3Offline] = linkObjectiveLineages([
      { pr_number: 52, branch: 'a', state: 'closed_superseded', repo: 'r/x', shadow: { lineage: { repo: 'r/x', pr_number: 52, objective_rounds_total: 3, predecessor_count: 0 } } as any },
      { pr_number: 53, branch: 'b', state: 'closed_superseded', repo: 'r/x', supersedes_pr: 52, continuity: { carried_history: { rounds: 3 } } as any, shadow: { lineage: { repo: 'r/x', pr_number: 53, objective_rounds_total: 5, predecessor_count: 1 } } as any },
      { pr_number: 54, branch: 'c', state: 'merged', repo: 'r/x', supersedes_pr: 53, continuity: { carried_history: { rounds: 2 } } as any, shadow: { lineage: { repo: 'r/x', pr_number: 54, objective_rounds_total: 6, predecessor_count: 2 } } as any },
    ]);
    expect(hop3Offline!.attempts.map((a) => a.review_passes)).toEqual([3, 2, 1]);
    expect(hop3Offline!.retries.total_review_passes).toBe(6);
    const quantChain = Array.from({ length: 25 }, (_, i) => ({
      pr_number: 900 + i, branch: `q${i}`, state: (i === 24 ? 'merged' : 'closed_superseded') as any, repo: 'r/x',
      ...(i > 0 ? { supersedes_pr: 899 + i } : {}),
      shadow: { cost: { decision_point_cumulative_list_usd: (i + 1) * 0.00000049, decision_point_cumulative_charged_usd: (i + 1) * 0.00000049 } } as any,
    }));
    const [quantRec] = linkObjectiveLineages(quantChain);
    expect(validateWholeChangeRecord(quantRec!).ok).toBe(true);

    // 5. Tightened prebuilt record validation catches null/divergent t_merged_utc, release without merge, and tampered retries
    const [baseRec] = linkObjectiveLineages([{
      pr_number: 60, branch: 'v', state: 'merged', repo: 'r/x',
      t_intent_or_first_edit_utc: '2026-12-18T00:00:00Z', closed_or_merged_at_utc: '2026-12-18T04:00:00Z',
      review_passes: 2, list_usd: 10, charged_usd: 1,
    }]);
    expect(validateWholeChangeRecord({ ...structuredClone(baseRec!), timestamps: { ...baseRec!.timestamps, t_merged_utc: null, t_usable_release_utc: '2026-12-18T02:00:00Z' } }).errors).toEqual(expect.arrayContaining(['complete_merge_timestamp_mismatch', 'release_before_merge']));
    expect(validateWholeChangeRecord({ ...structuredClone(baseRec!), timestamps: { ...baseRec!.timestamps, t_complete_or_censor_utc: '2026-12-18T01:00:00Z', t_merged_utc: '2026-12-18T01:00:00Z' }, timing: { ...baseRec!.timing, total_elapsed_s: 3600, unexplained_gap_s: 3600 } }).errors).toContain('merge_attempt_timestamp_mismatch');
    expect(validateWholeChangeRecord({ ...structuredClone(baseRec!), retries: { ...baseRec!.retries, total_review_passes: 99 } }).errors).toContain('invalid_retries');
  });

  test('Pass 6 / Option 2 regressions: repo-slug canonicalization, open observed-activity risk set, abandoned timestamp guard, multi-attempt shadow active incomplete, and fail-closed topology', () => {
    // 1. Canonical owner/repo <-> slug <-> hosted 16-hex slug unification & ambiguous slug fail-closed
    const slugChain = linkObjectiveLineages([
      { pr_number: 801, branch: 'a', state: 'closed_superseded', repo: 'garrytan-gstack', list_usd: 10, charged_usd: 0.2 },
      { pr_number: 802, branch: 'b', state: 'merged', repo: 'GarryTan/GStack', supersedes_pr: 'garrytan/gstack#801', list_usd: 15, charged_usd: 0.3 },
    ]);
    expect(slugChain).toHaveLength(1);
    expect(slugChain[0]!.repo).toBe('GarryTan/GStack');
    expect(slugChain[0]!.attempts.map((a) => a.pr_number)).toEqual([801, 802]);
    const verifiedGhSlug = remoteSlug('https://github.com/garrytan/gstack');
    const hostedSlugChain = linkObjectiveLineages([
      { pr_number: 803, branch: 'a', state: 'closed_superseded', repo: verifiedGhSlug, list_usd: 5, charged_usd: 0.1 },
      { pr_number: 804, branch: 'b', state: 'merged', repo: 'garrytan/gstack', supersedes_pr: 803, list_usd: 7, charged_usd: 0.2 },
    ]);
    expect(hostedSlugChain).toHaveLength(1);
    expect(hostedSlugChain[0]!.attempts.map((a) => a.pr_number)).toEqual([803, 804]);
    // Foreign host remoteSlug with identical owner/repo segments MUST NOT merge into team/widgets
    const foreignHostSlug = remoteSlug('https://git.example.test/department/team/widgets');
    const foreignIsolated = linkObjectiveLineages([
      { pr_number: 10, branch: 'a', state: 'closed_abandoned', repo: foreignHostSlug, list_usd: 15, charged_usd: 0.3 },
      { pr_number: 11, branch: 'b', state: 'merged', repo: 'team/widgets', supersedes_pr: 10, list_usd: 20, charged_usd: 0.4 },
    ]);
    expect(foreignIsolated).toHaveLength(2);
    expect(() => linkObjectiveLineages([
      { pr_number: 810, branch: 'a', state: 'merged', repo: 'garrytan-gstack' },
      { pr_number: 810, branch: 'b', state: 'merged', repo: 'garrytan/gstack' },
    ])).toThrow(/duplicate attempt/);
    expect(() => linkObjectiveLineages([
      { pr_number: 811, branch: 'a', state: 'merged', repo: 'a/b-c' },
      { pr_number: 812, branch: 'b', state: 'merged', repo: 'a-b/c' },
      { pr_number: 813, branch: 'c', state: 'merged', repo: 'a-b-c' },
    ])).toThrow(/ambiguous repo slug/);

    // 2. Open objective with observed active/wait intervals stays in Aalen-Johansen risk set without shadow or observed_at_utc
    const openActRecs = linkObjectiveLineages([
      { pr_number: 820, branch: 'm', state: 'merged', repo: 'r/x', t_intent_or_first_edit_utc: '2026-12-18T00:00:00Z', closed_or_merged_at_utc: '2026-12-18T01:00:00Z' },
      { pr_number: 821, branch: 'o', state: 'open', repo: 'r/x', t_intent_or_first_edit_utc: '2026-12-18T00:00:00Z', active_intervals: [{ start_utc: '2026-12-18T00:10:00Z', end_utc: '2026-12-18T02:00:00Z' }] },
    ]);
    expect(openActRecs[1]!.timestamps.t_complete_or_censor_utc).toBe('2026-12-18T02:00:00.000Z');
    const openActSum = summarizeCompetingOutcomes(openActRecs);
    expect(openActSum.observed_duration_count).toBe(2);
    expect(openActSum.completion_probability).toBeCloseTo(0.5, 6);

    // 3. Prebuilt record with fabricated abandonment timestamp fails validation (abandoned_attempt_timestamp_mismatch)
    const [abRec] = linkObjectiveLineages([{
      pr_number: 830, branch: 'ab', state: 'closed_abandoned', repo: 'r/x',
      t_intent_or_first_edit_utc: '2026-12-18T00:00:00Z', closed_or_merged_at_utc: '2026-12-18T02:00:00Z',
      list_usd: 10, charged_usd: 0.2,
    }]);
    expect(validateWholeChangeRecord({
      ...structuredClone(abRec!),
      timestamps: { ...abRec!.timestamps, t_complete_or_censor_utc: '2026-12-18T04:00:00.000Z' },
      timing: { ...abRec!.timing, total_elapsed_s: 14400, unexplained_gap_s: 14400 },
    }).errors).toContain('abandoned_attempt_timestamp_mismatch');

    // 4. Tail missing shadow cost after merged predecessor fails closed to null (never pretends unobserved tail cost is $0)
    const [tailNoCost] = linkObjectiveLineages([
      { pr_number: 840, branch: 'a', state: 'merged', repo: 'r/x', closed_or_merged_at_utc: '2026-12-18T01:00:00Z', shadow: { cost: { decision_point_cumulative_list_usd: 50, decision_point_cumulative_charged_usd: 1.0 } } as any },
      { pr_number: 841, branch: 'b', state: 'closed_abandoned', supersedes_pr: 840, repo: 'r/x', closed_or_merged_at_utc: '2026-12-18T02:00:00Z' },
    ]);
    expect(tailNoCost!.cost).toEqual({ list_usd: null, charged_usd: null });
    expect(tailNoCost!.observation_status).toBe('incomplete');

    // 5. Pass 7 regressions: transitive origin-anchored & pre-PR chains, tail-first validateWholeChangeRecord, shExpOid repo prefix, explicit-only handoff, scalar active incomplete, counter-reset rounds, refs/heads/, costReconciles, and trimmed objective_id
    const [originAnchored] = linkObjectiveLineages([
      { pr_number: 100, branch: 'feat/origin', state: 'closed_superseded', repo: 'r/x', task_id: 'T1', t_intent_or_first_edit_utc: '2026-12-18T00:00:00Z', closed_or_merged_at_utc: '2026-12-18T01:00:00Z' },
      { pr_number: 101, branch: 'feat/try2', state: 'closed_superseded', repo: 'r/x', task_id: 'T1', supersedes_pr: 100, closed_or_merged_at_utc: '2026-12-18T02:00:00Z', continuity: { task_id: 'T1', predecessor_branch: 'feat/origin' } as any },
      { pr_number: 102, branch: 'feat/try3', state: 'merged', repo: 'r/x', task_id: 'T1', supersedes_pr: 101, closed_or_merged_at_utc: '2026-12-18T03:00:00Z', continuity: { task_id: 'T1', predecessor_branch: 'feat/origin' } as any },
    ]);
    expect(originAnchored!.attempts.map((a) => a.pr_number)).toEqual([100, 101, 102]);
    const [prePrTrans] = linkObjectiveLineages([
      { pr_number: 10, branch: 'feat/a', state: 'closed_superseded', repo: 'r/x' },
      { pr_number: null, branch: 'feat/b', state: 'closed_superseded', repo: 'r/x', continuity: { predecessor_branch: 'feat/a' } as any },
      { pr_number: 12, branch: 'feat/c', state: 'merged', supersedes_pr: 10, repo: 'r/x', continuity: { predecessor_branch: 'feat/b' } as any },
    ]);
    expect(prePrTrans!.attempts.map((a) => a.branch)).toEqual(['feat/a', 'feat/b', 'feat/c']);
    // Tail-first validateWholeChangeRecord rejects mislabeled multi-attempt outcome, stale merge timestamp, hidden cost, padded objective_id, and refs/heads/
    const [multiMerged] = linkObjectiveLineages([
      { pr_number: 1, branch: 'a', state: 'merged', repo: 'r/x', t_intent_or_first_edit_utc: '2026-12-18T00:00:00Z', closed_or_merged_at_utc: '2026-12-18T01:00:00Z', list_usd: 10, charged_usd: 0.2 },
      { pr_number: 2, branch: 'b', state: 'merged', supersedes_pr: 1, repo: 'r/x', closed_or_merged_at_utc: '2026-12-18T02:00:00Z', list_usd: 20, charged_usd: 0.4 },
    ]);
    expect(validateWholeChangeRecord({ ...structuredClone(multiMerged!), outcome: 'open_right_censored', timestamps: { ...multiMerged!.timestamps, t_merged_utc: null } }).errors).toContain('outcome_evidence_mismatch');
    expect(validateWholeChangeRecord({ ...structuredClone(multiMerged!), timestamps: { ...multiMerged!.timestamps, t_merged_utc: '2026-12-18T01:00:00.000Z', t_complete_or_censor_utc: '2026-12-18T01:00:00.000Z' }, timing: { ...multiMerged!.timing, total_elapsed_s: 3600, unexplained_gap_s: 3600 } }).errors).toContain('merge_attempt_timestamp_mismatch');
    expect(validateWholeChangeRecord({ ...structuredClone(multiMerged!), cost: { list_usd: null, charged_usd: 0.6 }, observation_status: 'incomplete', missing_fields: ['cost.list_usd'] }).errors).toContain('cost_attempt_sum_mismatch');
    expect(validateWholeChangeRecord({ ...structuredClone(multiMerged!), objective_id: ' padded ' }).errors).toContain('malformed_record');
    expect(() => linkObjectiveLineages([{ pr_number: null, branch: 'refs/heads/', state: 'open', repo: 'r/x' }])).toThrow(/invalid empty branch/);
    // shExpOid preserves epic:auth (non-repo prefix) so it links with successor branch auth-v2
    const [epicLink] = linkObjectiveLineages([
      { pr_number: 901, branch: 'auth', state: 'closed_superseded', repo: 'r/x', shadow: { lineage: { repo: 'r/x', pr_number: 901, objective_id: 'epic:auth' } } as any },
      { pr_number: 902, branch: 'auth-v2', state: 'merged', supersedes_pr: 901, repo: 'r/x', shadow: { lineage: { repo: 'r/x', pr_number: 902, objective_id: 'epic:auth' } } as any },
    ]);
    expect(epicLink!.objective_id).toBe('epic:auth');
    // Shadow objective_started_at_utc proxy without explicit t_intent_or_first_edit_utc keeps handoff null and unknown_handoff_count=1
    const [proxyOnly] = linkObjectiveLineages([{
      pr_number: 905, branch: 'p', state: 'merged', repo: 'r/x', closed_or_merged_at_utc: '2026-12-18T01:05:00Z',
      shadow: { timing: { objective_started_at_utc: '2026-12-18T01:00:00Z', active_execution_ms: 60_000 }, cost: { decision_point_cumulative_list_usd: 5, decision_point_cumulative_charged_usd: 0.1 } } as any,
    }]);
    expect(proxyOnly!.timestamps.t_intent_or_first_edit_utc).toBeNull();
    expect(summarizeCompetingOutcomes([proxyOnly!]).unknown_handoff_count).toBe(1);
    // Cumulative shadow round counter reset fails closed when predecessor_count > 0
    expect(() => linkObjectiveLineages([
      { pr_number: 910, branch: 'a', state: 'closed_superseded', repo: 'r/x', shadow: { lineage: { repo: 'r/x', pr_number: 910, objective_rounds_total: 4, predecessor_count: 0 } } as any },
      { pr_number: 911, branch: 'b', state: 'merged', supersedes_pr: 910, repo: 'r/x', shadow: { lineage: { repo: 'r/x', pr_number: 911, objective_rounds_total: 2, predecessor_count: 1 } } as any },
    ])).toThrow(/non-monotonic cumulative shadow rounds/);
  });

  describe.skipIf(process.platform === 'win32')('Pass 6 live hygiene: same-PR default shadow objective_id collapse, lab-channel carryUnchanged isolation, pre-evaluate ledger/reviewLog guard, and predecessor task_id guard', () => {
    test('enforces same-PR per-branch shadow objective_id handling, lab-channel isolation, pre-evaluate reviewLog symlink guard, and predecessor task_id mismatch guard', () => {
      // 1. Same-PR 2-branch collapse with distinct default slug:branch shadow objective_ids never misclassifies predecessor default ID as explicit
      const fx3 = makeRepoFixture('feat/na-a');
      fx3.commitFile('src/na.ts', 'export const na = 1;\n', 'feat: na 1');
      fx3.logReview({ pass: 1, status: 'clean', converged: true, issues_found: 0, critical: 0, findings: [] });
      expect(recordTaskSnapshot(fx3.dir, fx3.env, { taskId: 'TASK-NA-2', base: 'main' }).ok).toBe(true);
      const loc3 = branchRoundsPath(fx3.dir, fx3.env, 'feat/na-a');
      const mkSh = (br: string, pr: number | null, r: number, l: number, c: number, rec: string) => JSON.stringify({
        recorded_at_utc: rec, completed_rounds: r,
        timing: { objective_started_at_utc: '2026-12-18T09:00:00Z', active_execution_ms: 300_000 },
        cost: { decision_point_cumulative_list_usd: l, decision_point_cumulative_charged_usd: c },
        lineage: { repo: loc3.slug, branch: br, pr_number: pr, objective_id: loc3.slug + ':' + br, supersedes_pr: null },
      }) + '\n';
      const sfA = convergenceShadowPath(fx3.env, loc3.slug, 'feat/na-a');
      fs.mkdirSync(path.dirname(sfA), { recursive: true });
      fs.writeFileSync(sfA, mkSh('feat/na-a', 700, 1, 20, 0.5, '2026-12-18T10:00:00Z'));
      fx3.git('checkout', '-b', 'feat/na-b');
      expect(recordTaskBranchTransition(fx3.dir, fx3.env, { taskId: 'TASK-NA-2', fromBranch: 'feat/na-a', toBranch: 'feat/na-b', base: 'main' }).ok).toBe(true);
      fx3.commitFile('src/na.ts', 'export const na = 2;\n', 'feat: na 2');
      fx3.logReview({ pass: 2, status: 'clean', converged: true, issues_found: 0, critical: 0, findings: [] });
      fs.writeFileSync(convergenceShadowPath(fx3.env, loc3.slug, 'feat/na-b'), mkSh('feat/na-b', 700, 2, 75, 1.8, '2026-12-18T11:00:00Z'));
      const naRes = projectRepoChangeMetrics(fx3.dir, fx3.env, { base: 'main' });
      expect(naRes.ok, naRes.ok ? '' : naRes.error).toBe(true);
      if (naRes.ok) {
        expect(naRes.records).toHaveLength(1);
        expect(naRes.records[0]!.attempts).toHaveLength(1);
        expect(naRes.records[0]!.objective_id).toBe('TASK-NA-2');
        expect(naRes.records[0]!.cost).toEqual({ list_usd: 75, charged_usd: 1.8 });
        expect(naRes.records[0]!.retries.total_review_passes).toBe(2);
      }

      // 2. Lab-channel review log entry on an unchanged successor branch does NOT block stable carryUnchanged
      const fxLab = makeRepoFixture('feat/lab-pred');
      fxLab.commitFile('src/l.ts', 'export const l = 1;\n', 'feat: lab 1');
      fxLab.logReview({ pass: 1, status: 'clean', converged: true, issues_found: 0, critical: 0, findings: [] });
      expect(recordTaskSnapshot(fxLab.dir, fxLab.env, { taskId: 'TASK-LAB-CARRY', base: 'main' }).ok).toBe(true);
      const locL = branchRoundsPath(fxLab.dir, fxLab.env, 'feat/lab-pred');
      const sfLP = convergenceShadowPath(fxLab.env, locL.slug, 'feat/lab-pred');
      fs.mkdirSync(path.dirname(sfLP), { recursive: true });
      fs.writeFileSync(sfLP, JSON.stringify({
        recorded_at_utc: '2026-12-18T10:00:00Z', completed_rounds: 1,
        timing: { objective_started_at_utc: '2026-12-18T09:00:00Z', active_execution_ms: 300_000 },
        cost: { decision_point_cumulative_list_usd: 55, decision_point_cumulative_charged_usd: 1.1 },
        lineage: { repo: locL.slug, branch: 'feat/lab-pred', pr_number: 910 },
      }) + '\n');
      fxLab.git('checkout', '-b', 'feat/lab-succ');
      expect(recordTaskBranchTransition(fxLab.dir, fxLab.env, { taskId: 'TASK-LAB-CARRY', fromBranch: 'feat/lab-pred', toBranch: 'feat/lab-succ', base: 'main' }).ok).toBe(true);
      const succLocL = branchRoundsPath(fxLab.dir, fxLab.env, 'feat/lab-succ');
      fs.mkdirSync(path.dirname(succLocL.reviewLog), { recursive: true });
      fs.writeFileSync(succLocL.reviewLog, JSON.stringify({
        skill: 'review', status: 'clean', commit: fxLab.git('rev-parse', 'HEAD'), timestamp: '2026-12-18T10:05:00Z',
        tool_channel: 'lab', lab_name: 'exp-lab',
      }) + '\n');
      const labCarry = projectRepoChangeMetrics(fxLab.dir, fxLab.env, { base: 'main' });
      expect(labCarry.ok, labCarry.ok ? '' : labCarry.error).toBe(true);
      if (labCarry.ok) expect(labCarry.records[0]!.cost).toEqual({ list_usd: 55, charged_usd: 1.1 });

      // 3. Symlinked reviewLog fails closed BEFORE evaluateTaskContinuity reads it
      const symLogTarget = path.join(fxLab.state, 'outside-review.jsonl');
      fs.writeFileSync(symLogTarget, '');
      fs.unlinkSync(succLocL.reviewLog);
      fs.symlinkSync(symLogTarget, succLocL.reviewLog);
      const symLogRes = projectRepoChangeMetrics(fxLab.dir, fxLab.env, { base: 'main' });
      expect(symLogRes.ok).toBe(false);
      if (!symLogRes.ok) expect(symLogRes.error).toMatch(/regular non-symlink|unsafe/);
      fs.unlinkSync(succLocL.reviewLog);
      // Unreadable reviewLog (chmod 0000) fails closed when not root
      if (typeof process.getuid === 'function' && process.getuid() !== 0) {
        fs.writeFileSync(succLocL.reviewLog, '{"skill":"review","status":"clean"}\n');
        fs.chmodSync(succLocL.reviewLog, 0o000);
        try {
          const eaccesRes = projectRepoChangeMetrics(fxLab.dir, fxLab.env, { base: 'main' });
          expect(eaccesRes.ok).toBe(false);
          if (!eaccesRes.ok) expect(eaccesRes.error).toMatch(/unreadable/);
        } finally {
          fs.chmodSync(succLocL.reviewLog, 0o600);
          fs.unlinkSync(succLocL.reviewLog);
        }
      }
      // Distinct explicit objective_ids ending in :branch (epic-a:branch vs epic-b:branch) fail closed on reused branch shadow
      fs.writeFileSync(sfLP,
        JSON.stringify({ recorded_at_utc: '2026-12-18T10:00:00Z', completed_rounds: 1, lineage: { repo: locL.slug, branch: 'feat/lab-pred', pr_number: 910, objective_id: 'epic-a:feat/lab-pred' } }) + '\n' +
        JSON.stringify({ recorded_at_utc: '2026-12-18T10:10:00Z', completed_rounds: 2, lineage: { repo: locL.slug, branch: 'feat/lab-pred', pr_number: 910, objective_id: 'epic-b:feat/lab-pred' } }) + '\n',
      );
      expect(projectRepoChangeMetrics(fxLab.dir, fxLab.env, { base: 'main' }).ok).toBe(false);

      // 4. Rebound predecessor branch pointing to a foreign task_id fails closed (mismatched predecessor task_id)
      const fxMis = makeRepoFixture('feat/mis-pred');
      fxMis.commitFile('src/m.ts', 'export const m = 1;\n', 'feat: m 1');
      fxMis.logReview({ pass: 1, status: 'clean', converged: true, issues_found: 0, critical: 0, findings: [] });
      expect(recordTaskSnapshot(fxMis.dir, fxMis.env, { taskId: 'TASK-OWN', base: 'main' }).ok).toBe(true);
      fxMis.git('checkout', '-b', 'feat/mis-succ');
      expect(recordTaskBranchTransition(fxMis.dir, fxMis.env, { taskId: 'TASK-OWN', fromBranch: 'feat/mis-pred', toBranch: 'feat/mis-succ', base: 'main' }).ok).toBe(true);
      fxMis.git('checkout', 'feat/mis-pred');
      const locM = branchRoundsPath(fxMis.dir, fxMis.env, 'feat/mis-pred');
      const brDir = path.join(fxMis.state, 'projects', locM.slug, 'review-continuity', 'branches');
      for (const bf of fs.readdirSync(brDir)) {
        const fp = path.join(brDir, bf);
        const doc = JSON.parse(fs.readFileSync(fp, 'utf8'));
        if (doc.branch === 'feat/mis-pred') fs.unlinkSync(fp);
      }
      expect(recordTaskSnapshot(fxMis.dir, fxMis.env, { taskId: 'TASK-FOREIGN', base: 'main' }).ok).toBe(true);
      fxMis.git('checkout', 'feat/mis-succ');
      const misLive = projectRepoChangeMetrics(fxMis.dir, fxMis.env, { base: 'main' });
      expect(misLive.ok).toBe(false);
      if (!misLive.ok) expect(misLive.error).toMatch(/mismatched predecessor task_id/);
      fxMis.git('branch', '-D', 'feat/mis-pred');
      const misDel = projectRepoChangeMetrics(fxMis.dir, fxMis.env, { base: 'main' });
      expect(misDel.ok).toBe(false);
      if (!misDel.ok) expect(misDel.error).toMatch(/mismatched predecessor task_id/);
    }, 30_000);
  });

  test('Pass 8 offline regressions: cumulative rounds, 3-segment remoteSlug, cross-host URLs, open-vs-abandoned, prebuilt lineage/ties, branch revisit, and unmeasured activity', () => {
    // 1. Cumulative shadow round resets fail closed with carried_history or explicit review_passes; branch-local completed_rounds with predecessor_count > 0 succeeds additively
    expect(() => linkObjectiveLineages([
      { pr_number: 1, branch: 'a', state: 'closed_superseded', repo: 'r/x', shadow: { lineage: { repo: 'r/x', pr_number: 1, objective_rounds_total: 4, predecessor_count: 0 } } as any },
      { pr_number: 2, branch: 'b', state: 'merged', supersedes_pr: 1, repo: 'r/x', continuity: { carried_history: { rounds: 4 } } as any, shadow: { lineage: { repo: 'r/x', pr_number: 2, objective_rounds_total: 2, predecessor_count: 1 } } as any },
    ])).toThrow(/non-monotonic cumulative shadow rounds/);
    expect(() => linkObjectiveLineages([
      { pr_number: 1, branch: 'a', state: 'closed_superseded', repo: 'r/x', review_passes: 4, shadow: { lineage: { repo: 'r/x', pr_number: 1, objective_rounds_total: 4, predecessor_count: 0 } } as any },
      { pr_number: 2, branch: 'b', state: 'merged', supersedes_pr: 1, repo: 'r/x', review_passes: 1, shadow: { lineage: { repo: 'r/x', pr_number: 2, objective_rounds_total: 2, predecessor_count: 1 } } as any },
    ])).toThrow(/non-monotonic cumulative shadow rounds/);
    const [localOnlyWithPred] = linkObjectiveLineages([
      { pr_number: 1, branch: 'a', state: 'closed_superseded', repo: 'r/x', shadow: { completed_rounds: 4, lineage: { repo: 'r/x', pr_number: 1, predecessor_count: 0 } } as any },
      { pr_number: 2, branch: 'b', state: 'merged', supersedes_pr: 1, repo: 'r/x', shadow: { completed_rounds: 2, lineage: { repo: 'r/x', pr_number: 2, predecessor_count: 1 } } as any },
    ]);
    expect(localOnlyWithPred!.retries.total_review_passes).toBe(6);

    // 2. 3-segment hashed remoteSlug + host-qualified GitHub repos link cleanly; cross-host PR URLs stay isolated
    const glSlug = remoteSlug('https://gitlab.com/myorg/myteam/myrepo');
    const [glLinked] = linkObjectiveLineages([
      { pr_number: 7, branch: 'gl-1', state: 'closed_superseded', repo: glSlug, list_usd: 10, charged_usd: 0.2 },
      { pr_number: 8, branch: 'gl-2', state: 'merged', repo: 'gitlab.com/myorg/myteam/myrepo', supersedes_pr: 'https://gitlab.com/myorg/myteam/myrepo/-/merge_requests/7', list_usd: 15, charged_usd: 0.3 },
    ]);
    expect(glLinked!.attempts.map((a) => a.pr_number)).toEqual([7, 8]);
    const [ghHostLinked] = linkObjectiveLineages([
      { pr_number: 10, branch: 'gh-1', state: 'closed_superseded', repo: 'github.com/garrytan/gstack', list_usd: 5, charged_usd: 0.1 },
      { pr_number: 11, branch: 'gh-2', state: 'merged', repo: 'garrytan-gstack', supersedes_pr: 'https://github.com/garrytan/gstack/pull/10', list_usd: 6, charged_usd: 0.2 },
    ]);
    expect(ghHostLinked!.attempts.map((a) => a.pr_number)).toEqual([10, 11]);
    const crossHostSplit = linkObjectiveLineages([
      { pr_number: 1, branch: 'h1', state: 'closed_abandoned', repo: 'team/widgets', list_usd: 10, charged_usd: 0.1 },
      { pr_number: 2, branch: 'h2', state: 'merged', repo: 'team/widgets', supersedes_pr: 'https://git.example.test/team/widgets/pull/1', list_usd: 20, charged_usd: 0.2 },
    ]);
    expect(crossHostSplit).toHaveLength(2);

    // 3. [open, closed_abandoned] and [merged, open, closed_abandoned] stay open_right_censored
    const [openAlt] = linkObjectiveLineages([
      { pr_number: 10, branch: 'a', state: 'open', repo: 'r/x', t_intent_or_first_edit_utc: '2026-12-18T00:00:00Z' },
      { pr_number: 11, branch: 'b', state: 'closed_abandoned', supersedes_pr: 10, repo: 'r/x', closed_or_merged_at_utc: '2026-12-18T01:00:00Z' },
    ]);
    expect(openAlt!.outcome).toBe('open_right_censored');
    expect(openAlt!.timestamps.t_complete_or_censor_utc).toBe('2026-12-18T01:00:00.000Z');
    const [mergedOpenAlt] = linkObjectiveLineages([
      { pr_number: 20, branch: 'a', state: 'merged', repo: 'r/x', closed_or_merged_at_utc: '2026-12-18T01:00:00Z' },
      { pr_number: 21, branch: 'b', state: 'open', supersedes_pr: 20, repo: 'r/x' },
      { pr_number: 22, branch: 'c', state: 'closed_abandoned', supersedes_pr: 21, repo: 'r/x', closed_or_merged_at_utc: '2026-12-18T02:00:00Z' },
    ]);
    expect(mergedOpenAlt!.outcome).toBe('open_right_censored');

    // 4. Prebuilt schema_version=1 lineage validation (cross-record supersedes_pr, self/forward cycle, dup pre-PR branch, untrimmed repo, 0.0005s tie)
    const [recA] = linkObjectiveLineages([{ pr_number: 1, branch: 'a', state: 'closed_superseded', repo: 'r/x', t_intent_or_first_edit_utc: '2026-12-18T00:00:00Z', closed_or_merged_at_utc: '2026-12-18T01:00:00Z', list_usd: 10, charged_usd: 0.2, active_intervals: [], mechanical_wait_intervals: [] }]);
    const [recB] = linkObjectiveLineages([{ pr_number: 2, branch: 'b', state: 'merged', supersedes_pr: 1, repo: 'r/x', t_intent_or_first_edit_utc: '2026-12-18T01:00:00Z', closed_or_merged_at_utc: '2026-12-18T02:00:00Z', list_usd: 20, charged_usd: 0.4, active_intervals: [], mechanical_wait_intervals: [] }]);
    const tmpPre = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-p8-prebuilt-'));
    try {
      const splitFile = path.join(tmpPre, 'split.json');
      fs.writeFileSync(splitFile, JSON.stringify([recA, recB]));
      const splitRes = projectRepoChangeMetrics(tmpPre, process.env, { inputPath: splitFile });
      expect(splitRes.ok).toBe(false);
      if (!splitRes.ok) expect(splitRes.error).toMatch(/cross-record supersedes_pr/);
    } finally {
      fs.rmSync(tmpPre, { recursive: true, force: true });
    }
    const selfSup = structuredClone(recB!);
    selfSup.attempts[0]!.supersedes_pr = 2;
    expect(validateWholeChangeRecord(selfSup).errors).toContain('invalid_supersedes_lineage');
    const untrimmedRepo = structuredClone(recB!);
    untrimmedRepo.repo = ' r/x ';
    expect(validateWholeChangeRecord(untrimmedRepo).errors).toContain('malformed_record');
    const dupPre = structuredClone(recB!);
    dupPre.attempts = [
      { pr_number: null, branch: 'feat/p', state: 'closed_superseded', supersedes_pr: null, created_at_utc: null, closed_or_merged_at_utc: null, review_passes: 0, stop_reasons: [], list_usd: 10, charged_usd: 0.2 },
      { pr_number: null, branch: 'refs/heads/feat/p', state: 'merged', supersedes_pr: null, created_at_utc: null, closed_or_merged_at_utc: '2026-12-18T02:00:00Z', review_passes: 0, stop_reasons: [], list_usd: 10, charged_usd: 0.2 },
    ];
    dupPre.retries.superseded_attempt_count = 1;
    expect(validateWholeChangeRecord(dupPre).errors).toContain('duplicate_pre_pr_branch_in_record');
    // 0.0005s elapsed perturbation fails validator AND exact ms risk-set key preserves 0.5 tie
    const [mTie] = linkObjectiveLineages([{ pr_number: 30, branch: 'm', state: 'merged', repo: 'r/x', t_intent_or_first_edit_utc: '2026-12-18T00:00:00Z', closed_or_merged_at_utc: '2026-12-18T01:00:00Z', list_usd: 10, charged_usd: 0.1, active_intervals: [], mechanical_wait_intervals: [] }]);
    const [oTie] = linkObjectiveLineages([{ pr_number: 31, branch: 'o', state: 'open', repo: 'r/x', t_intent_or_first_edit_utc: '2026-12-18T00:00:00Z', observed_at_utc: '2026-12-18T01:00:00Z', list_usd: 10, charged_usd: 0.1, active_intervals: [], mechanical_wait_intervals: [] }]);
    const shifted = structuredClone(oTie!);
    shifted.timing.total_elapsed_s = 3599.9995;
    shifted.timing.unexplained_gap_s = 3599.9995;
    expect(validateWholeChangeRecord(shifted).errors).toContain('elapsed_timestamp_mismatch');
    expect(summarizeCompetingOutcomes([mTie!, shifted]).completion_probability).toBe(0.5);

    // 5. Revisited branch reachability (#1(a)->#2(b)->#3(a)->#4(c)) + same-task cyclic & reverse-PR predecessor_branch
    const [revisit] = linkObjectiveLineages([
      { pr_number: 1, branch: 'a', state: 'closed_superseded', repo: 'r/x' },
      { pr_number: 2, branch: 'b', state: 'closed_superseded', supersedes_pr: 1, repo: 'r/x' },
      { pr_number: 3, branch: 'a', state: 'closed_superseded', supersedes_pr: 2, repo: 'r/x' },
      { pr_number: 4, branch: 'c', state: 'merged', supersedes_pr: 3, repo: 'r/x', continuity: { predecessor_branch: 'a' } as any },
    ]);
    expect(revisit!.attempts.map((a) => a.pr_number)).toEqual([1, 2, 3, 4]);
    expect(() => linkObjectiveLineages([
      { pr_number: 100, branch: 'a', state: 'closed_superseded', repo: 'r/x', task_id: 'T-CYC', continuity: { task_id: 'T-CYC', predecessor_branch: 'b' } as any },
      { pr_number: 101, branch: 'b', state: 'merged', repo: 'r/x', task_id: 'T-CYC', continuity: { task_id: 'T-CYC', predecessor_branch: 'a' } as any },
    ])).toThrow(/cycle_detected/);
    const [revPr] = linkObjectiveLineages([
      { pr_number: 105, branch: 'a', state: 'closed_superseded', repo: 'r/x', task_id: 'T-REV' },
      { pr_number: 100, branch: 'b', state: 'merged', repo: 'r/x', task_id: 'T-REV', continuity: { task_id: 'T-REV', predecessor_branch: 'a' } as any },
    ]);
    expect(revPr!.attempts.map((a) => a.pr_number)).toEqual([105, 100]);

    // 6. Unmeasured activity (omitted intervals) vs measured empty ([]) in both record and scorecard
    const [unmRec] = linkObjectiveLineages([{ pr_number: 40, branch: 'u', state: 'merged', repo: 'r/x', t_intent_or_first_edit_utc: '2026-12-18T00:00:00Z', closed_or_merged_at_utc: '2026-12-18T01:00:00Z', list_usd: 5, charged_usd: 0.1 }]);
    expect(unmRec!.observation_status).toBe('incomplete');
    expect(unmRec!.missing_fields).toEqual(expect.arrayContaining(['timing.active_execution_union_s', 'timing.measured_mechanical_wait_s']));
    const unmSum = summarizeCompetingOutcomes([unmRec!]);
    expect(unmSum.unmeasured_activity_count).toBe(1);
    expect(unmSum.timing_totals_s.unexplained_gap_s).toBeNull();
    expect(formatChangeMetricsScorecard(unmSum)).toContain('gap=unknown');
    expect(formatChangeMetricsScorecard(unmSum)).toContain('unmeasured_activity=1');

    const [zeroRec] = linkObjectiveLineages([{ pr_number: 41, branch: 'z', state: 'merged', repo: 'r/x', t_intent_or_first_edit_utc: '2026-12-18T00:00:00Z', closed_or_merged_at_utc: '2026-12-18T01:00:00Z', list_usd: 5, charged_usd: 0.1, active_intervals: [], mechanical_wait_intervals: [] }]);
    expect(zeroRec!.observation_status).toBe('complete');
    expect(zeroRec!.missing_fields).toEqual([]);
    const zeroSum = summarizeCompetingOutcomes([zeroRec!]);
    expect(zeroSum.unmeasured_activity_count).toBe(0);
    expect(zeroSum.timing_totals_s.unexplained_gap_s).toBe(3600);
    expect(formatChangeMetricsScorecard(zeroSum)).toContain('unmeasured_activity=0');
  });

  describe.skipIf(process.platform === 'win32')('Pass 8 live regressions: unbound ledger rounds, live cumulative round monotonicity, foreign/lab shadow isolation, 3-hop PR reuse, and predecessor FIFO/symlink preflight', () => {
    test('enforces live round monotonicity, unbound branch rounds, foreign/lab shadow isolation, 3-hop non-contiguous PR reuse, and pre-evaluate predecessor preflight', () => {
      // 1. Unbound branch with completed branch-ledger rounds and no shadow emits 1 incomplete attempt (never objectives=0)
      const fxUnb = makeRepoFixture('feat/p8-unbound');
      fxUnb.commitFile('src/u.ts', 'export const u = 1;\n', 'feat: unbound');
      fxUnb.logReview({ pass: 1, status: 'clean', converged: true, issues_found: 0, critical: 0, findings: [] });
      const unbRes = projectRepoChangeMetrics(fxUnb.dir, fxUnb.env, { base: 'main' });
      expect(unbRes.ok).toBe(true);
      if (unbRes.ok) {
        expect(unbRes.records).toHaveLength(1);
        expect(unbRes.records[0]!.retries.total_review_passes).toBe(1);
        expect(unbRes.records[0]!.observation_status).toBe('incomplete');
      }

      // 2. Single live branch with predecessor_count > 0 preserves objective_rounds_total; intra-branch reset (4->1 with predCnt 1->0) fails closed; foreign-repo row before matching-repo row fails closed; lab row ignored in stable mode
      const locU = branchRoundsPath(fxUnb.dir, fxUnb.env, 'feat/p8-unbound');
      const sfU = convergenceShadowPath(fxUnb.env, locU.slug, 'feat/p8-unbound');
      fs.mkdirSync(path.dirname(sfU), { recursive: true });
      fs.writeFileSync(sfU,
        JSON.stringify({ recorded_at_utc: '2026-12-18T10:00:00Z', completed_rounds: 1, lineage: { repo: locU.slug, branch: 'feat/p8-unbound', pr_number: 600, predecessor_count: 1, objective_rounds_total: 4 } }) + '\n' +
        JSON.stringify({ recorded_at_utc: '2026-12-18T10:05:00Z', tool_channel: 'lab', completed_rounds: 99, lineage: { repo: 'lab/foreign', branch: 'other', pr_number: 999 } }) + '\n',
      );
      const singleObjR = projectRepoChangeMetrics(fxUnb.dir, fxUnb.env, { base: 'main' });
      expect(singleObjR.ok).toBe(true);
      if (singleObjR.ok) expect(singleObjR.records[0]!.retries.total_review_passes).toBe(4);
      fs.writeFileSync(sfU,
        JSON.stringify({ recorded_at_utc: '2026-12-18T10:00:00Z', completed_rounds: 4, lineage: { repo: locU.slug, branch: 'feat/p8-unbound', pr_number: 600, predecessor_count: 1, objective_rounds_total: 4 } }) + '\n' +
        JSON.stringify({ recorded_at_utc: '2026-12-18T10:10:00Z', completed_rounds: 1, lineage: { repo: locU.slug, branch: 'feat/p8-unbound', pr_number: 600, predecessor_count: 0, objective_rounds_total: 1 } }) + '\n',
      );
      expect(projectRepoChangeMetrics(fxUnb.dir, fxUnb.env, { base: 'main' }).ok).toBe(false);
      fs.writeFileSync(sfU,
        JSON.stringify({ recorded_at_utc: '2026-12-18T10:00:00Z', completed_rounds: 1, lineage: { repo: 'other/repo', branch: 'feat/p8-unbound', pr_number: 600 } }) + '\n' +
        JSON.stringify({ recorded_at_utc: '2026-12-18T10:10:00Z', completed_rounds: 2, lineage: { repo: locU.slug, branch: 'feat/p8-unbound', pr_number: null } }) + '\n',
      );
      expect(projectRepoChangeMetrics(fxUnb.dir, fxUnb.env, { base: 'main' }).ok).toBe(false);

      // 3. Cross-hop live cumulative round reset fails closed, 3-hop non-contiguous PR reuse (700 -> 701 -> 700) fails closed, and tampered binding with predecessor FIFO/symlink reviewLog fails closed without hanging
      const fx3 = makeRepoFixture('feat/p8-h1');
      fx3.commitFile('src/h1.ts', 'export const h1 = 1;\n', 'feat: h1');
      fx3.logReview({ pass: 1, status: 'clean', converged: true, issues_found: 0, critical: 0, findings: [] });
      fx3.logReview({ pass: 2, status: 'clean', converged: true, issues_found: 0, critical: 0, findings: [] });
      expect(recordTaskSnapshot(fx3.dir, fx3.env, { taskId: 'TASK-P8-3HOP', base: 'main' }).ok).toBe(true);
      const loc1 = branchRoundsPath(fx3.dir, fx3.env, 'feat/p8-h1');
      const sf1 = convergenceShadowPath(fx3.env, loc1.slug, 'feat/p8-h1');
      fs.mkdirSync(path.dirname(sf1), { recursive: true });
      fs.writeFileSync(sf1, JSON.stringify({ recorded_at_utc: '2026-12-18T10:00:00Z', completed_rounds: 2, lineage: { repo: loc1.slug, branch: 'feat/p8-h1', pr_number: 700, predecessor_count: 0, objective_rounds_total: 2 } }) + '\n');
      fx3.git('checkout', '-b', 'feat/p8-h2');
      expect(recordTaskBranchTransition(fx3.dir, fx3.env, { taskId: 'TASK-P8-3HOP', fromBranch: 'feat/p8-h1', toBranch: 'feat/p8-h2', base: 'main' }).ok).toBe(true);
      const sf2 = convergenceShadowPath(fx3.env, loc1.slug, 'feat/p8-h2');
      // Cross-hop cumulative reset (2 -> 1 with carried=2, predecessor_count=1) fails closed
      fs.writeFileSync(sf2, JSON.stringify({ recorded_at_utc: '2026-12-18T11:00:00Z', completed_rounds: 1, lineage: { repo: loc1.slug, branch: 'feat/p8-h2', pr_number: 701, predecessor_count: 1, objective_rounds_total: 1 } }) + '\n');
      expect(projectRepoChangeMetrics(fx3.dir, fx3.env, { base: 'main' }).ok).toBe(false);
      // 3-hop live continuity (700 -> 701 -> 700) fails closed on non-contiguous PR reuse
      const fxHop = makeRepoFixture('feat/p8-hop1');
      fxHop.commitFile('src/hop1.ts', 'export const h = 1;\n', 'feat: hop1');
      fxHop.logReview({ pass: 1, status: 'clean', converged: true, issues_found: 0, critical: 0, findings: [] });
      fxHop.git('checkout', '-b', 'feat/p8-hop2');
      fxHop.commitFile('src/hop2.ts', 'export const h2 = 2;\n', 'feat: hop2');
      fxHop.logReview({ pass: 2, status: 'clean', converged: true, issues_found: 0, critical: 0, findings: [] });
      fxHop.git('checkout', '-b', 'feat/p8-hop3');
      expect(recordTaskBranchTransition(fxHop.dir, fxHop.env, { taskId: 'TASK-P8-REUSE', fromBranch: 'feat/p8-hop1', toBranch: 'feat/p8-hop2', base: 'main' }).ok).toBe(true);
      const locHop = branchRoundsPath(fxHop.dir, fxHop.env, 'feat/p8-hop1');
      const brDirHop = path.join(fxHop.state, 'projects', locHop.slug, 'review-continuity', 'branches');
      let hop2Fp = '', hop2Raw = '';
      for (const bf of fs.readdirSync(brDirHop)) {
        const fp = path.join(brDirHop, bf);
        if (JSON.parse(fs.readFileSync(fp, 'utf8')).branch === 'feat/p8-hop2') { hop2Fp = fp; hop2Raw = fs.readFileSync(fp, 'utf8'); fs.unlinkSync(fp); }
      }
      expect(recordTaskBranchTransition(fxHop.dir, fxHop.env, { taskId: 'TASK-P8-REUSE', fromBranch: 'feat/p8-hop2', toBranch: 'feat/p8-hop3', base: 'main' }).ok).toBe(true);
      fs.writeFileSync(hop2Fp, hop2Raw);
      for (const [br, pr, r, ts] of [['feat/p8-hop1', 700, 1, '2026-12-18T10:00:00Z'], ['feat/p8-hop2', 701, 2, '2026-12-18T11:00:00Z'], ['feat/p8-hop3', 700, 3, '2026-12-18T12:00:00Z']] as const) {
        const sf = convergenceShadowPath(fxHop.env, locHop.slug, br);
        fs.mkdirSync(path.dirname(sf), { recursive: true });
        fs.writeFileSync(sf, JSON.stringify({ recorded_at_utc: ts, completed_rounds: r, lineage: { repo: locHop.slug, branch: br, pr_number: pr, predecessor_count: r - 1, objective_rounds_total: r } }) + '\n');
      }
      const reuseRes = projectRepoChangeMetrics(fxHop.dir, fxHop.env, { base: 'main' });
      expect(reuseRes.ok).toBe(false);
      if (!reuseRes.ok) expect(reuseRes.error).toMatch(/non-contiguous PR reuse/);

      // Tampered current binding + predecessor reviewLog replaced by FIFO (or symlink fallback) fails closed in preflight without hanging
      const locPredFifo = branchRoundsPath(fx3.dir, fx3.env, 'feat/p8-h1');
      const brDir3 = path.join(fx3.state, 'projects', loc1.slug, 'review-continuity', 'branches');
      for (const bf of fs.readdirSync(brDir3)) {
        const fp = path.join(brDir3, bf);
        const doc = JSON.parse(fs.readFileSync(fp, 'utf8'));
        if (doc.branch === 'feat/p8-h2') {
          doc.binding_sha256 = '0'.repeat(64);
          fs.writeFileSync(fp, JSON.stringify(doc));
        }
      }
      fs.rmSync(locPredFifo.reviewLog, { force: true });
      const mkf = spawnSync('mkfifo', [locPredFifo.reviewLog], { timeout: 5_000 });
      if (mkf.status !== 0) fs.symlinkSync('/etc/hosts', locPredFifo.reviewLog);
      const preRes = projectRepoChangeMetrics(fx3.dir, fx3.env, { base: 'main' });
      expect(preRes.ok).toBe(false);
      if (!preRes.ok) expect(preRes.error).toMatch(/regular non-symlink|unsafe/);
      fs.rmSync(locPredFifo.reviewLog, { force: true });
    }, 30_000);
  });
});

