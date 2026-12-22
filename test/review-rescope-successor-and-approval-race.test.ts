/**
 * Bounded rescope_successor transition & fail-closed exact-head approval-race
 * regression suite.
 *
 * Covers:
 *   1. Multi-pass churning + read-only approval-race fixture shape (p1..p4
 *      stop_captain_rescope + p5..p8 read-only passes + p9 approval race):
 *      - Missing exact-head read_only_review approval fails closed with
 *        READ_ONLY_APPROVAL_MISSING (ALLOW=no) WITHOUT writing a spurious
 *        permanent cap-refusal stop.
 *      - gstack-approvals verify --read-only-head confirms persistence/readback
 *        and allows immediate retry once the approval lands.
 *      - Bounded rescope_successor transition after stop_captain_rescope admits
 *        fresh review ONLY, preserves predecessor cost/elapsed/rounds, transfers
 *        no approval, waives no unresolved blockers, and blocks shipping until
 *        the successor earns its own fresh clean full review.
 *   2. Two-pass churning fixture shape (p1 1 CRITICAL fixed -> p2 2 CRITICALs
 *      churning 1 <= 2, rounds=2, stops=[], changed binding state):
 *      - Genuine pass-3 continuation fails closed with stop_captain_rescope and
 *        writes a permanent stop lock as before.
 *      - Bounded rescope_successor works both before and after the p3 stop is
 *        persisted, carrying predecessor attempt metrics into successor
 *        convergence without resetting cumulative counters or ceilings.
 *   3. Comprehensive negative controls for all four policy refinements and
 *      approval-race isolation.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  branchRoundsPath,
  checkOutsideRepoHoldsAndStops,
  evaluateDispatchGate,
  readAuthorizedReadOnlyReview,
  readBranchRoundLedger,
  readBranchRoundSummary,
  unresolvedCapStopAt,
  type BranchReviewRound,
  type BranchRoundStop,
} from '../lib/branch-review-rounds';
import { checkExplicitConvergenceCeilings } from '../lib/review-convergence-bridge';
import { collectMergedPredecessorAttempts } from '../lib/review-convergence-log';
import { EXIT } from '../lib/headless-artifacts';
import { scan as scanSecrets } from '../lib/redact-engine';
import { appendRows, branchKey, buildRow, locate, readRecord, type ApprovalRow } from '../lib/approval-record';
import { GATE_SOURCE, gateDispositionDigest, gateDispositionRow, gateDispositions, readGateDispositions, recordGateDisposition } from '../lib/gate-dispositions';
import { parsePlanLine, planRecordId, resolvePlan } from '../lib/plan-record';
import { buildRescopeApprovalRowInput, isPredecessorStopDisqualifyingForRescope, verifyReadOnlyHeadApproval } from '../lib/review-rescope-successor';
import { activeRejectedShipHolds } from '../lib/review-stop-policy';
import { convergenceStatePath } from '../lib/review-convergence-approvals';
import {
  evaluateTaskContinuity,
  recordExactHeadApproval,
  recordTaskHold,
  recordTaskTestReceipt,
} from '../lib/review-task-continuity';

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

interface Fixture {
  bare: string;
  dir: string;
  state: string;
  approvalsDir: string;
  env: NodeJS.ProcessEnv;
  git: (...args: string[]) => string;
  run: (binName: string, args: string[], extraEnv?: Record<string, string>) => ReturnType<typeof spawnSync>;
  commitFile: (rel: string, content: string, msg: string) => { head: string; tree: string };
  logReview: (row: Record<string, unknown>, skill?: string, startArgs?: string[]) => void;
  writeRounds: (branch: string, rounds: BranchReviewRound[], stops?: BranchRoundStop[]) => void;
  head: () => string;
  tree: () => string;
}

function makeFixture(branch = 'fix/session-takeover-attempt-1'): Fixture {
  const bare = mkTmp('rs-bare-');
  const dir = mkTmp('rs-repo-');
  const state = mkTmp('rs-state-');
  const approvalsDir = mkTmp('rs-approvals-');

  const runGit = (cwd: string, args: string[]) => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 15_000 });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
    return (r.stdout ?? '').trim();
  };

  runGit(bare, ['init', '-q', '--bare', '-b', 'main']);
  runGit(dir, ['init', '-q', '-b', 'main']);
  runGit(dir, ['config', 'user.email', 'test@example.com']);
  runGit(dir, ['config', 'user.name', 'Test Author']);
  runGit(dir, ['config', 'commit.gpgsign', 'false']);
  runGit(dir, ['remote', 'add', 'origin', bare]);

  fs.writeFileSync(path.join(dir, 'README.md'), '# rescope test repo\n');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'session-lock.ts'), 'export function acquireLock(id: string): boolean { return Boolean(id); }\n');
  fs.writeFileSync(path.join(dir, 'src', 'queue-worker.ts'), 'export function claimJob(id: string): string { return id; }\n');
  fs.writeFileSync(path.join(dir, 'src', 'unrelated-banner.ts'), 'export const BANNER = "v1";\n');
  runGit(dir, ['add', '.']);
  runGit(dir, ['commit', '-qm', 'chore: initial main']);
  runGit(dir, ['push', '-q', '-u', 'origin', 'main']);
  runGit(dir, ['checkout', '-qb', branch]);

  const cleanEnv: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith('GSTACK_')),
  );
  const env: NodeJS.ProcessEnv = {
    ...cleanEnv,
    PATH: path.join(ROOT, 'bin') + path.delimiter + (process.env.PATH ?? ''),
    GSTACK_STATE_ROOT: state,
    GSTACK_APPROVALS_DIR: approvalsDir,
    GSTACK_APPROVALS_MIRROR: '1',
    GSTACK_CAPY: '',
  };

  const run = (binName: string, args: string[], extraEnv: Record<string, string> = {}) =>
    spawnSync(BIN(binName), args, { cwd: dir, encoding: 'utf8', timeout: 60_000, env: { ...env, ...extraEnv } });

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
    const start = run('gstack-review-log', ['--start', skill, ...startArgs]);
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
    const fin = run('gstack-review-log', [JSON.stringify(payload), '--finish', String(start.stdout).trim()]);
    expect(fin.status, String(fin.stderr)).toBe(0);
  };

  const writeRounds = (targetBranch: string, rounds: BranchReviewRound[], stops: BranchRoundStop[] = []) => {
    const loc = branchRoundsPath(dir, env, targetBranch);
    fs.mkdirSync(path.dirname(loc.file), { recursive: true });
    fs.writeFileSync(loc.file, JSON.stringify({
      v: 1,
      branch: targetBranch,
      slug: loc.slug,
      rounds,
      stops,
    }, null, 2) + '\n');
  };

  return { bare, dir, state, approvalsDir, env, git, run, commitFile, logReview, writeRounds, head, tree };
}

function makeFinding(id: string, file: string, line: number, status: 'open' | 'fixed' = 'open') {
  return {
    id,
    fingerprint: `${file}:${line}:${id}`,
    file,
    line,
    severity: 'CRITICAL',
    blocking: true,
    category: 'correctness',
    title: `Defect ${id}`,
    status,
    action: status === 'fixed' ? 'fixed' : 'open',
    evidence: { reproducer_type: 'failing_regression_test', reproducer_ref: `test/${id}.test.ts`, verification_receipt: `repro verified for ${id}` },
  };
}

function seedMultiPassChurnPredecessor(
  fx: Fixture,
  branch: string,
  opts: { withReadOnlyP5ToP8?: boolean; withStopCaptainRescope?: boolean } = {},
) {
  const baseTs = Date.now() - 3600_000;
  const iso = (offsetSec: number) => new Date(baseTs + offsetSec * 1000).toISOString();

  const c1 = fx.commitFile('src/session-lock.ts', 'export function acquireLock(id: string, owner: string): boolean { return id.length > 0 && owner.length > 0; }\n', 'p1: initial lock');
  fx.logReview({
    pass: 1, timestamp: iso(60), status: 'issues_found', converged: false, issues_found: 3, critical: 3,
    findings: [
      makeFinding('lock-race-1', 'src/session-lock.ts', 1),
      makeFinding('lock-ttl-2', 'src/session-lock.ts', 1),
      makeFinding('lock-fencing-3', 'src/session-lock.ts', 1),
    ],
  });

  const c2 = fx.commitFile('src/session-lock.ts', 'export function acquireLock(id: string, owner: string, ttlMs = 5000): boolean { return Boolean(id && owner && ttlMs > 0); }\n', 'p2: fix lock-race-1');
  fx.logReview({
    pass: 2, timestamp: iso(180), status: 'issues_found', converged: false, issues_found: 2, critical: 2,
    findings: [
      makeFinding('lock-ttl-2', 'src/session-lock.ts', 1),
      makeFinding('lock-fencing-3', 'src/session-lock.ts', 1),
    ],
  });

  const c3 = fx.commitFile('src/session-lock.ts', 'export function acquireLock(id: string, owner: string, ttlMs = 5000): boolean { if (!id || !owner) return false; return ttlMs > 100; }\n', 'p3: fix lock-ttl-2');
  fx.logReview({
    pass: 3, timestamp: iso(300), status: 'issues_found', converged: false, issues_found: 1, critical: 1,
    findings: [makeFinding('lock-fencing-3', 'src/session-lock.ts', 1)],
  });

  const c4 = fx.commitFile('src/session-lock.ts', 'export function acquireLock(id: string, owner: string, epoch = 1): boolean { if (!id || !owner) return false; return epoch > 0; }\n', 'p4: fix fencing, introduce 2 new defects');
  fx.logReview({
    pass: 4, timestamp: iso(420), status: 'issues_found', converged: false, issues_found: 2, critical: 2,
    findings: [
      makeFinding('lock-stale-takeover-4', 'src/session-lock.ts', 1),
      makeFinding('lock-split-brain-5', 'src/session-lock.ts', 1),
    ],
  });

  const rounds: BranchReviewRound[] = [
    { id: 'r1', pass_id: 'p1', round_kind: 'full', source: 'dispatch', head: c1.head, tree: c1.tree, wtree: c1.tree, started_at: iso(30), completed_at: iso(60), status: 'issues_found', blocking_open: ['src/session-lock.ts:1:lock-race-1', 'src/session-lock.ts:1:lock-ttl-2', 'src/session-lock.ts:1:lock-fencing-3'], evidence_paths: [] },
    { id: 'r2', pass_id: 'p2', round_kind: 'full', source: 'dispatch', head: c2.head, tree: c2.tree, wtree: c2.tree, started_at: iso(150), completed_at: iso(180), status: 'issues_found', blocking_open: ['src/session-lock.ts:1:lock-ttl-2', 'src/session-lock.ts:1:lock-fencing-3'], evidence_paths: [] },
    { id: 'r3', pass_id: 'p3', round_kind: 'full', source: 'dispatch', head: c3.head, tree: c3.tree, wtree: c3.tree, started_at: iso(270), completed_at: iso(300), status: 'issues_found', blocking_open: ['src/session-lock.ts:1:lock-fencing-3'], convergence_mode: true, convergence_round: 3, evidence_paths: [] },
    { id: 'r4', pass_id: 'p4', round_kind: 'full', source: 'dispatch', head: c4.head, tree: c4.tree, wtree: c4.tree, started_at: iso(390), completed_at: iso(420), status: 'issues_found', blocking_open: ['src/session-lock.ts:1:lock-stale-takeover-4', 'src/session-lock.ts:1:lock-split-brain-5'], convergence_mode: true, convergence_round: 4, evidence_paths: [] },
  ];

  let lastCommit = c4;
  if (opts.withReadOnlyP5ToP8) {
    for (let idx = 5; idx <= 8; idx++) {
      const ci = fx.commitFile('src/session-lock.ts', `export function acquireLock(id: string, owner: string, epoch = ${idx}): boolean { return Boolean(id && owner && epoch >= ${idx}); }\n`, `p${idx}: follow-up attempt`);
      const add = fx.run('gstack-approvals', [
        'add', '--ask', `Authorize read-only verification pass ${idx} at ${ci.head}`,
        '--scope', `read_only_review ${ci.head}`, '--words', `Approved read-only pass ${idx} on exact head`,
        '--by', 'Captain Lead', '--outcome', 'approved', '--branch', branch,
      ]);
      expect(add.status, String(add.stderr)).toBe(0);
      const apprId = /APPROVAL_RECORDED:\s+(a-[0-9a-f]+)/.exec(String(add.stdout))?.[1] ?? `a-00000000000${idx}`;
      rounds.push({
        id: `r${idx}`, pass_id: `p${idx}`, round_kind: 'full', source: 'dispatch', head: ci.head, tree: ci.tree, wtree: ci.tree,
        started_at: iso(420 + (idx - 4) * 60), completed_at: iso(450 + (idx - 4) * 60),
        status: 'issues_found', read_only: true, read_only_approval: apprId,
        blocking_open: [`src/session-lock.ts:1:lock-ro-${idx}`], evidence_paths: [],
      });
      lastCommit = ci;
    }
  }

  const stops: BranchRoundStop[] = opts.withStopCaptainRescope
    ? [{
        at: iso(500), head: lastCommit.head, tree: lastCommit.tree, rounds: 4, cap: 2, source: 'cap-refusal',
        reason: `PR_ROUND_CAP: branch=${branch} rounds=4/2 head=${lastCommit.head} tree=${lastCommit.tree} wtree=${lastCommit.tree} dirty=false (convergence stopped (stop_captain_rescope: closures_not_greater_than_new))`,
        unresolved_blockers: ['src/session-lock.ts:1:lock-stale-takeover-4', 'src/session-lock.ts:1:lock-split-brain-5'],
        evidence_paths: [],
      }]
    : [];

  fx.writeRounds(branch, rounds, stops);
  return { c1, c2, c3, c4, lastCommit };
}

function seedTwoPassChurnPredecessor(fx: Fixture, branch: string) {
  const baseTs = Date.now() - 1800_000;
  const iso = (offsetSec: number) => new Date(baseTs + offsetSec * 1000).toISOString();

  const c1 = fx.commitFile('src/queue-worker.ts', 'export function claimJob(id: string): string { if (!id) throw new Error("empty"); return id; }\n', 'p1: add empty guard');
  fx.logReview({
    pass: 1, timestamp: iso(60), status: 'issues_found', converged: false, issues_found: 1, critical: 1,
    findings: [makeFinding('queue-dup-1', 'src/queue-worker.ts', 1)],
  });

  const c2Start = fx.commitFile('src/queue-worker.ts', 'export function claimJob(id: string, lease = 1): string { return `${id}:${lease}`; }\n', 'p2: fix queue-dup-1');
  const start2 = fx.run('gstack-review-log', ['--start', 'review']);
  expect(start2.status, String(start2.stderr)).toBe(0);
  const c2End = fx.commitFile('src/queue-worker.ts', 'export function claimJob(id: string, lease = 2): string { return `${id}:${lease}`; }\n', 'p2: in-pass edit');
  const fin2 = fx.run('gstack-review-log', [JSON.stringify({
    skill: 'review', pass: 2, review_scope: 'frozen', timestamp: iso(180), via: 'ship',
    completed: true, converged: false, status: 'issues_found', issues_found: 2, critical: 2, informational: 0,
    findings: [makeFinding('queue-lease-2', 'src/queue-worker.ts', 1), makeFinding('queue-retry-3', 'src/queue-worker.ts', 1)],
  }), '--finish', String(start2.stdout).trim()]);
  expect(fin2.status, String(fin2.stderr)).toBe(0);

  fx.writeRounds(branch, [
    { id: 'r1', pass_id: 'p1', round_kind: 'full', source: 'dispatch', head: c1.head, tree: c1.tree, wtree: c1.tree, started_at: iso(30), completed_at: iso(60), status: 'issues_found', blocking_open: ['src/queue-worker.ts:1:queue-dup-1'], evidence_paths: [] },
    { id: 'r2', pass_id: 'p2', round_kind: 'full', source: 'dispatch', head: c2Start.head, tree: c2Start.tree, wtree: c2Start.tree, started_at: iso(150), completed_at: iso(180), status: 'issues_found', blocking_open: ['src/queue-worker.ts:1:queue-lease-2', 'src/queue-worker.ts:1:queue-retry-3'], evidence_paths: [] },
  ], []);

  return { c1, c2Start, c2End };
}

describe.skipIf(process.platform === 'win32')('r5: exact-head approval-race correction (separate from rescope_successor)', () => {
  test('multi-pass + read-only Pass 9 race: missing approval refuses with READ_ONLY_APPROVAL_MISSING without spurious permanent stop, then succeeds after persistence + verify', () => {
    const branch = 'fix/session-takeover-attempt-1';
    const fx = makeFixture(branch);
    seedMultiPassChurnPredecessor(fx, branch, { withReadOnlyP5ToP8: true, withStopCaptainRescope: false });
    const c9 = fx.commitFile('src/session-lock.ts', 'export function acquireLock(id: string, owner: string, epoch = 9): boolean { return Boolean(id && owner && epoch >= 9); }\n', 'p9: candidate verification head');

    const preVerify = fx.run('gstack-approvals', ['verify', '--read-only-head', c9.head, '--branch', branch]);
    expect(preVerify.status).toBe(EXIT.refused);
    expect(String(preVerify.stderr) + String(preVerify.stdout)).toContain('READ_ONLY_APPROVAL_MISSING');

    const outDir9 = path.join(mkTmp('rs-out-p9-'), 'p9');
    const raceDisp = fx.run('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', outDir9, '--pass', 'p9',
      '--', '--adversarial-ran',
    ]);
    expect(raceDisp.status).toBe(EXIT.refused);
    const raceOut = String(raceDisp.stdout) + String(raceDisp.stderr);
    expect(raceOut).toContain('READ_ONLY_APPROVAL_MISSING');
    expect(raceOut).toContain('ALLOW=no');

    const loc = branchRoundsPath(fx.dir, fx.env, branch);
    expect(readBranchRoundLedger(loc.file, branch, loc.slug).stops).toHaveLength(0);

    const add9 = fx.run('gstack-approvals', [
      'add', '--ask', `Authorize read-only verification pass 9 at ${c9.head}`,
      '--scope', `read_only_review ${c9.head}`, '--words', 'Approved exact-head read-only verification pass 9',
      '--by', 'Captain Lead', '--outcome', 'approved', '--branch', branch,
    ]);
    expect(add9.status, String(add9.stderr)).toBe(0);

    const postVerify = fx.run('gstack-approvals', ['verify', '--read-only-head', c9.head, '--branch', branch, '--json']);
    expect(postVerify.status, String(postVerify.stderr)).toBe(0);
    const verifiedJson = JSON.parse(String(postVerify.stdout));
    expect(verifiedJson.verified).toBe(true);
    expect(verifiedJson.kind).toBe('read_only_review');
    expect(verifiedJson.head).toBe(c9.head);
    expect(verifiedJson.persisted_local).toBe(true);
    expect(verifiedJson.persisted_mirror).toBe(true);

    const retryGate = evaluateDispatchGate(fx.dir, fx.env, {
      kind: 'pass', base: 'main', nextStep: 'full', readOnly: true, pass: 2, last: 'full',
    });
    expect(retryGate?.allowed).toBe(true);
    expect(retryGate?.mode).toBe('read-only-verify');

    // Also verify --post-review missing-approval race writes zero cap-refusal stop on a new commit
    const c10 = fx.commitFile('src/session-lock.ts', 'export function acquireLock(id: string, owner: string, epoch = 10): boolean { return Boolean(id && owner && epoch >= 10); }\n', 'p10: post-review race head');
    const outDir10 = path.join(mkTmp('rs-out-p10-'), 'p10');
    const postRace = fx.run('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', outDir10, '--pass', 'p10',
      '--', '--post-review', '--adversarial-ran',
    ], { GSTACK_REVIEW_CAP_MODE: 'fixed2' });
    expect(postRace.status).toBe(EXIT.refused);
    expect(String(postRace.stdout) + String(postRace.stderr)).toContain('READ_ONLY_APPROVAL_MISSING');
    expect(readBranchRoundLedger(loc.file, branch, loc.slug).stops).toHaveLength(0);
    expect(fx.run('gstack-approvals', [
      'add', '--ask', `Authorize post-review pass 10 at ${c10.head}`,
      '--scope', `read_only_review ${c10.head}`, '--words', 'Approved pass 10',
      '--by', 'Captain Lead', '--outcome', 'approved', '--branch', branch,
    ]).status).toBe(0);
    expect(fx.run('gstack-approvals', ['verify', '--read-only-head', c10.head, '--branch', branch]).status).toBe(0);
    const retryPostGate = evaluateDispatchGate(fx.dir, { ...fx.env, GSTACK_REVIEW_CAP_MODE: 'fixed2' }, {
      kind: 'pass', base: 'main', nextStep: 'full', readOnly: true, postReview: true,
    });
    expect(retryPostGate?.allowed).toBe(true);
    expect(retryPostGate?.mode).toBe('read-only-verify');
  }, 60_000);

  test('explicit --require-read-only-approval before first read-only pass fails closed without spurious stop, while normal non-read-only pass preserves genuine stop_captain_rescope lock', () => {
    const branch = 'fix/session-takeover-p5-race';
    const fx = makeFixture(branch);
    seedMultiPassChurnPredecessor(fx, branch, { withReadOnlyP5ToP8: false, withStopCaptainRescope: false });
    fx.commitFile('src/session-lock.ts', 'export function acquireLock(id: string, owner: string, epoch = 5): boolean { return Boolean(id && owner && epoch >= 5); }\n', 'p5: candidate');

    const roOut = path.join(mkTmp('rs-out-p5-'), 'p5-ro');
    const roRace = fx.run('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', roOut, '--pass', 'p5',
      '--', '--pass', '2', '--last', 'full', '--fixed-blocking', '--adversarial-ran', '--require-read-only-approval',
    ]);
    expect(roRace.status).toBe(EXIT.refused);
    expect(String(roRace.stdout) + String(roRace.stderr)).toContain('READ_ONLY_APPROVAL_MISSING');
    const loc = branchRoundsPath(fx.dir, fx.env, branch);
    expect(readBranchRoundLedger(loc.file, branch, loc.slug).stops).toHaveLength(0);

    const normOut = path.join(mkTmp('rs-out-p5-norm-'), 'p5');
    const normDisp = fx.run('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', normOut, '--pass', 'p5',
      '--', '--pass', '2', '--last', 'full', '--fixed-blocking', '--adversarial-ran',
    ]);
    expect(normDisp.status).toBe(EXIT.refused);
    expect(String(normDisp.stdout) + String(normDisp.stderr)).toContain('stop_captain_rescope');
    const stopsAfterGenuine = readBranchRoundLedger(loc.file, branch, loc.slug).stops;
    expect(stopsAfterGenuine.length).toBeGreaterThanOrEqual(1);
    expect(stopsAfterGenuine.at(-1)?.reason).toContain('stop_captain_rescope');
    expect(stopsAfterGenuine.at(-1)?.transient_refusal).toBeUndefined();

    const afterLock = evaluateDispatchGate(fx.dir, fx.env, {
      kind: 'pass', base: 'main', nextStep: 'full', readOnly: true, requireReadOnlyApproval: true,
    });
    expect(afterLock?.allowed).toBe(false);
    expect(afterLock?.readOnlyApprovalMissing).not.toBe(true);
    expect(afterLock?.reason).toContain('stop_retroactive_unlock_forbidden');

    // Already permanently stopped branch (stop_critical_defect in ledger.stops) with --require-read-only-approval
    // MUST NOT return READ_ONLY_APPROVAL_MISSING and MUST preserve the permanent stop refusal
    const permBranch = 'fix/already-perm-stopped';
    const fxPerm = makeFixture(permBranch);
    const { lastCommit: permTip } = seedMultiPassChurnPredecessor(fxPerm, permBranch, { withStopCaptainRescope: false });
    const permLoc = branchRoundsPath(fxPerm.dir, fxPerm.env, permBranch);
    const permLed = readBranchRoundLedger(permLoc.file, permBranch, permLoc.slug);
    fxPerm.writeRounds(permBranch, permLed.rounds, [{
      at: new Date().toISOString(), head: permTip.head, tree: permTip.tree, rounds: 4, cap: 2,
      source: 'cap-refusal', reason: 'convergence stopped (stop_critical_defect: auth bypass)',
      unresolved_blockers: ['src/session-lock.ts:1:lock-stale-takeover-4'], evidence_paths: [],
    }]);
    const permNext = fxPerm.commitFile('src/session-lock.ts', 'export function acquireLock(id: string): boolean { return Boolean(id); }\n', 'post-perm-stop commit');
    expect(permNext.head).not.toBe(permTip.head);
    const permGate = evaluateDispatchGate(fxPerm.dir, fxPerm.env, {
      kind: 'pass', base: 'main', nextStep: 'full', readOnly: true, requireReadOnlyApproval: true,
    });
    expect(permGate?.allowed).toBe(false);
    expect(permGate?.readOnlyApprovalMissing).not.toBe(true);
    expect(permGate?.reason).toContain('stop_retroactive_unlock_forbidden');
    expect(permGate?.reason).not.toContain('READ_ONLY_APPROVAL_MISSING');
    const permCli = fxPerm.run('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(mkTmp('rs-out-perm-'), 'p5'), '--pass', 'p5',
      '--require-read-only-approval', '--', '--pass', '2', '--last', 'full', '--fixed-blocking', '--adversarial-ran',
    ]);
    expect(permCli.status).toBe(EXIT.refused);
    expect(String(permCli.stdout) + String(permCli.stderr)).toContain('stop_retroactive_unlock_forbidden');
    expect(String(permCli.stdout) + String(permCli.stderr)).not.toContain('READ_ONLY_APPROVAL_MISSING');

    // --post-review --require-read-only-approval on a clean 2-round branch with a clean descendant commit
    // MUST NOT fall back to self-verified without a persisted read_only_review row
    const cleanBranch = 'fix/clean-post-review-require-ro';
    const fxClean = makeFixture(cleanBranch);
    const cr1 = fxClean.commitFile('src/session-lock.ts', 'export function acquireLock(id: string): boolean { return id.length > 1; }\n', 'r1');
    fxClean.logReview({ pass: 1, status: 'clean', converged: true, issues_found: 0, critical: 0, findings: [] });
    const cr2 = fxClean.commitFile('src/session-lock.ts', 'export function acquireLock(id: string): boolean { return id.length > 2; }\n', 'r2');
    fxClean.logReview({ pass: 2, status: 'clean', converged: true, issues_found: 0, critical: 0, findings: [] });
    fxClean.writeRounds(cleanBranch, [
      { id: 'c-r1', pass_id: 'p1', round_kind: 'full', source: 'dispatch', head: cr1.head, tree: cr1.tree, wtree: cr1.tree, started_at: new Date(Date.now() - 120_000).toISOString(), completed_at: new Date(Date.now() - 110_000).toISOString(), status: 'clean', blocking_open: [], evidence_paths: [] },
      { id: 'c-r2', pass_id: 'p2', round_kind: 'full', source: 'dispatch', head: cr2.head, tree: cr2.tree, wtree: cr2.tree, started_at: new Date(Date.now() - 60_000).toISOString(), completed_at: new Date(Date.now() - 50_000).toISOString(), status: 'clean', blocking_open: [], evidence_paths: [] },
    ], []);
    const cr3 = fxClean.commitFile('src/session-lock.ts', 'export function acquireLock(id: string): boolean { return id.length > 3; }\n', 'r3 descendant');
    const cleanLoc = branchRoundsPath(fxClean.dir, fxClean.env, cleanBranch);
    const reqGate = evaluateDispatchGate(fxClean.dir, fxClean.env, {
      kind: 'pass', base: 'main', nextStep: 'full', readOnly: true, postReview: true, requireReadOnlyApproval: true,
    });
    expect(reqGate?.allowed).toBe(false);
    expect(reqGate?.readOnlyApprovalMissing).toBe(true);
    expect(reqGate?.reason).toContain('READ_ONLY_APPROVAL_MISSING');
    const reqCli = fxClean.run('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', path.join(mkTmp('rs-out-req-ro-'), 'p3'), '--pass', 'p3',
      '--require-read-only-approval', '--', '--post-review', '--adversarial-ran',
    ]);
    expect(reqCli.status).toBe(EXIT.refused);
    expect(String(reqCli.stdout) + String(reqCli.stderr)).toContain('READ_ONLY_APPROVAL_MISSING');
    expect(readBranchRoundLedger(cleanLoc.file, cleanBranch, cleanLoc.slug).stops).toHaveLength(0);
    expect(fxClean.run('gstack-approvals', [
      'add', '--ask', `Authorize post-review read-only pass at ${cr3.head}`,
      '--scope', `read_only_review ${cr3.head}`, '--words', 'Approved explicit post-review',
      '--by', 'Captain Lead', '--outcome', 'approved', '--branch', cleanBranch,
    ]).status).toBe(0);
    const reqGateAfter = evaluateDispatchGate(fxClean.dir, fxClean.env, {
      kind: 'pass', base: 'main', nextStep: 'full', readOnly: true, postReview: true, requireReadOnlyApproval: true,
    });
    expect(reqGateAfter?.allowed).toBe(true);
    expect(reqGateAfter?.mode).toBe('read-only-verify');
  }, 60_000);

  test('gstack-approvals verify rejects wrong-HEAD, self-actor, and rejected read_only_review approvals', () => {
    const branch = 'fix/verify-negative';
    const fx = makeFixture(branch);
    const c1 = fx.commitFile('src/session-lock.ts', 'export const a = 1;\n', 'c1');
    const c2 = fx.commitFile('src/session-lock.ts', 'export const a = 2;\n', 'c2');

    expect(fx.run('gstack-approvals', [
      'add', '--ask', 'ro c1', '--scope', `read_only_review ${c1.head}`,
      '--words', 'approved c1', '--by', 'Captain Lead', '--outcome', 'approved', '--branch', branch,
    ]).status).toBe(0);
    expect(fx.run('gstack-approvals', ['verify', '--read-only-head', c2.head, '--branch', branch]).status).toBe(EXIT.refused);

    expect(fx.run('gstack-approvals', [
      'add', '--ask', 'self ro c2', '--scope', `read_only_review ${c2.head}`,
      '--words', 'self approved', '--by', 'gstack', '--outcome', 'approved', '--branch', branch,
    ]).status).toBe(0);
    expect(fx.run('gstack-approvals', ['verify', '--read-only-head', c2.head, '--branch', branch]).status).toBe(EXIT.refused);

    expect(fx.run('gstack-approvals', [
      'add', '--ask', 'ro c2', '--scope', `read_only_review ${c2.head}`,
      '--words', 'approved c2', '--by', 'Captain Lead', '--outcome', 'approved', '--branch', branch,
    ]).status).toBe(0);
    expect(fx.run('gstack-approvals', ['verify', '--read-only-head', c2.head, '--branch', branch]).status).toBe(0);
    expect(fx.run('gstack-approvals', [
      'add', '--ask', 'reject ro c2', '--scope', `read_only_review ${c2.head}`,
      '--words', 'revoked c2', '--by', 'Captain Lead', '--outcome', 'rejected', '--branch', branch,
    ]).status).toBe(0);
    expect(fx.run('gstack-approvals', ['verify', '--read-only-head', c2.head, '--branch', branch]).status).toBe(EXIT.refused);

    // Cross-branch isolation (including slash/dash branchKey collision sharing the same .jsonl file):
    // an approved read_only_review row on fix/verify-target MUST NOT satisfy fix-verify/target at the same commit SHA
    const otherBranch = 'fix/verify-target';
    const collidingBranch = 'fix-verify/target';
    fx.git('checkout', '-qb', otherBranch, c2.head);
    fx.git('checkout', '-qb', collidingBranch, c2.head);
    expect(fx.run('gstack-approvals', [
      'add', '--ask', 'ro c2 on other branch', '--scope', `read_only_review ${c2.head}`,
      '--words', 'approved other branch', '--by', 'Captain Lead', '--outcome', 'approved', '--branch', otherBranch,
    ]).status).toBe(0);
    expect(fx.run('gstack-approvals', ['verify', '--read-only-head', c2.head, '--branch', otherBranch]).status).toBe(0);
    expect(fx.run('gstack-approvals', ['verify', '--read-only-head', c2.head, '--branch', collidingBranch]).status).toBe(EXIT.refused);
    // Even if another branch's approval row is copied into this branch's approval store / mirror at the same commit SHA,
    // verifyReadOnlyHeadApproval MUST reject the mismatched r.branch fail-closed
    const apprDir = path.join(fx.env.GSTACK_STATE_ROOT!, 'projects', branchRoundsPath(fx.dir, fx.env, otherBranch).slug, 'approvals');
    const files = fs.readdirSync(apprDir).filter(f => f.endsWith('.jsonl'));
    const otherFile = files.find(f => fs.readFileSync(path.join(apprDir, f), 'utf8').includes(`"branch":"${otherBranch}"`));
    expect(otherFile).toBeTruthy();
    const otherRow = fs.readFileSync(path.join(apprDir, otherFile!), 'utf8');
    // Seed target branch file, then append the foreign-branch row into it
    expect(fx.run('gstack-approvals', [
      'add', '--ask', 'unrelated scope', '--scope', 'unrelated_scope',
      '--words', 'unrelated', '--by', 'Captain Lead', '--outcome', 'approved', '--branch', collidingBranch,
    ]).status).toBe(0);
    const targetFile = fs.readdirSync(apprDir).filter(f => f.endsWith('.jsonl')).find(f => fs.readFileSync(path.join(apprDir, f), 'utf8').includes(`"branch":"${collidingBranch}"`));
    expect(targetFile).toBeTruthy();
    fs.appendFileSync(path.join(apprDir, targetFile!), otherRow);
    expect(fx.run('gstack-approvals', ['verify', '--read-only-head', c2.head, '--branch', collidingBranch]).status).toBe(EXIT.refused);
  }, 60_000);
});

describe.skipIf(process.platform === 'win32')('r5: bounded rescope_successor transition (multi-pass + two-pass + all 4 refinements)', () => {
  test('multi-pass churning fixture: authorized substantive rescope_successor admits fresh review ONLY, preserves costs, blocks ship until local clean review', () => {
    const predBranch = 'fix/session-takeover-attempt-1';
    const succBranch = 'fix/session-takeover-rescope-2';
    const taskId = 'TASK-101';
    const fx = makeFixture(predBranch);
    const { lastCommit: predTip } = seedMultiPassChurnPredecessor(fx, predBranch, { withStopCaptainRescope: true });

    const predAppr = recordExactHeadApproval(fx.dir, fx.env, { taskId, scope: 'predecessor ship check', by: 'Release Owner' });
    expect(predAppr.ok).toBe(true);

    const snap = fx.run('gstack-review-continuity', [
      'snapshot', '--task', taskId, '--base', 'main', '--branch', predBranch,
      '--review-cost', '42.5', '--impl-cost', '18.25', '--elapsed-sec', '2400',
    ]);
    expect(snap.status, String(snap.stderr)).toBe(0);

    fx.git('checkout', '-qb', succBranch, 'main');
    fx.commitFile('test/session-lock.repro.test.ts', 'import { expect, test } from "bun:test";\ntest("fencing prevents stale takeover", () => { expect(true).toBe(true); });\n', 'add inherited reproducer');
    const succTip = fx.commitFile(
      'src/session-lock.ts',
      [
        'export interface LeaseToken { id: string; owner: string; fencingToken: number; expiresAtMs: number; }',
        'export function acquireFencedLock(cur: LeaseToken | null, owner: string, nowMs: number, ttlMs: number): LeaseToken | null {',
        '  if (!owner || ttlMs <= 0) return null;',
        '  if (cur && cur.expiresAtMs > nowMs && cur.owner !== owner) return null;',
        '  return { id: cur?.id ?? "lock", owner, fencingToken: (cur?.fencingToken ?? 0) + 1, expiresAtMs: nowMs + ttlMs };',
        '}',
        '',
      ].join('\n'),
      'redesign: monotonic fencing token lease model',
    );

    expect(recordTaskTestReceipt(fx.dir, fx.env, {
      taskId, base: 'main', id: 'rcpt-session-repro-1', command: 'bun test test/session-lock.repro.test.ts', status: 'pass',
    }).ok).toBe(true);

    const scopeSummary = 'Replace boolean lock check with monotonic fencing-token lease manager';
    const rejectionReason = 'stop_captain_rescope: closures_not_greater_than_new on src/session-lock.ts stale takeover';

    const appr = fx.run('gstack-approvals', [
      'rescope-successor', '--task', taskId, '--from', predBranch, '--from-head', predTip.head,
      '--to', succBranch, '--to-head', succTip.head, '--scope-summary', scopeSummary,
      '--reason', rejectionReason, '--words', 'Authorized bounded rescope successor after stop_captain_rescope with fencing-token redesign',
      '--by', 'Captain Lead', '--branch', succBranch,
    ]);
    expect(appr.status, String(appr.stderr)).toBe(0);
    expect(String(appr.stdout)).toContain('APPROVAL_RECORDED:');

    const verifyAppr = fx.run('gstack-approvals', [
      'verify', '--rescope-task', taskId, '--from', predBranch, '--from-head', predTip.head,
      '--to', succBranch, '--to-head', succTip.head, '--scope-summary', scopeSummary,
      '--reason', rejectionReason, '--branch', succBranch, '--json',
    ]);
    expect(verifyAppr.status, String(verifyAppr.stderr)).toBe(0);
    expect(JSON.parse(String(verifyAppr.stdout)).verified).toBe(true);

    const tr = fx.run('gstack-review-continuity', [
      'transition', '--task', taskId, '--from', predBranch, '--to', succBranch, '--base', 'main',
      '--kind', 'rescope_successor', '--rejection-reason', rejectionReason, '--scope-summary', scopeSummary,
      '--redesign-rationale', 'Boolean takeover patches churned under concurrent expiry; monotonic fencing tokens eliminate stale-owner races by construction',
      '--architectural-delta', 'Replaced stateless acquireLock boolean with LeaseToken + acquireFencedLock monotonic epoch guard in src/session-lock.ts',
      '--reproducer', 'repro-stale-takeover:test/session-lock.repro.test.ts:rcpt-session-repro-1',
    ]);
    expect(tr.status, String(tr.stderr)).toBe(0);

    const evBefore = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main', branch: succBranch });
    expect(evBefore).not.toBeNull();
    expect(evBefore!.status).toBe('verified_changed');
    expect(evBefore!.rescope_successor?.verified).toBe(true);
    expect(evBefore!.rescope_successor?.fresh_review_only).toBe(true);
    expect(evBefore!.rescope_successor?.overlapping_substantive_files).toContain('src/session-lock.ts');
    expect(evBefore!.active_holds.blocking_dispatch).toBe(false);
    expect(evBefore!.active_holds.blocking_ship).toBe(true);
    expect(evBefore!.decision.review_action).toBe('full_review_required');
    expect(evBefore!.decision.approval_transferred).toBe(false);
    expect(evBefore!.decision.ship_allowed).toBe(false);
    expect(evBefore!.exact_head_approval.valid).toBe(false);

    const shipBefore = unresolvedCapStopAt(fx.dir, fx.env, { branch: succBranch, head: succTip.head, tree: succTip.tree, base: 'main' });
    expect(shipBefore.blocked).toBe(true);
    if (shipBefore.blocked) expect(shipBefore.reason).toContain('TASK_CONTINUITY_HOLD');

    const sumBefore = readBranchRoundSummary(fx.dir, fx.env, { branch: succBranch, base: 'main' });
    expect(sumBefore).not.toBeNull();
    expect(sumBefore!.rounds).toBe(0);
    expect(sumBefore!.carried_costs?.review_cost_usd).toBeGreaterThanOrEqual(42.5);
    expect(sumBefore!.carried_costs?.implementation_cost_usd).toBeGreaterThanOrEqual(18.25);
    expect(sumBefore!.carried_costs?.elapsed_wall_seconds).toBeGreaterThanOrEqual(2400);
    expect(sumBefore!.unresolved_blockers.length).toBeGreaterThan(0);
    expect(sumBefore!.evidence.valid).toBe(false);

    // Below-cap inherited spending/elapsed ceiling check: predecessor carried $60.75 / 2400s, so Pass 1 MUST halt if ceiling is exceeded
    const belowCapCostBlocked = evaluateDispatchGate(fx.dir, { ...fx.env, GSTACK_OBJECTIVE_MAX_COST_USD: '50' }, { kind: 'pass', base: 'main', nextStep: 'full' });
    expect(belowCapCostBlocked?.allowed).toBe(false);
    expect(belowCapCostBlocked?.reason).toContain('stop_objective_cost_ceiling');
    const belowCapElapsedBlocked = evaluateDispatchGate(fx.dir, { ...fx.env, GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS: '0.5' }, { kind: 'pass', base: 'main', nextStep: 'full' });
    expect(belowCapElapsedBlocked?.allowed).toBe(false);
    expect(belowCapElapsedBlocked?.reason).toContain('stop_objective_elapsed_ceiling');

    const gatePass1 = evaluateDispatchGate(fx.dir, fx.env, { kind: 'pass', base: 'main', nextStep: 'full' });
    expect(gatePass1?.allowed).toBe(true);
    expect(gatePass1?.mode).toBe('normal');

    fx.logReview({ pass: 1, status: 'clean', converged: true, issues_found: 0, critical: 0, findings: [] });
    fx.writeRounds(succBranch, [{
      id: 'succ-r1', pass_id: 'p1', round_kind: 'full', source: 'dispatch', head: succTip.head, tree: succTip.tree, wtree: succTip.tree,
      started_at: new Date(Date.now() - 30_000).toISOString(), completed_at: new Date().toISOString(),
      status: 'clean', blocking_open: [], evidence_paths: [],
    }], []);

    // Clean local full review alone MUST STILL keep blocking_ship=true until fresh exact-head approval is recorded on successor HEAD
    const shipCleanUnapproved = unresolvedCapStopAt(fx.dir, fx.env, { branch: succBranch, head: succTip.head, tree: succTip.tree, base: 'main' });
    expect(shipCleanUnapproved.blocked).toBe(true);
    if (shipCleanUnapproved.blocked) expect(shipCleanUnapproved.reason).toContain('TASK_CONTINUITY_HOLD');

    // Recording fresh exact-head approval on successor HEAD after clean full review + fresh test receipts unblocks shipping
    expect(recordExactHeadApproval(fx.dir, fx.env, { taskId, scope: 'successor exact-head ship approval', by: 'Release Owner' }).ok).toBe(true);
    const shipAfterCleanAndApproval = unresolvedCapStopAt(fx.dir, fx.env, { branch: succBranch, head: succTip.head, tree: succTip.tree, base: 'main' });
    expect(shipAfterCleanAndApproval.blocked).toBe(false);
  }, 60_000);

  test('two-pass churning fixture (stops=[], changed binding): qualifies for bounded rescope_successor and carries predecessor attempt into successor convergence', () => {
    const predBranch = 'fix/queue-handoff-attempt-1';
    const succBranch = 'fix/queue-handoff-rescope-2';
    const taskId = 'TASK-202';
    const fx = makeFixture(predBranch);
    const { c2End: predTip } = seedTwoPassChurnPredecessor(fx, predBranch);

    const predLoc = branchRoundsPath(fx.dir, fx.env, predBranch);
    expect(readBranchRoundLedger(predLoc.file, predBranch, predLoc.slug).stops).toHaveLength(0);
    const predPlanP3 = evaluateDispatchGate(fx.dir, fx.env, { kind: 'plan', base: 'main', nextStep: 'full', pass: 2, last: 'full' });
    expect(predPlanP3?.allowed).toBe(false);
    expect(predPlanP3?.reason).toContain('stop_captain_rescope');

    expect(fx.run('gstack-review-continuity', [
      'snapshot', '--task', taskId, '--base', 'main', '--branch', predBranch,
      '--review-cost', '25', '--impl-cost', '15', '--elapsed-sec', '1200',
    ]).status).toBe(0);

    fx.git('checkout', '-qb', succBranch, 'main');
    fx.commitFile('test/queue-worker.repro.test.ts', 'import { expect, test } from "bun:test";\ntest("atomic lease prevents duplicate retry", () => { expect(true).toBe(true); });\n', 'add queue reproducer');
    const succTip = fx.commitFile(
      'src/queue-worker.ts',
      'export interface JobLease { id: string; attempt: number; idempotencyKey: string; }\nexport function claimJobAtomically(id: string, attempt: number): JobLease { return { id, attempt, idempotencyKey: `${id}#${attempt}` }; }\n',
      'redesign: idempotent atomic lease claim',
    );

    expect(recordTaskTestReceipt(fx.dir, fx.env, {
      taskId, base: 'main', id: 'rcpt-queue-repro-1', command: 'bun test test/queue-worker.repro.test.ts', status: 'pass',
    }).ok).toBe(true);

    const scopeSummary = 'Redesign queue claim with atomic idempotency keys';
    const rejectionReason = 'stop_captain_rescope: closures_not_greater_than_new on src/queue-worker.ts p2 churn';
    expect(fx.run('gstack-approvals', [
      'rescope-successor', '--task', taskId, '--from', predBranch, '--from-head', predTip.head,
      '--to', succBranch, '--to-head', succTip.head, '--scope-summary', scopeSummary,
      '--reason', rejectionReason, '--words', 'Authorized bounded rescope successor for queue lease redesign',
      '--by', 'Captain Lead', '--branch', succBranch,
    ]).status).toBe(0);

    const tr = fx.run('gstack-review-continuity', [
      'transition', '--task', taskId, '--from', predBranch, '--to', succBranch, '--base', 'main',
      '--kind', 'rescope_successor', '--rejection-reason', rejectionReason, '--scope-summary', scopeSummary,
      '--redesign-rationale', 'Incremental patches on mutable lease counter created retry races; idempotent claim keys remove shared state mutation',
      '--architectural-delta', 'Replaced claimJob string concat with atomic JobLease + claimJobAtomically in src/queue-worker.ts',
      '--reproducer', 'repro-queue-lease:test/queue-worker.repro.test.ts:rcpt-queue-repro-1',
    ]);
    expect(tr.status, String(tr.stderr)).toBe(0);

    expect(evaluateDispatchGate(fx.dir, fx.env, { kind: 'pass', base: 'main', nextStep: 'full' })?.allowed).toBe(true);
    expect(unresolvedCapStopAt(fx.dir, fx.env, { branch: succBranch, head: succTip.head, tree: succTip.tree, base: 'main' }).blocked).toBe(true);

    const baseTs = Date.now() - 300_000;
    fx.logReview({
      pass: 1, timestamp: new Date(baseTs + 30_000).toISOString(), status: 'issues_found', converged: false, issues_found: 2, critical: 2,
      findings: [makeFinding('succ-q1', 'src/queue-worker.ts', 2), makeFinding('succ-q2', 'src/queue-worker.ts', 2)],
    });
    const succH2 = fx.commitFile(
      'src/queue-worker.ts',
      'export interface JobLease { id: string; attempt: number; idempotencyKey: string; }\nexport function claimJobAtomically(id: string, attempt: number): JobLease { if (!id || attempt < 1) throw new Error("invalid"); return { id, attempt, idempotencyKey: `${id}#${attempt}` }; }\n',
      'p2 fix on successor',
    );
    expect(recordTaskTestReceipt(fx.dir, fx.env, {
      taskId, base: 'main', id: 'rcpt-queue-repro-2', command: 'bun test test/queue-worker.repro.test.ts', status: 'pass',
    }).ok).toBe(true);
    fx.logReview({
      pass: 2, timestamp: new Date(baseTs + 90_000).toISOString(), status: 'issues_found', converged: false, issues_found: 1, critical: 1,
      findings: [makeFinding('succ-q2', 'src/queue-worker.ts', 2)],
    });
    fx.writeRounds(succBranch, [
      { id: 'sr1', pass_id: 'p1', round_kind: 'full', source: 'dispatch', head: succTip.head, tree: succTip.tree, wtree: succTip.tree, started_at: new Date(baseTs + 10_000).toISOString(), completed_at: new Date(baseTs + 30_000).toISOString(), status: 'issues_found', blocking_open: ['src/queue-worker.ts:2:succ-q1', 'src/queue-worker.ts:2:succ-q2'], evidence_paths: [] },
      { id: 'sr2', pass_id: 'p2', round_kind: 'full', source: 'dispatch', head: succH2.head, tree: succH2.tree, wtree: succH2.tree, started_at: new Date(baseTs + 60_000).toISOString(), completed_at: new Date(baseTs + 90_000).toISOString(), status: 'issues_found', blocking_open: ['src/queue-worker.ts:2:succ-q2'], evidence_paths: [] },
    ], []);
    const succH3 = fx.commitFile(
      'src/queue-worker.ts',
      'export interface JobLease { id: string; attempt: number; idempotencyKey: string; }\nexport function claimJobAtomically(id: string, attempt: number): JobLease { if (!id.trim() || attempt < 1) throw new Error("invalid"); return { id: id.trim(), attempt, idempotencyKey: `${id.trim()}#${attempt}` }; }\n',
      'p3 fix on successor',
    );
    expect(recordTaskTestReceipt(fx.dir, fx.env, {
      taskId, base: 'main', id: 'rcpt-queue-repro-3', command: 'bun test test/queue-worker.repro.test.ts', status: 'pass',
    }).ok).toBe(true);
    expect(succH3.head).not.toBe(succH2.head);

    const costCapped = evaluateDispatchGate(fx.dir, { ...fx.env, GSTACK_OBJECTIVE_MAX_COST_USD: '30' }, {
      kind: 'pass', base: 'main', nextStep: 'full', pass: 2, last: 'full',
    });
    expect(costCapped?.allowed).toBe(false);
    expect(costCapped?.reason).toContain('stop_objective_cost_ceiling');
  }, 60_000);

  test('Refinement 1 negative controls: non-stop_captain_rescope permanent stops, combined reasons, persisted rollback, and stop_owner_hold NEVER qualify', () => {
    const disqualifyingStops: Array<{ name: string; stop: Partial<BranchRoundStop>; persistedRollback?: boolean; priorR171?: boolean }> = [
      { name: 'stop_critical_defect', stop: { source: 'cap-refusal', reason: 'convergence stopped (stop_critical_defect: unresolved_critical_defect)' } },
      { name: 'stop_severe_regression', stop: { source: 'cap-refusal', reason: 'convergence stopped (stop_severe_regression: regression_spike)' } },
      { name: 'stop_scope_drift', stop: { source: 'cap-refusal', reason: 'convergence stopped (stop_scope_drift: scope_drift_detected)' } },
      { name: 'stop_anti_hindsight_violation', stop: { source: 'cap-refusal', reason: 'convergence stopped (stop_anti_hindsight_violation: anti_hindsight)' } },
      { name: 'counter_reset_detected', stop: { source: 'cap-refusal', reason: 'convergence stopped (stop_counter_reset: counter_reset_detected)' } },
      { name: 'cost_reset_detected', stop: { source: 'cap-refusal', reason: 'convergence stopped (cost_reset_detected)' } },
      { name: 'elapsed_reset_detected', stop: { source: 'cap-refusal', reason: 'convergence stopped (elapsed_reset_detected)' } },
      { name: 'stop_objective_elapsed_ceiling', stop: { source: 'cap-refusal', reason: 'convergence stopped (stop_objective_elapsed_ceiling: ceiling)' } },
      { name: 'stop_objective_cost_ceiling', stop: { source: 'cap-refusal', reason: 'convergence stopped (stop_objective_cost_ceiling: ceiling)' } },
      { name: 'explicit_human_stop', stop: { source: 'stop', explicit_human_stop: true, reason: 'Owner stopped PR' } },
      { name: 'combined_smuggled_reason', stop: { source: 'cap-refusal', reason: 'convergence stopped (stop_captain_rescope; stop_critical_defect)' } },
      { name: 'bare_critical_defect_under_rescope', stop: { source: 'cap-refusal', reason: 'convergence stopped (stop_captain_rescope: critical_defect)' } },
      { name: 'bare_anti_hindsight_under_rescope', stop: { source: 'cap-refusal', reason: 'convergence stopped (stop_captain_rescope; anti_hindsight)' } },
      { name: 'persisted_rollback_active', stop: { source: 'cap-refusal', reason: 'convergence stopped (stop_captain_rescope: closures_not_greater_than_new)' }, persistedRollback: true },
      { name: 'persisted_prior_r171_locked', stop: { source: 'cap-refusal', reason: 'convergence stopped (stop_captain_rescope: closures_not_greater_than_new)' }, priorR171: true },
    ];

    for (const tc of disqualifyingStops) {
      const predBranch = `fix/disq-${tc.name}-1`;
      const succBranch = `fix/disq-${tc.name}-2`;
      const taskId = `TASK-DISQ-${tc.name.replace(/[^a-z0-9]/gi, '-')}`;
      const fx = makeFixture(predBranch);
      const { lastCommit: predTip } = seedMultiPassChurnPredecessor(fx, predBranch, { withStopCaptainRescope: false });
      const loc = branchRoundsPath(fx.dir, fx.env, predBranch);
      const curLed = readBranchRoundLedger(loc.file, predBranch, loc.slug);
      fx.writeRounds(predBranch, curLed.rounds, [{
        at: new Date().toISOString(), head: predTip.head, tree: predTip.tree, rounds: 4, cap: 2,
        source: tc.stop.source ?? 'cap-refusal', reason: tc.stop.reason ?? 'stop_critical_defect',
        ...(tc.stop.explicit_human_stop ? { explicit_human_stop: true as const } : {}),
        unresolved_blockers: ['src/session-lock.ts:1:lock-stale-takeover-4'], evidence_paths: [],
      }]);
      if (tc.persistedRollback || tc.priorR171) {
        const convPath = convergenceStatePath(fx.env, loc.slug, predBranch);
        fs.mkdirSync(path.dirname(convPath), { recursive: true });
        fs.writeFileSync(convPath, JSON.stringify({
          schema_version: '1.0.0',
          pilot_config: {
            pilot_enabled: true, review_cap_mode: 'convergence',
            rollback_state: { active: Boolean(tc.persistedRollback), triggered_reasons: tc.persistedRollback ? ['manual_rollback'] : [] },
          },
          lineage: { objective_id: taskId, prior_r171_stop_locked: Boolean(tc.priorR171) },
        }));
      }

      fx.git('checkout', '-qb', succBranch, 'main');
      fx.commitFile('test/session-lock.repro.test.ts', 'test("r", () => {});\n', 'add repro');
      const succTip = fx.commitFile('src/session-lock.ts', 'export function acquireFencedLock(owner: string): number { return owner.length + 1; }\n', 'redesign');
      expect(recordTaskTestReceipt(fx.dir, fx.env, { taskId, base: 'main', id: 'rcpt-1', command: 'bun test test/session-lock.repro.test.ts', status: 'pass' }).ok).toBe(true);
      expect(fx.run('gstack-approvals', [
        'rescope-successor', '--task', taskId, '--from', predBranch, '--from-head', predTip.head,
        '--to', succBranch, '--to-head', succTip.head, '--scope-summary', 'Redesign lock',
        '--reason', 'stop_captain_rescope', '--words', 'Approved rescope', '--by', 'Captain Lead', '--branch', succBranch,
      ]).status).toBe(0);

      const tr = fx.run('gstack-review-continuity', [
        'transition', '--task', taskId, '--from', predBranch, '--to', succBranch, '--base', 'main',
        '--kind', 'rescope_successor', '--rejection-reason', 'stop_captain_rescope', '--scope-summary', 'Redesign lock',
        '--redesign-rationale', 'Full monotonic fencing redesign addressing lock churn',
        '--architectural-delta', 'Replaced acquireLock with acquireFencedLock in src/session-lock.ts',
        '--reproducer', 'repro-1:test/session-lock.repro.test.ts:rcpt-1',
      ]);
      expect(tr.status, `case ${tc.name} MUST be refused`).toBe(EXIT.refused);
    }

    const predBranch = 'fix/hold-check-1';
    const succBranch = 'fix/hold-check-2';
    const taskId = 'TASK-HOLD-1';
    const fx = makeFixture(predBranch);
    const { lastCommit: predTip } = seedMultiPassChurnPredecessor(fx, predBranch, { withStopCaptainRescope: true });
    expect(recordTaskHold(fx.dir, fx.env, { taskId, kind: 'stop_owner_hold', reason: 'Owner hold active', by: 'Release Owner' }).ok).toBe(true);
    fx.git('checkout', '-qb', succBranch, 'main');
    fx.commitFile('test/session-lock.repro.test.ts', 'test("r", () => {});\n', 'add repro');
    const succTip = fx.commitFile('src/session-lock.ts', 'export function acquireFencedLock(owner: string): number { return owner.length + 1; }\n', 'redesign');
    expect(recordTaskTestReceipt(fx.dir, fx.env, { taskId, base: 'main', id: 'rcpt-hold', command: 'bun test test/session-lock.repro.test.ts', status: 'pass' }).ok).toBe(true);
    expect(fx.run('gstack-approvals', [
      'rescope-successor', '--task', taskId, '--from', predBranch, '--from-head', predTip.head,
      '--to', succBranch, '--to-head', succTip.head, '--scope-summary', 'Redesign lock',
      '--reason', 'stop_captain_rescope', '--words', 'Approved rescope', '--by', 'Captain Lead', '--branch', succBranch,
    ]).status).toBe(0);
    const trHold = fx.run('gstack-review-continuity', [
      'transition', '--task', taskId, '--from', predBranch, '--to', succBranch, '--base', 'main',
      '--kind', 'rescope_successor', '--rejection-reason', 'stop_captain_rescope', '--scope-summary', 'Redesign lock',
      '--redesign-rationale', 'Full monotonic fencing redesign', '--architectural-delta', 'Replaced acquireLock with acquireFencedLock',
      '--reproducer', 'repro-1:test/session-lock.repro.test.ts:rcpt-hold',
    ]);
    expect(trHold.status, String(trHold.stderr)).toBe(0);
    const evHold = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main', branch: succBranch });
    expect(evHold?.active_holds.blocking_dispatch).toBe(true);
    expect(evHold?.decision.review_action).toBe('blocked_by_hold');

    // Healthy clean predecessor (NOT stop_captain_rescope) MUST NOT qualify for rescope_successor
    const healthyPred = 'fix/healthy-pred-1';
    const healthySucc = 'fix/healthy-succ-2';
    const healthyTask = 'TASK-HEALTHY-NO-RESCOPE';
    const fxH = makeFixture(healthyPred);
    const hTip = fxH.commitFile('src/session-lock.ts', 'export function acquireLock(id: string): boolean { return id.length > 0; }\n', 'clean commit');
    fxH.logReview({ pass: 1, status: 'clean', converged: true, issues_found: 0, critical: 0, findings: [] });
    fxH.writeRounds(healthyPred, [{
      id: 'hr1', pass_id: 'p1', round_kind: 'full', source: 'dispatch', head: hTip.head, tree: hTip.tree, wtree: hTip.tree,
      started_at: new Date(Date.now() - 60_000).toISOString(), completed_at: new Date().toISOString(),
      status: 'clean', blocking_open: [], evidence_paths: [],
    }], []);
    fxH.git('checkout', '-qb', healthySucc, 'main');
    fxH.commitFile('test/session-lock.repro.test.ts', 'test("r", () => {});\n', 'add repro');
    const hsTip = fxH.commitFile('src/session-lock.ts', 'export function acquireFencedLock(owner: string): number { return owner.length + 7; }\n', 'alt impl');
    expect(recordTaskTestReceipt(fxH.dir, fxH.env, { taskId: healthyTask, base: 'main', id: 'rcpt-h', command: 'bun test test/session-lock.repro.test.ts', status: 'pass' }).ok).toBe(true);
    expect(fxH.run('gstack-approvals', [
      'rescope-successor', '--task', healthyTask, '--from', healthyPred, '--from-head', hTip.head,
      '--to', healthySucc, '--to-head', hsTip.head, '--scope-summary', 'Alt lock impl',
      '--reason', 'stop_captain_rescope: attempting bypass on healthy branch', '--words', 'Approved', '--by', 'Captain Lead', '--branch', healthySucc,
    ]).status).toBe(0);
    expect(fxH.run('gstack-review-continuity', [
      'transition', '--task', healthyTask, '--from', healthyPred, '--to', healthySucc, '--base', 'main',
      '--kind', 'rescope_successor', '--rejection-reason', 'stop_captain_rescope: attempting bypass on healthy branch',
      '--scope-summary', 'Alt lock impl', '--redesign-rationale', 'Attempting rescope without stop_captain_rescope',
      '--architectural-delta', 'Replaced acquireLock with acquireFencedLock', '--reproducer', 'repro-h:test/session-lock.repro.test.ts:rcpt-h',
    ]).status).toBe(EXIT.refused);
  }, 150_000);

  test('Refinement 2 negative controls: missing approval, self-certification, raw add forgery, wrong revision, and cross-branch/scope replay are rejected', () => {
    const predBranch = 'fix/auth-neg-1';
    const succBranch = 'fix/auth-neg-2';
    const replayBranch = 'fix/auth-neg-replay';
    const taskId = 'TASK-AUTH-NEG';
    const fx = makeFixture(predBranch);
    const { lastCommit: predTip } = seedMultiPassChurnPredecessor(fx, predBranch, { withStopCaptainRescope: true });

    fx.git('checkout', '-qb', succBranch, 'main');
    fx.commitFile('test/session-lock.repro.test.ts', 'test("r", () => {});\n', 'add repro');
    const succTip = fx.commitFile('src/session-lock.ts', 'export function acquireFencedLock(owner: string): number { return owner.length + 2; }\n', 'redesign');
    expect(recordTaskTestReceipt(fx.dir, fx.env, { taskId, base: 'main', id: 'rcpt-a1', command: 'bun test test/session-lock.repro.test.ts', status: 'pass' }).ok).toBe(true);

    const baseTransitionArgs = [
      'transition', '--task', taskId, '--from', predBranch, '--to', succBranch, '--base', 'main',
      '--kind', 'rescope_successor', '--rejection-reason', 'stop_captain_rescope: lock churn',
      '--scope-summary', 'Fencing lock redesign',
      '--redesign-rationale', 'Monotonic fencing eliminates stale takeover races',
      '--architectural-delta', 'Replaced acquireLock with acquireFencedLock in src/session-lock.ts',
      '--reproducer', 'repro-a1:test/session-lock.repro.test.ts:rcpt-a1',
    ];

    expect(fx.run('gstack-review-continuity', baseTransitionArgs).status).toBe(EXIT.refused);

    for (const badActor of ['gstack', 'agent', 'claude', 'bot', 'self']) {
      const bad = fx.run('gstack-approvals', [
        'rescope-successor', '--task', taskId, '--from', predBranch, '--from-head', predTip.head,
        '--to', succBranch, '--to-head', succTip.head, '--scope-summary', 'Fencing lock redesign',
        '--reason', 'stop_captain_rescope: lock churn', '--words', 'Self approved', '--by', badActor, '--branch', succBranch,
      ]);
      expect(bad.status, `actor ${badActor} must be rejected`).not.toBe(0);
    }

    const forged = fx.run('gstack-approvals', [
      'add', '--ask', 'forge', '--scope', `rescope_successor task=${taskId} from=${predTip.head} to=${succTip.head} bind=${'0123456789abcdef'.repeat(4)}`,
      '--words', 'Forged', '--by', 'Captain Lead', '--outcome', 'approved', '--branch', succBranch,
    ]);
    expect(forged.status).not.toBe(0);

    expect(fx.run('gstack-approvals', [
      'rescope-successor', '--task', taskId, '--from', predBranch, '--from-head', predTip.head,
      '--to', succBranch, '--to-head', succTip.head, '--scope-summary', 'Fencing lock redesign',
      '--reason', 'stop_captain_rescope: lock churn', '--words', 'Approved exact head', '--by', 'Captain Lead', '--branch', succBranch,
    ]).status).toBe(0);

    const movedTip = fx.commitFile('src/session-lock.ts', 'export function acquireFencedLock(owner: string): number { return owner.length + 99; }\n', 'unapproved post-auth edit');
    expect(recordTaskTestReceipt(fx.dir, fx.env, { taskId, base: 'main', id: 'rcpt-a2', command: 'bun test test/session-lock.repro.test.ts', status: 'pass' }).ok).toBe(true);
    const wrongRevTr = fx.run('gstack-review-continuity', [
      ...baseTransitionArgs.slice(0, -1), 'repro-a1:test/session-lock.repro.test.ts:rcpt-a2',
    ]);
    expect(wrongRevTr.status).toBe(EXIT.refused);
    expect(movedTip.head).not.toBe(succTip.head);

    fx.git('checkout', '-qb', replayBranch, succTip.head);
    expect(fx.run('gstack-review-continuity', [
      'transition', '--task', taskId, '--from', predBranch, '--to', replayBranch, '--base', 'main',
      '--kind', 'rescope_successor', '--rejection-reason', 'stop_captain_rescope: lock churn',
      '--scope-summary', 'Fencing lock redesign',
      '--redesign-rationale', 'Monotonic fencing eliminates stale takeover races',
      '--architectural-delta', 'Replaced acquireLock with acquireFencedLock in src/session-lock.ts',
      '--reproducer', 'repro-a1:test/session-lock.repro.test.ts:rcpt-a1',
    ]).status).toBe(EXIT.refused);

    // 6. Explicitly rejected rescope-successor approval supersedes earlier approval fail-closed
    fx.git('checkout', '-q', succBranch);
    fx.git('reset', '--hard', '-q', succTip.head);
    expect(fx.run('gstack-approvals', [
      'rescope-successor', '--task', taskId, '--from', predBranch, '--from-head', predTip.head,
      '--to', succBranch, '--to-head', succTip.head, '--scope-summary', 'Fencing lock redesign',
      '--reason', 'stop_captain_rescope: lock churn', '--words', 'Revoking rescope authorization',
      '--by', 'Captain Lead', '--outcome', 'rejected', '--branch', succBranch,
    ]).status).toBe(0);
    expect(fx.run('gstack-review-continuity', baseTransitionArgs).status).toBe(EXIT.refused);

    // 7. All-digit commit SHAs must never trigger E.164 phone or wallet redaction false positives
    const allDigitRow = buildRescopeApprovalRowInput({
      task_id: taskId, slug: 'demo-repo',
      from_branch: predBranch, from_head: '4868261451491234567890123456789012345678', from_tree: 'a'.repeat(40),
      to_branch: succBranch, to_head: '1486301460821234567890123456789012345678', to_tree: 'b'.repeat(40),
      scope_summary: 'Fencing lock redesign', rejection_reason: 'stop_captain_rescope: lock churn',
    });
    for (const field of [allDigitRow.ask, allDigitRow.scope, allDigitRow.source]) {
      expect(scanSecrets(field, { processEnv: {} }).findings.filter(f => f.severity !== 'WARN')).toEqual([]);
    }
  }, 60_000);

  test('Refinement 3 negative controls: cosmetic same-tree, comment-only failure file, unrelated runtime edit, and unverified/stale reproducers are rejected', () => {
    const predBranch = 'fix/cosmetic-neg-1';
    const succUnrelated = 'fix/cosmetic-neg-unrelated';
    const succCommentOnly = 'fix/cosmetic-neg-comment';
    const succNoRepro = 'fix/cosmetic-neg-norepro';
    const succSameTree = 'fix/cosmetic-neg-sametree';
    const taskId = 'TASK-COSMETIC';
    const fx = makeFixture(predBranch);
    const { lastCommit: predTip } = seedMultiPassChurnPredecessor(fx, predBranch, { withStopCaptainRescope: true });

    const tryCase = (branch: string, setup: () => { tip: { head: string; tree: string }; reproFlag: string }) => {
      const { tip, reproFlag } = setup();
      expect(fx.run('gstack-approvals', [
        'rescope-successor', '--task', taskId, '--from', predBranch, '--from-head', predTip.head,
        '--to', branch, '--to-head', tip.head, '--scope-summary', 'Attempted redesign',
        '--reason', 'stop_captain_rescope: lock churn', '--words', 'Approved', '--by', 'Captain Lead', '--branch', branch,
      ]).status).toBe(0);
      return fx.run('gstack-review-continuity', [
        'transition', '--task', taskId, '--from', predBranch, '--to', branch, '--base', 'main',
        '--kind', 'rescope_successor', '--rejection-reason', 'stop_captain_rescope: lock churn',
        '--scope-summary', 'Attempted redesign',
        '--redesign-rationale', 'Claimed redesign rationale',
        '--architectural-delta', 'Claimed architectural delta',
        '--reproducer', reproFlag,
      ]);
    };

    const rUnrelated = tryCase(succUnrelated, () => {
      fx.git('checkout', '-qb', succUnrelated, predTip.head);
      fx.commitFile('test/session-lock.repro.test.ts', 'test("r", () => {});\n', 'add repro');
      const tip = fx.commitFile('src/unrelated-banner.ts', 'export const BANNER = "v2";\nexport function formatBanner(x: string): string { return BANNER + ":" + x; }\n', 'unrelated runtime edit');
      expect(recordTaskTestReceipt(fx.dir, fx.env, { taskId, base: 'main', id: 'rcpt-unrel', command: 'bun test test/session-lock.repro.test.ts', status: 'pass' }).ok).toBe(true);
      return { tip, reproFlag: 'repro-1:test/session-lock.repro.test.ts:rcpt-unrel' };
    });
    expect(rUnrelated.status).toBe(EXIT.refused);
    expect(String(rUnrelated.stderr)).toMatch(/unrelated|cosmetic|failure.surface/i);

    const rComment = tryCase(succCommentOnly, () => {
      fx.git('checkout', '-qb', succCommentOnly, predTip.head);
      fx.commitFile('test/session-lock.repro.test.ts', 'test("r", () => {});\n', 'add repro');
      fx.commitFile('src/unrelated-banner.ts', 'export const BANNER = "v3";\nexport function bannerLen(): number { return BANNER.length; }\n', 'unrelated runtime edit');
      const curLock = fs.readFileSync(path.join(fx.dir, 'src/session-lock.ts'), 'utf8');
      const tip = fx.commitFile('src/session-lock.ts', `// cosmetic comment only\n${curLock}`, 'comment-only on failure file');
      expect(recordTaskTestReceipt(fx.dir, fx.env, { taskId, base: 'main', id: 'rcpt-comm', command: 'bun test test/session-lock.repro.test.ts', status: 'pass' }).ok).toBe(true);
      return { tip, reproFlag: 'repro-1:test/session-lock.repro.test.ts:rcpt-comm' };
    });
    expect(rComment.status).toBe(EXIT.refused);
    expect(String(rComment.stderr)).toMatch(/cosmetic|comment|failure.surface|unrelated/i);

    const rNoRepro = tryCase(succNoRepro, () => {
      fx.git('checkout', '-qb', succNoRepro, 'main');
      fx.commitFile('test/session-lock.repro.test.ts', 'test("r", () => {});\n', 'add repro');
      const tip = fx.commitFile('src/session-lock.ts', 'export function acquireFencedLock(owner: string): number { return owner.length + 5; }\n', 'real redesign');
      expect(recordTaskTestReceipt(fx.dir, fx.env, { taskId, base: 'main', id: 'rcpt-fail', command: 'bun test test/session-lock.repro.test.ts', status: 'fail' }).ok).toBe(true);
      return { tip, reproFlag: 'repro-1:test/session-lock.repro.test.ts:rcpt-fail' };
    });
    expect(rNoRepro.status).toBe(EXIT.refused);
    expect(String(rNoRepro.stderr)).toMatch(/reproducer|receipt/i);

    const rSameTree = tryCase(succSameTree, () => {
      fx.git('checkout', '-qb', succSameTree, predTip.head);
      const tip = { head: fx.head(), tree: fx.tree() };
      return { tip, reproFlag: 'repro-1:test/session-lock.repro.test.ts:missing' };
    });
    expect(rSameTree.status).toBe(EXIT.refused);

    // Command boundary check: receipt running test/session-lock.repro.test.ts.bak MUST NOT satisfy test/session-lock.repro.test.ts
    const succPrefixCmd = 'fix/cosmetic-neg-prefix-cmd';
    const rPrefixCmd = tryCase(succPrefixCmd, () => {
      fx.git('checkout', '-qb', succPrefixCmd, 'main');
      fx.commitFile('test/session-lock.repro.test.ts', 'test("r", () => {});\n', 'add repro');
      const tip = fx.commitFile('src/session-lock.ts', 'export function acquireFencedLock(owner: string): number { return owner.length + 11; }\n', 'real redesign');
      expect(recordTaskTestReceipt(fx.dir, fx.env, { taskId, base: 'main', id: 'rcpt-bak', command: 'bun test test/session-lock.repro.test.ts.bak', status: 'pass' }).ok).toBe(true);
      return { tip, reproFlag: 'repro-1:test/session-lock.repro.test.ts:rcpt-bak' };
    });
    expect(rPrefixCmd.status).toBe(EXIT.refused);
    expect(String(rPrefixCmd.stderr)).toMatch(/receipt|reproducer/i);

    // Mixed [product, test] failure surface: editing ONLY the test file (zero product change) MUST be refused
    const mixedPred = 'fix/mixed-fail-pred-1';
    const mixedSucc = 'fix/mixed-fail-succ-2';
    const mixedTask = 'TASK-MIXED-FAIL';
    const fxM = makeFixture(mixedPred);
    fxM.commitFile('test/session-lock.test.ts', 'test("orig", () => {});\n', 'seed test');
    const { lastCommit: mixedPredTip } = seedMultiPassChurnPredecessor(fxM, mixedPred, { withStopCaptainRescope: true });
    const mixedLoc = branchRoundsPath(fxM.dir, fxM.env, mixedPred);
    const mixedLed = readBranchRoundLedger(mixedLoc.file, mixedPred, mixedLoc.slug);
    const updatedRounds = mixedLed.rounds.map((r, i) => i === mixedLed.rounds.length - 1
      ? { ...r, blocking_open: ['src/session-lock.ts:1:lock-stale-takeover-4', 'test/session-lock.test.ts:1:test-gap'] }
      : r);
    fxM.writeRounds(mixedPred, updatedRounds, mixedLed.stops);
    fxM.git('checkout', '-qb', mixedSucc, mixedPredTip.head);
    fxM.commitFile('test/session-lock.repro.test.ts', 'test("repro", () => {});\n', 'add repro');
    const mixedSuccTip = fxM.commitFile('test/session-lock.test.ts', 'test("orig", () => { expect(1 + 1).toBe(2); });\n', 'test-only edit leaving product untouched');
    expect(recordTaskTestReceipt(fxM.dir, fxM.env, { taskId: mixedTask, base: 'main', id: 'rcpt-mixed', command: 'bun test test/session-lock.repro.test.ts', status: 'pass' }).ok).toBe(true);
    expect(fxM.run('gstack-approvals', [
      'rescope-successor', '--task', mixedTask, '--from', mixedPred, '--from-head', mixedPredTip.head,
      '--to', mixedSucc, '--to-head', mixedSuccTip.head, '--scope-summary', 'Test only attempt',
      '--reason', 'stop_captain_rescope: lock churn', '--words', 'Approved', '--by', 'Captain Lead', '--branch', mixedSucc,
    ]).status).toBe(0);
    const rTestOnly = fxM.run('gstack-review-continuity', [
      'transition', '--task', mixedTask, '--from', mixedPred, '--to', mixedSucc, '--base', 'main',
      '--kind', 'rescope_successor', '--rejection-reason', 'stop_captain_rescope: lock churn',
      '--scope-summary', 'Test only attempt',
      '--redesign-rationale', 'Claimed redesign with test-only change',
      '--architectural-delta', 'Edited test/session-lock.test.ts without touching src/session-lock.ts',
      '--reproducer', 'repro-1:test/session-lock.repro.test.ts:rcpt-mixed',
    ]);
    expect(rTestOnly.status).toBe(EXIT.refused);
    expect(String(rTestOnly.stderr)).toMatch(/failure.surface|unrelated|cosmetic/i);
  }, 60_000);
});

describe.skipIf(process.platform === 'win32')('Pass 1 review regression suite (continuity, ceilings, outside-repo, approval race)', () => {
  test('incomplete in_progress round at bind commit does NOT unlock hasLocalRoundAtBind to bypass revision binding', () => {
    const predBranch = 'fix/bind-bypass-pred';
    const succBranch = 'fix/bind-bypass-succ';
    const taskId = 'TASK-BIND-BYPASS';
    const fx = makeFixture(predBranch);
    const { lastCommit: predTip } = seedMultiPassChurnPredecessor(fx, predBranch, { withStopCaptainRescope: true });
    fx.git('checkout', '-qb', succBranch, 'main');
    fx.commitFile('test/session-lock.repro.test.ts', 'test("r", () => {});\n', 'add repro');
    const bindTip = fx.commitFile('src/session-lock.ts', 'export function acquireFencedLock(owner: string): number { return owner.length + 101; }\n', 'bound redesign');
    expect(recordTaskTestReceipt(fx.dir, fx.env, { taskId, base: 'main', id: 'rcpt-bind-1', command: 'bun test test/session-lock.repro.test.ts', status: 'pass' }).ok).toBe(true);
    expect(fx.run('gstack-approvals', [
      'rescope-successor', '--task', taskId, '--from', predBranch, '--from-head', predTip.head,
      '--to', succBranch, '--to-head', bindTip.head, '--scope-summary', 'Fenced lock redesign',
      '--reason', 'stop_captain_rescope: lock churn', '--words', 'Approved', '--by', 'Captain Lead', '--branch', succBranch,
    ]).status).toBe(0);
    expect(fx.run('gstack-review-continuity', [
      'transition', '--task', taskId, '--from', predBranch, '--to', succBranch, '--base', 'main',
      '--kind', 'rescope_successor', '--rejection-reason', 'stop_captain_rescope: lock churn',
      '--scope-summary', 'Fenced lock redesign', '--redesign-rationale', 'Replaced racy lock with monotonic fencing tokens',
      '--architectural-delta', 'Replaced acquireLock with acquireFencedLock in src/session-lock.ts',
      '--reproducer', 'repro-1:test/session-lock.repro.test.ts:rcpt-bind-1',
    ]).status).toBe(0);

    // Seed an incomplete (in_progress) round at bindTip, then push an unapproved descendant commit C2
    fx.writeRounds(succBranch, [{
      id: 'incomp-1', pass_id: 'p1', round_kind: 'full', source: 'dispatch',
      head: bindTip.head, tree: bindTip.tree, wtree: bindTip.tree,
      started_at: new Date(Date.now() - 10_000).toISOString(), status: 'in_progress',
      blocking_open: [], evidence_paths: [],
    }], []);
    fx.commitFile('src/session-lock.ts', 'export function acquireFencedLock(owner: string): number { return owner.length + 202; }\n', 'unapproved c2');
    expect(recordTaskTestReceipt(fx.dir, fx.env, { taskId, base: 'main', id: 'rcpt-bind-2', command: 'bun test test/session-lock.repro.test.ts', status: 'pass' }).ok).toBe(true);

    const ev = evaluateTaskContinuity(fx.dir, fx.env, { base: 'main', branch: succBranch });
    expect(ev?.status).toBe('ambiguous_fail_closed');
    expect(ev?.reason).toContain('rescope_successor_revision_mismatch');
  }, 60_000);

  test('historical failing/removed v1 predecessor test receipt does NOT deadlock successor shipping, and duplicate --id fail receipt invalidates earlier pass', () => {
    const predBranch = 'fix/v1-receipt-pred';
    const succBranch = 'fix/v1-receipt-succ';
    const taskId = 'TASK-V1-RCPT';
    const fx = makeFixture(predBranch);
    const { lastCommit: predTip } = seedMultiPassChurnPredecessor(fx, predBranch, { withStopCaptainRescope: true });
    // Record a failing v1 test receipt on predecessor branch for a command removed in redesign
    expect(recordTaskTestReceipt(fx.dir, fx.env, {
      taskId, base: 'main', id: 'rcpt-v1-legacy-fail', command: 'bun test test/legacy-v1-deleted.test.ts', status: 'fail',
    }).ok).toBe(true);
    expect(fx.run('gstack-review-continuity', ['snapshot', '--task', taskId, '--base', 'main', '--branch', predBranch]).status).toBe(0);

    fx.git('checkout', '-qb', succBranch, 'main');
    fx.commitFile('test/session-lock.repro.test.ts', 'test("r", () => {});\n', 'add repro');
    const succTip = fx.commitFile('src/session-lock.ts', 'export function acquireFencedLock(owner: string): number { return owner.length + 303; }\n', 'redesign');
    expect(recordTaskTestReceipt(fx.dir, fx.env, { taskId, base: 'main', id: 'rcpt-dup', command: 'bun test test/session-lock.repro.test.ts', status: 'pass' }).ok).toBe(true);
    // Append a later fail receipt with the SAME --id and --command -> MUST fail rescope transition (receipt_sha256 check)
    expect(recordTaskTestReceipt(fx.dir, fx.env, { taskId, base: 'main', id: 'rcpt-dup', command: 'bun test test/session-lock.repro.test.ts', status: 'fail' }).ok).toBe(true);
    expect(fx.run('gstack-approvals', [
      'rescope-successor', '--task', taskId, '--from', predBranch, '--from-head', predTip.head,
      '--to', succBranch, '--to-head', succTip.head, '--scope-summary', 'Fenced lock redesign',
      '--reason', 'stop_captain_rescope: lock churn', '--words', 'Approved', '--by', 'Captain Lead', '--branch', succBranch,
    ]).status).toBe(0);
    const dupFailTr = fx.run('gstack-review-continuity', [
      'transition', '--task', taskId, '--from', predBranch, '--to', succBranch, '--base', 'main',
      '--kind', 'rescope_successor', '--rejection-reason', 'stop_captain_rescope: lock churn',
      '--scope-summary', 'Fenced lock redesign', '--redesign-rationale', 'Replaced racy lock with monotonic fencing tokens',
      '--architectural-delta', 'Replaced acquireLock with acquireFencedLock in src/session-lock.ts',
      '--reproducer', 'repro-1:test/session-lock.repro.test.ts:rcpt-dup',
    ]);
    expect(dupFailTr.status).toBe(EXIT.refused);
    expect(String(dupFailTr.stderr)).toContain('rescope_reproducer_receipt_missing_or_stale');

    // Now record a fresh passing successor receipt and verify transition + clean ship succeeds despite v1 failing receipt
    expect(recordTaskTestReceipt(fx.dir, fx.env, { taskId, base: 'main', id: 'rcpt-succ-pass', command: 'bun test test/session-lock.repro.test.ts', status: 'pass' }).ok).toBe(true);
    const okTr = fx.run('gstack-review-continuity', [
      'transition', '--task', taskId, '--from', predBranch, '--to', succBranch, '--base', 'main',
      '--kind', 'rescope_successor', '--rejection-reason', 'stop_captain_rescope: lock churn',
      '--scope-summary', 'Fenced lock redesign', '--redesign-rationale', 'Replaced racy lock with monotonic fencing tokens',
      '--architectural-delta', 'Replaced acquireLock with acquireFencedLock in src/session-lock.ts',
      '--reproducer', 'repro-1:test/session-lock.repro.test.ts:rcpt-succ-pass',
    ]);
    expect(okTr.status, String(okTr.stderr)).toBe(0);

    fx.logReview({ pass: 1, status: 'clean', converged: true, issues_found: 0, critical: 0, findings: [] });
    fx.writeRounds(succBranch, [{
      id: 's-r1', pass_id: 'p1', round_kind: 'full', source: 'dispatch',
      head: succTip.head, tree: succTip.tree, wtree: succTip.tree,
      started_at: new Date(Date.now() - 20_000).toISOString(), completed_at: new Date().toISOString(),
      status: 'clean', blocking_open: [], evidence_paths: [],
    }], []);
    expect(recordExactHeadApproval(fx.dir, fx.env, { taskId, scope: 'successor ship approval', by: 'Release Owner' }).ok).toBe(true);
    const shipCheck = unresolvedCapStopAt(fx.dir, fx.env, { branch: succBranch, head: succTip.head, tree: succTip.tree, base: 'main' });
    expect(shipCheck.blocked).toBe(false);

    // Outside-repo check: persisted stop_captain_rescope predecessor MUST NOT block once successor has fresh receipt + approval
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-rescope-'));
    tmpDirs.push(outDir);
    const outEnv = { ...fx.env, GSTACK_PROJECT_SLUG: branchRoundsPath(fx.dir, fx.env, succBranch).slug };
    const outsideOk = checkOutsideRepoHoldsAndStops(outDir, outEnv, { branch: succBranch, head: succTip.head, tree: succTip.tree });
    expect(outsideOk.blocked).toBe(false);
    // Outside-repo with mismatched head MUST fail closed (exact-head approval + receipt mismatch)
    const outsideBadHead = checkOutsideRepoHoldsAndStops(outDir, outEnv, { branch: succBranch, head: 'a'.repeat(40), tree: succTip.tree });
    expect(outsideBadHead.blocked).toBe(true);
    if (outsideBadHead.blocked) expect(outsideBadHead.reason).toContain('TASK_CONTINUITY_HOLD');
  }, 60_000);

  test('outside-repo check fails closed on derived_convergence rescope successor lacking fresh approval/receipts and still blocks disqualifying predecessor stops', () => {
    const predBranch = 'fix/outside-derived-pred';
    const succBranch = 'fix/outside-derived-succ';
    const taskId = 'TASK-OUTSIDE-DERIVED';
    const fx = makeFixture(predBranch);
    const { c2End: predTip } = seedTwoPassChurnPredecessor(fx, predBranch);
    expect(fx.run('gstack-review-continuity', ['snapshot', '--task', taskId, '--base', 'main', '--branch', predBranch]).status).toBe(0);
    fx.git('checkout', '-qb', succBranch, 'main');
    fx.commitFile('test/queue-worker.repro.test.ts', 'test("r", () => {});\n', 'add repro');
    const succTip = fx.commitFile('src/queue-worker.ts', 'export function claimJobAtomically(id: string): string { return `atomic:${id}`; }\n', 'redesign');
    expect(recordTaskTestReceipt(fx.dir, fx.env, { taskId, base: 'main', id: 'rcpt-od-1', command: 'bun test test/queue-worker.repro.test.ts', status: 'pass' }).ok).toBe(true);
    expect(fx.run('gstack-approvals', [
      'rescope-successor', '--task', taskId, '--from', predBranch, '--from-head', predTip.head,
      '--to', succBranch, '--to-head', succTip.head, '--scope-summary', 'Atomic claim redesign',
      '--reason', 'stop_captain_rescope: queue churn', '--words', 'Approved', '--by', 'Captain Lead', '--branch', succBranch,
    ]).status).toBe(0);
    expect(fx.run('gstack-review-continuity', [
      'transition', '--task', taskId, '--from', predBranch, '--to', succBranch, '--base', 'main',
      '--kind', 'rescope_successor', '--rejection-reason', 'stop_captain_rescope: queue churn',
      '--scope-summary', 'Atomic claim redesign', '--redesign-rationale', 'Atomic claim eliminates retry race',
      '--architectural-delta', 'Replaced claimJob with claimJobAtomically in src/queue-worker.ts',
      '--reproducer', 'repro-1:test/queue-worker.repro.test.ts:rcpt-od-1',
    ]).status).toBe(0);

    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-derived-'));
    tmpDirs.push(outDir);
    const outEnv = { ...fx.env, GSTACK_PROJECT_SLUG: branchRoundsPath(fx.dir, fx.env, succBranch).slug };
    // Missing exact-head approval -> MUST fail closed outside repo
    const missingAppr = checkOutsideRepoHoldsAndStops(outDir, outEnv, { branch: succBranch, head: succTip.head, tree: succTip.tree });
    expect(missingAppr.blocked).toBe(true);
    if (missingAppr.blocked) expect(missingAppr.reason).toContain('fresh exact-head approval');

    // Add approval -> allowed outside repo
    expect(recordExactHeadApproval(fx.dir, fx.env, { taskId, scope: 'approved', by: 'Release Owner' }).ok).toBe(true);
    expect(checkOutsideRepoHoldsAndStops(outDir, outEnv, { branch: succBranch, head: succTip.head, tree: succTip.tree }).blocked).toBe(false);

    // If predecessor also has a disqualifying stop (explicit_human_stop), outside-repo MUST still block
    const predLoc = branchRoundsPath(fx.dir, fx.env, predBranch);
    const predLed = readBranchRoundLedger(predLoc.file, predBranch, predLoc.slug);
    fx.writeRounds(predBranch, predLed.rounds, [...predLed.stops, {
      at: new Date().toISOString(), source: 'cap-refusal',
      head: predTip.head, tree: predTip.tree, rounds: 2, cap: 2, reason: 'explicit owner stop',
      unresolved_blockers: [], evidence_paths: [], explicit_human_stop: true,
    }]);
    const humanBlocked = checkOutsideRepoHoldsAndStops(outDir, outEnv, { branch: succBranch, head: succTip.head, tree: succTip.tree });
    expect(humanBlocked.blocked).toBe(true);
  }, 60_000);

  test('monotonic predecessor cost/elapsed accounting prevents double-counting and undercounting, and blocks early below-cap paths + Round-0 plan', () => {
    // 1. Unit proof of monotonic merge without double-counting or undercounting
    const lowPersisted = {
      lineage: {
        predecessor_attempts: [{
          pr_ref: 'pr#555', head_sha: 'b'.repeat(40), rounds_used: 2,
          elapsed_wall_seconds: 100, review_cost_usd: 10, implementation_cost_usd: 5,
          disposition: 'implementation_rejected', preserved_reproducers: ['repro-a'],
          stopped_at_utc: '2026-12-20T00:00:00Z',
        }],
      },
    };
    const merged = collectMergedPredecessorAttempts([lowPersisted], '2026-12-20T00:00:00Z', true, {
      pr_ref: 'branch:fix/pred', head_sha: 'b'.repeat(40), rounds_used: 4,
      elapsed_wall_seconds: 1800, review_cost_usd: 80, implementation_cost_usd: 40,
      disposition: 'implementation_rejected', preserved_reproducers: ['repro-b'],
      stopped_at_utc: '2026-12-20T00:00:00Z',
    });
    expect(merged.ok).toBe(true);
    if (merged.ok) {
      expect(merged.preds).toHaveLength(1);
      expect(merged.preds[0]!.review_cost_usd).toBe(80);
      expect(merged.preds[0]!.implementation_cost_usd).toBe(40);
      expect(merged.preds[0]!.elapsed_wall_seconds).toBe(1800);
      expect(merged.preds[0]!.rounds_used).toBe(4);
      expect(merged.preds[0]!.preserved_reproducers.sort()).toEqual(['repro-a', 'repro-b']);
    }

    // 2. End-to-end rescope successor with pred $40 / 1200s:
    //    - Persisted convergence state with matching predecessor_attempts ($40) + local $10 MUST NOT double-count ($50 <= $70 allowed)
    //    - Early paths (targeted, voices, render, Round-0 gstack-review-plan) MUST block when ceiling is exceeded ($40 >= $30)
    const predBranch = 'fix/ceil-sym-pred';
    const succBranch = 'fix/ceil-sym-succ';
    const taskId = 'TASK-CEIL-SYM';
    const fx = makeFixture(predBranch);
    const { c2End: predTip } = seedTwoPassChurnPredecessor(fx, predBranch);
    expect(fx.run('gstack-review-continuity', [
      'snapshot', '--task', taskId, '--base', 'main', '--branch', predBranch,
      '--review-cost', '30', '--impl-cost', '10', '--elapsed-sec', '1200',
    ]).status).toBe(0);
    fx.git('checkout', '-qb', succBranch, 'main');
    fx.commitFile('test/queue-worker.repro.test.ts', 'test("r", () => {});\n', 'add repro');
    const succTip = fx.commitFile('src/queue-worker.ts', 'export function claimJobAtomically(id: string): string { return `sym:${id}`; }\n', 'redesign');
    expect(recordTaskTestReceipt(fx.dir, fx.env, { taskId, base: 'main', id: 'rcpt-cs-1', command: 'bun test test/queue-worker.repro.test.ts', status: 'pass' }).ok).toBe(true);
    expect(fx.run('gstack-approvals', [
      'rescope-successor', '--task', taskId, '--from', predBranch, '--from-head', predTip.head,
      '--to', succBranch, '--to-head', succTip.head, '--scope-summary', 'Symmetric cost redesign',
      '--reason', 'stop_captain_rescope: queue churn', '--words', 'Approved', '--by', 'Captain Lead', '--branch', succBranch,
    ]).status).toBe(0);
    expect(fx.run('gstack-review-continuity', [
      'transition', '--task', taskId, '--from', predBranch, '--to', succBranch, '--base', 'main',
      '--kind', 'rescope_successor', '--rejection-reason', 'stop_captain_rescope: queue churn',
      '--scope-summary', 'Symmetric cost redesign', '--redesign-rationale', 'Atomic claim redesign',
      '--architectural-delta', 'Replaced claimJob with claimJobAtomically in src/queue-worker.ts',
      '--reproducer', 'repro-1:test/queue-worker.repro.test.ts:rcpt-cs-1',
    ]).status).toBe(0);

    // Early paths MUST all block when inherited cost ($40) exceeds MAX_COST=30
    const overEnv = { ...fx.env, GSTACK_OBJECTIVE_MAX_COST_USD: '30' };
    expect(evaluateDispatchGate(fx.dir, overEnv, { kind: 'pass', base: 'main', nextStep: 'targeted' })?.allowed).toBe(false);
    expect(evaluateDispatchGate(fx.dir, overEnv, { kind: 'render', role: 'targeted', base: 'main' })?.allowed).toBe(false);
    expect(evaluateDispatchGate(fx.dir, overEnv, { kind: 'pass', base: 'main', nextStep: 'voices', voicesOnly: true })?.allowed).toBe(false);

    // Round-0 gstack-review-plan with empty unresolved_blockers on successor MUST still invoke gate & emit NEXT: stop
    const planOver = fx.run('gstack-review-plan', ['--base', 'main'], overEnv);
    expect(String(planOver.stdout)).toContain('NEXT: stop');

    // Persist successor convergence state with the SAME predecessor ($40) + local $10 -> total $50 MUST pass under MAX_COST=70 (no double-count!)
    const succLoc = branchRoundsPath(fx.dir, fx.env, succBranch);
    const convFile = convergenceStatePath(fx.env, succLoc.slug, succBranch);
    fs.mkdirSync(path.dirname(convFile), { recursive: true });
    fs.writeFileSync(convFile, JSON.stringify({
      schema_version: 2,
      pilot_config: { pilot_enabled: true, review_cap_mode: 'convergence' },
      rollback_state: { active: false },
      lineage: {
        objective_id: `${succLoc.slug}:${succBranch}`,
        owner_captain: 'captain',
        objective_started_at_utc: new Date(Date.now() - 1200_000).toISOString(),
        current_pr_ref: `branch:${succBranch}`,
        current_pr_elapsed_wall_seconds: 100,
        current_pr_review_cost_usd: 10,
        current_pr_implementation_cost_usd: 0,
        predecessor_attempts: [{
          pr_ref: `branch:${predBranch}`, head_sha: predTip.head, rounds_used: 2,
          elapsed_wall_seconds: 1200, review_cost_usd: 30, implementation_cost_usd: 10,
          disposition: 'implementation_rejected', preserved_reproducers: ['repro-1'],
          stopped_at_utc: new Date(Date.now() - 60_000).toISOString(),
        }],
        prior_r171_stop_locked: false,
      },
      rounds: [],
    }, null, 2));
    const sum = readBranchRoundSummary(fx.dir, fx.env, { branch: succBranch, base: 'main' })!;
    expect(checkExplicitConvergenceCeilings({ ...fx.env, GSTACK_OBJECTIVE_MAX_COST_USD: '70' }, sum)).toBeNull();
    expect(checkExplicitConvergenceCeilings({ ...fx.env, GSTACK_OBJECTIVE_MAX_COST_USD: '45' }, sum)).toContain('cumulative objective cost ($50.00)');
  }, 60_000);

  test('post-soft-stop race with --require-read-only-approval returns non-recording READ_ONLY_APPROVAL_MISSING', () => {
    const branch = 'fix/soft-stop-ro-race';
    const fx = makeFixture(branch);
    const c1 = fx.commitFile('src/a.ts', 'export const a = 1;\n', 'c1');
    const c2 = fx.commitFile('src/a.ts', 'export const a = 2;\n', 'c2');
    const now = Date.now();
    fx.writeRounds(branch, [
      { id: 'r1', pass_id: 'p1', round_kind: 'full', source: 'dispatch', head: c1.head, tree: c1.tree, wtree: c1.tree, started_at: new Date(now - 90_000).toISOString(), completed_at: new Date(now - 70_000).toISOString(), status: 'issues_found', blocking_open: ['src/a.ts:1:bug1'], evidence_paths: [] },
      { id: 'r2', pass_id: 'p2', round_kind: 'full', source: 'dispatch', head: c2.head, tree: c2.tree, wtree: c2.tree, started_at: new Date(now - 60_000).toISOString(), completed_at: new Date(now - 40_000).toISOString(), status: 'clean', blocking_open: [], evidence_paths: [] },
    ], [{
      // Soft cap-refusal stop (PR_ROUND_CAP, non-hard) on c2
      at: new Date(now - 30_000).toISOString(), source: 'cap-refusal',
      head: c2.head, tree: c2.tree, rounds: 2, cap: 2, reason: 'PR_ROUND_CAP: two-round branch review cap reached',
      unresolved_blockers: [], evidence_paths: [], soft_stop_refusal: true,
    }]);
    const c3 = fx.commitFile('src/a.ts', 'export const a = 3;\n', 'c3');
    const envFixed2 = { ...fx.env, GSTACK_REVIEW_CAP_MODE: 'fixed2' };
    const gate = evaluateDispatchGate(fx.dir, envFixed2, {
      kind: 'pass', base: 'main', nextStep: 'full', readOnly: true, requireReadOnlyApproval: true,
    });
    expect(gate?.allowed).toBe(false);
    expect(gate?.readOnlyApprovalMissing).toBe(true);
    expect(gate?.transientRefusal).toBe(true);
    expect(gate?.lines.join('\n')).toContain('READ_ONLY_APPROVAL_MISSING: ALLOW=no');
    // Verify no extra stop was appended on c3
    const loc = branchRoundsPath(fx.dir, envFixed2, branch);
    expect(readBranchRoundLedger(loc.file, branch, loc.slug).stops).toHaveLength(1);
    expect(c3.head).not.toBe(c2.head);
  }, 60_000);

  test('gstack-approvals rejects leading-whitespace rescope_successor scope, refuses rescope-successor inside open /ship run, and transition refuses missing required predecessor reproducer', () => {
    const predBranch = 'fix/neg-misc-pred';
    const succBranch = 'fix/neg-misc-succ';
    const taskId = 'TASK-NEG-MISC';
    const fx = makeFixture(predBranch);
    const { lastCommit: predTip } = seedMultiPassChurnPredecessor(fx, predBranch, { withStopCaptainRescope: true });
    // Seed predecessor convergence state with a required preserved_reproducer id
    const predLoc = branchRoundsPath(fx.dir, fx.env, predBranch);
    const predConvFile = convergenceStatePath(fx.env, predLoc.slug, predBranch);
    fs.mkdirSync(path.dirname(predConvFile), { recursive: true });
    fs.writeFileSync(predConvFile, JSON.stringify({
      schema_version: 2,
      pilot_config: { pilot_enabled: true, review_cap_mode: 'convergence' },
      rollback_state: { active: false },
      lineage: {
        objective_id: `${predLoc.slug}:${predBranch}`,
        owner_captain: 'captain',
        objective_started_at_utc: new Date(Date.now() - 600_000).toISOString(),
        current_pr_ref: `branch:${predBranch}`,
        current_pr_elapsed_wall_seconds: 100,
        current_pr_review_cost_usd: 10,
        current_pr_implementation_cost_usd: 0,
        predecessor_attempts: [{
          pr_ref: 'branch:earlier', head_sha: 'c'.repeat(40), rounds_used: 1,
          elapsed_wall_seconds: 60, review_cost_usd: 5, implementation_cost_usd: 0,
          disposition: 'implementation_rejected', preserved_reproducers: ['repro-required-upstream'],
          stopped_at_utc: new Date(Date.now() - 300_000).toISOString(),
        }],
        prior_r171_stop_locked: false,
      },
      rounds: [],
    }, null, 2));

    fx.git('checkout', '-qb', succBranch, 'main');
    fx.commitFile('test/session-lock.repro.test.ts', 'test("r", () => {});\n', 'add repro');
    const succTip = fx.commitFile('src/session-lock.ts', 'export function acquireFencedLock(owner: string): number { return owner.length + 404; }\n', 'redesign');
    expect(recordTaskTestReceipt(fx.dir, fx.env, { taskId, base: 'main', id: 'rcpt-nm-1', command: 'bun test test/session-lock.repro.test.ts', status: 'pass' }).ok).toBe(true);

    // 1. Leading whitespace bypass on gstack-approvals add MUST be rejected
    const wsAdd = fx.run('gstack-approvals', [
      'add', '--ask', 'spoof', '--scope', `  rescope_successor task=${taskId} from=${predTip.head} to=${succTip.head} bind=${'0'.repeat(64)}`,
      '--words', 'w', '--by', 'Captain Lead', '--outcome', 'rejected', '--branch', succBranch,
    ]);
    expect(wsAdd.status).not.toBe(0);
    expect(String(wsAdd.stderr)).toContain('APPROVAL_RECORD_INVALID');

    // 2. Active /ship run guard on gstack-approvals rescope-successor
    const runFile = path.resolve(fx.dir, fx.git('rev-parse', '--git-path', 'gstack-ship-run'));
    const nowIso = new Date().toISOString();
    fs.writeFileSync(runFile, JSON.stringify({ v: 1, run: 'ship-open-neg', state: 'open', head: succTip.head, started_at: nowIso, beat_at: nowIso }) + '\n');
    const inShip = fx.run('gstack-approvals', [
      'rescope-successor', '--task', taskId, '--from', predBranch, '--from-head', predTip.head,
      '--to', succBranch, '--to-head', succTip.head, '--scope-summary', 'Fenced lock redesign',
      '--reason', 'stop_captain_rescope: lock churn', '--words', 'Approved', '--by', 'Captain Lead', '--branch', succBranch,
    ]);
    expect(inShip.status).not.toBe(0);
    expect(String(inShip.stderr)).toContain('APPROVAL_RECORD_INVALID');
    fs.rmSync(runFile, { force: true });

    // 3. Omitting required predecessor preserved_reproducers id MUST refuse transition
    expect(fx.run('gstack-approvals', [
      'rescope-successor', '--task', taskId, '--from', predBranch, '--from-head', predTip.head,
      '--to', succBranch, '--to-head', succTip.head, '--scope-summary', 'Fenced lock redesign',
      '--reason', 'stop_captain_rescope: lock churn', '--words', 'Approved', '--by', 'Captain Lead', '--branch', succBranch,
    ]).status).toBe(0);
    const missingReq = fx.run('gstack-review-continuity', [
      'transition', '--task', taskId, '--from', predBranch, '--to', succBranch, '--base', 'main',
      '--kind', 'rescope_successor', '--rejection-reason', 'stop_captain_rescope: lock churn',
      '--scope-summary', 'Fenced lock redesign', '--redesign-rationale', 'Replaced racy lock with monotonic fencing tokens',
      '--architectural-delta', 'Replaced acquireLock with acquireFencedLock in src/session-lock.ts',
      '--reproducer', 'repro-other-only:test/session-lock.repro.test.ts:rcpt-nm-1',
    ]);
    expect(missingReq.status).toBe(EXIT.refused);
    expect(String(missingReq.stderr)).toContain('rescope_missing_required_reproducer');
  }, 60_000);
});

describe.skipIf(process.platform === 'win32')('Pass 2 review regression suite (ID uniqueness, outside-repo revocation, read-only parity, receipt stop, elapsed start, comment strip)', () => {
  test('same-day rescope revocation & second-HEAD read_only_review never collide on id; outside-repo check fails closed on revocation or store deletion', () => {
    const predBranch = 'fix/p2-revoke-pred';
    const succBranch = 'fix/p2-revoke-succ';
    const taskId = 'TASK-P2-REVOKE';
    const fx = makeFixture(predBranch);
    const { lastCommit: predTip } = seedMultiPassChurnPredecessor(fx, predBranch, { withStopCaptainRescope: true });
    fx.git('checkout', '-qb', succBranch, 'main');
    fx.commitFile('test/session-lock.repro.test.ts', 'test("r", () => {});\n', 'add repro');
    const succTip = fx.commitFile('src/session-lock.ts', 'export function acquireFencedLock(owner: string): number { return owner.length + 77; }\n', 'redesign');
    expect(recordTaskTestReceipt(fx.dir, fx.env, { taskId, base: 'main', id: 'rcpt-p2r-1', command: 'bun test test/session-lock.repro.test.ts', status: 'pass' }).ok).toBe(true);

    // Approve rescope_successor
    const appr = fx.run('gstack-approvals', [
      'rescope-successor', '--task', taskId, '--from', predBranch, '--from-head', predTip.head,
      '--to', succBranch, '--to-head', succTip.head, '--scope-summary', 'Fenced lock redesign',
      '--reason', 'stop_captain_rescope: lock churn', '--words', 'Decision recorded', '--by', 'Captain Lead', '--branch', succBranch,
    ]);
    expect(appr.status, String(appr.stderr)).toBe(0);
    expect(fx.run('gstack-review-continuity', [
      'transition', '--task', taskId, '--from', predBranch, '--to', succBranch, '--base', 'main',
      '--kind', 'rescope_successor', '--rejection-reason', 'stop_captain_rescope: lock churn',
      '--scope-summary', 'Fenced lock redesign', '--redesign-rationale', 'Monotonic fencing removes lock races',
      '--architectural-delta', 'Replaced acquireLock with acquireFencedLock in src/session-lock.ts',
      '--reproducer', 'repro-1:test/session-lock.repro.test.ts:rcpt-p2r-1',
    ]).status).toBe(0);
    expect(recordExactHeadApproval(fx.dir, fx.env, { taskId, scope: 'ship ok', by: 'Release Owner' }).ok).toBe(true);

    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-p2-rev-'));
    tmpDirs.push(outDir);
    const outEnv = { ...fx.env, GSTACK_PROJECT_SLUG: branchRoundsPath(fx.dir, fx.env, succBranch).slug };
    expect(checkOutsideRepoHoldsAndStops(outDir, outEnv, { branch: succBranch, head: succTip.head, tree: succTip.tree }).blocked).toBe(false);

    // Same-day revocation with IDENTICAL --words and --by MUST get a distinct id (NOT 'already present') and block outside-repo!
    const revoke = fx.run('gstack-approvals', [
      'rescope-successor', '--task', taskId, '--from', predBranch, '--from-head', predTip.head,
      '--to', succBranch, '--to-head', succTip.head, '--scope-summary', 'Fenced lock redesign',
      '--reason', 'stop_captain_rescope: lock churn', '--words', 'Decision recorded', '--by', 'Captain Lead', '--outcome', 'rejected', '--branch', succBranch,
    ]);
    expect(revoke.status, String(revoke.stderr)).toBe(0);
    expect(String(revoke.stdout)).not.toContain('already present');
    const outRevoked = checkOutsideRepoHoldsAndStops(outDir, outEnv, { branch: succBranch, head: succTip.head, tree: succTip.tree });
    expect(outRevoked.blocked).toBe(true);
    if (outRevoked.blocked) expect(outRevoked.reason).toContain('rescope_approval_rejected');

    // Second same-day read_only_review on HEAD2 with identical --ask/--words/--by MUST NOT collide with HEAD1!
    const head2 = fx.commitFile('src/session-lock.ts', 'export function acquireFencedLock(owner: string): number { return owner.length + 88; }\n', 'h2').head;
    const ro1 = fx.run('gstack-approvals', ['add', '--ask', 'ro check', '--scope', `read_only_review ${succTip.head}`, '--words', 'Approved', '--by', 'Captain Lead', '--branch', succBranch]);
    const ro2 = fx.run('gstack-approvals', ['add', '--ask', 'ro check', '--scope', `read_only_review ${head2}`, '--words', 'Approved', '--by', 'Captain Lead', '--branch', succBranch]);
    expect(ro1.status).toBe(0);
    expect(ro2.status).toBe(0);
    expect(String(ro2.stdout)).not.toContain('already present');
    expect(readAuthorizedReadOnlyReview(fx.dir, fx.env, succBranch, head2)).not.toBeNull();
  }, 60_000);

  test('readAuthorizedReadOnlyReview enforces isValidRescopeActor + branch parity, plan normalizes readOnly without --pass 2, and corrupt store does not emit READ_ONLY_APPROVAL_MISSING', () => {
    const branch = 'fix/p2-ro-parity';
    const fx = makeFixture(branch);
    const c1 = fx.commitFile('src/a.ts', 'export const a = 1;\n', 'c1');
    const c2 = fx.commitFile('src/a.ts', 'export const a = 2;\n', 'c2');
    const c3 = fx.commitFile('src/a.ts', 'export const a = 3;\n', 'c3');

    // Disallowed non-human actor (--by claude / --by bot) MUST NOT unlock readAuthorizedReadOnlyReview
    expect(fx.run('gstack-approvals', ['add', '--ask', 'ro', '--scope', `read_only_review ${c3.head}`, '--words', 'ok', '--by', 'claude', '--branch', branch]).status).toBe(0);
    expect(readAuthorizedReadOnlyReview(fx.dir, fx.env, branch, c3.head)).toBeNull();

    // Valid Captain approval unlocks plan normalization even WITHOUT --pass 2 --last full
    expect(fx.run('gstack-approvals', ['add', '--ask', 'ro', '--scope', `read_only_review ${c3.head}`, '--words', 'Approved exact head', '--by', 'Captain Lead', '--branch', branch]).status).toBe(0);
    const now = Date.now();
    fx.writeRounds(branch, [
      { id: 'r1', pass_id: 'p1', round_kind: 'full', source: 'dispatch', head: c1.head, tree: c1.tree, wtree: c1.tree, started_at: new Date(now - 90_000).toISOString(), completed_at: new Date(now - 70_000).toISOString(), status: 'issues_found', blocking_open: ['src/a.ts:1:x'], evidence_paths: [] },
      { id: 'r2', pass_id: 'p2', round_kind: 'full', source: 'dispatch', head: c2.head, tree: c2.tree, wtree: c2.tree, started_at: new Date(now - 60_000).toISOString(), completed_at: new Date(now - 40_000).toISOString(), status: 'clean', blocking_open: [], evidence_paths: [] },
    ], []);
    expect(readAuthorizedReadOnlyReview(fx.dir, fx.env, branch, c3.head)).not.toBeNull();
    const planRo = fx.run('gstack-review-plan', ['--base', 'main', '--require-read-only-approval', '--json'], { ...fx.env, GSTACK_REVIEW_CAP_MODE: 'fixed2' });
    expect(planRo.status, String(planRo.stderr)).toBe(0);
    const pj = JSON.parse(String(planRo.stdout).trim().split('\n').find(l => l.startsWith('{'))!);
    expect(pj.next.step).toBe('full');
    expect(pj.next.readOnly).toBe(true);

    // Corrupt approval store MUST NOT return transient READ_ONLY_APPROVAL_MISSING
    const c4 = fx.commitFile('src/a.ts', 'export const a = 4;\n', 'c4');
    const apprPathRes = fx.run('gstack-approvals', ['path', '--branch', branch]);
    const apprFile = String(apprPathRes.stdout).trim().split('\n')[0]!.replace(/^(?:RECORD|local):\s*/i, '').trim();
    fs.appendFileSync(apprFile, '{corrupt json line\n');
    const corruptGate = evaluateDispatchGate(fx.dir, { ...fx.env, GSTACK_REVIEW_CAP_MODE: 'fixed2' }, {
      kind: 'pass', base: 'main', nextStep: 'full', readOnly: true, requireReadOnlyApproval: true,
    });
    expect(corruptGate?.allowed).toBe(false);
    expect(corruptGate?.readOnlyApprovalMissing).not.toBe(true);
    expect(c4.head).not.toBe(c3.head);
  }, 60_000);

  test('closed /ship receipt stop with corroborated stop_captain_rescope qualifies, predecessor round start enforces MAX_ELAPSED_HOURS without --elapsed-sec, and trailing/multiline comments are rejected as cosmetic', () => {
    const predBranch = 'fix/p2-shipstop-pred';
    const succBranch = 'fix/p2-shipstop-succ';
    const taskId = 'TASK-P2-SHIPSTOP';
    const fx = makeFixture(predBranch);
    const { lastCommit: predTip } = seedMultiPassChurnPredecessor(fx, predBranch, { withStopCaptainRescope: true });
    // Backdate predecessor rounds to 5 hours ago AND append a gstack-ship-receipt source:'stop' row (closing the /ship run)
    const predLoc = branchRoundsPath(fx.dir, fx.env, predBranch);
    const predLed = readBranchRoundLedger(predLoc.file, predBranch, predLoc.slug);
    const fiveHoursAgo = new Date(Date.now() - 5 * 3600 * 1000).toISOString();
    const fourHoursAgo = new Date(Date.now() - 4 * 3600 * 1000).toISOString();
    const agedRounds = predLed.rounds.map((r, i) => i === 0 ? { ...r, started_at: fiveHoursAgo, completed_at: fourHoursAgo } : r);
    const closedStops: BranchRoundStop[] = [...predLed.stops, {
      at: new Date().toISOString(), head: predTip.head, tree: predTip.tree, rounds: 4, cap: 2,
      source: 'stop', reason: 'convergence stopped (stop_captain_rescope: closures_not_greater_than_new)',
      unresolved_blockers: ['src/session-lock.ts:1:lock-stale-takeover-4'], evidence_paths: [],
    }];
    fx.writeRounds(predBranch, agedRounds, closedStops);
    // Snapshot WITHOUT --elapsed-sec!
    expect(fx.run('gstack-review-continuity', ['snapshot', '--task', taskId, '--base', 'main', '--branch', predBranch]).status).toBe(0);

    // 1. Trailing // comment + multi-line /* ... */ comment-only change on failure file MUST be rejected as cosmetic
    const succCosmetic = 'fix/p2-cosmetic-block';
    fx.git('checkout', '-qb', succCosmetic, predTip.head);
    const origSrc = fs.readFileSync(path.join(fx.dir, 'src/session-lock.ts'), 'utf8');
    fx.commitFile('test/session-lock.repro.test.ts', 'test("r", () => {});\n', 'add repro');
    const cosmTip = fx.commitFile('src/session-lock.ts', `/*\nmulti-line note without stars\n*/\n${origSrc.trimEnd()} // trailing note\n`, 'cosmetic comments');
    expect(recordTaskTestReceipt(fx.dir, fx.env, { taskId, base: 'main', id: 'rcpt-cosm', command: 'bun test test/session-lock.repro.test.ts', status: 'pass' }).ok).toBe(true);
    expect(fx.run('gstack-approvals', [
      'rescope-successor', '--task', taskId, '--from', predBranch, '--from-head', predTip.head,
      '--to', succCosmetic, '--to-head', cosmTip.head, '--scope-summary', 'Cosmetic attempt',
      '--reason', 'stop_captain_rescope: lock churn', '--words', 'Approved', '--by', 'Captain Lead', '--branch', succCosmetic,
    ]).status).toBe(0);
    const cosmTr = fx.run('gstack-review-continuity', [
      'transition', '--task', taskId, '--from', predBranch, '--to', succCosmetic, '--base', 'main',
      '--kind', 'rescope_successor', '--rejection-reason', 'stop_captain_rescope: lock churn',
      '--scope-summary', 'Cosmetic attempt', '--redesign-rationale', 'Claimed redesign with trailing comments only',
      '--architectural-delta', 'Only comments added to src/session-lock.ts',
      '--reproducer', 'repro-1:test/session-lock.repro.test.ts:rcpt-cosm',
    ]);
    expect(cosmTr.status).toBe(EXIT.refused);
    expect(String(cosmTr.stderr)).toMatch(/cosmetic|comment|failure.surface/i);

    // 2. Real substantive redesign on succBranch MUST succeed even with source:'stop' row closing the /ship run
    fx.git('checkout', '-qb', succBranch, 'main');
    fx.commitFile('test/session-lock.repro.test.ts', 'test("r", () => {});\n', 'add repro');
    const succTip = fx.commitFile('src/session-lock.ts', 'export function acquireFencedLock(owner: string): number { return owner.length + 515; }\n', 'real redesign');
    expect(recordTaskTestReceipt(fx.dir, fx.env, { taskId, base: 'main', id: 'rcpt-ss-1', command: 'bun test test/session-lock.repro.test.ts', status: 'pass' }).ok).toBe(true);
    expect(fx.run('gstack-approvals', [
      'rescope-successor', '--task', taskId, '--from', predBranch, '--from-head', predTip.head,
      '--to', succBranch, '--to-head', succTip.head, '--scope-summary', 'Fenced lock redesign',
      '--reason', 'stop_captain_rescope: lock churn', '--words', 'Approved', '--by', 'Captain Lead', '--branch', succBranch,
    ]).status).toBe(0);
    const okTr = fx.run('gstack-review-continuity', [
      'transition', '--task', taskId, '--from', predBranch, '--to', succBranch, '--base', 'main',
      '--kind', 'rescope_successor', '--rejection-reason', 'stop_captain_rescope: lock churn',
      '--scope-summary', 'Fenced lock redesign', '--redesign-rationale', 'Monotonic fencing tokens eliminate stale lock races',
      '--architectural-delta', 'Replaced acquireLock with acquireFencedLock in src/session-lock.ts',
      '--reproducer', 'repro-1:test/session-lock.repro.test.ts:rcpt-ss-1',
    ]);
    expect(okTr.status, String(okTr.stderr)).toBe(0);

    // 3. Even WITHOUT --elapsed-sec or convergence-state file, predecessor round started 5h ago MUST block Round 1 under MAX_ELAPSED_HOURS=4!
    const elapGate = evaluateDispatchGate(fx.dir, { ...fx.env, GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS: '4' }, { kind: 'pass', base: 'main', nextStep: 'full' });
    expect(elapGate?.allowed).toBe(false);
    expect(elapGate?.reason).toContain('stop_objective_elapsed_ceiling');

    // 4. Outside-repo check allows closed source:'stop' stop_captain_rescope predecessor once successor has approval + receipt
    expect(recordExactHeadApproval(fx.dir, fx.env, { taskId, scope: 'ship ok', by: 'Release Owner' }).ok).toBe(true);
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-p2-ss-'));
    tmpDirs.push(outDir);
    const outEnv = { ...fx.env, GSTACK_PROJECT_SLUG: branchRoundsPath(fx.dir, fx.env, succBranch).slug };
    expect(checkOutsideRepoHoldsAndStops(outDir, outEnv, { branch: succBranch, head: succTip.head, tree: succTip.tree }).blocked).toBe(false);
  }, 60_000);
});

describe.skipIf(process.platform === 'win32')('Pass 3 review & dual-control approval-record regression suite', () => {
  test('gstack-approvals gate roundtrips the canonical ID and replays it idempotently', () => {
    const branch = 'fix/p3-dual-control';
    const fx = makeFixture(branch);
    const tip = fx.commitFile('src/dual.ts', 'export const dual = 1;\n', 'seed dual');
    const loc = locate({ cwd: fx.dir, env: fx.env, branch });
    if ('code' in loc) throw new Error(loc.message);
    const args = [
      'gate', '--finding', 'src/dual.ts:2:gate', '--gate-id', 'gate-hunk-2', '--head', tip.head,
      '--reason', 'valid gate change', '--words', 'Do it', '--by', 'Release Owner', '--branch', branch, '--date', '2026-12-21',
    ];
    const first = fx.run('gstack-approvals', args);
    expect(first.status, String(first.stderr)).toBe(0);
    const [row] = readRecord(loc).rows;
    expect(row).toBeDefined();
    const expectedId = 'a-' + createHash('sha256').update([
      row!.source, row!.date, row!.ask, row!.words, row!.by, row!.scope, row!.outcome,
    ].join('\0')).digest('hex').slice(0, 12);
    expect(String(first.stdout)).toContain(`APPROVAL_RECORDED: ${expectedId} `);
    expect(readGateDispositions(fx.dir, fx.env, branch)).toEqual([expect.objectContaining({ approval: expectedId, head: tip.head })]);
    const replay = fx.run('gstack-approvals', args);
    expect(replay.status, String(replay.stderr)).toBe(0);
    expect(String(replay.stdout)).toContain(`APPROVAL_RECORDED: ${expectedId} (already present)`);
    expect(readRecord(loc).rows).toHaveLength(1);
  }, 60_000);

  test('verified historical 5-field gate rows read from disk, while invalid or tampered rows do not count', () => {
    const branch = 'fix/p3-legacy-gate';
    const fx = makeFixture(branch);
    const tip = fx.commitFile('src/dual.ts', 'export const dual = 1;\n', 'seed dual');
    const loc = locate({ cwd: fx.dir, env: fx.env, branch });
    if ('code' in loc) throw new Error(loc.message);
    const finding = 'src/dual.ts:1:gate', gateId = 'gate-hunk-1', reason = 'verified gate change';
    const seed = {
      schema_version: 1 as const, ...gateDispositionRow(finding, gateId, tip.head, reason),
      date: '2026-12-21', words: 'Keep gate change', by: 'Release Owner', pending: 'none', outcome: 'approved' as const,
      source: GATE_SOURCE, branch, recorded_at: '2026-12-21T10:00:00.000Z',
    };
    const id = 'a-' + createHash('sha256').update([seed.source, seed.date, seed.ask, seed.words, seed.by].join('\0')).digest('hex').slice(0, 12);
    const unsigned = { ...seed, id };
    const legacy = { ...unsigned, digest: gateDispositionDigest(unsigned) };
    fs.mkdirSync(path.dirname(loc.file), { recursive: true });
    fs.writeFileSync(loc.file, JSON.stringify(legacy) + '\n');
    expect(readGateDispositions(fx.dir, fx.env, branch)).toEqual([expect.objectContaining({ approval: id, head: tip.head })]);

    const replay = fx.run('gstack-approvals', [
      'gate', '--finding', finding, '--gate-id', gateId, '--head', tip.head,
      '--reason', reason, '--words', seed.words, '--by', seed.by, '--branch', branch, '--date', seed.date,
    ]);
    expect(replay.status, String(replay.stderr)).toBe(0);
    expect(String(replay.stdout)).toContain(`APPROVAL_RECORDED: ${id} (already present)`);
    expect(readRecord(loc).rows).toEqual([legacy]);

    for (const tampered of [{ ...legacy, words: 'Changed after write' }, { ...legacy, scope: legacy.scope.replace(gateId, 'other-hunk') }, { ...legacy, recorded_at: undefined }]) {
      expect(gateDispositions([tampered] as ApprovalRow[], branch)).toEqual([]);
      fs.writeFileSync(loc.file, JSON.stringify(tampered) + '\n');
      expect(readGateDispositions(fx.dir, fx.env, branch)).toEqual([]);
    }
    const wrongId = recordGateDisposition(fx.dir, loc, { ...legacy, id: 'a-000000000000' }, fx.env);
    expect('code' in wrongId && wrongId.code).toBe('APPROVAL_RECORD_INVALID');
  }, 60_000);

  test('malformed, missing-field, invalid-enum and over-cap records refuse with APPROVAL_RECORD_INVALID', () => {
    const branch = 'fix/p3-bad-approval';
    const fx = makeFixture(branch);
    const tip = fx.commitFile('src/dual.ts', 'export const dual = 1;\n', 'seed dual');
    const loc = locate({ cwd: fx.dir, env: fx.env, branch });
    if ('code' in loc) throw new Error(loc.message);
    const invalidInputs = [
      { ask: '', words: 'ok', by: 'Owner', scope: 's' },
      { ask: 'a', words: '   ', by: 'Owner', scope: 's' },
      { ask: 'a', words: 'ok', by: '', scope: 's' },
      { ask: 'a', words: 'ok', by: 'Owner', scope: '' },
      { ask: 'a', words: 'ok', by: 'Owner', scope: 's', outcome: 'bogus_enum' },
      { ask: 'a', words: 'ok', by: 'Owner', scope: 's', date: '2026-02-30' },
      { ask: 'x'.repeat(301), words: 'ok', by: 'Owner', scope: 's' },
      { ask: 'a', words: 'x'.repeat(2001), by: 'Owner', scope: 's' },
      { ask: 'a', words: 'ok', by: 'x'.repeat(121), scope: 's' },
      { ask: 'a', words: 'ok', by: 'Owner', scope: 'x'.repeat(301) },
    ];
    for (const bad of invalidInputs) {
      const built = buildRow(bad, branch);
      expect('code' in built && built.code).toBe('APPROVAL_RECORD_INVALID');
    }
    const badSchema = appendRows(loc, [{ schema_version: 2, id: 'a-000000000000' } as unknown as ApprovalRow], fx.env);
    expect('code' in badSchema && badSchema.code).toBe('APPROVAL_RECORD_INVALID');
    const badGate = fx.run('gstack-approvals', [
      'gate', '--finding', 'src/dual.ts:3:gate', '--gate-id', 'undefined', '--head', tip.head,
      '--reason', 'bad gate id', '--words', 'Do it', '--by', 'Release Owner', '--branch', branch,
    ]);
    expect(badGate.status).toBe(EXIT.usage);
    expect(String(badGate.stderr)).toContain('APPROVAL_RECORD_INVALID');
    expect(readRecord(loc).rows).toEqual([]);
  }, 60_000);

  test('same-day approve, reject and re-approve give distinct IDs; replay reports the active ID', () => {
    const branch = 'fix/p3-reapprove';
    const fx = makeFixture(branch);
    const tip = fx.commitFile('src/dual.ts', 'export const dual = 1;\n', 'seed dual');
    const addArgs = [
      'add', '--ask', 'Read-only verify at HEAD', '--words', 'Approve exact head', '--by', 'Captain Lead',
      '--scope', `read_only_review ${tip.head}`, '--date', '2026-12-22', '--branch', branch,
    ];
    const appr1 = fx.run('gstack-approvals', [...addArgs, '--outcome', 'approved']);
    expect(appr1.status, String(appr1.stderr)).toBe(0);
    const id1 = /^APPROVAL_RECORDED: (a-[0-9a-f]{12})/.exec(String(appr1.stdout))?.[1];
    expect(id1).toBeTruthy();
    expect(verifyReadOnlyHeadApproval(fx.dir, fx.env, branch, tip.head).ok).toBe(true);

    const rej = fx.run('gstack-approvals', [...addArgs, '--outcome', 'rejected']);
    expect(rej.status, String(rej.stderr)).toBe(0);
    const rejectedId = /^APPROVAL_RECORDED: (a-[0-9a-f]{12})/.exec(String(rej.stdout))?.[1];
    expect(rejectedId).toBeTruthy();
    expect(rejectedId).not.toBe(id1);
    expect(verifyReadOnlyHeadApproval(fx.dir, fx.env, branch, tip.head).ok).toBe(false);
    expect(readAuthorizedReadOnlyReview(fx.dir, fx.env, branch, tip.head)).toBeNull();

    const appr2 = fx.run('gstack-approvals', [...addArgs, '--outcome', 'approved']);
    expect(appr2.status, String(appr2.stderr)).toBe(0);
    expect(String(appr2.stdout)).not.toContain('(already present)');
    const id2 = /^APPROVAL_RECORDED: (a-[0-9a-f]{12})/.exec(String(appr2.stdout))?.[1];
    expect(id2).toBeTruthy();
    expect(id2).not.toBe(id1 ?? '');
    expect(id2).not.toBe(rejectedId);
    const ver2 = verifyReadOnlyHeadApproval(fx.dir, fx.env, branch, tip.head);
    expect(ver2.ok).toBe(true);
    if (ver2.ok) expect(ver2.id).toBe(id2!);
    expect(readAuthorizedReadOnlyReview(fx.dir, fx.env, branch, tip.head)?.id).toBe(id2);

    const appr3 = fx.run('gstack-approvals', [...addArgs, '--outcome', 'approved']);
    expect(appr3.status, String(appr3.stderr)).toBe(0);
    expect(String(appr3.stdout)).toContain(`APPROVAL_RECORDED: ${id2} (already present)`);
  }, 60_000);

  test('plan-record rejects rescope_successor & read_only_review rows (by a-id and r-id), and rejected rescope_successor with ship-hold task id never triggers false RejectedShipHold', () => {
    const predBranch = 'fix/p3-plan-pred';
    const succBranch = 'fix/p3-plan-succ';
    const taskId = 'ship-hold-task-99';
    const fx = makeFixture(predBranch);
    const { lastCommit: predTip } = seedMultiPassChurnPredecessor(fx, predBranch, { withStopCaptainRescope: true });
    fx.git('checkout', '-qb', succBranch, 'main');
    fx.commitFile('test/session-lock.repro.test.ts', 'test("r", () => {});\n', 'add repro');
    const succTip = fx.commitFile('src/session-lock.ts', 'export function acquireFencedLock(owner: string): number { return owner.length + 31; }\n', 'redesign');

    const rescopeAppr = fx.run('gstack-approvals', [
      'rescope-successor', '--task', taskId, '--from', predBranch, '--from-head', predTip.head,
      '--to', succBranch, '--to-head', succTip.head, '--scope-summary', 'Fenced lock redesign',
      '--reason', 'stop_captain_rescope: lock churn', '--words', 'Approved rescope', '--by', 'Captain Lead', '--branch', succBranch,
    ]);
    expect(rescopeAppr.status, String(rescopeAppr.stderr)).toBe(0);
    const rescopeId = /^APPROVAL_RECORDED: (a-[0-9a-f]{12})/.exec(String(rescopeAppr.stdout))?.[1]!;
    const roAppr = fx.run('gstack-approvals', [
      'add', '--ask', 'Read only verify', '--words', 'Approved read only', '--by', 'Captain Lead',
      '--scope', `read_only_review ${succTip.head}`, '--branch', succBranch,
    ]);
    expect(roAppr.status, String(roAppr.stderr)).toBe(0);
    const roId = /^APPROVAL_RECORDED: (a-[0-9a-f]{12})/.exec(String(roAppr.stdout))?.[1]!;

    for (const token of [rescopeId, planRecordId(rescopeId), roId, planRecordId(roId)]) {
      const decl = parsePlanLine(`Plan: approved: ${token}`);
      expect(decl?.kind).toBe('approved');
      const res = resolvePlan(decl!, { cwd: fx.dir, env: fx.env });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.failure.code).toBe('PLAN_UNRESOLVED');
    }

    // Rejected rescope_successor with taskId='ship-hold-task-99' must NOT trigger activeRejectedShipHolds
    const rescopeRej = fx.run('gstack-approvals', [
      'rescope-successor', '--task', taskId, '--from', predBranch, '--from-head', predTip.head,
      '--to', succBranch, '--to-head', succTip.head, '--scope-summary', 'Fenced lock redesign',
      '--reason', 'stop_captain_rescope: lock churn', '--words', 'Rejected rescope', '--by', 'Captain Lead',
      '--outcome', 'rejected', '--branch', succBranch,
    ]);
    expect(rescopeRej.status, String(rescopeRej.stderr)).toBe(0);
    const loc = locate({ cwd: fx.dir, env: fx.env, branch: succBranch });
    expect('code' in loc).toBe(false);
    if (!('code' in loc)) {
      const rawRows = fs.readFileSync(loc.file, 'utf8').trim().split('\n').map(l => JSON.parse(l) as ApprovalRow);
      expect(activeRejectedShipHolds(rawRows, () => true)).toEqual([]);
    }
  }, 60_000);

  test('disqualifies stop_captain_rescope combined with stop_churning, cost ceiling, or human receipt prose; malformed env does not brick rescope; stop_owner_hold clears cleanly; language-aware comment strip handles --, #, and apostrophes', () => {
    // 1. Disqualification matrix (targeted#2)
    expect(isPredecessorStopDisqualifyingForRescope({
      at: '2026-12-22T01:00:00Z', head: 'a'.repeat(40), tree: 'b'.repeat(40), source: 'cap-refusal',
      reason: 'convergence stopped (stop_captain_rescope; stop_churning)', rounds: 3, cap: 2, unresolved_blockers: [], evidence_paths: [],
    })).toBe(true);
    expect(isPredecessorStopDisqualifyingForRescope({
      at: '2026-12-22T01:00:00Z', head: 'a'.repeat(40), tree: 'b'.repeat(40), source: 'cap-refusal',
      reason: 'convergence stopped (stop_captain_rescope; stop_objective_cost_ceiling)', rounds: 3, cap: 2, unresolved_blockers: [], evidence_paths: [],
    })).toBe(true);
    expect(isPredecessorStopDisqualifyingForRescope({
      at: '2026-12-22T01:00:00Z', head: 'a'.repeat(40), tree: 'b'.repeat(40), source: 'stop',
      reason: 'stop_captain_rescope: owner halted due to architecture risk', rounds: 3, cap: 2, unresolved_blockers: [], evidence_paths: [],
    })).toBe(true);
    expect(isPredecessorStopDisqualifyingForRescope({
      at: '2026-12-22T01:00:00Z', head: 'a'.repeat(40), tree: 'b'.repeat(40), source: 'stop',
      reason: 'convergence stopped (stop_captain_rescope: closures_not_greater_than_new)', rounds: 3, cap: 2, unresolved_blockers: [], evidence_paths: [],
    })).toBe(false);

    // 2. Malformed env vars stay attempt-scoped + stop_owner_hold clears cleanly + --/# edits count as substantive
    const predBranch = 'fix/p3-hold-env-pred';
    const succBranch = 'fix/p3-hold-env-succ';
    const taskId = 'TASK-P3-HOLD-ENV';
    const fx = makeFixture(predBranch);
    const baseSrc = [
      'export class Lock {',
      '  #n = 1;',
      '  step(count: number, total: number, x: number): number {',
      '    const re = /[^\']/;',
      '    count--; total += x;',
      '    return this.#n + count + total + (re.test("a") ? 1 : 0);',
      '  }',
      '}',
      '',
    ].join('\n');
    fx.commitFile('src/session-lock.ts', baseSrc, 'seed operators');
    const { lastCommit: predTip } = seedMultiPassChurnPredecessor(fx, predBranch, { withStopCaptainRescope: true });
    fx.git('checkout', '-qb', succBranch, 'main');
    fx.commitFile('test/session-lock.repro.test.ts', 'test("r", () => {});\n', 'add repro');
    const subSrc = baseSrc.replace('#n = 1;', '#n = 2;').replace('total += x;', 'total += 2 * x;');
    const succTip = fx.commitFile('src/session-lock.ts', subSrc, 'substantive edit after -- and #');
    expect(recordTaskTestReceipt(fx.dir, fx.env, { taskId, base: 'main', id: 'rcpt-p3he-1', command: 'bun test test/session-lock.repro.test.ts', status: 'pass' }).ok).toBe(true);
    expect(fx.run('gstack-approvals', [
      'rescope-successor', '--task', taskId, '--from', predBranch, '--from-head', predTip.head,
      '--to', succBranch, '--to-head', succTip.head, '--scope-summary', 'Fenced lock redesign',
      '--reason', 'stop_captain_rescope: lock churn', '--words', 'Approved', '--by', 'Captain Lead', '--branch', succBranch,
    ]).status).toBe(0);
    const trRes = fx.run('gstack-review-continuity', [
      'transition', '--task', taskId, '--from', predBranch, '--from-head', predTip.head, '--to', succBranch, '--base', 'main',
      '--kind', 'rescope_successor', '--rejection-reason', 'stop_captain_rescope: lock churn',
      '--scope-summary', 'Fenced lock redesign', '--redesign-rationale', 'Fix decrement and private counter logic on lock',
      '--architectural-delta', 'Update Lock.#n and step arithmetic after decrement',
      '--reproducer', 'repro-1:test/session-lock.repro.test.ts:rcpt-p3he-1',
    ]);
    expect(trRes.status, String(trRes.stderr)).toBe(0);

    // 2a. Malformed GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS refuses without permanently bricking the branch
    const badEnvDisp = fx.run('gstack-review-dispatch', [
      'pass', '--pass', 'p1', '--base', 'main', '--out', path.join(fx.dir, '.tmp-bad-env'),
    ], { GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS: 'not-a-number' });
    expect(badEnvDisp.status).not.toBe(0);
    const badEnvOut = String(badEnvDisp.stdout) + String(badEnvDisp.stderr);
    expect(badEnvOut).toContain('invalid GSTACK_OBJECTIVE_MAX_ELAPSED_HOURS');
    expect(badEnvOut).not.toContain('stop_objective_elapsed_ceiling');

    // Fixing the env var immediately allows Round 1!
    const afterBadEnv = evaluateDispatchGate(fx.dir, fx.env, { kind: 'pass', base: 'main', nextStep: 'full' });
    expect(afterBadEnv?.allowed, String(afterBadEnv?.reason)).toBe(true);

    // 2b. Setting then clearing stop_owner_hold must treat hold as clearable and NOT deadlock Round 1
    expect(recordTaskHold(fx.dir, fx.env, { taskId, kind: 'stop_owner_hold', clear: false, reason: 'temporary pause', by: 'Owner' }).ok).toBe(true);
    const holdGate = evaluateDispatchGate(fx.dir, fx.env, { kind: 'pass', base: 'main', nextStep: 'full' });
    expect(holdGate?.allowed).toBe(false);
    expect(holdGate?.transientRefusal).toBe(true);
    expect(holdGate?.reason).toContain('stop_owner_hold active');
    expect(holdGate?.reason).not.toContain('stop_retroactive_unlock_forbidden');
    const holdPlan = fx.run('gstack-review-plan', ['--base', 'main', '--json']);
    const holdPlanObj = JSON.parse(String(holdPlan.stdout).split('\n').find(l => l.trim().startsWith('{')) || '{}');
    expect(holdPlanObj.next?.step).toBe('stop');
    expect(String(holdPlanObj.next?.reason ?? '')).toContain('stop_owner_hold active');
    const holdDisp = fx.run('gstack-review-dispatch', [
      'pass', '--pass', 'p1', '--base', 'main', '--out', path.join(fx.dir, '.tmp-hold-disp'),
    ]);
    expect(holdDisp.status).not.toBe(0);

    // Clear the hold -> Round 1 MUST now be allowed cleanly!
    expect(recordTaskHold(fx.dir, fx.env, { taskId, kind: 'stop_owner_hold', clear: true, reason: 'resumed', by: 'Owner' }).ok).toBe(true);
    const afterClearGate = evaluateDispatchGate(fx.dir, fx.env, { kind: 'pass', base: 'main', nextStep: 'full' });
    expect(afterClearGate?.allowed, String(afterClearGate?.reason)).toBe(true);

    // 2c. Negative control: comment-only edit AFTER an unclosed apostrophe inside a JS regex (/[^']/) is STILL rejected as cosmetic
    const succCosm = 'fix/p3-regex-cosm';
    fx.git('checkout', '-qb', succCosm, predTip.head);
    fx.commitFile('test/session-lock.repro.test.ts', 'test("r", () => {});\n', 'add repro');
    const predCurSrc = fs.readFileSync(path.join(fx.dir, 'src/session-lock.ts'), 'utf8');
    const cosmTip = fx.commitFile('src/session-lock.ts', predCurSrc + '// cosmetic comment after regex apostrophe\n', 'comment only after regex');
    expect(recordTaskTestReceipt(fx.dir, fx.env, { taskId, base: 'main', id: 'rcpt-p3c-1', command: 'bun test test/session-lock.repro.test.ts', status: 'pass' }).ok).toBe(true);
    expect(fx.run('gstack-approvals', [
      'rescope-successor', '--task', taskId, '--from', predBranch, '--from-head', predTip.head,
      '--to', succCosm, '--to-head', cosmTip.head, '--scope-summary', 'Fenced lock redesign',
      '--reason', 'stop_captain_rescope: lock churn', '--words', 'Approved', '--by', 'Captain Lead', '--branch', succCosm,
    ]).status).toBe(0);
    const cosmTr = fx.run('gstack-review-continuity', [
      'transition', '--task', taskId, '--from', predBranch, '--from-head', predTip.head, '--to', succCosm, '--base', 'main',
      '--kind', 'rescope_successor', '--rejection-reason', 'stop_captain_rescope: lock churn',
      '--scope-summary', 'Fenced lock redesign', '--redesign-rationale', 'Only added comment after regex',
      '--architectural-delta', 'No functional delta in session-lock.ts',
      '--reproducer', 'repro-1:test/session-lock.repro.test.ts:rcpt-p3c-1',
    ]);
    expect(cosmTr.status).toBe(EXIT.refused);
    expect(String(cosmTr.stderr)).toContain('rescope_cosmetic_only_on_failure_surface');
  }, 60_000);

  test('outside-repo rescope & read_only_review discover Drive-mirrored revocations across multiple project-user/captain dirs, fail closed on missing recorded_at, and capy-review-pass handles READ_ONLY_APPROVAL_MISSING + targeted cost cap', () => {
    const predBranch = 'fix/p3-drive-pred';
    const succBranch = 'fix/p3-drive-succ';
    const taskId = 'TASK-P3-DRIVE';
    const fx = makeFixture(predBranch);
    const { lastCommit: predTip } = seedMultiPassChurnPredecessor(fx, predBranch, { withStopCaptainRescope: true });
    fx.git('checkout', '-qb', succBranch, 'main');
    fx.commitFile('test/session-lock.repro.test.ts', 'test("r", () => {});\n', 'add repro');
    const succTip = fx.commitFile('src/session-lock.ts', 'export function acquireFencedLock(owner: string): number { return owner.length + 55; }\n', 'redesign');
    expect(recordTaskTestReceipt(fx.dir, fx.env, { taskId, base: 'main', id: 'rcpt-p3d-1', command: 'bun test test/session-lock.repro.test.ts', status: 'pass' }).ok).toBe(true);
    expect(fx.run('gstack-approvals', [
      'rescope-successor', '--task', taskId, '--from', predBranch, '--from-head', predTip.head,
      '--to', succBranch, '--to-head', succTip.head, '--scope-summary', 'Fenced lock redesign',
      '--reason', 'stop_captain_rescope: lock churn', '--words', 'Approved', '--by', 'Captain Lead', '--branch', succBranch,
    ]).status).toBe(0);
    expect(fx.run('gstack-review-continuity', [
      'transition', '--task', taskId, '--from', predBranch, '--from-head', predTip.head, '--to', succBranch, '--base', 'main',
      '--kind', 'rescope_successor', '--rejection-reason', 'stop_captain_rescope: lock churn',
      '--scope-summary', 'Fenced lock redesign', '--redesign-rationale', 'Fencing token lock redesign',
      '--architectural-delta', 'Replace lock in src/session-lock.ts',
      '--reproducer', 'repro-1:test/session-lock.repro.test.ts:rcpt-p3d-1',
    ]).status).toBe(0);
    expect(recordExactHeadApproval(fx.dir, fx.env, { taskId, scope: 'ship ok', by: 'Release Owner' }).ok).toBe(true);

    // Outside-repo check with TWO project-user-* dirs where second holds a Drive-mirrored rejection
    const slug = branchRoundsPath(fx.dir, fx.env, succBranch).slug;
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'p3-drive-home-'));
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p3-drive-out-'));
    tmpDirs.push(fakeHome, outDir);
    const pu1 = path.join(fakeHome, '.capy', 'drive', 'project-user-other-user', 'approvals', slug);
    const pu2 = path.join(fakeHome, '.capy', 'drive', 'project-user-repo-user', 'approvals', slug);
    fs.mkdirSync(pu1, { recursive: true });
    fs.mkdirSync(pu2, { recursive: true });
    const specRow = buildRescopeApprovalRowInput({
      task_id: taskId, slug, from_branch: predBranch, from_head: predTip.head, from_tree: predTip.tree,
      to_branch: succBranch, to_head: succTip.head, to_tree: succTip.tree,
      scope_summary: 'Fenced lock redesign', rejection_reason: 'stop_captain_rescope: lock churn',
    });
    const rejRow = buildRow({
      ask: specRow.ask, scope: specRow.scope, source: specRow.source,
      words: 'Revoked via Drive mirror', by: 'Captain Lead', outcome: 'rejected',
    }, succBranch, new Date(Date.now() + 60_000));
    expect('code' in rejRow).toBe(false);
    if (!('code' in rejRow)) {
      fs.writeFileSync(path.join(pu2, `${branchKey(succBranch)}.jsonl`), JSON.stringify({ ...rejRow, digest: specRow.digest }) + '\n');
    }
    const driveEnv = { ...fx.env, HOME: fakeHome, GSTACK_CAPY: '1', GSTACK_PROJECT_SLUG: slug };
    const blockedOutside = checkOutsideRepoHoldsAndStops(outDir, driveEnv, { branch: succBranch, head: succTip.head, tree: succTip.tree });
    expect(blockedOutside.blocked).toBe(true);
    if (blockedOutside.blocked) expect(blockedOutside.reason).toContain('rescope_approval_rejected');

    // Missing recorded_at string in approval row fails closed cleanly (no uncaught TypeError)
    const corruptBranch = 'fix/p3-missing-ts';
    fx.git('checkout', '-qb', corruptBranch, 'main');
    const cTip = fx.commitFile('src/c.ts', 'export const c = 1;\n', 'seed c');
    const cLoc = locate({ cwd: fx.dir, env: fx.env, branch: corruptBranch });
    expect('code' in cLoc).toBe(false);
    if (!('code' in cLoc)) {
      fs.mkdirSync(path.dirname(cLoc.file), { recursive: true });
      fs.writeFileSync(cLoc.file, JSON.stringify({ schema_version: 1, id: 'a-111111111111', branch: corruptBranch, scope: `read_only_review ${cTip.head}`, outcome: 'approved', by: 'Owner', words: 'ok' }) + '\n');
      const vCorrupt = verifyReadOnlyHeadApproval(fx.dir, fx.env, corruptBranch, cTip.head);
      expect(vCorrupt.ok).toBe(false);
      if (!vCorrupt.ok) expect(vCorrupt.code).toBe('APPROVAL_RECORD_UNAVAILABLE');
    }

    // Verify lib/capy-review-pass.js source contracts (targeted#1 + red-team#5)
    const passSrc = fs.readFileSync(path.join(ROOT, 'lib/capy-review-pass.js'), 'utf8');
    expect(passSrc).toContain('READ_ONLY_APPROVAL_MISSING): /');
    expect(passSrc).toContain("code: 'READ_ONLY_APPROVAL_MISSING', transient: true");
    expect(passSrc).not.toContain("mfObj.next === 'audit' || mfObj.next === 'targeted'");
  }, 60_000);
});
