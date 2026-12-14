/**
 * Two-level anti-shelving lifecycle unit & git-fixture tests (lib/outcome-lifecycle.ts).
 * Zero external LLM spend; 100% deterministic across Linux, macOS, and Windows.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  checkOutcomeDispatchGuard,
  checkOutcomeRetry,
  hasRepoOutcomes,
  listRepoOutcomesStrict,
  readOutcomeRowsStrict,
  recordOutcome,
} from '../lib/outcome-lifecycle';
import {
  evaluateDispatchGate,
  recordBranchStop,
  unresolvedCapStopAt,
} from '../lib/branch-review-rounds';
import { changeRunRecord } from '../lib/ship-run-record';
import { spawnSync } from '../lib/spawn-sync';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function mkGitFixture(branch = 'feat/relay-v1') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-outcome-fx-'));
  dirs.push(root);
  const repo = path.join(root, 'repo');
  const state = path.join(root, 'state');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(state, { recursive: true });
  const git = (...args: string[]) => {
    const r = spawnSync('git', args, {
      cwd: repo,
      encoding: 'utf8',
      timeout: 15_000,
      env: { ...process.env, GIT_AUTHOR_NAME: 'Test Dev', GIT_AUTHOR_EMAIL: 'dev@example.com', GIT_COMMITTER_NAME: 'Test Dev', GIT_COMMITTER_EMAIL: 'dev@example.com' },
    });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
    return (r.stdout ?? '').trim();
  };
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'README.md'), 'init\n');
  fs.writeFileSync(path.join(repo, 'app.ts'), 'export const v = 0;\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  git('checkout', '-q', '-b', branch);
  const env = { ...process.env, GSTACK_STATE_ROOT: state, GSTACK_APPROVALS_MIRROR: '0', GSTACK_PROJECT_SLUG: 'demo-repo' };
  const commit = (file: string, content: string, msg: string) => {
    fs.writeFileSync(path.join(repo, file), content);
    git('add', file);
    git('commit', '-q', '-m', msg);
    return git('rev-parse', 'HEAD');
  };
  const head = () => git('rev-parse', 'HEAD');
  const tree = () => git('rev-parse', 'HEAD^{tree}');
  return { root, repo, state, env, git, commit, head, tree };
}

const NOW = new Date('2026-12-14T14:00:00Z');
const FUTURE_CP = '2026-12-17T18:00:00Z';

describe('Replay Fixture 1: high-value abstraction capped at 2/2 with blocking repros', () => {
  test('keeps parent outcome OPEN (implementation_rejected), blocks identical/rebased fresh-PR cap resets, allows distinct Path B mechanism', () => {
    const fx = mkGitFixture('feat/relay-v1');
    const badHead = fx.commit('app.ts', 'export function relay() { return "buggy-v1"; }\n', 'feat: relay v1');
    const badTree = fx.tree();

    // Level 1: 2/2 cap stop recorded with 5 blocking stateful-schedule repros
    const stopped = recordBranchStop(fx.repo, fx.env, {
      run: 'ship-run-p10',
      head: badHead,
      tree: badTree,
      passes: 2,
      unresolvedBlockers: [
        'app.ts:1:expired-send-terminates-fresh-grant',
        'app.ts:1:equal-deadline-retry-starvation',
        'app.ts:1:scrolled-replay-starvation',
        'app.ts:1:stalled-history-masks-terminal',
        'app.ts:1:eviction-sends-after-terminal',
      ],
      reason: 'PR_ROUND_CAP',
    });
    expect(stopped.ok).toBe(true);

    // Level 2: record implementation_rejected keeping parent OPEN for Path B
    const rec = recordOutcome(fx.repo, fx.env, {
      parentId: 'OUTCOME-RELAY-101',
      status: 'implementation_rejected',
      path: 'path_b_reproducer_retry',
      owner: 'Relay Maintainer',
      checkpoint: FUTURE_CP,
      evidence: `${badHead}:test/relay-5-schedule-repros.test.ts`,
      mechanism: 'mutable-in-memory-history-window',
      nextStep: 'retire PR; build single-writer durable mailbox backed by the 5 schedule repros',
      base: 'main',
    }, NOW);
    expect('code' in rec).toBe(false);
    if ('code' in rec) return;
    expect(rec.record.parent_state).toBe('open');
    expect(rec.record.outcome_status).toBe('implementation_rejected');
    expect(rec.record.revision.product_patch_id).toMatch(/^[0-9a-f]{40}$/);
    expect(hasRepoOutcomes(fx.repo, fx.env)).toBe(true);

    // Level 1 stays fail-closed on the capped branch
    const capCheck = unresolvedCapStopAt(fx.repo, fx.env, { head: badHead, tree: badTree });
    expect(capCheck.blocked).toBe(true);
    const thirdRound = evaluateDispatchGate(fx.repo, fx.env, { kind: 'pass', base: 'main', nextStep: 'full' });
    expect(thirdRound?.allowed).toBe(false);

    // Same-branch Path B retry refused
    const sameBranchRetry = checkOutcomeRetry(fx.repo, fx.env, {
      parentId: 'OUTCOME-RELAY-101',
      mechanism: 'durable-mailbox-v2',
      reproducer: 'test/relay-5-schedule-repros.test.ts',
      base: 'main',
    });
    expect('code' in sameBranchRetry && sameBranchRetry.code).toBe('OUTCOME_CAP_RESET_REFUSED');

    // NC1a: Fresh branch with identical commit/tree refused (even with --parent omitted in evaluateDispatchGate)
    fx.git('checkout', '-q', '-b', 'feat/relay-v1-clone');
    const cloneGate = evaluateDispatchGate(fx.repo, fx.env, { kind: 'pass', base: 'main', nextStep: 'full' });
    expect(cloneGate?.allowed).toBe(false);
    expect(cloneGate?.reason).toContain('OUTCOME_CAP_RESET_REFUSED');

    // NC1b: Advance main and cherry-pick/rebase IDENTICAL code onto new main (tree changes, product_patch_id matches!)
    fx.git('checkout', '-q', 'main');
    fx.commit('unrelated.txt', 'base moved forward\n', 'chore: advance main');
    fx.git('checkout', '-q', '-b', 'feat/relay-v1-rebased');
    fx.commit('app.ts', 'export function relay() { return "buggy-v1"; }\n', 'feat: relay v1 rebased');
    expect(fx.tree()).not.toBe(badTree); // tree differs because main moved
    const rebasedRetry = checkOutcomeRetry(fx.repo, fx.env, {
      parentId: 'OUTCOME-RELAY-101',
      mechanism: 'durable-mailbox-v2',
      reproducer: 'test/relay-5-schedule-repros.test.ts',
      base: 'main',
    });
    expect('code' in rebasedRetry && rebasedRetry.code).toBe('OUTCOME_CAP_RESET_REFUSED');
    const rebasedGate = evaluateDispatchGate(fx.repo, fx.env, { kind: 'pass', base: 'main', nextStep: 'full' });
    expect(rebasedGate?.allowed).toBe(false);
    expect(rebasedGate?.reason).toContain('OUTCOME_CAP_RESET_REFUSED');

    // Genuine Path B: fresh branch with distinct mechanism and distinct implementation passes both checks
    fx.git('checkout', '-q', 'main');
    fx.git('checkout', '-q', '-b', 'feat/relay-v2-mailbox');
    fx.commit('app.ts', 'export function relay(seq: number) { return { seq, durable: true }; }\n', 'feat: durable mailbox');
    const dupMech = checkOutcomeRetry(fx.repo, fx.env, {
      parentId: 'OUTCOME-RELAY-101',
      mechanism: '  Mutable-In-Memory-History-Window  ',
      reproducer: 'test/relay-5-schedule-repros.test.ts',
      base: 'main',
    });
    expect('code' in dupMech && dupMech.code).toBe('OUTCOME_RECORD_INVALID');

    const okRetry = checkOutcomeRetry(fx.repo, fx.env, {
      parentId: 'OUTCOME-RELAY-101',
      mechanism: 'single-writer-durable-mailbox',
      reproducer: 'test/relay-5-schedule-repros.test.ts',
      base: 'main',
    });
    expect('ok' in okRetry && okRetry.ok).toBe(true);
    if ('ok' in okRetry) {
      expect(okRetry.attempt).toBe(2);
      expect(okRetry.priorRejected).toBe(1);
    }
    const freshGate = evaluateDispatchGate(fx.repo, fx.env, { kind: 'pass', base: 'main', nextStep: 'full' });
    expect(freshGate?.allowed).toBe(true);

    // Same retired branch name carrying rejected tree/patch on a fresh machine (no review-rounds/) still blocks
    fx.git('checkout', '-q', 'feat/relay-v1');
    const sameBranchGuard = checkOutcomeDispatchGuard(fx.repo, fx.env, { branch: 'feat/relay-v1', head: badHead, tree: badTree }, { base: 'main' });
    expect(sameBranchGuard.blocked).toBe(true);
    if (sameBranchGuard.blocked) expect(sameBranchGuard.code).toBe('OUTCOME_CAP_RESET_REFUSED');
  }, 30_000);
});

describe('Replay Fixture 2: planning/architecture revision blocked on boundary', () => {
  test('marks temporarily_blocked (open) with owner + checkpoint and refuses silent shelving or bad checkpoints', () => {
    const fx = mkGitFixture('plan/durable-queue');
    const rec = recordOutcome(fx.repo, fx.env, {
      parentId: 'OUTCOME-PLAN-202',
      status: 'temporarily_blocked',
      path: 'path_b_reproducer_retry',
      owner: 'Architecture Lead',
      checkpoint: FUTURE_CP,
      evidence: 'plans/queue-v2/postmortem.md#dissent-worker-local-index',
      nextStep: 'wait for two real blocked tasks before choosing transport vs worker-local index',
      stopKind: 'plan',
      stopRun: 'plan-queue-rev2-20261213',
    }, NOW);
    expect('code' in rec).toBe(false);
    if ('code' in rec) return;
    expect(rec.record.parent_state).toBe('open');
    expect(rec.record.outcome_status).toBe('temporarily_blocked');
    expect(rec.record.revision.head).toBe('plan-only');

    // A code-level temporarily_blocked outcome defaults to rounds=0 and does not falsely block resuming on a fresh branch
    const bh = fx.commit('queue.ts', 'export const q = 1;\n', 'blocked draft');
    const bt = fx.git('rev-parse', 'HEAD^{tree}');
    const codeBlocked = recordOutcome(fx.repo, fx.env, {
      parentId: 'OUTCOME-PLAN-203',
      status: 'temporarily_blocked',
      path: 'path_b_reproducer_retry',
      owner: 'Architecture Lead',
      checkpoint: FUTURE_CP,
      evidence: `${bh}:blocked-on-upstream-api`,
      nextStep: 'wait for upstream api v2 release',
      base: 'main',
    }, NOW);
    expect('code' in codeBlocked).toBe(false);
    if (!('code' in codeBlocked)) expect(codeBlocked.record.revision.rounds).toBe(0);
    expect(checkOutcomeDispatchGuard(fx.repo, fx.env, { branch: 'feat/resume-queue', head: bh, tree: bt }, { base: 'main' }).blocked).toBe(false);

    // Silent shelving without rationale/authority/words/dead-end refused
    const silentClose = recordOutcome(fx.repo, fx.env, {
      parentId: 'OUTCOME-PLAN-202',
      status: 'objective_invalidated',
      path: 'path_c_abandon_supersede',
      owner: 'Architecture Lead',
      evidence: 'plans/queue-v2/postmortem.md',
      stopKind: 'plan',
    }, NOW);
    expect('code' in silentClose && silentClose.code).toBe('OUTCOME_ABANDON_UNAPPROVED');

    // Past checkpoint, >90d checkpoint, invalid date, placeholder owner, and gstack owner refused
    for (const bad of [
      { checkpoint: '2026-12-10T00:00:00Z' },
      { checkpoint: '2027-06-01T00:00:00Z' },
      { checkpoint: '2027-02-30T12:00:00Z' },
      { owner: 'unassigned' },
      { owner: 'gstack' },
      { evidence: 'none' },
    ]) {
      const r = recordOutcome(fx.repo, fx.env, {
        parentId: 'OUTCOME-PLAN-202',
        status: 'temporarily_blocked',
        path: 'path_b_reproducer_retry',
        owner: 'Architecture Lead',
        checkpoint: FUTURE_CP,
        evidence: 'plans/queue-v2/postmortem.md',
        nextStep: 'wait for two real blocked tasks',
        stopKind: 'plan',
        ...bad,
      }, NOW);
      expect('code' in r && r.code).toBe('OUTCOME_RECORD_INVALID');
    }
  }, 30_000);
});

describe('Replay Fixture 3: true dead end (empirical falsification & >=2 failed mechanisms)', () => {
  test('allows clean objective_invalidated closure on empirical falsification and blocks retries afterwards', () => {
    const fx = mkGitFixture('exp/dead-end');
    const close = recordOutcome(fx.repo, fx.env, {
      parentId: 'OUTCOME-DEAD-301',
      status: 'objective_invalidated',
      path: 'path_c_abandon_supersede',
      owner: 'Eval Lead',
      evidence: 'results/falsified-benchmark.md',
      rationale: 'Controlled benchmark showed zero lift over deterministic baseline across 100 samples',
      authority: 'Project Owner',
      words: 'Close this track and archive the findings',
      deadEnd: 'empirical_falsification',
      writeup: 'docs/shelved/dead-end-301.md',
      stopKind: 'plan',
    }, NOW);
    expect('code' in close).toBe(false);
    if ('code' in close) return;
    expect(close.record.parent_state).toBe('closed');
    expect(close.record.dead_end_condition).toBe('empirical_falsification');

    // Retry and further open updates against closed dead end are refused
    const retryClosed = checkOutcomeRetry(fx.repo, fx.env, {
      parentId: 'OUTCOME-DEAD-301',
      mechanism: 'new-try',
      reproducer: 'test/repro.test.ts',
    });
    expect('code' in retryClosed && retryClosed.code).toBe('OUTCOME_DEAD_END_UNMET');
    const reopenAttempt = recordOutcome(fx.repo, fx.env, {
      parentId: 'OUTCOME-DEAD-301',
      status: 'temporarily_blocked',
      path: 'path_b_reproducer_retry',
      owner: 'Eval Lead',
      checkpoint: FUTURE_CP,
      evidence: 'results/falsified-benchmark.md',
      nextStep: 'reopen check',
      stopKind: 'plan',
    }, NOW);
    expect('code' in reopenAttempt && reopenAttempt.code).toBe('OUTCOME_DEAD_END_UNMET');
  }, 30_000);

  test('two_failed_mechanisms requires >= 2 distinct rejected mechanisms in ledger', () => {
    const fx = mkGitFixture('exp/mech-1');
    fx.commit('app.ts', 'export const m = 1;\n', 'mech 1');
    expect('code' in recordOutcome(fx.repo, fx.env, {
      parentId: 'OUTCOME-DEAD-302',
      status: 'implementation_rejected',
      path: 'path_b_reproducer_retry',
      owner: 'Core Lead',
      checkpoint: FUTURE_CP,
      evidence: 'test/mech1.test.ts',
      mechanism: 'polling-loop-v1',
      base: 'main',
    }, NOW)).toBe(false);

    // Only 1 failed mechanism -> refused
    const premature = recordOutcome(fx.repo, fx.env, {
      parentId: 'OUTCOME-DEAD-302',
      status: 'objective_invalidated',
      path: 'path_c_abandon_supersede',
      owner: 'Core Lead',
      evidence: 'test/mech1.test.ts',
      rationale: 'Both approaches failed',
      authority: 'Project Owner',
      words: 'Close after two mechanisms failed',
      deadEnd: 'two_failed_mechanisms',
    }, NOW);
    expect('code' in premature && premature.code).toBe('OUTCOME_DEAD_END_UNMET');

    // Add 2nd distinct rejected mechanism on a fresh branch
    fx.git('checkout', '-q', 'main');
    fx.git('checkout', '-q', '-b', 'exp/mech-2');
    fx.commit('app.ts', 'export const m = 2;\n', 'mech 2');
    expect('code' in recordOutcome(fx.repo, fx.env, {
      parentId: 'OUTCOME-DEAD-302',
      status: 'implementation_rejected',
      path: 'path_b_reproducer_retry',
      owner: 'Core Lead',
      checkpoint: FUTURE_CP,
      evidence: 'test/mech2.test.ts',
      mechanism: 'event-stream-v2',
      base: 'main',
    }, NOW)).toBe(false);

    // Now 2 distinct mechanisms exist -> Path C closure succeeds cleanly
    const closed = recordOutcome(fx.repo, fx.env, {
      parentId: 'OUTCOME-DEAD-302',
      status: 'objective_invalidated',
      path: 'path_c_abandon_supersede',
      owner: 'Core Lead',
      evidence: 'test/mech2.test.ts',
      rationale: 'Both polling and event-stream designs hit irreducible upstream rate limits',
      authority: 'Project Owner',
      words: 'Close OUTCOME-DEAD-302 after two distinct mechanisms failed',
      deadEnd: 'two_failed_mechanisms',
      writeup: 'docs/shelved/dead-302.md',
    }, NOW);
    expect('code' in closed).toBe(false);
    if (!('code' in closed)) expect(closed.record.parent_state).toBe('closed');
  }, 30_000);
});

describe('Negative Controls: Path A bound, unapproved close, R12 preservation, secrets & fixture mirror isolation', () => {
  test('NC2: >1 surgical Path A retry on same cap-stopped branch is refused in both recordOutcome and dispatch guard', () => {
    const fx = mkGitFixture('feat/narrow-fix');
    const h1 = fx.commit('app.ts', 'export const v = 1;\n', 'fix 1');
    const firstA = recordOutcome(fx.repo, fx.env, {
      parentId: 'OUTCOME-PATHA-401',
      status: 'implementation_rejected',
      path: 'path_a_ruled_finish',
      owner: 'Lane Lead',
      checkpoint: FUTURE_CP,
      evidence: `${h1}:test/narrow.test.ts`,
      targetHead: h1,
      base: 'main',
    }, NOW);
    expect('code' in firstA).toBe(false);
    // Allowed on exact single target head h1
    expect(checkOutcomeDispatchGuard(fx.repo, fx.env, { branch: 'feat/narrow-fix', head: h1, tree: fx.tree() }, { base: 'main', nextStep: 'targeted' }).blocked).toBe(false);

    // Second post-cap edit h2 -> refused by both recordOutcome AND checkOutcomeDispatchGuard
    const h2 = fx.commit('app.ts', 'export const v = 2;\n', 'fix 2');
    const secondA = recordOutcome(fx.repo, fx.env, {
      parentId: 'OUTCOME-PATHA-401',
      status: 'implementation_rejected',
      path: 'path_a_ruled_finish',
      owner: 'Lane Lead',
      checkpoint: FUTURE_CP,
      evidence: `${h2}:test/narrow.test.ts`,
      targetHead: h2,
      base: 'main',
    }, NOW);
    expect('code' in secondA && secondA.code).toBe('OUTCOME_PATH_A_EXHAUSTED');
    const guard = checkOutcomeDispatchGuard(fx.repo, fx.env, { branch: 'feat/narrow-fix', head: h2, tree: fx.tree() }, { base: 'main', nextStep: 'targeted' });
    expect(guard.blocked && guard.code).toBe('OUTCOME_PATH_A_EXHAUSTED');
  }, 30_000);

  test('NC3: unapproved abandonment (gstack authority, self-supersede, open /ship run without --owner-ref) is refused', () => {
    const fx = mkGitFixture('feat/abandon-check');
    fx.commit('app.ts', 'export const v = 1;\n', 'work');

    const selfAuth = recordOutcome(fx.repo, fx.env, {
      parentId: 'OUTCOME-AB-402',
      status: 'objective_invalidated',
      path: 'path_c_abandon_supersede',
      owner: 'Core Lead',
      evidence: 'test/a.test.ts',
      rationale: 'Too hard',
      authority: 'gstack',
      words: 'closing myself',
      deadEnd: 'owner_cancelled',
    }, NOW);
    expect('code' in selfAuth && selfAuth.code).toBe('OUTCOME_ABANDON_UNAPPROVED');

    const selfSup = recordOutcome(fx.repo, fx.env, {
      parentId: 'OUTCOME-AB-402',
      status: 'objective_invalidated',
      path: 'path_c_abandon_supersede',
      owner: 'Core Lead',
      evidence: 'test/a.test.ts',
      rationale: 'Replaced',
      authority: 'Project Owner',
      words: 'superseded',
      deadEnd: 'superseded_by:OUTCOME-AB-402',
    }, NOW);
    expect('code' in selfSup && selfSup.code).toBe('OUTCOME_ABANDON_UNAPPROVED');

    // Open /gstack-ship run requires --owner-ref to close
    expect(changeRunRecord(fx.repo, 'preflight', 'run-open-1').ok).toBe(true);
    const noRef = recordOutcome(fx.repo, fx.env, {
      parentId: 'OUTCOME-AB-402',
      status: 'objective_invalidated',
      path: 'path_c_abandon_supersede',
      owner: 'Core Lead',
      evidence: 'test/a.test.ts',
      rationale: 'Superseded by new design',
      authority: 'Project Owner',
      words: 'Use OUTCOME-AB-403 instead',
      deadEnd: 'superseded_by:OUTCOME-AB-403',
    }, NOW);
    expect('code' in noRef && noRef.code).toBe('OUTCOME_ABANDON_UNAPPROVED');

    const withRef = recordOutcome(fx.repo, fx.env, {
      parentId: 'OUTCOME-AB-402',
      status: 'objective_invalidated',
      path: 'path_c_abandon_supersede',
      owner: 'Core Lead',
      evidence: 'test/a.test.ts',
      rationale: 'Superseded by new design',
      authority: 'Project Owner',
      words: 'Use OUTCOME-AB-403 instead',
      ownerRef: 'CREW-10:msg_01abc',
      deadEnd: 'superseded_by:OUTCOME-AB-403',
    }, NOW);
    expect('code' in withRef).toBe(false);
  }, 30_000);

  test('NC4 & NC5: secret scanning refuses tokens, fixture mirror stays contained inside os.tmpdir(), and outcome rows never clear R12 blockers', () => {
    const fx = mkGitFixture('feat/security-check');
    const h = fx.commit('app.ts', 'export const s = 1;\n', 'work');
    const t = fx.tree();
    expect(recordBranchStop(fx.repo, fx.env, {
      run: 'run-r12',
      head: h,
      tree: t,
      passes: 2,
      unresolvedBlockers: ['app.ts:1:auth-bypass'],
      reason: 'PR_ROUND_CAP',
    }).ok).toBe(true);

    // Secret-like token refused before write (constructed dynamically so source carries no literal token)
    const fakeToken = ['ghp', 'a'.repeat(36)].join('_');
    const secretRes = recordOutcome(fx.repo, fx.env, {
      parentId: 'OUTCOME-SEC-405',
      status: 'temporarily_blocked',
      path: 'path_b_reproducer_retry',
      owner: 'Security Lead',
      checkpoint: FUTURE_CP,
      evidence: fakeToken,
      nextStep: 'wait for token rotation',
      base: 'main',
    }, NOW);
    expect('code' in secretRes && secretRes.code).toBe('APPROVAL_RECORD_SECRET');
    const secRead = readOutcomeRowsStrict(fx.repo, fx.env, 'OUTCOME-SEC-405');
    expect(secRead.error).toBeUndefined();
    expect(secRead.rows).toHaveLength(0);

    // Fixture mirror inside os.tmpdir() works; outside os.tmpdir() is refused while keeping local row
    const insideMirror = path.join(fx.root, 'mirror-inside');
    const envInside = { ...fx.env, GSTACK_CAPY: '1', GSTACK_APPROVALS_MIRROR: '1', GSTACK_OUTCOMES_DIR: insideMirror };
    const okRec = recordOutcome(fx.repo, envInside, {
      parentId: 'OUTCOME-SEC-405',
      status: 'implementation_rejected',
      path: 'path_b_reproducer_retry',
      owner: 'Security Lead',
      checkpoint: FUTURE_CP,
      evidence: `${h}:test/auth-bypass.test.ts`,
      base: 'main',
    }, NOW);
    expect('code' in okRec).toBe(false);
    if (!('code' in okRec)) {
      expect(okRec.mirrorError).toBeUndefined();
      expect(okRec.loc.mirror && fs.existsSync(okRec.loc.mirror)).toBe(true);
    }
    const insideList = listRepoOutcomesStrict(fx.repo, envInside);
    expect(insideList.error).toBeUndefined();
    expect(insideList.rows).toHaveLength(1);

    // Recording Level 2 outcome NEVER waives the unresolved R12 blocker or unlocks 3rd round
    expect(unresolvedCapStopAt(fx.repo, envInside, { head: h, tree: t }).blocked).toBe(true);
    expect(evaluateDispatchGate(fx.repo, envInside, { kind: 'pass', base: 'main', nextStep: 'full' })?.allowed).toBe(false);

    // External mirror path outside os.tmpdir() is refused in fixture runs
    const outsideEnv = { ...fx.env, GSTACK_CAPY: '1', GSTACK_APPROVALS_MIRROR: '1', GSTACK_OUTCOMES_DIR: '/var/tmp/gstack-should-not-write-outcomes' };
    const refusedMirror = recordOutcome(fx.repo, outsideEnv, {
      parentId: 'OUTCOME-SEC-406',
      status: 'temporarily_blocked',
      path: 'path_b_reproducer_retry',
      owner: 'Security Lead',
      checkpoint: FUTURE_CP,
      evidence: 'test/auth-bypass.test.ts',
      nextStep: 'wait for external mirror fix',
      stopKind: 'plan',
    }, NOW);
    expect('code' in refusedMirror).toBe(false);
    if (!('code' in refusedMirror)) {
      expect(refusedMirror.mirrorError?.code).toBe('APPROVAL_RECORD_WRITE_FAILED');
    }
  }, 30_000);
});

describe('Pass 1 security, state-matrix, and cross-cutting hardening regressions', () => {
  test('refuses secrets in stopRun, ownerRef, and superseded_by deadEnd, and validates stopRun shape', () => {
    const fx = mkGitFixture('feat/sec-fields');
    const h = fx.commit('app.ts', 'export const v = 99;\n', 'change');
    const tok = ['ghp', 'A'.repeat(36)].join('_');
    for (const extra of [
      { stopRun: tok },
      { ownerRef: `A-1:${tok}` },
      { deadEnd: `superseded_by:${tok}` },
    ]) {
      const r = recordOutcome(fx.repo, fx.env, {
        parentId: 'OUTCOME-SEC-FIELDS',
        status: 'objective_invalidated',
        path: 'path_c_abandon_supersede',
        owner: 'Security Lead',
        evidence: `${h}:report.md`,
        rationale: 'Falsified by benchmark',
        authority: 'Project Owner',
        words: 'Close this objective',
        deadEnd: 'empirical_falsification',
        ...extra,
      }, NOW);
      expect('code' in r && r.code).toBe('APPROVAL_RECORD_SECRET');
    }
    const badStopRun = recordOutcome(fx.repo, fx.env, {
      parentId: 'OUTCOME-SEC-FIELDS',
      status: 'temporarily_blocked',
      path: 'path_b_reproducer_retry',
      owner: 'Security Lead',
      checkpoint: FUTURE_CP,
      evidence: 'report.md',
      stopKind: 'plan',
      stopRun: 'bad stop run with spaces',
    }, NOW);
    expect('code' in badStopRun && badStopRun.code).toBe('OUTCOME_RECORD_INVALID');
  }, 30_000);

  test('--branch fingerprints the named branch rather than checked-out main', () => {
    const fx = mkGitFixture('feat/branch-fp-v1');
    const h1 = fx.commit('app.ts', 'export const v = 42;\n', 'v1');
    const t1 = fx.git('rev-parse', 'HEAD^{tree}');
    fx.git('checkout', '-q', '-b', 'feat/branch-fp-clone');
    fx.git('checkout', '-q', 'main');
    const mainHead = fx.head();
    const mainTree = fx.git('rev-parse', 'HEAD^{tree}');

    const rec = recordOutcome(fx.repo, fx.env, {
      parentId: 'OUTCOME-BR-FP',
      status: 'implementation_rejected',
      path: 'path_b_reproducer_retry',
      owner: 'Maintainer',
      checkpoint: FUTURE_CP,
      evidence: `${h1}:repro.test.ts`,
      branch: 'feat/branch-fp-v1',
      base: 'main',
    }, NOW);
    expect('code' in rec).toBe(false);
    if ('code' in rec) return;
    expect(rec.record.revision.head).toBe(h1);
    expect(rec.record.revision.branch).toBe('feat/branch-fp-v1');

    // main itself is not blocked; the cloned branch IS blocked both in guard and check-retry --branch
    expect(checkOutcomeDispatchGuard(fx.repo, fx.env, { branch: 'main', head: mainHead, tree: mainTree }, { base: 'main' }).blocked).toBe(false);
    const cloneGuard = checkOutcomeDispatchGuard(fx.repo, fx.env, { branch: 'feat/branch-fp-clone', head: h1, tree: t1 }, { base: 'main' });
    expect(cloneGuard.blocked).toBe(true);
    const cloneRetry = checkOutcomeRetry(fx.repo, fx.env, {
      parentId: 'OUTCOME-BR-FP',
      mechanism: 'distinct-design',
      reproducer: 'repro.test.ts',
      branch: 'feat/branch-fp-clone',
      base: 'main',
    });
    expect('code' in cloneRetry && cloneRetry.code).toBe('OUTCOME_CAP_RESET_REFUSED');

    // Unresolved --branch fails closed
    const badBr = recordOutcome(fx.repo, fx.env, {
      parentId: 'OUTCOME-BR-FP',
      status: 'implementation_rejected',
      path: 'path_b_reproducer_retry',
      owner: 'Maintainer',
      checkpoint: FUTURE_CP,
      evidence: 'repro.test.ts',
      branch: 'no-such-branch',
      base: 'main',
    }, NOW);
    expect('code' in badBr && badBr.code).toBe('OUTCOME_RECORD_INVALID');
  }, 30_000);

  test('state-matrix cells & invariants: Path A done/receipt enforcement, Path B branch retirement, temporarily_blocked rules, two_failed_mechanisms dedup, and close non-poisoning', () => {
    const fx = mkGitFixture('feat/sm-path-a');
    const h1 = fx.commit('app.ts', 'export const v = 1;\n', 'v1');
    const t1 = fx.git('rev-parse', 'HEAD^{tree}');

    // 1. temporarily_blocked refuses path_a_ruled_finish
    const badPair = recordOutcome(fx.repo, fx.env, {
      parentId: 'OUTCOME-SM-TB',
      status: 'temporarily_blocked',
      path: 'path_a_ruled_finish',
      owner: 'Lead',
      checkpoint: FUTURE_CP,
      evidence: `${h1}:blocked`,
      base: 'main',
    }, NOW);
    expect('code' in badPair && badPair.code).toBe('OUTCOME_RECORD_INVALID');

    // 2. temporarily_blocked × check-retry (priorRejected=0, attempt=1) and × close (does not poison dispatch)
    const tb = recordOutcome(fx.repo, fx.env, {
      parentId: 'OUTCOME-SM-TB',
      status: 'temporarily_blocked',
      path: 'path_b_reproducer_retry',
      owner: 'Lead',
      checkpoint: FUTURE_CP,
      evidence: 'plans/upstream-dep.md',
      nextStep: 'wait for upstream dependency',
      stopKind: 'plan',
    }, NOW);
    expect('code' in tb).toBe(false);
    const tbRetry = checkOutcomeRetry(fx.repo, fx.env, {
      parentId: 'OUTCOME-SM-TB',
      mechanism: 'unblocked-approach',
      reproducer: 'test/repro.test.ts',
      base: 'main',
    });
    expect('ok' in tbRetry && tbRetry.ok && tbRetry.priorRejected === 0 && tbRetry.attempt === 1).toBe(true);
    const tbClose = recordOutcome(fx.repo, fx.env, {
      parentId: 'OUTCOME-SM-TB',
      status: 'objective_invalidated',
      path: 'path_c_abandon_supersede',
      owner: 'Lead',
      evidence: 'plans/upstream-dep.md',
      rationale: 'Upstream removed need',
      authority: 'Project Owner',
      words: 'Close OUTCOME-SM-TB',
      deadEnd: 'owner_cancelled',
      stopKind: 'plan',
    }, NOW);
    expect('code' in tbClose).toBe(false);
    if (!('code' in tbClose)) expect(tbClose.record.parent_state).toBe('closed');
    // A plan-only close must NOT poison an unrelated code branch's dispatch
    expect(checkOutcomeDispatchGuard(fx.repo, fx.env, { branch: 'feat/sm-path-a', head: h1, tree: t1 }, { base: 'main' }).blocked).toBe(false);

    // 3. Path A single-head cap enforced even with nextStep='done' and in evaluateDispatchGate
    const recA = recordOutcome(fx.repo, fx.env, {
      parentId: 'OUTCOME-SM-PA',
      status: 'implementation_rejected',
      path: 'path_a_ruled_finish',
      owner: 'Lead',
      checkpoint: FUTURE_CP,
      evidence: `${h1}:repro.test.ts`,
      mechanism: 'mech-a',
      targetHead: h1,
      base: 'main',
    }, NOW);
    expect('code' in recA).toBe(false);
    // Pinned h1 is allowed even with nextStep='done'
    expect(checkOutcomeDispatchGuard(fx.repo, fx.env, { branch: 'feat/sm-path-a', head: h1, tree: t1 }, { base: 'main', nextStep: 'done' }).blocked).toBe(false);
    // 2nd commit h2 on same branch is blocked on nextStep='done' AND in evaluateDispatchGate
    const h2 = fx.commit('app.ts', 'export const v = 2;\n', 'v2');
    const t2 = fx.git('rev-parse', 'HEAD^{tree}');
    const gDone = checkOutcomeDispatchGuard(fx.repo, fx.env, { branch: 'feat/sm-path-a', head: h2, tree: t2 }, { base: 'main', nextStep: 'done' });
    expect(gDone.blocked && gDone.code === 'OUTCOME_PATH_A_EXHAUSTED').toBe(true);
    const gateCheck = evaluateDispatchGate(fx.repo, fx.env, { kind: 'pass', base: 'main', nextStep: 'done' });
    expect(gateCheck && !gateCheck.allowed && gateCheck.reason?.includes('OUTCOME_PATH_A_EXHAUSTED')).toBe(true);

    // 4. Path A × check-retry (same branch refused; fresh branch with distinct code allowed) and × close
    const sameRetryA = checkOutcomeRetry(fx.repo, fx.env, {
      parentId: 'OUTCOME-SM-PA',
      mechanism: 'mech-b',
      reproducer: 'repro.test.ts',
      base: 'main',
    });
    expect('code' in sameRetryA && sameRetryA.code).toBe('OUTCOME_CAP_RESET_REFUSED');
    fx.git('checkout', '-q', '-b', 'feat/sm-fresh', 'main');
    fx.commit('app.ts', 'export const fresh = 123;\n', 'fresh');
    const freshRetryA = checkOutcomeRetry(fx.repo, fx.env, {
      parentId: 'OUTCOME-SM-PA',
      mechanism: 'mech-b',
      reproducer: 'repro.test.ts',
      base: 'main',
    });
    expect('ok' in freshRetryA && freshRetryA.ok).toBe(true);
    const closeA = recordOutcome(fx.repo, fx.env, {
      parentId: 'OUTCOME-SM-PA',
      status: 'objective_invalidated',
      path: 'path_c_abandon_supersede',
      owner: 'Lead',
      evidence: `${h1}:repro.test.ts`,
      rationale: 'Falsified empirically',
      authority: 'Project Owner',
      words: 'Close OUTCOME-SM-PA',
      deadEnd: 'empirical_falsification',
      base: 'main',
    }, NOW);
    expect('code' in closeA).toBe(false);
    if (!('code' in closeA)) expect(closeA.record.parent_state).toBe('closed');

    // 5. Path B branch retirement blocks NEW commits on retired branch, and single commit twice cannot satisfy two_failed_mechanisms
    fx.git('checkout', '-q', '-b', 'feat/retired-b', 'main');
    const rb1 = fx.commit('app.ts', 'export const rb = 1;\n', 'rb1');
    expect('code' in recordOutcome(fx.repo, fx.env, {
      parentId: 'OUTCOME-SM-B',
      status: 'implementation_rejected',
      path: 'path_b_reproducer_retry',
      owner: 'Lead',
      checkpoint: FUTURE_CP,
      evidence: `${rb1}:repro.test.ts`,
      base: 'main',
    }, NOW)).toBe(false);
    // Recording the SAME commit again with a mechanism label must NOT count as 2 failed mechanisms
    expect('code' in recordOutcome(fx.repo, fx.env, {
      parentId: 'OUTCOME-SM-B',
      status: 'implementation_rejected',
      path: 'path_b_reproducer_retry',
      owner: 'Lead',
      checkpoint: FUTURE_CP,
      evidence: `${rb1}:repro.test.ts`,
      mechanism: 'renamed-same-patch',
      base: 'main',
    }, NOW)).toBe(false);
    const bogusClose = recordOutcome(fx.repo, fx.env, {
      parentId: 'OUTCOME-SM-B',
      status: 'objective_invalidated',
      path: 'path_c_abandon_supersede',
      owner: 'Lead',
      evidence: `${rb1}:repro.test.ts`,
      rationale: 'Try closing on single patch recorded twice',
      authority: 'Project Owner',
      words: 'Close OUTCOME-SM-B',
      deadEnd: 'two_failed_mechanisms',
      base: 'main',
    }, NOW);
    expect('code' in bogusClose && bogusClose.code).toBe('OUTCOME_DEAD_END_UNMET');
    // Pushing a brand new commit on the retired Path B branch is STILL refused (no fresh-machine reset)
    const rb2 = fx.commit('app.ts', 'export const rb = 999;\n', 'rb2 different code');
    const rbt2 = fx.git('rev-parse', 'HEAD^{tree}');
    const retGuard = checkOutcomeDispatchGuard(fx.repo, fx.env, { branch: 'feat/retired-b', head: rb2, tree: rbt2 }, { base: 'main' });
    expect(retGuard.blocked && retGuard.code === 'OUTCOME_CAP_RESET_REFUSED').toBe(true);
  }, 30_000);

  test('checkpoint/next-step renewal persists, multi-root mirror reads read_also, missing explicit --base fails closed, and corrupt JSONL does not crash', () => {
    const fx = mkGitFixture('feat/renew-and-resilience');
    const h = fx.commit('app.ts', 'export const r = 1;\n', 'v1');
    const t = fx.git('rev-parse', 'HEAD^{tree}');

    // Checkpoint and nextStep updates on the same revision must persist as distinct rows
    const r1 = recordOutcome(fx.repo, fx.env, {
      parentId: 'OUTCOME-RENEW',
      status: 'implementation_rejected',
      path: 'path_b_reproducer_retry',
      owner: 'Lead',
      checkpoint: '2026-12-20T00:00:00Z',
      evidence: `${h}:repro.test.ts`,
      nextStep: 'step one',
      base: 'main',
    }, NOW);
    expect('code' in r1).toBe(false);
    const r2 = recordOutcome(fx.repo, fx.env, {
      parentId: 'OUTCOME-RENEW',
      status: 'implementation_rejected',
      path: 'path_b_reproducer_retry',
      owner: 'Lead',
      checkpoint: '2026-12-28T00:00:00Z',
      evidence: `${h}:repro.test.ts`,
      nextStep: 'step two',
      base: 'main',
    }, new Date('2026-12-14T15:00:00Z'));
    expect('code' in r2).toBe(false);
    if (!('code' in r2)) {
      expect(r2.skipped).toBe(false);
      expect(r2.record.next_checkpoint_utc).toBe('2026-12-28T00:00:00.000Z');
      expect(r2.record.next_step).toBe('step two');
    }
    const rowsRead = readOutcomeRowsStrict(fx.repo, fx.env, 'OUTCOME-RENEW');
    expect(rowsRead.error).toBeUndefined();
    const rows = rowsRead.rows;
    expect(rows).toHaveLength(2);
    expect(rows.at(-1)?.next_checkpoint_utc).toBe('2026-12-28T00:00:00.000Z');
    // Identical replay returns stored record with skipped=true
    const dup = recordOutcome(fx.repo, fx.env, {
      parentId: 'OUTCOME-RENEW',
      status: 'implementation_rejected',
      path: 'path_b_reproducer_retry',
      owner: 'Lead',
      checkpoint: '2026-12-28T00:00:00Z',
      evidence: `${h}:repro.test.ts`,
      nextStep: 'step two',
      base: 'main',
    }, new Date('2026-12-14T16:00:00Z'));
    expect(!('code' in dup) && dup.skipped && dup.record.recorded_at === '2026-12-14T15:00:00.000Z').toBe(true);

    // Multi-root mirror: outcomes written via GSTACK_APPROVALS_DIR sibling remain visible via read_also when GSTACK_OUTCOMES_DIR is later added
    const capRoot = path.join(fx.root, 'cap-drive');
    const approvalsDir = path.join(capRoot, 'approvals');
    const explicitDir = path.join(fx.root, 'explicit-outcomes');
    const envSibling = { ...fx.env, GSTACK_CAPY: '1', GSTACK_APPROVALS_MIRROR: '1', GSTACK_APPROVALS_DIR: approvalsDir };
    const sibRec = recordOutcome(fx.repo, envSibling, {
      parentId: 'OUTCOME-MIRROR-1',
      status: 'temporarily_blocked',
      path: 'path_b_reproducer_retry',
      owner: 'Lead',
      checkpoint: FUTURE_CP,
      evidence: 'repro.test.ts',
      nextStep: 'wait for mirror test',
      stopKind: 'plan',
    }, NOW);
    expect(!('code' in sibRec) && sibRec.loc.mirror?.startsWith(path.join(capRoot, 'outcomes'))).toBe(true);
    const freshState = path.join(fx.root, 'fresh-state');
    fs.mkdirSync(freshState, { recursive: true });
    const envReadAlso = { ...envSibling, GSTACK_STATE_ROOT: freshState, GSTACK_OUTCOMES_DIR: explicitDir };
    const mirrorRead = readOutcomeRowsStrict(fx.repo, envReadAlso, 'OUTCOME-MIRROR-1');
    expect(mirrorRead.error).toBeUndefined();
    expect(mirrorRead.rows).toHaveLength(1);

    // Explicit unresolved --base fails closed on write and dispatch guard
    const badBase = recordOutcome(fx.repo, fx.env, {
      parentId: 'OUTCOME-BAD-BASE',
      status: 'implementation_rejected',
      path: 'path_b_reproducer_retry',
      owner: 'Lead',
      checkpoint: FUTURE_CP,
      evidence: `${h}:repro.test.ts`,
      base: 'no-such-release-branch',
    }, NOW);
    expect('code' in badBase && badBase.code).toBe('OUTCOME_RECORD_INVALID');
    fx.git('checkout', '-q', '-b', 'feat/other-check', 'main');
    const hOther = fx.commit('app.ts', 'export const other = 7;\n', 'other');
    const tOther = fx.git('rev-parse', 'HEAD^{tree}');
    const failClosedGuard = checkOutcomeDispatchGuard(fx.repo, fx.env, { branch: 'feat/other-check', head: hOther, tree: tOther }, { base: 'no-such-release-branch' });
    expect(failClosedGuard.blocked && failClosedGuard.code === 'OUTCOME_CAP_RESET_REFUSED').toBe(true);

    // Bogus *.jsonl directory AND corrupt JSONL row both fail closed (never silently disable guards)
    const outcomesDir = path.join(fx.state, 'projects', 'demo-repo', 'outcomes');
    const bogusDir = path.join(outcomesDir, 'subdir.jsonl');
    fs.mkdirSync(bogusDir, { recursive: true });
    const dirOnly = listRepoOutcomesStrict(fx.repo, fx.env);
    expect(dirOnly.error).toContain('is not a regular file');
    fs.rmSync(bogusDir, { recursive: true, force: true });
    fs.writeFileSync(path.join(outcomesDir, 'corrupt.jsonl'), '{"schema_version":1,"id":"bad","parent_outcome_id":"X"}\nnot-json\n');
    const corruptList = listRepoOutcomesStrict(fx.repo, fx.env);
    expect(corruptList.error).toContain('ARTIFACT_MALFORMED_JSONL');
    expect(checkOutcomeDispatchGuard(fx.repo, fx.env, { branch: 'feat/renew-and-resilience', head: h, tree: t }, { base: 'main' }).blocked).toBe(true);

  }, 30_000);
});
