/**
 * Branch review rounds are counted correctly and their records survive restarts, retries, fresh
 * runs and fresh checkouts; evidence stays bound to the exact revision and open blockers fail closed.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { readBranchRoundSummary } from '../lib/branch-review-rounds';
import { CHECK_IDS } from '../lib/pregate/index';
import { ready, type QueueContext } from '../lib/ship-queue';
import { host, runPass } from './helpers/review-pass-harness';
import { withRecordedReview } from './helpers/recorded-review-fixture';

const ROOT = path.resolve(import.meta.dir, '..');
const BIN = (name: string) => path.join(ROOT, 'bin', name);

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

interface Fixture {
  bare: string;
  dir: string;
  state: string;
  env: NodeJS.ProcessEnv;
  git: (...args: string[]) => string;
  run: (binName: string, args: string[], extraEnv?: Record<string, string>) => ReturnType<typeof spawnSync>;
  commitFile: (rel: string, content: string, msg: string) => { head: string; tree: string };
  logReview: (row: Record<string, unknown>, skill?: string) => void;
  head: () => string;
  tree: () => string;
  mergeBase: () => string;
}

function makeFixture(branch = 'feat-cap'): Fixture {
  const bare = mkTmp('br-cap-bare-');
  const dir = mkTmp('br-cap-repo-');
  const state = mkTmp('br-cap-state-');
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
  fs.writeFileSync(path.join(dir, 'README.md'), '# test repo\n');
  runGit(dir, ['add', '.']);
  runGit(dir, ['commit', '-qm', 'initial base']);
  runGit(dir, ['push', '-q', '-u', 'origin', 'main']);
  runGit(dir, ['checkout', '-qb', branch]);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'a.ts'), 'export function value(): number {\n  return 1;\n}\n');
  runGit(dir, ['add', '.']);
  runGit(dir, ['commit', '-qm', 'feat: initial implementation']);

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: path.join(ROOT, 'bin') + path.delimiter + (process.env.PATH ?? ''),
    GSTACK_STATE_ROOT: state,
    GSTACK_APPROVALS_MIRROR: '0',
    GSTACK_CAPY: '',
  };
  const run = (binName: string, args: string[], extraEnv: Record<string, string> = {}) => {
    return withRecordedReview({ env }, binName, args, extraEnv, dir, () => spawnSync(BIN(binName), args, { cwd: dir, encoding: 'utf8', timeout: 60_000, env: { ...env, ...extraEnv } }));
  };
  const git = (...args: string[]) => runGit(dir, args);
  const head = () => git('rev-parse', 'HEAD').toLowerCase();
  const tree = () => git('rev-parse', 'HEAD^{tree}').toLowerCase();
  const mergeBase = () => git('merge-base', 'main', 'HEAD').toLowerCase();
  const commitFile = (rel: string, content: string, msg: string) => {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    git('add', rel);
    git('commit', '-qm', msg);
    return { head: head(), tree: tree() };
  };
  const logReview = (row: Record<string, unknown>, skill = 'review') => {
    const start = run('gstack-review-log', ['--start', skill]);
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
  return { bare, dir, state, env, git, run, commitFile, logReview, head, tree, mergeBase };
}

function countManifests(dir: string): number {
  if (!fs.existsSync(dir)) return 0;
  let total = 0;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) total += countManifests(full);
    else if (ent.name === 'pass-manifest.json') total++;
  }
  return total;
}

describe('branch review round counting and record retention', () => {
  test('4b: exact-revision evidence is preserved on identical HEAD+tree and invalidated on tree edit without resetting rounds', () => {
    const f = makeFixture('feat-evidence-bind');
    const runsRoot = mkTmp('br-cap-ev-');

    const p1Out = path.join(runsRoot, 'p1');
    expect(f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', p1Out, '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(0);
    f.logReview({
      pass: 1,
      review_scope: 'frozen',
      converged: false,
      status: 'issues_found',
      issues_found: 1,
      critical: 1,
      findings: [{ fingerprint: 'src/a.ts:2:correctness', severity: 'CRITICAL', action: 'fixed', blocking: true }],
    });

    const rev1 = f.head();
    const rev2 = f.commitFile('src/a.ts', 'export function value(): number {\n  return 42;\n}\n', 'fix: address round 1');

    const p2Out = path.join(runsRoot, 'p2');
    expect(f.run('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', p2Out, '--pass', 'p2', '--',
      '--gate-tagged', '0', '--pass', '1', '--last', 'full', '--fixed-blocking', '--range-base', rev1,
    ]).status).toBe(0);
    f.logReview({ pass: 2, review_scope: 'frozen', converged: true, status: 'clean', issues_found: 0, findings: [] });

    // On exact identical (rev2.head, rev2.tree), evidence is valid and preserved.
    const sClean = readBranchRoundSummary(f.dir, f.env)!;
    expect(sClean.rounds).toBe(2);
    expect(sClean.evidence.valid).toBe(true);
    expect(sClean.evidence.head).toBe(rev2.head);
    expect(sClean.evidence.tree).toBe(rev2.tree);
    expect(sClean.evidence.invalidated_by_tree_change).toBe(false);
    expect(sClean.preserved_evidence).toContain(path.join(fs.realpathSync(p2Out), 'pass-manifest.json'));

    const donePlan = f.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--pass', '2', '--last', 'full']);
    expect(donePlan.status).toBe(0);
    expect(String(donePlan.stdout)).toMatch(/^NEXT: done /m);
    expect(String(donePlan.stdout)).toContain(`REVIEW_EVIDENCE: valid head=${rev2.head} tree=${rev2.tree}`);

    // Another review on the same clean tree starts no reader: the evidence is reused.
    const redundant = f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(runsRoot, 'p3'), '--pass', 'p3', '--', '--gate-tagged', '0']);
    expect(redundant.status, String(redundant.stderr)).toBe(0);
    expect(String(redundant.stdout)).toContain('PASS: none');
    expect(fs.existsSync(path.join(runsRoot, 'p3'))).toBe(false);

    // Uncommitted working-tree edit invalidates clean credit WITHOUT resetting round count.
    fs.writeFileSync(path.join(f.dir, 'src', 'a.ts'), 'export function value(): number {\n  return 99;\n}\n');
    const sDirty = readBranchRoundSummary(f.dir, f.env)!;
    expect(sDirty.rounds).toBe(2);
    expect(sDirty.evidence.valid).toBe(false);
    expect(sDirty.evidence.dirty).toBe(true);
    expect(sDirty.evidence.invalidated_by_tree_change).toBe(true);
    expect(fs.existsSync(path.join(p2Out, 'pass-manifest.json'))).toBe(true);

    // Committing the edit moves HEAD and HEAD^{tree}: clean credit stays invalid, round count stays 2, and Round 3 starts.
    const rev3 = f.commitFile('src/a.ts', 'export function value(): number {\n  return 99;\n}\n', 'feat: edit after clean pass');
    const sMoved = readBranchRoundSummary(f.dir, f.env)!;
    expect(sMoved.rounds).toBe(2);
    expect(sMoved.evidence.valid).toBe(false);
    expect(sMoved.evidence.head).toBe(rev3.head);
    expect(sMoved.evidence.tree).toBe(rev3.tree);
    expect(sMoved.evidence.reviewed_head).toBe(rev2.head);
    expect(sMoved.evidence.reviewed_tree).toBe(rev2.tree);
    expect(sMoved.evidence.invalidated_by_tree_change).toBe(true);

    const round3 = f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(runsRoot, 'p3b'), '--pass', 'p3b', '--', '--gate-tagged', '0']);
    expect(round3.status, String(round3.stderr)).toBe(0);
    expect(String(round3.stdout)).toContain('REVIEW_EVIDENCE: invalidated');
    expect(readBranchRoundSummary(f.dir, f.env)!.rounds).toBe(3);
  }, 120_000);

  test('4d: 1- and 2-round pre-PR flows, crash retries, cyber_policy retries, and separate branches work normally', () => {
    const f = makeFixture('feat-legit-a');
    const runsRoot = mkTmp('br-cap-legit-');

    // Legitimate Round 1.
    const p1Out = path.join(runsRoot, 'p1');
    expect(f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', p1Out, '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(0);
    // Resuming the same manifest does not add a round.
    expect(f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', p1Out, '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(0);
    expect(readBranchRoundSummary(f.dir, f.env)!.rounds).toBe(1);
    f.logReview({
      pass: 1, review_scope: 'frozen', converged: false, status: 'issues_found', issues_found: 1, critical: 1,
      findings: [{ fingerprint: 'src/a.ts:2:correctness', severity: 'CRITICAL', action: 'fixed', blocking: true }],
    });

    const rev1 = f.head();
    f.commitFile('src/a.ts', 'export function value(): number {\n  return 10;\n}\n', 'fix: round 1');

    // Legitimate Round 2 starts, then a reader crashes (marked failed).
    const p2Out = path.join(runsRoot, 'p2');
    const p2 = f.run('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', p2Out, '--pass', 'p2', '--',
      '--gate-tagged', '0', '--pass', '1', '--last', 'full', '--fixed-blocking', '--range-base', rev1,
    ]);
    expect(p2.status, String(p2.stderr)).toBe(0);
    const p2Manifest = path.join(p2Out, 'pass-manifest.json');
    const p2Obj = JSON.parse(fs.readFileSync(p2Manifest, 'utf8'));
    expect(f.run('gstack-review-dispatch', ['stage', '--manifest', p2Manifest, '--stage', 'red-team']).status).toBe(0);
    const redTeam = p2Obj.readers.find((r: any) => r.stage === 'red-team');
    expect(redTeam).toBeDefined();
    expect(f.run('gstack-review-dispatch', ['mark', '--manifest', p2Manifest, '--reader', redTeam.reader, '--state', 'intent']).status).toBe(0);
    expect(f.run('gstack-review-dispatch', ['mark', '--manifest', p2Manifest, '--reader', redTeam.reader, '--state', 'created', '--path', '1']).status).toBe(0);
    expect(f.run('gstack-review-dispatch', ['mark', '--manifest', p2Manifest, '--reader', redTeam.reader, '--state', 'failed', '--error', 'worker crash']).status).toBe(0);

    // Same-round crash recovery on exact same (head, tree) supersedes failed p2 without adding a round.
    const p2RetryOut = path.join(runsRoot, 'p2-retry');
    const p2Retry = f.run('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', p2RetryOut, '--pass', 'p2r', '--',
      '--gate-tagged', '0', '--pass', '1', '--last', 'full', '--fixed-blocking', '--range-base', rev1,
    ]);
    expect(p2Retry.status, String(p2Retry.stdout) + String(p2Retry.stderr)).toBe(0);
    expect(String(p2Retry.stdout)).toContain('ROUND_RETRY:');
    expect(readBranchRoundSummary(f.dir, f.env)!.rounds).toBe(2);

    // A cyber_policy retry inside Round 2's voices stage succeeds without adding a round.
    const retryManifest = path.join(p2RetryOut, 'pass-manifest.json');
    const rm = JSON.parse(fs.readFileSync(retryManifest, 'utf8'));
    if (rm.readers.some((r: any) => r.role === 'outside-voice')) {
      const errFile = path.join(runsRoot, 'cyber.txt');
      fs.writeFileSync(errFile, 'Your request was rejected due to cyber_policy restrictions.\n');
      const retryRes = f.run('gstack-review-dispatch', ['retry', '--manifest', retryManifest, '--reader', 'outside-voice', '--error-file', errFile]);
      expect(retryRes.status, String(retryRes.stderr)).toBe(0);
      expect(String(retryRes.stdout)).toContain('RETRY: reader=outside-voice/opus-read-only');
      const stageVoices = f.run('gstack-review-dispatch', ['stage', '--manifest', retryManifest, '--stage', 'voices']);
      expect(stageVoices.status, String(stageVoices.stderr)).toBe(0);
      expect(readBranchRoundSummary(f.dir, f.env)!.rounds).toBe(2);
    }

    // Complete Round 2 cleanly; another pass on the same code starts no reader.
    f.logReview({ pass: 2, review_scope: 'frozen', converged: true, status: 'clean', issues_found: 0, findings: [] });
    f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(runsRoot, 'p3-same'), '--pass', 'p3', '--', '--gate-tagged', '0']);

    // Prove real invocation count on feat-legit-a: 2 rounds counted (1 superseded crash attempt), 0 round-3 manifests.
    const branchASummary = readBranchRoundSummary(f.dir, f.env)!;
    expect(branchASummary.rounds).toBe(2);
    expect(branchASummary.records[1]?.superseded_attempts?.length).toBe(1);
    expect(fs.existsSync(path.join(runsRoot, 'p3-same'))).toBe(false);

    // Branch isolation: separate branch feat-legit-b starts at 0 rounds and dispatches Round 1 normally.
    f.git('checkout', '-qb', 'feat-legit-b', 'main');
    f.commitFile('src/b.ts', 'export const b = 1;\n', 'feat: separate branch');
    expect(readBranchRoundSummary(f.dir, f.env)!.rounds).toBe(0);
    const branchBPass = f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(runsRoot, 'b-p1'), '--pass', 'p1', '--', '--gate-tagged', '0']);
    expect(branchBPass.status, String(branchBPass.stderr)).toBe(0);
    expect(readBranchRoundSummary(f.dir, f.env)!.rounds).toBe(1);
  }, 120_000);

  test('4f: historical finished branch row with same-tree adversarial rows and 4 outputs counts 1 (not 0/3/4) with no fresh-head credit', () => {
    const f = makeFixture('feat-historical-finished');
    const runsRoot = mkTmp('br-cap-hist-');
    const h1 = f.head();
    const t1 = f.tree();

    // Populate historical pre-upgrade finished pass 1 on H1/T1:
    // 1 finished skill=review row (no run ID) + 2 same-tree adversarial-review rows with issues_found + 4 outputs in --out.
    const initial = readBranchRoundSummary(f.dir, f.env)!;
    fs.mkdirSync(path.dirname(initial.review_log), { recursive: true });
    const histRows = [
      {
        skill: 'review', via: 'ship', pass: 1, completed: true, converged: true, status: 'clean',
        issues_found: 0, critical: 0, informational: 0, findings: [],
        review_binding: { state: 'verified', start_wtree: t1, end_wtree: t1 },
        commit: h1.slice(0, 7), commit_full: h1, tree: t1, wtree: t1, timestamp: '2026-12-13T18:00:00.000Z',
      },
      {
        skill: 'adversarial-review', via: 'ship', status: 'issues_found', issues_found: 2, critical: 1, informational: 1,
        findings: [{ fingerprint: 'src/a.ts:1:issue-1', severity: 'CRITICAL', action: 'open', blocking: true }],
        commit: h1.slice(0, 7), commit_full: h1, tree: t1, wtree: t1, timestamp: '2026-12-13T18:01:00.000Z',
      },
      {
        skill: 'adversarial-review', via: 'ship', status: 'issues_found', issues_found: 2, critical: 1, informational: 1,
        findings: [{ fingerprint: 'src/a.ts:1:issue-2', severity: 'CRITICAL', action: 'open', blocking: true }],
        commit: h1.slice(0, 7), commit_full: h1, tree: t1, wtree: t1, timestamp: '2026-12-13T18:02:00.000Z',
      },
    ];
    fs.writeFileSync(initial.review_log, histRows.map(r => JSON.stringify(r)).join('\n') + '\n');
    const p1Out = path.join(runsRoot, 'p1');
    fs.mkdirSync(p1Out, { recursive: true });
    fs.writeFileSync(path.join(p1Out, 'review-ledger.jsonl'), [1, 2, 3, 4].map(i => JSON.stringify({ event: 'output', reader: `r${i}` })).join('\n') + '\n');

    // At H1 itself: counts 1 (not 0, 3, or 4), zero unconsumed starts, open adversarial blockers prevent false clean credit.
    const atH1 = readBranchRoundSummary(f.dir, f.env)!;
    expect(atH1.rounds).toBe(1);
    expect(atH1.full).toBe(1);
    expect(atH1.unconsumed_starts).toEqual([]);
    expect(atH1.evidence.valid).toBe(false);
    expect(atH1.unresolved_blockers).toEqual(['src/a.ts:1:issue-1', 'src/a.ts:1:issue-2']);

    // Advance to fresh head H2/T2: still counts 1 (not 0/3/4), zero fresh-head credit, plans round 2.
    const rev2 = f.commitFile('src/a.ts', 'export function value(): number {\n  return 42;\n}\n', 'fix: newer head');
    const atH2 = readBranchRoundSummary(f.dir, f.env)!;
    expect(atH2.rounds).toBe(1);
    expect(atH2.full).toBe(1);
    expect(atH2.unconsumed_starts).toEqual([]);
    expect(atH2.evidence.valid).toBe(false);
    expect(atH2.evidence.invalidated_by_tree_change).toBe(true);
    expect(atH2.evidence.head).toBe(rev2.head);
    expect(atH2.evidence.tree).toBe(rev2.tree);
    expect(atH2.evidence.reviewed_head).toBe(h1);
    expect(atH2.evidence.reviewed_tree).toBe(t1);

    const planH2 = f.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0']);
    expect(planH2.status, String(planH2.stderr)).toBe(0);
    expect(String(planH2.stdout)).toContain('pr_rounds=1');
    expect(String(planH2.stdout)).toContain('REVIEW_EVIDENCE: invalidated');

    // Read-only calls on a fresh empty state root write zero slug-cache or repo-identity files into HOME/.gstack or stateRoot.
    const emptyState = mkTmp('br-cap-readonly-');
    const emptyHome = mkTmp('br-cap-ro-home-');
    const roEnv = { ...f.env, GSTACK_STATE_ROOT: emptyState, HOME: emptyHome };
    const roSummary = readBranchRoundSummary(f.dir, roEnv)!;
    expect(roSummary.rounds).toBe(0);
    expect(fs.readdirSync(emptyState)).toEqual([]);
    expect(fs.existsSync(path.join(emptyHome, '.gstack'))).toBe(false);
    const roPlan = f.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0'], { GSTACK_STATE_ROOT: emptyState, HOME: emptyHome });
    expect(roPlan.status, String(roPlan.stderr)).toBe(0);
    expect(fs.readdirSync(emptyState)).toEqual([]);
    expect(fs.existsSync(path.join(emptyHome, '.gstack'))).toBe(false);

    // A forged voices_only manifest cannot bypass an unconsumed review start token.
    const revStart = f.run('gstack-review-log', ['--start', 'review']);
    expect(revStart.status, String(revStart.stderr)).toBe(0);
    const revTok = String(revStart.stdout).trim();
    const forgedVoicesOut = path.join(runsRoot, 'forged-voices');
    fs.mkdirSync(forgedVoicesOut, { recursive: true });
    const forgedVoicesManifest = path.join(forgedVoicesOut, 'pass-manifest.json');
    fs.writeFileSync(forgedVoicesManifest, JSON.stringify({
      version: 1, pass: 'v1', base: 'main', root: f.dir, out: forgedVoicesOut,
      ledger: path.join(forgedVoicesOut, 'review-ledger.jsonl'),
      diff_base: f.mergeBase(), voices_only: true, log_starts: { 'voices:review': revTok }, readers: [],
    }));
    const forgedVoicesStage = f.run('gstack-review-dispatch', ['stage', '--manifest', forgedVoicesManifest, '--stage', 'voices']);
    expect(forgedVoicesStage.status).toBe(3);
    expect(String(forgedVoicesStage.stdout)).toContain('AMBIGUOUS_REVIEW_START:');
  }, 120_000);

  test('4g: one incomplete retry on the exact revision is free, and a later retry or an edit after a failed pass counts as a round', () => {
    const f = makeFixture('feat-retry-bounds');
    const runsRoot = mkTmp('br-cap-bounds-');

    // Round 1 completes.
    expect(f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(runsRoot, 'p1'), '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(0);
    f.logReview({ pass: 1, review_scope: 'frozen', converged: false, status: 'issues_found', issues_found: 1, critical: 1, findings: [{ fingerprint: 'src/a.ts:1:bug', severity: 'CRITICAL', action: 'fixed', blocking: true }] });
    const rev1 = f.head();
    f.commitFile('src/a.ts', 'export function value(): number {\n  return 20;\n}\n', 'fix: r1');

    // Round 2 starts, then its red team fails.
    const p2Out = path.join(runsRoot, 'p2');
    expect(f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', p2Out, '--pass', 'p2', '--', '--gate-tagged', '0', '--pass', '1', '--last', 'full', '--fixed-blocking', '--range-base', rev1]).status).toBe(0);
    const failRedTeam = (outDir: string) => {
      const mf = path.join(outDir, 'pass-manifest.json');
      const m = JSON.parse(fs.readFileSync(mf, 'utf8'));
      expect(f.run('gstack-review-dispatch', ['stage', '--manifest', mf, '--stage', 'red-team']).status).toBe(0);
      const redTeam = m.readers.find((r: any) => r.stage === 'red-team');
      expect(redTeam).toBeDefined();
      expect(f.run('gstack-review-dispatch', ['mark', '--manifest', mf, '--reader', redTeam.reader, '--state', 'intent']).status).toBe(0);
      expect(f.run('gstack-review-dispatch', ['mark', '--manifest', mf, '--reader', redTeam.reader, '--state', 'created', '--path', '1']).status).toBe(0);
      expect(f.run('gstack-review-dispatch', ['mark', '--manifest', mf, '--reader', redTeam.reader, '--state', 'failed', '--error', 'crash']).status).toBe(0);
    };
    failRedTeam(p2Out);

    // First retry on the exact same revision is admitted (ROUND_RETRY).
    const p2r1Out = path.join(runsRoot, 'p2-retry-1');
    const r1 = f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', p2r1Out, '--pass', 'p2r1', '--', '--gate-tagged', '0', '--pass', '1', '--last', 'full', '--fixed-blocking', '--range-base', rev1]);
    expect(r1.status, String(r1.stdout) + String(r1.stderr)).toBe(0);
    expect(String(r1.stdout)).toContain('ROUND_RETRY:');

    // If that retry ALSO fails, the free retry is spent: a 2nd retry starts and counts as a round.
    failRedTeam(p2r1Out);
    expect(readBranchRoundSummary(f.dir, f.env)!.rounds).toBe(2);
    const r2 = f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(runsRoot, 'p2-retry-2'), '--pass', 'p2r2', '--', '--gate-tagged', '0', '--pass', '1', '--last', 'full', '--fixed-blocking', '--range-base', rev1]);
    expect(r2.status, String(r2.stderr)).toBe(0);
    expect(String(r2.stdout)).not.toContain('ROUND_RETRY:');
    expect(readBranchRoundSummary(f.dir, f.env)!.rounds).toBe(3);

    // Separate branch: failing Round 2 then committing a new edit counts failed Round 2, and the next pass is Round 3.
    f.git('checkout', '-qb', 'feat-fail-then-edit', 'main');
    f.commitFile('src/e.ts', 'export const e = 1;\n', 'feat: e1');
    expect(f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(runsRoot, 'e-p1'), '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(0);
    f.logReview({ pass: 1, review_scope: 'frozen', converged: false, status: 'issues_found', issues_found: 1, critical: 1, findings: [{ fingerprint: 'src/e.ts:1:bug', severity: 'CRITICAL', action: 'fixed', blocking: true }] });
    const eRev1 = f.head();
    f.commitFile('src/e.ts', 'export const e = 2;\n', 'fix: e2');
    const eP2Out = path.join(runsRoot, 'e-p2');
    expect(f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', eP2Out, '--pass', 'p2', '--', '--gate-tagged', '0', '--pass', '1', '--last', 'full', '--fixed-blocking', '--range-base', eRev1]).status).toBe(0);
    failRedTeam(eP2Out);
    // Commit a small edit instead of retrying on the same revision -> failed Round 2 now counts.
    f.commitFile('src/e.ts', 'export const e = 3;\n', 'chore: tweak after fail');
    expect(readBranchRoundSummary(f.dir, f.env)!.rounds).toBe(2);
    const eP3 = f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(runsRoot, 'e-p3'), '--pass', 'p3', '--', '--gate-tagged', '0']);
    expect(eP3.status, String(eP3.stderr)).toBe(0);
    expect(readBranchRoundSummary(f.dir, f.env)!.rounds).toBe(3);

    // Separate branch after 2 rounds: a post-loop docs-only money claim stops with no reader and no extra round until the owner rules the edit.
    f.git('checkout', '-qb', 'feat-docs-claim-at-cap', 'main');
    f.commitFile('lib/billing.ts', 'export function charge(cents: number) { return cents * 100; }\n', 'feat: billing');
    f.logReview({ pass: 1, status: 'issues_found', converged: false, issues_found: 1, critical: 1, findings: [{ fingerprint: 'lib/billing.ts:1:money', severity: 'CRITICAL', action: 'fixed', blocking: true }] });
    f.commitFile('lib/billing.ts', 'export function charge(cents: number) { return cents; }\n', 'fix: billing');
    const cleanHead = f.head();
    f.logReview({ pass: 2, status: 'clean', converged: true, issues_found: 0, findings: [] });
    f.commitFile('docs/billing.md', '# Billing\n\ncharge() now caps spend at $30 per run.\n', 'docs: clarify billing cap');
    const planArgs = ['--gate-tagged', '0', '--pass', '2', '--last', 'full', '--range-base', cleanHead];
    const planT = f.run('gstack-review-plan', ['--base', 'main', ...planArgs]);
    expect(planT.status, String(planT.stdout)).toBe(3);
    expect(String(planT.stderr)).toContain('commits after the reviewed head would ship with no reviewer');
    const tOut = path.join(runsRoot, 'docs-claim-at-cap');
    const passT = f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', tOut, '--pass', 't1', '--', ...planArgs]);
    expect(passT.status).not.toBe(0);
    expect(fs.existsSync(path.join(tOut, 'pass-manifest.json'))).toBe(false);
    const rule = f.run('gstack-approvals', ['rule', '--finding', 'edit:docs/billing.md', '--head', f.head(), '--reason', 'docs claim checked', '--by', 'Project Owner', '--words', 'approve edit:docs/billing.md to ship as a note']);
    expect(rule.status, String(rule.stderr)).toBe(0);
    const ruled = f.run('gstack-review-plan', ['--base', 'main', ...planArgs]);
    expect(ruled.status, String(ruled.stderr)).toBe(0);
    expect(String(ruled.stdout)).toMatch(/^NEXT: done /m);
    const afterT = readBranchRoundSummary(f.dir, f.env)!;
    expect(afterT.rounds).toBe(2);
    expect(afterT.stops).toEqual([]);
  }, 180_000);

  test('4h: incomplete review rows never earn clean credit, ruling the blockers of a recorded refusal unblocks receipt/queue, and multi-head receipt writes do not double-count rounds', () => {
    const f = makeFixture('feat-round1-fixes');
    const runsRoot = mkTmp('br-cap-r1-');

    // 1. Unavailable/incomplete or unverified-binding review-log rows with 0 open findings NEVER earn clean credit.
    f.logReview({ pass: 1, review_scope: 'frozen', completed: false, converged: false, status: 'unavailable', issues_found: 0, critical: 0, findings: [] });
    const afterUnavail = readBranchRoundSummary(f.dir, f.env)!;
    expect(afterUnavail.rounds).toBe(1);
    expect(afterUnavail.records[0]?.status).toBe('stopped');
    expect(afterUnavail.evidence.valid).toBe(false);
    f.git('checkout', '-qb', 'feat-unverified-binding', 'main');
    f.commitFile('src/u.ts', 'export const u = 1;\n', 'feat: u1');
    // Tokenless completed via:ship review write fails closed with REVIEW_FINISH_TOKEN_MISSING (zero uncaptured row written).
    const payloadUnver = JSON.stringify({ skill: 'review', timestamp: new Date().toISOString(), via: 'ship', pass: 1, review_scope: 'frozen', completed: true, converged: true, status: 'clean', issues_found: 0, critical: 0, informational: 0, findings: [] });
    const tokenlessLog = f.run('gstack-review-log', [payloadUnver]);
    expect(tokenlessLog.status).toBe(1);
    expect(String(tokenlessLog.stderr)).toContain('REVIEW_FINISH_TOKEN_MISSING');
    expect(readBranchRoundSummary(f.dir, f.env)!.rounds).toBe(0);
    // Defense-in-depth: an unresolvable --finish UUID still writes an uncaptured binding that never earns clean credit.
    const unboundLog = f.run('gstack-review-log', ['--finish', '00000000-0000-4000-8000-000000000000', payloadUnver]);
    expect(unboundLog.status, String(unboundLog.stderr)).toBe(0);
    const afterUnver = readBranchRoundSummary(f.dir, f.env)!;
    expect(afterUnver.records[0]?.status).toBe('stopped');
    expect(afterUnver.evidence.valid).toBe(false);

    // Round 2 finding: a --finish-verified row that omits completed/converged or status fails closed (never clean credit).
    f.git('checkout', '-qb', 'feat-missing-flags', 'main');
    f.commitFile('src/m.ts', 'export const m = 1;\n', 'feat: m1');
    const stMiss = f.run('gstack-review-log', ['--start', 'review']);
    expect(stMiss.status).toBe(0);
    const finMiss = f.run('gstack-review-log', [JSON.stringify({ skill: 'review', timestamp: new Date().toISOString(), via: 'ship', pass: 1, review_scope: 'frozen', status: 'clean', issues_found: 0, findings: [] }), '--finish', String(stMiss.stdout).trim()]);
    expect(finMiss.status, String(finMiss.stderr)).toBe(0);
    const afterMiss = readBranchRoundSummary(f.dir, f.env)!;
    expect(afterMiss.rounds).toBe(1);
    expect(afterMiss.records[0]?.status).toBe('stopped');
    expect(afterMiss.evidence.valid).toBe(false);

    // 2. Multi-head 1-pass + stamp commit receipt write does not double-count into 2 rounds.
    f.git('checkout', '-qb', 'feat-receipt-count', 'main');
    f.commitFile('src/r.ts', 'export const r = 1;\n', 'feat: r1');
    expect(f.run('gstack-ship-preflight', ['--base', 'main', '--run', 'rc-run-1']).status).toBe(0);
    expect(f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(runsRoot, 'rc-p1'), '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(0);
    f.logReview({ pass: 1, review_scope: 'frozen', completed: true, converged: true, status: 'clean', issues_found: 0, findings: [] });
    f.commitFile('docs/note.md', '# Note\n', 'chore: stamp');
    const body1 = path.join(runsRoot, 'body-rc1.md');
    fs.writeFileSync(body1, '## Summary\n\nOne-pass change.\n');
    expect(f.run('gstack-ship-receipt', [
      'write', '--pr', '88', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended',
      '--run', 'rc-run-1', '--review-loop', JSON.stringify({ passes: 1, blocking_found: 0, deferred: 0, rounds: 1, open: [] }),
      '--body', body1,
    ]).status).toBe(0);
    expect(readBranchRoundSummary(f.dir, f.env)!.rounds).toBe(1);

    // 3. Round 2 with open blocker -> another dispatch at the same commit records a refusal -> owner rules every blocker -> receipt write/verify unblock.
    const f3 = makeFixture('feat-cap-refusal-ruled');
    f3.commitFile('src/k.ts', 'export const k = 1;\n', 'feat: k1');
    expect(f3.run('gstack-ship-preflight', ['--base', 'main', '--run', 'cr-run-1']).status).toBe(0);
    expect(f3.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(runsRoot, 'cr-p1'), '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(0);
    f3.logReview({ pass: 1, review_scope: 'frozen', completed: true, converged: false, status: 'issues_found', issues_found: 1, critical: 1, findings: [{ fingerprint: 'src/k.ts:1:bug', severity: 'CRITICAL', action: 'fixed', blocking: true }] });
    const kRev1 = f3.head();
    const kRev2 = f3.commitFile('src/k.ts', 'export const k = 2;\n', 'fix: k2');
    expect(f3.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(runsRoot, 'cr-p2'), '--pass', 'p2', '--', '--gate-tagged', '0', '--pass', '1', '--last', 'full', '--fixed-blocking', '--range-base', kRev1]).status).toBe(0);
    f3.logReview({ pass: 2, review_scope: 'frozen', completed: true, converged: false, status: 'issues_found', issues_found: 1, critical: 1, findings: [{ fingerprint: 'src/k.ts:1:bug', severity: 'CRITICAL', action: 'open', blocking: true }] });

    // Dispatch again at the same commit BEFORE an owner ruling -> refused and recorded.
    const capRef = f3.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(runsRoot, 'cr-p3'), '--pass', 'p3', '--', '--gate-tagged', '0', '--pass', '2', '--last', 'full', '--fixed-blocking']);
    expect(capRef.status).toBe(3);
    expect(readBranchRoundSummary(f3.dir, f3.env)!.stops.some(s => s.source === 'cap-refusal')).toBe(true);

    // Owner rules the blocker via gstack-approvals rule -> receipt write & verify unblock cleanly.
    const ruled = f3.run('gstack-approvals', [
      'rule', '--finding', 'src/k.ts:1:bug', '--head', kRev2.head,
      '--reason', 'accepted after cap refusal', '--words', 'ship with ruled note', '--by', 'Owner',
      '--owner-ref', 'PR-89:issuecomment-2001',
    ]);
    expect(ruled.status, String(ruled.stderr)).toBe(0);
    const rulingLine = String(f3.run('gstack-approvals', ['rulings']).stdout).trim();
    const bodyRuled = path.join(runsRoot, 'body-cr-ruled.md');
    fs.writeFileSync(bodyRuled, `## Summary\n\nChange.\n\n${rulingLine}\n`);
    const writeAfterCapRefusal = f3.run('gstack-ship-receipt', [
      'write', '--pr', '89', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended',
      '--run', 'cr-run-2', '--review-loop', JSON.stringify({ passes: 2, blocking_found: 1, deferred: 0, rounds: 2, open: ['src/k.ts:1:bug'] }),
      '--body', bodyRuled,
    ]);
    expect(writeAfterCapRefusal.status, String(writeAfterCapRefusal.stderr)).toBe(0);
    expect(f3.run('gstack-ship-receipt', ['verify', '--body', bodyRuled]).status).toBe(0);
    // Multi-head 2-pass receipt write at H2 does not double-count into 3 rounds.
    expect(readBranchRoundSummary(f3.dir, f3.env)!.rounds).toBe(2);
  }, 180_000);

  test('4j: Step 11 outside-only prior round (no Step 9 review row) counts as 1 cumulative round, preserves zero local Step 9, and binds the correction to the new revision', () => {
    const f = makeFixture('feat-step11-only-docs');
    const runsRoot = mkTmp('br-cap-4j-');

    // Replace initial code commit with a pure-docs branch holding 15 numeric timings and a broken citation link.
    f.git('checkout', '-qb', 'docs-step11-only', 'main');
    const timings = Array.from({ length: 15 }, (_, i) => `- Step ${i + 1}: ${(i + 1) * 12}ms`).join('\n');
    const orig = f.commitFile('docs/bench.md', `# Benchmark\n\nSee [source](docs/missing-source.md).\n\n${timings}\n`, 'docs: add benchmark report');

    // Round 1: Step 11 outside-only reply logged (skill=codex-review, via=ship, verified binding), ZERO Step 9 skill=review row.
    f.logReview({
      status: 'issues_found',
      completed: true,
      converged: false,
      issues_found: 2,
      critical: 1,
      informational: 1,
      findings: [
        { fingerprint: 'docs/bench.md:3:citation', severity: 'CRITICAL', blocking: true, action: 'open' },
        { fingerprint: 'docs/bench.md:1:wording', severity: 'LOW', blocking: false, advisory: true, action: 'open' },
      ],
    }, 'codex-review');

    const afterR1 = readBranchRoundSummary(f.dir, f.env)!;
    expect(afterR1.rounds).toBe(1);
    expect(afterR1.full).toBe(1);
    expect(afterR1.records).toHaveLength(1);
    expect(afterR1.records[0]?.pass_id).toBe('codex-review');
    expect(afterR1.unresolved_blockers).toEqual(['docs/bench.md:3:citation']);
    expect(afterR1.evidence.valid).toBe(false);

    // Author fixes the broken citation link and adds an evidence Markdown file while keeping the 15 timings unchanged.
    f.commitFile('docs/evidence.md', '# Evidence\n\nMeasured baseline data.\n', 'docs: add evidence doc');
    const fixed = f.commitFile('docs/bench.md', `# Benchmark\n\nSee [source](docs/evidence.md).\n\n${timings}\n`, 'docs: fix citation link\n\nReview-Finding: docs/bench.md:3:citation');

    // Prior finding still requires verified disposition on the new revision (zero fabricated Step 9 row).
    const beforePlan = readBranchRoundSummary(f.dir, f.env)!;
    expect(beforePlan.rounds).toBe(1);
    expect(beforePlan.revision.head).toBe(fixed.head);
    expect(beforePlan.revision.tree).toBe(fixed.tree);
    expect(beforePlan.unresolved_blockers).toEqual(['docs/bench.md:3:citation']);
    expect(beforePlan.evidence.valid).toBe(false);

    // Open a /ship run: --pass 1 is NOT a workaround for 0 local Step 9 completions (refused exit 2).
    expect(f.run('gstack-ship-preflight', ['--base', 'main', '--run', 'docs-run-2']).status).toBe(0);
    const badPass1 = f.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--last', 'full', '--pass', '1', '--pass1-depth', 'light', '--range-base', orig.head, '--adversarial-ran', '--fixed-blocking', '--prior-rounds', '1', '--prior-full', '1']);
    expect(badPass1.status).toBe(2);

    // Subsequent plan distinguishes PASS_COUNT finished=0 (0 local Step 9 rows) from 1 cumulative dispatch spent.
    const planText = f.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--last', 'full', '--pass', '0', '--pass1-depth', 'light', '--range-base', orig.head, '--adversarial-ran', '--fixed-blocking', '--prior-rounds', '1', '--prior-full', '1']);
    expect(planText.status, String(planText.stderr)).toBe(0);
    expect(String(planText.stdout)).toContain('PASS_COUNT: finished=0 next_pass=1');
    expect(String(planText.stdout)).toMatch(/REVIEW_PLAN: class=docs .* pr_rounds=1 /);
    expect(String(planText.stdout)).toContain(`REVIEW_EVIDENCE: none head=${fixed.head} tree=${fixed.tree}`);
    expect(String(planText.stdout)).toContain('rounds=1 ');
    const planJson = JSON.parse(String(f.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--last', 'full', '--pass', '0', '--pass1-depth', 'light', '--range-base', orig.head, '--adversarial-ran', '--fixed-blocking', '--prior-rounds', '1', '--prior-full', '1', '--json']).stdout));
    expect(planJson.branch_review.rounds).toBe(1);
    expect(planJson.branch_review.blocked).toBe(false);
    expect(planJson.branch_review.head).toBe(fixed.head);
    expect(planJson.branch_review.tree).toBe(fixed.tree);

    // Round 2 dispatches once on the corrected revision; logging its voice reply reconciles onto Round 2 without double-counting.
    const outR2 = path.join(runsRoot, 'docs-r2');
    const dispR2 = f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', outR2, '--pass', 'p2', '--', '--gate-tagged', '0', '--last', 'full', '--pass', '0', '--pass1-depth', 'light', '--range-base', orig.head, '--adversarial-ran', '--fixed-blocking', '--prior-rounds', '1', '--prior-full', '1']);
    expect(dispR2.status, String(dispR2.stderr)).toBe(0);
    expect(readBranchRoundSummary(f.dir, f.env)!.rounds).toBe(2);
    f.logReview({ status: 'clean', completed: true, converged: true, issues_found: 0, findings: [] }, 'codex-review');
    const afterR2 = readBranchRoundSummary(f.dir, f.env)!;
    expect(afterR2.rounds).toBe(2);
    expect(afterR2.evidence.valid).toBe(true);
  }, 180_000);

  test('4k: official voices_only dispatch pass (2->15 docs shape, manifest+ledger, skill=adversarial-review, 0 Step 9) counts 1 round and preserves passes=0/rounds=2; standalone pre-review stays 0; normal multi-row counts once', () => {
    const runsRoot = mkTmp('br-cap-4k-');

    // 1. Actual 2 -> 15 docs shape: guide with 2 numeric claims + broken relative Markdown link; zero runtime lines.
    const f = makeFixture('feat-official-voices-2to15');
    f.git('checkout', '-qb', 'docs-voices-2to15', 'main');
    const c1 = f.commitFile(
      'docs/guide.md',
      '# Build Guide\n\n- Cold build: 12ms\n- Peak memory: 256ms\n\nSee [build evidence](docs/missing-evidence.md).\n',
      'docs: add build guide',
    );
    const plan1 = f.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0']);
    expect(plan1.status, String(plan1.stderr)).toBe(0);
    expect(String(plan1.stdout)).toContain('REVIEW_CLASS: docs');
    expect(String(plan1.stdout)).toContain('runtime_lines=0');
    expect(String(plan1.stdout)).toMatch(/numbers=yes\(2\)/);
    expect(String(plan1.stdout)).toContain('DISPATCH: outside-voice ');
    expect(String(plan1.stdout)).not.toContain('DISPATCH: red-team');
    const fp1 = /fingerprint=([0-9a-f]+)/.exec(String(plan1.stdout))?.[1];
    expect(fp1).toBeTruthy();

    // Launch actual official voices_only dispatch pass WITH manifest and ledger (zero Step 9 readers).
    const out1 = path.join(runsRoot, 'voices-p1');
    const disp1 = f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', out1, '--pass', 'p1', '--voices', '--', '--gate-tagged', '0']);
    expect(disp1.status, String(disp1.stdout) + String(disp1.stderr)).toBe(0);
    const manifest1Path = path.join(out1, 'pass-manifest.json');
    const manifest1 = JSON.parse(fs.readFileSync(manifest1Path, 'utf8'));
    expect(manifest1.voices_only).toBe(true);
    expect(manifest1.round_id).toBeTruthy();
    expect(f.run('gstack-review-dispatch', ['stage', '--manifest', manifest1Path, '--stage', 'voices']).status).toBe(0);
    expect(fs.existsSync(path.join(out1, 'review-ledger.jsonl'))).toBe(true);
    expect(readBranchRoundSummary(f.dir, f.env)!.rounds).toBe(1);

    // Log ONE completed Step 11 adversarial-review row (ship/sections/adversarial.md:270 shape, verified tree, qualified ledger_id).
    const since = new Date(Date.now() - 60_000).toISOString();
    f.logReview({
      status: 'issues_found',
      source: 'codex',
      host: 'claude',
      outside_provider: 'codex',
      outside_status: 'completed',
      phase: 'adversarial',
      tier: 'always',
      gate: 'informational',
      completed: true,
      converged: false,
      findings: [
        { fingerprint: 'docs/guide.md:4:citation', ledger_id: 'p1/m1', severity: 'CRITICAL', blocking: true, raised_by: 'outside-voice', action: 'open' },
      ],
    }, 'adversarial-review');
    const afterR1 = readBranchRoundSummary(f.dir, f.env)!;
    expect(afterR1.rounds).toBe(1);
    expect(afterR1.records).toHaveLength(1);
    expect(afterR1.records[0]?.status).toBe('issues_found');
    expect(afterR1.unresolved_blockers).toEqual(['docs/guide.md:4:citation']);
    expect(afterR1.evidence.valid).toBe(false);

    // Commit 2: second dated human build-evidence doc bringing numbers from 2 -> 15 (changed fingerprint) + inline relative Markdown link + fix trailer.
    const measurements = Array.from({ length: 13 }, (_, i) => `- Run ${i + 1}: ${(i + 1) * 10}ms`).join('\n');
    f.commitFile('docs/build-evidence.md', `# Build Evidence (2026-12-13)\n\n${measurements}\n`, 'docs: add dated build evidence note');
    const c2 = f.commitFile(
      'docs/guide.md',
      '# Build Guide\n\n- Cold build: 12ms\n- Peak memory: 256ms\n\nSee [build evidence](docs/build-evidence.md).\n',
      'docs: link build evidence note\n\nReview-Finding: p1/m1',
    );
    expect(f.run('gstack-ship-preflight', ['--base', 'main', '--run', 'docs-2to15-r2']).status).toBe(0);
    // --pass 1 is still refused (0 local Step 9 completions), and plan charges 1 spent round independent of changed-numbers eligibility.
    expect(f.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--last', 'full', '--pass', '1', '--range-base', c1.head, '--adversarial-ran', '--fixed-blocking']).status).toBe(2);
    const plan2 = f.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--last', 'full', '--pass', '0', '--range-base', c1.head, '--adversarial-ran', '--fixed-blocking']);
    expect(plan2.status, String(plan2.stderr)).toBe(0);
    expect(String(plan2.stdout)).toMatch(/numbers=yes\(15\)/);
    const fp2 = /fingerprint=([0-9a-f]+)/.exec(String(plan2.stdout))?.[1];
    expect(fp2).toBeTruthy();
    expect(fp2).not.toBe(fp1);
    expect(String(plan2.stdout)).toContain('PASS_COUNT: finished=0 next_pass=1');
    expect(String(plan2.stdout)).toContain(`REVIEW_EVIDENCE: none head=${c2.head} tree=${c2.tree}`);
    expect(String(plan2.stdout)).toContain('rounds=1 ');

    // Second official voices_only pass is Round 2 (still 0 Step 9 rows); gstack-ship-receipt stop writes passes=0, rounds=2, and a fresh holder reads both rounds.
    const out2 = path.join(runsRoot, 'voices-p2');
    const disp2 = f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', out2, '--pass', 'p2', '--voices', '--', '--gate-tagged', '0', '--last', 'full', '--pass', '0', '--range-base', c1.head, '--adversarial-ran', '--fixed-blocking']);
    expect(disp2.status, String(disp2.stderr)).toBe(0);
    expect(readBranchRoundSummary(f.dir, f.env)!.rounds).toBe(2);
    f.logReview({
      status: 'issues_found', source: 'codex', host: 'claude', outside_provider: 'codex', outside_status: 'completed',
      phase: 'adversarial', tier: 'always', gate: 'informational', completed: true, converged: false,
      findings: [{ fingerprint: 'docs/build-evidence.md:3:claim', ledger_id: 'p2/m1', severity: 'CRITICAL', blocking: true, raised_by: 'outside-voice', action: 'open' }],
    }, 'adversarial-review');
    expect(readBranchRoundSummary(f.dir, f.env)!.rounds).toBe(2);

    const stopBody = path.join(runsRoot, 'stop-body-2to15.md');
    fs.writeFileSync(stopBody, '## Summary\n\nBuild guide update.\n');
    const stopped = f.run('gstack-ship-receipt', ['stop', '--body', stopBody, '--run', 'docs-2to15-r2', '--since', since]);
    expect(stopped.status, String(stopped.stderr)).toBe(0);
    const freshHolder = makeFixture('feat-fresh-holder-2to15');
    const freshHist = freshHolder.run('gstack-ship-receipt', ['history', '--body', stopBody, '--pr', '98']);
    expect(freshHist.status, String(freshHist.stderr)).toBe(0);
    expect(String(freshHist.stdout)).toMatch(/^PR_REVIEW_HISTORY: pr=#98 rounds=2 full=2 /m);
    expect(String(freshHist.stdout)).toContain('PR_REVIEW_FLAGS: --prior-rounds 2 --prior-full 2');

    // A follow-up commit gets Round 3.
    f.commitFile('docs/guide.md', '# Build Guide\n\n- Cold build: 12ms\n- Peak memory: 256ms\n\nSee [build evidence](docs/build-evidence.md) (updated).\n', 'docs: follow-up tweak');
    const disp3 = f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(runsRoot, 'voices-p3'), '--pass', 'p3', '--voices', '--', '--gate-tagged', '0']);
    expect(disp3.status, String(disp3.stdout) + String(disp3.stderr)).toBe(0);
    expect(readBranchRoundSummary(f.dir, f.env)!.rounds).toBe(3);

    // 2. Pre-review nonexecution/stop negative control: bare standalone adversarial-review with NO official dispatch stays 0 rounds.
    const fBare = makeFixture('feat-bare-prereview-adv');
    fBare.logReview({ status: 'issues_found', completed: true, converged: false, findings: [{ fingerprint: 'src/a.ts:1:adversarial', severity: 'CRITICAL', blocking: true, action: 'open' }] }, 'adversarial-review');
    expect(readBranchRoundSummary(fBare.dir, fBare.env)!.rounds).toBe(0);

    // 3. Normal multi-row control: Step 9 pass + Step 11 pass --voices + review + adversarial-review + codex-review on same (head, tree) counts ONCE.
    const fMulti = makeFixture('feat-normal-multirow');
    const mOut1 = path.join(runsRoot, 'multi-p1');
    const mOutVoices = path.join(runsRoot, 'multi-p1-voices');
    expect(fMulti.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', mOut1, '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(0);
    expect(fMulti.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', mOutVoices, '--pass', 'p1v', '--voices', '--', '--gate-tagged', '0']).status).toBe(0);
    fMulti.logReview({ pass: 1, review_scope: 'frozen', completed: true, converged: true, status: 'clean', issues_found: 0, findings: [] }, 'review');
    fMulti.logReview({ status: 'clean', source: 'codex', outside_status: 'completed', completed: true, converged: true, findings: [] }, 'adversarial-review');
    fMulti.logReview({ status: 'clean', completed: true, converged: true, findings: [] }, 'codex-review');
    const multiSummary = readBranchRoundSummary(fMulti.dir, fMulti.env)!;
    expect(multiSummary.rounds).toBe(1);
    expect(multiSummary.records).toHaveLength(1);
    expect(multiSummary.evidence.valid).toBe(true);
  }, 180_000);
});
