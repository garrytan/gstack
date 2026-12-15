/**
 * Trust-boundary & failing-first regression suite for lib/outcome-lifecycle-store.ts
 * and lib/outcome-lifecycle.ts (all Store+CLI findings: removed persisted base_ref,
 * removed --stopped-head, Path A/B/C stopped_revision capture, guardPathARecordWrite
 * stopped_rev check, countDistinctFailedMechanisms dedup, detached-HEAD Path A->B,
 * temporarily_blocked->Path A transition, strict schema, ENOTDIR/ELOOP, locking,
 * mirror containment, and normalized-text PII/secret scanning).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { branchKey } from '../lib/approval-record';
import {
  checkOutcomeRetry,
  effectiveLatestOutcome,
  effectiveParentState,
  listRepoOutcomesStrict,
  locateOutcome,
  locateOutcomesRoot,
  readOutcomeRowsStrict,
  recordOutcome,
} from '../lib/outcome-lifecycle';
import {
  isValidOutcomeRecord,
  readJsonlStrict,
  resolveOutcomeBase,
  scanOutcomeFields,
  type OutcomeRecord,
} from '../lib/outcome-lifecycle-store';
import { spawnSync } from '../lib/spawn-sync';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) {
    const d = dirs.pop()!;
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

function makeRepo(name: string, opts: { withMirror?: boolean; initBranch?: string } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `outcome-tb-${name}-`));
  dirs.push(root);
  const repo = path.join(root, 'repo');
  const stateRoot = path.join(root, 'state');
  const mirrorRoot = path.join(root, 'mirror', 'outcomes');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(stateRoot, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GSTACK_STATE_ROOT: stateRoot,
    GSTACK_PROJECT_SLUG: `proj-tb-${name}`,
    GSTACK_APPROVALS_MIRROR: opts.withMirror === false ? '0' : '1',
    ...(opts.withMirror === false ? {} : { GSTACK_OUTCOMES_DIR: mirrorRoot }),
  };
  delete env.GSTACK_APPROVALS_DIR;
  delete env.GSTACK_CAPY;

  const git = (...args: string[]) => {
    const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8', timeout: 15_000, env });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
    return (r.stdout ?? '').trim();
  };
  git('init', '-b', opts.initBranch ?? 'main');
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
  commit('README.md', '# trust-boundary fixture\n', 'init');
  const writeReviewRoundsStop = (branch: string, headSha: string, treeSha?: string) => {
    const rrDir = path.join(stateRoot, 'projects', `proj-tb-${name}`, 'review-rounds');
    fs.mkdirSync(rrDir, { recursive: true });
    const file = path.join(rrDir, `${branchKey(branch)}.json`);
    fs.writeFileSync(file, JSON.stringify({
      v: 1,
      branch,
      slug: `proj-tb-${name}`,
      updated_at: new Date().toISOString(),
      rounds: [{ round: 2, head: headSha, tree: treeSha ?? git('rev-parse', `${headSha}^{tree}`), status: 'stopped' }],
      stops: [{ at: new Date().toISOString(), head: headSha, tree: treeSha ?? git('rev-parse', `${headSha}^{tree}`), rounds: 2, cap: 2, reason: 'cap', unresolved_blockers: [], evidence_paths: [], source: 'stop' }],
    }, null, 2));
  };
  return { root, repo, stateRoot, mirrorRoot, env, git, commit, writeReviewRoundsStop };
}

const futureIso = (days = 7) => new Date(Date.now() + days * 86_400_000).toISOString();

describe('Subtraction 1: No persisted mutable base_ref (prevents deleted-base repo bricking & base fast-forward bypasses)', () => {
  test('deleting a historical --base branch never bricks unrelated PRs and still catches rebased clones', () => {
    const fx = makeRepo('deleted-base');
    fx.git('checkout', '-b', 'release-v1');
    fx.commit('docs/rel.md', 'release 1\n', 'release branch');
    fx.git('checkout', '-b', 'feat/on-rel');
    const stoppedHead = fx.commit('lib/rel-fix.ts', 'export const relFix = 1;\n', 'stopped on release-v1');

    const rec = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-DELBASE',
      status: 'implementation_rejected',
      path: 'path_b_reproducer_retry',
      owner: 'Captain One',
      checkpoint: futureIso(5),
      evidence: `commit:${stoppedHead.slice(0, 12)}`,
      mechanism: 'release-v1 mechanism',
      base: 'release-v1',
    });
    expect('code' in rec).toBe(false);
    if ('code' in rec) return;
    // base_ref must NEVER be persisted
    expect('base_ref' in rec.record.revision).toBe(false);

    // Delete the historical release-v1 branch completely
    fx.git('checkout', 'main');
    fx.git('branch', '-D', 'release-v1');

    // Unrelated PRs & distinct Path B retries MUST NOT brick
    fx.git('checkout', '-b', 'feat/distinct-on-main');
    fx.commit('lib/other.ts', 'export const other = 2;\n', 'unrelated work');
    const retryOk = checkOutcomeRetry(fx.repo, fx.env, {
      parentId: 'OBJ-DELBASE',
      mechanism: 'distinct main mechanism',
      reproducer: 'test/repro.test.ts',
      base: 'main',
    });
    expect('ok' in retryOk && retryOk.ok).toBe(true);

    // Rebased clone of the stopped patch on main is STILL caught
    fx.git('checkout', 'main');
    fx.git('checkout', '-b', 'feat/rebased-clone');
    fx.commit('lib/rel-fix.ts', 'export const relFix = 1;\n', 'rebased identical patch');
    const retryBlocked = checkOutcomeRetry(fx.repo, fx.env, {
      parentId: 'OBJ-DELBASE',
      mechanism: 'renamed mechanism',
      reproducer: 'test/repro.test.ts',
      base: 'main',
    });
    expect('code' in retryBlocked).toBe(true);
    if ('code' in retryBlocked) expect(retryBlocked.reason).toBe('outcome_cap_reset_refused');
  }, 30_000);

  test('blocks fast-forwarded mutable --base branch AND rebased-clone --base branch (even when cur.head === baseCommit)', () => {
    const fx = makeRepo('sneaky-base');
    // Set up origin/main remote tracking ref at initial main
    const initMain = fx.git('rev-parse', 'main');
    fx.git('update-ref', 'refs/remotes/origin/main', initMain);

    fx.git('checkout', '-b', 'feat/stopped-s');
    const headS = fx.commit('lib/core.ts', 'export const broken = true;\n', 'stopped commit S');
    const rec = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-SNEAK',
      status: 'implementation_rejected',
      path: 'path_b_reproducer_retry',
      owner: 'Captain One',
      checkpoint: futureIso(5),
      evidence: `commit:${headS.slice(0, 12)}`,
      mechanism: 'broken v1',
      base: 'main',
    });
    expect('code' in rec).toBe(false);

    // Attack A: fast-forward a separate --base branch to include S
    fx.git('checkout', '-b', 'fake-base', headS);
    fx.git('checkout', '-b', 'feat/bypass-ff', 'fake-base');
    fx.commit('lib/nop.ts', 'export const n = 1;\n', 'commit atop fake-base');
    const ffBypass = checkOutcomeRetry(fx.repo, fx.env, {
      parentId: 'OBJ-SNEAK',
      mechanism: 'sneaky ff mechanism',
      reproducer: 'test/repro.test.ts',
      base: 'fake-base',
    });
    expect('code' in ffBypass).toBe(true);
    if ('code' in ffBypass) expect(ffBypass.reason).toBe('outcome_cap_reset_refused');

    // Attack B: fast-forward local refs/heads/main ahead of origin/main to S and pass --base refs/heads/main
    fx.git('checkout', 'main');
    fx.git('merge', '--ff-only', headS);
    fx.git('checkout', '-b', 'feat/bypass-local-main');
    const localMainBypass = checkOutcomeRetry(fx.repo, fx.env, {
      parentId: 'OBJ-SNEAK',
      mechanism: 'local main ff',
      reproducer: 'test/repro.test.ts',
      base: 'refs/heads/main',
    });
    expect('code' in localMainBypass).toBe(true);
    if ('code' in localMainBypass) expect(localMainBypass.reason).toBe('outcome_cap_reset_refused');
    // Restore local main to origin/main
    fx.git('checkout', 'main');
    fx.git('reset', '--hard', initMain);

    // Attack C: rebased clone branch used as --base (different SHA, identical patch-id/tree to S), cur.head === baseCommit
    fx.git('checkout', 'main');
    fx.commit('docs/bump.md', 'advance main slightly\n', 'bump main');
    fx.git('update-ref', 'refs/remotes/origin/main', fx.git('rev-parse', 'main'));
    fx.git('checkout', '-b', 'rebased-clone-base');
    fx.commit('lib/core.ts', 'export const broken = true;\n', 'rebased clone of S');
    fx.git('checkout', '-b', 'feat/at-clone-base');
    const cloneBaseBypass = checkOutcomeRetry(fx.repo, fx.env, {
      parentId: 'OBJ-SNEAK',
      mechanism: 'rebased clone base',
      reproducer: 'test/repro.test.ts',
      base: 'rebased-clone-base',
    });
    expect('code' in cloneBaseBypass).toBe(true);
    if ('code' in cloneBaseBypass) expect(cloneBaseBypass.reason).toBe('outcome_cap_reset_refused');

    // Attack D: recording an outcome on a commit above a --base pointing to a stopped clone also fails closed
    fx.commit('lib/extra-sneak.ts', 'export const extra = 1;\n', 'commit above sneaky base');
    const recSneakyBase = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-SNEAK-2',
      status: 'implementation_rejected',
      path: 'path_b_reproducer_retry',
      owner: 'Captain One',
      checkpoint: futureIso(5),
      evidence: 'test/repro.test.ts',
      base: 'rebased-clone-base',
    });
    expect('code' in recSneakyBase).toBe(true);
    if ('code' in recSneakyBase) expect(recSneakyBase.reason).toBe('outcome_cap_reset_refused');
  }, 30_000);
});

describe('Subtraction 2 & stopped_revision coverage across Path A, Path B, Path C, and mechanism dedup', () => {
  test('captures authoritative review-rounds stop S on Path A, Path B, and Path C even when branch moved past S', () => {
    const fx = makeRepo('stopped-rev-all-paths');

    // 1. Path A: T1 is 2 commits ahead of logged stop S -> stopped_revision must be S (not T1^1)
    fx.git('checkout', '-b', 'feat/path-a-multi');
    const sA = fx.commit('lib/a.ts', 'export const a = "stopped";\n', 'stopped S');
    fx.writeReviewRoundsStop('feat/path-a-multi', sA);
    fx.commit('lib/a.ts', 'export const a = "mid";\n', 'intermediate edit');
    const tA = fx.commit('lib/a.ts', 'export const a = "final";\n', 'final Path A edit');
    const recA = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-SREV-A',
      status: 'implementation_rejected',
      path: 'path_a_ruled_finish',
      owner: 'Captain Two',
      checkpoint: futureIso(5),
      evidence: `commit:${sA.slice(0, 12)}`,
      targetHead: tA,
      base: 'main',
    });
    expect('code' in recA).toBe(false);
    if ('code' in recA) return;
    expect(recA.record.stopped_revision?.head).toBe(sA);

    // 2. Path B: branch moved to post-cap commit T1 after logged stop S -> stopped_revision captures S and blocks fresh branch off S
    fx.git('checkout', 'main');
    fx.git('checkout', '-b', 'feat/path-b-postcap');
    const sB = fx.commit('lib/b.ts', 'export const b = "stopped-b";\n', 'stopped S for Path B');
    fx.writeReviewRoundsStop('feat/path-b-postcap', sB);
    fx.commit('lib/b.ts', 'export const b = "post-cap-edit";\n', 'post-cap edit T1');
    const recB = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-SREV-B',
      status: 'implementation_rejected',
      path: 'path_b_reproducer_retry',
      owner: 'Captain Two',
      checkpoint: futureIso(5),
      evidence: `commit:${sB.slice(0, 12)}`,
      mechanism: 'path-b-mech',
      base: 'main',
    });
    expect('code' in recB).toBe(false);
    if ('code' in recB) return;
    expect(recB.record.stopped_revision?.head).toBe(sB);

    // Fresh branch with rebased copy of sB must be refused by checkOutcomeRetry
    fx.git('checkout', 'main');
    fx.git('checkout', '-b', 'feat/retry-copy-sb');
    fx.commit('lib/b.ts', 'export const b = "stopped-b";\n', 'rebased copy of sB');
    const blockedSB = checkOutcomeRetry(fx.repo, fx.env, {
      parentId: 'OBJ-SREV-B',
      mechanism: 'other-mech',
      reproducer: 'test/b.test.ts',
      base: 'main',
    });
    expect('code' in blockedSB).toBe(true);
    if ('code' in blockedSB) expect(blockedSB.reason).toBe('outcome_cap_reset_refused');

    // 3. Path C: close on post-cap commit T1 still captures logged stop S
    fx.git('checkout', 'main');
    fx.git('checkout', '-b', 'feat/path-c-postcap');
    const sC = fx.commit('lib/c.ts', 'export const c = "stopped-c";\n', 'stopped S for Path C');
    fx.writeReviewRoundsStop('feat/path-c-postcap', sC);
    fx.commit('lib/c.ts', 'export const c = "post-cap-c";\n', 'post-cap edit on C');
    const recC = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-SREV-C',
      status: 'objective_invalidated',
      path: 'path_c_abandon_supersede',
      owner: 'Captain Two',
      evidence: 'docs/shelved-c.md',
      rationale: 'Falsified empirically',
      authority: 'Project Owner',
      words: 'Close C',
      deadEnd: 'empirical_falsification',
      base: 'main',
    });
    expect('code' in recC).toBe(false);
    if ('code' in recC) return;
    expect(recC.record.stopped_revision?.head).toBe(sC);
  }, 30_000);

  test('guardPathARecordWrite checks v.stopped_rev so rebased S + edit T2 cannot open a second Path A finish', () => {
    const fx = makeRepo('guard-pa-stopped-rev');
    fx.git('checkout', '-b', 'feat/orig-a');
    const s1 = fx.commit('lib/work.ts', 'export const w = "stopped-patch";\n', 'stopped S1');
    const t1 = fx.commit('lib/work.ts', 'export const w = "stopped-patch-surgical-1";\n', 'Path A T1');

    const firstA = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-PA-CLONE',
      status: 'implementation_rejected',
      path: 'path_a_ruled_finish',
      owner: 'Captain Three',
      checkpoint: futureIso(5),
      evidence: `commit:${s1.slice(0, 12)}`,
      targetHead: t1,
      base: 'main',
    });
    expect('code' in firstA).toBe(false);

    // Fresh branch rebases S1 -> S1' and adds a DIFFERENT surgical edit T2
    fx.git('checkout', 'main');
    fx.commit('docs/main-move.md', 'advance main\n', 'advance main');
    fx.git('checkout', '-b', 'feat/clone-a');
    fx.commit('lib/work.ts', 'export const w = "stopped-patch";\n', 'rebased S1 prime');
    const t2 = fx.commit('lib/work.ts', 'export const w = "stopped-patch-surgical-2";\n', 'different surgical edit T2');

    // Attempting a second Path A on feat/clone-a must be refused because v.stopped_rev matches s1
    const secondA = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-PA-CLONE',
      status: 'implementation_rejected',
      path: 'path_a_ruled_finish',
      owner: 'Captain Three',
      checkpoint: futureIso(5),
      evidence: 'test/repro.test.ts',
      targetHead: t2,
      base: 'main',
    });
    expect('code' in secondA).toBe(true);
    if ('code' in secondA) expect(secondA.reason).toBe('outcome_cap_reset_refused');
  }, 30_000);

  test('countDistinctFailedMechanisms checks recordRevisions & ancestry so Path A + Path B on one attempt never counts as 2', () => {
    const fx = makeRepo('dedup-mechanisms');
    fx.git('checkout', '-b', 'feat/single-attempt');
    const s = fx.commit('lib/algo.ts', 'export const algo = "v1";\n', 'stopped commit S');
    const t1 = fx.commit('lib/algo.ts', 'export const algo = "v1-narrow";\n', 'Path A edit T1');

    // Record Path A on T1 (stopped_revision = S) with mechanism 1
    const recA = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-DEDUP',
      status: 'implementation_rejected',
      path: 'path_a_ruled_finish',
      owner: 'Captain Four',
      checkpoint: futureIso(5),
      evidence: `commit:${s.slice(0, 12)}`,
      mechanism: 'mechanism-alpha',
      targetHead: t1,
      base: 'main',
    });
    expect('code' in recA).toBe(false);

    // Record Path B on a detached checkout at S (or descendant) with a DIFFERENT mechanism label
    fx.git('checkout', '--detach', s);
    const recB = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-DEDUP',
      status: 'implementation_rejected',
      path: 'path_b_reproducer_retry',
      owner: 'Captain Four',
      checkpoint: futureIso(5),
      evidence: `commit:${s.slice(0, 12)}`,
      mechanism: 'mechanism-beta-renamed',
      base: 'main',
    });
    expect('code' in recB).toBe(false);

    // Closing with two_failed_mechanisms must FAIL (found 1, NOT 2!)
    const badClose = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-DEDUP',
      status: 'objective_invalidated',
      path: 'path_c_abandon_supersede',
      owner: 'Captain Four',
      evidence: 'docs/shelved.md',
      rationale: 'Tried splitting one attempt into two labels',
      authority: 'Project Owner',
      words: 'Close after two mechanisms',
      deadEnd: 'two_failed_mechanisms',
      base: 'main',
    });
    expect('code' in badClose).toBe(true);
    if ('code' in badClose) {
      expect(badClose.reason).toBe('outcome_dead_end_unmet');
      expect(badClose.message).toContain('found 1');
    }
  }, 30_000);
});

describe('State-matrix & detached-HEAD regressions', () => {
  test('detached-HEAD Path A retired via descendant Path B refuses reopening Path A on original target or descendant', () => {
    const fx = makeRepo('detached-pa-retire');
    fx.git('checkout', '-b', 'feat/det-work');
    fx.commit('lib/det.ts', 'export const d = 1;\n', 'S');
    const t1 = fx.commit('lib/det.ts', 'export const d = 2;\n', 'T1');
    fx.git('checkout', '--detach', t1);

    const pa = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-DET',
      status: 'implementation_rejected',
      path: 'path_a_ruled_finish',
      owner: 'Captain Five',
      checkpoint: futureIso(5),
      evidence: `commit:${t1.slice(0, 12)}`,
      targetHead: t1,
      base: 'main',
    });
    expect('code' in pa).toBe(false);

    // Advance detached HEAD to T2 and retire via Path B
    const t2 = fx.commit('lib/det.ts', 'export const d = 3;\n', 'T2 descendant');
    const pb = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-DET',
      status: 'implementation_rejected',
      path: 'path_b_reproducer_retry',
      owner: 'Captain Five',
      checkpoint: futureIso(5),
      evidence: `commit:${t2.slice(0, 12)}`,
      mechanism: 'det-mech-1',
      base: 'main',
    });
    expect('code' in pb).toBe(false);

    // Going back to detached T1 and attempting Path A must be refused
    fx.git('checkout', '--detach', t1);
    const reopenT1 = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-DET',
      status: 'implementation_rejected',
      path: 'path_a_ruled_finish',
      owner: 'Captain Five',
      checkpoint: futureIso(5),
      evidence: `commit:${t1.slice(0, 12)}`,
      targetHead: t1,
      base: 'main',
    });
    expect('code' in reopenT1).toBe(true);
    if ('code' in reopenT1) expect(reopenT1.reason).toBe('outcome_cap_reset_refused');
  }, 30_000);

  test('state-matrix cell: temporarily_blocked:path_b_reproducer_retry allows subsequent implementation_rejected:path_a_ruled_finish', () => {
    const fx = makeRepo('sm-tb-to-pa');
    fx.git('checkout', '-b', 'feat/tb-then-pa');
    const s = fx.commit('lib/tb.ts', 'export const tb = 1;\n', 'initial work');

    const tb = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-TB-PA',
      status: 'temporarily_blocked',
      path: 'path_b_reproducer_retry',
      owner: 'Captain Six',
      checkpoint: futureIso(5),
      evidence: `commit:${s.slice(0, 12)}`,
      nextStep: 'Wait for dependency PR to merge',
      base: 'main',
    });
    expect('code' in tb).toBe(false);

    const t1 = fx.commit('lib/tb.ts', 'export const tb = 2;\n', 'narrow ruled edit');
    const pa = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-TB-PA',
      status: 'implementation_rejected',
      path: 'path_a_ruled_finish',
      owner: 'Captain Six',
      checkpoint: futureIso(5),
      evidence: `commit:${s.slice(0, 12)}`,
      targetHead: t1,
      base: 'main',
    });
    expect('code' in pa).toBe(false);
    if ('code' in pa) return;
    expect(pa.record.target_head).toBe(t1);
    expect(pa.record.stopped_revision?.head).toBe(s);
  }, 30_000);
});

describe('Schema validation, ENOTDIR/ELOOP, SHA/base/close guards, mirror containment, locking, and PII scanning', () => {
  test('isValidOutcomeRecord rejects empty strings, persisted base_ref, malformed SHAs, bogus dead_end, and malformed stopped_revision', () => {
    const validSha = 'a'.repeat(40);
    const validSha2 = 'b'.repeat(40);
    const validOpen: OutcomeRecord = {
      schema_version: 1,
      id: 'o-1234567890ab',
      recorded_at: new Date().toISOString(),
      parent_outcome_id: 'OBJ-SCHEMA',
      outcome_status: 'implementation_rejected',
      parent_state: 'open',
      path: 'path_a_ruled_finish',
      named_owner: 'Owner',
      next_checkpoint_utc: futureIso(5),
      preserved_evidence_ref: 'test/x.test.ts',
      target_head: validSha,
      revision: { branch: 'feat/x', head: validSha, tree: validSha2, product_patch_id: validSha, rounds: 2, cap: 2 },
    };
    expect(isValidOutcomeRecord(validOpen)).toBe(true);
    // Reject persisted base_ref
    expect(isValidOutcomeRecord({ ...validOpen, revision: { ...validOpen.revision, base_ref: 'main' } })).toBe(false);
    // Reject empty strings in optional fields
    expect(isValidOutcomeRecord({ ...validOpen, mechanism: '' })).toBe(false);
    expect(isValidOutcomeRecord({ ...validOpen, revision: { ...validOpen.revision, full_patch_id: '' } })).toBe(false);
    expect(isValidOutcomeRecord({ ...validOpen, revision: { ...validOpen.revision, stop_run: '' } })).toBe(false);
    // Reject short/invalid SHAs in revision and stopped_revision
    expect(isValidOutcomeRecord({ ...validOpen, target_head: 'abc123' })).toBe(false);
    expect(isValidOutcomeRecord({ ...validOpen, revision: { ...validOpen.revision, product_patch_id: 'not-a-sha' } })).toBe(false);
    expect(isValidOutcomeRecord({ ...validOpen, stopped_revision: { branch: 'plan-only', head: 'plan-only', tree: 'plan-only', product_patch_id: 'plan-only', rounds: 2, cap: 2 } })).toBe(false);
    expect(isValidOutcomeRecord({ ...validOpen, stopped_revision: { branch: 'feat/x', head: 'short', tree: validSha, product_patch_id: 'none', rounds: 2, cap: 2 } })).toBe(false);
    // Reject open row carrying closure fields
    expect(isValidOutcomeRecord({ ...validOpen, rationale: 'sneaked' })).toBe(false);
    // Reject closed row with invalid dead_end_condition or self-supersede
    const validClosed: OutcomeRecord = {
      schema_version: 1,
      id: 'o-abcdef123456',
      recorded_at: new Date().toISOString(),
      parent_outcome_id: 'OBJ-SCHEMA',
      outcome_status: 'objective_invalidated',
      parent_state: 'closed',
      path: 'path_c_abandon_supersede',
      named_owner: 'Owner',
      preserved_evidence_ref: 'docs/x.md',
      rationale: 'Proven false',
      authority: 'Owner',
      words: 'Close',
      dead_end_condition: 'empirical_falsification',
      revision: { branch: 'plan-only', head: 'plan-only', tree: 'plan-only', product_patch_id: 'plan-only', rounds: 0, cap: 2 },
    };
    expect(isValidOutcomeRecord(validClosed)).toBe(true);
    expect(isValidOutcomeRecord({ ...validClosed, dead_end_condition: 'made_up' })).toBe(false);
    expect(isValidOutcomeRecord({ ...validClosed, dead_end_condition: 'superseded_by:OBJ-SCHEMA' })).toBe(false);
  }, 30_000);

  test('ENOTDIR, *.jsonl directory, circular symlink ELOOP, and corrupt JSONL all fail closed with repair hint', () => {
    const fx = makeRepo('fs-errors', { withMirror: false });
    const root = locateOutcomesRoot(fx.repo, fx.env);
    expect('code' in root).toBe(false);
    if ('code' in root) return;

    // 1. ENOTDIR: outcomes path is a regular file instead of a directory
    fs.mkdirSync(path.dirname(root.dir), { recursive: true });
    fs.writeFileSync(root.dir, 'not a dir\n');
    const enotdir = listRepoOutcomesStrict(fx.repo, fx.env);
    expect(enotdir.error).toContain('ENOTDIR');
    expect(enotdir.error).toContain('crew/docs/troubleshooting.md#artifact-malformed-jsonl');
    fs.unlinkSync(root.dir);

    // 2. Directory named *.jsonl inside outcomes dir fails closed
    fs.mkdirSync(path.join(root.dir, 'fake.jsonl'), { recursive: true });
    const dirJsonl = listRepoOutcomesStrict(fx.repo, fx.env);
    expect(dirJsonl.error).toContain('not a regular file');
    fs.rmSync(path.join(root.dir, 'fake.jsonl'), { recursive: true, force: true });

    // 3. Corrupt JSONL line fails closed
    const badFile = path.join(root.dir, 'corrupt.jsonl');
    fs.writeFileSync(badFile, '{"schema_version":1,"broken":true}\n');
    const corrupt = readJsonlStrict(badFile);
    expect(corrupt.error).toContain('ARTIFACT_MALFORMED_JSONL');
    fs.unlinkSync(badFile);

    // 4. Circular symlink ELOOP fails closed (POSIX)
    if (process.platform !== 'win32') {
      const loopA = path.join(root.dir, 'loop-a.jsonl');
      const loopB = path.join(root.dir, 'loop-b.jsonl');
      fs.symlinkSync(loopB, loopA);
      fs.symlinkSync(loopA, loopB);
      const eloop = listRepoOutcomesStrict(fx.repo, fx.env);
      expect(eloop.error).toContain('ELOOP');
    }
  }, 30_000);

  test('short/invalid --target-head, invalid --base, missing default base, and explicit close on base all fail closed', () => {
    const fx = makeRepo('arg-validation');
    fx.git('checkout', '-b', 'feat/val');
    const h = fx.commit('lib/v.ts', 'export const v = 1;\n', 'work');

    // Short (<7 hex) SHA rejected
    const shortSha = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-VAL',
      status: 'implementation_rejected',
      path: 'path_a_ruled_finish',
      owner: 'Owner',
      checkpoint: futureIso(5),
      evidence: 'test/v.test.ts',
      targetHead: h.slice(0, 6),
      base: 'main',
    });
    expect('code' in shortSha).toBe(true);

    // Non-hex / option-like --target-head rejected
    const optSha = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-VAL',
      status: 'implementation_rejected',
      path: 'path_a_ruled_finish',
      owner: 'Owner',
      checkpoint: futureIso(5),
      evidence: 'test/v.test.ts',
      targetHead: '--help',
      base: 'main',
    });
    expect('code' in optSha).toBe(true);

    // Invalid --base refs rejected
    for (const badBase of ['', '-bad', 'refs/tags/v1', 'main..other', 'main@{0}', 'HEAD', 'no-such-branch']) {
      const r = resolveOutcomeBase(fx.repo, badBase);
      expect('code' in r).toBe(true);
    }

    // Explicit --branch main or --stop-kind code on main during close is REFUSED (no silent downgrade)
    fx.git('checkout', 'main');
    const explicitCloseOnMain = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-VAL-CLOSE',
      status: 'objective_invalidated',
      path: 'path_c_abandon_supersede',
      owner: 'Owner',
      evidence: 'docs/x.md',
      rationale: 'Done',
      authority: 'Owner',
      words: 'Close',
      deadEnd: 'owner_cancelled',
      stopKind: 'code',
      base: 'main',
    });
    expect('code' in explicitCloseOnMain).toBe(true);

    // Implicit close from main cleanly records plan-only without poisoning main
    const implicitClose = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-VAL-CLOSE',
      status: 'objective_invalidated',
      path: 'path_c_abandon_supersede',
      owner: 'Owner',
      evidence: 'docs/x.md',
      rationale: 'Done',
      authority: 'Owner',
      words: 'Close',
      deadEnd: 'owner_cancelled',
      base: 'main',
    });
    expect('code' in implicitClose).toBe(false);
    if (!('code' in implicitClose)) expect(implicitClose.record.revision.head).toBe('plan-only');

    // Repo without main/master fails closed when --base is omitted
    const nonMain = makeRepo('no-main-branch', { initBranch: 'trunk' });
    nonMain.git('checkout', '-b', 'feat/work');
    nonMain.commit('lib/t.ts', 'export const t = 1;\n', 'work');
    const noBase = recordOutcome(nonMain.repo, nonMain.env, {
      parentId: 'OBJ-NOB',
      status: 'implementation_rejected',
      path: 'path_b_reproducer_retry',
      owner: 'Owner',
      checkpoint: futureIso(5),
      evidence: 'test/t.test.ts',
    });
    expect('code' in noBase).toBe(true);
  }, 30_000);

  test('mirror-before-local atomicity, sticky closed under wall-clock skew, newline-safe append, and tmpdir containment', () => {
    const fx = makeRepo('atomicity');
    fx.git('checkout', '-b', 'feat/atom');
    fx.commit('lib/atom.ts', 'export const a = 1;\n', 'work');

    // Pre-seed local file WITHOUT trailing newline to prove appendJsonl newline-safety
    const loc = locateOutcome(fx.repo, fx.env, 'OBJ-ATOM');
    expect('code' in loc).toBe(false);
    if ('code' in loc) return;
    const tOld = new Date('2026-12-10T00:00:00Z');
    const tFuture = new Date('2026-12-20T00:00:00Z');
    const r1 = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-ATOM',
      status: 'implementation_rejected',
      path: 'path_b_reproducer_retry',
      owner: 'Owner',
      checkpoint: new Date('2026-12-25T00:00:00Z').toISOString(),
      evidence: 'test/atom.test.ts',
      mechanism: 'm1',
      base: 'main',
    }, tFuture);
    expect('code' in r1).toBe(false);
    // Strip trailing newline on local file
    const rawNoNl = fs.readFileSync(loc.file, 'utf8').replace(/\n+$/, '');
    fs.writeFileSync(loc.file, rawNoNl);

    // Record close with an EARLIER clock timestamp (wall-clock skew): closure must stay sticky
    const rClose = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-ATOM',
      status: 'objective_invalidated',
      path: 'path_c_abandon_supersede',
      owner: 'Owner',
      evidence: 'docs/atom.md',
      rationale: 'Closed under skew',
      authority: 'Owner',
      words: 'Close it',
      deadEnd: 'owner_cancelled',
      base: 'main',
    }, tOld);
    expect('code' in rClose).toBe(false);

    const rows = readOutcomeRowsStrict(fx.repo, fx.env, 'OBJ-ATOM');
    expect(rows.error).toBeUndefined();
    expect(rows.rows).toHaveLength(2);
    expect(effectiveParentState(rows.rows)).toBe('closed');
    expect(effectiveLatestOutcome(rows.rows)?.outcome_status).toBe('objective_invalidated');

    // Non-duplicate re-close is refused (closures are immutable)
    const reClose = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-ATOM',
      status: 'objective_invalidated',
      path: 'path_c_abandon_supersede',
      owner: 'Owner',
      evidence: 'docs/atom.md',
      rationale: 'Different rationale',
      authority: 'Owner',
      words: 'Close again',
      deadEnd: 'owner_cancelled',
      base: 'main',
    }, tOld);
    expect('code' in reClose).toBe(true);
    if ('code' in reClose) expect(reClose.reason).toBe('outcome_dead_end_unmet');

    // POSIX private mode enforcement + mirror-before-local rollback on read-only mirror dir
    if (process.platform !== 'win32' && loc.mirror && typeof process.getuid === 'function' && process.getuid() !== 0) {
      expect(fs.statSync(loc.file).mode & 0o777).toBe(0o600);
      expect(fs.statSync(loc.mirror).mode & 0o777).toBe(0o600);
      const mirrorSlugDir = path.dirname(loc.mirror);
      const beforeLocal = fs.readFileSync(loc.file, 'utf8');
      fs.chmodSync(mirrorSlugDir, 0o500);
      try {
        const roFail = recordOutcome(fx.repo, fx.env, {
          parentId: 'OBJ-ATOM-RO',
          status: 'temporarily_blocked',
          path: 'path_b_reproducer_retry',
          owner: 'Owner',
          checkpoint: new Date('2026-12-25T00:00:00Z').toISOString(),
          evidence: 'test/ro.test.ts',
          nextStep: 'Wait on mirror permissions',
          base: 'main',
        }, tFuture);
        expect('code' in roFail).toBe(true);
        if ('code' in roFail) expect(roFail.code).toBe('APPROVAL_RECORD_WRITE_FAILED');
        expect(fs.readFileSync(loc.file, 'utf8')).toBe(beforeLocal);
        expect(fs.existsSync(path.join(loc.dir, 'OBJ-ATOM-RO.jsonl'))).toBe(false);
      } finally {
        fs.chmodSync(mirrorSlugDir, 0o700);
      }
    }

    // Fixture mirror outside os.tmpdir() is refused (never writes outside tmpdir)
    const outsideEnv: NodeJS.ProcessEnv = {
      ...fx.env,
      GSTACK_OUTCOMES_DIR: path.join(os.homedir(), '.gstack-should-never-escape-test'),
    };
    const escaped = locateOutcomesRoot(fx.repo, outsideEnv);
    expect('code' in escaped).toBe(false);
    if (!('code' in escaped)) {
      expect(escaped.mirror_refused).toContain('outside temp root');
      expect(escaped.mirrorDir).toBeUndefined();
    }

    // GSTACK_APPROVALS_DIR directly inside os.tmpdir() does not escape to <tmpdir>/outcomes, while nested <tmp>/cap/approvals maps to <tmp>/cap/outcomes
    const topTmpEnv: NodeJS.ProcessEnv = { ...fx.env, GSTACK_APPROVALS_DIR: path.join(os.tmpdir(), 'approvals') };
    delete topTmpEnv.GSTACK_OUTCOMES_DIR;
    const noEscape = locateOutcomesRoot(fx.repo, topTmpEnv);
    expect('code' in noEscape).toBe(false);
    if (!('code' in noEscape)) expect(noEscape.mirrorDir).toBeUndefined();
    const nestedAppEnv: NodeJS.ProcessEnv = { ...fx.env, GSTACK_APPROVALS_DIR: path.join(fx.root, 'cap', 'approvals') };
    delete nestedAppEnv.GSTACK_OUTCOMES_DIR;
    const nestedOk = locateOutcomesRoot(fx.repo, nestedAppEnv);
    expect('code' in nestedOk).toBe(false);
    if (!('code' in nestedOk)) expect(nestedOk.mirrorDir).toBe(path.join(fx.root, 'cap', 'outcomes', nestedOk.slug));
  }, 30_000);

  test('scanOutcomeFields enforces normalized-text parity while accepting legitimate session IDs, epoch ownerRefs, and SHAs', () => {
    // Legitimate IDs pass
    expect(scanOutcomeFields({
      stopRun: '12345-1797279766-abcdef12',
      ownerRef: 'THREAD-99:1797279766123',
      evidence: 'commit:0123456789abcdef0123456789abcdef01234567 and repo/app@123456789012',
    })).toBeNull();

    // Real secrets & real PII rejected
    const fakeKey = ['sk', '-proj-1234567890abcdefghijklmnopqrstuvwxyz123456'].join('');
    expect(scanOutcomeFields({ rationale: `use ${fakeKey}` })?.code).toBe('APPROVAL_RECORD_SECRET');
    expect(scanOutcomeFields({ mechanism: 'call +1 (415) 555-0199' })?.code).toBe('APPROVAL_RECORD_SECRET');

    // Zero-width obfuscated phone inside otherwise-exempt field gets ZERO exemption
    const zwPhone = 'commit:1234\u200b56789012';
    const zwRes = scanOutcomeFields({ evidence: `+1\u200b4155550199 ${zwPhone}` });
    expect(zwRes?.code).toBe('APPROVAL_RECORD_SECRET');

    // Phone/CC embedded in stopRun prefix rejected
    expect(scanOutcomeFields({ stopRun: '+14155550199-20261215120000' })?.code).toBe('APPROVAL_RECORD_SECRET');
  }, 30_000);
});

describe('Pass 1 security, atomicity, base-resolution, and slug-parity regressions', () => {
  test('superseded_by rejects whitespace after colon at write time and round-trips canonical superseded_by:<other-id>', () => {
    const fx = makeRepo('superseded-by-ws');
    fx.git('checkout', '-b', 'feat/sup-ws');
    fx.commit('lib/s.ts', 'export const s = 1;\n', 'work');

    const badWs = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-SUP-1',
      status: 'objective_invalidated',
      path: 'path_c_abandon_supersede',
      owner: 'Owner',
      evidence: 'docs/sup.md',
      rationale: 'Superseded by newer design',
      authority: 'Owner',
      words: 'Close and supersede',
      deadEnd: 'superseded_by: OBJ-SUP-NEW',
      base: 'main',
    });
    expect('code' in badWs).toBe(true);
    if ('code' in badWs) expect(badWs.reason).toBe('outcome_abandon_unapproved');
    expect(listRepoOutcomesStrict(fx.repo, fx.env).error).toBeUndefined();

    const good = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-SUP-1',
      status: 'objective_invalidated',
      path: 'path_c_abandon_supersede',
      owner: 'Owner',
      evidence: 'docs/sup.md',
      rationale: 'Superseded by newer design',
      authority: 'Owner',
      words: 'Close and supersede',
      deadEnd: 'superseded_by:OBJ-SUP-NEW',
      base: 'main',
    });
    expect('code' in good).toBe(false);
    const read = readOutcomeRowsStrict(fx.repo, fx.env, 'OBJ-SUP-1');
    expect(read.error).toBeUndefined();
    expect(read.rows).toHaveLength(1);
    expect(read.rows[0]?.dead_end_condition).toBe('superseded_by:OBJ-SUP-NEW');
    expect(listRepoOutcomesStrict(fx.repo, fx.env).error).toBeUndefined();
  }, 30_000);

  test('closing code parent from main deduplicates descendant mechanisms; temporarily_blocked code parent blocks plan-only rejections and checkOutcomeRetry --stop-kind plan', () => {
    const fx = makeRepo('close-main-dedup-and-plan-bypass');
    fx.git('checkout', '-b', 'feat/lin-1');
    fx.commit('lib/lin.ts', 'export const lin = 1;\n', 'attempt 1');
    const r1 = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-LIN',
      status: 'implementation_rejected',
      path: 'path_b_reproducer_retry',
      owner: 'Owner',
      checkpoint: futureIso(5),
      evidence: 'test/lin.test.ts',
      mechanism: 'mech-one',
      base: 'main',
    });
    expect('code' in r1).toBe(false);

    fx.git('checkout', '-b', 'feat/lin-1-desc');
    fx.commit('lib/lin.ts', 'export const lin = 2;\n', 'descendant edit');
    const r2 = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-LIN',
      status: 'implementation_rejected',
      path: 'path_b_reproducer_retry',
      owner: 'Owner',
      checkpoint: futureIso(5),
      evidence: 'test/lin.test.ts',
      mechanism: 'mech-two-same-lineage',
      base: 'main',
    });
    expect('code' in r2).toBe(false);

    const planBypass = checkOutcomeRetry(fx.repo, fx.env, {
      parentId: 'OBJ-LIN',
      mechanism: 'fresh-plan-mech',
      reproducer: 'test/lin.test.ts',
      stopKind: 'plan',
    });
    expect('code' in planBypass).toBe(true);
    if ('code' in planBypass) expect(planBypass.reason).toBe('outcome_cap_reset_refused');

    fx.git('checkout', 'main');
    const closeFromMain = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-LIN',
      status: 'objective_invalidated',
      path: 'path_c_abandon_supersede',
      owner: 'Owner',
      evidence: 'docs/lin.md',
      rationale: 'Tried two mechanisms',
      authority: 'Owner',
      words: 'Close after two mechanisms',
      deadEnd: 'two_failed_mechanisms',
      base: 'main',
    });
    expect('code' in closeFromMain).toBe(true);
    if ('code' in closeFromMain) expect(closeFromMain.reason).toBe('outcome_dead_end_unmet');

    fx.git('checkout', '-b', 'feat/tb-code');
    fx.commit('lib/tb.ts', 'export const tb = 1;\n', 'tb code work');
    const tbRec = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-TB-CODE',
      status: 'temporarily_blocked',
      path: 'path_b_reproducer_retry',
      owner: 'Owner',
      checkpoint: futureIso(5),
      evidence: 'test/tb.test.ts',
      nextStep: 'Wait on upstream fix',
      base: 'main',
    });
    expect('code' in tbRec).toBe(false);
    const planRejOnCode = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-TB-CODE',
      status: 'implementation_rejected',
      path: 'path_b_reproducer_retry',
      owner: 'Owner',
      checkpoint: futureIso(5),
      evidence: 'docs/plan-1.md',
      mechanism: 'fabricated-plan-1',
      stopKind: 'plan',
    });
    expect('code' in planRejOnCode).toBe(true);
    if ('code' in planRejOnCode) expect(planRejOnCode.reason).toBe('outcome_cap_reset_refused');
  }, 30_000);

  test('withDirLock fails closed on dangling symlink, mirror rolls back on local append failure, and stale --base behind canonicalBase is refused', () => {
    const fx = makeRepo('lock-rollback-stale-base');
    const m0 = fx.git('rev-parse', 'main');
    fx.git('branch', 'old-base', m0);
    fx.commit('docs/m1.md', 'advance main\n', 'advance main to M1');
    fx.git('update-ref', 'refs/remotes/origin/main', fx.git('rev-parse', 'main'));
    fx.git('checkout', '-b', 'feat/stale-test');
    fx.commit('lib/st.ts', 'export const st = 1;\n', 'feature on M1');

    const staleWrite = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-STALE',
      status: 'implementation_rejected',
      path: 'path_b_reproducer_retry',
      owner: 'Owner',
      checkpoint: futureIso(5),
      evidence: 'test/st.test.ts',
      mechanism: 'm1',
      base: 'old-base',
    });
    expect('code' in staleWrite).toBe(true);
    if ('code' in staleWrite) expect(staleWrite.reason).toBe('outcome_cap_reset_refused');

    const okWrite = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-STALE',
      status: 'implementation_rejected',
      path: 'path_b_reproducer_retry',
      owner: 'Owner',
      checkpoint: futureIso(5),
      evidence: 'test/st.test.ts',
      mechanism: 'm1',
      base: 'main',
    });
    expect('code' in okWrite).toBe(false);
    if ('code' in okWrite) return;

    const badCloseBase = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-STALE',
      status: 'objective_invalidated',
      path: 'path_c_abandon_supersede',
      owner: 'Owner',
      evidence: 'docs/st.md',
      rationale: 'Close attempt',
      authority: 'Owner',
      words: 'Close it',
      deadEnd: 'owner_cancelled',
      base: 'feat/stale-test',
    });
    expect('code' in badCloseBase).toBe(true);
    expect(effectiveParentState(readOutcomeRowsStrict(fx.repo, fx.env, 'OBJ-STALE').rows)).toBe('open');

    if (process.platform !== 'win32') {
      const lockPath = path.join(okWrite.loc.dir, '.gstack-outcome.lock');
      fs.symlinkSync('/nonexistent-outcome-lock-target', lockPath);
      try {
        const start = Date.now();
        const lockFail = recordOutcome(fx.repo, fx.env, {
          parentId: 'OBJ-LOCK-SYM',
          status: 'temporarily_blocked',
          path: 'path_b_reproducer_retry',
          owner: 'Owner',
          checkpoint: futureIso(5),
          evidence: 'test/st.test.ts',
          nextStep: 'Unblock lock',
          base: 'main',
        });
        expect(Date.now() - start).toBeLessThan(3_000);
        expect('code' in lockFail).toBe(true);
        if ('code' in lockFail) expect(lockFail.code).toBe('APPROVAL_RECORD_WRITE_FAILED');
      } finally {
        fs.rmSync(lockPath, { force: true });
      }
    }

    if (process.platform !== 'win32' && okWrite.loc.mirror && typeof process.getuid === 'function' && process.getuid() !== 0) {
      const beforeMirror = fs.readFileSync(okWrite.loc.mirror, 'utf8');
      fs.chmodSync(okWrite.loc.file, 0o444);
      try {
        const localFail = recordOutcome(fx.repo, fx.env, {
          parentId: 'OBJ-STALE',
          status: 'temporarily_blocked',
          path: 'path_b_reproducer_retry',
          owner: 'Owner',
          checkpoint: futureIso(6),
          evidence: 'test/st.test.ts',
          nextStep: 'Wait on local perms',
          base: 'main',
        });
        expect('code' in localFail).toBe(true);
        if ('code' in localFail) expect(localFail.code).toBe('APPROVAL_RECORD_WRITE_FAILED');
        expect(fs.readFileSync(okWrite.loc.mirror, 'utf8')).toBe(beforeMirror);
        expect(readOutcomeRowsStrict(fx.repo, fx.env, 'OBJ-STALE').rows).toHaveLength(1);
      } finally {
        fs.chmodSync(okWrite.loc.file, 0o600);
      }
    }
  }, 30_000);

  test('local-only resolveOutcomeBase works offline on develop via origin/HEAD without gh and multi-commit Path A blocks reverse-ancestry S', () => {
    const fxDev = makeRepo('dev-default-branch', { initBranch: 'develop' });
    fxDev.git('update-ref', 'refs/remotes/origin/develop', fxDev.git('rev-parse', 'develop'));
    fxDev.git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/develop');
    fxDev.git('checkout', '-b', 'feat/dev-pa');
    fxDev.commit('lib/dev.ts', 'export const d = 1;\n', 'S');
    const t1 = fxDev.commit('lib/dev.ts', 'export const d = 2;\n', 'T1');
    const recDev = recordOutcome(fxDev.repo, fxDev.env, {
      parentId: 'OBJ-DEV-1',
      status: 'implementation_rejected',
      path: 'path_a_ruled_finish',
      owner: 'Owner',
      checkpoint: futureIso(4),
      evidence: 'test/dev.test.ts',
      targetHead: t1,
      base: 'develop',
    });
    expect('code' in recDev).toBe(false);
    fxDev.git('checkout', 'develop');
    fxDev.git('merge', '--no-ff', 'feat/dev-pa', '-m', 'merge feat/dev-pa');
    fxDev.git('update-ref', 'refs/remotes/origin/develop', fxDev.git('rev-parse', 'develop'));
    fxDev.git('checkout', '-b', 'feat/dev-next');
    fxDev.commit('lib/next.ts', 'export const n = 1;\n', 'next feature');
    const nextRec = recordOutcome(fxDev.repo, { ...fxDev.env, GSTACK_OFFLINE: '1' }, {
      parentId: 'OBJ-DEV-2',
      status: 'implementation_rejected',
      path: 'path_b_reproducer_retry',
      owner: 'Owner',
      checkpoint: futureIso(4),
      evidence: 'test/next.test.ts',
      mechanism: 'dev-next-mech',
      base: 'develop',
    });
    expect('code' in nextRec).toBe(false);

    const fxMc = makeRepo('multi-commit-pa-rev');
    fxMc.git('checkout', '-b', 'feat/mc-pa');
    const s = fxMc.commit('lib/mc.ts', 'export const mc = "S";\n', 'stopped S');
    fxMc.commit('lib/mc.ts', 'export const mc = "R1";\n', 'intermediate R1');
    const tEnd = fxMc.commit('lib/mc.ts', 'export const mc = "T1";\n', 'target T1');
    const rrDir = path.join(fxMc.stateRoot, 'projects', fxMc.env.GSTACK_PROJECT_SLUG!, 'review-rounds');
    fs.mkdirSync(rrDir, { recursive: true });
    fs.writeFileSync(
      path.join(rrDir, branchKey('feat/mc-pa') + '.json'),
      JSON.stringify({ branch: 'feat/mc-pa', stops: [{ head: s }, { head: tEnd }], rounds: [] }),
    );
    const pa1 = recordOutcome(fxMc.repo, fxMc.env, {
      parentId: 'OBJ-MC',
      status: 'implementation_rejected',
      path: 'path_a_ruled_finish',
      owner: 'Owner',
      checkpoint: futureIso(5),
      evidence: 'test/mc.test.ts',
      targetHead: tEnd,
      base: 'main',
    });
    expect('code' in pa1).toBe(false);
    if (!('code' in pa1)) expect(pa1.record.stopped_revision?.head).toBe(s);

    fxMc.git('checkout', '-b', 'feat/mc-pa-ancestor', s);
    const paAnc = recordOutcome(fxMc.repo, fxMc.env, {
      parentId: 'OBJ-MC',
      status: 'implementation_rejected',
      path: 'path_a_ruled_finish',
      owner: 'Owner',
      checkpoint: futureIso(5),
      evidence: 'test/mc.test.ts',
      targetHead: s,
      base: 'main',
    });
    expect('code' in paAnc).toBe(true);
    if ('code' in paAnc) expect(paAnc.reason).toBe('outcome_cap_reset_refused');
  }, 30_000);

  test('nested-repo read/write slug parity finds mirrored outcomes on a fresh ephemeral machine', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'outcome-nested-'));
    dirs.push(root);
    const outer = path.join(root, 'outer-repo');
    const inner = path.join(outer, 'packages', 'inner-repo');
    const stateA = path.join(root, 'state-a');
    const stateB = path.join(root, 'state-b');
    const mirror = path.join(root, 'mirror', 'outcomes');
    fs.mkdirSync(inner, { recursive: true });
    fs.mkdirSync(stateA, { recursive: true });
    fs.mkdirSync(stateB, { recursive: true });

    const runGit = (cwd: string, ...args: string[]) => {
      const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 15_000 });
      if (r.status !== 0) throw new Error('git failed: ' + r.stderr);
      return (r.stdout ?? '').trim();
    };
    runGit(outer, 'init', '-b', 'main');
    runGit(outer, 'config', 'user.name', 'Test');
    runGit(outer, 'config', 'user.email', 'test@example.com');
    runGit(outer, 'remote', 'add', 'origin', 'https://github.com/acme/outer-project.git');
    fs.writeFileSync(path.join(outer, 'README.md'), '# outer\n');
    runGit(outer, 'add', 'README.md');
    runGit(outer, 'commit', '-m', 'init outer');

    runGit(inner, 'init', '-b', 'main');
    runGit(inner, 'config', 'user.name', 'Test');
    runGit(inner, 'config', 'user.email', 'test@example.com');
    runGit(inner, 'remote', 'add', 'origin', 'https://github.com/acme/inner-pkg.git');
    fs.writeFileSync(path.join(inner, 'README.md'), '# inner\n');
    runGit(inner, 'add', 'README.md');
    runGit(inner, 'commit', '-m', 'init inner');
    runGit(inner, 'checkout', '-b', 'feat/nested-stop');
    fs.writeFileSync(path.join(inner, 'index.ts'), 'export const x = 1;\n');
    runGit(inner, 'add', 'index.ts');
    runGit(inner, 'commit', '-m', 'nested work');

    const baseEnv: NodeJS.ProcessEnv = { ...process.env, GSTACK_APPROVALS_MIRROR: '1', GSTACK_OUTCOMES_DIR: mirror };
    delete baseEnv.GSTACK_PROJECT_SLUG;
    delete baseEnv.GSTACK_APPROVALS_DIR;
    delete baseEnv.GSTACK_CAPY;
    const envA: NodeJS.ProcessEnv = { ...baseEnv, GSTACK_STATE_ROOT: stateA };
    const envB: NodeJS.ProcessEnv = { ...baseEnv, GSTACK_STATE_ROOT: stateB };

    const rec = recordOutcome(inner, envA, {
      parentId: 'OBJ-NESTED',
      status: 'implementation_rejected',
      path: 'path_b_reproducer_retry',
      owner: 'Owner',
      checkpoint: futureIso(5),
      evidence: 'test/nested.test.ts',
      mechanism: 'nested-mech-1',
      base: 'main',
    });
    expect('code' in rec).toBe(false);

    const locB = locateOutcomesRoot(inner, envB, false);
    expect('code' in locB).toBe(false);
    if (!('code' in rec) && !('code' in locB)) {
      expect(locB.slug).toBe(rec.loc.slug);
    }
    const retryB = checkOutcomeRetry(inner, envB, {
      parentId: 'OBJ-NESTED',
      mechanism: 'nested-mech-2',
      reproducer: 'test/nested.test.ts',
      base: 'main',
    });
    expect('code' in retryB).toBe(true);
    if ('code' in retryB) expect(retryB.reason).toBe('outcome_cap_reset_refused');
  }, 30_000);
});

describe('Complete parent_outcome_lifecycle state-machine matrix coverage', () => {
  test('covers Path A -> temporarily_blocked, Path A -> check_retry, Path A -> close, and Path B -> temporarily_blocked', () => {
    const fx = makeRepo('matrix-a');
    fx.git('checkout', '-b', 'feat/m-pa');
    fx.commit('lib/a.ts', 'export const a = 1;\n', 'S');
    const t1 = fx.commit('lib/a.ts', 'export const a = 2;\n', 'T1');

    const pa = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-MX-PA',
      status: 'implementation_rejected',
      path: 'path_a_ruled_finish',
      owner: 'Owner',
      checkpoint: futureIso(4),
      evidence: 'test/a.test.ts',
      targetHead: t1,
      base: 'main',
    });
    expect('code' in pa).toBe(false);

    fx.git('checkout', '-b', 'feat/m-pa-desc');
    fx.commit('lib/a2.ts', 'export const a2 = 1;\n', 'descendant of T1');
    const retryDesc = checkOutcomeRetry(fx.repo, fx.env, {
      parentId: 'OBJ-MX-PA',
      mechanism: 'fresh-mech',
      reproducer: 'test/a.test.ts',
      base: 'main',
    });
    expect('code' in retryDesc).toBe(true);
    if ('code' in retryDesc) expect(retryDesc.reason).toBe('outcome_cap_reset_refused');

    fx.git('checkout', 'main');
    fx.git('checkout', '-b', 'feat/m-pa-fresh');
    fx.commit('lib/fresh.ts', 'export const fresh = 1;\n', 'distinct fresh branch');
    const retryFresh = checkOutcomeRetry(fx.repo, fx.env, {
      parentId: 'OBJ-MX-PA',
      mechanism: 'fresh-mech',
      reproducer: 'test/a.test.ts',
      base: 'main',
    });
    expect('ok' in retryFresh && retryFresh.ok).toBe(true);
    expect(readOutcomeRowsStrict(fx.repo, fx.env, 'OBJ-MX-PA').rows).toHaveLength(1);

    fx.git('checkout', 'feat/m-pa');
    const paTb = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-MX-PA',
      status: 'temporarily_blocked',
      path: 'path_b_reproducer_retry',
      owner: 'Owner',
      checkpoint: futureIso(6),
      evidence: 'test/a.test.ts',
      nextStep: 'Wait on CI runner capacity',
      base: 'main',
    });
    expect('code' in paTb).toBe(false);
    expect(readOutcomeRowsStrict(fx.repo, fx.env, 'OBJ-MX-PA').rows).toHaveLength(2);
    expect(effectiveParentState(readOutcomeRowsStrict(fx.repo, fx.env, 'OBJ-MX-PA').rows)).toBe('open');

    const paClose = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-MX-PA',
      status: 'objective_invalidated',
      path: 'path_c_abandon_supersede',
      owner: 'Owner',
      evidence: 'docs/pa-close.md',
      rationale: 'Owner cancelled goal',
      authority: 'Owner',
      words: 'Cancel OBJ-MX-PA',
      deadEnd: 'owner_cancelled',
      base: 'main',
    });
    expect('code' in paClose).toBe(false);
    expect(effectiveParentState(readOutcomeRowsStrict(fx.repo, fx.env, 'OBJ-MX-PA').rows)).toBe('closed');

    fx.git('checkout', 'main');
    fx.git('checkout', '-b', 'feat/m-pb');
    fx.commit('lib/b.ts', 'export const b = 1;\n', 'pb work');
    expect('code' in recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-MX-PB',
      status: 'implementation_rejected',
      path: 'path_b_reproducer_retry',
      owner: 'Owner',
      checkpoint: futureIso(4),
      evidence: 'test/b.test.ts',
      mechanism: 'pb-mech-1',
      base: 'main',
    })).toBe(false);
    expect('code' in recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-MX-PB',
      status: 'temporarily_blocked',
      path: 'path_b_reproducer_retry',
      owner: 'Owner',
      checkpoint: futureIso(6),
      evidence: 'test/b.test.ts',
      nextStep: 'Wait on schema decision',
      base: 'main',
    })).toBe(false);
    expect(readOutcomeRowsStrict(fx.repo, fx.env, 'OBJ-MX-PB').rows).toHaveLength(2);
    expect(effectiveParentState(readOutcomeRowsStrict(fx.repo, fx.env, 'OBJ-MX-PB').rows)).toBe('open');
  }, 30_000);

  test('covers temporarily_blocked -> (check_retry, record_path_b, close) and objective_invalidated -> (record_path_a, record_path_b)', () => {
    const fx = makeRepo('matrix-b');
    fx.git('checkout', '-b', 'feat/m-tb1');
    fx.commit('lib/tb1.ts', 'export const tb1 = 1;\n', 'tb1 work');
    expect('code' in recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-MX-TB1',
      status: 'temporarily_blocked',
      path: 'path_b_reproducer_retry',
      owner: 'Owner',
      checkpoint: futureIso(5),
      evidence: 'test/tb1.test.ts',
      nextStep: 'Wait on access',
      base: 'main',
    })).toBe(false);

    const tbRetry = checkOutcomeRetry(fx.repo, fx.env, {
      parentId: 'OBJ-MX-TB1',
      mechanism: 'first-real-mech',
      reproducer: 'test/tb1.test.ts',
      base: 'main',
    });
    expect('ok' in tbRetry && tbRetry.ok).toBe(true);
    if ('ok' in tbRetry) {
      expect(tbRetry.priorRejected).toBe(0);
      expect(tbRetry.attempt).toBe(1);
    }
    expect(readOutcomeRowsStrict(fx.repo, fx.env, 'OBJ-MX-TB1').rows).toHaveLength(1);

    const tbToPb = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-MX-TB1',
      status: 'implementation_rejected',
      path: 'path_b_reproducer_retry',
      owner: 'Owner',
      checkpoint: futureIso(6),
      evidence: 'test/tb1.test.ts',
      mechanism: 'first-real-mech',
      base: 'main',
    });
    expect('code' in tbToPb).toBe(false);
    expect(effectiveLatestOutcome(readOutcomeRowsStrict(fx.repo, fx.env, 'OBJ-MX-TB1').rows)?.outcome_status).toBe('implementation_rejected');

    fx.git('checkout', 'main');
    fx.git('checkout', '-b', 'feat/m-tb2');
    const tb2Head = fx.commit('lib/tb2.ts', 'export const tb2 = 1;\n', 'tb2 work');
    expect('code' in recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-MX-TB2',
      status: 'temporarily_blocked',
      path: 'path_b_reproducer_retry',
      owner: 'Owner',
      checkpoint: futureIso(5),
      evidence: 'test/tb2.test.ts',
      nextStep: 'Wait on vendor',
      base: 'main',
    })).toBe(false);
    fx.git('checkout', 'main');
    expect('code' in recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-MX-TB2',
      status: 'objective_invalidated',
      path: 'path_c_abandon_supersede',
      owner: 'Owner',
      evidence: 'docs/tb2.md',
      rationale: 'Vendor deprecated API',
      authority: 'Owner',
      words: 'Close OBJ-MX-TB2',
      deadEnd: 'empirical_falsification',
      base: 'main',
    })).toBe(false);
    expect(effectiveParentState(readOutcomeRowsStrict(fx.repo, fx.env, 'OBJ-MX-TB2').rows)).toBe('closed');

    fx.git('checkout', 'feat/m-tb2');
    const closedSamePa = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-MX-TB2',
      status: 'implementation_rejected',
      path: 'path_a_ruled_finish',
      owner: 'Owner',
      checkpoint: futureIso(5),
      evidence: 'test/tb2.test.ts',
      targetHead: tb2Head,
      base: 'main',
    });
    expect('code' in closedSamePa).toBe(true);
    if ('code' in closedSamePa) expect(closedSamePa.reason).toBe('outcome_dead_end_unmet');

    const closedCrossPa = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-MX-OTHER',
      status: 'implementation_rejected',
      path: 'path_a_ruled_finish',
      owner: 'Owner',
      checkpoint: futureIso(5),
      evidence: 'test/tb2.test.ts',
      targetHead: tb2Head,
      base: 'main',
    });
    expect('code' in closedCrossPa).toBe(true);
    if ('code' in closedCrossPa) expect(closedCrossPa.reason).toBe('outcome_cap_reset_refused');
    expect(readOutcomeRowsStrict(fx.repo, fx.env, 'OBJ-MX-OTHER').rows).toHaveLength(0);

    const closedPb = recordOutcome(fx.repo, fx.env, {
      parentId: 'OBJ-MX-TB2',
      status: 'implementation_rejected',
      path: 'path_b_reproducer_retry',
      owner: 'Owner',
      checkpoint: futureIso(5),
      evidence: 'test/tb2.test.ts',
      mechanism: 'post-close-mech',
      base: 'main',
    });
    expect('code' in closedPb).toBe(true);
    if ('code' in closedPb) expect(closedPb.reason).toBe('outcome_dead_end_unmet');
    expect(readOutcomeRowsStrict(fx.repo, fx.env, 'OBJ-MX-TB2').rows).toHaveLength(2);
  }, 30_000);
});
