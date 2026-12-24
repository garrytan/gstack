import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { branchRoundsPath, readBranchRoundSummary, reviewRecordIds } from '../lib/branch-review-rounds';
import { checkReviewSummary, evaluateReviewRun, releaseReviewProblem, saveFinishReviewContext } from '../lib/review-eligibility';
import { DEFAULT_POLICY, MERGE_KEY_VERSION } from '../lib/ship-policy';
import { CHECK_IDS } from '../lib/pregate';
import { bindReceipt, extractReceipt, orderReceipt, renderReceiptBlock, validateReceipt } from '../lib/ship-receipt';
import { abandonMarker, placeRunEntry, runStub, stopMarker } from '../lib/pr-review-history';
import { ready, type QueueContext } from '../lib/ship-queue';
import { landDirect, verifyPin } from '../lib/ship-queue-land-direct';
import { cleanup, makeFixtureRepo, runBin, type FixtureRepo } from './helpers/restamp-fixture';

const repos: FixtureRepo[] = [];
afterEach(() => { while (repos.length) cleanup(repos.pop()!); });
const branch = 'review-proof';
const pass = { skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', completed: true, converged: true, findings: [] };
const json = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));
const write = (file: string, data: unknown) => fs.writeFileSync(file, JSON.stringify(data) + '\n');
const lines = (file: string) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(s => JSON.parse(s));

function fixture() {
  const repo = makeFixtureRepo({ policy: {
    ...DEFAULT_POLICY, merge: 'direct', release_tool: null, release_outputs: [], min_gstack_version: MERGE_KEY_VERSION,
    changelog_fragments: { dir: 'changelog.d', required_checks: ['unit-tests'] },
  } });
  repos.push(repo);
  repo.reviewed = false;
  Object.assign(repo.env, { GSTACK_MODEL_FAMILY: 'google', GSTACK_SESSION_KIND: 'spawned' });
  const { git, work, root } = repo;
  fs.mkdirSync(repo.home, { recursive: true });
  fs.writeFileSync(path.join(repo.home, '.redact-prepush-prompted'), '');
  fs.mkdirSync(path.join(work, 'changelog.d'), { recursive: true });
  fs.writeFileSync(path.join(work, 'changelog.d', 'README.md'), '# changelog\n');
  fs.writeFileSync(path.join(work, 'worker.ts'), 'export const size = -1;\n');
  git('add', '.');
  git('commit', '-qm', 'base files');
  git('push', '-q', 'origin', 'main');
  git('checkout', '-qb', branch);
  fs.writeFileSync(path.join(work, 'changelog.d', `${branch}.md`), 'Check the buffer size.\n');
  fs.writeFileSync(path.join(work, 'worker.ts'), 'export const size = 0;\n');
  git('add', '.');
  git('commit', '-qm', 'first version');
  const call = (tool: string, ...args: string[]) => runBin(repo, `gstack-${tool}`, args);
  const ok = (tool: string, ...args: string[]) => {
    const r = call(tool, ...args);
    expect(r.status, `${tool} ${args[0]}: ${r.err} ${r.out}`).toBe(0);
    return r.out.trim();
  };
  const log = path.join(repo.home, 'projects', ok('slug', '--get', 'SLUG'), `${branch}-reviews.jsonl`);
  const start = () => ok('review-log', '--start', 'review');
  ok('review-log', '--finish', start(), JSON.stringify({ ...pass, converged: false, findings: [{ id: 'first', action: 'fixed', severity: 'CRITICAL' }] }));
  fs.writeFileSync(path.join(work, 'worker.ts'), 'export const size = 1;\n');
  git('commit', '-qam', 'fix size');
  git('push', '-qu', 'origin', branch);
  const head = git('rev-parse', 'HEAD');
  const tree = git('rev-parse', 'HEAD^{tree}');
  const run = path.join(root, 'second');
  fs.mkdirSync(run);
  const since = new Date().toISOString();
  const primary = path.join(run, 'p1');
  const ledger = path.join(primary, 'review-ledger.jsonl');
  const judged = path.join(primary, 'judged.jsonl');
  const summary = path.join(run, 'summary.json');
  const summarize = (...extra: string[]) => call('review-scope', 'summary', '--run', run, '--base', 'main', '--since', since, '--json', '--out', summary, ...extra);
  const changeRow = (patch: object) => {
    const rows = lines(log);
    Object.assign(rows[1], patch);
    fs.writeFileSync(log, rows.map(r => JSON.stringify(r) + '\n').join(''));
  };
  return { repo, work, root, log, head, tree, run, since, primary, ledger, judged, summary, call, ok, start, summarize, changeRow };
}

type Fixture = ReturnType<typeof fixture>;

function pipeline(f: Fixture) {
  const { run, tree, head, work, call } = f;
  const body = path.join(run, 'body.md');
  const ci = path.join(run, 'ci.json');
  const pregate = path.join(run, 'pregate.json');
  const pr = '42';
  const checks = [{ name: 'unit-tests', conclusion: 'SUCCESS', status: 'COMPLETED' }];
  write(ci, { head, checks });
  write(pregate, { schema_version: 1, head, tree, base: 'main', generated_at: new Date().toISOString(), verdict: 'pass',
    checks: CHECK_IDS.map(id => ({ id, status: 'pass' })), requires_remote: [] });
  const issue = (...args: string[]) => {
    fs.writeFileSync(body, 'Check size.\n\n<!-- gstack:agent-notes -->\n');
    return call('ship-receipt', 'write', '--pr', pr, '--head', head, '--base', 'main', '--ci', `@${ci}`, '--pregate', pregate,
      '--review-loop', `@${f.summary}`, '--outside-voice', `@${path.join(run, 'voice.json')}`, '--ledger', f.ledger, '--run', 'second', '--body', body, ...args);
  };
  const text = () => fs.readFileSync(body, 'utf8');
  const ctx: QueueContext = { repoRoot: work, base: 'main', gh: ([cmd, sub = '']) => {
    const ok = (v: unknown) => ({ ok: true, out: JSON.stringify(v) });
    if (cmd === 'pr' && sub === 'view') return ok({ state: 'OPEN', headRefOid: head, body: text(), mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
      title: 'Check size', url: 'https://github.com/example/app/pull/42', headRefName: branch, isCrossRepository: false, baseRefName: 'main' });
    if (cmd === 'pr' && sub === 'checks') return ok([{ name: 'unit-tests', state: 'SUCCESS', bucket: 'pass', workflow: 'ci' }]);
    if (cmd === 'api' && sub.includes('check-runs')) return ok({ total_count: 1, check_runs: [{ ...checks[0], id: 1, status: 'completed', conclusion: 'success', completed_at: new Date().toISOString(), app: { id: 1 } }] });
    if (cmd === 'api' && sub.includes('actions/runs')) return ok({ total_count: 0, workflow_runs: [] });
    if (cmd === 'api' && /\/status(\?|$)/.test(sub)) return ok({ total_count: 0, statuses: [] });
    return ok([]);
  } };
  const withState = <T>(fn: () => T): T => {
    const prevHome = process.env.GSTACK_HOME;
    const prevRoot = process.env.GSTACK_STATE_ROOT;
    process.env.GSTACK_HOME = f.repo.home;
    process.env.GSTACK_STATE_ROOT = f.repo.home;
    try { return fn(); } finally {
      if (prevHome === undefined) delete process.env.GSTACK_HOME; else process.env.GSTACK_HOME = prevHome;
      if (prevRoot === undefined) delete process.env.GSTACK_STATE_ROOT; else process.env.GSTACK_STATE_ROOT = prevRoot;
    }
  };
  const verify = (refusal?: string) => {
    const v = call('ship-receipt', 'verify', '--body', body, '--root', work, '--json');
    expect(v.status === 0, v.err + v.out).toBe(!refusal);
    const opts = { pr, pin: head, dryRun: true, acceptGateDispositions: [] };
    const results = withState(() => [bindReceipt(text(), pr, [head]), ready(ctx, { pr, pregate }), verifyPin(ctx, opts), landDirect(ctx, opts)]);
    for (const result of results) {
      expect(result.ok, JSON.stringify(result)).toBe(!refusal);
      if (refusal) expect(JSON.stringify(result)).toContain(refusal);
    }
  };
  const landing = () => {
    const opts = { pr, pin: head, dryRun: true, acceptGateDispositions: [] };
    return withState(() => [ready(ctx, { pr, pregate }), verifyPin(ctx, opts), landDirect(ctx, opts)]);
  };
  const refusesToLand = (code: string) => {
    const v = call('ship-receipt', 'verify', '--body', body, '--root', work, '--json');
    expect(v.status, v.err + v.out).toBe(1);
    expect(v.err).toContain(code);
    for (const result of landing()) {
      expect(result.ok, JSON.stringify(result)).toBe(false);
      expect(JSON.stringify(result)).toContain(code);
    }
  };
  return { issue, verify, landing, refusesToLand, text, body };
}

describe.skipIf(process.platform === 'win32')('review evidence across logging, release and landing', () => {
  test('invalid new ship rows cannot consume a review start or silently omit blockers', () => {
    const f = fixture();
    const token = f.start();
    const finish = (patch: object) => f.call('review-log', '--finish', token, JSON.stringify({ ...pass, ...patch }));
    for (const bad of [{ pass: undefined }, { pass: '1' }, { pass: 0 }, { review_scope: 'unknown' }, { review_scope: undefined }]) {
      expect(finish(bad).err).toContain('REVIEW_METADATA_MISSING');
    }
    for (const bad of [{ critical: 4 }, { issues_found: 3 }, { critical: 1, findings: [{ action: 'fixed', severity: 'INFORMATIONAL' }] }]) {
      expect(finish(bad).err).toContain('REVIEW_CRITICAL_WITHOUT_FINDINGS');
    }
    const derivedFile = path.join(f.run, 'derived-findings.jsonl');
    fs.writeFileSync(derivedFile, JSON.stringify({ fingerprint: 'worker.ts:1:check', severity: 'CRITICAL', action: 'open', blocking: true }) + '\n');
    expect(f.call('review-log', '--finish', token, '--findings', derivedFile, JSON.stringify({ ...pass, findings: undefined, completed: true, converged: false, critical: 2 })).err).toContain('REVIEW_CRITICAL_WITHOUT_FINDINGS');
    expect(lines(f.log)).toHaveLength(1);
    expect(f.call('review-log', '--finish', token, '--findings', derivedFile, JSON.stringify({ ...pass, findings: undefined, completed: true, converged: false, critical: 1 })).status).toBe(0);
    expect(lines(f.log)[1].status_source).toBe('derived');
    const token2 = f.start();
    expect(f.call('review-log', '--finish', token2, JSON.stringify(pass)).status).toBe(0);
    expect(lines(f.log)[2].review_binding.state).toBe('verified');
  }, 60_000);

  describe('receipts and the review records behind them', () => {
    const critical = (f: Fixture, more: object = {}, row: object = {}) => f.ok('review-log', '--finish', f.start(), JSON.stringify({ ...pass, ...row, converged: false, status: 'issues_found', issues_found: 1, critical: 1,
      findings: [{ fingerprint: 'worker.ts:1:logic', severity: 'CRITICAL', blocking: true, action: 'open', ...more }] }));
    const clean = { ...pass, status: 'clean', issues_found: 0, critical: 0 };
    const log = (skill: string, row: object) => (f: Fixture) => f.ok('review-log', '--finish', f.ok('review-log', '--start', skill), JSON.stringify({ ...row, skill }));
    const moved = (f: Fixture, file = 'other.ts', message = 'more', force = false): Fixture => {
      fs.writeFileSync(path.join(f.work, file), 'export const other = 1;\n');
      f.repo.git('add', '.');
      f.repo.git('commit', '-qm', message);
      f.repo.git('push', '-q', ...(force ? ['-f'] : []), 'origin', branch);
      return { ...f, head: f.repo.git('rev-parse', 'HEAD'), tree: f.repo.git('rev-parse', 'HEAD^{tree}') };
    };
    const rewrite = (f: Fixture, p: ReturnType<typeof pipeline>, ...args: string[]) => f.call('ship-receipt', 'write', '--pr', '42', '--head', f.head, '--base', 'main', '--ci', `@${path.join(f.run, 'ci.json')}`,
        '--pregate', path.join(f.run, 'pregate.json'), '--run', 'second', '--body', p.body, ...args);
    const written = (f: Fixture, p: ReturnType<typeof pipeline>, ...args: string[]) => {
      const ruled = f.call('approvals', 'rulings').out.split('\n').filter(l => l.startsWith('Ruled note:')).join('\n');
      fs.writeFileSync(p.body, `Check size.\n\n${ruled}\n<!-- gstack:agent-notes -->\n`);
      const issued = rewrite(f, p, ...args);
      expect(issued.status, issued.err).toBe(0);
      return extractReceipt(p.text()).receipt!;
    };
    /** Runs `fn` as another machine would, holding only the log lines `keep` lets through. */
    const elsewhere = (f: Fixture, fn: () => void, keep?: (row: any, i: number) => boolean) => {
      const dir = path.dirname(f.log);
      const rows = fs.readFileSync(f.log, 'utf8').split('\n').filter(Boolean);
      fs.renameSync(dir, `${dir}.aside`);
      try {
        if (keep) {
          fs.mkdirSync(dir);
          fs.writeFileSync(f.log, rows.filter((l, i) => keep(JSON.parse(l), i)).map(l => l + '\n').join(''));
        }
        fn();
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.renameSync(`${dir}.aside`, dir);
      }
    };
    /** The receipt as an earlier version wrote it: with no look at the log, and no list of the reviews in it. */
    const writtenBlind = (f: Fixture, passes = 1) => {
      const p = pipeline(f);
      elsewhere(f, () => {
        f.repo.reviewed = true;
        const receipt = written(f, p);
        f.repo.reviewed = false;
        delete receipt.reviews;
        fs.writeFileSync(p.body, renderReceiptBlock({ ...receipt, review_loop: { passes, blocking_found: 0, deferred: 0 } }));
      });
      return p;
    };

    test('a clean review of the code before a critical never closes it when that code comes back in a new commit', () => {
      const f = fixture(), { git } = f.repo;
      const bad = moved(f);
      critical(bad, { fingerprint: 'other.ts:1:auth' });
      git('reset', '-q', '--hard', f.head);
      log('review', { ...clean, pass: 2 })(f);
      git('cherry-pick', '-n', bad.head);
      const back = moved(f, 'third.ts', 'again', true);
      const p = pipeline(back);
      fs.writeFileSync(p.body, 'Check size.\n\n<!-- gstack:agent-notes -->\n');
      const refused = rewrite(back, p);
      expect(refused.status, refused.out).toBe(3);
      expect(refused.err).toContain('other.ts:1:auth');
      log('review', { ...clean, pass: 3 })(back);
      written(back, p);
      p.verify();
    }, 240_000);

    test('a finding fixed and reviewed clean stays closed when the branch is squashed, and across the next base merge', () => {
      const f = fixture();
      critical(f);
      const later = moved(f);
      log('review', { ...clean, pass: 2 })(later);
      const p = pipeline(later), { git } = f.repo;
      written(later, p, '--review-loop', '{"passes":2,"blocking_found":1,"deferred":0}');
      p.verify();
      const carry = () => {
        const at = path.join(f.run, 'pregate.json');
        write(at, { ...json(at), head: git('rev-parse', 'HEAD'), tree: git('rev-parse', 'HEAD^{tree}') });
        return f.call('ship-receipt', 'carry', '--body', p.body, '--base', 'main', '--pregate', at);
      };
      git('reset', '-q', '--soft', git('merge-base', 'origin/main', 'HEAD'));
      git('commit', '-qm', 'squashed');
      git('push', '-qf', 'origin', branch);
      const squashed = carry();
      expect(squashed.status, squashed.err).toBe(0);
      expect(extractReceipt(p.text()).receipt!.head).toBe(git('rev-parse', 'HEAD'));
      git('checkout', '-q', 'main');
      fs.mkdirSync(path.join(f.work, 'docs'), { recursive: true });
      fs.writeFileSync(path.join(f.work, 'docs', 'guide.md'), 'How to set the size.\n');
      git('add', '.');
      git('commit', '-qm', 'main moves');
      git('push', '-q', 'origin', 'main');
      git('checkout', '-q', branch);
      git('merge', '-q', '--no-edit', 'origin/main');
      const merged = carry();
      expect(merged.status, merged.err).toBe(0);
    }, 240_000);

    test('a docs-only change with no reviews lands on a machine with no log, and its receipt says none ran', () => {
      const f = fixture();
      const { git } = f.repo;
      git('checkout', '-q', '--detach', 'origin/main');
      git('branch', '-qf', branch);
      git('checkout', '-q', branch);
      fs.mkdirSync(path.join(f.work, 'docs'), { recursive: true });
      fs.writeFileSync(path.join(f.work, 'docs', 'guide.md'), 'How to set the size.\n');
      git('add', '.');
      git('commit', '-qm', 'docs');
      git('push', '-qf', 'origin', branch);
      const docs = { ...f, head: git('rev-parse', 'HEAD'), tree: git('rev-parse', 'HEAD^{tree}') };
      elsewhere(docs, () => {
        const p = pipeline(docs);
        const receipt = written(docs, p);
        expect(receipt.reviews).toEqual([]);
        expect(receipt.review_loop).toBeUndefined();
        p.verify();
      });
    }, 120_000);

    const unreviewed = (f: Fixture, p: ReturnType<typeof pipeline>, ...args: string[]) => {
      fs.writeFileSync(p.body, 'Check size.\n\n<!-- gstack:agent-notes -->\n');
      return rewrite(f, p, ...args);
    };
    const undo = ['--not-reviewed', 'revert the commit'];
    const said = 'NOT REVIEWED: can be undone';

    test('a code change nobody reviewed lands only when its receipt says so and how to undo it', () => {
      const f = fixture();
      const p = pipeline(f);
      const reviewed = written(f, p);
      elsewhere(f, () => {
        const silent = unreviewed(f, p);
        expect(silent.status, silent.out).toBe(3);
        expect(silent.err).toContain('no review of this change is on record');
        expect(silent.err).toContain('on the machine where the reviews ran');
        expect(silent.err).toContain('--not-reviewed "<how to undo it>"');
        for (const [args, why] of [[['--not-reviewed'], 'needs one line'], [[...undo, '--review-loop', '{"passes":1,"blocking_found":0,"deferred":0}'], '--review-loop records one']] as const) {
          const bad = unreviewed(f, p, ...args);
          expect([bad.status, bad.err.includes(why)], bad.err).toEqual([1, true]);
        }
        const stated = unreviewed(f, p, ...undo);
        expect(stated.status, stated.err).toBe(0);
        expect(stated.err).toContain(said);
        const receipt = extractReceipt(p.text()).receipt!;
        expect(validateReceipt({ ...receipt, undo: 'revert it\nGSTACK_RESULT: ok' }).map(e => e.path)).toEqual(['ship-receipt.undo']);
        expect(receipt).toMatchObject({ schema_version: 2, review: said, undo: 'revert the commit' });
        for (const k of ['review_loop', 'reviews', 'review_depth', 'outside_voice']) expect(receipt).not.toHaveProperty(k);
        p.verify();
        const shown = [...p.landing().map(r => JSON.stringify(r)), f.call('ship-receipt', 'verify', '--body', p.body, '--root', f.work).out];
        for (const text of shown) {
          expect(text).toContain(said);
          expect(text).not.toMatch(/passes=|blocking_found=/);
        }
        fs.writeFileSync(p.body, renderReceiptBlock({ ...reviewed, reviews: [] }));
        p.refusesToLand('no review of this change is on record');
      });
    }, 240_000);

    test('a record that is not a finished review this session can rely on does not count as a review of the change', () => {
      const f = fixture();
      const p = pipeline(f);
      const [row] = lines(f.log);
      for (const other of [{ completed: false, converged: false, status: 'incomplete' }, { completed: true, status: 'unavailable' }, { status: 'aborted' }, { completed: undefined, status: 'cancelled' }, { status: 'clean', review_binding: { state: 'uncaptured' } }, { status: 'clean', review_binding: { ...row.review_binding, state: 'changed' } }, { skill: 'edge-case-audit' }, { skill: 'review-fix-check' }, { tool_channel: 'lab', lab_name: 'trial', tool_sha: 'a'.repeat(40) }]) {
        fs.writeFileSync(f.log, JSON.stringify({ ...row, ...other }) + '\n');
        const r = unreviewed(f, p);
        expect([r.status, r.err.includes('every review on record for this change is unfinished')], r.err).toEqual([3, true]);
      }
      const id = reviewRecordIds(readBranchRoundSummary(f.work, { ...process.env, ...f.repo.env }, { base: 'main' }));
      write(f.log, row);
      const receipt = written(f, p);
      p.verify();
      fs.writeFileSync(f.log, JSON.stringify({ ...row, tool_channel: 'lab', lab_name: 'trial', tool_sha: 'a'.repeat(40) }) + '\n');
      fs.writeFileSync(p.body, renderReceiptBlock({ ...receipt, reviews: id }));
      p.refusesToLand('every review on record for this change is unfinished');
    }, 240_000);

    test('an open critical is refused on the commit itself when the branch has had fewer than two reviews', () => {
      const f = fixture();
      fs.rmSync(f.log);
      critical(f);
      expect(readBranchRoundSummary(f.work, { ...process.env, ...f.repo.env }, { base: 'main' })!.rounds).toBe(1);
      writtenBlind(f).refusesToLand('worker.ts:1:logic');
    }, 120_000);

    const noted = [{ fingerprint: 'worker.ts:1:logic', severity: 'INFORMATIONAL', blocking: false, action: 'noted' }];
  });

  describe('rounds an earlier version added only to match a claimed count', () => {
    const env = (f: Fixture) => ({ ...process.env, ...f.repo.env });
    const claim = (f: Fixture) => {
      const { file, branch: name, slug } = branchRoundsPath(f.work, env(f));
      const at = new Date().toISOString();
      const [head, tree] = [f.repo.git('rev-parse', 'HEAD'), f.repo.git('rev-parse', 'HEAD^{tree}')];
      const kept = fs.existsSync(file) ? json(file) : { v: 1, branch: name, slug, updated_at: at, rounds: [], stops: [] };
      fs.mkdirSync(path.dirname(file), { recursive: true });
      write(file, { ...kept, rounds: [...kept.rounds, ...['receipt', 'lab:receipt', 'stop'].map((kind, i) => ({ id: `${kind}:earlier:${head.slice(0, 12)}:${i + 1}`, round_kind: 'full', source: kind === 'stop' ? 'stop' : 'receipt', head, tree, base: 'main',
        started_at: at, completed_at: at, status: 'clean', blocking_open: [], evidence_paths: [file] }))] });
    };
    const next = (f: Fixture) => f.ok('review-plan', '--base', 'main').split('\n').find(l => l.startsWith('NEXT:'));

    test('count as no review, so a branch moved from another build gets its full review', () => {
      const f = fixture();
      fs.rmSync(f.log);
      claim(f);
      expect(readBranchRoundSummary(f.work, env(f), { base: 'main' })).toMatchObject({ rounds: 0, full: 0, records: [], evidence: { valid: false } });
      expect(next(f)).toStartWith('NEXT: full');
      f.ok('review-continuity', 'snapshot', '--task', 'T1', '--base', 'main');
      f.repo.git('checkout', '-qb', 'moved');
      f.ok('review-continuity', 'transition', '--task', 'T1', '--from', branch, '--to', 'moved', '--base', 'main');
      expect(next(f)).toStartWith('NEXT: full');
    }, 120_000);
  });
});

describe('extractReceipt prior-run aggregation by run ID', () => {
  const HEAD_OLD = 'a'.repeat(40);
  const HEAD_OLD_2 = 'c'.repeat(40);
  const HEAD_CUR = 'b'.repeat(40);
  const TREE_OLD = '1'.repeat(40);
  const TREE_OLD_2 = '2'.repeat(40);
  const cleanLoop = { passes: 1, blocking_found: 0, deferred: 0, scope: 'frozen', rounds: 1 };
  const unrecLoop = { passes: 1, blocking_found: 1, deferred: 0, unrecorded: 1, rounds: 1 };
  const cleanReceipt = (overrides: Record<string, unknown> = {}) =>
    orderReceipt({ schema_version: 1, pr: 33, head: HEAD_CUR, base: 'main', version: '1.111.5.0', run: 'ship-2', review_loop: cleanLoop, ...overrides } as any);
  const withRawRuns = (receiptObj: ReturnType<typeof cleanReceipt>, linesText: readonly string[]) =>
    `${renderReceiptBlock(receiptObj)}\n\`\`\`gstack-receipt-runs\n${linesText.join('\n')}\n\`\`\`\n`;

  test('2-line abandonMarker, voided sibling, and superseded stopMarker close prior unrecorded blockers for the same non-empty run ID', () => {
    const baseBody = renderReceiptBlock(cleanReceipt());

    const abandoned2Line = placeRunEntry(
      placeRunEntry(baseBody, runStub({ head: HEAD_OLD, run: 'ship-1', status: 'started', loop: unrecLoop })),
      abandonMarker({ head: HEAD_OLD, run: 'ship-1', by: 'Captain', reason: 'superseded' }),
    );
    expect(extractReceipt(abandoned2Line).errors).toEqual([]);
    expect(bindReceipt(abandoned2Line, '33', [HEAD_CUR]).ok).toBe(true);

    // Abandoning a prior run that occurred on the same head still closes that abandoned run when a clean successor receipt exists.
    const abandonedSameHead = placeRunEntry(
      placeRunEntry(baseBody, runStub({ head: HEAD_CUR, run: 'ship-1', status: 'started', loop: unrecLoop })),
      abandonMarker({ head: HEAD_CUR, run: 'ship-1', by: 'Captain', reason: 'infra restart' }),
    );
    expect(extractReceipt(abandonedSameHead).errors).toEqual([]);

    // Path-prefixed legacy run IDs normalize to the same run ID as their sibling abandon marker.
    const pathPrefixedRun = withRawRuns(cleanReceipt(), [
      JSON.stringify({ head: HEAD_OLD, run: '/home/u/.capy/work/ship-1', status: 'started', review_loop: unrecLoop }),
      JSON.stringify(abandonMarker({ head: HEAD_OLD, run: 'ship-1', by: 'Captain', reason: 'superseded' })),
    ]);
    expect(extractReceipt(pathPrefixedRun).errors).toEqual([]);

    // 2-line voided sibling (in addition to 1-line voided stub) closes the run.
    const voided2Line = withRawRuns(cleanReceipt(), [
      JSON.stringify(runStub({ head: HEAD_OLD, run: 'ship-1', status: 'started', loop: unrecLoop })),
      JSON.stringify(runStub({ head: HEAD_OLD, run: 'ship-1', status: 'voided', loop: cleanLoop })),
    ]);
    expect(extractReceipt(voided2Line).errors).toEqual([]);

    // Real 2-line stopMarker on a superseded head (both same old head and cross-head fix commit before stop) clears when current receipt is clean.
    const stopped2Line = placeRunEntry(
      placeRunEntry(baseBody, runStub({ head: HEAD_OLD, run: 'ship-1', status: 'started', loop: unrecLoop })),
      stopMarker({ head: HEAD_OLD, tree: TREE_OLD, run: 'ship-1', review_loop: { passes: 1, blocking_found: 1, deferred: 0, rounds: 1 } }),
    );
    expect(extractReceipt(stopped2Line).errors).toEqual([]);
    expect(bindReceipt(stopped2Line, '33', [HEAD_CUR]).ok).toBe(true);

    const stoppedCrossOldHead = placeRunEntry(
      placeRunEntry(baseBody, runStub({ head: HEAD_OLD, run: 'ship-1', status: 'started', loop: unrecLoop })),
      stopMarker({ head: HEAD_OLD_2, tree: TREE_OLD_2, run: 'ship-1', review_loop: unrecLoop }),
    );
    expect(extractReceipt(stoppedCrossOldHead).errors).toEqual([]);

    // Multiple distinct closed prior runs (one abandoned, one superseded stop) coexist cleanly.
    const multiClosed = placeRunEntry(stopped2Line, runStub({ head: HEAD_OLD_2, run: 'ship-0', status: 'started', loop: unrecLoop }));
    const multiClosedDone = placeRunEntry(multiClosed, abandonMarker({ head: HEAD_OLD_2, run: 'ship-0', by: 'Captain', reason: 'parked' }));
    expect(extractReceipt(multiClosedDone).errors).toEqual([]);

    // Clean current receipt backed by fix_checks or cleared_by_trailer also supersedes an older stopped run.
    const fixCheckClean = cleanReceipt({ review_loop: { passes: 0, blocking_found: 0, deferred: 0, fix_checks: 1 } });
    const stoppedWithFixCheck = placeRunEntry(
      placeRunEntry(renderReceiptBlock(fixCheckClean), runStub({ head: HEAD_OLD, run: 'ship-1', status: 'started', loop: unrecLoop })),
      stopMarker({ head: HEAD_OLD, tree: TREE_OLD, run: 'ship-1' }),
    );
    expect(extractReceipt(stoppedWithFixCheck).errors).toEqual([]);
  });

  test('fails closed on unclosed prior runs, mismatched run IDs, and missing or empty run IDs', () => {
    const baseBody = renderReceiptBlock(cleanReceipt());

    // Unclosed prior run with unrecorded > 0 fails closed.
    const unclosed = placeRunEntry(baseBody, runStub({ head: HEAD_OLD, run: 'ship-1', status: 'started', loop: unrecLoop }));
    expect(extractReceipt(unclosed).errors[0]?.message).toContain('REVIEW_UNRECORDED_BLOCKERS');
    expect(bindReceipt(unclosed, '33', [HEAD_CUR]).ok).toBe(false);

    // Sibling abandon/stop/void on a DIFFERENT run ID never closes ship-1.
    for (const marker of [
      abandonMarker({ head: HEAD_OLD, run: 'ship-other', by: 'Captain', reason: 'wrong run' }),
      stopMarker({ head: HEAD_OLD, tree: TREE_OLD, run: 'ship-other' }),
      runStub({ head: HEAD_OLD, run: 'ship-other', status: 'voided', loop: cleanLoop }),
    ]) {
      const mismatched = placeRunEntry(unclosed, marker);
      expect(extractReceipt(mismatched).errors[0]?.message).toContain('REVIEW_UNRECORDED_BLOCKERS');
      expect(bindReceipt(mismatched, '33', [HEAD_CUR]).ok).toBe(false);
    }

    // Missing, empty, whitespace-only, or separator-only run IDs are NEVER grouped together and always fail closed.
    for (const badRun of [undefined, '', '   ', '/', '///'] as const) {
      const runProp = badRun === undefined ? {} : { run: badRun };
      const twoMissingAbandon = withRawRuns(cleanReceipt(), [
        JSON.stringify({ head: HEAD_OLD, ...runProp, status: 'started', review_loop: unrecLoop }),
        JSON.stringify({ head: HEAD_OLD, ...runProp, mark: 'abandoned', by: 'Captain', reason: 'cannot group empty run' }),
      ]);
      expect(extractReceipt(twoMissingAbandon).errors[0]?.message).toContain('REVIEW_UNRECORDED_BLOCKERS');
      expect(bindReceipt(twoMissingAbandon, '33', [HEAD_CUR]).ok).toBe(false);

      const twoMissingStop = withRawRuns(cleanReceipt(), [
        JSON.stringify({ head: HEAD_OLD, ...runProp, status: 'started', review_loop: unrecLoop }),
        JSON.stringify({ head: HEAD_OLD, ...runProp, mark: 'stop', tree: TREE_OLD }),
      ]);
      expect(extractReceipt(twoMissingStop).errors[0]?.message).toContain('REVIEW_UNRECORDED_BLOCKERS');

      const singleEmptyVoid = withRawRuns(cleanReceipt(), [
        JSON.stringify({ head: HEAD_OLD, ...runProp, status: 'voided', review_loop: unrecLoop }),
      ]);
      expect(extractReceipt(singleEmptyVoid).errors[0]?.message).toContain('REVIEW_UNRECORDED_BLOCKERS');
    }
  });

  test('fails closed on same-head stop, carried-from-stopped-head receipt, missing prior head, and missing or incomplete current review', () => {
    const baseBody = renderReceiptBlock(cleanReceipt());

    // Exact same-head, uppercase same-head, and short-SHA same-head stops must fail closed.
    for (const sameHeadVal of [HEAD_CUR, HEAD_CUR.toUpperCase(), HEAD_CUR.slice(0, 12)]) {
      const sameStop = withRawRuns(cleanReceipt(), [
        JSON.stringify({ head: sameHeadVal, run: 'ship-1', status: 'started', review_loop: unrecLoop }),
        JSON.stringify({ head: sameHeadVal, run: 'ship-1', mark: 'stop', tree: TREE_OLD }),
      ]);
      expect(extractReceipt(sameStop).errors[0]?.message).toContain('REVIEW_UNRECORDED_BLOCKERS');
      expect(bindReceipt(sameStop, '33', [HEAD_CUR]).ok).toBe(false);
    }

    // Started at HEAD_OLD + stop at HEAD_CUR (or started at HEAD_CUR + stop at HEAD_OLD) must fail closed.
    const stopOnCurrent = placeRunEntry(
      placeRunEntry(baseBody, runStub({ head: HEAD_OLD, run: 'ship-1', status: 'started', loop: unrecLoop })),
      stopMarker({ head: HEAD_CUR, tree: TREE_OLD, run: 'ship-1' }),
    );
    expect(extractReceipt(stopOnCurrent).errors[0]?.message).toContain('REVIEW_UNRECORDED_BLOCKERS');

    const startedOnCurrent = placeRunEntry(
      placeRunEntry(baseBody, runStub({ head: HEAD_CUR, run: 'ship-1', status: 'started', loop: unrecLoop })),
      stopMarker({ head: HEAD_OLD, tree: TREE_OLD, run: 'ship-1' }),
    );
    expect(extractReceipt(startedOnCurrent).errors[0]?.message).toContain('REVIEW_UNRECORDED_BLOCKERS');

    // A receipt carried from the stopped head (carry.from === HEAD_OLD) did not review a superseding head and must fail closed.
    const carriedFromStopped = cleanReceipt({
      carry: { from: HEAD_OLD, reason: 'release metadata', product_patch_id: 'none', changed_paths: ['metadata:changelog.d/x.md'], merge_commits: 0, range_diff: '', covers: [], reruns: [] },
    });
    const carriedBody = placeRunEntry(
      placeRunEntry(renderReceiptBlock(carriedFromStopped), runStub({ head: HEAD_OLD, run: 'ship-1', status: 'started', loop: unrecLoop })),
      stopMarker({ head: HEAD_OLD, tree: TREE_OLD, run: 'ship-1' }),
    );
    expect(extractReceipt(carriedBody).errors[0]?.message).toContain('REVIEW_UNRECORDED_BLOCKERS');

    // Missing or empty prior.head with unrecorded > 0 (or empty stop.head) must fail closed.
    for (const rawLines of [
      [
        JSON.stringify({ head: '', run: 'ship-1', status: 'started', review_loop: unrecLoop }),
        JSON.stringify(stopMarker({ head: HEAD_OLD, tree: TREE_OLD, run: 'ship-1' })),
      ],
      [
        JSON.stringify({ run: 'ship-1', status: 'started', review_loop: unrecLoop }),
        JSON.stringify(stopMarker({ head: HEAD_OLD, tree: TREE_OLD, run: 'ship-1' })),
      ],
      [
        JSON.stringify(runStub({ head: HEAD_OLD, run: 'ship-1', status: 'started', loop: unrecLoop })),
        JSON.stringify({ head: '', run: 'ship-1', mark: 'stop', tree: TREE_OLD }),
      ],
    ]) {
      const missingHead = withRawRuns(cleanReceipt(), rawLines);
      expect(extractReceipt(missingHead).errors[0]?.message).toContain('REVIEW_UNRECORDED_BLOCKERS');
      expect(bindReceipt(missingHead, '33', [HEAD_CUR]).ok).toBe(false);
    }

    // Current receipt missing review_loop, having zero review passes, incomplete review, or unrecorded > 0 must fail closed.
    const noLoopReceipt = orderReceipt({ schema_version: 1, pr: 33, head: HEAD_CUR, base: 'main', version: '1.111.5.0', run: 'ship-2' });
    const zeroPassReceipt = cleanReceipt({ review_loop: { passes: 0, blocking_found: 0, deferred: 0 } });
    const incompleteReceipt = cleanReceipt({ review_loop: { ...cleanLoop, review_complete: false } });
    const unrecCurrentReceipt = cleanReceipt({ review_loop: unrecLoop });
    for (const [cur, expected] of [
      [noLoopReceipt, 'REVIEW_UNRECORDED_BLOCKERS'],
      [zeroPassReceipt, 'REVIEW_UNRECORDED_BLOCKERS'],
      [incompleteReceipt, 'REVIEW_STAGES_INCOMPLETE'],
      [unrecCurrentReceipt, 'REVIEW_UNRECORDED_BLOCKERS'],
    ] as const) {
      const body = placeRunEntry(
        placeRunEntry(renderReceiptBlock(cur), runStub({ head: HEAD_OLD, run: 'ship-1', status: 'started', loop: unrecLoop })),
        stopMarker({ head: HEAD_OLD, tree: TREE_OLD, run: 'ship-1' }),
      );
      expect(extractReceipt(body).errors[0]?.message).toContain(expected);
      expect(bindReceipt(body, '33', [HEAD_CUR]).ok).toBe(false);
    }

    // Current receipt with unrecorded > 0 still fails closed even when prior run was abandoned.
    const unrecCurWithAbandon = placeRunEntry(
      placeRunEntry(renderReceiptBlock(unrecCurrentReceipt), runStub({ head: HEAD_OLD, run: 'ship-1', status: 'started', loop: unrecLoop })),
      abandonMarker({ head: HEAD_OLD, run: 'ship-1', by: 'Captain', reason: 'superseded' }),
    );
    expect(extractReceipt(unrecCurWithAbandon).errors[0]?.message).toContain('REVIEW_UNRECORDED_BLOCKERS');
  });

  test('fails closed on malformed or tampered gstack-receipt-runs entries and unclosed runs blocks', () => {
    const cases: Array<[string, string]> = [
      ['invalid JSON line', withRawRuns(cleanReceipt(), ['{not-json'])],
      ['non-object JSON line', withRawRuns(cleanReceipt(), ['["array"]'])],
      ['entry missing head', withRawRuns(cleanReceipt(), [JSON.stringify({ run: 'ship-1', status: 'started', review_loop: cleanLoop })])],
      ['entry with non-string run', withRawRuns(cleanReceipt(), [JSON.stringify({ head: HEAD_OLD, run: 123, status: 'started' })])],
      ['entry with invalid status', withRawRuns(cleanReceipt(), [JSON.stringify({ head: HEAD_OLD, run: 'ship-1', status: 'closed' })])],
      ['entry with invalid mark', withRawRuns(cleanReceipt(), [JSON.stringify({ head: HEAD_OLD, run: 'ship-1', mark: 'waived' })])],
      ['entry with non-object review_loop', withRawRuns(cleanReceipt(), [JSON.stringify({ head: HEAD_OLD, run: 'ship-1', review_loop: 'none' })])],
      ['entry with negative unrecorded even with abandon', withRawRuns(cleanReceipt(), [
        JSON.stringify({ head: HEAD_OLD, run: 'ship-1', status: 'started', review_loop: { passes: 1, blocking_found: 1, deferred: 0, unrecorded: -1 } }),
        JSON.stringify(abandonMarker({ head: HEAD_OLD, run: 'ship-1', by: 'Captain', reason: 'tampered' })),
      ])],
      ['entry with string unrecorded even with abandon', withRawRuns(cleanReceipt(), [
        JSON.stringify({ head: HEAD_OLD, run: 'ship-1', status: 'started', review_loop: { passes: 1, blocking_found: 1, deferred: 0, unrecorded: '1' } }),
        JSON.stringify(abandonMarker({ head: HEAD_OLD, run: 'ship-1', by: 'Captain', reason: 'tampered' })),
      ])],
      ['malformed abandon marker missing head cannot close run', withRawRuns(cleanReceipt(), [
        JSON.stringify(runStub({ head: HEAD_OLD, run: 'ship-1', status: 'started', loop: unrecLoop })),
        JSON.stringify({ head: '', run: 'ship-1', mark: 'abandoned', by: 'Captain', reason: 'missing head' }),
      ])],
      ['unclosed gstack-receipt-runs block', `${renderReceiptBlock(cleanReceipt())}\n\`\`\`gstack-receipt-runs\n${JSON.stringify(runStub({ head: HEAD_OLD, run: 'ship-1', status: 'started', loop: unrecLoop }))}\n`],
      ['second runs block hiding unclosed unrecorded run', `${withRawRuns(cleanReceipt(), [JSON.stringify({ head: HEAD_OLD, run: 'ship-0', review_loop: cleanLoop })])}\n\`\`\`gstack-receipt-runs\n${JSON.stringify(runStub({ head: HEAD_OLD_2, run: 'ship-1', status: 'started', loop: unrecLoop }))}\n\`\`\`\n`],
    ];
    for (const [label, body] of cases) {
      const ex = extractReceipt(body);
      expect(ex.errors.length, label).toBeGreaterThan(0);
      expect(bindReceipt(body, '33', [HEAD_CUR]).ok, label).toBe(false);
    }
  });
});

describe('evaluateReviewRun carried stage tree eligibility', () => {
  const T0 = '0'.repeat(40);
  const T1 = '1'.repeat(40);
  const T2 = '2'.repeat(40);
  const T3 = '3'.repeat(40);
  const ROOT = '/tmp/carry-eval-repo';
  const tempDirs: string[] = [];
  afterEach(() => {
    while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  const makeRow = (passNum: number, tree: string, overrides: Record<string, unknown> = {}) => ({
    skill: 'review',
    via: 'ship',
    pass: passNum,
    review_scope: 'frozen',
    completed: true,
    converged: true,
    tree,
    wtree: tree,
    review_binding: { state: 'verified', start_wtree: tree, end_wtree: tree, started_at: '2026-12-14T20:00:00Z' },
    findings: [],
    ...overrides,
  });

  const makeLedger = (runDir: string, dirName: string, tree: string, reportedTree = tree) => {
    const dir = path.join(runDir, dirName);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'review-ledger.jsonl');
    const fullTree = `${tree} ${ROOT}`;
    const fullReported = `${reportedTree} ${ROOT}`;
    fs.writeFileSync(file, [
      JSON.stringify({ event: 'rendered', reader: 'specialist:batched', sha256: 'carry-sha', tree: fullTree }),
      JSON.stringify({ event: 'sent', reader: 'specialist:batched', sha256: 'carry-sha' }),
      JSON.stringify({ event: 'output', reader: 'specialist:batched', review: true, ids: [], tree: fullTree, reported_tree: fullReported, tree_ok: true }),
    ].join('\n') + '\n');
    return file;
  };

  const baseSummary = (overrides: Record<string, unknown> = {}) => ({
    passes: 2,
    blocking_found: 0,
    deferred: 0,
    noted: 0,
    fixed: 0,
    scope: 'frozen' as const,
    review_complete: true,
    review_tree: `${T2} ${ROOT}` as string | null | undefined,
    ...overrides,
  });

  const baseInput = (overrides: Partial<Parameters<typeof evaluateReviewRun>[0]> = {}): Parameters<typeof evaluateReviewRun>[0] => ({
    summary: baseSummary(),
    rows: [makeRow(1, T1), makeRow(2, T2)],
    files: [],
    since: '2026-12-14T19:00:00Z',
    base: 'main',
    unlogged: [],
    blockers: 0,
    allowLegacy: false,
    carriedFromTree: T1,
    ...overrides,
  });

  test('accepts carried Pass 1 at carriedFromTree and Pass 2 at currentTree, including carried pass ledgers', () => {
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-carry-pos-'));
    tempDirs.push(runDir);
    const p1Ledger = makeLedger(runDir, 'p1', T1);
    const p2LedgerCarried = makeLedger(runDir, 'p2', T1);
    const p1VoicesCurrent = makeLedger(runDir, 'p1-voices', T2);

    // Pass 1 carried from T1 -> T2 (final pass bound to carriedFromTree).
    expect(evaluateReviewRun(baseInput({
      summary: baseSummary({ passes: 1 }),
      rows: [makeRow(1, T1)],
      files: [p1Ledger],
    }))).toEqual({ mode: 'strict' });

    // Pass 1 at T1 + Pass 2 at T2 (currentTree), with Pass 1 ledger at T1.
    expect(evaluateReviewRun(baseInput({
      rows: [makeRow(1, T1), makeRow(2, T2)],
      files: [p1Ledger],
    }))).toEqual({ mode: 'strict' });

    // Pass 2 ledger rendered on T1 (carriedFromTree) while Pass 2 row logged at T2 (currentTree).
    expect(evaluateReviewRun(baseInput({
      rows: [makeRow(1, T1), makeRow(2, T2)],
      files: [p1Ledger, p2LedgerCarried],
    }))).toEqual({ mode: 'strict' });

    // Pass 1 ledger at T1 + p1-voices ledger at T2 with Pass 1 row bound to T1 during active carry.
    expect(evaluateReviewRun(baseInput({
      summary: baseSummary({ passes: 1 }),
      rows: [makeRow(1, T1)],
      files: [p1Ledger, p1VoicesCurrent],
    }))).toEqual({ mode: 'strict' });

    // Earlier Pass 1 at T0 (before a code fix) + carried Pass 2 at T2 (with p2 ledger at T1) passes when Pass 1 ledger matches T0.
    const priorRunDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-carry-prior-'));
    tempDirs.push(priorRunDir);
    const p1T0Ledger = makeLedger(priorRunDir, 'p1', T0);
    const p2T1Ledger = makeLedger(priorRunDir, 'p2', T1);
    expect(evaluateReviewRun(baseInput({
      rows: [makeRow(1, T0, { converged: false }), makeRow(2, T2)],
      files: [p1T0Ledger, p2T1Ledger],
    }))).toEqual({ mode: 'strict' });

    // Open-blocker summary during active carry accepts incomplete state bound cleanly to currentTree or carriedFromTree.
    for (const openTree of [T2, T1]) {
      expect(evaluateReviewRun(baseInput({
        summary: baseSummary({ blocking_found: 1, open: ['worker.ts:1:check'] }),
        rows: [makeRow(1, T1), makeRow(2, openTree, { converged: false, review_binding: { state: 'incomplete', start_wtree: openTree, end_wtree: openTree } })],
      }))).toEqual({ mode: 'strict' });
    }
  });

  test('fails closed on third trees, split-tree rows, absent or invalid carriedFromTree, missing currentTree, and tampered ledgers', () => {
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-carry-neg-'));
    tempDirs.push(runDir);
    const p2T3 = makeLedger(runDir, 'p2', T3);

    // 1. Third stale/mutated tree matching neither currentTree (T2) nor carriedFromTree (T1).
    expect(evaluateReviewRun(baseInput({ rows: [makeRow(1, T1), makeRow(2, T3)] }))).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });

    // 2. Single row straddling carriedFromTree and currentTree across binding/row fields must fail closed.
    const splitCases = [
      makeRow(2, T2, { review_binding: { state: 'verified', start_wtree: T1, end_wtree: T2 } }),
      makeRow(2, T2, { review_binding: { state: 'verified', start_wtree: T2, end_wtree: T1 } }),
      makeRow(2, T2, { tree: T1 }),
      makeRow(2, T2, { wtree: T1 }),
    ];
    for (const badRow of splitCases) {
      expect(evaluateReviewRun(baseInput({ rows: [makeRow(1, T1), badRow] }))).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });
    }

    // 3. Non-carried tree mismatch (carriedFromTree absent) refuses mismatched row AND mismatched ledger.
    expect(evaluateReviewRun(baseInput({
      carriedFromTree: undefined,
      rows: [makeRow(1, T1)],
      summary: baseSummary({ passes: 1 }),
    }))).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });
    const noCarryDir = path.join(runDir, 'no-carry');
    const p2T1NoCarry = makeLedger(noCarryDir, 'p2', T1);
    expect(evaluateReviewRun(baseInput({
      carriedFromTree: undefined,
      rows: [makeRow(1, T1), makeRow(2, T2)],
      files: [p2T1NoCarry],
    }))).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });

    // 4. Invalid carriedFromTree fails closed even if Pass 2 matches currentTree OR matches the forged string.
    for (const badCarry of ['', '   ', 'not-a-sha', T1.slice(0, 12), `${T1} ${ROOT}`]) {
      expect(evaluateReviewRun(baseInput({ carriedFromTree: badCarry }))).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });
      expect(evaluateReviewRun(baseInput({ carriedFromTree: badCarry, rows: [makeRow(1, T1), makeRow(2, badCarry)] }))).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });
    }

    // 5. Missing or malformed summary.review_tree fails closed even with a valid carriedFromTree.
    for (const badCurrent of [undefined, null, '', 'not-a-sha'] as const) {
      expect(evaluateReviewRun(baseInput({
        summary: baseSummary({ review_tree: badCurrent }),
      }))).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });
    }

    // 6. Ledger event bound to a third tree T3 fails closed during an active T1 -> T2 carry.
    expect(evaluateReviewRun(baseInput({ files: [p2T3] }))).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });

    // 7. Ledger output whose reported_tree disagrees with rendered tree fails closed even when both are in {T1, T2}.
    const p2BadDir = path.join(runDir, 'bad-report-run');
    const p2BadFile = makeLedger(p2BadDir, 'p2', T1, T2);
    expect(evaluateReviewRun(baseInput({ files: [p2BadFile] }))).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });

    // 8. Earlier pass (Pass 1 at T0 before a code fix) tampered to T1 or T2 fails closed during T1 -> T2 carry.
    const tamperRun = path.join(runDir, 'tamper-p1');
    const tamperedP1 = makeLedger(tamperRun, 'p1', T1);
    const legitP2 = makeLedger(tamperRun, 'p2', T1);
    expect(evaluateReviewRun(baseInput({
      rows: [makeRow(1, T0), makeRow(2, T2)],
      files: [tamperedP1, legitP2],
    }))).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });

    // 9. Unverified or incomplete Pass 2 row fails closed with REVIEW_SUBSTANTIVE_MISSING even during active carry.
    expect(evaluateReviewRun(baseInput({
      rows: [makeRow(1, T1), makeRow(2, T2, { review_binding: { state: 'changed', start_wtree: T2, end_wtree: T2 } })],
    }))).toEqual({ refusal: 'REVIEW_SUBSTANTIVE_MISSING' });
  });
});

describe('evaluateReviewRun superseded unavailable, refusal, and voided output rows', () => {
  const T1 = '1'.repeat(40);
  const T2 = '2'.repeat(40);
  const T3 = '3'.repeat(40);
  const ROOT = '/tmp/unavail-eval-repo';
  const tempDirs: string[] = [];
  afterEach(() => {
    while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  const full = (tree: string) => `${tree} ${ROOT}`;
  const makeRow = (passNum: number, tree: string, overrides: Record<string, unknown> = {}) => ({
    skill: 'review',
    via: 'ship',
    pass: passNum,
    review_scope: 'frozen',
    completed: true,
    converged: true,
    tree,
    wtree: tree,
    review_binding: { state: 'verified', start_wtree: tree, end_wtree: tree, started_at: '2026-12-17T10:00:00Z' },
    findings: [],
    ...overrides,
  });

  const writeLedger = (events: Record<string, unknown>[], dirName = 'p1') => {
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-unavail-eval-'));
    tempDirs.push(runDir);
    const dir = path.join(runDir, dirName);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'review-ledger.jsonl');
    fs.writeFileSync(file, events.map(e => JSON.stringify(e)).join('\n') + '\n');
    return file;
  };

  const evalWith = (
    events: Record<string, unknown>[],
    opts: { tree?: string; carriedFromTree?: string; rowTree?: string; dirName?: string } = {},
  ) => {
    const summaryTree = opts.tree ?? T1;
    const rowTree = opts.rowTree ?? summaryTree;
    const file = writeLedger(events, opts.dirName ?? 'p1');
    return evaluateReviewRun({
      summary: {
        passes: 1,
        blocking_found: 0,
        deferred: 0,
        noted: 0,
        fixed: 0,
        scope: 'frozen',
        review_complete: true,
        review_tree: full(summaryTree),
      },
      rows: [makeRow(1, rowTree)],
      files: [file],
      since: '2026-12-17T09:00:00Z',
      base: 'main',
      unlogged: [],
      blockers: 0,
      allowLegacy: false,
      ...(opts.carriedFromTree ? { carriedFromTree: opts.carriedFromTree } : {}),
    });
  };

  const rs = (reader: string, sha: string, tree = T1, extra: Record<string, unknown> = {}) => [
    { event: 'rendered', reader, sha256: sha, tree: full(tree), ...extra },
    { event: 'sent', reader, sha256: sha },
  ];
  const cleanOut = (reader: string, tree = T1, extra: Record<string, unknown> = {}) => ({
    event: 'output', reader, review: true, tree: full(tree), reported_tree: full(tree), tree_ok: true, ids: [], ...extra,
  });

  test('passes when pre-resume unavailable, cyber_policy retry, or same-episode VOIDED replaced_by_a_review rows are validly superseded', () => {
    // 1. Standard resume recovery: Attempt 1 unavailable (no tree/reported_tree) -> stage-resumed -> Attempt 2 bound cleanly.
    expect(evalWith([
      ...rs('outside-voice', 'sha-1'),
      { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout after 20m', ids: [] },
      { event: 'stage-resumed', pass: 'p1', reader: 'outside-voice', stage: 'voices', tree: full(T1), attempt: 1 },
      ...rs('outside-voice', 'sha-2'),
      cleanOut('outside-voice'),
    ])).toEqual({ mode: 'strict' });

    // 2. Pre-resume unavailable emitted by collect() for wrong-tree outside-voice clears once superseded.
    expect(evalWith([
      ...rs('outside-voice', 'sha-1'),
      { event: 'output', reader: 'outside-voice', review: false, unavailable: 'reviewed another tree: reported T2, expected T1', ids: [] },
      ...rs('outside-voice', 'sha-2'),
      cleanOut('outside-voice'),
    ])).toEqual({ mode: 'strict' });

    // 3. Bounded retry chain (1-hop and 2-hop retry_of) supersedes prior unavailable outputs.
    expect(evalWith([
      ...rs('outside-voice', 'sha-1'),
      { event: 'output', reader: 'outside-voice', review: false, unavailable: 'cyber_policy_refused', ids: [] },
      ...rs('outside-voice/opus-read-only', 'sha-2', T1, { retry_of: 'outside-voice' }),
      { event: 'output', reader: 'outside-voice/opus-read-only', review: false, unavailable: 'timeout', ids: [] },
      ...rs('outside-voice/gemini-4-carbon', 'sha-3', T1, { retry_of: 'outside-voice/opus-read-only' }),
      cleanOut('outside-voice/gemini-4-carbon'),
    ])).toEqual({ mode: 'strict' });

    // 4. Inline cyber_policy_refused returned_refusal (tree-less and tree-bearing) clears after retry chain or unchained outside-voice replacement.
    expect(evalWith([
      ...rs('outside-voice', 'sha-1'),
      { event: 'output', reader: 'outside-voice', review: false, blocked_kind: 'returned_refusal', refusal_code: 'cyber_policy_refused', ids: [] },
      ...rs('outside-voice/opus-read-only', 'sha-2', T1, { retry_of: 'outside-voice' }),
      cleanOut('outside-voice/opus-read-only'),
    ])).toEqual({ mode: 'strict' });
    expect(evalWith([
      ...rs('outside-voice', 'sha-1'),
      { event: 'output', reader: 'outside-voice', review: false, blocked_kind: 'returned_refusal', refusal_code: 'cyber_policy_refused', tree: full(T1), reported_tree: full(T1), tree_ok: true, ids: [] },
      ...rs('outside-voice/opus-read-only', 'sha-2', T1, { retry_of: 'outside-voice' }),
      cleanOut('outside-voice/opus-read-only'),
    ])).toEqual({ mode: 'strict' });
    expect(evalWith([
      ...rs('outside-voice', 'sha-1'),
      { event: 'output', reader: 'outside-voice', review: false, blocked_kind: 'returned_refusal', refusal_code: 'cyber_policy_refused', ids: [] },
      ...rs('outside-voice/astra', 'sha-2'),
      cleanOut('outside-voice/astra'),
    ])).toEqual({ mode: 'strict' });

    // 5. Same-episode verbatim resend (VOIDED replaced_by_a_review parity with verify()) clears outside-voice AND native returned_refusal (tree-less & tree-bearing) and wrong-tree non-review.
    expect(evalWith([
      ...rs('outside-voice', 'sha-1'),
      { event: 'output', reader: 'outside-voice', review: false, blocked_kind: 'returned_refusal', refusal_code: 'review_refused', ids: [] },
      { event: 'sent', reader: 'outside-voice', sha256: 'sha-1' },
      cleanOut('outside-voice'),
    ])).toEqual({ mode: 'strict' });
    expect(evalWith([
      ...rs('outside-voice', 'sha-1'),
      { event: 'output', reader: 'outside-voice', review: false, blocked_kind: 'returned_refusal', refusal_code: 'cyber_policy_refused', tree: full(T1), reported_tree: full(T1), tree_ok: true, ids: [] },
      { event: 'sent', reader: 'outside-voice', sha256: 'sha-1' },
      cleanOut('outside-voice'),
    ])).toEqual({ mode: 'strict' });
    expect(evalWith([
      ...rs('red-team', 'sha-1'),
      { event: 'output', reader: 'red-team', review: false, blocked_kind: 'returned_refusal', refusal_code: 'review_refused', tree: full(T1), reported_tree: full(T1), tree_ok: true, ids: [] },
      { event: 'sent', reader: 'red-team', sha256: 'sha-1' },
      cleanOut('red-team'),
    ])).toEqual({ mode: 'strict' });
    expect(evalWith([
      ...rs('outside-voice', 'sha-1'),
      { event: 'output', reader: 'outside-voice', review: false, tree: full(T1), reported_tree: full(T2), tree_ok: false, ids: [] },
      { event: 'sent', reader: 'outside-voice', sha256: 'sha-1' },
      cleanOut('outside-voice'),
    ])).toEqual({ mode: 'strict' });

    // 6. Clean episode-3 recovery after a quarantined episode 2 and voided mismatched send before matching send.
    expect(evalWith([
      ...rs('outside-voice', 'sha-1'),
      { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
      ...rs('outside-voice', 'sha-2'),
      cleanOut('outside-voice'),
      { event: 'quarantined', reader: 'outside-voice', ids: [] },
      { event: 'rendered', reader: 'outside-voice', sha256: 'sha-3', tree: full(T1) },
      { event: 'sent', reader: 'outside-voice', sha256: 'sha-wrong' },
      { event: 'sent', reader: 'outside-voice', sha256: 'sha-3' },
      cleanOut('outside-voice'),
    ])).toEqual({ mode: 'strict' });

    // 7. Quarantined cyber_policy episode 1 followed by clean same-reader episode 2 clears (quarantineStage rerun).
    expect(evalWith([
      ...rs('outside-voice', 'sha-1'),
      { event: 'output', reader: 'outside-voice', review: false, blocked_kind: 'returned_refusal', refusal_code: 'cyber_policy_refused', ids: [] },
      { event: 'quarantined', reader: 'outside-voice', ids: [] },
      ...rs('outside-voice', 'sha-2'),
      cleanOut('outside-voice'),
    ])).toEqual({ mode: 'strict' });

    // 8. Superseded unavailable row also clears during active carriedFromTree (T1 -> T2) and p1-voices ledger dir.
    expect(evalWith([
      ...rs('outside-voice', 'sha-1'),
      { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
      ...rs('outside-voice', 'sha-2'),
      cleanOut('outside-voice'),
    ], { tree: T2, carriedFromTree: T1, rowTree: T1, dirName: 'p1-voices' })).toEqual({ mode: 'strict' });
  });

  test('handles cross-pass, native-refusal cross-pass, split-ledger, slice completeness, and symlink safety cleanly', () => {
    const evalMulti = (
      ledgers: Array<{ dirName: string; events: Record<string, unknown>[] }>,
      rows: Record<string, unknown>[],
      summaryTree: string,
    ) => {
      const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-unavail-multi-'));
      tempDirs.push(runDir);
      const files = ledgers.map(({ dirName, events }) => {
        const dir = path.join(runDir, dirName);
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, 'review-ledger.jsonl');
        fs.writeFileSync(file, events.map(e => JSON.stringify(e)).join('\n') + '\n');
        return file;
      });
      return evaluateReviewRun({
        summary: {
          passes: rows.length,
          blocking_found: 0,
          deferred: 0,
          noted: 0,
          fixed: 0,
          scope: 'frozen',
          review_complete: true,
          review_tree: full(summaryTree),
        },
        rows,
        files,
        since: '2026-12-17T09:00:00Z',
        base: 'main',
        unlogged: [],
        blockers: 0,
        allowLegacy: false,
      });
    };

    const p1Row = makeRow(1, T1, { converged: false, review_binding: { state: 'changed', start_wtree: T1, end_wtree: T2, started_at: '2026-12-17T10:00:00Z' } });
    const p2Row = makeRow(2, T2);

    // 1. 2-pass: p1-voices unavailable timeout on T1 superseded by clean p2-voices on T2.
    expect(evalMulti([
      { dirName: 'p1-voices', events: [...rs('outside-voice', 's1', T1), { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] }] },
      { dirName: 'p2-voices', events: [...rs('outside-voice', 's2', T2), cleanOut('outside-voice', T2)] },
    ], [p1Row, p2Row], T2)).toEqual({ mode: 'strict' });

    // 2. 2-pass: p1-voices outside-voice AND p1 native returned_refusal (tree-less & tree-bearing) superseded by clean p2.
    expect(evalMulti([
      { dirName: 'p1-voices', events: [...rs('outside-voice', 's1', T1), { event: 'output', reader: 'outside-voice', review: false, blocked_kind: 'returned_refusal', refusal_code: 'cyber_policy_refused', ids: [] }] },
      { dirName: 'p2-voices', events: [...rs('outside-voice', 's2', T2), cleanOut('outside-voice', T2)] },
    ], [p1Row, p2Row], T2)).toEqual({ mode: 'strict' });
    expect(evalMulti([
      { dirName: 'p1-voices', events: [...rs('outside-voice', 's1', T1), { event: 'output', reader: 'outside-voice', review: false, blocked_kind: 'returned_refusal', refusal_code: 'review_refused', tree: full(T1), reported_tree: full(T1), tree_ok: true, ids: [] }] },
      { dirName: 'p2-voices', events: [...rs('outside-voice', 's2', T2), cleanOut('outside-voice', T2)] },
    ], [p1Row, p2Row], T2)).toEqual({ mode: 'strict' });
    expect(evalMulti([
      { dirName: 'p1', events: [...rs('red-team', 's1', T1), { event: 'output', reader: 'red-team', review: false, blocked_kind: 'returned_refusal', refusal_code: 'review_refused', ids: [] }] },
      { dirName: 'p2', events: [...rs('red-team', 's2', T2), cleanOut('red-team', T2)] },
    ], [p1Row, p2Row], T2)).toEqual({ mode: 'strict' });

    // 3. 2-pass negative: p1 failure fails closed if scoped p2 omits that reader/role or runs only the other reader.
    expect(evalMulti([
      { dirName: 'p1-voices', events: [...rs('outside-voice', 's1', T1), { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] }] },
      { dirName: 'p2', events: [...rs('red-team', 's2', T2), cleanOut('red-team', T2)] },
    ], [p1Row, p2Row], T2)).toEqual({ refusal: 'REVIEW_STAGES_INCOMPLETE' });
    expect(evalMulti([
      { dirName: 'p1-voices', events: [...rs('outside-voice', 's1', T1), { event: 'output', reader: 'outside-voice', review: false, blocked_kind: 'returned_refusal', refusal_code: 'review_refused', tree: full(T1), reported_tree: full(T1), tree_ok: true, ids: [] }] },
      { dirName: 'p2', events: [...rs('red-team', 's2', T2), cleanOut('red-team', T2)] },
    ], [p1Row, p2Row], T2)).toEqual({ refusal: 'REVIEW_STAGES_INCOMPLETE' });
    expect(evalMulti([
      { dirName: 'p1', events: [...rs('red-team', 's1', T1), { event: 'output', reader: 'red-team', review: false, blocked_kind: 'returned_refusal', refusal_code: 'review_refused', ids: [] }] },
      { dirName: 'p2', events: [...rs('outside-voice', 's2', T2), cleanOut('outside-voice', T2)] },
    ], [p1Row, p2Row], T2)).toEqual({ refusal: 'REVIEW_STAGES_INCOMPLETE' });

    // 4. 3-pass run: p1 failure superseded by clean intermediate p2 clears even when latest p3 is a scoped pass omitting outside-voice.
    const p2MidRow = makeRow(2, T2, { converged: false, review_binding: { state: 'changed', start_wtree: T2, end_wtree: T3, started_at: '2026-12-17T10:10:00Z' } });
    const p3Row = makeRow(3, T3);
    expect(evalMulti([
      { dirName: 'p1-voices', events: [...rs('outside-voice', 's1', T1), { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] }] },
      { dirName: 'p2-voices', events: [...rs('outside-voice', 's2', T2), cleanOut('outside-voice', T2)] },
      { dirName: 'p3', events: [...rs('red-team', 's3', T3), cleanOut('red-team', T3)] },
    ], [p1Row, p2MidRow, p3Row], T3)).toEqual({ mode: 'strict' });

    // A voice saved under another round's number answers for the round that read its code: a later answer clears an earlier refusal, never the other way round.
    const timed = (at: string, events: Record<string, unknown>[]) => events.map(e => ({ ...e, at: `2026-12-17T${at}:00Z` }));
    const refused = (sha: string, tree: string) => [...rs('outside-voice', sha, tree), { event: 'output', reader: 'outside-voice', review: false, blocked_kind: 'returned_refusal', refusal_code: 'review_refused', tree: full(tree), reported_tree: full(tree), tree_ok: true, ids: [] }];
    const answered = (sha: string, tree: string) => [...rs('outside-voice', sha, tree), cleanOut('outside-voice', tree)];
    const p3Red = { dirName: 'p3', events: [...rs('red-team', 's3', T3), cleanOut('red-team', T3)] };
    expect(evalMulti([{ dirName: 'p1-voices', events: timed('10:10', refused('s2', T2)) }, { dirName: 'p2-voices', events: timed('10:01', answered('s1', T1)) }, p3Red], [p1Row, p2MidRow, p3Row], T3)).toEqual({ refusal: 'REVIEW_STAGES_INCOMPLETE' });
    expect(evalMulti([{ dirName: 'p1-voices', events: timed('10:10', answered('s2', T2)) }, { dirName: 'p2-voices', events: timed('10:01', refused('s1', T1)) }, p3Red], [p1Row, p2MidRow, p3Row], T3)).toEqual({ mode: 'strict' });
    expect(evalMulti([{ dirName: 'p1-voices', events: timed('10:10', answered('s2', T2)) }, { dirName: 'p2-voices', events: timed('10:01', [...rs('outside-voice', 's1', T1), { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] }]) }, p3Red], [p1Row, p2MidRow, p3Row], T3)).toEqual({ mode: 'strict' });

    const rerun = (first: string, second: string, dirName = 'p1-voices') => evalMulti([{ dirName, events: timed(first, refused('s1', T1)) }, { dirName: 'p2-voices', events: timed(second, answered('s2', T1)) }], [makeRow(1, T1)], T1);
    expect(rerun('10:01', '10:05'), 'a later answer about the same code, saved under a number no round has').toEqual({ mode: 'strict' });
    expect(rerun('10:01', '10:05', 'p1')).toEqual({ mode: 'strict' });
    expect(rerun('10:05', '10:01')).toEqual({ refusal: 'REVIEW_STAGES_INCOMPLETE' });
    const T4 = '4'.repeat(40);
    const p4 = (first: string) => evalMulti([{ dirName: 'p4-voices', events: timed(first, answered('s1', T1)) }, { dirName: 'p2-voices', events: timed('10:10', refused('s2', T2)) }, { dirName: 'p4', events: [...rs('red-team', 's4', T4), cleanOut('red-team', T4)] }],
      [makeRow(1, T1), makeRow(2, T2), makeRow(3, T1), makeRow(4, T4)], T4);
    expect(p4('10:01'), 'an answer older than the refusal, although the code went back to what it read').toEqual({ refusal: 'REVIEW_STAGES_INCOMPLETE' });
    expect(p4('10:15')).toEqual({ mode: 'strict' });

    // 5. Cross-pass slice guard: partial sliced p2 (even matching #2/2 without #1/2!), huge denominator, and malformed slices ALL fail closed; complete #1/2 + #2/2 clears.
    expect(evalMulti([
      { dirName: 'p1-voices', events: [...rs('outside-voice#2/2', 's1', T1), { event: 'output', reader: 'outside-voice#2/2', review: false, unavailable: 'timeout', ids: [] }] },
      { dirName: 'p2-voices', events: [...rs('outside-voice#2/2', 's2', T2), cleanOut('outside-voice#2/2', T2)] },
    ], [p1Row, p2Row], T2)).toEqual({ refusal: 'REVIEW_STAGES_INCOMPLETE' });
    expect(evalMulti([
      { dirName: 'p1-voices', events: [...rs('outside-voice#2/2', 's1', T1), { event: 'output', reader: 'outside-voice#2/2', review: false, unavailable: 'timeout', ids: [] }] },
      { dirName: 'p2-voices', events: [...rs('outside-voice#1/2', 's2', T2), cleanOut('outside-voice#1/2', T2)] },
    ], [p1Row, p2Row], T2)).toEqual({ refusal: 'REVIEW_STAGES_INCOMPLETE' });
    expect(evalMulti([
      { dirName: 'p1-voices', events: [...rs('outside-voice', 's1', T1), { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] }] },
      { dirName: 'p2-voices', events: [...rs('outside-voice#1/2', 's2', T2), cleanOut('outside-voice#1/2', T2)] },
    ], [p1Row, p2Row], T2)).toEqual({ refusal: 'REVIEW_STAGES_INCOMPLETE' });
    for (const badSlice of ['outside-voice#1/999999999', 'outside-voice#0/2', 'outside-voice#3/2', 'outside-voice#1/1', 'outside-voice#bad']) {
      expect(evalMulti([
        { dirName: 'p1-voices', events: [...rs('outside-voice', 's1', T1), { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] }] },
        { dirName: 'p2-voices', events: [...rs(badSlice, 's2', T2), cleanOut(badSlice, T2)] },
      ], [p1Row, p2Row], T2), badSlice).toEqual({ refusal: 'REVIEW_STAGES_INCOMPLETE' });
    }
    expect(evalMulti([
      { dirName: 'p1-voices', events: [...rs('outside-voice#2/2', 's1', T1), { event: 'output', reader: 'outside-voice#2/2', review: false, unavailable: 'timeout', ids: [] }] },
      { dirName: 'p2-voices', events: [...rs('outside-voice#1/2', 's2a', T2), cleanOut('outside-voice#1/2', T2), ...rs('outside-voice#2/2', 's2b', T2), cleanOut('outside-voice#2/2', T2)] },
    ], [p1Row, p2Row], T2)).toEqual({ mode: 'strict' });
    expect(evalMulti([
      { dirName: 'p1-voices', events: [...rs('outside-voice', 's1', T1), { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] }] },
      { dirName: 'p2-voices', events: [...rs('outside-voice#1/2', 's2a', T2), cleanOut('outside-voice#1/2', T2), ...rs('outside-voice#2/2', 's2b', T2), cleanOut('outside-voice#2/2', T2)] },
    ], [p1Row, p2Row], T2)).toEqual({ mode: 'strict' });

    // 6. Quarantined p1-voices failure (e.g. FETCH_RERUN_SPENT) recovers cleanly on a fresh p2-voices pass.
    expect(evalMulti([
      { dirName: 'p1-voices', events: [...rs('outside-voice', 's1', T1), { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] }, { event: 'quarantined', reader: 'outside-voice', ids: [] }] },
      { dirName: 'p2-voices', events: [...rs('outside-voice', 's2', T2), cleanOut('outside-voice', T2)] },
    ], [p1Row, p2Row], T2)).toEqual({ mode: 'strict' });

    // 7. Same-pass split ledgers: p1 unavailable -> p1-voices clean passes; older/missing-at/pre-target 2-hop/duplicate-path fail closed.
    expect(evalMulti([
      { dirName: 'p1', events: [...rs('outside-voice', 's1', T1, { at: '2026-12-17T10:00:00Z' }), { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] }] },
      { dirName: 'p1-voices', events: [...rs('outside-voice', 's2', T1, { at: '2026-12-17T10:05:00Z' }), cleanOut('outside-voice', T1)] },
    ], [makeRow(1, T1)], T1)).toEqual({ mode: 'strict' });
    expect(evalMulti([
      { dirName: 'p1', events: [...rs('outside-voice', 's1', T1, { at: '2026-12-17T10:00:00Z' }), cleanOut('outside-voice', T1)] },
      { dirName: 'p1-voices', events: [...rs('outside-voice', 's2', T1, { at: '2026-12-17T10:05:00Z' }), { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] }] },
    ], [makeRow(1, T1)], T1)).toEqual({ refusal: 'REVIEW_STAGES_INCOMPLETE' });
    expect(evalMulti([
      { dirName: 'p1', events: [...rs('outside-voice', 's1', T1), cleanOut('outside-voice', T1)] },
      { dirName: 'p1-voices', events: [...rs('outside-voice', 's2', T1, { at: '2026-12-17T10:05:00Z' }), { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] }] },
    ], [makeRow(1, T1)], T1)).toEqual({ refusal: 'REVIEW_STAGES_INCOMPLETE' });
    expect(evalMulti([
      { dirName: 'p1', events: [...rs('outside-voice', 's1', T1, { at: '2026-12-17T10:05:00Z' }), { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] }] },
      { dirName: 'p1-voices', events: [
        ...rs('outside-voice/opus-read-only', 'sr1', T1, { retry_of: 'outside-voice', at: '2026-12-17T10:00:00Z' }),
        ...rs('outside-voice/gemini-4-carbon', 'sr2', T1, { retry_of: 'outside-voice/opus-read-only', at: '2026-12-17T10:06:00Z' }),
        cleanOut('outside-voice/gemini-4-carbon', T1),
      ] },
    ], [makeRow(1, T1)], T1)).toEqual({ refusal: 'REVIEW_STAGES_INCOMPLETE' });

    // 8. Duplicate identical paths in input.files cannot let an earlier clean output supersede a later failure in the same file.
    const dupFile = writeLedger([
      ...rs('outside-voice', 's1', T1, { at: '2026-12-17T10:00:00Z' }),
      cleanOut('outside-voice', T1),
      ...rs('outside-voice', 's2', T1, { at: '2026-12-17T10:05:00Z' }),
      { event: 'output', reader: 'outside-voice', review: false, unavailable: 'late timeout', ids: [] },
    ]);
    expect(evaluateReviewRun({
      summary: { passes: 1, blocking_found: 0, deferred: 0, noted: 0, fixed: 0, scope: 'frozen', review_complete: true, review_tree: full(T1) },
      rows: [makeRow(1, T1)],
      files: [dupFile, dupFile],
      since: '2026-12-17T09:00:00Z',
      base: 'main',
      unlogged: [],
      blockers: 0,
      allowLegacy: false,
    })).toEqual({ refusal: 'REVIEW_STAGES_INCOMPLETE' });

    // 9. Symlink poisoning (non-pass / voided dir before real pass dir) and cross-dir aliases fail closed without throwing.
    if (process.platform !== 'win32') {
      const symDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gstack-sym-elig-'));
      tempDirs.push(symDir);
      const realP1Dir = path.join(symDir, 'p1');
      const miscDir = path.join(symDir, 'misc');
      const voidedDir = path.join(symDir, 'p2');
      const voicesDir = path.join(symDir, 'p1-voices');
      fs.mkdirSync(realP1Dir, { recursive: true });
      fs.mkdirSync(miscDir, { recursive: true });
      fs.mkdirSync(voidedDir, { recursive: true });
      fs.mkdirSync(voicesDir, { recursive: true });
      const badP1 = path.join(realP1Dir, 'review-ledger.jsonl');
      fs.writeFileSync(badP1, [...rs('outside-voice', 's1', T3), cleanOut('outside-voice', T3)].map(e => JSON.stringify(e)).join('\n') + '\n');
      const miscLink = path.join(miscDir, 'review-ledger.jsonl');
      const voidedLink = path.join(voidedDir, 'review-ledger.jsonl');
      const voicesLink = path.join(voicesDir, 'review-ledger.jsonl');
      fs.symlinkSync(badP1, miscLink);
      fs.symlinkSync(badP1, voidedLink);
      fs.symlinkSync(badP1, voicesLink);

      // Earlier non-pass symlink MUST NOT poison seenFiles to skip validating p1.
      expect(evaluateReviewRun({
        summary: { passes: 1, blocking_found: 0, deferred: 0, noted: 0, fixed: 0, scope: 'frozen', review_complete: true, review_tree: full(T1) },
        rows: [makeRow(1, T1)],
        files: [miscLink, badP1],
        since: '2026-12-17T09:00:00Z',
        base: 'main',
        unlogged: [],
        blockers: 0,
        allowLegacy: false,
      })).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });

      // Earlier voided-dir symlink MUST NOT poison seenFiles to skip validating p1.
      expect(evaluateReviewRun({
        summary: { passes: 1, blocking_found: 0, deferred: 0, noted: 0, fixed: 0, scope: 'frozen', review_complete: true, review_tree: full(T1), voided: ['pass p2: voided'] },
        rows: [makeRow(1, T1)],
        files: [voidedLink, badP1],
        since: '2026-12-17T09:00:00Z',
        base: 'main',
        unlogged: [],
        blockers: 0,
        allowLegacy: false,
      })).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });

      // Cross-dir active symlink alias (p1 + p1-voices -> same canonical file) MUST fail closed with REVIEW_EVIDENCE_AMBIGUOUS.
      const cleanP1 = path.join(realP1Dir, 'clean.jsonl');
      fs.writeFileSync(cleanP1, [...rs('outside-voice', 's1', T1), cleanOut('outside-voice', T1)].map(e => JSON.stringify(e)).join('\n') + '\n');
      fs.rmSync(badP1);
      fs.renameSync(cleanP1, badP1);
      expect(evaluateReviewRun({
        summary: { passes: 1, blocking_found: 0, deferred: 0, noted: 0, fixed: 0, scope: 'frozen', review_complete: true, review_tree: full(T1) },
        rows: [makeRow(1, T1)],
        files: [badP1, voicesLink],
        since: '2026-12-17T09:00:00Z',
        base: 'main',
        unlogged: [],
        blockers: 0,
        allowLegacy: false,
      })).toEqual({ refusal: 'REVIEW_EVIDENCE_AMBIGUOUS' });

      // Dangling symlink does not throw realpathSync ENOENT.
      const danglingLink = path.join(symDir, 'p3', 'review-ledger.jsonl');
      fs.mkdirSync(path.dirname(danglingLink), { recursive: true });
      fs.symlinkSync(path.join(symDir, 'missing-target.jsonl'), danglingLink);
      expect(evaluateReviewRun({
        summary: { passes: 1, blocking_found: 0, deferred: 0, noted: 0, fixed: 0, scope: 'frozen', review_complete: true, review_tree: full(T1) },
        rows: [makeRow(1, T1)],
        files: [badP1, danglingLink],
        since: '2026-12-17T09:00:00Z',
        base: 'main',
        unlogged: [],
        blockers: 0,
        allowLegacy: false,
      })).toEqual({ refusal: 'REVIEW_EVIDENCE_AMBIGUOUS' });
    }
  });

  test('fails closed on unsuperseded unavailable/refusal rows and invalid supersession attempts', () => {
    const cases: Array<[string, Record<string, unknown>[]]> = [
      ['unsuperseded unavailable without tree', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
      ]],
      ['unavailable appearing after an earlier valid bound output', [
        ...rs('outside-voice', 'sha-1'),
        cleanOut('outside-voice'),
        ...rs('outside-voice', 'sha-2'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'late timeout', ids: [] },
      ]],
      ['different outside-voice slice cannot supersede failed slice', [
        ...rs('outside-voice#1/2', 'sha-1'),
        { event: 'output', reader: 'outside-voice#1/2', review: false, unavailable: 'timeout', ids: [] },
        ...rs('outside-voice#2/2', 'sha-2'),
        cleanOut('outside-voice#2/2'),
      ]],
      ['non-outside-voice reader cannot supersede outside-voice even with retry_of', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        ...rs('red-team', 'sha-2', T1, { retry_of: 'outside-voice' }),
        cleanOut('red-team'),
      ]],
      ['non-outside-voice unavailable output cannot be skipped even with later bound output', [
        ...rs('red-team', 'sha-1'),
        { event: 'output', reader: 'red-team', review: false, unavailable: 'timeout', ids: [] },
        ...rs('red-team', 'sha-2'),
        cleanOut('red-team'),
      ]],
      ['later output with review=false cannot supersede unavailable', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        ...rs('outside-voice', 'sha-2'),
        cleanOut('outside-voice', T1, { review: false }),
      ]],
      ['later quarantined output cannot supersede unavailable', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        ...rs('outside-voice', 'sha-2'),
        cleanOut('outside-voice'),
        { event: 'quarantined', reader: 'outside-voice', ids: [] },
      ]],
      ['later output after cancel in same episode cannot supersede unavailable', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        ...rs('outside-voice', 'sha-2'),
        { event: 'cancelled', reader: 'outside-voice', reason: 'stopped', rendered: 'sha-2' },
        cleanOut('outside-voice'),
      ]],
      ['later output after cancel without rendered field still fails closed', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        ...rs('outside-voice', 'sha-2'),
        { event: 'cancelled', reader: 'outside-voice', reason: 'stopped' },
        cleanOut('outside-voice'),
      ]],
      ['later output after blocked before output cannot supersede unavailable', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        ...rs('outside-voice', 'sha-2'),
        { event: 'blocked', reader: 'outside-voice', kind: 'pre_dispatch_incompatible', reason: 'bad', brief_sha: 'sha-2' },
        cleanOut('outside-voice'),
      ]],
      ['later output after quarantined before output cannot supersede unavailable', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        ...rs('outside-voice', 'sha-2'),
        { event: 'quarantined', reader: 'outside-voice', ids: [] },
        cleanOut('outside-voice'),
      ]],
      ['trailing verbatim sent after clean superseding output fails closed', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        ...rs('outside-voice', 'sha-2'),
        cleanOut('outside-voice'),
        { event: 'sent', reader: 'outside-voice', sha256: 'sha-2' },
      ]],
      ['earlier output before first matching sent in superseding episode fails closed', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        { event: 'rendered', reader: 'outside-voice', sha256: 'sha-2', tree: full(T1) },
        cleanOut('outside-voice'),
        { event: 'sent', reader: 'outside-voice', sha256: 'sha-2' },
        cleanOut('outside-voice'),
      ]],
      ['output collected between mismatched sent and later matching sent fails closed', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        { event: 'rendered', reader: 'outside-voice', sha256: 'sha-2', tree: full(T1) },
        { event: 'sent', reader: 'outside-voice', sha256: 'sha-wrong' },
        cleanOut('outside-voice'),
        { event: 'sent', reader: 'outside-voice', sha256: 'sha-2' },
        cleanOut('outside-voice'),
      ]],
      ['unvoided mismatched sent after superseding output fails closed', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        ...rs('outside-voice', 'sha-2'),
        cleanOut('outside-voice'),
        { event: 'sent', reader: 'outside-voice', sha256: 'sha-wrong' },
      ]],
      ['later output with incomplete_input cannot supersede unavailable', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        ...rs('outside-voice', 'sha-2'),
        cleanOut('outside-voice', T1, { incomplete_input: 'missing diff' }),
      ]],
      ['later output with blocked_kind cannot supersede unavailable', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        ...rs('outside-voice', 'sha-2'),
        cleanOut('outside-voice', T1, { blocked_kind: 'pre_dispatch_incompatible' }),
      ]],
      ['later output with tree_ok=false and matching reported_tree cannot supersede unavailable', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        ...rs('outside-voice', 'sha-2'),
        cleanOut('outside-voice', T1, { tree_ok: false }),
      ]],
      ['unrendered target unavailable row fails closed even with later bound output', [
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        ...rs('outside-voice', 'sha-2'),
        cleanOut('outside-voice'),
      ]],
      ['target unavailable row after cancel fails closed even with later bound output', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'cancelled', reader: 'outside-voice', reason: 'stopped', rendered: 'sha-1' },
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        ...rs('outside-voice', 'sha-2'),
        cleanOut('outside-voice'),
      ]],
      ['target unavailable row after blocked fails closed even with later bound output', [
        { event: 'rendered', reader: 'outside-voice', sha256: 'sha-1', tree: full(T1) },
        { event: 'blocked', reader: 'outside-voice', kind: 'pre_dispatch_incompatible', reason: 'bad', brief_sha: 'sha-1' },
        { event: 'sent', reader: 'outside-voice', sha256: 'sha-1' },
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        ...rs('outside-voice', 'sha-2'),
        cleanOut('outside-voice'),
      ]],
      ['target unavailable row without matching sent fails closed', [
        { event: 'rendered', reader: 'outside-voice', sha256: 'sha-1', tree: full(T1) },
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        ...rs('outside-voice', 'sha-2'),
        cleanOut('outside-voice'),
      ]],
      ['later bound output without matching sent fails closed', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        { event: 'rendered', reader: 'outside-voice', sha256: 'sha-2', tree: full(T1) },
        { event: 'sent', reader: 'outside-voice', sha256: 'sha-wrong' },
        cleanOut('outside-voice'),
      ]],
      ['pre-episode retry render cannot supersede later episode failure', [
        ...rs('outside-voice', 'sha-1'),
        ...rs('outside-voice/opus-read-only', 'sha-r', T1, { retry_of: 'outside-voice' }),
        ...rs('outside-voice', 'sha-2'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        cleanOut('outside-voice/opus-read-only'),
      ]],
      ['2-hop retry chain anchored before target episode cannot supersede later episode failure', [
        ...rs('outside-voice', 'sha-1'),
        ...rs('outside-voice/opus-read-only', 'sha-r1', T1, { retry_of: 'outside-voice' }),
        ...rs('outside-voice', 'sha-2'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        ...rs('outside-voice/gemini-4-carbon', 'sha-r2', T1, { retry_of: 'outside-voice/opus-read-only' }),
        cleanOut('outside-voice/gemini-4-carbon'),
      ]],
      ['cyclic retry_of fails closed without hanging', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        ...rs('outside-voice/a', 'sha-2', T1, { retry_of: 'outside-voice/b' }),
        ...rs('outside-voice/b', 'sha-3', T1, { retry_of: 'outside-voice/a' }),
        cleanOut('outside-voice/b'),
      ]],
      ['non-outside-voice intermediate retry_of fails closed', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        ...rs('red-team', 'sha-2', T1, { retry_of: 'outside-voice' }),
        ...rs('outside-voice/opus-read-only', 'sha-3', T1, { retry_of: 'red-team' }),
        cleanOut('outside-voice/opus-read-only'),
      ]],
      ['same-reader new render cannot supersede tree-less or tree-bearing cyber_policy_refused returned_refusal', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, blocked_kind: 'returned_refusal', refusal_code: 'cyber_policy_refused', ids: [] },
        ...rs('outside-voice', 'sha-2'),
        cleanOut('outside-voice'),
      ]],
      ['same-episode refusal without verbatim resend fails closed', [
        ...rs('red-team', 'sha-1'),
        { event: 'output', reader: 'red-team', review: false, blocked_kind: 'returned_refusal', refusal_code: 'review_refused', tree: full(T1), reported_tree: full(T1), tree_ok: true, ids: [] },
        cleanOut('red-team'),
      ]],
      ['unsuperseded tree-bearing returned_refusal fails closed even on matching tree', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, blocked_kind: 'returned_refusal', refusal_code: 'cyber_policy_refused', tree: full(T1), reported_tree: full(T1), tree_ok: true, ids: [] },
      ]],
      ['unsuperseded native tree-bearing returned_refusal fails closed even on matching tree', [
        ...rs('red-team', 'sha-1'),
        { event: 'output', reader: 'red-team', review: false, blocked_kind: 'returned_refusal', refusal_code: 'review_refused', tree: full(T1), reported_tree: full(T1), tree_ok: true, ids: [] },
      ]],
      ['unavailable row with non-array ids fails closed', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: 'bad' },
        ...rs('outside-voice', 'sha-2'),
        cleanOut('outside-voice'),
      ]],
      ['same-reader resume cannot supersede unavailable cyber_policy_refused', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'cyber_policy_refused', ids: [] },
        ...rs('outside-voice', 'sha-2'),
        cleanOut('outside-voice'),
      ]],
      ['non-cyber_policy returned_refusal cannot be superseded by a retry chain', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, blocked_kind: 'returned_refusal', refusal_code: 'review_refused', ids: [] },
        ...rs('outside-voice/opus-read-only', 'sha-2', T1, { retry_of: 'outside-voice' }),
        cleanOut('outside-voice/opus-read-only'),
      ]],
      ['native reader returned_refusal cannot be superseded even with cyber_policy_refused retry', [
        ...rs('red-team', 'sha-1'),
        { event: 'output', reader: 'red-team', review: false, blocked_kind: 'returned_refusal', refusal_code: 'cyber_policy_refused', ids: [] },
        ...rs('outside-voice/opus-read-only', 'sha-2', T1, { retry_of: 'red-team' }),
        cleanOut('outside-voice/opus-read-only'),
      ]],
      ['target quarantined after failed output without same-reader replacement fails closed', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, blocked_kind: 'returned_refusal', refusal_code: 'cyber_policy_refused', ids: [] },
        { event: 'quarantined', reader: 'outside-voice', ids: [] },
        ...rs('outside-voice/opus-read-only', 'sha-2', T1, { retry_of: 'outside-voice' }),
        cleanOut('outside-voice/opus-read-only'),
      ]],
      ['unavailable output carrying findings cannot be skipped', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: ['outside-voice#1'] },
        ...rs('outside-voice', 'sha-2'),
        cleanOut('outside-voice'),
      ]],
      ['contradictory review=true with unavailable fails closed', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: true, unavailable: 'timeout', ids: [] },
        ...rs('outside-voice', 'sha-2'),
        cleanOut('outside-voice'),
      ]],
      ['whitespace-only unavailable fails closed', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: '   ', ids: [] },
        ...rs('outside-voice', 'sha-2'),
        cleanOut('outside-voice'),
      ]],
      ['later output with mismatched tree cannot supersede unavailable', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        ...rs('outside-voice', 'sha-2'),
        cleanOut('outside-voice', T1, { reported_tree: full(T2), tree_ok: false }),
      ]],
      ['same-family outside-voice output cannot supersede prior unavailable', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        ...rs('outside-voice/same-family', 'sha-2', T1, { retry_of: 'outside-voice' }),
        cleanOut('outside-voice/same-family', T1, { outside: { provider: 'google', model: 'gemini', family: 'google', native_family: 'google' } }),
      ]],
    ];
    // Quarantined episode in p1 cannot be cleared by a same-pass sibling ledger (p1-voices).
    {
      const f1 = writeLedger([
        ...rs('outside-voice', 'sha-1', T1, { at: '2026-12-17T10:00:00Z' }),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        { event: 'quarantined', reader: 'outside-voice', ids: [] },
      ], 'p1');
      const f2 = writeLedger([
        ...rs('outside-voice', 'sha-2', T1, { at: '2026-12-17T10:05:00Z' }),
        cleanOut('outside-voice', T1),
      ], 'p1-voices');
      const res = evaluateReviewRun({
        summary: { passes: 1, blocking_found: 0, deferred: 0, noted: 0, fixed: 0, scope: 'frozen', review_complete: true, review_tree: full(T1) },
        rows: [makeRow(1, T1)],
        files: [f1, f2],
        since: '2026-12-17T09:00:00Z',
        base: 'main',
        unlogged: [],
        blockers: 0,
        allowLegacy: false,
      });
      expect(res.refusal).toBe('REVIEW_STAGES_INCOMPLETE');
    }
    // Superseded quarantined output carrying a foreign tree still fails closed with REVIEW_TREE_MISMATCH.
    expect(evalWith([
      ...rs('outside-voice', 'sha-1', T1),
      { event: 'output', reader: 'outside-voice', review: false, tree: full(T2), reported_tree: full(T2), tree_ok: true, ids: [] },
      { event: 'quarantined', reader: 'outside-voice', ids: [] },
      ...rs('outside-voice', 'sha-2', T1),
      cleanOut('outside-voice', T1),
    ]).refusal).toContain('REVIEW_TREE_MISMATCH');

    for (const [label, events] of cases) {
      expect(evalWith(events), label).toEqual({ refusal: 'REVIEW_STAGES_INCOMPLETE' });
    }

    // Real fetch-quarantined review: true output in p1 cannot clear when scoped p2 omits that reader, and clears once p2 re-runs it cleanly.
    {
      const f1 = writeLedger([
        ...rs('red-team', 'sha-1', T1),
        cleanOut('red-team', T1),
        { event: 'quarantined', reader: 'red-team', ids: [] },
      ], 'p1');
      const f2Omit = writeLedger([...rs('outside-voice', 'sha-2', T2), cleanOut('outside-voice', T2)], 'p2');
      const f2Clean = writeLedger([...rs('red-team', 'sha-3', T2), cleanOut('red-team', T2)], 'p2');
      expect(evaluateReviewRun({
        summary: { passes: 2, blocking_found: 0, deferred: 0, noted: 0, fixed: 0, scope: 'frozen', review_complete: true, review_tree: full(T2) },
        rows: [makeRow(1, T1), makeRow(2, T2)],
        files: [f1, f2Omit],
        since: '2026-12-17T09:00:00Z', base: 'main', unlogged: [], blockers: 0, allowLegacy: false, carriedFromTree: T1,
      }).refusal).toBe('REVIEW_STAGES_INCOMPLETE');
      expect(evaluateReviewRun({
        summary: { passes: 2, blocking_found: 0, deferred: 0, noted: 0, fixed: 0, scope: 'frozen', review_complete: true, review_tree: full(T2) },
        rows: [makeRow(1, T1), makeRow(2, T2)],
        files: [f1, f2Clean],
        since: '2026-12-17T09:00:00Z', base: 'main', unlogged: [], blockers: 0, allowLegacy: false, carriedFromTree: T1,
      })).toEqual({ mode: 'strict' });
    }

    // review: true output with sameFamilyOutput or incomplete_input fails closed in evaluateReviewRun().
    expect(evalWith([
      ...rs('outside-voice', 'sha-1', T1),
      cleanOut('outside-voice', T1, { outside: { provider: 'google', model: 'gemini', family: 'google', native_family: 'google' } }),
    ]).refusal).toBe('REVIEW_STAGES_INCOMPLETE');
    expect(evalWith([
      ...rs('red-team', 'sha-1', T1),
      cleanOut('red-team', T1, { incomplete_input: 'missing diff' }),
    ]).refusal).toBe('REVIEW_STAGES_INCOMPLETE');

    // Well-formed not_reviewed (incomplete_input / missing clean marker) in p1 recovers cleanly on p2, fails closed if omitted or single-pass.
    {
      const f1 = writeLedger([
        ...rs('red-team', 'sha-1', T1),
        { event: 'output', reader: 'red-team', review: false, incomplete_input: 'missing diff', tree: full(T1), reported_tree: full(T1), tree_ok: true, ids: [] },
      ], 'p1');
      const f2Clean = writeLedger([...rs('red-team', 'sha-2', T2), cleanOut('red-team', T2)], 'p2');
      const f2Omit = writeLedger([...rs('outside-voice', 'sha-2', T2), cleanOut('outside-voice', T2)], 'p2');
      expect(evaluateReviewRun({
        summary: { passes: 2, blocking_found: 0, deferred: 0, noted: 0, fixed: 0, scope: 'frozen', review_complete: true, review_tree: full(T2) },
        rows: [makeRow(1, T1), makeRow(2, T2)],
        files: [f1, f2Clean],
        since: '2026-12-17T09:00:00Z', base: 'main', unlogged: [], blockers: 0, allowLegacy: false, carriedFromTree: T1,
      })).toEqual({ mode: 'strict' });
      expect(evaluateReviewRun({
        summary: { passes: 2, blocking_found: 0, deferred: 0, noted: 0, fixed: 0, scope: 'frozen', review_complete: true, review_tree: full(T2) },
        rows: [makeRow(1, T1), makeRow(2, T2)],
        files: [f1, f2Omit],
        since: '2026-12-17T09:00:00Z', base: 'main', unlogged: [], blockers: 0, allowLegacy: false, carriedFromTree: T1,
      }).refusal).toBe('REVIEW_STAGES_INCOMPLETE');
    }

    // Quarantine -> cyber_policy_refused -> planCyberRetry (retry_of: 'outside-voice#2') clears in evaluateReviewRun().
    expect(evalWith([
      ...rs('outside-voice', 'sha-1', T1),
      cleanOut('outside-voice', T1),
      { event: 'quarantined', reader: 'outside-voice', ids: [] },
      ...rs('outside-voice', 'sha-2', T1),
      { event: 'output', reader: 'outside-voice', review: false, blocked_kind: 'returned_refusal', refusal_code: 'cyber_policy_refused', ids: [] },
      ...rs('outside-voice/opus-read-only', 'sha-3', T1, { retry_of: 'outside-voice#2' }),
      cleanOut('outside-voice/opus-read-only', T1),
    ])).toEqual({ mode: 'strict' });

    // Split-ledger boundaries: cyber_policy_refused requireRetry, split mid-chain multi-hop, directional equal-timestamp, slice mismatch, p01 ignored, mixed-model p2 slices rejected.
    {
      const mkMulti = (specs: Array<{ dirName: string; events: Record<string, unknown>[] }>, rows: ReturnType<typeof makeRow>[], summaryTree = T1) => {
        const files = specs.map(s => writeLedger(s.events, s.dirName));
        return evaluateReviewRun({
          summary: { passes: rows.length, blocking_found: 0, deferred: 0, noted: 0, fixed: 0, scope: 'frozen', review_complete: true, review_tree: full(summaryTree) },
          rows, files, since: '2026-12-17T09:00:00Z', base: 'main', unlogged: [], blockers: 0, allowLegacy: false,
          ...(summaryTree !== T1 ? { carriedFromTree: T1 } : {}),
        });
      };
      expect(mkMulti([
        { dirName: 'p1', events: [...rs('outside-voice', 's1', T1, { at: '2026-12-17T10:00:00Z' }), { event: 'output', reader: 'outside-voice', review: false, blocked_kind: 'returned_refusal', refusal_code: 'cyber_policy_refused', ids: [] }] },
        { dirName: 'p1-voices', events: [...rs('outside-voice', 's2', T1, { at: '2026-12-17T10:01:00Z' }), cleanOut('outside-voice', T1)] },
      ], [makeRow(1, T1)]).refusal).toBe('REVIEW_STAGES_INCOMPLETE');
      expect(mkMulti([
        { dirName: 'p1', events: [...rs('outside-voice', 's1', T1, { at: '2026-12-17T10:00:00Z' }), { event: 'output', reader: 'outside-voice', review: false, blocked_kind: 'returned_refusal', refusal_code: 'cyber_policy_refused', ids: [] }] },
        { dirName: 'p1-voices', events: [...rs('outside-voice/opus-read-only', 's2', T1, { retry_of: 'outside-voice', at: '2026-12-17T10:01:00Z' }), cleanOut('outside-voice/opus-read-only', T1)] },
      ], [makeRow(1, T1)])).toEqual({ mode: 'strict' });
      expect(mkMulti([
        { dirName: 'p1', events: [
          ...rs('outside-voice/codex', 's1', T1, { at: '2026-12-17T10:00:00Z' }),
          { event: 'output', reader: 'outside-voice/codex', review: false, blocked_kind: 'returned_refusal', refusal_code: 'cyber_policy_refused', ids: [] },
          ...rs('outside-voice/opus-read-only', 's2', T1, { retry_of: 'outside-voice/codex', at: '2026-12-17T10:01:00Z' }),
          { event: 'output', reader: 'outside-voice/opus-read-only', review: false, blocked_kind: 'returned_refusal', refusal_code: 'cyber_policy_refused', ids: [] },
        ] },
        { dirName: 'p1-voices', events: [
          ...rs('outside-voice/gemini-4-carbon', 's3', T1, { retry_of: 'outside-voice/opus-read-only', at: '2026-12-17T10:02:00Z' }),
          cleanOut('outside-voice/gemini-4-carbon', T1),
        ] },
      ], [makeRow(1, T1)])).toEqual({ mode: 'strict' });
      expect(mkMulti([
        { dirName: 'p1', events: [...rs('outside-voice', 's1', T1, { at: '2026-12-17T10:00:00Z' }), { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] }] },
        { dirName: 'p1-voices', events: [...rs('outside-voice', 's2', T1, { at: '2026-12-17T10:00:00Z' }), cleanOut('outside-voice', T1)] },
      ], [makeRow(1, T1)])).toEqual({ mode: 'strict' });
      expect(mkMulti([
        { dirName: 'p1', events: [...rs('outside-voice', 's1', T1, { at: '2026-12-17T10:00:00Z' }), cleanOut('outside-voice', T1)] },
        { dirName: 'p1-voices', events: [...rs('outside-voice', 's2', T1, { at: '2026-12-17T10:00:00Z' }), { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] }] },
      ], [makeRow(1, T1)]).refusal).toBe('REVIEW_STAGES_INCOMPLETE');
      expect(mkMulti([
        { dirName: 'p1', events: [...rs('outside-voice#1/2', 's1', T1, { at: '2026-12-17T10:00:00Z' }), { event: 'output', reader: 'outside-voice#1/2', review: false, unavailable: 'timeout', ids: [] }] },
        { dirName: 'p1-voices', events: [...rs('outside-voice/opus#2/2', 's2', T1, { at: '2026-12-17T10:01:00Z' }), cleanOut('outside-voice/opus#2/2', T1)] },
      ], [makeRow(1, T1)]).refusal).toBe('REVIEW_STAGES_INCOMPLETE');
      expect(mkMulti([
        { dirName: 'p1', events: [...rs('outside-voice', 's1', T1, { at: '2026-12-17T10:00:00Z' }), { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] }] },
        { dirName: 'p01', events: [...rs('outside-voice', 's2', T1, { at: '2026-12-17T10:01:00Z' }), cleanOut('outside-voice', T1)] },
      ], [makeRow(1, T1)]).refusal).toBe('REVIEW_EVIDENCE_AMBIGUOUS');
      expect(mkMulti([
        { dirName: 'p0', events: [...rs('outside-voice', 's1', T1), cleanOut('outside-voice', T1)] },
      ], [makeRow(1, T1)]).refusal).toBe('REVIEW_EVIDENCE_AMBIGUOUS');
      // Mixed-model unrelated half-slices in p2 still fail closed, while sliced p2 planCyberRetry clears p1 outside-voice unavailable.
      expect(mkMulti([
        { dirName: 'p1-voices', events: [...rs('outside-voice', 's1', T1), { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] }] },
        { dirName: 'p2-voices', events: [...rs('outside-voice/a#1/2', 's2a', T2), cleanOut('outside-voice/a#1/2', T2), ...rs('outside-voice/b#2/2', 's2b', T2), cleanOut('outside-voice/b#2/2', T2)] },
      ], [makeRow(1, T1), makeRow(2, T2)], T2).refusal).toBe('REVIEW_STAGES_INCOMPLETE');
      expect(mkMulti([
        { dirName: 'p1-voices', events: [...rs('outside-voice', 's1', T1), { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] }] },
        { dirName: 'p2-voices', events: [
          ...rs('outside-voice#1/2', 's2a', T2), cleanOut('outside-voice#1/2', T2),
          ...rs('outside-voice#2/2', 's2b', T2), { event: 'output', reader: 'outside-voice#2/2', review: false, blocked_kind: 'returned_refusal', refusal_code: 'cyber_policy_refused', ids: [] },
          ...rs('outside-voice/opus-read-only#2/2', 's2c', T2, { retry_of: 'outside-voice#2/2' }), cleanOut('outside-voice/opus-read-only#2/2', T2),
        ] },
      ], [makeRow(1, T1), makeRow(2, T2)], T2)).toEqual({ mode: 'strict' });
      expect(mkMulti([
        { dirName: 'p1-voices', events: [...rs('outside-voice', 's1', T1), { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] }] },
        { dirName: 'p2-voices', events: [
          ...rs('outside-voice#1/2', 's2a', T2), cleanOut('outside-voice#1/2', T2),
          ...rs('outside-voice#2/2', 's2b', T2), { event: 'output', reader: 'outside-voice#2/2', review: false, unavailable: 'timeout', ids: [] },
          ...rs('outside-voice/opus-read-only#2/2', 's2c', T2, { retry_of: 'outside-voice#2/2' }), cleanOut('outside-voice/opus-read-only#2/2', T2),
        ] },
      ], [makeRow(1, T1), makeRow(2, T2)], T2)).toEqual({ mode: 'strict' });
    }

    // Omitted or non-boolean review outputs (unrendered, wrong-send, null/string review, non-array ids) fail closed.
    expect(evalWith([
      { event: 'output', reader: 'red-team', tree: full(T1), reported_tree: full(T1), tree_ok: true, ids: [] },
    ]).refusal).toBe('REVIEW_STAGES_INCOMPLETE');
    expect(evalWith([
      { event: 'rendered', reader: 'red-team', sha256: 'sha-1', tree: full(T1) },
      { event: 'sent', reader: 'red-team', sha256: 'sha-wrong' },
      { event: 'output', reader: 'red-team', tree: full(T1), reported_tree: full(T1), tree_ok: true, ids: [] },
    ]).refusal).toBe('REVIEW_STAGES_INCOMPLETE');
    expect(evalWith([
      ...rs('red-team', 'sha-1', T1),
      { event: 'output', reader: 'red-team', review: null, tree: full(T1), reported_tree: full(T1), tree_ok: true, ids: [] },
    ]).refusal).toBe('REVIEW_STAGES_INCOMPLETE');
    expect(evalWith([
      ...rs('red-team', 'sha-1', T1),
      { event: 'output', reader: 'red-team', review: 'false', tree: full(T1), reported_tree: full(T1), tree_ok: true, ids: [] },
    ]).refusal).toBe('REVIEW_STAGES_INCOMPLETE');
    expect(evalWith([
      ...rs('red-team', 'sha-1', T1),
      { event: 'output', reader: 'red-team', tree: full(T1), reported_tree: full(T1), tree_ok: true, ids: 'bad' },
    ]).refusal).toBe('REVIEW_STAGES_INCOMPLETE');

    // Unrendered disqualified outputs, unsent/mismatched-send review:true outputs, single-pass not_reviewed, and mismatched-tree quarantined/not_reviewed fail closed.
    expect(evalWith([
      cleanOut('outside-voice', T1, { outside: { provider: 'google', model: 'gemini', family: 'google', native_family: 'google' } }),
    ]).refusal).toBe('REVIEW_STAGES_INCOMPLETE');
    expect(evalWith([
      { event: 'rendered', reader: 'red-team', sha256: 'sha-1', tree: full(T1) },
      { event: 'sent', reader: 'red-team', sha256: 'sha-wrong' },
      cleanOut('red-team', T1),
    ]).refusal).toBe('REVIEW_STAGES_INCOMPLETE');
    expect(evalWith([
      ...rs('red-team', 'sha-1', T1),
      { event: 'output', reader: 'red-team', review: false, incomplete_input: 'missing diff', tree: full(T1), reported_tree: full(T1), tree_ok: true, ids: [] },
    ]).refusal).toBe('REVIEW_STAGES_INCOMPLETE');
    expect(evalWith([
      ...rs('red-team', 'sha-1', T1),
      cleanOut('red-team', T1, { reported_tree: full(T2), tree_ok: false }),
      { event: 'quarantined', reader: 'red-team', ids: [] },
      ...rs('red-team', 'sha-2', T1),
      cleanOut('red-team', T1),
    ]).refusal).toBe('REVIEW_TREE_MISMATCH');
    expect(evalWith([
      ...rs('red-team', 'sha-1', T1),
      { event: 'output', reader: 'red-team', review: false, incomplete_input: 'missing diff', tree: full(T2), reported_tree: full(T2), tree_ok: true, ids: [] },
    ]).refusal).toBe('REVIEW_TREE_MISMATCH');
    // Same-family quarantined or cyber_policy_refused outputs stay invalid even if rerun/retried cleanly.
    expect(evalWith([
      ...rs('outside-voice', 'sha-1', T1),
      cleanOut('outside-voice', T1, { outside: { provider: 'google', model: 'gemini', family: 'google', native_family: 'google' } }),
      { event: 'quarantined', reader: 'outside-voice', ids: [] },
      ...rs('outside-voice', 'sha-2', T1),
      cleanOut('outside-voice', T1),
    ]).refusal).toBe('REVIEW_STAGES_INCOMPLETE');
    expect(evalWith([
      ...rs('outside-voice', 'sha-1', T1),
      { event: 'output', reader: 'outside-voice', review: false, blocked_kind: 'returned_refusal', refusal_code: 'cyber_policy_refused', ids: [], outside: { provider: 'google', model: 'gemini', family: 'google', native_family: 'google' } },
      ...rs('outside-voice/opus-read-only', 'sha-2', T1, { retry_of: 'outside-voice' }),
      cleanOut('outside-voice/opus-read-only', T1),
    ]).refusal).toBe('REVIEW_STAGES_INCOMPLETE');
  });

  test('fails closed with REVIEW_TREE_MISMATCH on missing or mismatched tree in active/final review outputs', () => {
    const cases: Array<[string, Record<string, unknown>[]]> = [
      ['active output missing tree/reported_tree', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: true, ids: [] },
      ]],
      ['active output with mismatched reported_tree', [
        ...rs('outside-voice', 'sha-1'),
        cleanOut('outside-voice', T1, { reported_tree: full(T2) }),
      ]],
      ['active output with tree_ok=false', [
        ...rs('outside-voice', 'sha-1'),
        cleanOut('outside-voice', T1, { tree_ok: false }),
      ]],
      ['active output on wrong tree', [
        ...rs('outside-voice', 'sha-1'),
        cleanOut('outside-voice', T3),
      ]],
      ['inline cyber_policy_refused returned_refusal carrying wrong tree fails with REVIEW_TREE_MISMATCH', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, blocked_kind: 'returned_refusal', refusal_code: 'cyber_policy_refused', tree: full(T3), reported_tree: full(T3), tree_ok: true, ids: [] },
        ...rs('outside-voice/opus-read-only', 'sha-2', T1, { retry_of: 'outside-voice' }),
        cleanOut('outside-voice/opus-read-only'),
      ]],
      ['tree-less returned_refusal carrying forged tree_ok=false fails with REVIEW_TREE_MISMATCH', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, blocked_kind: 'returned_refusal', refusal_code: 'cyber_policy_refused', tree_ok: false, ids: [] },
        ...rs('outside-voice/opus-read-only', 'sha-2', T1, { retry_of: 'outside-voice' }),
        cleanOut('outside-voice/opus-read-only'),
      ]],
      ['unavailable row carrying forged tree/reported_tree/tree_ok fails with REVIEW_TREE_MISMATCH even if superseded', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', tree: full(T3), reported_tree: full(T2), tree_ok: false, ids: [] },
        ...rs('outside-voice', 'sha-2'),
        cleanOut('outside-voice'),
      ]],
      ['unsuperseded unavailable carrying unexpected matching tree/reported_tree fails with REVIEW_TREE_MISMATCH', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', tree: full(T1), reported_tree: full(T1), tree_ok: true, ids: [] },
      ]],
      ['non-unavailable review=false output with mismatched tree and new render (not same-episode resend) fails with REVIEW_TREE_MISMATCH', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, tree: full(T1), reported_tree: full(T2), tree_ok: false, ids: [] },
        ...rs('outside-voice', 'sha-2'),
        cleanOut('outside-voice'),
      ]],
      ['superseded outside-voice does not mask mismatched tree on another active reader', [
        ...rs('outside-voice', 'sha-1'),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        ...rs('outside-voice', 'sha-2'),
        cleanOut('outside-voice'),
        ...rs('red-team', 'sha-3'),
        cleanOut('red-team', T1, { reported_tree: full(T2), tree_ok: false }),
      ]],
      ['pre-resume rendered brief on stale tree still fails closed even after clean resume output', [
        ...rs('outside-voice', 'sha-1', T3),
        { event: 'output', reader: 'outside-voice', review: false, unavailable: 'timeout', ids: [] },
        ...rs('outside-voice', 'sha-2'),
        cleanOut('outside-voice'),
      ]],
    ];

    for (const [label, events] of cases) {
      expect(evalWith(events), label).toEqual({ refusal: 'REVIEW_TREE_MISMATCH' });
    }
  });
});


describe.skipIf(process.platform === 'win32')('checkReviewSummary whole-PR security clearing, cap-stop, and base resolution', () => {
  test('clears a fixed ledger-identified security blocker via clearByReview and fails closed on post-review cap-stop', () => {
    const repo = makeFixtureRepo({ policy: {
      ...DEFAULT_POLICY, merge: 'direct', release_tool: null, release_outputs: [], min_gstack_version: MERGE_KEY_VERSION,
      changelog_fragments: { dir: 'changelog.d', required_checks: ['unit-tests'] },
    } });
    repos.push(repo);
    Object.assign(repo.env, { GSTACK_MODEL_FAMILY: 'google', GSTACK_SESSION_KIND: 'spawned' });
    const { git, work } = repo;
    const call = (tool: string, ...args: string[]) => runBin(repo, 'gstack-' + tool, args);
    const ok = (tool: string, ...args: string[]) => {
      const r = call(tool, ...args);
      expect(r.status, tool + ' ' + args[0] + ': ' + r.err + ' ' + r.out).toBe(0);
      return r.out.trim();
    };
    fs.writeFileSync(path.join(work, 'auth.ts'), 'export function check(x: string) {\n  return x === "ok";\n}\n');
    git('add', '.');
    git('commit', '-qm', 'base auth');
    git('push', '-q', 'origin', 'main');
    git('checkout', '-qb', 'sec-clear-elig');
    fs.writeFileSync(path.join(work, 'auth.ts'), 'export function check(x: string) {\n  return x.length > 0;\n}\n');
    git('commit', '-qam', 'intro auth bug');
    const h1 = git('rev-parse', 'HEAD');
    const t1 = git('rev-parse', 'HEAD^{tree}');
    const since = new Date(Date.now() - 60_000).toISOString();
    const slug = ok('slug', '--get', 'SLUG');
    const log = path.join(repo.home, 'projects', slug, 'sec-clear-elig-reviews.jsonl');
    fs.mkdirSync(path.dirname(log), { recursive: true });
    const fp = 'auth.ts:2:security';
    const ledgerId = 'p1/red-team#1';
    const tRaise = new Date(Date.now() - 30_000).toISOString();
    const raiseRow = {
      skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', completed: true, converged: false,
      status: 'issues_found', issues_found: 1, critical: 1, findings_open: 1, commit_full: h1, tree: t1, wtree: t1,
      timestamp: tRaise, review_binding: { state: 'verified', started_at: tRaise, start_wtree: t1, end_wtree: t1 },
      findings: [{ id: ledgerId, ledger_id: ledgerId, fingerprint: fp, severity: 'CRITICAL', blocking: true, action: 'open', raised_by: 'red-team' }],
    };
    fs.writeFileSync(log, JSON.stringify(raiseRow) + '\n');
    fs.writeFileSync(path.join(work, 'auth.ts'), 'export function check(x: string) {\n  return x === "verified";\n}\n');
    git('commit', '-qam', 'fix auth check');
    const h2 = git('rev-parse', 'HEAD');
    const t2 = git('rev-parse', 'HEAD^{tree}');
    const tClean = new Date(Date.now() - 10_000).toISOString();
    const cleanRow = {
      skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', completed: true, converged: true,
      status: 'clean', issues_found: 0, critical: 0, findings_open: 0, commit_full: h2, tree: t2, wtree: t2,
      timestamp: tClean, review_binding: { state: 'verified', started_at: tClean, start_wtree: t2, end_wtree: t2 },
      findings: [],
    };
    fs.appendFileSync(log, JSON.stringify(cleanRow) + '\n');
    const prevHome = process.env.GSTACK_HOME;
    const prevState = process.env.GSTACK_STATE_ROOT;
    process.env.GSTACK_HOME = repo.home;
    process.env.GSTACK_STATE_ROOT = repo.home;
    try {
      expect(checkReviewSummary(work, ['--base', 'main', '--since', since, '--no-ledger'])).toBeUndefined();
      const ledgerPath = branchRoundsPath(work, process.env, 'sec-clear-elig').file;
      fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
      fs.writeFileSync(ledgerPath, JSON.stringify({
        v: 1, branch: 'sec-clear-elig', slug, updated_at: new Date().toISOString(), rounds: [],
        stops: [{ at: new Date(Date.now() + 5_000).toISOString(), source: 'stop', head: h2, tree: t2, rounds: 2, cap: 2, reason: 'post-review stop', unresolved_blockers: [fp], evidence_paths: [] }],
      }, null, 2) + '\n');
      const blockedRes = checkReviewSummary(work, ['--base', 'main', '--since', since, '--no-ledger']);
      expect(blockedRes).toBeDefined();
      expect(blockedRes).toContain('REVIEW_UNRECORDED_BLOCKERS');
      expect(blockedRes).toContain(fp);

      // A cap-refusal stop whose only change since the reviewed head is a ruled docs edit is cleared.
      fs.writeFileSync(path.join(work, 'README.md'), 'Auth check verifies every token on checkout.\n');
      git('add', 'README.md');
      git('commit', '-qm', 'docs claim on ruled branch');
      const h3 = git('rev-parse', 'HEAD');
      const t3 = git('rev-parse', 'HEAD^{tree}');
      ok('approvals', 'rule', '--finding', 'edit:README.md', '--head', h3, '--reason', 'ruled docs edit', '--words', 'approved edit:README.md', '--by', 'Captain Fixture (FX-1)');
      ok('approvals', 'rule', '--finding', fp, '--head', h2, '--reason', 'fixed on h2', '--words', 'approved note', '--by', 'Captain Fixture (FX-1)');
      fs.writeFileSync(ledgerPath, JSON.stringify({
        v: 1, branch: 'sec-clear-elig', slug, updated_at: new Date().toISOString(), rounds: [
          { id: 'r1', round_kind: 'full', source: 'dispatch', pass_id: 'p1', head: h1, tree: t1, wtree: t1, started_at: tRaise, completed_at: tRaise, status: 'issues_found', blocking_open: [fp], evidence_paths: [log] },
          { id: 'r2', round_kind: 'full', source: 'dispatch', pass_id: 'p2', head: h2, tree: t2, wtree: t2, started_at: tClean, completed_at: tClean, status: 'clean', blocking_open: [], evidence_paths: [log] },
        ],
        stops: [{ at: new Date(Date.now() + 5_000).toISOString(), source: 'cap-refusal', head: h3, tree: t3, rounds: 2, cap: 2, reason: 'REVIEW_STOPPED', unresolved_blockers: [], evidence_paths: [log] }],
      }, null, 2) + '\n');
      const scopeOut = runBin(repo, 'gstack-review-scope', ['summary', '--json', '--base', 'main', '--since', since, '--no-ledger'], { GSTACK_STATE_ROOT: repo.home, GSTACK_HOME: repo.home });
      expect(scopeOut.err).toContain('REVIEW_ELIGIBILITY:');
      expect(scopeOut.err).not.toContain('REVIEW_CAP_STOP:');
      expect(checkReviewSummary(work, ['--base', 'main', '--since', since, '--no-ledger'])).toBeUndefined();
    } finally {
      if (prevHome === undefined) delete process.env.GSTACK_HOME; else process.env.GSTACK_HOME = prevHome;
      if (prevState === undefined) delete process.env.GSTACK_STATE_ROOT; else process.env.GSTACK_STATE_ROOT = prevState;
    }
  }, 60_000);

  test('releaseReviewProblem gates saved.base on savedMatchesHead, differentiates stacked base verdicts, and rejects malformed or dash-prefixed --base args', () => {
    const repo = makeFixtureRepo({ policy: {
      ...DEFAULT_POLICY, merge: 'direct', release_tool: null, release_outputs: [], min_gstack_version: MERGE_KEY_VERSION,
      changelog_fragments: { dir: 'changelog.d', required_checks: ['unit-tests'] },
    } });
    repos.push(repo);
    Object.assign(repo.env, { GSTACK_MODEL_FAMILY: 'google', GSTACK_SESSION_KIND: 'spawned' });
    const { git, work } = repo;
    git('branch', '-m', 'main', 'master');
    fs.writeFileSync(path.join(work, 'auth.ts'), 'export function check(x: string) {\n  return x === "ok";\n}\n');
    git('add', 'auth.ts');
    git('commit', '-qm', 'base on master');
    git('push', '-qu', 'origin', 'master');
    git('--git-dir', path.join(repo.root, 'origin.git'), 'symbolic-ref', 'HEAD', 'refs/heads/master');
    git('push', '-q', 'origin', ':main');
    git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/master');
    git('checkout', '-qb', 'feat-master');
    fs.writeFileSync(path.join(work, 'auth.ts'), 'export function check(x: string) {\n  return x.length > 0;\n}\n');
    git('commit', '-qam', 'intro auth bug');
    const h1 = git('rev-parse', 'HEAD');
    const t1 = git('rev-parse', 'HEAD^{tree}');
    const since = new Date(Date.now() - 60_000).toISOString();
    const slugRes = runBin(repo, 'gstack-slug', ['--get', 'SLUG']);
    expect(slugRes.status).toBe(0);
    const slug = slugRes.out.trim();
    const log = path.join(repo.home, 'projects', slug, 'feat-master-reviews.jsonl');
    fs.mkdirSync(path.dirname(log), { recursive: true });
    const fp = 'auth.ts:2:security';
    const ledgerId = 'p1/red-team#1';
    const tRaise = new Date(Date.now() - 30_000).toISOString();
    fs.writeFileSync(log, JSON.stringify({
      skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', completed: true, converged: false,
      status: 'issues_found', issues_found: 1, critical: 1, findings_open: 1, commit_full: h1, tree: t1, wtree: t1,
      timestamp: tRaise, review_binding: { state: 'verified', started_at: tRaise, start_wtree: t1, end_wtree: t1 },
      findings: [{ id: ledgerId, ledger_id: ledgerId, fingerprint: fp, severity: 'CRITICAL', blocking: true, action: 'open', raised_by: 'red-team' }],
    }) + '\n');
    fs.writeFileSync(path.join(work, 'auth.ts'), 'export function check(x: string) {\n  return x === "verified";\n}\n');
    git('commit', '-qam', 'fix auth bug');
    const h2 = git('rev-parse', 'HEAD');
    const t2 = git('rev-parse', 'HEAD^{tree}');
    const tClean = new Date(Date.now() - 10_000).toISOString();
    fs.appendFileSync(log, JSON.stringify({
      skill: 'review', via: 'ship', pass: 2, review_scope: 'frozen', completed: true, converged: true,
      status: 'clean', issues_found: 0, critical: 0, findings_open: 0, commit_full: h2, tree: t2, wtree: t2,
      timestamp: tClean, review_binding: { state: 'verified', started_at: tClean, start_wtree: t2, end_wtree: t2 },
      findings: [],
    }) + '\n');
    // Unrelated commit h3 after h2 so parent-stack at h2 differentiates from master:
    // master..h3 contains fix commit h2 (clears), whereas parent-stack..h3 excludes h2 (fails closed!).
    fs.writeFileSync(path.join(work, 'notes.ts'), 'export const note = 1;\n');
    git('add', 'notes.ts');
    git('commit', '-qm', 'unrelated commit after clean review');
    git('branch', 'parent-stack', h2);
    const prevHome = process.env.GSTACK_HOME;
    const prevState = process.env.GSTACK_STATE_ROOT;
    process.env.GSTACK_HOME = repo.home;
    process.env.GSTACK_STATE_ROOT = repo.home;
    try {
      // Valid --base forms, superseded empty --base, and default master fallback all succeed.
      expect(checkReviewSummary(work, ['--base=master', '--since', since, '--no-ledger'])).toBeUndefined();
      expect(checkReviewSummary(work, ['--base', 'main', '--base', 'master', '--since', since, '--no-ledger'])).toBeUndefined();
      expect(checkReviewSummary(work, ['--base', '', '--base', 'master', '--since', since, '--no-ledger'])).toBeUndefined();
      expect(checkReviewSummary(work, ['--base=', '--base', 'master', '--since', since, '--no-ledger'])).toBeUndefined();
      expect(checkReviewSummary(work, ['--since', since, '--no-ledger'])).toBeUndefined();

      // Malformed, empty, dangling, and dash-prefixed --base args fail closed in BOTH checkReviewSummary and releaseReviewProblem.
      const invalidBaseCases: string[][] = [
        ['--base=--output=/tmp/x'],
        ['--base', '--output=/tmp/x'],
        ['--base', 'origin/--foo'],
        ['--base=origin/--foo'],
        ['--base', '-x'],
        ['--base=-x'],
        ['--base', ''],
        ['--base='],
        ['--base', 'origin/'],
        ['--base', 'main..HEAD'],
        ['--base', 'HEAD'],
        ['--base', '--output=/tmp/x', '--base', 'master'],
      ];
      for (const badArgs of invalidBaseCases) {
        expect(checkReviewSummary(work, [...badArgs, '--since', since, '--no-ledger']), 'checkReviewSummary ' + badArgs.join(' ')).toContain('REVIEW_EVIDENCE_AMBIGUOUS');
        expect(releaseReviewProblem(work, [...badArgs, '--branch', 'feat-master', '--review-since', since]), 'releaseReviewProblem ' + badArgs.join(' ')).toContain('REVIEW_EVIDENCE_AMBIGUOUS');
      }
      expect(checkReviewSummary(work, ['--since', since, '--no-ledger', '--base'])).toContain('REVIEW_EVIDENCE_AMBIGUOUS');
      expect(releaseReviewProblem(work, ['--branch', 'feat-master', '--review-since', since, '--base'])).toContain('REVIEW_EVIDENCE_AMBIGUOUS');

      // Differentiating saved.base test: saved.base='parent-stack' at h3 excludes h2 from parent-stack..h3 -> refuses;
      // saved.base='master' at h3 includes h2 in master..h3 -> succeeds!
      saveFinishReviewContext(work, ['--base', 'parent-stack', '--review-since', since]);
      const ctxFile = path.resolve(work, git('rev-parse', '--git-path', 'gstack/review-finish.json'));
      expect(JSON.parse(fs.readFileSync(ctxFile, 'utf8')).base).toBe('parent-stack');
      expect(releaseReviewProblem(work, ['--branch', 'feat-master', '--review-since', since])).toContain('REVIEW_UNRECORDED_BLOCKERS');

      // Stale cross-branch saved.base test: switching to a different head/branch without --review-run ignores saved.base='parent-stack'
      // (gated on savedMatchesHead) and falls back cleanly to defaultBaseBranch ('master').
      git('checkout', '-qb', 'feat-other');
      fs.writeFileSync(path.join(work, 'other.ts'), 'export const other = 1;\n');
      git('add', 'other.ts');
      git('commit', '-qm', 'branch switch commit');
      const otherLog = path.join(repo.home, 'projects', slug, 'feat-other-reviews.jsonl');
      fs.copyFileSync(log, otherLog);
      expect(releaseReviewProblem(work, ['--branch', 'feat-other', '--review-since', since])).toBeUndefined();

      // Switch back to feat-master at h3 and verify corrupted saved.base ('origin/' or '--evil') is coerced to undefined -> falls back to master.
      git('checkout', '-q', 'feat-master');
      const savedCtx = JSON.parse(fs.readFileSync(ctxFile, 'utf8'));
      fs.writeFileSync(ctxFile, JSON.stringify({ ...savedCtx, base: 'origin/' }) + '\n');
      expect(releaseReviewProblem(work, ['--branch', 'feat-master', '--review-since', since])).toBeUndefined();
      fs.writeFileSync(ctxFile, JSON.stringify({ ...savedCtx, base: '--evil' }) + '\n');
      expect(releaseReviewProblem(work, ['--branch', 'feat-master', '--review-since', since])).toBeUndefined();
    } finally {
      if (prevHome === undefined) delete process.env.GSTACK_HOME; else process.env.GSTACK_HOME = prevHome;
      if (prevState === undefined) delete process.env.GSTACK_STATE_ROOT; else process.env.GSTACK_STATE_ROOT = prevState;
    }
  }, 60_000);

  test('checkReviewSummary clears open blockers via clearByTrailer and shiftedRulings (p1/specialist-batched#3)', () => {
    const repo = makeFixtureRepo({ policy: {
      ...DEFAULT_POLICY, merge: 'direct', release_tool: null, release_outputs: [], min_gstack_version: MERGE_KEY_VERSION,
      changelog_fragments: { dir: 'changelog.d', required_checks: ['unit-tests'] },
    } });
    repos.push(repo);
    Object.assign(repo.env, { GSTACK_MODEL_FAMILY: 'google', GSTACK_SESSION_KIND: 'spawned', GSTACK_APPROVALS_MIRROR: '0' });
    const { work, git } = repo;
    git('checkout', '-qb', 'feat-trailer-shift');
    fs.writeFileSync(path.join(work, 'app.ts'), 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\n');
    git('add', 'app.ts');
    git('commit', '-qm', 'intro app changes');
    const h1 = git('rev-parse', 'HEAD');
    const t1 = git('rev-parse', 'HEAD^{tree}');
    const since = new Date(Date.now() - 60_000).toISOString();
    const slugRes = runBin(repo, 'gstack-slug', ['--get', 'SLUG']);
    expect(slugRes.status).toBe(0);
    const slug = slugRes.out.trim();
    const log = path.join(repo.home, 'projects', slug, 'feat-trailer-shift-reviews.jsonl');
    fs.mkdirSync(path.dirname(log), { recursive: true });
    const trailerId = 'p1/outside-voice#1';
    const trailerFp = 'app.ts:1:logic';
    const shiftedId = 'p1/outside-voice#2';
    const shiftedOldFp = 'app.ts:3:style';
    const shiftedNewFp = 'app.ts:4:style';
    const tRaise = new Date(Date.now() - 30_000).toISOString();
    fs.writeFileSync(log, JSON.stringify({
      skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', completed: true, converged: false,
      status: 'issues_found', issues_found: 2, critical: 2, findings_open: 2, commit_full: h1, tree: t1, wtree: t1,
      timestamp: tRaise, review_binding: { state: 'verified', started_at: tRaise, start_wtree: t1, end_wtree: t1 },
      findings: [
        { id: trailerId, ledger_id: trailerId, fingerprint: trailerFp, severity: 'CRITICAL', blocking: true, action: 'open', raised_by: 'outside-voice' },
        { id: shiftedId, ledger_id: shiftedId, fingerprint: shiftedOldFp, severity: 'CRITICAL', blocking: true, action: 'open', raised_by: 'outside-voice' },
      ],
    }) + '\n');
    // Owner rules shiftedOldFp at h1 before line 3 shifts down to line 4
    const ruleRes = runBin(repo, 'gstack-approvals', [
      'rule', '--finding', shiftedOldFp, '--head', h1, '--reason', 'accepted style', '--words', 'ship style', '--by', 'Captain Fixture (FX-1)',
    ]);
    expect(ruleRes.status, ruleRes.err).toBe(0);
    // Commit h2 shifts line 3 -> line 4 by inserting a line above and fixes app.ts:1:logic with a Review-Finding trailer
    fs.writeFileSync(path.join(work, 'app.ts'), '// header\nexport const a = 10;\nexport const b = 2;\nexport const c = 3;\n');
    git('add', 'app.ts');
    git('commit', '-qm', 'fix logic with trailer and shift style line', '--trailer', `Review-Finding: ${trailerId} reader=outside-voice`);
    const h2 = git('rev-parse', 'HEAD');
    const t2 = git('rev-parse', 'HEAD^{tree}');
    const tClean = new Date(Date.now() - 10_000).toISOString();
    // Pass 2 clean repeat review (with range_base: h1 so clearByReview cannot clear trailerId — only clearByTrailer can!)
    // plus re-raised shiftedNewFp on an adversarial row cleared via shiftedRulings
    fs.appendFileSync(log, JSON.stringify({
      skill: 'review', via: 'ship', pass: 2, range_base: h1, review_scope: 'frozen', completed: true, converged: true,
      status: 'clean', issues_found: 0, critical: 0, findings_open: 0, commit_full: h2, tree: t2, wtree: t2,
      timestamp: tClean, review_binding: { state: 'verified', started_at: tClean, start_wtree: t2, end_wtree: t2 },
      findings: [],
    }) + '\n');
    const prevHome = process.env.GSTACK_HOME;
    const prevState = process.env.GSTACK_STATE_ROOT;
    process.env.GSTACK_HOME = repo.home;
    process.env.GSTACK_STATE_ROOT = repo.home;
    try {
      // 1. trailerId cleared via clearByTrailer (range_base: h1 rules out clearByReview); shiftedOldFp ruled directly at h1
      expect(checkReviewSummary(work, ['--base', 'main', '--since', since, '--no-ledger'])).toBeUndefined();
      // 2. Re-raised shiftedNewFp at h2 (after line 3 shifted unchanged to line 4) clears via shiftedRulings in an isolated repo
      const repo2 = makeFixtureRepo({ policy: {
        ...DEFAULT_POLICY, merge: 'direct', release_tool: null, release_outputs: [], min_gstack_version: MERGE_KEY_VERSION,
        changelog_fragments: { dir: 'changelog.d', required_checks: ['unit-tests'] },
      } });
      repos.push(repo2);
      Object.assign(repo2.env, { GSTACK_MODEL_FAMILY: 'google', GSTACK_SESSION_KIND: 'spawned', GSTACK_APPROVALS_MIRROR: '0' });
      repo2.git('checkout', '-qb', 'feat-shifted-only');
      fs.writeFileSync(path.join(repo2.work, 'app.ts'), 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\n');
      repo2.git('add', 'app.ts');
      repo2.git('commit', '-qm', 'intro app');
      const sh1 = repo2.git('rev-parse', 'HEAD');
      expect(runBin(repo2, 'gstack-approvals', [
        'rule', '--finding', shiftedOldFp, '--head', sh1, '--reason', 'accepted style', '--words', 'ship style', '--by', 'Captain Fixture (FX-1)',
      ]).status).toBe(0);
      fs.writeFileSync(path.join(repo2.work, 'app.ts'), '// header\nexport const a = 1;\nexport const b = 2;\nexport const c = 3;\n');
      repo2.git('add', 'app.ts');
      repo2.git('commit', '-qm', 'shift line 3 to line 4');
      const sh2 = repo2.git('rev-parse', 'HEAD');
      const st2 = repo2.git('rev-parse', 'HEAD^{tree}');
      const slug2 = runBin(repo2, 'gstack-slug', ['--get', 'SLUG']).out.trim();
      const log2 = path.join(repo2.home, 'projects', slug2, 'feat-shifted-only-reviews.jsonl');
      fs.mkdirSync(path.dirname(log2), { recursive: true });
      fs.writeFileSync(log2, JSON.stringify({
        skill: 'review', via: 'ship', pass: 1, review_scope: 'frozen', completed: true, converged: true,
        status: 'clean', issues_found: 0, critical: 0, findings_open: 0, commit_full: sh2, tree: st2, wtree: st2,
        timestamp: tClean, review_binding: { state: 'verified', started_at: tClean, start_wtree: st2, end_wtree: st2 },
        findings: [],
      }) + '\n' + JSON.stringify({
        skill: 'adversarial-review', via: 'ship', pass: 1, review_scope: 'frozen', completed: true,
        status: 'issues_found', issues_found: 1, critical: 1, findings_open: 1, commit_full: sh2, tree: st2, wtree: st2,
        timestamp: new Date(Date.now() - 5_000).toISOString(),
        findings: [{ id: 'p1/outside-voice#9', ledger_id: 'p1/outside-voice#9', fingerprint: shiftedNewFp, severity: 'CRITICAL', blocking: true, action: 'open', raised_by: 'outside-voice' }],
      }) + '\n');
      process.env.GSTACK_HOME = repo2.home;
      process.env.GSTACK_STATE_ROOT = repo2.home;
      expect(checkReviewSummary(repo2.work, ['--base', 'main', '--since', since, '--no-ledger'])).toBeUndefined();
      // Negative control: re-raising the finding after editing the ruled line itself breaks shiftedRulings
      fs.writeFileSync(path.join(repo2.work, 'app.ts'), '// header\nexport const a = 1;\nexport const b = 2;\nexport const c = 999;\n');
      repo2.git('add', 'app.ts');
      repo2.git('commit', '-qm', 'edit shifted line');
      const sh3 = repo2.git('rev-parse', 'HEAD');
      const st3 = repo2.git('rev-parse', 'HEAD^{tree}');
      fs.appendFileSync(log2, JSON.stringify({
        skill: 'adversarial-review', via: 'ship', pass: 2, review_scope: 'frozen', completed: true,
        status: 'issues_found', issues_found: 1, critical: 1, findings_open: 1, commit_full: sh3, tree: st3, wtree: st3,
        timestamp: new Date(Date.now() - 2_000).toISOString(),
        findings: [{ id: 'p2/outside-voice#10', ledger_id: 'p2/outside-voice#10', fingerprint: shiftedNewFp, severity: 'CRITICAL', blocking: true, action: 'open', raised_by: 'outside-voice' }],
      }) + '\n');
      expect(checkReviewSummary(repo2.work, ['--base', 'main', '--since', since, '--no-ledger'])).toContain('REVIEW_UNRECORDED_BLOCKERS');
    } finally {
      if (prevHome === undefined) delete process.env.GSTACK_HOME; else process.env.GSTACK_HOME = prevHome;
      if (prevState === undefined) delete process.env.GSTACK_STATE_ROOT; else process.env.GSTACK_STATE_ROOT = prevState;
    }
  }, 60_000);
});
