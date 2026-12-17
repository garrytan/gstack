import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  abortUnusedReviewStart,
  branchRoundsPath,
  evaluateDispatchGate,
  readAuthorizedReadOnlyReview,
  readBranchRoundSummary,
  recordDispatchedRound,
  retireCancelledZeroReaderRound,
  unresolvedCapStopAt,
} from '../lib/branch-review-rounds';
import { isAmbiguousStartReason, isSupersededCapRefusal } from '../lib/branch-review-starts';
const sanitizeReviewBranch = (b: string) => b.replace(/[^a-zA-Z0-9._-]/g, '-');
import { bindReview, reviewFreshness } from '../lib/review-evidence';
import { unreservedDispatches, type Ledger } from '../lib/ship-budget';
import { spawnSync } from '../lib/spawn-sync';

const GSTACK_ROOT = path.resolve(import.meta.dir, '..');
const BIN = (name: string) => path.join(GSTACK_ROOT, 'bin', name);
const cleanupDirs: string[] = [];

afterEach(() => {
  while (cleanupDirs.length) {
    const d = cleanupDirs.pop()!;
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

interface Fixture {
  root: string;
  repo: string;
  state: string;
  env: Record<string, string>;
  slug: string;
  projDir: string;
  branch: string;
  git: (args: string[]) => string;
  bin: (name: string, args: string[]) => { status: number; ms: number; out: string; err: string };
  commitFile: (rel: string, content: string, msg: string) => { head: string; tree: string };
  head: () => { head: string; tree: string };
  seedTwoRounds: (opts?: { r2Status?: 'clean' | 'issues_found'; r2Blockers?: string[] }) => { h1: string; t1: string; h2: string; t2: string; h3: string; t3: string; ledgerPath: string };
}

function makeFixture(branch = 'feat/orphan-start-replay'): Fixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gst-orphan-start-'));
  cleanupDirs.push(root);
  const repo = path.join(root, 'repo');
  const state = path.join(root, 'state');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(state, { recursive: true });
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    GSTACK_STATE_ROOT: state,
    GSTACK_HOME: state,
    GSTACK_STATE_DIR: state,
    GSTACK_ROOT,
    GSTACK_REVIEW_CAP_MODE: 'fixed2',
    GIT_AUTHOR_NAME: 'Test Author',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test Author',
    GIT_COMMITTER_EMAIL: 'test@example.com',
    PATH: path.join(GSTACK_ROOT, 'bin') + ':' + (process.env.PATH ?? ''),
  };
  const runCmd = (cmd: string, args: string[]) => {
    const t0 = performance.now();
    const r = spawnSync(cmd, args, { cwd: repo, env, encoding: 'utf8', timeout: 30_000 });
    return { status: r.status ?? -1, ms: Math.round(performance.now() - t0), out: r.stdout ?? '', err: r.stderr ?? '' };
  };
  const git = (args: string[]) => {
    const r = runCmd('git', args);
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.err || r.out}`);
    return r.out.trim();
  };
  const bin = (name: string, args: string[]) => runCmd(BIN(name), args);
  const commitFile = (rel: string, content: string, msg: string) => {
    const full = path.join(repo, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    git(['add', rel]);
    git(['commit', '-m', msg]);
    return { head: git(['rev-parse', 'HEAD']), tree: git(['rev-parse', 'HEAD^{tree}']) };
  };
  const head = () => ({ head: git(['rev-parse', 'HEAD']), tree: git(['rev-parse', 'HEAD^{tree}']) });

  git(['init', '-b', 'main']);
  commitFile('src/app.ts', 'export const v = 1;\n', 'init');
  git(['checkout', '-b', branch]);
  const slug = bin('gstack-slug', ['--get', 'REPO_SLUG']).out.trim();
  const projDir = path.join(state, 'projects', slug);
  fs.mkdirSync(projDir, { recursive: true });

  const seedTwoRounds = (opts: { r2Status?: 'clean' | 'issues_found'; r2Blockers?: string[] } = {}) => {
    const c1 = commitFile('src/app.ts', 'export const v = 2;\n', 'r1');
    const c2 = commitFile('src/app.ts', 'export const v = 3;\n', 'r2');
    const c3 = commitFile('src/app.ts', 'export const v = 4;\n', 'h3-fix');
    const loc = branchRoundsPath(repo, env, branch);
    fs.mkdirSync(path.dirname(loc.file), { recursive: true });
    const ledger = {
      v: 1, branch, slug, updated_at: new Date().toISOString(),
      rounds: [
        { id: 'r1', round_kind: 'full', source: 'dispatch', pass_id: 'p1', head: c1.head, tree: c1.tree, wtree: c1.tree, started_at: '2026-12-16T18:00:00Z', completed_at: '2026-12-16T18:05:00Z', status: 'clean', blocking_open: [], evidence_paths: [] },
        { id: 'r2', round_kind: 'full', source: 'dispatch', pass_id: 'p2', head: c2.head, tree: c2.tree, wtree: c2.tree, started_at: '2026-12-16T18:10:00Z', completed_at: '2026-12-16T18:15:00Z', status: opts.r2Status ?? 'clean', blocking_open: opts.r2Blockers ?? [], evidence_paths: [] },
      ],
      stops: [],
    };
    fs.writeFileSync(loc.file, JSON.stringify(ledger, null, 2));
    return { h1: c1.head, t1: c1.tree, h2: c2.head, t2: c2.tree, h3: c3.head, t3: c3.tree, ledgerPath: loc.file };
  };

  return { root, repo, state, env, slug, projDir, branch, git, bin, commitFile, head, seedTwoRounds };
}

function authorizeReadOnly(f: Fixture, targetHead: string, outcome: 'approved' | 'rejected' | 'pending' | 'standing' = 'approved') {
  const args = [
    'add', '--ask', `Authorize read-only final verification at ${targetHead}`,
    '--scope', `read_only_review ${targetHead}`,
    '--words', `Decision ${outcome} for read-only final verification at ${targetHead}`,
    '--by', 'Captain Reviewer',
    ...(outcome !== 'approved' ? ['--outcome', outcome] : []),
  ];
  expect(f.bin('gstack-approvals', args).status).toBe(0);
}

describe.skipIf(process.platform === 'win32')('0-reader orphan-start recovery and fail-closed branch-review controls', () => {
  test('1. Positive replay: 0-reader orphan start on rounds=2/2 read_only_review recovers via --abort-start with append-only audit and unblocks current-head review', () => {
    const f = makeFixture('feat/orphan-start-replay');
    const { h2, h3, t3, ledgerPath } = f.seedTwoRounds();
    authorizeReadOnly(f, h3, 'approved');

    // Step A: Accidentally create 0-reader orphan start BEFORE dispatch pass
    const startRes = f.bin('gstack-review-log', ['--start', 'review']);
    expect(startRes.status).toBe(0);
    const token = startRes.out.trim().split('\n')[0]!;
    const startFile = path.join(f.projDir, '.review-starts', `${token}.json`);
    expect(fs.existsSync(startFile)).toBe(true);
    expect(JSON.parse(fs.readFileSync(startFile, 'utf8')).head).toBe(h3);

    // Step B: Dispatch deadlocks on AMBIGUOUS_REVIEW_START and writes a zero-blocker cap-refusal stop
    const outBlocked = path.join(f.root, 'out-blocked');
    fs.mkdirSync(outBlocked, { recursive: true });
    const blocked = f.bin('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', outBlocked, '--pass', 'p3', '--diff-base', h2,
      '--', '--pass', '2', '--last', 'full', '--fixed-below', '--range-base', h2, '--pass1-depth', 'light', '--read-only',
    ]);
    expect(blocked.status).toBe(3);
    expect(blocked.out + blocked.err).toContain('AMBIGUOUS_REVIEW_START');
    expect(blocked.out + blocked.err).toContain('--abort-start');
    expect(JSON.parse(fs.readFileSync(ledgerPath, 'utf8')).stops.length).toBe(1);

    // Step C: Supported recovery releases ONLY this proven 0-reader orphan with append-only audit row
    const abortRes = f.bin('gstack-review-log', ['--abort-start', token, '--reason', 'accidental pre-dispatch start with 0 readers']);
    expect(abortRes.status).toBe(0);
    expect(abortRes.out).toContain(`REVIEW_START_ABORTED: token=${token}`);
    expect(abortRes.out).toContain('readers=0');
    expect(fs.existsSync(startFile)).toBe(false);

    // Audit row is durably preserved in append-only review log, does NOT burn a round, and does NOT certify H3
    const loc = branchRoundsPath(f.repo, f.env, f.branch);
    const auditRows = fs.readFileSync(loc.reviewLog, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    expect(auditRows.some((r: any) => r.via === 'abort-start' && r.status === 'aborted' && r.aborted_token === token && r.readers_dispatched === 0)).toBe(true);
    const sumBeforeReview = readBranchRoundSummary(f.repo, f.env)!;
    expect(sumBeforeReview.rounds).toBe(2);
    expect(sumBeforeReview.unconsumed_starts.length).toBe(0);
    expect(sumBeforeReview.evidence.valid).toBe(false);

    // Step D: Re-aborting the same token fails closed
    expect(f.bin('gstack-review-log', ['--abort-start', token, '--reason', 'duplicate abort']).status).toBe(1);

    // Step E: Exact same PR retries authorized read_only_review pass and SUCCEEDS without branch rebuild
    const outOk = path.join(f.root, 'out-ok');
    fs.mkdirSync(outOk, { recursive: true });
    const okPass = f.bin('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', outOk, '--pass', 'p3', '--diff-base', h2,
      '--', '--pass', '2', '--last', 'full', '--fixed-below', '--range-base', h2, '--pass1-depth', 'light', '--read-only',
    ]);
    expect(okPass.status).toBe(0);
    expect(okPass.out + okPass.err).toContain('READ_ONLY_VERIFICATION: authorized');
    expect(fs.existsSync(path.join(outOk, 'pass-manifest.json'))).toBe(true);

    // Step F: Complete the read-only review cleanly at H3 -> evidence binds cleanly
    const t3Start = f.bin('gstack-review-log', ['--start', 'review']).out.trim().split('\n')[0]!;
    const fin = f.bin('gstack-review-log', [
      '--finish', t3Start,
      JSON.stringify({
        skill: 'review', status: 'clean', issues_found: 0, critical: 0, informational: 0,
        findings: [], via: 'ship', completed: true, converged: true, cycles: 1, pass: 3, review_scope: 'frozen',
      }),
    ]);
    expect(fin.status).toBe(0);
    const sumFinal = readBranchRoundSummary(f.repo, f.env)!;
    expect(sumFinal.rounds).toBe(2);
    expect(sumFinal.evidence.valid).toBe(true);
    expect(sumFinal.evidence.head).toBe(h3);
    expect(unresolvedCapStopAt(f.repo, f.env, { head: h3, tree: t3, base: 'main' }).blocked).toBe(false);
  }, 60_000);

  test('2. Negative control (live-reader): bound manifest token, active reader state, or in_progress round MUST refuse abort and keep start intact', () => {
    const f = makeFixture('feat/live-reader-neg');
    const { h3, t3, ledgerPath } = f.seedTwoRounds();
    const tok = f.bin('gstack-review-log', ['--start', 'review']).out.trim().split('\n')[0]!;
    const startFile = path.join(f.projDir, '.review-starts', `${tok}.json`);

    // 2a: Token bound in pass-manifest.json log_starts
    const liveOut = path.join(f.root, 'out-live');
    fs.mkdirSync(liveOut, { recursive: true });
    fs.writeFileSync(path.join(liveOut, 'pass-manifest.json'), JSON.stringify({
      pass: 'p3', out: liveOut, log_starts: { specialists: tok }, readers: [{ role: 'specialist-batched', stage: 'specialists', state: 'planned' }],
    }));
    const led = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
    led.rounds.push({ id: 'r3-live', round_kind: 'full', source: 'dispatch', pass_id: 'p3', out: liveOut, head: h3, tree: t3, wtree: t3, started_at: '2026-12-16T18:20:00Z', status: 'clean', blocking_open: [], evidence_paths: [] });
    fs.writeFileSync(ledgerPath, JSON.stringify(led, null, 2));
    const r2a = abortUnusedReviewStart(f.repo, tok, 'attempt abort bound token', f.env);
    expect(r2a.ok).toBe(false);
    expect(!r2a.ok && r2a.error).toContain('bound to pass manifest');
    expect(fs.existsSync(startFile)).toBe(true);

    // 2b: Active reader state ('running') in manifest even when token is not in log_starts
    fs.writeFileSync(path.join(liveOut, 'pass-manifest.json'), JSON.stringify({
      pass: 'p3', out: liveOut, log_starts: {}, readers: [{ role: 'red-team', stage: 'red-team', state: 'running' }],
    }));
    const r2b = abortUnusedReviewStart(f.repo, tok, 'attempt abort during running reader', f.env);
    expect(r2b.ok).toBe(false);
    expect(!r2b.ok && r2b.error).toContain('active reader');
    expect(fs.existsSync(startFile)).toBe(true);

    // 2c: in_progress round in ledger with no manifest yet (uncancelled active dispatch)
    fs.rmSync(path.join(liveOut, 'pass-manifest.json'));
    led.rounds[2].status = 'in_progress';
    fs.writeFileSync(ledgerPath, JSON.stringify(led, null, 2));
    const r2c = abortUnusedReviewStart(f.repo, tok, 'attempt abort during in_progress round', f.env);
    expect(r2c.ok).toBe(false);
    expect(!r2c.ok && r2c.error).toContain('live in-progress round');
    expect(fs.existsSync(startFile)).toBe(true);
  }, 60_000);

  test('3. Negative control (unknown): missing, corrupt JSON, symlink, corrupt ledger, corrupt manifest, or unreadable sibling start MUST fail closed', () => {
    const f = makeFixture('feat/unknown-neg');
    const { h3, t3, ledgerPath } = f.seedTwoRounds();
    const startsDir = path.join(f.projDir, '.review-starts');
    fs.mkdirSync(startsDir, { recursive: true });

    // 3a: Non-existent UUID
    const missing = abortUnusedReviewStart(f.repo, '11111111-1111-4111-8111-111111111111', 'missing', f.env);
    expect(missing.ok).toBe(false);

    // 3b: Corrupt start JSON
    const corruptTok = '22222222-2222-4222-8222-222222222222';
    const corruptFile = path.join(startsDir, `${corruptTok}.json`);
    fs.writeFileSync(corruptFile, '{not-valid-json');
    const r3b = abortUnusedReviewStart(f.repo, corruptTok, 'corrupt start', f.env);
    expect(r3b.ok).toBe(false);
    expect(fs.existsSync(corruptFile)).toBe(true);

    // 3c: Valid start blocked by unreadable sibling start in .review-starts
    const goodTok = f.bin('gstack-review-log', ['--start', 'review']).out.trim().split('\n')[0]!;
    const goodFile = path.join(startsDir, `${goodTok}.json`);
    const r3c = abortUnusedReviewStart(f.repo, goodTok, 'corrupt sibling exists', f.env);
    expect(r3c.ok).toBe(false);
    expect(!r3c.ok && r3c.error).toContain('unreadable/corrupt start file');
    expect(fs.existsSync(goodFile)).toBe(true);
    fs.unlinkSync(corruptFile);

    // 3d: Symlink start file
    const realTarget = path.join(f.root, 'target.json');
    fs.writeFileSync(realTarget, fs.readFileSync(goodFile, 'utf8'));
    const symTok = '33333333-3333-4333-8333-333333333333';
    fs.symlinkSync(realTarget, path.join(startsDir, `${symTok}.json`));
    const r3d = abortUnusedReviewStart(f.repo, symTok, 'symlink start', f.env);
    expect(r3d.ok).toBe(false);
    fs.unlinkSync(path.join(startsDir, `${symTok}.json`));

    // 3e: Corrupt pass-manifest.json on a round
    const badOut = path.join(f.root, 'out-corrupt');
    fs.mkdirSync(badOut, { recursive: true });
    fs.writeFileSync(path.join(badOut, 'pass-manifest.json'), '{{corrupt');
    const ledBackup = fs.readFileSync(ledgerPath, 'utf8');
    const led = JSON.parse(ledBackup);
    led.rounds.push({ id: 'r3-bad', round_kind: 'full', source: 'dispatch', pass_id: 'p3', out: badOut, head: h3, tree: t3, wtree: t3, started_at: '2026-12-16T18:20:00Z', status: 'clean', blocking_open: [], evidence_paths: [] });
    fs.writeFileSync(ledgerPath, JSON.stringify(led, null, 2));
    const r3e = abortUnusedReviewStart(f.repo, goodTok, 'corrupt manifest', f.env);
    expect(r3e.ok).toBe(false);
    expect(!r3e.ok && r3e.error).toContain('unreadable or corrupt');
    expect(fs.existsSync(goodFile)).toBe(true);

    // 3f: Corrupt ledger JSON
    fs.writeFileSync(ledgerPath, '{corrupt-ledger');
    const r3f = abortUnusedReviewStart(f.repo, goodTok, 'corrupt ledger', f.env);
    expect(r3f.ok).toBe(false);
    expect(!r3f.ok && r3f.error).toContain('corrupt or unreadable');
    expect(fs.existsSync(goodFile)).toBe(true);
  }, 60_000);

  test('4. Negative control (stale): dirty tree, moved tree commit, same-tree moved HEAD SHA, and cross-branch start MUST fail closed', () => {
    const f = makeFixture('feat/stale-neg');
    f.seedTwoRounds();
    const tok = f.bin('gstack-review-log', ['--start', 'review']).out.trim().split('\n')[0]!;
    const startFile = path.join(f.projDir, '.review-starts', `${tok}.json`);

    // 4a: Dirty working tree
    fs.writeFileSync(path.join(f.repo, 'src/app.ts'), 'export const v = 999;\n');
    const r4a = abortUnusedReviewStart(f.repo, tok, 'dirty tree', f.env);
    expect(r4a.ok).toBe(false);
    expect(!r4a.ok && r4a.error).toContain('dirty');
    expect(fs.existsSync(startFile)).toBe(true);
    f.git(['checkout', '--', 'src/app.ts']);

    // 4b: Same-tree moved HEAD SHA (git commit --allow-empty changes HEAD while keeping identical tree!)
    f.git(['commit', '--allow-empty', '-m', 'same-tree-new-head']);
    const r4b = abortUnusedReviewStart(f.repo, tok, 'same-tree head mismatch', f.env);
    expect(r4b.ok).toBe(false);
    expect(!r4b.ok && r4b.error).toContain('stale start token');
    expect(fs.existsSync(startFile)).toBe(true);

    // 4c: Moved tree commit
    f.commitFile('src/app.ts', 'export const v = 5;\n', 'h4-tree-moved');
    const r4c = abortUnusedReviewStart(f.repo, tok, 'tree moved', f.env);
    expect(r4c.ok).toBe(false);
    expect(!r4c.ok && r4c.error).toContain('stale start token');
    expect(fs.existsSync(startFile)).toBe(true);

    // 4d: Cross-branch start token
    f.git(['checkout', '-b', 'feat/other-branch']);
    const r4d = abortUnusedReviewStart(f.repo, tok, 'cross-branch', f.env);
    expect(r4d.ok).toBe(false);
    expect(!r4d.ok && r4d.error).toContain('belongs to');
    expect(fs.existsSync(startFile)).toBe(true);
  }, 60_000);

  test('5. Negative control (genuine-defect) + consolidated predicate & under-cap guards: real blockers stay blocked even after orphan abort', () => {
    const f = makeFixture('feat/genuine-defect-neg');
    const { h2, h3, t3 } = f.seedTwoRounds({ r2Status: 'issues_found', r2Blockers: ['src/app.ts:2:r2-real-blocker'] });

    // Orphan start + abort MUST NOT clear genuine open blocker
    const tok = f.bin('gstack-review-log', ['--start', 'review']).out.trim().split('\n')[0]!;
    expect(f.bin('gstack-review-log', ['--abort-start', tok, '--reason', 'clean up 0-reader start']).status).toBe(0);

    const sum = readBranchRoundSummary(f.repo, f.env)!;
    expect(sum.unresolved_blockers).toContain('src/app.ts:2:r2-real-blocker');
    expect(sum.evidence.valid).toBe(false);

    // Prior-head defect stays uncertified and blocked for non-read-only dispatch (status 3) and unresolvedCapStopAt
    const outDefNorm = path.join(f.root, 'out-defect-norm');
    fs.mkdirSync(outDefNorm, { recursive: true });
    const blockedNorm = f.bin('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', outDefNorm, '--pass', 'p3', '--diff-base', h2,
      '--', '--pass', '2', '--last', 'full', '--fixed-blocking', '--range-base', h2, '--pass1-depth', 'light',
    ]);
    expect(blockedNorm.status).toBe(3);
    expect(blockedNorm.out + blockedNorm.err).toContain('PR_ROUND_CAP');
    expect(unresolvedCapStopAt(f.repo, f.env, { head: h3, tree: t3, base: 'main' }).blocked).toBe(true);

    // Genuine open defect AT current head h3 MUST STILL BLOCK even after 0-reader orphan abort and authorized --read-only (#5537 T18 contract)
    const fSameHead = makeFixture('feat/genuine-defect-same-head');
    const sh = fSameHead.seedTwoRounds({ r2Status: 'issues_found', r2Blockers: ['src/app.ts:2:r2-blocker'] });
    const shLed = JSON.parse(fs.readFileSync(sh.ledgerPath, 'utf8'));
    shLed.stops.push({
      at: '2026-12-16T18:18:00Z', head: sh.h3, tree: sh.t3, rounds: 2, cap: 2,
      reason: 'PR_ROUND_CAP', unresolved_blockers: ['src/app.ts:9:same-head-blocker'],
      evidence_paths: [sh.ledgerPath], source: 'cap-refusal',
    });
    fs.writeFileSync(sh.ledgerPath, JSON.stringify(shLed, null, 2));
    authorizeReadOnly(fSameHead, sh.h3, 'approved');
    const shTok = fSameHead.bin('gstack-review-log', ['--start', 'review']).out.trim().split('\n')[0]!;
    expect(fSameHead.bin('gstack-review-log', ['--abort-start', shTok, '--reason', 'clean up 0-reader start']).status).toBe(0);
    const outDef = path.join(fSameHead.root, 'out-defect');
    fs.mkdirSync(outDef, { recursive: true });
    const blocked = fSameHead.bin('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', outDef, '--pass', 'p3', '--diff-base', sh.h2,
      '--', '--pass', '2', '--last', 'full', '--fixed-below', '--range-base', sh.h2, '--pass1-depth', 'light', '--read-only',
    ]);
    expect(blocked.status).toBe(3);
    expect(blocked.out + blocked.err).toContain('PR_ROUND_CAP');
    expect(unresolvedCapStopAt(fSameHead.repo, fSameHead.env, { head: sh.h3, tree: sh.t3, base: 'main' }).blocked).toBe(true);

    // Consolidated predicate check: standalone clean voice row at H3 MUST NOT erase R2 blocker or certify evidence
    const voiceTok = f.bin('gstack-review-log', ['--start', 'codex-review']).out.trim().split('\n')[0]!;
    expect(f.bin('gstack-review-log', [
      '--finish', voiceTok,
      JSON.stringify({
        skill: 'codex-review', status: 'clean', issues_found: 0, critical: 0, informational: 0,
        findings: [], via: 'ship', completed: true, converged: true, cycles: 1, pass: 3, review_scope: 'frozen',
      }),
    ]).status).toBe(0);
    const sumAfterVoice = readBranchRoundSummary(f.repo, f.env)!;
    expect(sumAfterVoice.unresolved_blockers).toContain('src/app.ts:2:r2-real-blocker');
    expect(sumAfterVoice.evidence.valid).toBe(false);

    // Consolidated predicate check: zero-finding issues_found row MUST NOT erase R2 blocker
    const zTok = f.bin('gstack-review-log', ['--start', 'review']).out.trim().split('\n')[0]!;
    expect(f.bin('gstack-review-log', [
      '--finish', zTok,
      JSON.stringify({
        skill: 'review', status: 'issues_found', issues_found: 0, critical: 0, informational: 0,
        findings: [], via: 'ship', completed: true, converged: false, cycles: 1, pass: 4, review_scope: 'frozen',
      }),
    ]).status).toBe(0);
    const sumAfterZero = readBranchRoundSummary(f.repo, f.env)!;
    expect(sumAfterZero.unresolved_blockers).toContain('src/app.ts:2:r2-real-blocker');
    expect(sumAfterZero.evidence.valid).toBe(false);

    // Under-cap check: hitting AMBIGUOUS_REVIEW_START at rounds=1/2 persists zero cap-refusal stops
    const f2 = makeFixture('feat/orphan-undercap');
    const u1 = f2.commitFile('src/app.ts', 'export const u = 1;\n', 'u1');
    const u2 = f2.commitFile('src/app.ts', 'export const u = 2;\n', 'u2');
    const uLoc = branchRoundsPath(f2.repo, f2.env, f2.branch);
    fs.mkdirSync(path.dirname(uLoc.file), { recursive: true });
    fs.writeFileSync(uLoc.file, JSON.stringify({
      v: 1, branch: f2.branch, slug: f2.slug, updated_at: new Date().toISOString(),
      rounds: [{ id: 'r1', round_kind: 'full', source: 'dispatch', pass_id: 'p1', head: u1.head, tree: u1.tree, wtree: u1.tree, started_at: '2026-12-16T18:00:00Z', completed_at: '2026-12-16T18:05:00Z', status: 'issues_found', blocking_open: ['src/app.ts:1:r1-bug'], evidence_paths: [] }],
      stops: [],
    }, null, 2));
    const uTok = f2.bin('gstack-review-log', ['--start', 'review']).out.trim().split('\n')[0]!;
    const outU = path.join(f2.root, 'out-u');
    fs.mkdirSync(outU, { recursive: true });
    expect(f2.bin('gstack-review-dispatch', ['pass', '--base', 'main', '--out', outU, '--pass', 'p2', '--diff-base', u1.head, '--', '--pass', '1', '--last', 'full', '--fixed-blocking', '--range-base', u1.head, '--pass1-depth', 'light']).status).toBe(3);
    expect(JSON.parse(fs.readFileSync(uLoc.file, 'utf8')).stops.length).toBe(0);
    expect(f2.bin('gstack-review-log', ['--abort-start', uTok, '--reason', 'unused under-cap start']).status).toBe(0);
    expect(evaluateDispatchGate(f2.repo, f2.env, { kind: 'pass', nextStep: 'full', base: 'main' })?.allowed).toBe(true);
    expect(u2.head).toBeTruthy();
  }, 60_000);

  test('6. Interrupted recovery: crash between durable audit append and start-file unlink resumes idempotently without duplicating audit rows or losing real stops', () => {
    const f = makeFixture('feat/interrupted-recovery');
    const { h2, h3, t3 } = f.seedTwoRounds();
    authorizeReadOnly(f, h3, 'approved');

    const startRes = f.bin('gstack-review-log', ['--start', 'review']);
    expect(startRes.status).toBe(0);
    const tok = startRes.out.trim().split('\n')[0]!;
    const startFile = path.join(f.projDir, '.review-starts', `${tok}.json`);
    const startData = JSON.parse(fs.readFileSync(startFile, 'utf8'));

    // Simulate interruption right AFTER appending the durable abort-start audit row and BEFORE unlinking .review-starts/<tok>.json
    const loc = branchRoundsPath(f.repo, f.env, f.branch);
    const partialAuditRow = {
      skill: startData.skill, timestamp: '2026-12-16T19:05:00.000Z', status: 'aborted', via: 'abort-start',
      completed: false, converged: false, aborted_token: tok, aborted_started_at: startData.started_at,
      reason: 'pre-crash abort attempt', readers_dispatched: 0,
      commit: h3.slice(0, 7), commit_full: h3, tree: t3, wtree: t3,
    };
    fs.mkdirSync(path.dirname(loc.reviewLog), { recursive: true, mode: 0o700 });
    fs.appendFileSync(loc.reviewLog, JSON.stringify(partialAuditRow) + '\n', { mode: 0o600 });
    expect(fs.existsSync(startFile)).toBe(true);

    // Retry --abort-start MUST succeed idempotently, finish unlinking startFile, and NOT duplicate the audit row
    const retry = f.bin('gstack-review-log', ['--abort-start', tok, '--reason', 'retry after interrupted unlink']);
    expect(retry.status).toBe(0);
    expect(retry.out).toContain(`REVIEW_START_ABORTED: token=${tok}`);
    expect(retry.out).toContain('resumed=true');
    expect(fs.existsSync(startFile)).toBe(false);

    const rows = fs.readFileSync(loc.reviewLog, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    expect(rows.filter((r: any) => r.aborted_token === tok).length).toBe(1);

    // Authorized read-only dispatch now succeeds cleanly
    const outOk = path.join(f.root, 'out-resumed');
    fs.mkdirSync(outOk, { recursive: true });
    const passOk = f.bin('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', outOk, '--pass', 'p3', '--diff-base', h2,
      '--', '--pass', '2', '--last', 'full', '--fixed-below', '--range-base', h2, '--pass1-depth', 'light', '--read-only',
    ]);
    expect(passOk.status).toBe(0);
    expect(passOk.out + passOk.err).toContain('READ_ONLY_VERIFICATION: authorized');

    // Negative sub-case: interrupted recovery MUST NOT drop a legitimate real-blocker stop
    const fDef = makeFixture('feat/interrupted-with-blocker');
    const d = fDef.seedTwoRounds({ r2Status: 'issues_found', r2Blockers: ['src/app.ts:9:real-bug'] });
    const dOut = path.join(fDef.root, 'out-blocker-stop');
    fs.mkdirSync(dOut, { recursive: true });
    expect(fDef.bin('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', dOut, '--pass', 'p3', '--diff-base', d.h2,
      '--', '--pass', '2', '--last', 'full', '--fixed-below', '--range-base', d.h2, '--pass1-depth', 'light', '--read-only',
    ]).status).toBe(3);
    const dTok = fDef.bin('gstack-review-log', ['--start', 'review']).out.trim().split('\n')[0]!;
    const dLoc = branchRoundsPath(fDef.repo, fDef.env, fDef.branch);
    const dStart = JSON.parse(fs.readFileSync(path.join(fDef.projDir, '.review-starts', `${dTok}.json`), 'utf8'));
    fs.appendFileSync(dLoc.reviewLog, JSON.stringify({
      skill: dStart.skill, timestamp: '2026-12-16T19:05:00.000Z', status: 'aborted', via: 'abort-start',
      completed: false, converged: false, aborted_token: dTok, aborted_started_at: dStart.started_at,
      reason: 'pre-crash abort', readers_dispatched: 0,
      commit: d.h3.slice(0, 7), commit_full: d.h3, tree: d.t3, wtree: d.t3,
    }) + '\n', { mode: 0o600 });
    expect(fDef.bin('gstack-review-log', ['--abort-start', dTok, '--reason', 'retry with blocker']).status).toBe(0);
    expect(JSON.parse(fs.readFileSync(dLoc.file, 'utf8')).stops.length).toBeGreaterThanOrEqual(1);
    expect(readBranchRoundSummary(fDef.repo, fDef.env)!.unresolved_blockers).toContain('src/app.ts:9:real-bug');
    expect(unresolvedCapStopAt(fDef.repo, fDef.env, { head: d.h3, tree: d.t3, base: 'main' }).blocked).toBe(true);
    expect(evaluateDispatchGate(fDef.repo, fDef.env, { kind: 'pass', nextStep: 'full', readOnly: true, base: 'main' })?.allowed).toBe(false);
  }, 60_000);

  test('7. read_only_review rejection revokes approval, blocks evidence/Step-11 voices/cap-stop, and fresh H4 approval recovers cleanly', () => {
    const f = makeFixture('feat/ro-revoke-recover');
    const { h2, h3, t3 } = f.seedTwoRounds({ r2Status: 'clean' });
    authorizeReadOnly(f, h3, 'approved');
    expect(readAuthorizedReadOnlyReview(f.repo, f.env, f.branch, h3)).not.toBeNull();

    // Dispatch and finish a clean read-only Step 9 pass on H3
    const roOut = path.join(f.root, 'out-ro-h3');
    fs.mkdirSync(roOut, { recursive: true });
    const passRo = f.bin('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', roOut, '--pass', 'p3', '--diff-base', h2,
      '--', '--pass', '2', '--last', 'full', '--fixed-below', '--range-base', h2, '--pass1-depth', 'light', '--read-only',
    ]);
    expect(passRo.status, passRo.out + passRo.err).toBe(0);
    const tok3 = f.bin('gstack-review-log', ['--start', 'review']).out.trim().split('\n')[0]!;
    expect(f.bin('gstack-review-log', [
      '--finish', tok3,
      JSON.stringify({
        skill: 'review', status: 'clean', issues_found: 0, critical: 0, informational: 0,
        findings: [], via: 'ship', completed: true, converged: true, cycles: 1, pass: 3, review_scope: 'frozen',
      }),
    ]).status).toBe(0);
    expect(readBranchRoundSummary(f.repo, f.env)!.evidence.valid).toBe(true);
    expect(unresolvedCapStopAt(f.repo, f.env, { head: h3, tree: t3, base: 'main' }).blocked).toBe(false);

    // Revoke H3 read_only_review via append-only --outcome rejected
    authorizeReadOnly(f, h3, 'rejected');
    expect(readAuthorizedReadOnlyReview(f.repo, f.env, f.branch, h3)).toBeNull();
    const afterRevoke = readBranchRoundSummary(f.repo, f.env)!;
    expect(afterRevoke.evidence.valid).toBe(false);
    expect(afterRevoke.records.some(r => r.head === h3 && r.read_only_revoked === true)).toBe(true);
    expect(unresolvedCapStopAt(f.repo, f.env, { head: h3, tree: t3, base: 'main' }).blocked).toBe(true);
    // Separate pass --voices / voices_only at rounds === cap MUST fail closed once read_only_review is revoked
    const voicesGate = evaluateDispatchGate(f.repo, f.env, { kind: 'pass', voicesOnly: true, nextStep: 'voices', base: 'main' });
    expect(voicesGate?.allowed).toBe(false);

    // Advance to H4: still blocked before fresh H4 review
    const { head: h4, tree: t4 } = f.commitFile('src/app.ts', 'export const v = 5;\n', 'fix: h4');
    expect(unresolvedCapStopAt(f.repo, f.env, { head: h4, tree: t4, base: 'main' }).blocked).toBe(true);

    // Authorize fresh read_only_review on H4 and complete clean pass -> ancestor revoked H3 does NOT permanently brick H4
    authorizeReadOnly(f, h4, 'approved');
    const roOut4 = path.join(f.root, 'out-ro-h4');
    fs.mkdirSync(roOut4, { recursive: true });
    expect(f.bin('gstack-review-dispatch', [
      'pass', '--base', 'main', '--out', roOut4, '--pass', 'p4', '--diff-base', h3,
      '--', '--pass', '2', '--last', 'full', '--fixed-below', '--range-base', h3, '--pass1-depth', 'light', '--read-only',
    ]).status).toBe(0);
    const tok4 = f.bin('gstack-review-log', ['--start', 'review']).out.trim().split('\n')[0]!;
    expect(f.bin('gstack-review-log', [
      '--finish', tok4,
      JSON.stringify({
        skill: 'review', status: 'clean', issues_found: 0, critical: 0, informational: 0,
        findings: [], via: 'ship', completed: true, converged: true, cycles: 1, pass: 4, review_scope: 'frozen',
      }),
    ]).status).toBe(0);
    expect(readBranchRoundSummary(f.repo, f.env)!.evidence.valid).toBe(true);
    expect(unresolvedCapStopAt(f.repo, f.env, { head: h4, tree: t4, base: 'main' }).blocked).toBe(false);
  }, 60_000);

  test('8. Real PassReader states (intent/queued/created/rendered), voice_slots, superseded_attempts, uppercase UUID defense, completed dispatch round, and cancelled_zero_readers reconciliation', () => {
    const f = makeFixture('feat/orphan-states-and-dispatch');
    const { head: h1, tree: t1 } = f.commitFile('src/app.ts', 'export const v = 10;\n', 'c1');
    const loc = branchRoundsPath(f.repo, f.env, f.branch);
    const tok = f.bin('gstack-review-log', ['--start', 'review']).out.trim().split('\n')[0]!;
    const startFile = path.join(f.projDir, '.review-starts', `${tok}.json`);

    // 8a: Real PassReader active states in voice_slots manifests ('rendered', 'intent', 'queued', 'created')
    const voiceOut = path.join(f.root, 'out-voice-slot');
    fs.mkdirSync(voiceOut, { recursive: true });
    fs.mkdirSync(path.dirname(loc.file), { recursive: true });
    for (const activeState of ['rendered', 'intent', 'queued', 'created']) {
      fs.writeFileSync(path.join(voiceOut, 'pass-manifest.json'), JSON.stringify({
        pass: 'v1', out: voiceOut, log_starts: {}, readers: [{ reader: 'outside-voice', stage: 'voices', state: activeState }],
      }));
      fs.writeFileSync(loc.file, JSON.stringify({
        v: 1, branch: f.branch, slug: f.slug, updated_at: new Date().toISOString(),
        rounds: [], stops: [],
        voice_slots: [{ head: h1, tree: t1, out: voiceOut, started_at: '2026-12-16T18:00:00Z' }],
      }));
      const res = abortUnusedReviewStart(f.repo, tok, `refuse ${activeState}`, f.env);
      expect(res.ok, `expected refusal for voice_slots state=${activeState}`).toBe(false);
      expect(fs.existsSync(startFile)).toBe(true);
    }

    // 8b: Token bound in r.superseded_attempts[0].out/pass-manifest.json MUST refuse
    const supOut = path.join(f.root, 'out-superseded');
    fs.mkdirSync(supOut, { recursive: true });
    fs.writeFileSync(path.join(supOut, 'pass-manifest.json'), JSON.stringify({
      pass: 'p1-old', out: supOut, log_starts: { review: tok }, readers: [{ reader: 'specialist', stage: 'specialists', state: 'failed' }],
    }));
    fs.writeFileSync(loc.file, JSON.stringify({
      v: 1, branch: f.branch, slug: f.slug, updated_at: new Date().toISOString(),
      rounds: [{
        id: 'r1', round_kind: 'full', source: 'dispatch', pass_id: 'p1', head: h1, tree: t1, wtree: t1,
        started_at: '2026-12-16T18:00:00Z', completed_at: '2026-12-16T18:05:00Z', status: 'clean', blocking_open: [], evidence_paths: [],
        superseded_attempts: [{ pass_id: 'p1-old', out: supOut, at: '2026-12-16T18:01:00Z', reason: 'failed' }],
      }],
      stops: [],
    }));
    const supRes = abortUnusedReviewStart(f.repo, tok, 'attempt abort on superseded token', f.env);
    expect(supRes.ok).toBe(false);
    expect(fs.existsSync(startFile)).toBe(true);

    // 8c: Uppercase UUID MUST NOT bypass manifest-binding checks
    const upperRes = abortUnusedReviewStart(f.repo, tok.toUpperCase(), 'uppercase bypass attempt', f.env);
    expect(upperRes.ok).toBe(false);
    expect(fs.existsSync(startFile)).toBe(true);

    // 8d: Real completed gstack-review-dispatch round (on-disk status:'in_progress', reconciled to clean) + cancelled_zero_readers round (readers state:'rendered') MUST ALLOW abort of unrelated H2 orphan start
    const f2 = makeFixture('feat/orphan-completed-dispatch');
    const c1 = f2.commitFile('src/app.ts', 'export const a = 1;\n', 'c1');
    const p1Out = path.join(f2.root, 'out-p1');
    fs.mkdirSync(p1Out, { recursive: true });
    expect(recordDispatchedRound(f2.repo, f2.env, {
      passId: 'p1', out: p1Out, ledger: path.join(p1Out, 'review-ledger.jsonl'), merged: path.join(p1Out, 'merged.jsonl'),
      base: 'main', nextStep: 'full',
    }).ok).toBe(true);
    const p1Tok = f2.bin('gstack-review-log', ['--start', 'review']).out.trim().split('\n')[0]!;
    fs.writeFileSync(path.join(p1Out, 'pass-manifest.json'), JSON.stringify({
      pass: 'p1', out: p1Out, log_starts: { review: p1Tok },
      readers: [{ reader: 'specialist', stage: 'specialists', state: 'collected' }],
    }));
    // Verify on-disk status is indeed 'in_progress' (exact production behavior of recordDispatchedRound)
    const loc2 = branchRoundsPath(f2.repo, f2.env, f2.branch);
    expect(JSON.parse(fs.readFileSync(loc2.file, 'utf8')).rounds[0].status).toBe('in_progress');
    // Finish p1 via gstack-review-log --finish
    expect(f2.bin('gstack-review-log', [
      '--finish', p1Tok,
      JSON.stringify({
        skill: 'review', status: 'clean', issues_found: 0, critical: 0, informational: 0,
        findings: [], via: 'ship', completed: true, converged: true, cycles: 1, pass: 1, review_scope: 'frozen',
      }),
    ]).status).toBe(0);
    // Also add a cancelled_zero_readers round whose readers remain in state 'rendered'
    const cancelOut = path.join(f2.root, 'out-cancel0');
    fs.mkdirSync(cancelOut, { recursive: true });
    const cancelLedger = path.join(cancelOut, 'review-ledger.jsonl');
    fs.writeFileSync(path.join(cancelOut, 'pass-manifest.json'), JSON.stringify({
      pass: 'p1c', out: cancelOut, log_starts: {},
      readers: [{ reader: 'specialist', stage: 'specialists', state: 'rendered' }],
    }));
    fs.writeFileSync(cancelLedger, JSON.stringify({ event: 'rendered', reader: 'specialist' }) + '\n' + JSON.stringify({ event: 'cancelled', reader: 'specialist', reason: 'zero readers' }) + '\n');
    const rawL2 = JSON.parse(fs.readFileSync(loc2.file, 'utf8'));
    rawL2.rounds.push({
      id: 'cancel0', round_kind: 'full', source: 'dispatch', pass_id: 'p1c', out: cancelOut, ledger: cancelLedger,
      head: c1.head, tree: c1.tree, wtree: c1.tree, started_at: '2026-12-16T18:02:00Z', status: 'in_progress', blocking_open: [], evidence_paths: [cancelLedger],
    });
    fs.writeFileSync(loc2.file, JSON.stringify(rawL2, null, 2));

    // Commit H2, capture orphan start on H2, verify abortUnusedReviewStart SUCCEEDS cleanly
    f2.commitFile('src/app.ts', 'export const a = 2;\n', 'c2');
    const orphanH2 = f2.bin('gstack-review-log', ['--start', 'review']).out.trim().split('\n')[0]!;
    const okAbort = abortUnusedReviewStart(f2.repo, orphanH2, 'abort orphan after real completed dispatch + cancelled_zero_readers', f2.env);
    expect(okAbort.ok, okAbort.ok ? okAbort.line : okAbort.error).toBe(true);
  }, 60_000);

  test('9. Budget reservation tree (direct + handoff child + malformed marker), already_logged refusal, unreservedDispatches skip, and fixRangeBase skip', () => {
    const f = makeFixture('feat/orphan-budget-and-fixrange');
    f.commitFile('src/app.ts', 'export const x = 1;\n', 'c1');
    const tok = f.bin('gstack-review-log', ['--start', 'review']).out.trim().split('\n')[0]!;
    const startFile = path.join(f.projDir, '.review-starts', `${tok}.json`);
    const marker = path.join(f.projDir, `${sanitizeReviewBranch(f.branch)}-ship-budget.json`);

    // 9a: Direct active capped reservation (both res.token and res.starts[].token) refuses
    const parentLedger = path.join(f.root, 'budget-parent.json');
    const childLedger = path.join(f.root, 'budget-child.json');
    fs.writeFileSync(marker, JSON.stringify({ ledger: parentLedger }));
    fs.writeFileSync(parentLedger, JSON.stringify({
      run: 'r-parent', cap: 50000000, mode: 'enforce', reservations: [{ id: 'res-1', token: tok, state: 'consumed' }], handoffs: [],
    }));
    expect(abortUnusedReviewStart(f.repo, tok, 'direct res.token', f.env).ok).toBe(false);
    expect(fs.existsSync(startFile)).toBe(true);

    // 9b: Active capped handoff child ledger reserving tok via starts[].token refuses even when marker points to parent
    fs.writeFileSync(parentLedger, JSON.stringify({
      run: 'r-parent', cap: 50000000, mode: 'enforce', reservations: [], handoffs: [{ child_ledgers: [childLedger] }],
    }));
    fs.writeFileSync(childLedger, JSON.stringify({
      run: 'r-child', cap: 50000000, mode: 'enforce', reservations: [{ id: 'res-c', starts: [{ token: tok, at: new Date().toISOString() }], state: 'consumed' }], handoffs: [],
    }));
    expect(abortUnusedReviewStart(f.repo, tok, 'handoff child starts[].token', f.env).ok).toBe(false);
    expect(fs.existsSync(startFile)).toBe(true);

    // 9c: Structurally invalid valid JSON '{}' in budgetMarker fails closed
    fs.writeFileSync(marker, '{}');
    expect(abortUnusedReviewStart(f.repo, tok, 'malformed marker json', f.env).ok).toBe(false);
    expect(fs.existsSync(startFile)).toBe(true);
    fs.unlinkSync(marker);

    // 9d: Non-matching row already referencing tok in reviews.jsonl fails closed
    const loc = branchRoundsPath(f.repo, f.env, f.branch);
    fs.mkdirSync(path.dirname(loc.reviewLog), { recursive: true });
    fs.writeFileSync(loc.reviewLog, JSON.stringify({ skill: 'review', status: 'clean', note: tok }) + '\n');
    expect(abortUnusedReviewStart(f.repo, tok, 'already logged non-matching', f.env).ok).toBe(false);
    expect(fs.existsSync(startFile)).toBe(true);
    fs.unlinkSync(loc.reviewLog);

    // 9e: unreservedDispatches ignores via:'abort-start' 0-reader audit rows under a capped budget ledger
    const runStartIso = new Date(Date.now() - 10_000).toISOString();
    expect(abortUnusedReviewStart(f.repo, tok, 'valid abort before capped close', f.env).ok).toBe(true);
    const fakeLedger = {
      file: parentLedger, review_log: loc.reviewLog, created_at: runStartIso,
      reservations: [], handoffs: [],
    } as unknown as Ledger;
    expect(unreservedDispatches(fakeLedger)).toEqual([]);

    // 9f: gstack-review-log --start review --fix-range ignores via:'abort-start' rows (both review and voice)
    const p1Tok = f.bin('gstack-review-log', ['--start', 'review']).out.trim().split('\n')[0]!;
    fs.writeFileSync(path.join(f.repo, 'src/app.ts'), 'export const x = 2;\n');
    expect(f.bin('gstack-review-log', [
      '--finish', p1Tok,
      JSON.stringify({
        skill: 'review', status: 'issues_found', issues_found: 1, critical: 1, informational: 0,
        findings: [{ fingerprint: 'src/app.ts:1:x', severity: 'CRITICAL', action: 'fixed' }],
        via: 'ship', completed: true, converged: false, cycles: 1, pass: 1, review_scope: 'frozen',
      }),
    ]).status).toBe(0);
    f.commitFile('src/app.ts', 'export const x = 2;\n', 'fix after p1');
    // Capture and abort both an unused review start and an unused edge-case-audit voice start
    const oRev = f.bin('gstack-review-log', ['--start', 'review']).out.trim().split('\n')[0]!;
    const oVoice = f.bin('gstack-review-log', ['--start', 'edge-case-audit']).out.trim().split('\n')[0]!;
    expect(f.bin('gstack-review-log', ['--abort-start', oRev, '--reason', 'unused review start']).status).toBe(0);
    expect(f.bin('gstack-review-log', ['--abort-start', oVoice, '--reason', 'unused voice start']).status).toBe(0);
    // --start review --fix-range MUST succeed and emit FIX_BASE=
    const fixStart = f.bin('gstack-review-log', ['--start', 'review', '--fix-range']);
    expect(fixStart.status, fixStart.out + fixStart.err).toBe(0);
    expect(fixStart.out).toContain('FIX_BASE=');
  }, 60_000);

  test('10. Branch-name sanitization in isAmbiguousStartReason, docs-only voices_only R2 clearance, non-blocking --findings R2 clearance, and CLI usage/subdir checks', () => {
    // 10a: Branch named fix/ambiguous_review_start MUST NOT supersede a real PR_ROUND_CAP stop
    const fName = makeFixture('fix/ambiguous_review_start');
    const n = fName.seedTwoRounds({ r2Status: 'clean' });
    const nLoc = branchRoundsPath(fName.repo, fName.env, fName.branch);
    const nLedger = JSON.parse(fs.readFileSync(nLoc.file, 'utf8'));
    const realCapStop = {
      at: new Date().toISOString(), head: n.h3, tree: n.t3, rounds: 2, cap: 2,
      reason: `PR_ROUND_CAP: branch=${fName.branch} rounds=2/2 head=${n.h3} tree=${n.t3} (branch ${fName.branch} reached the 2-round review cap)`,
      unresolved_blockers: [] as string[], evidence_paths: [nLoc.file], source: 'cap-refusal' as const,
    };
    expect(isAmbiguousStartReason(realCapStop.reason)).toBe(false);
    expect(isSupersededCapRefusal(realCapStop, { head: n.h3, tree: n.t3 }, { rounds: 2, cap: 2, unconsumedStarts: 0, records: nLedger.rounds })).toBe(false);
    nLedger.stops.push(realCapStop);
    fs.writeFileSync(nLoc.file, JSON.stringify(nLedger, null, 2));
    expect(unresolvedCapStopAt(fName.repo, fName.env, { head: n.h3, tree: n.t3, base: 'main' }).blocked).toBe(true);

    // 10b: Official docs-only voices_only dispatch Round 2 clean clears Round 1 blocker and certifies evidence.valid=true
    const fDocs = makeFixture('docs/citation-only');
    const d1 = fDocs.commitFile('docs/guide.md', '# Guide v1\n', 'docs1');
    const d2 = fDocs.commitFile('docs/guide.md', '# Guide v2\n', 'docs2');
    const dLoc = branchRoundsPath(fDocs.repo, fDocs.env, fDocs.branch);
    fs.mkdirSync(path.dirname(dLoc.file), { recursive: true });
    fs.writeFileSync(dLoc.file, JSON.stringify({
      v: 1, branch: fDocs.branch, slug: fDocs.slug, updated_at: new Date().toISOString(),
      rounds: [
        { id: 'd1', round_kind: 'full', source: 'dispatch', voices_only: true, citation: true, pass_id: 'p1', head: d1.head, tree: d1.tree, wtree: d1.tree, started_at: '2026-12-16T18:00:00Z', completed_at: '2026-12-16T18:05:00Z', status: 'issues_found', blocking_open: ['docs/guide.md:4:citation'], evidence_paths: [] },
        { id: 'd2', round_kind: 'full', source: 'dispatch', voices_only: true, citation: true, pass_id: 'p2', head: d2.head, tree: d2.tree, wtree: d2.tree, started_at: '2026-12-16T18:10:00Z', completed_at: '2026-12-16T18:15:00Z', status: 'clean', blocking_open: [], evidence_paths: [] },
      ],
      stops: [],
    }));
    const dSum = readBranchRoundSummary(fDocs.repo, fDocs.env)!;
    expect(dSum.unresolved_blockers).toEqual([]);
    expect(dSum.evidence.valid).toBe(true);

    // 10c: Committed Round 2 logged with --findings containing ONLY INFORMATIONAL action:'noted' clears Round 1 fixed blocker
    const fInfo = makeFixture('feat/info-noted-r2');
    const i1 = fInfo.commitFile('src/app.ts', 'export const y = 1;\n', 'i1');
    const r1Tok = fInfo.bin('gstack-review-log', ['--start', 'review']).out.trim().split('\n')[0]!;
    expect(fInfo.bin('gstack-review-log', [
      '--finish', r1Tok,
      JSON.stringify({
        skill: 'review', status: 'issues_found', issues_found: 1, critical: 1, informational: 0,
        findings: [{ fingerprint: 'src/app.ts:1:r1-bug', severity: 'CRITICAL', action: 'open', blocking: true }],
        via: 'ship', completed: true, converged: false, cycles: 1, pass: 1, review_scope: 'frozen',
      }),
    ]).status).toBe(0);
    fInfo.commitFile('src/app.ts', 'export const y = 2;\n', 'i2-fix');
    const r2Tok = fInfo.bin('gstack-review-log', ['--start', 'review']).out.trim().split('\n')[0]!;
    const findingsFile = path.join(fInfo.root, 'r2-info.jsonl');
    fs.writeFileSync(findingsFile, JSON.stringify({
      fingerprint: 'src/app.ts:1:style-note', severity: 'INFORMATIONAL', action: 'noted', summary: 'minor style note',
    }) + '\n');
    expect(fInfo.bin('gstack-review-log', [
      '--finish', r2Tok, '--findings', findingsFile,
      JSON.stringify({ skill: 'review', via: 'ship', completed: true, converged: true, cycles: 1, pass: 2, review_scope: 'frozen' }),
    ]).status).toBe(0);
    expect(readBranchRoundSummary(fInfo.repo, fInfo.env)!.unresolved_blockers).toEqual([]);

    // 10d: CLI --abort-start negative paths (exit 2 usage, exit 1 validation, --reason= syntax, and subdirectory invocation)
    const fCli = makeFixture('feat/cli-abort-checks');
    fCli.commitFile('src/sub/file.ts', 'export const z = 1;\n', 'sub1');
    expect(fCli.bin('gstack-review-log', ['--abort-start']).status).toBe(2);
    expect(fCli.bin('gstack-review-log', ['--abort-start', '--reason', 'missing token']).status).toBe(2);
    expect(fCli.bin('gstack-review-log', ['--abort-start', '00000000-0000-0000-0000-000000000001']).status).toBe(2);
    expect(fCli.bin('gstack-review-log', ['--abort-start', '00000000-0000-0000-0000-000000000001', '--reason', '']).status).toBe(2);
    expect(fCli.bin('gstack-review-log', ['--abort-start', '00000000-0000-0000-0000-000000000001', '--reason', 'ok', '--bogus']).status).toBe(2);
    expect(fCli.bin('gstack-review-log', ['--abort-start', 'not-a-uuid', '--reason', 'ok']).status).toBe(1);
    expect(fCli.bin('gstack-review-log', ['--abort-start', '00000000-0000-0000-0000-000000000001', '--reason', 'a'.repeat(201)]).status).toBe(1);
    expect(fCli.bin('gstack-review-log', ['--abort-start', '00000000-0000-0000-0000-000000000001', '--reason', 'line1\nline2']).status).toBe(1);

    // --reason= syntax + subdirectory invocation succeed cleanly
    const subTok = fCli.bin('gstack-review-log', ['--start', 'review']).out.trim().split('\n')[0]!;
    const subRes = spawnSync(BIN('gstack-review-log'), ['--abort-start', subTok, '--reason=invoked from subdir'], {
      cwd: path.join(fCli.repo, 'src', 'sub'), env: fCli.env, encoding: 'utf8', timeout: 30_000,
    });
    expect(subRes.status, String(subRes.stdout) + String(subRes.stderr)).toBe(0);
    expect(String(subRes.stdout)).toContain(`REVIEW_START_ABORTED: token=${subTok}`);
  }, 60_000);

  test('11. Crash-safe .aborting.* staging recovery (pre- and post-append), forged via:abort-start rejection, closed handoff child/parent budget tree, audit-append rollback, and review-read skip', () => {
    // 11a: Pre-append staging crash (<tok>.json.aborting.<pid>.<ts>) blocks readUnconsumedStarts and resumes cleanly
    const f = makeFixture('feat/staging-crash-recovery');
    const c1 = f.commitFile('src/app.ts', 'export const s = 1;\n', 's1');
    const tokPre = f.bin('gstack-review-log', ['--start', 'review']).out.trim().split('\n')[0]!;
    const startPre = path.join(f.projDir, '.review-starts', `${tokPre}.json`);
    const stagedPre = `${startPre}.aborting.99999.1`;
    fs.renameSync(startPre, stagedPre);
    expect(readBranchRoundSummary(f.repo, f.env)!.unconsumed_starts.some(u => u.token === tokPre)).toBe(true);
    const resPre = abortUnusedReviewStart(f.repo, tokPre, 'recover pre-append staging crash', f.env);
    expect(resPre.ok, resPre.ok ? resPre.line : resPre.error).toBe(true);
    expect(fs.existsSync(stagedPre)).toBe(false);
    expect(readBranchRoundSummary(f.repo, f.env)!.unconsumed_starts).toEqual([]);

    // 11b: Post-append staging crash resumes idempotently (resumed=true) with zero duplicate audit rows
    const tokPost = f.bin('gstack-review-log', ['--start', 'review']).out.trim().split('\n')[0]!;
    const startPost = path.join(f.projDir, '.review-starts', `${tokPost}.json`);
    const startPostData = JSON.parse(fs.readFileSync(startPost, 'utf8'));
    const stagedPost = `${startPost}.aborting.99999.2`;
    fs.renameSync(startPost, stagedPost);
    const loc = branchRoundsPath(f.repo, f.env, f.branch);
    fs.appendFileSync(loc.reviewLog, JSON.stringify({
      skill: startPostData.skill, timestamp: new Date().toISOString(), status: 'aborted', via: 'abort-start',
      completed: false, converged: false, aborted_token: tokPost, aborted_started_at: startPostData.started_at,
      reason: 'pre-crash post-append', readers_dispatched: 0,
      commit: c1.head.slice(0, 7), commit_full: c1.head, tree: c1.tree, wtree: c1.tree,
    }) + '\n', { mode: 0o600 });
    expect(readBranchRoundSummary(f.repo, f.env)!.unconsumed_starts.some(u => u.token === tokPost)).toBe(true);
    const resPost = abortUnusedReviewStart(f.repo, tokPost, 'recover post-append staging crash', f.env);
    expect(resPost.ok, resPost.ok ? resPost.line : resPost.error).toBe(true);
    if (resPost.ok) expect(resPost.line).toContain('resumed=true');
    expect(fs.existsSync(stagedPost)).toBe(false);
    const postRows = fs.readFileSync(loc.reviewLog, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    expect(postRows.filter((r: any) => r.aborted_token === tokPost).length).toBe(1);

    // 11c: Forged via:'abort-start' clean review row is rejected by bindReview and NOT skipped by unreservedDispatches
    expect(() => bindReview({
      skill: 'review', via: 'abort-start', status: 'clean', readers_dispatched: 0, completed: true, converged: true,
    }, '', f.env)).toThrow(/via="abort-start"/);
    const fakeLog = path.join(f.root, 'forged-reviews.jsonl');
    fs.writeFileSync(fakeLog, JSON.stringify({
      skill: 'review', via: 'abort-start', status: 'clean', readers_dispatched: 0, completed: true, converged: true,
      timestamp: new Date().toISOString(),
    }) + '\n');
    const fakeLedger = {
      file: path.join(f.root, 'b.json'), review_log: fakeLog, created_at: new Date(Date.now() - 10_000).toISOString(),
      reservations: [], handoffs: [],
    } as unknown as Ledger;
    expect(unreservedDispatches(fakeLedger).length).toBe(1);

    // 11d: Genuine abort-start row does NOT shadow an earlier CURRENT clean review in reviewFreshness / gstack-review-read
    const cleanTok = f.bin('gstack-review-log', ['--start', 'review']).out.trim().split('\n')[0]!;
    expect(f.bin('gstack-review-log', [
      '--finish', cleanTok,
      JSON.stringify({
        skill: 'review', status: 'clean', issues_found: 0, critical: 0, informational: 0,
        findings: [], via: 'ship', completed: true, converged: true, cycles: 1, pass: 1, review_scope: 'frozen',
      }),
    ]).status).toBe(0);
    const orphanAfterClean = f.bin('gstack-review-log', ['--start', 'review']).out.trim().split('\n')[0]!;
    expect(abortUnusedReviewStart(f.repo, orphanAfterClean, 'unused start after clean review', f.env).ok).toBe(true);
    const readOut = f.bin('gstack-review-read', []);
    expect(readOut.status, readOut.out + readOut.err).toBe(0);
    const jsonLines = readOut.out.split('---CONFIG---')[0]!.trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
    expect(jsonLines.some((r: any) => r.via === 'abort-start')).toBe(false);
    expect(jsonLines.at(-1)?.review_freshness?.status).toBe('CURRENT');
    const abortAuditRow = fs.readFileSync(loc.reviewLog, 'utf8').trim().split('\n').map(l => JSON.parse(l)).find((r: any) => r.via === 'abort-start');
    expect(reviewFreshness(abortAuditRow, c1.tree)).toBeUndefined();

    // 11e: Closed handoff child ledger under open capped parent, parent-ledger reservation traversal, unreadable child ledger, and append-failure restore
    const tokB = f.bin('gstack-review-log', ['--start', 'review']).out.trim().split('\n')[0]!;
    const startB = path.join(f.projDir, '.review-starts', `${tokB}.json`);
    const marker = path.join(f.projDir, `${sanitizeReviewBranch(f.branch)}-ship-budget.json`);
    const pLed = path.join(f.root, 'p-open.json');
    const cLed = path.join(f.root, 'c-closed.json');
    fs.writeFileSync(marker, JSON.stringify({ ledger: pLed }));
    // Closed handoff child (cmdReturn sets closed_at) reserving tokB while parent is still open -> MUST refuse
    fs.writeFileSync(pLed, JSON.stringify({ run: 'p', cap: 50000000, mode: 'enforce', reservations: [], handoffs: [{ child_ledgers: [cLed] }] }));
    fs.writeFileSync(cLed, JSON.stringify({ run: 'c', cap: 50000000, mode: 'enforce', closed_at: new Date().toISOString(), reservations: [{ id: 'rc', token: tokB, state: 'consumed' }], handoffs: [], parent: { ledger: pLed } }));
    expect(abortUnusedReviewStart(f.repo, tokB, 'closed handoff child under open parent', f.env).ok).toBe(false);
    expect(fs.existsSync(startB)).toBe(true);
    // Marker pointing at child whose parent reserves tokB -> MUST refuse
    fs.writeFileSync(marker, JSON.stringify({ ledger: cLed }));
    fs.writeFileSync(cLed, JSON.stringify({ run: 'c', cap: 50000000, mode: 'enforce', closed_at: new Date().toISOString(), reservations: [], handoffs: [], parent: { ledger: pLed } }));
    fs.writeFileSync(pLed, JSON.stringify({ run: 'p', cap: 50000000, mode: 'enforce', reservations: [{ id: 'rp', token: tokB, state: 'consumed' }], handoffs: [] }));
    expect(abortUnusedReviewStart(f.repo, tokB, 'parent ledger reservation via child marker', f.env).ok).toBe(false);
    expect(fs.existsSync(startB)).toBe(true);
    // Unreadable/missing handoff child ledger -> MUST fail closed
    fs.writeFileSync(marker, JSON.stringify({ ledger: pLed }));
    fs.writeFileSync(pLed, JSON.stringify({ run: 'p', cap: 50000000, mode: 'enforce', reservations: [], handoffs: [{ child_ledgers: [path.join(f.root, 'missing-child.json')] }] }));
    expect(abortUnusedReviewStart(f.repo, tokB, 'missing handoff child', f.env).ok).toBe(false);
    expect(fs.existsSync(startB)).toBe(true);
    fs.unlinkSync(marker);

    // Audit append failure (read-only reviews.jsonl) MUST fail closed and restore startFile intact
    fs.chmodSync(loc.reviewLog, 0o400);
    try {
      const failAppend = abortUnusedReviewStart(f.repo, tokB, 'append failure rollback', f.env);
      expect(failAppend.ok).toBe(false);
      expect(fs.existsSync(startB)).toBe(true);
    } finally {
      fs.chmodSync(loc.reviewLog, 0o600);
    }
  }, 60_000);

  test('12. Full read_only_review state matrix (pending/standing/standalone review-log/retryable/non-clean dispatch), uncaptured issues_found guard, transient-stop voice guard, and Step 11 voice non-overwrite guard', () => {
    // 12a: read_only_review state matrix: pending and standing revoke dispatch_read_only AND standalone review-log at same head:tree
    for (const outcome of ['rejected', 'pending', 'standing'] as const) {
      const f = makeFixture(`feat/ro-matrix-${outcome}`);
      const { h2, h3, t3 } = f.seedTwoRounds({ r2Status: 'clean' });
      authorizeReadOnly(f, h3, 'approved');
      const roOut = path.join(f.root, 'out-ro');
      fs.mkdirSync(roOut, { recursive: true });
      expect(f.bin('gstack-review-dispatch', [
        'pass', '--base', 'main', '--out', roOut, '--pass', 'p3', '--diff-base', h2,
        '--', '--pass', '2', '--last', 'full', '--fixed-below', '--range-base', h2, '--pass1-depth', 'light', '--read-only',
      ]).status).toBe(0);
      // Add an extra unmatched standalone clean review-log row at (h3, t3) as well as a prior non-clean non-read-only dispatch at (h3, t3)
      const loc = branchRoundsPath(f.repo, f.env, f.branch);
      const rawLed = JSON.parse(fs.readFileSync(loc.file, 'utf8'));
      rawLed.rounds.push({
        id: 'prior-nonclean', round_kind: 'full', source: 'dispatch', pass_id: 'p2x', head: h3, tree: t3, wtree: t3,
        started_at: '2026-12-16T18:16:00Z', completed_at: '2026-12-16T18:17:00Z', status: 'stopped', blocking_open: [], evidence_paths: [],
      });
      fs.writeFileSync(loc.file, JSON.stringify(rawLed, null, 2));
      const tokA = f.bin('gstack-review-log', ['--start', 'review']).out.trim().split('\n')[0]!;
      expect(f.bin('gstack-review-log', [
        '--finish', tokA,
        JSON.stringify({ skill: 'review', status: 'clean', issues_found: 0, critical: 0, informational: 0, findings: [], via: 'ship', completed: true, converged: true, cycles: 1, pass: 3, review_scope: 'frozen' }),
      ]).status).toBe(0);
      const tokB = f.bin('gstack-review-log', ['--start', 'review']).out.trim().split('\n')[0]!;
      expect(f.bin('gstack-review-log', [
        '--finish', tokB,
        JSON.stringify({ skill: 'review', status: 'clean', issues_found: 0, critical: 0, informational: 0, findings: [], via: 'ship', completed: true, converged: true, cycles: 1, pass: 4, review_scope: 'frozen' }),
      ]).status).toBe(0);

      // While approved: both dispatch read_only and standalone review-log at h3:t3 stay unrevoked
      const whileApproved = readBranchRoundSummary(f.repo, f.env)!;
      expect(whileApproved.records.filter(r => r.head === h3 && r.source === 'review-log').every(r => !r.read_only_revoked)).toBe(true);
      expect(whileApproved.evidence.valid).toBe(true);

      // Append non-approved outcome -> BOTH dispatch read_only AND standalone review-log at h3:t3 become read_only_revoked=true
      authorizeReadOnly(f, h3, outcome);
      expect(readAuthorizedReadOnlyReview(f.repo, f.env, f.branch, h3)).toBeNull();
      const afterOutcome = readBranchRoundSummary(f.repo, f.env)!;
      expect(afterOutcome.evidence.valid).toBe(false);
      expect(afterOutcome.records.filter(r => r.head === h3 && (r.read_only || r.source === 'review-log')).every(r => r.read_only_revoked === true)).toBe(true);
      expect(unresolvedCapStopAt(f.repo, f.env, { head: h3, tree: t3, base: 'main' }).blocked).toBe(true);
    }

    // 12b: Revoked incomplete_retryable read_only dispatch still revokes standalone clean review-log row at (h3, t3)
    const fRetry = makeFixture('feat/ro-retryable-revoke');
    const r3 = fRetry.seedTwoRounds({ r2Status: 'clean' });
    const failOut = path.join(fRetry.root, 'out-ro-failed');
    fs.mkdirSync(failOut, { recursive: true });
    fs.writeFileSync(path.join(failOut, 'pass-manifest.json'), JSON.stringify({
      pass: 'p3', out: failOut, read_only: true, log_starts: {},
      readers: [{ reader: 'specialist', stage: 'specialists', state: 'failed' }],
    }));
    const rLoc = branchRoundsPath(fRetry.repo, fRetry.env, fRetry.branch);
    const rLed = JSON.parse(fs.readFileSync(rLoc.file, 'utf8'));
    rLed.rounds.push({
      id: 'ro-retryable', round_kind: 'full', source: 'dispatch', pass_id: 'p3', read_only: true, out: failOut,
      head: r3.h3, tree: r3.t3, wtree: r3.t3, started_at: '2026-12-16T18:20:00Z', status: 'in_progress', blocking_open: [], evidence_paths: [],
    });
    fs.writeFileSync(rLoc.file, JSON.stringify(rLed, null, 2));
    const retryTok = fRetry.bin('gstack-review-log', ['--start', 'review']).out.trim().split('\n')[0]!;
    expect(fRetry.bin('gstack-review-log', [
      '--finish', retryTok,
      JSON.stringify({ skill: 'review', status: 'clean', issues_found: 0, critical: 0, informational: 0, findings: [], via: 'ship', completed: true, converged: true, cycles: 1, pass: 4, review_scope: 'frozen' }),
    ]).status).toBe(0);
    expect(readBranchRoundSummary(fRetry.repo, fRetry.env)!.evidence.valid).toBe(false);
    expect(unresolvedCapStopAt(fRetry.repo, fRetry.env, { head: r3.h3, tree: r3.t3, base: 'main' }).blocked).toBe(true);

    // 12c: Uncaptured/incomplete issues_found row with 1 INFORMATIONAL finding MUST NOT wipe prior round CRITICAL blockers
    const fUncap = makeFixture('feat/uncaptured-info-guard');
    const u = fUncap.seedTwoRounds({ r2Status: 'issues_found', r2Blockers: ['src/app.ts:2:real-crit'] });
    const uLoc = branchRoundsPath(fUncap.repo, fUncap.env, fUncap.branch);
    fs.mkdirSync(path.dirname(uLoc.reviewLog), { recursive: true });
    fs.appendFileSync(uLoc.reviewLog, JSON.stringify({
      skill: 'review', via: 'ship', status: 'issues_found', completed: false, converged: false, pass: 3,
      commit: u.h3.slice(0, 7), commit_full: u.h3, tree: u.t3, wtree: u.t3, timestamp: new Date().toISOString(),
      review_binding: { state: 'uncaptured', end_wtree: u.t3 },
      findings: [{ fingerprint: 'src/app.ts:1:nit', severity: 'INFORMATIONAL', action: 'noted' }],
    }) + '\n');
    expect(readBranchRoundSummary(fUncap.repo, fUncap.env)!.unresolved_blockers).toContain('src/app.ts:2:real-crit');

    // 12d: Standalone clean voice row after transient stop MUST NOT wipe stop.unresolved_blockers
    const uLed = JSON.parse(fs.readFileSync(uLoc.file, 'utf8'));
    uLed.stops.push({
      at: new Date(Date.now() - 5_000).toISOString(), head: u.h3, tree: u.t3, rounds: 2, cap: 2,
      reason: 'AMBIGUOUS_REVIEW_START', unresolved_blockers: ['src/app.ts:9:stop-blocker'],
      evidence_paths: [uLoc.file], source: 'cap-refusal', transient_refusal: true,
    });
    fs.writeFileSync(uLoc.file, JSON.stringify(uLed, null, 2));
    const vTok = fUncap.bin('gstack-review-log', ['--start', 'codex-review']).out.trim().split('\n')[0]!;
    expect(fUncap.bin('gstack-review-log', [
      '--finish', vTok,
      JSON.stringify({ skill: 'codex-review', status: 'clean', issues_found: 0, critical: 0, informational: 0, findings: [], via: 'ship', completed: true, converged: true, cycles: 1, pass: 3, review_scope: 'frozen' }),
    ]).status).toBe(0);
    expect(readBranchRoundSummary(fUncap.repo, fUncap.env)!.unresolved_blockers).toContain('src/app.ts:9:stop-blocker');

    // 12e: Standalone clean Step 11 voice row MUST NOT overwrite an unlogged non-voice Step 9 dispatch record
    const fVoice = makeFixture('feat/voice-no-overwrite-step9');
    const v1 = fVoice.commitFile('src/app.ts', 'export const k = 1;\n', 'k1');
    const vLoc = branchRoundsPath(fVoice.repo, fVoice.env, fVoice.branch);
    fs.mkdirSync(path.dirname(vLoc.file), { recursive: true });
    fs.writeFileSync(vLoc.file, JSON.stringify({
      v: 1, branch: fVoice.branch, slug: fVoice.slug, updated_at: new Date().toISOString(),
      rounds: [{
        id: 'step9-unlogged', round_kind: 'full', source: 'dispatch', pass_id: 'p1',
        head: v1.head, tree: v1.tree, wtree: v1.tree, started_at: '2026-12-16T18:00:00Z',
        status: 'in_progress', blocking_open: [], evidence_paths: [],
      }],
      stops: [],
    }));
    const svTok = fVoice.bin('gstack-review-log', ['--start', 'codex-review']).out.trim().split('\n')[0]!;
    expect(fVoice.bin('gstack-review-log', [
      '--finish', svTok,
      JSON.stringify({ skill: 'codex-review', status: 'clean', issues_found: 0, critical: 0, informational: 0, findings: [], via: 'ship', completed: true, converged: true, cycles: 1, pass: 1, review_scope: 'frozen' }),
    ]).status).toBe(0);
    const vSum = readBranchRoundSummary(fVoice.repo, fVoice.env)!;
    expect(vSum.evidence.valid).toBe(false);
    expect(vSum.records.find(r => r.id === 'step9-unlogged')?.status).toBe('in_progress');
  }, 90_000);

  test('13. Docs-class authority (ruled rounds, owner-ruled edit:<path>, prior stop/receipt/code transitions, and isVoiceEligibleDispatch manifest branches)', () => {
    // 13a: Citation voices_only AND REVIEW_CLASS: docs primary dispatches with owner-ruled CRITICAL certify evidence.valid=true
    for (const mode of ['citation_voices', 'docs_primary'] as const) {
      const f = makeFixture(`feat/docs-ruled-${mode}`);
      const d1 = f.commitFile('docs/guide.md', '# Guide v1\n', 'docs1');
      const loc = branchRoundsPath(f.repo, f.env, f.branch);
      const outDir = path.join(f.state, `docs-out-${mode}`);
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, 'pass-manifest.json'), JSON.stringify({
        v: 1, pass: 'p1', base: 'main', out: outDir,
        ...(mode === 'citation_voices' ? { voices_only: true, citation: { base: 'main' } } : {}),
        plan_lines: ['REVIEW_CLASS: docs runtime_lines=0'],
        readers: [{ reader: 'outside-voice', role: 'outside-voice', stage: 'voices', state: 'collected' }],
      }));
      fs.mkdirSync(path.dirname(loc.file), { recursive: true });
      fs.writeFileSync(loc.file, JSON.stringify({
        v: 1, branch: f.branch, slug: f.slug, updated_at: new Date().toISOString(),
        rounds: [{
          id: 'd1', round_kind: 'full', source: 'dispatch', ...(mode === 'citation_voices' ? { voices_only: true, citation: true } : { docs_primary: true }),
          pass_id: 'p1', out: outDir, head: d1.head, tree: d1.tree, wtree: d1.tree,
          started_at: '2026-12-16T18:00:00Z', completed_at: '2026-12-16T18:05:00Z',
          status: 'issues_found', blocking_open: ['docs/guide.md:1:citation'], ruled_certifiable: true, evidence_paths: [],
        }],
        stops: [],
      }));
      expect(f.bin('gstack-approvals', [
        'rule', '--finding', 'docs/guide.md:1:citation', '--head', d1.head,
        '--reason', 'accepted as disclosed note', '--by', 'Garry Tan', '--words', 'ship with note',
      ]).status).toBe(0);
      const sum = readBranchRoundSummary(f.repo, f.env)!;
      expect(sum.unresolved_blockers).toEqual([]);
      expect(sum.evidence.valid).toBe(true);
    }

    // 13b: Owner-ruled edit:docs/guide.md after clean REVIEW_CLASS: docs dispatches clears cap stop
    const fEdit = makeFixture('feat/docs-ruled-edit');
    const e1 = fEdit.commitFile('docs/guide.md', '# Guide 1\n', 'd1');
    const e2 = fEdit.commitFile('docs/guide.md', '# Guide 2\n', 'd2');
    const e3 = fEdit.commitFile('docs/guide.md', '# Guide 3\n', 'd3');
    const eLoc = branchRoundsPath(fEdit.repo, fEdit.env, fEdit.branch);
    const eOut1 = path.join(fEdit.state, 'e-out1');
    const eOut2 = path.join(fEdit.state, 'e-out2');
    for (const [dir, pass] of [[eOut1, 'p1'], [eOut2, 'p2']] as const) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'pass-manifest.json'), JSON.stringify({
        v: 1, pass, base: 'main', out: dir, plan_lines: ['REVIEW_CLASS: docs runtime_lines=0'],
        readers: [{ reader: 'red-team', role: 'red-team', stage: 'red-team', state: 'collected' }, { reader: 'outside-voice', role: 'outside-voice', stage: 'voices', state: 'collected' }],
      }));
    }
    fs.mkdirSync(path.dirname(eLoc.file), { recursive: true });
    fs.writeFileSync(eLoc.file, JSON.stringify({
      v: 1, branch: fEdit.branch, slug: fEdit.slug, updated_at: new Date().toISOString(),
      rounds: [
        { id: 'd1', round_kind: 'full', source: 'dispatch', pass_id: 'p1', out: eOut1, head: e1.head, tree: e1.tree, wtree: e1.tree, started_at: '2026-12-16T18:00:00Z', completed_at: '2026-12-16T18:05:00Z', status: 'clean', blocking_open: [], evidence_paths: [] },
        { id: 'd2', round_kind: 'full', source: 'dispatch', pass_id: 'p2', out: eOut2, head: e2.head, tree: e2.tree, wtree: e2.tree, started_at: '2026-12-16T18:10:00Z', completed_at: '2026-12-16T18:15:00Z', status: 'clean', blocking_open: [], evidence_paths: [] },
      ],
      stops: [{ at: '2026-12-16T18:20:00Z', head: e3.head, tree: e3.tree, rounds: 2, cap: 2, reason: 'PR_ROUND_CAP', unresolved_blockers: [], evidence_paths: [], source: 'cap-refusal' }],
    }));
    expect(fEdit.bin('gstack-approvals', [
      'rule', '--finding', 'edit:docs/guide.md', '--head', e3.head,
      '--reason', 'typo note', '--by', 'Garry Tan', '--words', 'rule typo edit',
    ]).status).toBe(0);
    expect(unresolvedCapStopAt(fEdit.repo, fEdit.env, { head: e3.head, tree: e3.tree, base: 'main' }).blocked).toBe(false);

    // 13c: Pure docs branch with prior source:stop record + clean REVIEW_CLASS: docs dispatch on H2 stays valid & unblocked
    const fStop = makeFixture('feat/docs-with-prior-stop');
    const s1 = fStop.commitFile('docs/a.md', 'v1\n', 's1');
    const s2 = fStop.commitFile('docs/a.md', 'v2\n', 's2');
    const sLoc = branchRoundsPath(fStop.repo, fStop.env, fStop.branch);
    const sOut2 = path.join(fStop.state, 's-out2');
    fs.mkdirSync(sOut2, { recursive: true });
    fs.writeFileSync(path.join(sOut2, 'pass-manifest.json'), JSON.stringify({
      v: 1, pass: 'p2', base: 'main', out: sOut2, plan_lines: ['REVIEW_CLASS: docs runtime_lines=0'],
      readers: [{ reader: 'outside-voice', role: 'outside-voice', stage: 'voices', state: 'collected' }],
    }));
    fs.mkdirSync(path.dirname(sLoc.file), { recursive: true });
    fs.writeFileSync(sLoc.file, JSON.stringify({
      v: 1, branch: fStop.branch, slug: fStop.slug, updated_at: new Date().toISOString(),
      rounds: [
        { id: 'stop1', round_kind: 'full', source: 'stop', pass_id: 'p1', head: s1.head, tree: s1.tree, wtree: s1.tree, started_at: '2026-12-16T18:00:00Z', completed_at: '2026-12-16T18:05:00Z', status: 'stopped', blocking_open: [], evidence_paths: [] },
        { id: 'd2', round_kind: 'full', source: 'dispatch', pass_id: 'p2', out: sOut2, head: s2.head, tree: s2.tree, wtree: s2.tree, started_at: '2026-12-16T18:10:00Z', completed_at: '2026-12-16T18:15:00Z', status: 'clean', blocking_open: [], evidence_paths: [] },
      ],
      stops: [{ at: '2026-12-16T18:16:00Z', head: s2.head, tree: s2.tree, rounds: 2, cap: 2, reason: 'PR_ROUND_CAP', unresolved_blockers: [], evidence_paths: [], source: 'cap-refusal' }],
    }));
    expect(readBranchRoundSummary(fStop.repo, fStop.env)!.evidence.valid).toBe(true);
    expect(unresolvedCapStopAt(fStop.repo, fStop.env, { head: s2.head, tree: s2.tree, base: 'main' }).blocked).toBe(false);

    // 13d: Transition from REVIEW_CLASS: code (H1, open blocker) to clean REVIEW_CLASS: docs primary dispatch (H2)
    const fTrans = makeFixture('feat/code-to-docs-transition');
    const tr1 = fTrans.commitFile('src/app.ts', 'export const a = 1;\n', 'code1');
    const tr2 = fTrans.commitFile('docs/guide.md', '# Guide\n', 'docs2');
    const trLoc = branchRoundsPath(fTrans.repo, fTrans.env, fTrans.branch);
    const trOut2 = path.join(fTrans.state, 'tr-out2');
    fs.mkdirSync(trOut2, { recursive: true });
    fs.writeFileSync(path.join(trOut2, 'pass-manifest.json'), JSON.stringify({
      v: 1, pass: 'p2', base: 'main', out: trOut2, plan_lines: ['REVIEW_CLASS: docs runtime_lines=0'],
      readers: [{ reader: 'red-team', role: 'red-team', stage: 'red-team', state: 'collected' }, { reader: 'outside-voice', role: 'outside-voice', stage: 'voices', state: 'collected' }],
    }));
    fs.mkdirSync(path.dirname(trLoc.file), { recursive: true });
    fs.writeFileSync(trLoc.file, JSON.stringify({
      v: 1, branch: fTrans.branch, slug: fTrans.slug, updated_at: new Date().toISOString(),
      rounds: [
        { id: 'c1', round_kind: 'full', source: 'dispatch', pass_id: 'p1', head: tr1.head, tree: tr1.tree, wtree: tr1.tree, started_at: '2026-12-16T18:00:00Z', completed_at: '2026-12-16T18:05:00Z', status: 'issues_found', blocking_open: ['src/app.ts:1:bug'], evidence_paths: [] },
        { id: 'd2', round_kind: 'full', source: 'dispatch', pass_id: 'p2', out: trOut2, head: tr2.head, tree: tr2.tree, wtree: tr2.tree, started_at: '2026-12-16T18:10:00Z', completed_at: '2026-12-16T18:15:00Z', status: 'clean', blocking_open: [], evidence_paths: [] },
      ],
      stops: [],
    }));
    const trSum = readBranchRoundSummary(fTrans.repo, fTrans.env)!;
    expect(trSum.unresolved_blockers).toEqual([]);
    expect(trSum.evidence.valid).toBe(true);

    // 13e: isVoiceEligibleDispatch manifest branches: all-voices, REVIEW_CLASS: docs without specialists, vs negative specialist control
    for (const variant of ['all_voices', 'docs_no_spec', 'has_spec'] as const) {
      const fM = makeFixture(`feat/voice-elig-${variant}`);
      const m1 = fM.commitFile('docs/m.md', 'm1\n', 'm1');
      const mLoc = branchRoundsPath(fM.repo, fM.env, fM.branch);
      const mOut = path.join(fM.state, `m-out-${variant}`);
      fs.mkdirSync(mOut, { recursive: true });
      fs.writeFileSync(path.join(mOut, 'pass-manifest.json'), JSON.stringify({
        v: 1, pass: 'p1', base: 'main', out: mOut,
        plan_lines: variant === 'docs_no_spec' ? ['REVIEW_CLASS: docs runtime_lines=0'] : ['REVIEW_CLASS: code runtime_lines=10'],
        readers: variant === 'all_voices'
          ? [{ reader: 'outside-voice', role: 'outside-voice', stage: 'voices', state: 'collected' }]
          : variant === 'docs_no_spec'
            ? [{ reader: 'red-team', role: 'red-team', stage: 'red-team', state: 'created' }, { reader: 'outside-voice', role: 'outside-voice', stage: 'voices', state: 'collected' }]
            : [{ reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'created' }, { reader: 'outside-voice', role: 'outside-voice', stage: 'voices', state: 'collected' }],
      }));
      fs.mkdirSync(path.dirname(mLoc.file), { recursive: true });
      fs.writeFileSync(mLoc.file, JSON.stringify({
        v: 1, branch: fM.branch, slug: fM.slug, updated_at: new Date().toISOString(),
        rounds: [{ id: 'm1', round_kind: 'full', source: 'dispatch', pass_id: 'p1', out: mOut, head: m1.head, tree: m1.tree, wtree: m1.tree, started_at: '2026-12-16T18:00:00Z', status: 'in_progress', blocking_open: [], evidence_paths: [] }],
        stops: [],
      }));
      const tok = fM.bin('gstack-review-log', ['--start', 'adversarial-review']).out.trim().split('\n')[0]!;
      expect(fM.bin('gstack-review-log', [
        '--finish', tok,
        JSON.stringify({ skill: 'adversarial-review', status: 'clean', issues_found: 0, critical: 0, informational: 0, findings: [], via: 'ship', completed: true, converged: true, cycles: 1, pass: 1, review_scope: 'frozen' }),
      ]).status).toBe(0);
      const mSum = readBranchRoundSummary(fM.repo, fM.env)!;
      const rec = mSum.records.find(r => r.id === 'm1')!;
      expect(rec.status).toBe(variant === 'has_spec' ? 'in_progress' : 'clean');
      expect(rec.evidence_paths.includes(mLoc.reviewLog)).toBe(variant !== 'has_spec');
    }
  }, 60_000);

  test('14. Same-tree reconcileRounds head preference (no H2->H1 steal or revocation bypass) and standalone dispatch_read_only_retryable 4-action matrix', () => {
    // 14a: Same-tree H1 & H2: clean pass:1 row on commit_full=H2 binds to H2 dispatch (d2), never stealing into earlier H1 dispatch (d1)
    for (const mode of ['revoked_read_only', 'normal_clean'] as const) {
      const f = makeFixture(`feat/same-tree-${mode}`);
      const h1 = f.commitFile('src/app.ts', 'export const s = 1;\n', 'h1');
      // Empty commit shares exact same tree T1 as H1
      f.git(['commit', '--allow-empty', '-m', 'h2 same tree']);
      const h2 = f.head();
      expect(h2.tree).toBe(h1.tree);
      expect(h2.head).not.toBe(h1.head);
      const loc = branchRoundsPath(f.repo, f.env, f.branch);
      fs.mkdirSync(path.dirname(loc.file), { recursive: true });
      fs.writeFileSync(loc.file, JSON.stringify({
        v: 1, branch: f.branch, slug: f.slug, updated_at: new Date().toISOString(),
        rounds: [
          { id: 'd1', round_kind: 'full', source: 'dispatch', pass_id: 'p2', head: h1.head, tree: h1.tree, wtree: h1.tree, started_at: '2026-12-16T18:00:00Z', status: 'in_progress', blocking_open: [], evidence_paths: [] },
          { id: 'd2', round_kind: 'full', source: 'dispatch', pass_id: 'p3', ...(mode === 'revoked_read_only' ? { read_only: true } : {}), head: h2.head, tree: h2.tree, wtree: h2.tree, started_at: '2026-12-16T18:05:00Z', status: 'in_progress', blocking_open: [], evidence_paths: [] },
        ],
        stops: [],
      }));
      if (mode === 'revoked_read_only') {
        authorizeReadOnly(f, h2.head, 'approved');
        authorizeReadOnly(f, h2.head, 'rejected');
        // Add a second fix round so rounds >= cap triggers unresolvedCapStopAt revocation check
        const led = JSON.parse(fs.readFileSync(loc.file, 'utf8'));
        led.rounds.unshift({ id: 'd0', round_kind: 'full', source: 'dispatch', pass_id: 'p1', head: h1.head, tree: h1.tree, wtree: h1.tree, started_at: '2026-12-16T17:50:00Z', completed_at: '2026-12-16T17:55:00Z', status: 'issues_found', blocking_open: [], evidence_paths: [] });
        fs.writeFileSync(loc.file, JSON.stringify(led));
      }
      const tok = f.bin('gstack-review-log', ['--start', 'review']).out.trim().split('\n')[0]!;
      expect(f.bin('gstack-review-log', [
        '--finish', tok,
        JSON.stringify({ skill: 'review', status: 'clean', issues_found: 0, critical: 0, informational: 0, findings: [], via: 'ship', completed: true, converged: true, cycles: 1, pass: 1, review_scope: 'frozen' }),
      ]).status).toBe(0);
      const sum = readBranchRoundSummary(f.repo, f.env)!;
      expect(sum.records.find(r => r.id === 'd1')!.status).toBe('in_progress');
      expect(sum.records.find(r => r.id === 'd2')!.status).toBe('clean');
      if (mode === 'revoked_read_only') {
        expect(sum.records.find(r => r.id === 'd2')!.read_only_revoked).toBe(true);
        expect(unresolvedCapStopAt(f.repo, f.env, { head: h2.head, tree: h2.tree, base: 'main' }).blocked).toBe(true);
      } else {
        expect(sum.evidence.valid).toBe(true);
      }
    }

    // 14b: Standalone dispatch_read_only_retryable (NO sibling standalone review-log row) across approved/rejected/pending/standing
    for (const outcome of ['approved', 'rejected', 'pending', 'standing'] as const) {
      const f = makeFixture(`feat/retryable-matrix-${outcome}`);
      const s = f.seedTwoRounds({ r2Status: 'clean' });
      const loc = branchRoundsPath(f.repo, f.env, f.branch);
      const retryOut = path.join(f.state, `retry-only-${outcome}`);
      fs.mkdirSync(retryOut, { recursive: true });
      fs.writeFileSync(path.join(retryOut, 'pass-manifest.json'), JSON.stringify({
        v: 1, pass: 'p3', base: 'main', out: retryOut, read_only: true,
        readers: [{ reader: 'red-team', role: 'red-team', stage: 'red-team', state: 'failed' }],
      }));
      const led = JSON.parse(fs.readFileSync(loc.file, 'utf8'));
      led.rounds.push({
        id: 'ro-retryable', round_kind: 'full', source: 'dispatch', pass_id: 'p3', read_only: true, out: retryOut,
        head: s.h3, tree: s.t3, wtree: s.t3, started_at: '2026-12-16T18:20:00Z', status: 'in_progress', blocking_open: [], evidence_paths: [],
      });
      fs.writeFileSync(loc.file, JSON.stringify(led));
      authorizeReadOnly(f, s.h3, 'approved');
      if (outcome !== 'approved') authorizeReadOnly(f, s.h3, outcome);
      const sum = readBranchRoundSummary(f.repo, f.env)!;
      if (outcome === 'approved') {
        expect(sum.records.some(r => r.read_only_revoked)).toBe(false);
        expect(sum.revoked_read_only_points).toBeUndefined();
        expect(unresolvedCapStopAt(f.repo, f.env, { head: s.h3, tree: s.t3, base: 'main' }).blocked).toBe(false);
      } else {
        expect(sum.revoked_read_only_points).toEqual([{ head: s.h3, tree: s.t3, at: '2026-12-16T18:20:00Z' }]);
        expect(unresolvedCapStopAt(f.repo, f.env, { head: s.h3, tree: s.t3, base: 'main' }).blocked).toBe(true);
        const h4 = f.commitFile('src/app.ts', 'export const afterRevoke = true;\n', 'h4');
        expect(unresolvedCapStopAt(f.repo, f.env, { head: h4.head, tree: h4.tree, base: 'main' }).blocked).toBe(true);
      }
    }
  }, 60_000);

  test('15. abortUnusedReviewStart unlogged dispatch/voice_slots refusal, historical superseded_attempts & quarantined recovery, and lock-boundary TOCTOU', () => {
    // 15a: abortUnusedReviewStart refuses on incomplete_retryable, unlogged judgedClean, and unlogged collected voice_slots on HEAD/tree
    for (const kind of ['retryable', 'judged_clean', 'voice_slot'] as const) {
      const f = makeFixture(`feat/abort-refuse-${kind}`);
      const c1 = f.commitFile('src/app.ts', 'export const a = 1;\n', 'c1');
      const loc = branchRoundsPath(f.repo, f.env, f.branch);
      const outDir = path.join(f.state, `out-${kind}`);
      fs.mkdirSync(outDir, { recursive: true });
      const tok = f.bin('gstack-review-log', ['--start', 'review']).out.trim().split('\n')[0]!;
      const startFile = path.join(f.state, 'projects', f.slug, '.review-starts', `${tok}.json`);
      if (kind === 'retryable') {
        fs.writeFileSync(path.join(outDir, 'pass-manifest.json'), JSON.stringify({
          v: 1, pass: 'p1', base: 'main', out: outDir,
          readers: [
            { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'collected' },
            { reader: 'red-team', role: 'red-team', stage: 'red-team', state: 'failed' },
          ],
        }));
      } else if (kind === 'judged_clean') {
        fs.writeFileSync(path.join(outDir, 'pass-manifest.json'), JSON.stringify({
          v: 1, pass: 'p1', base: 'main', out: outDir,
          readers: [{ reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'collected' }],
        }));
        fs.writeFileSync(path.join(outDir, 'review-ledger.jsonl'), JSON.stringify({ kind: 'judged', pass: 'p1', clean: true }) + '\n');
      } else {
        fs.writeFileSync(path.join(outDir, 'pass-manifest.json'), JSON.stringify({
          v: 1, pass: 'p1-voices', base: 'main', out: outDir, voices_only: true,
          readers: [{ reader: 'outside-voice', role: 'outside-voice', stage: 'voices', state: 'collected' }],
        }));
      }
      fs.mkdirSync(path.dirname(loc.file), { recursive: true });
      fs.writeFileSync(loc.file, JSON.stringify({
        v: 1, branch: f.branch, slug: f.slug, updated_at: new Date().toISOString(),
        rounds: kind === 'voice_slot' ? [] : [{
          id: `d-${kind}`, round_kind: 'full', source: 'dispatch', pass_id: 'p1', out: outDir,
          head: c1.head, tree: c1.tree, wtree: c1.tree, started_at: '2026-12-16T18:00:00Z',
          status: 'in_progress', blocking_open: [], evidence_paths: [],
        }],
        ...(kind === 'voice_slot' ? { voice_slots: [{ id: 'vs1', head: c1.head, tree: c1.tree, out: outDir, started_at: '2026-12-16T18:00:00Z' }] } : {}),
        stops: [],
      }));
      const res = abortUnusedReviewStart(f.repo, tok, 'should refuse', f.env);
      expect(res.ok).toBe(false);
      expect(fs.existsSync(startFile)).toBe(true);
    }

    // 15b: Historical H1 superseded_attempts (rendered+failed) AND quarantined rendered reader do NOT DoS unrelated H2 0-reader abort
    const fHist = makeFixture('feat/abort-historical-superseded-quarantine');
    const h1 = fHist.commitFile('src/app.ts', 'export const a = 1;\n', 'h1');
    const h2 = fHist.commitFile('src/app.ts', 'export const a = 2;\n', 'h2');
    const hLoc = branchRoundsPath(fHist.repo, fHist.env, fHist.branch);
    const supOut = path.join(fHist.state, 'h1-sup');
    const liveOut = path.join(fHist.state, 'h1-live');
    fs.mkdirSync(supOut, { recursive: true });
    fs.mkdirSync(liveOut, { recursive: true });
    fs.writeFileSync(path.join(supOut, 'pass-manifest.json'), JSON.stringify({
      v: 1, pass: 'p1', base: 'main', out: supOut,
      readers: [
        { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'rendered' },
        { reader: 'red-team', role: 'red-team', stage: 'red-team', state: 'failed' },
      ],
    }));
    fs.writeFileSync(path.join(liveOut, 'pass-manifest.json'), JSON.stringify({
      v: 1, pass: 'p1', base: 'main', out: liveOut,
      readers: [
        { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'rendered', quarantined: true, superseded_by: 'specialist-batched#2' },
        { reader: 'specialist-batched#2', role: 'specialist-batched', stage: 'specialists', state: 'collected' },
      ],
    }));
    fs.mkdirSync(path.dirname(hLoc.file), { recursive: true });
    fs.writeFileSync(hLoc.file, JSON.stringify({
      v: 1, branch: fHist.branch, slug: fHist.slug, updated_at: new Date().toISOString(),
      rounds: [{
        id: 'h1-done', round_kind: 'full', source: 'dispatch', pass_id: 'p1', out: liveOut,
        head: h1.head, tree: h1.tree, wtree: h1.tree, started_at: '2026-12-16T18:00:00Z', completed_at: '2026-12-16T18:05:00Z',
        status: 'clean', blocking_open: [], evidence_paths: [],
        superseded_attempts: [{ pass_id: 'p1', out: supOut, at: '2026-12-16T18:02:00Z', reason: 'retry' }],
      }],
      stops: [],
    }));
    const h2Tok = fHist.bin('gstack-review-log', ['--start', 'review']).out.trim().split('\n')[0]!;
    const h2Res = abortUnusedReviewStart(fHist.repo, h2Tok, 'clean h2 orphan after historical h1 retry and quarantine', fHist.env);
    expect(h2Res.ok).toBe(true);

    // 15c: Lock-boundary TOCTOU: .aborting.* staging fails closed in bindReview, --finish CLI, and mark --log-start; already-aborted token also fails closed in --finish
    const fRace = makeFixture('feat/abort-toctou');
    const r1 = fRace.commitFile('src/app.ts', 'export const r = 1;\n', 'r1');
    const raceTok = fRace.bin('gstack-review-log', ['--start', 'review']).out.trim().split('\n')[0]!;
    const raceStarts = path.join(fRace.state, 'projects', fRace.slug, '.review-starts');
    const racePrimary = path.join(raceStarts, `${raceTok}.json`);
    const raceStaged = path.join(raceStarts, `${raceTok}.json.aborting.99999.1700000000000`);
    fs.renameSync(racePrimary, raceStaged);
    const rLoc = branchRoundsPath(fRace.repo, fRace.env, fRace.branch);
    // bindReview directly fails closed on .aborting.* staging
    expect(() => bindReview(
      { skill: 'review', status: 'clean', completed: true, converged: true, findings: [] },
      raceTok,
      { ...fRace.env, GSTACK_REVIEW_DIR: path.join(fRace.state, 'projects', fRace.slug), GSTACK_REVIEW_REPO: fRace.repo, GSTACK_REVIEW_BRANCH: fRace.branch, GSTACK_REVIEW_LOG: rLoc.reviewLog, GSTACK_STAMP_WTREE: r1.tree },
    )).toThrow(/--abort-start/);
    // gstack-review-log --finish fails closed with exit 1, exact --abort-start stderr, and writes zero rows
    const finStaged = fRace.bin('gstack-review-log', [
      '--finish', raceTok,
      JSON.stringify({ skill: 'review', status: 'clean', issues_found: 0, critical: 0, informational: 0, findings: [], via: 'ship', completed: true, converged: true, cycles: 1, pass: 1, review_scope: 'frozen' }),
    ]);
    expect(finStaged.status).toBe(1);
    expect(finStaged.err).toMatch(/--abort-start/);
    expect(fs.existsSync(rLoc.reviewLog)).toBe(false);
    // gstack-review-dispatch mark --log-start fails closed on .aborting.* staging with exact --abort-start stderr
    const mfDir = path.join(fRace.state, 'race-mf');
    fs.mkdirSync(mfDir, { recursive: true });
    const mfPath = path.join(mfDir, 'pass-manifest.json');
    fs.writeFileSync(mfPath, JSON.stringify({ version: 1, pass: 'p1', base: 'main', out: mfDir, ledger: path.join(mfDir, 'review-ledger.jsonl'), merged: path.join(mfDir, 'merged.jsonl'), diff_base: r1.head, next: 'full', readers: [] }));
    const markRes = fRace.bin('gstack-review-dispatch', ['mark', '--manifest', mfPath, '--log-start', 'pass:review', '--token', raceTok]);
    expect(markRes.status).toBe(1);
    expect(markRes.err).toMatch(/--abort-start/);
    expect(JSON.parse(fs.readFileSync(mfPath, 'utf8')).log_starts).toBeUndefined();
    // Complete the staged abort, then verify BOTH --finish AND mark --log-start on the already-aborted token fail closed with --abort-start stderr
    expect(abortUnusedReviewStart(fRace.repo, raceTok, 'resume staged abort', fRace.env).ok).toBe(true);
    const logLinesBefore = fs.readFileSync(rLoc.reviewLog, 'utf8').trim().split('\n').length;
    const finAfter = fRace.bin('gstack-review-log', [
      '--finish', raceTok,
      JSON.stringify({ skill: 'review', status: 'clean', issues_found: 0, critical: 0, informational: 0, findings: [], via: 'ship', completed: true, converged: true, cycles: 1, pass: 1, review_scope: 'frozen' }),
    ]);
    expect(finAfter.status).toBe(1);
    expect(finAfter.err).toMatch(/--abort-start/);
    expect(fs.readFileSync(rLoc.reviewLog, 'utf8').trim().split('\n').length).toBe(logLinesBefore);
    const markAfter = fRace.bin('gstack-review-dispatch', ['mark', '--manifest', mfPath, '--log-start', 'pass:review', '--token', raceTok]);
    expect(markAfter.status).toBe(1);
    expect(markAfter.err).toMatch(/--abort-start/);
    // Also verify mark --log-start refuses on a retired_zero_readers manifest even with a fresh valid token
    const freshTok = fRace.bin('gstack-review-log', ['--start', 'review']).out.trim().split('\n')[0]!;
    fs.writeFileSync(mfPath, JSON.stringify({ version: 1, pass: 'p1', base: 'main', out: mfDir, ledger: path.join(mfDir, 'review-ledger.jsonl'), merged: path.join(mfDir, 'merged.jsonl'), diff_base: r1.head, next: 'full', retired_zero_readers: true, readers: [] }));
    const markRetired = fRace.bin('gstack-review-dispatch', ['mark', '--manifest', mfPath, '--log-start', 'pass:review', '--token', freshTok]);
    expect(markRetired.status).toBe(1);
    expect(markRetired.err).toMatch(/retired as 0-reader/);
  }, 60_000);

  test('16. Shared Step 9+11 manifest voice guard, raw hasLoggedVoiceBeforeStart fold safety, non-array readers fail-closed, and citation/docs_primary/all_voices persistence', () => {
    // 16a: Shared Step 9+11 manifest with Step 9 logged before --start AND dispatched stage:voices reader without logged voice row -> MUST refuse abort
    const fSh = makeFixture('feat/shared-step9-step11-abort');
    const c1 = fSh.commitFile('src/app.ts', 'export const x = 1;\n', 'c1');
    const shLoc = branchRoundsPath(fSh.repo, fSh.env, fSh.branch);
    const shOut = path.join(fSh.state, 'shared-p1');
    fs.mkdirSync(shOut, { recursive: true });
    fs.writeFileSync(path.join(shOut, 'pass-manifest.json'), JSON.stringify({
      version: 1, pass: 'p1', base: 'main', out: shOut,
      sweeps: { voices: { start: '2026-12-16T18:06:00Z' } },
      readers: [
        { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'collected' },
        { reader: 'outside-voice', role: 'outside-voice', stage: 'voices', state: 'collected' },
      ],
    }));
    const s9Tok = fSh.bin('gstack-review-log', ['--start', 'review']).out.trim().split('\n')[0]!;
    expect(fSh.bin('gstack-review-log', [
      '--finish', s9Tok,
      JSON.stringify({ skill: 'review', status: 'clean', issues_found: 0, critical: 0, informational: 0, findings: [], via: 'ship', completed: true, converged: true, cycles: 1, pass: 1, review_scope: 'frozen' }),
    ]).status).toBe(0);
    // Backdate Step 9 row and dispatch record to well before the orphan --start
    const s9Rows = fs.readFileSync(shLoc.reviewLog, 'utf8').trim().split('\n').map(l => ({ ...JSON.parse(l), timestamp: '2026-12-16T18:05:00Z' }));
    fs.writeFileSync(shLoc.reviewLog, s9Rows.map(r => JSON.stringify(r)).join('\n') + '\n');
    fs.mkdirSync(path.dirname(shLoc.file), { recursive: true });
    fs.writeFileSync(shLoc.file, JSON.stringify({
      v: 1, branch: fSh.branch, slug: fSh.slug, updated_at: '2026-12-16T18:05:00Z',
      rounds: [{
        id: 'shared-1', round_kind: 'full', source: 'dispatch', pass_id: 'p1', out: shOut,
        head: c1.head, tree: c1.tree, wtree: c1.tree, started_at: '2026-12-16T18:00:00Z', completed_at: '2026-12-16T18:05:00Z',
        status: 'clean', blocking_open: [], evidence_paths: [shLoc.reviewLog],
      }],
      stops: [],
    }));
    const orphanTok = fSh.bin('gstack-review-log', ['--start', 'adversarial-review']).out.trim().split('\n')[0]!;
    const refShared = abortUnusedReviewStart(fSh.repo, orphanTok, 'shared manifest voice unlogged', fSh.env);
    expect(refShared.ok).toBe(false);
    expect(refShared.ok ? '' : refShared.error).toMatch(/dispatched readers/);
    // Fail-closed subtraction: even if voice rows are appended to reviews.jsonl, a dispatch on (head, tree) with dispatched readers unconditionally refuses --abort-start
    fs.appendFileSync(shLoc.reviewLog, [
      JSON.stringify({ skill: 'codex-review', via: 'ship', status: 'clean', commit: c1.head.slice(0, 7), commit_full: c1.head, tree: c1.tree, wtree: c1.tree, timestamp: '2026-12-16T18:07:00Z' }),
      JSON.stringify({ skill: 'adversarial-review', via: 'ship', status: 'clean', commit: c1.head.slice(0, 7), commit_full: c1.head, tree: c1.tree, wtree: c1.tree, timestamp: '2026-12-16T18:07:30Z' }),
    ].join('\n') + '\n');
    expect(abortUnusedReviewStart(fSh.repo, orphanTok, 'fail closed on dispatched readers on HEAD', fSh.env).ok).toBe(false);

    // 16b: Non-array parsed.readers in pass-manifest.json MUST fail closed in abortUnusedReviewStart
    const fMal = makeFixture('feat/malformed-readers-fail-closed');
    const m1 = fMal.commitFile('src/app.ts', 'export const m = 1;\n', 'm1');
    const mLoc = branchRoundsPath(fMal.repo, fMal.env, fMal.branch);
    const mOut = path.join(fMal.state, 'malformed-p1');
    fs.mkdirSync(mOut, { recursive: true });
    fs.writeFileSync(path.join(mOut, 'pass-manifest.json'), JSON.stringify({ version: 1, pass: 'p1', base: 'main', out: mOut, readers: null }));
    fs.mkdirSync(path.dirname(mLoc.file), { recursive: true });
    fs.writeFileSync(mLoc.file, JSON.stringify({
      v: 1, branch: fMal.branch, slug: fMal.slug, updated_at: '2026-12-16T18:05:00Z',
      rounds: [{
        id: 'mal-1', round_kind: 'full', source: 'dispatch', pass_id: 'p1', out: mOut,
        head: m1.head, tree: m1.tree, wtree: m1.tree, started_at: '2026-12-16T18:00:00Z', completed_at: '2026-12-16T18:05:00Z',
        status: 'clean', blocking_open: [], evidence_paths: [],
      }],
      stops: [],
    }));
    const mTok = fMal.bin('gstack-review-log', ['--start', 'review']).out.trim().split('\n')[0]!;
    const mRes = abortUnusedReviewStart(fMal.repo, mTok, 'malformed readers', fMal.env);
    expect(mRes.ok).toBe(false);
    expect(mRes.ok ? '' : mRes.error).toMatch(/lacks a readers array/);

    // 16c: Citation p2-voices (voices_only:true, citation:true) is NOT demoted by isSupplementalRecord even after outDir deletion; docs_primary survives outDir deletion too
    const fCit = makeFixture('feat/citation-persisted-authority');
    const ci1 = fCit.commitFile('src/app.ts', 'export const c = 1;\n', 'ci1');
    const ci2 = fCit.commitFile('docs/claim.md', 'claim\n', 'ci2');
    const ciLoc = branchRoundsPath(fCit.repo, fCit.env, fCit.branch);
    const deletedOut = path.join(fCit.state, 'deleted-cit-out');
    fs.mkdirSync(path.dirname(ciLoc.file), { recursive: true });
    fs.writeFileSync(ciLoc.file, JSON.stringify({
      v: 1, branch: fCit.branch, slug: fCit.slug, updated_at: '2026-12-16T18:15:00Z',
      rounds: [
        { id: 'r1', round_kind: 'full', source: 'dispatch', pass_id: 'p1', head: ci1.head, tree: ci1.tree, wtree: ci1.tree, started_at: '2026-12-16T18:00:00Z', completed_at: '2026-12-16T18:05:00Z', status: 'clean', blocking_open: [], evidence_paths: [] },
        { id: 'r2', round_kind: 'full', source: 'dispatch', pass_id: 'p2-voices', voices_only: true, citation: true, out: deletedOut, head: ci2.head, tree: ci2.tree, wtree: ci2.tree, started_at: '2026-12-16T18:10:00Z', completed_at: '2026-12-16T18:15:00Z', status: 'issues_found', blocking_open: ['docs/claim.md:1:false-citation'], evidence_paths: [] },
      ],
      stops: [],
    }));
    const citSum = readBranchRoundSummary(fCit.repo, fCit.env)!;
    expect(citSum.unresolved_blockers).toEqual(['docs/claim.md:1:false-citation']);
    expect(citSum.evidence.valid).toBe(false);
    expect(unresolvedCapStopAt(fCit.repo, fCit.env, { head: ci2.head, tree: ci2.tree, base: 'main' }).blocked).toBe(true);
    // Persisted docs_primary:true survives outDir deletion and keeps evidence valid
    fs.writeFileSync(ciLoc.file, JSON.stringify({
      v: 1, branch: fCit.branch, slug: fCit.slug, updated_at: '2026-12-16T18:15:00Z',
      rounds: [
        { id: 'd1', round_kind: 'full', source: 'dispatch', pass_id: 'p1', docs_primary: true, out: deletedOut, head: ci2.head, tree: ci2.tree, wtree: ci2.tree, started_at: '2026-12-16T18:10:00Z', completed_at: '2026-12-16T18:15:00Z', status: 'clean', blocking_open: [], evidence_paths: [] },
      ],
      stops: [],
    }));
    expect(readBranchRoundSummary(fCit.repo, fCit.env)!.evidence.valid).toBe(true);
    // Integration check: recordDispatchedRound persists docs_primary/citation and clears stale flags on retry-incomplete
    const fRec = makeFixture('feat/record-flags-retry-clear');
    fRec.commitFile('docs/d.md', 'doc\n', 'doc1');
    const recOut1 = path.join(fRec.state, 'rec-p1');
    const recOut2 = path.join(fRec.state, 'rec-p2');
    fs.mkdirSync(recOut1, { recursive: true });
    fs.mkdirSync(recOut2, { recursive: true });
    const firstRec = recordDispatchedRound(fRec.repo, fRec.env, {
      out: recOut1, passId: 'p1', ledger: path.join(recOut1, 'review-ledger.jsonl'), merged: path.join(recOut1, 'merged.jsonl'),
      base: 'main', nextStep: 'full', docsPrimary: true, citation: true,
    });
    expect(firstRec.ok).toBe(true);
    if (firstRec.ok) {
      expect(firstRec.round?.docs_primary).toBe(true);
      expect(firstRec.round?.citation).toBe(true);
    }
    fs.writeFileSync(path.join(recOut1, 'pass-manifest.json'), JSON.stringify({
      version: 1, pass: 'p1', base: 'main', out: recOut1,
      readers: [{ reader: 'specialist-batched', stage: 'specialists', state: 'failed' }],
    }));
    const retryRec = recordDispatchedRound(fRec.repo, fRec.env, {
      out: recOut2, passId: 'p1r', ledger: path.join(recOut2, 'review-ledger.jsonl'), merged: path.join(recOut2, 'merged.jsonl'),
      base: 'main', nextStep: 'full',
    });
    expect(retryRec.ok).toBe(true);
    if (retryRec.ok) {
      expect(retryRec.gate.mode).toBe('retry-incomplete');
      expect(retryRec.round?.docs_primary).toBeUndefined();
      expect(retryRec.round?.citation).toBeUndefined();
    }
  }, 60_000);

  test('17. Same-tree incomplete_retryable steal prevention, read_only revocation ancestry/supersession precision, and retireCancelledZeroReaderRound log_starts guard', () => {
    // 17a: Same-tree H1 (in_progress) + H2 (incomplete_retryable with failed reader) -> clean row on H2 MUST NOT steal H1's in_progress dispatch
    const fSt = makeFixture('feat/same-tree-retryable-no-steal');
    const h1 = fSt.commitFile('src/app.ts', 'export const v = 11;\n', 'h1');
    fSt.git(['commit', '--allow-empty', '-m', 'h2 same tree']);
    const h2 = fSt.head();
    expect(h2.tree).toBe(h1.tree);
    const stLoc = branchRoundsPath(fSt.repo, fSt.env, fSt.branch);
    const failOut = path.join(fSt.state, 'h2-failed');
    fs.mkdirSync(failOut, { recursive: true });
    fs.writeFileSync(path.join(failOut, 'pass-manifest.json'), JSON.stringify({
      version: 1, pass: 'p2', base: 'main', out: failOut,
      readers: [{ reader: 'red-team', role: 'red-team', stage: 'red-team', state: 'failed' }],
    }));
    fs.mkdirSync(path.dirname(stLoc.file), { recursive: true });
    fs.writeFileSync(stLoc.file, JSON.stringify({
      v: 1, branch: fSt.branch, slug: fSt.slug, updated_at: '2026-12-16T18:10:00Z',
      rounds: [
        { id: 'h1-open', round_kind: 'full', source: 'dispatch', pass_id: 'p1', head: h1.head, tree: h1.tree, wtree: h1.tree, started_at: '2026-12-16T18:00:00Z', status: 'in_progress', blocking_open: [], evidence_paths: [] },
        { id: 'h2-fail', round_kind: 'full', source: 'dispatch', pass_id: 'p2', out: failOut, head: h2.head, tree: h2.tree, wtree: h2.tree, started_at: '2026-12-16T18:05:00Z', status: 'in_progress', blocking_open: [], evidence_paths: [] },
      ],
      stops: [],
    }));
    const tokH2 = fSt.bin('gstack-review-log', ['--start', 'review']).out.trim().split('\n')[0]!;
    expect(fSt.bin('gstack-review-log', [
      '--finish', tokH2,
      JSON.stringify({ skill: 'review', status: 'clean', issues_found: 0, critical: 0, informational: 0, findings: [], via: 'ship', completed: true, converged: true, cycles: 1, pass: 2, review_scope: 'frozen' }),
    ]).status).toBe(0);
    const stSum = readBranchRoundSummary(fSt.repo, fSt.env)!;
    expect(stSum.records.find(r => r.id === 'h1-open')!.status).toBe('in_progress');

    // 17b: Revoked read_only at H3 (same tree as older clean H2) stays blocked at H3, while superseding clean non-revoked round at H4 clears taint for descendant H5
    const fRev = makeFixture('feat/revocation-ancestry-supersession');
    const r1 = fRev.commitFile('src/app.ts', 'export const rev = 1;\n', 'r1');
    const r2 = fRev.commitFile('src/app.ts', 'export const rev = 2;\n', 'r2');
    fRev.git(['commit', '--allow-empty', '-m', 'r3 same tree as r2']);
    const r3 = fRev.head();
    expect(r3.tree).toBe(r2.tree);
    const revLoc = branchRoundsPath(fRev.repo, fRev.env, fRev.branch);
    fs.mkdirSync(path.dirname(revLoc.file), { recursive: true });
    fs.writeFileSync(revLoc.file, JSON.stringify({
      v: 1, branch: fRev.branch, slug: fRev.slug, updated_at: '2026-12-16T18:20:00Z',
      rounds: [
        { id: 'd1', round_kind: 'full', source: 'dispatch', pass_id: 'p1', head: r1.head, tree: r1.tree, wtree: r1.tree, started_at: '2026-12-16T18:00:00Z', completed_at: '2026-12-16T18:05:00Z', status: 'issues_found', blocking_open: [], evidence_paths: [] },
        { id: 'd2', round_kind: 'full', source: 'dispatch', pass_id: 'p2', head: r2.head, tree: r2.tree, wtree: r2.tree, started_at: '2026-12-16T18:06:00Z', completed_at: '2026-12-16T18:10:00Z', status: 'clean', blocking_open: [], evidence_paths: [] },
        { id: 'd3', round_kind: 'full', source: 'dispatch', pass_id: 'p3', read_only: true, head: r3.head, tree: r3.tree, wtree: r3.tree, started_at: '2026-12-16T18:15:00Z', completed_at: '2026-12-16T18:20:00Z', status: 'clean', blocking_open: [], evidence_paths: [] },
      ],
      stops: [],
    }));
    authorizeReadOnly(fRev, r3.head, 'approved');
    authorizeReadOnly(fRev, r3.head, 'rejected');
    // Older clean H2 sharing tree T2 MUST NOT clear revoked read_only H3
    expect(unresolvedCapStopAt(fRev.repo, fRev.env, { head: r3.head, tree: r3.tree, base: 'main' }).blocked).toBe(true);
    // Now advance to H4 with a non-revoked clean round, then commit H5 with a ruled edit -> H4 strictly supersedes H3 so H5 is NOT permanently tainted
    const r4 = fRev.commitFile('src/app.ts', 'export const rev = 4;\n', 'r4');
    const r5 = fRev.commitFile('docs/note.md', 'note\n', 'r5');
    const revLed = JSON.parse(fs.readFileSync(revLoc.file, 'utf8'));
    revLed.rounds.push({
      id: 'd4', round_kind: 'full', source: 'dispatch', pass_id: 'p4', head: r4.head, tree: r4.tree, wtree: r4.tree,
      started_at: '2026-12-16T18:25:00Z', completed_at: '2026-12-16T18:30:00Z', status: 'clean', blocking_open: [], evidence_paths: [],
    });
    fs.writeFileSync(revLoc.file, JSON.stringify(revLed, null, 2));
    expect(fRev.bin('gstack-approvals', [
      'rule', '--finding', 'edit:docs/note.md', '--head', r5.head,
      '--reason', 'post-clean docs note', '--by', 'Garry Tan', '--words', 'allow note',
    ]).status).toBe(0);
    expect(unresolvedCapStopAt(fRev.repo, fRev.env, { head: r5.head, tree: r5.tree, base: 'main' }).blocked).toBe(false);

    // 17c: retireCancelledZeroReaderRound refuses valid 0-reader cancelled round when log_starts is present, and retires identical fixture when log_starts is absent
    const fRet = makeFixture('feat/retire-log-starts-guard');
    const z1 = fRet.commitFile('src/app.ts', 'export const z = 1;\n', 'z1');
    const zLoc = branchRoundsPath(fRet.repo, fRet.env, fRet.branch);
    const zOut = path.join(fRet.state, 'z-out');
    fs.mkdirSync(zOut, { recursive: true });
    const zLedger = path.join(zOut, 'review-ledger.jsonl');
    fs.writeFileSync(zLedger, [
      JSON.stringify({ event: 'rendered', reader: 'specialist' }),
      JSON.stringify({ event: 'cancelled', reader: 'specialist', reason: 'zero readers' }),
    ].join('\n') + '\n');
    const zMfPath = path.join(zOut, 'pass-manifest.json');
    const zBaseMf = {
      version: 1, pass: 'p1', base: 'main', out: zOut, ledger: zLedger,
      readers: [{ reader: 'specialist', stage: 'specialists', state: 'rendered' }],
    };
    fs.writeFileSync(zMfPath, JSON.stringify({ ...zBaseMf, log_starts: { 'pass:review': 'some-tok' } }));
    fs.mkdirSync(path.dirname(zLoc.file), { recursive: true });
    fs.writeFileSync(zLoc.file, JSON.stringify({
      v: 1, branch: fRet.branch, slug: fRet.slug, updated_at: '2026-12-16T18:00:00Z',
      rounds: [{
        id: 'z-1', round_kind: 'full', source: 'dispatch', pass_id: 'p1', out: zOut, ledger: zLedger,
        head: z1.head, tree: z1.tree, wtree: z1.tree, started_at: '2026-12-16T18:00:00Z', status: 'in_progress', blocking_open: [], evidence_paths: [],
      }],
      stops: [],
    }));
    const retBlocked = retireCancelledZeroReaderRound(fRet.repo, fRet.env, zLedger);
    expect(retBlocked.ok).toBe(true);
    expect(retBlocked.ok ? retBlocked.retired : -1).toBe(0);
    expect(JSON.parse(fs.readFileSync(zMfPath, 'utf8')).retired_zero_readers).toBeUndefined();
    // Identical fixture WITHOUT log_starts MUST retire cleanly and stamp retired_zero_readers:true
    fs.writeFileSync(zMfPath, JSON.stringify(zBaseMf));
    const retOk = retireCancelledZeroReaderRound(fRet.repo, fRet.env, zLedger);
    expect(retOk.ok).toBe(true);
    expect(retOk.ok ? retOk.retired : -1).toBe(1);
    expect(JSON.parse(fs.readFileSync(zMfPath, 'utf8')).retired_zero_readers).toBe(true);
  }, 60_000);

  test('18. Fail-closed abort on any dispatched/unreadable HEAD round or voice_slot, pure-ancestry same-tree guard, and strict non-citation voices_only supplemental isolation', () => {
    // 18a: Unconditional fail-closed abort when ANY non-cancelled dispatch (including voices_only) or voice_slot on (head, tree) has dispatched readers or missing/unreadable manifest
    for (const kind of ['shared_step9_11', 'voices_only_round', 'voice_slot_missing_manifest'] as const) {
      const fV = makeFixture(`feat/fail-closed-abort-${kind}`);
      const c1 = fV.commitFile('src/app.ts', 'export const mv = 1;\n', 'c1');
      const vLoc = branchRoundsPath(fV.repo, fV.env, fV.branch);
      const vOut = path.join(fV.state, `mv-${kind}`);
      if (kind !== 'voice_slot_missing_manifest') {
        fs.mkdirSync(vOut, { recursive: true });
        fs.writeFileSync(path.join(vOut, 'pass-manifest.json'), JSON.stringify({
          version: 1, pass: 'p1', base: 'main', out: vOut,
          ...(kind === 'voices_only_round' ? { voices_only: true } : {}),
          readers: [
            { reader: 'adversarial-native', role: 'adversarial-native', stage: 'voices', state: 'collected' },
            { reader: 'outside-voice', role: 'outside-voice', stage: 'voices', state: 'collected' },
          ],
        }));
      }
      fs.mkdirSync(path.dirname(vLoc.reviewLog), { recursive: true });
      fs.writeFileSync(vLoc.reviewLog, [
        JSON.stringify({ skill: 'review', via: 'ship', status: 'clean', completed: true, converged: true, pass: 1, commit: c1.head.slice(0, 7), commit_full: c1.head, tree: c1.tree, wtree: c1.tree, timestamp: '2026-12-16T18:05:00Z', review_binding: { state: 'verified', start_wtree: c1.tree, end_wtree: c1.tree } }),
        JSON.stringify({ skill: 'adversarial-review', via: 'ship', status: 'clean', completed: true, commit: c1.head.slice(0, 7), commit_full: c1.head, tree: c1.tree, wtree: c1.tree, timestamp: '2026-12-16T18:06:00Z' }),
        JSON.stringify({ skill: 'codex-review', via: 'ship', status: 'clean', completed: true, commit: c1.head.slice(0, 7), commit_full: c1.head, tree: c1.tree, wtree: c1.tree, timestamp: '2026-12-16T18:06:30Z' }),
      ].join('\n') + '\n');
      fs.mkdirSync(path.dirname(vLoc.file), { recursive: true });
      fs.writeFileSync(vLoc.file, JSON.stringify({
        v: 1, branch: fV.branch, slug: fV.slug, updated_at: '2026-12-16T18:05:00Z',
        rounds: kind === 'voice_slot_missing_manifest' ? [] : [{
          id: `r-${kind}`, round_kind: 'full', source: 'dispatch', pass_id: 'p1', out: vOut,
          ...(kind === 'voices_only_round' ? { voices_only: true } : {}),
          head: c1.head, tree: c1.tree, wtree: c1.tree, started_at: '2026-12-16T18:00:00Z', completed_at: '2026-12-16T18:05:00Z',
          status: 'clean', blocking_open: [], evidence_paths: [vLoc.reviewLog],
        }],
        ...(kind === 'voice_slot_missing_manifest' ? { voice_slots: [{ id: 'vs-miss', head: c1.head, tree: c1.tree, out: vOut, started_at: '2026-12-16T18:00:00Z' }] } : {}),
        stops: [],
      }));
      const orphanTok = fV.bin('gstack-review-log', ['--start', 'adversarial-review']).out.trim().split('\n')[0]!;
      expect(abortUnusedReviewStart(fV.repo, orphanTok, `fail closed ${kind}`, fV.env).ok).toBe(false);
    }

    // 18b: Pure git-ancestry same-tree guard: clean row at older H0 MUST NOT steal newer same-tree H1 in_progress dispatch (H1 is NOT an ancestor of H0)
    const fChron = makeFixture('feat/c2-ancestry-no-steal');
    const h0 = fChron.commitFile('src/app.ts', 'export const ch = 1;\n', 'h0');
    fChron.git(['commit', '--allow-empty', '-m', 'h1 same tree']);
    const h1 = fChron.head();
    expect(h1.tree).toBe(h0.tree);
    const chLoc = branchRoundsPath(fChron.repo, fChron.env, fChron.branch);
    const chOut = path.join(fChron.state, 'ch-p1');
    fs.mkdirSync(chOut, { recursive: true });
    fs.writeFileSync(path.join(chOut, 'pass-manifest.json'), JSON.stringify({
      version: 1, pass: 'p1', base: 'main', out: chOut,
      readers: [{ reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'created' }],
    }));
    fs.mkdirSync(path.dirname(chLoc.reviewLog), { recursive: true });
    fs.writeFileSync(chLoc.reviewLog, JSON.stringify({
      skill: 'review', via: 'ship', status: 'clean', completed: true, converged: true, pass: 1,
      commit: h0.head.slice(0, 7), commit_full: h0.head, tree: h0.tree, wtree: h0.tree,
      timestamp: '2026-12-16T18:00:00Z', review_binding: { state: 'verified', start_wtree: h0.tree, end_wtree: h0.tree },
    }) + '\n');
    fs.mkdirSync(path.dirname(chLoc.file), { recursive: true });
    fs.writeFileSync(chLoc.file, JSON.stringify({
      v: 1, branch: fChron.branch, slug: fChron.slug, updated_at: '2026-12-16T18:05:00Z',
      rounds: [{
        id: 'h1-new', round_kind: 'full', source: 'dispatch', pass_id: 'p1', out: chOut,
        head: h1.head, tree: h1.tree, wtree: h1.tree, started_at: '2026-12-16T18:05:00Z',
        status: 'in_progress', blocking_open: [], evidence_paths: [],
      }],
      stops: [],
    }));
    const chSum = readBranchRoundSummary(fChron.repo, fChron.env)!;
    expect(chSum.records.find(r => r.id === 'h1-new')!.status).toBe('in_progress');
    expect(chSum.evidence.valid).toBe(false);
    const chTok = fChron.bin('gstack-review-log', ['--start', 'review']).out.trim().split('\n')[0]!;
    expect(abortUnusedReviewStart(fChron.repo, chTok, 'live in_progress H1', fChron.env).ok).toBe(false);

    // (2) Revoked retryable read_only dispatch on (H1, T1) taints any co-located dispatch on (H1, T1) so a clean row cannot launder past revocation
    const fLaunder = makeFixture('feat/c2-no-revoked-launder');
    const l1 = fLaunder.commitFile('src/app.ts', 'export const la = 1;\n', 'l1');
    const laLoc = branchRoundsPath(fLaunder.repo, fLaunder.env, fLaunder.branch);
    const failRoOut = path.join(fLaunder.state, 'la-ro-fail');
    fs.mkdirSync(failRoOut, { recursive: true });
    fs.writeFileSync(path.join(failRoOut, 'pass-manifest.json'), JSON.stringify({
      version: 1, pass: 'p3', base: 'main', out: failRoOut, read_only: true,
      readers: [{ reader: 'red-team', role: 'red-team', stage: 'red-team', state: 'failed' }],
    }));
    fs.mkdirSync(path.dirname(laLoc.reviewLog), { recursive: true });
    fs.writeFileSync(laLoc.reviewLog, JSON.stringify({
      skill: 'review', via: 'ship', status: 'clean', completed: true, converged: true, pass: 3,
      commit: l1.head.slice(0, 7), commit_full: l1.head, tree: l1.tree, wtree: l1.tree,
      timestamp: '2026-12-16T18:02:00Z', review_binding: { state: 'verified', start_wtree: l1.tree, end_wtree: l1.tree },
    }) + '\n');
    fs.mkdirSync(path.dirname(laLoc.file), { recursive: true });
    fs.writeFileSync(laLoc.file, JSON.stringify({
      v: 1, branch: fLaunder.branch, slug: fLaunder.slug, updated_at: '2026-12-16T18:04:00Z',
      rounds: [
        { id: 'ro-fail', round_kind: 'full', source: 'dispatch', pass_id: 'p3', read_only: true, out: failRoOut, head: l1.head, tree: l1.tree, wtree: l1.tree, started_at: '2026-12-16T18:00:00Z', status: 'in_progress', blocking_open: [], evidence_paths: [] },
        { id: 'fresh-d', round_kind: 'full', source: 'dispatch', pass_id: 'p3', head: l1.head, tree: l1.tree, wtree: l1.tree, started_at: '2026-12-16T18:04:00Z', status: 'in_progress', blocking_open: [], evidence_paths: [] },
      ],
      stops: [],
    }));
    authorizeReadOnly(fLaunder, l1.head, 'approved');
    authorizeReadOnly(fLaunder, l1.head, 'rejected');
    const laSum = readBranchRoundSummary(fLaunder.repo, fLaunder.env)!;
    expect(laSum.records.find(r => r.id === 'fresh-d')!.read_only_revoked).toBe(true);
    expect(laSum.evidence.valid).toBe(false);

    // 18c: Strict non-citation voices_only supplemental isolation (revoked read_only, prior docs_primary, REVIEW_CLASS: docs --voices, and standalone deleted manifest)
    // (1) Revoked read_only Step 9 + clean non-docs voices_only on (H1, T1) -> evidence.valid MUST stay false and unresolvedCapStopAt MUST stay blocked
    const fSup1 = makeFixture('feat/c3-voices-after-revoked');
    const s1 = fSup1.seedTwoRounds({ r2Status: 'clean' });
    const sup1Loc = branchRoundsPath(fSup1.repo, fSup1.env, fSup1.branch);
    const sup1Led = JSON.parse(fs.readFileSync(sup1Loc.file, 'utf8'));
    sup1Led.rounds = [
      { id: 'r1', round_kind: 'full', source: 'dispatch', pass_id: 'p1', head: s1.h1, tree: s1.t1, wtree: s1.t1, started_at: '2026-12-16T18:00:00Z', completed_at: '2026-12-16T18:05:00Z', status: 'stopped', blocking_open: [], evidence_paths: [] },
      { id: 'r2', round_kind: 'full', source: 'dispatch', pass_id: 'p2', head: s1.h2, tree: s1.t2, wtree: s1.t2, started_at: '2026-12-16T18:06:00Z', completed_at: '2026-12-16T18:09:00Z', status: 'stopped', blocking_open: [], evidence_paths: [] },
      { id: 'ro3', round_kind: 'full', source: 'dispatch', pass_id: 'p3', read_only: true, head: s1.h3, tree: s1.t3, wtree: s1.t3, started_at: '2026-12-16T18:10:00Z', completed_at: '2026-12-16T18:15:00Z', status: 'clean', blocking_open: [], evidence_paths: [] },
      { id: 'v3', round_kind: 'full', source: 'dispatch', pass_id: 'p3-voices', voices_only: true, head: s1.h3, tree: s1.t3, wtree: s1.t3, started_at: '2026-12-16T18:16:00Z', completed_at: '2026-12-16T18:20:00Z', status: 'clean', blocking_open: [], evidence_paths: [] },
    ];
    fs.writeFileSync(sup1Loc.file, JSON.stringify(sup1Led, null, 2));
    authorizeReadOnly(fSup1, s1.h3, 'approved');
    authorizeReadOnly(fSup1, s1.h3, 'rejected');
    expect(readBranchRoundSummary(fSup1.repo, fSup1.env)!.evidence.valid).toBe(false);
    expect(unresolvedCapStopAt(fSup1.repo, fSup1.env, { head: s1.h3, tree: s1.t3, base: 'main' }).blocked).toBe(true);

    // (2) docs_primary clean dispatch on H1 + runtime code commit H2 + clean non-citation voices_only dispatch on H2 -> evidence.valid MUST stay false
    const fSup2 = makeFixture('feat/c3-voices-after-docs-primary');
    const dh1 = fSup2.commitFile('docs/guide.md', '# Guide\n', 'dh1');
    const ch2 = fSup2.commitFile('src/app.ts', 'export const code = 2;\n', 'ch2');
    const sup2Loc = branchRoundsPath(fSup2.repo, fSup2.env, fSup2.branch);
    fs.mkdirSync(path.dirname(sup2Loc.file), { recursive: true });
    fs.writeFileSync(sup2Loc.file, JSON.stringify({
      v: 1, branch: fSup2.branch, slug: fSup2.slug, updated_at: '2026-12-16T18:20:00Z',
      rounds: [
        { id: 'd1', round_kind: 'full', source: 'dispatch', pass_id: 'p1', docs_primary: true, head: dh1.head, tree: dh1.tree, wtree: dh1.tree, started_at: '2026-12-16T18:00:00Z', completed_at: '2026-12-16T18:05:00Z', status: 'clean', blocking_open: [], evidence_paths: [] },
        { id: 'v2', round_kind: 'full', source: 'dispatch', pass_id: 'p2-voices', voices_only: true, head: ch2.head, tree: ch2.tree, wtree: ch2.tree, started_at: '2026-12-16T18:10:00Z', completed_at: '2026-12-16T18:15:00Z', status: 'clean', blocking_open: [], evidence_paths: [] },
      ],
      stops: [],
    }));
    expect(readBranchRoundSummary(fSup2.repo, fSup2.env)!.evidence.valid).toBe(false);

    // (3) Supplemental --voices pass on REVIEW_CLASS: docs branch (even with REVIEW_CLASS: docs manifest) AND standalone non-citation voices_only with deleted manifest stay supplemental
    const fSup3 = makeFixture('feat/c3-docs-voices-supplemental');
    const ds1 = fSup3.commitFile('docs/guide.md', '# Guide\n', 'ds1');
    const sup3Loc = branchRoundsPath(fSup3.repo, fSup3.env, fSup3.branch);
    const sup3Out = path.join(fSup3.state, 'docs-voices-mf');
    fs.mkdirSync(sup3Out, { recursive: true });
    fs.writeFileSync(path.join(sup3Out, 'pass-manifest.json'), JSON.stringify({
      version: 1, pass: 'p2-voices', base: 'main', out: sup3Out, voices_only: true,
      plan_lines: ['REVIEW_CLASS: docs runtime_lines=0'],
      readers: [{ reader: 'outside-voice', role: 'outside-voice', stage: 'voices', state: 'collected' }],
    }));
    fs.mkdirSync(path.dirname(sup3Loc.file), { recursive: true });
    fs.writeFileSync(sup3Loc.file, JSON.stringify({
      v: 1, branch: fSup3.branch, slug: fSup3.slug, updated_at: '2026-12-16T18:20:00Z',
      rounds: [
        { id: 'ro-docs', round_kind: 'full', source: 'dispatch', pass_id: 'p1', read_only: true, head: ds1.head, tree: ds1.tree, wtree: ds1.tree, started_at: '2026-12-16T18:00:00Z', completed_at: '2026-12-16T18:05:00Z', status: 'clean', blocking_open: [], evidence_paths: [] },
        { id: 'v-docs', round_kind: 'full', source: 'dispatch', pass_id: 'p2-voices', voices_only: true, out: sup3Out, head: ds1.head, tree: ds1.tree, wtree: ds1.tree, started_at: '2026-12-16T18:10:00Z', completed_at: '2026-12-16T18:15:00Z', status: 'clean', blocking_open: [], evidence_paths: [] },
      ],
      stops: [],
    }));
    authorizeReadOnly(fSup3, ds1.head, 'approved');
    authorizeReadOnly(fSup3, ds1.head, 'rejected');
    expect(readBranchRoundSummary(fSup3.repo, fSup3.env)!.evidence.valid).toBe(false);
    // Standalone non-citation voices_only with deleted manifest -> evidence.valid MUST stay false
    fs.writeFileSync(sup3Loc.file, JSON.stringify({
      v: 1, branch: fSup3.branch, slug: fSup3.slug, updated_at: '2026-12-16T18:20:00Z',
      rounds: [
        { id: 'v-solo', round_kind: 'full', source: 'dispatch', pass_id: 'p1-voices', voices_only: true, out: path.join(fSup3.state, 'deleted-mf'), head: ds1.head, tree: ds1.tree, wtree: ds1.tree, started_at: '2026-12-16T18:10:00Z', completed_at: '2026-12-16T18:15:00Z', status: 'clean', blocking_open: [], evidence_paths: [] },
      ],
      stops: [],
    }));
    expect(readBranchRoundSummary(fSup3.repo, fSup3.env)!.evidence.valid).toBe(false);
  }, 60_000);
});
