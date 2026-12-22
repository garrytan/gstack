/**
 * Deterministic regressions for legacy pre-ledger via:ship voice rows and
 * modern same-pass sibling voice deduplication:
 *  - Legacy pre-ledger via:ship adversarial-review / edge-case-audit rows count
 *    natively as 1/2 (remaining=1) without requiring <branch>-review-rounds.json,
 *    preserving exact original commit_full/tree attribution and blocking findings
 *    so Round 2 succeeds and Round 3 fails closed at PR_ROUND_CAP (2/2).
 *  - Modern same-pass sibling adversarial-review / edge-case-audit rows on a
 *    commit/tree/pass already covered by skill:review deduplicate/merge into that
 *    same round (1/2, not 2/2) without dropping real blocking findings and without
 *    emitting a non-file-scoped ?:: placeholder; Pass 2 dispatch succeeds.
 *  - Standalone non-via:ship reviews, unexecuted disabled/skipped stubs, and bare
 *    non-execution rows stay 0 rounds, while two genuine distinct via:ship
 *    adversarial-review rounds enforce PR_ROUND_CAP (2/2) fail-closed.
 *
 * Value: protects=pre-ledger via:ship voice round retention (1/2, remaining=1),
 * exact historical head/tree attribution on receipt write, modern same-pass sibling
 * dedup without ?:: placeholders, and fail-closed 2/2 enforcement;
 * fails_when=pre-ledger via:ship adversarial-review resets 1/2 to 0/2, same-pass
 * review+adversarial-review double-counts to 2/2 or emits ?::, standalone non-ship
 * reviews burn ship rounds, two real rounds under-count below 2/2, or merging a
 * sibling voice row drops real blocking findings;
 * why_new=exercises the pre-ledger absent-rounds-json boundary and same-pass
 * review+voice dedup/blocker-preservation boundary directly;
 * seam=lib/branch-review-starts.ts, lib/branch-review-rounds.ts, bin/gstack-ship-receipt,
 * bin/gstack-ship-preflight, bin/gstack-review-plan, bin/gstack-review-dispatch;
 * no_claim=live GitHub API or LLM providers.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  branchRoundsPath,
  evaluateDispatchGate,
  isVerifiedResolvedRound,
  readBranchRoundSummary,
  recordCapRefusal,
  recordDispatchedRound,
  unresolvedCapStopAt,
} from '../lib/branch-review-rounds';
import { recordTaskBranchTransition } from '../lib/review-task-continuity';
import {
  findingId,
  priorLocalRecordsForWrite,
  readShipReviewRows,
  rowOpenBlockers,
} from '../lib/branch-review-starts';
import { EXIT } from '../lib/headless-artifacts';
import { prReviewHistory } from '../lib/pr-review-history';
import { runScriptSync } from '../lib/script-invocation';
import { receiptRuns } from '../lib/ship-receipt';
import { gitArgvIn } from './helpers/scratch-repo';

const ROOT = path.resolve(import.meta.dir, '..');
const BIN = path.join(ROOT, 'bin');
const tmps: string[] = [];

afterEach(() => {
  for (const d of tmps.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

interface Fixture {
  rootTmp: string;
  dir: string;
  stateDir: string;
  workDir: string;
  env: Record<string, string>;
  git: (...args: string[]) => string;
  head: () => string;
  tree: () => string;
  commitFile: (rel: string, body: string, msg: string) => { head: string; tree: string };
  run: (bin: string, args: string[], extraEnv?: Record<string, string>) => { status: number; out: string; err: string };
  appendLogRows: (rows: Record<string, unknown>[]) => string;
}

function makeFixture(branch = 'docs/sdk-prereqs-main'): Fixture {
  const rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-legacy-adv-'));
  tmps.push(rootTmp);
  const bare = path.join(rootTmp, 'origin.git');
  const dir = path.join(rootTmp, 'repo');
  const stateDir = path.join(rootTmp, 'state');
  const workDir = path.join(rootTmp, 'work');
  const gitConfig = path.join(rootTmp, 'gitconfig');
  fs.mkdirSync(bare, { recursive: true });
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(
    gitConfig,
    '[user]\n\tname = Test Author\n\temail = test@example.com\n[commit]\n\tgpgsign = false\n[init]\n\tdefaultBranch = main\n',
  );
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    GSTACK_STATE_ROOT: stateDir,
    GSTACK_HOME: stateDir,
    GSTACK_STATE_DIR: stateDir,
    GSTACK_APPROVALS_MIRROR: '0',
    GSTACK_CAPY: '',
    HOME: stateDir,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: gitConfig,
  };
  const gitIn = (cwd: string, ...args: string[]): string => {
    const r = gitArgvIn(cwd, args, 30_000, env);
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed (${r.status}): ${r.stdout}\n${r.stderr}`);
    return (r.stdout ?? '').toString().trim();
  };
  const git = (...args: string[]) => gitIn(dir, ...args);
  gitIn(bare, 'init', '-q', '--bare', '-b', 'main');
  git('init', '-q', '-b', 'main');
  git('remote', 'add', 'origin', bare);
  fs.writeFileSync(path.join(dir, 'README.md'), '# Repo\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  git('push', '-q', '-u', 'origin', 'main');
  git('checkout', '-qb', branch);
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'docs', 'DEVICE_GUIDE.md'), '# Device Guide\n\nInitial SDK prerequisites.\n');
  git('add', '.');
  git('commit', '-qm', 'docs: initial guide');

  const head = () => git('rev-parse', 'HEAD').toLowerCase();
  const tree = () => git('rev-parse', 'HEAD^{tree}').toLowerCase();
  const commitFile = (rel: string, body: string, msg: string) => {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body);
    git('add', rel);
    git('commit', '-qm', msg);
    return { head: head(), tree: tree() };
  };
  const run = (bin: string, args: string[], extraEnv: Record<string, string> = {}) => {
    const r = runScriptSync(path.join(BIN, bin), args, {
      cwd: dir,
      encoding: 'utf8',
      timeout: 60_000,
      env: { ...env, ...extraEnv },
    });
    return { status: r.status ?? 1, out: String(r.stdout ?? ''), err: String(r.stderr ?? '') };
  };
  // Claim repo identity via gstack-slug (matches real gstack state setup without creating <branch>-review-rounds.json).
  const slugInit = run('gstack-slug', []);
  if (slugInit.status !== 0) throw new Error(`gstack-slug failed: ${slugInit.err}`);
  const appendLogRows = (rows: Record<string, unknown>[]) => {
    const loc = branchRoundsPath(dir, env);
    fs.mkdirSync(path.dirname(loc.reviewLog), { recursive: true });
    fs.appendFileSync(loc.reviewLog, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
    return loc.reviewLog;
  };
  return { rootTmp, dir, stateDir, workDir, env, git, head, tree, commitFile, run, appendLogRows };
}

describe('legacy pre-ledger via:ship voice rows and modern same-pass dedup', () => {
  test('Positive 1 (pre-ledger 1/2 regression fixture): absent <branch>-review-rounds.json preserves rounds=1/2, remaining=1, original head/tree, Round 2 succeeds, Round 3 fails closed', () => {
    const f = makeFixture('docs/sdk-prereqs-legacy-1of2');
    const loc = branchRoundsPath(f.dir, f.env);
    expect(fs.existsSync(loc.file)).toBe(false);

    // Exact legacy pre-ledger Pass 1 row (no <branch>-review-rounds.json):
    // historical commit_full 74eedbb4... / tree b5ae8c23... not even present in current git history (e.g. after rebase).
    const legacyHead = '74eedbb400000000000000000000000000000001';
    const legacyTree = 'b5ae8c2300000000000000000000000000000002';
    f.appendLogRows([
      {
        skill: 'adversarial-review',
        via: 'ship',
        timestamp: '2026-12-13T21:05:00.000Z',
        status: 'issues_found',
        source: 'outside-voice',
        host: 'claude',
        outside_provider: 'openai',
        outside_status: 'completed',
        phase: 'adversarial',
        tier: 'always',
        gate: 'informational',
        completed: true,
        converged: true,
        commit: legacyHead.slice(0, 7),
        commit_full: legacyHead,
        tree: legacyTree,
        wtree: legacyTree,
        review_binding: { state: 'verified', start_wtree: legacyTree, end_wtree: legacyTree, started_at: '2026-12-13T21:02:00.000Z' },
        findings: [
          {
            fingerprint: 'docs/DEVICE_GUIDE.md:41:unsupported-citation',
            ledger_id: 'pass-1/outside-voice#1',
            severity: 'CRITICAL',
            blocking: true,
            raised_by: 'outside-voice',
            scope: 'fix',
            action: 'open',
          },
        ],
      },
    ]);
    expect(fs.existsSync(loc.file)).toBe(false);

    // Commit trimmed Round 2 candidate on current branch.
    const rev2 = f.commitFile('docs/DEVICE_GUIDE.md', '# Device Guide\n\nRepository-verified prerequisites only.\n', 'docs: trim to verified prerequisites');

    // Summary asserts BOTH rounds=1/2 AND remaining=1 round, with exact original head/tree & blocking finding preserved.
    const preSummary = readBranchRoundSummary(f.dir, f.env)!;
    expect(preSummary.rounds).toBe(1);
    expect(preSummary.full).toBe(1);
    expect(preSummary.cap).toBe(2);
    expect(preSummary.cap - preSummary.rounds).toBe(1);
    expect(preSummary.records).toHaveLength(1);
    expect(preSummary.records[0]?.head).toBe(legacyHead);
    expect(preSummary.records[0]?.tree).toBe(legacyTree);
    expect(preSummary.records[0]?.blocking_open).toEqual(['docs/DEVICE_GUIDE.md:41:unsupported-citation']);
    expect(preSummary.unresolved_blockers).toEqual(['docs/DEVICE_GUIDE.md:41:unsupported-citation']);
    expect(preSummary.evidence.valid).toBe(false);

    // gstack-ship-preflight --base main emits PR_REVIEW_HISTORY (rounds=1 cap=2), PR_REVIEW_FLAGS, and PR_REVIEW_ROUTE: final (1 remaining).
    const leaseDir = path.join(f.workDir, 'leases');
    const preflight = f.run('gstack-ship-preflight', ['--base', 'main', '--run', 'legacy-r2'], { GSTACK_LEASE_DIR: leaseDir });
    expect(preflight.status, preflight.out + preflight.err).toBe(EXIT.ok);
    expect(preflight.out).toContain('PR_REVIEW_HISTORY: pr=none branch=docs/sdk-prereqs-legacy-1of2 rounds=1 cap=2 full=1');
    expect(preflight.out).toContain('PR_REVIEW_FLAGS: --prior-rounds 1 --prior-full 1');
    expect(preflight.out).toContain('PR_REVIEW_ROUTE: final');
    expect(preflight.out).toContain('1 full review round remains');
    expect(preflight.out).toContain('rounds=1/2');

    // Bare gstack-review-plan --base main (without --prior-rounds!) sees 1 spent round (pr_rounds=1, rounds=1/2, remaining=1).
    const planText = f.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0']);
    expect(planText.status, planText.out + planText.err).toBe(EXIT.ok);
    expect(planText.out).toContain('pr_rounds=1');
    expect(planText.out).toContain('rounds=1/2');
    expect(planText.out).toContain('full round 2 of 2');
    expect(planText.out).not.toContain('PR_ROUND_CAP:');
    const planJson = JSON.parse(f.run('gstack-review-plan', ['--base', 'main', '--gate-tagged', '0', '--json']).out);
    expect(planJson.branch_round_cap.rounds).toBe(1);
    expect(planJson.branch_round_cap.cap).toBe(2);
    expect(planJson.branch_round_cap.cap - planJson.branch_round_cap.rounds).toBe(1);
    expect(planJson.branch_round_cap.blocked).toBe(false);

    // Round 2 dispatch SUCCEEDS (1 remaining -> 2/2).
    const p2Out = path.join(f.workDir, 'run/p2');
    const disp2 = f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', p2Out, '--pass', 'p2', '--', '--gate-tagged', '0']);
    expect(disp2.status, disp2.out + disp2.err).toBe(EXIT.ok);
    expect(fs.existsSync(path.join(p2Out, 'pass-manifest.json'))).toBe(true);

    // Finish Round 2 cleanly.
    const start2 = f.run('gstack-review-log', ['--start', 'review']);
    expect(start2.status, start2.err).toBe(EXIT.ok);
    const fin2 = f.run('gstack-review-log', [
      JSON.stringify({
        skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen',
        timestamp: new Date().toISOString(), completed: true, converged: true, status: 'clean',
        issues_found: 0, critical: 0, informational: 0, findings: [],
      }),
      '--finish', start2.out.trim(),
    ]);
    expect(fin2.status, fin2.err).toBe(EXIT.ok);

    const afterR2 = readBranchRoundSummary(f.dir, f.env)!;
    expect(afterR2.rounds).toBe(2);
    expect(afterR2.cap - afterR2.rounds).toBe(0);
    expect(afterR2.records).toHaveLength(2);
    expect(afterR2.records[0]?.head).toBe(legacyHead);
    expect(afterR2.records[1]?.head).toBe(rev2.head);
    expect(afterR2.evidence.valid).toBe(true);

    // priorLocalRecordsForWrite + gstack-ship-receipt write attribute Round 1 to legacyHead (74eedbb4...), NOT receipt.head (rev2.head)!
    const priorLocal = priorLocalRecordsForWrite(afterR2.records, { run: 'legacy-r2', thisReceiptRounds: 1 });
    expect(priorLocal).toHaveLength(1);
    expect(priorLocal[0]?.head).toBe(legacyHead);

    const bodyFile = path.join(f.workDir, 'pr-body.md');
    fs.writeFileSync(bodyFile, '## Summary\n\nTrimmed device guide to verified prerequisites.\n');
    const wr = f.run('gstack-ship-receipt', [
      'write', '--base', 'main', '--version', '1.0.0', '--session-kind', 'unattended', '--run', 'legacy-r2',
      '--review-loop', JSON.stringify({ passes: 1, blocking_found: 0, deferred: 0, rounds: 1 }),
      '--body', bodyFile,
    ]);
    expect(wr.status, wr.out + wr.err).toBe(EXIT.ok);
    const bodyText = fs.readFileSync(bodyFile, 'utf8');
    const priorEntry = receiptRuns(bodyText).find(r => r.mark === 'prior');
    expect(priorEntry).toBeDefined();
    expect(priorEntry?.head).toBe(legacyHead);
    expect(priorEntry?.head).not.toBe(rev2.head);
    expect(prReviewHistory(bodyText)).toMatchObject({ rounds: 2, full: 2, heads: 2, first_full: legacyHead });

    // Round 3 MUST still fail closed at PR_ROUND_CAP (2/2) with zero manifest created.
    f.commitFile('docs/DEVICE_GUIDE.md', '# Device Guide\n\nThird unreviewed edit.\n', 'docs: third edit');
    const p3Out = path.join(f.workDir, 'run/p3');
    const disp3 = f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', p3Out, '--pass', 'p3', '--', '--gate-tagged', '0']);
    expect(disp3.status).toBe(EXIT.refused);
    expect(disp3.out + disp3.err).toContain('PR_ROUND_CAP:');
    expect(fs.existsSync(p3Out)).toBe(false);

    // Legacy via:ship edge-case-audit without <branch>-review-rounds.json also counts natively as 1/2 (remaining=1).
    const fEdge = makeFixture('docs/legacy-edge-case-1of2');
    const edgeHead = '74eedbb400000000000000000000000000000010';
    const edgeTree = 'b5ae8c2300000000000000000000000000000020';
    fEdge.appendLogRows([
      {
        skill: 'edge-case-audit', via: 'ship', timestamp: '2026-12-13T21:05:00.000Z',
        status: 'issues_found', source: 'claude', phase: 'edge-case', completed: true, converged: true,
        commit: edgeHead.slice(0, 7), commit_full: edgeHead, tree: edgeTree,
        findings: [{ fingerprint: 'docs/DEVICE_GUIDE.md:10:edge', severity: 'CRITICAL', blocking: true, action: 'open' }],
      },
    ]);
    const edgeSummary = readBranchRoundSummary(fEdge.dir, fEdge.env)!;
    expect(edgeSummary.rounds).toBe(1);
    expect(edgeSummary.cap - edgeSummary.rounds).toBe(1);
    expect(edgeSummary.records[0]?.head).toBe(edgeHead);
    expect(edgeSummary.records[0]?.tree).toBe(edgeTree);
  }, 120_000);

  test('Positive 2 (modern same-pass sibling dedup): Pass 1 review + adversarial-review on same SHA/pass stays 1/2, emits zero ?:: placeholder, self-heals stale ?:: refusal, and Pass 2 dispatch succeeds', () => {
    const f = makeFixture('feat/modern-same-pass-dedup');
    const h1 = f.head();
    const t1 = f.tree();

    // Dirty the working tree before Pass 1 dispatch so wtree !== HEAD^{tree}, exercising the exact
    // start_wtree !== tree seam where coveredCommits previously missed the covering review row.
    fs.writeFileSync(path.join(f.dir, 'docs', 'DEVICE_GUIDE.md'), '# Device Guide\n\nUncommitted draft edit during Pass 1.\n');
    const p1Out = path.join(f.workDir, 'run/pass1');
    const disp1 = f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', p1Out, '--pass', 'p1', '--', '--gate-tagged', '0']);
    expect(disp1.status, disp1.out + disp1.err).toBe(EXIT.ok);
    const dirtyWtree = readBranchRoundSummary(f.dir, f.env)!.records[0]!.wtree;
    expect(dirtyWtree).not.toBe(t1);
    const now1 = new Date(Date.now() + 1_000).toISOString();
    const now2 = new Date(Date.now() + 2_000).toISOString();

    // Pass 1 writes BOTH skill:review (pass:1, verified on dirty start_wtree !== tree)
    // AND sibling skill:adversarial-review (pass:1, same SHA H1, with a non-file-scoped finding that previously produced ?::).
    f.appendLogRows([
      {
        skill: 'review',
        via: 'ship',
        pass: 1,
        review_scope: 'frozen',
        timestamp: now1,
        status: 'issues_found',
        completed: true,
        converged: false,
        commit: h1.slice(0, 7),
        commit_full: h1,
        tree: t1,
        wtree: dirtyWtree,
        review_binding: { state: 'verified', start_wtree: dirtyWtree, end_wtree: dirtyWtree, started_at: now1 },
        findings: [
          { fingerprint: 'docs/DEVICE_GUIDE.md:3:clarity', severity: 'CRITICAL', blocking: true, action: 'fixed' },
        ],
      },
      {
        skill: 'adversarial-review',
        via: 'ship',
        pass: 1,
        timestamp: now2,
        status: 'issues_found',
        source: 'outside-voice',
        outside_provider: 'openai',
        outside_status: 'completed',
        phase: 'adversarial',
        completed: true,
        converged: false,
        commit: h1.slice(0, 7),
        commit_full: h1,
        tree: t1,
        review_binding: { state: 'verified', start_wtree: t1, end_wtree: t1, started_at: now1 },
        findings: [
          // Non-file-scoped finding missing fingerprint/ledger_id/id/path/file -> must NEVER emit ?::
          { severity: 'CRITICAL', blocking: true, action: 'open', summary: 'Non-file-scoped synthesis note' },
        ],
      },
    ]);

    // Commit Pass 1 fix -> H2/T2.
    const rev2 = f.commitFile('docs/DEVICE_GUIDE.md', '# Device Guide\n\nFixed after Pass 1.\n', 'fix: address pass 1');

    // Reconciled round count is 1/2 (NOT 2/2) and emits ZERO ?:: placeholder!
    const afterP1 = readBranchRoundSummary(f.dir, f.env)!;
    expect(afterP1.rounds).toBe(1);
    expect(afterP1.cap - afterP1.rounds).toBe(1);
    expect(afterP1.records).toHaveLength(1);
    expect(afterP1.records[0]?.blocking_open).not.toContain('?::');
    expect(afterP1.unresolved_blockers).not.toContain('?::');
    expect(afterP1.unresolved_blockers).toEqual([]);

    // Even if a pre-fix buggy run had already recorded a false cap-refusal stop with unresolved_blockers: ['?::'] at H2/T2,
    // Pass 2 self-heals and dispatches cleanly!
    const loc = branchRoundsPath(f.dir, f.env);
    const rawLedger = JSON.parse(fs.readFileSync(loc.file, 'utf8'));
    rawLedger.stops.push({
      at: '2026-12-14T13:00:00.000Z',
      head: rev2.head,
      tree: rev2.tree,
      rounds: 2,
      cap: 2,
      reason: 'PR_ROUND_CAP: stale false cap from double-counted adversarial-review',
      unresolved_blockers: ['?::'],
      evidence_paths: [loc.reviewLog],
      source: 'cap-refusal',
    });
    fs.writeFileSync(loc.file, JSON.stringify(rawLedger, null, 2) + '\n');

    const p2Out = path.join(f.workDir, 'run/pass2');
    const disp2 = f.run('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', p2Out, '--pass', 'p2', '--', '--gate-tagged', '0',
    ]);
    expect(disp2.status, disp2.out + disp2.err).toBe(EXIT.ok);
    expect(disp2.out + disp2.err).not.toContain('PR_ROUND_CAP:');
    expect(disp2.out + disp2.err).not.toContain('?::');
    expect(fs.existsSync(path.join(p2Out, 'pass-manifest.json'))).toBe(true);
    expect(readBranchRoundSummary(f.dir, f.env)!.rounds).toBe(2);

    // Also verify post-fix changed-tree Pass 1 (bindingState === 'changed' on same commit) deduplicates sibling adversarial-review & edge-case-audit.
    const fChanged = makeFixture('feat/modern-changed-tree-same-pass');
    const ch1 = fChanged.head();
    const ct1 = fChanged.tree();
    const cw2 = 'd'.repeat(40);
    expect(fChanged.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(fChanged.workDir, 'p1'), '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    const ctNow1 = new Date(Date.now() + 1_000).toISOString();
    const ctNow2 = new Date(Date.now() + 2_000).toISOString();
    const ctNow3 = new Date(Date.now() + 3_000).toISOString();
    fChanged.appendLogRows([
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: ctNow1,
        status: 'issues_found', completed: true, converged: false,
        commit: ch1.slice(0, 7), commit_full: ch1, tree: ct1, wtree: cw2,
        review_binding: { state: 'changed', start_wtree: ct1, end_wtree: cw2 },
        findings: [{ fingerprint: 'docs/DEVICE_GUIDE.md:1:f1', severity: 'CRITICAL', blocking: true, action: 'fixed' }],
      },
      {
        skill: 'adversarial-review', via: 'ship', pass: 1, timestamp: ctNow2,
        status: 'clean', source: 'outside-voice', phase: 'adversarial', completed: true, converged: true,
        commit: ch1.slice(0, 7), commit_full: ch1, tree: ct1, wtree: cw2,
        findings: [],
      },
      {
        skill: 'edge-case-audit', via: 'ship', pass: 1, timestamp: ctNow3,
        status: 'clean', source: 'claude', phase: 'edge-case', completed: true, converged: true,
        commit: ch1.slice(0, 7), commit_full: ch1, tree: ct1, wtree: cw2,
        findings: [],
      },
    ]);
    const changedSum = readBranchRoundSummary(fChanged.dir, fChanged.env)!;
    expect(changedSum.rounds).toBe(1);
    expect(changedSum.records).toHaveLength(1);
  }, 120_000);

  test('Negative 1: standalone non-via:ship /adversarial-review & /edge-case-audit, disabled stubs, and bare unattributed rows stay 0 rounds', () => {
    const f = makeFixture('feat/standalone-non-ship');
    const h1 = f.head();
    const t1 = f.tree();
    const logPath = f.appendLogRows([
      // Standalone manual /adversarial-review (no via)
      {
        skill: 'adversarial-review', timestamp: '2026-12-14T10:00:00.000Z',
        status: 'issues_found', source: 'outside-voice', outside_provider: 'openai', outside_status: 'completed',
        phase: 'adversarial', completed: true, converged: true, commit_full: h1, tree: t1,
        findings: [{ fingerprint: 'docs/DEVICE_GUIDE.md:1:manual', ledger_id: 'm1', severity: 'CRITICAL', blocking: true, action: 'open' }],
      },
      // Standalone /review -> /edge-case-audit (via: 'review', NOT 'ship')
      {
        skill: 'edge-case-audit', via: 'review', timestamp: '2026-12-14T10:05:00.000Z',
        status: 'clean', source: 'claude', phase: 'edge-case', completed: true, converged: true,
        commit_full: h1, tree: t1, findings: [],
      },
      // via: 'ship' disabled/skipped stub that never started (completed: false, outside_status: 'disabled', findings: [])
      {
        skill: 'adversarial-review', via: 'ship', timestamp: '2026-12-14T10:10:00.000Z',
        status: 'unavailable', source: 'codex', outside_provider: 'codex', outside_status: 'disabled',
        phase: 'adversarial', completed: false, converged: false, commit_full: h1, tree: t1, findings: [],
      },
      // Non-executed skipped/disabled stub even with completed:true and source:'none'
      {
        skill: 'adversarial-review', via: 'ship', timestamp: '2026-12-14T10:11:00.000Z',
        status: 'skipped', source: 'none', outside_status: 'disabled',
        phase: 'adversarial', completed: true, converged: true, commit_full: h1, tree: t1, findings: [],
      },
      // Non-executed timeout/error stub
      {
        skill: 'adversarial-review', via: 'ship', timestamp: '2026-12-14T10:12:00.000Z',
        status: 'error', source: 'none', outside_status: 'timeout',
        phase: 'adversarial', completed: false, converged: false, commit_full: h1, tree: t1, findings: [],
      },
      // Non-executed unverified stub
      {
        skill: 'adversarial-review', via: 'ship', timestamp: '2026-12-14T10:13:00.000Z',
        status: 'unverified', source: 'codex', outside_status: 'unverified',
        phase: 'adversarial', completed: false, converged: false, commit_full: h1, tree: t1, findings: [],
      },
      // Size-gated gate:'skipped' stub
      {
        skill: 'adversarial-review', via: 'ship', timestamp: '2026-12-14T10:14:00.000Z',
        status: 'skipped', gate: 'skipped', phase: 'adversarial',
        completed: true, converged: true, commit_full: h1, tree: t1, findings: [],
      },
      // Bare non-execution via: 'ship' adversarial-review with no dispatch and no voice execution provenance
      {
        skill: 'adversarial-review', via: 'ship', timestamp: '2026-12-14T10:15:00.000Z',
        status: 'issues_found', completed: true, converged: false, commit_full: h1, tree: t1,
        findings: [{ fingerprint: 'docs/DEVICE_GUIDE.md:2:bare', severity: 'CRITICAL', blocking: true, action: 'open' }],
      },
    ]);

    expect(readShipReviewRows(logPath)).toEqual([]);
    const summary = readBranchRoundSummary(f.dir, f.env)!;
    expect(summary.rounds).toBe(0);
    expect(summary.records).toEqual([]);
  });

  test('Negative 2: two distinct commits/rounds with via:ship adversarial-review count as 2/2 and enforce PR_ROUND_CAP fail-closed', () => {
    const f = makeFixture('feat/two-distinct-legacy-adv');
    const h1 = f.head();
    const t1 = f.tree();
    const rev2 = f.commitFile('docs/DEVICE_GUIDE.md', '# Device Guide\n\nRound 2 revision.\n', 'docs: r2');

    // No <branch>-review-rounds.json: two genuine separate legacy rounds on distinct heads/trees.
    f.appendLogRows([
      {
        skill: 'adversarial-review', via: 'ship', timestamp: '2026-12-13T20:00:00.000Z',
        status: 'issues_found', source: 'outside-voice', outside_provider: 'openai', outside_status: 'completed',
        phase: 'adversarial', completed: true, converged: true, commit_full: h1, tree: t1,
        findings: [{ fingerprint: 'docs/DEVICE_GUIDE.md:1:r1', ledger_id: 'p1/m1', severity: 'CRITICAL', blocking: true, action: 'open' }],
      },
      {
        skill: 'adversarial-review', via: 'ship', timestamp: '2026-12-13T21:00:00.000Z',
        status: 'issues_found', source: 'outside-voice', outside_provider: 'openai', outside_status: 'completed',
        phase: 'adversarial', completed: true, converged: true, commit_full: rev2.head, tree: rev2.tree,
        findings: [{ fingerprint: 'docs/DEVICE_GUIDE.md:2:r2', ledger_id: 'p2/m1', severity: 'CRITICAL', blocking: true, action: 'open' }],
      },
    ]);

    const summary = readBranchRoundSummary(f.dir, f.env)!;
    expect(summary.rounds).toBe(2);
    expect(summary.cap - summary.rounds).toBe(0);
    expect(summary.records).toHaveLength(2);
    expect(summary.records.map(r => r.head)).toEqual([h1, rev2.head]);

    // Attempting Round 3 MUST fail closed with PR_ROUND_CAP before creating any manifest.
    f.commitFile('docs/DEVICE_GUIDE.md', '# Device Guide\n\nRound 3 attempt.\n', 'docs: r3');
    const p3Out = path.join(f.workDir, 'run/p3');
    const disp3 = f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', p3Out, '--pass', 'p3', '--', '--gate-tagged', '0']);
    expect(disp3.status).toBe(EXIT.refused);
    expect(disp3.out + disp3.err).toContain('PR_ROUND_CAP:');
    expect(fs.existsSync(p3Out)).toBe(false);

    // Distinct explicit passes (pass: 1 and pass: 2) on the exact same commit/tree also count as 2/2.
    const fSameTree = makeFixture('feat/two-passes-same-tree');
    const sh1 = fSameTree.head();
    const st1 = fSameTree.tree();
    fSameTree.appendLogRows([
      {
        skill: 'adversarial-review', via: 'ship', pass: 1, timestamp: '2026-12-14T10:00:00.000Z',
        status: 'issues_found', source: 'outside-voice', phase: 'adversarial', completed: true, converged: false,
        commit_full: sh1, tree: st1,
        findings: [{ fingerprint: 'docs/DEVICE_GUIDE.md:1:p1', severity: 'CRITICAL', blocking: true, action: 'open' }],
      },
      {
        skill: 'adversarial-review', via: 'ship', pass: 2, timestamp: '2026-12-14T10:10:00.000Z',
        status: 'issues_found', source: 'outside-voice', phase: 'adversarial', completed: true, converged: false,
        commit_full: sh1, tree: st1,
        findings: [{ fingerprint: 'docs/DEVICE_GUIDE.md:1:p2', severity: 'CRITICAL', blocking: true, action: 'open' }],
      },
    ]);
    expect(readBranchRoundSummary(fSameTree.dir, fSameTree.env)!.rounds).toBe(2);
  }, 90_000);

  test('Negative 3: merging a same-pass sibling adversarial-review row preserves all real blocking findings (and never emits ?::), blocking fail-closed at cap', () => {
    // Unit check for findingId & rowOpenBlockers across all identifier shapes + non-file-scoped omission.
    expect(findingId({ fingerprint: 'src/a.ts:1:fp' })).toBe('src/a.ts:1:fp');
    expect(findingId({ ledger_id: 'p1/adv-1' })).toBe('p1/adv-1');
    expect(findingId({ id: 'src/b.ts:9:auth' })).toBe('src/b.ts:9:auth');
    expect(findingId({ file: 'src/c.ts', line: 12, category: 'race' })).toBe('src/c.ts:12:race');
    expect(findingId({ severity: 'CRITICAL', blocking: true, action: 'open' })).toBe('');
    expect(findingId({ fingerprint: '?::' })).toBe('');
    expect(rowOpenBlockers({
      findings: [
        { fingerprint: 'src/a.ts:1:fp', severity: 'CRITICAL', blocking: true, action: 'open' },
        { id: 'src/b.ts:9:auth', severity: 'CRITICAL', blocking: true, action: 'open' },
        { file: 'src/c.ts', line: 12, category: 'race', severity: 'CRITICAL', blocking: true, action: 'open' },
        { severity: 'CRITICAL', blocking: true, action: 'open' },
      ],
    })).toEqual(['src/a.ts:1:fp', 'src/b.ts:9:auth', 'src/c.ts:12:race']);

    const f = makeFixture('feat/sibling-preserves-blockers');
    const h1 = f.head();
    const t1 = f.tree();
    expect(f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(f.workDir, 'p1'), '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);

    // Step 9 review row is clean, while same-pass sibling adversarial-review row carries real blocking findings + one non-file-scoped entry.
    f.appendLogRows([
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: '2026-12-14T12:00:00.000Z',
        status: 'clean', completed: true, converged: true, commit_full: h1, tree: t1, wtree: t1,
        review_binding: { state: 'verified', start_wtree: t1, end_wtree: t1 },
        findings: [],
      },
      {
        skill: 'adversarial-review', via: 'ship', pass: 1, timestamp: '2026-12-14T12:01:00.000Z',
        status: 'issues_found', source: 'outside-voice', outside_provider: 'openai', outside_status: 'completed',
        phase: 'adversarial', completed: true, converged: false, commit_full: h1, tree: t1, wtree: t1,
        review_binding: { state: 'verified', start_wtree: t1, end_wtree: t1 },
        findings: [
          { fingerprint: 'docs/DEVICE_GUIDE.md:5:real-blocker', severity: 'CRITICAL', blocking: true, action: 'open' },
          { id: 'docs/DEVICE_GUIDE.md:9:id-blocker', severity: 'CRITICAL', blocking: true, action: 'open' },
          { file: 'docs/DEVICE_GUIDE.md', line: 14, category: 'file-blocker', severity: 'CRITICAL', blocking: true, action: 'open' },
          { severity: 'CRITICAL', blocking: true, action: 'open', summary: 'Non-file-scoped entry' },
        ],
      },
    ]);

    const afterP1 = readBranchRoundSummary(f.dir, f.env)!;
    expect(afterP1.rounds).toBe(1);
    expect(afterP1.records).toHaveLength(1);
    expect(afterP1.records[0]?.blocking_open).toEqual([
      'docs/DEVICE_GUIDE.md:5:real-blocker',
      'docs/DEVICE_GUIDE.md:9:id-blocker',
      'docs/DEVICE_GUIDE.md:14:file-blocker',
    ]);
    expect(afterP1.unresolved_blockers).toEqual([
      'docs/DEVICE_GUIDE.md:14:file-blocker',
      'docs/DEVICE_GUIDE.md:5:real-blocker',
      'docs/DEVICE_GUIDE.md:9:id-blocker',
    ]);
    expect(afterP1.unresolved_blockers).not.toContain('?::');
    expect(afterP1.evidence.valid).toBe(false);

    // At 2/2 cap on H2 with a clean Step 9 review + real blocking finding in sibling adversarial-review,
    // unresolvedCapStopAt MUST block fail-closed (never silently waiving the sibling blocker).
    const rev2 = f.commitFile('docs/DEVICE_GUIDE.md', '# Device Guide\n\nSecond pass content.\n', 'fix: round 2');
    expect(f.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(f.workDir, 'p2'), '--pass', 'p2', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    f.appendLogRows([
      {
        skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', timestamp: '2026-12-14T12:10:00.000Z',
        status: 'clean', completed: true, converged: true, commit_full: rev2.head, tree: rev2.tree, wtree: rev2.tree,
        review_binding: { state: 'verified', start_wtree: rev2.tree, end_wtree: rev2.tree },
        findings: [],
      },
      {
        skill: 'adversarial-review', via: 'ship', pass: 2, timestamp: '2026-12-14T12:11:00.000Z',
        status: 'issues_found', source: 'outside-voice', outside_provider: 'openai', outside_status: 'completed',
        phase: 'adversarial', completed: true, converged: false, commit_full: rev2.head, tree: rev2.tree, wtree: rev2.tree,
        review_binding: { state: 'verified', start_wtree: rev2.tree, end_wtree: rev2.tree },
        findings: [
          { fingerprint: 'docs/DEVICE_GUIDE.md:20:cap-blocker', severity: 'CRITICAL', blocking: true, action: 'open' },
        ],
      },
    ]);

    const afterP2 = readBranchRoundSummary(f.dir, f.env)!;
    expect(afterP2.rounds).toBe(2);
    expect(afterP2.records).toHaveLength(2);
    expect(afterP2.records[1]?.blocking_open).toEqual(['docs/DEVICE_GUIDE.md:20:cap-blocker']);
    expect(afterP2.unresolved_blockers).toEqual(['docs/DEVICE_GUIDE.md:20:cap-blocker']);
    expect(afterP2.evidence.valid).toBe(false);

    recordCapRefusal(f.dir, f.env, { reason: 'PR_ROUND_CAP' });
    const stopCheck = unresolvedCapStopAt(f.dir, f.env, { head: rev2.head, tree: rev2.tree });
    expect(stopCheck.blocked).toBe(true);
    if (stopCheck.blocked) {
      expect(stopCheck.blockers).toEqual(['docs/DEVICE_GUIDE.md:20:cap-blocker']);
    }

    // Once the owner rules that Step 11 voice blocker on the clean Step 9 head, evidence.valid returns to true and cap-stop unblocks.
    const ruleRes = f.run('gstack-approvals', [
      'rule', '--finding', 'docs/DEVICE_GUIDE.md:20:cap-blocker', '--head', rev2.head,
      '--reason', 'accepted as disclosed note', '--words', 'ship with note', '--by', 'Owner',
      '--owner-ref', 'PR-77:issuecomment-1001',
    ]);
    expect(ruleRes.status, ruleRes.out + ruleRes.err).toBe(EXIT.ok);
    const afterRuled = readBranchRoundSummary(f.dir, f.env)!;
    expect(afterRuled.unresolved_blockers).toEqual([]);
    expect(afterRuled.evidence.valid).toBe(true);
    expect(unresolvedCapStopAt(f.dir, f.env, { head: rev2.head, tree: rev2.tree }).blocked).toBe(false);
  }, 90_000);

  test('Negative 4 (review-audit regressions): post-fix Round 2 standalone voice stays 2/2, anonymous open blocker blocks fail-closed at cap without ?::, and non-clean sibling never clears prior stop blockers', () => {
    // 4a. Post-fix Round 1 (start_wtree=T1 -> end_wtree=T2) + Round 2 standalone adversarial-review on H2/T2 (omitting pass) MUST stay 2/2.
    const fPostFix = makeFixture('feat/post-fix-r2-voice');
    const h1 = fPostFix.head();
    const t1 = fPostFix.tree();
    expect(fPostFix.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(fPostFix.workDir, 'p1'), '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    const rev2 = fPostFix.commitFile('docs/DEVICE_GUIDE.md', '# Device Guide\n\nPost-fix commit H2.\n', 'fix: post-fix');
    const tNow1 = new Date(Date.now() + 1_000).toISOString();
    const tNow2 = new Date(Date.now() + 2_000).toISOString();
    fPostFix.appendLogRows([
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: tNow1,
        status: 'issues_found', completed: true, converged: false,
        commit_full: rev2.head, tree: rev2.tree, wtree: rev2.tree,
        review_binding: { state: 'changed', start_wtree: t1, end_wtree: rev2.tree },
        findings: [{ fingerprint: 'docs/DEVICE_GUIDE.md:1:r1', severity: 'CRITICAL', blocking: true, action: 'fixed' }],
      },
      {
        skill: 'adversarial-review', via: 'ship', timestamp: tNow2,
        status: 'issues_found', source: 'outside-voice', outside_provider: 'openai', outside_status: 'completed',
        phase: 'adversarial', completed: true, converged: false,
        commit_full: rev2.head, tree: rev2.tree, wtree: rev2.tree,
        review_binding: { state: 'verified', start_wtree: rev2.tree, end_wtree: rev2.tree },
        findings: [{ fingerprint: 'docs/DEVICE_GUIDE.md:2:r2-blocker', severity: 'CRITICAL', blocking: true, action: 'open' }],
      },
    ]);
    const pfSum = readBranchRoundSummary(fPostFix.dir, fPostFix.env)!;
    expect(pfSum.rounds).toBe(2);
    expect(pfSum.records).toHaveLength(2);
    expect(pfSum.records.map(r => r.head)).toEqual([h1, rev2.head]);
    expect(pfSum.records[1]?.blocking_open).toEqual(['docs/DEVICE_GUIDE.md:2:r2-blocker']);

    // 4b. Anonymous (non-file-scoped) open blocking finding on sibling adversarial-review at 2/2 MUST NEVER certify clean or unblock cap-stop (and emits zero ?::).
    const fAnon = makeFixture('feat/anon-blocker-cap');
    const ah1 = fAnon.head();
    const at1 = fAnon.tree();
    expect(fAnon.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(fAnon.workDir, 'p1'), '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    const anNow1 = new Date(Date.now() + 1_000).toISOString();
    fAnon.appendLogRows([
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: anNow1,
        status: 'issues_found', completed: true, converged: false, commit_full: ah1, tree: at1, wtree: at1,
        review_binding: { state: 'verified', start_wtree: at1, end_wtree: at1 },
        findings: [{ fingerprint: 'docs/DEVICE_GUIDE.md:1:r1', severity: 'CRITICAL', blocking: true, action: 'fixed' }],
      },
    ]);
    const arev2 = fAnon.commitFile('docs/DEVICE_GUIDE.md', '# Device Guide\n\nRound 2 edit.\n', 'fix: r2');
    expect(fAnon.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(fAnon.workDir, 'p2'), '--pass', 'p2', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    const anNow2 = new Date(Date.now() + 2_000).toISOString();
    const anNow3 = new Date(Date.now() + 3_000).toISOString();
    fAnon.appendLogRows([
      {
        skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', timestamp: anNow2,
        status: 'clean', completed: true, converged: true, commit_full: arev2.head, tree: arev2.tree, wtree: arev2.tree,
        review_binding: { state: 'verified', start_wtree: arev2.tree, end_wtree: arev2.tree },
        findings: [],
      },
      {
        skill: 'adversarial-review', via: 'ship', pass: 2, timestamp: anNow3,
        status: 'issues_found', source: 'outside-voice', outside_provider: 'openai', outside_status: 'completed',
        phase: 'adversarial', completed: true, converged: false, commit_full: arev2.head, tree: arev2.tree, wtree: arev2.tree,
        review_binding: { state: 'verified', start_wtree: arev2.tree, end_wtree: arev2.tree },
        findings: [{ severity: 'CRITICAL', blocking: true, action: 'open', summary: 'Cross-cutting auth bypass without file path' }],
      },
    ]);
    const anonSum = readBranchRoundSummary(fAnon.dir, fAnon.env)!;
    expect(anonSum.rounds).toBe(2);
    expect(anonSum.records[1]?.status).toBe('issues_found');
    expect(anonSum.records[1]?.unlocated_blocking).toBe(true);
    expect(anonSum.records[1]?.blocking_open).toEqual([]);
    expect(anonSum.unresolved_blockers).toEqual([]);
    expect(anonSum.evidence.valid).toBe(false);
    expect(unresolvedCapStopAt(fAnon.dir, fAnon.env, { head: arev2.head, tree: arev2.tree }).blocked).toBe(true);
    recordCapRefusal(fAnon.dir, fAnon.env, { reason: 'PR_ROUND_CAP' });
    expect(unresolvedCapStopAt(fAnon.dir, fAnon.env, { head: arev2.head, tree: arev2.tree }).blocked).toBe(true);

    // 4c. A later Step 9 clean + Step 11 blocking round MUST NOT clear prior stop blockers on the same revision.
    const fStop = makeFixture('feat/stop-not-cleared-by-voice-blocker');
    const sh1 = fStop.head();
    const st1 = fStop.tree();
    expect(fStop.run('gstack-review-dispatch', ['pass', '--base', 'main', '--out', path.join(fStop.workDir, 'p1'), '--pass', 'p1', '--', '--gate-tagged', '0']).status).toBe(EXIT.ok);
    const stopLoc = branchRoundsPath(fStop.dir, fStop.env);
    const stopLedger = JSON.parse(fs.readFileSync(stopLoc.file, 'utf8'));
    stopLedger.stops.push({
      at: new Date(Date.now() + 500).toISOString(),
      head: sh1,
      tree: st1,
      rounds: 1,
      cap: 2,
      reason: 'review stop',
      unresolved_blockers: ['docs/DEVICE_GUIDE.md:1:old-stop-blocker'],
      evidence_paths: [stopLoc.reviewLog],
      source: 'stop',
    });
    fs.writeFileSync(stopLoc.file, JSON.stringify(stopLedger, null, 2) + '\n');
    const stNow1 = new Date(Date.now() + 1_500).toISOString();
    const stNow2 = new Date(Date.now() + 2_000).toISOString();
    fStop.appendLogRows([
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: stNow1,
        status: 'clean', completed: true, converged: true, commit_full: sh1, tree: st1, wtree: st1,
        review_binding: { state: 'verified', start_wtree: st1, end_wtree: st1 },
        findings: [],
      },
      {
        skill: 'adversarial-review', via: 'ship', pass: 1, timestamp: stNow2,
        status: 'issues_found', source: 'outside-voice', outside_provider: 'openai', outside_status: 'completed',
        phase: 'adversarial', completed: true, converged: false, commit_full: sh1, tree: st1, wtree: st1,
        review_binding: { state: 'verified', start_wtree: st1, end_wtree: st1 },
        findings: [{ fingerprint: 'docs/DEVICE_GUIDE.md:2:new-voice-blocker', severity: 'CRITICAL', blocking: true, action: 'open' }],
      },
    ]);
    const stopSum = readBranchRoundSummary(fStop.dir, fStop.env)!;
    expect(stopSum.unresolved_blockers).toEqual([
      'docs/DEVICE_GUIDE.md:1:old-stop-blocker',
      'docs/DEVICE_GUIDE.md:2:new-voice-blocker',
    ]);
    const stopCheck2 = unresolvedCapStopAt(fStop.dir, fStop.env, { head: sh1, tree: st1 });
    expect(stopCheck2.blocked).toBe(true);
    if (stopCheck2.blocked) {
      expect(stopCheck2.blockers).toEqual(['docs/DEVICE_GUIDE.md:1:old-stop-blocker']);
    }
  }, 120_000);

  test('Positive 3: folded voice blockers on fix-before-log rounds (changed-tree and movedCommit) classify as issues_found and unlock Captain read_only_review on a clean descendant', () => {
    const dispatchStub = (f: Fixture, passId: string) => {
      const outDir = path.join(f.workDir, passId);
      fs.mkdirSync(outDir, { recursive: true });
      const res = recordDispatchedRound(f.dir, f.env, {
        out: outDir,
        passId,
        ledger: path.join(outDir, 'review-ledger.jsonl'),
        merged: path.join(outDir, 'merged.md'),
        base: 'main',
      });
      expect(res.ok).toBe(true);
    };

    // 3a. Changed working tree before commit (movedCommit=false, VOICE_BLOCKING_OPEN_SYM folded in readShipReviewRows -> classifyReviewLogRowStatus).
    const fChanged = makeFixture('feat/folded-voice-changed-binding');
    const cH1 = fChanged.head();
    const cT1 = fChanged.tree();
    dispatchStub(fChanged, 'p1');
    const cRev2 = fChanged.commitFile('docs/DEVICE_GUIDE.md', '# Device Guide\n\nRound 1 fix.\n', 'fix: r1');
    const cH2 = cRev2.head;
    const cT2 = cRev2.tree;
    dispatchStub(fChanged, 'p2');
    const cRev3 = fChanged.commitFile('docs/DEVICE_GUIDE.md', '# Device Guide\n\nRound 2 fix.\n', 'fix: r2');
    const cH3 = cRev3.head;
    const baseMs = Date.now() + 1_000;
    fChanged.appendLogRows([
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: new Date(baseMs).toISOString(),
        status: 'clean', completed: true, converged: false, commit_full: cH1, tree: cT1, wtree: cT2,
        review_binding: { state: 'changed', start_wtree: cT1, end_wtree: cT2 },
        findings: [{ fingerprint: 'docs/DEVICE_GUIDE.md:1:r1-fixed', severity: 'CRITICAL', blocking: true, action: 'fixed' }],
      },
      {
        skill: 'adversarial-review', via: 'ship', pass: 1, timestamp: new Date(baseMs + 500).toISOString(),
        status: 'issues_found', source: 'outside-voice', outside_provider: 'openai', outside_status: 'completed',
        phase: 'adversarial', completed: true, converged: false, commit_full: cH1, tree: cT1, wtree: cT1,
        review_binding: { state: 'verified', start_wtree: cT1, end_wtree: cT1 },
        findings: [{ fingerprint: 'docs/DEVICE_GUIDE.md:10:r1-folded-voice', severity: 'CRITICAL', blocking: true, action: 'open' }],
      },
      {
        skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', timestamp: new Date(baseMs + 1_000).toISOString(),
        status: 'clean', completed: true, converged: false, commit_full: cH2, tree: cT2, wtree: cRev3.tree,
        review_binding: { state: 'changed', start_wtree: cT2, end_wtree: cRev3.tree },
        findings: [{ fingerprint: 'docs/DEVICE_GUIDE.md:2:r2-fixed', severity: 'CRITICAL', blocking: true, action: 'fixed' }],
      },
      {
        skill: 'codex-review', via: 'ship', pass: 2, timestamp: new Date(baseMs + 1_500).toISOString(),
        status: 'issues_found', completed: true, converged: false, commit_full: cH2, tree: cT2, wtree: cT2,
        review_binding: { state: 'verified', start_wtree: cT2, end_wtree: cT2 },
        findings: [{ fingerprint: 'docs/DEVICE_GUIDE.md:20:r2-folded-voice', severity: 'CRITICAL', blocking: true, action: 'open' }],
      },
    ]);

    const cSum = readBranchRoundSummary(fChanged.dir, fChanged.env)!;
    expect(cSum.rounds).toBe(2);
    expect(cSum.stops).toHaveLength(0);
    expect(cSum.unlocated_blocking).toBe(false);
    expect(cSum.records.map(r => r.status)).toEqual(['issues_found', 'issues_found']);
    expect(cSum.records[0]?.blocking_open).toEqual(['docs/DEVICE_GUIDE.md:10:r1-folded-voice']);
    expect(cSum.records[1]?.blocking_open).toEqual(['docs/DEVICE_GUIDE.md:20:r2-folded-voice']);

    const cPlanBefore = evaluateDispatchGate(fChanged.dir, fChanged.env, { kind: 'plan', nextStep: 'full', readOnly: true, postReview: true, base: 'main' })!;
    expect(cPlanBefore.allowed).toBe(false);
    expect(cPlanBefore.lines.join('\n')).toContain(`--scope "read_only_review ${cH3}"`);

    const cAuth = fChanged.run('gstack-approvals', [
      'add', '--ask', `Authorize read-only verification at ${cH3}`,
      '--scope', `read_only_review ${cH3}`,
      '--words', `Approved read-only final verification on ${cH3}`,
      '--by', 'Maintainer', '--outcome', 'approved',
    ]);
    expect(cAuth.status, cAuth.out + cAuth.err).toBe(EXIT.ok);

    const cPlanAfter = evaluateDispatchGate(fChanged.dir, fChanged.env, { kind: 'plan', nextStep: 'full', readOnly: true, base: 'main' })!;
    expect(cPlanAfter.allowed).toBe(true);
    expect(cPlanAfter.mode).toBe('read-only-verify');
    const cPassAfter = evaluateDispatchGate(fChanged.dir, fChanged.env, { kind: 'pass', nextStep: 'full', readOnly: true, base: 'main' })!;
    expect(cPassAfter.allowed).toBe(true);
    expect(cPassAfter.mode).toBe('read-only-verify');

    // 3b. Committed fixes before logging skill=review (binding.state="changed", movedCommit=true, action="fixed") with sibling voice blockers folded via coveredIdx.
    const fMoved = makeFixture('feat/moved-commit-folded-voice');
    const mH1 = fMoved.head();
    const mT1 = fMoved.tree();
    dispatchStub(fMoved, 'p1');
    const mRev2 = fMoved.commitFile('docs/DEVICE_GUIDE.md', '# Device Guide\n\nMoved commit r1 fix.\n', 'fix: moved r1');
    const mH2 = mRev2.head;
    const mT2 = mRev2.tree;
    dispatchStub(fMoved, 'p2');
    const mRev3 = fMoved.commitFile('docs/DEVICE_GUIDE.md', '# Device Guide\n\nMoved commit r2 fix.\n', 'fix: moved r2');
    const mH3 = mRev3.head;
    const mT3 = mRev3.tree;
    const mBaseMs = Date.now() + 2_000;
    fMoved.appendLogRows([
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: new Date(mBaseMs).toISOString(),
        status: 'clean', completed: true, converged: false, commit_full: mH2, tree: mT2, wtree: mT2,
        review_binding: { state: 'changed', start_wtree: mT1, end_wtree: mT2 },
        findings: [{ fingerprint: 'docs/DEVICE_GUIDE.md:1:m-r1-fixed', severity: 'CRITICAL', blocking: true, action: 'fixed' }],
      },
      {
        skill: 'codex-review', via: 'ship', pass: 1, timestamp: new Date(mBaseMs + 500).toISOString(),
        status: 'issues_found', completed: true, converged: false, commit_full: mH1, tree: mT1, wtree: mT1,
        review_binding: { state: 'verified', start_wtree: mT1, end_wtree: mT1 },
        findings: [{ fingerprint: 'docs/DEVICE_GUIDE.md:11:m-r1-voice', severity: 'CRITICAL', blocking: true, action: 'open' }],
      },
      {
        skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', timestamp: new Date(mBaseMs + 1_000).toISOString(),
        status: 'clean', completed: true, converged: false, commit_full: mH3, tree: mT3, wtree: mT3,
        review_binding: { state: 'changed', start_wtree: mT2, end_wtree: mT3 },
        findings: [{ fingerprint: 'docs/DEVICE_GUIDE.md:2:m-r2-fixed', severity: 'CRITICAL', blocking: true, action: 'fixed' }],
      },
      {
        skill: 'adversarial-review', via: 'ship', pass: 2, timestamp: new Date(mBaseMs + 1_500).toISOString(),
        status: 'issues_found', source: 'outside-voice', outside_provider: 'openai', outside_status: 'completed',
        phase: 'adversarial', completed: true, converged: false, commit_full: mH2, tree: mT2, wtree: mT2,
        review_binding: { state: 'verified', start_wtree: mT2, end_wtree: mT2 },
        findings: [{ fingerprint: 'docs/DEVICE_GUIDE.md:21:m-r2-voice', severity: 'CRITICAL', blocking: true, action: 'open' }],
      },
    ]);

    const mSum = readBranchRoundSummary(fMoved.dir, fMoved.env)!;
    expect(mSum.rounds).toBe(2);
    expect(mSum.stops).toHaveLength(0);
    expect(mSum.unlocated_blocking).toBe(false);
    expect(mSum.records.map(r => r.status)).toEqual(['issues_found', 'issues_found']);
    expect(mSum.records[0]?.blocking_open).toEqual(['docs/DEVICE_GUIDE.md:11:m-r1-voice']);
    expect(mSum.records[1]?.blocking_open).toEqual(['docs/DEVICE_GUIDE.md:21:m-r2-voice']);

    const mPlanBefore = evaluateDispatchGate(fMoved.dir, fMoved.env, { kind: 'plan', nextStep: 'full', readOnly: true, postReview: true, base: 'main' })!;
    expect(mPlanBefore.allowed).toBe(false);
    expect(mPlanBefore.lines.join('\n')).toContain(`--scope "read_only_review ${mH3}"`);

    const mAuth = fMoved.run('gstack-approvals', [
      'add', '--ask', `Authorize read-only verification at ${mH3}`,
      '--scope', `read_only_review ${mH3}`,
      '--words', `Approved moved-commit read-only verification on ${mH3}`,
      '--by', 'Maintainer', '--outcome', 'approved',
    ]);
    expect(mAuth.status, mAuth.out + mAuth.err).toBe(EXIT.ok);

    const mPlanAfter = evaluateDispatchGate(fMoved.dir, fMoved.env, { kind: 'plan', nextStep: 'full', readOnly: true, base: 'main' })!;
    expect(mPlanAfter.allowed).toBe(true);
    expect(mPlanAfter.mode).toBe('read-only-verify');
    const mPassAfter = evaluateDispatchGate(fMoved.dir, fMoved.env, { kind: 'pass', nextStep: 'full', readOnly: true, base: 'main' })!;
    expect(mPassAfter.allowed).toBe(true);
    expect(mPassAfter.mode).toBe('read-only-verify');
  }, 60_000);

  test('Negative 5: genuinely stopped rounds, hard stops, non-ancestor HEADs, dirty trees, unapproved HEADs, and active HEAD voice blockers still fail closed', () => {
    const dispatchStub = (f: Fixture, passId: string) => {
      const outDir = path.join(f.workDir, passId);
      fs.mkdirSync(outDir, { recursive: true });
      const res = recordDispatchedRound(f.dir, f.env, {
        out: outDir,
        passId,
        ledger: path.join(outDir, 'review-ledger.jsonl'),
        merged: path.join(outDir, 'merged.md'),
        base: 'main',
      });
      expect(res.ok).toBe(true);
    };

    const seedMovedCommitFixture = (branch: string) => {
      const f = makeFixture(branch);
      const h1 = f.head(), t1 = f.tree();
      dispatchStub(f, 'p1');
      const r2 = f.commitFile('docs/DEVICE_GUIDE.md', '# Device Guide\n\nNeg r1 fix.\n', 'fix: neg r1');
      const h2 = r2.head, t2 = r2.tree;
      dispatchStub(f, 'p2');
      const r3 = f.commitFile('docs/DEVICE_GUIDE.md', '# Device Guide\n\nNeg r2 fix.\n', 'fix: neg r2');
      const h3 = r3.head, t3 = r3.tree;
      const tMs = Date.now() + 1_000;
      f.appendLogRows([
        {
          skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: new Date(tMs).toISOString(),
          status: 'clean', completed: true, converged: false, commit_full: h2, tree: t2, wtree: t2,
          review_binding: { state: 'changed', start_wtree: t1, end_wtree: t2 },
          findings: [{ fingerprint: 'docs/DEVICE_GUIDE.md:1:n-r1-fixed', severity: 'CRITICAL', blocking: true, action: 'fixed' }],
        },
        {
          skill: 'codex-review', via: 'ship', pass: 1, timestamp: new Date(tMs + 500).toISOString(),
          status: 'issues_found', completed: true, converged: false, commit_full: h1, tree: t1, wtree: t1,
          review_binding: { state: 'verified', start_wtree: t1, end_wtree: t1 },
          findings: [{ fingerprint: 'docs/DEVICE_GUIDE.md:11:n-r1-voice', severity: 'CRITICAL', blocking: true, action: 'open' }],
        },
        {
          skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', timestamp: new Date(tMs + 1_000).toISOString(),
          status: 'clean', completed: true, converged: false, commit_full: h3, tree: t3, wtree: t3,
          review_binding: { state: 'changed', start_wtree: t2, end_wtree: t3 },
          findings: [{ fingerprint: 'docs/DEVICE_GUIDE.md:2:n-r2-fixed', severity: 'CRITICAL', blocking: true, action: 'fixed' }],
        },
        {
          skill: 'adversarial-review', via: 'ship', pass: 2, timestamp: new Date(tMs + 1_500).toISOString(),
          status: 'issues_found', source: 'outside-voice', outside_provider: 'openai', outside_status: 'completed',
          phase: 'adversarial', completed: true, converged: false, commit_full: h2, tree: t2, wtree: t2,
          review_binding: { state: 'verified', start_wtree: t2, end_wtree: t2 },
          findings: [{ fingerprint: 'docs/DEVICE_GUIDE.md:21:n-r2-voice', severity: 'CRITICAL', blocking: true, action: 'open' }],
        },
      ]);
      return { f, h1, t1, h2, t2, h3, t3 };
    };

    // 5a. Unapproved HEAD, wrong-HEAD approval, self-actor approval, dirty tree, and active HEAD voice blocker.
    const { f, h2, h3, t3 } = seedMovedCommitFixture('feat/folded-voice-neg-controls');
    expect(evaluateDispatchGate(f.dir, f.env, { kind: 'plan', nextStep: 'full', readOnly: true, base: 'main' })?.allowed).toBe(false);
    expect(f.run('gstack-approvals', [
      'add', '--ask', 'wrong head', '--scope', `read_only_review ${h2}`,
      '--words', 'approved old head', '--by', 'Maintainer', '--outcome', 'approved',
    ]).status).toBe(EXIT.ok);
    expect(f.run('gstack-approvals', [
      'add', '--ask', 'self actor', '--scope', `read_only_review ${h3}`,
      '--words', 'self approved', '--by', 'gstack', '--outcome', 'approved',
    ]).status).toBe(EXIT.ok);
    expect(evaluateDispatchGate(f.dir, f.env, { kind: 'plan', nextStep: 'full', readOnly: true, base: 'main' })?.allowed).toBe(false);

    // Valid Captain approval on h3 works on clean tree, then dirty tree MUST block fail-closed.
    expect(f.run('gstack-approvals', [
      'add', '--ask', `ro ${h3}`, '--scope', `read_only_review ${h3}`,
      '--words', `Approved read-only at ${h3}`, '--by', 'Maintainer', '--outcome', 'approved',
    ]).status).toBe(EXIT.ok);
    expect(evaluateDispatchGate(f.dir, f.env, { kind: 'plan', nextStep: 'full', readOnly: true, base: 'main' })?.allowed).toBe(true);

    const docPath = path.join(f.dir, 'docs/DEVICE_GUIDE.md');
    const cleanBody = fs.readFileSync(docPath, 'utf8');
    fs.appendFileSync(docPath, '\nDirty uncommitted line.\n');
    const dirtyGate = evaluateDispatchGate(f.dir, f.env, { kind: 'plan', nextStep: 'full', readOnly: true, base: 'main' })!;
    expect(dirtyGate.allowed).toBe(false);
    expect(dirtyGate.lines.join('\n')).not.toContain('read_only_review');
    fs.writeFileSync(docPath, cleanBody);

    // Active unresolved voice blocker at current HEAD h3 MUST block even with valid approval.
    f.appendLogRows([
      {
        skill: 'codex-review', via: 'ship', pass: 3, timestamp: new Date(Date.now() + 5_000).toISOString(),
        status: 'issues_found', completed: true, converged: false, commit_full: h3, tree: t3, wtree: t3,
        review_binding: { state: 'verified', start_wtree: t3, end_wtree: t3 },
        findings: [{ fingerprint: 'docs/DEVICE_GUIDE.md:30:head-live-blocker', severity: 'CRITICAL', blocking: true, action: 'open' }],
      },
    ]);
    expect(evaluateDispatchGate(f.dir, f.env, { kind: 'plan', nextStep: 'full', readOnly: true, base: 'main' })?.allowed).toBe(false);

    // 5b. Hard permanent stop lock (stops > 0, explicit_human_stop) MUST fail closed even with valid Captain read_only_review approval.
    const hard = seedMovedCommitFixture('feat/hard-stop-voice-neg');
    const hardLoc = branchRoundsPath(hard.f.dir, hard.f.env);
    const hardLedger = JSON.parse(fs.readFileSync(hardLoc.file, 'utf8'));
    hardLedger.stops.push({
      at: new Date(Date.now() + 5_000).toISOString(),
      head: hard.h2,
      tree: hard.t2,
      rounds: 2,
      cap: 2,
      reason: 'explicit human stop lock',
      unresolved_blockers: ['docs/DEVICE_GUIDE.md:21:n-r2-voice'],
      evidence_paths: [hardLoc.reviewLog],
      source: 'stop',
      explicit_human_stop: true,
    });
    fs.writeFileSync(hardLoc.file, JSON.stringify(hardLedger, null, 2) + '\n');
    expect(hard.f.run('gstack-approvals', [
      'add', '--ask', `ro ${hard.h3}`, '--scope', `read_only_review ${hard.h3}`,
      '--words', `Approved read-only at ${hard.h3}`, '--by', 'Maintainer', '--outcome', 'approved',
    ]).status).toBe(EXIT.ok);
    const hardGate = evaluateDispatchGate(hard.f.dir, hard.f.env, { kind: 'plan', nextStep: 'full', readOnly: true, base: 'main' })!;
    expect(hardGate.allowed).toBe(false);
    expect(hardGate.reason).toContain('stop_retroactive_unlock_forbidden');

    // 5c. Explicitly stopped/incomplete skill=review rows (status="stopped" / completed=false) MUST stay status="stopped" even when sibling voice rows attach open blockers, keeping read_only_review blocked.
    const fStopped = makeFixture('feat/explicit-stopped-voice-neg');
    const sH1 = fStopped.head(), sT1 = fStopped.tree();
    dispatchStub(fStopped, 'p1');
    const sRev2 = fStopped.commitFile('docs/DEVICE_GUIDE.md', '# Device Guide\n\nStopped r1 next.\n', 'fix: s1');
    const sH2 = sRev2.head, sT2 = sRev2.tree;
    dispatchStub(fStopped, 'p2');
    const sRev3 = fStopped.commitFile('docs/DEVICE_GUIDE.md', '# Device Guide\n\nStopped r2 next.\n', 'fix: s2');
    const sH3 = sRev3.head;
    const sMs = Date.now() + 1_000;
    fStopped.appendLogRows([
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: new Date(sMs).toISOString(),
        status: 'stopped', completed: false, converged: false, commit_full: sH1, tree: sT1, wtree: sT1,
        review_binding: { state: 'incomplete', start_wtree: sT1, end_wtree: sT1 },
        findings: [],
      },
      {
        skill: 'codex-review', via: 'ship', pass: 1, timestamp: new Date(sMs + 500).toISOString(),
        status: 'issues_found', completed: true, converged: false, commit_full: sH1, tree: sT1, wtree: sT1,
        review_binding: { state: 'verified', start_wtree: sT1, end_wtree: sT1 },
        findings: [{ fingerprint: 'docs/DEVICE_GUIDE.md:11:stopped-r1-voice', severity: 'CRITICAL', blocking: true, action: 'open' }],
      },
      {
        skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', timestamp: new Date(sMs + 1_000).toISOString(),
        status: 'stopped', completed: false, converged: false, commit_full: sH2, tree: sT2, wtree: sT2,
        review_binding: { state: 'incomplete', start_wtree: sT2, end_wtree: sT2 },
        findings: [],
      },
      {
        skill: 'adversarial-review', via: 'ship', pass: 2, timestamp: new Date(sMs + 1_500).toISOString(),
        status: 'issues_found', source: 'outside-voice', outside_provider: 'openai', outside_status: 'completed',
        phase: 'adversarial', completed: true, converged: false, commit_full: sH2, tree: sT2, wtree: sT2,
        review_binding: { state: 'verified', start_wtree: sT2, end_wtree: sT2 },
        findings: [{ fingerprint: 'docs/DEVICE_GUIDE.md:21:stopped-r2-voice', severity: 'CRITICAL', blocking: true, action: 'open' }],
      },
    ]);
    const stoppedSum = readBranchRoundSummary(fStopped.dir, fStopped.env)!;
    expect(stoppedSum.records.map(r => r.status)).toEqual(['stopped', 'stopped']);
    expect(stoppedSum.records[0]?.blocking_open).toEqual(['docs/DEVICE_GUIDE.md:11:stopped-r1-voice']);
    expect(stoppedSum.records[1]?.blocking_open).toEqual(['docs/DEVICE_GUIDE.md:21:stopped-r2-voice']);
    expect(fStopped.run('gstack-approvals', [
      'add', '--ask', `ro ${sH3}`, '--scope', `read_only_review ${sH3}`,
      '--words', `Approved read-only at ${sH3}`, '--by', 'Maintainer', '--outcome', 'approved',
    ]).status).toBe(EXIT.ok);
    expect(evaluateDispatchGate(fStopped.dir, fStopped.env, { kind: 'plan', nextStep: 'full', readOnly: true, base: 'main' })?.allowed).toBe(false);

    // 5d. Non-ancestor HEAD (diverged branch reset off main) MUST fail closed even with valid Captain read_only_review approval.
    const div = seedMovedCommitFixture('feat/non-ancestor-voice-neg');
    div.f.git('checkout', '-B', 'feat/non-ancestor-voice-neg', 'main');
    const divCommit = div.f.commitFile('docs/DEVICE_GUIDE.md', '# Device Guide\n\nDiverged unrelated history.\n', 'feat: diverged');
    expect(div.f.run('gstack-approvals', [
      'add', '--ask', `ro ${divCommit.head}`, '--scope', `read_only_review ${divCommit.head}`,
      '--words', `Approved read-only at ${divCommit.head}`, '--by', 'Maintainer', '--outcome', 'approved',
    ]).status).toBe(EXIT.ok);
    expect(evaluateDispatchGate(div.f.dir, div.f.env, { kind: 'plan', nextStep: 'full', readOnly: true, base: 'main' })?.allowed).toBe(false);

    // 5e. Cancelled/aborted/uncaptured or omitted-completed review rows with direct-folded voice blockers MUST stay status="stopped" and fail closed.
    const fCancel = makeFixture('feat/cancelled-aborted-direct-fold');
    const xH1 = fCancel.head(), xT1 = fCancel.tree();
    dispatchStub(fCancel, 'p1');
    const xRev2 = fCancel.commitFile('docs/DEVICE_GUIDE.md', '# Device Guide\n\nCancel r1 next.\n', 'fix: x1');
    const xH2 = xRev2.head, xT2 = xRev2.tree;
    dispatchStub(fCancel, 'p2');
    const xRev3 = fCancel.commitFile('docs/DEVICE_GUIDE.md', '# Device Guide\n\nCancel r2 next.\n', 'fix: x2');
    const xH3 = xRev3.head;
    const xMs = Date.now() + 2_000;
    fCancel.appendLogRows([
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: new Date(xMs).toISOString(),
        status: 'cancelled', converged: false, commit_full: xH1, tree: xT1, wtree: xT1,
        review_binding: { state: 'verified', start_wtree: xT1, end_wtree: xT1 },
        findings: [],
      },
      {
        skill: 'codex-review', via: 'ship', pass: 1, timestamp: new Date(xMs + 500).toISOString(),
        status: 'issues_found', completed: true, converged: false, commit_full: xH1, tree: xT1, wtree: xT1,
        review_binding: { state: 'verified', start_wtree: xT1, end_wtree: xT1 },
        findings: [{ fingerprint: 'docs/DEVICE_GUIDE.md:11:cancel-r1-voice', severity: 'CRITICAL', blocking: true, action: 'open' }],
      },
      {
        skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', timestamp: new Date(xMs + 1_000).toISOString(),
        status: 'aborted', completed: true, converged: false, commit_full: xH2, tree: xT2, wtree: xT2,
        review_binding: { state: 'verified', start_wtree: xT2, end_wtree: xT2 },
        findings: [],
      },
      {
        skill: 'adversarial-review', via: 'ship', pass: 2, timestamp: new Date(xMs + 1_500).toISOString(),
        status: 'issues_found', source: 'outside-voice', outside_provider: 'openai', outside_status: 'completed',
        phase: 'adversarial', completed: true, converged: false, commit_full: xH2, tree: xT2, wtree: xT2,
        review_binding: { state: 'verified', start_wtree: xT2, end_wtree: xT2 },
        findings: [{ fingerprint: 'docs/DEVICE_GUIDE.md:21:abort-r2-voice', severity: 'CRITICAL', blocking: true, action: 'open' }],
      },
    ]);
    const cancelSum = readBranchRoundSummary(fCancel.dir, fCancel.env)!;
    expect(cancelSum.records.map(r => r.status)).toEqual(['stopped', 'stopped']);
    expect(cancelSum.records[0]?.blocking_open).toEqual(['docs/DEVICE_GUIDE.md:11:cancel-r1-voice']);
    expect(cancelSum.records[1]?.blocking_open).toEqual(['docs/DEVICE_GUIDE.md:21:abort-r2-voice']);
    expect(fCancel.run('gstack-approvals', [
      'add', '--ask', `ro ${xH3}`, '--scope', `read_only_review ${xH3}`,
      '--words', `Approved read-only at ${xH3}`, '--by', 'Maintainer', '--outcome', 'approved',
    ]).status).toBe(EXIT.ok);
    expect(evaluateDispatchGate(fCancel.dir, fCancel.env, { kind: 'plan', nextStep: 'full', readOnly: true, base: 'main' })?.allowed).toBe(false);

    // 5f. Explicitly stopped rounds whose sibling voice rows carry unlocated/anonymous blockers MUST stay status="stopped" while preserving unlocated_blocking=true.
    const fUnloc = makeFixture('feat/stopped-unlocated-voice-neg');
    const uH1 = fUnloc.head(), uT1 = fUnloc.tree();
    dispatchStub(fUnloc, 'p1');
    const uRev2 = fUnloc.commitFile('docs/DEVICE_GUIDE.md', '# Device Guide\n\nUnloc r1 next.\n', 'fix: u1');
    const uH2 = uRev2.head, uT2 = uRev2.tree;
    dispatchStub(fUnloc, 'p2');
    const uRev3 = fUnloc.commitFile('docs/DEVICE_GUIDE.md', '# Device Guide\n\nUnloc r2 next.\n', 'fix: u2');
    const uH3 = uRev3.head;
    const uMs = Date.now() + 3_000;
    fUnloc.appendLogRows([
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: new Date(uMs).toISOString(),
        status: 'stopped', completed: false, converged: false, commit_full: uH1, tree: uT1, wtree: uT1,
        review_binding: { state: 'incomplete', start_wtree: uT1, end_wtree: uT1 },
        findings: [],
      },
      {
        skill: 'codex-review', via: 'ship', pass: 1, timestamp: new Date(uMs + 500).toISOString(),
        status: 'issues_found', completed: true, converged: false, commit_full: uH1, tree: uT1, wtree: uT1,
        review_binding: { state: 'verified', start_wtree: uT1, end_wtree: uT1 },
        findings: [
          { fingerprint: 'docs/DEVICE_GUIDE.md:11:unloc-r1-voice', severity: 'CRITICAL', blocking: true, action: 'open' },
          { severity: 'CRITICAL', blocking: true, action: 'open', summary: 'Anonymous blocker on stopped r1' },
        ],
      },
      {
        skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', timestamp: new Date(uMs + 1_000).toISOString(),
        status: 'stopped', completed: false, converged: false, commit_full: uH2, tree: uT2, wtree: uT2,
        review_binding: { state: 'incomplete', start_wtree: uT2, end_wtree: uT2 },
        findings: [],
      },
      {
        skill: 'adversarial-review', via: 'ship', pass: 2, timestamp: new Date(uMs + 1_500).toISOString(),
        status: 'issues_found', source: 'outside-voice', outside_provider: 'openai', outside_status: 'completed',
        phase: 'adversarial', completed: true, converged: false, commit_full: uH2, tree: uT2, wtree: uT2,
        review_binding: { state: 'verified', start_wtree: uT2, end_wtree: uT2 },
        findings: [
          { fingerprint: 'docs/DEVICE_GUIDE.md:21:unloc-r2-voice', severity: 'CRITICAL', blocking: true, action: 'open' },
          { severity: 'CRITICAL', blocking: true, action: 'open', summary: 'Anonymous blocker on stopped r2' },
        ],
      },
    ]);
    const unlocSum = readBranchRoundSummary(fUnloc.dir, fUnloc.env)!;
    expect(unlocSum.records.map(r => r.status)).toEqual(['stopped', 'stopped']);
    expect(unlocSum.records.map(r => r.unlocated_blocking)).toEqual([true, true]);
    expect(fUnloc.run('gstack-approvals', [
      'add', '--ask', `ro ${uH3}`, '--scope', `read_only_review ${uH3}`,
      '--words', `Approved read-only at ${uH3}`, '--by', 'Maintainer', '--outcome', 'approved',
    ]).status).toBe(EXIT.ok);
    expect(evaluateDispatchGate(fUnloc.dir, fUnloc.env, { kind: 'plan', nextStep: 'full', readOnly: true, base: 'main' })?.allowed).toBe(false);

    // 5g. Duplicate same-pass cancelled row (dupPassIdx) and pre-ledger stopped rows without dispatchStub (pushedIdx) stay status="stopped".
    const fDupPre = makeFixture('feat/dup-and-preledger-stopped');
    const dH1 = fDupPre.head(), dT1 = fDupPre.tree();
    const dRev2 = fDupPre.commitFile('docs/DEVICE_GUIDE.md', '# Device Guide\n\nDup r1 next.\n', 'fix: d1');
    const dH2 = dRev2.head, dT2 = dRev2.tree;
    const dRev3 = fDupPre.commitFile('docs/DEVICE_GUIDE.md', '# Device Guide\n\nDup r2 next.\n', 'fix: d2');
    const dH3 = dRev3.head;
    const dMs = Date.now() + 4_000;
    fDupPre.appendLogRows([
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: new Date(dMs).toISOString(),
        status: 'stopped', completed: false, converged: false, commit_full: dH1, tree: dT1, wtree: dT1,
        review_binding: { state: 'incomplete', start_wtree: dT1, end_wtree: dT1 },
        findings: [],
      },
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: new Date(dMs + 200).toISOString(),
        status: 'cancelled', completed: false, converged: false, commit_full: dH1, tree: dT1, wtree: dT1,
        review_binding: { state: 'incomplete', start_wtree: dT1, end_wtree: dT1 },
        findings: [],
      },
      {
        skill: 'codex-review', via: 'ship', pass: 1, timestamp: new Date(dMs + 500).toISOString(),
        status: 'issues_found', completed: true, converged: false, commit_full: dH1, tree: dT1, wtree: dT1,
        review_binding: { state: 'verified', start_wtree: dT1, end_wtree: dT1 },
        findings: [{ fingerprint: 'docs/DEVICE_GUIDE.md:11:dup-r1-voice', severity: 'CRITICAL', blocking: true, action: 'open' }],
      },
      {
        skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', timestamp: new Date(dMs + 1_000).toISOString(),
        status: 'stopped', completed: false, converged: false, commit_full: dH2, tree: dT2, wtree: dT2,
        review_binding: { state: 'incomplete', start_wtree: dT2, end_wtree: dT2 },
        findings: [],
      },
      {
        skill: 'adversarial-review', via: 'ship', pass: 2, timestamp: new Date(dMs + 1_500).toISOString(),
        status: 'issues_found', source: 'outside-voice', outside_provider: 'openai', outside_status: 'completed',
        phase: 'adversarial', completed: true, converged: false, commit_full: dH2, tree: dT2, wtree: dT2,
        review_binding: { state: 'verified', start_wtree: dT2, end_wtree: dT2 },
        findings: [{ fingerprint: 'docs/DEVICE_GUIDE.md:21:pre-r2-voice', severity: 'CRITICAL', blocking: true, action: 'open' }],
      },
    ]);
    const dupPreSum = readBranchRoundSummary(fDupPre.dir, fDupPre.env)!;
    expect(dupPreSum.records.map(r => r.status)).toEqual(['stopped', 'stopped']);
    expect(dupPreSum.records[0]?.blocking_open).toEqual(['docs/DEVICE_GUIDE.md:11:dup-r1-voice']);
    expect(dupPreSum.records[1]?.blocking_open).toEqual(['docs/DEVICE_GUIDE.md:21:pre-r2-voice']);
    expect(fDupPre.run('gstack-approvals', [
      'add', '--ask', `ro ${dH3}`, '--scope', `read_only_review ${dH3}`,
      '--words', `Approved read-only at ${dH3}`, '--by', 'Maintainer', '--outcome', 'approved',
    ]).status).toBe(EXIT.ok);
    expect(evaluateDispatchGate(fDupPre.dir, fDupPre.env, { kind: 'plan', nextStep: 'full', readOnly: true, base: 'main' })?.allowed).toBe(false);

    // 5h. Independent status="clean" guard checks: uncaptured binding, omitted completed, omitted review_binding, and narrowed fix-range rows MUST stay status="stopped" and fail closed.
    const fGuards = makeFixture('feat/clean-binding-completed-guards');
    const gH1 = fGuards.head(), gT1 = fGuards.tree();
    dispatchStub(fGuards, 'p1');
    const gRev2 = fGuards.commitFile('docs/DEVICE_GUIDE.md', '# Device Guide\n\nGuards r1 next.\n', 'fix: g1');
    const gH2 = gRev2.head, gT2 = gRev2.tree;
    dispatchStub(fGuards, 'p2');
    const gRev3 = fGuards.commitFile('docs/DEVICE_GUIDE.md', '# Device Guide\n\nGuards r2 next.\n', 'fix: g2');
    const gH3 = gRev3.head;
    const gMs = Date.now() + 5_000;
    fGuards.appendLogRows([
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: new Date(gMs).toISOString(),
        status: 'clean', completed: true, converged: false, commit_full: gH1, tree: gT1, wtree: gT1,
        review_binding: { state: 'uncaptured', start_wtree: gT1, end_wtree: gT1 },
        findings: [],
      },
      {
        skill: 'codex-review', via: 'ship', pass: 1, timestamp: new Date(gMs + 300).toISOString(),
        status: 'issues_found', completed: true, converged: false, commit_full: gH1, tree: gT1, wtree: gT1,
        review_binding: { state: 'verified', start_wtree: gT1, end_wtree: gT1 },
        findings: [{ fingerprint: 'docs/DEVICE_GUIDE.md:11:uncap-r1-voice', severity: 'CRITICAL', blocking: true, action: 'open' }],
      },
      {
        skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', timestamp: new Date(gMs + 600).toISOString(),
        status: 'clean', converged: false, commit_full: gH2, tree: gT2, wtree: gT2,
        review_binding: { state: 'verified', start_wtree: gT2, end_wtree: gT2 },
        findings: [],
      },
      {
        skill: 'adversarial-review', via: 'ship', pass: 2, timestamp: new Date(gMs + 900).toISOString(),
        status: 'issues_found', source: 'outside-voice', outside_provider: 'openai', outside_status: 'completed',
        phase: 'adversarial', completed: true, converged: false, commit_full: gH2, tree: gT2, wtree: gT2,
        review_binding: { state: 'verified', start_wtree: gT2, end_wtree: gT2 },
        findings: [{ fingerprint: 'docs/DEVICE_GUIDE.md:21:nocomp-r2-voice', severity: 'CRITICAL', blocking: true, action: 'open' }],
      },
    ]);
    const guardSum1 = readBranchRoundSummary(fGuards.dir, fGuards.env)!;
    expect(guardSum1.records.map(r => r.status)).toEqual(['stopped', 'stopped']);
    expect(fGuards.run('gstack-approvals', [
      'add', '--ask', 'ro ' + gH3, '--scope', 'read_only_review ' + gH3,
      '--words', 'Approved read-only at ' + gH3, '--by', 'Maintainer', '--outcome', 'approved',
    ]).status).toBe(EXIT.ok);
    expect(evaluateDispatchGate(fGuards.dir, fGuards.env, { kind: 'plan', nextStep: 'full', readOnly: true, base: 'main' })?.allowed).toBe(false);

    // 5h-2. Unbound (missing review_binding) and fix-range rows with status="clean", completed=true + voice blockers MUST stay status="stopped" and fail closed.
    const fUnbound = makeFixture('feat/unbound-and-fixrange-guards');
    const bH1 = fUnbound.head(), bT1 = fUnbound.tree();
    dispatchStub(fUnbound, 'p1');
    const bRev2 = fUnbound.commitFile('docs/DEVICE_GUIDE.md', '# Device Guide\n\nUnbound r1 next.\n', 'fix: b1');
    const bH2 = bRev2.head, bT2 = bRev2.tree;
    dispatchStub(fUnbound, 'p2');
    const bRev3 = fUnbound.commitFile('docs/DEVICE_GUIDE.md', '# Device Guide\n\nUnbound r2 next.\n', 'fix: b2');
    const bH3 = bRev3.head;
    const bMs = Date.now() + 6_000;
    fUnbound.appendLogRows([
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: new Date(bMs).toISOString(),
        status: 'clean', completed: true, converged: false, commit_full: bH1, tree: bT1, wtree: bT1,
        findings: [],
      },
      {
        skill: 'codex-review', via: 'ship', pass: 1, timestamp: new Date(bMs + 300).toISOString(),
        status: 'issues_found', completed: true, converged: false, commit_full: bH1, tree: bT1, wtree: bT1,
        review_binding: { state: 'verified', start_wtree: bT1, end_wtree: bT1 },
        findings: [{ fingerprint: 'docs/DEVICE_GUIDE.md:11:unbound-r1-voice', severity: 'CRITICAL', blocking: true, action: 'open' }],
      },
      {
        skill: 'review', via: 'ship', pass: 2, scope: 'fix-range', review_scope: 'fix-range', timestamp: new Date(bMs + 600).toISOString(),
        status: 'clean', completed: true, converged: false, commit_full: bH2, tree: bT2, wtree: bRev3.tree,
        review_binding: { state: 'changed', start_wtree: bT2, end_wtree: bRev3.tree },
        findings: [],
      },
      {
        skill: 'adversarial-review', via: 'ship', pass: 2, timestamp: new Date(bMs + 900).toISOString(),
        status: 'issues_found', source: 'outside-voice', outside_provider: 'openai', outside_status: 'completed',
        phase: 'adversarial', completed: true, converged: false, commit_full: bH2, tree: bT2, wtree: bT2,
        review_binding: { state: 'verified', start_wtree: bT2, end_wtree: bT2 },
        findings: [{ fingerprint: 'docs/DEVICE_GUIDE.md:21:fixrange-r2-voice', severity: 'CRITICAL', blocking: true, action: 'open' }],
      },
    ]);
    const unboundSum = readBranchRoundSummary(fUnbound.dir, fUnbound.env)!;
    expect(unboundSum.records.every(r => r.status === 'stopped' || r.status === 'in_progress')).toBe(true);
    expect(fUnbound.run('gstack-approvals', [
      'add', '--ask', 'ro ' + bH3, '--scope', 'read_only_review ' + bH3,
      '--words', 'Approved read-only at ' + bH3, '--by', 'Maintainer', '--outcome', 'approved',
    ]).status).toBe(EXIT.ok);
    expect(evaluateDispatchGate(fUnbound.dir, fUnbound.env, { kind: 'plan', nextStep: 'full', readOnly: true, base: 'main' })?.allowed).toBe(false);

    // 5i. Later same-pass stopped/cancelled duplicate row (dupPassIdx) MUST clear promotableFoldIdx so neither direct-folded nor coveredIdx voice blockers promote the pass.
    const fSticky = makeFixture('feat/dup-pass-clears-promotable');
    const kH1 = fSticky.head(), kT1 = fSticky.tree();
    dispatchStub(fSticky, 'p1');
    const kRev2 = fSticky.commitFile('docs/DEVICE_GUIDE.md', '# Device Guide\n\nSticky r1 next.\n', 'fix: k1');
    const kH2 = kRev2.head, kT2 = kRev2.tree;
    dispatchStub(fSticky, 'p2');
    const kRev3 = fSticky.commitFile('docs/DEVICE_GUIDE.md', '# Device Guide\n\nSticky r2 next.\n', 'fix: k2');
    const kH3 = kRev3.head, kT3 = kRev3.tree;
    const kMs = Date.now() + 7_000;
    fSticky.appendLogRows([
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: new Date(kMs).toISOString(),
        status: 'clean', completed: true, converged: true, commit_full: kH1, tree: kT1, wtree: kT1,
        review_binding: { state: 'verified', start_wtree: kT1, end_wtree: kT1 },
        findings: [],
      },
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: new Date(kMs + 200).toISOString(),
        status: 'cancelled', completed: false, converged: false, commit_full: kH1, tree: kT1, wtree: kT1,
        review_binding: { state: 'verified', start_wtree: kT1, end_wtree: kT1 },
        findings: [],
      },
      {
        skill: 'codex-review', via: 'ship', pass: 1, timestamp: new Date(kMs + 400).toISOString(),
        status: 'issues_found', completed: true, converged: false, commit_full: kH1, tree: kT1, wtree: kT1,
        review_binding: { state: 'verified', start_wtree: kT1, end_wtree: kT1 },
        findings: [{ fingerprint: 'docs/DEVICE_GUIDE.md:11:sticky-r1-voice', severity: 'CRITICAL', blocking: true, action: 'open' }],
      },
      {
        skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', timestamp: new Date(kMs + 600).toISOString(),
        status: 'clean', completed: true, converged: false, commit_full: kH2, tree: kT2, wtree: kT3,
        review_binding: { state: 'changed', start_wtree: kT2, end_wtree: kT3 },
        findings: [],
      },
      {
        skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', timestamp: new Date(kMs + 800).toISOString(),
        status: 'stopped', completed: false, converged: false, commit_full: kH2, tree: kT2, wtree: kT2,
        review_binding: { state: 'incomplete', start_wtree: kT2, end_wtree: kT2 },
        findings: [],
      },
      {
        skill: 'adversarial-review', via: 'ship', pass: 2, timestamp: new Date(kMs + 1_000).toISOString(),
        status: 'issues_found', source: 'outside-voice', outside_provider: 'openai', outside_status: 'completed',
        phase: 'adversarial', completed: true, converged: false, commit_full: kH2, tree: kT2, wtree: kT2,
        review_binding: { state: 'verified', start_wtree: kT2, end_wtree: kT2 },
        findings: [{ fingerprint: 'docs/DEVICE_GUIDE.md:21:sticky-r2-voice', severity: 'CRITICAL', blocking: true, action: 'open' }],
      },
    ]);
    const stickySum = readBranchRoundSummary(fSticky.dir, fSticky.env)!;
    expect(stickySum.records.map(r => r.status)).toEqual(['stopped', 'stopped']);
    expect(fSticky.run('gstack-approvals', [
      'add', '--ask', 'ro ' + kH3, '--scope', 'read_only_review ' + kH3,
      '--words', 'Approved read-only at ' + kH3, '--by', 'Maintainer', '--outcome', 'approved',
    ]).status).toBe(EXIT.ok);
    expect(evaluateDispatchGate(fSticky.dir, fSticky.env, { kind: 'plan', nextStep: 'full', readOnly: true, base: 'main' })?.allowed).toBe(false);

    // 5i-2. movedCommit changed-binding review followed by same-pass stopped duplicate MUST clear promotableFoldIdx before coveredIdx voice fold.
    const fStickyMoved = makeFixture('feat/dup-pass-moved-clears-promotable');
    const smH1 = fStickyMoved.head(), smT1 = fStickyMoved.tree();
    dispatchStub(fStickyMoved, 'p1');
    const smRev2 = fStickyMoved.commitFile('docs/DEVICE_GUIDE.md', '# Device Guide\n\nMoved sticky r1.\n', 'fix: sm1');
    const smH2 = smRev2.head, smT2 = smRev2.tree;
    dispatchStub(fStickyMoved, 'p2');
    const smRev3 = fStickyMoved.commitFile('docs/DEVICE_GUIDE.md', '# Device Guide\n\nMoved sticky r2.\n', 'fix: sm2');
    const smH3 = smRev3.head, smT3 = smRev3.tree;
    const smMs = Date.now() + 7_500;
    fStickyMoved.appendLogRows([
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: new Date(smMs).toISOString(),
        status: 'stopped', completed: false, converged: false, commit_full: smH1, tree: smT1, wtree: smT1,
        review_binding: { state: 'incomplete', start_wtree: smT1, end_wtree: smT1 },
        findings: [],
      },
      {
        skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', timestamp: new Date(smMs + 300).toISOString(),
        status: 'clean', completed: true, converged: false, commit_full: smH3, tree: smT3, wtree: smT3,
        review_binding: { state: 'changed', start_wtree: smT2, end_wtree: smT3 },
        findings: [],
      },
      {
        skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', timestamp: new Date(smMs + 600).toISOString(),
        status: 'stopped', completed: false, converged: false, commit_full: smH2, tree: smT2, wtree: smT2,
        review_binding: { state: 'incomplete', start_wtree: smT2, end_wtree: smT2 },
        findings: [],
      },
      {
        skill: 'adversarial-review', via: 'ship', pass: 2, timestamp: new Date(smMs + 900).toISOString(),
        status: 'issues_found', source: 'outside-voice', outside_provider: 'openai', outside_status: 'completed',
        phase: 'adversarial', completed: true, converged: false, commit_full: smH2, tree: smT2, wtree: smT2,
        review_binding: { state: 'verified', start_wtree: smT2, end_wtree: smT2 },
        findings: [{ fingerprint: 'docs/DEVICE_GUIDE.md:21:sm-r2-voice', severity: 'CRITICAL', blocking: true, action: 'open' }],
      },
    ]);
    const stickyMovedSum = readBranchRoundSummary(fStickyMoved.dir, fStickyMoved.env)!;
    expect(stickyMovedSum.records.map(r => r.status)).toEqual(['stopped', 'stopped']);
    expect(fStickyMoved.run('gstack-approvals', [
      'add', '--ask', 'ro ' + smH3, '--scope', 'read_only_review ' + smH3,
      '--words', 'Approved read-only at ' + smH3, '--by', 'Maintainer', '--outcome', 'approved',
    ]).status).toBe(EXIT.ok);
    expect(evaluateDispatchGate(fStickyMoved.dir, fStickyMoved.env, { kind: 'plan', nextStep: 'full', readOnly: true, base: 'main' })?.allowed).toBe(false);

    // 5j. Non-converged incomplete, status="completed", and unchanged-tree changed rows MUST NOT promote to issues_found or certify evidence/scoped-priors when a voice blocker folds in.
    const fInc = makeFixture('feat/incomplete-voice-never-certifies');
    const incH1 = fInc.head(), incT1 = fInc.tree();
    dispatchStub(fInc, 'p1');
    const incMs = Date.now() + 8_000;
    fInc.appendLogRows([
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: new Date(incMs).toISOString(),
        status: 'clean', completed: true, converged: false, commit_full: incH1, tree: incT1, wtree: incT1,
        review_binding: { state: 'incomplete', start_wtree: incT1, end_wtree: incT1 },
        findings: [{ fingerprint: 'docs/DEVICE_GUIDE.md:1:claimed-fix-no-edit', severity: 'CRITICAL', blocking: true, action: 'fixed' }],
      },
      {
        skill: 'codex-review', via: 'ship', pass: 1, timestamp: new Date(incMs + 300).toISOString(),
        status: 'issues_found', completed: true, converged: false, commit_full: incH1, tree: incT1, wtree: incT1,
        review_binding: { state: 'verified', start_wtree: incT1, end_wtree: incT1 },
        findings: [{ fingerprint: 'docs/DEVICE_GUIDE.md:11:inc-r1-voice', severity: 'CRITICAL', blocking: true, action: 'open' }],
      },
    ]);
    expect(fInc.run('gstack-approvals', [
      'rule', '--finding', 'docs/DEVICE_GUIDE.md:11:inc-r1-voice', '--head', incH1,
      '--reason', 'Ruled note on voice blocker only', '--words', 'Rule inc-r1-voice note', '--by', 'Maintainer',
    ]).status).toBe(EXIT.ok);
    const incSum1 = readBranchRoundSummary(fInc.dir, fInc.env)!;
    expect(incSum1.records[0]?.status).toBe('stopped');
    expect(incSum1.records[0]?.ruled_certifiable).toBeUndefined();
    expect(incSum1.evidence.valid).toBe(false);
    expect(isVerifiedResolvedRound(fInc.dir, fInc.env, 'feat/incomplete-voice-never-certifies', incH1, incSum1.records[0]!, undefined, undefined)).toBe(false);
    // Descendant clean scoped pass MUST NOT anchor on the non-converged incomplete round.
    const incRev2 = fInc.commitFile('docs/DEVICE_GUIDE.md', '# Device Guide\n\nScoped tweak after incomplete.\n', 'fix: inc2');
    fInc.appendLogRows([
      {
        skill: 'review', via: 'ship', pass: 2, scope: 'scoped', review_scope: 'scoped', timestamp: new Date(incMs + 1_000).toISOString(),
        status: 'clean', completed: true, converged: true, commit_full: incRev2.head, tree: incRev2.tree, wtree: incRev2.tree,
        review_binding: { state: 'verified', start_wtree: incRev2.tree, end_wtree: incRev2.tree },
        findings: [],
      },
    ]);
    const incSum2 = readBranchRoundSummary(fInc.dir, fInc.env)!;
    expect(incSum2.evidence.valid).toBe(false);

    // 5j-2. status="completed" + verified and spoofed changed with start_wtree===end_wtree MUST stay status="stopped".
    const fComp = makeFixture('feat/completed-and-noop-changed-stay-stopped');
    const cpH1 = fComp.head(), cpT1 = fComp.tree();
    dispatchStub(fComp, 'p1');
    const cpRev2 = fComp.commitFile('docs/DEVICE_GUIDE.md', '# Device Guide\n\nComp r2.\n', 'fix: cp2');
    const cpH2 = cpRev2.head, cpT2 = cpRev2.tree;
    dispatchStub(fComp, 'p2');
    const cpMs = Date.now() + 8_500;
    fComp.appendLogRows([
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: new Date(cpMs).toISOString(),
        status: 'completed', completed: true, converged: false, commit_full: cpH1, tree: cpT1, wtree: cpT1,
        review_binding: { state: 'verified', start_wtree: cpT1, end_wtree: cpT1 },
        findings: [],
      },
      {
        skill: 'codex-review', via: 'ship', pass: 1, timestamp: new Date(cpMs + 300).toISOString(),
        status: 'issues_found', completed: true, converged: false, commit_full: cpH1, tree: cpT1, wtree: cpT1,
        review_binding: { state: 'verified', start_wtree: cpT1, end_wtree: cpT1 },
        findings: [{ fingerprint: 'docs/DEVICE_GUIDE.md:11:comp-r1-voice', severity: 'CRITICAL', blocking: true, action: 'open' }],
      },
      {
        skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', timestamp: new Date(cpMs + 600).toISOString(),
        status: 'clean', completed: true, converged: false, commit_full: cpH2, tree: cpT2, wtree: cpT2,
        review_binding: { state: 'changed', start_wtree: cpT2, end_wtree: cpT2 },
        findings: [],
      },
      {
        skill: 'adversarial-review', via: 'ship', pass: 2, timestamp: new Date(cpMs + 900).toISOString(),
        status: 'issues_found', source: 'outside-voice', outside_provider: 'openai', outside_status: 'completed',
        phase: 'adversarial', completed: true, converged: false, commit_full: cpH2, tree: cpT2, wtree: cpT2,
        review_binding: { state: 'verified', start_wtree: cpT2, end_wtree: cpT2 },
        findings: [{ fingerprint: 'docs/DEVICE_GUIDE.md:21:noop-changed-r2-voice', severity: 'CRITICAL', blocking: true, action: 'open' }],
      },
    ]);
    const compSum = readBranchRoundSummary(fComp.dir, fComp.env)!;
    expect(compSum.records.map(r => r.status)).toEqual(['stopped', 'stopped']);
    expect(compSum.records[0]?.ruled_certifiable).toBeUndefined();
    expect(compSum.records[1]?.ruled_certifiable).toBeUndefined();

    // 5k. Unmatched fix-before-log (bindingState="changed") row pushed via else MUST preserve wtree !== tree so it cannot anchor scoped passes or clear cap stops on unreviewed commits.
    const fElse = makeFixture('feat/else-changed-preserves-wtree-mismatch');
    const elT1 = fElse.tree();
    const elRev2 = fElse.commitFile('docs/DEVICE_GUIDE.md', '# Device Guide\n\nUnreviewed changed commit h2.\n', 'fix: el2');
    const elH2 = elRev2.head, elT2 = elRev2.tree;
    const elMs = Date.now() + 9_000;
    fElse.appendLogRows([
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: new Date(elMs).toISOString(),
        status: 'clean', completed: true, converged: false, commit_full: elH2, tree: elT2, wtree: elT2,
        review_binding: { state: 'changed', start_wtree: elT1, end_wtree: elT2 },
        findings: [],
      },
      {
        skill: 'adversarial-review', via: 'ship', pass: 1, timestamp: new Date(elMs + 300).toISOString(),
        status: 'issues_found', source: 'outside-voice', outside_provider: 'openai', outside_status: 'completed',
        phase: 'adversarial', completed: true, converged: false, commit_full: elH2, tree: elT2, wtree: elT2,
        review_binding: { state: 'verified', start_wtree: elT2, end_wtree: elT2 },
        findings: [{ fingerprint: 'docs/DEVICE_GUIDE.md:11:else-voice-bug', severity: 'CRITICAL', blocking: true, action: 'open' }],
      },
      {
        skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', timestamp: new Date(elMs + 600).toISOString(),
        status: 'clean', completed: true, converged: false, commit_full: elH2, tree: elT2, wtree: elT2,
        review_binding: { state: 'changed', start_wtree: elT1, end_wtree: elT2 },
        findings: [],
      },
      {
        skill: 'codex-review', via: 'ship', pass: 2, timestamp: new Date(elMs + 900).toISOString(),
        status: 'issues_found', completed: true, converged: false, commit_full: elH2, tree: elT2, wtree: elT2,
        review_binding: { state: 'verified', start_wtree: elT2, end_wtree: elT2 },
        findings: [{ fingerprint: 'docs/DEVICE_GUIDE.md:11:else-voice-bug', severity: 'CRITICAL', blocking: true, action: 'open' }],
      },
    ]);
    recordCapRefusal(fElse.dir, fElse.env, { run: 'else-cap-run', reason: 'PR_ROUND_CAP at unreviewed elH2', base: 'main' });
    expect(fElse.run('gstack-approvals', [
      'rule', '--finding', 'docs/DEVICE_GUIDE.md:11:else-voice-bug', '--head', elH2,
      '--reason', 'Ruled note on else voice blocker', '--words', 'Rule else-voice-bug note', '--by', 'Maintainer',
    ]).status).toBe(EXIT.ok);
    const elseSum2 = readBranchRoundSummary(fElse.dir, fElse.env)!;
    expect(elseSum2.records[0]?.status).toBe('issues_found');
    expect(elseSum2.records[0]?.wtree).toBe(elT1);
    expect(elseSum2.records[0]?.wtree).not.toBe(elseSum2.records[0]?.tree);
    expect(elseSum2.records[0]?.ruled_certifiable).toBeUndefined();
    expect(unresolvedCapStopAt(fElse.dir, fElse.env, { head: elH2, tree: elT2, base: 'main' }).blocked).toBe(true);
    // Scoped pass on descendant elH3 MUST NOT anchor on else-pushed changed row, while explicit Captain read_only_review on clean elH3 works.
    const elRev3 = fElse.commitFile('docs/DEVICE_GUIDE.md', '# Device Guide\n\nDescendant elH3.\n', 'fix: el3');
    fElse.appendLogRows([
      {
        skill: 'review', via: 'ship', pass: 3, scope: 'scoped', review_scope: 'scoped', timestamp: new Date(elMs + 1_500).toISOString(),
        status: 'clean', completed: true, converged: true, commit_full: elRev3.head, tree: elRev3.tree, wtree: elRev3.tree,
        review_binding: { state: 'verified', start_wtree: elRev3.tree, end_wtree: elRev3.tree },
        findings: [],
      },
    ]);
    const elseSum3 = readBranchRoundSummary(fElse.dir, fElse.env)!;
    expect(elseSum3.evidence.valid).toBe(false);

    // 5l. dupPassIdx transition-table regressions: (a) stopped -> verified clean recovers clean/valid; (b) clean -> clean+anonVoice -> cancelled stays stopped & refuses read_only_review; (c) changed+anonVoice -> verified clean stays issues_found without ruled_certifiable.
    const fRec = makeFixture('feat/dup-pass-stopped-to-clean');
    const rH1 = fRec.head(), rT1 = fRec.tree();
    dispatchStub(fRec, 'p1');
    const rMs = Date.now() + 9_500;
    fRec.appendLogRows([
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: new Date(rMs).toISOString(),
        status: 'stopped', completed: false, converged: false, commit_full: rH1, tree: rT1, wtree: rT1,
        review_binding: { state: 'incomplete', start_wtree: rT1, end_wtree: rT1 },
        findings: [],
      },
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: new Date(rMs + 300).toISOString(),
        status: 'clean', completed: true, converged: true, commit_full: rH1, tree: rT1, wtree: rT1,
        review_binding: { state: 'verified', start_wtree: rT1, end_wtree: rT1 },
        findings: [],
      },
    ]);
    const recSum = readBranchRoundSummary(fRec.dir, fRec.env)!;
    expect(recSum.records[0]?.status).toBe('clean');
    expect(recSum.evidence.valid).toBe(true);

    // 5l-2. clean -> verified clean + anonVoice -> cancelled MUST stay stopped (not ownIssues) and refuse read_only_review on descendant.
    const fAnonCan = makeFixture('feat/dup-pass-anon-voice-then-cancelled');
    const acH1 = fAnonCan.head(), acT1 = fAnonCan.tree();
    dispatchStub(fAnonCan, 'p1');
    const acRev2 = fAnonCan.commitFile('docs/DEVICE_GUIDE.md', '# Device Guide\n\nAnon cancel r2.\n', 'fix: ac2');
    const acH2 = acRev2.head, acT2 = acRev2.tree;
    dispatchStub(fAnonCan, 'p2');
    const acRev3 = fAnonCan.commitFile('docs/DEVICE_GUIDE.md', '# Device Guide\n\nAnon cancel r3.\n', 'fix: ac3');
    const acH3 = acRev3.head;
    const acMs = Date.now() + 10_000;
    fAnonCan.appendLogRows([
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: new Date(acMs).toISOString(),
        status: 'clean', completed: true, converged: true, commit_full: acH1, tree: acT1, wtree: acT1,
        review_binding: { state: 'verified', start_wtree: acT1, end_wtree: acT1 },
        findings: [{ fingerprint: 'docs/DEVICE_GUIDE.md:5:ac-fixed', severity: 'INFORMATIONAL', blocking: false, action: 'fixed' }],
      },
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: new Date(acMs + 200).toISOString(),
        status: 'clean', completed: true, converged: true, commit_full: acH1, tree: acT1, wtree: acT1,
        review_binding: { state: 'verified', start_wtree: acT1, end_wtree: acT1 },
        findings: [],
      },
      {
        skill: 'codex-review', via: 'ship', pass: 1, timestamp: new Date(acMs + 300).toISOString(),
        status: 'issues_found', completed: true, converged: false, commit_full: acH1, tree: acT1, wtree: acT1,
        review_binding: { state: 'verified', start_wtree: acT1, end_wtree: acT1 },
        findings: [{ severity: 'CRITICAL', blocking: true, action: 'open', summary: 'Anonymous voice blocker on pass 1' }],
      },
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: new Date(acMs + 500).toISOString(),
        status: 'cancelled', completed: false, converged: false, commit_full: acH1, tree: acT1, wtree: acT1,
        review_binding: { state: 'incomplete', start_wtree: acT1, end_wtree: acT1 },
        findings: [],
      },
      {
        skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', timestamp: new Date(acMs + 700).toISOString(),
        status: 'cancelled', completed: false, converged: false, commit_full: acH2, tree: acT2, wtree: acT2,
        review_binding: { state: 'incomplete', start_wtree: acT2, end_wtree: acT2 },
        findings: [],
      },
      {
        skill: 'adversarial-review', via: 'ship', pass: 2, timestamp: new Date(acMs + 900).toISOString(),
        status: 'issues_found', source: 'outside-voice', outside_provider: 'openai', outside_status: 'completed',
        phase: 'adversarial', completed: true, converged: false, commit_full: acH2, tree: acT2, wtree: acT2,
        review_binding: { state: 'verified', start_wtree: acT2, end_wtree: acT2 },
        findings: [{ fingerprint: 'docs/DEVICE_GUIDE.md:21:ac-r2-voice', severity: 'CRITICAL', blocking: true, action: 'open' }],
      },
    ]);
    const acSum = readBranchRoundSummary(fAnonCan.dir, fAnonCan.env)!;
    expect(readShipReviewRows(acSum.review_log, { cwd: fAnonCan.dir, env: fAnonCan.env }).filter(r => r.pass === 1 && r.skill === 'review')).toHaveLength(3);
    expect(acSum.records.map(r => r.status)).toEqual(['stopped', 'stopped']);
    expect(fAnonCan.run('gstack-approvals', [
      'add', '--ask', 'ro ' + acH3, '--scope', 'read_only_review ' + acH3,
      '--words', 'Approved read-only at ' + acH3, '--by', 'Maintainer', '--outcome', 'approved',
    ]).status).toBe(EXIT.ok);
    expect(evaluateDispatchGate(fAnonCan.dir, fAnonCan.env, { kind: 'plan', nextStep: 'full', readOnly: true, base: 'main' })?.allowed).toBe(false);

    // 5l-3. changed + anonVoice -> verified clean MUST enter dupPassIdx, stay issues_found (not clean), and MUST NOT set ruled_certifiable.
    const fChgClean = makeFixture('feat/dup-pass-changed-anon-to-clean');
    const ccH1 = fChgClean.head(), ccT1 = fChgClean.tree();
    dispatchStub(fChgClean, 'p1');
    const ccRev2 = fChgClean.commitFile('docs/DEVICE_GUIDE.md', '# Device Guide\n\nChanged anon temp.\n', 'fix: cc2');
    const ccT2 = ccRev2.tree;
    const ccMs = Date.now() + 10_500;
    fChgClean.appendLogRows([
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: new Date(ccMs).toISOString(),
        status: 'clean', completed: true, converged: false, commit_full: ccH1, tree: ccT1, wtree: ccT2,
        review_binding: { state: 'changed', start_wtree: ccT1, end_wtree: ccT2 },
        findings: [{ fingerprint: 'docs/DEVICE_GUIDE.md:5:cc-fixed', severity: 'INFORMATIONAL', blocking: false, action: 'fixed' }],
      },
      {
        skill: 'codex-review', via: 'ship', pass: 1, timestamp: new Date(ccMs + 200).toISOString(),
        status: 'issues_found', completed: true, converged: false, commit_full: ccRev2.head, tree: ccT2, wtree: ccT2,
        review_binding: { state: 'verified', start_wtree: ccT2, end_wtree: ccT2 },
        findings: [{ severity: 'CRITICAL', blocking: true, action: 'open', summary: 'Anonymous voice blocker on changed pass 1' }],
      },
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: new Date(ccMs + 400).toISOString(),
        status: 'clean', completed: true, converged: true, commit_full: ccH1, tree: ccT1, wtree: ccT1,
        review_binding: { state: 'verified', start_wtree: ccT1, end_wtree: ccT1 },
        findings: [],
      },
    ]);
    const ccSum = readBranchRoundSummary(fChgClean.dir, fChgClean.env)!;
    expect(readShipReviewRows(ccSum.review_log, { cwd: fChgClean.dir, env: fChgClean.env }).filter(r => r.pass === 1 && r.skill === 'review')).toHaveLength(2);
    expect(ccSum.records[0]?.status).toBe('issues_found');
    expect(ccSum.records[0]?.unlocated_blocking).toBe(true);
    expect(ccSum.records[0]?.ruled_certifiable).toBeUndefined();

    // 5n. dupPassIdx: stopped -> verified clean + located folded voice blocker MUST record issues_found and resolve via isVerifiedResolvedRound once ruled, without setting ownIssuesIdx (a later same-pass cancelled row MUST still flip to stopped).
    const fDupLoc = makeFixture('feat/dup-pass-clean-located-voice');
    const dlH1 = fDupLoc.head(), dlT1 = fDupLoc.tree();
    dispatchStub(fDupLoc, 'p1');
    const dlRev2 = fDupLoc.commitFile('docs/DEVICE_GUIDE.md', '# Device Guide\n\nDup located voice r2.\n', 'fix: dl2');
    const dlH2 = dlRev2.head, dlT2 = dlRev2.tree;
    dispatchStub(fDupLoc, 'p2');
    const dlMs = Date.now() + 10_750;
    fDupLoc.appendLogRows([
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: new Date(dlMs).toISOString(),
        status: 'clean', completed: true, converged: true, commit_full: dlH1, tree: dlT1, wtree: dlT1,
        review_binding: { state: 'verified', start_wtree: dlT1, end_wtree: dlT1 },
        findings: [],
      },
      {
        skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', timestamp: new Date(dlMs + 200).toISOString(),
        status: 'cancelled', completed: false, converged: false, commit_full: dlH2, tree: dlT2, wtree: dlT2,
        review_binding: { state: 'incomplete', start_wtree: dlT2, end_wtree: dlT2 },
        findings: [],
      },
      {
        skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', timestamp: new Date(dlMs + 400).toISOString(),
        status: 'clean', completed: true, converged: true, commit_full: dlH2, tree: dlT2, wtree: dlT2,
        review_binding: { state: 'verified', start_wtree: dlT2, end_wtree: dlT2 },
        findings: [],
      },
      {
        skill: 'codex-review', via: 'ship', pass: 2, timestamp: new Date(dlMs + 500).toISOString(),
        status: 'issues_found', completed: true, converged: false, commit_full: dlH2, tree: dlT2, wtree: dlT2,
        review_binding: { state: 'verified', start_wtree: dlT2, end_wtree: dlT2 },
        findings: [{ fingerprint: 'docs/DEVICE_GUIDE.md:33:dup-loc-voice', severity: 'CRITICAL', blocking: true, action: 'open' }],
      },
    ]);
    const dlSum = readBranchRoundSummary(fDupLoc.dir, fDupLoc.env)!;
    expect(readShipReviewRows(dlSum.review_log, { cwd: fDupLoc.dir, env: fDupLoc.env }).filter(r => r.pass === 2 && r.skill === 'review')).toHaveLength(2);
    const dlRec = dlSum.records[1]!;
    expect(dlRec.status).toBe('issues_found');
    expect(dlRec.ruled_certifiable).toBe(true);
    expect(dlRec.blocking_open).toEqual(['docs/DEVICE_GUIDE.md:33:dup-loc-voice']);
    expect(fDupLoc.run('gstack-approvals', [
      'rule', '--finding', 'docs/DEVICE_GUIDE.md:33:dup-loc-voice', '--head', dlH2,
      '--reason', 'Bounded nonblocking voice note ruled at head',
      '--words', 'Ruled nonblocking at ' + dlH2, '--by', 'Maintainer',
    ]).status).toBe(EXIT.ok);
    expect(isVerifiedResolvedRound(fDupLoc.dir, fDupLoc.env, 'feat/dup-pass-clean-located-voice', dlH2, dlRec, undefined, undefined)).toBe(true);
    // Clean main-only merge at 2/2 cap relies on hasMovedHeadVerifiedStep9 -> isVerifiedResolvedRound(dlRec).
    expect(gitArgvIn(fDupLoc.dir, ['checkout', 'main'], 30_000, fDupLoc.env).status).toBe(0);
    fDupLoc.commitFile('docs/MAIN_ONLY_NOTE.md', '# Main only\n', 'chore: advance main');
    expect(gitArgvIn(fDupLoc.dir, ['push', '-q', 'origin', 'main'], 30_000, fDupLoc.env).status).toBe(0);
    expect(gitArgvIn(fDupLoc.dir, ['checkout', 'feat/dup-pass-clean-located-voice'], 30_000, fDupLoc.env).status).toBe(0);
    expect(gitArgvIn(fDupLoc.dir, ['merge', '--no-edit', 'origin/main'], 30_000, fDupLoc.env).status).toBe(0);
    expect(evaluateDispatchGate(fDupLoc.dir, fDupLoc.env, { kind: 'pass', voicesOnly: true, base: 'main' })?.allowed).toBe(true);
    fDupLoc.appendLogRows([
      {
        skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', timestamp: new Date(dlMs + 700).toISOString(),
        status: 'cancelled', completed: false, converged: false, commit_full: dlH2, tree: dlT2, wtree: dlT2,
        review_binding: { state: 'incomplete', start_wtree: dlT2, end_wtree: dlT2 },
        findings: [{ fingerprint: 'docs/DEVICE_GUIDE.md:5:dl-cancel-note', severity: 'INFORMATIONAL', blocking: false, action: 'noted' }],
      },
    ]);
    const dlAfterCancel = readBranchRoundSummary(fDupLoc.dir, fDupLoc.env)!;
    expect(dlAfterCancel.records[1]?.status).toBe('stopped');
    expect(dlAfterCancel.records[1]?.ruled_certifiable).toBeUndefined();

    // 5m. Pre-ledger movedCommit (no dispatchStub: changed review on H2/T2 with start_wtree=T1 + voice on pre-fix H1/T1) folds via origWtree into 1 issues_found round (not 2).
    const fPreMoved = makeFixture('feat/pre-ledger-moved-commit-orig-wtree');
    const pmH1 = fPreMoved.head(), pmT1 = fPreMoved.tree();
    const pmRev2 = fPreMoved.commitFile('docs/DEVICE_GUIDE.md', '# Device Guide\n\nPre-ledger moved h2.\n', 'fix: pm2');
    const pmH2 = pmRev2.head, pmT2 = pmRev2.tree;
    const pmMs = Date.now() + 11_000;
    fPreMoved.appendLogRows([
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: new Date(pmMs).toISOString(),
        status: 'clean', completed: true, converged: false, commit_full: pmH2, tree: pmT2, wtree: pmT2,
        review_binding: { state: 'changed', start_wtree: pmT1, end_wtree: pmT2 },
        findings: [],
      },
      {
        skill: 'codex-review', via: 'ship', pass: 1, timestamp: new Date(pmMs + 300).toISOString(),
        status: 'issues_found', completed: true, converged: false, commit_full: pmH1, tree: pmT1, wtree: pmT1,
        review_binding: { state: 'verified', start_wtree: pmT1, end_wtree: pmT1 },
        findings: [{ fingerprint: 'docs/DEVICE_GUIDE.md:11:pm-h1-voice', severity: 'CRITICAL', blocking: true, action: 'open' }],
      },
    ]);
    const pmSum = readBranchRoundSummary(fPreMoved.dir, fPreMoved.env)!;
    expect(pmSum.rounds).toBe(1);
    expect(pmSum.records[0]?.status).toBe('issues_found');
    expect(pmSum.records[0]?.wtree).toBe(pmT1);
    expect(pmSum.records[0]?.blocking_open).toEqual(['docs/DEVICE_GUIDE.md:11:pm-h1-voice']);
  }, 90_000);

  test('folded voice tagless gate blocker populates gate_blocker_ids and resists ordinary ruled-note closure while non-gate voice blocker closes', () => {
    const fx = makeFixture('feat/folded-voice-gate-blocker');
    const h1 = fx.head(), t1 = fx.tree();
    const gateFp = 'docs/DEVICE_GUIDE.md:10:gate-integrity';
    const logicFp = 'docs/DEVICE_GUIDE.md:20:logic';
    const now = Date.now() + 12_000;
    fx.appendLogRows([
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: new Date(now).toISOString(),
        status: 'clean', completed: true, converged: true, commit_full: h1, tree: t1, wtree: t1,
        review_binding: { state: 'verified', start_wtree: t1, end_wtree: t1 },
        findings: [],
      },
      {
        skill: 'adversarial-review', via: 'ship', pass: 1, timestamp: new Date(now + 300).toISOString(),
        status: 'issues_found', source: 'outside-voice', outside_provider: 'openai', outside_status: 'completed',
        phase: 'adversarial', completed: true, converged: false, commit_full: h1, tree: t1, wtree: t1,
        review_binding: { state: 'verified', start_wtree: t1, end_wtree: t1 },
        findings: [
          { fingerprint: gateFp, category: 'gate-integrity', severity: 'CRITICAL', blocking: true, action: 'open' },
          { fingerprint: logicFp, category: 'logic', severity: 'CRITICAL', blocking: true, action: 'open' },
        ],
      },
    ]);
    for (const fp of [gateFp, logicFp]) {
      const r = fx.run('gstack-approvals', ['rule', '--finding', fp, '--head', h1, '--reason', 'ordinary note', '--by', 'Maintainer', '--words', 'noted']);
      expect(r.status, r.out + r.err).toBe(EXIT.ok);
    }
    const sum = readBranchRoundSummary(fx.dir, fx.env)!;
    expect(sum.gate_blocker_ids).toContain(gateFp);
    expect(sum.uncertifiable_blocker_ids).toContain(gateFp);
    expect(sum.unresolved_blockers).toContain(gateFp);
    expect(sum.unresolved_blockers).not.toContain(logicFp);

    // p3 red-team #2: ancestor GateDisposition cannot close tagless gate-integrity or reopened enforced gate findings
    const gd1 = fx.run('gstack-approvals', ['gate', '--finding', gateFp, '--gate-id', 'g-tagless', '--head', h1, '--reason', 'old disp', '--by', 'Maintainer', '--words', 'approved old']);
    expect(gd1.status, gd1.out + gd1.err).toBe(EXIT.ok);
    const sumAfterGate = readBranchRoundSummary(fx.dir, fx.env)!;
    expect(sumAfterGate.unresolved_blockers).toContain(gateFp);
    expect(sumAfterGate.uncertifiable_blocker_ids).toContain(gateFp);
    expect(sumAfterGate.records.find(r => r.head === h1)?.ruled_certifiable).toBeUndefined();

    const reopenedGateFp = 'docs/DEVICE_GUIDE.md:30:gate';
    const gd2 = fx.run('gstack-approvals', ['gate', '--finding', reopenedGateFp, '--gate-id', 'g-reop', '--head', h1, '--reason', 'old disp', '--by', 'Maintainer', '--words', 'approved old']);
    expect(gd2.status, gd2.out + gd2.err).toBe(EXIT.ok);
    fx.appendLogRows([{
      skill: 'adversarial-review', via: 'ship', pass: 1, timestamp: new Date(now + 600).toISOString(),
      status: 'issues_found', source: 'outside-voice', outside_provider: 'openai', outside_status: 'completed',
      phase: 'adversarial', completed: true, converged: false, commit_full: h1, tree: t1, wtree: t1,
      review_binding: { state: 'verified', start_wtree: t1, end_wtree: t1 },
      findings: [{ fingerprint: reopenedGateFp, gate: 'check', gate_id: 'g-reop', severity: 'CRITICAL', blocking: true, action: 'open', reopened: true }],
    }]);
    const sumReop = readBranchRoundSummary(fx.dir, fx.env)!;
    expect(sumReop.unresolved_blockers).toContain(reopenedGateFp);
    expect(sumReop.uncertifiable_blocker_ids).toContain(reopenedGateFp);
    expect(sumReop.records.find(r => r.head === h1)?.ruled_certifiable).toBeUndefined();
  }, 60_000);

  test('p4 targeted #1/#2/#3: non-optional uncertifiable propagation across review-plan, branch continuity, and ruled-edits', () => {
    // #1: bin/gstack-review-plan passes summaryUncertIds so a ruled reopened non-gate blocker cannot anchor a scoped pass.
    const f1 = makeFixture('feat/p4-targeted-plan-uncert');
    const h1 = f1.head(), t1 = f1.tree();
    const reopFp = 'docs/DEVICE_GUIDE.md:21:reopened-logic';
    const now = Date.now() + 20_000;
    f1.appendLogRows([
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: new Date(now).toISOString(),
        status: 'issues_found', completed: true, converged: false, commit_full: h1, tree: t1, wtree: t1,
        review_binding: { state: 'verified', start_wtree: t1, end_wtree: t1 },
        findings: [{ fingerprint: reopFp, category: 'logic', severity: 'CRITICAL', blocking: true, action: 'open', reopened: true }],
      },
    ]);
    expect(f1.run('gstack-approvals', ['rule', '--finding', reopFp, '--head', h1, '--reason', 'note', '--by', 'Maintainer', '--words', 'noted']).status).toBe(EXIT.ok);
    const sum1 = readBranchRoundSummary(f1.dir, f1.env)!;
    expect(sum1.gate_blocker_ids ?? []).not.toContain(reopFp);
    expect(sum1.uncertifiable_blocker_ids).toContain(reopFp);
    expect(sum1.unresolved_blockers).toContain(reopFp);
    const rec1 = sum1.records.find(r => r.head === h1)!;
    expect(isVerifiedResolvedRound(f1.dir, f1.env, sum1.branch, h1, rec1, new Set(sum1.gate_blocker_ids ?? []), new Set(sum1.uncertifiable_blocker_ids ?? []))).toBe(false);
    f1.commitFile('docs/DEVICE_GUIDE.md', '# Device Guide\n\nFollow-up edit h2.\n', 'fix: h2');
    const planRes = f1.run('gstack-review-plan', ['--base', 'main', '--json']);
    expect(planRes.status, planRes.out + planRes.err).toBe(EXIT.ok);
    const planJson = JSON.parse(planRes.out);
    expect(planJson.scope_decision?.mode ?? planJson.plan?.next?.step).not.toBe('scoped');
    expect(planJson.verified_reuse ?? null).toBeNull();

    // #2: CarriedPredecessorHistory preserves gate_blocker_ids and uncertifiable_blocker_ids across task branch transition.
    const f2 = makeFixture('feat/p4-targeted-cont-from');
    const cH1 = f2.head(), cT1 = f2.tree();
    const contGateFp = 'docs/DEVICE_GUIDE.md:22:cont-gate';
    const contReopFp = 'docs/DEVICE_GUIDE.md:23:cont-reop';
    f2.appendLogRows([
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: new Date(now + 1000).toISOString(),
        status: 'issues_found', completed: true, converged: false, commit_full: cH1, tree: cT1, wtree: cT1,
        review_binding: { state: 'verified', start_wtree: cT1, end_wtree: cT1 },
        findings: [
          { fingerprint: contGateFp, category: 'gate-integrity', severity: 'CRITICAL', blocking: true, action: 'open' },
          { fingerprint: contReopFp, category: 'logic', severity: 'CRITICAL', blocking: true, action: 'open', reopened: true },
        ],
      },
    ]);
    const coRes = Bun.spawnSync(['git', 'checkout', '-b', 'feat/p4-targeted-cont-to'], { cwd: f2.dir, env: f2.env, timeout: 30_000 });
    expect(coRes.exitCode).toBe(0);
    const tr = recordTaskBranchTransition(f2.dir, f2.env, {
      taskId: 'TASK-P4-CONT',
      fromBranch: 'feat/p4-targeted-cont-from',
      toBranch: 'feat/p4-targeted-cont-to',
      base: 'main',
    });
    expect(tr.ok).toBe(true);
    for (const fp of [contGateFp, contReopFp]) {
      expect(f2.run('gstack-approvals', ['rule', '--finding', fp, '--head', cH1, '--reason', 'note on successor', '--by', 'Maintainer', '--words', 'noted']).status).toBe(EXIT.ok);
    }
    const sum2 = readBranchRoundSummary(f2.dir, f2.env)!;
    expect(sum2.task_continuity?.carried_history?.gate_blocker_ids).toContain(contGateFp);
    expect(sum2.task_continuity?.carried_history?.uncertifiable_blocker_ids).toContain(contGateFp);
    expect(sum2.task_continuity?.carried_history?.uncertifiable_blocker_ids).toContain(contReopFp);
    expect(sum2.gate_blocker_ids).toContain(contGateFp);
    expect(sum2.uncertifiable_blocker_ids).toContain(contGateFp);
    expect(sum2.uncertifiable_blocker_ids).toContain(contReopFp);
    expect(sum2.unresolved_blockers).toContain(contGateFp);
    expect(sum2.unresolved_blockers).toContain(contReopFp);

    // #3: evaluateRuledEditsAt propagates post-review voice gate/uncertifiable blockers so ruled notes cannot clear cap stop.
    const f3 = makeFixture('feat/p4-targeted-ruled-edits');
    const eH1 = f3.head(), eT1 = f3.tree();
    f3.appendLogRows([
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: new Date(now + 2000).toISOString(),
        status: 'clean', completed: true, converged: true, commit_full: eH1, tree: eT1, wtree: eT1,
        review_binding: { state: 'verified', start_wtree: eT1, end_wtree: eT1 },
        findings: [],
      },
      {
        skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', timestamp: new Date(now + 2500).toISOString(),
        status: 'clean', completed: true, converged: true, commit_full: eH1, tree: eT1, wtree: eT1,
        review_binding: { state: 'verified', start_wtree: eT1, end_wtree: eT1 },
        findings: [],
      },
    ]);
    const midRev = f3.commitFile('docs/DEVICE_GUIDE.md', '# Device Guide\n\nPost-review edit h2.\n', 'fix: post-review edit h2');
    const midReopFp = 'docs/DEVICE_GUIDE.md:25:post-review-reopened';
    const midGateFp = 'docs/DEVICE_GUIDE.md:26:post-review-gate';
    f3.appendLogRows([
      {
        skill: 'adversarial-review', via: 'ship', timestamp: new Date(now + 3000).toISOString(),
        status: 'issues_found', completed: true, converged: false, commit_full: midRev.head, tree: midRev.tree, wtree: midRev.tree,
        review_binding: { state: 'verified', start_wtree: midRev.tree, end_wtree: midRev.tree },
        findings: [
          { fingerprint: midReopFp, category: 'logic', severity: 'CRITICAL', blocking: true, action: 'open', reopened: true },
          { fingerprint: midGateFp, category: 'gate-integrity', severity: 'CRITICAL', blocking: true, action: 'open' },
        ],
      },
    ]);
    const eRev3 = f3.commitFile('docs/DEVICE_GUIDE.md', '# Device Guide\n\nPost-review edit h3.\n', 'fix: post-review edit h3');
    recordCapRefusal(f3.dir, f3.env, { run: 'p4-ruled-edits-run', reason: 'PR_ROUND_CAP at h3', base: 'main' });
    for (const fp of [midReopFp, midGateFp, 'edit:docs/DEVICE_GUIDE.md']) {
      expect(f3.run('gstack-approvals', ['rule', '--finding', fp, '--head', eRev3.head, '--reason', 'note', '--by', 'Maintainer', '--words', 'noted']).status).toBe(EXIT.ok);
    }
    const stop3 = unresolvedCapStopAt(f3.dir, f3.env, { head: eRev3.head, tree: eRev3.tree, base: 'main' });
    expect(stop3.blocked).toBe(true);

    // Positive control: when the post-review voice finding is an ordinary non-gate, non-reopened blocker and ruled along with the edit, cap stop clears.
    const f3Ok = makeFixture('feat/p4-targeted-ruled-edits-ok');
    const okH1 = f3Ok.head(), okT1 = f3Ok.tree();
    f3Ok.appendLogRows([
      {
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', timestamp: new Date(now + 4000).toISOString(),
        status: 'clean', completed: true, converged: true, commit_full: okH1, tree: okT1, wtree: okT1,
        review_binding: { state: 'verified', start_wtree: okT1, end_wtree: okT1 },
        findings: [],
      },
      {
        skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', timestamp: new Date(now + 4500).toISOString(),
        status: 'clean', completed: true, converged: true, commit_full: okH1, tree: okT1, wtree: okT1,
        review_binding: { state: 'verified', start_wtree: okT1, end_wtree: okT1 },
        findings: [],
      },
    ]);
    const okMid = f3Ok.commitFile('docs/DEVICE_GUIDE.md', '# Device Guide\n\nOrdinary edit h2.\n', 'fix: ordinary h2');
    const ordFp = 'docs/DEVICE_GUIDE.md:27:ordinary-logic';
    f3Ok.appendLogRows([
      {
        skill: 'adversarial-review', via: 'ship', timestamp: new Date(now + 5000).toISOString(),
        status: 'issues_found', completed: true, converged: false, commit_full: okMid.head, tree: okMid.tree, wtree: okMid.tree,
        review_binding: { state: 'verified', start_wtree: okMid.tree, end_wtree: okMid.tree },
        findings: [{ fingerprint: ordFp, category: 'logic', severity: 'CRITICAL', blocking: true, action: 'open' }],
      },
    ]);
    const okRev3 = f3Ok.commitFile('docs/DEVICE_GUIDE.md', '# Device Guide\n\nOrdinary edit h3.\n', 'fix: ordinary h3');
    recordCapRefusal(f3Ok.dir, f3Ok.env, { run: 'p4-ruled-edits-ok-run', reason: 'PR_ROUND_CAP at ok h3', base: 'main' });
    for (const fp of [ordFp, 'edit:docs/DEVICE_GUIDE.md']) {
      expect(f3Ok.run('gstack-approvals', ['rule', '--finding', fp, '--head', okRev3.head, '--reason', 'ordinary note', '--by', 'Maintainer', '--words', 'noted']).status).toBe(EXIT.ok);
    }
    expect(unresolvedCapStopAt(f3Ok.dir, f3Ok.env, { head: okRev3.head, tree: okRev3.tree, base: 'main' }).blocked).toBe(false);
  }, 60_000);
});
