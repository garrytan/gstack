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
  readBranchRoundSummary,
  recordCapRefusal,
  unresolvedCapStopAt,
} from '../lib/branch-review-rounds';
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
});
