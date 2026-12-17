import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { abortZeroReaderReviewStart, readBranchRoundSummary } from '../lib/branch-review-rounds';
import { runScriptSync } from '../lib/script-invocation';
import { spawnSync } from '../lib/spawn-sync';

const ROOT = path.resolve(import.meta.dir, '..');
const BIN_DIR = path.join(ROOT, 'bin');
const REVIEW_LOG = path.join(BIN_DIR, 'gstack-review-log');
const REVIEW_READ = path.join(BIN_DIR, 'gstack-review-read');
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
  test('1. 0-reader orphan start at rounds=2/2 + read_only_review deadlocks before abort and recovers cleanly', () => {
    const f = makeFixture('feat/orphan-readonly', 'two-clean');
    const auth = f.runBin(APPROVALS, ['add', '--ask', `read_only ${f.c3.head}`, '--scope', `read_only_review ${f.c3.head}`, '--words', `Approved read-only at ${f.c3.head}`, '--by', 'Captain']);
    expect(auth.code, auth.err).toBe(0);

    const tok = f.startToken('review');
    const savedStart = JSON.parse(fs.readFileSync(path.join(f.startsDir, `${tok}.json`), 'utf8'));
    expect(savedStart.head).toBe(f.c3.head);
    expect(savedStart.tree).toBe(f.c3.tree);

    const outBlocked = path.join(f.root, 'out-blocked');
    fs.mkdirSync(outBlocked);
    const blocked = f.runBin(REVIEW_DISPATCH, ['pass', '--base', 'main', '--out', outBlocked, '--pass', 'p3', '--diff-base', f.c2.head, '--', '--pass', '2', '--last', 'full', '--fixed-below', '--range-base', f.c2.head, '--pass1-depth', 'light', '--read-only']);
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
    const recovered = f.runBin(REVIEW_DISPATCH, ['pass', '--base', 'main', '--out', outRecovered, '--pass', 'p3', '--diff-base', f.c2.head, '--', '--pass', '2', '--last', 'full', '--fixed-below', '--range-base', f.c2.head, '--pass1-depth', 'light', '--read-only']);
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
      const tok = f.startToken('edge-case-audit');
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
      expect(res.err).toContain('does not match HEAD');
      expect(fs.existsSync(path.join(f.startsDir, `${tok}.json`))).toBe(true);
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
});
