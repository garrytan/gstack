/**
 * Pure Store tests for the two-level anti-shelving parent outcome lifecycle
 * (lib/outcome-lifecycle.ts and lib/outcome-lifecycle-store.ts).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  checkOutcomeRetry,
  effectiveLatestOutcome,
  effectiveParentState,
  listRepoOutcomesStrict,
  locateOutcome,
  readOutcomeRowsStrict,
  recordOutcome,
  summarizeRepoOutcomes,
} from '../lib/outcome-lifecycle';
import { changeRunRecord } from '../lib/ship-run-record';
import { spawnSync } from '../lib/spawn-sync';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) {
    const d = dirs.pop()!;
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

interface Fixture {
  root: string;
  repo: string;
  stateRoot: string;
  mirrorRoot: string;
  env: NodeJS.ProcessEnv;
  git: (...args: string[]) => string;
  commit: (file: string, content: string, msg: string) => string;
  head: () => string;
  tree: () => string;
}

function makeFixture(name: string, withMirror = true): Fixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `outcome-${name}-`));
  dirs.push(root);
  const repo = path.join(root, 'repo');
  const stateRoot = path.join(root, 'state');
  const mirrorRoot = path.join(root, 'mirror', 'outcomes');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(stateRoot, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GSTACK_STATE_ROOT: stateRoot,
    GSTACK_PROJECT_SLUG: `proj-${name}`,
    GSTACK_APPROVALS_MIRROR: withMirror ? '1' : '0',
    ...(withMirror ? { GSTACK_OUTCOMES_DIR: mirrorRoot } : {}),
  };
  delete env.GSTACK_APPROVALS_DIR;
  delete env.GSTACK_CAPY;

  const git = (...args: string[]) => {
    const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8', timeout: 15_000, env });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
    return (r.stdout ?? '').trim();
  };
  git('init', '-b', 'main');
  git('config', 'user.name', 'Test Author');
  git('config', 'user.email', 'test@example.com');
  const commit = (file: string, content: string, msg: string) => {
    const abs = path.join(repo, file);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
    git('add', file);
    git('commit', '-m', msg);
    return git('rev-parse', 'HEAD');
  };
  commit('README.md', '# fixture\n', 'init');
  return {
    root,
    repo,
    stateRoot,
    mirrorRoot,
    env,
    git,
    commit,
    head: () => git('rev-parse', 'HEAD'),
    tree: () => git('rev-parse', 'HEAD^{tree}'),
  };
}

const futureIso = (days = 7) => new Date(Date.now() + days * 86_400_000).toISOString();

describe('Replay Fixture 1: high-value abstraction capped at 2/2 with blocking reproducers', () => {
  test('keeps parent OPEN (implementation_rejected), refuses identical/rebased fresh-PR cap resets, allows distinct Path B', () => {
    const fx = makeFixture('replay-1');
    fx.git('checkout', '-b', 'feat/relay-v1');
    const badHead = fx.commit('lib/relay.ts', 'export const relay = () => "v1-buggy";\n', 'v1 attempt');

    const rec = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-101',
      status: 'implementation_rejected',
      path: 'path_b_reproducer_retry',
      owner: 'Captain Alpha',
      checkpoint: futureIso(5),
      evidence: `commit:${badHead.slice(0, 12)} test/relay-repro.test.ts`,
      mechanism: 'in-process polling loop',
      nextStep: 'Switch to event-driven queue with preserved reproducer',
      prNumber: 410,
      rounds: 2,
      cap: 2,
      base: 'main',
    });
    expect('code' in rec).toBe(false);
    if ('code' in rec) return;
    expect(rec.record.parent_state).toBe('open');
    expect(rec.record.outcome_status).toBe('implementation_rejected');
    expect(rec.record.revision.head).toBe(badHead);
    expect('base_ref' in rec.record.revision).toBe(false);
    expect(fs.existsSync(rec.loc.file)).toBe(true);
    expect(rec.loc.mirror && fs.existsSync(rec.loc.mirror)).toBe(true);
    if (process.platform !== 'win32') {
      expect(fs.statSync(rec.loc.file).mode & 0o777).toBe(0o600);
      expect(fs.statSync(rec.loc.dir).mode & 0o777).toBe(0o700);
      if (rec.loc.mirror) expect(fs.statSync(rec.loc.mirror).mode & 0o777).toBe(0o600);
    }

    // Same-branch retry refused
    const sameBranch = checkOutcomeRetry(fx.repo, fx.env, {
      parentId: 'OBJ-101',
      mechanism: 'event-driven queue',
      reproducer: 'test/relay-repro.test.ts',
      base: 'main',
    });
    expect('code' in sameBranch).toBe(true);
    if ('code' in sameBranch) expect(sameBranch.reason).toBe('outcome_cap_reset_refused');

    // Fresh branch descending from stopped commit refused
    fx.git('checkout', '-b', 'feat/relay-descendant');
    fx.commit('lib/extra.ts', 'export const extra = 1;\n', 'extra commit on stopped head');
    const descRetry = checkOutcomeRetry(fx.repo, fx.env, {
      parentId: 'OBJ-101',
      mechanism: 'event-driven queue',
      reproducer: 'test/relay-repro.test.ts',
      base: 'main',
    });
    expect('code' in descRetry).toBe(true);
    if ('code' in descRetry) expect(descRetry.reason).toBe('outcome_cap_reset_refused');

    // Rebased fresh branch with identical patch refused (cap reset blocked)
    fx.git('checkout', 'main');
    fx.commit('docs/unrelated.md', 'unrelated main commit\n', 'advance main');
    fx.git('checkout', '-b', 'feat/relay-rebased');
    fx.commit('lib/relay.ts', 'export const relay = () => "v1-buggy";\n', 'identical v1 patch on newer main');
    const rebasedRetry = checkOutcomeRetry(fx.repo, fx.env, {
      parentId: 'OBJ-101',
      mechanism: 'event-driven queue',
      reproducer: 'test/relay-repro.test.ts',
      base: 'main',
    });
    expect('code' in rebasedRetry).toBe(true);
    if ('code' in rebasedRetry) expect(rebasedRetry.reason).toBe('outcome_cap_reset_refused');

    // Repeated mechanism refused even on distinct code
    fx.git('checkout', 'main');
    fx.git('checkout', '-b', 'feat/relay-v2');
    fx.commit('lib/relay.ts', 'export class EventRelay { run() { return "v2"; } }\n', 'distinct v2 architecture');
    const dupMech = checkOutcomeRetry(fx.repo, fx.env, {
      parentId: 'OBJ-101',
      mechanism: 'In-Process Polling Loop',
      reproducer: 'test/relay-repro.test.ts',
      base: 'main',
    });
    expect('code' in dupMech).toBe(true);
    if ('code' in dupMech) expect(dupMech.reason).toBe('outcome_record_invalid');

    // Distinct mechanism + distinct code on fresh branch off main allowed
    const okRetry = checkOutcomeRetry(fx.repo, fx.env, {
      parentId: 'OBJ-101',
      mechanism: 'event-driven queue',
      reproducer: 'test/relay-repro.test.ts',
      base: 'main',
    });
    expect('ok' in okRetry && okRetry.ok).toBe(true);
    if ('ok' in okRetry) {
      expect(okRetry.attempt).toBe(2);
      expect(okRetry.priorRejected).toBe(1);
    }
  }, 30_000);
});

describe('Replay Fixture 2: temporarily_blocked with checkpoint bounds and renewal', () => {
  test('marks temporarily_blocked (open) with owner + next-step + bounded checkpoint and refuses bad checkpoints', () => {
    const fx = makeFixture('replay-2');
    fx.git('checkout', '-b', 'feat/resume-queue');
    fx.commit('lib/queue.ts', 'export const q = [];\n', 'queue draft');

    // Missing --next-step refused
    const noNext = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-202',
      status: 'temporarily_blocked',
      path: 'path_b_reproducer_retry',
      owner: 'Captain Beta',
      checkpoint: futureIso(3),
      evidence: 'docs/queue-plan.md',
      base: 'main',
    });
    expect('code' in noNext).toBe(true);

    // Past checkpoint refused
    const past = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-202',
      status: 'temporarily_blocked',
      path: 'path_b_reproducer_retry',
      owner: 'Captain Beta',
      checkpoint: '2020-01-01T00:00:00Z',
      evidence: 'docs/queue-plan.md',
      nextStep: 'Wait for upstream API merge',
      base: 'main',
    });
    expect('code' in past).toBe(true);

    // >90-day checkpoint refused (disguised silent shelving)
    const tooFar = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-202',
      status: 'temporarily_blocked',
      path: 'path_b_reproducer_retry',
      owner: 'Captain Beta',
      checkpoint: futureIso(120),
      evidence: 'docs/queue-plan.md',
      nextStep: 'Wait for upstream API merge',
      base: 'main',
    });
    expect('code' in tooFar).toBe(true);

    // Non-existent calendar date refused (Feb 30)
    const fakeDate = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-202',
      status: 'temporarily_blocked',
      path: 'path_b_reproducer_retry',
      owner: 'Captain Beta',
      checkpoint: '2027-02-30T12:00:00Z',
      evidence: 'docs/queue-plan.md',
      nextStep: 'Wait for upstream API merge',
      base: 'main',
    });
    expect('code' in fakeDate).toBe(true);

    // temporarily_blocked cannot pair with Path A
    const badPath = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-202',
      status: 'temporarily_blocked',
      path: 'path_a_ruled_finish',
      owner: 'Captain Beta',
      checkpoint: futureIso(3),
      evidence: 'docs/queue-plan.md',
      nextStep: 'Wait for upstream API merge',
      targetHead: fx.head(),
      base: 'main',
    });
    expect('code' in badPath).toBe(true);

    // Valid temporarily_blocked + checkpoint renewal persists cleanly
    const cp1 = futureIso(3);
    const cp2 = futureIso(10);
    const r1 = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-202',
      status: 'temporarily_blocked',
      path: 'path_b_reproducer_retry',
      owner: 'Captain Beta',
      checkpoint: cp1,
      evidence: 'docs/queue-plan.md',
      nextStep: 'Resume once upstream queue lands',
      base: 'main',
    });
    expect('code' in r1).toBe(false);

    const r2 = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-202',
      status: 'temporarily_blocked',
      path: 'path_b_reproducer_retry',
      owner: 'Captain Beta',
      checkpoint: cp2,
      evidence: 'docs/queue-plan.md',
      nextStep: 'Resume once upstream queue lands (extended 7d)',
      base: 'main',
    });
    expect('code' in r2).toBe(false);

    const rows = readOutcomeRowsStrict(fx.repo, fx.env, 'OBJ-202');
    expect(rows.error).toBeUndefined();
    expect(rows.rows).toHaveLength(2);
    expect(effectiveParentState(rows.rows)).toBe('open');
    expect(effectiveLatestOutcome(rows.rows)?.next_checkpoint_utc).toBe(cp2);
  }, 30_000);
});

describe('Replay Fixture 3: true dead end (empirical falsification & >=2 failed mechanisms)', () => {
  test('allows clean objective_invalidated closure on empirical falsification and blocks retries/re-opens afterwards', () => {
    const fx = makeFixture('replay-3-emp');
    fx.git('checkout', '-b', 'feat/dead-end');
    fx.commit('lib/proto.ts', 'export const x = 1;\n', 'proto attempt');

    const closed = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-301',
      status: 'objective_invalidated',
      path: 'path_c_abandon_supersede',
      owner: 'Project Owner',
      evidence: 'docs/bench-falsification.md',
      rationale: 'Benchmark proved 0% latency gain across 500 samples',
      authority: 'Project Owner',
      words: 'Close this experiment and keep the write-up',
      deadEnd: 'empirical_falsification',
      writeup: 'docs/bench-falsification.md',
      base: 'main',
    });
    expect('code' in closed).toBe(false);
    if ('code' in closed) return;
    expect(closed.record.parent_state).toBe('closed');
    expect(closed.record.outcome_status).toBe('objective_invalidated');

    // Subsequent open record refused
    const reopen = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-301',
      status: 'temporarily_blocked',
      path: 'path_b_reproducer_retry',
      owner: 'Project Owner',
      checkpoint: futureIso(5),
      evidence: 'docs/bench-falsification.md',
      nextStep: 'try again',
      base: 'main',
    });
    expect('code' in reopen).toBe(true);
    if ('code' in reopen) expect(reopen.reason).toBe('outcome_dead_end_unmet');

    // Subsequent retry check refused
    fx.git('checkout', 'main');
    fx.git('checkout', '-b', 'feat/dead-end-v2');
    fx.commit('lib/proto2.ts', 'export const y = 2;\n', 'another attempt');
    const retry = checkOutcomeRetry(fx.repo, fx.env, {
      parentId: 'OBJ-301',
      mechanism: 'second idea',
      reproducer: 'test/proto.test.ts',
      base: 'main',
    });
    expect('code' in retry).toBe(true);
    if ('code' in retry) expect(retry.reason).toBe('outcome_dead_end_unmet');
  }, 30_000);

  test('two_failed_mechanisms requires >= 2 distinct rejected mechanisms in ledger', () => {
    const fx = makeFixture('replay-3-two');
    fx.git('checkout', '-b', 'feat/mech-1');
    fx.commit('lib/m1.ts', 'export const m1 = 1;\n', 'mech 1');
    const r1 = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-302',
      status: 'implementation_rejected',
      path: 'path_b_reproducer_retry',
      owner: 'Captain Gamma',
      checkpoint: futureIso(5),
      evidence: 'test/m1.test.ts',
      mechanism: 'regex parser',
      base: 'main',
    });
    expect('code' in r1).toBe(false);

    // Only 1 failed mechanism -> close refused
    const earlyClose = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-302',
      status: 'objective_invalidated',
      path: 'path_c_abandon_supersede',
      owner: 'Captain Gamma',
      evidence: 'docs/shelved-m.md',
      rationale: 'Both approaches failed',
      authority: 'Project Owner',
      words: 'Close after two failed mechanisms',
      deadEnd: 'two_failed_mechanisms',
      base: 'main',
    });
    expect('code' in earlyClose).toBe(true);
    if ('code' in earlyClose) expect(earlyClose.reason).toBe('outcome_dead_end_unmet');

    // Second distinct mechanism on fresh branch off main -> close succeeds
    fx.git('checkout', 'main');
    fx.git('checkout', '-b', 'feat/mech-2');
    fx.commit('lib/m2.ts', 'export const m2 = 2;\n', 'mech 2');
    const r2 = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-302',
      status: 'implementation_rejected',
      path: 'path_b_reproducer_retry',
      owner: 'Captain Gamma',
      checkpoint: futureIso(5),
      evidence: 'test/m2.test.ts',
      mechanism: 'ast visitor',
      base: 'main',
    });
    expect('code' in r2).toBe(false);

    const okClose = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-302',
      status: 'objective_invalidated',
      path: 'path_c_abandon_supersede',
      owner: 'Captain Gamma',
      evidence: 'docs/shelved-m.md',
      rationale: 'Both regex and AST parsers broke latency budget',
      authority: 'Project Owner',
      words: 'Close after two failed mechanisms',
      deadEnd: 'two_failed_mechanisms',
      base: 'main',
    });
    expect('code' in okClose).toBe(false);

    const all = listRepoOutcomesStrict(fx.repo, fx.env);
    expect(all.error).toBeUndefined();
    const summaries = summarizeRepoOutcomes(all.rows);
    expect(summaries).toHaveLength(1);
    expect(summaries[0]?.parent_state).toBe('closed');
    expect(summaries[0]?.rows).toBe(3);
  }, 30_000);
});

describe('Negative Controls: Path A bound, unapproved close, non-negative ints, explicit --branch, and mirror containment', () => {
  test('NC1: >1 Path A surgical target on same branch refused; idempotent replay succeeds', () => {
    const fx = makeFixture('nc-path-a');
    fx.git('checkout', '-b', 'feat/narrow-fix');
    const s = fx.commit('lib/fix.ts', 'export const fix = 1;\n', 'cap-stopped commit S');
    const t1 = fx.commit('lib/fix.ts', 'export const fix = 2;\n', 'narrow ruled edit T1');
    const cp = futureIso(4);

    const rec1 = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-401',
      status: 'implementation_rejected',
      path: 'path_a_ruled_finish',
      owner: 'Captain Delta',
      checkpoint: cp,
      evidence: `commit:${s.slice(0, 12)}`,
      targetHead: t1,
      base: 'main',
    });
    expect('code' in rec1).toBe(false);
    if ('code' in rec1) return;
    expect(rec1.record.target_head).toBe(t1);
    expect(rec1.record.stopped_revision?.head).toBe(s);

    // Exact idempotent replay succeeds with skipped=true
    const replay = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-401',
      status: 'implementation_rejected',
      path: 'path_a_ruled_finish',
      owner: 'Captain Delta',
      checkpoint: cp,
      evidence: `commit:${s.slice(0, 12)}`,
      targetHead: t1,
      base: 'main',
    });
    expect('code' in replay).toBe(false);
    if (!('code' in replay)) expect(replay.skipped).toBe(true);

    // Second post-cap edit T2 refused (outcome_path_a_exhausted)
    const t2 = fx.commit('lib/fix.ts', 'export const fix = 3;\n', 'second edit T2');
    const rec2 = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-401',
      status: 'implementation_rejected',
      path: 'path_a_ruled_finish',
      owner: 'Captain Delta',
      checkpoint: futureIso(4),
      evidence: `commit:${s.slice(0, 12)}`,
      targetHead: t2,
      base: 'main',
    });
    expect('code' in rec2).toBe(true);
    if ('code' in rec2) expect(rec2.reason).toBe('outcome_path_a_exhausted');
  }, 30_000);

  test('NC2: unapproved Path C close (gstack authority, self-supersede, open /ship run without --owner-ref) refused', () => {
    const fx = makeFixture('nc-close');
    fx.git('checkout', '-b', 'feat/abandon');
    fx.commit('lib/a.ts', 'export const a = 1;\n', 'work');

    const gstackAuth = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-402',
      status: 'objective_invalidated',
      path: 'path_c_abandon_supersede',
      owner: 'Captain Delta',
      evidence: 'docs/x.md',
      rationale: 'Not worth it',
      authority: 'gstack',
      words: 'Close it',
      deadEnd: 'owner_cancelled',
      base: 'main',
    });
    expect('code' in gstackAuth).toBe(true);
    if ('code' in gstackAuth) expect(gstackAuth.reason).toBe('outcome_abandon_unapproved');

    const selfSup = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-402',
      status: 'objective_invalidated',
      path: 'path_c_abandon_supersede',
      owner: 'Captain Delta',
      evidence: 'docs/x.md',
      rationale: 'Replaced by self',
      authority: 'Project Owner',
      words: 'Supersede it',
      deadEnd: 'superseded_by:OBJ-402',
      base: 'main',
    });
    expect('code' in selfSup).toBe(true);
    if ('code' in selfSup) expect(selfSup.reason).toBe('outcome_abandon_unapproved');

    // Open /gstack-ship run requires --owner-ref
    const runOpen = changeRunRecord(fx.repo, 'preflight', 'ship-test-run', { head: fx.head() });
    expect(runOpen.ok).toBe(true);
    const noRef = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-402',
      status: 'objective_invalidated',
      path: 'path_c_abandon_supersede',
      owner: 'Captain Delta',
      evidence: 'docs/x.md',
      rationale: 'Owner cancelled during run',
      authority: 'Project Owner',
      words: 'Cancel this goal',
      deadEnd: 'owner_cancelled',
      base: 'main',
    });
    expect('code' in noRef).toBe(true);
    if ('code' in noRef) {
      expect(noRef.code).toBe('APPROVAL_RULING_RUN_OPEN');
      expect(noRef.reason).toBe('outcome_abandon_unapproved');
    }

    // With valid --owner-ref it succeeds
    const withRef = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-402',
      status: 'objective_invalidated',
      path: 'path_c_abandon_supersede',
      owner: 'Captain Delta',
      evidence: 'docs/x.md',
      rationale: 'Owner cancelled during run',
      authority: 'Project Owner',
      words: 'Cancel this goal',
      ownerRef: 'THREAD-9:msg-42',
      deadEnd: 'owner_cancelled',
      base: 'main',
    });
    expect('code' in withRef).toBe(false);
  }, 30_000);

  test('NC3: explicit --branch fingerprints named branch from main, refuses negative ints, and refuses secrets in all fields', () => {
    const fx = makeFixture('nc-misc');
    fx.git('checkout', '-b', 'feat/named-fp');
    const featHead = fx.commit('lib/feat.ts', 'export const f = 42;\n', 'feat commit');
    fx.git('checkout', 'main');

    // Direct TS caller passing negative rounds/cap/prNumber is rejected before writing
    const negInt = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-403',
      status: 'implementation_rejected',
      path: 'path_b_reproducer_retry',
      owner: 'Captain Delta',
      checkpoint: futureIso(5),
      evidence: 'test/f.test.ts',
      branch: 'feat/named-fp',
      rounds: -1,
      base: 'main',
    });
    expect('code' in negInt).toBe(true);

    // Secret in stopRun or evidence is refused
    const fakeToken = ['ghp', '_1234567890abcdefghijklmnopqrstuvwxyz'].join('');
    const secretHit = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-403',
      status: 'implementation_rejected',
      path: 'path_b_reproducer_retry',
      owner: 'Captain Delta',
      checkpoint: futureIso(5),
      evidence: `leak ${fakeToken}`,
      branch: 'feat/named-fp',
      base: 'main',
    });
    expect('code' in secretHit).toBe(true);
    if ('code' in secretHit) expect(secretHit.code).toBe('APPROVAL_RECORD_SECRET');

    // Explicit --branch from main fingerprints feat/named-fp rather than main
    const ok = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-403',
      status: 'implementation_rejected',
      path: 'path_b_reproducer_retry',
      owner: 'Captain Delta',
      checkpoint: futureIso(5),
      evidence: 'test/f.test.ts',
      branch: 'feat/named-fp',
      base: 'main',
    });
    expect('code' in ok).toBe(false);
    if ('code' in ok) return;
    expect(ok.record.revision.branch).toBe('feat/named-fp');
    expect(ok.record.revision.head).toBe(featHead);

    // Locate returns expected local + mirror paths
    const loc = locateOutcome(fx.repo, fx.env, 'OBJ-403');
    expect('code' in loc).toBe(false);
    if (!('code' in loc)) {
      expect(loc.file).toContain('outcomes');
      expect(loc.mirror).toContain(fx.mirrorRoot);
    }
  }, 30_000);
});
