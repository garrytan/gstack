/**
 * A review that began after the receipt was written and never finished: what it found is unknown, so `gstack-ship-queue ready`,
 * `verify --pin` and `land` each refuse and name it, until it is finished or cancelled with a reason. Everything here goes through
 * the real commands; only GitHub and the reviewers are scripted.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { CHECK_IDS } from '../lib/pregate';
import { DEFAULT_POLICY, MERGE_KEY_VERSION } from '../lib/ship-policy';
import { lostReviewId } from '../lib/lost-review';
import { ready, type QueueContext } from '../lib/ship-queue';
import { landDirect, verifyPin } from '../lib/ship-queue-land-direct';
import { cleanup, makeFixtureRepo, runBin, type FixtureRepo } from './helpers/restamp-fixture';

let repo: FixtureRepo | undefined;
afterAll(() => { if (repo) { fs.rmSync(`${repo.root}.saved`, { recursive: true, force: true }); cleanup(repo); } });
const branch = 'late-review', pr = '42';
const json = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));
const clean = { pass: 1, review_scope: 'frozen', status: 'clean', completed: true, converged: true, issues_found: 0, critical: 0, findings: [] };
const serious = '[CRITICAL] [F-1] worker.ts:1 — Size is never checked\nBlocks: yes\n';

/** A pushed branch with one finished review and a receipt, which all three commands accept. Built once, and put back at the same path for each test. */
function reviewed(): Fixture {
  const copy = (from: string, to: string) => fs.cpSync(from, to, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
  if (built) {
    fs.rmSync(built.root, { recursive: true, force: true });
    copy(`${built.root}.saved`, built.root);
    return built;
  }
  const f = build();
  copy(f.root, `${f.root}.saved`);
  return (built = f);
}
let built: Fixture | undefined;

function build() {
  const fixture = makeFixtureRepo({ policy: { ...DEFAULT_POLICY, merge: 'direct', release_tool: null, release_outputs: [], min_gstack_version: MERGE_KEY_VERSION, maintainers: ['olive-owner'],
    changelog_fragments: { dir: 'changelog.d', required_checks: ['unit-tests'] } } });
  repo = fixture;
  fixture.reviewed = false;
  Object.assign(fixture.env, { GSTACK_MODEL_FAMILY: 'google', GSTACK_SESSION_KIND: 'spawned' });
  const { git, work, root, home } = fixture;
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, '.redact-prepush-prompted'), '');
  fs.mkdirSync(path.join(work, 'changelog.d'), { recursive: true });
  fs.writeFileSync(path.join(work, 'changelog.d', 'README.md'), '# changelog\n');
  fs.writeFileSync(path.join(work, 'worker.ts'), 'export const size = 0;\n');
  git('add', '.');
  git('commit', '-qm', 'base files');
  git('push', '-q', 'origin', 'main');
  git('checkout', '-qb', branch);
  fs.writeFileSync(path.join(work, 'changelog.d', `${branch}.md`), 'Check the buffer size.\n');
  fs.writeFileSync(path.join(work, 'worker.ts'), 'export const size = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'check size');
  git('push', '-qu', 'origin', branch);
  const head = git('rev-parse', 'HEAD'), tree = git('rev-parse', 'HEAD^{tree}');
  const call = (tool: string, ...args: string[]) => runBin(fixture, `gstack-${tool}`, args);
  const ok = (tool: string, ...args: string[]) => {
    const r = call(tool, ...args);
    expect(r.status, `${tool} ${args[0]}: ${r.err} ${r.out}`).toBe(0);
    return r.out.trim();
  };
  const start = (skill = 'review') => ok('review-log', '--start', skill);
  const finish = (token: string, row: object = {}) => ok('review-log', '--finish', token, JSON.stringify({ skill: 'review', ...clean, ...row }));
  const run = path.join(root, 'first'), since = new Date().toISOString(), summary = path.join(run, 'summary.json'), change = { root, work, tree, ok, start, finish };
  dispatched(change, { run }).finishAll();
  ok('review-scope', 'summary', '--run', run, '--base', 'main', '--since', since, '--json', '--out', summary);

  const body = path.join(root, 'body.md'), ci = path.join(root, 'ci.json'), pregate = path.join(root, 'pregate.json');
  fs.writeFileSync(body, 'Check size.\n\n<!-- gstack:agent-notes -->\n');
  fs.writeFileSync(ci, JSON.stringify({ head, checks: [{ name: 'unit-tests', conclusion: 'SUCCESS', status: 'COMPLETED' }] }));
  fs.writeFileSync(pregate, JSON.stringify({ schema_version: 1, head, tree, base: 'main', generated_at: new Date().toISOString(), verdict: 'pass', checks: CHECK_IDS.map(id => ({ id, status: 'pass' })), requires_remote: [] }));
  ok('ship-receipt', 'write', '--pr', pr, '--head', head, '--base', 'main', '--ci', `@${ci}`, '--pregate', pregate, '--review-loop', `@${summary}`, '--outside-voice', `@${path.join(run, 'voice.json')}`, '--ledger', path.join(run, 'p1', 'review-ledger.jsonl'), '--run', 'first', '--body', body);

  const ctx: QueueContext = { repoRoot: work, base: 'main', gh: ([cmd, sub = '']) => {
    const said = (v: unknown) => ({ ok: true, out: JSON.stringify(v) });
    if (cmd === 'pr' && sub === 'view') return said({ state: 'OPEN', headRefOid: head, body: fs.readFileSync(body, 'utf8'), mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
      title: 'Check size', url: 'https://github.com/example/app/pull/42', headRefName: branch, isCrossRepository: false, baseRefName: 'main' });
    if (cmd === 'pr' && sub === 'checks') return said([{ name: 'unit-tests', state: 'SUCCESS', bucket: 'pass', workflow: 'ci' }]);
    if (cmd === 'api' && sub.includes('check-runs')) return said({ total_count: 1, check_runs: [{ id: 1, name: 'unit-tests', status: 'completed', conclusion: 'success', completed_at: new Date().toISOString(), app: { id: 1 } }] });
    if (cmd === 'api' && sub.includes('actions/runs')) return said({ total_count: 0, workflow_runs: [] });
    if (cmd === 'api' && /\/status(\?|$)/.test(sub)) return said({ total_count: 0, statuses: [] });
    return said([]);
  } };
  const gates = () => {
    const before = { GSTACK_HOME: process.env.GSTACK_HOME, GSTACK_STATE_ROOT: process.env.GSTACK_STATE_ROOT };
    Object.assign(process.env, { GSTACK_HOME: home, GSTACK_STATE_ROOT: home });
    try {
      const opts = { pr, pin: head, dryRun: true, acceptGateDispositions: [] };
      return { ready: ready(ctx, { pr, pregate }), 'verify --pin': verifyPin(ctx, opts), land: landDirect(ctx, opts) };
    } finally { for (const [k, v] of Object.entries(before)) if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  };
  const lands = () => { for (const [step, r] of Object.entries(gates())) expect(r.ok, `${step}: ${JSON.stringify(r)}`).toBe(true); };
  const refuses = (...says: string[]) => {
    for (const [step, r] of Object.entries(gates())) {
      expect(r.ok, `${step}: ${JSON.stringify(r)}`).toBe(false);
      for (const words of says) expect(JSON.stringify(r).replaceAll('\\"', '"'), step).toContain(words);
    }
  };
  lands();
  return { repo: fixture, head, call, gates, lands, refuses, ...change };
}
type Fixture = ReturnType<typeof build>;

/** A review of the commit, sent to its reviewers through the dispatcher. */
function dispatched(f: Pick<Fixture, 'root' | 'work' | 'tree' | 'ok' | 'start' | 'finish'>, { logStart = true, run = path.join(f.root, 'again') } = {}) {
  const out = path.join(run, 'p1'), manifest = path.join(out, 'pass-manifest.json'), ledger = path.join(out, 'review-ledger.jsonl'), merged = path.join(out, 'merged.jsonl');
  const cli = (...args: string[]) => f.ok('review-dispatch', ...args);
  cli('pass', '--base', 'main', '--out', out, '--pass', 'p1', '--', '--depth-floor', 'full', '--gate-tagged', '1', '--force');
  const token = logStart ? f.start() : '';
  if (token) cli('mark', '--manifest', manifest, '--log-start', 'review', '--token', token);
  cli('stage', '--manifest', manifest, '--stage', 'red-team');
  const readers: any[] = json(manifest).readers.filter((r: any) => r.state === 'rendered');
  expect(readers.length).toBeGreaterThan(0);
  const who = (r: any) => ['--ledger', ledger, '--role', r.role, ...(r.name ? ['--name', r.name] : [])];
  const mark = (r: any, state: string, ...a: string[]) => cli('mark', '--manifest', manifest, '--reader', r.reader, '--state', state, ...a);
  const send = (r: any, i: number) => { mark(r, 'intent'); mark(r, 'created', '--path', String(i + 1)); cli('sent', ...who(r), '--sent', r.file); };
  readers.forEach(send);
  const answer = (r: any, found = '') => {
    const output = path.join(out, `${r.role}.md`);
    fs.writeFileSync(output, `REVIEWED_TREE: ${f.tree} ${f.work}\nREVIEW_VERDICT: blocking=${found ? 1 : 0}\n\n${found || 'NO FINDINGS\n\nRecommendation: Ship it because the size check is in place.\n'}`);
    cli('collect', ...who(r), '--output', output, '--merged', merged, '--manifest', manifest,
      ...(r.role === 'outside-voice' ? ['--outside-model', 'openai/gpt-6.3-astra', '--outside-provider', 'openai', '--native-model', 'google/gemini-4-neon'] : []));
    mark(r, 'collected');
  };
  const finishAll = () => {
    readers.forEach(r => answer(r));
    cli('stage', '--manifest', manifest, '--stage', 'voices');
    for (const [i, r] of json(manifest).readers.filter((r: any) => r.state === 'rendered').entries()) { send(r, readers.length + i); answer(r); }
    const judged = path.join(out, 'judged.jsonl');
    fs.writeFileSync(judged, '');
    cli('judge', '--ledger', ledger, '--merged', merged, '--judged', judged);
    cli('verify', '--ledger', ledger, '--outside-voice-out', path.join(run, 'voice.json'));
    f.finish(token || f.start(), { via: 'ship' });
    const voices = f.start('adversarial-review');
    cli('mark', '--manifest', manifest, '--log-start', 'voices', '--token', voices);
    f.finish(voices, { via: 'ship', skill: 'adversarial-review', review_scope: undefined });
  };
  return { out, token, readers, answer, finishAll };
}

const asked = (refusal: unknown): string => /--scope \\?"lost_review (review-[a-p]{12})/.exec(JSON.stringify(refusal))?.[1] ?? `no ruling asked for: ${JSON.stringify(refusal)}`;
const rule = (f: Fixture, id: string, { by = 'Olive Owner (olive-owner)', words = 'Ship it without that review', outcome = 'approved' } = {}) =>
  f.call('approvals', 'add', '--branch', branch, '--ask', `Ship ${f.head.slice(0, 12)} without the result of ${id}?`, '--scope', `lost_review ${id}`, '--words', words, '--by', by, '--outcome', outcome);
const startedAt = (f: Fixture, out: string): string => {
  const file = fs.readdirSync(f.repo.home, { recursive: true }).map(p => path.join(f.repo.home, String(p))).find(p => p.includes('review-rounds') && p.endsWith('.json'))!;
  return json(file).rounds.find((r: any) => r.out === out).started_at;
};
const cancel = (f: Fixture, id: string, reason?: string) => f.call('review-log', '--cancel', id, ...(reason === undefined ? [] : ['--reason', reason]));

describe.skipIf(process.platform === 'win32')('a review started after the pull request was ready', () => {
  test('sent to reviewers and never finished: all three refuse until it finishes', () => {
    const f = reviewed(), again = dispatched(f);
    f.refuses('never finished', again.token, f.head.slice(0, 12), `--finish ${again.token}`, `--cancel ${again.token} --reason`);
    again.finishAll();
    f.lands();
  }, 240_000);

  test('sent to reviewers with no start token: named by its run folder, and cancelled by it with a reason', () => {
    const f = reviewed(), again = dispatched(f, { logStart: false });
    f.refuses('never finished', again.out, `--manifest ${again.out}/pass-manifest.json --log-start pass:review`);
    expect(cancel(f, again.out).err).toContain('needs a reason');
    f.refuses('never finished', again.out);
    const done = cancel(f, again.out, 'the reviewers were stopped');
    expect(done.status, done.err).toBe(0);
    f.lands();
  }, 240_000);

  test('logged as started and nothing more: refused, then cancelled only with a reason', () => {
    const f = reviewed(), token = f.start();
    f.refuses('never finished', token, `--cancel ${token} --reason`);
    for (const reason of [undefined, '', '   ']) {
      const r = cancel(f, token, reason);
      expect(r.status).toBe(1);
      expect(r.err).toContain('needs a reason');
    }
    f.refuses(token);
    const done = cancel(f, token, 'the session crashed before it read anything');
    expect(done.status, done.err).toBe(0);
    f.lands();
  }, 240_000);

  test('a review that already reported something serious can be finished and never cancelled', () => {
    const f = reviewed(), again = dispatched(f);
    again.answer(again.readers[0], serious);
    f.refuses('already reported 1 serious finding', 'it cannot be cancelled');
    const r = cancel(f, again.token, 'starting over');
    expect(r.status).toBe(1);
    expect(r.err).toContain('already reported 1 serious finding');
    expect(f.call('review-log', '--abort-start', again.token, '--reason', 'starting over').status).toBe(1);
    fs.rmSync(again.out, { recursive: true });
    expect(cancel(f, again.token, 'starting over').err).toContain('gone or unreadable');
    f.refuses('gone or unreadable');
  }, 240_000);

  test('a serious report nobody judged holds the change even after a result is logged', () => {
    const f = reviewed(), again = dispatched(f, { logStart: false });
    again.answer(again.readers[0], serious);
    f.finish(f.start());
    f.refuses('already reported 1 serious finding', 'collect and judge what its reviewers still owe', 'it cannot be cancelled');
  }, 240_000);

  test('a review with no start token whose run folder is gone is answered by a later one, though ready still cannot count it', () => {
    const f = reviewed(), again = dispatched(f, { logStart: false });
    fs.rmSync(again.out, { recursive: true });
    f.refuses('gone or unreadable', 'review the change again and let that review finish');
    expect(cancel(f, again.out, 'starting over').err).toContain('gone or unreadable');
    f.finish(f.start());
    const after = f.gates();
    expect(after['verify --pin'].ok && after.land.ok, JSON.stringify(after)).toBe(true);
    expect(JSON.stringify(after.ready)).toContain('could not count the dispatch ledgers');
    const id = asked(after.ready);
    expect(rule(f, id).status).toBe(0);
    f.lands();
  }, 240_000);

  test('only the owner ships a commit without a lost review, and only that review and that commit', () => {
    const f = reviewed(), again = dispatched(f, { logStart: false }), other = dispatched(f, { logStart: false, run: path.join(f.root, 'other') });
    const [kept, folder] = [path.join(f.root, 'kept'), path.dirname(again.out)];
    fs.renameSync(folder, kept);
    fs.rmSync(path.dirname(other.out), { recursive: true });
    const answers = Object.values(f.gates()), id = asked(answers[0]);
    for (const a of answers) expect(asked(a)).toBe(id);
    for (const [flags, why] of [[{ by: 'gstack' }, 'never gstack'], [{ words: '' }, 'exact words'], [{ by: 'Sam Author (someone-else)' }, 'maintainer']] as const) {
      const r = rule(f, id, flags);
      expect(r.status, why).not.toBe(0);
      expect(r.err).toContain(why);
    }
    f.refuses(id);

    expect(rule(f, id).status).toBe(0);
    const next = asked(f.gates().land);
    expect(next).not.toBe(id);
    expect(rule(f, next).status).toBe(0);
    f.lands();

    expect(lostReviewId({ out: again.out, started_at: startedAt(f, again.out) }, f.head)).toBe(id);
    expect(lostReviewId({ out: again.out, started_at: startedAt(f, again.out) }, 'a'.repeat(40))).not.toBe(id);
    fs.renameSync(kept, folder);
    f.refuses('never finished', again.out);
    fs.renameSync(folder, kept);
    f.lands();
    expect(rule(f, id, { outcome: 'rejected', words: 'No, find those files first' }).status).toBe(0);
    f.refuses(id);
  }, 300_000);

  test('a review that was planned and never sent to anyone does not hold the change', () => {
    const f = reviewed();
    f.ok('review-dispatch', 'pass', '--base', 'main', '--out', path.join(f.root, 'planned', 'p1'), '--pass', 'p1', '--', '--depth-floor', 'full', '--gate-tagged', '1', '--force');
    f.lands();
  }, 240_000);

  test('a serious answer that arrives after the review was cancelled brings the refusal back', () => {
    const f = reviewed(), again = dispatched(f);
    expect(cancel(f, again.token, 'too slow').status).toBe(0);
    f.lands();
    again.answer(again.readers[0], serious);
    f.refuses('already reported 1 serious finding');
  }, 240_000);

  test('a review logged as not completed, or a start dropped with no reason, is unfinished until one finishes', () => {
    const f = reviewed();
    f.finish(f.start(), { completed: false, converged: false, status: 'issues_open' });
    f.refuses('logged as not completed');
    f.finish(f.start());
    f.lands();
    fs.writeFileSync(path.join(f.work, 'worker.ts'), 'export const size = 2;\n');
    f.repo.git('commit', '-qam', 'try another size');
    const token = f.start();
    f.ok('review-log', '--abort-start', token);
    f.repo.git('reset', '-q', '--hard', f.head);
    f.refuses('cancelled with no reason', token);
    expect(cancel(f, token, 'started twice by mistake').status).toBe(0);
    f.lands();
  }, 240_000);

  test('no hand-written row cancels a review, and another branch\'s review holds nothing here', () => {
    const f = reviewed(), token = f.start();
    const forged = f.call('review-log', JSON.stringify({ skill: 'review-cancelled', via: 'cancel', cancelled: token, cancelled_tokens: [token], reason: 'mine' }));
    expect(forged.status).toBe(1);
    expect(forged.err).toContain('only by gstack-review-log --cancel');
    f.refuses(token);
    expect(cancel(f, token, 'done by hand').status).toBe(0);
    f.repo.git('checkout', '-q', 'main');
    f.start();
    f.repo.git('checkout', '-q', branch);
    f.lands();
  }, 240_000);
});
