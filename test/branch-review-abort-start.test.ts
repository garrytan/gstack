import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { abortZeroReaderReviewStart, evaluateDispatchGate, readBranchRoundSummary, unresolvedCapStopAt } from '../lib/branch-review-rounds';
import { canRevokeWrites } from './helpers/fs-caps';
import { bindReview } from '../lib/review-evidence';
import { abortReviewStart } from '../lib/ship-budget';
import { runScriptSync } from '../lib/script-invocation';
import { spawnSync } from '../lib/spawn-sync';

const ROOT = path.resolve(import.meta.dir, '..');
const BIN_DIR = path.join(ROOT, 'bin');
const REVIEW_LOG = path.join(BIN_DIR, 'gstack-review-log');
const REVIEW_READ = path.join(BIN_DIR, 'gstack-review-read');
const SHIP_BUDGET = path.join(BIN_DIR, 'gstack-ship-budget');
const REVIEW_DISPATCH = path.join(BIN_DIR, 'gstack-review-dispatch');
const APPROVALS = path.join(BIN_DIR, 'gstack-approvals');
const SLUG_BIN = path.join(BIN_DIR, 'gstack-slug');

const cleanups: string[] = [];
afterEach(() => {
  while (cleanups.length > 0) fs.rmSync(cleanups.pop()!, { recursive: true, force: true });
});

interface Fixture {
  root: string;
  repo: string;
  state: string;
  env: NodeJS.ProcessEnv;
  branch: string;
  slug: string;
  projDir: string;
  startsDir: string;
  ledgerPath: string;
  reviewLog: string;
  c1: { head: string; tree: string };
  c2: { head: string; tree: string };
  c3: { head: string; tree: string };
  git: (args: string[], cwd?: string) => string;
  commit: (n: number, msg?: string) => { head: string; tree: string };
  runBin: (binPath: string, args: string[], opts?: { cwd?: string; env?: NodeJS.ProcessEnv }) => { code: number; out: string; err: string };
  startToken: (skill?: string) => string;
  writeLedger: (data: Record<string, unknown>) => void;
}

function makeFixture(branch = 'feat/abort-start-test', roundsSeed: 'two-clean' | 'one-issues' | 'empty' = 'two-clean'): Fixture {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-abort-start-')));
  cleanups.push(root);
  const repo = path.join(root, 'repo');
  const state = path.join(root, 'state');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(state, { recursive: true });

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GSTACK_STATE_ROOT: state,
    GSTACK_SESSION_KIND: 'unattended',
    GSTACK_REVIEW_CAP_MODE: 'fixed2',
    GIT_AUTHOR_NAME: 'Test Author',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test Author',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  delete env.GSTACK_HOME;
  delete env.GSTACK_STATE_DIR;
  delete env.GSTACK_PROJECT_SLUG;

  const git = (args: string[], cwd = repo): string => {
    const r = spawnSync('git', args, { cwd, env, encoding: 'utf8', timeout: 20_000 });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
    return (r.stdout ?? '').trim();
  };
  const runBin = (binPath: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) => {
    const r = runScriptSync(binPath, args, {
      cwd: opts.cwd ?? repo,
      env: opts.env ?? env,
      encoding: 'utf8',
      timeout: 30_000,
    });
    return { code: r.status ?? -1, out: r.stdout ?? '', err: r.stderr ?? '' };
  };
  const commit = (n: number, msg = `c${n}`) => {
    fs.writeFileSync(path.join(repo, 'app.ts'), `export const v = ${n};\n`);
    git(['add', 'app.ts']);
    git(['commit', '-q', '-m', msg]);
    return { head: git(['rev-parse', 'HEAD']).toLowerCase(), tree: git(['rev-parse', 'HEAD^{tree}']).toLowerCase() };
  };

  git(['init', '-q', '-b', 'main']);
  commit(0, 'base');
  git(['checkout', '-q', '-b', branch]);
  const c1 = commit(1);
  const c2 = commit(2);
  const c3 = commit(3);

  const slug = runBin(SLUG_BIN, ['--get', 'REPO_SLUG']).out.trim();
  const projDir = path.join(state, 'projects', slug);
  const startsDir = path.join(projDir, '.review-starts');
  fs.mkdirSync(path.join(projDir, 'review-rounds'), { recursive: true });
  const sanitized = branch.replace(/[^a-zA-Z0-9._-]/g, '-');
  const brKey = `${sanitized}-${createHash('sha256').update(branch).digest('hex').slice(0, 10)}`;
  const ledgerPath = path.join(projDir, 'review-rounds', `${brKey}.json`);
  const reviewLog = path.join(projDir, `${sanitized}-reviews.jsonl`);

  const writeLedger = (data: Record<string, unknown>) => {
    fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    fs.writeFileSync(ledgerPath, JSON.stringify(data, null, 2) + '\n');
  };

  if (roundsSeed === 'two-clean') {
    writeLedger({
      v: 1, branch, slug, updated_at: '2026-12-16T18:15:00Z',
      rounds: [
        { id: 'r1', round_kind: 'full', source: 'dispatch', pass_id: 'p1', head: c1.head, tree: c1.tree, wtree: c1.tree, started_at: '2026-12-16T18:00:00Z', completed_at: '2026-12-16T18:05:00Z', status: 'clean', blocking_open: [], evidence_paths: [] },
        { id: 'r2', round_kind: 'full', source: 'dispatch', pass_id: 'p2', head: c2.head, tree: c2.tree, wtree: c2.tree, started_at: '2026-12-16T18:10:00Z', completed_at: '2026-12-16T18:15:00Z', status: 'clean', blocking_open: [], evidence_paths: [] },
      ],
      stops: [],
    });
  } else if (roundsSeed === 'one-issues') {
    writeLedger({
      v: 1, branch, slug, updated_at: '2026-12-16T18:05:00Z',
      rounds: [
        { id: 'r1', round_kind: 'full', source: 'dispatch', pass_id: 'p1', head: c1.head, tree: c1.tree, wtree: c1.tree, started_at: '2026-12-16T18:00:00Z', completed_at: '2026-12-16T18:05:00Z', status: 'issues_found', blocking_open: ['app.ts:1:bug'], evidence_paths: [] },
      ],
      stops: [],
    });
  }

  const startToken = (skill = 'review'): string => {
    const res = runBin(REVIEW_LOG, ['--start', skill]);
    expect(res.code, res.err).toBe(0);
    const tok = res.out.trim().split('\n')[0]!;
    expect(tok).toMatch(/^[0-9a-f-]{36}$/i);
    return tok;
  };

  return { root, repo, state, env, branch, slug, projDir, startsDir, ledgerPath, reviewLog, c1, c2, c3, git, commit, runBin, startToken, writeLedger };
}

function makePassDir(root: string, name: string, manifest: Record<string, unknown> | string | null, ledgerLines?: Array<Record<string, unknown> | string>, mergedText?: string): string {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  if (manifest !== null) {
    fs.writeFileSync(
      path.join(dir, 'pass-manifest.json'),
      typeof manifest === 'string' ? manifest : JSON.stringify(manifest, null, 2),
    );
  }
  if (ledgerLines !== undefined) {
    const content = ledgerLines.map(l => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + (ledgerLines.length ? '\n' : '');
    fs.writeFileSync(path.join(dir, 'review-ledger.jsonl'), content);
  }
  if (mergedText !== undefined) fs.writeFileSync(path.join(dir, 'merged.jsonl'), mergedText);
  return dir;
}

describe('gstack-review-log --abort-start zero-reader orphan recovery', () => {
  test('1. 0-reader orphan start after two rounds + approved read_only_review deadlocks before abort and recovers cleanly', () => {
    const f = makeFixture('feat/orphan-readonly', 'two-clean');
    const auth = f.runBin(APPROVALS, ['add', '--ask', `read_only ${f.c3.head}`, '--scope', `read_only_review ${f.c3.head}`, '--words', `Approved read-only at ${f.c3.head}`, '--by', 'Captain']);
    expect(auth.code, auth.err).toBe(0);

    const tok = f.startToken('review');
    const savedStart = JSON.parse(fs.readFileSync(path.join(f.startsDir, `${tok}.json`), 'utf8'));
    expect(savedStart.head).toBe(f.c3.head);
    expect(savedStart.tree).toBe(f.c3.tree);

    const outBlocked = path.join(f.root, 'out-blocked');
    fs.mkdirSync(outBlocked);
    const blocked = f.runBin(REVIEW_DISPATCH, ['pass', '--base', 'main', '--out', outBlocked, '--pass', 'p3', '--diff-base', f.c2.head, '--', '--pass', '2', '--last', 'full', '--fixed-below', '--range-base', f.c2.head, '--pass1-depth', 'light', '--post-review']);
    expect(blocked.code).toBe(3);
    expect(blocked.out + blocked.err).toContain('AMBIGUOUS_REVIEW_START');

    const aborted = f.runBin(REVIEW_LOG, ['--abort-start', tok, '--reason', 'session failed before any reader dispatched']);
    expect(aborted.code, aborted.err).toBe(0);
    expect(aborted.out).toContain(`REVIEW_START_ABORTED: token=${tok}`);
    expect(aborted.out).toContain('readers=0');
    expect(aborted.out).toContain('resumed=false');
    expect(fs.existsSync(path.join(f.startsDir, `${tok}.json`))).toBe(false);

    const auditRows = fs.readFileSync(f.reviewLog, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]).toMatchObject({
      event: 'abort-start',
      skill: 'review-start-abort',
      aborted_skill: 'review',
      status: 'aborted',
      via: 'abort-start',
      aborted_token: tok,
      readers_dispatched: 0,
      commit_full: f.c3.head,
      tree: f.c3.tree,
    });

    const outRecovered = path.join(f.root, 'out-recovered');
    fs.mkdirSync(outRecovered);
    const recovered = f.runBin(REVIEW_DISPATCH, ['pass', '--base', 'main', '--out', outRecovered, '--pass', 'p3', '--diff-base', f.c2.head, '--', '--pass', '2', '--last', 'full', '--fixed-below', '--range-base', f.c2.head, '--pass1-depth', 'light', '--post-review']);
    expect(recovered.code, recovered.out + recovered.err).toBe(0);
    expect(recovered.out + recovered.err).toContain('READ_ONLY_VERIFICATION: authorized');

    const readRes = f.runBin(REVIEW_READ, []);
    expect(readRes.code, readRes.err).toBe(0);
    expect(readRes.out).not.toContain('"review_freshness"');
  }, 30_000);

  test('2. 0-reader orphan start at rounds=1/2 with prior blocker recovers cleanly without permanent lock', () => {
    const f = makeFixture('feat/orphan-undercap', 'one-issues');
    const tok = f.startToken('review');

    const outBlocked = path.join(f.root, 'out-blocked');
    fs.mkdirSync(outBlocked);
    const blocked = f.runBin(REVIEW_DISPATCH, ['pass', '--base', 'main', '--out', outBlocked, '--pass', 'p2', '--diff-base', f.c1.head, '--', '--pass', '1', '--last', 'full']);
    expect(blocked.code).toBe(3);
    expect(blocked.out + blocked.err).toContain('AMBIGUOUS_REVIEW_START');

    const aborted = f.runBin(REVIEW_LOG, [`--abort-start=${tok}`, '--reason=under-cap orphan cleanup']);
    expect(aborted.code, aborted.err).toBe(0);
    expect(aborted.out).toContain('readers=0');

    const outRecovered = path.join(f.root, 'out-recovered');
    fs.mkdirSync(outRecovered);
    const recovered = f.runBin(REVIEW_DISPATCH, ['pass', '--base', 'main', '--out', outRecovered, '--pass', 'p2', '--diff-base', f.c1.head, '--', '--pass', '1', '--last', 'full']);
    expect(recovered.code, recovered.out + recovered.err).toBe(0);
  }, 30_000);

  test('3. allows abort when current-head dispatch was cancelled with 0 readers and has no superseded readers', () => {
    const f = makeFixture('feat/cancelled-zero', 'two-clean');
    const tok = f.startToken('review');
    const cancelledOut = makePassDir(
      f.root,
      'out-cancelled',
      { pass: 'p3', out: path.join(f.root, 'out-cancelled'), bound_head: f.c3.head, bound_tree: f.c3.tree, readers: [{ reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'rendered' }] },
      [
        { event: 'rendered', reader: 'specialist-batched', sha256: 'abc' },
        { event: 'cancelled', reader: 'specialist-batched', reason: 'aborted pre-dispatch', rendered: 'abc' },
      ],
    );
    const ledger = JSON.parse(fs.readFileSync(f.ledgerPath, 'utf8'));
    ledger.rounds.push({
      id: 'r3', round_kind: 'full', source: 'dispatch', pass_id: 'p3',
      out: cancelledOut, ledger: path.join(cancelledOut, 'review-ledger.jsonl'), merged: path.join(cancelledOut, 'merged.jsonl'),
      head: f.c3.head, tree: f.c3.tree, wtree: f.c3.tree, started_at: '2026-12-16T18:20:00Z', status: 'in_progress', blocking_open: [], evidence_paths: [],
    });
    f.writeLedger(ledger);

    const res = f.runBin(REVIEW_LOG, ['--abort-start', tok]);
    expect(res.code, res.err).toBe(0);
    expect(res.out).toContain('readers=0');
    expect(fs.existsSync(path.join(f.startsDir, `${tok}.json`))).toBe(false);
  }, 30_000);

  test('4. refuses when >=1 reader was dispatched (running state, sent event in ledger, bound log_starts, sweeps, or merged findings)', () => {
    const cases: Array<{ name: string; manifest: Record<string, unknown>; ledger?: Array<Record<string, unknown>>; merged?: string; bindTok?: boolean }> = [
      {
        name: 'running reader in manifest',
        manifest: { pass: 'p3', readers: [{ reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'running' }] },
      },
      {
        name: 'sent event in ledger while manifest still says rendered',
        manifest: { pass: 'p3', readers: [{ reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'rendered' }] },
        ledger: [{ event: 'rendered', reader: 'specialist-batched', sha256: 'abc' }, { event: 'sent', reader: 'specialist-batched', sha256: 'abc' }],
      },
      {
        name: 'token bound in manifest log_starts',
        manifest: { pass: 'p3', readers: [{ reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'planned' }] },
        bindTok: true,
      },
      {
        name: 'recorded fetch sweeps on manifest',
        manifest: { pass: 'p3', readers: [{ reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'planned' }], sweeps: { specialists: { attempt: 1, start: { at: '2026-12-16T18:21:00Z' } } } },
      },
      {
        name: 'non-empty merged.jsonl with planned manifest',
        manifest: { pass: 'p3', readers: [{ reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'planned' }] },
        merged: '{"id":"specialist-batched#1","raw":"finding"}\n',
      },
    ];

    for (const c of cases) {
      const f = makeFixture('feat/live-reader', 'two-clean');
      const tok = f.startToken('review');
      const mf = { ...c.manifest, ...(c.bindTok ? { log_starts: { specialists: tok } } : {}) };
      const outDir = makePassDir(f.root, 'out-live', mf, c.ledger, c.merged);
      const ledger = JSON.parse(fs.readFileSync(f.ledgerPath, 'utf8'));
      ledger.rounds.push({
        id: 'r3', round_kind: 'full', source: 'dispatch', pass_id: 'p3',
        out: outDir, ledger: path.join(outDir, 'review-ledger.jsonl'), merged: path.join(outDir, 'merged.jsonl'),
        head: f.c3.head, tree: f.c3.tree, wtree: f.c3.tree, started_at: '2026-12-16T18:20:00Z', status: 'in_progress', blocking_open: [], evidence_paths: [],
      });
      f.writeLedger(ledger);

      const res = f.runBin(REVIEW_LOG, ['--abort-start', tok, '--reason', c.name]);
      expect(res.code, c.name).toBe(1);
      expect(res.err, c.name).toContain('ABORT_START_REFUSED:');
      expect(fs.existsSync(path.join(f.startsDir, `${tok}.json`)), c.name).toBe(true);
      expect(fs.existsSync(f.reviewLog), c.name).toBe(false);
    }
  }, 30_000);

  test('5. refuses unconditionally when superseded_attempts had dispatched readers even if current r.out was cancelled with 0 readers', () => {
    const f = makeFixture('feat/superseded-readers', 'two-clean');
    const tok = f.startToken('review');
    const attempt1Out = makePassDir(
      f.root,
      'out-attempt-1',
      { pass: 'p3', readers: [{ reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'failed' }] },
      [{ event: 'rendered', reader: 'specialist-batched', sha256: 'a1' }, { event: 'sent', reader: 'specialist-batched', sha256: 'a1' }],
    );
    const attempt2Out = makePassDir(
      f.root,
      'out-attempt-2',
      { pass: 'p3r', retired_zero_readers: true, readers: [{ reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'rendered' }] },
      [{ event: 'rendered', reader: 'specialist-batched', sha256: 'a2' }, { event: 'cancelled', reader: 'specialist-batched', reason: 'cancelled 0-reader retry', rendered: 'a2' }],
    );
    const ledger = JSON.parse(fs.readFileSync(f.ledgerPath, 'utf8'));
    ledger.rounds.push({
      id: 'r3', round_kind: 'full', source: 'dispatch', pass_id: 'p3r',
      out: attempt2Out, ledger: path.join(attempt2Out, 'review-ledger.jsonl'), merged: path.join(attempt2Out, 'merged.jsonl'),
      head: f.c3.head, tree: f.c3.tree, wtree: f.c3.tree, started_at: '2026-12-16T18:25:00Z', status: 'in_progress', blocking_open: [], evidence_paths: [],
      superseded_attempts: [{ pass_id: 'p3', out: attempt1Out, at: '2026-12-16T18:24:00Z', reason: 'incomplete_retry' }],
    });
    f.writeLedger(ledger);

    const res = f.runBin(REVIEW_LOG, ['--abort-start', tok, '--reason', 'should fail on superseded readers']);
    expect(res.code).toBe(1);
    expect(res.err).toContain('ABORT_START_REFUSED:');
    expect(res.err).toContain('superseded attempt');
    expect(fs.existsSync(path.join(f.startsDir, `${tok}.json`))).toBe(true);
  }, 30_000);

  test('6. refuses when superseded_attempts has missing out or unreadable/corrupt manifest', () => {
    for (const mode of ['missing-out', 'corrupt-manifest', 'missing-manifest'] as const) {
      const f = makeFixture('feat/superseded-corrupt', 'two-clean');
      const tok = f.startToken('review');
      const attempt2Out = makePassDir(
        f.root,
        'out-attempt-2',
        { pass: 'p3r', readers: [{ reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'planned' }] },
      );
      const attempt1Out = mode === 'missing-out'
        ? undefined
        : makePassDir(f.root, 'out-attempt-1', mode === 'corrupt-manifest' ? '{not-json' : null);
      const ledger = JSON.parse(fs.readFileSync(f.ledgerPath, 'utf8'));
      ledger.rounds.push({
        id: 'r3', round_kind: 'full', source: 'dispatch', pass_id: 'p3r',
        out: attempt2Out, ledger: path.join(attempt2Out, 'review-ledger.jsonl'), merged: path.join(attempt2Out, 'merged.jsonl'),
        head: f.c3.head, tree: f.c3.tree, wtree: f.c3.tree, started_at: '2026-12-16T18:25:00Z', status: 'in_progress', blocking_open: [], evidence_paths: [],
        superseded_attempts: [{ pass_id: 'p3', ...(attempt1Out ? { out: attempt1Out } : {}), at: '2026-12-16T18:24:00Z', reason: 'incomplete_retry' }],
      });
      f.writeLedger(ledger);

      const res = f.runBin(REVIEW_LOG, ['--abort-start', tok]);
      expect(res.code, mode).toBe(1);
      expect(res.err, mode).toContain('ABORT_START_REFUSED:');
      expect(fs.existsSync(path.join(f.startsDir, `${tok}.json`)), mode).toBe(true);
    }
  }, 30_000);

  test('7a. refuses on unreadable/missing/corrupt manifest on r.out or corrupt branch round ledger', () => {
    for (const mode of ['missing-mf', 'corrupt-mf', 'corrupt-ledger'] as const) {
      const f = makeFixture(`feat/${mode}`, 'two-clean');
      const tok = f.startToken('review');
      if (mode === 'corrupt-ledger') {
        fs.writeFileSync(f.ledgerPath, '{corrupt');
      } else {
        const badOut = makePassDir(f.root, 'out-bad', mode === 'corrupt-mf' ? '{bad-json' : null);
        const ledger = JSON.parse(fs.readFileSync(f.ledgerPath, 'utf8'));
        ledger.rounds.push({ id: 'r3', round_kind: 'full', source: 'dispatch', pass_id: 'p3', out: badOut, head: f.c3.head, tree: f.c3.tree, wtree: f.c3.tree, started_at: '2026-12-16T18:20:00Z', status: 'in_progress', blocking_open: [], evidence_paths: [] });
        f.writeLedger(ledger);
      }
      const res = f.runBin(REVIEW_LOG, ['--abort-start', tok]);
      expect(res.code, mode).toBe(1);
      expect(res.err, mode).toContain('ABORT_START_REFUSED:');
      expect(fs.existsSync(path.join(f.startsDir, `${tok}.json`)), mode).toBe(true);
    }
  }, 30_000);

  test('7b. refuses on voice_slot with readers or missing manifest, finalized round on HEAD, or logged row on HEAD', () => {
    for (const hasMf of [true, false]) {
      const f = makeFixture('feat/voice-slot', 'two-clean');
      const tok = f.startToken('review');
      const voiceOut = makePassDir(
        f.root,
        'out-voice',
        hasMf ? { pass: 'p3v', voices_only: true, readers: [{ reader: 'outside-voice', role: 'outside-voice', stage: 'voices', state: 'collected' }] } : null,
      );
      const ledger = JSON.parse(fs.readFileSync(f.ledgerPath, 'utf8'));
      ledger.voice_slots = [{ head: f.c3.head, tree: f.c3.tree, out: voiceOut, pass_id: 'p3v', started_at: '2026-12-16T18:20:00Z' }];
      f.writeLedger(ledger);
      const res = f.runBin(REVIEW_LOG, ['--abort-start', tok]);
      expect(res.code).toBe(1);
      expect(res.err).toContain('voice_slot');
      expect(fs.existsSync(path.join(f.startsDir, `${tok}.json`))).toBe(true);
    }
    {
      const f = makeFixture('feat/finalized-head', 'two-clean');
      const tok = f.startToken('review');
      const ledger = JSON.parse(fs.readFileSync(f.ledgerPath, 'utf8'));
      ledger.rounds.push({ id: 'r3', round_kind: 'full', source: 'dispatch', pass_id: 'p3', head: f.c3.head, tree: f.c3.tree, wtree: f.c3.tree, started_at: '2026-12-16T17:00:00Z', completed_at: '2026-12-16T17:05:00Z', status: 'clean', blocking_open: [], evidence_paths: [] });
      f.writeLedger(ledger);
      const res = f.runBin(REVIEW_LOG, ['--abort-start', tok]);
      expect(res.code).toBe(1);
      expect(res.err).toContain('finalized review round');
      expect(fs.existsSync(path.join(f.startsDir, `${tok}.json`))).toBe(true);
    }
    {
      const f = makeFixture('feat/logged-head', 'two-clean');
      const tok = f.startToken('review');
      fs.writeFileSync(f.reviewLog, JSON.stringify({
        skill: 'review', via: 'ship', status: 'clean', completed: true, converged: true,
        timestamp: '2026-12-16T17:00:00Z', commit: f.c3.head.slice(0, 7), commit_full: f.c3.head, tree: f.c3.tree,
      }) + '\n');
      const res = f.runBin(REVIEW_LOG, ['--abort-start', tok]);
      expect(res.code).toBe(1);
      expect(res.err).toContain('review log already records');
      expect(fs.existsSync(path.join(f.startsDir, `${tok}.json`))).toBe(true);
    }
  }, 30_000);

  test('8. refuses on wrong token, moved HEAD (even with identical tree), dirty tree, wrong branch, corrupt start JSON, and missing head/tree fields', () => {
    {
      const f = makeFixture('feat/wrong-token', 'empty');
      const tok = f.startToken('review');
      expect(f.runBin(REVIEW_LOG, ['--abort-start', '11111111-1111-4111-8111-111111111111']).code).toBe(1);
      expect(f.runBin(REVIEW_LOG, ['--abort-start', '../evil']).code).toBe(1);
      expect(fs.existsSync(path.join(f.startsDir, `${tok}.json`))).toBe(true);
    }
    {
      const f = makeFixture('feat/moved-head', 'empty');
      const tok = f.startToken('review');
      f.git(['commit', '--allow-empty', '-q', '-m', 'empty-move-head']);
      const res = f.runBin(REVIEW_LOG, ['--abort-start', tok]);
      expect(res.code).toBe(1);
      expect(res.err).toContain('matches current tree');
      expect(fs.existsSync(path.join(f.startsDir, `${tok}.json`))).toBe(true);
    }
    {
      const f = makeFixture('feat/amended-head', 'empty');
      const tok = f.startToken('review');
      f.git(['commit', '--amend', '--allow-empty', '-q', '-m', 'amended-move-head']);
      const res = f.runBin(REVIEW_LOG, ['--abort-start', tok]);
      expect(res.code).toBe(1);
      expect(res.err).toContain('does not match HEAD');
      expect(fs.existsSync(path.join(f.startsDir, `${tok}.json`))).toBe(true);
    }
    {
      const f = makeFixture('feat/forward-ancestor-head', 'empty');
      const tok = f.startToken('review');
      // Strict-ancestor tree-changing forward commit supersedes the stale prior-HEAD zero-reader start
      fs.writeFileSync(path.join(f.repo, 'app.ts'), 'export const v = 42;\n');
      f.git(['add', 'app.ts']);
      f.git(['commit', '-q', '-m', 'forward-ancestor-head']);
      const res = f.runBin(REVIEW_LOG, ['--abort-start', tok]);
      expect(res.code, res.err).toBe(0);
      expect(fs.existsSync(path.join(f.startsDir, `${tok}.json`))).toBe(false);
    }
    {
      const f = makeFixture('feat/dirty-wtree', 'empty');
      const tok = f.startToken('review');
      fs.writeFileSync(path.join(f.repo, 'app.ts'), 'export const v = 999;\n');
      const res = f.runBin(REVIEW_LOG, ['--abort-start', tok]);
      expect(res.code).toBe(1);
      expect(res.err).toContain('working tree');
      expect(fs.existsSync(path.join(f.startsDir, `${tok}.json`))).toBe(true);
    }
    {
      const f = makeFixture('feat/branch-a', 'empty');
      const tok = f.startToken('review');
      f.git(['checkout', '-q', '-b', 'feat/branch-b']);
      const res = f.runBin(REVIEW_LOG, ['--abort-start', tok]);
      expect(res.code).toBe(1);
      expect(res.err).toContain('belongs to branch');
      expect(fs.existsSync(path.join(f.startsDir, `${tok}.json`))).toBe(true);
    }
    {
      const f = makeFixture('feat/corrupt-start', 'empty');
      const tok = f.startToken('review');
      const sf = path.join(f.startsDir, `${tok}.json`);
      const parsed = JSON.parse(fs.readFileSync(sf, 'utf8'));
      delete parsed.head;
      fs.writeFileSync(sf, JSON.stringify(parsed));
      expect(f.runBin(REVIEW_LOG, ['--abort-start', tok]).code).toBe(1);
      fs.writeFileSync(sf, '{corrupt');
      expect(f.runBin(REVIEW_LOG, ['--abort-start', tok]).code).toBe(1);
      expect(fs.existsSync(sf)).toBe(true);
    }
  }, 30_000);

  test('9. preserves genuine defect lock on HEAD, resumes crash idempotently, isolates multiple starts, and works from subdir or detached HEAD', () => {
    {
      const f = makeFixture('feat/genuine-defect', 'two-clean');
      const auth = f.runBin(APPROVALS, ['add', '--ask', `read_only ${f.c3.head}`, '--scope', `read_only_review ${f.c3.head}`, '--words', `Approved read-only at ${f.c3.head}`, '--by', 'Captain']);
      expect(auth.code, auth.err).toBe(0);
      const ledger = JSON.parse(fs.readFileSync(f.ledgerPath, 'utf8'));
      ledger.stops.push({
        at: '2026-12-16T18:18:00Z', head: f.c3.head, tree: f.c3.tree, rounds: 2, cap: 2,
        reason: 'PR_ROUND_CAP', unresolved_blockers: ['app.ts:9:real-defect'],
        evidence_paths: [f.ledgerPath], source: 'cap-refusal',
      });
      f.writeLedger(ledger);

      expect(unresolvedCapStopAt(f.repo, f.env, { head: f.c3.head, tree: f.c3.tree, base: 'main' })).toMatchObject({ blocked: true, blockers: ['app.ts:9:real-defect'] });
      fs.writeFileSync(f.reviewLog, [f.c1, f.c2].map((c, i) => JSON.stringify({
        skill: 'review', via: 'ship', pass: i + 1, status: 'clean', completed: true, converged: true, commit_full: c.head, tree: c.tree, wtree: c.tree, timestamp: `2026-12-16T18:${i ? 14 : '04'}:00Z`, findings: [],
        review_binding: { state: 'verified', started_at: `2026-12-16T18:${i ? 11 : '01'}:00Z`, start_wtree: c.tree, end_wtree: c.tree },
      })).join('\n') + '\n');
      const tok = f.startToken('review');
      expect(f.runBin(REVIEW_LOG, ['--abort-start', tok, '--reason', 'clean orphan']).code).toBe(0);
      const outDef = path.join(f.root, 'out-def');
      fs.mkdirSync(outDef);
      const blocked = f.runBin(REVIEW_DISPATCH, ['pass', '--base', 'main', '--out', outDef, '--pass', 'p3', '--diff-base', f.c2.head, '--', '--pass', '2', '--last', 'full', '--fixed-below', '--range-base', f.c2.head, '--pass1-depth', 'light', '--read-only']);
      expect(blocked.code).toBe(3);
      expect(blocked.out + blocked.err).toContain('PR_ROUND_CAP');
    }

    {
      const f = makeFixture('feat/idempotent-crash', 'empty');
      const tok = f.startToken('review');
      const sf = path.join(f.startsDir, `${tok}.json`);
      const sd = JSON.parse(fs.readFileSync(sf, 'utf8'));
      fs.writeFileSync(f.reviewLog, JSON.stringify({
        event: 'abort-start', skill: 'review-start-abort', aborted_skill: sd.skill,
        timestamp: '2026-12-16T19:05:00.000Z', status: 'aborted', via: 'abort-start',
        completed: false, converged: false, aborted_token: tok, aborted_started_at: sd.started_at,
        reason: 'pre-crash', readers_dispatched: 0, commit: f.c3.head.slice(0, 7), commit_full: f.c3.head, tree: f.c3.tree, wtree: f.c3.tree,
      }) + '\n');
      const res = f.runBin(REVIEW_LOG, ['--abort-start', tok, '--reason', 'retry after crash']);
      expect(res.code, res.err).toBe(0);
      expect(res.out).toContain('resumed=true');
      expect(fs.existsSync(sf)).toBe(false);
      const rows = fs.readFileSync(f.reviewLog, 'utf8').trim().split('\n').map(l => JSON.parse(l));
      expect(rows.filter((r: any) => r.aborted_token === tok)).toHaveLength(1);
    }

    {
      const f = makeFixture('feat/multi-start', 'empty');
      const sub = path.join(f.repo, 'nested');
      fs.mkdirSync(sub);
      const tok1 = f.startToken('review');
      const tok2 = f.startToken('edge-case-audit');
      const res = f.runBin(REVIEW_LOG, ['--abort-start', tok1, '--reason', 'only first'], { cwd: sub });
      expect(res.code, res.err).toBe(0);
      expect(fs.existsSync(path.join(f.startsDir, `${tok1}.json`))).toBe(false);
      expect(fs.existsSync(path.join(f.startsDir, `${tok2}.json`))).toBe(true);
      const summary = readBranchRoundSummary(f.repo, f.env);
      expect(summary?.unconsumed_starts.map(s => s.token)).toEqual([tok2]);
    }

    {
      const f = makeFixture('feat/detached-abort', 'empty');
      f.git(['checkout', '-q', '--detach', 'HEAD']);
      const tok = f.startToken('review');
      const res = f.runBin(REVIEW_LOG, ['--abort-start', tok, '--reason', 'detached head zero-reader']);
      expect(res.code, res.err).toBe(0);
      expect(fs.existsSync(path.join(f.startsDir, `${tok}.json`))).toBe(false);
      const headLog = path.join(f.projDir, 'HEAD-reviews.jsonl');
      expect(fs.existsSync(headLog)).toBe(true);
      expect(fs.readFileSync(headLog, 'utf8')).toContain(tok);
      expect(f.runBin(REVIEW_READ, []).out).toContain(tok);
    }
  }, 30_000);

  test('10. CLI usage validation exits 2 and symlinked start/manifest files refuse fail-closed', () => {
    const f = makeFixture('feat/cli-usage', 'empty');
    const tok = f.startToken('review');
    const badArgs: string[][] = [
      ['--abort-start'],
      ['--abort-start', ''],
      ['--abort-start', '--reason', 'missing token'],
      ['--abort-start='],
      ['--abort-start', tok, '--reason'],
      ['--abort-start', tok, '--reason', ''],
      ['--abort-start', tok, '--reason', '   '],
      ['--abort-start', tok, '--reason='],
      ['--abort-start', tok, '--reason', 'a', '--reason', 'b'],
      ['--abort-start', tok, '--unknown'],
    ];
    for (const args of badArgs) {
      const r = f.runBin(REVIEW_LOG, args);
      expect(r.code, args.join(' ')).toBe(2);
    }
    expect(fs.existsSync(path.join(f.startsDir, `${tok}.json`))).toBe(true);

    if (process.platform !== 'win32') {
      const realStart = path.join(f.root, 'real-start.json');
      const sf = path.join(f.startsDir, `${tok}.json`);
      fs.renameSync(sf, realStart);
      fs.symlinkSync(realStart, sf);
      const symRes = abortZeroReaderReviewStart(f.repo, f.env, { token: tok, reason: 'symlink test' });
      expect(symRes.ok).toBe(false);
      expect(symRes.error).toContain('symlink');
      expect(fs.lstatSync(sf).isSymbolicLink()).toBe(true);
    }
  }, 30_000);

  test('11. detached HEAD refuses abort when HEAD-reviews.jsonl records a finished review on HEAD', () => {
    const f = makeFixture('feat/detached-finished', 'empty');
    f.git(['checkout', '-q', '--detach', 'HEAD']);
    const tok1 = f.startToken('review');
    const fin = f.runBin(REVIEW_LOG, [
      '--finish', tok1,
      JSON.stringify({ skill: 'review', status: 'clean', issues_found: 0, critical: 0, informational: 0, completed: true, converged: true, commit: f.c3.head.slice(0, 7) }),
    ]);
    expect(fin.code, fin.err).toBe(0);
    const tok2 = f.startToken('review');
    const res = f.runBin(REVIEW_LOG, ['--abort-start', tok2, '--reason', 'should refuse']);
    expect(res.code).toBe(1);
    expect(res.err).toContain('ABORT_START_REFUSED');
    expect(fs.existsSync(path.join(f.startsDir, `${tok2}.json`))).toBe(true);
  }, 30_000);

  test('12. refuses truncated 0-byte branch ledger, malformed voice_slots, non-hex round head, short-SHA tree mismatch, and any voice_slot on HEAD', () => {
    const ledgerCases: Array<{ name: string; content: string }> = [
      { name: '0-byte ledger', content: '' },
      { name: 'whitespace ledger', content: '   \n  ' },
      { name: 'non-array voice_slots', content: JSON.stringify({ v: 1, branch: 'feat/x', slug: 's', updated_at: '', rounds: [], stops: [], voice_slots: 'bad' }) },
      { name: 'non-hex round head', content: JSON.stringify({ v: 1, branch: 'feat/x', slug: 's', updated_at: '', rounds: [{ id: 'r1', head: 'not-a-hex-sha', tree: 'a'.repeat(40), source: 'dispatch', status: 'in_progress' }], stops: [] }) },
      { name: 'missing both head and tree', content: JSON.stringify({ v: 1, branch: 'feat/x', slug: 's', updated_at: '', rounds: [{ id: 'r1', source: 'dispatch', status: 'in_progress' }], stops: [] }) },
      { name: 'non-matching head with malformed tree', content: JSON.stringify({ v: 1, branch: 'feat/x', slug: 's', updated_at: '', rounds: [{ id: 'r1', head: 'b'.repeat(40), tree: 'not-a-sha', source: 'dispatch', status: 'clean' }], stops: [] }) },
    ];
    for (const tc of ledgerCases) {
      const f = makeFixture(`feat/ledger-${tc.name.replace(/[^a-z0-9]/gi, '-')}`, 'empty');
      const tok = f.startToken('review');
      fs.writeFileSync(f.ledgerPath, tc.content);
      const res = f.runBin(REVIEW_LOG, ['--abort-start', tok]);
      expect(res.code, tc.name).toBe(1);
      expect(res.err, tc.name).toContain('ABORT_START_REFUSED');
      expect(fs.existsSync(path.join(f.startsDir, `${tok}.json`)), tc.name).toBe(true);
    }

    {
      const f = makeFixture('feat/short-sha-mismatch', 'empty');
      const tok = f.startToken('review');
      f.writeLedger({
        v: 1, branch: f.branch, slug: f.slug, updated_at: '',
        rounds: [{ id: 'r1', head: f.c3.head.slice(0, 7), tree: '0'.repeat(40), source: 'dispatch', status: 'in_progress' }],
        stops: [],
      });
      const res = f.runBin(REVIEW_LOG, ['--abort-start', tok]);
      expect(res.code).toBe(1);
      expect(res.err).toContain('tree mismatch');
      expect(fs.existsSync(path.join(f.startsDir, `${tok}.json`))).toBe(true);
    }

    {
      const f = makeFixture('feat/any-voice-slot', 'empty');
      const tok = f.startToken('review');
      const vOut = makePassDir(f.root, 'out-v-empty', { pass: 'p1', readers: [{ reader: 'outside-voice', role: 'outside-voice', stage: 'voices', state: 'planned' }] });
      f.writeLedger({
        v: 1, branch: f.branch, slug: f.slug, updated_at: '', rounds: [], stops: [],
        voice_slots: [{ out: vOut, head: f.c3.head, tree: f.c3.tree, started_at: '2026-12-16T18:20:00Z' }],
      });
      const res = f.runBin(REVIEW_LOG, ['--abort-start', tok]);
      expect(res.code).toBe(1);
      expect(res.err).toContain('voice_slot');
      expect(fs.existsSync(path.join(f.startsDir, `${tok}.json`))).toBe(true);
    }
  }, 30_000);

  test('13. refuses 0-byte/missing/rendered-less review-ledger.jsonl, bound_head/tree mismatch, returned_refusal blocked, manifest before/fetch_audit, and symlinked manifest/ledger', () => {
    const cases: Array<{ name: string; build: (f: ReturnType<typeof makeFixture>) => string }> = [
      {
        name: '0-byte review-ledger.jsonl for rendered manifest',
        build: f => makePassDir(f.root, 'out-empty-rl', { pass: 'p3', readers: [{ reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'rendered' }] }, []),
      },
      {
        name: 'missing review-ledger.jsonl for rendered manifest',
        build: f => makePassDir(f.root, 'out-missing-rl', { pass: 'p3', readers: [{ reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'rendered' }] }),
      },
      {
        name: 'review-ledger.jsonl missing rendered event for rendered reader',
        build: f => makePassDir(f.root, 'out-no-render-ev', { pass: 'p3', readers: [{ reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'rendered' }] }, [{ event: 'program', v: 1 }]),
      },
      {
        name: 'bound_head mismatch in manifest',
        build: f => makePassDir(f.root, 'out-bh', { pass: 'p3', bound_head: f.c2.head, bound_tree: f.c3.tree, readers: [{ reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'planned' }] }),
      },
      {
        name: 'bound_tree mismatch in manifest',
        build: f => makePassDir(f.root, 'out-bt', { pass: 'p3', bound_head: f.c3.head, bound_tree: f.c2.tree, readers: [{ reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'planned' }] }),
      },
      {
        name: 'returned_refusal blocked event in review-ledger.jsonl',
        build: f => makePassDir(f.root, 'out-refusal', { pass: 'p3', readers: [{ reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'rendered' }] }, [{ event: 'rendered', reader: 'specialist-batched' }, { event: 'blocked', kind: 'returned_refusal', reader: 'outside-voice' }]),
      },
      {
        name: 'manifest before reading recorded',
        build: f => makePassDir(f.root, 'out-before', { pass: 'p3', before: { tokens: 1000 }, readers: [{ reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'planned' }] }),
      },
      {
        name: 'reader fetch_audit recorded',
        build: f => makePassDir(f.root, 'out-fa', { pass: 'p3', readers: [{ reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'planned', fetch_audit: { verdict: 'clean' } }] }),
      },
    ];
    for (const tc of cases) {
      const f = makeFixture(`feat/mf-${tc.name.slice(0, 18).replace(/[^a-z0-9]/gi, '-')}`, 'empty');
      const tok = f.startToken('review');
      const outDir = tc.build(f);
      f.writeLedger({
        v: 1, branch: f.branch, slug: f.slug, updated_at: '',
        rounds: [{ id: 'r1', round_kind: 'full', source: 'dispatch', pass_id: 'p3', out: outDir, head: f.c3.head, tree: f.c3.tree, wtree: f.c3.tree, started_at: '2026-12-16T18:20:00Z', status: 'in_progress', blocking_open: [], evidence_paths: [] }],
        stops: [],
      });
      const res = f.runBin(REVIEW_LOG, ['--abort-start', tok]);
      expect(res.code, tc.name).toBe(1);
      expect(res.err, tc.name).toContain('ABORT_START_REFUSED');
      expect(fs.existsSync(path.join(f.startsDir, `${tok}.json`)), tc.name).toBe(true);
    }

    if (process.platform !== 'win32') {
      const f = makeFixture('feat/symlink-mf-ledger', 'empty');
      const tok = f.startToken('review');
      const outDir = makePassDir(f.root, 'out-sym-mf', { pass: 'p3', readers: [{ reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'planned' }] });
      const realMf = path.join(f.root, 'real-mf.json');
      fs.renameSync(path.join(outDir, 'pass-manifest.json'), realMf);
      fs.symlinkSync(realMf, path.join(outDir, 'pass-manifest.json'));
      f.writeLedger({
        v: 1, branch: f.branch, slug: f.slug, updated_at: '',
        rounds: [{ id: 'r1', round_kind: 'full', source: 'dispatch', pass_id: 'p3', out: outDir, head: f.c3.head, tree: f.c3.tree, wtree: f.c3.tree, started_at: '2026-12-16T18:20:00Z', status: 'in_progress', blocking_open: [], evidence_paths: [] }],
        stops: [],
      });
      const resMf = f.runBin(REVIEW_LOG, ['--abort-start', tok]);
      expect(resMf.code).toBe(1);
      expect(resMf.err).toContain('symlink');

      fs.unlinkSync(path.join(outDir, 'pass-manifest.json'));
      const realRl = path.join(outDir, 'review-ledger.jsonl');
      fs.writeFileSync(realRl, JSON.stringify({ event: 'rendered', reader: 'specialist-batched' }) + '\n');
      const symRl = path.join(f.root, 'sym-ledger.jsonl');
      fs.symlinkSync(realRl, symRl);
      fs.writeFileSync(path.join(outDir, 'pass-manifest.json'), JSON.stringify({
        pass: 'p3', ledger: symRl,
        readers: [{ reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'rendered' }],
      }));
      const resRl = f.runBin(REVIEW_LOG, ['--abort-start', tok]);
      expect(resRl.code).toBe(1);
      expect(resRl.err).toContain('symlink');
      expect(fs.existsSync(path.join(f.startsDir, `${tok}.json`))).toBe(true);
    }
  }, 30_000);

  test('14. refuses non-round skills, cross-repo tokens, corrupt reviews.jsonl, forged abort rows, and handles missing trailing newline', () => {
    {
      const f = makeFixture('feat/non-round-skills', 'empty');
      for (const skill of ['review-fix-check', 'edge-case-audit', 'codex-review']) {
        const tok = f.startToken(skill);
        const res = f.runBin(REVIEW_LOG, ['--abort-start', tok]);
        expect(res.code, skill).toBe(1);
        expect(res.err, skill).toContain('unsupported skill');
        expect(fs.existsSync(path.join(f.startsDir, `${tok}.json`)), skill).toBe(true);
      }
    }

    {
      const f = makeFixture('feat/cross-repo', 'empty');
      const tok = f.startToken('review');
      const sf = path.join(f.startsDir, `${tok}.json`);
      const parsed = JSON.parse(fs.readFileSync(sf, 'utf8'));
      parsed.repo = path.join(f.root, 'other-repo');
      fs.writeFileSync(sf, JSON.stringify(parsed));
      const res = f.runBin(REVIEW_LOG, ['--abort-start', tok]);
      expect(res.code).toBe(1);
      expect(res.err).toContain('another repository');
      expect(fs.existsSync(sf)).toBe(true);
    }

    {
      const f = makeFixture('feat/corrupt-rlog', 'empty');
      const tok = f.startToken('review');
      fs.writeFileSync(f.reviewLog, '{not valid json\n');
      const res = f.runBin(REVIEW_LOG, ['--abort-start', tok]);
      expect(res.code).toBe(1);
      expect(res.err).toContain('corrupt review log');
      expect(fs.existsSync(path.join(f.startsDir, `${tok}.json`))).toBe(true);

      // Unpinned blocking row without commit or tree refuses fail-closed
      fs.writeFileSync(f.reviewLog, JSON.stringify({ skill: 'review', via: 'ship', status: 'clean' }) + '\n');
      const unpinned = f.runBin(REVIEW_LOG, ['--abort-start', tok]);
      expect(unpinned.code).toBe(1);
      expect(unpinned.err).toContain('unpinned');

      // Malformed commit/tree/end_wtree metadata and unresolvable short commit matching HEAD tree refuse fail-closed
      for (const row of [
        { skill: 'review', via: 'ship', status: 'clean', commit: 'not-hex' },
        { skill: 'review', via: 'ship', status: 'clean', commit_full: f.c1.head, tree: 'not-a-sha' },
        { skill: 'review', via: 'ship', status: 'clean', commit_full: f.c1.head, review_binding: { end_wtree: 'bad' } },
        { skill: 'review', via: 'ship', status: 'clean', commit: 'deadbee', tree: f.c3.tree },
      ]) {
        fs.writeFileSync(f.reviewLog, JSON.stringify(row) + '\n');
        const badMeta = f.runBin(REVIEW_LOG, ['--abort-start', tok]);
        expect(badMeta.code, JSON.stringify(row)).toBe(1);
        expect(badMeta.err, JSON.stringify(row)).toContain('ABORT_START_REFUSED');
        expect(fs.existsSync(path.join(f.startsDir, `${tok}.json`)), JSON.stringify(row)).toBe(true);
      }
    }

    expect(() => bindReview({ skill: 'review-start-abort', status: 'aborted' }, '')).toThrow(/abort-start/);
    expect(() => bindReview({ skill: 'review', via: 'abort-start', status: 'clean' }, '')).toThrow(/abort-start/);

    {
      const f = makeFixture('feat/no-trailing-nl', 'empty');
      const tok = f.startToken('review');
      fs.writeFileSync(f.reviewLog, JSON.stringify({ skill: 'review', status: 'clean', commit_full: f.c1.head, tree: f.c1.tree }));
      const res = f.runBin(REVIEW_LOG, ['--abort-start', tok, '--reason', 'trailing nl test']);
      expect(res.code, res.err).toBe(0);
      const lines = fs.readFileSync(f.reviewLog, 'utf8').trim().split('\n');
      expect(lines).toHaveLength(2);
      expect(() => lines.forEach(l => JSON.parse(l))).not.toThrow();
    }
  }, 30_000);

  test('15. --abort-start reverts consumed capped ship-budget reservation to open so retry --start and release succeed', () => {
    const f = makeFixture('feat/budget-revert', 'empty');
    const rec = path.join(f.root, 'record.md');
    fs.writeFileSync(rec, '## Checks\n## Decisions\n## Reviews\n## Release\n## Documentation\n## Next steps\n');
    const started = f.runBin(SHIP_BUDGET, ['start', '--record', rec, '--mode', 'admit', '--token-cap', '50000000', '--reading', '100000']);
    expect(started.code, started.err).toBe(0);
    const runMatch = /BUDGET_RUN: id=(\S+) ledger=(\S+)/.exec(started.out);
    expect(runMatch).toBeTruthy();
    const runId = runMatch![1]!;
    const ledgerFile = runMatch![2]!;

    const checked = f.runBin(SHIP_BUDGET, ['check', '--run', runId, '--step', '9', '--next', 'dispatch:specialist', '--reading', '100000']);
    expect(checked.code, checked.err).toBe(0);
    const resMatch = /RESERVATION_ID: (\S+)/.exec(checked.out);
    expect(resMatch).toBeTruthy();
    const reservationId = resMatch![1]!;

    const s1 = f.runBin(REVIEW_LOG, ['--start', 'review', '--reservation', reservationId]);
    expect(s1.code, s1.err).toBe(0);
    const tok1 = s1.out.trim().split('\n')[0]!;
    expect(JSON.parse(fs.readFileSync(ledgerFile, 'utf8')).reservations.find((r: any) => r.id === reservationId).state).toBe('consumed');

    const ab = f.runBin(REVIEW_LOG, ['--abort-start', tok1, '--reason', '0-reader abort under cap']);
    expect(ab.code, ab.err).toBe(0);
    expect(ab.err).toContain(`reverted budget reservation ${reservationId}`);
    const afterAbort = JSON.parse(fs.readFileSync(ledgerFile, 'utf8')).reservations.find((r: any) => r.id === reservationId);
    expect(afterAbort.state).toBe('open');
    expect(afterAbort.starts).toBeUndefined();
    expect(afterAbort.token).toBeUndefined();

    const s2 = f.runBin(REVIEW_LOG, ['--start', 'review', '--reservation', reservationId]);
    expect(s2.code, s2.err).toBe(0);
    const tok2 = s2.out.trim().split('\n')[0]!;
    const ab2 = f.runBin(REVIEW_LOG, ['--abort-start', tok2, '--reason', 'second abort']);
    expect(ab2.code, ab2.err).toBe(0);

    const rel = f.runBin(SHIP_BUDGET, ['release', '--run', runId, '--reservation', reservationId]);
    expect(rel.code, rel.err).toBe(0);
    expect(JSON.parse(fs.readFileSync(ledgerFile, 'utf8')).reservations.find((r: any) => r.id === reservationId).state).toBe('released');

    // Multi-role reservation keeps state='consumed' and promotes sibling start; failure in beforeUnlink preserves startFile for idempotent retry; settled is no-op
    const chk2 = f.runBin(SHIP_BUDGET, ['check', '--run', runId, '--step', '9', '--next', 'dispatch:specialist,red-team', '--reading', '100000']);
    expect(chk2.code, chk2.err).toBe(0);
    const res2Id = /RESERVATION_ID: (\S+)/.exec(chk2.out)![1]!;
    const m1 = f.runBin(REVIEW_LOG, ['--start', 'review', '--reservation', res2Id]);
    const m2 = f.runBin(REVIEW_LOG, ['--start', 'review', '--reservation', res2Id]);
    expect(m1.code).toBe(0);
    expect(m2.code).toBe(0);
    const tA = m1.out.trim().split('\n')[0]!;
    const tB = m2.out.trim().split('\n')[0]!;

    // Failure in beforeUnlink restores startFile and writes ZERO false abort-start audit rows
    const auditBeforeFail = fs.existsSync(f.reviewLog) ? fs.readFileSync(f.reviewLog, 'utf8') : '';
    const failedHook = abortZeroReaderReviewStart(f.repo, f.env, { token: tA, beforeUnlink: () => { throw new Error('simulated budget lock failure'); } });
    expect(failedHook.ok).toBe(false);
    expect(failedHook.error).toContain('simulated budget lock failure');
    expect(fs.existsSync(path.join(f.startsDir, `${tA}.json`))).toBe(true);
    expect(fs.existsSync(path.join(f.startsDir, `${tA}.aborting.json`))).toBe(false);
    expect(fs.existsSync(f.reviewLog) ? fs.readFileSync(f.reviewLog, 'utf8') : '').toBe(auditBeforeFail);

    // Retry via CLI completes cleanly (resumed=false since failed attempt wrote no audit row) and promotes sibling token tB
    const retryAb = f.runBin(REVIEW_LOG, ['--abort-start', tA, '--reason', 'retry after hook failure']);
    expect(retryAb.code, retryAb.err).toBe(0);
    expect(retryAb.out).toContain('resumed=false');
    const multiAfter = JSON.parse(fs.readFileSync(ledgerFile, 'utf8')).reservations.find((r: any) => r.id === res2Id);
    expect(multiAfter.state).toBe('consumed');
    expect(multiAfter.token).toBe(tB);
    expect(multiAfter.starts).toHaveLength(1);

    // Settled reservation is untouched by abortReviewStart
    const markerPath = path.join(f.projDir, `${f.branch.replace(/[^a-zA-Z0-9._-]/g, '-')}-ship-budget.json`);
    const settled = f.runBin(SHIP_BUDGET, ['settle', '--run', runId, '--reservation', res2Id, '--reading', '100000']);
    expect(settled.code, settled.err).toBe(0);
    expect(abortReviewStart(markerPath, tB, f.env)).toBeUndefined();
    expect(JSON.parse(fs.readFileSync(ledgerFile, 'utf8')).reservations.find((r: any) => r.id === res2Id).state).toBe('settled');

    // Corrupt budget marker via CLI: refuses fail-closed with zero false abort-start audit row and live startFile
    {
      const f2 = makeFixture('feat/budget-corrupt-marker', 'empty');
      const tok = f2.startToken('review');
      const mPath = path.join(f2.projDir, `${f2.branch.replace(/[^a-zA-Z0-9._-]/g, '-')}-ship-budget.json`);
      fs.writeFileSync(mPath, '{corrupt');
      const res = f2.runBin(REVIEW_LOG, ['--abort-start', tok, '--reason', 'corrupt marker']);
      expect(res.code).toBe(1);
      expect(res.err).toContain('ABORT_START_REFUSED');
      expect(fs.existsSync(path.join(f2.startsDir, `${tok}.json`))).toBe(true);
      expect(fs.existsSync(f2.reviewLog)).toBe(false);
    }

    // Read-only checkpoint mirror dir: budget.json commits, mirror warns on stderr, startFile is cleanly unlinked (no split-brain)
    if (canRevokeWrites()) {
      const f3 = makeFixture('feat/budget-ro-ckpt', 'empty');
      const ckptRoot = path.join(f3.root, 'ckpt');
      fs.mkdirSync(ckptRoot, { recursive: true });
      const env3 = { ...f3.env, GSTACK_SHIP_BUDGET_CHECKPOINT_DIR: ckptRoot };
      const rec3 = path.join(f3.root, 'record3.md');
      fs.writeFileSync(rec3, '## Checks\n## Decisions\n## Reviews\n## Release\n## Documentation\n## Next steps\n');
      const st3 = f3.runBin(SHIP_BUDGET, ['start', '--record', rec3, '--mode', 'admit', '--token-cap', '50000000', '--reading', '100000'], { env: env3 });
      expect(st3.code, st3.err).toBe(0);
      const [, run3, led3] = /BUDGET_RUN: id=(\S+) ledger=(\S+)/.exec(st3.out)!;
      const chk3 = f3.runBin(SHIP_BUDGET, ['check', '--run', run3!, '--step', '9', '--next', 'dispatch:specialist', '--reading', '100000'], { env: env3 });
      const res3Id = /RESERVATION_ID: (\S+)/.exec(chk3.out)![1]!;
      const s3 = f3.runBin(REVIEW_LOG, ['--start', 'review', '--reservation', res3Id], { env: env3 });
      expect(s3.code, s3.err).toBe(0);
      const tok3 = s3.out.trim().split('\n')[0]!;
      const runCkptDir = path.join(ckptRoot, run3!);
      fs.chmodSync(runCkptDir, 0o500);
      try {
        const ab3 = f3.runBin(REVIEW_LOG, ['--abort-start', tok3, '--reason', 'ro checkpoint'], { env: env3 });
        expect(ab3.code, ab3.err).toBe(0);
        expect(ab3.err).toContain('checkpoint mirror warning');
        expect(fs.existsSync(path.join(f3.startsDir, `${tok3}.json`))).toBe(false);
        expect(JSON.parse(fs.readFileSync(led3!, 'utf8')).reservations.find((r: any) => r.id === res3Id).state).toBe('open');
      } finally {
        fs.chmodSync(runCkptDir, 0o700);
      }
    }

    // Read-only .review-starts dir (chmod 0o500): atomic rename claim fails BEFORE budget revert or audit row
    if (canRevokeWrites()) {
      const f4 = makeFixture('feat/budget-ro-starts', 'empty');
      const rec4 = path.join(f4.root, 'record4.md');
      fs.writeFileSync(rec4, '## Checks\n## Decisions\n## Reviews\n## Release\n## Documentation\n## Next steps\n');
      const st4 = f4.runBin(SHIP_BUDGET, ['start', '--record', rec4, '--mode', 'admit', '--token-cap', '50000000', '--reading', '100000']);
      const [, run4, led4] = /BUDGET_RUN: id=(\S+) ledger=(\S+)/.exec(st4.out)!;
      const chk4 = f4.runBin(SHIP_BUDGET, ['check', '--run', run4!, '--step', '9', '--next', 'dispatch:specialist', '--reading', '100000']);
      const res4Id = /RESERVATION_ID: (\S+)/.exec(chk4.out)![1]!;
      const s4 = f4.runBin(REVIEW_LOG, ['--start', 'review', '--reservation', res4Id]);
      const tok4 = s4.out.trim().split('\n')[0]!;
      fs.chmodSync(f4.startsDir, 0o500);
      try {
        const ab4 = f4.runBin(REVIEW_LOG, ['--abort-start', tok4, '--reason', 'ro starts dir']);
        expect(ab4.code).toBe(1);
        expect(ab4.err).toContain('ABORT_START_REFUSED');
        expect(JSON.parse(fs.readFileSync(led4!, 'utf8')).reservations.find((r: any) => r.id === res4Id).state).toBe('consumed');
        expect(fs.existsSync(f4.reviewLog)).toBe(false);
      } finally {
        fs.chmodSync(f4.startsDir, 0o700);
      }
    }

    // Crash leaving .aborting.json claim file: still flagged by readUnconsumedStarts, and retry completes cleanly
    {
      const f5 = makeFixture('feat/claim-crash-resume', 'empty');
      const tok5 = f5.startToken('review');
      fs.renameSync(path.join(f5.startsDir, `${tok5}.json`), path.join(f5.startsDir, `${tok5}.aborting.json`));
      const summary = readBranchRoundSummary(f5.repo, f5.env);
      expect(summary?.unconsumed_starts.map(s => s.token)).toEqual([tok5]);
      const planGate = evaluateDispatchGate(f5.repo, f5.env, { kind: 'plan', pass: 0, last: 'none' });
      expect(planGate?.allowed).toBe(false);
      expect(planGate?.reason).toContain('AMBIGUOUS_REVIEW_START');
      const ab5 = f5.runBin(REVIEW_LOG, ['--abort-start', tok5, '--reason', 'resume claim']);
      expect(ab5.code, ab5.err).toBe(0);
      expect(ab5.out).toContain('resumed=true');
      expect(fs.existsSync(path.join(f5.startsDir, `${tok5}.aborting.json`))).toBe(false);
      expect(readBranchRoundSummary(f5.repo, f5.env)?.unconsumed_starts).toEqual([]);
    }
  }, 30_000);

  test('16. working-tree fingerprint fails closed on untracked file even when gstack-wtree fails, and stays symmetric on read-only .git/objects', () => {
    if (!canRevokeWrites()) return;
    const chmodTree = (dir: string, dirMode: number, fileMode: number) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          chmodTree(full, dirMode, fileMode);
          fs.chmodSync(full, dirMode);
        } else {
          fs.chmodSync(full, fileMode);
        }
      }
      fs.chmodSync(dir, dirMode);
    };
    {
      const f = makeFixture('feat/ro-untracked', 'empty');
      const tok = f.startToken('review');
      fs.writeFileSync(path.join(f.repo, 'new-untracked.ts'), 'export const leak = 1;\n');
      const roTmp = path.join(f.root, 'ro-tmp');
      fs.mkdirSync(roTmp, { mode: 0o500 });
      const gitObjs = path.join(f.repo, '.git', 'objects');
      try {
        chmodTree(gitObjs, 0o555, 0o444);
        const res = abortZeroReaderReviewStart(f.repo, { ...f.env, TMPDIR: roTmp }, { token: tok });
        expect(res.ok).toBe(false);
        expect(res.error).toContain('ABORT_START_REFUSED');
        expect(fs.existsSync(path.join(f.startsDir, `${tok}.json`))).toBe(true);
      } finally {
        chmodTree(gitObjs, 0o755, 0o644);
        fs.chmodSync(roTmp, 0o700);
      }
    }
    {
      const f = makeFixture('feat/ro-dirty-symmetric', 'empty');
      fs.writeFileSync(path.join(f.repo, 'app.ts'), 'export const v = 99;\n');
      const gitObjs = path.join(f.repo, '.git', 'objects');
      try {
        chmodTree(gitObjs, 0o555, 0o444);
        const tok = f.startToken('review');
        const res = f.runBin(REVIEW_LOG, ['--abort-start', tok, '--reason', 'read-only git objects symmetric']);
        expect(res.code, res.err).toBe(0);
        expect(fs.existsSync(path.join(f.startsDir, `${tok}.json`))).toBe(false);
      } finally {
        chmodTree(gitObjs, 0o755, 0o644);
      }
    }
  }, 30_000);

  test('17. prior Pass-1 fix-completion row (review_binding.state=changed, timestamp < token.started_at) does not block aborting a later zero-reader orphan start', () => {
    // 1. Live CLI end-to-end: Pass-1 starts on c3, fixes commit c4, logs state="changed" row on c4;
    //    later orphan start on c4 aborts cleanly and clears AMBIGUOUS_REVIEW_START.
    {
      const f = makeFixture('feat/prior-changed-same-head', 'empty');
      const pass1Tok = f.startToken('review');
      const c4 = f.commit(4, 'pass-1 fixes');
      const fin = f.runBin(REVIEW_LOG, [
        '--finish', pass1Tok,
        JSON.stringify({
          skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', status: 'clean',
          issues_found: 0, critical: 0, informational: 0,
          completed: true, converged: false, commit: c4.head.slice(0, 7),
        }),
      ]);
      expect(fin.code, fin.err).toBe(0);
      const loggedRows = fs.readFileSync(f.reviewLog, 'utf8').trim().split('\n').map(l => JSON.parse(l));
      expect(loggedRows).toHaveLength(1);
      expect(loggedRows[0].commit_full).toBe(c4.head);
      expect(loggedRows[0].review_binding).toMatchObject({
        state: 'changed',
        start_wtree: f.c3.tree,
        end_wtree: c4.tree,
      });

      // Take a later zero-reader orphan start token on c4 (ensure strictly later ms than logged row).
      const orphanTok = f.startToken('review');
      const sf = path.join(f.startsDir, `${orphanTok}.json`);
      const sd = JSON.parse(fs.readFileSync(sf, 'utf8'));
      if (Date.parse(sd.started_at) <= Date.parse(loggedRows[0].timestamp)) {
        sd.started_at = new Date(Date.parse(loggedRows[0].timestamp) + 2_000).toISOString();
        fs.writeFileSync(sf, JSON.stringify(sd));
      }

      const blockedGate = evaluateDispatchGate(f.repo, f.env, { kind: 'plan', pass: 1, last: 'full' });
      expect(blockedGate?.allowed).toBe(false);
      expect(blockedGate?.reason).toContain('AMBIGUOUS_REVIEW_START');

      const ab = f.runBin(REVIEW_LOG, ['--abort-start', orphanTok, '--reason', 'orphan after prior changed row']);
      expect(ab.code, ab.err).toBe(0);
      expect(ab.out).toContain(`REVIEW_START_ABORTED: token=${orphanTok}`);
      expect(ab.out).toContain('readers=0');
      expect(fs.existsSync(sf)).toBe(false);

      const summaryAfter = readBranchRoundSummary(f.repo, f.env);
      expect(summaryAfter?.unconsumed_starts).toEqual([]);
      const unblockedGate = evaluateDispatchGate(f.repo, f.env, { kind: 'plan', pass: 1, last: 'full' });
      expect(unblockedGate?.allowed).toBe(true);
    }

    // 2. Advancing to later commit c5 after a prior changed row + orphan start on c4 neither deadlocks
    //    plan/dispatch on c5 nor blocks explicit --abort-start of the c4 orphan from c5.
    {
      const f = makeFixture('feat/prior-changed-later-head', 'empty');
      const pass1Tok = f.startToken('review');
      const c4 = f.commit(4, 'pass-1 fixes');
      const fin = f.runBin(REVIEW_LOG, [
        '--finish', pass1Tok,
        JSON.stringify({
          skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', status: 'clean',
          issues_found: 0, critical: 0, informational: 0,
          completed: true, converged: false, commit: c4.head.slice(0, 7),
        }),
      ]);
      expect(fin.code, fin.err).toBe(0);
      const loggedRow = JSON.parse(fs.readFileSync(f.reviewLog, 'utf8').trim());

      const orphanTok = f.startToken('review');
      const sf = path.join(f.startsDir, `${orphanTok}.json`);
      const sd = JSON.parse(fs.readFileSync(sf, 'utf8'));
      if (Date.parse(sd.started_at) <= Date.parse(loggedRow.timestamp)) {
        sd.started_at = new Date(Date.parse(loggedRow.timestamp) + 2_000).toISOString();
        fs.writeFileSync(sf, JSON.stringify(sd));
      }

      f.commit(5, 'follow-up commit');

      const summaryOnC5 = readBranchRoundSummary(f.repo, f.env);
      expect(summaryOnC5?.unconsumed_starts).toEqual([]);
      const gateOnC5 = evaluateDispatchGate(f.repo, f.env, { kind: 'plan', pass: 1, last: 'full' });
      expect(gateOnC5?.allowed).toBe(true);

      const abOnC5 = f.runBin(REVIEW_LOG, ['--abort-start', orphanTok, '--reason', 'stale ancestor orphan after prior changed row']);
      expect(abOnC5.code, abOnC5.err).toBe(0);
      expect(abOnC5.out).toContain(`aborted_head=${c4.head.slice(0, 12)}`);
      expect(fs.existsSync(sf)).toBe(false);
    }

    // 3. Explicit numeric timezone offset strictly earlier than token.started_at also succeeds.
    {
      const f = makeFixture('feat/prior-changed-tz', 'empty');
      const tok = f.startToken('review');
      const sf = path.join(f.startsDir, `${tok}.json`);
      const sd = JSON.parse(fs.readFileSync(sf, 'utf8'));
      sd.started_at = '2026-12-21T05:35:00.000Z';
      fs.writeFileSync(sf, JSON.stringify(sd));
      fs.writeFileSync(f.reviewLog, JSON.stringify({
        skill: 'review', via: 'ship', status: 'clean', completed: true, converged: false,
        timestamp: '2026-12-20T21:32:52-08:00',
        commit: f.c3.head.slice(0, 7), commit_full: f.c3.head, tree: f.c3.tree,
        review_binding: {
          state: 'changed',
          start_wtree: f.c2.tree,
          end_wtree: f.c3.tree,
          started_at: '2026-12-20T21:20:00-08:00',
        },
      }) + '\n');
      const res = abortZeroReaderReviewStart(f.repo, f.env, { token: tok, reason: 'tz offset prior changed' });
      expect(res.ok, res.error).toBe(true);
      expect(fs.existsSync(sf)).toBe(false);
    }
  }, 45_000);

  test('18. fail-closed negative controls: same/later/malformed timestamps, non-changed bindings, matching start_wtree/token, and unpinned rows refuse with ABORT_START_REFUSED', () => {
    const tokenStartedAt = '2026-12-21T05:35:00.000Z';
    const cases: Array<{ name: string; buildRow: (f: Fixture, tok: string) => Record<string, unknown>; tokenStartedOverride?: string }> = [
      {
        name: 'equal timestamp (Z)',
        buildRow: f => ({
          skill: 'review', via: 'ship', status: 'clean', completed: true, converged: false,
          timestamp: tokenStartedAt, commit: f.c3.head.slice(0, 7), commit_full: f.c3.head, tree: f.c3.tree,
          review_binding: { state: 'changed', start_wtree: f.c2.tree, end_wtree: f.c3.tree, started_at: '2026-12-21T05:20:00.000Z' },
        }),
      },
      {
        name: 'equal timestamp via numeric offset (-08:00)',
        buildRow: f => ({
          skill: 'review', via: 'ship', status: 'clean', completed: true, converged: false,
          timestamp: '2026-12-20T21:35:00-08:00', commit: f.c3.head.slice(0, 7), commit_full: f.c3.head, tree: f.c3.tree,
          review_binding: { state: 'changed', start_wtree: f.c2.tree, end_wtree: f.c3.tree, started_at: '2026-12-20T21:20:00-08:00' },
        }),
      },
      {
        name: 'later timestamp after token.started_at',
        buildRow: f => ({
          skill: 'review', via: 'ship', status: 'clean', completed: true, converged: false,
          timestamp: '2026-12-21T05:35:01.000Z', commit: f.c3.head.slice(0, 7), commit_full: f.c3.head, tree: f.c3.tree,
          review_binding: { state: 'changed', start_wtree: f.c2.tree, end_wtree: f.c3.tree, started_at: '2026-12-21T05:20:00.000Z' },
        }),
      },
      {
        name: 'review_binding.started_at at/after token.started_at with backdated row.timestamp',
        buildRow: f => ({
          skill: 'review', via: 'ship', status: 'clean', completed: true, converged: false,
          timestamp: '2026-12-21T05:30:00.000Z', commit: f.c3.head.slice(0, 7), commit_full: f.c3.head, tree: f.c3.tree,
          review_binding: { state: 'changed', start_wtree: f.c2.tree, end_wtree: f.c3.tree, started_at: '2026-12-21T05:35:00.000Z' },
        }),
      },
      {
        name: 'inverted timestamps (row.timestamp < review_binding.started_at < token.started_at)',
        buildRow: f => ({
          skill: 'review', via: 'ship', status: 'clean', completed: true, converged: false,
          timestamp: '2026-12-21T05:19:00.000Z', commit: f.c3.head.slice(0, 7), commit_full: f.c3.head, tree: f.c3.tree,
          review_binding: { state: 'changed', start_wtree: f.c2.tree, end_wtree: f.c3.tree, started_at: '2026-12-21T05:20:00.000Z' },
        }),
      },
      {
        name: 'missing row.timestamp',
        buildRow: f => ({
          skill: 'review', via: 'ship', status: 'clean', completed: true, converged: false,
          commit: f.c3.head.slice(0, 7), commit_full: f.c3.head, tree: f.c3.tree,
          review_binding: { state: 'changed', start_wtree: f.c2.tree, end_wtree: f.c3.tree, started_at: '2026-12-21T05:20:00.000Z' },
        }),
      },
      {
        name: 'unparseable row.timestamp',
        buildRow: f => ({
          skill: 'review', via: 'ship', status: 'clean', completed: true, converged: false,
          timestamp: 'not-a-timestamp', commit: f.c3.head.slice(0, 7), commit_full: f.c3.head, tree: f.c3.tree,
          review_binding: { state: 'changed', start_wtree: f.c2.tree, end_wtree: f.c3.tree, started_at: '2026-12-21T05:20:00.000Z' },
        }),
      },
      {
        name: 'timezone-less row.timestamp',
        buildRow: f => ({
          skill: 'review', via: 'ship', status: 'clean', completed: true, converged: false,
          timestamp: '2026-12-21T05:32:52', commit: f.c3.head.slice(0, 7), commit_full: f.c3.head, tree: f.c3.tree,
          review_binding: { state: 'changed', start_wtree: f.c2.tree, end_wtree: f.c3.tree, started_at: '2026-12-21T05:20:00.000Z' },
        }),
      },
      {
        name: 'calendar-rollover row.timestamp (Feb 31)',
        buildRow: f => ({
          skill: 'review', via: 'ship', status: 'clean', completed: true, converged: false,
          timestamp: '2026-02-31T05:32:52Z', commit: f.c3.head.slice(0, 7), commit_full: f.c3.head, tree: f.c3.tree,
          review_binding: { state: 'changed', start_wtree: f.c2.tree, end_wtree: f.c3.tree, started_at: '2026-02-20T05:20:00Z' },
        }),
      },
      {
        name: 'missing review_binding.started_at',
        buildRow: f => ({
          skill: 'review', via: 'ship', status: 'clean', completed: true, converged: false,
          timestamp: '2026-12-21T05:32:52.000Z', commit: f.c3.head.slice(0, 7), commit_full: f.c3.head, tree: f.c3.tree,
          review_binding: { state: 'changed', start_wtree: f.c2.tree, end_wtree: f.c3.tree },
        }),
      },
      {
        name: 'unparseable review_binding.started_at',
        buildRow: f => ({
          skill: 'review', via: 'ship', status: 'clean', completed: true, converged: false,
          timestamp: '2026-12-21T05:32:52.000Z', commit: f.c3.head.slice(0, 7), commit_full: f.c3.head, tree: f.c3.tree,
          review_binding: { state: 'changed', start_wtree: f.c2.tree, end_wtree: f.c3.tree, started_at: 'garbage' },
        }),
      },
      {
        name: 'malformed token.started_at',
        tokenStartedOverride: 'not-an-iso-timestamp',
        buildRow: f => ({
          skill: 'review', via: 'ship', status: 'clean', completed: true, converged: false,
          timestamp: '2026-12-21T05:32:52.000Z', commit: f.c3.head.slice(0, 7), commit_full: f.c3.head, tree: f.c3.tree,
          review_binding: { state: 'changed', start_wtree: f.c2.tree, end_wtree: f.c3.tree, started_at: '2026-12-21T05:20:00.000Z' },
        }),
      },
      {
        name: 'review_binding.state === verified (prior timestamp still refuses)',
        buildRow: f => ({
          skill: 'review', via: 'ship', status: 'clean', completed: true, converged: true,
          timestamp: '2026-12-21T05:32:52.000Z', commit: f.c3.head.slice(0, 7), commit_full: f.c3.head, tree: f.c3.tree,
          review_binding: { state: 'verified', start_wtree: f.c3.tree, end_wtree: f.c3.tree, started_at: '2026-12-21T05:20:00.000Z' },
        }),
      },
      {
        name: 'review_binding.state === incomplete (prior timestamp still refuses)',
        buildRow: f => ({
          skill: 'review', via: 'ship', status: 'issues_found', completed: true, converged: false,
          timestamp: '2026-12-21T05:32:52.000Z', commit: f.c3.head.slice(0, 7), commit_full: f.c3.head, tree: f.c3.tree,
          review_binding: { state: 'incomplete', start_wtree: f.c3.tree, end_wtree: f.c3.tree, started_at: '2026-12-21T05:20:00.000Z' },
        }),
      },
      {
        name: 'changed row whose start_wtree matches HEAD tree',
        buildRow: f => ({
          skill: 'review', via: 'ship', status: 'clean', completed: true, converged: false,
          timestamp: '2026-12-21T05:32:52.000Z', commit: f.c3.head.slice(0, 7), commit_full: f.c3.head, tree: f.c3.tree,
          review_binding: { state: 'changed', start_wtree: f.c3.tree, end_wtree: f.c2.tree, started_at: '2026-12-21T05:20:00.000Z' },
        }),
      },
      {
        name: 'changed row with start_wtree === end_wtree (invalid changed binding)',
        buildRow: f => ({
          skill: 'review', via: 'ship', status: 'clean', completed: true, converged: false,
          timestamp: '2026-12-21T05:32:52.000Z', commit: f.c3.head.slice(0, 7), commit_full: f.c3.head, tree: f.c3.tree,
          review_binding: { state: 'changed', start_wtree: f.c2.tree, end_wtree: f.c2.tree, started_at: '2026-12-21T05:20:00.000Z' },
        }),
      },
      {
        name: 'changed row with missing start_wtree',
        buildRow: f => ({
          skill: 'review', via: 'ship', status: 'clean', completed: true, converged: false,
          timestamp: '2026-12-21T05:32:52.000Z', commit: f.c3.head.slice(0, 7), commit_full: f.c3.head, tree: f.c3.tree,
          review_binding: { state: 'changed', end_wtree: f.c3.tree, started_at: '2026-12-21T05:20:00.000Z' },
        }),
      },
      {
        name: 'changed row with malformed start_wtree',
        buildRow: f => ({
          skill: 'review', via: 'ship', status: 'clean', completed: true, converged: false,
          timestamp: '2026-12-21T05:32:52.000Z', commit: f.c3.head.slice(0, 7), commit_full: f.c3.head, tree: f.c3.tree,
          review_binding: { state: 'changed', start_wtree: 'not-a-sha', end_wtree: f.c3.tree, started_at: '2026-12-21T05:20:00.000Z' },
        }),
      },
      {
        name: 'changed row citing matching review_token',
        buildRow: (f, tok) => ({
          skill: 'review', via: 'ship', status: 'clean', completed: true, converged: false,
          review_token: tok,
          timestamp: '2026-12-21T05:32:52.000Z', commit: f.c3.head.slice(0, 7), commit_full: f.c3.head, tree: f.c3.tree,
          review_binding: { state: 'changed', start_wtree: f.c2.tree, end_wtree: f.c3.tree, started_at: '2026-12-21T05:20:00.000Z' },
        }),
      },
      {
        name: 'changed row citing matching review_binding.start_token',
        buildRow: (f, tok) => ({
          skill: 'review', via: 'ship', status: 'clean', completed: true, converged: false,
          timestamp: '2026-12-21T05:32:52.000Z', commit: f.c3.head.slice(0, 7), commit_full: f.c3.head, tree: f.c3.tree,
          review_binding: { state: 'changed', start_wtree: f.c2.tree, end_wtree: f.c3.tree, started_at: '2026-12-21T05:20:00.000Z', start_token: tok.toUpperCase() },
        }),
      },
      {
        name: 'unpinned changed row without commit_full/commit',
        buildRow: f => ({
          skill: 'review', via: 'ship', status: 'clean', completed: true, converged: false,
          timestamp: '2026-12-21T05:32:52.000Z', tree: f.c3.tree,
          review_binding: { state: 'changed', start_wtree: f.c2.tree, end_wtree: f.c3.tree, started_at: '2026-12-21T05:20:00.000Z' },
        }),
      },
      {
        name: 'changed row with mismatched tree on HEAD',
        buildRow: f => ({
          skill: 'review', via: 'ship', status: 'clean', completed: true, converged: false,
          timestamp: '2026-12-21T05:32:52.000Z', commit: f.c3.head.slice(0, 7), commit_full: f.c3.head, tree: f.c1.tree,
          review_binding: { state: 'changed', start_wtree: f.c2.tree, end_wtree: f.c3.tree, started_at: '2026-12-21T05:20:00.000Z' },
        }),
      },
    ];

    const f = makeFixture('feat/prior-changed-negatives', 'empty');
    const tok = f.startToken('review');
    const sf = path.join(f.startsDir, `${tok}.json`);
    const baseStart = JSON.parse(fs.readFileSync(sf, 'utf8'));

    for (const tc of cases) {
      fs.writeFileSync(sf, JSON.stringify({ ...baseStart, started_at: tc.tokenStartedOverride ?? tokenStartedAt }));
      fs.writeFileSync(f.reviewLog, JSON.stringify(tc.buildRow(f, tok)) + '\n');
      const res = abortZeroReaderReviewStart(f.repo, f.env, { token: tok, reason: tc.name });
      expect(res.ok, tc.name).toBe(false);
      expect(res.error, tc.name).toContain('ABORT_START_REFUSED:');
      expect(fs.existsSync(sf), tc.name).toBe(true);
    }

    // Mixed review log: a valid prior changed row followed by a real verified row on HEAD MUST still refuse.
    {
      fs.writeFileSync(sf, JSON.stringify({ ...baseStart, started_at: tokenStartedAt }));
      const priorChanged = {
        skill: 'review', via: 'ship', status: 'clean', completed: true, converged: false,
        timestamp: '2026-12-21T05:32:52.000Z', commit: f.c3.head.slice(0, 7), commit_full: f.c3.head, tree: f.c3.tree,
        review_binding: { state: 'changed', start_wtree: f.c2.tree, end_wtree: f.c3.tree, started_at: '2026-12-21T05:20:00.000Z' },
      };
      const verifiedRow = {
        skill: 'review', via: 'ship', status: 'clean', completed: true, converged: true,
        timestamp: '2026-12-21T05:33:10.000Z', commit: f.c3.head.slice(0, 7), commit_full: f.c3.head, tree: f.c3.tree,
        review_binding: { state: 'verified', start_wtree: f.c3.tree, end_wtree: f.c3.tree, started_at: '2026-12-21T05:33:00.000Z' },
      };
      fs.writeFileSync(f.reviewLog, JSON.stringify(priorChanged) + '\n' + JSON.stringify(verifiedRow) + '\n');
      const mixedRes = abortZeroReaderReviewStart(f.repo, f.env, { token: tok, reason: 'mixed log should refuse' });
      expect(mixedRes.ok).toBe(false);
      expect(mixedRes.error).toContain('ABORT_START_REFUSED:');
      expect(fs.existsSync(sf)).toBe(true);
    }

    // Cross-commit negative control: a review that started on c3.tree and finished as state="changed" on c4
    // at/after tok.started_at MUST refuse aborting tok from c4 and keep tok unconsumed on c4.
    {
      const f2 = makeFixture('feat/cross-commit-start-wtree', 'empty');
      const tokC3 = f2.startToken('review');
      const sfC3 = path.join(f2.startsDir, `${tokC3}.json`);
      const sdC3 = JSON.parse(fs.readFileSync(sfC3, 'utf8'));
      sdC3.started_at = tokenStartedAt;
      fs.writeFileSync(sfC3, JSON.stringify(sdC3));

      const c4 = f2.commit(4, 'moved after c3 review');
      fs.writeFileSync(f2.reviewLog, JSON.stringify({
        skill: 'review', via: 'ship', status: 'clean', completed: true, converged: false,
        timestamp: '2026-12-21T05:36:00.000Z',
        commit: c4.head.slice(0, 7), commit_full: c4.head, tree: c4.tree,
        review_binding: { state: 'changed', start_wtree: f2.c3.tree, end_wtree: c4.tree, started_at: '2026-12-21T05:35:10.000Z' },
      }) + '\n');

      const summaryC4 = readBranchRoundSummary(f2.repo, f2.env);
      expect(summaryC4?.unconsumed_starts.map(s => s.token)).toEqual([tokC3]);
      const resC4 = abortZeroReaderReviewStart(f2.repo, f2.env, { token: tokC3, reason: 'should refuse cross-commit start_wtree' });
      expect(resC4.ok).toBe(false);
      expect(resC4.error).toContain('ABORT_START_REFUSED:');
      expect(fs.existsSync(sfC3)).toBe(true);
    }
  }, 45_000);

  test('19. zero-reader adversarial-review start token aborts cleanly (same-HEAD after prior changed row, after closed Step-9 round, and on superseded ancestor HEAD)', () => {
    // (a) Same-HEAD premature review + adversarial-review tokens after a prior changed fix-completion row
    //     both abort cleanly, preserve durable audit rows, and unblock read_only_review.
    {
      const f = makeFixture('feat/adv-same-head', 'two-clean');
      const auth = f.runBin(APPROVALS, [
        'add', '--ask', `read_only ${f.c3.head}`,
        '--scope', `read_only_review ${f.c3.head}`,
        '--words', `Approved read-only at ${f.c3.head}`,
        '--by', 'Maintainer',
      ]);
      expect(auth.code, auth.err).toBe(0);

      fs.writeFileSync(f.reviewLog, JSON.stringify({
        skill: 'review', via: 'ship', pass: 2, status: 'clean', completed: true, converged: false,
        timestamp: '2026-12-21T17:40:00.000Z',
        commit: f.c3.head.slice(0, 7), commit_full: f.c3.head, tree: f.c3.tree,
        review_binding: { state: 'changed', start_wtree: f.c2.tree, end_wtree: f.c3.tree, started_at: '2026-12-21T17:30:00.000Z' },
      }) + '\n');

      const revTok = f.startToken('review');
      const advTok = f.startToken('adversarial-review');
      for (const tok of [revTok, advTok]) {
        const sf = path.join(f.startsDir, `${tok}.json`);
        const sd = JSON.parse(fs.readFileSync(sf, 'utf8'));
        sd.started_at = '2026-12-21T17:50:02.000Z';
        fs.writeFileSync(sf, JSON.stringify(sd));
      }

      const blockedBoth = evaluateDispatchGate(f.repo, f.env, { kind: 'plan', nextStep: 'full', readOnly: true, pass: 2, last: 'full' });
      expect(blockedBoth?.allowed).toBe(false);
      expect(blockedBoth?.lines.join('\n')).toContain('AMBIGUOUS_REVIEW_START');

      const abRev = f.runBin(REVIEW_LOG, ['--abort-start', revTok, '--reason', 'premature review start']);
      expect(abRev.code, abRev.err).toBe(0);
      expect(abRev.out).toContain(`REVIEW_START_ABORTED: token=${revTok}`);

      // Still blocked while adversarial-review token remains unconsumed on HEAD
      const stillBlocked = evaluateDispatchGate(f.repo, f.env, { kind: 'plan', nextStep: 'full', readOnly: true, pass: 2, last: 'full' });
      expect(stillBlocked?.allowed).toBe(false);
      expect(stillBlocked?.lines.join('\n')).toContain('AMBIGUOUS_REVIEW_START');

      const abAdv = f.runBin(REVIEW_LOG, ['--abort-start', advTok, '--reason', 'premature adversarial-review start']);
      expect(abAdv.code, abAdv.err).toBe(0);
      expect(abAdv.out).toContain(`REVIEW_START_ABORTED: token=${advTok} skill=adversarial-review`);
      expect(abAdv.out).toContain('readers=0');
      expect(fs.existsSync(path.join(f.startsDir, `${advTok}.json`))).toBe(false);

      const logRows = fs.readFileSync(f.reviewLog, 'utf8').trim().split('\n').map(l => JSON.parse(l));
      const advAudit = logRows.find((r: any) => r.aborted_token === advTok);
      expect(advAudit).toMatchObject({
        event: 'abort-start',
        skill: 'review-start-abort',
        aborted_skill: 'adversarial-review',
        status: 'aborted',
        via: 'abort-start',
        readers_dispatched: 0,
      });

      const unblocked = evaluateDispatchGate(f.repo, f.env, { kind: 'plan', nextStep: 'full', readOnly: true, pass: 2, last: 'full' });
      expect(unblocked?.allowed).toBe(true);
      expect(unblocked?.mode).toBe('read-only-verify');
    }

    // (b) Same-HEAD zero-reader adversarial-review start taken after a closed Step-9 review round
    //     (zero voices readers dispatched) aborts cleanly and clears AMBIGUOUS_REVIEW_START.
    {
      const f = makeFixture('feat/adv-after-step9', 'empty');
      const consumedStep9Tok = 'aaaaaaaa-1111-4111-8111-111111111111';
      const p1Dir = makePassDir(
        f.root,
        'out-step9-closed',
        {
          pass: 'p1',
          bound_head: f.c3.head,
          bound_tree: f.c3.tree,
          log_starts: { 'pass:review': consumedStep9Tok },
          sweeps: {
            specialists: { attempt: 1, start: { at: '2026-12-21T16:01:00.000Z' }, end: { at: '2026-12-21T16:05:00.000Z', verdict: 'clean', found: [] } },
          },
          readers: [
            { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'collected', state_at: '2026-12-21T16:04:00.000Z' },
            { reader: 'adversarial-native', role: 'adversarial-native', stage: 'voices', state: 'planned' },
          ],
        },
        [
          { event: 'rendered', reader: 'specialist-batched', at: '2026-12-21T16:00:30.000Z' },
          { event: 'output', reader: 'specialist-batched', at: '2026-12-21T16:04:00.000Z' },
          { event: 'judge', ok: true, at: '2026-12-21T16:05:30.000Z' },
        ],
      );
      f.writeLedger({
        v: 1, branch: f.branch, slug: f.slug, updated_at: '2026-12-21T16:06:00.000Z',
        rounds: [{
          id: 'r1', round_kind: 'full', source: 'dispatch', pass_id: 'p1',
          out: p1Dir, ledger: path.join(p1Dir, 'review-ledger.jsonl'), merged: path.join(p1Dir, 'merged.jsonl'),
          head: f.c3.head, tree: f.c3.tree, wtree: f.c3.tree,
          started_at: '2026-12-21T16:00:00.000Z', completed_at: '2026-12-21T16:06:00.000Z',
          status: 'clean', blocking_open: [], evidence_paths: [],
        }],
        stops: [],
      });
      fs.writeFileSync(f.reviewLog, JSON.stringify({
        skill: 'review', via: 'ship', pass: 1, status: 'clean', completed: true, converged: true,
        timestamp: '2026-12-21T16:06:00.000Z',
        commit: f.c3.head.slice(0, 7), commit_full: f.c3.head, tree: f.c3.tree,
        review_binding: { state: 'verified', start_wtree: f.c3.tree, end_wtree: f.c3.tree, started_at: '2026-12-21T16:00:10.000Z' },
      }) + '\n');

      const advTok = f.startToken('adversarial-review');
      const sf = path.join(f.startsDir, `${advTok}.json`);
      const sd = JSON.parse(fs.readFileSync(sf, 'utf8'));
      sd.started_at = '2026-12-21T16:10:00.000Z';
      fs.writeFileSync(sf, JSON.stringify(sd));

      const ab = f.runBin(REVIEW_LOG, ['--abort-start', advTok, '--reason', 'early voices start before pass --voices']);
      expect(ab.code, ab.err).toBe(0);
      expect(ab.out).toContain(`REVIEW_START_ABORTED: token=${advTok} skill=adversarial-review`);
      expect(fs.existsSync(sf)).toBe(false);
    }

    // (c) Superseded ancestor-HEAD zero-reader adversarial-review token clears AMBIGUOUS_REVIEW_START on clean c4 and aborts cleanly.
    {
      const f = makeFixture('feat/adv-prior-head', 'empty');
      const advTok = f.startToken('adversarial-review');
      f.commit(4, 'tree-changing follow-up');
      expect(readBranchRoundSummary(f.repo, f.env)?.unconsumed_starts).toEqual([]);
      const ab = f.runBin(REVIEW_LOG, ['--abort-start', advTok, '--reason', 'superseded ancestor adversarial-review start']);
      expect(ab.code, ab.err).toBe(0);
      expect(ab.out).toContain(`aborted_head=${f.c3.head.slice(0, 12)}`);
      expect(fs.existsSync(path.join(f.startsDir, `${advTok}.json`))).toBe(false);
    }
  }, 45_000);

  test('20. dead superseded-tree start token with separate closed pass-manifest on ancestor HEAD aborts cleanly and unblocks descendant read_only_review', () => {
    // (a) Ancestor pass closed with sweeps + judge ok strictly before dead token started,
    //     followed by a separate consumed verified retry row on the ancestor commit, then clean descendant c4 with read_only_review approval.
    {
      const f = makeFixture('feat/dead-superseded-closed-manifest', 'two-clean');
      const p4Dir = makePassDir(
        f.root,
        'p4',
        {
          pass: 'p4',
          bound_head: f.c3.head,
          bound_tree: f.c3.tree,
          before: { tokens: 12000, credits: 1.5 },
          sweeps: {
            specialists: { attempt: 1, start: { at: '2026-12-21T17:36:00.000Z' }, end: { at: '2026-12-21T17:44:20.000Z', verdict: 'clean', found: [] } },
            voices: { attempt: 1, start: { at: '2026-12-21T17:36:05.000Z' }, end: { at: '2026-12-21T17:44:21.000Z', verdict: 'clean', found: [] } },
          },
          readers: [
            { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'failed', state_at: '2026-12-21T17:41:59.000Z' },
            { reader: 'adversarial-native', role: 'adversarial-native', stage: 'voices', state: 'collected', state_at: '2026-12-21T17:42:24.000Z' },
            { reader: 'outside-voice', role: 'outside-voice', stage: 'voices', state: 'collected', state_at: '2026-12-21T17:42:25.000Z' },
            { reader: 'red-team', role: 'red-team', stage: 'red-team', state: 'planned' },
          ],
        },
        [
          { event: 'rendered', reader: 'specialist-batched', at: '2026-12-21T17:35:10.000Z' },
          { event: 'sent', reader: 'specialist-batched', at: '2026-12-21T17:35:20.000Z' },
          { event: 'output', reader: 'specialist-batched', at: '2026-12-21T17:42:24.000Z' },
          { event: 'fetch-sweep', stage: 'specialists', verdict: 'clean', at: '2026-12-21T17:44:20.000Z' },
          { event: 'output', reader: 'red-team', at: '2026-12-21T17:57:24.000Z' },
          { event: 'judge', ok: true, at: '2026-12-21T17:57:36.000Z' },
        ],
        '{"id":"specialist-batched#1","label":"INFORMATIONAL","raw":"note"}\n',
      );
      const ledger = JSON.parse(fs.readFileSync(f.ledgerPath, 'utf8'));
      ledger.rounds.push({
        id: 'r4', round_kind: 'full', source: 'dispatch', pass_id: 'p4',
        out: p4Dir, ledger: path.join(p4Dir, 'review-ledger.jsonl'), merged: path.join(p4Dir, 'merged.jsonl'),
        head: f.c3.head, tree: f.c3.tree, wtree: f.c3.tree,
        started_at: '2026-12-21T17:35:00.000Z', status: 'in_progress', blocking_open: [], evidence_paths: [],
      });
      f.writeLedger(ledger);

      const deadTok = f.startToken('review');
      const deadSf = path.join(f.startsDir, `${deadTok}.json`);
      const deadSd = JSON.parse(fs.readFileSync(deadSf, 'utf8'));
      deadSd.started_at = '2026-12-21T17:57:55.245Z';
      fs.writeFileSync(deadSf, JSON.stringify(deadSd));

      fs.writeFileSync(f.reviewLog, [
        JSON.stringify({
          skill: 'ship-review', status: 'clean', via: 'ship', pass: 4,
          timestamp: '2026-12-21T17:57:36.738Z', commit: f.c3.head.slice(0, 7), commit_full: f.c3.head, tree: f.c3.tree,
        }),
        JSON.stringify({
          skill: 'adversarial-review', status: 'clean', via: 'ship', pass: 4,
          timestamp: '2026-12-21T17:57:37.222Z', commit: f.c3.head.slice(0, 7), commit_full: f.c3.head, tree: f.c3.tree,
          review_binding: { state: 'uncaptured', end_wtree: f.c3.tree },
        }),
        JSON.stringify({
          skill: 'review', status: 'clean', via: 'ship', pass: 4, completed: true, converged: true,
          timestamp: '2026-12-21T17:58:20.551Z', commit: f.c3.head.slice(0, 7), commit_full: f.c3.head, tree: f.c3.tree,
          review_binding: { state: 'verified', start_wtree: f.c3.tree, end_wtree: f.c3.tree, started_at: '2026-12-21T17:58:20.100Z' },
        }),
        JSON.stringify({
          skill: 'adversarial-review', status: 'clean', via: 'ship', pass: 4, completed: true, converged: true,
          timestamp: '2026-12-21T17:58:20.800Z', commit: f.c3.head.slice(0, 7), commit_full: f.c3.head, tree: f.c3.tree,
          review_binding: { state: 'verified', start_wtree: f.c3.tree, end_wtree: f.c3.tree, started_at: '2026-12-21T17:58:20.600Z' },
        }),
      ].join('\n') + '\n');

      // Advance branch to clean descendant c4 with persisted read_only_review approval
      const c4 = f.commit(4, 'merge base and test fix');
      const auth = f.runBin(APPROVALS, [
        'add', '--ask', `read_only ${c4.head}`,
        '--scope', `read_only_review ${c4.head}`,
        '--words', `Approved read-only at ${c4.head}`,
        '--by', 'Maintainer',
      ]);
      expect(auth.code, auth.err).toBe(0);

      // Gate on c4 MUST NOT deadlock with AMBIGUOUS_REVIEW_START and MUST authorize read-only verification
      const gate = evaluateDispatchGate(f.repo, f.env, { kind: 'plan', nextStep: 'full', readOnly: true, pass: 4, last: 'full' });
      expect(gate?.allowed, gate?.reason).toBe(true);
      expect(gate?.mode).toBe('read-only-verify');

      // Explicit --abort-start on c4 cleanly aborts deadTok and appends audit record
      const ab = f.runBin(REVIEW_LOG, ['--abort-start', deadTok, '--reason', 'dead unused start token on superseded tree']);
      expect(ab.code, ab.err).toBe(0);
      expect(ab.out).toContain(`REVIEW_START_ABORTED: token=${deadTok}`);
      expect(ab.out).toContain(`aborted_head=${f.c3.head.slice(0, 12)}`);
      expect(fs.existsSync(deadSf)).toBe(false);
      const rowsAfter = fs.readFileSync(f.reviewLog, 'utf8').trim().split('\n').map(l => JSON.parse(l));
      expect(rowsAfter.some((r: any) => r.event === 'abort-start' && r.aborted_token === deadTok)).toBe(true);
    }

    // (b) Separate closed pass-manifest explicitly bound in log_starts to a DIFFERENT consumed token
    //     also allows aborting an unrelated dead superseded-tree start token.
    {
      const f = makeFixture('feat/dead-superseded-other-log-start', 'empty');
      const consumedOtherTok = 'bbbbbbbb-2222-4222-8222-222222222222';
      const deadTok = f.startToken('review');
      const deadSf = path.join(f.startsDir, `${deadTok}.json`);
      const deadSd = JSON.parse(fs.readFileSync(deadSf, 'utf8'));
      deadSd.started_at = '2026-12-21T17:50:00.000Z';
      fs.writeFileSync(deadSf, JSON.stringify(deadSd));

      const p1Dir = makePassDir(
        f.root,
        'p1-owned-by-other',
        {
          pass: 'p1',
          bound_head: f.c3.head,
          bound_tree: f.c3.tree,
          log_starts: { 'pass:review': consumedOtherTok },
          sweeps: {
            specialists: { attempt: 1, start: { at: '2026-12-21T17:51:00.000Z' }, end: { at: '2026-12-21T17:55:00.000Z', verdict: 'clean', found: [] } },
          },
          readers: [
            { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'collected', state_at: '2026-12-21T17:54:00.000Z' },
          ],
        },
        [
          { event: 'rendered', reader: 'specialist-batched', at: '2026-12-21T17:51:00.000Z' },
          { event: 'output', reader: 'specialist-batched', at: '2026-12-21T17:54:00.000Z' },
          { event: 'judge', ok: true, at: '2026-12-21T17:55:30.000Z' },
        ],
      );
      f.writeLedger({
        v: 1, branch: f.branch, slug: f.slug, updated_at: '2026-12-21T17:56:00.000Z',
        rounds: [{
          id: 'r1', round_kind: 'full', source: 'dispatch', pass_id: 'p1',
          out: p1Dir, ledger: path.join(p1Dir, 'review-ledger.jsonl'), merged: path.join(p1Dir, 'merged.jsonl'),
          head: f.c3.head, tree: f.c3.tree, wtree: f.c3.tree,
          started_at: '2026-12-21T17:50:30.000Z', completed_at: '2026-12-21T17:56:00.000Z',
          status: 'clean', blocking_open: [], evidence_paths: [],
        }],
        stops: [],
      });
      fs.writeFileSync(f.reviewLog, JSON.stringify({
        skill: 'review', status: 'clean', via: 'ship', pass: 1, completed: true, converged: true,
        timestamp: '2026-12-21T17:56:00.000Z', commit: f.c3.head.slice(0, 7), commit_full: f.c3.head, tree: f.c3.tree,
        review_binding: { state: 'verified', start_wtree: f.c3.tree, end_wtree: f.c3.tree, started_at: '2026-12-21T17:50:40.000Z' },
      }) + '\n');

      f.commit(4, 'descendant commit');
      expect(readBranchRoundSummary(f.repo, f.env)?.unconsumed_starts).toEqual([]);
      const ab = f.runBin(REVIEW_LOG, ['--abort-start', deadTok, '--reason', 'separate closed log_starts owner']);
      expect(ab.code, ab.err).toBe(0);
      expect(fs.existsSync(deadSf)).toBe(false);
    }
  }, 45_000);

  test('21. fail-closed negative controls: token with own readers/sweeps/findings/outputs, active unclosed pass, unconsumed other token, or non-abortable skill still refuses', () => {
    // (a) adversarial-review token bound in manifest log_starts -> REFUSE
    {
      const f = makeFixture('feat/neg-adv-bound', 'empty');
      const advTok = f.startToken('adversarial-review');
      const outDir = makePassDir(f.root, 'p1-adv-bound', {
        pass: 'p1', bound_head: f.c3.head, bound_tree: f.c3.tree,
        log_starts: { 'voices:adversarial-review': advTok },
        readers: [{ reader: 'adversarial-native', role: 'adversarial-native', stage: 'voices', state: 'planned' }],
      });
      f.writeLedger({
        v: 1, branch: f.branch, slug: f.slug, updated_at: '2026-12-21T17:00:00.000Z',
        rounds: [{ id: 'r1', round_kind: 'full', source: 'dispatch', pass_id: 'p1', out: outDir, head: f.c3.head, tree: f.c3.tree, wtree: f.c3.tree, started_at: '2026-12-21T17:00:00.000Z', status: 'in_progress', blocking_open: [], evidence_paths: [] }],
        stops: [],
      });
      const res = abortZeroReaderReviewStart(f.repo, f.env, { token: advTok });
      expect(res.ok).toBe(false);
      expect(res.error).toContain('ABORT_START_REFUSED:');
    }

    // (b) adversarial-review token when Step-9 manifest ALSO dispatched voices stage without separate voice ownership -> REFUSE
    {
      const f = makeFixture('feat/neg-adv-dispatched-voices', 'empty');
      const consumedStep9Tok = 'cccccccc-3333-4333-8333-333333333333';
      const advTok = f.startToken('adversarial-review');
      const sf = path.join(f.startsDir, `${advTok}.json`);
      const sd = JSON.parse(fs.readFileSync(sf, 'utf8'));
      sd.started_at = '2026-12-21T16:07:00.000Z';
      fs.writeFileSync(sf, JSON.stringify(sd));

      const outDir = makePassDir(
        f.root, 'p1-voices-live',
        {
          pass: 'p1', bound_head: f.c3.head, bound_tree: f.c3.tree,
          log_starts: { 'pass:review': consumedStep9Tok },
          sweeps: {
            specialists: { attempt: 1, start: { at: '2026-12-21T16:01:00.000Z' }, end: { at: '2026-12-21T16:05:00.000Z', verdict: 'clean', found: [] } },
            voices: { attempt: 1, start: { at: '2026-12-21T16:08:00.000Z' } },
          },
          readers: [
            { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'collected', state_at: '2026-12-21T16:04:00.000Z' },
            { reader: 'adversarial-native', role: 'adversarial-native', stage: 'voices', state: 'collected', state_at: '2026-12-21T16:09:00.000Z' },
          ],
        },
        [
          { event: 'rendered', reader: 'specialist-batched', at: '2026-12-21T16:00:30.000Z' },
          { event: 'output', reader: 'specialist-batched', at: '2026-12-21T16:04:00.000Z' },
          { event: 'judge', ok: true, at: '2026-12-21T16:05:30.000Z' },
          { event: 'output', reader: 'adversarial-native', at: '2026-12-21T16:09:00.000Z' },
        ],
      );
      f.writeLedger({
        v: 1, branch: f.branch, slug: f.slug, updated_at: '2026-12-21T16:06:00.000Z',
        rounds: [{ id: 'r1', round_kind: 'full', source: 'dispatch', pass_id: 'p1', out: outDir, ledger: path.join(outDir, 'review-ledger.jsonl'), head: f.c3.head, tree: f.c3.tree, wtree: f.c3.tree, started_at: '2026-12-21T16:00:00.000Z', completed_at: '2026-12-21T16:06:00.000Z', status: 'clean', blocking_open: [], evidence_paths: [] }],
        stops: [],
      });
      const res = abortZeroReaderReviewStart(f.repo, f.env, { token: advTok });
      expect(res.ok).toBe(false);
      expect(res.error).toContain('ABORT_START_REFUSED:');
    }

    // (c) Token with findings/output file written under <stateRoot>/review-runs/<token>/ -> REFUSE (both same-HEAD and prior-HEAD, for both review and adversarial-review)
    for (const skill of ['review', 'adversarial-review'] as const) {
      const f = makeFixture(`feat/neg-findings-dir-${skill}`, 'empty');
      const tok = f.startToken(skill);
      const runsDir = path.join(f.state, 'review-runs', tok);
      fs.mkdirSync(runsDir, { recursive: true });
      fs.writeFileSync(path.join(runsDir, 'findings.jsonl'), '{"severity":"CRITICAL","summary":"bug"}\n');
      const resSame = abortZeroReaderReviewStart(f.repo, f.env, { token: tok });
      expect(resSame.ok, skill).toBe(false);
      expect(resSame.error, skill).toContain('ABORT_START_REFUSED:');

      f.commit(4, 'advance after writing findings');
      expect(readBranchRoundSummary(f.repo, f.env)?.unconsumed_starts.map(s => s.token), skill).toEqual([tok]);
      const resPrior = abortZeroReaderReviewStart(f.repo, f.env, { token: tok });
      expect(resPrior.ok, skill).toBe(false);
      expect(resPrior.error, skill).toContain('ABORT_START_REFUSED:');
    }

    // (d) Same-HEAD adversarial-review token when reviews.jsonl already records an adversarial-review row -> REFUSE
    {
      const f = makeFixture('feat/neg-adv-row', 'empty');
      const advTok = f.startToken('adversarial-review');
      fs.writeFileSync(f.reviewLog, JSON.stringify({
        skill: 'adversarial-review', via: 'ship', status: 'clean', completed: true, converged: true,
        timestamp: '2026-12-21T16:00:00.000Z', commit: f.c3.head.slice(0, 7), commit_full: f.c3.head, tree: f.c3.tree,
        review_binding: { state: 'verified', start_wtree: f.c3.tree, end_wtree: f.c3.tree, started_at: '2026-12-21T15:55:00.000Z' },
      }) + '\n');
      const res = abortZeroReaderReviewStart(f.repo, f.env, { token: advTok });
      expect(res.ok).toBe(false);
      expect(res.error).toContain('ABORT_START_REFUSED:');
    }

    // (e) Non-abortable and unknown skills still refuse fail-closed
    {
      const f = makeFixture('feat/neg-unsupported-skills', 'empty');
      for (const skill of ['review-fix-check', 'edge-case-audit', 'codex-review', 'ship']) {
        const tok = f.startToken(skill);
        const res = abortZeroReaderReviewStart(f.repo, f.env, { token: tok });
        expect(res.ok, skill).toBe(false);
        expect(res.error, skill).toContain('unsupported skill');
      }
      const unknownTok = 'dddddddd-4444-4444-8444-444444444444';
      fs.mkdirSync(f.startsDir, { recursive: true });
      fs.writeFileSync(path.join(f.startsDir, `${unknownTok}.json`), JSON.stringify({
        skill: 'unknown-custom-skill', repo: f.repo, branch: f.branch, head: f.c3.head, tree: f.c3.tree, wtree: f.c3.tree,
        started_at: '2026-12-21T17:00:00.000Z',
      }));
      const unkRes = abortZeroReaderReviewStart(f.repo, f.env, { token: unknownTok });
      expect(unkRes.ok).toBe(false);
      expect(unkRes.error).toContain('unsupported skill');
    }

    // (f) Prior-HEAD dead token where ancestor pass-manifest is STILL IN-PROGRESS / UNJUDGED (no judge ok, sweeps recorded) -> REFUSE & AMBIGUOUS_REVIEW_START
    {
      const f = makeFixture('feat/neg-prior-unjudged', 'empty');
      const p4Dir = makePassDir(
        f.root, 'p4-unjudged',
        {
          pass: 'p4', bound_head: f.c3.head, bound_tree: f.c3.tree,
          sweeps: { specialists: { attempt: 1, start: { at: '2026-12-21T17:36:00.000Z' } } },
          readers: [{ reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'running', state_at: '2026-12-21T17:36:10.000Z' }],
        },
        [
          { event: 'rendered', reader: 'specialist-batched', at: '2026-12-21T17:35:10.000Z' },
          { event: 'sent', reader: 'specialist-batched', at: '2026-12-21T17:35:20.000Z' },
        ],
      );
      f.writeLedger({
        v: 1, branch: f.branch, slug: f.slug, updated_at: '2026-12-21T17:36:10.000Z',
        rounds: [{ id: 'r4', round_kind: 'full', source: 'dispatch', pass_id: 'p4', out: p4Dir, ledger: path.join(p4Dir, 'review-ledger.jsonl'), head: f.c3.head, tree: f.c3.tree, wtree: f.c3.tree, started_at: '2026-12-21T17:35:00.000Z', status: 'in_progress', blocking_open: [], evidence_paths: [] }],
        stops: [],
      });
      const tok = f.startToken('review');
      const sf = path.join(f.startsDir, `${tok}.json`);
      const sd = JSON.parse(fs.readFileSync(sf, 'utf8'));
      sd.started_at = '2026-12-21T17:57:55.000Z';
      fs.writeFileSync(sf, JSON.stringify(sd));

      f.commit(4, 'descendant over unjudged pass');
      expect(readBranchRoundSummary(f.repo, f.env)?.unconsumed_starts.map(s => s.token)).toEqual([tok]);
      const res = abortZeroReaderReviewStart(f.repo, f.env, { token: tok });
      expect(res.ok).toBe(false);
      expect(res.error).toContain('ABORT_START_REFUSED:');
    }

    // (g) Prior-HEAD token where ancestor pass had events AT/AFTER token.started_at (without separate consumed log_starts) -> REFUSE & AMBIGUOUS_REVIEW_START
    {
      const f = makeFixture('feat/neg-prior-after-token', 'empty');
      const tok = f.startToken('review');
      const sf = path.join(f.startsDir, `${tok}.json`);
      const sd = JSON.parse(fs.readFileSync(sf, 'utf8'));
      sd.started_at = '2026-12-21T17:40:00.000Z';
      fs.writeFileSync(sf, JSON.stringify(sd));

      const p4Dir = makePassDir(
        f.root, 'p4-after-token',
        {
          pass: 'p4', bound_head: f.c3.head, bound_tree: f.c3.tree,
          sweeps: { specialists: { attempt: 1, start: { at: '2026-12-21T17:41:00.000Z' }, end: { at: '2026-12-21T17:45:00.000Z', verdict: 'clean', found: [] } } },
          readers: [{ reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'collected', state_at: '2026-12-21T17:44:00.000Z' }],
        },
        [
          { event: 'rendered', reader: 'specialist-batched', at: '2026-12-21T17:41:00.000Z' },
          { event: 'output', reader: 'specialist-batched', at: '2026-12-21T17:44:00.000Z' },
          { event: 'judge', ok: true, at: '2026-12-21T17:46:00.000Z' },
        ],
      );
      f.writeLedger({
        v: 1, branch: f.branch, slug: f.slug, updated_at: '2026-12-21T17:46:00.000Z',
        rounds: [{ id: 'r4', round_kind: 'full', source: 'dispatch', pass_id: 'p4', out: p4Dir, ledger: path.join(p4Dir, 'review-ledger.jsonl'), head: f.c3.head, tree: f.c3.tree, wtree: f.c3.tree, started_at: '2026-12-21T17:40:30.000Z', status: 'in_progress', blocking_open: [], evidence_paths: [] }],
        stops: [],
      });

      f.commit(4, 'descendant after post-token pass');
      expect(readBranchRoundSummary(f.repo, f.env)?.unconsumed_starts.map(s => s.token)).toEqual([tok]);
      const res = abortZeroReaderReviewStart(f.repo, f.env, { token: tok });
      expect(res.ok).toBe(false);
      expect(res.error).toContain('ABORT_START_REFUSED:');
    }

    // (h) Prior-HEAD token bound directly in ancestor pass-manifest log_starts, OR manifest bound to another STILL-UNCONSUMED token -> REFUSE
    {
      const f = makeFixture('feat/neg-prior-bound-and-unconsumed', 'empty');
      const tokSelf = f.startToken('review');
      const tokOther = f.startToken('review');
      for (const [tok, at] of [[tokSelf, '2026-12-21T17:57:55.000Z'], [tokOther, '2026-12-21T17:34:00.000Z']] as const) {
        const sf = path.join(f.startsDir, `${tok}.json`);
        const sd = JSON.parse(fs.readFileSync(sf, 'utf8'));
        sd.started_at = at;
        fs.writeFileSync(sf, JSON.stringify(sd));
      }

      const pSelf = makePassDir(
        f.root, 'p-self-bound',
        {
          pass: 'p4', bound_head: f.c3.head, bound_tree: f.c3.tree,
          log_starts: { 'pass:review': tokSelf },
          readers: [{ reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'collected', state_at: '2026-12-21T17:40:00.000Z' }],
        },
        [{ event: 'judge', ok: true, at: '2026-12-21T17:45:00.000Z' }],
      );
      f.writeLedger({
        v: 1, branch: f.branch, slug: f.slug, updated_at: '2026-12-21T17:46:00.000Z',
        rounds: [{ id: 'r4', round_kind: 'full', source: 'dispatch', pass_id: 'p4', out: pSelf, ledger: path.join(pSelf, 'review-ledger.jsonl'), head: f.c3.head, tree: f.c3.tree, wtree: f.c3.tree, started_at: '2026-12-21T17:35:00.000Z', status: 'in_progress', blocking_open: [], evidence_paths: [] }],
        stops: [],
      });
      f.commit(4, 'descendant');
      expect(abortZeroReaderReviewStart(f.repo, f.env, { token: tokSelf }).ok).toBe(false);

      // Switch manifest to bind tokOther (still unconsumed on disk) and post-token timestamps -> MUST refuse tokSelf
      const pOtherUnconsumed = makePassDir(
        f.root, 'p-other-unconsumed',
        {
          pass: 'p4', bound_head: f.c3.head, bound_tree: f.c3.tree,
          log_starts: { 'pass:review': tokOther },
          readers: [{ reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'collected', state_at: '2026-12-21T17:58:10.000Z' }],
        },
        [{ event: 'judge', ok: true, at: '2026-12-21T17:58:20.000Z' }],
      );
      f.writeLedger({
        v: 1, branch: f.branch, slug: f.slug, updated_at: '2026-12-21T17:58:20.000Z',
        rounds: [{ id: 'r4', round_kind: 'full', source: 'dispatch', pass_id: 'p4', out: pOtherUnconsumed, ledger: path.join(pOtherUnconsumed, 'review-ledger.jsonl'), head: f.c3.head, tree: f.c3.tree, wtree: f.c3.tree, started_at: '2026-12-21T17:58:00.000Z', status: 'in_progress', blocking_open: [], evidence_paths: [] }],
        stops: [],
      });
      expect(abortZeroReaderReviewStart(f.repo, f.env, { token: tokSelf }).ok).toBe(false);
    }

    // (i) Prior-HEAD dead token when reviews.jsonl on c3 has a post-token uncaptured/incomplete row
    //     or a verified row with equal review_binding.started_at === deadTok.started_at -> REFUSE
    {
      const f = makeFixture('feat/neg-prior-rlog-ambig', 'empty');
      const p4Dir = makePassDir(
        f.root, 'p4-closed',
        {
          pass: 'p4', bound_head: f.c3.head, bound_tree: f.c3.tree,
          readers: [{ reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'collected', state_at: '2026-12-21T17:40:00.000Z' }],
        },
        [{ event: 'judge', ok: true, at: '2026-12-21T17:45:00.000Z' }],
      );
      f.writeLedger({
        v: 1, branch: f.branch, slug: f.slug, updated_at: '2026-12-21T17:46:00.000Z',
        rounds: [{ id: 'r4', round_kind: 'full', source: 'dispatch', pass_id: 'p4', out: p4Dir, ledger: path.join(p4Dir, 'review-ledger.jsonl'), head: f.c3.head, tree: f.c3.tree, wtree: f.c3.tree, started_at: '2026-12-21T17:35:00.000Z', status: 'in_progress', blocking_open: [], evidence_paths: [] }],
        stops: [],
      });
      const tok = f.startToken('review');
      const sf = path.join(f.startsDir, `${tok}.json`);
      const sd = JSON.parse(fs.readFileSync(sf, 'utf8'));
      sd.started_at = '2026-12-21T17:57:55.000Z';
      fs.writeFileSync(sf, JSON.stringify(sd));
      f.commit(4, 'descendant');

      const badRows = [
        {
          name: 'post-token uncaptured row on ancestor',
          row: { skill: 'review', via: 'ship', status: 'clean', timestamp: '2026-12-21T17:58:10.000Z', commit: f.c3.head.slice(0, 7), commit_full: f.c3.head, tree: f.c3.tree, review_binding: { state: 'uncaptured', end_wtree: f.c3.tree } },
        },
        {
          name: 'post-token incomplete row on ancestor',
          row: { skill: 'review', via: 'ship', status: 'issues_found', completed: true, converged: false, timestamp: '2026-12-21T17:58:10.000Z', commit: f.c3.head.slice(0, 7), commit_full: f.c3.head, tree: f.c3.tree, review_binding: { state: 'incomplete', start_wtree: f.c3.tree, end_wtree: f.c3.tree, started_at: '2026-12-21T17:58:00.000Z' } },
        },
        {
          name: 'verified row with equal review_binding.started_at',
          row: { skill: 'review', via: 'ship', status: 'clean', completed: true, converged: true, timestamp: '2026-12-21T17:58:10.000Z', commit: f.c3.head.slice(0, 7), commit_full: f.c3.head, tree: f.c3.tree, review_binding: { state: 'verified', start_wtree: f.c3.tree, end_wtree: f.c3.tree, started_at: '2026-12-21T17:57:55.000Z' } },
        },
        {
          name: 'row citing review-runs/<token> findings_file',
          row: { skill: 'review', via: 'ship', status: 'clean', completed: true, converged: true, timestamp: '2026-12-21T17:57:50.000Z', commit: f.c3.head.slice(0, 7), commit_full: f.c3.head, tree: f.c3.tree, findings_file: path.join(f.state, 'review-runs', tok, 'findings.jsonl') },
        },
      ];
      for (const tc of badRows) {
        fs.writeFileSync(f.reviewLog, JSON.stringify(tc.row) + '\n');
        const res = abortZeroReaderReviewStart(f.repo, f.env, { token: tok });
        expect(res.ok, tc.name).toBe(false);
        expect(res.error, tc.name).toContain('ABORT_START_REFUSED:');
      }
    }
  }, 45_000);

  test('22. historical judge never hides active/in-flight readers, open sweeps, or post-judge work; prior-HEAD closed voices_only round stays isolated from review orphan', () => {
    const consumedReviewTok = 'cccccccc-1111-4111-8111-111111111111';
    const consumedOldVoiceTok = 'cccccccc-2222-4222-8222-222222222222';

    const activeCases: Array<{
      name: string;
      sameHead?: boolean;
      manifestPatch: Record<string, unknown>;
      events: Record<string, unknown>[];
    }> = [
      {
        name: 'created voice reader after historical Step-9 judge and consumed old voice token',
        manifestPatch: {
          readers: [
            { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'collected', state_at: '2026-12-21T17:40:00.000Z' },
            { reader: 'adversarial-native', role: 'adversarial-native', stage: 'voices', state: 'created', state_at: '2026-12-21T17:52:00.000Z' },
          ],
        },
        events: [
          { event: 'rendered', reader: 'specialist-batched', at: '2026-12-21T17:35:00.000Z' },
          { event: 'sent', reader: 'specialist-batched', at: '2026-12-21T17:36:00.000Z' },
          { event: 'output', reader: 'specialist-batched', at: '2026-12-21T17:40:00.000Z' },
          { event: 'judge', ok: true, at: '2026-12-21T17:42:00.000Z' },
        ],
      },
      {
        name: 'queued voice reader after historical Step-9 judge',
        manifestPatch: {
          readers: [
            { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'collected', state_at: '2026-12-21T17:40:00.000Z' },
            { reader: 'outside-voice', role: 'outside-voice', stage: 'voices', state: 'queued', state_at: '2026-12-21T17:52:00.000Z' },
          ],
        },
        events: [
          { event: 'output', reader: 'specialist-batched', at: '2026-12-21T17:40:00.000Z' },
          { event: 'judge', ok: true, at: '2026-12-21T17:42:00.000Z' },
        ],
      },
      {
        name: 'intent voice reader after historical Step-9 judge',
        manifestPatch: {
          readers: [
            { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'collected', state_at: '2026-12-21T17:40:00.000Z' },
            { reader: 'adversarial-native', role: 'adversarial-native', stage: 'voices', state: 'intent', state_at: '2026-12-21T17:52:00.000Z' },
          ],
        },
        events: [
          { event: 'output', reader: 'specialist-batched', at: '2026-12-21T17:40:00.000Z' },
          { event: 'judge', ok: true, at: '2026-12-21T17:42:00.000Z' },
        ],
      },
      {
        name: 'open voices sweep after historical Step-9 judge',
        manifestPatch: {
          sweeps: {
            specialists: { attempt: 1, start: { at: '2026-12-21T17:36:00.000Z' }, end: { at: '2026-12-21T17:41:00.000Z', verdict: 'clean', found: [] } },
            voices: { attempt: 1, start: { at: '2026-12-21T17:51:00.000Z' } },
          },
          readers: [
            { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'collected', state_at: '2026-12-21T17:40:00.000Z' },
            { reader: 'adversarial-native', role: 'adversarial-native', stage: 'voices', state: 'collected', state_at: '2026-12-21T17:41:00.000Z' },
          ],
        },
        events: [
          { event: 'output', reader: 'specialist-batched', at: '2026-12-21T17:40:00.000Z' },
          { event: 'judge', ok: true, at: '2026-12-21T17:42:00.000Z' },
        ],
      },
      {
        name: 'post-judge sent/output event after historical Step-9 judge',
        manifestPatch: {
          readers: [
            { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'collected', state_at: '2026-12-21T17:40:00.000Z' },
            { reader: 'adversarial-native', role: 'adversarial-native', stage: 'voices', state: 'collected', state_at: '2026-12-21T17:53:00.000Z' },
          ],
        },
        events: [
          { event: 'output', reader: 'specialist-batched', at: '2026-12-21T17:40:00.000Z' },
          { event: 'judge', ok: true, at: '2026-12-21T17:42:00.000Z' },
          { event: 'sent', reader: 'adversarial-native', at: '2026-12-21T17:51:00.000Z' },
          { event: 'output', reader: 'adversarial-native', at: '2026-12-21T17:53:00.000Z' },
        ],
      },
      {
        name: 'same-HEAD adversarial-review orphan beside already-voiced manifest refuses',
        sameHead: true,
        manifestPatch: {
          readers: [
            { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'collected', state_at: '2026-12-21T17:40:00.000Z' },
            { reader: 'adversarial-native', role: 'adversarial-native', stage: 'voices', state: 'collected', state_at: '2026-12-21T17:41:00.000Z' },
          ],
        },
        events: [
          { event: 'output', reader: 'specialist-batched', at: '2026-12-21T17:40:00.000Z' },
          { event: 'output', reader: 'adversarial-native', at: '2026-12-21T17:41:00.000Z' },
          { event: 'judge', ok: true, at: '2026-12-21T17:42:00.000Z' },
        ],
      },
    ];

    for (let i = 0; i < activeCases.length; i++) {
      const tc = activeCases[i]!;
      const f = makeFixture(`feat/neg-hist-judge-${i}`, 'empty');
      const pDir = makePassDir(
        f.root,
        `p-${i}`,
        {
          pass: `p${i}`,
          bound_head: f.c3.head,
          bound_tree: f.c3.tree,
          log_starts: { 'pass:review': consumedReviewTok, 'voices:adversarial-review': consumedOldVoiceTok },
          ...tc.manifestPatch,
        },
        tc.events,
      );
      f.writeLedger({
        v: 1, branch: f.branch, slug: f.slug, updated_at: '2026-12-21T17:52:00.000Z',
        rounds: [{
          id: `r-${i}`, round_kind: 'full', source: 'dispatch', pass_id: `p${i}`,
          out: pDir, ledger: path.join(pDir, 'review-ledger.jsonl'), merged: path.join(pDir, 'merged.jsonl'),
          head: f.c3.head, tree: f.c3.tree, wtree: f.c3.tree,
          started_at: '2026-12-21T17:35:00.000Z', status: 'in_progress', blocking_open: [], evidence_paths: [],
        }],
        stops: [],
      });
      const tok = f.startToken('adversarial-review');
      const sf = path.join(f.startsDir, `${tok}.json`);
      const sd = JSON.parse(fs.readFileSync(sf, 'utf8'));
      sd.started_at = '2026-12-21T17:50:00.000Z';
      fs.writeFileSync(sf, JSON.stringify(sd));
      if (!tc.sameHead) f.commit(4, 'descendant after active voice');

      expect(readBranchRoundSummary(f.repo, f.env)?.unconsumed_starts.map(s => s.token), tc.name).toContain(tok);
      const ab = abortZeroReaderReviewStart(f.repo, f.env, { token: tok });
      expect(ab.ok, tc.name).toBe(false);
      expect(ab.error, tc.name).toContain('ABORT_START_REFUSED:');
      expect(fs.existsSync(sf), tc.name).toBe(true);
    }

    // Positive control: superseded ancestor HEAD with BOTH closed Step-9 and closed voices_only rounds
    // allows aborting a later zero-reader review orphan on descendant HEAD.
    {
      const f = makeFixture('feat/pos-prior-voices-only', 'empty');
      const pStep9 = makePassDir(
        f.root, 'p9-closed',
        {
          pass: 'p1', bound_head: f.c3.head, bound_tree: f.c3.tree,
          log_starts: { 'pass:review': consumedReviewTok },
          readers: [{ reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'collected', state_at: '2026-12-21T17:40:00.000Z' }],
        },
        [{ event: 'output', reader: 'specialist-batched', at: '2026-12-21T17:40:00.000Z' }, { event: 'judge', ok: true, at: '2026-12-21T17:41:00.000Z' }],
      );
      const pVoices = makePassDir(
        f.root, 'p11-voices-closed',
        {
          pass: 'p1-voices', voices_only: true, bound_head: f.c3.head, bound_tree: f.c3.tree,
          log_starts: { 'voices:adversarial-review': consumedOldVoiceTok },
          readers: [{ reader: 'adversarial-native', role: 'adversarial-native', stage: 'voices', state: 'collected', state_at: '2026-12-21T17:44:00.000Z' }],
        },
        [{ event: 'output', reader: 'adversarial-native', at: '2026-12-21T17:44:00.000Z' }, { event: 'judge', ok: true, at: '2026-12-21T17:45:00.000Z' }],
      );
      f.writeLedger({
        v: 1, branch: f.branch, slug: f.slug, updated_at: '2026-12-21T17:46:00.000Z',
        rounds: [
          { id: 'r1', round_kind: 'full', source: 'dispatch', pass_id: 'p1', out: pStep9, ledger: path.join(pStep9, 'review-ledger.jsonl'), head: f.c3.head, tree: f.c3.tree, wtree: f.c3.tree, started_at: '2026-12-21T17:35:00.000Z', completed_at: '2026-12-21T17:41:00.000Z', status: 'clean', blocking_open: [], evidence_paths: [] },
          { id: 'r1v', round_kind: 'full', source: 'dispatch', pass_id: 'p1-voices', voices_only: true, out: pVoices, ledger: path.join(pVoices, 'review-ledger.jsonl'), head: f.c3.head, tree: f.c3.tree, wtree: f.c3.tree, started_at: '2026-12-21T17:42:00.000Z', completed_at: '2026-12-21T17:45:00.000Z', status: 'clean', blocking_open: [], evidence_paths: [] },
        ],
        stops: [],
      });
      const tok = f.startToken('review');
      const sf = path.join(f.startsDir, `${tok}.json`);
      const sd = JSON.parse(fs.readFileSync(sf, 'utf8'));
      sd.started_at = '2026-12-21T17:50:00.000Z';
      fs.writeFileSync(sf, JSON.stringify(sd));
      f.commit(4, 'descendant after closed voices_only');

      expect(readBranchRoundSummary(f.repo, f.env)?.unconsumed_starts).toEqual([]);
      const ab = abortZeroReaderReviewStart(f.repo, f.env, { token: tok });
      expect(ab.ok, ab.error).toBe(true);
      expect(fs.existsSync(sf)).toBe(false);
    }
  }, 45_000);

  test('23. Pass-1 security and cross-cutting regressions: superseded attempts, 2-voice log_starts, voice key/event normalization, trailing judge failure, lab/stable isolation, skill-typed log rows, and failed/retried readers', () => {
    const revTok = 'dddddddd-1111-4111-8111-111111111111';
    const vTok1 = 'dddddddd-2222-4222-8222-222222222222';
    const vTok2 = 'dddddddd-3333-4333-8333-333333333333';

    // (1) superseded_attempts: same-HEAD adversarial-review refuses when superseded attempt had voices or missing ledger
    {
      const f = makeFixture('feat/p1-superseded-neg', 'empty');
      const curDir = makePassDir(
        f.root, 'p-cur',
        { pass: 'p1', bound_head: f.c3.head, bound_tree: f.c3.tree, log_starts: { 'pass:review': revTok }, readers: [{ reader: 'specialist-batched', stage: 'specialists', state: 'collected', state_at: '2026-12-21T17:40:00.000Z' }] },
        [{ event: 'output', reader: 'specialist-batched', at: '2026-12-21T17:40:00.000Z' }, { event: 'judge', ok: true, at: '2026-12-21T17:41:00.000Z' }],
      );
      const saVoiceDir = makePassDir(
        f.root, 'p-sa-voice',
        { pass: 'p1-old', bound_head: f.c3.head, bound_tree: f.c3.tree, log_starts: { 'pass:review': revTok }, readers: [{ reader: 'adversarial-native', stage: 'voices', state: 'collected', state_at: '2026-12-21T17:38:00.000Z' }] },
        [{ event: 'output', reader: 'adversarial-native', at: '2026-12-21T17:38:00.000Z' }, { event: 'judge', ok: true, at: '2026-12-21T17:39:00.000Z' }],
      );
      const saNoLedgerDir = makePassDir(
        f.root, 'p-sa-noledger',
        { pass: 'p1-noled', bound_head: f.c3.head, bound_tree: f.c3.tree, log_starts: { 'pass:review': revTok }, readers: [{ reader: 'specialist-batched', stage: 'specialists', state: 'collected', state_at: '2026-12-21T17:38:00.000Z' }] },
        [],
      );
      fs.unlinkSync(path.join(saNoLedgerDir, 'review-ledger.jsonl'));
      const tok = f.startToken('adversarial-review');

      for (const saDir of [saVoiceDir, saNoLedgerDir]) {
        f.writeLedger({
          v: 1, branch: f.branch, slug: f.slug, updated_at: '2026-12-21T17:42:00.000Z',
          rounds: [{ id: 'r1', round_kind: 'full', source: 'dispatch', pass_id: 'p1', out: curDir, ledger: path.join(curDir, 'review-ledger.jsonl'), head: f.c3.head, tree: f.c3.tree, wtree: f.c3.tree, started_at: '2026-12-21T17:35:00.000Z', completed_at: '2026-12-21T17:41:00.000Z', status: 'clean', blocking_open: [], evidence_paths: [], superseded_attempts: [{ out: saDir, at: '2026-12-21T17:39:30.000Z', reason: 'retry' }] }],
          stops: [],
        });
        expect(abortZeroReaderReviewStart(f.repo, f.env, { token: tok }).ok).toBe(false);
      }
    }

    // (2) 2-voice pass with only 1 consumed voice log_start cannot bypass timestamp check for a later vTok
    {
      const f = makeFixture('feat/p1-two-voice-tokens', 'empty');
      const tok = f.startToken('adversarial-review');
      const sf = path.join(f.startsDir, `${tok}.json`);
      const sd = JSON.parse(fs.readFileSync(sf, 'utf8'));
      sd.started_at = '2026-12-21T17:39:00.000Z';
      fs.writeFileSync(sf, JSON.stringify(sd));
      const pDir = makePassDir(
        f.root, 'p-two-voices',
        {
          pass: 'p1', bound_head: f.c3.head, bound_tree: f.c3.tree,
          log_starts: { 'pass:review': revTok, 'voices:adversarial-review': vTok1 },
          readers: [
            { reader: 'specialist-batched', stage: 'specialists', state: 'collected', state_at: '2026-12-21T17:38:00.000Z' },
            { reader: 'adversarial-native', stage: 'voices', state: 'collected', state_at: '2026-12-21T17:40:00.000Z' },
            { reader: 'outside-voice', stage: 'voices', state: 'collected', state_at: '2026-12-21T17:41:00.000Z' },
          ],
        },
        [
          { event: 'output', reader: 'specialist-batched', at: '2026-12-21T17:38:00.000Z' },
          { event: 'output', reader: 'adversarial-native', at: '2026-12-21T17:40:00.000Z' },
          { event: 'output', reader: 'outside-voice', at: '2026-12-21T17:41:00.000Z' },
          { event: 'judge', ok: true, at: '2026-12-21T17:42:00.000Z' },
        ],
      );
      f.writeLedger({
        v: 1, branch: f.branch, slug: f.slug, updated_at: '2026-12-21T17:42:00.000Z',
        rounds: [{ id: 'r1', round_kind: 'full', source: 'dispatch', pass_id: 'p1', out: pDir, ledger: path.join(pDir, 'review-ledger.jsonl'), head: f.c3.head, tree: f.c3.tree, wtree: f.c3.tree, started_at: '2026-12-21T17:35:00.000Z', completed_at: '2026-12-21T17:42:00.000Z', status: 'clean', blocking_open: [], evidence_paths: [] }],
        stops: [],
      });
      f.commit(4, 'descendant');
      expect(readBranchRoundSummary(f.repo, f.env)?.unconsumed_starts.map(s => s.token)).toContain(tok);
      expect(abortZeroReaderReviewStart(f.repo, f.env, { token: tok }).ok).toBe(false);
    }

    // (3) pass:adversarial-review, adversarial-review#2, standalone adversarial-native ledger event, and trailing judge ok:false all refuse
    {
      const f = makeFixture('feat/p1-voice-keys-and-judge', 'empty');
      const tok = f.startToken('adversarial-review');
      const cases = [
        { name: 'pass:adversarial-review key', mf: { log_starts: { 'pass:adversarial-review': vTok1 }, readers: [{ reader: 'specialist-batched', stage: 'specialists', state: 'collected', state_at: '2026-12-21T17:40:00.000Z' }] }, ev: [{ event: 'output', reader: 'specialist-batched', at: '2026-12-21T17:40:00.000Z' }, { event: 'judge', ok: true, at: '2026-12-21T17:41:00.000Z' }] },
        { name: 'adversarial-review#2 key', mf: { log_starts: { 'adversarial-review#2': vTok1 }, readers: [{ reader: 'specialist-batched', stage: 'specialists', state: 'collected', state_at: '2026-12-21T17:40:00.000Z' }] }, ev: [{ event: 'output', reader: 'specialist-batched', at: '2026-12-21T17:40:00.000Z' }, { event: 'judge', ok: true, at: '2026-12-21T17:41:00.000Z' }] },
        { name: 'standalone adversarial-native event without stage', mf: { log_starts: { 'pass:review': revTok }, readers: [{ reader: 'specialist-batched', stage: 'specialists', state: 'collected', state_at: '2026-12-21T17:40:00.000Z' }] }, ev: [{ event: 'output', reader: 'adversarial-native', at: '2026-12-21T17:40:30.000Z' }, { event: 'judge', ok: true, at: '2026-12-21T17:41:00.000Z' }] },
        { name: 'trailing judge ok:false after passing judge', mf: { log_starts: { 'pass:review': revTok }, readers: [{ reader: 'specialist-batched', stage: 'specialists', state: 'collected', state_at: '2026-12-21T17:40:00.000Z' }] }, ev: [{ event: 'output', reader: 'specialist-batched', at: '2026-12-21T17:40:00.000Z' }, { event: 'judge', ok: true, at: '2026-12-21T17:41:00.000Z' }, { event: 'judge', ok: false, at: '2026-12-21T17:41:30.000Z' }] },
        { name: 'dangling sent event (inFlightSent)', mf: { log_starts: { 'pass:review': revTok }, readers: [{ reader: 'specialist-batched', stage: 'specialists', state: 'collected', state_at: '2026-12-21T17:40:00.000Z' }] }, ev: [{ event: 'sent', reader: 'red-team', at: '2026-12-21T17:40:00.000Z' }, { event: 'judge', ok: true, at: '2026-12-21T17:41:00.000Z' }] },
        { name: 'un-superseded failed reader (returned_refusal, review:false) + judge ok:true', mf: { log_starts: { 'pass:review': revTok }, readers: [{ reader: 'specialist-batched', stage: 'specialists', state: 'collected', state_at: '2026-12-21T17:40:00.000Z' }, { reader: 'red-team', stage: 'red-team', state: 'failed', state_at: '2026-12-21T17:40:30.000Z' }] }, ev: [{ event: 'output', reader: 'specialist-batched', at: '2026-12-21T17:40:00.000Z' }, { event: 'output', reader: 'red-team', review: false, at: '2026-12-21T17:40:30.000Z' }, { event: 'judge', ok: true, at: '2026-12-21T17:41:00.000Z' }] },
      ];
      for (let i = 0; i < cases.length; i++) {
        const tc = cases[i]!;
        const pDir = makePassDir(f.root, `p-k-${i}`, { pass: `pk${i}`, bound_head: f.c3.head, bound_tree: f.c3.tree, ...tc.mf }, tc.ev);
        f.writeLedger({
          v: 1, branch: f.branch, slug: f.slug, updated_at: '2026-12-21T17:42:00.000Z',
          rounds: [{ id: `rk${i}`, round_kind: 'full', source: 'dispatch', pass_id: `pk${i}`, out: pDir, ledger: path.join(pDir, 'review-ledger.jsonl'), head: f.c3.head, tree: f.c3.tree, wtree: f.c3.tree, started_at: '2026-12-21T17:35:00.000Z', completed_at: '2026-12-21T17:41:00.000Z', status: 'clean', blocking_open: [], evidence_paths: [] }],
          stops: [],
        });
        expect(abortZeroReaderReviewStart(f.repo, f.env, { token: tok }).ok, tc.name).toBe(false);
      }
    }

    // (4) Lab/stable channel isolation: lab closed round cannot unlock stable abort, and cross-channel --abort-start refuses
    {
      const f = makeFixture('feat/p1-lab-isolation', 'empty');
      const labEnv = { ...f.env, GSTACK_LAB_ACTIVE: '1', GSTACK_LAB_NAME: 'test-lab' };
      const labDir = makePassDir(
        f.root, 'p-lab-closed',
        { pass: 'p-lab', bound_head: f.c3.head, bound_tree: f.c3.tree, log_starts: { 'pass:review': revTok }, readers: [{ reader: 'specialist-batched', stage: 'specialists', state: 'collected', state_at: '2026-12-21T17:40:00.000Z' }] },
        [{ event: 'output', reader: 'specialist-batched', at: '2026-12-21T17:40:00.000Z' }, { event: 'judge', ok: true, at: '2026-12-21T17:41:00.000Z' }],
      );
      f.writeLedger({
        v: 1, branch: f.branch, slug: f.slug, updated_at: '2026-12-21T17:42:00.000Z',
        rounds: [{ id: 'r-lab', round_kind: 'full', source: 'dispatch', pass_id: 'p-lab', out: labDir, ledger: path.join(labDir, 'review-ledger.jsonl'), head: f.c3.head, tree: f.c3.tree, wtree: f.c3.tree, started_at: '2026-12-21T17:35:00.000Z', completed_at: '2026-12-21T17:41:00.000Z', status: 'clean', blocking_open: [], evidence_paths: [], tool_channel: 'lab', lab_name: 'test-lab' }],
        stops: [],
      });
      fs.writeFileSync(f.reviewLog, JSON.stringify({
        skill: 'review', status: 'clean', via: 'ship', pass: 1, completed: true, converged: true,
        timestamp: '2026-12-21T17:41:30.000Z', commit: f.c3.head.slice(0, 7), commit_full: f.c3.head, tree: f.c3.tree,
        review_binding: { state: 'verified', start_wtree: f.c3.tree, end_wtree: f.c3.tree, started_at: '2026-12-21T17:35:00.000Z' },
      }) + '\n');
      const stableTok = f.startToken('review');
      const sf = path.join(f.startsDir, `${stableTok}.json`);
      const sd = JSON.parse(fs.readFileSync(sf, 'utf8'));
      sd.started_at = '2026-12-21T17:45:00.000Z';
      fs.writeFileSync(sf, JSON.stringify(sd));
      f.commit(4, 'descendant');

      // Stable must NOT treat the lab round as a closed stable round unlocking the stable review-log row
      expect(readBranchRoundSummary(f.repo, f.env)?.unconsumed_starts.map(s => s.token)).toContain(stableTok);
      expect(abortZeroReaderReviewStart(f.repo, f.env, { token: stableTok }).ok).toBe(false);
      // Lab session must NOT abort a stable start token
      const cross = abortZeroReaderReviewStart(f.repo, labEnv, { token: stableTok });
      expect(cross.ok).toBe(false);
      expect(cross.error).toContain('another tool channel');
      expect(fs.existsSync(sf)).toBe(true);
    }

    // (5) Zero-voice Step-9 round does NOT excuse adversarial-review log rows; closed voice_slots + cyber_policy retry DOES recover cleanly
    {
      const f = makeFixture('feat/p1-voice-slot-and-skill-type', 'empty');
      const pStep9 = makePassDir(
        f.root, 'p-s9-only',
        { pass: 'p1', bound_head: f.c3.head, bound_tree: f.c3.tree, log_starts: { 'pass:review': revTok }, readers: [{ reader: 'specialist-batched', stage: 'specialists', state: 'collected', state_at: '2026-12-21T17:40:00.000Z' }] },
        [{ event: 'output', reader: 'specialist-batched', at: '2026-12-21T17:40:00.000Z' }, { event: 'judge', ok: true, at: '2026-12-21T17:41:00.000Z' }],
      );
      f.writeLedger({
        v: 1, branch: f.branch, slug: f.slug, updated_at: '2026-12-21T17:42:00.000Z',
        rounds: [{ id: 'r1', round_kind: 'full', source: 'dispatch', pass_id: 'p1', out: pStep9, ledger: path.join(pStep9, 'review-ledger.jsonl'), head: f.c3.head, tree: f.c3.tree, wtree: f.c3.tree, started_at: '2026-12-21T17:35:00.000Z', completed_at: '2026-12-21T17:41:00.000Z', status: 'clean', blocking_open: [], evidence_paths: [] }],
        stops: [],
      });
      fs.writeFileSync(f.reviewLog, JSON.stringify({
        skill: 'adversarial-review', status: 'issues_found', via: 'ship', completed: false, converged: false,
        timestamp: '2026-12-21T17:42:00.000Z', commit: f.c3.head.slice(0, 7), commit_full: f.c3.head, tree: f.c3.tree,
        review_binding: { state: 'uncaptured', end_wtree: f.c3.tree },
      }) + '\n');
      const tok = f.startToken('adversarial-review');
      const sf = path.join(f.startsDir, `${tok}.json`);
      const sd = JSON.parse(fs.readFileSync(sf, 'utf8'));
      sd.started_at = '2026-12-21T17:50:00.000Z';
      fs.writeFileSync(sf, JSON.stringify(sd));
      f.commit(4, 'descendant');

      // Zero-voice Step-9 closed round must NOT excuse uncaptured issues_found adversarial-review log row
      expect(readBranchRoundSummary(f.repo, f.env)?.unconsumed_starts.map(s => s.token)).toContain(tok);
      expect(abortZeroReaderReviewStart(f.repo, f.env, { token: tok }).ok).toBe(false);

      // Now add a legitimately completed cyber_policy-retried voice_slot (no judge, old failed reader has superseded_by) + verified voice row
      const vSlotDir = makePassDir(
        f.root, 'p-vslot-retried',
        {
          pass: 'p1-v', voices_only: true, bound_head: f.c3.head, bound_tree: f.c3.tree,
          log_starts: { 'voices:adversarial-review#1': vTok1, 'voices:adversarial-review#2': vTok2 },
          readers: [
            { reader: 'adversarial-native', stage: 'voices', state: 'collected', state_at: '2026-12-21T17:43:00.000Z' },
            { reader: 'outside-voice', stage: 'voices', state: 'failed', superseded_by: 'outside-voice-retry', state_at: '2026-12-21T17:43:10.000Z' },
            { reader: 'outside-voice-retry', stage: 'voices', retry_of: 'outside-voice', state: 'collected', state_at: '2026-12-21T17:44:00.000Z' },
          ],
        },
        [
          { event: 'output', reader: 'adversarial-native', at: '2026-12-21T17:43:00.000Z' },
          { event: 'output', reader: 'outside-voice-retry', at: '2026-12-21T17:44:00.000Z' },
        ],
      );
      f.writeLedger({
        v: 1, branch: f.branch, slug: f.slug, updated_at: '2026-12-21T17:45:00.000Z',
        rounds: [{ id: 'r1', round_kind: 'full', source: 'dispatch', pass_id: 'p1', out: pStep9, ledger: path.join(pStep9, 'review-ledger.jsonl'), head: f.c3.head, tree: f.c3.tree, wtree: f.c3.tree, started_at: '2026-12-21T17:35:00.000Z', completed_at: '2026-12-21T17:41:00.000Z', status: 'clean', blocking_open: [], evidence_paths: [] }],
        voice_slots: [{ head: f.c3.head, tree: f.c3.tree, out: vSlotDir, started_at: '2026-12-21T17:42:30.000Z' }],
        stops: [],
      });
      // Still refuses while uncaptured issues_found row exists (even with closed voice_slot)
      expect(abortZeroReaderReviewStart(f.repo, f.env, { token: tok }).ok).toBe(false);

      // Replace with genuine verified voice row -> recovers cleanly via voice_slots + empty review-runs/<tok> dir
      fs.writeFileSync(f.reviewLog, JSON.stringify({
        skill: 'adversarial-review', status: 'clean', via: 'ship', completed: true, converged: true,
        timestamp: '2026-12-21T17:44:30.000Z', commit: f.c3.head.slice(0, 7), commit_full: f.c3.head, tree: f.c3.tree,
        review_binding: { state: 'verified', start_wtree: f.c3.tree, end_wtree: f.c3.tree, started_at: '2026-12-21T17:42:30.000Z' },
      }) + '\n');
      // Symlinked merged.jsonl in voice_slot refuses fail-closed
      const mergedPath = path.join(vSlotDir, 'merged.jsonl');
      const targetFile = path.join(f.root, 'real-merged.jsonl');
      fs.writeFileSync(targetFile, '');
      fs.rmSync(mergedPath, { force: true });
      fs.symlinkSync(targetFile, mergedPath);
      expect(abortZeroReaderReviewStart(f.repo, f.env, { token: tok }).ok).toBe(false);
      fs.unlinkSync(mergedPath);
      fs.writeFileSync(mergedPath, '');

      // Symlinked review-runs/<tok> refuses fail-closed; empty regular dir passes
      const runsDir = path.join(f.state, 'review-runs');
      fs.mkdirSync(runsDir, { recursive: true });
      const tokDir = path.join(runsDir, tok);
      const decoyDir = path.join(f.root, 'decoy-runs-dir');
      fs.mkdirSync(decoyDir, { recursive: true });
      fs.rmSync(tokDir, { recursive: true, force: true });
      fs.symlinkSync(decoyDir, tokDir);
      expect(abortZeroReaderReviewStart(f.repo, f.env, { token: tok }).ok).toBe(false);
      fs.unlinkSync(tokDir);
      fs.mkdirSync(tokDir, { recursive: true });

      expect(readBranchRoundSummary(f.repo, f.env)?.unconsumed_starts).toEqual([]);
      const ab = abortZeroReaderReviewStart(f.repo, f.env, { token: tok });
      expect(ab.ok, ab.error).toBe(true);
      expect(fs.existsSync(sf)).toBe(false);
    }
  }, 45_000);

  test('24. Pass-2 regressions: superseded voice checks, superseded_by chains & pending retries, unavailable outside-voice, NEXT: targeted in stage=voices, combined manifests, auxiliary ship rows, incomplete_retry superseded_attempts, and symmetric lab isolation', () => {
    const revTok = 'eeeeeeee-1111-4111-8111-111111111111';
    const vTok1 = 'eeeeeeee-2222-4222-8222-222222222222';
    const vTok2 = 'eeeeeeee-3333-4333-8333-333333333333';

    // (1) Prior-HEAD adversarial-review refuses superseded_attempt that dispatched voices after tokenStartedMs with only pass:review
    {
      const f = makeFixture('feat/p2-sa-voice-prior', 'empty');
      const tok = f.startToken('adversarial-review');
      const sf = path.join(f.startsDir, `${tok}.json`);
      const sd = JSON.parse(fs.readFileSync(sf, 'utf8'));
      sd.started_at = '2026-12-21T17:37:00.000Z';
      fs.writeFileSync(sf, JSON.stringify(sd));
      const curDir = makePassDir(
        f.root, 'p-cur-nv',
        { pass: 'p1', bound_head: f.c3.head, bound_tree: f.c3.tree, log_starts: { 'pass:review': revTok }, readers: [{ reader: 'specialist-batched', stage: 'specialists', state: 'collected', state_at: '2026-12-21T17:40:00.000Z' }] },
        [{ event: 'output', reader: 'specialist-batched', at: '2026-12-21T17:40:00.000Z' }, { event: 'judge', ok: true, at: '2026-12-21T17:41:00.000Z' }],
      );
      const saVoiceDir = makePassDir(
        f.root, 'p-sa-late-voice',
        { pass: 'p1-sa', bound_head: f.c3.head, bound_tree: f.c3.tree, log_starts: { 'pass:review': revTok }, readers: [{ reader: 'adversarial-native', stage: 'voices', state: 'collected', state_at: '2026-12-21T17:39:00.000Z' }] },
        [{ event: 'output', reader: 'adversarial-native', at: '2026-12-21T17:39:00.000Z' }, { event: 'judge', ok: true, at: '2026-12-21T17:39:30.000Z' }],
      );
      f.writeLedger({
        v: 1, branch: f.branch, slug: f.slug, updated_at: '2026-12-21T17:42:00.000Z',
        rounds: [{ id: 'r1', round_kind: 'full', source: 'dispatch', pass_id: 'p1', out: curDir, ledger: path.join(curDir, 'review-ledger.jsonl'), head: f.c3.head, tree: f.c3.tree, wtree: f.c3.tree, started_at: '2026-12-21T17:35:00.000Z', completed_at: '2026-12-21T17:41:00.000Z', status: 'clean', blocking_open: [], evidence_paths: [], superseded_attempts: [{ out: saVoiceDir, at: '2026-12-21T17:39:40.000Z', reason: 'retry' }] }],
        stops: [],
      });
      f.commit(4, 'descendant');
      expect(abortZeroReaderReviewStart(f.repo, f.env, { token: tok }).ok).toBe(false);
    }

    // (2) Dangling/cyclic superseded_by, pending planned retry_of, and unjudged half-executed combined manifest all refuse
    {
      const f = makeFixture('feat/p2-chains-and-combined', 'empty');
      const tok = f.startToken('review');
      const sf = path.join(f.startsDir, `${tok}.json`);
      const sd = JSON.parse(fs.readFileSync(sf, 'utf8'));
      sd.started_at = '2026-12-21T17:50:00.000Z';
      fs.writeFileSync(sf, JSON.stringify(sd));
      f.commit(4, 'descendant');

      const danglingDir = makePassDir(
        f.root, 'p-dangling',
        { pass: 'p-d', voices_only: true, bound_head: f.c3.head, bound_tree: f.c3.tree, log_starts: { 'voices:adversarial-review': vTok1 }, readers: [{ reader: 'adversarial-native', stage: 'voices', state: 'collected', state_at: '2026-12-21T17:40:00.000Z' }, { reader: 'outside-voice', stage: 'voices', state: 'failed', superseded_by: 'missing-target', state_at: '2026-12-21T17:40:10.000Z' }] },
        [{ event: 'output', reader: 'adversarial-native', at: '2026-12-21T17:40:00.000Z' }, { event: 'output', reader: 'outside-voice', review: false, at: '2026-12-21T17:40:10.000Z' }],
      );
      f.writeLedger({ v: 1, branch: f.branch, slug: f.slug, updated_at: '2026-12-21T17:41:00.000Z', rounds: [], voice_slots: [{ head: f.c3.head, tree: f.c3.tree, out: danglingDir, started_at: '2026-12-21T17:39:00.000Z' }], stops: [] });
      expect(abortZeroReaderReviewStart(f.repo, f.env, { token: tok }).ok).toBe(false);

      const plannedRetryDir = makePassDir(
        f.root, 'p-planned-retry',
        { pass: 'p-r', voices_only: true, bound_head: f.c3.head, bound_tree: f.c3.tree, log_starts: { 'voices:adversarial-review': vTok1 }, readers: [{ reader: 'adversarial-native', stage: 'voices', state: 'collected', state_at: '2026-12-21T17:40:00.000Z' }, { reader: 'outside-voice', stage: 'voices', state: 'failed', superseded_by: 'outside-voice-retry', state_at: '2026-12-21T17:40:10.000Z' }, { reader: 'outside-voice-retry', stage: 'voices', retry_of: 'outside-voice', state: 'planned' }] },
        [{ event: 'output', reader: 'adversarial-native', at: '2026-12-21T17:40:00.000Z' }, { event: 'judge', ok: true, at: '2026-12-21T17:40:20.000Z' }],
      );
      f.writeLedger({ v: 1, branch: f.branch, slug: f.slug, updated_at: '2026-12-21T17:41:00.000Z', rounds: [], voice_slots: [{ head: f.c3.head, tree: f.c3.tree, out: plannedRetryDir, started_at: '2026-12-21T17:39:00.000Z' }], stops: [] });
      expect(abortZeroReaderReviewStart(f.repo, f.env, { token: tok }).ok).toBe(false);

      // Half-executed unjudged combined manifest with 0 voice log_starts must NOT forge closedVoices
      const halfCombDir = makePassDir(
        f.root, 'p-half-comb',
        { pass: 'p-hc', bound_head: f.c3.head, bound_tree: f.c3.tree, log_starts: { 'pass:review': revTok }, readers: [{ reader: 'specialist-batched', stage: 'specialists', state: 'collected', state_at: '2026-12-21T17:40:00.000Z' }, { reader: 'adversarial-native', stage: 'voices', state: 'collected', state_at: '2026-12-21T17:41:00.000Z' }, { reader: 'outside-voice', stage: 'voices', state: 'planned' }] },
        [{ event: 'output', reader: 'specialist-batched', at: '2026-12-21T17:40:00.000Z' }, { event: 'output', reader: 'adversarial-native', at: '2026-12-21T17:41:00.000Z' }],
      );
      f.writeLedger({
        v: 1, branch: f.branch, slug: f.slug, updated_at: '2026-12-21T17:42:00.000Z',
        rounds: [{ id: 'rhc', round_kind: 'full', source: 'dispatch', pass_id: 'p-hc', out: halfCombDir, ledger: path.join(halfCombDir, 'review-ledger.jsonl'), head: f.c3.head, tree: f.c3.tree, wtree: f.c3.tree, started_at: '2026-12-21T17:35:00.000Z', completed_at: '2026-12-21T17:41:00.000Z', status: 'clean', blocking_open: [], evidence_paths: [] }],
        stops: [],
      });
      expect(abortZeroReaderReviewStart(f.repo, f.env, { token: tok }).ok).toBe(false);
    }

    // (3) Completed Step-11 pass where outside-voice finished unavailable (review:false + unavailable, unconsumed #2 token, uncaptured unavailable log row) recovers cleanly
    {
      const f = makeFixture('feat/p2-unavail-outside-voice', 'empty');
      const unconsumedVoice2 = f.startToken('adversarial-review');
      const orphanTok = f.startToken('adversarial-review');
      const sf = path.join(f.startsDir, `${orphanTok}.json`);
      const sd = JSON.parse(fs.readFileSync(sf, 'utf8'));
      sd.started_at = '2026-12-21T17:46:00.000Z';
      fs.writeFileSync(sf, JSON.stringify(sd));

      const vDir = makePassDir(
        f.root, 'p-unavail-v',
        {
          pass: 'p-uv', voices_only: true, bound_head: f.c3.head, bound_tree: f.c3.tree,
          log_starts: { 'voices:adversarial-review': vTok1, 'voices:adversarial-review#2': unconsumedVoice2 },
          readers: [
            { reader: 'adversarial-native', role: 'adversarial-native', stage: 'voices', state: 'collected', state_at: '2026-12-21T17:43:00.000Z' },
            { reader: 'outside-voice', role: 'outside-voice', stage: 'voices', state: 'collected', state_at: '2026-12-21T17:44:00.000Z' },
            { reader: 'targeted', role: 'targeted', stage: 'voices', state: 'collected', state_at: '2026-12-21T17:44:10.000Z' },
          ],
        },
        [
          { event: 'output', reader: 'adversarial-native', at: '2026-12-21T17:43:00.000Z' },
          { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timed out', at: '2026-12-21T17:44:00.000Z' },
          { event: 'output', reader: 'targeted', at: '2026-12-21T17:44:10.000Z' },
          { event: 'judge', ok: true, at: '2026-12-21T17:45:00.000Z' },
        ],
      );
      f.writeLedger({ v: 1, branch: f.branch, slug: f.slug, updated_at: '2026-12-21T17:45:00.000Z', rounds: [], voice_slots: [{ head: f.c3.head, tree: f.c3.tree, out: vDir, started_at: '2026-12-21T17:42:00.000Z' }], stops: [] });
      fs.writeFileSync(f.reviewLog, [
        JSON.stringify({ skill: 'adversarial-review', status: 'clean', via: 'ship', completed: true, converged: true, timestamp: '2026-12-21T17:43:30.000Z', commit: f.c3.head.slice(0, 7), commit_full: f.c3.head, tree: f.c3.tree, review_binding: { state: 'verified', start_wtree: f.c3.tree, end_wtree: f.c3.tree, started_at: '2026-12-21T17:42:00.000Z' } }),
        JSON.stringify({ skill: 'adversarial-review', status: 'unavailable', via: 'ship', completed: false, converged: false, timestamp: '2026-12-21T17:44:30.000Z', commit: f.c3.head.slice(0, 7), commit_full: f.c3.head, tree: f.c3.tree, review_binding: { state: 'uncaptured', end_wtree: f.c3.tree } }),
      ].join('\n') + '\n');
      f.commit(4, 'descendant');
      expect(readBranchRoundSummary(f.repo, f.env)?.unconsumed_starts).toEqual([]);
      const ab = abortZeroReaderReviewStart(f.repo, f.env, { token: orphanTok });
      expect(ab.ok, ab.error).toBe(true);
    }

    // (4) NEXT: targeted in stage=voices does NOT forge closedVoices and does NOT block same-HEAD adversarial-review abort;
    //     CLI flags in log_starts key ("pass:adversarial-review --fix-range") DO refuse same-HEAD abort;
    //     completed round with failed incomplete_retry superseded_attempt + review-fix-check/design-review-lite/review-late-defer/ship rows recovers cleanly.
    {
      const f = makeFixture('feat/p2-targeted-and-aux', 'empty');
      const saFailedDir = makePassDir(
        f.root, 'p-sa-failed-retry',
        { pass: 'p1-try1', bound_head: f.c3.head, bound_tree: f.c3.tree, log_starts: { 'pass:review': revTok }, readers: [{ reader: 'specialist-batched', stage: 'specialists', state: 'failed', state_at: '2026-12-21T17:32:00.000Z' }, { reader: 'red-team', stage: 'red-team', state: 'rendered' }] },
        [{ event: 'output', reader: 'specialist-batched', review: false, tree_ok: false, at: '2026-12-21T17:32:00.000Z' }, { event: 'cancelled', reader: 'red-team', at: '2026-12-21T17:32:10.000Z' }],
      );
      const targetedDir = makePassDir(
        f.root, 'p-targeted',
        {
          pass: 'p1', bound_head: f.c3.head, bound_tree: f.c3.tree,
          log_starts: { 'pass:review': revTok },
          sweeps: { voices: { attempt: 1, start: { at: '2026-12-21T17:35:00.000Z' }, end: { at: '2026-12-21T17:38:00.000Z', verdict: 'clean', found: [] } } },
          readers: [{ reader: 'targeted', role: 'targeted', stage: 'voices', state: 'collected', state_at: '2026-12-21T17:37:00.000Z' }],
        },
        [{ event: 'output', reader: 'targeted', role: 'targeted', stage: 'voices', at: '2026-12-21T17:37:00.000Z' }, { event: 'judge', ok: true, at: '2026-12-21T17:38:30.000Z' }],
      );
      f.writeLedger({
        v: 1, branch: f.branch, slug: f.slug, updated_at: '2026-12-21T17:39:00.000Z',
        rounds: [{ id: 'r1', round_kind: 'full', source: 'dispatch', pass_id: 'p1', out: targetedDir, ledger: path.join(targetedDir, 'review-ledger.jsonl'), head: f.c3.head, tree: f.c3.tree, wtree: f.c3.tree, started_at: '2026-12-21T17:33:00.000Z', completed_at: '2026-12-21T17:38:30.000Z', status: 'clean', blocking_open: [], evidence_paths: [], superseded_attempts: [{ out: saFailedDir, at: '2026-12-21T17:32:30.000Z', reason: 'incomplete_retry' }] }],
        stops: [],
      });
      const sameHeadAdv = f.startToken('adversarial-review');
      const ssf = path.join(f.startsDir, `${sameHeadAdv}.json`);
      const ssd = JSON.parse(fs.readFileSync(ssf, 'utf8'));
      ssd.started_at = '2026-12-21T17:40:00.000Z';
      fs.writeFileSync(ssf, JSON.stringify(ssd));
      // Same-HEAD adversarial-review recovers cleanly beside NEXT: targeted + failed incomplete_retry superseded_attempt
      const abSame = abortZeroReaderReviewStart(f.repo, f.env, { token: sameHeadAdv });
      expect(abSame.ok, abSame.error).toBe(true);

      // CLI flag voice key ("pass:adversarial-review --fix-range") refuses same-HEAD adversarial-review abort
      const cliFlagDir = makePassDir(
        f.root, 'p-cli-flag',
        { pass: 'p-cf', bound_head: f.c3.head, bound_tree: f.c3.tree, log_starts: { 'pass:adversarial-review --fix-range': vTok1 }, readers: [{ reader: 'specialist-batched', stage: 'specialists', state: 'collected', state_at: '2026-12-21T17:37:00.000Z' }] },
        [{ event: 'output', reader: 'specialist-batched', at: '2026-12-21T17:37:00.000Z' }, { event: 'judge', ok: true, at: '2026-12-21T17:38:00.000Z' }],
      );
      f.writeLedger({ v: 1, branch: f.branch, slug: f.slug, updated_at: '2026-12-21T17:39:00.000Z', rounds: [{ id: 'rcf', round_kind: 'full', source: 'dispatch', pass_id: 'p-cf', out: cliFlagDir, ledger: path.join(cliFlagDir, 'review-ledger.jsonl'), head: f.c3.head, tree: f.c3.tree, wtree: f.c3.tree, started_at: '2026-12-21T17:33:00.000Z', completed_at: '2026-12-21T17:38:00.000Z', status: 'clean', blocking_open: [], evidence_paths: [] }], stops: [] });
      const sameHeadAdv2 = f.startToken('adversarial-review');
      expect(abortZeroReaderReviewStart(f.repo, f.env, { token: sameHeadAdv2 }).ok).toBe(false);
      fs.unlinkSync(path.join(f.startsDir, `${sameHeadAdv2}.json`));

      // Restore NEXT: targeted round + add auxiliary ship rows + review-fix-check row; uncaptured adversarial-review MUST still refuse
      f.writeLedger({
        v: 1, branch: f.branch, slug: f.slug, updated_at: '2026-12-21T17:39:00.000Z',
        rounds: [{ id: 'r1', round_kind: 'full', source: 'dispatch', pass_id: 'p1', out: targetedDir, ledger: path.join(targetedDir, 'review-ledger.jsonl'), head: f.c3.head, tree: f.c3.tree, wtree: f.c3.tree, started_at: '2026-12-21T17:33:00.000Z', completed_at: '2026-12-21T17:38:30.000Z', status: 'clean', blocking_open: [], evidence_paths: [], superseded_attempts: [{ out: saFailedDir, at: '2026-12-21T17:32:30.000Z', reason: 'incomplete_retry' }] }],
        stops: [],
      });
      const priorRev = f.startToken('review');
      const psf = path.join(f.startsDir, `${priorRev}.json`);
      const psd = JSON.parse(fs.readFileSync(psf, 'utf8'));
      psd.started_at = '2026-12-21T17:45:00.000Z';
      fs.writeFileSync(psf, JSON.stringify(psd));
      f.commit(4, 'descendant');

      // NEXT: targeted must NOT forge closedVoices for an adversarial-review row
      fs.writeFileSync(f.reviewLog, JSON.stringify({ skill: 'adversarial-review', status: 'clean', via: 'ship', timestamp: '2026-12-21T17:38:40.000Z', commit: f.c3.head.slice(0, 7), commit_full: f.c3.head, tree: f.c3.tree, review_binding: { state: 'uncaptured', end_wtree: f.c3.tree } }) + '\n');
      expect(abortZeroReaderReviewStart(f.repo, f.env, { token: priorRev }).ok).toBe(false);

      // review-fix-check, design-review-lite, review-late-defer, and ship rows DO pass under closedReviewRoundOnRev
      fs.writeFileSync(f.reviewLog, [
        JSON.stringify({ skill: 'review-fix-check', status: 'clean', via: 'ship', completed: true, converged: true, timestamp: '2026-12-21T17:38:40.000Z', commit: f.c3.head.slice(0, 7), commit_full: f.c3.head, tree: f.c3.tree, review_binding: { state: 'verified', start_wtree: f.c3.tree, end_wtree: f.c3.tree, started_at: '2026-12-21T17:34:00.000Z' } }),
        JSON.stringify({ skill: 'design-review-lite', status: 'clean', via: 'ship', completed: true, converged: true, timestamp: '2026-12-21T17:38:45.000Z', commit: f.c3.head.slice(0, 7), commit_full: f.c3.head, tree: f.c3.tree, review_binding: { state: 'verified', start_wtree: f.c3.tree, end_wtree: f.c3.tree, started_at: '2026-12-21T17:34:10.000Z' } }),
        JSON.stringify({ skill: 'review-late-defer', status: 'clean', via: 'ship', timestamp: '2026-12-21T17:38:50.000Z', commit: f.c3.head.slice(0, 7), commit_full: f.c3.head, tree: f.c3.tree }),
        JSON.stringify({ skill: 'ship', status: 'clean', via: 'ship', timestamp: '2026-12-21T17:38:55.000Z', commit: f.c3.head.slice(0, 7), commit_full: f.c3.head, tree: f.c3.tree }),
      ].join('\n') + '\n');
      const abPrior = abortZeroReaderReviewStart(f.repo, f.env, { token: priorRev });
      expect(abPrior.ok, abPrior.error).toBe(true);
    }

    // (5) Symmetric lab isolation: stable refuses lab token, lab self-abort stamps tool_channel:"lab", and lab abort row is ignored by stable alreadyAborted
    {
      const f = makeFixture('feat/p2-sym-lab', 'empty');
      const labEnv = { ...f.env, GSTACK_LAB_ACTIVE: '1', GSTACK_LAB_NAME: 'sym-lab' };
      const labRes = f.runBin(REVIEW_LOG, ['--start', 'adversarial-review'], { env: labEnv });
      expect(labRes.code, labRes.err).toBe(0);
      const labTok = labRes.out.trim();
      expect(labTok).toMatch(/^[0-9a-f-]{36}$/i);
      expect(abortZeroReaderReviewStart(f.repo, f.env, { token: labTok }).ok).toBe(false);
      const labAb = abortZeroReaderReviewStart(f.repo, labEnv, { token: labTok, reason: 'lab self abort' });
      expect(labAb.ok, labAb.error).toBe(true);
      const rows = fs.readFileSync(f.reviewLog, 'utf8').trim().split('\n').map(l => JSON.parse(l));
      expect(rows.some((r: any) => r.aborted_token === labTok && r.tool_channel === 'lab')).toBe(true);
      // Lab-stamped abort-start row for a stable token must NOT mark alreadyAborted in stable
      const stTok = f.startToken('review');
      fs.appendFileSync(f.reviewLog, JSON.stringify({ event: 'abort-start', skill: 'review-start-abort', via: 'abort-start', status: 'aborted', aborted_token: stTok, tool_channel: 'lab', lab_name: 'sym-lab' }) + '\n');
      const stAb = abortZeroReaderReviewStart(f.repo, f.env, { token: stTok, reason: 'stable abort writes stable row' });
      expect(stAb.ok, stAb.error).toBe(true);
      expect(stAb.resumed).toBe(false);
      const rows2 = fs.readFileSync(f.reviewLog, 'utf8').trim().split('\n').map(l => JSON.parse(l));
      expect(rows2.some((r: any) => r.aborted_token === stTok && r.tool_channel !== 'lab')).toBe(true);
    }
  }, 45_000);

  test('25. Pass-3 subtraction regressions: incomplete judged rounds, re-rendered voice briefs, failed readers, combined unavailable outside-voice, voice_slot tree check, and post-merge superseded-ancestor adversarial-review abort', () => {
    const revTok = '11111111-5555-4555-8555-111111111111';
    const vTok1 = '22222222-5555-4555-8555-222222222222';

    // (1) Incomplete judged rounds & voice_slots MUST fail closed even when review-ledger.jsonl has judge(ok:true)
    {
      const f = makeFixture('feat/p3-incomplete-judged', 'empty');
      const tok = f.startToken('adversarial-review');
      const sf = path.join(f.startsDir, `${tok}.json`);
      const sd = JSON.parse(fs.readFileSync(sf, 'utf8'));
      sd.started_at = '2026-12-21T18:00:00.000Z';
      fs.writeFileSync(sf, JSON.stringify(sd));

      // (1a) specialist-batched=collected + red-team=planned + judge(ok:true)
      const plannedRtDir = makePassDir(
        f.root, 'p3-planned-rt',
        {
          pass: 'p-rt-planned', bound_head: f.c3.head, bound_tree: f.c3.tree,
          log_starts: { 'pass:review': revTok },
          readers: [
            { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'collected', state_at: '2026-12-21T17:40:00.000Z' },
            { reader: 'red-team', role: 'red-team', stage: 'red-team', state: 'planned' },
          ],
        },
        [{ event: 'output', reader: 'specialist-batched', at: '2026-12-21T17:40:00.000Z' }, { event: 'judge', ok: true, at: '2026-12-21T17:41:00.000Z' }],
      );
      f.writeLedger({ v: 1, branch: f.branch, slug: f.slug, updated_at: '2026-12-21T17:41:00.000Z', rounds: [{ id: 'r1', round_kind: 'full', source: 'dispatch', pass_id: 'p-rt-planned', out: plannedRtDir, ledger: path.join(plannedRtDir, 'review-ledger.jsonl'), head: f.c3.head, tree: f.c3.tree, wtree: f.c3.tree, started_at: '2026-12-21T17:35:00.000Z', completed_at: '2026-12-21T17:41:00.000Z', status: 'clean', blocking_open: [], evidence_paths: [] }], stops: [] });
      expect(abortZeroReaderReviewStart(f.repo, f.env, { token: tok }).ok).toBe(false);

      // (1b) specialist-batched=collected + red-team=rendered/cancelled + judge(ok:true)
      const cancelledRtDir = makePassDir(
        f.root, 'p3-cancelled-rt',
        {
          pass: 'p-rt-cancelled', bound_head: f.c3.head, bound_tree: f.c3.tree,
          log_starts: { 'pass:review': revTok },
          readers: [
            { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'collected', state_at: '2026-12-21T17:40:00.000Z' },
            { reader: 'red-team', role: 'red-team', stage: 'red-team', state: 'rendered' },
          ],
        },
        [
          { event: 'output', reader: 'specialist-batched', at: '2026-12-21T17:40:00.000Z' },
          { event: 'rendered', reader: 'red-team', at: '2026-12-21T17:40:10.000Z' },
          { event: 'cancelled', reader: 'red-team', at: '2026-12-21T17:40:20.000Z' },
          { event: 'judge', ok: true, at: '2026-12-21T17:41:00.000Z' },
        ],
      );
      f.writeLedger({ v: 1, branch: f.branch, slug: f.slug, updated_at: '2026-12-21T17:41:00.000Z', rounds: [{ id: 'r1', round_kind: 'full', source: 'dispatch', pass_id: 'p-rt-cancelled', out: cancelledRtDir, ledger: path.join(cancelledRtDir, 'review-ledger.jsonl'), head: f.c3.head, tree: f.c3.tree, wtree: f.c3.tree, started_at: '2026-12-21T17:35:00.000Z', completed_at: '2026-12-21T17:41:00.000Z', status: 'clean', blocking_open: [], evidence_paths: [] }], stops: [] });
      expect(abortZeroReaderReviewStart(f.repo, f.env, { token: tok }).ok).toBe(false);

      // (1c) voice_slot with adversarial-native=rendered/cancelled + outside-voice=planned + judge(ok:true) on prior HEAD
      const vSlotIncompleteDir = makePassDir(
        f.root, 'p3-vslot-inc',
        {
          pass: 'p-v-inc', voices_only: true, bound_head: f.c3.head, bound_tree: f.c3.tree,
          log_starts: { 'voices:adversarial-review': vTok1 },
          readers: [
            { reader: 'adversarial-native', role: 'adversarial-native', stage: 'voices', state: 'rendered' },
            { reader: 'outside-voice', role: 'outside-voice', stage: 'voices', state: 'planned' },
          ],
        },
        [
          { event: 'rendered', reader: 'adversarial-native', at: '2026-12-21T17:40:10.000Z' },
          { event: 'cancelled', reader: 'adversarial-native', at: '2026-12-21T17:40:20.000Z' },
          { event: 'judge', ok: true, at: '2026-12-21T17:41:00.000Z' },
        ],
      );
      f.writeLedger({ v: 1, branch: f.branch, slug: f.slug, updated_at: '2026-12-21T17:41:00.000Z', rounds: [], voice_slots: [{ head: f.c3.head, tree: f.c3.tree, out: vSlotIncompleteDir, started_at: '2026-12-21T17:40:00.000Z' }], stops: [] });
      f.commit(4, 'descendant');
      expect(abortZeroReaderReviewStart(f.repo, f.env, { token: tok }).ok).toBe(false);
    }

    // (2) Cancelled-then-re-rendered voice reader (rendered -> cancelled -> rendered -> judge) MUST refuse same-HEAD adversarial-review abort
    {
      const f = makeFixture('feat/p3-rerendered-voice', 'empty');
      const tok = f.startToken('adversarial-review');
      const sf = path.join(f.startsDir, `${tok}.json`);
      const sd = JSON.parse(fs.readFileSync(sf, 'utf8'));
      sd.started_at = '2026-12-21T18:00:00.000Z';
      fs.writeFileSync(sf, JSON.stringify(sd));

      const rerenderDir = makePassDir(
        f.root, 'p3-rerender-v',
        {
          pass: 'p-rr', bound_head: f.c3.head, bound_tree: f.c3.tree,
          log_starts: { 'pass:review': revTok },
          readers: [
            { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'collected', state_at: '2026-12-21T17:40:00.000Z' },
            { reader: 'adversarial-native', role: 'adversarial-native', stage: 'voices', state: 'rendered' },
          ],
        },
        [
          { event: 'output', reader: 'specialist-batched', at: '2026-12-21T17:40:00.000Z' },
          { event: 'rendered', reader: 'adversarial-native', at: '2026-12-21T17:40:10.000Z' },
          { event: 'cancelled', reader: 'adversarial-native', at: '2026-12-21T17:40:20.000Z' },
          { event: 'rendered', reader: 'adversarial-native', at: '2026-12-21T17:40:30.000Z' },
          { event: 'judge', ok: true, at: '2026-12-21T17:41:00.000Z' },
        ],
      );
      f.writeLedger({ v: 1, branch: f.branch, slug: f.slug, updated_at: '2026-12-21T17:41:00.000Z', rounds: [{ id: 'r1', round_kind: 'full', source: 'dispatch', pass_id: 'p-rr', out: rerenderDir, ledger: path.join(rerenderDir, 'review-ledger.jsonl'), head: f.c3.head, tree: f.c3.tree, wtree: f.c3.tree, started_at: '2026-12-21T17:35:00.000Z', completed_at: '2026-12-21T17:41:00.000Z', status: 'clean', blocking_open: [], evidence_paths: [] }], stops: [] });
      expect(abortZeroReaderReviewStart(f.repo, f.env, { token: tok }).ok).toBe(false);
    }

    // (3) Closed combined Step 9 + Step 11 manifest with --unavailable outside-voice (unconsumed voices:adversarial-review#2)
    //     recovers cleanly even when orphan token started before Step 11 completed (strictlyPrior=false),
    //     while an unconsumed pass:review token still refuses fail-closed.
    {
      const f = makeFixture('feat/p3-combined-unavail-ov', 'empty');
      const unconsumedVoice2 = f.startToken('adversarial-review');
      const orphanTok = f.startToken('review');
      const sf = path.join(f.startsDir, `${orphanTok}.json`);
      const sd = JSON.parse(fs.readFileSync(sf, 'utf8'));
      sd.started_at = '2026-12-21T17:42:00.000Z';
      fs.writeFileSync(sf, JSON.stringify(sd));

      const combDir = makePassDir(
        f.root, 'p3-comb-unavail',
        {
          pass: 'p-cu', bound_head: f.c3.head, bound_tree: f.c3.tree,
          log_starts: { 'pass:review': revTok, 'voices:adversarial-review': vTok1, 'voices:adversarial-review#2': unconsumedVoice2 },
          readers: [
            { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'collected', state_at: '2026-12-21T17:40:00.000Z' },
            { reader: 'adversarial-native', role: 'adversarial-native', stage: 'voices', state: 'collected', state_at: '2026-12-21T17:43:00.000Z' },
            { reader: 'outside-voice', role: 'outside-voice', stage: 'voices', state: 'collected', state_at: '2026-12-21T17:44:00.000Z' },
          ],
        },
        [
          { event: 'output', reader: 'specialist-batched', at: '2026-12-21T17:40:00.000Z' },
          { event: 'output', reader: 'adversarial-native', at: '2026-12-21T17:43:00.000Z' },
          { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timed out', at: '2026-12-21T17:44:00.000Z' },
          { event: 'judge', ok: true, at: '2026-12-21T17:45:00.000Z' },
        ],
      );
      f.writeLedger({ v: 1, branch: f.branch, slug: f.slug, updated_at: '2026-12-21T17:45:00.000Z', rounds: [{ id: 'r1', round_kind: 'full', source: 'dispatch', pass_id: 'p-cu', out: combDir, ledger: path.join(combDir, 'review-ledger.jsonl'), head: f.c3.head, tree: f.c3.tree, wtree: f.c3.tree, started_at: '2026-12-21T17:35:00.000Z', completed_at: '2026-12-21T17:45:00.000Z', status: 'clean', blocking_open: [], evidence_paths: [] }], stops: [] });
      f.commit(4, 'descendant');
      const ab = abortZeroReaderReviewStart(f.repo, f.env, { token: orphanTok });
      expect(ab.ok, ab.error).toBe(true);

      // Negative control: unconsumed pass:review token MUST still refuse even when outside-voice is unavailable
      const fBad = makeFixture('feat/p3-comb-unconsumed-rev', 'empty');
      const unconsumedRev = fBad.startToken('review');
      const unconsumedVoice2b = fBad.startToken('adversarial-review');
      const orphanTok2 = fBad.startToken('review');
      const combBadDir = makePassDir(
        fBad.root, 'p3-comb-bad-rev',
        {
          pass: 'p-cu-bad', bound_head: fBad.c3.head, bound_tree: fBad.c3.tree,
          log_starts: { 'pass:review': unconsumedRev, 'voices:adversarial-review': vTok1, 'voices:adversarial-review#2': unconsumedVoice2b },
          readers: [
            { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'collected', state_at: '2026-12-21T17:40:00.000Z' },
            { reader: 'adversarial-native', role: 'adversarial-native', stage: 'voices', state: 'collected', state_at: '2026-12-21T17:43:00.000Z' },
            { reader: 'outside-voice', role: 'outside-voice', stage: 'voices', state: 'collected', state_at: '2026-12-21T17:44:00.000Z' },
          ],
        },
        [
          { event: 'output', reader: 'specialist-batched', at: '2026-12-21T17:40:00.000Z' },
          { event: 'output', reader: 'adversarial-native', at: '2026-12-21T17:43:00.000Z' },
          { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timed out', at: '2026-12-21T17:44:00.000Z' },
          { event: 'judge', ok: true, at: '2026-12-21T17:45:00.000Z' },
        ],
      );
      fBad.writeLedger({ v: 1, branch: fBad.branch, slug: fBad.slug, updated_at: '2026-12-21T17:45:00.000Z', rounds: [{ id: 'r1', round_kind: 'full', source: 'dispatch', pass_id: 'p-cu-bad', out: combBadDir, ledger: path.join(combBadDir, 'review-ledger.jsonl'), head: fBad.c3.head, tree: fBad.c3.tree, wtree: fBad.c3.tree, started_at: '2026-12-21T17:35:00.000Z', completed_at: '2026-12-21T17:45:00.000Z', status: 'clean', blocking_open: [], evidence_paths: [] }], stops: [] });
      fBad.commit(4, 'descendant');
      expect(abortZeroReaderReviewStart(fBad.repo, fBad.env, { token: orphanTok2 }).ok).toBe(false);
    }

    // (4) Active manifest reader in state="failed" with missing/malformed state_at, pre-failure output, or missing output.at MUST refuse fail-closed
    {
      const f = makeFixture('feat/p3-failed-reader', 'empty');
      const tok = f.startToken('adversarial-review');
      const sf = path.join(f.startsDir, `${tok}.json`);
      const sd = JSON.parse(fs.readFileSync(sf, 'utf8'));
      sd.started_at = '2026-12-21T18:00:00.000Z';
      fs.writeFileSync(sf, JSON.stringify(sd));

      const failCases: Array<{ name: string; reader: Record<string, unknown>; ev: Record<string, unknown>[] }> = [
        {
          name: 'missing-state-at',
          reader: { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'failed' },
          ev: [{ event: 'output', reader: 'specialist-batched', at: '2026-12-21T17:40:00.000Z' }, { event: 'judge', ok: true, at: '2026-12-21T17:41:00.000Z' }],
        },
        {
          name: 'malformed-state-at',
          reader: { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'failed', state_at: 'not-an-iso-ts' },
          ev: [{ event: 'output', reader: 'specialist-batched', at: '2026-12-21T17:40:00.000Z' }, { event: 'judge', ok: true, at: '2026-12-21T17:41:00.000Z' }],
        },
        {
          name: 'pre-failure-output',
          reader: { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'failed', state_at: '2026-12-21T17:40:30.000Z' },
          ev: [{ event: 'output', reader: 'specialist-batched', at: '2026-12-21T17:40:00.000Z' }, { event: 'judge', ok: true, at: '2026-12-21T17:41:00.000Z' }],
        },
        {
          name: 'missing-output-at',
          reader: { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'failed', state_at: '2026-12-21T17:39:00.000Z' },
          ev: [{ event: 'output', reader: 'specialist-batched' }, { event: 'judge', ok: true, at: '2026-12-21T17:41:00.000Z' }],
        },
      ];
      for (const fc of failCases) {
        const failDir = makePassDir(
          f.root, `p3-failed-${fc.name}`,
          { pass: 'p-fail', bound_head: f.c3.head, bound_tree: f.c3.tree, log_starts: { 'pass:review': revTok }, readers: [fc.reader] },
          fc.ev,
        );
        f.writeLedger({ v: 1, branch: f.branch, slug: f.slug, updated_at: '2026-12-21T17:41:00.000Z', rounds: [{ id: 'r1', round_kind: 'full', source: 'dispatch', pass_id: 'p-fail', out: failDir, ledger: path.join(failDir, 'review-ledger.jsonl'), head: f.c3.head, tree: f.c3.tree, wtree: f.c3.tree, started_at: '2026-12-21T17:35:00.000Z', completed_at: '2026-12-21T17:41:00.000Z', status: 'clean', blocking_open: [], evidence_paths: [] }], stops: [] });
        expect(abortZeroReaderReviewStart(f.repo, f.env, { token: tok }).ok, fc.name).toBe(false);
      }
    }

    // (5) voice_slot with matching v.head and missing or mismatched v.tree MUST refuse fail-closed (even when manifest omits bound_tree)
    {
      const f = makeFixture('feat/p3-vslot-tree', 'empty');
      const tok = f.startToken('review');
      const sf = path.join(f.startsDir, `${tok}.json`);
      const sd = JSON.parse(fs.readFileSync(sf, 'utf8'));
      sd.started_at = '2026-12-21T18:00:00.000Z';
      fs.writeFileSync(sf, JSON.stringify(sd));

      const vDir = makePassDir(
        f.root, 'p3-vslot-nobound',
        {
          pass: 'p-vn', voices_only: true,
          log_starts: { 'voices:adversarial-review': vTok1 },
          readers: [{ reader: 'adversarial-native', role: 'adversarial-native', stage: 'voices', state: 'collected', state_at: '2026-12-21T17:40:00.000Z' }],
        },
        [{ event: 'output', reader: 'adversarial-native', at: '2026-12-21T17:40:00.000Z' }, { event: 'judge', ok: true, at: '2026-12-21T17:41:00.000Z' }],
      );
      f.commit(4, 'descendant');
      for (const badSlot of [
        { head: f.c3.head, tree: f.c1.tree, out: vDir, started_at: '2026-12-21T17:39:00.000Z' },
        { head: f.c3.head, out: vDir, started_at: '2026-12-21T17:39:00.000Z' },
      ]) {
        f.writeLedger({ v: 1, branch: f.branch, slug: f.slug, updated_at: '2026-12-21T17:41:00.000Z', rounds: [], voice_slots: [badSlot], stops: [] });
        expect(abortZeroReaderReviewStart(f.repo, f.env, { token: tok }).ok).toBe(false);
      }
    }

    // (6) Superseded-ancestor zero-reader adversarial-review start token at H_old recovers cleanly after real merge of main advances branch to H_new
    {
      const f = makeFixture('feat/p3-merge-main-adv', 'two-clean');
      const pOldDir = makePassDir(
        f.root, 'p3-old-step9',
        {
          pass: 'p-old', bound_head: f.c3.head, bound_tree: f.c3.tree,
          log_starts: { 'pass:review': revTok },
          sweeps: { specialists: { attempt: 1, start: { at: '2026-12-21T17:35:30.000Z' }, end: { at: '2026-12-21T17:40:30.000Z', verdict: 'clean', found: [] } } },
          readers: [
            { reader: 'specialist-batched', role: 'specialist-batched', stage: 'specialists', state: 'collected', state_at: '2026-12-21T17:40:00.000Z' },
            { reader: 'adversarial-native', role: 'adversarial-native', stage: 'voices', state: 'planned' },
          ],
        },
        [{ event: 'output', reader: 'specialist-batched', at: '2026-12-21T17:40:00.000Z' }, { event: 'judge', ok: true, at: '2026-12-21T17:41:00.000Z' }],
      );
      f.writeLedger({
        v: 1, branch: f.branch, slug: f.slug, updated_at: '2026-12-21T17:41:00.000Z',
        rounds: [
          { id: 'r1', round_kind: 'full', source: 'dispatch', pass_id: 'p1', head: f.c1.head, tree: f.c1.tree, wtree: f.c1.tree, started_at: '2026-12-21T17:00:00.000Z', completed_at: '2026-12-21T17:05:00.000Z', status: 'clean', blocking_open: [], evidence_paths: [] },
          { id: 'r2', round_kind: 'full', source: 'dispatch', pass_id: 'p-old', out: pOldDir, ledger: path.join(pOldDir, 'review-ledger.jsonl'), head: f.c3.head, tree: f.c3.tree, wtree: f.c3.tree, started_at: '2026-12-21T17:35:00.000Z', completed_at: '2026-12-21T17:41:00.000Z', status: 'clean', blocking_open: [], evidence_paths: [] },
        ],
        stops: [],
      });
      fs.writeFileSync(f.reviewLog, JSON.stringify({
        skill: 'review', via: 'ship', pass: 2, status: 'clean', completed: true, converged: true,
        timestamp: '2026-12-21T17:41:00.000Z', commit: f.c3.head.slice(0, 7), commit_full: f.c3.head, tree: f.c3.tree,
        review_binding: { state: 'verified', start_wtree: f.c3.tree, end_wtree: f.c3.tree, started_at: '2026-12-21T17:35:00.000Z' },
      }) + '\n');

      // Record zero-reader adversarial-review start token at H_old (f.c3.head)
      const advOldTok = f.startToken('adversarial-review');
      const advSf = path.join(f.startsDir, `${advOldTok}.json`);
      const advSd = JSON.parse(fs.readFileSync(advSf, 'utf8'));
      advSd.started_at = '2026-12-21T17:42:00.000Z';
      fs.writeFileSync(advSf, JSON.stringify(advSd));

      // Advance main with a new commit and merge main into the feature branch -> descendant merge commit H_new
      f.git(['checkout', '-q', 'main']);
      fs.writeFileSync(path.join(f.repo, 'base-update.ts'), 'export const base = 1;\n');
      f.git(['add', 'base-update.ts']);
      f.git(['commit', '-q', '-m', 'main base update']);
      f.git(['checkout', '-q', f.branch]);
      f.git(['merge', '-q', '--no-ff', 'main', '-m', 'merge main into feature']);
      const hNew = f.git(['rev-parse', 'HEAD']).toLowerCase();
      expect(hNew).not.toBe(f.c3.head);

      // Authorize single-use exact-head read_only_review on H_new
      const auth = f.runBin(APPROVALS, ['add', '--ask', `read_only ${hNew}`, '--scope', `read_only_review ${hNew}`, '--words', `Approved read-only at ${hNew}`, '--by', 'Maintainer']);
      expect(auth.code, auth.err).toBe(0);

      // Dead ancestor adversarial-review start token is filtered out and does NOT deadlock H_new
      expect(readBranchRoundSummary(f.repo, f.env)?.unconsumed_starts).toEqual([]);
      const gate = evaluateDispatchGate(f.repo, f.env, { kind: 'plan', nextStep: 'full', readOnly: true, pass: 2, last: 'full' });
      expect(gate?.allowed).toBe(true);
      expect(gate?.mode).toBe('read-only-verify');

      // Explicit --abort-start at H_new aborts the H_old adversarial-review token cleanly with durable audit row
      const ab = f.runBin(REVIEW_LOG, ['--abort-start', advOldTok, '--reason', 'superseded ancestor adversarial-review after base merge']);
      expect(ab.code, ab.err).toBe(0);
      expect(ab.out).toContain(`REVIEW_START_ABORTED: token=${advOldTok} skill=adversarial-review`);
      expect(ab.out).toContain(`aborted_head=${f.c3.head.slice(0, 12)}`);
      expect(fs.existsSync(advSf)).toBe(false);
    }
  }, 45_000);
});
