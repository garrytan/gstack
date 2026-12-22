/**
 * Offline review-continuity characterization and replay suites.
 *
 * Covers:
 *   (i)   4-branch supersession chain (#5626 -> #5632 / #5635 / #5637) and
 *         rebase-onto-new-main proving origin-bound successors retain unresolved
 *         findings across main advances, illegal non-origin multi-hop transitions
 *         fail closed, and approval transfer across a changed HEAD^{tree} is refused.
 *   (ii)  End-to-end CLI `gstack-review-log --findings` derivation, open-row
 *         hydration, hybrid/tamper fail-closed checks, `clearByTrailer` clearing
 *         (#5630 -> #5633), and unavailable voice-row reconciliation.
 *   (iii) Multi-pass stop-loop oscillation characterization (11->6->2->4->5->5,
 *         2->1->4->3), ledger-reconciled stop classifiers, isolated 24-cell
 *         stop-clearing parity, and zero-blocker permanent stop-lock controls
 *         across all 4 candidate relations.
 *   (iv)  Unfinished-obligation main-sync counterexample (#5544) with a real
 *         main advance, 1-file merge conflict resolution, `AMBIGUOUS_REVIEW_START`
 *         plan stop assertion, and paired no-open-start control planning `full`.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { BranchRoundSummary, CapStopCheck } from '../lib/branch-review-rounds';
import { bunIsolationArgs } from '../lib/bun-isolation';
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
import { isStopPermanentWithLedger } from '../lib/review-convergence-voices';
import { withCollectedFindings } from '../lib/review-evidence';
import {
  isHardPermanentStopLock,
  isPermanentStopLock,
  isPreservedMachineLocalStopReason,
  isReversibleTwoRoundCapReason,
} from '../lib/review-stop-policy';
import type { TaskContinuityEvaluation } from '../lib/review-task-continuity';
import type { TrailerClearing } from '../lib/review-trailer-clearing';
import { answerClaims } from './helpers/reviewer-answer';
import {
  FINDINGS_CONTRACT_5630_5633_DATA,
  PR_CHAIN_5626_5637_DATA,
  STOP_LOOP_PARITY_MATRIX_DATA,
  UNFINISHED_OBLIGATION_5544_DATA,
  type CandidateRelation,
  type StopKindSpec,
} from './helpers/review-continuity-replays-data';

const ROOT = path.resolve(import.meta.dir, '..');
const BIN = (name: string) => path.join(ROOT, 'bin', name);

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

/**
 * Strip ambient GIT_* and GSTACK_* routing variables before spawning git or CLI
 * subprocesses so inherited GIT_DIR / GIT_WORK_TREE / GIT_INDEX_FILE can never
 * redirect fixture reads or writes into the caller's repository or index.
 */
function buildIsolatedEnv(
  state: string,
  home: string,
  sourceEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const cleanEnv: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(sourceEnv).filter(([k]) => !k.startsWith('GSTACK_') && !k.startsWith('GIT_')),
  );
  return {
    ...cleanEnv,
    HOME: home,
    PATH: path.join(ROOT, 'bin') + path.delimiter + (sourceEnv.PATH ?? ''),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GSTACK_STATE_ROOT: state,
    GSTACK_APPROVALS_MIRROR: '0',
    GSTACK_CAPY: '',
  };
}

const SUBPROCESS_EVAL_SCRIPT = [
  'import * as fs from "node:fs";',
  'const req = JSON.parse(fs.readFileSync(0, "utf8"));',
  'const mod = await import(req.modPath);',
  'const fn = mod[req.fnName];',
  'if (typeof fn !== "function") throw new Error("missing export " + req.fnName);',
  'const args = req.args.map((a) => (a && a.__envMarker ? process.env : a));',
  'const out = await fn(...args);',
  'process.stdout.write(JSON.stringify({ ok: true, value: out }));',
].join(' ');

const ENV_MARKER = { __envMarker: true } as const;

interface RepoFixture {
  bare: string;
  dir: string;
  state: string;
  home: string;
  env: NodeJS.ProcessEnv;
  git: (...args: string[]) => string;
  gitRaw: (...args: string[]) => ReturnType<typeof spawnSync>;
  runBunBin: (binName: string, args: string[], extraEnv?: Record<string, string>) => ReturnType<typeof spawnSync>;
  runBin: (binName: string, args: string[], extraEnv?: Record<string, string>) => ReturnType<typeof spawnSync>;
  callIsolated: <T>(moduleRel: string, fnName: string, args: unknown[]) => T;
  commitFile: (rel: string, content: string, msg: string) => { head: string; tree: string };
  logReview: (row: Record<string, unknown>, skill?: string, startArgs?: string[]) => void;
  head: () => string;
  tree: () => string;
}

function makeRepoFixture(branch = 'feat/replay-branch'): RepoFixture {
  const bare = mkTmp('rcr-bare-');
  const dir = mkTmp('rcr-repo-');
  const state = mkTmp('rcr-state-');
  const home = mkTmp('rcr-home-');
  const env = buildIsolatedEnv(state, home);

  const runGitRaw = (cwd: string, args: string[]) =>
    spawnSync('git', args, { cwd, env, encoding: 'utf8', timeout: 15_000 });

  const runGit = (cwd: string, args: string[]) => {
    const r = runGitRaw(cwd, args);
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
    return String(r.stdout ?? '').trim();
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

  /**
   * Execute a git-reading production helper in a clean Bun subprocess whose
   * process.env already has ambient GIT_* and GSTACK_* variables stripped before
   * module load (isolating helpers whose internal git spawns inherit process.env).
   */
  const callIsolated = <T>(moduleRel: string, fnName: string, args: unknown[]): T => {
    const res = spawnSync(process.execPath, [...bunIsolationArgs(), '-e', SUBPROCESS_EVAL_SCRIPT], {
      cwd: dir,
      env,
      encoding: 'utf8',
      timeout: 30_000,
      input: JSON.stringify({ modPath: path.join(ROOT, moduleRel), fnName, args }),
    });
    if (res.status !== 0) {
      throw new Error(`isolated call ${moduleRel}#${fnName} failed (${res.status}): ${res.stderr}`);
    }
    const parsed = JSON.parse(String(res.stdout)) as { ok: true; value: T };
    return parsed.value;
  };

  const git = (...args: string[]) => runGit(dir, args);
  const gitRaw = (...args: string[]) => runGitRaw(dir, args);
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
    answerClaims({ work: dir, env }, row.findings);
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

  return { bare, dir, state, home, env, git, gitRaw, runBunBin, runBin, callIsolated, commitFile, logReview, head, tree };
}

function verifyContinuityCli(fx: RepoFixture, base = 'main'): TaskContinuityEvaluation {
  const res = fx.runBunBin('gstack-review-continuity', ['verify', '--base', base, '--json']);
  expect(res.status, String(res.stderr)).toBe(0);
  return JSON.parse(String(res.stdout)) as TaskContinuityEvaluation;
}

function findReviewLogPath(stateRoot: string, branchSlugHint: string): string {
  const projectsDir = path.join(stateRoot, 'projects');
  for (const slug of fs.readdirSync(projectsDir)) {
    const pDir = path.join(projectsDir, slug);
    if (!fs.statSync(pDir).isDirectory()) continue;
    for (const file of fs.readdirSync(pDir)) {
      if (file.endsWith('-reviews.jsonl') && file.includes(branchSlugHint)) {
        return path.join(pDir, file);
      }
    }
  }
  throw new Error(`No review log matching ${branchSlugHint} found under ${projectsDir}`);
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
    pilot_config: buildPilotPolicyConfig({ pilot_enabled: true }, {}),
  };
}

function setupAndCheckIsolatedParityCell(
  kind: StopKindSpec,
  relation: CandidateRelation,
  unresolvedBlockers: string[],
  answered = true,
): CapStopCheck {
  const fx = makeRepoFixture(`feat/parity-${kind.id}-${relation}`);
  const cleanFindings = kind.source === 'cap-refusal' && answered ? unresolvedBlockers.map(fingerprint => ({
    fingerprint, severity: 'CRITICAL', status: 'verified_closed',
    evidence: { reproducer_type: 'trace_or_diff_proof', reproducer_ref: 'src/mod.ts:1', verification_receipt: 'reviewer: read the fixed code' },
  })) : [];
  const baseSha = fx.head();
  const r1 = fx.commitFile('src/mod.ts', `export const v = ${JSON.stringify(kind.id)};\n`, 'feat: initial');

  if (kind.source === 'cap-refusal') {
    const f = unresolvedBlockers.length
      ? [{ fingerprint: unresolvedBlockers[0], severity: 'CRITICAL', action: 'open' }]
      : [];
    fx.logReview({ pass: 1, status: 'issues_found', converged: false, issues_found: Math.max(1, f.length), critical: Math.max(1, f.length), findings: f });
    fx.logReview({ pass: 2, status: 'issues_found', converged: false, issues_found: Math.max(1, f.length), critical: Math.max(1, f.length), findings: f });
    const rec = fx.callIsolated<unknown>('lib/branch-review-rounds.ts', 'recordCapRefusal', [
      fx.dir,
      ENV_MARKER,
      {
        run: `run-${kind.id}-${relation}`,
        base: 'main',
        reason: kind.reason,
        ...(kind.reversible_opt_out ? { reversibleOptOut: true } : {}),
      },
    ]);
    expect(rec, `${kind.id}::${relation}`).not.toBeNull();
  } else {
    const rec = fx.callIsolated<{ ok: boolean }>('lib/branch-review-rounds.ts', 'recordBranchStop', [
      fx.dir,
      ENV_MARKER,
      {
        run: `run-${kind.id}-${relation}`,
        head: r1.head,
        tree: r1.tree,
        passes: 2,
        unresolvedBlockers,
        reason: kind.reason,
        ...(kind.explicit_human_stop ? { explicitHumanStop: true } : {}),
        ...(kind.reversible_opt_out ? { reversibleOptOut: true } : {}),
      },
    ]);
    expect(rec.ok, `${kind.id}::${relation}`).toBe(true);
  }

  let checkHead = r1.head;
  let checkTree = r1.tree;
  if (relation === 'new_head_same_tree_amend') {
    fx.git('commit', '--amend', '--no-edit', '-m', 'feat: amended message only');
    checkHead = fx.head();
    checkTree = fx.tree();
    expect(checkHead).not.toBe(r1.head);
    expect(checkTree).toBe(r1.tree);
  } else if (relation === 'unrelated_non_ancestor_clean') {
    fx.git('reset', '--hard', baseSha);
    const revSib = fx.commitFile('src/mod.ts', "export const v = 'sibling';\n", 'feat: unrelated non-ancestor');
    fx.logReview({ pass: 3, status: 'clean', converged: true, issues_found: 0, critical: 0, findings: cleanFindings });
    checkHead = revSib.head;
    checkTree = revSib.tree;
  } else if (relation === 'strict_descendant_new_tree_clean') {
    const desc = fx.commitFile('src/mod.ts', "export const v = 'descendant';\n", 'fix: strict descendant repair');
    fx.logReview({ pass: 3, status: 'clean', converged: true, issues_found: 0, critical: 0, findings: cleanFindings });
    checkHead = desc.head;
    checkTree = desc.tree;
  }

  return fx.callIsolated<CapStopCheck>('lib/branch-review-rounds.ts', 'unresolvedCapStopAt', [
    fx.dir,
    ENV_MARKER,
    { head: checkHead, tree: checkTree, base: 'main' },
  ]);
}

describe('Suite (i): 4-branch supersession chain (#5626 -> #5632 / #5635 / #5637) and rebase continuity', () => {
  const sc = PR_CHAIN_5626_5637_DATA.rebase_scenario;

  describe.skipIf(process.platform === 'win32')('origin-bound successor and rebase-onto-new-main continuity guards', () => {
    test('origin-bound successors retain unresolved finding across main advances, illegal non-origin hops fail closed, and approval transfer across changed HEAD^{tree} is refused', () => {
      const [b5626, b5632, b5635, b5637] = sc.chain_branches;
      const fx = makeRepoFixture(b5626);

      // Branch #5626: introduce open finding, snapshot, and record exact-head approval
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
      expect(fx.runBunBin('gstack-review-continuity', ['snapshot', '--task', sc.task_id, '--base', 'main', '--json']).status).toBe(0);
      expect(
        fx.runBunBin('gstack-review-continuity', [
          'approve-head', '--task', sc.task_id, '--scope', 'ship-main', '--by', 'maintainer-alice', '--json',
        ]).status,
      ).toBe(0);

      // Successor 1 (#5626 -> #5632): advance main and rebase, changing HEAD^{tree} and merge-base
      fx.git('checkout', 'main');
      fx.commitFile(sc.main_advance_file, '# Release Notes\n- Base commit 1\n', 'docs: advance main #1');
      fx.git('push', '-q', 'origin', 'main');

      fx.git('checkout', '-qb', b5632, h1.head);
      fx.git('rebase', 'main');
      const h2 = { head: fx.head(), tree: fx.tree() };
      expect(h2.head).not.toBe(h1.head);
      expect(h2.tree).not.toBe(h1.tree);

      expect(
        fx.runBunBin('gstack-review-continuity', [
          'transition', '--task', sc.task_id, '--from', b5626, '--to', b5632, '--base', 'main', '--json',
        ]).status,
      ).toBe(0);

      const ev1 = verifyContinuityCli(fx, 'main');
      expect(ev1.status).toBe('verified_changed');
      expect(ev1.exact_head_matches).toBe(false);
      expect(ev1.exact_content_matches).toBe(false);
      expect(ev1.current_tree).not.toBe(ev1.predecessor_tree);
      expect(ev1.current_merge_base).not.toBe(ev1.predecessor_merge_base);
      expect(ev1.carried_history?.unresolved_blockers).toContain(sc.unresolved_finding.fingerprint);
      expect(ev1.active_holds.blocking_ship).toBe(true);
      expect(ev1.exact_head_approval.present).toBe(true);
      expect(ev1.exact_head_approval.valid).toBe(false);
      expect(ev1.exact_head_approval.requires_refresh).toBe(true);
      expect(ev1.decision.approval_transferred).toBe(false);
      expect(ev1.decision.ship_allowed).toBe(false);
      expect(ev1.decision.review_action).toBe('full_review_required');

      // Fail-closed guard: chaining a transition directly from an already-bound non-origin branch (#5632 -> #5635) is refused
      fx.git('checkout', '-qb', b5635, h2.head);
      const h3 = fx.commitFile(sc.secondary_file, 'export const NOTE = "successor-2";\n', 'chore: secondary edit on successor 2');
      const illegalHop = fx.runBunBin('gstack-review-continuity', [
        'transition', '--task', sc.task_id, '--from', b5632, '--to', b5635, '--base', 'main', '--json',
      ]);
      expect(illegalHop.status).not.toBe(0);
      expect(String(illegalHop.stdout) + String(illegalHop.stderr)).toContain('multi-hop transition from already-bound branch');

      // Successor 2 (#5626 -> #5635 from canonical origin): unresolved finding persists and approval does not transfer
      expect(
        fx.runBunBin('gstack-review-continuity', [
          'transition', '--task', sc.task_id, '--from', b5626, '--to', b5635, '--base', 'main', '--json',
        ]).status,
      ).toBe(0);

      const ev2 = verifyContinuityCli(fx, 'main');
      expect(ev2.status).toBe('verified_changed');
      expect(ev2.carried_history?.unresolved_blockers).toContain(sc.unresolved_finding.fingerprint);
      expect(ev2.active_holds.blocking_ship).toBe(true);
      expect(ev2.exact_head_approval.valid).toBe(false);
      expect(ev2.decision.approval_transferred).toBe(false);
      expect(ev2.decision.ship_allowed).toBe(false);

      // Successor 3 (#5626 -> #5637): advance main a second time, rebase onto new main, and verify finding still persists
      fx.git('checkout', 'main');
      fx.commitFile(sc.main_advance_file, '# Release Notes\n- Base commit 1\n- Base commit 2\n', 'docs: advance main #2');
      fx.git('push', '-q', 'origin', 'main');

      fx.git('checkout', '-qb', b5637, h3.head);
      fx.git('rebase', 'main');
      expect(fx.tree()).not.toBe(h3.tree);
      expect(
        fx.runBunBin('gstack-review-continuity', [
          'transition', '--task', sc.task_id, '--from', b5626, '--to', b5637, '--base', 'main', '--json',
        ]).status,
      ).toBe(0);

      const ev3 = verifyContinuityCli(fx, 'main');
      expect(ev3.status).toBe('verified_changed');
      expect(ev3.carried_history?.unresolved_blockers).toContain(sc.unresolved_finding.fingerprint);
      expect(ev3.active_holds.blocking_ship).toBe(true);
      expect(ev3.exact_head_approval.valid).toBe(false);
      expect(ev3.decision.approval_transferred).toBe(false);
      expect(ev3.decision.ship_allowed).toBe(false);
      expect(ev3.decision.review_action).toBe('full_review_required');
    }, 30_000);

    test('clean verified predecessor also refuses approval transfer after rebase onto new main changes HEAD^{tree}', () => {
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

      const ev = verifyContinuityCli(fx, 'main');
      expect(ev.status).toBe('verified_changed');
      expect(ev.exact_head_approval.present).toBe(true);
      expect(ev.exact_head_approval.valid).toBe(false);
      expect(ev.exact_head_approval.requires_refresh).toBe(true);
      expect(ev.decision.approval_transferred).toBe(false);
      expect(ev.decision.ship_allowed).toBe(false);
      expect(ev.mandatory_fresh_checks.required).toBe(true);
    }, 30_000);
  });
});

describe('Suite (ii): #5630 -> #5633 CLI --findings contract and unavailable voice-row reconciliation', () => {
  const fx2 = FINDINGS_CONTRACT_5630_5633_DATA;

  describe.skipIf(process.platform === 'win32')('end-to-end gstack-review-log --findings writer/reader contract', () => {
    test('persists derived open and clean rows via CLI --findings, hydrates open rows, rejects hybrid/tampered rows, and clears via clearByTrailer', () => {
      const fx = makeRepoFixture('feat/findings-cli-contract');
      fx.commitFile('src/render.ts', 'export const render = () => "v1";\n', 'feat: initial render');

      // 1. Open/issues_open pass logged through real CLI: gstack-review-log --finish <tok> --findings <file>
      const openFindingsPath = path.join(fx.state, 'p1-open-findings.jsonl');
      fs.writeFileSync(
        openFindingsPath,
        fx2.open_findings_rows.map((r) => JSON.stringify(r)).join('\n') + '\n',
      );
      const start1 = fx.runBin('gstack-review-log', ['--start', 'review']);
      expect(start1.status, String(start1.stderr)).toBe(0);
      const openPayload = JSON.stringify({
        skill: 'review',
        via: 'ship',
        pass: 1,
        review_scope: 'frozen',
        completed: true,
        converged: false,
      });
      const fin1 = fx.runBin('gstack-review-log', [
        '--finish', String(start1.stdout).trim(),
        '--findings', openFindingsPath,
        '--payload', openPayload,
      ]);
      expect(fin1.status, String(fin1.stderr)).toBe(0);

      const logPath = findReviewLogPath(fx.state, 'feat-findings-cli-contract');
      const rowsAfterPass1 = fs.readFileSync(logPath, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l) as Record<string, any>);
      const persistedOpen = rowsAfterPass1.at(-1)!;
      expect(persistedOpen.status).toBe('issues_open');
      expect(persistedOpen.status_source).toBe('derived');
      expect(persistedOpen.findings_total).toBe(2);
      expect(persistedOpen.findings_open).toBe(1);
      expect(persistedOpen.findings_resolved).toBe(1);
      expect(persistedOpen.findings_file).toBe(openFindingsPath);
      expect(typeof persistedOpen.findings_sha256).toBe('string');
      expect(persistedOpen.findings).toBeUndefined();

      // Authoritative reader resolves both ledger IDs from the persisted row
      const resolvedOpen = resolveAuthoritativeRowFindings(persistedOpen, fx.state, fx.dir);
      expect(resolvedOpen.ok).toBe(true);
      if (resolvedOpen.ok) {
        expect(resolvedOpen.findings.map((f) => f.ledger_id)).toEqual(['p1/specialist-batched#1', 'p1/red-team#1']);
      }

      // withCollectedFindings hydrates non-clean derived rows from persisted findings_file
      const hydratedOpen = structuredClone(persistedOpen);
      withCollectedFindings([hydratedOpen]);
      expect(Array.isArray(hydratedOpen.findings)).toBe(true);
      expect(hydratedOpen.findings).toHaveLength(2);
      expect(hydratedOpen.findings_from).toBe(openFindingsPath);
      expect(hydratedOpen.findings_unread).toBeUndefined();

      // Hybrid row (both findings_file and inline findings) is rejected fail-closed
      const hybrid = resolveAuthoritativeRowFindings({ ...persistedOpen, findings: fx2.open_findings_rows }, fx.state, fx.dir);
      expect(hybrid).toEqual({ ok: false, reason: 'hybrid_derived_findings_row' });

      // Mutating the persisted findings file fails closed in both resolveAuthoritativeRowFindings and withCollectedFindings
      fs.appendFileSync(openFindingsPath, JSON.stringify({ id: 'p1/tamper#1', severity: 'critical', action: 'open' }) + '\n');
      expect(resolveAuthoritativeRowFindings(persistedOpen, fx.state, fx.dir)).toEqual({
        ok: false,
        reason: 'findings_file_digest_mismatch',
      });
      const tamperedCopy = structuredClone(persistedOpen);
      withCollectedFindings([tamperedCopy]);
      expect(tamperedCopy.findings).toBeUndefined();
      expect(typeof tamperedCopy.findings_unread).toBe('string');
      expect(String(tamperedCopy.findings_unread)).toContain('no longer holds what the row recorded');

      // 2. Fix commit carrying Review-Finding trailers + clean derived row via CLI --findings
      const fixMsg = ['fix: resolve review findings', '', ...fx2.commit_trailers].join('\n');
      fx.commitFile('src/render.ts', 'export const render = () => "v2-safe";\n', fixMsg);

      const resolvedFindingsPath = path.join(fx.state, 'p2-clean-findings.jsonl');
      fs.writeFileSync(
        resolvedFindingsPath,
        fx2.resolved_findings_rows.map((r) => JSON.stringify(r)).join('\n') + '\n',
      );
      const start2 = fx.runBin('gstack-review-log', ['--start', 'review']);
      expect(start2.status, String(start2.stderr)).toBe(0);
      const cleanPayload = JSON.stringify({
        skill: 'review',
        via: 'ship',
        pass: 2,
        review_scope: 'frozen',
        completed: true,
        converged: true,
      });
      const fin2 = fx.runBin('gstack-review-log', [
        '--finish', String(start2.stdout).trim(),
        '--findings', resolvedFindingsPath,
        '--payload', cleanPayload,
      ]);
      expect(fin2.status, String(fin2.stderr)).toBe(0);

      const rowsAfterPass2 = fs.readFileSync(logPath, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l) as Record<string, any>);
      const persistedClean = rowsAfterPass2.at(-1)!;
      expect(persistedClean.status).toBe('clean');
      expect(persistedClean.status_source).toBe('derived');
      expect(persistedClean.findings_total).toBe(2);
      expect(persistedClean.findings_open).toBe(0);
      expect(persistedClean.findings_resolved).toBe(2);

      const resolvedClean = resolveAuthoritativeRowFindings(persistedClean, fx.state, fx.dir);
      expect(resolvedClean.ok).toBe(true);
      if (resolvedClean.ok) {
        expect(resolvedClean.findings.map((f) => f.ledger_id)).toEqual(['p1/specialist-batched#1', 'p1/red-team#1']);
      }
      const cleanCopy = structuredClone(persistedClean);
      withCollectedFindings([cleanCopy], { stateRoot: fx.state, cwd: fx.dir });
      expect(Array.isArray(cleanCopy.findings)).toBe(true);
      expect(cleanCopy.findings.map((f: Record<string, unknown>) => f.ledger_id)).toEqual(['p1/specialist-batched#1', 'p1/red-team#1']);
      const cleanCopyEmptyCtx = structuredClone(persistedClean);
      withCollectedFindings([cleanCopyEmptyCtx], { stateRoot: '', cwd: '' });
      expect(cleanCopyEmptyCtx.findings_unread).toBeTruthy();

      // Real production trailer parser clears the hydrated open blocker once the clean Pass 2 row lands
      const cleared = fx.callIsolated<TrailerClearing[]>('lib/review-trailer-clearing.ts', 'clearByTrailer', [
        fx.dir,
        {
          head: fx.head(),
          baseRef: 'origin/main',
          rows: [hydratedOpen, persistedClean],
          open: [{ id: 'p1/specialist-batched#1', fingerprint: 'src/render.ts:1:render-bug' }],
        },
      ]);
      expect(cleared.map((c) => c.id)).toEqual(['p1/specialist-batched#1']);

      // Negative control: without a converged clean follow-up row, the trailer alone does not clear
      const uncleared = fx.callIsolated<TrailerClearing[]>('lib/review-trailer-clearing.ts', 'clearByTrailer', [
        fx.dir,
        {
          head: fx.head(),
          baseRef: 'origin/main',
          rows: [hydratedOpen],
          open: [{ id: 'p1/specialist-batched#1', fingerprint: 'src/render.ts:1:render-bug' }],
        },
      ]);
      expect(uncleared).toEqual([]);
    }, 30_000);
  });

  test('reconciles same-round superseded voice rows, keeps HEAD unavailability fail-closed, and pins historical ancestor behavior', () => {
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

    expect(
      reconcileScannedVoiceRows(
        [mkRound(1, head1, tree1)],
        [mkVoice({ idx: 2, pass: 1, head: head1, tree: tree1, outsideStatus: 'completed' })],
        [mkVoice({ idx: 1, pass: 1, head: head1, tree: tree1, outsideStatus: 'unavailable', completed: false })],
      ),
    ).toEqual({ ok: true });

    expect(
      reconcileScannedVoiceRows(
        [mkRound(1, head1, tree1), mkRound(2, head2, tree2)],
        [mkVoice({ idx: 1, pass: 1, head: head1, tree: tree1, outsideStatus: 'completed' })],
        [mkVoice({ idx: 2, pass: 2, head: head2, tree: tree2, outsideStatus: 'unavailable', completed: false })],
      ),
    ).toEqual({ ok: false, reason: 'unavailable_authoritative_voice_row' });

    expect(
      reconcileScannedVoiceRows(
        [mkRound(1, head1, tree1), mkRound(2, head2, tree2)],
        [mkVoice({ idx: 2, pass: 2, head: head2, tree: tree2, outsideStatus: 'completed' })],
        [mkVoice({ idx: 1, pass: 1, head: head1, tree: tree1, outsideStatus: 'unavailable', completed: false })],
      ),
    ).toEqual({ ok: false, reason: 'unavailable_authoritative_voice_row' });
  });
});

describe('Suite (iii): multi-pass stop-loop oscillation characterization and isolated 24-cell parity matrix', () => {
  const fx3 = STOP_LOOP_PARITY_MATRIX_DATA;

  test('characterizes 11->6->2->4->5->5 oscillation and 2->1->4->3 non-convergence stop triggers independently of ambient env overrides', () => {
    const savedCapMode = process.env.GSTACK_REVIEW_CAP_MODE;
    const savedRollback = process.env.GSTACK_REVIEW_CONVERGENCE_ROLLBACK;
    process.env.GSTACK_REVIEW_CAP_MODE = 'fixed2';
    process.env.GSTACK_REVIEW_CONVERGENCE_ROLLBACK = '1';
    try {
      const seq6 = fx3.oscillating_sequences.six_pass_oscillation;
      expect(seq6).toEqual([11, 6, 2, 4, 5, 5]);

      const prefixDecision = evaluateConvergence(buildOscillationInput(seq6.slice(0, 3)));
      expect(prefixDecision.allow_continue).toBe(true);
      expect(prefixDecision.decision).toBe('allow_converging_continue');

      const reboundDecision = evaluateConvergence(buildOscillationInput(seq6.slice(0, 4)));
      expect(reboundDecision.allow_continue).toBe(false);
      expect(reboundDecision.decision).toBe('stop_captain_rescope');

      const fullSixDecision = evaluateConvergence(buildOscillationInput(seq6));
      expect(fullSixDecision.allow_continue).toBe(false);
      expect(fullSixDecision.decision).toBe('stop_captain_rescope');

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
    } finally {
      if (savedCapMode === undefined) delete process.env.GSTACK_REVIEW_CAP_MODE;
      else process.env.GSTACK_REVIEW_CAP_MODE = savedCapMode;
      if (savedRollback === undefined) delete process.env.GSTACK_REVIEW_CONVERGENCE_ROLLBACK;
      else process.env.GSTACK_REVIEW_CONVERGENCE_ROLLBACK = savedRollback;
    }
  });

  test('verifies stop-policy classifiers, source=stop vs cap-refusal contrast, negative controls, and ledger-backed legacy cap reconciliation', () => {
    for (const kind of fx3.stop_kinds) {
      const stop = {
        source: kind.source,
        reason: kind.reason,
        ...(kind.explicit_human_stop ? { explicit_human_stop: true as const } : {}),
        ...(kind.reversible_opt_out ? { reversible_opt_out: true as const } : {}),
      };
      expect(isHardPermanentStopLock(stop), kind.id).toBe(kind.expect_hard_permanent);
      expect(isPermanentStopLock(stop), kind.id).toBe(kind.expect_permanent);
      expect(isStopPermanentWithLedger(stop), kind.id).toBe(kind.expect_permanent);
      expect(isReversibleTwoRoundCapReason(kind.reason), kind.id).toBe(kind.expect_reversible_cap);
      expect(isPreservedMachineLocalStopReason(kind.reason), kind.id).toBe(kind.expect_preserved_machine_local);
    }

    // stop_churning is non-permanent as cap-refusal, but permanent when recorded with source='stop'
    const churningAsStop = { source: 'stop' as const, reason: 'stop_churning: repeated churn on unchanged surface' };
    expect(isPermanentStopLock(churningAsStop)).toBe(true);
    expect(isHardPermanentStopLock(churningAsStop)).toBe(true);

    // Ledger reconciliation: legacy reasonless PR_ROUND_CAP reconciles against matching reversible local cap-refusal
    const legacyCap = { source: 'stop', reason: 'PR_ROUND_CAP', rounds: 2, head: 'a'.repeat(40), tree: 'b'.repeat(40) };
    const localRevCap = {
      source: 'cap-refusal',
      reason: 'PR_ROUND_CAP: reached the 2-round review cap (2/2) under review_cap_mode=fixed2',
      reversible_opt_out: true as const,
      head: 'a'.repeat(40),
      tree: 'b'.repeat(40),
    };
    const localHardLock = { source: 'stop', reason: 'stop_critical_defect: unresolved blocker', head: 'a'.repeat(40), tree: 'b'.repeat(40) };
    expect(isStopPermanentWithLedger(legacyCap)).toBe(true);
    expect(isStopPermanentWithLedger(legacyCap, [localRevCap])).toBe(false);
    expect(isStopPermanentWithLedger(legacyCap, [localRevCap, localHardLock])).toBe(true);
  });

  describe.skipIf(process.platform === 'win32')('isolated git-backed 24-cell unresolvedCapStopAt matrix and zero-blocker permanent-lock controls', () => {
    test('evaluates all 24 cells (6 stop kinds x 4 candidate relations) with expected blocked status and reason class in isolated repositories', () => {
      let evaluatedCells = 0;
      for (const kind of fx3.stop_kinds) {
        for (const relation of fx3.candidate_relations) {
          const result = setupAndCheckIsolatedParityCell(kind, relation, ['src/mod.ts:1:open-bug']);
          const wantBlocked = kind.expect_blocked_by_relation[relation];
          expect(result.blocked, `${kind.id}::${relation}`).toBe(wantBlocked);
          if (wantBlocked && result.blocked) {
            if (kind.id === 'stop_churning') {
              expect(result.reason, `${kind.id}::${relation}`).toContain('stop_churning');
            } else {
              expect(result.reason, `${kind.id}::${relation}`).toContain('unresolved cap-stop blockers');
            }
          }
          evaluatedCells += 1;
        }
      }
      expect(evaluatedCells).toBe(24);
      const unanswered = setupAndCheckIsolatedParityCell(fx3.stop_kinds.find(k => k.source === 'cap-refusal')!, 'strict_descendant_new_tree_clean', ['src/mod.ts:1:open-bug'], false);
      expect(unanswered.blocked && unanswered.blockers).toEqual(['src/mod.ts:1:open-bug']);
    }, 60_000);

    test('zero-blocker permanent stops enforce permanent stop lock (stop_retroactive_unlock_forbidden) across all 4 candidate relations', () => {
      const permanentKinds = fx3.stop_kinds.filter((k) => k.expect_permanent);
      expect(permanentKinds).toHaveLength(4);
      let checked = 0;
      for (const kind of permanentKinds) {
        for (const relation of fx3.candidate_relations) {
          const result = setupAndCheckIsolatedParityCell(kind, relation, []);
          expect(result.blocked, `zero-blocker ${kind.id}::${relation}`).toBe(true);
          if (result.blocked) {
            expect(result.reason, `zero-blocker reason ${kind.id}::${relation}`).toContain('stop_retroactive_unlock_forbidden');
          }
          checked += 1;
        }
      }
      expect(checked).toBe(16);
    }, 60_000);
  });
});

describe('Suite (iv): #5544 unfinished-obligation main-sync counterexample', () => {
  const cfg = UNFINISHED_OBLIGATION_5544_DATA;

  describe.skipIf(process.platform === 'win32')('#5544 real main-sync conflict merge vs paired control', () => {
    test('small 1-file main-sync conflict resolution after incomplete prior pass stops with AMBIGUOUS_REVIEW_START and preserves open blocker', () => {
      const fx = makeRepoFixture(cfg.branch);
      fx.commitFile(cfg.sync_conflict_file, 'export const ALLOWLIST = ["branch-entry"];\n', 'chore: add ratchet snapshot on branch');
      const pass1 = fx.commitFile(cfg.feature_file, 'export function runAudit() { return 0; }\n', 'feat: add auditor');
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

      // Advance main with a conflicting edit to the exact same sync_conflict_file
      fx.git('checkout', 'main');
      fx.commitFile(cfg.sync_conflict_file, 'export const ALLOWLIST = ["main-entry"];\n', 'chore: advance ratchet snapshot on main');
      fx.git('push', '-q', 'origin', 'main');

      // Perform a real merge on cfg.branch, verify conflict occurs, and resolve the single file
      fx.git('checkout', cfg.branch);
      const mergeAttempt = fx.gitRaw('merge', '--no-commit', 'origin/main');
      expect(mergeAttempt.status).not.toBe(0);
      fs.writeFileSync(
        path.join(fx.dir, cfg.sync_conflict_file),
        'export const ALLOWLIST = ["branch-entry", "main-entry"];\n',
      );
      fx.git('add', cfg.sync_conflict_file);
      fx.git('commit', '--no-edit');
      const parents = fx.git('rev-list', '--parents', '-n', '1', 'HEAD').split(' ');
      expect(parents).toHaveLength(3); // commit + 2 parents confirms real merge commit

      const summary = fx.callIsolated<BranchRoundSummary | null>('lib/branch-review-rounds.ts', 'readBranchRoundSummary', [
        fx.dir,
        ENV_MARKER,
        { base: 'main' },
      ]);
      expect(summary?.evidence.valid).toBe(false);
      expect(summary?.unconsumed_starts).toHaveLength(1);
      expect(summary?.unresolved_blockers).toContain(cfg.open_finding.fingerprint);

      const planOut = fx.runBunBin('gstack-review-plan', [
        '--base', 'main',
        '--pass', '1',
        '--last', 'full',
        '--post-review',
        '--range-base', pass1.head,
        '--json',
      ]);
      expect(planOut.status, String(planOut.stderr)).toBe(0);
      const plan = JSON.parse(String(planOut.stdout));
      expect(plan.next.step).toBe('stop');
      expect(String(plan.next.reason ?? '')).toContain('AMBIGUOUS_REVIEW_START');
    }, 30_000);

    test('paired control without an unfinished start or open blocker plans full review without scope error after the same 1-file main merge', () => {
      const fx = makeRepoFixture(`${cfg.branch}-clean-control`);
      fx.commitFile(cfg.sync_conflict_file, 'export const ALLOWLIST = ["branch-entry"];\n', 'chore: add ratchet snapshot on branch');
      const pass1 = fx.commitFile(cfg.feature_file, 'export function runAudit() { return 0; }\n', 'feat: add auditor');
      fx.logReview({
        pass: 1,
        status: 'clean',
        converged: true,
        issues_found: 0,
        critical: 0,
        findings: [],
      });

      fx.git('checkout', 'main');
      fx.commitFile(cfg.sync_conflict_file, 'export const ALLOWLIST = ["main-entry"];\n', 'chore: advance ratchet snapshot on main');
      fx.git('push', '-q', 'origin', 'main');

      fx.git('checkout', `${cfg.branch}-clean-control`);
      const mergeAttempt = fx.gitRaw('merge', '--no-commit', 'origin/main');
      expect(mergeAttempt.status).not.toBe(0);
      fs.writeFileSync(
        path.join(fx.dir, cfg.sync_conflict_file),
        'export const ALLOWLIST = ["branch-entry", "main-entry"];\n',
      );
      fx.git('add', cfg.sync_conflict_file);
      fx.git('commit', '--no-edit');

      const summary = fx.callIsolated<BranchRoundSummary | null>('lib/branch-review-rounds.ts', 'readBranchRoundSummary', [
        fx.dir,
        ENV_MARKER,
        { base: 'main' },
      ]);
      expect(summary?.unconsumed_starts).toHaveLength(0);
      expect(summary?.unresolved_blockers).toHaveLength(0);

      const planOut = fx.runBunBin('gstack-review-plan', [
        '--base', 'main',
        '--pass', '1',
        '--last', 'full',
        '--post-review',
        '--range-base', pass1.head,
        '--json',
      ]);
      expect(planOut.status, String(planOut.stderr)).toBe(0);
      const plan = JSON.parse(String(planOut.stdout));
      expect(plan.fix_range?.error).toBeUndefined();
      expect(plan.next.step).toBe('full');
      expect(String(plan.next.reason ?? '')).not.toContain('AMBIGUOUS_REVIEW_START');
    }, 30_000);
  });
});
