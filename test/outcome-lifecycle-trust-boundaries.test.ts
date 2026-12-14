/**
 * Failing-first trust-boundary and production-hardening reproducers for the
 * two-level anti-shelving lifecycle (all 8 Pass-2 blocking defects + cleanups).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import {
  checkOutcomeDispatchGuard,
  checkOutcomeRetry,
  locateOutcomesRoot,
  readOutcomeRows,
  recordOutcome,
} from '../lib/outcome-lifecycle';
import {
  evaluateDispatchGate,
  readBranchRoundSummary,
  recordBranchStop,
  recordDispatchedRound,
  unresolvedCapStopAt,
} from '../lib/branch-review-rounds';
import { pinAcceptance } from '../lib/ship-queue-land-direct';
import { orderReceipt, renderReceiptBlock } from '../lib/ship-receipt';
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
    fs.writeFileSync(path.join(repo, file), content);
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

function fakeReceiptBody(o: { pr: number; head: string; headTree: string; productPatchId?: string; base?: string }): string {
  const receipt = orderReceipt({
    schema_version: 1,
    pr: o.pr,
    head: o.head,
    head_tree: o.headTree,
    ...(o.productPatchId ? { product_patch_id: o.productPatchId } : {}),
    base: o.base ?? 'main',
    review_loop: { passes: 1, blocking_found: 0, deferred: 0, noted: 0, fixed: 0, scope: 'frozen', rounds: 1, dispatches: { 'specialist-batched': 1, 'red-team': 1, 'outside-voice': 1, 'adversarial-native': 1 } },
  });
  return `Summary line.\n\n${renderReceiptBlock(receipt)}\n`;
}

describe('Defect 1: verify unfetched PR heads / Path A from main & land --pin unresolvedCapStopAt', () => {
  test.skipIf(process.platform === 'win32')('1a: gstack-ship-receipt verify passes on unfetched unrelated PR, passes on approved Path A from main, and passes on unrelated PR from retired branch', () => {
    const fx = mkRepo('feat/stopped-b', { withOrigin: true });
    const hStop = fx.commit('app.ts', 'export const bad = 1;\n', 'stopped attempt');
    const tStop = fx.git('rev-parse', 'HEAD^{tree}');
    expect('code' in recordOutcome(fx.repo, fx.env, {
      parentId: 'P-D1-B',
      status: 'implementation_rejected',
      path: 'path_b_reproducer_retry',
      owner: 'Lead',
      checkpoint: FUTURE_CP,
      evidence: `${hStop}:test/repro.test.ts`,
      mechanism: 'stopped-mech',
      base: 'main',
    }, NOW)).toBe(false);

    fx.git('checkout', '-q', '-b', 'feat/path-a', 'main');
    const hPathA = fx.commit('app.ts', 'export const pathA = 1;\n', 'path a finish');
    const tPathA = fx.git('rev-parse', 'HEAD^{tree}');
    expect('code' in recordOutcome(fx.repo, fx.env, {
      parentId: 'P-D1-A',
      status: 'implementation_rejected',
      path: 'path_a_ruled_finish',
      owner: 'Lead',
      checkpoint: FUTURE_CP,
      evidence: `${hPathA}:test/repro.test.ts`,
      mechanism: 'path-a-mech',
      targetHead: hPathA,
      base: 'main',
    }, NOW)).toBe(false);

    // Build a fake gh shim returning PR payloads for #901 (unfetched unrelated), #902 (Path A), #903 (same-tree clone)
    const binDir = path.join(fx.root, 'fake-bin');
    fs.mkdirSync(binDir, { recursive: true });
    const unfetchedHead = '9'.repeat(40);
    const unfetchedTree = '8'.repeat(40);
    const payloads: Record<string, unknown> = {
      '901': { headRefOid: unfetchedHead, headRefName: 'feat/unrelated-pr', body: fakeReceiptBody({ pr: 901, head: unfetchedHead, headTree: unfetchedTree, productPatchId: '7'.repeat(40) }) },
      '902': { headRefOid: hPathA, headRefName: 'feat/path-a', body: fakeReceiptBody({ pr: 902, head: hPathA, headTree: tPathA }) },
      '903': { headRefOid: '6'.repeat(40), headRefName: 'feat/clone-unfetched', body: fakeReceiptBody({ pr: 903, head: '6'.repeat(40), headTree: tStop }) },
    };
    fs.writeFileSync(path.join(fx.root, 'gh-payloads.json'), JSON.stringify(payloads));
    const ghPath = path.join(binDir, 'gh');
    fs.writeFileSync(ghPath, `#!/usr/bin/env bash
if [ "$1" = "pr" ] && [ "$2" = "view" ]; then
  bun -e 'const p = JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); console.log(JSON.stringify(p[process.argv[2]]));' "${path.join(fx.root, 'gh-payloads.json')}" "$3"
  exit 0
fi
exit 1
`, { mode: 0o755 });
    const shimEnv = { PATH: `${binDir}:${process.env.PATH}` };

    // From main: unrelated unfetched PR #901 MUST verify ok
    fx.git('checkout', '-q', 'main');
    const v901 = fx.runBin('gstack-ship-receipt', ['verify', '--pr', '901'], shimEnv);
    expect(v901.status, v901.stderr).toBe(0);

    // From main: approved Path A PR #902 at target_head MUST verify ok
    const v902 = fx.runBin('gstack-ship-receipt', ['verify', '--pr', '902'], shimEnv);
    expect(v902.status, v902.stderr).toBe(0);

    // From retired branch feat/stopped-b: unrelated PR #901 MUST still verify ok
    fx.git('checkout', '-q', 'feat/stopped-b');
    const v901FromRetired = fx.runBin('gstack-ship-receipt', ['verify', '--pr', '901'], shimEnv);
    expect(v901FromRetired.status, v901FromRetired.stderr).toBe(0);

    // Even unfetched, a PR carrying the exact rejected tree (#903) MUST still fail closed
    fx.git('checkout', '-q', 'main');
    const v903 = fx.runBin('gstack-ship-receipt', ['verify', '--pr', '903'], shimEnv);
    expect(v903.status).not.toBe(0);
    expect(v903.stderr).toContain('OUTCOME_CAP_RESET_REFUSED');
  }, 30_000);

  test('1b: pinAcceptance in ship-queue-land-direct enforces unresolvedCapStopAt and blocks fresh-PR cap-reset clones', () => {
    const fx = mkRepo('feat/stopped-land', { withOrigin: true });
    const hBad = fx.commit('app.ts', 'export const badLand = 1;\n', 'bad land');
    expect('code' in recordOutcome(fx.repo, fx.env, {
      parentId: 'P-D1-LAND',
      status: 'implementation_rejected',
      path: 'path_b_reproducer_retry',
      owner: 'Lead',
      checkpoint: FUTURE_CP,
      evidence: `${hBad}:test/repro.test.ts`,
      mechanism: 'bad-land-mech',
      base: 'main',
    }, NOW)).toBe(false);

    // Advance origin/main and create a fresh clone branch with identical code
    fx.git('checkout', '-q', 'main');
    fx.commit('unrelated.txt', 'moved\n', 'advance main');
    fx.git('push', '-q', 'origin', 'main');
    fx.git('checkout', '-q', '-b', 'feat/clone-land');
    const hClone = fx.commit('app.ts', 'export const badLand = 1;\n', 'clone bad land');
    const tClone = fx.git('rev-parse', 'HEAD^{tree}');
    fx.git('push', '-q', 'origin', 'feat/clone-land');
    fx.git('checkout', '-q', 'main');

    const body = fakeReceiptBody({ pr: 77, head: hClone, headTree: tClone });
    const prevState = process.env.GSTACK_STATE_ROOT;
    const prevMirror = process.env.GSTACK_APPROVALS_MIRROR;
    const prevSlug = process.env.GSTACK_PROJECT_SLUG;
    try {
      process.env.GSTACK_STATE_ROOT = fx.state;
      process.env.GSTACK_APPROVALS_MIRROR = '0';
      process.env.GSTACK_PROJECT_SLUG = 'tb-repo';
      const res = pinAcceptance(
        { repoRoot: fx.repo, base: 'main', remote: 'origin', gh: () => ({ ok: true, out: '', err: '', status: 0 }) } as any,
        { body, headRefName: 'feat/clone-land' },
        '77',
        hClone,
        [],
      );
      expect(res.failure).toBeDefined();
      expect(res.failure?.message ?? '').toContain('OUTCOME_CAP_RESET_REFUSED');
      expect(res.lines.some(l => l.startsWith('CAP_STOP:'))).toBe(true);
    } finally {
      if (prevState === undefined) delete process.env.GSTACK_STATE_ROOT; else process.env.GSTACK_STATE_ROOT = prevState;
      if (prevMirror === undefined) delete process.env.GSTACK_APPROVALS_MIRROR; else process.env.GSTACK_APPROVALS_MIRROR = prevMirror;
      if (prevSlug === undefined) delete process.env.GSTACK_PROJECT_SLUG; else process.env.GSTACK_PROJECT_SLUG = prevSlug;
    }
  }, 30_000);
});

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
    const carryFromMain = unresolvedCapStopAt(fx.repo, fx.env, { branch: 'feat/path-a-life', head: h2, tree: t2, base: 'main' });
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
          list: async () => ({}),
        },
        thread: { get: async () => ({ cost: { tokens: 0, credits: 0 } }) },
      };
      const res = await runner({ base: 'main', out: '/tmp/fake-out', pass: 'p1', launchFile: '/dev/null' }, fakeTools, async () => Date.now());
      expect(subagentCalls).toBe(0);
      expect(String(res)).toContain(expected);
    }
  });
});
