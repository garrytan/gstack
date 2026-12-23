import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  abortZeroReaderReviewStart,
  branchRoundsPath,
  checkOutsideRepoHoldsAndStops,
  evaluateDispatchGate,
  formatRejectedShipHoldsReason,
  readActiveRejectedShipHolds,
  readBranchRoundSummary,
  recordCapRefusal,
  recordDispatchedRound,
  recordExternalPrHistory,
  unresolvedCapStopAt,
} from '../lib/branch-review-rounds';
import { discoverOpenPrHistory, formatCapEscalationLines, isSupersededCapRefusal } from '../lib/branch-review-starts';
import { convergenceStatePath } from '../lib/review-convergence-approvals';
import { isReceiptStopPermanentWithLedger } from '../lib/review-convergence-voices';
import { checkWaveConstituentHoldsForContext } from '../crew/lib/ship-queue-train-github';
import { persist as persistQueueRecord, repoIdentity } from '../crew/lib/ship-queue-train-record';
import { readLock, writeLock } from '../crew/lib/ship-queue-land-lock';
import { land } from '../lib/ship-queue-land';
import { trainLand } from '../crew/lib/ship-queue-train-land';
import { waveBuild, wavePlan } from '../crew/lib/ship-queue-wave';
import {
  activeRejectedShipHolds,
  isAttemptScopedStopReason,
  isHardPermanentStopLock,
  isMachineLocalRefusalReason,
  isMachineStopReason,
  isPermanentStopLock,
  isPreservedMachineLocalStopReason,
  isShippingHoldScope,
  sanitizeStopReason,
} from '../lib/review-stop-policy';
import { receiptRuns } from '../lib/ship-receipt';
import { landDirect, pinAcceptance } from '../lib/ship-queue-land-direct';
import { runScriptSync } from '../lib/script-invocation';
import { spawnSync } from '../lib/spawn-sync';
import { seedListedReview, withRecordedReview } from './helpers/recorded-review-fixture';
import { cleanup as cleanupRestamp } from './helpers/restamp-fixture';
import {
  GREEN_GATE,
  TRAIN_POLICY,
  fragmentPr,
  nonceOf,
  queue as runTrainQueue,
  trainFixture,
  wrapLand,
} from './helpers/ship-queue-train-fixture';

const ROOT = path.resolve(import.meta.dir, '..');
const BIN = path.join(ROOT, 'bin');
const REVIEW_LOG = path.join(BIN, 'gstack-review-log');
const REVIEW_PLAN = path.join(BIN, 'gstack-review-plan');
const REVIEW_DISPATCH = path.join(BIN, 'gstack-review-dispatch');
const SHIP_RECEIPT = path.join(BIN, 'gstack-ship-receipt');
const APPROVALS = path.join(BIN, 'gstack-approvals');
const SLUG_BIN = path.join(BIN, 'gstack-slug');

const cleanups: string[] = [];
afterEach(() => {
  while (cleanups.length > 0) fs.rmSync(cleanups.pop()!, { recursive: true, force: true });
});

interface CommitInfo {
  head: string;
  tree: string;
}

interface Fixture {
  root: string;
  repo: string;
  state: string;
  env: NodeJS.ProcessEnv;
  branch: string;
  slug: string;
  projDir: string;
  startsDir: string;
  ledgerPath: string;
  reviewLog: string;
  c1: CommitInfo;
  git: (args: string[], cwd?: string) => string;
  commit: (file: string, body: string, msg: string) => CommitInfo;
  runBin: (binPath: string, args: string[], opts?: { env?: NodeJS.ProcessEnv }) => { code: number; out: string; err: string };
  writeLedger: (rounds: unknown[], stops: unknown[]) => void;
  appendCleanReview: (c: CommitInfo, pass: number, ts: string) => void;
  writeCleanReceipt: (c: CommitInfo, outFile: string, extraArgs?: string[]) => { code: number; out: string; err: string };
}

function makeFixture(branch: string, opts: { withPolicy?: boolean } = {}): Fixture {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-refusal-hold-')));
  cleanups.push(root);
  const repo = path.join(root, 'repo');
  const state = path.join(root, 'state');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(state, { recursive: true });

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GSTACK_STATE_ROOT: state,
    GSTACK_SESSION_KIND: 'unattended',
    GSTACK_APPROVALS_MIRROR: '0',
    GSTACK_OFFLINE: '1',
    GIT_AUTHOR_NAME: 'Test Author',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test Author',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  delete env.GSTACK_HOME;
  delete env.GSTACK_STATE_DIR;
  delete env.GSTACK_PROJECT_SLUG;
  delete env.GSTACK_APPROVALS_DIR;

  const git = (args: string[], cwd = repo): string => {
    const r = spawnSync('git', args, { cwd, env, encoding: 'utf8', timeout: 20_000 });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
    return (r.stdout ?? '').trim();
  };
  const runBin = (binPath: string, args: string[], runOpts: { env?: NodeJS.ProcessEnv } = {}) => {
    const r = withRecordedReview({ env }, binPath, args, runOpts.env ?? {}, repo, () => runScriptSync(binPath, args, {
      cwd: repo,
      env: runOpts.env ?? env,
      encoding: 'utf8',
      timeout: 30_000,
    }));
    return { code: r.status ?? -1, out: r.stdout ?? '', err: r.stderr ?? '' };
  };
  const commit = (file: string, body: string, msg: string): CommitInfo => {
    const abs = path.join(repo, file);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body);
    git(['add', file]);
    git(['commit', '-q', '-m', msg]);
    return {
      head: git(['rev-parse', 'HEAD']).toLowerCase(),
      tree: git(['rev-parse', 'HEAD^{tree}']).toLowerCase(),
    };
  };

  git(['init', '-q', '-b', 'main']);
  if (opts.withPolicy) {
    fs.mkdirSync(path.join(repo, '.gstack'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, '.gstack', 'ship-policy.json'),
      JSON.stringify({ review_exclude_paths: ['dist/**'], min_gstack_version: '1.109.1.0' }, null, 2) + '\n',
    );
    git(['add', '.gstack/ship-policy.json']);
  }
  commit('src/app.ts', 'export const v = 0;\n', 'base');
  git(['checkout', '-q', '-b', branch]);
  const c1 = opts.withPolicy
    ? commit('dist/bundle.js', 'console.log(1);\n', 'c1-excluded')
    : commit('src/app.ts', 'export const v = 1;\n', 'c1');

  const slug = runBin(SLUG_BIN, ['--get', 'REPO_SLUG']).out.trim();
  const projDir = path.join(state, 'projects', slug);
  const startsDir = path.join(projDir, '.review-starts');
  fs.mkdirSync(path.join(projDir, 'review-rounds'), { recursive: true });
  const sanitized = branch.replace(/[^a-zA-Z0-9._-]/g, '-');
  const brKey = `${sanitized}-${createHash('sha256').update(branch).digest('hex').slice(0, 10)}`;
  const ledgerPath = path.join(projDir, 'review-rounds', `${brKey}.json`);
  const reviewLog = path.join(projDir, `${sanitized}-reviews.jsonl`);

  const writeLedger = (rounds: unknown[], stops: unknown[]) => {
    fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    fs.writeFileSync(
      ledgerPath,
      JSON.stringify({ v: 1, branch, slug, updated_at: new Date().toISOString(), rounds, stops }, null, 2) + '\n',
    );
  };

  const appendCleanReview = (c: CommitInfo, pass: number, ts: string) => {
    fs.mkdirSync(path.dirname(reviewLog), { recursive: true });
    fs.appendFileSync(
      reviewLog,
      JSON.stringify({
        skill: 'review',
        via: 'ship',
        pass,
        commit: c.head.slice(0, 7),
        commit_full: c.head,
        tree: c.tree,
        status: 'clean',
        completed: true,
        converged: true,
        issues_found: 0,
        critical: 0,
        informational: 0,
        findings: [],
        review_binding: { state: 'verified', start_wtree: c.tree, end_wtree: c.tree },
        timestamp: ts,
      }) + '\n',
    );
  };

  const writeCleanReceipt = (c: CommitInfo, outFile: string, extraArgs: string[] = []) =>
    runBin(SHIP_RECEIPT, [
      'write',
      '--head', c.head,
      '--base', 'main',
      '--run', 'run-clean',
      '--session-kind', 'unattended',
      '--review-loop', JSON.stringify({ passes: 1, blocking_found: 0, deferred: 0, rounds: 1 }),
      '--out', outFile,
      ...extraArgs,
    ]);

  return {
    root, repo, state, env, branch, slug, projDir, startsDir, ledgerPath, reviewLog, c1,
    git, commit, runBin, writeLedger, appendCleanReview, writeCleanReceipt,
  };
}

const describePosix = describe.skipIf(process.platform === 'win32');

describePosix('tamper and integrity stops stay fail-closed across follow-up commits', () => {
  test('anti-hindsight and counter-reset stops remain hard permanent locks without explicit_human_stop', () => {
    const integrityReasons = [
      'stop_anti_hindsight_violation',
      'REVIEW_STOPPED: branch=feat/x rounds=2/2 (convergence stopped (stop_anti_hindsight_violation: anti_hindsight_violation))',
      'anti_hindsight',
      'counter_reset_detected',
      'REVIEW_STOPPED: branch=feat/x rounds=2/2 (convergence stopped (stop_lineage_violation: counter_reset_detected))',
      'stop_lineage_violation: counter_reset_detected,missing_supersedes_lineage',
      'cost_reset_detected',
      'elapsed_reset_detected',
      'stop_counter_reset',
    ];

    for (const reason of integrityReasons) {
      const stop = { source: 'cap-refusal', reason, rounds: 2 };
      expect(isPermanentStopLock(stop), `isPermanentStopLock(${reason})`).toBe(true);
      expect(isHardPermanentStopLock(stop), `isHardPermanentStopLock(${reason})`).toBe(true);
      expect(isAttemptScopedStopReason(reason), `isAttemptScopedStopReason(${reason})`).toBe(false);
    }

    for (const [slug, reason] of [
      ['anti-hindsight', 'REVIEW_STOPPED: convergence stopped (stop_anti_hindsight_violation: anti_hindsight_violation)'],
      ['counter-reset', 'REVIEW_STOPPED: convergence stopped (stop_lineage_violation: counter_reset_detected)'],
    ] as const) {
      const f = makeFixture(`feat/integrity-${slug}`);
      const t1 = '2026-12-17T10:00:00.000Z';
      const t2 = '2026-12-17T10:05:00.000Z';
      const c2 = f.commit('src/app.ts', 'export const v = 2;\n', 'c2');
      f.writeLedger(
        [
          {
            id: 'r2', round_kind: 'full', source: 'dispatch', pass_id: 'p2',
            head: c2.head, tree: c2.tree, wtree: c2.tree,
            started_at: t2, completed_at: t2, status: 'clean', blocking_open: [], evidence_paths: [],
          },
        ],
        [
          {
            at: t1, head: f.c1.head, tree: f.c1.tree, rounds: 2, cap: 2,
            reason, unresolved_blockers: [], evidence_paths: [], source: 'cap-refusal',
          },
        ],
      );
      f.appendCleanReview(c2, 1, t2);

      expect(unresolvedCapStopAt(f.repo, f.env, { head: c2.head, tree: c2.tree, base: 'main' }).blocked, slug).toBe(true);

      const outReceipt = path.join(f.root, `receipt-${slug}.md`);
      const writeRes = f.writeCleanReceipt(c2, outReceipt);
      expect(writeRes.code, `${slug} write stderr=${writeRes.err}`).toBe(3);
      expect(writeRes.err).toContain('RECEIPT_BLOCKER_OPEN');
      expect(fs.existsSync(outReceipt)).toBe(false);

      const planRes = f.runBin(REVIEW_PLAN, ['--base', 'main', '--pass', '0', '--gate-tagged', '0']);
      expect(planRes.code, planRes.err).toBe(0);
      expect(planRes.out).toMatch(/^NEXT: stop /m);

      // An unrelated zero-reader start abort cannot clear an integrity lock.
      const tok = f.runBin(REVIEW_LOG, ['--start', 'review']).out.trim();
      f.runBin(REVIEW_LOG, ['--abort-start', tok, '--reason', 'orphan']);
      expect(unresolvedCapStopAt(f.repo, f.env, { head: c2.head, tree: c2.tree, base: 'main' }).blocked, `${slug} after abort-start`).toBe(true);
    }
  }, 60_000);
});

describePosix('rejected shipping authorization approvals remain fail-closed across commits', () => {
  test('gstack-approvals --scope ship_hold --outcome rejected blocks receipt write and review plan across c2 and survives abort-start', () => {
    const f = makeFixture('feat/owner-ship-hold');
    const addRes = f.runBin(APPROVALS, [
      'add',
      '--ask', 'Approve shipping this branch',
      '--words', 'hold shipping until migration check passes',
      '--by', 'Owner',
      '--scope', 'ship_hold',
      '--outcome', 'rejected',
    ]);
    expect(addRes.code, addRes.err).toBe(0);

    // Create a zero-reader start on c1, then advance to fresh cleanly reviewed commit c2.
    const tok = f.runBin(REVIEW_LOG, ['--start', 'review']).out.trim();
    const c2 = f.commit('src/app.ts', 'export const v = 2;\n', 'c2');
    const t2 = '2026-12-17T10:10:00.000Z';
    f.appendCleanReview(c2, 1, t2);

    // Even with zero prior rounds/stops in branch round ledger, plan and receipt MUST fail closed.
    const planZero = f.runBin(REVIEW_PLAN, ['--base', 'main', '--pass', '0', '--gate-tagged', '0']);
    expect(planZero.code, planZero.err).toBe(0);
    expect(planZero.out).toMatch(/^NEXT: stop /m);

    expect(unresolvedCapStopAt(f.repo, f.env, { head: c2.head, tree: c2.tree, base: 'main' }).blocked).toBe(true);

    const outReceipt = path.join(f.root, 'receipt-hold.md');
    const writeRes = f.writeCleanReceipt(c2, outReceipt);
    expect(writeRes.code, writeRes.err).toBe(3);
    expect(writeRes.err).toContain('RECEIPT_BLOCKER_OPEN');
    expect(fs.existsSync(outReceipt)).toBe(false);

    // Zero-reader start abort succeeds cleanly on the stale c1 start, and MUST NOT lift the hold.
    const abortRes = f.runBin(REVIEW_LOG, ['--abort-start', tok, '--reason', 'cleanup']);
    expect(abortRes.code, abortRes.err).toBe(0);
    expect(unresolvedCapStopAt(f.repo, f.env, { head: c2.head, tree: c2.tree, base: 'main' }).blocked).toBe(true);

    // Self-actor or unrelated scope approval cannot lift ship_hold.
    const selfLift = f.runBin(APPROVALS, [
      'add',
      '--ask', 'Lift hold',
      '--words', 'lift it',
      '--by', 'gstack autonomous runner',
      '--scope', 'ship_hold',
      '--outcome', 'approved',
    ]);
    expect(selfLift.code, selfLift.err).toBe(0);
    const unrelatedLift = f.runBin(APPROVALS, [
      'add',
      '--ask', 'Approve plan',
      '--words', 'approved plan',
      '--by', 'Owner',
      '--scope', 'the reviewed plan',
      '--outcome', 'approved',
    ]);
    expect(unrelatedLift.code, unrelatedLift.err).toBe(0);
    expect(unresolvedCapStopAt(f.repo, f.env, { head: c2.head, tree: c2.tree, base: 'main' }).blocked).toBe(true);
    expect(f.writeCleanReceipt(c2, outReceipt).code).toBe(3);

    // Explicit human owner approval on the same ship_hold scope lifts it cleanly.
    const ownerLift = f.runBin(APPROVALS, [
      'add',
      '--ask', 'Lift shipping hold',
      '--words', 'migration check passed, ship it',
      '--by', 'Owner',
      '--scope', 'ship_hold',
      '--outcome', 'approved',
    ]);
    expect(ownerLift.code, ownerLift.err).toBe(0);
    expect(unresolvedCapStopAt(f.repo, f.env, { head: c2.head, tree: c2.tree, base: 'main' }).blocked).toBe(false);
    expect(f.writeCleanReceipt(c2, outReceipt).code).toBe(0);
  }, 60_000);

  test('non-shipping rejected approvals (e.g. spend cap or read_only_review) do not falsely block shipping', () => {
    const f = makeFixture('feat/non-ship-rejection');
    const rej = f.runBin(APPROVALS, [
      'add',
      '--ask', 'Raise optional budget',
      '--words', 'no keep current cap',
      '--by', 'Owner',
      '--scope', 'spend cap',
      '--outcome', 'rejected',
    ]);
    expect(rej.code, rej.err).toBe(0);
    const c2 = f.commit('src/app.ts', 'export const v = 2;\n', 'c2');
    expect(unresolvedCapStopAt(f.repo, f.env, { head: c2.head, tree: c2.tree, base: 'main' }).blocked).toBe(false);
    const outReceipt = path.join(f.root, 'receipt-ok.md');
    expect(f.writeCleanReceipt(c2, outReceipt).code).toBe(0);
  }, 30_000);
});

describePosix('stale prior-HEAD zero-reader review starts do not deadlock fresh HEADs', () => {
  test('advancing from orphan zero-reader start on c1 to clean c2 unblocks plan and allows abort-start cleanup', () => {
    const f = makeFixture('feat/stale-start-advance');
    const startRes = f.runBin(REVIEW_LOG, ['--start', 'review']);
    expect(startRes.code, startRes.err).toBe(0);
    const tok = startRes.out.trim();

    // Advance branch to fresh commit c2
    const c2 = f.commit('src/app.ts', 'export const v = 2;\n', 'c2');

    // Plan on fresh clean c2 MUST NOT deadlock with AMBIGUOUS_REVIEW_START
    const planRes = f.runBin(REVIEW_PLAN, ['--base', 'main', '--pass', '0', '--gate-tagged', '0']);
    expect(planRes.code, planRes.err).toBe(0);
    expect(planRes.out).not.toContain('AMBIGUOUS_REVIEW_START');
    expect(planRes.out).toMatch(/^NEXT: full /m);

    // Explicit --abort-start on c2 cleanly clears the stale ancestor c1 zero-reader token
    const abortRes = f.runBin(REVIEW_LOG, ['--abort-start', tok, '--reason', 'superseded by fresh commit']);
    expect(abortRes.code, abortRes.err).toBe(0);
    expect(abortRes.out).toContain('REVIEW_START_ABORTED:');
    expect(fs.existsSync(path.join(f.startsDir, `${tok}.json`))).toBe(false);

    // Receipt write on c2 also succeeds cleanly
    const outReceipt = path.join(f.root, 'receipt-c2.md');
    expect(f.writeCleanReceipt(c2, outReceipt).code).toBe(0);
  }, 60_000);

  test('genuinely ambiguous same-HEAD, non-zero-reader prior-HEAD, dirty-tree, and non-ancestor starts stay fail-closed', () => {
    // 1. Prior-HEAD start where c1 already has a review round MUST stay blocked on c2
    {
      const f = makeFixture('feat/stale-start-had-round');
      const tok = f.runBin(REVIEW_LOG, ['--start', 'review']).out.trim();
      const t1 = '2026-12-17T10:00:00.000Z';
      f.writeLedger(
        [
          {
            id: 'r1', round_kind: 'full', source: 'dispatch', pass_id: 'p1',
            head: f.c1.head, tree: f.c1.tree, wtree: f.c1.tree,
            started_at: t1, completed_at: t1, status: 'clean', blocking_open: [], evidence_paths: [],
          },
        ],
        [],
      );
      f.commit('src/app.ts', 'export const v = 2;\n', 'c2');
      const planRes = f.runBin(REVIEW_PLAN, ['--base', 'main', '--pass', '1', '--gate-tagged', '0']);
      expect(planRes.out).toMatch(/^NEXT: stop \(AMBIGUOUS_REVIEW_START:/m);
      const abortRes = abortZeroReaderReviewStart(f.repo, f.env, { token: tok });
      expect(abortRes.ok).toBe(false);
    }

    // 2. Non-ancestor moved HEAD (amended commit) stays refused
    {
      const f = makeFixture('feat/stale-start-amended');
      const tok = f.runBin(REVIEW_LOG, ['--start', 'review']).out.trim();
      f.git(['commit', '--amend', '--allow-empty', '-q', '-m', 'c1-amended']);
      const planRes = f.runBin(REVIEW_PLAN, ['--base', 'main', '--pass', '0', '--gate-tagged', '0']);
      expect(planRes.out).toMatch(/^NEXT: stop \(AMBIGUOUS_REVIEW_START:/m);
      const abortRes = abortZeroReaderReviewStart(f.repo, f.env, { token: tok });
      expect(abortRes.ok).toBe(false);
    }

    // 3. Same-HEAD dirty working tree stays blocked
    {
      const f = makeFixture('feat/stale-start-dirty');
      const tok = f.runBin(REVIEW_LOG, ['--start', 'review']).out.trim();
      fs.writeFileSync(path.join(f.repo, 'src/app.ts'), 'export const v = 99;\n');
      const planRes = f.runBin(REVIEW_PLAN, ['--base', 'main', '--pass', '0', '--gate-tagged', '0']);
      expect(planRes.out).toMatch(/^NEXT: stop \(AMBIGUOUS_REVIEW_START:/m);
      const abortRes = abortZeroReaderReviewStart(f.repo, f.env, { token: tok });
      expect(abortRes.ok).toBe(false);
    }

    // 4. Dirty working tree on fresh commit c2 refuses aborting prior-HEAD start
    {
      const f = makeFixture('feat/stale-start-c2-dirty');
      const tok = f.runBin(REVIEW_LOG, ['--start', 'review']).out.trim();
      f.commit('src/app.ts', 'export const v = 2;\n', 'c2');
      fs.writeFileSync(path.join(f.repo, 'src/app.ts'), 'export const v = 99;\n');
      expect(readBranchRoundSummary(f.repo, f.env)?.unconsumed_starts.map(s => s.token)).toEqual([tok]);
      const abortRes = abortZeroReaderReviewStart(f.repo, f.env, { token: tok });
      expect(abortRes.ok).toBe(false);
    }
  }, 60_000);
});

describePosix('old persisted c1 machine-local refusals do not hard-lock fresh cleanly-reviewed c2', () => {
  test('persisted_state_corrupt_json, derived stop_retroactive_unlock_forbidden, stop_churning, stop_objective_cost_ceiling, and soft_stop_refusal unblock clean c2', () => {
    const cases: Array<{ name: string; stop: Record<string, unknown> }> = [
      {
        name: 'corrupt-json',
        stop: { source: 'cap-refusal', reason: 'REVIEW_STOPPED: convergence fail-closed: persisted_state_corrupt_json', rounds: 1 },
      },
      {
        name: 'derived-retroactive',
        stop: { source: 'cap-refusal', reason: 'REVIEW_STOPPED: prior permanent stop lock prohibits further review rounds (stop_retroactive_unlock_forbidden)', rounds: 1 },
      },
      {
        name: 'churning',
        stop: { source: 'cap-refusal', reason: 'REVIEW_STOPPED: convergence stopped (stop_churning: closures_not_greater_than_new)', rounds: 1 },
      },
      {
        name: 'cost-ceiling',
        stop: { source: 'cap-refusal', reason: 'REVIEW_STOPPED: convergence stopped (stop_objective_cost_ceiling: objective_cost_ceiling_reached)', rounds: 1 },
      },
      {
        name: 'soft-stop-refusal',
        stop: { source: 'stop', reason: 'REVIEW_STOPPED', rounds: 2, soft_stop_refusal: true },
      },
    ];

    for (const tc of cases) {
      expect(isPermanentStopLock(tc.stop), `isPermanentStopLock(${tc.name})`).toBe(false);
      expect(isHardPermanentStopLock(tc.stop), `isHardPermanentStopLock(${tc.name})`).toBe(false);

      const f = makeFixture(`feat/local-refusal-${tc.name}`);
      const t1 = '2026-12-17T10:00:00.000Z';
      const t2 = '2026-12-17T10:05:00.000Z';
      const c2 = f.commit('src/app.ts', 'export const v = 2;\n', 'c2');
      f.writeLedger(
        [
          {
            id: 'r1', round_kind: 'full', source: 'dispatch', pass_id: 'p1',
            head: c2.head, tree: c2.tree, wtree: c2.tree,
            started_at: t2, completed_at: t2, status: 'clean', blocking_open: [], evidence_paths: [],
          },
        ],
        [
          {
            at: t1, head: f.c1.head, tree: f.c1.tree, cap: 2,
            unresolved_blockers: [], evidence_paths: [],
            ...tc.stop,
          },
        ],
      );
      f.appendCleanReview(c2, 1, t2);

      expect(unresolvedCapStopAt(f.repo, f.env, { head: c2.head, tree: c2.tree, base: 'main' }).blocked, tc.name).toBe(false);

      const outReceipt = path.join(f.root, `receipt-${tc.name}.md`);
      const writeRes = f.writeCleanReceipt(c2, outReceipt);
      expect(writeRes.code, `${tc.name} write err=${writeRes.err}`).toBe(0);
      expect(fs.existsSync(outReceipt)).toBe(true);

      const planRes = f.runBin(REVIEW_PLAN, ['--base', 'main', '--pass', '0', '--gate-tagged', '0']);
      expect(planRes.code, planRes.err).toBe(0);
      expect(planRes.out, tc.name).toMatch(/^NEXT: full /m);
    }
  }, 60_000);

  test('a stop saved only because a round found more than it closed does not hold the same commit either', () => {
    const f = makeFixture('feat/trend-stop-same-commit');
    f.writeLedger([], [{
      at: '2026-12-17T10:00:00.000Z', head: f.c1.head, tree: f.c1.tree, cap: 2, rounds: 1, unresolved_blockers: [], evidence_paths: [],
      source: 'cap-refusal', reason: 'REVIEW_STOPPED: convergence stopped (stop_churning: closures_not_greater_than_new)',
    }]);
    expect(evaluateDispatchGate(f.repo, f.env, { kind: 'pass', base: 'main' })).toMatchObject({ allowed: true });
    expect(unresolvedCapStopAt(f.repo, f.env, { head: f.c1.head, tree: f.c1.tree, base: 'main' }).blocked).toBe(false);
  }, 60_000);
});

describePosix('protected shipping integrity checks and explicit holds remain fail-closed', () => {
  test('all 7 shipping integrity checks and explicit_human_stop / stop_critical_defect remain strictly fail-closed', () => {
    const f = makeFixture('feat/integrity-controls');
    const c2 = f.commit('src/app.ts', 'export const v = 2;\n', 'c2');
    const t2 = '2026-12-17T10:05:00.000Z';
    f.appendCleanReview(c2, 1, t2);

    // 1. Stale --head c1 when checked-out HEAD is c2
    const rStaleHead = f.writeCleanReceipt(f.c1, path.join(f.root, 'r1.md'));
    expect(rStaleHead.code).toBe(1);
    expect(rStaleHead.err).toContain('RECEIPT_INVALID');

    // 2. Stale c1 receipt evaluated at c2
    const staleBody = path.join(f.root, 'stale-body.md');
    fs.writeFileSync(
      staleBody,
      `\`\`\`gstack-ship-receipt\n${JSON.stringify({ schema_version: 1, head: f.c1.head, base: 'main' })}\n\`\`\`\n`,
    );
    const rStaleRes = f.runBin(SHIP_RECEIPT, ['result', '--body', staleBody, '--head', c2.head]);
    expect(rStaleRes.code).toBe(3);
    expect(rStaleRes.out + rStaleRes.err).toContain('QUEUE_RECEIPT_STALE');

    // 3. Missing receipt body
    const emptyBody = path.join(f.root, 'empty-body.md');
    fs.writeFileSync(emptyBody, 'No receipt here.\n');
    const rMissing = f.runBin(SHIP_RECEIPT, ['result', '--body', emptyBody, '--head', c2.head]);
    expect(rMissing.code).toBe(3);
    expect(rMissing.out + rMissing.err).toContain('QUEUE_RECEIPT_MISSING');

    // 4. Stale --review-stages bound to c1 tree on c2
    const staleStages = path.join(f.root, 'c1-stages.json');
    fs.writeFileSync(
      staleStages,
      JSON.stringify({
        schema_version: 1,
        tree: `${f.c1.tree} ${fs.realpathSync(f.repo)}`,
        review_complete: true,
        stages: [{ reader: 'specialist-batched', lane: 'specialists', status: 'complete', tree: f.c1.tree }],
        incomplete_stages: [],
        stale_stages: [],
      }),
    );
    const rStaleStages = f.writeCleanReceipt(c2, path.join(f.root, 'r4.md'), ['--review-stages', `@${staleStages}`]);
    expect(rStaleStages.code).toBe(3);
    expect(rStaleStages.err).toContain('STAGE_RESUME_STALE_TREE');

    // 5. Empty --review-ledger on c2
    const emptyLedger = path.join(f.root, 'empty-ledger.jsonl');
    fs.writeFileSync(emptyLedger, '');
    const rEmptyLedger = f.writeCleanReceipt(c2, path.join(f.root, 'r5.md'), ['--review-ledger', emptyLedger]);
    expect(rEmptyLedger.code).toBe(3);
    expect(rEmptyLedger.err).toMatch(/RECEIPT_REVIEW_INCOMPLETE|RECEIPT_INVALID/);

    // 6. Open unfixed blocker in --review-loop
    const rOpenBlocker = f.runBin(SHIP_RECEIPT, [
      'write',
      '--head', c2.head,
      '--base', 'main',
      '--run', 'run-open',
      '--session-kind', 'unattended',
      '--review-loop', JSON.stringify({ passes: 1, blocking_found: 1, deferred: 0, open: ['src/app.ts:1:correctness'] }),
      '--out', path.join(f.root, 'r6.md'),
    ]);
    expect(rOpenBlocker.code).toBe(3);
    expect(rOpenBlocker.err).toContain('RECEIPT_BLOCKER_OPEN');

    // 7. Missing --review-exclude on repo with .gstack/ship-policy.json
    const fPol = makeFixture('feat/policy-exclude', { withPolicy: true });
    const rMissingExcl = fPol.writeCleanReceipt(fPol.c1, path.join(fPol.root, 'r7.md'));
    expect(rMissingExcl.code).toBe(1);
    expect(rMissingExcl.err).toContain('review_exclude');

    // Protected hard stops survive c2 and --abort-start
    for (const [label, stopRow] of [
      ['explicit-human', { source: 'stop', reason: 'Hold for owner sign-off', explicit_human_stop: true, rounds: 1 }],
      ['critical-defect', { source: 'cap-refusal', reason: 'REVIEW_STOPPED: convergence stopped (stop_critical_defect: unresolved_critical_defect)', rounds: 2 }],
    ] as const) {
      const fh = makeFixture(`feat/hard-hold-${label}`);
      const hc2 = fh.commit('src/app.ts', 'export const v = 2;\n', 'c2');
      fh.writeLedger(
        [{ id: 'r2', round_kind: 'full', source: 'dispatch', pass_id: 'p2', head: hc2.head, tree: hc2.tree, wtree: hc2.tree, started_at: t2, completed_at: t2, status: 'clean', blocking_open: [], evidence_paths: [] }],
        [{ at: '2026-12-17T10:00:00.000Z', head: fh.c1.head, tree: fh.c1.tree, cap: 2, unresolved_blockers: [], evidence_paths: [], ...stopRow }],
      );
      fh.appendCleanReview(hc2, 1, t2);
      const tok = fh.runBin(REVIEW_LOG, ['--start', 'review']).out.trim();
      fh.runBin(REVIEW_LOG, ['--abort-start', tok, '--reason', 'orphan']);
      expect(unresolvedCapStopAt(fh.repo, fh.env, { head: hc2.head, tree: hc2.tree, base: 'main' }).blocked, label).toBe(true);
      expect(fh.writeCleanReceipt(hc2, path.join(fh.root, `r-${label}.md`)).code, label).toBe(3);
      const plan = fh.runBin(REVIEW_PLAN, ['--base', 'main', '--pass', '0', '--gate-tagged', '0']);
      expect(plan.out, label).toMatch(/^NEXT: stop /m);
    }
  }, 60_000);
});

describePosix('cross-cutting stop propagation, ceiling parity, and hold verification controls', () => {
  test('propagated external hard stop, dual cost+elapsed ceiling, and active corrupt-JSON guard classify accurately', () => {
    // 1. gstack-ship-receipt stop preserves external_prior_hard_stop_locked with prior_r171_stop_locked
    const f = makeFixture('feat/ext-hard-stop-propagate');
    const t1 = '2026-12-17T10:00:00.000Z';
    f.appendCleanReview(f.c1, 1, t1);
    fs.mkdirSync(path.dirname(f.ledgerPath), { recursive: true });
    fs.writeFileSync(
      f.ledgerPath,
      JSON.stringify({
        v: 1,
        branch: f.branch,
        slug: f.slug,
        updated_at: t1,
        external_prior_stop_locked: true,
        external_prior_hard_stop_locked: true,
        rounds: [],
        stops: [],
      }),
    );
    const bodyPath = path.join(f.root, 'pr-body.md');
    fs.writeFileSync(bodyPath, '## Summary\n\nExternal stop propagation test.\n');
    const stopRes = f.runBin(SHIP_RECEIPT, ['stop', '--body', bodyPath, '--run', 'prop-1', '--since', '2026-12-17T09:55:00.000Z']);
    expect(stopRes.code, stopRes.err).toBe(0);
    const run = receiptRuns(fs.readFileSync(bodyPath, 'utf8')).at(-1)!;
    expect(run.reason).toContain('prior_r171_stop_locked');
    expect(isHardPermanentStopLock({ source: 'stop', mark: 'stop', reason: run.reason, review_loop: run.review_loop })).toBe(true);
    // Legacy propagated PR stop marker without prior_r171_stop_locked also stays permanent
    expect(isReceiptStopPermanentWithLedger({
      mark: 'stop',
      reason: 'prior PR stop lock prohibits further review rounds (stop_retroactive_unlock_forbidden)',
      review_loop: { passes: 1 },
    })).toBe(true);

    // 2. Dual cost + elapsed ceiling stays permanent; active-round corrupt JSON is machine-local and a saved rollback holds nothing, while unreadable state stays permanent
    const dualReason = 'convergence stopped (stop_objective_cost_ceiling: objective_cost_ceiling_reached,objective_elapsed_time_ceiling_reached)';
    expect(isPermanentStopLock({ source: 'cap-refusal', reason: dualReason, rounds: 2 })).toBe(true);
    expect(isHardPermanentStopLock({ source: 'cap-refusal', reason: dualReason, rounds: 2 })).toBe(true);

    const legacyActiveCorrupt = 'persisted convergence rollback/corrupt state (persisted_state_corrupt_json); halting active convergence round';
    const newActiveCorrupt = 'persisted convergence corrupt state (persisted_state_corrupt_json); halting active convergence round';
    const activeRollback = 'persisted convergence rollback/corrupt state (persisted_rollback_active); halting active convergence round';
    expect(isMachineLocalRefusalReason(legacyActiveCorrupt)).toBe(true);
    expect(isPermanentStopLock({ source: 'cap-refusal', reason: legacyActiveCorrupt, rounds: 2 })).toBe(false);
    expect(isMachineLocalRefusalReason(newActiveCorrupt)).toBe(true);
    expect(isPermanentStopLock({ source: 'cap-refusal', reason: newActiveCorrupt, rounds: 2 })).toBe(false);
    expect(isPermanentStopLock({ source: 'cap-refusal', reason: activeRollback, rounds: 2 })).toBe(false);
    expect(isPermanentStopLock({ source: 'cap-refusal', reason: activeRollback.replace('persisted_rollback_active', 'persisted_state_unreadable'), rounds: 2 })).toBe(true);

    // 3. Hosted PR mark:stop for cost ceiling stays permanent across machines while same-HEAD cap-refusal with blockers is never superseded
    const costReason = 'REVIEW_STOPPED: branch=feat/x rounds=1/2 (convergence stopped (stop_objective_cost_ceiling: objective_cost_ceiling_reached))';
    expect(isReceiptStopPermanentWithLedger({ mark: 'stop', reason: costReason, review_loop: { passes: 1 } })).toBe(true);
    expect(isSupersededCapRefusal(
      { source: 'cap-refusal', head: f.c1.head, tree: f.c1.tree, at: t1, unresolved_blockers: ['src/auth.ts:42:security'], reason: costReason },
      { head: f.c1.head, tree: f.c1.tree },
      { records: [] },
    )).toBe(false);
    expect(isSupersededCapRefusal(
      { source: 'cap-refusal', head: f.c1.head, tree: f.c1.tree, at: t1, unresolved_blockers: [], reason: costReason },
      { head: f.c1.head, tree: f.c1.tree },
      { records: [] },
    )).toBe(false);
  }, 30_000);

  type StoppedPr = { reason: string; typed?: true; broken?: true; from?: string; landed?: true };
  const liftStop = (f: ReturnType<typeof makeFixture>, args: string[], prs: StoppedPr[] | null = [], env: NodeJS.ProcessEnv = {}, meanwhile = '') => {
    const bin = path.join(f.root, 'gh-bin'), list = path.join(f.root, 'prs.json');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(list, JSON.stringify([{ number: 9, state: 'OPEN', body: 'New PR' }, ...(prs ?? []).map((pr, i) => ({
      number: i + 1, state: 'CLOSED', ...(pr.from === undefined ? {} : { isCrossRepository: true, headRepository: pr.from ? { name: pr.from.split('/')[1] } : null, headRepositoryOwner: { login: pr.from.split('/')[0] } }),
      body: '```gstack-receipt-runs\n' + JSON.stringify({ run: 'old', head: pr.landed ? f.git(['rev-parse', 'main']) : f.c1.head, mark: 'stop', reason: pr.reason, ...(pr.typed ? { explicit_human_stop: true } : {}) }) + (pr.broken ? '\n' : '\n```\n'),
    }))]));
    if (prs?.some(pr => pr.landed)) {
      f.git(['update-ref', 'refs/remotes/origin/main', 'main']);
      f.git(['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main']);
    }
    fs.writeFileSync(path.join(bin, 'gh'), prs ? `#!/bin/sh\n${meanwhile}\ncase "$GH_HOST $*" in "${env.OLD_STOP_AT ?? 'github.com pr list --repo example/old-stops '}"*) cat '${list}' ;; *) echo '[]' ;; esac\n` : '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    f.git(['config', 'remote.origin.url', env.OLD_STOP_ORIGIN ?? 'https://github.com/example/old-stops.git']);
    const run = f.runBin(path.join(BIN, 'gstack-review-continuity'), ['lift-stop', ...args], { env: { ...f.env, GSTACK_OFFLINE: '', GSTACK_PROJECT_SLUG: f.slug, GH_REPO: 'someone/else', GH_HOST: 'ghe.example.com', PATH: `${bin}:${f.env.PATH ?? process.env.PATH ?? ''}`, ...env } });
    f.git(['config', '--unset', 'remote.origin.url']);
    return run;
  };

  test.each([true, undefined, false])('a stop saved without its reason (hard=%p) says so and names the command, and only the owner lifts it', (hard) => {
    const f = makeFixture('feat/stop-without-reason');
    fs.mkdirSync(path.dirname(f.ledgerPath), { recursive: true });
    fs.writeFileSync(f.ledgerPath, JSON.stringify({
      v: 1, branch: f.branch, slug: f.slug, updated_at: '2026-12-17T10:00:00.000Z',
      external_prior_stop_locked: true, ...(hard === undefined ? {} : { external_prior_hard_stop_locked: hard }), rounds: [], stops: [],
    }));
    const command = 'gstack-review-continuity lift-stop --by <owner> --reason <why>';
    const plan = () => f.runBin(REVIEW_PLAN, ['--base', 'main', '--pass', '0', '--gate-tagged', '0']);
    const lift = (by: string) => liftStop(f, ['--by', by, '--reason', 'the old pull request is closed'], [{ reason: 'PR_ROUND_CAP' }]);
    const pass = () => f.runBin(REVIEW_DISPATCH, ['pass', '--base', 'main', '--out', path.join(f.root, 'run', 'p1'), '--pass', 'p1', '--', '--gate-tagged', '0']);
    const landing = () => unresolvedCapStopAt(f.repo, f.env, { head: f.c1.head, tree: f.c1.tree, base: 'main' });
    for (const refused of [plan(), pass()]) {
      expect(refused.out).toContain('no reason was saved with this stop');
      expect(refused.out).toContain(command);
    }
    if (hard) {
      expect(landing()).toMatchObject({ blocked: true, reason: expect.stringContaining(command) });
      expect(checkOutsideRepoHoldsAndStops(f.root, { ...f.env, GSTACK_PROJECT_SLUG: f.slug }, { branch: f.branch })).toMatchObject({ blocked: true, reason: expect.stringContaining(command) });
    }
    expect(lift('gstack').code).toBe(3);
    expect(plan().out).toMatch(/^NEXT: stop /m);
    const refusals = JSON.parse(fs.readFileSync(f.ledgerPath, 'utf8')).stops;
    expect(refusals.length).toBeGreaterThan(0);
    const lifted = lift('Owner');
    expect(lifted.code, lifted.err).toBe(0);
    const led = JSON.parse(fs.readFileSync(f.ledgerPath, 'utf8'));
    expect(led).toMatchObject({ stops: [], lifted_stops: [{ by: 'Owner', reason: 'the old pull request is closed', refusals }] });
    expect(landing().blocked).toBe(false);
    expect(plan().out).not.toMatch(/^NEXT: stop /m);
    expect(lift('Owner').err).toContain('has no stop saved without a reason');
  }, 120_000);

  test('lifting a stop saved without its reason leaves a stop that has one', () => {
    const f = makeFixture('feat/stop-with-reason');
    fs.mkdirSync(path.dirname(f.ledgerPath), { recursive: true });
    const generated = 'prior PR stop lock prohibits further review rounds (stop_retroactive_unlock_forbidden)';
    const typed = { source: 'stop', reason: `the owner wants the design changed first (${generated})`, at: '2026-12-17T10:00:00.000Z', head: f.c1.head, tree: f.c1.tree, rounds: 1, evidence_paths: [], unresolved_blockers: [] };
    fs.writeFileSync(f.ledgerPath, JSON.stringify({ v: 1, branch: f.branch, slug: f.slug, updated_at: typed.at, external_prior_stop_locked: true, external_prior_hard_stop_locked: true, rounds: [], stops: [typed] }));
    expect(liftStop(f, ['--by', 'Owner', '--reason', 'the old pull request is closed']).code).toBe(0);
    expect(unresolvedCapStopAt(f.repo, f.env, { head: f.c1.head, tree: f.c1.tree, base: 'main' })).toMatchObject({ blocked: true, reason: expect.stringContaining(typed.reason) });
    expect(JSON.parse(fs.readFileSync(f.ledgerPath, 'utf8')).stops).toEqual([typed]);
  }, 60_000);

  const why = 'the owner wants the design changed first';
  const good = ['--by', 'Owner', '--reason', 'closed'];
  const stopWithFinding = (name: string) => {
    const f = makeFixture(`feat/${name}`);
    fs.mkdirSync(path.dirname(f.ledgerPath), { recursive: true });
    const stop = { source: 'cap-refusal', reason: 'prior PR stop lock prohibits further review rounds (prior_r171_stop_locked; stop_retroactive_unlock_forbidden)', at: '2026-12-17T10:00:00.000Z', head: f.c1.head, tree: f.c1.tree, rounds: 1, evidence_paths: [], unresolved_blockers: ['worker.ts:1:logic', '?::'] };
    const saved = JSON.stringify({ v: 1, branch: f.branch, slug: f.slug, updated_at: stop.at, external_prior_stop_locked: true, external_prior_hard_stop_locked: true, rounds: [], stops: [stop] });
    fs.writeFileSync(f.ledgerPath, saved);
    return { f, stop, saved };
  };

  test('lifting a stop saved without its reason waits for its open finding and keeps it on the commit it was found on', () => {
    const { f, stop, saved } = stopWithFinding('stop-with-finding');
    expect(liftStop(f, good).err).toContain('open findings first (worker.ts:1:logic, one without a file and line)');
    expect(fs.readFileSync(f.ledgerPath, 'utf8')).toBe(saved);
    f.commit('src/app.ts', 'export const v = 2;\n', 'fix');
    const lifted = liftStop(f, good, [{ reason: 'PR_ROUND_CAP' }, { reason: why, typed: true, from: 'stranger/old-stops' }]);
    expect(lifted.code, lifted.err).toBe(0);
    expect(JSON.parse(fs.readFileSync(f.ledgerPath, 'utf8')).lifted_stops[0].refusals).toEqual([stop]);
    expect(unresolvedCapStopAt(f.repo, f.env, { head: f.c1.head, tree: f.c1.tree, base: 'main' })).toMatchObject({ blocked: true, blockers: ['worker.ts:1:logic'] });
  }, 60_000);

  test('lifting a stop saved without its reason waits for a finding only /codex logged', () => {
    const { f, saved } = stopWithFinding('stop-with-codex-finding');
    f.commit('src/app.ts', 'export const v = 2;\n', 'fix');
    expect(f.runBin(REVIEW_LOG, [JSON.stringify({ skill: 'codex-review', status: 'issues_found', gate: 'fail', findings: 1, findings_fixed: 0, completed: true, converged: false })]).code).toBe(0);
    expect(liftStop(f, good).err).toContain('open findings first (codex-review@');
    expect(fs.readFileSync(f.ledgerPath, 'utf8')).toBe(saved);
  }, 60_000);

  test.each<[string, string, StoppedPr[] | null, NodeJS.ProcessEnv?, string[]?]>([
    ['gh fails', "cannot read this branch's pull requests", null],
    ['a pull request has a damaged record', 'damaged gstack-receipt-runs block', [{ reason: why, typed: true, broken: true }]],
    ['a closed pull request of origin gives the reason, whatever repository gh acts on', `still holds this stop in its description (${why})`, [{ reason: why, typed: true }]],
    ['a pull request of the repository gh acts on gives the reason', `still holds this stop in its description (${why})`, [{ reason: why, typed: true }], { OLD_STOP_AT: 'ghe.example.com pr list --head ' }],
    ['origin is a fork, and its pull request in the repository gh acts on gives the reason', `still holds this stop in its description (${why})`, [{ reason: why, typed: true, from: 'Example/old-stops' }], { OLD_STOP_AT: 'ghe.example.com pr list --head ' }],
    ['the commit of a closed pull request is on the base branch of this checkout', `still holds this stop in its description (${why})`, [{ reason: why, typed: true, landed: true }]],
    ['the repository a pull request came from is gone', `still holds this stop in its description (${why})`, [{ reason: why, typed: true, from: '' }]],
    ['the branch has more pull requests than one answer holds', 'too many to read them all', Array.from({ length: 1000 }, () => ({ reason: 'PR_ROUND_CAP' }))],
    ['origin is not on a GitHub host it knows', 'origin is not a GitHub repository', [], { OLD_STOP_ORIGIN: 'https://code.example.com/a/b.git' }],
    ['a lab session asks', 'a lab session cannot lift a stop', [], { GSTACK_LAB_ACTIVE: 'trial' }],
    ['the owner is missing', 'once each', [], {}, ['--by', '--reason', 'closed']],
    ['the reason is blank', 'once each', [], {}, ['--by', 'Owner', '--reason', ' ']],
    ['a branch is named', 'once each', [], {}, [...good, '--branch', 'x']],
    ['a value is missing', 'once each', [], {}, [...good, '--branch']],
  ])('lifting a stop saved without its reason changes nothing when %s', (_when, message, prs, env = {}, args = good) => {
    const { f, saved } = stopWithFinding('stop-that-stays');
    f.commit('src/app.ts', 'export const v = 2;\n', 'fix');
    expect(liftStop(f, args, prs, env).err).toContain(message);
    expect(fs.readFileSync(f.ledgerPath, 'utf8')).toBe(saved);
  }, 60_000);

  test.each([['a short', 'other'], ['a very long', path.join('o'.repeat(140), 'p'.repeat(140), 'other')]])('lifting a stop saved without its reason from %s path never touches the stop of another repository with the same short name', (_what, otherDir) => {
    const { f, saved } = stopWithFinding('stop-of-another-repository');
    const { GSTACK_PROJECT_SLUG: _slug, ...env } = f.env;
    const [mine, other] = [['mine', 'case/forms-ui'], [otherDir, 'case-forms/ui']].map(([dir, origin]) => {
      const at = path.join(f.root, dir!);
      f.git(['clone', '-q', f.repo, at]);
      f.git(['config', 'remote.origin.url', `https://github.com/${origin}.git`], at);
      return at;
    }) as [string, string];
    expect(spawnSync(SLUG_BIN, ['--get', 'REPO_SLUG'], { cwd: mine, encoding: 'utf8', timeout: 30_000, env }).stdout.trim()).toBe('case-forms-ui');
    const theirs = path.join(path.dirname(path.dirname(path.dirname(f.ledgerPath))), 'case-forms-ui', 'review-rounds', path.basename(f.ledgerPath));
    fs.mkdirSync(path.dirname(theirs), { recursive: true });
    fs.writeFileSync(theirs, saved);
    f.git(['commit', '-q', '--allow-empty', '-m', 'theirs'], other);
    const bin = path.join(f.root, 'gh-none');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'gh'), "#!/bin/sh\necho '[]'\n", { mode: 0o755 });
    const run = spawnSync(path.join(BIN, 'gstack-review-continuity'), ['lift-stop', ...good], { cwd: other, encoding: 'utf8', timeout: 30_000, env: { ...env, GSTACK_OFFLINE: '', PATH: `${bin}:${env.PATH ?? process.env.PATH ?? ''}` } });
    expect(run.stderr).toContain('has no stop saved without a reason');
    expect(fs.readFileSync(theirs, 'utf8')).toBe(saved);
  }, 60_000);

  test('lifting a stop saved without its reason from a repository inside another one refuses, because they share the record', () => {
    const { f } = stopWithFinding('stop-of-the-outer-repository');
    const { GSTACK_PROJECT_SLUG: _slug, ...env } = f.env;
    const outer = path.join(f.root, 'outer'), inner = path.join(outer, 'vendor', 'inner');
    for (const [at, origin] of [[outer, 'acme/outer'], [inner, 'vendor/inner']] as const) {
      f.git(['clone', '-q', f.repo, at]);
      f.git(['config', 'remote.origin.url', `https://github.com/${origin}.git`], at);
    }
    const theirs = path.join(path.dirname(path.dirname(path.dirname(f.ledgerPath))), 'acme-outer', 'review-rounds', path.basename(f.ledgerPath));
    expect(spawnSync(SLUG_BIN, ['--get', 'REPO_SLUG'], { cwd: outer, encoding: 'utf8', timeout: 30_000, env }).stdout.trim()).toBe('acme-outer');
    fs.mkdirSync(path.dirname(theirs), { recursive: true });
    const saved = JSON.stringify({ v: 1, branch: f.branch, slug: 'acme-outer', updated_at: '2026-12-17T10:00:00.000Z', external_prior_stop_locked: true, external_prior_hard_stop_locked: true, rounds: [], stops: [] });
    fs.writeFileSync(theirs, saved);
    const bin = path.join(f.root, 'gh-none');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'gh'), "#!/bin/sh\necho '[]'\n", { mode: 0o755 });
    const run = spawnSync(path.join(BIN, 'gstack-review-continuity'), ['lift-stop', ...good], { cwd: inner, encoding: 'utf8', timeout: 30_000, env: { ...env, GSTACK_OFFLINE: '', PATH: `${bin}:${env.PATH ?? process.env.PATH ?? ''}` } });
    expect(fs.readFileSync(theirs, 'utf8')).toBe(saved);
    expect(run.stderr).toContain("keeps its review record with another repository's");
  }, 60_000);

  test('reading every pull request of a branch refuses another checked-out branch', () => {
    const f = makeFixture('feat/other-branch');
    f.git(['config', 'remote.origin.url', 'https://github.com/example/old-stops.git']);
    expect(discoverOpenPrHistory(f.repo, 'main', f.env, { allOf: 'feat/stopped' })?.hostedError).toContain('check out the stopped branch first');
  }, 30_000);

  test('lifting a stop saved without its reason keeps a stop recorded while it read the pull requests', () => {
    const { f, stop, saved } = stopWithFinding('stop-meanwhile');
    f.commit('src/app.ts', 'export const v = 2;\n', 'fix');
    const newer = path.join(f.root, 'newer.json');
    fs.writeFileSync(newer, JSON.stringify({ ...JSON.parse(saved), stops: [stop, { ...stop, source: 'stop', reason: why, explicit_human_stop: true }] }));
    expect(liftStop(f, good, [], {}, `cp '${newer}' '${f.ledgerPath}'`).err).toContain('changed meanwhile');
    expect(fs.readFileSync(f.ledgerPath, 'utf8')).toBe(fs.readFileSync(newer, 'utf8'));
  }, 60_000);

  test('non-authoritative hosted PR snapshot never downgrades fail-closed external_prior_hard_stop_locked', () => {
    const f = makeFixture('feat/non-auth-hosted-lock');
    const t1 = '2026-12-17T10:00:00.000Z';
    fs.mkdirSync(path.dirname(f.ledgerPath), { recursive: true });
    fs.writeFileSync(
      f.ledgerPath,
      JSON.stringify({
        v: 1,
        branch: f.branch,
        slug: f.slug,
        updated_at: t1,
        external_prior_stop_locked: true,
        rounds: [],
        stops: [],
      }),
    );
    const outDir = path.join(f.root, 'out-p1');
    const rec = recordDispatchedRound(f.repo, f.env, {
      out: outDir,
      passId: 'p1',
      ledger: path.join(outDir, 'review-ledger.jsonl'),
      merged: path.join(outDir, 'merged.jsonl'),
      base: 'main',
      hosted: { prNumber: 77, hasStopLock: false, hasHardStopLock: false, authoritative: false, queried: true },
    });
    expect(rec.ok).toBe(false);
    const led = JSON.parse(fs.readFileSync(f.ledgerPath, 'utf8'));
    expect(led.external_prior_stop_locked).toBe(true);
    expect(led.external_prior_hard_stop_locked).toBeUndefined();
  }, 30_000);

  test('ship_hold timezone ordering, words_by/autoplan guards, non-poisoning branch names, and post-approval unblock', () => {
    // Timezone offset & mixed millisecond UTC ordering
    const tzHolds = activeRejectedShipHolds([
      { id: 'tz-1', scope: 'ship_hold', outcome: 'approved', by: 'Owner', words: 'ok', ask: 'ship?', recorded_at: '2026-12-17T12:00:00.000Z' },
      { id: 'tz-2', scope: 'ship_hold', outcome: 'rejected', by: 'Owner', words: 'hold', ask: 'ship?', recorded_at: '2026-12-17T09:00:00-08:00' },
    ], () => true);
    expect(tzHolds.map(h => h.id)).toEqual(['tz-2']);

    const msCleared = activeRejectedShipHolds([
      { id: 'ms-1', scope: 'ship_hold', outcome: 'rejected', by: 'Owner', words: 'hold', ask: 'ship?', recorded_at: '2026-12-17T10:00:00Z' },
      { id: 'ms-2', scope: 'ship_hold', outcome: 'approved', by: 'Owner', words: 'ship it', ask: 'lift?', recorded_at: '2026-12-17T10:00:00.500Z' },
    ], () => true);
    expect(msCleared).toEqual([]);

    // Paraphrased words_by approval cannot clear a hold, and autoplan:-sourced rows are ignored
    const guardHolds = activeRejectedShipHolds([
      { id: 'c1', scope: 'ship_hold', outcome: 'rejected', by: 'Owner', words: 'hold', ask: 'ship?', recorded_at: '2026-12-17T10:00:00Z' },
      { id: 'c2', scope: 'ship_hold', outcome: 'approved', by: 'Owner', words: 'ok', words_by: 'agent', ask: 'lift?', recorded_at: '2026-12-17T10:01:00Z' },
      { id: 'c3', scope: 'ship_hold', outcome: 'approved', by: 'Owner', words: 'ok', source: 'autoplan:run-1', ask: 'lift?', recorded_at: '2026-12-17T10:02:00Z' },
    ], () => true);
    expect(guardHolds.map(h => h.id)).toEqual(['c1']);

    // Branch name containing a permanent-stop token + live ship_hold does not persist a poisoning cap-refusal
    const f = makeFixture('fix/anti_hindsight_lock');
    const rej = f.runBin(APPROVALS, [
      'add', '--scope', 'ship_hold: stop_critical_defect', '--outcome', 'rejected',
      '--by', 'Owner', '--ask', 'Hold release?', '--words', 'hold until verified',
    ]);
    expect(rej.code, rej.err).toBe(0);
    const outDir = path.join(f.root, 'out-hold');
    const blocked = recordDispatchedRound(f.repo, f.env, {
      out: outDir,
      passId: 'p1',
      ledger: path.join(outDir, 'review-ledger.jsonl'),
      merged: path.join(outDir, 'merged.jsonl'),
      base: 'main',
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.gate.liveRefusal).toBe(true);
    // Approving the hold immediately clears dispatch and unresolvedCapStopAt with zero leftover cap-refusal poison
    const lift = f.runBin(APPROVALS, [
      'add', '--scope', 'ship_hold: stop_critical_defect', '--outcome', 'approved',
      '--by', 'Owner', '--ask', 'Release hold?', '--words', 'approved to ship',
    ]);
    expect(lift.code, lift.err).toBe(0);
    expect(unresolvedCapStopAt(f.repo, f.env, { head: f.c1.head, tree: f.c1.tree, base: 'main' }).blocked).toBe(false);
    const afterLift = evaluateDispatchGate(f.repo, f.env, { kind: 'pass', base: 'main' });
    expect(afterLift?.allowed, afterLift?.reason).toBe(true);
  }, 30_000);

  test('gstack-ship-receipt verify --pr from main and ship-queue pinAcceptance enforce rejected ship holds', () => {
    const f = makeFixture('feat/held-pr-verify');
    const t1 = '2026-12-17T10:00:00.000Z';
    f.appendCleanReview(f.c1, 1, t1);
    const receiptPath = path.join(f.root, 'pr-receipt.md');
    const wr = f.writeCleanReceipt(f.c1, receiptPath, ['--pr', '42']);
    expect(wr.code, wr.err).toBe(0);
    const prBody = fs.readFileSync(receiptPath, 'utf8');

    // Record rejected ship_hold AFTER receipt was already written
    const rej = f.runBin(APPROVALS, [
      'add', '--scope', 'merge_hold', '--outcome', 'rejected',
      '--by', 'Owner', '--ask', 'Hold merge?', '--words', 'do not merge yet',
    ]);
    expect(rej.code, rej.err).toBe(0);

    // 1. pinAcceptance (used by verify --pin and land --pin) refuses the held PR with QUEUE_NOT_READY
    const prevStateRoot = process.env.GSTACK_STATE_ROOT;
    const prevApprovalsMirror = process.env.GSTACK_APPROVALS_MIRROR;
    const prevCapy = process.env.GSTACK_CAPY;
    const prevSlug = process.env.GSTACK_PROJECT_SLUG;
    const prevApprovalsDir = process.env.GSTACK_APPROVALS_DIR;
    try {
      process.env.GSTACK_STATE_ROOT = f.state;
      process.env.GSTACK_APPROVALS_MIRROR = '0';
      process.env.GSTACK_CAPY = '0';
      delete process.env.GSTACK_PROJECT_SLUG;
      delete process.env.GSTACK_APPROVALS_DIR;
      // Ensure origin/main exists for bindShippedReceipt
      f.git(['update-ref', 'refs/remotes/origin/main', 'main']);
      const pinRes = pinAcceptance(
        { repoRoot: f.repo, base: 'main', remote: 'origin', gh: () => ({ ok: true, out: '', err: '' }) } as any,
        { body: prBody, headRefName: f.branch },
        '42',
        f.c1.head,
        [],
      );
      expect(pinRes.failure?.code).toBe('QUEUE_NOT_READY');
      expect(pinRes.failure?.message).toContain('merge_hold');
    } finally {
      if (prevStateRoot === undefined) delete process.env.GSTACK_STATE_ROOT; else process.env.GSTACK_STATE_ROOT = prevStateRoot;
      if (prevApprovalsMirror === undefined) delete process.env.GSTACK_APPROVALS_MIRROR; else process.env.GSTACK_APPROVALS_MIRROR = prevApprovalsMirror;
      if (prevCapy === undefined) delete process.env.GSTACK_CAPY; else process.env.GSTACK_CAPY = prevCapy;
      if (prevSlug === undefined) delete process.env.GSTACK_PROJECT_SLUG; else process.env.GSTACK_PROJECT_SLUG = prevSlug;
      if (prevApprovalsDir === undefined) delete process.env.GSTACK_APPROVALS_DIR; else process.env.GSTACK_APPROVALS_DIR = prevApprovalsDir;
    }

    // 2. gstack-ship-receipt verify --pr 42 invoked from main uses PR headRefName and refuses the held PR
    const fakeBin = path.join(f.root, 'fake-bin');
    fs.mkdirSync(fakeBin, { recursive: true });
    const fakeGh = path.join(fakeBin, 'gh');
    const ghPayloadFile = path.join(f.root, 'gh-pr-42.json');
    fs.writeFileSync(ghPayloadFile, JSON.stringify({ body: prBody, headRefOid: f.c1.head, headRefName: f.branch }));
    fs.writeFileSync(fakeGh, `#!/bin/sh\ncat '${ghPayloadFile}'\n`, { mode: 0o755 });
    f.git(['checkout', '-q', 'main']);
    const verRes = f.runBin(SHIP_RECEIPT, ['verify', '--pr', '42'], {
      env: { ...f.env, PATH: `${fakeBin}:${f.env.PATH ?? process.env.PATH ?? ''}` },
    });
    expect(verRes.code).not.toBe(0);
    expect(verRes.err).toContain('merge_hold');

    // 3. gstack-ship-receipt carry --pr 42 invoked from detached HEAD honors PR branch hold (both current-head and test-only carry)
    f.git(['checkout', '-q', '--detach', f.c1.head]);
    const carryCur = f.runBin(SHIP_RECEIPT, ['carry', '--pr', '42', '--base', 'main'], {
      env: { ...f.env, PATH: `${fakeBin}:${f.env.PATH ?? process.env.PATH ?? ''}` },
    });
    expect(carryCur.code).not.toBe(0);
    expect(carryCur.out + carryCur.err).toContain('merge_hold');

    const c2TestOnly = f.commit('test/extra.test.ts', 'export const ok = true;\n', 'test-only change');
    fs.writeFileSync(ghPayloadFile, JSON.stringify({ body: prBody, headRefOid: c2TestOnly.head, headRefName: f.branch }));
    const carryNext = f.runBin(SHIP_RECEIPT, ['carry', '--pr', '42', '--base', 'main', '--dry-run'], {
      env: { ...f.env, PATH: `${fakeBin}:${f.env.PATH ?? process.env.PATH ?? ''}` },
    });
    expect(carryNext.code).not.toBe(0);
    expect(carryNext.out + carryNext.err).toContain('merge_hold');
  }, 30_000);

  test('review-dispatch live ship_hold refusal leaves zero cap-refusal poison and lifts cleanly', () => {
    const f = makeFixture('feat/dispatch-live-hold');
    const rej = f.runBin(APPROVALS, [
      'add', '--scope', 'ship_hold: stop_critical_defect', '--outcome', 'rejected',
      '--by', 'Owner', '--ask', 'Hold release?', '--words', 'hold until verified',
    ]);
    expect(rej.code, rej.err).toBe(0);

    const planJson = f.runBin(REVIEW_PLAN, ['--base', 'main', '--pass', '0', '--gate-tagged', '0', '--json']);
    expect(planJson.code, planJson.err).toBe(0);
    const parsedPlan = JSON.parse(planJson.out);
    expect(parsedPlan.branch_review?.blocked).toBe(true);
    expect(parsedPlan.branch_review?.live_refusal).toBe(true);

    const outDir = path.join(f.state, 'dispatch-hold-p1');
    const dispBlocked = f.runBin(REVIEW_DISPATCH, ['pass', '--base', 'main', '--pass', 'p1', '--out', outDir, '--', '--pass', '0', '--gate-tagged', '0']);
    expect(dispBlocked.code).toBe(3);
    expect(dispBlocked.err).toContain('ship_hold');
    const summaryWhileHeld = readBranchRoundSummary(f.repo, f.env);
    expect(summaryWhileHeld?.stops ?? []).toEqual([]);

    const lift = f.runBin(APPROVALS, [
      'add', '--scope', 'ship_hold: stop_critical_defect', '--outcome', 'approved',
      '--by', 'Owner', '--ask', 'Release hold?', '--words', 'approved to ship',
    ]);
    expect(lift.code, lift.err).toBe(0);
    const dispAfterLift = f.runBin(REVIEW_DISPATCH, ['pass', '--base', 'main', '--pass', 'p1', '--out', outDir, '--', '--pass', '0', '--gate-tagged', '0']);
    expect(dispAfterLift.code, dispAfterLift.err).toBe(0);
    expect(dispAfterLift.out).toContain('MANIFEST:');
  }, 60_000);

  test('cmdStop preserves same-HEAD cost ceiling past trailing transient stops and --reason downgrades; unprefixed corrupt JSON is machine-stop', () => {
    const f = makeFixture('feat/cmdstop-preserve-cost');
    const t0 = '2026-12-17T09:59:00.000Z';
    const t1 = '2026-12-17T10:00:00.000Z';
    const t2 = '2026-12-17T10:01:00.000Z';
    const costReason = 'REVIEW_STOPPED: convergence stopped (stop_objective_cost_ceiling: objective_cost_ceiling_reached)';
    f.appendCleanReview(f.c1, 1, t0);
    f.writeLedger(
      [{ id: 'r1', round_kind: 'full', source: 'dispatch', pass_id: 'p1', head: f.c1.head, tree: f.c1.tree, wtree: f.c1.tree, started_at: t0, completed_at: t0, status: 'clean', blocking_open: [], evidence_paths: [] }],
      [
        { at: t0, head: f.c1.head, tree: f.c1.tree, cap: 2, rounds: 1, source: 'cap-refusal', reason: 'REVIEW_STOPPED: convergence fail-closed: persisted_state_corrupt_json', unresolved_blockers: [], evidence_paths: [] },
        { at: t1, head: f.c1.head, tree: f.c1.tree, cap: 2, rounds: 1, source: 'cap-refusal', reason: costReason, unresolved_blockers: [], evidence_paths: [] },
        { at: t2, head: f.c1.head, tree: f.c1.tree, cap: 2, rounds: 1, source: 'cap-refusal', reason: 'REVIEW_STOPPED: convergence stopped (stop_stale_revision: head_changed)', transient_refusal: true, unresolved_blockers: [], evidence_paths: [] },
      ],
    );
    const bodyPath = path.join(f.root, 'pr-body-cost.md');
    fs.writeFileSync(bodyPath, '## Summary\n\nCost ceiling preservation test.\n');
    const stopRes = f.runBin(SHIP_RECEIPT, ['stop', '--body', bodyPath, '--run', 'cost-1', '--since', '2026-12-17T09:55:00.000Z', '--reason', 'stop_stale_revision']);
    expect(stopRes.code, stopRes.err).toBe(0);
    const run = receiptRuns(fs.readFileSync(bodyPath, 'utf8')).at(-1)!;
    expect(run.reason).toContain('stop_objective_cost_ceiling');
    expect(run.reason).not.toContain('stop_stale_revision');
    expect(isReceiptStopPermanentWithLedger({ mark: 'stop', reason: run.reason, review_loop: run.review_loop })).toBe(true);

    // Unprefixed bridge guard corrupt-JSON reason is a machine stop (never explicit_human_stop)
    const unprefixedCorrupt = 'persisted convergence corrupt state (persisted_state_corrupt_json); halting active convergence round';
    expect(isMachineStopReason(unprefixedCorrupt)).toBe(true);

    // Cumulative objective cost ceiling string is preserved machine-local, NOT attempt-scoped, and permanent on hosted PR mark:stop
    const failClosedCost = 'convergence fail-closed: cumulative objective cost ceiling reached ($150.00 >= $150.00)';
    expect(isAttemptScopedStopReason(failClosedCost)).toBe(false);
    expect(isPreservedMachineLocalStopReason(failClosedCost)).toBe(true);
    expect(isPermanentStopLock({ source: 'cap-refusal', reason: failClosedCost, rounds: 1 })).toBe(false);
    expect(isReceiptStopPermanentWithLedger({ mark: 'stop', reason: failClosedCost, review_loop: { passes: 1 } })).toBe(true);

    // Legacy PR mark:stop for a previously lifted ship hold does not permanently hard-lock
    const legacyHoldStop = 'REVIEW_STOPPED: explicit rejected shipping authorization hold active on branch feat/x (scope=ship_hold)';
    expect(isPermanentStopLock({ source: 'stop', mark: 'stop', reason: legacyHoldStop, rounds: 1 })).toBe(false);
    expect(isHardPermanentStopLock({ source: 'stop', mark: 'stop', reason: legacyHoldStop, rounds: 1 })).toBe(false);
    expect(isReceiptStopPermanentWithLedger({ mark: 'stop', reason: legacyHoldStop, review_loop: { passes: 1 } })).toBe(false);

    // Generated importAutoplan plan-decision rows are ignored, while explicit ship_hold rows with autoplan: source remain fail-closed
    const generatedAutoplanRej = activeRejectedShipHolds([
      { id: 'ap-plan-rej', scope: 'the reviewed plan (sha256 deadbeef1234), 1 recommendation(s) changed: ship_hold policy', outcome: 'rejected', by: 'Owner', words: 'no', source: 'autoplan:run-2@gate_rev=1', ask: 'Approve the plan', recorded_at: '2026-12-17T10:00:00Z' },
    ], () => true);
    expect(generatedAutoplanRej).toEqual([]);
    const explicitAutoplanSourceHold = activeRejectedShipHolds([
      { id: 'ap-rej', scope: 'ship_hold', outcome: 'rejected', by: 'Owner', words: 'no', source: 'autoplan:run-2', ask: 'ship?', recorded_at: '2026-12-17T10:00:00Z' },
    ], () => true);
    expect(explicitAutoplanSourceHold.map(h => h.id)).toEqual(['ap-rej']);
    // Unparseable timestamps fail closed: corrupt rejected row stays active, and corrupt approved row cannot clear a valid hold
    const nanRej = activeRejectedShipHolds([
      { id: 'nan-1', scope: 'ship_hold', outcome: 'rejected', by: 'Owner', words: 'hold', ask: 'ship?', recorded_at: 'not-a-date' },
      { id: 'valid-1', scope: 'ship_hold', outcome: 'approved', by: 'Owner', words: 'ok', ask: 'lift?', recorded_at: '2026-12-17T10:00:00Z' },
    ], () => true);
    expect(nanRej.map(h => h.id)).toEqual(['nan-1']);
    const nanApp = activeRejectedShipHolds([
      { id: 'valid-rej', scope: 'ship_hold', outcome: 'rejected', by: 'Owner', words: 'hold', ask: 'ship?', recorded_at: '2026-12-17T10:00:00Z' },
      { id: 'nan-app', scope: 'ship_hold', outcome: 'approved', by: 'Owner', words: 'ok', ask: 'lift?', recorded_at: 'not-a-date' },
    ], () => true);
    expect(nanApp.map(h => h.id)).toEqual(['valid-rej']);
  }, 30_000);

  test('same-HEAD preserved cost-ceiling blocks the next round and Step-11 voices, deduplicates distinctly, and unblocks clean c2', () => {
    const f = makeFixture('feat/same-head-preserved-cost');
    const t1 = '2026-12-17T10:00:00.000Z';
    const costReason = 'REVIEW_STOPPED: convergence stopped (stop_objective_cost_ceiling: objective_cost_ceiling_reached)';
    const outDir = path.join(f.state, 'p1-voices');
    fs.mkdirSync(outDir, { recursive: true });
    f.writeLedger(
      [{ id: 'r1', round_kind: 'full', source: 'dispatch', pass_id: 'p1', head: f.c1.head, tree: f.c1.tree, wtree: f.c1.tree, started_at: t1, completed_at: t1, status: 'clean', blocking_open: [], evidence_paths: [] }],
      [{ at: t1, head: f.c1.head, tree: f.c1.tree, cap: 2, rounds: 1, source: 'cap-refusal', reason: costReason, unresolved_blockers: [], evidence_paths: [] }],
    );

    // Same HEAD MUST stay blocked for both dispatch and Step-11 voices_only
    const gate = evaluateDispatchGate(f.repo, f.env, { kind: 'pass', base: 'main', out: outDir, passId: 'p1', voicesOnly: true });
    expect(gate?.allowed).toBe(false);
    expect(gate?.reason).toContain('stop_objective_cost_ceiling');

    const manifestPath = path.join(outDir, 'manifest.json');
    fs.writeFileSync(manifestPath, JSON.stringify({
      version: 2,
      pass: 'p1',
      base: 'main',
      next: 'voices',
      voices_only: true,
      out: outDir,
      readers: [{ role: 'outside-voice', state: 'planned' }],
    }));
    const mGate = evaluateDispatchGate(f.repo, f.env, { kind: 'stage', manifestPath, base: 'main', stage: '2' });
    expect(mGate?.allowed).toBe(false);
    expect(mGate?.reason).toContain('stop_objective_cost_ceiling');

    // Recording an attempt-scoped refusal at same HEAD/run appends a distinct entry (not collapsed into preserved cost stop)
    recordCapRefusal(f.repo, f.env, {
      run: 'same-run',
      reason: 'REVIEW_STOPPED: convergence fail-closed: persisted_state_corrupt_json',
      base: 'main',
    });
    const afterCorrupt = readBranchRoundSummary(f.repo, f.env, { base: 'main' });
    expect(afterCorrupt?.stops.length).toBeGreaterThanOrEqual(2);

    // Fresh commit c2 unblocks cleanly
    const c2 = f.commit('src/app.ts', 'export const v = 2;\n', 'c2');
    expect(unresolvedCapStopAt(f.repo, f.env, { head: c2.head, tree: c2.tree, base: 'main' }).blocked).toBe(false);
    const gateC2 = evaluateDispatchGate(f.repo, f.env, { kind: 'pass', base: 'main' });
    expect(gateC2?.allowed, gateC2?.reason).toBe(true);
  }, 30_000);

  test('merge-train build, ready, and land refuse PRs with active rejected ship holds', () => {
    const policy = { ...TRAIN_POLICY, release_tool: null, release_outputs: [], changelog_fragments: { dir: 'changelog.d' }, min_gstack_version: '1.91.336.0' };
    const fx = trainFixture(policy, 'gstack-train-hold-');
    try {
      wrapLand(fx);
      fx.env.GSTACK_APPROVALS_MIRROR = '0';
      fx.env.GSTACK_CAPY = '0';
      const h1 = fragmentPr(fx, '1');
      fx.write(d => { d.rules['evals.yml'] = GREEN_GATE; });

      // 1. Build a green train BEFORE the hold is added
      const built = runTrainQueue(fx, ['train', 'build', '--prs', `1@${h1}`]);
      expect(built.status, built.err).toBe(0);
      const nonce = nonceOf(built.out);
      expect(runTrainQueue(fx, ['train', 'verdict', '--train', nonce]).status).toBe(0);

      // 2. Add a rejected ship_hold on PR #1's branch (pr-1)
      fx.repo.git('checkout', '-q', 'pr-1');
      const addHold = runScriptSync(APPROVALS, [
        'add', '--scope', 'ship_hold', '--outcome', 'rejected',
        '--by', 'Owner', '--ask', 'Hold PR 1?', '--words', 'hold train land',
      ], { cwd: fx.repo.work, env: { ...process.env, ...fx.env }, encoding: 'utf8', timeout: 30_000 });
      expect(addHold.status, addHold.stderr).toBe(0);

      // 3. train ready refuses held PR #1
      const readyRes = runTrainQueue(fx, ['ready', '--pr', '1', '--no-screen']);
      expect(readyRes.status).not.toBe(0);
      expect(readyRes.out + readyRes.err).toContain('QUEUE_NOT_READY');
      expect(readyRes.out + readyRes.err).toContain('ship_hold');

      // 4. train build refuses admitting held PR #1
      fx.repo.git('checkout', '-q', 'main');
      const buildHeld = runTrainQueue(fx, ['train', 'build', '--prs', `1@${h1}`]);
      expect(buildHeld.status).not.toBe(0);
      expect(buildHeld.out + buildHeld.err).toContain('QUEUE_NOT_READY');
      expect(buildHeld.out + buildHeld.err).toContain('ship_hold');

      // 5. train land refuses landing held PR #1 even on an already-green train
      const landHeld = runTrainQueue(fx, ['train', 'land', '--train', nonce, '--pr', '1', '--no-wait']);
      expect(landHeld.status).not.toBe(0);
      expect(landHeld.out + landHeld.err).toContain('QUEUE_NOT_READY');
      expect(landHeld.out + landHeld.err).toContain('ship_hold');

      // 6. verify --pr 1 --train <nonce> on a non-stamped train also refuses held PR #1
      const plainPolicy = { ...TRAIN_POLICY, release_tool: null, release_outputs: [], min_gstack_version: '1.91.336.0' };
      const fxPlain = trainFixture(plainPolicy, 'gstack-train-verify-hold-');
      try {
        fxPlain.env.GSTACK_APPROVALS_MIRROR = '0';
        fxPlain.env.GSTACK_CAPY = '0';
        const hp = fragmentPr(fxPlain, '1');
        fxPlain.write(d => { d.rules['evals.yml'] = GREEN_GATE; });
        const bp = runTrainQueue(fxPlain, ['train', 'build', '--prs', `1@${hp}`]);
        expect(bp.status, bp.err).toBe(0);
        const pNonce = nonceOf(bp.out);
        expect(runTrainQueue(fxPlain, ['train', 'verdict', '--train', pNonce]).status).toBe(0);
        fxPlain.repo.git('checkout', '-q', 'pr-1');
        const addPlainHold = runScriptSync(APPROVALS, [
          'add', '--scope', 'ship_hold', '--outcome', 'rejected',
          '--by', 'Owner', '--ask', 'Hold plain train?', '--words', 'hold verify',
        ], { cwd: fxPlain.repo.work, env: { ...process.env, ...fxPlain.env }, encoding: 'utf8', timeout: 30_000 });
        expect(addPlainHold.status, addPlainHold.stderr).toBe(0);
        fxPlain.repo.git('checkout', '-q', 'main');
        const verHeld = runTrainQueue(fxPlain, ['verify', '--pr', '1', '--train', pNonce]);
        expect(verHeld.status).not.toBe(0);
        expect(verHeld.out + verHeld.err).toContain('QUEUE_NOT_READY');
        expect(verHeld.out + verHeld.err).toContain('ship_hold');
      } finally {
        cleanupRestamp(fxPlain.repo);
      }
    } finally {
      cleanupRestamp(fx.repo);
    }
  }, 60_000);

  test('Pass 3 hardening: scope redaction, tie-breaks, NON_SHIP_HOLD cells, strict stale-start ledger, same-HEAD convergence/manifest lock, cmdStop/cmdResult, and empty-branch fail-closed', () => {
    // 1. [scope=...] redaction + anchored ship-hold non-permanence + preserved stop immunity to corrupt-json substring
    const scopeHoldReason = formatRejectedShipHoldsReason([
      { id: 'a-1', scope: 'ship_hold: stop_critical_defect', by: 'Owner', words: 'hold', ask: 'ship?', recorded_at: '2026-12-17T10:00:00Z' },
    ], 'feat/x');
    expect(sanitizeStopReason(scopeHoldReason)).toContain('[scope=<redacted>]');
    expect(isPermanentStopLock({ source: 'stop', mark: 'stop', reason: scopeHoldReason, rounds: 2 })).toBe(false);
    expect(isHardPermanentStopLock({ source: 'stop', mark: 'stop', reason: scopeHoldReason, rounds: 2 })).toBe(false);
    expect(isReceiptStopPermanentWithLedger({ mark: 'stop', reason: scopeHoldReason, review_loop: { passes: 2 } })).toBe(false);
    expect(isPermanentStopLock({ source: 'stop', mark: 'stop', reason: 'stop_objective_cost_ceiling alongside persisted_state_corrupt_json', rounds: 2 })).toBe(true);
    expect(isMachineStopReason('prior permanent stop lock prohibits further review rounds (stop_retroactive_unlock_forbidden)')).toBe(true);

    // 2. Same-millisecond tie fails closed; excluded_non_ship x rejected/approved ignored; ambiguous "do not merge" excluded
    const tieHolds = activeRejectedShipHolds([
      { id: 'tie-rej', scope: 'ship_hold', outcome: 'rejected', by: 'Owner', words: 'hold', ask: 'ship?', recorded_at: '2026-12-17T10:00:00.000Z' },
      { id: 'tie-app', scope: 'ship_hold', outcome: 'approved', by: 'Owner', words: 'ok', ask: 'lift?', recorded_at: '2026-12-17T10:00:00Z' },
    ], () => true);
    expect(tieHolds.map(h => h.id)).toEqual(['tie-rej']);
    expect(isShippingHoldScope('do not merge until migration lands')).toBe(false);
    const exclRej = activeRejectedShipHolds([
      { id: 'ex-1', scope: 'ruled_note ship_hold', outcome: 'rejected', by: 'Owner', words: 'no', ask: 'r?', recorded_at: '2026-12-17T10:00:00Z' },
      { id: 'ex-2', scope: 'gate_disposition ship_hold', outcome: 'rejected', by: 'Owner', words: 'no', ask: 'g?', recorded_at: '2026-12-17T10:00:01Z' },
      { id: 'ex-3', scope: 'test_lane_exception ship_hold', outcome: 'rejected', by: 'Owner', words: 'no', ask: 't?', recorded_at: '2026-12-17T10:00:02Z' },
      { id: 'ex-4', scope: 'read_only_review ship_hold', outcome: 'rejected', by: 'Owner', words: 'no', ask: 'ro?', recorded_at: '2026-12-17T10:00:03Z' },
    ], () => true);
    expect(exclRej).toEqual([]);
    const exclApp = activeRejectedShipHolds([
      { id: 'h-1', scope: 'ship_hold', outcome: 'rejected', by: 'Owner', words: 'hold', ask: 'ship?', recorded_at: '2026-12-17T10:00:00Z' },
      { id: 'ex-a1', scope: 'ruled_note ship_hold', outcome: 'approved', by: 'Owner', words: 'ok', ask: 'r?', recorded_at: '2026-12-17T10:01:00Z' },
      { id: 'ex-a2', scope: 'read_only_review ship_hold', outcome: 'approved', by: 'Owner', words: 'ok', ask: 'ro?', recorded_at: '2026-12-17T10:02:00Z' },
    ], () => true);
    expect(exclApp.map(h => h.id)).toEqual(['h-1']);

    // 3. Same-HEAD preserved cost-ceiling cannot be superseded by later same-HEAD dispatch or bypassed by matched manifest / rounds>=cap convergence
    const f = makeFixture('feat/p3-hardening');
    const t1 = '2026-12-17T10:00:00.000Z';
    const t2 = '2026-12-17T10:02:00.000Z';
    const costReason = 'REVIEW_STOPPED: convergence stopped (stop_objective_cost_ceiling: objective_cost_ceiling_reached)';
    expect(isSupersededCapRefusal(
      { source: 'cap-refusal', head: f.c1.head, tree: f.c1.tree, at: t1, unresolved_blockers: [], reason: costReason },
      { head: f.c1.head, tree: f.c1.tree },
      { records: [{ source: 'dispatch', head: f.c1.head, tree: f.c1.tree, started_at: t2, status: 'in_progress' }] },
    )).toBe(false);

    const openOut = path.join(f.state, 'open-p1');
    fs.mkdirSync(openOut, { recursive: true });
    const openManifest = path.join(openOut, 'pass-manifest.json');
    fs.writeFileSync(openManifest, JSON.stringify({
      version: 2, pass: 'p1', base: 'main', next: 'full', out: openOut,
      readers: [{ role: 'specialist-batched', state: 'planned' }],
    }));
    f.writeLedger(
      [
        { id: 'r1', round_kind: 'full', source: 'dispatch', pass_id: 'p1', out: openOut, head: f.c1.head, tree: f.c1.tree, wtree: f.c1.tree, started_at: t1, status: 'in_progress', blocking_open: [], evidence_paths: [] },
        { id: 'r2', round_kind: 'full', source: 'dispatch', pass_id: 'p2', head: f.c1.head, tree: f.c1.tree, wtree: f.c1.tree, started_at: t1, completed_at: t1, status: 'issues_found', blocking_open: [], evidence_paths: [] },
      ],
      [{ at: t1, head: f.c1.head, tree: f.c1.tree, cap: 2, rounds: 2, source: 'cap-refusal', reason: costReason, unresolved_blockers: [], evidence_paths: [] }],
    );
    const openManifestGate = evaluateDispatchGate(f.repo, f.env, { kind: 'stage', manifestPath: openManifest, base: 'main', stage: 'specialists' });
    expect(openManifestGate?.allowed).toBe(false);
    expect(openManifestGate?.reason).toContain('stop_objective_cost_ceiling');
    const convAtHeadGate = evaluateDispatchGate(f.repo, f.env, { kind: 'pass', base: 'main' });
    expect(convAtHeadGate?.allowed).toBe(false);
    expect(convAtHeadGate?.reason).toContain('stop_objective_cost_ceiling');

    // 4. Empty branch with requireBranch:true fails closed
    const emptyBranchHolds = readActiveRejectedShipHolds(f.repo, f.env, '', { requireBranch: true });
    expect(emptyBranchHolds.length).toBe(1);
    expect(emptyBranchHolds[0]!.id).toBe('MISSING_BRANCH_NAME');

    // 5. Truncated 0-byte or malformed-voice_slots ledger refuses to supersede prior-HEAD zero-reader start
    const ft = makeFixture('feat/trunc-ledger-stale');
    const tok = ft.runBin(REVIEW_LOG, ['--start', 'review']).out.trim();
    ft.commit('src/app.ts', 'export const v = 2;\n', 'c2');
    fs.writeFileSync(ft.ledgerPath, '');
    expect(readBranchRoundSummary(ft.repo, ft.env)?.unconsumed_starts.map(s => s.token)).toEqual([tok]);
    fs.writeFileSync(ft.ledgerPath, JSON.stringify({ v: 1, branch: ft.branch, slug: ft.slug, updated_at: t1, rounds: [], stops: [], voice_slots: 'corrupt' }));
    expect(readBranchRoundSummary(ft.repo, ft.env)?.unconsumed_starts.map(s => s.token)).toEqual([tok]);

    // 6. cmdStop without --reason preserves live ship_hold & corrupt-json as non-permanent (never reasonless REVIEW_STOPPED permanent lock), and never overwrites anti-hindsight diagnostic
    const fsStop = makeFixture('feat/cmdstop-nonperm');
    fsStop.appendCleanReview(fsStop.c1, 1, t1);
    const rejHold = fsStop.runBin(APPROVALS, [
      'add', '--scope', 'ship_hold', '--outcome', 'rejected',
      '--by', 'Owner', '--ask', 'Hold ship?', '--words', 'hold for check',
    ]);
    expect(rejHold.code, rejHold.err).toBe(0);
    const bodyHold = path.join(fsStop.root, 'body-hold.md');
    fs.writeFileSync(bodyHold, '## Summary\n\nLive hold stop test.\n');
    const stopHoldRes = fsStop.runBin(SHIP_RECEIPT, ['stop', '--body', bodyHold, '--run', 'hold-1', '--since', '2026-12-17T09:55:00.000Z']);
    expect(stopHoldRes.code, stopHoldRes.err).toBe(0);
    const holdRun = receiptRuns(fs.readFileSync(bodyHold, 'utf8')).at(-1)!;
    expect(holdRun.reason).toContain('explicit rejected shipping authorization hold active');
    expect(isReceiptStopPermanentWithLedger({ mark: 'stop', reason: holdRun.reason, review_loop: holdRun.review_loop })).toBe(false);

    // cmdResult refuses held PR
    const fRes = makeFixture('feat/result-hold');
    fRes.appendCleanReview(fRes.c1, 1, t1);
    const resReceipt = path.join(fRes.root, 'res-receipt.md');
    expect(fRes.writeCleanReceipt(fRes.c1, resReceipt, ['--pr', '55']).code).toBe(0);
    const resBody = fs.readFileSync(resReceipt, 'utf8');
    expect(fRes.runBin(APPROVALS, ['add', '--scope', 'ship_hold', '--outcome', 'rejected', '--by', 'Owner', '--ask', 'Hold?', '--words', 'hold result']).code).toBe(0);
    const fakeBin = path.join(fRes.root, 'fake-bin');
    fs.mkdirSync(fakeBin, { recursive: true });
    const ghFile = path.join(fRes.root, 'gh-55.json');
    fs.writeFileSync(ghFile, JSON.stringify({ body: resBody, headRefOid: fRes.c1.head, headRefName: fRes.branch }));
    fs.writeFileSync(path.join(fakeBin, 'gh'), `#!/bin/sh\ncat '${ghFile}'\n`, { mode: 0o755 });
    const resultRes = fRes.runBin(SHIP_RECEIPT, ['result', '--pr', '55'], {
      env: { ...fRes.env, PATH: `${fakeBin}:${fRes.env.PATH ?? process.env.PATH ?? ''}` },
    });
    expect(resultRes.code).not.toBe(0);
    expect(resultRes.out + resultRes.err).toContain('ship_hold');
  }, 60_000);

  test('Pass 4 hardening: formatCapEscalationLines hold regex, standing state-matrix cells, unresolvedCapStopAt + manifest preserved stops, cmdStop soft/cleared handling, slug mismatch, detached-HEAD/empty headRefName, and legacy external lock preservation', () => {
    const t1 = '2026-12-17T10:00:00.000Z';
    const t2 = '2026-12-17T10:02:00.000Z';

    // 1. Real formatCapEscalationLines output with head/tree/wtree/dirty + bracketed scope stays non-permanent at rounds>=2
    const bracketHoldReason = formatRejectedShipHoldsReason([
      { id: 'a-1', scope: 'ship_hold [critical] release', by: 'Owner', words: 'hold', ask: 'ship?', recorded_at: t1 },
    ], 'feat/x');
    expect(bracketHoldReason).not.toContain('[critical]');
    expect(sanitizeStopReason(bracketHoldReason)).toContain('[scope=<redacted>]');
    const formattedHoldCap = formatCapEscalationLines({
      branch: 'feat/x',
      rounds: 2,
      head: 'a'.repeat(40),
      tree: 'b'.repeat(40),
      wtree: 'b'.repeat(40),
      dirty: false,
      roundBrief: 'none',
      evidenceLine: 'REVIEW_EVIDENCE: none',
      preserved: 'none',
      unresolvedBlockers: [],
      reason: bracketHoldReason,
    })[0]!;
    expect(isPermanentStopLock({ source: 'stop', mark: 'stop', rounds: 2, reason: formattedHoldCap })).toBe(false);
    expect(isHardPermanentStopLock({ source: 'stop', mark: 'stop', rounds: 2, reason: formattedHoldCap })).toBe(false);
    expect(isReceiptStopPermanentWithLedger({ mark: 'stop', reason: formattedHoldCap, review_loop: { passes: 2, rounds: 2 } })).toBe(false);

    // 2. All 4 standing outcome state-matrix cells neither arm nor clear holds
    const standingStandalone = activeRejectedShipHolds([
      { id: 'st-1', scope: 'ship_hold', outcome: 'standing', by: 'Owner', words: 'standing rule', ask: 'rule?', recorded_at: t1 },
      { id: 'st-2', scope: 'ruled_note ship_hold', outcome: 'standing', by: 'Owner', words: 'standing rule', ask: 'rule?', recorded_at: t1 },
      { id: 'st-3', scope: 'unrelated_scope', outcome: 'standing', by: 'Owner', words: 'standing rule', ask: 'rule?', recorded_at: t1 },
      { id: 'st-4', scope: 'ship_hold', outcome: 'standing', by: 'Owner', words: 'standing rule', source: 'autoplan:run-1', ask: 'rule?', recorded_at: t1 },
    ], () => true);
    expect(standingStandalone).toEqual([]);
    const standingDoesNotClear = activeRejectedShipHolds([
      { id: 'h-1', scope: 'ship_hold', outcome: 'rejected', by: 'Owner', words: 'hold', ask: 'ship?', recorded_at: t1 },
      { id: 'st-1', scope: 'ship_hold', outcome: 'standing', by: 'Owner', words: 'standing', ask: 'rule?', recorded_at: t2 },
      { id: 'st-2', scope: 'ruled_note ship_hold', outcome: 'standing', by: 'Owner', words: 'standing', ask: 'rule?', recorded_at: t2 },
      { id: 'st-3', scope: 'unrelated_scope', outcome: 'standing', by: 'Owner', words: 'standing', ask: 'rule?', recorded_at: t2 },
      { id: 'st-4', scope: 'ship_hold', outcome: 'standing', by: 'Owner', words: 'standing', source: 'autoplan:run-1', ask: 'rule?', recorded_at: t2 },
    ], () => true);
    expect(standingDoesNotClear.map(h => h.id)).toEqual(['h-1']);

    // 3. unresolvedCapStopAt blocks on same-HEAD preserved cost/churn stops regardless of a clean round or trailing transient refusal
    const f = makeFixture('feat/p4-preserved-cap');
    const costReason = 'REVIEW_STOPPED: convergence stopped (stop_objective_cost_ceiling: objective_cost_ceiling_reached)';
    f.appendCleanReview(f.c1, 1, t2);
    f.writeLedger(
      [{ id: 'r1', round_kind: 'full', source: 'dispatch', pass_id: 'p1', head: f.c1.head, tree: f.c1.tree, wtree: f.c1.tree, started_at: t2, completed_at: t2, status: 'clean', blocking_open: [], evidence_paths: [] }],
      [
        { at: t1, head: f.c1.head, tree: f.c1.tree, cap: 2, rounds: 1, source: 'cap-refusal', reason: costReason, unresolved_blockers: [], evidence_paths: [] },
        { at: t2, head: f.c1.head, tree: f.c1.tree, cap: 2, rounds: 1, source: 'cap-refusal', reason: 'REVIEW_STOPPED: convergence stopped (stop_stale_revision: head_changed)', transient_refusal: true, unresolved_blockers: [], evidence_paths: [] },
      ],
    );
    const sameHeadBlocked = unresolvedCapStopAt(f.repo, f.env, { head: f.c1.head, tree: f.c1.tree, base: 'main' });
    expect(sameHeadBlocked.blocked).toBe(true);
    if (sameHeadBlocked.blocked) expect(sameHeadBlocked.reason).toContain('stop_objective_cost_ceiling');

    // 4. checkManifestGate blocks interrupted manifest with matching unconsumed start when same-HEAD preserved cost/churn stop exists
    const fm = makeFixture('feat/p4-manifest-preserved');
    const startTok = fm.runBin(REVIEW_LOG, ['--start', 'review']).out.trim();
    const mfOut = path.join(fm.state, 'mf-p1');
    fs.mkdirSync(mfOut, { recursive: true });
    const mfLedger = path.join(mfOut, 'review-ledger.jsonl');
    fs.writeFileSync(mfLedger, JSON.stringify({ event: 'rendered', reader: 'specialist-batched', tree: fm.c1.tree }) + '\n');
    const mfPath = path.join(mfOut, 'pass-manifest.json');
    fs.writeFileSync(mfPath, JSON.stringify({
      version: 2, pass: 'p1', base: 'main', diff_base: fm.git(['rev-parse', 'main']), next: 'full', out: mfOut, ledger: mfLedger,
      bound_head: fm.c1.head, bound_tree: fm.c1.tree, log_starts: { review: startTok },
      readers: [{ role: 'specialist-batched', state: 'sent' }],
    }));
    fm.writeLedger(
      [{ id: 'r1', round_kind: 'full', source: 'dispatch', pass_id: 'p1', out: mfOut, head: fm.c1.head, tree: fm.c1.tree, wtree: fm.c1.tree, started_at: t1, status: 'in_progress', blocking_open: [], evidence_paths: [] }],
      [{ at: t2, head: fm.c1.head, tree: fm.c1.tree, cap: 2, rounds: 1, source: 'cap-refusal', reason: costReason, unresolved_blockers: [], evidence_paths: [] }],
    );
    const mfGate = evaluateDispatchGate(fm.repo, fm.env, { kind: 'stage', manifestPath: mfPath, base: 'main', stage: 'specialists' });
    expect(mfGate?.allowed).toBe(false);
    expect(mfGate?.reason).toContain('stop_objective_cost_ceiling');

    // 5. cmdStop without --reason does NOT promote soft_stop_refusal / stop_retroactive_unlock_forbidden to permanent mark:stop, and does NOT resurrect a cleared hold reason
    const fsSoft = makeFixture('feat/p4-cmdstop-soft');
    fsSoft.appendCleanReview(fsSoft.c1, 1, t1);
    fsSoft.writeLedger(
      [{ id: 'r1', round_kind: 'full', source: 'dispatch', pass_id: 'p1', head: fsSoft.c1.head, tree: fsSoft.c1.tree, wtree: fsSoft.c1.tree, started_at: t1, completed_at: t1, status: 'clean', blocking_open: [], evidence_paths: [] }],
      [
        { at: t1, head: fsSoft.c1.head, tree: fsSoft.c1.tree, cap: 2, rounds: 1, source: 'cap-refusal', reason: 'explicit rejected shipping authorization hold active on branch=feat/p4-cmdstop-soft (a-1[scope=ship_hold]; outcome=rejected)', unresolved_blockers: [], evidence_paths: [] },
        { at: t2, head: fsSoft.c1.head, tree: fsSoft.c1.tree, cap: 2, rounds: 1, source: 'cap-refusal', soft_stop_refusal: true, reason: 'prior stop lock prohibits further review rounds (stop_retroactive_unlock_forbidden)', unresolved_blockers: [], evidence_paths: [] },
      ],
    );
    const softBody = path.join(fsSoft.root, 'soft-body.md');
    fs.writeFileSync(softBody, '## Summary\n\nSoft stop check.\n');
    const softStop = fsSoft.runBin(SHIP_RECEIPT, ['stop', '--body', softBody, '--run', 'soft-1', '--since', '2026-12-17T09:55:00.000Z']);
    expect(softStop.code, softStop.err).toBe(0);
    const softRun = receiptRuns(fs.readFileSync(softBody, 'utf8')).at(-1)!;
    expect(softRun.reason ?? '').not.toContain('stop_retroactive_unlock_forbidden');
    expect(softRun.reason ?? '').not.toContain('explicit rejected shipping authorization hold');
    expect(isHardPermanentStopLock({ source: 'stop', mark: 'stop', reason: softRun.reason, review_loop: softRun.review_loop })).toBe(false);

    // 6. Explicit env.GSTACK_PROJECT_SLUG differing from ambient process.env still enforces rejected ship holds
    const fSlug = makeFixture('feat/p4-slug-env');
    const slugEnv = { ...fSlug.env, GSTACK_PROJECT_SLUG: 'custom-explicit-slug' };
    const rejSlug = fSlug.runBin(APPROVALS, [
      'add', '--scope', 'ship_hold', '--outcome', 'rejected',
      '--by', 'Owner', '--ask', 'Hold?', '--words', 'hold custom slug',
    ], { env: slugEnv });
    expect(rejSlug.code, rejSlug.err).toBe(0);
    const prevAmbientSlug = process.env.GSTACK_PROJECT_SLUG;
    try {
      process.env.GSTACK_PROJECT_SLUG = 'different-ambient-slug';
      const holdsViaExplicitEnv = readActiveRejectedShipHolds(fSlug.repo, slugEnv, fSlug.branch);
      expect(holdsViaExplicitEnv.length).toBe(1);
      expect(holdsViaExplicitEnv[0]!.scope).toBe('ship_hold');
    } finally {
      if (prevAmbientSlug === undefined) delete process.env.GSTACK_PROJECT_SLUG;
      else process.env.GSTACK_PROJECT_SLUG = prevAmbientSlug;
    }

    // 7. Detached HEAD and explicit empty headRefName fail closed in gstack-ship-receipt write/result/carry/verify
    const fDet = makeFixture('feat/p4-detached-fail-closed');
    fDet.appendCleanReview(fDet.c1, 1, t1);
    const detReceiptPath = path.join(fDet.root, 'det-receipt.md');
    expect(fDet.writeCleanReceipt(fDet.c1, detReceiptPath, ['--pr', '77']).code).toBe(0);
    const detBody = fs.readFileSync(detReceiptPath, 'utf8');
    fDet.git(['checkout', '-q', '--detach', fDet.c1.head]);
    const detWritePath = path.join(fDet.root, 'det-write.md');
    const detWrite = fDet.writeCleanReceipt(fDet.c1, detWritePath, ['--pr', '77']);
    expect(detWrite.code).not.toBe(0);
    expect(detWrite.err).toMatch(/detached HEAD|MISSING_BRANCH_NAME/);
    const detHolds = readActiveRejectedShipHolds(fDet.repo, fDet.env, undefined, { requireResolvedBranch: true });
    expect(detHolds.map(h => h.id)).toEqual(['MISSING_BRANCH_NAME']);
    const fakeBinDet = path.join(fDet.root, 'fake-bin-det');
    fs.mkdirSync(fakeBinDet, { recursive: true });
    const ghEmptyBranch = path.join(fDet.root, 'gh-empty-branch.json');
    fs.writeFileSync(ghEmptyBranch, JSON.stringify({ body: detBody, headRefOid: fDet.c1.head, headRefName: '' }));
    fs.writeFileSync(path.join(fakeBinDet, 'gh'), '#!/bin/sh\ncat ' + JSON.stringify(ghEmptyBranch) + '\n', { mode: 0o755 });
    const detGhEnv = { ...fDet.env, PATH: fakeBinDet + ':' + (fDet.env.PATH ?? process.env.PATH ?? '') };
    const resEmpty = fDet.runBin(SHIP_RECEIPT, ['result', '--pr', '77'], { env: detGhEnv });
    expect(resEmpty.code).not.toBe(0);
    expect(resEmpty.out + resEmpty.err).toContain('MISSING_BRANCH_NAME');
    const carryEmpty = fDet.runBin(SHIP_RECEIPT, ['carry', '--pr', '77', '--base', 'main'], { env: detGhEnv });
    expect(carryEmpty.code).not.toBe(0);
    expect(carryEmpty.out + carryEmpty.err).toContain('MISSING_BRANCH_NAME');
    const verEmpty = fDet.runBin(SHIP_RECEIPT, ['verify', '--pr', '77'], { env: detGhEnv });
    expect(verEmpty.code).not.toBe(0);
    expect(verEmpty.out + verEmpty.err).toContain('MISSING_BRANCH_NAME');

    // 8. Legacy external_prior_stop_locked=true & external_prior_hard_stop_locked=undefined is NOT downgraded to false on PR body edit
    const fExt = makeFixture('feat/p4-ext-no-downgrade');
    fExt.writeLedger([], []);
    const rawExt = JSON.parse(fs.readFileSync(fExt.ledgerPath, 'utf8'));
    rawExt.external_prior_stop_locked = true;
    delete rawExt.external_prior_hard_stop_locked;
    fs.writeFileSync(fExt.ledgerPath, JSON.stringify(rawExt, null, 2));
    const dispRefused = recordDispatchedRound(fExt.repo, fExt.env, {
      out: path.join(fExt.state, 'ext-p1'),
      passId: 'p1',
      ledger: path.join(fExt.state, 'ext-p1', 'review-ledger.jsonl'),
      merged: path.join(fExt.state, 'ext-p1', 'merged.jsonl'),
      base: 'main',
      hosted: { authoritative: true, queried: true, prNumber: 90, hasStopLock: false, hasHardStopLock: false, prBody: '' },
    });
    expect(dispRefused.ok).toBe(false);
    const afterExt = JSON.parse(fs.readFileSync(fExt.ledgerPath, 'utf8'));
    expect(afterExt.external_prior_hard_stop_locked).not.toBe(false);
  }, 60_000);

  test('Pass 4 hardening: wave constituent holds enforced in pinAcceptance, standard land (releasing lock on TOCTOU), and wave publish resume', () => {
    const fx = trainFixture({ ...TRAIN_POLICY, min_gstack_version: '1.112.0.0', changelog_fragments: { dir: 'changelog.d' } });
    const prevStateRoot = process.env.GSTACK_STATE_ROOT;
    const prevApprovalsMirror = process.env.GSTACK_APPROVALS_MIRROR;
    const prevCapy = process.env.GSTACK_CAPY;
    const prevSlug = process.env.GSTACK_PROJECT_SLUG;
    const prevApprovalsDir = process.env.GSTACK_APPROVALS_DIR;
    try {
      const aHead = fragmentPr(fx, '10', '- #10 wave constituent\n');
      const bHead = fragmentPr(fx, '11', '- #11 wave constituent\n');
      const waveBranch = 'wave/wtest1';
      fx.repo.git('checkout', '-q', '-B', waveBranch, 'origin/main');
      fx.repo.git('merge', '-q', '--no-ff', '-m', 'merge #10', aHead);
      fx.repo.git('merge', '-q', '--no-ff', '-m', 'merge #11', bHead);
      const waveHead = fx.repo.git('rev-parse', 'HEAD');
      fx.repo.git('push', '-q', 'origin', waveHead + ':refs/heads/' + waveBranch);
      fx.repo.git('checkout', '-q', '--detach', 'origin/main');

      process.env.GSTACK_STATE_ROOT = fx.state;
      seedListedReview(fx.repo.work, {});
      process.env.GSTACK_APPROVALS_MIRROR = '0';
      process.env.GSTACK_CAPY = '0';
      delete process.env.GSTACK_PROJECT_SLUG;
      delete process.env.GSTACK_APPROVALS_DIR;

      const repoId = repoIdentity(fx.repo.work);
      persistQueueRecord(fx.repo.work, [{
        schema: 1,
        kind: 'wave',
        nonce: 'wtest1',
        repo_key: repoId.key,
        base: 'main',
        base_sha: fx.repo.git('rev-parse', 'origin/main'),
        area: 'core',
        branch: waveBranch,
        state: 'built',
        head: waveHead,
        constituents: [
          { pr: '10', head: aHead, area: 'core', merge_commit: waveHead },
          { pr: '11', head: bHead, area: 'core', merge_commit: waveHead },
        ],
        conflict: null,
        effects: [],
        created_at: '2026-12-17T10:00:00Z',
        updated_at: '2026-12-17T10:00:00Z',
      } as any], { remote: 'origin' });

      const holdEnv = { ...process.env, ...fx.repo.env, ...fx.env, GSTACK_APPROVALS_MIRROR: '0', GSTACK_CAPY: '0' };
      const addHold = runScriptSync(APPROVALS, [
        'add', '--branch', 'pr-10', '--scope', 'ship_hold', '--outcome', 'rejected',
        '--by', 'Owner', '--ask', 'Hold constituent?', '--words', 'hold constituent 10',
      ], { cwd: fx.repo.work, encoding: 'utf8', timeout: 30_000, env: holdEnv });
      expect(addHold.status, addHold.stderr).toBe(0);

      fx.write(d => {
        d.prs['20'] = {
          state: 'OPEN',
          baseRefName: 'main',
          headRefName: waveBranch,
          headRefOid: waveHead,
          isCrossRepository: false,
          title: 'Wave wtest1',
          body: '',
        };
      });

      const ghCtx = {
        repoRoot: fx.repo.work,
        base: 'main',
        remote: 'origin',
        gh: (args: string[]) => {
          const r = spawnSync('gh', args, { cwd: fx.repo.work, encoding: 'utf8', timeout: 30_000, env: { ...holdEnv, ...fx.env } });
          return { ok: r.status === 0, out: r.stdout ?? '', err: r.stderr ?? '' };
        },
      } as any;

      // 1. Shared helper catches held constituent #10 on wave/wtest1
      const waveHold = checkWaveConstituentHoldsForContext(ghCtx, waveBranch, 'origin', repoId.keys);
      expect(waveHold?.code).toBe('QUEUE_NOT_READY');
      expect(waveHold?.message).toContain('#10');
      expect(waveHold?.message).toContain('ship_hold');

      // 2. wave build --wave wtest1 (resume of state='built' -> publish()) refuses before pushing
      const pubResume = runTrainQueue(fx, ['wave', 'build', '--wave', 'wtest1'], { GSTACK_APPROVALS_MIRROR: '0', GSTACK_CAPY: '0' });
      expect(pubResume.status).not.toBe(0);
      expect(pubResume.out + pubResume.err).toContain('ship_hold');

      // 3. Standard land post-wait TOCTOU hold check refuses AND releases the repo-wide land lock
      wrapLand(fx);
      const journalDir = path.join(fx.repo.work, '.gstack', 'tmp', 'ship-queue', 'land');
      fs.mkdirSync(journalDir, { recursive: true });
      const baseSha = fx.repo.git('rev-parse', 'origin/main');
      fs.writeFileSync(path.join(journalDir, '11.json'), JSON.stringify({
        schema_version: 1, pr: '11', branch: 'pr-11', reviewed_pin: bHead,
        last_pushed_head: bHead, stamp_commit: bHead, stamp_tree: fx.repo.git('rev-parse', bHead + '^{tree}'),
        base_sha: baseSha, version: '1.2.4.0', date: '2026-12-17', restamps: 0, phase: 'pushed',
      }));
      let injectedHold = false;
      const toctouCtx = {
        repoRoot: fx.repo.work,
        base: 'main',
        remote: 'origin',
        gh: (args: string[]) => {
          // Inject rejected ship_hold on pr-11 AFTER land acquires lock and checks CI!
          if (!injectedHold && (args[0] === 'api' || (args[0] === 'pr' && args[1] === 'checks'))) {
            injectedHold = true;
            runScriptSync(APPROVALS, [
              'add', '--branch', 'pr-11', '--scope', 'ship_hold', '--outcome', 'rejected',
              '--by', 'Owner', '--ask', 'TOCTOU hold?', '--words', 'hold after CI green',
            ], { cwd: fx.repo.work, encoding: 'utf8', timeout: 30_000, env: holdEnv });
          }
          const r = spawnSync('gh', args, { cwd: fx.repo.work, encoding: 'utf8', timeout: 30_000, env: { ...holdEnv, ...fx.env } });
          return { ok: r.status === 0, out: r.stdout ?? '', err: r.stderr ?? '' };
        },
      } as any;
      const toctouRes = land(toctouCtx, { pr: '11' });
      expect(injectedHold, JSON.stringify(toctouRes)).toBe(true);
      expect(toctouRes.ok).toBe(false);
      expect(toctouRes.failure?.message).toContain('ship_hold');
      expect(['absent', 'released']).toContain(readLock(fx.repo.work, 'origin').state);
    } finally {
      if (prevStateRoot === undefined) delete process.env.GSTACK_STATE_ROOT; else process.env.GSTACK_STATE_ROOT = prevStateRoot;
      if (prevApprovalsMirror === undefined) delete process.env.GSTACK_APPROVALS_MIRROR; else process.env.GSTACK_APPROVALS_MIRROR = prevApprovalsMirror;
      if (prevCapy === undefined) delete process.env.GSTACK_CAPY; else process.env.GSTACK_CAPY = prevCapy;
      if (prevSlug === undefined) delete process.env.GSTACK_PROJECT_SLUG; else process.env.GSTACK_PROJECT_SLUG = prevSlug;
      if (prevApprovalsDir === undefined) delete process.env.GSTACK_APPROVALS_DIR; else process.env.GSTACK_APPROVALS_DIR = prevApprovalsDir;
      cleanupRestamp(fx.repo);
    }
  }, 60_000);

  test('activeRejectedShipHolds pending matrix, corrupt approval JSONL fail-closed, and receipt write --branch rejection', () => {
    const baseRow = (id: string, recorded_at: string, extra: { outcome?: string; pending?: string } = {}) => ({
      id,
      scope: 'ship_hold',
      by: 'Owner',
      ask: 'Ship this branch?',
      words: 'decision',
      recorded_at,
      outcome: extra.outcome ?? '',
      ...(extra.pending !== undefined ? { pending: extra.pending } : {}),
    });
    const nonAgent = () => true;

    // Pending state-matrix cells (all 4 outcome='pending' transitions + standing/re-rejection):
    // (a) pending alone across all four scope/source classes does not activate a rejected hold
    expect(activeRejectedShipHolds([
      baseRow('a-pend-ship', '2026-12-17T01:00:00Z', { outcome: 'pending' }),
      { ...baseRow('a-pend-auto', '2026-12-17T01:01:00Z', { outcome: 'pending' }), source: 'autoplan:run-1' },
      { ...baseRow('a-pend-excl', '2026-12-17T01:02:00Z', { outcome: 'pending' }), scope: 'read_only_review abc123' },
      { ...baseRow('a-pend-unrel', '2026-12-17T01:03:00Z', { outcome: 'pending' }), scope: 'spend_cap' },
    ], nonAgent)).toEqual([]);
    // (b) rejected -> pending preserves the active rejected hold
    expect(activeRejectedShipHolds([
      baseRow('a-rej-1', '2026-12-17T01:00:00Z', { outcome: 'rejected' }),
      baseRow('a-pend-2', '2026-12-17T02:00:00Z', { outcome: 'pending' }),
    ], nonAgent).map(h => h.id)).toEqual(['a-rej-1']);
    // (c) rejected -> approved -> pending stays cleared
    expect(activeRejectedShipHolds([
      baseRow('a-rej-1', '2026-12-17T01:00:00Z', { outcome: 'rejected' }),
      baseRow('a-app-1', '2026-12-17T02:00:00Z', { outcome: 'approved' }),
      baseRow('a-pend-3', '2026-12-17T03:00:00Z', { outcome: 'pending' }),
    ], nonAgent)).toEqual([]);
    // (d) pending -> rejected activates the rejected hold
    expect(activeRejectedShipHolds([
      baseRow('a-pend-1', '2026-12-17T01:00:00Z', { outcome: 'pending' }),
      baseRow('a-rej-2', '2026-12-17T02:00:00Z', { outcome: 'rejected' }),
    ], nonAgent).map(h => h.id)).toEqual(['a-rej-2']);
    // (e) rejected -> approved -> re-rejected reactivates the latest rejected hold
    expect(activeRejectedShipHolds([
      baseRow('a-rej-1', '2026-12-17T01:00:00Z', { outcome: 'rejected' }),
      baseRow('a-app-1', '2026-12-17T02:00:00Z', { outcome: 'approved' }),
      baseRow('a-rej-2', '2026-12-17T03:00:00Z', { outcome: 'rejected' }),
    ], nonAgent).map(h => h.id)).toEqual(['a-rej-2']);
    // (f) standing or undefined outcome cannot clear an active rejected hold
    expect(activeRejectedShipHolds([
      baseRow('a-rej-1', '2026-12-17T01:00:00Z', { outcome: 'rejected' }),
      baseRow('a-stand', '2026-12-17T02:00:00Z', { outcome: 'standing' }),
      { ...baseRow('a-undef', '2026-12-17T02:30:00Z'), outcome: undefined as unknown as string },
    ], nonAgent).map(h => h.id)).toEqual(['a-rej-1']);
    // (e) unparseable timestamp on rejected row cannot be cleared by later valid approved row
    expect(activeRejectedShipHolds([
      baseRow('a-bad-ts', 'not-a-timestamp', { outcome: 'rejected' }),
      baseRow('a-app-2', '2026-12-17T05:00:00Z', { outcome: 'approved' }),
    ], nonAgent).map(h => h.id)).toEqual(['a-bad-ts']);

    // Corrupt / torn JSONL in approval store fails closed with APPROVAL_RECORD_UNREADABLE
    const fx = makeFixture('feature/corrupt-approvals');
    const rec = fx.runBin(APPROVALS, [
      'add', '--scope', 'ship_hold', '--outcome', 'approved',
      '--by', 'Owner', '--ask', 'Clear?', '--words', 'approved',
    ]);
    expect(rec.code, rec.err).toBe(0);
    const appDir = path.join(fx.projDir, 'approvals');
    const jsonlFiles = fs.readdirSync(appDir).filter(f => f.endsWith('.jsonl'));
    expect(jsonlFiles.length).toBeGreaterThan(0);
    const jsonlPath = path.join(appDir, jsonlFiles[0]!);
    const cleanJsonl = fs.readFileSync(jsonlPath, 'utf8');
    fs.writeFileSync(jsonlPath, cleanJsonl + '{"id":"torn-line"');

    const tornHolds = readActiveRejectedShipHolds(fx.repo, fx.env, fx.branch, { requireBranch: true });
    expect(tornHolds.length).toBe(1);
    expect(tornHolds[0]!.id).toBe('APPROVAL_RECORD_UNREADABLE');
    const tornStop = unresolvedCapStopAt(fx.repo, fx.env, { branch: fx.branch, requireBranch: true, head: fx.c1.head });
    expect(tornStop.blocked).toBe(true);
    if (tornStop.blocked) expect(tornStop.reason).toContain('APPROVAL_RECORD_UNREADABLE');

    // Malformed row (missing id) also fails closed
    fs.writeFileSync(jsonlPath, cleanJsonl + JSON.stringify({ schema_version: 1, id: '' }) + '\n');
    const malformedHolds = readActiveRejectedShipHolds(fx.repo, fx.env, fx.branch, { requireBranch: true });
    expect(malformedHolds.length).toBe(1);
    expect(malformedHolds[0]!.id).toBe('APPROVAL_RECORD_UNREADABLE');

    // Restore valid JSONL, add rejected ship_hold, and prove receipt write rejects --branch override
    fs.writeFileSync(jsonlPath, cleanJsonl);
    const holdAdd = fx.runBin(APPROVALS, [
      'add', '--scope', 'ship_hold', '--outcome', 'rejected',
      '--by', 'Owner', '--ask', 'Hold?', '--words', 'hold this branch',
    ]);
    expect(holdAdd.code, holdAdd.err).toBe(0);

    const bodyFile = path.join(fx.root, 'body.md');
    fs.writeFileSync(bodyFile, '# PR\n');
    const spoofed = fx.runBin(SHIP_RECEIPT, [
      'write', '--branch', 'other-unheld-branch', '--body', bodyFile, '--base', 'main', '--head', fx.c1.head,
    ]);
    expect(spoofed.code).toBe(3);
    expect(spoofed.err).toContain('RECEIPT_INVALID');
    expect(spoofed.err).toContain('--branch override is not permitted on write');

    const directWrite = fx.runBin(SHIP_RECEIPT, [
      'write', '--body', bodyFile, '--base', 'main', '--head', fx.c1.head,
    ]);
    expect(directWrite.code).toBe(3);
    expect(directWrite.err).toContain('RECEIPT_BLOCKER_OPEN');
    expect(directWrite.err).toContain('ship_hold');
  }, 60_000);

  test('evaluateDispatchGate blocks nextStep=done on hard/preserved stops and matches unchanged-tree preserved stops with the next review & receipt', () => {
    const fx = makeFixture('feature/done-and-tree-parity');
    fx.writeLedger(
      [{
        id: 'p1', round_kind: 'full', head: fx.c1.head, tree: fx.c1.tree, wtree: fx.c1.tree,
        started_at: '2026-12-17T01:00:00Z', completed_at: '2026-12-17T01:01:00Z',
        status: 'clean', blocking_open: [], evidence_paths: [], source: 'dispatch',
      }],
      [{
        at: '2026-12-17T01:02:00Z', head: fx.c1.head, tree: fx.c1.tree, wtree: fx.c1.tree,
        rounds: 1, cap: 2, reason: 'stop_churning: repeated churn on c1',
        unresolved_blockers: [], evidence_paths: [], source: 'cap-refusal', soft_stop_refusal: true,
      }],
    );

    // nextStep='done' MUST be blocked at c1
    const doneAtC1 = evaluateDispatchGate(fx.repo, fx.env, { kind: 'plan', nextStep: 'done', base: 'main' });
    expect(doneAtC1?.allowed).toBe(false);
    expect(doneAtC1?.reason).toContain('stop_churning');

    // Empty commit (unchanged tree: head2 !== c1, tree2 === tree1) MUST stay blocked across dispatch, the next review, and receipt
    fx.git(['commit', '--allow-empty', '-m', 'empty amend without tree change']);
    const c1Empty = fx.git(['rev-parse', 'HEAD']);
    const treeEmpty = fx.git(['rev-parse', 'HEAD^{tree}']);
    expect(c1Empty).not.toBe(fx.c1.head);
    expect(treeEmpty).toBe(fx.c1.tree);

    const doneAtEmpty = evaluateDispatchGate(fx.repo, fx.env, { kind: 'pass', nextStep: 'done', base: 'main' });
    expect(doneAtEmpty?.allowed).toBe(false);
    expect(doneAtEmpty?.reason).toContain('stop_churning');

    const fullAtEmpty = evaluateDispatchGate(fx.repo, fx.env, { kind: 'plan', nextStep: 'full', base: 'main' });
    expect(fullAtEmpty?.allowed).toBe(false);
    expect(fullAtEmpty?.reason).toContain('stop_churning');

    const receiptEmpty = unresolvedCapStopAt(fx.repo, fx.env, { head: c1Empty, tree: treeEmpty, base: 'main' });
    expect(receiptEmpty.blocked).toBe(true);
    if (receiptEmpty.blocked) expect(receiptEmpty.reason).toContain('stop_churning');

    // Real tree-changing commit c2 unblocks preserved stop across all 3 surfaces
    const c2 = fx.commit('src.ts', 'export const v = 2;\n', 'real fix changing tree');
    expect(c2.tree).not.toBe(fx.c1.tree);

    const doneAtC2 = evaluateDispatchGate(fx.repo, fx.env, { kind: 'plan', nextStep: 'done', base: 'main' });
    expect(doneAtC2?.allowed).toBe(true);
    expect(unresolvedCapStopAt(fx.repo, fx.env, { head: c2.head, tree: c2.tree, base: 'main' }).blocked).toBe(false);

    // Hard permanent stop lock (stop_anti_hindsight_violation) MUST block nextStep='done' even on fresh c3
    fx.writeLedger(
      [{
        id: 'p1', round_kind: 'full', head: fx.c1.head, tree: fx.c1.tree, wtree: fx.c1.tree,
        started_at: '2026-12-17T01:00:00Z', completed_at: '2026-12-17T01:01:00Z',
        status: 'clean', blocking_open: [], evidence_paths: [], source: 'dispatch',
      }],
      [{
        at: '2026-12-17T01:05:00Z', head: c2.head, tree: c2.tree, wtree: c2.tree,
        rounds: 1, cap: 2, reason: 'stop_anti_hindsight_violation: tamper detected',
        unresolved_blockers: [], evidence_paths: [], source: 'stop',
      }],
    );
    fx.commit('src.ts', 'export const v = 3;\n', 'post-tamper commit');
    const doneAfterHard = evaluateDispatchGate(fx.repo, fx.env, { kind: 'plan', nextStep: 'done', base: 'main' });
    expect(doneAfterHard?.allowed).toBe(false);
    expect(doneAfterHard?.reason).toContain('stop_retroactive_unlock_forbidden');
  }, 60_000);

  test('downstream queue/land/train/receipt enforce PR-body permanent stops, wave holds, HELD wavePlan, retry hint, and release waiting locks', async () => {
    const fx = trainFixture({ ...TRAIN_POLICY, release_tool: null, release_outputs: [], min_gstack_version: '1.112.0.0', changelog_fragments: { dir: 'changelog.d' } });
    const prevStateRoot = process.env.GSTACK_STATE_ROOT;
    const prevApprovalsMirror = process.env.GSTACK_APPROVALS_MIRROR;
    const prevCapy = process.env.GSTACK_CAPY;
    const prevSlug = process.env.GSTACK_PROJECT_SLUG;
    const prevApprovalsDir = process.env.GSTACK_APPROVALS_DIR;
    try {
      const aHead = fragmentPr(fx, '20', '- #20 test\n');
      const bHead = fragmentPr(fx, '21', '- #21 test\n');

      const holdEnv: Record<string, string> = {
        ...process.env as Record<string, string>,
        ...fx.repo.env,
        ...fx.env,
        GSTACK_STATE_ROOT: fx.state,
        GSTACK_APPROVALS_MIRROR: '0',
        GSTACK_CAPY: '0',
      };
      delete holdEnv.GSTACK_PROJECT_SLUG;
      delete holdEnv.GSTACK_APPROVALS_DIR;
      process.env.GSTACK_STATE_ROOT = fx.state;
      seedListedReview(fx.repo.work, {});
      process.env.GSTACK_APPROVALS_MIRROR = '0';
      process.env.GSTACK_CAPY = '0';
      delete process.env.GSTACK_PROJECT_SLUG;
      delete process.env.GSTACK_APPROVALS_DIR;

      const makeCtx = (extraGh?: (args: string[]) => { ok: boolean; out: string; err: string } | null) => ({
        repoRoot: fx.repo.work,
        base: 'main',
        remote: 'origin',
        gh: (args: string[]) => {
          if (extraGh) {
            const ov = extraGh(args);
            if (ov) return ov;
          }
          const r = spawnSync('gh', args, { cwd: fx.repo.work, encoding: 'utf8', timeout: 30_000, env: holdEnv });
          return { ok: r.status === 0, out: r.stdout ?? '', err: r.stderr ?? '' };
        },
      } as any);

      // 1. PR-body permanent stop (mark: 'stop' with stop_anti_hindsight_violation) blocks pinAcceptance, landDirect, receipt result & same-head carry
      const pr20BodyOrig = JSON.parse(makeCtx().gh(['pr', 'view', '20', '--json', 'body']).out).body as string;
      const stopRun = '```gstack-receipt-runs\n' + JSON.stringify({
        run: 'stop-body-run-1',
        head: aHead,
        mark: 'stop',
        reason: 'stop_anti_hindsight_violation: tamper in hosted PR history',
      }) + '\n```';
      const pr20BodyWithStop = pr20BodyOrig.replace(
        /(```gstack-ship-receipt[\s\S]*?\n```)/,
        '$1\n\n' + stopRun,
      );

      const pinRes = pinAcceptance(makeCtx(), { body: pr20BodyWithStop, headRefName: 'pr-20' }, '20', aHead, []);
      expect(pinRes.failure?.code).toBe('QUEUE_NOT_READY');
      expect(pinRes.failure?.message).toContain('stop_retroactive_unlock_forbidden');

      const tmpBody = path.join(fx.repo.work, '.gstack', 'tmp', 'pr20-stop-body.md');
      fs.mkdirSync(path.dirname(tmpBody), { recursive: true });
      fs.writeFileSync(tmpBody, pr20BodyWithStop);
      const prevBranch = fx.repo.git('branch', '--show-current');
      fx.repo.git('checkout', '-q', 'pr-20');
      const resStopped = runScriptSync(SHIP_RECEIPT, ['result', '--body', tmpBody, '--head', aHead], {
        cwd: fx.repo.work, encoding: 'utf8', timeout: 30_000, env: holdEnv,
      });
      expect(resStopped.status).toBe(3);
      expect(resStopped.stderr + resStopped.stdout).toContain('stop_retroactive_unlock_forbidden');
      const carryStopped = runScriptSync(SHIP_RECEIPT, ['carry', '--body', tmpBody], {
        cwd: fx.repo.work, encoding: 'utf8', timeout: 30_000, env: holdEnv,
      });
      expect(carryStopped.status).toBe(3);
      expect(carryStopped.stderr + carryStopped.stdout).toContain('stop_retroactive_unlock_forbidden');
      fx.repo.git('checkout', '-q', prevBranch || 'main');

      // Direct-merge policy: landDirect enforces BOTH PR-body permanent stop AND active ship_hold
      const directFx = trainFixture({ ...TRAIN_POLICY, merge: 'direct', min_gstack_version: '1.112.0.0', changelog_fragments: { dir: 'changelog.d' } } as any);
      try {
        const dHead = fragmentPr(directFx, '30', '- #30 direct test\n');
        const directEnv: Record<string, string> = {
          ...process.env as Record<string, string>,
          ...directFx.repo.env,
          ...directFx.env,
          GSTACK_STATE_ROOT: directFx.state,
          GSTACK_APPROVALS_MIRROR: '0',
          GSTACK_CAPY: '0',
        };
        delete directEnv.GSTACK_PROJECT_SLUG;
        delete directEnv.GSTACK_APPROVALS_DIR;
        process.env.GSTACK_STATE_ROOT = directFx.state;
        seedListedReview(directFx.repo.work, {});
        const dCtx = (extraGh?: (args: string[]) => { ok: boolean; out: string; err: string } | null) => ({
          repoRoot: directFx.repo.work,
          base: 'main',
          remote: 'origin',
          gh: (args: string[]) => {
            if (extraGh) { const ov = extraGh(args); if (ov) return ov; }
            const r = spawnSync('gh', args, { cwd: directFx.repo.work, encoding: 'utf8', timeout: 30_000, env: directEnv });
            return { ok: r.status === 0, out: r.stdout ?? '', err: r.stderr ?? '' };
          },
        } as any);
        const dBodyOrig = JSON.parse(dCtx().gh(['pr', 'view', '30', '--json', 'body']).out).body as string;
        const dBodyWithStop = dBodyOrig.replace(
          /(```gstack-ship-receipt[\s\S]*?\n```)/,
          '$1\n\n```gstack-receipt-runs\n' + JSON.stringify({
            run: 'stop-direct-1', head: dHead, mark: 'stop',
            reason: 'stop_anti_hindsight_violation: tamper in hosted PR history',
          }) + '\n```',
        );
        const directStopRes = landDirect(dCtx(args => {
          if (args[0] === 'pr' && args[1] === 'view' && args[2] === '30') {
            const baseView = JSON.parse(spawnSync('gh', args, { cwd: directFx.repo.work, encoding: 'utf8', timeout: 30_000, env: directEnv }).stdout);
            return { ok: true, out: JSON.stringify({ ...baseView, body: dBodyWithStop }), err: '' };
          }
          return null;
        }), { pr: '30', pin: dHead, dryRun: true });
        expect(directStopRes.ok).toBe(false);
        expect(directStopRes.failure?.code).toBe('QUEUE_NOT_READY');
        expect(directStopRes.failure?.message).toContain('stop_retroactive_unlock_forbidden');

        const addDirectHold = runScriptSync(APPROVALS, [
          'add', '--branch', 'pr-30', '--scope', 'ship_hold', '--outcome', 'rejected',
          '--by', 'Owner', '--ask', 'Hold #30?', '--words', 'hold direct PR',
        ], { cwd: directFx.repo.work, encoding: 'utf8', timeout: 30_000, env: directEnv });
        expect(addDirectHold.status, addDirectHold.stderr).toBe(0);
        const directHoldRes = landDirect(dCtx(), { pr: '30', pin: dHead, dryRun: true });
        expect(directHoldRes.ok).toBe(false);
        expect(directHoldRes.failure?.code).toBe('QUEUE_NOT_READY');
        expect(directHoldRes.failure?.message).toContain('ship_hold');
      } finally {
        process.env.GSTACK_STATE_ROOT = fx.state;
        seedListedReview(fx.repo.work, {});
        cleanupRestamp(directFx.repo);
      }

      // 2. Active ship_hold on pr-20 -> wavePlan emits HELD: #20; pinAcceptance refuses wave branch with held constituent; publish() suggests retry (not --drop) on QUEUE_PROOF_MISSING
      const addHold20 = runScriptSync(APPROVALS, [
        'add', '--branch', 'pr-20', '--scope', 'ship_hold', '--outcome', 'rejected',
        '--by', 'Owner', '--ask', 'Hold #20?', '--words', 'hold pr-20',
      ], { cwd: fx.repo.work, encoding: 'utf8', timeout: 30_000, env: holdEnv });
      expect(addHold20.status, addHold20.stderr).toBe(0);

      const planOut = wavePlan(makeCtx(), { trigger: 1, min: 1, max: 4 });
      expect(planOut.lines.some(l => l.startsWith('HELD: #20 ') && l.includes('ship_hold'))).toBe(true);

      const repoId = repoIdentity(fx.repo.work);
      const waveBranch = 'wave/wtest2';
      persistQueueRecord(fx.repo.work, [{
        schema: 1, kind: 'wave', repo_key: repoId.key, nonce: 'wtest2', base: 'main',
        base_sha: fx.repo.git('rev-parse', 'origin/main'), area: 'core', branch: waveBranch,
        head: bHead, state: 'built', conflict: null, effects: [],
        constituents: [
          { pr: '20', head: aHead, area: 'core', merge_commit: bHead },
          { pr: '21', head: bHead, area: 'core', merge_commit: bHead },
        ],
        created_at: '2026-12-17T00:00:00Z', updated_at: '2026-12-17T00:00:00Z',
      } as any], { remote: 'origin' });

      seedListedReview(fx.repo.work, {}, [waveBranch]);
      const wavePinRes = pinAcceptance(makeCtx(), { body: JSON.parse(makeCtx().gh(['pr', 'view', '21', '--json', 'body']).out).body, headRefName: waveBranch }, '21', bHead, []);
      expect(wavePinRes.failure?.code).toBe('QUEUE_NOT_READY');
      expect(wavePinRes.failure?.message).toContain('wave wtest2: #20');

      const transientPub = waveBuild(makeCtx(args => {
        if (args[0] === 'pr' && args[1] === 'view' && args[2] === '20') {
          return { ok: false, out: '', err: 'simulated network timeout' };
        }
        return null;
      }), { wave: 'wtest2', dryRun: false, min: 1, max: 4 });
      expect(transientPub.status).toBe('refused');
      expect(transientPub.failure?.code).toBe('QUEUE_PROOF_MISSING');
      expect(transientPub.next).toContain('wave build --wave wtest2');
      expect(transientPub.next).not.toContain('--drop');

      // 3. Standalone land pre-lock refusal releases an owned waiting land lock instead of deadlocking
      wrapLand(fx);
      const journalRel = '.gstack/tmp/ship-queue/land/20.json';
      const curLock = readLock(fx.repo.work, 'origin');
      expect(writeLock(fx.repo.work, curLock.sha, {
        pr: '20', holder: 'prev:1', started_at: '2026-12-17T00:00:00Z', phase: 'waiting', journal: journalRel,
      }, 'origin').ok).toBe(true);
      expect(readLock(fx.repo.work, 'origin').state).toBe('held');
      const preLockLand = land(makeCtx(), { pr: '20' });
      expect(preLockLand.ok).toBe(false);
      expect(preLockLand.failure?.message).toContain('ship_hold');
      expect(readLock(fx.repo.work, 'origin').state).toBe('released');

      // 4. trainLand resuming a waiting lock when a slot branch now has a ship_hold releases the lock cleanly
      const cHead = fragmentPr(fx, '22', '- #22 train lock test\n');
      fx.write(d => { d.rules['evals.yml'] = GREEN_GATE; });
      const tb = runTrainQueue(fx, ['train', 'build', '--prs', '22@' + cHead]);
      expect(tb.status, tb.out + tb.err).toBe(0);
      const nonce = nonceOf(tb.out);
      const tv = runTrainQueue(fx, ['train', 'verdict', '--train', nonce]);
      expect(tv.status, tv.out + tv.err).toBe(0);
      const addHold22 = runScriptSync(APPROVALS, [
        'add', '--branch', 'pr-22', '--scope', 'ship_hold', '--outcome', 'rejected',
        '--by', 'Owner', '--ask', 'Hold #22?', '--words', 'hold pr-22 during wait',
      ], { cwd: fx.repo.work, encoding: 'utf8', timeout: 30_000, env: holdEnv });
      expect(addHold22.status, addHold22.stderr).toBe(0);
      const lockBeforeTrain = readLock(fx.repo.work, 'origin');
      expect(writeLock(fx.repo.work, lockBeforeTrain.sha, {
        pr: '22', train: nonce, slot: 1, holder: 'prev-train:1',
        started_at: '2026-12-17T00:00:00Z', phase: 'waiting', journal: 'train/' + nonce + '/slot-1',
      }, 'origin').ok).toBe(true);
      expect(readLock(fx.repo.work, 'origin').state).toBe('held');
      const trainRes = await trainLand(makeCtx(), { train: nonce, pr: '22' });
      expect(trainRes.status).toBe('refused');
      expect(trainRes.failure?.message).toContain('ship_hold');
      expect(readLock(fx.repo.work, 'origin').state).toBe('released');
    } finally {
      if (prevStateRoot === undefined) delete process.env.GSTACK_STATE_ROOT; else process.env.GSTACK_STATE_ROOT = prevStateRoot;
      if (prevApprovalsMirror === undefined) delete process.env.GSTACK_APPROVALS_MIRROR; else process.env.GSTACK_APPROVALS_MIRROR = prevApprovalsMirror;
      if (prevCapy === undefined) delete process.env.GSTACK_CAPY; else process.env.GSTACK_CAPY = prevCapy;
      if (prevSlug === undefined) delete process.env.GSTACK_PROJECT_SLUG; else process.env.GSTACK_PROJECT_SLUG = prevSlug;
      if (prevApprovalsDir === undefined) delete process.env.GSTACK_APPROVALS_DIR; else process.env.GSTACK_APPROVALS_DIR = prevApprovalsDir;
      cleanupRestamp(fx.repo);
    }
  }, 60_000);

  test('approval store probePath, v2+ tolerance, cross-store id isolation, cmdCarry from-stop, cmdStop tree parity, and cmdVerify --root', () => {
    const fx = makeFixture('feature/p6-store-and-receipt');
    const rec = fx.runBin(APPROVALS, [
      'add', '--scope', 'ship_hold', '--outcome', 'approved',
      '--by', 'Owner', '--ask', 'Init?', '--words', 'approved',
    ]);
    expect(rec.code, rec.err).toBe(0);
    const appDir = path.join(fx.projDir, 'approvals');
    const jsonlFile = fs.readdirSync(appDir).find(f => f.endsWith('.jsonl'))!;
    const jsonlPath = path.join(appDir, jsonlFile);
    const validLine = fs.readFileSync(jsonlPath, 'utf8');

    // 1. Future schema_version=2 row is forward-compatible and does not block the branch
    fs.writeFileSync(jsonlPath, validLine + JSON.stringify({ schema_version: 2, id: 'a-v2', future_field: true }) + '\n');
    expect(readActiveRejectedShipHolds(fx.repo, fx.env, fx.branch, { requireBranch: true })).toEqual([]);

    // 2. Non-canonical outcome ('REJECTED') on schema_version=1 fails closed with APPROVAL_RECORD_UNREADABLE
    fs.writeFileSync(jsonlPath, JSON.stringify({ schema_version: 1, id: 'a-bad', scope: 'ship_hold', outcome: 'REJECTED', recorded_at: '2026-12-17T00:00:00Z', by: 'Owner', ask: 'a', words: 'w' }) + '\n');
    const badOut = readActiveRejectedShipHolds(fx.repo, fx.env, fx.branch, { requireBranch: true });
    expect(badOut.length).toBe(1);
    expect(badOut[0]!.id).toBe('APPROVAL_RECORD_UNREADABLE');

    // 3. Dangling symlink in approval store fails closed instead of silently returning []
    fs.rmSync(jsonlPath, { force: true });
    fs.symlinkSync(path.join(fx.root, 'missing-target.jsonl'), jsonlPath);
    const dangling = readActiveRejectedShipHolds(fx.repo, fx.env, fx.branch, { requireBranch: true });
    expect(dangling.length).toBe(1);
    expect(dangling[0]!.id).toBe('APPROVAL_RECORD_UNREADABLE');
    fs.rmSync(jsonlPath, { force: true });

    // 4. Local non-rejected row sharing id with mirrored rejected ship_hold cannot mask the mirrored hold
    const mirrorDir = path.join(fx.root, 'mirror-approvals');
    const mirrorSlugDir = path.join(mirrorDir, fx.slug);
    fs.mkdirSync(mirrorSlugDir, { recursive: true });
    const sharedId = 'a-shared-id-1';
    fs.writeFileSync(path.join(mirrorSlugDir, jsonlFile), JSON.stringify({
      schema_version: 1, id: sharedId, date: '2026-12-17', scope: 'ship_hold', outcome: 'rejected',
      by: 'Owner', ask: 'Hold?', words: 'hold this PR', pending: 'none', source: 'manual', branch: fx.branch, recorded_at: '2026-12-17T01:00:00Z',
    }) + '\n');
    fs.writeFileSync(jsonlPath, JSON.stringify({
      schema_version: 1, id: sharedId, date: '2026-12-17', scope: 'unrelated_note', outcome: 'pending',
      by: 'Owner', ask: 'Note?', words: 'pending note', pending: 'none', source: 'manual', branch: fx.branch, recorded_at: '2026-12-17T02:00:00Z',
    }) + '\n');
    const envWithMirror = { ...fx.env, GSTACK_APPROVALS_DIR: mirrorDir, GSTACK_APPROVALS_MIRROR: '1', GSTACK_CAPY: '1' };
    const crossHolds = readActiveRejectedShipHolds(fx.repo, envWithMirror, fx.branch, { requireBranch: true });
    expect(crossHolds.map(h => h.id)).toEqual([sharedId]);
    fs.rmSync(jsonlPath, { force: true });
    fs.rmSync(mirrorDir, { recursive: true, force: true });

    // 5. cmdCarry (from !== head) blocks carrying receipt past a preserved stop on from, cmdStop matches empty commit by tree, and cmdVerify --root enforces body stop from outside repo
    const t1 = '2026-12-17T09:00:00Z';
    fx.appendCleanReview(fx.c1, 1, t1);
    const receiptBody = path.join(fx.root, 'carry-body.md');
    expect(fx.writeCleanReceipt(fx.c1, receiptBody).code).toBe(0);
    fx.writeLedger(
      [{ id: 'p1', round_kind: 'full', head: fx.c1.head, tree: fx.c1.tree, wtree: fx.c1.tree, started_at: t1, completed_at: t1, status: 'clean', blocking_open: [], evidence_paths: [], source: 'dispatch' }],
      [{ at: '2026-12-17T09:05:00Z', head: fx.c1.head, tree: fx.c1.tree, wtree: fx.c1.tree, rounds: 1, cap: 2, reason: 'stop_churning: repeated churn on from head', unresolved_blockers: [], evidence_paths: [], source: 'cap-refusal', soft_stop_refusal: true }],
    );
    // Empty commit preserves tree -> cmdStop still propagates stop_churning
    fx.git(['commit', '--allow-empty', '-m', 'empty amend']);
    const stopBody = path.join(fx.root, 'stop-empty.md');
    fs.writeFileSync(stopBody, '# PR\n');
    const stopEmptyRes = fx.runBin(SHIP_RECEIPT, ['stop', '--body', stopBody, '--run', 'r-empty', '--since', '2026-12-17T08:55:00Z']);
    expect(stopEmptyRes.code, stopEmptyRes.err).toBe(0);
    expect(receiptRuns(fs.readFileSync(stopBody, 'utf8')).at(-1)?.reason).toContain('stop_churning');

    // Non-product test-only commit advances head/tree -> cmdCarry MUST still refuse because from head has preserved stop
    fx.git(['update-ref', 'refs/remotes/origin/main', 'main']);
    fx.commit('test/non-product.test.ts', 'export const ok = true;\n', 'test-only change');
    const carryRes = fx.runBin(SHIP_RECEIPT, ['carry', '--body', receiptBody, '--dry-run']);
    expect(carryRes.code).toBe(3);
    expect(carryRes.err).toContain('RECEIPT_CARRY_REFUSED');
    expect(carryRes.err).toContain('stop_churning');

    // cmdVerify invoked from outside the repo with --root honors PR-body permanent stop
    const origText = fs.readFileSync(receiptBody, 'utf8');
    const stoppedVerifyBody = path.join(fx.root, 'verify-stopped.md');
    fs.writeFileSync(stoppedVerifyBody, origText.replace(
      /(```gstack-ship-receipt[\s\S]*?\n```)/,
      '$1\n\n```gstack-receipt-runs\n' + JSON.stringify({ run: 'perm-1', head: fx.c1.head, mark: 'stop', reason: 'stop_anti_hindsight_violation: tamper' }) + '\n```',
    ));
    const outsideVerify = runScriptSync(SHIP_RECEIPT, ['verify', '--root', fx.repo, '--body', stoppedVerifyBody], {
      cwd: os.tmpdir(), encoding: 'utf8', timeout: 30_000, env: fx.env,
    });
    expect(outsideVerify.status).not.toBe(0);
    expect(outsideVerify.stderr + outsideVerify.stdout).toContain('stop_retroactive_unlock_forbidden');
  }, 60_000);

  test('wave head-mismatch fails closed, land & landDirect re-fetch PR body pre-merge TOCTOU, and pre-lock refusal preserves pushing lock', () => {
    const fx = trainFixture({ ...TRAIN_POLICY, release_tool: null, release_outputs: [], min_gstack_version: '1.112.0.0', changelog_fragments: { dir: 'changelog.d' } });
    const prevStateRoot = process.env.GSTACK_STATE_ROOT;
    const prevApprovalsMirror = process.env.GSTACK_APPROVALS_MIRROR;
    const prevCapy = process.env.GSTACK_CAPY;
    const prevSlug = process.env.GSTACK_PROJECT_SLUG;
    const prevApprovalsDir = process.env.GSTACK_APPROVALS_DIR;
    try {
      wrapLand(fx);
      const aHead = fragmentPr(fx, '40', '- #40 p6 test\n');
      const holdEnv: Record<string, string> = {
        ...process.env as Record<string, string>,
        ...fx.repo.env,
        ...fx.env,
        GSTACK_STATE_ROOT: fx.state,
        GSTACK_APPROVALS_MIRROR: '0',
        GSTACK_CAPY: '0',
      };
      delete holdEnv.GSTACK_PROJECT_SLUG;
      delete holdEnv.GSTACK_APPROVALS_DIR;
      process.env.GSTACK_STATE_ROOT = fx.state;
      seedListedReview(fx.repo.work, {});
      process.env.GSTACK_APPROVALS_MIRROR = '0';
      process.env.GSTACK_CAPY = '0';
      delete process.env.GSTACK_PROJECT_SLUG;
      delete process.env.GSTACK_APPROVALS_DIR;

      const makeCtx = (extraGh?: (args: string[]) => { ok: boolean; out: string; err: string } | null) => ({
        repoRoot: fx.repo.work,
        base: 'main',
        remote: 'origin',
        gh: (args: string[]) => {
          if (extraGh) { const ov = extraGh(args); if (ov) return ov; }
          const r = spawnSync('gh', args, { cwd: fx.repo.work, encoding: 'utf8', timeout: 30_000, env: holdEnv });
          return { ok: r.status === 0, out: r.stdout ?? '', err: r.stderr ?? '' };
        },
      } as any);

      // 1. Wave constituent checks: requirePinnedHead refuses moved constituent (ready), land allows clean moved constituent (waveSettle) while blocking stopped frozen c.head and released/superseded/fork/retargeted waves
      const repoId = repoIdentity(fx.repo.work);
      const frozenPin = 'a'.repeat(40);
      persistQueueRecord(fx.repo.work, [{
        schema: 1, kind: 'wave', repo_key: repoId.key, nonce: 'wmove1', base: 'main',
        base_sha: fx.repo.git('rev-parse', 'origin/main'), area: 'core', branch: 'wave/wmove1',
        head: aHead, state: 'built', conflict: null, effects: [],
        constituents: [{ pr: '40', head: frozenPin, area: 'core', merge_commit: aHead }],
        created_at: '2026-12-17T00:00:00Z', updated_at: '2026-12-17T00:00:00Z',
      } as any], { remote: 'origin' });
      const movedWaveReady = checkWaveConstituentHoldsForContext(makeCtx(), 'wave/wmove1', 'origin', repoId.keys, { requirePinnedHead: true });
      expect(movedWaveReady?.code).toBe('QUEUE_WAVE_MOVED');
      expect(movedWaveReady?.message).toContain('moved from frozen pin');
      // Clean moved constituent passes at land time (waveSettle handles moved-after-freeze PRs)
      expect(checkWaveConstituentHoldsForContext(makeCtx(), 'wave/wmove1', 'origin', repoId.keys)).toBeNull();
      // Fork or retargeted constituent fails closed at land time
      const forkWave = checkWaveConstituentHoldsForContext(makeCtx(args => {
        if (args[0] === 'pr' && args[1] === 'view' && args[2] === '40') {
          const r = spawnSync('gh', args, { cwd: fx.repo.work, encoding: 'utf8', timeout: 30_000, env: holdEnv });
          return { ok: true, out: JSON.stringify({ ...JSON.parse(r.stdout), isCrossRepository: true }), err: '' };
        }
        return null;
      }), 'wave/wmove1', 'origin', repoId.keys);
      expect(forkWave?.code).toBe('QUEUE_TRAIN_UNTRUSTED');
      const retargetWave = checkWaveConstituentHoldsForContext(makeCtx(args => {
        if (args[0] === 'pr' && args[1] === 'view' && args[2] === '40') {
          const r = spawnSync('gh', args, { cwd: fx.repo.work, encoding: 'utf8', timeout: 30_000, env: holdEnv });
          return { ok: true, out: JSON.stringify({ ...JSON.parse(r.stdout), baseRefName: 'other-base' }), err: '' };
        }
        return null;
      }), 'wave/wmove1', 'origin', repoId.keys);
      expect(retargetWave?.code).toBe('QUEUE_WAVE_MOVED');
      // Released wave fails closed with QUEUE_WAVE_MOVED
      persistQueueRecord(fx.repo.work, [{
        schema: 1, kind: 'wave', repo_key: repoId.key, nonce: 'wrel1', base: 'main',
        base_sha: fx.repo.git('rev-parse', 'origin/main'), area: 'core', branch: 'wave/wrel1',
        head: aHead, state: 'released', conflict: null, effects: [],
        constituents: [{ pr: '40', head: aHead, area: 'core', merge_commit: aHead }],
        created_at: '2026-12-17T00:00:00Z', updated_at: '2026-12-17T00:01:00Z',
      } as any], { remote: 'origin' });
      expect(checkWaveConstituentHoldsForContext(makeCtx(), 'wave/wrel1', 'origin', repoId.keys)?.code).toBe('QUEUE_WAVE_MOVED');

      // 2. Standalone land re-fetches PR body after waitChecks and catches a mid-wait PR-body permanent stop
      const journalDir = path.join(fx.repo.work, '.gstack', 'tmp', 'ship-queue', 'land');
      fs.mkdirSync(journalDir, { recursive: true });
      const baseSha = fx.repo.git('rev-parse', 'origin/main');
      fs.writeFileSync(path.join(journalDir, '40.json'), JSON.stringify({
        schema_version: 1, pr: '40', branch: 'pr-40', reviewed_pin: aHead,
        last_pushed_head: aHead, stamp_commit: aHead, stamp_tree: fx.repo.git('rev-parse', aHead + '^{tree}'),
        base_sha: baseSha, version: '1.2.4.0', date: '2026-12-17', restamps: 0, phase: 'pushed',
      }));
      let prViewCalls = 0;
      let mergeCalled = false;
      const landToctou = land(makeCtx(args => {
        if (args[0] === 'pr' && args[1] === 'merge') { mergeCalled = true; return { ok: false, out: '', err: 'unexpected merge' }; }
        if (args[0] === 'pr' && args[1] === 'view' && args[2] === '40') {
          prViewCalls += 1;
          const r = spawnSync('gh', args, { cwd: fx.repo.work, encoding: 'utf8', timeout: 30_000, env: holdEnv });
          if (prViewCalls >= 2) {
            const obj = JSON.parse(r.stdout);
            const withStop = String(obj.body ?? '').replace(
              /(```gstack-ship-receipt[\s\S]*?\n```)/,
              '$1\n\n```gstack-receipt-runs\n' + JSON.stringify({ run: 'mid-wait-stop', head: aHead, mark: 'stop', reason: 'stop_anti_hindsight_violation: mid-wait stop' }) + '\n```',
            );
            return { ok: true, out: JSON.stringify({ ...obj, body: withStop }), err: '' };
          }
          return { ok: r.status === 0, out: r.stdout ?? '', err: r.stderr ?? '' };
        }
        return null;
      }), { pr: '40' });
      expect(prViewCalls, JSON.stringify(landToctou)).toBeGreaterThanOrEqual(2);
      expect(mergeCalled).toBe(false);
      expect(landToctou.ok).toBe(false);
      expect(landToctou.failure?.message).toContain('stop_retroactive_unlock_forbidden');
      expect(readLock(fx.repo.work, 'origin').state).toBe('released');

      // 3. Pre-lock refusal in standalone land preserves an active 'pushing' lock (releases only 'waiting')
      const addHold40 = runScriptSync(APPROVALS, [
        'add', '--branch', 'pr-40', '--scope', 'ship_hold', '--outcome', 'rejected',
        '--by', 'Owner', '--ask', 'Hold #40?', '--words', 'hold pr-40',
      ], { cwd: fx.repo.work, encoding: 'utf8', timeout: 30_000, env: holdEnv });
      expect(addHold40.status, addHold40.stderr).toBe(0);
      const lockCur = readLock(fx.repo.work, 'origin');
      expect(writeLock(fx.repo.work, lockCur.sha, {
        pr: '40', holder: 'other-proc:99', started_at: '2026-12-17T00:00:00Z', phase: 'pushing', journal: '.gstack/tmp/ship-queue/land/40.json',
      }, 'origin').ok).toBe(true);
      const pushingRes = land(makeCtx(), { pr: '40' });
      expect(pushingRes.ok).toBe(false);
      expect(pushingRes.failure?.message).toContain('ship_hold');
      const lockAfter = readLock(fx.repo.work, 'origin');
      expect(lockAfter.state).toBe('held');
      if (lockAfter.state === 'held') expect(lockAfter.lock.phase).toBe('pushing');

      // 4. Non-dryRun landDirect() re-fetches PR body pre-merge TOCTOU and aborts without merging while releasing the land lock
      const directFx = trainFixture({ ...TRAIN_POLICY, merge: 'direct', release_tool: null, release_outputs: [], min_gstack_version: '1.112.0.0', changelog_fragments: { dir: 'changelog.d' } });
      try {
        wrapLand(directFx);
        const bHead = fragmentPr(directFx, '41', '- #41 landDirect toctou\n');
        directFx.write(d => { Object.assign(d.prs['41'] as any, { mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' }); });
        const directEnv: Record<string, string> = {
          ...process.env as Record<string, string>,
          ...directFx.repo.env,
          ...directFx.env,
          GSTACK_STATE_ROOT: directFx.state,
          GSTACK_APPROVALS_MIRROR: '0',
          GSTACK_CAPY: '0',
        };
        delete directEnv.GSTACK_PROJECT_SLUG;
        delete directEnv.GSTACK_APPROVALS_DIR;
        process.env.GSTACK_STATE_ROOT = directFx.state;
        seedListedReview(directFx.repo.work, {});
        let directViewCalls = 0;
        let directMergeCalled = false;
        const directCtx = {
          repoRoot: directFx.repo.work,
          base: 'main',
          remote: 'origin',
          gh: (args: string[]) => {
            if (args[0] === 'pr' && args[1] === 'merge') { directMergeCalled = true; return { ok: false, out: '', err: 'unexpected merge' }; }
            if (args[0] === 'pr' && args[1] === 'view' && args[2] === '41') {
              directViewCalls += 1;
              const r = spawnSync('gh', args, { cwd: directFx.repo.work, encoding: 'utf8', timeout: 30_000, env: directEnv });
              if (directViewCalls >= 2) {
                const obj = JSON.parse(r.stdout);
                const withStop = String(obj.body ?? '').replace(
                  /(```gstack-ship-receipt[\s\S]*?\n```)/,
                  '$1\n\n```gstack-receipt-runs\n' + JSON.stringify({ run: 'direct-toctou-stop', head: bHead, mark: 'stop', reason: 'stop_anti_hindsight_violation: mid-land direct stop' }) + '\n```',
                );
                return { ok: true, out: JSON.stringify({ ...obj, body: withStop }), err: '' };
              }
              return { ok: r.status === 0, out: r.stdout ?? '', err: r.stderr ?? '' };
            }
            const r = spawnSync('gh', args, { cwd: directFx.repo.work, encoding: 'utf8', timeout: 30_000, env: directEnv });
            return { ok: r.status === 0, out: r.stdout ?? '', err: r.stderr ?? '' };
          },
        } as any;
        const directToctou = landDirect(directCtx, { pr: '41', pin: bHead });
        expect(directViewCalls, JSON.stringify(directToctou)).toBeGreaterThanOrEqual(2);
        expect(directMergeCalled).toBe(false);
        expect(directToctou.ok).toBe(false);
        expect(directToctou.failure?.message).toContain('stop_retroactive_unlock_forbidden');
        expect(readLock(directFx.repo.work, 'origin').state).toBe('released');
      } finally {
        cleanupRestamp(directFx.repo);
      }
    } finally {
      if (prevStateRoot === undefined) delete process.env.GSTACK_STATE_ROOT; else process.env.GSTACK_STATE_ROOT = prevStateRoot;
      if (prevApprovalsMirror === undefined) delete process.env.GSTACK_APPROVALS_MIRROR; else process.env.GSTACK_APPROVALS_MIRROR = prevApprovalsMirror;
      if (prevCapy === undefined) delete process.env.GSTACK_CAPY; else process.env.GSTACK_CAPY = prevCapy;
      if (prevSlug === undefined) delete process.env.GSTACK_PROJECT_SLUG; else process.env.GSTACK_PROJECT_SLUG = prevSlug;
      if (prevApprovalsDir === undefined) delete process.env.GSTACK_APPROVALS_DIR; else process.env.GSTACK_APPROVALS_DIR = prevApprovalsDir;
      cleanupRestamp(fx.repo);
    }
  }, 60_000);

  test('Pass 7 hardening: ancestor dangling symlinks, Capy Drive mirrors, verify --root isolation, outside-repo holds, write --pr live stop, recordExternalPrHistory guard, empty/dirty-tree stale starts, autoplan add guard, and trainLand pushing lock', async () => {
    // 1. Dangling symlinks on approval-store ancestors fail closed; stray .DS_Store file does not
    const fx = makeFixture('feat/p7-hardening');
    const slug = 'p7-slug';
    const baseEnv: Record<string, string> = { ...fx.env, GSTACK_PROJECT_SLUG: slug, GSTACK_APPROVALS_MIRROR: '0', GSTACK_CAPY: '0' };
    delete baseEnv.GSTACK_APPROVALS_DIR;
    fs.mkdirSync(path.join(fx.state, 'projects'), { recursive: true });
    fs.writeFileSync(path.join(fx.state, 'projects', '.DS_Store'), 'junk');
    expect(readActiveRejectedShipHolds(fx.repo, baseEnv, fx.branch)).toEqual([]);

    const extDir = path.join(fx.root, 'ext-approvals');
    fs.mkdirSync(extDir, { recursive: true });
    fs.symlinkSync(path.join(fx.root, 'no-such-target'), path.join(extDir, slug));
    expect(readActiveRejectedShipHolds(fx.repo, { ...baseEnv, GSTACK_APPROVALS_DIR: extDir }, fx.branch)[0]?.id).toBe('APPROVAL_RECORD_UNREADABLE');

    const danglingExt = path.join(fx.root, 'dangling-ext');
    fs.symlinkSync(path.join(fx.root, 'no-such-dir'), danglingExt);
    expect(readActiveRejectedShipHolds(fx.repo, { ...baseEnv, GSTACK_APPROVALS_DIR: danglingExt }, fx.branch)[0]?.id).toBe('APPROVAL_RECORD_UNREADABLE');

    const s2 = path.join(fx.root, 'state-dangling-slug');
    fs.mkdirSync(path.join(s2, 'projects'), { recursive: true });
    fs.symlinkSync(path.join(fx.root, 'missing-slug-target'), path.join(s2, 'projects', slug));
    expect(readActiveRejectedShipHolds(fx.repo, { ...baseEnv, GSTACK_STATE_ROOT: s2, GSTACK_HOME: s2 }, fx.branch)[0]?.id).toBe('APPROVAL_RECORD_UNREADABLE');

    const s3 = path.join(fx.root, 'state-dangling-projects');
    fs.mkdirSync(s3, { recursive: true });
    fs.symlinkSync(path.join(fx.root, 'missing-projects-target'), path.join(s3, 'projects'));
    expect(readActiveRejectedShipHolds(fx.repo, { ...baseEnv, GSTACK_STATE_ROOT: s3, GSTACK_HOME: s3 }, fx.branch)[0]?.id).toBe('APPROVAL_RECORD_UNREADABLE');

    // 2. Capy Drive mirrors (GSTACK_CAPY=1): broken captain-*/approvals or broken project-user-* fail closed
    const capyHome = path.join(fx.root, 'capy-home');
    const capyDrive = path.join(capyHome, '.capy', 'drive');
    fs.mkdirSync(path.join(capyDrive, 'captain-minder'), { recursive: true });
    fs.symlinkSync(path.join(fx.root, 'broken-cap-approvals'), path.join(capyDrive, 'captain-minder', 'approvals'));
    const capyEnv = { ...baseEnv, HOME: capyHome, GSTACK_CAPY: '1', GSTACK_APPROVALS_MIRROR: '1' };
    expect(readActiveRejectedShipHolds(fx.repo, capyEnv, fx.branch)[0]?.id).toBe('APPROVAL_RECORD_UNREADABLE');
    fs.unlinkSync(path.join(capyDrive, 'captain-minder', 'approvals'));
    fs.symlinkSync(path.join(fx.root, 'broken-pu'), path.join(capyDrive, 'project-user-other'));
    expect(readActiveRejectedShipHolds(fx.repo, capyEnv, fx.branch)[0]?.id).toBe('APPROVAL_RECORD_UNREADABLE');
    fs.unlinkSync(path.join(capyDrive, 'project-user-other'));

    // 3. gstack-approvals add refuses --source autoplan:...
    const addAuto = fx.runBin(APPROVALS, [
      'add', '--scope', 'ship_hold', '--outcome', 'rejected',
      '--by', 'Owner', '--ask', 'Hold?', '--words', 'hold', '--source', 'autoplan:run-1',
    ], { env: baseEnv });
    expect(addAuto.code).not.toBe(0);
    expect(addAuto.out + addAuto.err).toContain('APPROVAL_RECORD_INVALID');

    // 4. Empty commit and committing exact dirty review tree do NOT silently clear AMBIGUOUS_REVIEW_START
    const fxEmpty = makeFixture('feat/p7-empty-commit-start');
    const tokEmpty = fxEmpty.runBin(REVIEW_LOG, ['--start', 'review']).out.trim();
    fxEmpty.git(['commit', '--allow-empty', '-q', '-m', 'empty-commit']);
    const sumEmpty = readBranchRoundSummary(fxEmpty.repo, fxEmpty.env);
    expect(sumEmpty?.unconsumed_starts.map(s => s.token)).toContain(tokEmpty);
    const gateEmpty = evaluateDispatchGate(fxEmpty.repo, fxEmpty.env, { kind: 'plan', nextStep: 'full', pass: 0, last: 'none', blockingOpen: false, base: 'main' });
    expect(gateEmpty?.allowed).toBe(false);

    const fxDirty = makeFixture('feat/p7-dirty-commit-start');
    fs.writeFileSync(path.join(fxDirty.repo, 'app.ts'), 'export const dirtyReview = 1;\n');
    const tokDirty = fxDirty.runBin(REVIEW_LOG, ['--start', 'review']).out.trim();
    fxDirty.git(['add', 'app.ts']);
    fxDirty.git(['commit', '-q', '-m', 'commit-same-dirty-tree']);
    const sumDirty = readBranchRoundSummary(fxDirty.repo, fxDirty.env);
    expect(sumDirty?.unconsumed_starts.map(s => s.token)).toContain(tokDirty);

    // 5. recordExternalPrHistory preserves opaque external_prior_stop_locked=true
    const fxExt = makeFixture('feat/p7-ext-lock');
    expect(recordExternalPrHistory(fxExt.repo, fxExt.env, { hasStopLock: true }).ok).toBe(true);
    expect(recordExternalPrHistory(fxExt.repo, fxExt.env, { hasStopLock: false, hasHardStopLock: false, authoritativeHardStopCheck: true }).ok).toBe(true);
    const gateExt = evaluateDispatchGate(fxExt.repo, fxExt.env, { kind: 'plan', nextStep: 'done', pass: 0, last: 'none', blockingOpen: false, base: 'main' });
    expect(gateExt?.allowed).toBe(false);

    // 6. cmdVerify --root <non-git-skill-dir> succeeds on clean receipt, and --root <other-git-repo> still enforces cwd project hold
    fx.appendCleanReview(fx.c1, 1, '2026-12-17T10:00:00.000Z');
    const bodyPath = path.join(fx.root, 'p7-clean-body.md');
    fs.writeFileSync(bodyPath, '## Summary\n\nClean body.\n');
    const writeClean = fx.runBin(SHIP_RECEIPT, [
      'write', '--pr', '55', '--base', 'main', '--version', '1.0.0', '--run', 'p7-clean', '--body', bodyPath,
    ], { env: baseEnv });
    expect(writeClean.code, writeClean.err).toBe(0);
    const nonGitSkillRoot = path.join(fx.root, 'non-git-skill-root');
    fs.mkdirSync(nonGitSkillRoot, { recursive: true });
    const verNonGit = runScriptSync(SHIP_RECEIPT, ['verify', '--root', nonGitSkillRoot, '--body', bodyPath], {
      cwd: os.tmpdir(), encoding: 'utf8', timeout: 30_000, env: baseEnv,
    });
    expect(verNonGit.status, verNonGit.stderr).toBe(0);

    const holdDir = path.join(fx.root, 'live-holds');
    fs.mkdirSync(holdDir, { recursive: true });
    const envWithHold: Record<string, string> = { ...baseEnv, GSTACK_APPROVALS_DIR: holdDir };
    const addH = fx.runBin(APPROVALS, [
      'add', '--scope', 'ship_hold', '--outcome', 'rejected', '--by', 'Owner', '--ask', 'Hold p7?', '--words', 'hold p7',
    ], { env: envWithHold });
    expect(addH.code, addH.err).toBe(0);
    const otherRepo = makeFixture('feat/other-clean');
    otherRepo.git(['checkout', '-q', 'main']);
    const verCrossRepo = fx.runBin(SHIP_RECEIPT, ['verify', '--root', otherRepo.repo, '--body', bodyPath], { env: envWithHold });
    expect(verCrossRepo.code).not.toBe(0);
    expect(verCrossRepo.out + verCrossRepo.err).toContain('ship_hold');

    const fakeBin = path.join(fx.root, 'fake-gh-p7');
    fs.mkdirSync(fakeBin, { recursive: true });
    const ghData = path.join(fx.root, 'gh-p7.json');
    const cleanBodyText = fs.readFileSync(bodyPath, 'utf8');
    fs.writeFileSync(ghData, JSON.stringify({ body: cleanBodyText, headRefOid: fx.c1.head, headRefName: fx.branch }));
    fs.writeFileSync(path.join(fakeBin, 'gh'), '#!/bin/sh\ncat \'' + ghData + '\'\n', { mode: 0o755 });
    const outsideGhEnv = { ...envWithHold, PATH: fakeBin + ':' + (envWithHold.PATH ?? process.env.PATH ?? '') };
    const outRes = runScriptSync(SHIP_RECEIPT, ['result', '--pr', '55', '--head', fx.c1.head], {
      cwd: os.tmpdir(), encoding: 'utf8', timeout: 30_000, env: outsideGhEnv,
    });
    expect(outRes.status).not.toBe(0);
    expect(outRes.stdout + outRes.stderr).toContain('ship_hold');
    const outVer = runScriptSync(SHIP_RECEIPT, ['verify', '--pr', '55'], {
      cwd: os.tmpdir(), encoding: 'utf8', timeout: 30_000, env: outsideGhEnv,
    });
    expect(outVer.status).not.toBe(0);
    expect(outVer.stdout + outVer.stderr).toContain('ship_hold');

    fs.writeFileSync(ghData, JSON.stringify({ body: cleanBodyText, headRefOid: fx.c1.head, headRefName: '' }));
    const outEmptyRes = runScriptSync(SHIP_RECEIPT, ['result', '--pr', '55', '--head', fx.c1.head], {
      cwd: os.tmpdir(), encoding: 'utf8', timeout: 30_000, env: outsideGhEnv,
    });
    expect(outEmptyRes.status).not.toBe(0);
    expect(outEmptyRes.stdout + outEmptyRes.stderr).toContain('MISSING_BRANCH_NAME');

    // 7. gstack-ship-receipt write --pr 55 fetches live PR body and refuses when live PR has hard permanent stop
    const fxWrite = makeFixture('feat/p7-write-live-stop');
    fxWrite.appendCleanReview(fxWrite.c1, 1, '2026-12-17T10:00:00.000Z');
    const freshBody = path.join(fxWrite.root, 'fresh-body.md');
    fs.writeFileSync(freshBody, '## Summary\n\nClean fresh body.\n');
    const liveStopBody = '## Summary\n\n```gstack-receipt-runs\n' + JSON.stringify({ run: 'live-hard-stop', head: fxWrite.c1.head, mark: 'stop', reason: 'stop_critical_defect: live stop', explicit_human_stop: true }) + '\n```\n';
    const wFakeBin = path.join(fxWrite.root, 'fake-gh-write');
    fs.mkdirSync(wFakeBin, { recursive: true });
    const wGhData = path.join(fxWrite.root, 'gh-write.json');
    fs.writeFileSync(wGhData, JSON.stringify({ body: liveStopBody, headRefOid: fxWrite.c1.head, headRefName: fxWrite.branch }));
    fs.writeFileSync(path.join(wFakeBin, 'gh'), '#!/bin/sh\ncat \'' + wGhData + '\'\n', { mode: 0o755 });
    const wBlocked = fxWrite.runBin(SHIP_RECEIPT, [
      'write', '--pr', '55', '--base', 'main', '--version', '1.0.0', '--run', 'p7-write-new', '--body', freshBody,
    ], { env: { ...fxWrite.env, PATH: wFakeBin + ':' + (fxWrite.env.PATH ?? process.env.PATH ?? '') } });
    expect(wBlocked.code).not.toBe(0);
    expect(wBlocked.out + wBlocked.err).toContain('stop_retroactive_unlock_forbidden');

    // 8. trainLand refusal on active ship_hold preserves a resumed 'pushing' lock instead of releasing it
    const tfx = trainFixture({ ...TRAIN_POLICY, release_tool: null, release_outputs: [], min_gstack_version: '1.112.0.0', changelog_fragments: { dir: 'changelog.d' } });
    const prevStateRoot = process.env.GSTACK_STATE_ROOT;
    const prevApprovalsMirror = process.env.GSTACK_APPROVALS_MIRROR;
    const prevCapy = process.env.GSTACK_CAPY;
    const prevSlug = process.env.GSTACK_PROJECT_SLUG;
    const prevApprovalsDir = process.env.GSTACK_APPROVALS_DIR;
    try {
      wrapLand(tfx);
      const tHead = fragmentPr(tfx, '22', '- #22 train pushing lock\n');
      const tEnv: Record<string, string> = {
        ...process.env as Record<string, string>,
        ...tfx.repo.env,
        ...tfx.env,
        GSTACK_STATE_ROOT: tfx.state,
        GSTACK_APPROVALS_MIRROR: '0',
        GSTACK_CAPY: '0',
      };
      delete tEnv.GSTACK_PROJECT_SLUG;
      delete tEnv.GSTACK_APPROVALS_DIR;
      process.env.GSTACK_STATE_ROOT = tfx.state;
      process.env.GSTACK_APPROVALS_MIRROR = '0';
      process.env.GSTACK_CAPY = '0';
      delete process.env.GSTACK_PROJECT_SLUG;
      delete process.env.GSTACK_APPROVALS_DIR;

      tfx.write(d => { d.rules['evals.yml'] = GREEN_GATE; });
      const buildRes = runTrainQueue(tfx, ['train', 'build', '--prs', '22@' + tHead]);
      expect(buildRes.status, buildRes.err).toBe(0);
      const nonceMatch = /TRAIN:\s+(\S+)/.exec(buildRes.out);
      expect(nonceMatch).not.toBeNull();
      const nonce = nonceMatch![1]!;
      expect(runTrainQueue(tfx, ['train', 'verdict', '--train', nonce]).status).toBe(0);
      const addHold22 = runScriptSync(APPROVALS, [
        'add', '--branch', 'pr-22', '--scope', 'ship_hold', '--outcome', 'rejected',
        '--by', 'Owner', '--ask', 'Hold #22?', '--words', 'hold pr-22',
      ], { cwd: tfx.repo.work, encoding: 'utf8', timeout: 30_000, env: tEnv });
      expect(addHold22.status, addHold22.stderr).toBe(0);

      const curL = readLock(tfx.repo.work, 'origin');
      expect(writeLock(tfx.repo.work, curL.sha, {
        pr: '22', holder: os.hostname() + ':' + process.pid, started_at: new Date().toISOString(),
        phase: 'pushing', train: nonce, slot: 1, journal: 'train/' + nonce + '/slot-1',
      }, 'origin').ok).toBe(true);
      const tCtx = {
        repoRoot: tfx.repo.work,
        base: 'main',
        remote: 'origin',
        gh: (args: string[]) => {
          const r = spawnSync('gh', args, { cwd: tfx.repo.work, encoding: 'utf8', timeout: 30_000, env: tEnv });
          return { ok: r.status === 0, out: r.stdout ?? '', err: r.stderr ?? '' };
        },
      } as any;
      const tRes = await trainLand(tCtx, { pr: '22', train: nonce });
      expect(tRes.status).toBe('refused');
      expect(tRes.failure?.message).toContain('ship_hold');
      const lockAfterTrain = readLock(tfx.repo.work, 'origin');
      expect(lockAfterTrain.state).toBe('held');
      if (lockAfterTrain.state === 'held') expect(lockAfterTrain.lock.phase).toBe('pushing');
    } finally {
      if (prevStateRoot === undefined) delete process.env.GSTACK_STATE_ROOT; else process.env.GSTACK_STATE_ROOT = prevStateRoot;
      if (prevApprovalsMirror === undefined) delete process.env.GSTACK_APPROVALS_MIRROR; else process.env.GSTACK_APPROVALS_MIRROR = prevApprovalsMirror;
      if (prevCapy === undefined) delete process.env.GSTACK_CAPY; else process.env.GSTACK_CAPY = prevCapy;
      if (prevSlug === undefined) delete process.env.GSTACK_PROJECT_SLUG; else process.env.GSTACK_PROJECT_SLUG = prevSlug;
      if (prevApprovalsDir === undefined) delete process.env.GSTACK_APPROVALS_DIR; else process.env.GSTACK_APPROVALS_DIR = prevApprovalsDir;
      cleanupRestamp(tfx.repo);
    }
  }, 60_000);

  test('Pass 8 hardening: outside-repo ledger path, write --pr stop/host checks, Drive isolation, short-head verify, hold-reason anchoring, wave states, fork no-fetch, and autoplan matrix', () => {
    // 1. autoplan_plan_decision state-matrix cells: approved, pending, standing
    const holdRow = {
      id: 'a-hold-autoplan-matrix',
      scope: 'ship_hold',
      outcome: 'rejected' as const,
      recorded_at: '2026-12-17T10:00:00.000Z',
      source: 'user',
      by: 'Owner',
      words: 'hold',
      ask: 'Hold?',
    };
    const apBase = { by: 'Owner', words: 'plan decision', ask: 'Approve plan?' };
    expect(activeRejectedShipHolds([
      holdRow,
      { ...apBase, id: 'a-autoplan-approved-plan', scope: 'the reviewed plan (sha256 deadbeef)', outcome: 'approved', recorded_at: '2026-12-17T10:05:00.000Z', source: 'autoplan:run1@gate_rev=1' },
      { ...apBase, id: 'a-autoplan-approved-hold', scope: 'ship_hold', outcome: 'approved', recorded_at: '2026-12-17T10:06:00.000Z', source: 'autoplan:run1@gate_rev=1' },
      { ...apBase, id: 'a-autoplan-pending', scope: 'ship_hold', outcome: 'pending', recorded_at: '2026-12-17T10:07:00.000Z', source: 'autoplan:run1@gate_rev=1' },
      { ...apBase, id: 'a-autoplan-standing', scope: 'ship_hold', outcome: 'standing', recorded_at: '2026-12-17T10:08:00.000Z', source: 'autoplan:run1@gate_rev=1' },
    ], () => true).map(h => h.id)).toEqual(['a-hold-autoplan-matrix']);
    expect(activeRejectedShipHolds([
      { ...apBase, id: 'a-autoplan-only-pending', scope: 'the reviewed plan (sha256 deadbeef)', outcome: 'pending', recorded_at: '2026-12-17T10:01:00.000Z', source: 'autoplan:run2@gate_rev=1' },
      { ...apBase, id: 'a-autoplan-only-standing', scope: 'the reviewed plan (sha256 deadbeef)', outcome: 'standing', recorded_at: '2026-12-17T10:02:00.000Z', source: 'autoplan:run2@gate_rev=1' },
    ], () => true)).toEqual([]);

    // 2. checkOutsideRepoHoldsAndStops reads real branchRoundsPath (review-rounds/<branchKey>.json) & fails closed on corrupt/symlinked ledger
    const fxOut = makeFixture('feat/p8-outside-ledger');
    const outSlug = fxOut.slug;
    const outEnv: NodeJS.ProcessEnv = { ...fxOut.env, GSTACK_PROJECT_SLUG: outSlug };
    recordCapRefusal(fxOut.repo, outEnv, {
      reason: 'REVIEW_STOPPED: (convergence stopped (stop_anti_hindsight_violation: anti_hindsight_violation))',
    });
    const outHard = checkOutsideRepoHoldsAndStops(os.tmpdir(), outEnv, {
      branch: fxOut.branch, requireBranch: true, requireResolvedBranch: true, head: fxOut.c1.head, body: '',
    });
    expect(outHard.blocked).toBe(true);
    if (outHard.blocked) expect(outHard.reason).toContain('stop_anti_hindsight_violation');

    // Outside-repo CLI verify --pr and result --pr enforce the real ledger hard stop
    const fxOutCli = makeFixture('feat/p8-outside-cli');
    fxOutCli.appendCleanReview(fxOutCli.c1, 1, '2026-12-17T10:00:00.000Z');
    const outCliBody = path.join(fxOutCli.root, 'body.md');
    fs.writeFileSync(outCliBody, '## Summary\n\nClean body.\n');
    const wCli = fxOutCli.runBin(SHIP_RECEIPT, ['write', '--pr', '77', '--base', 'main', '--version', '1.0.0', '--run', 'p8-cli-r1', '--body', outCliBody]);
    expect(wCli.code, wCli.err).toBe(0);
    const outCliEnv: NodeJS.ProcessEnv = { ...fxOutCli.env, GSTACK_PROJECT_SLUG: fxOutCli.slug };
    recordCapRefusal(fxOutCli.repo, outCliEnv, {
      reason: 'REVIEW_STOPPED: (convergence stopped (stop_anti_hindsight_violation: anti_hindsight_violation))',
    });
    const outCliBin = path.join(fxOutCli.root, 'fake-gh-out');
    fs.mkdirSync(outCliBin, { recursive: true });
    const outCliGh = path.join(fxOutCli.root, 'gh-out.json');
    fs.writeFileSync(outCliGh, JSON.stringify({ body: fs.readFileSync(outCliBody, 'utf8'), headRefOid: fxOutCli.c1.head, headRefName: fxOutCli.branch }));
    fs.writeFileSync(path.join(outCliBin, 'gh'), '#!/bin/sh\ncat \'' + outCliGh + '\'\n', { mode: 0o755 });
    const outCliRunEnv: NodeJS.ProcessEnv = { ...outCliEnv, PATH: outCliBin + ':' + (outCliEnv.PATH ?? process.env.PATH ?? '') };
    const outCliVer = runScriptSync(SHIP_RECEIPT, ['verify', '--pr', '77'], { cwd: os.tmpdir(), encoding: 'utf8', timeout: 30_000, env: outCliRunEnv });
    expect(outCliVer.status).not.toBe(0);
    expect(outCliVer.stdout + outCliVer.stderr).toContain('stop_anti_hindsight_violation');
    const outCliRes = runScriptSync(SHIP_RECEIPT, ['result', '--pr', '77', '--head', fxOutCli.c1.head], { cwd: os.tmpdir(), encoding: 'utf8', timeout: 30_000, env: outCliRunEnv });
    expect(outCliRes.status).not.toBe(0);
    expect(outCliRes.stdout + outCliRes.stderr).toContain('stop_anti_hindsight_violation');

    // Preserved same-HEAD & same-tree stops, corrupt JSON, and dangling symlink ledger fail closed outside repo
    const fxOutPres = makeFixture('feat/p8-outside-preserved');
    const presEnv: NodeJS.ProcessEnv = { ...fxOutPres.env, GSTACK_PROJECT_SLUG: fxOutPres.slug };
    recordCapRefusal(fxOutPres.repo, presEnv, { reason: 'REVIEW_STOPPED: (stop_churning)' });
    const outSameTree = checkOutsideRepoHoldsAndStops(os.tmpdir(), presEnv, {
      branch: fxOutPres.branch, requireBranch: true, requireResolvedBranch: true, head: '0'.repeat(40), tree: fxOutPres.c1.tree, body: '',
    });
    expect(outSameTree.blocked).toBe(true);
    if (outSameTree.blocked) expect(outSameTree.reason).toContain('stop_churning');

    const ledgerLoc = branchRoundsPath(fxOutPres.repo, presEnv, fxOutPres.branch).file;
    fs.writeFileSync(ledgerLoc, '{corrupt json');
    const outCorrupt = checkOutsideRepoHoldsAndStops(os.tmpdir(), presEnv, {
      branch: fxOutPres.branch, requireBranch: true, requireResolvedBranch: true, head: fxOutPres.c1.head, body: '',
    });
    expect(outCorrupt.blocked).toBe(true);
    if (outCorrupt.blocked) expect(outCorrupt.reason).toContain('unreadable branch review ledger');
    fs.rmSync(ledgerLoc);
    fs.symlinkSync(path.join(fxOutPres.root, 'missing-ledger.json'), ledgerLoc);
    const outDangling = checkOutsideRepoHoldsAndStops(os.tmpdir(), presEnv, {
      branch: fxOutPres.branch, requireBranch: true, requireResolvedBranch: true, head: fxOutPres.c1.head, body: '',
    });
    expect(outDangling.blocked).toBe(true);
    if (outDangling.blocked) expect(outDangling.reason).toContain('unreadable branch review ledger');

    // 3. write --pr evaluates local --body and liveBody independently, validates JSON/headRefName, and fails closed on hosted remotes
    const fxW = makeFixture('feat/p8-write-independent');
    fxW.appendCleanReview(fxW.c1, 1, '2026-12-17T10:00:00.000Z');
    const wBin = path.join(fxW.root, 'fake-gh-w');
    fs.mkdirSync(wBin, { recursive: true });
    const wGhJson = path.join(fxW.root, 'w-gh.json');
    fs.writeFileSync(path.join(wBin, 'gh'), '#!/bin/sh\ncat \'' + wGhJson + '\'\n', { mode: 0o755 });
    const wEnv = { ...fxW.env, PATH: wBin + ':' + (fxW.env.PATH ?? process.env.PATH ?? '') };

    // 3a. Local --body with agent-notes + clean runs paired with legacy live stop -> REFUSED
    const localNotesBody = path.join(fxW.root, 'local-notes.md');
    fs.writeFileSync(localNotesBody, [
      '## Summary',
      '',
      '<!-- gstack:agent-notes -->',
      '<details><summary>Agent notes</summary>',
      '',
      '```gstack-receipt-runs',
      JSON.stringify({ run: 'local-clean', head: fxW.c1.head, mark: 'start' }),
      '```',
      '</details>',
    ].join('\n') + '\n');
    const legacyLiveStop = '## Summary\n\n```gstack-receipt-runs\n' + JSON.stringify({ run: 'live-hard', head: fxW.c1.head, mark: 'stop', reason: 'stop_critical_defect: live stop', explicit_human_stop: true }) + '\n```\n';
    fs.writeFileSync(wGhJson, JSON.stringify({ body: legacyLiveStop, headRefName: fxW.branch }));
    const wLiveShadow = fxW.runBin(SHIP_RECEIPT, ['write', '--pr', '88', '--base', 'main', '--version', '1.0.0', '--run', 'p8-w1', '--body', localNotesBody], { env: wEnv });
    expect(wLiveShadow.code).not.toBe(0);
    expect(wLiveShadow.out + wLiveShadow.err).toContain('stop_retroactive_unlock_forbidden');

    // 3b. Local --body with permanent stop in agent-notes paired with clean agent-notes liveBody -> REFUSED
    const localStopBody = path.join(fxW.root, 'local-stop.md');
    fs.writeFileSync(localStopBody, [
      '## Summary',
      '',
      '<!-- gstack:agent-notes -->',
      '<details><summary>Agent notes</summary>',
      '',
      '```gstack-receipt-runs',
      JSON.stringify({ run: 'local-hard', head: fxW.c1.head, mark: 'stop', reason: 'stop_critical_defect: local stop', explicit_human_stop: true }),
      '```',
      '</details>',
    ].join('\n') + '\n');
    const cleanNotesLive = '## Summary\n\n<!-- gstack:agent-notes -->\n<details><summary>Agent notes</summary>\n\n```gstack-receipt-runs\n' + JSON.stringify({ run: 'live-ok', head: fxW.c1.head, mark: 'start' }) + '\n```\n</details>\n';
    fs.writeFileSync(wGhJson, JSON.stringify({ body: cleanNotesLive, headRefName: fxW.branch }));
    const wLocalShadow = fxW.runBin(SHIP_RECEIPT, ['write', '--pr', '88', '--base', 'main', '--version', '1.0.0', '--run', 'p8-w2', '--body', localStopBody], { env: wEnv });
    expect(wLocalShadow.code).not.toBe(0);
    expect(wLocalShadow.out + wLocalShadow.err).toContain('stop_retroactive_unlock_forbidden');

    // 3c. null JSON, mismatched headRefName, empty headRefName
    const cleanBody = path.join(fxW.root, 'clean-w.md');
    fs.writeFileSync(cleanBody, '## Summary\n\nClean.\n');
    fs.writeFileSync(wGhJson, 'null');
    const wNull = fxW.runBin(SHIP_RECEIPT, ['write', '--pr', '88', '--base', 'main', '--version', '1.0.0', '--run', 'p8-w3', '--body', cleanBody], { env: wEnv });
    expect(wNull.code).not.toBe(0);
    expect(wNull.out + wNull.err).toContain('RECEIPT_INVALID');

    fs.writeFileSync(wGhJson, JSON.stringify({ body: '', headRefName: 'other-branch' }));
    const wMismatch = fxW.runBin(SHIP_RECEIPT, ['write', '--pr', '88', '--base', 'main', '--version', '1.0.0', '--run', 'p8-w4', '--body', cleanBody], { env: wEnv });
    expect(wMismatch.code).not.toBe(0);
    expect(wMismatch.out + wMismatch.err).toContain('does not match checkout branch');

    fs.writeFileSync(wGhJson, JSON.stringify({ body: '', headRefName: '' }));
    const wEmptyBranch = fxW.runBin(SHIP_RECEIPT, ['write', '--pr', '88', '--base', 'main', '--version', '1.0.0', '--run', 'p8-w5', '--body', cleanBody], { env: wEnv });
    expect(wEmptyBranch.code).not.toBe(0);
    expect(wEmptyBranch.out + wEmptyBranch.err).toContain('MISSING_BRANCH_NAME');

    // 3d. Failed gh pr view on git.capy.ai remote, SSH alias, and --repo refuses fail-closed
    const failBin = path.join(fxW.root, 'fake-gh-fail');
    fs.mkdirSync(failBin, { recursive: true });
    fs.writeFileSync(path.join(failBin, 'gh'), '#!/bin/sh\necho "gh offline" >&2\nexit 1\n', { mode: 0o755 });
    const failEnv = { ...fxW.env, PATH: failBin + ':' + (fxW.env.PATH ?? process.env.PATH ?? '') };
    fxW.git(['remote', 'add', 'origin', 'https://git.capy.ai/owner/repo.git']);
    const wCapyFail = fxW.runBin(SHIP_RECEIPT, ['write', '--pr', '88', '--base', 'main', '--version', '1.0.0', '--run', 'p8-w6', '--body', cleanBody], { env: failEnv });
    expect(wCapyFail.code).not.toBe(0);
    expect(wCapyFail.out + wCapyFail.err).toContain('cannot verify live PR #88 stop state');

    fxW.git(['remote', 'set-url', 'origin', 'git@gh-alias:owner/repo.git']);
    const wSshFail = fxW.runBin(SHIP_RECEIPT, ['write', '--pr', '88', '--base', 'main', '--version', '1.0.0', '--run', 'p8-w7', '--body', cleanBody], { env: failEnv });
    expect(wSshFail.code).not.toBe(0);
    expect(wSshFail.out + wSshFail.err).toContain('cannot verify live PR #88 stop state');

    fxW.git(['remote', 'remove', 'origin']);
    fxW.git(['remote', 'add', 'upstream', 'https://git.capy.ai/owner/repo.git']);
    fxW.git(['config', 'branch.' + fxW.branch + '.remote', 'upstream']);
    const wTrackRemoteFail = fxW.runBin(SHIP_RECEIPT, ['write', '--pr', '88', '--base', 'main', '--version', '1.0.0', '--run', 'p8-w7b', '--body', cleanBody], { env: failEnv });
    expect(wTrackRemoteFail.code).not.toBe(0);
    expect(wTrackRemoteFail.out + wTrackRemoteFail.err).toContain('cannot verify live PR #88 stop state');
    fxW.git(['config', '--unset', 'branch.' + fxW.branch + '.remote']);
    fxW.git(['remote', 'remove', 'upstream']);

    const wRepoArgFail = fxW.runBin(SHIP_RECEIPT, ['write', '--pr', '88', '--repo', 'owner/repo', '--base', 'main', '--version', '1.0.0', '--run', 'p8-w8', '--body', cleanBody], { env: failEnv });
    expect(wRepoArgFail.code).not.toBe(0);
    expect(wRepoArgFail.out + wRepoArgFail.err).toContain('cannot verify live PR #88 stop state');

    // 4. probeCapyDriveApprovalMirrors respects NODE_ENV=test / temp stateRoot isolation and scopes project-user-* by repo basename
    const isoState = fs.mkdtempSync(path.join(os.tmpdir(), 'p8-iso-state-'));
    cleanups.push(isoState);
    const nonTmpHomeEnv: NodeJS.ProcessEnv = {
      ...fxW.env,
      HOME: process.env.HOME || os.homedir(),
      GSTACK_STATE_ROOT: isoState,
      GSTACK_CAPY: '1',
      GSTACK_APPROVALS_MIRROR: '1',
    };
    expect(readActiveRejectedShipHolds(ROOT, nonTmpHomeEnv, 'feat/p8-non-tmp-isolation')).toEqual([]);
    const fakeDriveHome = fs.mkdtempSync(path.join(os.tmpdir(), 'p8-drive-scope-'));
    cleanups.push(fakeDriveHome);
    const repoBase = path.basename(fxW.repo);
    const otherPu = path.join(fakeDriveHome, '.capy', 'drive', 'project-user-unrelated-repo-user');
    const thisPu = path.join(fakeDriveHome, '.capy', 'drive', 'project-user-' + repoBase + '-user');
    fs.mkdirSync(path.join(fakeDriveHome, '.capy', 'drive'), { recursive: true });
    fs.symlinkSync(path.join(fakeDriveHome, 'broken-other-target'), otherPu);
    fs.mkdirSync(path.join(thisPu, 'approvals'), { recursive: true });
    const scopedDriveEnv = { ...fxW.env, HOME: fakeDriveHome, GSTACK_CAPY: '1', GSTACK_APPROVALS_MIRROR: '1' };
    expect(readActiveRejectedShipHolds(fxW.repo, scopedDriveEnv, fxW.branch)).toEqual([]);
    fs.rmSync(path.join(thisPu, 'approvals'), { recursive: true, force: true });
    fs.symlinkSync(path.join(fakeDriveHome, 'broken-this-approvals'), path.join(thisPu, 'approvals'));
    const brokenThisHolds = readActiveRejectedShipHolds(fxW.repo, scopedDriveEnv, fxW.branch);
    expect(brokenThisHolds.length).toBeGreaterThan(0);
    expect(brokenThisHolds[0]?.id).toBe('APPROVAL_RECORD_UNREADABLE');

    // Production outside-repo run from os.tmpdir() with non-tmp stateRoot & HOME must NOT skip Capy Drive hold/integrity checks
    const prodTmpDir = path.join(fxOutCli.root, 'fake-tmpdir');
    const prodStateDir = path.join(fxOutCli.root, 'prod-state');
    const prodHomeDir = path.join(fxOutCli.root, 'prod-home');
    fs.mkdirSync(prodTmpDir, { recursive: true });
    fs.mkdirSync(prodStateDir, { recursive: true });
    const prodPu1 = path.join(prodHomeDir, '.capy', 'drive', 'project-user-alpha-u', 'approvals');
    const prodPu2 = path.join(prodHomeDir, '.capy', 'drive', 'project-user-beta-u', 'approvals');
    fs.mkdirSync(prodPu1, { recursive: true });
    fs.mkdirSync(path.dirname(prodPu2), { recursive: true });
    fs.symlinkSync(path.join(fxOutCli.root, 'missing-prod-approvals'), prodPu2);
    const prodTmpEnv: NodeJS.ProcessEnv = {
      ...outCliRunEnv,
      TMPDIR: prodTmpDir,
      NODE_ENV: 'production',
      GSTACK_STATE_ROOT: prodStateDir,
      HOME: prodHomeDir,
      GSTACK_CAPY: '1',
      GSTACK_APPROVALS_MIRROR: '1',
    };
    const outProdVer = runScriptSync(SHIP_RECEIPT, ['verify', '--pr', '77'], {
      cwd: prodTmpDir, encoding: 'utf8', timeout: 30_000, env: prodTmpEnv,
    });
    expect(outProdVer.status).not.toBe(0);
    expect(outProdVer.stdout + outProdVer.stderr).toContain('APPROVAL_RECORD_UNREADABLE');

    // 5. cmdVerify expands short 12-char receipt.head via liveHead / git rev-parse and enforces same-HEAD preserved stops + --root outside git
    const fxVer = makeFixture('feat/p8-short-head-verify');
    fxVer.appendCleanReview(fxVer.c1, 1, '2026-12-17T10:00:00.000Z');
    const verBodyPath = path.join(fxVer.root, 'ver-body.md');
    fs.writeFileSync(verBodyPath, '## Summary\n\nShort head verify test.\n');
    const wVer = fxVer.runBin(SHIP_RECEIPT, ['write', '--pr', '91', '--base', 'main', '--version', '1.0.0', '--run', 'p8-ver1', '--body', verBodyPath]);
    expect(wVer.code, wVer.err).toBe(0);
    const shortBodyText = fs.readFileSync(verBodyPath, 'utf8').replaceAll(fxVer.c1.head, fxVer.c1.head.slice(0, 12));
    fs.writeFileSync(verBodyPath, shortBodyText);
    recordCapRefusal(fxVer.repo, fxVer.env, { reason: 'REVIEW_STOPPED: (stop_churning)' });
    const verShortBody = fxVer.runBin(SHIP_RECEIPT, ['verify', '--body', verBodyPath]);
    expect(verShortBody.code).not.toBe(0);
    expect(verShortBody.out + verShortBody.err).toContain('stop_churning');
    const verOutsideWithRoot = runScriptSync(SHIP_RECEIPT, ['verify', '--root', fxVer.repo, '--body', verBodyPath], {
      cwd: os.tmpdir(), encoding: 'utf8', timeout: 30_000, env: fxVer.env,
    });
    expect(verOutsideWithRoot.status).not.toBe(0);
    expect(verOutsideWithRoot.stdout + verOutsideWithRoot.stderr).toContain('stop_churning');

    // 6. isPermanentStopLock permanent-first ordering + anchored hold reason + cmdStop unverified hold refusal
    expect(isPermanentStopLock({
      source: 'stop',
      mark: 'stop',
      reason: 'explicit rejected shipping authorization hold active (a-fake[scope=ship_hold]; outcome=rejected) stop_critical_defect',
    })).toBe(true);
    expect(isPermanentStopLock({
      source: 'stop',
      mark: 'stop',
      reason: 'explicit rejected shipping authorization hold active (a-fake stop_churning; outcome=rejected)',
    })).toBe(true);
    expect(isPermanentStopLock({
      source: 'stop',
      mark: 'stop',
      reason: 'explicit rejected shipping authorization hold active on branch=feat/x (a-123[scope=ship_hold]; outcome=rejected)',
    })).toBe(false);
    expect(isMachineStopReason('explicit rejected shipping authorization hold active: human note')).toBe(false);
    const fxStop = makeFixture('feat/p8-unverified-hold-stop');
    fxStop.appendCleanReview(fxStop.c1, 1, '2026-12-17T10:00:00.000Z');
    const stopBodyPath = path.join(fxStop.root, 'stop-body.md');
    fs.writeFileSync(stopBodyPath, '## Summary\n\nClean body.\n');
    const badHoldStop = fxStop.runBin(SHIP_RECEIPT, [
      'stop', '--body', stopBodyPath, '--run', 'p8-stop-fake-hold', '--since', '2026-12-17T09:00:00.000Z',
      '--reason', 'explicit rejected shipping authorization hold active on branch=feat/p8-unverified-hold-stop (a-fake[scope=ship_hold]; outcome=rejected)',
    ]);
    expect(badHoldStop.code).not.toBe(0);
    expect(badHoldStop.out + badHoldStop.err).toContain('no active rejected shipping hold exists');

    // 7. checkWaveConstituentHoldsForContext rejects conflict, settled, and empty-constituent wave records
    const fxWave = makeFixture('feat/p8-wave-states');
    const prevHomeW = process.env.HOME;
    const prevQueueRootW = process.env.GSTACK_QUEUE_ROOT;
    const prevStateRootW = process.env.GSTACK_STATE_ROOT;
    const prevGstackHomeW = process.env.GSTACK_HOME;
    const waveQueueDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p8-wave-q-'));
    cleanups.push(waveQueueDir);
    try {
      process.env.GSTACK_QUEUE_ROOT = waveQueueDir;
      process.env.GSTACK_STATE_ROOT = waveQueueDir;
      process.env.GSTACK_HOME = waveQueueDir;
      const bareOrigin = path.join(fxWave.root, 'origin-bare.git');
      fxWave.git(['init', '--bare', '-q', bareOrigin]);
      fxWave.git(['remote', 'add', 'origin', bareOrigin]);
      fxWave.git(['push', '-q', 'origin', 'main']);
      const repoId = repoIdentity(fxWave.repo);
      const baseCtx = { repoRoot: fxWave.repo, base: 'main', remote: 'origin', gh: () => ({ ok: false, out: '', err: 'unused' }) } as any;
      for (const badState of ['conflict', 'settled'] as const) {
        const wRec: any = {
          schema: 1, kind: 'wave', nonce: 'w-' + badState, repo_key: repoId.key, area: 'lib',
          base: { ref: 'main', sha: fxWave.c1.head }, branch: 'wave/w-' + badState,
          constituents: [{ pr: '101', head: fxWave.c1.head, merge_commit: null }],
          head: fxWave.c1.head, state: badState, conflict: null, superseded_by: null, settled: [], effects: [],
          created_at: '2026-12-17T10:00:00.000Z', updated_at: '2026-12-17T10:00:00.000Z',
        };
        persistQueueRecord(fxWave.repo, [wRec], { push: false, remote: 'origin' });
        const failRes = checkWaveConstituentHoldsForContext(baseCtx, wRec.branch, 'origin', repoId.keys);
        expect(failRes).not.toBeNull();
        expect(failRes?.code).toBe('QUEUE_WAVE_MOVED');
      }
      const emptyRec: any = {
        schema: 1, kind: 'wave', nonce: 'w-empty', repo_key: repoId.key, area: 'lib',
        base: { ref: 'main', sha: fxWave.c1.head }, branch: 'wave/w-empty',
        constituents: [], head: fxWave.c1.head, state: 'pushed', conflict: null, superseded_by: null, settled: [], effects: [],
        created_at: '2026-12-17T10:00:00.000Z', updated_at: '2026-12-17T10:00:00.000Z',
      };
      persistQueueRecord(fxWave.repo, [emptyRec], { push: false, remote: 'origin' });
      const emptyFail = checkWaveConstituentHoldsForContext(baseCtx, emptyRec.branch, 'origin', repoId.keys);
      expect(emptyFail).not.toBeNull();
      expect(emptyFail?.code).toBe('QUEUE_WAVE_UNKNOWN');
    } finally {
      if (prevHomeW === undefined) delete process.env.HOME; else process.env.HOME = prevHomeW;
      if (prevQueueRootW === undefined) delete process.env.GSTACK_QUEUE_ROOT; else process.env.GSTACK_QUEUE_ROOT = prevQueueRootW;
      if (prevStateRootW === undefined) delete process.env.GSTACK_STATE_ROOT; else process.env.GSTACK_STATE_ROOT = prevStateRootW;
      if (prevGstackHomeW === undefined) delete process.env.GSTACK_HOME; else process.env.GSTACK_HOME = prevGstackHomeW;
    }

    // 8. newWave rejects cross-repo fork PRs BEFORE fetching refs/pull/<pr>/head into local git
    const forkFx = trainFixture({ ...TRAIN_POLICY, release_tool: null, release_outputs: [], min_gstack_version: '1.112.0.0', changelog_fragments: { dir: 'changelog.d' } });
    try {
      const h1 = fragmentPr(forkFx, '31', '- #31 wave base 1\n');
      const h2 = fragmentPr(forkFx, '32', '- #32 wave base 2\n');
      const forkPr = fragmentPr(forkFx, '33', '- #33 fork pr\n');
      // Create an un-fetched commit only on origin refs/pull/33/head by rewriting origin ref and pruning local copy
      const forkClone = fs.mkdtempSync(path.join(os.tmpdir(), 'p8-fork-clone-'));
      cleanups.push(forkClone);
      const rClone = spawnSync('git', ['clone', '-q', forkFx.repo.origin, forkClone], { encoding: 'utf8', timeout: 30_000 });
      expect(rClone.status).toBe(0);
      spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: forkClone, encoding: 'utf8', timeout: 10_000 });
      spawnSync('git', ['config', 'user.name', 'Test'], { cwd: forkClone, encoding: 'utf8', timeout: 10_000 });
      fs.writeFileSync(path.join(forkClone, 'fork-untrusted.txt'), 'untrusted fork content\n');
      spawnSync('git', ['add', 'fork-untrusted.txt'], { cwd: forkClone, encoding: 'utf8', timeout: 10_000 });
      spawnSync('git', ['commit', '-q', '-m', 'untrusted fork commit'], { cwd: forkClone, encoding: 'utf8', timeout: 10_000 });
      const unfetchedForkSha = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: forkClone, encoding: 'utf8', timeout: 10_000 }).stdout.trim();
      expect(spawnSync('git', ['push', '-q', '-f', 'origin', 'HEAD:refs/pull/33/head'], { cwd: forkClone, encoding: 'utf8', timeout: 30_000 }).status).toBe(0);
      expect(spawnSync('git', ['cat-file', '-e', unfetchedForkSha + '^{commit}'], { cwd: forkFx.repo.work, encoding: 'utf8', timeout: 10_000 }).status).not.toBe(0);
      forkFx.write(d => {
        d.prs['33'] = {
          ...d.prs['33']!,
          headRefOid: unfetchedForkSha,
          isCrossRepository: true,
        };
      });
      expect(forkPr).toBeTruthy();
      const waveRes = runTrainQueue(forkFx, ['wave', 'build', '--prs', '31@' + h1 + ',32@' + h2 + ',33@' + unfetchedForkSha]);
      expect(waveRes.status).not.toBe(0);
      expect(waveRes.out + waveRes.err).toContain('QUEUE_TRAIN_UNTRUSTED');
      expect(spawnSync('git', ['cat-file', '-e', unfetchedForkSha + '^{commit}'], { cwd: forkFx.repo.work, encoding: 'utf8', timeout: 10_000 }).status).not.toBe(0);
      const waveRefs = spawnSync('git', ['for-each-ref', 'refs/gstack/wave/pr-33'], { cwd: forkFx.repo.work, encoding: 'utf8', timeout: 10_000 }).stdout.trim();
      expect(waveRefs).toBe('');
    } finally {
      cleanupRestamp(forkFx.repo);
    }
  }, 60_000);

  test('same-HEAD persisted_state_corrupt_json is not shadowed by gstack-ship-receipt stop and live corrupt state fails closed until cleared', () => {
    const fx = makeFixture('feat/corrupt-json-stop-shadow');
    const stateFile = convergenceStatePath(fx.env, fx.slug, fx.branch);
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, '{"pilot_config": {broken json');

    fs.mkdirSync(path.dirname(fx.reviewLog), { recursive: true });
    fs.appendFileSync(fx.reviewLog, JSON.stringify({
      skill: 'review', via: 'ship', pass: 1,
      commit: fx.c1.head.slice(0, 7), commit_full: fx.c1.head, tree: fx.c1.tree,
      status: 'issues_found', completed: true, converged: false,
      issues_found: 0, critical: 0, informational: 0, findings: [],
      review_binding: { state: 'incomplete', start_wtree: fx.c1.tree, end_wtree: fx.c1.tree },
      timestamp: '2026-12-17T10:00:00.000Z',
    }) + '\n');
    recordCapRefusal(fx.repo, fx.env, {
      reason: 'REVIEW_STOPPED: convergence fail-closed: persisted_state_corrupt_json',
      base: 'main',
    });
    const bodyPath = path.join(fx.root, 'pr-corrupt.md');
    fs.writeFileSync(bodyPath, '## Summary\n\nCorrupt state test.\n');
    const stopRes = fx.runBin(SHIP_RECEIPT, [
      'stop', '--body', bodyPath, '--run', 'corrupt-stop-1',
      '--since', '2026-12-17T00:00:00Z',
      '--reason', 'REVIEW_STOPPED: convergence fail-closed: persisted_state_corrupt_json',
    ]);
    expect(stopRes.code, stopRes.err).toBe(0);
    const bodyAfterStop = fs.readFileSync(bodyPath, 'utf8');

    // 1. Live corrupt convergence-state.json blocks same-HEAD c1 even after cmdStop appends source:'stop'
    const c1WhileCorrupt = unresolvedCapStopAt(fx.repo, fx.env, {
      branch: fx.branch, head: fx.c1.head, body: bodyAfterStop, base: 'main',
    });
    expect(c1WhileCorrupt.blocked).toBe(true);
    if (c1WhileCorrupt.blocked) expect(c1WhileCorrupt.reason).toContain('persisted_state_corrupt_json');

    // 2. Live corrupt convergence-state.json also blocks c2 until the corrupt file on disk is repaired/removed
    const c2 = fx.commit('src/corrupt-fix.ts', 'export const fixed = true;\n', 'follow-up c2');
    const c2WhileCorrupt = unresolvedCapStopAt(fx.repo, fx.env, {
      branch: fx.branch, head: c2.head, body: bodyAfterStop, base: 'main',
    });
    expect(c2WhileCorrupt.blocked).toBe(true);
    if (c2WhileCorrupt.blocked) expect(c2WhileCorrupt.reason).toContain('persisted_state_corrupt_json');

    // 3. Even after removing corrupt convergence-state.json, unreviewed same-HEAD c1 stays blocked (trailing source:'stop' cannot shadow c1 cap-refusal)
    fs.rmSync(stateFile, { force: true });
    const c1AfterRm = unresolvedCapStopAt(fx.repo, fx.env, {
      branch: fx.branch, head: fx.c1.head, body: bodyAfterStop, base: 'main',
    });
    expect(c1AfterRm.blocked).toBe(true);

    // 4. Clean follow-up c2 with healthy disk state unblocks cleanly
    fx.appendCleanReview(c2, 2, '2026-12-17T12:00:00.000Z');
    const c2Clean = unresolvedCapStopAt(fx.repo, fx.env, {
      branch: fx.branch, head: c2.head, body: bodyAfterStop, base: 'main',
    });
    expect(c2Clean.blocked).toBe(false);
  }, 60_000);
});