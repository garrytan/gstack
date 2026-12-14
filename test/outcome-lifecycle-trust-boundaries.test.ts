/**
 * Failing-first trust-boundary and production-hardening reproducers for Layer 1
 * of the two-level anti-shelving lifecycle (local store, CLI, review-plan/dispatch guards).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import {
  checkOutcomeDispatchGuard,
  checkOutcomeRetry,
  hasRepoOutcomes,
  isCleanBaseMergeDescendant,
  listRepoOutcomesStrict,
  locateOutcomesRoot,
  readOutcomeRowsStrict,
  recordOutcome,
  resolveOutcomeBase,
} from '../lib/outcome-lifecycle';
import { isValidOutcomeRecord, scanOutcomeFields } from '../lib/outcome-lifecycle-store';
import {
  evaluateDispatchGate,
  readBranchRoundSummary,
  recordDispatchedRound,
} from '../lib/branch-review-rounds';
import { spawnSync } from '../lib/spawn-sync';

const ROOT = path.resolve(import.meta.dir, '..');
const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) {
    const d = dirs.pop()!;
    try { fs.chmodSync(d, 0o700); } catch {}
    fs.rmSync(d, { recursive: true, force: true });
  }
});

const NOW = new Date('2026-12-14T14:00:00Z');
const FUTURE_CP = '2026-12-20T18:00:00Z';

function mkRepo(branch = 'feat/work-1', opts: { defaultBranch?: string; withOrigin?: boolean } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-tb-'));
  dirs.push(root);
  const repo = path.join(root, 'repo');
  const state = path.join(root, 'state');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(state, { recursive: true });
  const baseBranch = opts.defaultBranch ?? 'main';
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GSTACK_STATE_ROOT: state,
    GSTACK_APPROVALS_MIRROR: '0',
    GSTACK_PROJECT_SLUG: 'tb-repo',
    GIT_AUTHOR_NAME: 'Test Dev',
    GIT_AUTHOR_EMAIL: 'dev@example.com',
    GIT_COMMITTER_NAME: 'Test Dev',
    GIT_COMMITTER_EMAIL: 'dev@example.com',
  };
  const git = (cwd: string, ...args: string[]) => {
    const r = spawnSync('git', args, { cwd, env, encoding: 'utf8', timeout: 15_000 });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
    return (r.stdout ?? '').trim();
  };
  git(repo, 'init', '-q', '-b', baseBranch);
  fs.writeFileSync(path.join(repo, 'app.ts'), 'export const v = 0;\n');
  fs.writeFileSync(path.join(repo, 'README.md'), 'init\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  let bare: string | undefined;
  if (opts.withOrigin) {
    bare = path.join(root, 'origin.git');
    git(root, 'init', '-q', '--bare', bare);
    git(repo, 'remote', 'add', 'origin', bare);
    git(repo, 'push', '-q', '-u', 'origin', baseBranch);
  }
  if (branch !== baseBranch) git(repo, 'checkout', '-q', '-b', branch);
  const commit = (file: string, content: string, msg: string) => {
    const dest = path.join(repo, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content);
    git(repo, 'add', file);
    git(repo, 'commit', '-q', '-m', msg);
    return git(repo, 'rev-parse', 'HEAD');
  };
  const runBin = (bin: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}) =>
    spawnSync('bun', [...bunIsolationArgs(), path.join(ROOT, 'bin', bin), ...args], {
      cwd: repo,
      env: { ...env, ...extraEnv },
      encoding: 'utf8',
      timeout: 30_000,
    });
  return { root, repo, state, bare, env, git: (...a: string[]) => git(repo, ...a), commit, runBin };
}

describe('Defect 2: Path A clean base-merge carry, opts.nextStep enforcement, and closed Path A revocation', () => {
  test('2a/2b/2c: Path A allows clean base-merge carry, blocks 3rd full round on fresh machine, and blocks after Path C close', () => {
    const fx = mkRepo('feat/path-a-life', { withOrigin: true });
    const h1 = fx.commit('app.ts', 'export const pa = 1;\n', 'path a fix');
    const t1 = fx.git('rev-parse', 'HEAD^{tree}');
    expect('code' in recordOutcome(fx.repo, fx.env, {
      parentId: 'P-D2',
      status: 'implementation_rejected',
      path: 'path_a_ruled_finish',
      owner: 'Lead',
      checkpoint: FUTURE_CP,
      evidence: `${h1}:test/repro.test.ts`,
      mechanism: 'path-a-fix',
      targetHead: h1,
      base: 'main',
    }, NOW)).toBe(false);

    // 2b: On a fresh machine with mirrored outcomes (no local review-rounds/), nextStep='full' MUST be refused
    const fullOnPathA = checkOutcomeDispatchGuard(fx.repo, fx.env, { branch: 'feat/path-a-life', head: h1, tree: t1 }, { base: 'main', nextStep: 'full' });
    expect(fullOnPathA.blocked && fullOnPathA.code === 'OUTCOME_PATH_A_EXHAUSTED').toBe(true);
    const targetedOnPathA = checkOutcomeDispatchGuard(fx.repo, fx.env, { branch: 'feat/path-a-life', head: h1, tree: t1 }, { base: 'main', nextStep: 'targeted' });
    expect(targetedOnPathA.blocked).toBe(false);

    // 2a: Clean merge of origin/main onto h1 -> h2 MUST be allowed for carry/ready (even when checked out on main!)
    fx.git('checkout', '-q', 'main');
    fx.commit('docs.txt', 'base moved cleanly\n', 'base move');
    fx.git('push', '-q', 'origin', 'main');
    fx.git('checkout', '-q', 'feat/path-a-life');
    fx.git('merge', '-q', '--no-edit', 'origin/main');
    const h2 = fx.git('rev-parse', 'HEAD');
    const t2 = fx.git('rev-parse', 'HEAD^{tree}');
    expect(h2).not.toBe(h1);
    const carryOnBranch = checkOutcomeDispatchGuard(fx.repo, fx.env, { branch: 'feat/path-a-life', head: h2, tree: t2 }, { base: 'main', nextStep: 'done' });
    expect(carryOnBranch.blocked).toBe(false);
    fx.git('checkout', '-q', 'main');
    const carryFromMain = checkOutcomeDispatchGuard(fx.repo, fx.env, { branch: 'feat/path-a-life', head: h2, tree: t2 }, { base: 'main', nextStep: 'done' });
    expect(carryFromMain.blocked).toBe(false);

    // A non-merge code edit h3 on feat/path-a-life MUST still block with OUTCOME_PATH_A_EXHAUSTED
    fx.git('checkout', '-q', 'feat/path-a-life');
    const h3 = fx.commit('app.ts', 'export const pa = 2;\n', 'extra code edit');
    const t3 = fx.git('rev-parse', 'HEAD^{tree}');
    const editBlocked = checkOutcomeDispatchGuard(fx.repo, fx.env, { branch: 'feat/path-a-life', head: h3, tree: t3 }, { base: 'main', nextStep: 'done' });
    expect(editBlocked.blocked && editBlocked.code === 'OUTCOME_PATH_A_EXHAUSTED').toBe(true);

    // 2c: Closing P-D2 via Path C MUST revoke Path A exemption on h1 and h2
    expect('code' in recordOutcome(fx.repo, fx.env, {
      parentId: 'P-D2',
      status: 'objective_invalidated',
      path: 'path_c_abandon_supersede',
      owner: 'Lead',
      evidence: `${h1}:test/repro.test.ts`,
      rationale: 'Design falsified',
      authority: 'Project Owner',
      words: 'Close P-D2 permanently',
      deadEnd: 'empirical_falsification',
      base: 'main',
    }, new Date('2026-12-14T15:00:00Z'))).toBe(false);
    const afterCloseH1 = checkOutcomeDispatchGuard(fx.repo, fx.env, { branch: 'feat/path-a-life', head: h1, tree: t1 }, { base: 'main', nextStep: 'done' });
    expect(afterCloseH1.blocked && afterCloseH1.code === 'OUTCOME_CAP_RESET_REFUSED').toBe(true);
    const afterCloseH2 = checkOutcomeDispatchGuard(fx.repo, fx.env, { branch: 'feat/path-a-life', head: h2, tree: t2 }, { base: 'main', nextStep: 'done' });
    expect(afterCloseH2.blocked && afterCloseH2.code === 'OUTCOME_CAP_RESET_REFUSED').toBe(true);
  }, 30_000);
});

describe('Defect 3: Secret scanner accepts real SESSION_ID / epoch owner-ref / 12-hex SHA while blocking real PII/secrets', () => {
  test('accepts real /gstack-ship stopRun IDs, epoch ownerRef, and commit 12-hex SHA', () => {
    const fx = mkRepo('feat/d3');
    fx.commit('app.ts', 'export const d3 = 1;\n', 'd3');
    const epoch = ['17342', '00000'].join('');
    const numSha = ['367120', '488513'].join('');
    const runs = [
      ['12345', epoch, 'a1b2c3d4'].join('-'),
      ['12345', epoch, ['9876', '5432'].join('')].join('-'),
      ['507', ['719', '2673'].join('')].join('-'),
      ['ship', '9001', ['2026', '1214'].join('')].join('-'),
    ];
    for (let i = 0; i < runs.length; i++) {
      const stopRun = runs[i]!;
      const r = recordOutcome(fx.repo, fx.env, {
        parentId: `P-D3-${i + 1}`,
        status: 'implementation_rejected',
        path: 'path_b_reproducer_retry',
        owner: 'Lead',
        checkpoint: FUTURE_CP,
        evidence: `commit ${numSha} test/repro.test.ts`,
        mechanism: 'mech-d3',
        stopRun,
        base: 'main',
      }, NOW);
      expect('code' in r ? r.message : 'ok').toBe('ok');
    }
    const closeEpoch = recordOutcome(fx.repo, fx.env, {
      parentId: 'P-D3-1',
      status: 'objective_invalidated',
      path: 'path_c_abandon_supersede',
      owner: 'Lead',
      evidence: `commit ${numSha} test/repro.test.ts`,
      rationale: 'Falsified',
      authority: 'Project Owner',
      words: 'Close it',
      ownerRef: `OWN-36:${epoch}`,
      deadEnd: 'empirical_falsification',
      base: 'main',
    }, new Date('2026-12-14T15:00:00Z'));
    expect('code' in closeEpoch ? closeEpoch.message : 'ok').toBe('ok');

    // Negative controls: real phone number and real PAT MUST still fail
    const synthPhone = ['+1', '415', '555', '1234'].join('');
    const realPhone = recordOutcome(fx.repo, fx.env, {
      parentId: 'P-D3-PHONE',
      status: 'implementation_rejected',
      path: 'path_b_reproducer_retry',
      owner: 'Lead',
      checkpoint: FUTURE_CP,
      evidence: `call ${synthPhone} for repro`,
      base: 'main',
    }, NOW);
    expect('code' in realPhone && realPhone.code).toBe('APPROVAL_RECORD_SECRET');
  }, 30_000);
});

describe('Defect 4: Refuse main/base branch and empty diff on code record, strict --branch resolution', () => {
  test('refuses recording implementation_rejected from main, empty diff, or revspec --branch; close from main stays clean', () => {
    const fx = mkRepo('main');
    const onMain = recordOutcome(fx.repo, fx.env, {
      parentId: 'P-D4-MAIN',
      status: 'implementation_rejected',
      path: 'path_b_reproducer_retry',
      owner: 'Lead',
      checkpoint: FUTURE_CP,
      evidence: 'test/repro.test.ts',
      base: 'main',
    }, NOW);
    expect('code' in onMain && onMain.code).toBe('OUTCOME_RECORD_INVALID');

    // Empty feature branch (mb === head) refused
    fx.git('checkout', '-q', '-b', 'feat/empty-diff', 'main');
    const emptyDiff = recordOutcome(fx.repo, fx.env, {
      parentId: 'P-D4-EMPTY',
      status: 'implementation_rejected',
      path: 'path_b_reproducer_retry',
      owner: 'Lead',
      checkpoint: FUTURE_CP,
      evidence: 'test/repro.test.ts',
      base: 'main',
    }, NOW);
    expect('code' in emptyDiff && emptyDiff.code).toBe('OUTCOME_RECORD_INVALID');

    // Non-branch revspec passed to --branch refused
    fx.commit('app.ts', 'export const d4 = 1;\n', 'd4');
    fx.git('tag', 'v9.9.9');
    fx.git('checkout', '-q', 'main');
    const revspecBranch = recordOutcome(fx.repo, fx.env, {
      parentId: 'P-D4-TAG',
      status: 'implementation_rejected',
      path: 'path_b_reproducer_retry',
      owner: 'Lead',
      checkpoint: FUTURE_CP,
      evidence: 'test/repro.test.ts',
      branch: 'v9.9.9',
      base: 'main',
    }, NOW);
    expect('code' in revspecBranch && revspecBranch.code).toBe('OUTCOME_RECORD_INVALID');
  }, 30_000);
});

describe('Defect 5: Fail closed when --base is omitted without local main/master', () => {
  test('refuses omitted --base in non-main/master repo without origin/HEAD instead of degrading to product_patch_id none', () => {
    const fx = mkRepo('feat/dev-change', { defaultBranch: 'develop' });
    fx.commit('app.ts', 'export const dev = 1;\n', 'dev change');
    const res = recordOutcome(fx.repo, fx.env, {
      parentId: 'P-D5',
      status: 'implementation_rejected',
      path: 'path_b_reproducer_retry',
      owner: 'Lead',
      checkpoint: FUTURE_CP,
      evidence: 'test/repro.test.ts',
    }, NOW);
    expect('code' in res && res.code).toBe('OUTCOME_RECORD_INVALID');
  }, 30_000);
});

describe('Defect 6: Transient OUTCOME_CAP_RESET_REFUSED does not write permanent cap-refusal stop', () => {
  test('transient missing-base outcome block marks outcomeBlocked and leaves review-rounds free of cap-refusal poison', () => {
    const fx = mkRepo('feat/d6-other');
    const hStop = fx.commit('app.ts', 'export const s = 1;\n', 'stopped');
    expect('code' in recordOutcome(fx.repo, fx.env, {
      parentId: 'P-D6',
      status: 'implementation_rejected',
      path: 'path_b_reproducer_retry',
      owner: 'Lead',
      checkpoint: FUTURE_CP,
      evidence: `${hStop}:test/repro.test.ts`,
      base: 'main',
    }, NOW)).toBe(false);

    // Unrelated branch at Round 2
    fx.git('checkout', '-q', '-b', 'feat/d6-clean', 'main');
    const hClean = fx.commit('app.ts', 'export const clean = 2;\n', 'clean change');
    const tClean = fx.git('rev-parse', 'HEAD^{tree}');
    const outDir = path.join(fx.root, 'p2');
    fs.mkdirSync(outDir, { recursive: true });

    // Transient missing base triggers outcome guard refusal via recordDispatchedRound
    const bad = recordDispatchedRound(fx.repo, fx.env, {
      out: outDir,
      passId: 'p2',
      ledger: path.join(outDir, 'ledger.jsonl'),
      merged: path.join(outDir, 'merged.jsonl'),
      base: 'missing-unfetched-base',
      nextStep: 'full',
    });
    expect(bad.ok).toBe(false);
    expect((bad.gate as any).outcomeBlocked).toBe(true);
    // MUST NOT write a cap-refusal stop into review-rounds ledger!
    const summaryAfter = readBranchRoundSummary(fx.repo, fx.env);
    expect(summaryAfter?.stops.filter(s => s.source === 'cap-refusal') ?? []).toHaveLength(0);

    // Once base is present, dispatch proceeds immediately without deadlock
    const ok = evaluateDispatchGate(fx.repo, fx.env, { kind: 'pass', base: 'main', nextStep: 'full' });
    expect(ok?.allowed).toBe(true);
    expect(hClean && tClean).toBeTruthy();
  }, 30_000);
});

describe('Defect 7: GSTACK_APPROVALS_DIR parent traversal containment & GSTACK_APPROVALS_MIRROR=0', () => {
  test('does not escape top-level /tmp/approvals-* into /tmp/outcomes and honors GSTACK_APPROVALS_MIRROR=0', () => {
    const fx = mkRepo('feat/d7');
    const topTmpApprovals = fs.mkdtempSync(path.join(os.tmpdir(), 'approvals-'));
    dirs.push(topTmpApprovals);
    const rTop = locateOutcomesRoot(fx.repo, { ...fx.env, GSTACK_APPROVALS_MIRROR: '1', GSTACK_APPROVALS_DIR: topTmpApprovals });
    expect('code' in rTop).toBe(false);
    if (!('code' in rTop)) expect(rTop.mirrorDir).toBeUndefined();

    const nestedApprovals = path.join(fx.root, 'cap', 'approvals');
    fs.mkdirSync(nestedApprovals, { recursive: true });
    const rOff = locateOutcomesRoot(fx.repo, { ...fx.env, GSTACK_APPROVALS_MIRROR: '0', GSTACK_APPROVALS_DIR: nestedApprovals });
    expect('code' in rOff).toBe(false);
    if (!('code' in rOff)) expect(rOff.mirrorDir).toBeUndefined();

    const rRel = locateOutcomesRoot(fx.repo, { ...fx.env, GSTACK_APPROVALS_MIRROR: '1', GSTACK_APPROVALS_DIR: 'relative/approvals' });
    expect('code' in rRel).toBe(false);
    if (!('code' in rRel)) expect(rRel.mirrorDir).toBeUndefined();

    const rOk = locateOutcomesRoot(fx.repo, { ...fx.env, GSTACK_APPROVALS_MIRROR: '1', GSTACK_APPROVALS_DIR: nestedApprovals });
    expect('code' in rOk).toBe(false);
    if (!('code' in rOk)) expect(rOk.mirrorDir).toBe(path.join(fx.root, 'cap', 'outcomes', 'tb-repo'));
  }, 30_000);
});

describe('Defect 8 & cleanups: closure immutability, sticky closed, lock-time re-check, schema cleanups, and capy-review-pass behavior', () => {
  test('8a: non-duplicate re-close refused, sticky closed survives wall-clock skew, and lock-time outcomes change invalidates precomputed guard', () => {
    const fx = mkRepo('feat/d8');
    const h = fx.commit('app.ts', 'export const d8 = 1;\n', 'd8');
    const t = fx.git('rev-parse', 'HEAD^{tree}');

    const c1 = recordOutcome(fx.repo, fx.env, {
      parentId: 'P-D8',
      status: 'objective_invalidated',
      path: 'path_c_abandon_supersede',
      owner: 'Lead',
      evidence: 'results/falsified.md',
      rationale: 'First closure rationale',
      authority: 'Project Owner',
      words: 'Close P-D8',
      deadEnd: 'empirical_falsification',
      stopKind: 'plan',
    }, new Date('2026-12-14T14:00:00Z'));
    expect('code' in c1).toBe(false);

    // Non-duplicate re-close with different rationale MUST be refused with OUTCOME_DEAD_END_UNMET
    const c2 = recordOutcome(fx.repo, fx.env, {
      parentId: 'P-D8',
      status: 'objective_invalidated',
      path: 'path_c_abandon_supersede',
      owner: 'Lead',
      evidence: 'results/falsified.md',
      rationale: 'Rewritten closure rationale',
      authority: 'Project Owner',
      words: 'Overwrite P-D8',
      deadEnd: 'owner_cancelled',
      stopKind: 'plan',
    }, new Date('2026-12-14T15:00:00Z'));
    expect('code' in c2 && c2.code).toBe('OUTCOME_DEAD_END_UNMET');

    // Wall-clock skew: even if an open row with a LATER recorded_at sits in the file, parent stays sticky closed
    if (!('code' in c1)) {
      const skewedOpen = {
        ...c1.record,
        id: 'o-skewedopen01',
        recorded_at: '2026-12-14T19:00:00.000Z',
        outcome_status: 'temporarily_blocked',
        parent_state: 'open',
        path: 'path_b_reproducer_retry',
        next_checkpoint_utc: FUTURE_CP,
        next_step: 'wait',
      };
      fs.appendFileSync(c1.loc.file, JSON.stringify(skewedOpen) + '\n');
      const retrySkewed = checkOutcomeRetry(fx.repo, fx.env, {
        parentId: 'P-D8',
        mechanism: 'new-try',
        reproducer: 'test/r.test.ts',
        stopKind: 'plan',
      } as any);
      expect('code' in retrySkewed && retrySkewed.code).toBe('OUTCOME_DEAD_END_UNMET');
    }

    // Lock-time re-check: stale precomputedOutcomeGuard MUST NOT bypass a newly written outcome inside evaluateDispatchGate
    expect('code' in recordOutcome(fx.repo, fx.env, {
      parentId: 'P-D8-LOCK',
      status: 'implementation_rejected',
      path: 'path_b_reproducer_retry',
      owner: 'Lead',
      checkpoint: FUTURE_CP,
      evidence: `${h}:test/repro.test.ts`,
      mechanism: 'm-lock',
      base: 'main',
    }, NOW)).toBe(false);
    const gateStale = evaluateDispatchGate(fx.repo, fx.env, {
      kind: 'pass',
      base: 'main',
      nextStep: 'full',
      precomputedOutcomeGuard: { branch: 'feat/d8', head: h, tree: t, sig: 'stale-sig', result: { blocked: false } } as any,
    });
    expect(gateStale?.allowed).toBe(false);
    expect(gateStale?.reason ?? '').toContain('OUTCOME_CAP_RESET_REFUSED');
  }, 30_000);

  test('8b: cleanups — two_failed_mechanisms requires non-empty mechanism & no plan-only rows closing code goals; temporarily_blocked requires --next-step; outcome close locks status/path; non-ENOENT fails closed', () => {
    const fx = mkRepo('feat/d8b-1');
    const h1 = fx.commit('app.ts', 'export const a = 1;\n', 'a1');
    // Missing mechanism rows MUST NOT satisfy two_failed_mechanisms
    expect('code' in recordOutcome(fx.repo, fx.env, {
      parentId: 'P-CLEAN-1',
      status: 'implementation_rejected',
      path: 'path_b_reproducer_retry',
      owner: 'Lead',
      checkpoint: FUTURE_CP,
      evidence: `${h1}:repro1`,
      base: 'main',
    }, NOW)).toBe(false);
    fx.git('checkout', '-q', '-b', 'feat/d8b-2', 'main');
    const h2 = fx.commit('app.ts', 'export const a = 2;\n', 'a2');
    expect('code' in recordOutcome(fx.repo, fx.env, {
      parentId: 'P-CLEAN-1',
      status: 'implementation_rejected',
      path: 'path_b_reproducer_retry',
      owner: 'Lead',
      checkpoint: FUTURE_CP,
      evidence: `${h2}:repro2`,
      base: 'main',
    }, NOW)).toBe(false);
    const closeNoMech = recordOutcome(fx.repo, fx.env, {
      parentId: 'P-CLEAN-1',
      status: 'objective_invalidated',
      path: 'path_c_abandon_supersede',
      owner: 'Lead',
      evidence: `${h2}:repro2`,
      rationale: 'Two unlabelled failures',
      authority: 'Project Owner',
      words: 'Close',
      deadEnd: 'two_failed_mechanisms',
      base: 'main',
    }, NOW);
    expect('code' in closeNoMech && closeNoMech.code).toBe('OUTCOME_DEAD_END_UNMET');

    // temporarily_blocked requires --next-step
    const tbNoStep = recordOutcome(fx.repo, fx.env, {
      parentId: 'P-CLEAN-TB',
      status: 'temporarily_blocked',
      path: 'path_b_reproducer_retry',
      owner: 'Lead',
      checkpoint: FUTURE_CP,
      evidence: 'plan.md',
      stopKind: 'plan',
    }, NOW);
    expect('code' in tbNoStep && tbNoStep.code).toBe('OUTCOME_RECORD_INVALID');

    // CLI outcome close refuses non-Path-C --status / --path
    const badCloseCli = fx.runBin('gstack-approvals', [
      'outcome', 'close',
      '--parent', 'P-CLEAN-CLI',
      '--status', 'implementation_rejected',
      '--path', 'path_b_reproducer_retry',
      '--owner', 'Lead',
      '--checkpoint', FUTURE_CP,
      '--evidence', 'plan.md',
      '--stop-kind', 'plan',
    ]);
    expect(badCloseCli.status).not.toBe(0);

    // Non-ENOENT read error (circular symlink .jsonl -> ELOOP) fails closed in checkOutcomeDispatchGuard
    const outDir = path.join(fx.state, 'projects', 'tb-repo', 'outcomes');
    fs.mkdirSync(outDir, { recursive: true });
    const loopFile = path.join(outDir, 'eloop.jsonl');
    fs.symlinkSync(loopFile, loopFile);
    const eloopGuard = checkOutcomeDispatchGuard(fx.repo, fx.env, { branch: 'feat/d8b-2', head: h2, tree: fx.git('rev-parse', 'HEAD^{tree}') }, { base: 'main' });
    expect(eloopGuard.blocked).toBe(true);
    fs.rmSync(loopFile, { force: true });
  }, 30_000);

  test('8c: behavioral execution of lib/capy-review-pass.js classifies OUTCOME_CAP_RESET_REFUSED and OUTCOME_PATH_A_EXHAUSTED with zero subagents', async () => {
    const script = fs.readFileSync(path.join(ROOT, 'lib', 'capy-review-pass.js'), 'utf8');
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (...args: string[]) => (...a: unknown[]) => Promise<unknown>;
    const runner = new AsyncFunction('input', 'tools', 'now', script);

    for (const [code, expected] of [
      ['OUTCOME_CAP_RESET_REFUSED', 'OUTCOME_CAP_RESET_REFUSED: branch blocked by anti-shelving cap-reset guard'],
      ['OUTCOME_PATH_A_EXHAUSTED', 'OUTCOME_PATH_A_EXHAUSTED: single Path A ruled-edits finish already spent on branch'],
    ] as const) {
      let subagentCalls = 0;
      const fakeTools = {
        capy: {
          bash: async ({ command }: { command: string }) => {
            if (command.includes('gstack-review-dispatch') && command.includes(' pass ')) {
              return {
                exit_code: 3,
                output: `${code}: blocked\nSTOP_RECORD: branch=feat/x head=aaaa tree=bbbb reason=${code}\nOUTCOME_NEXT: retry\n`,
              };
            }
            return { exit_code: 0, output: '' };
          },
          write: async () => ({}),
        },
        subagent: {
          create: async () => { subagentCalls++; return { tasks: [] }; },
          get: async () => ({}),
          list: async () => ({ tasks: [] }),
        },
        thread: { get: async () => ({ cost: { tokens: 0, credits: 0 } }) },
      };
      const res = await runner({ base: 'main', out: '/tmp/fake-out', pass: 'p1', launchFile: '/dev/null' }, fakeTools, async () => Date.now());
      expect(subagentCalls).toBe(0);
      expect(String(res)).toContain(expected);
    }
  });
});

describe('Pass 1 review regressions: manifest gating, head_tree, --repo, PII spans, Path C, corrupt JSONL, unfetched docs/legacy, unknown branch, and wtree', () => {
  test('R1-1: Path A stage manifest guard allows genuine targeted on code PR and blocks 3rd full round on gate PR', () => {
    const fx = mkRepo('feat/r1-pa-stage');
    const h1 = fx.commit('app.ts', 'export const a = 1;\n', 'a1');
    expect('code' in recordOutcome(fx.repo, fx.env, {
      parentId: 'P-R1-STAGE',
      status: 'implementation_rejected',
      path: 'path_a_ruled_finish',
      owner: 'Lead',
      checkpoint: FUTURE_CP,
      evidence: `${h1}:repro.test.ts`,
      mechanism: 'mech-stage',
      targetHead: h1,
      base: 'main',
    }, NOW)).toBe(false);

    // Genuine targeted manifest with REVIEW_CLASS: code -> allowed on stage=voices
    const codeTargDir = path.join(fx.root, 'mf-code-targ');
    fs.mkdirSync(codeTargDir, { recursive: true });
    const codeTargMf = path.join(codeTargDir, 'pass-manifest.json');
    fs.writeFileSync(codeTargMf, JSON.stringify({
      pass: 'p-targ',
      next: 'targeted',
      plan_lines: ['REVIEW_CLASS: code', 'NEXT: targeted (ruled edits)'],
      readers: [{ reader: 'targeted', role: 'targeted', stage: 'voices', state: 'planned' }],
    }));
    const allowCodeTarg = evaluateDispatchGate(fx.repo, fx.env, {
      kind: 'stage', stage: 'voices', manifestPath: codeTargMf, base: 'main',
    });
    expect(allowCodeTarg?.allowed).toBe(true);

    // Gate-class FULL 3rd-round manifest -> MUST be blocked with OUTCOME_PATH_A_EXHAUSTED
    const gateFullDir = path.join(fx.root, 'mf-gate-full');
    fs.mkdirSync(gateFullDir, { recursive: true });
    const gateFullMf = path.join(gateFullDir, 'pass-manifest.json');
    fs.writeFileSync(gateFullMf, JSON.stringify({
      pass: 'p3',
      next: 'full',
      plan_lines: ['REVIEW_CLASS: gate', 'NEXT: full (3rd round)'],
      readers: [{ reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'planned' }],
    }));
    const blockGateFull = evaluateDispatchGate(fx.repo, fx.env, {
      kind: 'stage', stage: 'specialists', manifestPath: gateFullMf, base: 'main',
    });
    expect(blockGateFull?.allowed).toBe(false);
    expect(blockGateFull?.reason).toContain('OUTCOME_PATH_A_EXHAUSTED');
  }, 30_000);

  test('R1-4: scanOutcomeFields rejects CC and phone embedded in MINTED_AUTOPLAN_ID prefix or OWNER_REF_TIME tail', () => {
    const cc = ['4532', '0151', '1283', '0366'].join('-');
    const ph = ['1', '415', '555', '2671'].join('-');
    const stamp = ['2026', '1214', '120000'].join('');
    expect(scanOutcomeFields({ stopRun: `${cc}-${stamp}` })?.code).toBe('APPROVAL_RECORD_SECRET');
    expect(scanOutcomeFields({ stopRun: `${ph}-${stamp}` })?.code).toBe('APPROVAL_RECORD_SECRET');
    expect(scanOutcomeFields({ ownerRef: `A-1:2026-12-14-${cc}` })?.code).toBe('APPROVAL_RECORD_SECRET');
    expect(scanOutcomeFields({ ownerRef: `A-1:2026-12-14T+${ph}` })?.code).toBe('APPROVAL_RECORD_SECRET');
    // Valid ISO-8601 ownerRef and clean minted autoplan id still pass
    expect(scanOutcomeFields({ stopRun: `autoplan-feat-${stamp}` })).toBeNull();
    expect(scanOutcomeFields({ ownerRef: 'A-1:2026-12-14T13:52:26Z' })).toBeNull();
  });

  test('R1-5: Path C code closure blocks abandoned branch and clones; close from main stays clean; plan-only rows cannot close code goals', () => {
    const fx = mkRepo('feat/r1-abandoned');
    const h1 = fx.commit('app.ts', 'export const ab = 42;\n', 'ab');
    const t1 = fx.git('rev-parse', 'HEAD^{tree}');
    expect('code' in recordOutcome(fx.repo, fx.env, {
      parentId: 'P-R1-CLOSE',
      status: 'temporarily_blocked',
      path: 'path_b_reproducer_retry',
      owner: 'Lead',
      checkpoint: FUTURE_CP,
      evidence: `${h1}:blocked`,
      nextStep: 'wait on decision',
      base: 'main',
    }, NOW)).toBe(false);
    expect('code' in recordOutcome(fx.repo, fx.env, {
      parentId: 'P-R1-CLOSE',
      status: 'objective_invalidated',
      path: 'path_c_abandon_supersede',
      owner: 'Lead',
      evidence: `${h1}:blocked`,
      rationale: 'Abandoned',
      authority: 'Project Owner',
      words: 'Abandon P-R1-CLOSE',
      deadEnd: 'owner_cancelled',
      base: 'main',
    }, new Date('2026-12-14T15:00:00Z'))).toBe(false);
    // Same branch AND fresh clone branch MUST both be blocked
    expect(checkOutcomeDispatchGuard(fx.repo, fx.env, { branch: 'feat/r1-abandoned', head: h1, tree: t1 }, { base: 'main' }).blocked).toBe(true);
    fx.git('checkout', '-q', '-b', 'feat/r1-abandoned-clone', 'main');
    const hc = fx.commit('app.ts', 'export const ab = 42;\n', 'ab clone');
    const tc = fx.git('rev-parse', 'HEAD^{tree}');
    expect(checkOutcomeDispatchGuard(fx.repo, fx.env, { branch: 'feat/r1-abandoned-clone', head: hc, tree: tc }, { base: 'main' }).blocked).toBe(true);

    // Close executed while checked out on main records plan-only and succeeds cleanly
    fx.git('checkout', '-q', 'main');
    const mainClose = recordOutcome(fx.repo, fx.env, {
      parentId: 'P-R1-MAIN-CLOSE',
      status: 'objective_invalidated',
      path: 'path_c_abandon_supersede',
      owner: 'Lead',
      evidence: 'reports/falsified.md',
      rationale: 'Falsified empirically',
      authority: 'Project Owner',
      words: 'Close from main',
      deadEnd: 'empirical_falsification',
      base: 'main',
    }, NOW);
    expect('code' in mainClose).toBe(false);
    if (!('code' in mainClose)) expect(mainClose.record.revision.head).toBe('plan-only');

    // Plan-only rejection rows cannot satisfy two_failed_mechanisms for a code goal
    fx.git('checkout', '-q', '-b', 'feat/r1-mix-code', 'main');
    const hm = fx.commit('app.ts', 'export const mix = 1;\n', 'mix');
    expect('code' in recordOutcome(fx.repo, fx.env, {
      parentId: 'P-R1-MIX', status: 'implementation_rejected', path: 'path_b_reproducer_retry',
      owner: 'Lead', checkpoint: FUTURE_CP, evidence: 'plan-1.md', mechanism: 'plan-m1', stopKind: 'plan',
    }, NOW)).toBe(false);
    expect('code' in recordOutcome(fx.repo, fx.env, {
      parentId: 'P-R1-MIX', status: 'implementation_rejected', path: 'path_b_reproducer_retry',
      owner: 'Lead', checkpoint: FUTURE_CP, evidence: 'plan-2.md', mechanism: 'plan-m2', stopKind: 'plan',
    }, NOW)).toBe(false);
    expect('code' in recordOutcome(fx.repo, fx.env, {
      parentId: 'P-R1-MIX', status: 'implementation_rejected', path: 'path_b_reproducer_retry',
      owner: 'Lead', checkpoint: FUTURE_CP, evidence: `${hm}:repro.test.ts`, mechanism: 'code-m1', base: 'main',
    }, NOW)).toBe(false);
    const badCodeClose = recordOutcome(fx.repo, fx.env, {
      parentId: 'P-R1-MIX', status: 'objective_invalidated', path: 'path_c_abandon_supersede',
      owner: 'Lead', evidence: `${hm}:repro.test.ts`, rationale: 'Try closing code goal with plan rows',
      authority: 'Project Owner', words: 'Close', deadEnd: 'two_failed_mechanisms', base: 'main',
    }, new Date('2026-12-14T16:00:00Z'));
    expect('code' in badCodeClose && badCodeClose.code).toBe('OUTCOME_DEAD_END_UNMET');
  }, 30_000);

  test('R1-6: Corrupt JSONL fails closed on read/write/dispatch, rebased docs/test clones caught via full_patch_id, unknown branch preserves Path A h1 & blocks h2, and dirty wtree fails on targetHead', () => {
    const fx = mkRepo('feat/r1-docs');
    // 1. Rebased test-only clone (product_patch_id='none') caught via full_patch_id locally
    const hd1 = fx.commit('test/r1-sample.test.ts', 'export const docOnly = 1;\n', 'test1');
    const recDocs = recordOutcome(fx.repo, fx.env, {
      parentId: 'P-R1-DOCS',
      status: 'implementation_rejected',
      path: 'path_b_reproducer_retry',
      owner: 'Lead',
      checkpoint: FUTURE_CP,
      evidence: `${hd1}:docs-repro`,
      mechanism: 'docs-m1',
      base: 'main',
    }, NOW);
    expect('code' in recDocs).toBe(false);
    if (!('code' in recDocs)) {
      expect(recDocs.record.revision.product_patch_id).toBe('none');
      expect(recDocs.record.revision.full_patch_id).toMatch(/^[0-9a-f]{40}$/);
    }
    fx.git('checkout', '-q', 'main');
    fx.commit('unrelated.txt', 'advance main\n', 'advance');
    fx.git('checkout', '-q', '-b', 'feat/r1-docs-rebased', 'main');
    const hd2 = fx.commit('test/r1-sample.test.ts', 'export const docOnly = 1;\n', 'test rebased');
    const td2 = fx.git('rev-parse', 'HEAD^{tree}');
    const docsLocal = checkOutcomeDispatchGuard(fx.repo, fx.env, { branch: 'feat/r1-docs-rebased', head: hd2, tree: td2 }, { base: 'main' });
    expect(docsLocal.blocked && docsLocal.code === 'OUTCOME_CAP_RESET_REFUSED').toBe(true);

    // 2. Unknown branch: allows pinned Path A h1, blocks exhausted Path A h2, and dirty wtree fails even on targetHead === head
    const fx2 = mkRepo('feat/r1-pa-main');
    const pa1 = fx2.commit('app.ts', 'export const pa = 1;\n', 'pa1');
    const tpa1 = fx2.git('rev-parse', 'HEAD^{tree}');
    expect('code' in recordOutcome(fx2.repo, fx2.env, {
      parentId: 'P-R1-PA-MAIN', status: 'implementation_rejected', path: 'path_a_ruled_finish',
      owner: 'Lead', checkpoint: FUTURE_CP, evidence: `${pa1}:repro.test.ts`, mechanism: 'pa-m1', targetHead: pa1, base: 'main',
    }, NOW)).toBe(false);
    // Dirty wtree on exact targetHead MUST fail closed
    expect(isCleanBaseMergeDescendant(fx2.repo, 'main', pa1, pa1, '0'.repeat(40)).ok).toBe(false);
    const pa2 = fx2.commit('app.ts', 'export const pa = 2;\n', 'pa2');
    const tpa2 = fx2.git('rev-parse', 'HEAD^{tree}');
    fx2.git('checkout', '-q', 'main');
    expect(checkOutcomeDispatchGuard(fx2.repo, fx2.env, { head: pa1, tree: tpa1 }, { base: 'main', nextStep: 'done' }).blocked).toBe(false);
    expect(checkOutcomeDispatchGuard(fx2.repo, fx2.env, { head: pa2, tree: tpa2 }, { base: 'main', nextStep: 'done' }).blocked).toBe(true);

    // 3. Corrupt JSONL fails closed on read, write, and dispatch (zero silent loss)
    const root2 = locateOutcomesRoot(fx2.repo, fx2.env);
    expect('code' in root2).toBe(false);
    if (!('code' in root2)) {
      const files = fs.readdirSync(root2.dir).filter(f => f.endsWith('.jsonl'));
      expect(files.length).toBe(1);
      fs.appendFileSync(path.join(root2.dir, files[0]!), '{corrupt-tail');
      expect(readOutcomeRowsStrict(fx2.repo, fx2.env, 'P-R1-PA-MAIN').error).toContain('ARTIFACT_MALFORMED_JSONL');
      expect(listRepoOutcomesStrict(fx2.repo, fx2.env).error).toContain('ARTIFACT_MALFORMED_JSONL');
      expect(checkOutcomeDispatchGuard(fx2.repo, fx2.env, { branch: 'feat/r1-pa-main', head: pa1, tree: tpa1 }, { base: 'main' }).blocked).toBe(true);
      const writeAfterCorrupt = recordOutcome(fx2.repo, fx2.env, {
        parentId: 'P-R1-PA-MAIN', status: 'objective_invalidated', path: 'path_c_abandon_supersede',
        owner: 'Lead', evidence: 'repro.test.ts', rationale: 'Close', authority: 'Project Owner', words: 'Close',
        deadEnd: 'empirical_falsification', stopKind: 'plan',
      }, NOW);
      expect('code' in writeAfterCorrupt && writeAfterCorrupt.code).toBe('APPROVAL_RECORD_UNAVAILABLE');
    }
  }, 30_000);
});

describe('Pass 2 local-layer trust-boundary reproducers (from #5429 audit)', () => {
  test('P2-1: detached HEAD synthetic branch names & renamed branches enforce Path A/B/C ancestry and never break merged base commits', () => {
    const fx = mkRepo('feat/p2-pa', { withOrigin: true });
    const pa1 = fx.commit('app.ts', 'export const p2 = 1;\n', 'pa1');
    const tpa1 = fx.git('rev-parse', 'HEAD^{tree}');
    expect('code' in recordOutcome(fx.repo, fx.env, {
      parentId: 'P2-PA', status: 'implementation_rejected', path: 'path_a_ruled_finish',
      owner: 'Lead', checkpoint: FUTURE_CP, evidence: `${pa1}:repro.test.ts`, mechanism: 'm-pa', targetHead: pa1, base: 'main',
    }, NOW)).toBe(false);

    // 1a. Detached CI checkout on approved Path A target h1 (synthetic detached-<12hex>) MUST allow targeted/done & block full
    fx.git('checkout', '-q', '--detach', pa1);
    const detName1 = `detached-${pa1.slice(0, 12)}`;
    expect(checkOutcomeDispatchGuard(fx.repo, fx.env, { branch: detName1, head: pa1, tree: tpa1 }, { base: 'main', nextStep: 'targeted' }).blocked).toBe(false);
    const detFull = checkOutcomeDispatchGuard(fx.repo, fx.env, { branch: detName1, head: pa1, tree: tpa1 }, { base: 'main', nextStep: 'full' });
    expect(detFull.blocked && detFull.code === 'OUTCOME_PATH_A_EXHAUSTED').toBe(true);
    // Dirty working tree on detached approved target MUST fail closed
    expect(checkOutcomeDispatchGuard(fx.repo, fx.env, { branch: detName1, head: pa1, tree: tpa1, wtree: '0'.repeat(40) }, { base: 'main', nextStep: 'targeted' }).blocked).toBe(true);

    // 1b. Detached HEAD on 2nd edit h2 descending from Path A target MUST block with OUTCOME_PATH_A_EXHAUSTED
    const pa2 = fx.commit('app.ts', 'export const p2 = 2;\n', 'pa2 detached edit');
    const tpa2 = fx.git('rev-parse', 'HEAD^{tree}');
    const detEdit = checkOutcomeDispatchGuard(fx.repo, fx.env, { branch: `detached-${pa2.slice(0, 12)}`, head: pa2, tree: tpa2 }, { base: 'main', nextStep: 'done' });
    expect(detEdit.blocked && detEdit.code === 'OUTCOME_PATH_A_EXHAUSTED').toBe(true);
    const gateDet = evaluateDispatchGate(fx.repo, fx.env, { kind: 'pass', base: 'main', nextStep: 'done' });
    expect(gateDet && !gateDet.allowed && gateDet.reason?.includes('OUTCOME_PATH_A_EXHAUSTED')).toBe(true);

    // 1c. Renaming/branching off Path A target with 1-line edit MUST block with OUTCOME_PATH_A_EXHAUSTED
    fx.git('checkout', '-q', '-b', 'feat/p2-pa-renamed', pa2);
    const renPa = checkOutcomeDispatchGuard(fx.repo, fx.env, { branch: 'feat/p2-pa-renamed', head: pa2, tree: tpa2 }, { base: 'main', nextStep: 'done' });
    expect(renPa.blocked && renPa.code === 'OUTCOME_PATH_A_EXHAUSTED').toBe(true);

    // 1d. Retired Path B & closed Path C: detached HEAD or renamed branch descending from stopped commit + 1-line edit MUST block
    fx.git('checkout', '-q', '-b', 'feat/p2-b', 'main');
    const hb1 = fx.commit('b.ts', 'export const b = 1;\n', 'b1');
    expect('code' in recordOutcome(fx.repo, fx.env, {
      parentId: 'P2-B', status: 'implementation_rejected', path: 'path_b_reproducer_retry',
      owner: 'Lead', checkpoint: FUTURE_CP, evidence: `${hb1}:repro.test.ts`, mechanism: 'm-b1', base: 'main',
    }, NOW)).toBe(false);
    fx.git('checkout', '-q', '--detach', hb1);
    const hb2 = fx.commit('b.ts', 'export const b = 2;\n', 'b2 detached');
    const tb2 = fx.git('rev-parse', 'HEAD^{tree}');
    const detB = checkOutcomeDispatchGuard(fx.repo, fx.env, { branch: `detached-${hb2.slice(0, 12)}`, head: hb2, tree: tb2 }, { base: 'main' });
    expect(detB.blocked && detB.code === 'OUTCOME_CAP_RESET_REFUSED').toBe(true);
    fx.git('checkout', '-q', '-b', 'feat/p2-b-renamed', hb2);
    const renB = checkOutcomeDispatchGuard(fx.repo, fx.env, { branch: 'feat/p2-b-renamed', head: hb2, tree: tb2 }, { base: 'main' });
    expect(renB.blocked && renB.code === 'OUTCOME_CAP_RESET_REFUSED').toBe(true);
    const retryAnc = checkOutcomeRetry(fx.repo, fx.env, { parentId: 'P2-B', mechanism: 'm-b2', reproducer: 'repro.test.ts', base: 'main' });
    expect('code' in retryAnc && retryAnc.code).toBe('OUTCOME_CAP_RESET_REFUSED');

    // 1e. Positive control: once approved Path A commit pa1 merges into main, an unrelated future branch off main is NOT falsely blocked
    fx.git('checkout', '-q', 'main');
    fx.git('merge', '-q', '--no-edit', pa1);
    fx.git('push', '-q', 'origin', 'main');
    fx.git('checkout', '-q', '-b', 'feat/p2-unrelated-after-merge', 'main');
    const hu = fx.commit('other.ts', 'export const ok = true;\n', 'unrelated after merge');
    const tu = fx.git('rev-parse', 'HEAD^{tree}');
    expect(checkOutcomeDispatchGuard(fx.repo, fx.env, { branch: 'feat/p2-unrelated-after-merge', head: hu, tree: tu }, { base: 'main', nextStep: 'full' }).blocked).toBe(false);
  }, 30_000);

  test('P2-2: mirror-before-local atomicity prevents retry bypass, repo-wide mirrorDir lock enforces cross-parent Path A uniqueness & closure immutability', () => {
    const fx = mkRepo('feat/p2-atomic');
    const h1 = fx.commit('app.ts', 'export const a = 1;\n', 'a1');
    const mirrorRoot = path.join(fx.root, 'shared-mirror');
    const mirrorSlugDir = path.join(mirrorRoot, 'tb-repo');
    fs.mkdirSync(mirrorSlugDir, { recursive: true });
    const envWithMirror = { ...fx.env, GSTACK_CAPY: '1', GSTACK_APPROVALS_MIRROR: '1', GSTACK_OUTCOMES_DIR: mirrorRoot };

    // 2a. Unwritable mirror fails BEFORE mutating local ledger, and retry with same args STILL fails (no dup bypass)
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      fs.chmodSync(mirrorSlugDir, 0o500);
      dirs.push(mirrorSlugDir);
      const fail1 = recordOutcome(fx.repo, envWithMirror, {
        parentId: 'P2-RO', status: 'implementation_rejected', path: 'path_b_reproducer_retry',
        owner: 'Lead', checkpoint: FUTURE_CP, evidence: `${h1}:repro.test.ts`, mechanism: 'm1', base: 'main',
      }, NOW);
      expect('code' in fail1 && fail1.code).toBe('APPROVAL_RECORD_WRITE_FAILED');
      const localAfterFail = readOutcomeRowsStrict(fx.repo, fx.env, 'P2-RO');
      expect(localAfterFail.rows).toHaveLength(0);
      const fail2 = recordOutcome(fx.repo, envWithMirror, {
        parentId: 'P2-RO', status: 'implementation_rejected', path: 'path_b_reproducer_retry',
        owner: 'Lead', checkpoint: FUTURE_CP, evidence: `${h1}:repro.test.ts`, mechanism: 'm1', base: 'main',
      }, NOW);
      expect('code' in fail2 && fail2.code).toBe('APPROVAL_RECORD_WRITE_FAILED');
      fs.chmodSync(mirrorSlugDir, 0o700);
    }

    // 2b. Cross-parent Path A uniqueness across mirrorDir/*.jsonl (different clone + different --parent ID cannot pin 2nd target on same branch)
    const rPa1 = recordOutcome(fx.repo, envWithMirror, {
      parentId: 'P2-CROSS-1', status: 'implementation_rejected', path: 'path_a_ruled_finish',
      owner: 'Lead', checkpoint: FUTURE_CP, evidence: `${h1}:repro.test.ts`, mechanism: 'm-a1', targetHead: h1, base: 'main',
    }, NOW);
    expect('code' in rPa1).toBe(false);
    const h2 = fx.commit('app.ts', 'export const a = 2;\n', 'a2');
    const state2 = path.join(fx.root, 'state-clone-2');
    fs.mkdirSync(state2, { recursive: true });
    const envClone2 = { ...envWithMirror, GSTACK_STATE_ROOT: state2 };
    const rPa2 = recordOutcome(fx.repo, envClone2, {
      parentId: 'P2-CROSS-2', status: 'implementation_rejected', path: 'path_a_ruled_finish',
      owner: 'Lead', checkpoint: FUTURE_CP, evidence: `${h2}:repro.test.ts`, mechanism: 'm-a2', targetHead: h2, base: 'main',
    }, NOW);
    expect('code' in rPa2 && rPa2.code).toBe('OUTCOME_PATH_A_EXHAUSTED');
    // Local file of clone 2 MUST remain unpolluted after refusal
    expect(readOutcomeRowsStrict(fx.repo, { ...fx.env, GSTACK_STATE_ROOT: state2 }, 'P2-CROSS-2').rows).toHaveLength(0);

    // 2c. Pre-existing orphaned local row vs mirror closure MUST still be refused on identical retry (no dup bypass)
    const closeOk = recordOutcome(fx.repo, envWithMirror, {
      parentId: 'P2-CROSS-1', status: 'objective_invalidated', path: 'path_c_abandon_supersede',
      owner: 'Lead', evidence: `${h1}:repro.test.ts`, rationale: 'Falsified', authority: 'Project Owner',
      words: 'Close P2-CROSS-1', deadEnd: 'empirical_falsification', base: 'main',
    }, new Date('2026-12-14T15:00:00Z'));
    expect('code' in closeOk).toBe(false);
    // Retrying the original open Path A record after mirror closed the parent MUST refuse with OUTCOME_DEAD_END_UNMET
    const retryOpenAfterClose = recordOutcome(fx.repo, envWithMirror, {
      parentId: 'P2-CROSS-1', status: 'implementation_rejected', path: 'path_a_ruled_finish',
      owner: 'Lead', checkpoint: FUTURE_CP, evidence: `${h1}:repro.test.ts`, mechanism: 'm-a1', targetHead: h1, base: 'main',
    }, NOW);
    expect('code' in retryOpenAfterClose && retryOpenAfterClose.code).toBe('OUTCOME_DEAD_END_UNMET');
    // Opening a new Path A on the same now-closed branch under a DIFFERENT parent MUST refuse with OUTCOME_CAP_RESET_REFUSED
    const reopenNewParent = recordOutcome(fx.repo, envClone2, {
      parentId: 'P2-CROSS-3', status: 'implementation_rejected', path: 'path_a_ruled_finish',
      owner: 'Lead', checkpoint: FUTURE_CP, evidence: `${h1}:repro.test.ts`, mechanism: 'm-a3', targetHead: h1, base: 'main',
    }, NOW);
    expect('code' in reopenNewParent && reopenNewParent.code).toBe('OUTCOME_CAP_RESET_REFUSED');
  }, 30_000);

  test('P2-5 & P2-7: strict --target-head, plan+Path A rejection, short-SHA isCleanBaseMergeDescendant, and strict --base validation', () => {
    const fx = mkRepo('feat/p2-target');
    const mainSha = fx.git('rev-parse', 'main');
    const hStop = fx.commit('app.ts', 'export const t = 1;\n', 'stop');
    const hEdit = fx.commit('app.ts', 'export const t = 2;\n', 'ruled edit');
    const tEdit = fx.git('rev-parse', 'HEAD^{tree}');

    // Plan-only + Path A refused
    const planPathA = recordOutcome(fx.repo, fx.env, {
      parentId: 'P2-TH-PLAN', status: 'implementation_rejected', path: 'path_a_ruled_finish',
      owner: 'Lead', checkpoint: FUTURE_CP, evidence: 'plan.md', stopKind: 'plan', targetHead: hEdit,
    }, NOW);
    expect('code' in planPathA && planPathA.code).toBe('OUTCOME_RECORD_INVALID');

    // Omitted --target-head on Path A refused (Opus 5.5 UX fix)
    const missingTh = recordOutcome(fx.repo, fx.env, {
      parentId: 'P2-TH-MISS', status: 'implementation_rejected', path: 'path_a_ruled_finish',
      owner: 'Lead', checkpoint: FUTURE_CP, evidence: `${hEdit}:repro.test.ts`, base: 'main',
    }, NOW);
    expect('code' in missingTh && missingTh.code).toBe('OUTCOME_RECORD_INVALID');

    // --target-head on Path B refused
    const thOnB = recordOutcome(fx.repo, fx.env, {
      parentId: 'P2-TH-B', status: 'implementation_rejected', path: 'path_b_reproducer_retry',
      owner: 'Lead', checkpoint: FUTURE_CP, evidence: `${hEdit}:repro.test.ts`, targetHead: hEdit, base: 'main',
    }, NOW);
    expect('code' in thOnB && thOnB.code).toBe('OUTCOME_RECORD_INVALID');

    // Invalid / flag / non-hex / base-commit / unrelated --target-head refused
    for (const badTh of ['-all', 'main', 'HEAD', 'abc def', mainSha]) {
      const r = recordOutcome(fx.repo, fx.env, {
        parentId: 'P2-TH-BAD', status: 'implementation_rejected', path: 'path_a_ruled_finish',
        owner: 'Lead', checkpoint: FUTURE_CP, evidence: `${hEdit}:repro.test.ts`, targetHead: badTh, base: 'main',
      }, NOW);
      expect('code' in r && r.code, `bad targetHead ${badTh}`).toBe('OUTCOME_RECORD_INVALID');
    }
    fx.git('checkout', '-q', '-b', 'feat/p2-other', 'main');
    const hUnrelated = fx.commit('other.ts', 'export const z = 9;\n', 'unrelated');
    fx.git('checkout', '-q', 'feat/p2-target');
    const unrelatedTh = recordOutcome(fx.repo, fx.env, {
      parentId: 'P2-TH-UNREL', status: 'implementation_rejected', path: 'path_a_ruled_finish',
      owner: 'Lead', checkpoint: FUTURE_CP, evidence: `${hEdit}:repro.test.ts`, targetHead: hUnrelated, base: 'main',
    }, NOW);
    expect('code' in unrelatedTh && unrelatedTh.code).toBe('OUTCOME_RECORD_INVALID');

    // Valid short SHA --target-head resolves and fingerprints target_head into revision, and short vs full SHA passes isCleanBaseMergeDescendant
    const okShort = recordOutcome(fx.repo, fx.env, {
      parentId: 'P2-TH-OK', status: 'implementation_rejected', path: 'path_a_ruled_finish',
      owner: 'Lead', checkpoint: FUTURE_CP, evidence: `${hEdit}:repro.test.ts`, targetHead: hEdit.slice(0, 12), base: 'main',
    }, NOW);
    expect('code' in okShort).toBe(false);
    if (!('code' in okShort)) {
      expect(okShort.record.target_head).toBe(hEdit);
      expect(okShort.record.revision.head).toBe(hEdit);
      expect(okShort.record.revision.tree).toBe(tEdit);
    }
    expect(isCleanBaseMergeDescendant(fx.repo, 'main', hEdit.slice(0, 12), hEdit).ok).toBe(true);
    expect(isCleanBaseMergeDescendant(fx.repo, 'main', hStop, hEdit).ok).toBe(false);

    // P2-7: resolveOutcomeBase rejects flags/newlines/revspecs/tags and normalizes refs/heads/main for refuseBaseBranch
    for (const badBase of ['-foo', 'main\nHEAD', 'main~1', 'HEAD', 'refs/tags/v1', '   ', mainSha]) {
      const rb = resolveOutcomeBase(fx.repo, badBase);
      expect('code' in rb && rb.code, `bad base ${JSON.stringify(badBase)}`).toBe('OUTCOME_RECORD_INVALID');
    }
    const normHeads = resolveOutcomeBase(fx.repo, 'refs/heads/main');
    expect(!('code' in normHeads) && normHeads.resolvedBase === 'main').toBe(true);
    fx.git('checkout', '-q', 'main');
    const mainRefBypass = recordOutcome(fx.repo, fx.env, {
      parentId: 'P2-BASE-BYPASS', status: 'implementation_rejected', path: 'path_b_reproducer_retry',
      owner: 'Lead', checkpoint: FUTURE_CP, evidence: `${hEdit}:repro.test.ts`, base: 'refs/heads/main',
    }, NOW);
    expect('code' in mainRefBypass && mainRefBypass.code).toBe('OUTCOME_RECORD_INVALID');
  }, 30_000);

  test('P2-8: strict isValidOutcomeRecord schema, ENOTDIR + *.jsonl directory fail-closed, and appendJsonl newline-safe repair hint', () => {
    const validBase = {
      schema_version: 1, id: 'o-1234567890ab', recorded_at: NOW.toISOString(), parent_outcome_id: 'P-1',
      outcome_status: 'implementation_rejected', parent_state: 'open', path: 'path_b_reproducer_retry',
      named_owner: 'Lead', preserved_evidence_ref: 'repro.test.ts',
      revision: { branch: 'feat/x', head: 'a'.repeat(40), tree: 'b'.repeat(40), product_patch_id: 'c'.repeat(40), rounds: 2, cap: 2 },
    };
    expect(isValidOutcomeRecord(validBase)).toBe(true);
    expect(isValidOutcomeRecord({ ...validBase, outcome_status: 'bogus' })).toBe(false);
    expect(isValidOutcomeRecord({ ...validBase, path: 'bogus' })).toBe(false);
    expect(isValidOutcomeRecord({ ...validBase, outcome_status: 'objective_invalidated', parent_state: 'open', path: 'path_c_abandon_supersede' })).toBe(false);
    expect(isValidOutcomeRecord({ ...validBase, outcome_status: 'temporarily_blocked', path: 'path_a_ruled_finish' })).toBe(false);
    expect(isValidOutcomeRecord({ ...validBase, target_head: 123 })).toBe(false);
    expect(isValidOutcomeRecord({ ...validBase, target_head: 'not-a-sha' })).toBe(false);
    expect(isValidOutcomeRecord({ ...validBase, revision: { ...validBase.revision, rounds: -1 } })).toBe(false);
    expect(isValidOutcomeRecord({ ...validBase, revision: { ...validBase.revision, rounds: Number.NaN } })).toBe(false);
    expect(isValidOutcomeRecord({ ...validBase, revision: { ...validBase.revision, pr_number: '12' } })).toBe(false);

    // ENOTDIR: outcomes root replaced by a regular file MUST fail closed
    const fx = mkRepo('feat/p2-enotdir');
    const h = fx.commit('app.ts', 'export const e = 1;\n', 'e1');
    const t = fx.git('rev-parse', 'HEAD^{tree}');
    const rootLoc = locateOutcomesRoot(fx.repo, fx.env);
    expect('code' in rootLoc).toBe(false);
    if (!('code' in rootLoc)) {
      fs.mkdirSync(path.dirname(rootLoc.dir), { recursive: true });
      fs.writeFileSync(rootLoc.dir, 'not-a-directory');
      expect(hasRepoOutcomes(fx.repo, fx.env)).toBe(true);
      expect(listRepoOutcomesStrict(fx.repo, fx.env).error).toContain('ENOTDIR');
      expect(checkOutcomeDispatchGuard(fx.repo, fx.env, { branch: 'feat/p2-enotdir', head: h, tree: t }, { base: 'main' }).blocked).toBe(true);
      fs.rmSync(rootLoc.dir, { force: true });

      // Directory named *.jsonl inside outcomes dir MUST fail closed
      fs.mkdirSync(path.join(rootLoc.dir, 'evil.jsonl'), { recursive: true });
      expect(hasRepoOutcomes(fx.repo, fx.env)).toBe(true);
      expect(listRepoOutcomesStrict(fx.repo, fx.env).error).toContain('is not a regular file');
      expect(checkOutcomeDispatchGuard(fx.repo, fx.env, { branch: 'feat/p2-enotdir', head: h, tree: t }, { base: 'main' }).blocked).toBe(true);
      fs.rmSync(path.join(rootLoc.dir, 'evil.jsonl'), { recursive: true, force: true });

      // appendJsonl separates from a prior line missing trailing newline, and corrupt JSONL error includes repair doc link
      const r1 = recordOutcome(fx.repo, fx.env, {
        parentId: 'P2-NL', status: 'temporarily_blocked', path: 'path_b_reproducer_retry',
        owner: 'Lead', checkpoint: FUTURE_CP, evidence: 'repro.test.ts', nextStep: 'step 1', stopKind: 'plan',
      }, NOW);
      expect('code' in r1).toBe(false);
      if (!('code' in r1)) {
        // Strip trailing newline to simulate torn/unterminated tail before next append
        const contentNoNl = fs.readFileSync(r1.loc.file, 'utf8').replace(/\n+$/, '');
        fs.writeFileSync(r1.loc.file, contentNoNl, 'utf8');
        const r2 = recordOutcome(fx.repo, fx.env, {
          parentId: 'P2-NL', status: 'temporarily_blocked', path: 'path_b_reproducer_retry',
          owner: 'Lead', checkpoint: '2026-12-25T18:00:00Z', evidence: 'repro.test.ts', nextStep: 'step 2', stopKind: 'plan',
        }, new Date('2026-12-14T15:00:00Z'));
        expect('code' in r2).toBe(false);
        const rows = readOutcomeRowsStrict(fx.repo, fx.env, 'P2-NL');
        expect(rows.error).toBeUndefined();
        expect(rows.rows).toHaveLength(2);
        // Corrupt line names file:line AND troubleshooting repair anchor
        fs.appendFileSync(r1.loc.file, '{torn-json');
        const bad = readOutcomeRowsStrict(fx.repo, fx.env, 'P2-NL');
        expect(bad.error).toContain('ARTIFACT_MALFORMED_JSONL');
        expect(bad.error).toContain(r1.loc.file);
        expect(bad.error).toContain('crew/docs/troubleshooting.md#outcome-ledger-repair');
      }
    }
  }, 30_000);

  test('P2-9: scanOutcomeFields enforces normalized-text parity (zero-width/fullwidth/entity obfuscation), tightened @ SHA, and epoch bounds', () => {
    const ccPrefix = ['4532', '0151', '1283'].join('');
    const ccSuffix = ['03', '66'].join('');
    // Zero-width obfuscated card number inside commit= MUST be rejected (zero PII exemption when normalized !== raw)
    expect(scanOutcomeFields({ evidence: `commit=${ccPrefix}\u200b${ccSuffix}` })?.code).toBe('APPROVAL_RECORD_SECRET');
    // Zero-width obfuscated phone number inside commit= MUST be rejected (12 digits split or extended by zero-width)
    const numSha = ['367120', '488513'].join('');
    const ph11 = ['1', '415', '555', '2671'].join('');
    expect(scanOutcomeFields({ evidence: `commit=${ph11}\u200b2` })?.code).toBe('APPROVAL_RECORD_SECRET');
    expect(scanOutcomeFields({ evidence: `commit=${numSha}\u200b9` })?.code).toBe('APPROVAL_RECORD_SECRET');
    // Fullwidth digits MUST be rejected
    expect(scanOutcomeFields({ evidence: 'commit=４５３２０１５１１２８３０３６６' })?.code).toBe('APPROVAL_RECORD_SECRET');
    // Loose @ without owner/repo prefix MUST NOT exempt a phone number or 12-digit token
    expect(scanOutcomeFields({ evidence: `user@${numSha}` })?.code).toBe('APPROVAL_RECORD_SECRET');
    expect(scanOutcomeFields({ evidence: `@${numSha}` })?.code).toBe('APPROVAL_RECORD_SECRET');
    expect(scanOutcomeFields({ evidence: `foo@${numSha}.com` })?.code).toBe('APPROVAL_RECORD_SECRET');
    // Real owner/repo@12hex commit ref IS accepted
    expect(scanOutcomeFields({ evidence: `garrytan/gstack@${numSha}` })).toBeNull();
    // Bogus non-epoch 10-digit number in stopRun / ownerRef MUST NOT be exempted
    const bogusEpoch = ['1415', '555', '199'].join('');
    expect(scanOutcomeFields({ stopRun: `12345-${bogusEpoch}-12345678` })?.code).toBe('APPROVAL_RECORD_SECRET');
    expect(scanOutcomeFields({ ownerRef: `OWN-36:${bogusEpoch}` })?.code).toBe('APPROVAL_RECORD_SECRET');
  });

  test('P2-10: behavioral execution of lib/capy-review-pass.js stage path classifies OUTCOME_CAP_RESET_REFUSED and OUTCOME_PATH_A_EXHAUSTED with zero subagents', async () => {
    const script = fs.readFileSync(path.join(ROOT, 'lib', 'capy-review-pass.js'), 'utf8');
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (...args: string[]) => (...a: unknown[]) => Promise<unknown>;
    const runner = new AsyncFunction('input', 'tools', 'now', script);

    for (const [code, expected] of [
      ['OUTCOME_CAP_RESET_REFUSED', 'OUTCOME_CAP_RESET_REFUSED: stage specialists refused by anti-shelving cap-reset guard'],
      ['OUTCOME_PATH_A_EXHAUSTED', 'OUTCOME_PATH_A_EXHAUSTED: stage specialists refused because single Path A finish is exhausted'],
    ] as const) {
      let subagentCalls = 0;
      const manifest = {
        pass: 'p1',
        next: 'full',
        out: '/tmp/fake-out',
        ledger: '/tmp/fake-out/review-ledger.jsonl',
        merged: '/tmp/fake-out/merged.jsonl',
        base: 'main',
        readers: [{ reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'planned', effort: 'high' }],
      };
      const fakeTools = {
        capy: {
          bash: async ({ command }: { command: string }) => {
            if (command.includes(' pass ')) {
              return { exit_code: 0, output: 'MANIFEST: file=/tmp/fake-out/pass-manifest.json pass=p1 readers=1\n' };
            }
            if (command.includes(' show --manifest ')) {
              return { exit_code: 0, output: `MANIFEST_JSON: ${JSON.stringify(manifest)}\n` };
            }
            if (command.includes(' stage --manifest ')) {
              return {
                exit_code: 3,
                output: `${code}: stage blocked\nSTOP_RECORD: branch=feat/x head=aaaa tree=bbbb reason=${code}\n`,
              };
            }
            return { exit_code: 0, output: '' };
          },
          write: async () => ({}),
        },
        subagent: {
          create: async () => { subagentCalls++; return { tasks: [] }; },
          get: async () => ({}),
          list: async () => ({ tasks: [] }),
        },
        thread: { get: async () => ({ cost: { tokens: 0, credits: 0 } }) },
      };
      const res = await runner({ base: 'main', out: '/tmp/fake-out', pass: 'p1', launchFile: '/dev/null', laneModel: 'google/gemini-4-neon' }, fakeTools, async () => Date.now());
      expect(subagentCalls).toBe(0);
      expect(String(res)).toContain(expected);
    }
  });
});

describe('Pass 1 review & Capy Round 1 hardening regressions (PR 1)', () => {
  test('Capy-1: Path A preserves cap-stopped revision S separately from target_head T and blocks fresh/rebased copies of S', () => {
    const { repo, env, git, commit } = mkRepo('feat/pa-stopped');
    const headS = commit('src.ts', 'export const x = "stopped-impl-S";\n', 'stopped commit S');
    const treeS = git('rev-parse', 'HEAD^{tree}');
    const headT = commit('src.ts', 'export const x = "surgical-edit-T";\n', 'surgical edit T');
    const treeT = git('rev-parse', 'HEAD^{tree}');

    const rec = recordOutcome(repo, env, {
      parentId: 'P-CAPY1', status: 'implementation_rejected', path: 'path_a_ruled_finish',
      owner: 'Lead', checkpoint: FUTURE_CP, evidence: `${headS}:repro.test.ts`,
      mechanism: 'pa-mechanism', targetHead: headT, base: 'main',
    }, NOW);
    expect('record' in rec).toBe(true);
    if (!('record' in rec)) return;
    expect(rec.record.target_head).toBe(headT);
    expect(rec.record.stopped_revision?.head).toBe(headS);

    const allowT = checkOutcomeDispatchGuard(repo, env, { branch: 'feat/pa-stopped', head: headT, tree: treeT }, { base: 'main', nextStep: 'targeted' });
    expect(allowT.blocked).toBe(false);

    // Fresh branch at exact stopped commit S is blocked by both checkOutcomeRetry and dispatch guard
    git('checkout', '-q', '-b', 'feat/retry-at-S', headS);
    const retryAtS = checkOutcomeRetry(repo, env, {
      parentId: 'P-CAPY1', mechanism: 'distinct-mech-S', reproducer: 'repro.test.ts', base: 'main',
    });
    expect('code' in retryAtS && retryAtS.code).toBe('OUTCOME_CAP_RESET_REFUSED');
    const guardAtS = checkOutcomeDispatchGuard(repo, env, { branch: 'feat/retry-at-S', head: headS, tree: treeS }, { base: 'main', nextStep: 'full' });
    expect(guardAtS.blocked && guardAtS.code).toBe('OUTCOME_CAP_RESET_REFUSED');

    // Rebased copy of S on a fresh branch off main is also blocked via stopped_revision patch-id
    git('checkout', '-q', 'main');
    commit('unrelated.txt', 'main move\n', 'main moves');
    git('checkout', '-q', '-b', 'feat/rebased-S');
    const headSRebased = commit('src.ts', 'export const x = "stopped-impl-S";\n', 'rebased S');
    const treeSRebased = git('rev-parse', 'HEAD^{tree}');
    const retryRebased = checkOutcomeRetry(repo, env, {
      parentId: 'P-CAPY1', mechanism: 'distinct-mech-S2', reproducer: 'repro.test.ts', base: 'main',
    });
    expect('code' in retryRebased && retryRebased.code).toBe('OUTCOME_CAP_RESET_REFUSED');
    const guardRebased = checkOutcomeDispatchGuard(repo, env, { branch: 'feat/rebased-S', head: headSRebased, tree: treeSRebased }, { base: 'main', nextStep: 'full' });
    expect(guardRebased.blocked && guardRebased.code).toBe('OUTCOME_CAP_RESET_REFUSED');
  }, 30_000);

  test('SB-1 & SB-2: blocks rebased-clone second Path A on detached HEAD and blocks empty/detached main cross-branch poisoning', () => {
    const { repo, env, git, commit } = mkRepo('feat/v1');
    const h1 = commit('a.ts', 'export const v = 1;\n', 'v1');

    git('checkout', '-q', '-b', 'feat/victim', 'main');
    const hVictim = commit('victim.ts', 'export const victim = true;\n', 'victim');
    const tVictim = git('rev-parse', 'HEAD^{tree}');

    // SB-2: empty branch at main (and detached HEAD at main) cannot pin feat/victim commit as targetHead
    git('checkout', '-q', '-b', 'feat/empty', 'main');
    const poisonEmpty = recordOutcome(repo, env, {
      parentId: 'P-POISON', status: 'implementation_rejected', path: 'path_a_ruled_finish',
      owner: 'Lead', checkpoint: FUTURE_CP, evidence: `${hVictim}:repro.test.ts`,
      mechanism: 'poison', targetHead: hVictim, base: 'main',
    }, NOW);
    expect('code' in poisonEmpty && poisonEmpty.code).toBe('OUTCOME_RECORD_INVALID');

    git('checkout', '-q', '--detach', 'main');
    const poisonDetached = recordOutcome(repo, env, {
      parentId: 'P-POISON', status: 'implementation_rejected', path: 'path_a_ruled_finish',
      owner: 'Lead', checkpoint: FUTURE_CP, evidence: `${hVictim}:repro.test.ts`,
      mechanism: 'poison', targetHead: hVictim, base: 'main',
    }, NOW);
    expect('code' in poisonDetached && poisonDetached.code).toBe('OUTCOME_RECORD_INVALID');

    expect(checkOutcomeDispatchGuard(repo, env, { branch: 'feat/victim', head: hVictim, tree: tVictim }, { base: 'main', nextStep: 'full' }).blocked).toBe(false);

    // SB-1: record Path A on feat/v1, then rebase identical patch onto main as feat/v2
    git('checkout', '-q', 'feat/v1');
    const r1 = recordOutcome(repo, env, {
      parentId: 'P-CLONE', status: 'implementation_rejected', path: 'path_a_ruled_finish',
      owner: 'Lead', checkpoint: FUTURE_CP, evidence: `${h1}:repro.test.ts`,
      mechanism: 'm1', targetHead: h1, base: 'main',
    }, NOW);
    expect('record' in r1).toBe(true);

    git('checkout', '-q', 'main');
    commit('m.txt', 'advance\n', 'advance main');
    git('checkout', '-q', '-b', 'feat/v2');
    const h2 = commit('a.ts', 'export const v = 1;\n', 'rebased v1');
    const t2 = git('rev-parse', 'HEAD^{tree}');

    const r2 = recordOutcome(repo, env, {
      parentId: 'P-CLONE', status: 'implementation_rejected', path: 'path_a_ruled_finish',
      owner: 'Lead', checkpoint: FUTURE_CP, evidence: `${h2}:repro.test.ts`,
      mechanism: 'm1', targetHead: h2, base: 'main',
    }, NOW);
    expect('code' in r2 && r2.code).toBe('OUTCOME_CAP_RESET_REFUSED');

    const detGuard = checkOutcomeDispatchGuard(repo, env, { branch: undefined, head: h2, tree: t2 }, { base: 'main', nextStep: 'targeted' });
    expect(detGuard.blocked && detGuard.code).toBe('OUTCOME_CAP_RESET_REFUSED');
  }, 30_000);

  test('SB-3, SB-4, SB-5 & SB-7: refuses Path A on closed/retired branch, allows plan-only two_failed_mechanisms from main, and idempotent close replay', () => {
    const { repo, env, git, commit } = mkRepo('feat/retired-first');
    const h1 = commit('r.ts', 'export const r = 1;\n', 'r1');

    // SB-4: Path B retirement blocks opening Path A on the same branch
    const rb = recordOutcome(repo, env, {
      parentId: 'P-RET', status: 'implementation_rejected', path: 'path_b_reproducer_retry',
      owner: 'Lead', checkpoint: FUTURE_CP, evidence: `${h1}:repro.test.ts`, mechanism: 'm-b', base: 'main',
    }, NOW);
    expect('record' in rb).toBe(true);
    const paOnRetired = recordOutcome(repo, env, {
      parentId: 'P-RET', status: 'implementation_rejected', path: 'path_a_ruled_finish',
      owner: 'Lead', checkpoint: FUTURE_CP, evidence: `${h1}:repro.test.ts`, mechanism: 'm-a', targetHead: h1, base: 'main',
    }, NOW);
    expect('code' in paOnRetired && paOnRetired.code).toBe('OUTCOME_CAP_RESET_REFUSED');

    // SB-3: closing via Path B -> Path C blocks a different parent from opening Path A on that branch
    const closed = recordOutcome(repo, env, {
      parentId: 'P-RET', status: 'objective_invalidated', path: 'path_c_abandon_supersede',
      owner: 'Lead', evidence: `${h1}:repro.test.ts`, rationale: 'Empirical dead end',
      authority: 'Garry Tan', words: 'close it', deadEnd: 'empirical_falsification', base: 'main',
    }, NOW);
    expect('record' in closed && closed.skipped).toBe(false);
    // SB-7c: exact identical close replay returns skipped=true without duplicating
    const closedDup = recordOutcome(repo, env, {
      parentId: 'P-RET', status: 'objective_invalidated', path: 'path_c_abandon_supersede',
      owner: 'Lead', evidence: `${h1}:repro.test.ts`, rationale: 'Empirical dead end',
      authority: 'Garry Tan', words: 'close it', deadEnd: 'empirical_falsification', base: 'main',
    }, NOW);
    expect('record' in closedDup && closedDup.skipped).toBe(true);

    const paOnClosed = recordOutcome(repo, env, {
      parentId: 'P-OTHER', status: 'implementation_rejected', path: 'path_a_ruled_finish',
      owner: 'Lead', checkpoint: FUTURE_CP, evidence: `${h1}:repro.test.ts`, mechanism: 'm-new', targetHead: h1, base: 'main',
    }, NOW);
    expect('code' in paOnClosed && paOnClosed.code).toBe('OUTCOME_CAP_RESET_REFUSED');

    // SB-5 & SB-7a: purely plan-only parent with two distinct mechanisms closes from main without --stop-kind plan
    git('checkout', '-q', 'main');
    expect('record' in recordOutcome(repo, env, {
      parentId: 'P-PLAN2', status: 'implementation_rejected', path: 'path_b_reproducer_retry',
      owner: 'Lead', checkpoint: FUTURE_CP, evidence: 'docs/plan-a.md', mechanism: 'plan-mech-1', stopKind: 'plan',
    }, NOW)).toBe(true);
    expect('record' in recordOutcome(repo, env, {
      parentId: 'P-PLAN2', status: 'implementation_rejected', path: 'path_b_reproducer_retry',
      owner: 'Lead', checkpoint: FUTURE_CP, evidence: 'docs/plan-b.md', mechanism: 'plan-mech-2', stopKind: 'plan',
    }, NOW)).toBe(true);
    const planClose = recordOutcome(repo, env, {
      parentId: 'P-PLAN2', status: 'objective_invalidated', path: 'path_c_abandon_supersede',
      owner: 'Lead', evidence: 'docs/plan-b.md', rationale: 'Both plan designs failed',
      authority: 'Garry Tan', words: 'close plan goal', deadEnd: 'two_failed_mechanisms', base: 'main',
    }, NOW);
    expect('record' in planClose && planClose.record.parent_state).toBe('closed');
  }, 30_000);

  test('RT-1, RT-2, RT-3, RT-4 & RT-5: blocks --base bypasses, detached Path A->B bypass, main-merge false positive, zero-net-diff close poison, and Diners Club stopRun', () => {
    const { repo, env, git, commit } = mkRepo('feat/stopped');
    const hStop = commit('s.ts', 'export const s = 1;\n', 'stopped');
    expect('record' in recordOutcome(repo, env, {
      parentId: 'P-BASE', status: 'implementation_rejected', path: 'path_b_reproducer_retry',
      owner: 'Lead', checkpoint: FUTURE_CP, evidence: `${hStop}:repro.test.ts`, mechanism: 'm-stop', base: 'main',
    }, NOW)).toBe(true);

    // RT-1a: --base pointing to stopped branch cannot bypass OUTCOME_CAP_RESET_REFUSED
    git('checkout', '-q', '-b', 'feat/bypass', 'feat/stopped');
    const hBypass = commit('b.ts', 'export const b = 1;\n', 'bypass commit');
    const tBypass = git('rev-parse', 'HEAD^{tree}');
    const retryBypass = checkOutcomeRetry(repo, env, {
      parentId: 'P-BASE', mechanism: 'm-bypass', reproducer: 'repro.test.ts', base: 'feat/stopped',
    });
    expect('code' in retryBypass && retryBypass.code).toBe('OUTCOME_CAP_RESET_REFUSED');
    const guardBypass = checkOutcomeDispatchGuard(repo, env, { branch: 'feat/bypass', head: hBypass, tree: tBypass }, { base: 'feat/stopped', nextStep: 'full' });
    expect(guardBypass.blocked && guardBypass.code).toBe('OUTCOME_CAP_RESET_REFUSED');

    // RT-1b: merging arbitrary local branch sneaked and passing --base sneaked cannot bypass Path A target check
    git('checkout', '-q', '-b', 'feat/pa-base', 'main');
    const hPa1 = commit('pa.ts', 'export const pa = 1;\n', 'pa1');
    expect('record' in recordOutcome(repo, env, {
      parentId: 'P-PABASE', status: 'implementation_rejected', path: 'path_a_ruled_finish',
      owner: 'Lead', checkpoint: FUTURE_CP, evidence: `${hPa1}:repro.test.ts`, mechanism: 'm-pa', targetHead: hPa1, base: 'main',
    }, NOW)).toBe(true);

    git('checkout', '-q', '-b', 'sneaked', 'main');
    commit('sneak.ts', 'export const sneak = 1;\n', 'sneaked');
    git('checkout', '-q', 'feat/pa-base');
    git('merge', '--no-edit', 'sneaked');
    const hSneakedMerge = git('rev-parse', 'HEAD');
    const tSneakedMerge = git('rev-parse', 'HEAD^{tree}');
    const guardSneaked = checkOutcomeDispatchGuard(repo, env, { branch: 'feat/pa-base', head: hSneakedMerge, tree: tSneakedMerge }, { base: 'sneaked', nextStep: 'targeted' });
    expect(guardSneaked.blocked && guardSneaked.code).toBe('OUTCOME_PATH_A_EXHAUSTED');

    // RT-2 & SB-7b: Path A -> Path B retirement on descendant commit blocks detached checkout of T1 too
    expect('record' in recordOutcome(repo, env, {
      parentId: 'P-PABASE', status: 'implementation_rejected', path: 'path_b_reproducer_retry',
      owner: 'Lead', checkpoint: FUTURE_CP, evidence: `${hSneakedMerge}:repro.test.ts`, mechanism: 'm-pa-retired', base: 'main',
    }, NOW)).toBe(true);
    const tPa1 = git('rev-parse', `${hPa1}^{tree}`);
    const guardDetachedRetired = checkOutcomeDispatchGuard(repo, env, { branch: undefined, head: hPa1, tree: tPa1 }, { base: 'main', nextStep: 'targeted' });
    expect(guardDetachedRetired.blocked && guardDetachedRetired.code).toBe('OUTCOME_CAP_RESET_REFUSED');

    // RT-3: landing a Path A PR on main does NOT break checkOutcomeRetry on fresh branches for unrelated parents
    const r3 = mkRepo('feat/landed-pa');
    const hLand = r3.commit('landed.ts', 'export const landed = 1;\n', 'landed pa');
    expect('record' in recordOutcome(r3.repo, r3.env, {
      parentId: 'P-LAND', status: 'implementation_rejected', path: 'path_a_ruled_finish',
      owner: 'Lead', checkpoint: FUTURE_CP, evidence: `${hLand}:repro.test.ts`, mechanism: 'm-land', targetHead: hLand, base: 'main',
    }, NOW)).toBe(true);
    r3.git('checkout', '-q', 'main');
    r3.git('merge', '--ff-only', 'feat/landed-pa');
    r3.git('checkout', '-q', '-b', 'feat/p2', 'main');
    const hP2 = r3.commit('p2.ts', 'export const p2 = 1;\n', 'p2');
    expect('record' in recordOutcome(r3.repo, r3.env, {
      parentId: 'P-OTHER2', status: 'implementation_rejected', path: 'path_b_reproducer_retry',
      owner: 'Lead', checkpoint: FUTURE_CP, evidence: `${hP2}:repro.test.ts`, mechanism: 'm-p2', base: 'main',
    }, NOW)).toBe(true);
    r3.git('checkout', '-q', '-b', 'feat/p2-retry', 'main');
    const freshRetry = checkOutcomeRetry(r3.repo, r3.env, {
      parentId: 'P-OTHER2', mechanism: 'm-p2-distinct', reproducer: 'repro.test.ts', base: 'main',
    });
    expect('ok' in freshRetry && freshRetry.ok).toBe(true);

    // RT-4: zero-net-diff reverted branch close without --branch downgrades to plan-only instead of poisoning main^{tree}
    r3.git('checkout', '-q', '-b', 'feat/reverted', 'main');
    r3.commit('tmp.ts', 'export const tmp = 1;\n', 'add tmp');
    r3.git('revert', '--no-edit', 'HEAD');
    const revClose = recordOutcome(r3.repo, r3.env, {
      parentId: 'P-REVCLOSE', status: 'objective_invalidated', path: 'path_c_abandon_supersede',
      owner: 'Lead', evidence: 'report.md', rationale: 'Reverted branch invalidated',
      authority: 'Garry Tan', words: 'close it', deadEnd: 'owner_cancelled', base: 'main',
    }, NOW);
    expect('record' in revClose && revClose.record.revision.head).toBe('plan-only');
    r3.git('checkout', '-q', 'feat/p2-retry');
    const retryAfterRevClose = checkOutcomeRetry(r3.repo, r3.env, {
      parentId: 'P-OTHER2', mechanism: 'm-p2-distinct-2', reproducer: 'repro.test.ts', base: 'main',
    });
    expect('ok' in retryAfterRevClose && retryAfterRevClose.ok).toBe(true);

    // RT-5: Luhn-valid 14-digit Diners Club card prefixed with run- is rejected in stopRun
    const diners = scanOutcomeFields({ stopRun: 'run-30000000000004' });
    expect(diners?.code).toBe('APPROVAL_RECORD_SECRET');
    expect(scanOutcomeFields({ stopRun: 'autoplan-20261214231500' })).toBeNull();
  }, 30_000);
});


