import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { DEFAULT_POLICY } from '../lib/ship-policy';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { order, route, type Row } from '../lib/merge-queue/inventory';
import { GitHub, type Pull, type Target } from '../lib/merge-queue/provider';
import { retro, type Evidence } from '../lib/merge-queue/retro';
import { prefixes } from '../lib/merge-queue/writer';
import type { TrainRecord } from '../crew/lib/ship-queue-train-record';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const cli = resolve(import.meta.dir, '../bin/gstack-merge-queue');
const A = 'a'.repeat(40), B = 'b'.repeat(40), C = 'c'.repeat(40);
const target = { repo: 'example/app', base: 'main', pin: A, policy: DEFAULT_POLICY } as Target;
function fixture(initial: Record<string, unknown> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'mq-'));
  roots.push(root);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', timeout: 10000 }).trim();
  git('init', '-q', '--bare', '-b', 'main', 'origin');
  git('init', '-q', '-b', 'main', 'one');
  git('-C', 'one', 'commit', '-qm', 'seed', '--allow-empty');
  const pin = git('-C', 'one', 'rev-parse', 'HEAD');
  git('-C', 'one', 'remote', 'add', 'origin', join(root, 'origin'));
  git('-C', 'one', 'push', '-q', 'origin', 'main');
  git('clone', '-q', 'origin', 'two');
  const update = (changes: Record<string, unknown>) => writeFileSync(join(root, 'state'), JSON.stringify({ pin, ...initial, ...changes }));
  update({});
  copyFileSync(join(import.meta.dir, 'fixtures/merge-queue/gh.cjs'), join(root, 'gh'));
  chmodSync(join(root, 'gh'), 0o755);
  writeFileSync(join(root, 'git'), `#!/bin/sh
if [ "$1" = remote ] && [ "$2" = get-url ]; then echo https://github.com/example/app.git; exit 0; fi
exec "${Bun.which('git')}" "$@"
`, { mode: 0o755 });
  const read = (name: string) => existsSync(join(root, name)) ? readFileSync(join(root, name), 'utf8') : '';
  writeFileSync(join(root, 'later.js'), 'const now = Date.now(); Date.now = () => now + 660000;');
  const run = async (args = '', clone = 'one', json = true, later = false) => {
    const prefix = later ? [process.execPath, ...bunIsolationArgs(), '--preload', join(root, 'later.js')] : [];
    const proc = Bun.spawn([...prefix, cli, ...args.split(' ').filter(Boolean), ...(json ? ['--json'] : [])], {
      cwd: join(root, clone), stdout: 'pipe', stderr: 'pipe', timeout: 25000,
      env: { PATH: `${root}:${process.env.PATH}`, HOME: process.env.HOME, MQ_FIXTURE: root, GSTACK_STATE_ROOT: join(root, 'local'),
        GIT_ALLOW_PROTOCOL: 'file', GH_CONFIG_DIR: join(root, 'gh-config') },
    });
    const [stdout, stderr, exit] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    if (json && !stdout) throw new Error(`Empty output: ${stderr}`);
    return { exit, stderr, stdout, data: json ? JSON.parse(stdout) : null };
  };
  return { root, git, pin, update, run, read };
}

describe.skipIf(process.platform === 'win32')('registered merge queue command', () => {
  test('63 open: 54 drafts, two conflicts, six pending and one obsolete approval; zero eligible', async () => {
    const f = fixture({ n: 63, census: true, fresh: true });
    const { data, exit } = await f.run();
    expect(exit).toBe(0);
    expect(data.landNow).toEqual([]);
    expect(data.rows).toHaveLength(63);
    for (const [state, count] of Object.entries({ draft: 54, conflict: 2, ci: 6, review: 1 }))
      expect(data.rows.filter((r: Row) => r.state === state)).toHaveLength(count);
    expect(data.rows.find((r: Row) => r.pr === 63).next).toContain(A);
  }, 30000);
  test('solo, explicit no checks, advisory old approval, non-admin 403 and unknown rules', async () => {
    const f = fixture();
    expect((await f.run()).data.landNow).toEqual([1]);
    f.update({ review: true });
    const advisory = (await f.run()).data;
    expect(advisory.landNow).toEqual([1]);
    expect(advisory.rows[0].advisory[0]).toContain('Older approval');
    f.update({ unknown: true });
    expect((await f.run()).data.landNow).toEqual([]);
    f.update({ n: 0 });
    expect((await f.run()).data.coverage).toEqual({ complete: true, observed: 0 });
  }, 30000);
  test('all pages and nested labels; stack context stays outside the target', async () => {
    const f = fixture({ n: 207, many: true, nested: true });
    const { data } = await f.run('drain');
    expect(data.rows).toHaveLength(207);
    expect(data.rows.find((r: Row) => r.pr === 1).state).toBe('hold');
    expect(data.rows.find((r: Row) => r.pr === 207).reasons).toContain('failed');
    f.update({ n: 3, stack: true });
    const stacks = (await f.run()).data;
    expect(stacks.rows).toHaveLength(1);
    expect(stacks.children.map((r: Row) => r.pr)).toEqual([2, 3]);
  }, 30000);
  test('list, drain, dry run and retro leave provider, checkout and refs unchanged', async () => {
    const f = fixture(), refs = f.git('-C', 'one', 'show-ref');
    for (const cmd of ['', 'drain', 'drain --dry-run --execute --confirm nope --land 1', 'retro --since 2024-01-01']) {
      const result = await f.run(cmd);
      expect(result.exit).toBe(0);
      if (cmd.startsWith('retro')) expect(result.data.retro.landedMinutes).toEqual({ n: 0, median: null, p90: null });
    }
    expect(f.git('-C', 'one', 'show-ref')).toBe(refs);
    expect(f.git('-C', 'one', 'status', '--porcelain')).toBe('');
    expect(f.read('writes')).toBe('');
    expect(f.read('calls')).not.toContain('mutation');
  }, 30000);
  test('error codes, retry bound, partial pages, scope and JSON match stderr', async () => {
    const f = fixture();
    for (const [option, code, exit] of [
      ['old', 'MQ_GH_VERSION', 2], ['missing', 'MQ_GH_MISSING', 2], ['auth', 'MQ_GH_AUTH', 2],
      ['rate', 'MQ_RATE_LIMIT', 3], ['loop', 'MQ_INCOMPLETE', 3], ['short', 'MQ_INCOMPLETE', 3],
      ['drift', 'MQ_INCOMPLETE', 3], ['host', 'MQ_HOST_UNSUPPORTED', 2],
    ] as const) {
      f.update({ [option]: true, n: 105, draft: true });
      const result = await f.run(option === 'host' ? '--repo other.host/example/app' : '');
      expect(result.exit).toBe(exit);
      expect(result.data.code).toBe(code);
      expect(result.stderr).toContain(code);
      expect(result.stderr).toContain(result.data.fix);
      expect(result.data.retry).toBe(0);
      if (option === 'rate') expect(result.data.coverage.observed).toBe(50);
    }
    f.update({ old: true });
    expect((await f.run('', 'one', false)).stderr).toContain('MQ_GH_VERSION');
  }, 30000);
  test('fresh digest excludes changed inputs and missing permissions', async () => {
    const f = fixture(), cmd = 'drain --land 1';
    const { confirm } = (await f.run(cmd)).data.preview;
    for (const change of [{ head: B }, { actor: 'other' }, { fresh: true }, { permission: 'READ' }]) {
      f.update(change);
      const result = await f.run(`${cmd} --execute --confirm ${confirm}`);
      expect(result.exit).toBe('permission' in change ? 2 : 4);
      if (result.exit === 4) expect(result.data.preview.confirm).not.toBe(confirm);
    }
    expect(f.git('--git-dir=origin', 'for-each-ref', 'refs/notes')).toBe('');
  }, 30000);
  test('one writer survives CLI exit across clones, renews and arms once; merge readback precedes release', async () => {
    const f = fixture(), cmd = 'drain acquire --land 1';
    const { confirm, op } = (await f.run(cmd)).data.preview;
    const grant = ` --execute --confirm ${confirm}`;
    const competitors = await Promise.all(['one', 'two'].map(clone => f.run(cmd + grant, clone)));
    expect(competitors.map(r => r.exit).sort()).toEqual([0, 4]);
    const clone = competitors[0].exit === 0 ? 'one' : 'two';
    const step = (name: string) => f.run(`drain ${name} --op ${op}${grant}`, clone);
    expect((await step('renew')).exit).toBe(0);
    expect((await step('arm')).exit).toBe(0);
    expect((await step('release')).exit).toBe(5);
    expect((await f.run(`drain --reconcile ${op}`, clone)).exit).toBe(5);
    f.update({ merged: true });
    expect((await f.run(`drain --reconcile ${op}${grant}`, clone)).data.action.outcomes).toEqual(['merged']);
    expect((await step('release')).exit).toBe(0);
    expect(f.read('writes')).toBe('');
  }, 60000);
  test('a handoff past its deadline cannot silently renew, arm or be taken over', async () => {
    const f = fixture(), cmd = 'drain acquire --land 1';
    const { confirm, op } = (await f.run(cmd)).data.preview;
    const grant = ` --execute --confirm ${confirm}`;
    expect((await f.run(cmd + grant)).exit).toBe(0);
    const stale = await f.run(`drain renew --op ${op}${grant}`, 'one', true, true);
    expect(stale.exit).toBe(4);
    expect(stale.data.fix).toContain('expired');
    expect((await f.run(cmd + grant, 'two', true, true)).exit).toBe(4);
    expect((await f.run(`drain --reconcile ${op}${grant}`)).data.action.outcomes).toEqual(['not sent']);
    expect((await f.run(`drain release --op ${op}${grant}`)).exit).toBe(0);
    expect((await f.run(`drain arm --op ${op}${grant}`)).exit).not.toBe(0);
    expect(f.read('writes')).toBe('');
  }, 30000);
  test('a changed destination and a missing ship receipt block the handoff', async () => {
    const f = fixture(), cmd = 'drain acquire --land 1';
    const { confirm } = (await f.run(cmd)).data.preview;
    f.update({ n: 0 });
    expect((await f.run(`${cmd} --execute --confirm ${confirm}`)).exit).toBe(4);
    f.git('-C', 'one', 'checkout', '-q', '-b', 'policy');
    const file = join(f.root, 'one', '.gstack');
    mkdirSync(file);
    writeFileSync(join(file, 'ship-policy.json'), JSON.stringify({ merge: 'direct', min_gstack_version: '1.109.1.0',
      queue_mode: 'stamp-at-merge', changelog_fragments: { dir: 'changes' } }));
    f.git('-C', 'one', 'add', '.gstack/ship-policy.json');
    f.git('-C', 'one', 'commit', '-qm', 'base policy');
    const pin = f.git('-C', 'one', 'rev-parse', 'HEAD');
    f.git('-C', 'one', 'update-ref', 'refs/remotes/origin/main', pin);
    f.update({ pin });
    const report = (await f.run(cmd)).data;
    expect(report.rows[0].route).toBe('direct');
    expect(report.rows[0].reasons).toContain('ship_receipt');
    expect(report.preview.delegated).toBe(true);
    expect(report.landNow).toEqual([]);
    expect(f.git('--git-dir=origin', 'for-each-ref', 'refs/notes')).toBe('');
  }, 30000);
  test('approved assignments add independent owners; success after timeout is never replayed', async () => {
    const f = fixture({ n: 2, draft: true, timeout: true }), cmd = 'drain --assign 1:alice,2:bob';
    const { confirm } = (await f.run(cmd)).data.preview;
    const run = () => f.run(`${cmd} --execute --confirm ${confirm}`);
    expect((await run()).data.action.outcomes).toEqual(['assigned', 'assigned']);
    expect((await run()).exit).toBe(4);
    expect(f.read('writes').trim().split('\n').sort()).toEqual(['p1', 'p2']);
  }, 30000);
  test('unknown assignment retains pending marker across restart and blocks retry', async () => {
    const f = fixture({ draft: true, timeout: true, unknownWrite: true }), cmd = 'drain --assign 1:alice';
    const { confirm, op } = (await f.run(cmd)).data.preview;
    const result = await f.run(`${cmd} --execute --confirm ${confirm}`);
    expect(result.exit).toBe(5);
    expect(result.stderr).toContain('side effects: unknown');
    expect(result.data.fix).toBe(`/merge-queue drain --reconcile ${op}`);
    expect((await f.run(`drain --reconcile ${op}`)).exit).toBe(5);
    expect((await f.run(`${cmd} --execute --confirm ${confirm}`)).exit).toBe(4);
    expect(f.read('writes')).toBe('p1\n');
  }, 30000);
  test('enqueue uses explicit mutation only and verifies queue acceptance', async () => {
    const f = fixture({ queue: true, n: 2 }), cmd = 'drain --enqueue 1,2';
    const { confirm } = (await f.run(cmd)).data.preview;
    const result = await f.run(`${cmd} --execute --confirm ${confirm}`);
    expect(result.data.action.outcomes).toEqual(['queued', 'queued']);
    expect(f.read('writes')).toBe('p1\np2\n');
    expect(f.read('calls')).toContain('expectedHeadOid');
    expect(f.read('calls')).not.toContain('enablePullRequestAutoMerge');
  }, 30000);
});

test('declared landers never fall through; train admission requires the next exact slot', () => {
  const p = { number: 8, headRefOid: B } as Pull;
  expect(route(target, p).command).toBe('/land-and-deploy');
  const stamp = { ...target, policy: { ...DEFAULT_POLICY, changelog_fragments: { dir: 'changes' } } };
  expect(route(stamp, p).command).toBe('gstack-ship-queue land --pr 8');
  expect(route({ ...stamp, policy: { ...stamp.policy, merge: 'direct' } }, p).command).toBe(`gstack-ship-queue land --pr 8 --pin ${B}`);
  const t = { ...target, policy: { ...DEFAULT_POLICY, train: {} } } as Target;
  const train = { nonce: 't1', merged: [], base: { ref: 'main', sha: A }, held: [], state: 'green', slots: [{ pr: '8', head: B }] } as unknown as TrainRecord;
  expect(route(t, p, [train]).command).toBe('gstack-ship-queue train land --train t1 --pr 8');
  expect(route(t, { ...p, headRefOid: C }, [train]).command).toBeNull();
  expect(route({ ...t, pin: C }, p, [train]).command).toBeNull();
});
test('combined proof binds exact ancestry and drops descendants on a failed or changed predecessor', () => {
  const pulls = [1, 2].map((number, i) => ({ number, headRefOid: String(i).repeat(40), mergeQueueEntry: {
    id: `e${number}`, state: 'MERGEABLE', position: number, baseCommit: { oid: i ? B : A },
    headCommit: { oid: i ? C : B, tree: { oid: C }, parents: { totalCount: 2, nodes: [{ oid: i ? B : A }, { oid: String(i).repeat(40) }] } },
  } })) as Pull[];
  const nodes = pulls.map(p => ({ ...p.mergeQueueEntry, pullRequest: { number: p.number } }));
  const queue = () => ({ configuration: { mergingStrategy: 'ALLGREEN', maximumEntriesToBuild: 2 }, entries: { nodes } });
  const api = { queue, checks: () => [{ id: 'check', state: 'SUCCESS', isRequired: true }] } as unknown as GitHub;
  const first = prefixes(api, target, pulls);
  expect(first.proof).toHaveLength(2);
  pulls[1].headRefOid = 'd'.repeat(40);
  expect(prefixes(api, target, pulls).proof).toHaveLength(1);
  expect(prefixes(api, { ...target, pin: C }, pulls).proof).toHaveLength(0);
  nodes[0].state = 'UNMERGEABLE';
  expect(prefixes(api, target, pulls).proof).toHaveLength(0);
  nodes.reverse();
  expect(prefixes(api, target, pulls).proof).toHaveLength(0);
});
test('ranking is stable, unlocks first and isolates cycles', () => {
  const rows = [1, 2, 3, 4, 5].map(pr => ({ pr, state: pr <= 2 ? 'eligible' : 'dependency',
    reasons: pr <= 2 ? [] : ['dependency'], depends: [[], [], [2], [5], [4]][pr - 1] })) as Row[];
  expect(order(rows, []).landNow).toEqual([2, 1]);
  expect(order(rows.reverse(), []).landNow).toEqual([2, 1]);
  expect(order(rows, []).unsorted).toEqual([4, 5]);
});
test('first handoffs, withdrawals, open ages, overlapping waits, one discarded attempt and a linked revert', () => {
  const time = (n: number) => new Date(n * 60000).toISOString();
  const pulls = [105, 110, 190, 0, 0, 0, 195].map((end, i) => ({ number: i + 1, createdAt: time(0),
    mergedAt: end ? time(end) : null, mergeCommit: { oid: A }, state: end ? 'MERGED' : i === 3 ? 'CLOSED' : 'OPEN',
    timelineItems: i === 3 ? [{ __typename: 'ClosedEvent', createdAt: time(150) }] : [] })) as Pull[];
  const e = (pr: number, kind: Evidence['kind'], at: number, extras = {}) =>
    ({ pr, kind, at: time(at), sha: A, ...extras }) as Evidence;
  const loss = e(3, 'discard', 130, { run: 'ci', attempt: 1, minutes: 3, invalidated: true });
  const events = [95, 90, 100, 110, 120, 130].map((at, i) => e(i + 1, 'handoff', at)).concat([
    e(1, 'handoff', 101), e(3, 'review', 110, { end: time(130) }), e(3, 'review', 120, { end: time(140) }),
    e(3, 'test', 130, { end: time(150) }), e(3, 'idle', 130, { end: time(150) }), loss, loss, e(1, 'revert', 195, { revertPR: 7 })]);
  const r = retro(pulls, [100 * 60000, 200 * 60000], 'events:data', events, 200 * 60000, () => true);
  expect(r.landedMinutes).toEqual({ n: 3, median: 20, p90: 90 });
  expect(r.flow).toEqual({ opening: 2, arrivals: 4, reopens: 0, landed: 3, withdrawals: 1, survivors: 2 });
  expect(r.survivors[0].minutes).toBe(80);
  expect(r.observedDelay.review.minutes).toBe(30);
  expect(r.observedDelay.idle.minutes).toBeNull();
  expect(r.nonAdditive).toBe(true);
  expect(r.discarded.runnerMinutes).toEqual({ subtotal: 3, n: 1 });
  expect(r.discarded.billedUSD.subtotal).toBeNull();
  expect(r.verifiedReverts).toBe(1);
  expect(r.missingStarts).toEqual([7]);
});
test('reopened work retains the original start; a merge at the cutoff is still open', () => {
  const iso = (n: number) => new Date(n * 60000).toISOString();
  const p = { number: 1, createdAt: iso(0), mergedAt: iso(60), state: 'MERGED', timelineItems: [
    { __typename: 'LabeledEvent', createdAt: iso(1), label: { name: 'finished' } },
    { __typename: 'ClosedEvent', createdAt: iso(2) }, { __typename: 'ReopenedEvent', createdAt: iso(12) },
    { __typename: 'ReviewRequestedEvent', createdAt: iso(13), requestedReviewer: { login: 'sam' } },
    { __typename: 'PullRequestReview', submittedAt: iso(17), author: { login: 'sam' } },
  ] } as Pull;
  const r = retro([p], [600000, 3600000], 'label:finished', [], 4000000, () => true);
  expect(r.flow).toEqual({ opening: 0, arrivals: 0, reopens: 1, landed: 0, withdrawals: 0, survivors: 1 });
  expect(r.observedDelay.review.minutes).toBe(4);
  expect(r.openMinutes.median).toBe(59);
  expect(r.reconciled).toBe(true);
});
