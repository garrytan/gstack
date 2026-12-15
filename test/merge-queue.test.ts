import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync, spawnSync as rawSpawnSync } from 'node:child_process';
import { DEFAULT_POLICY } from '../lib/ship-policy';
import { renderReceiptBlock } from '../lib/ship-receipt';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { parse } from '../lib/merge-queue/cli';
import { evaluateChecks, inventory, order, requirements, route, type Row } from '../lib/merge-queue/inventory';
import { Failure, GitHub, slug, type Check, type Pull, type Target } from '../lib/merge-queue/provider';
import { bounds, evidence, handoff, retro, type Evidence } from '../lib/merge-queue/retro';
import { actions, execute, plan, prefixes } from '../lib/merge-queue/writer';
import { noteName, NOTES_REF, NOTES_REMOTE_REF, type TrainRecord } from '../crew/lib/ship-queue-train-record';
import { gitEnv } from './helpers/git-env';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const cli = resolve(import.meta.dir, '../bin/gstack-merge-queue');
const A = 'a'.repeat(40), B = 'b'.repeat(40), C = 'c'.repeat(40);
const target = { repo: 'example/app', base: 'main', pin: A, policy: DEFAULT_POLICY,
  access: { protected: false, update: null, reviews: null, classicReadable: true, classicChecks: [], rules: [], readable: true } } as unknown as Target;

function realGit(env: NodeJS.ProcessEnv = process.env): string {
  const r = rawSpawnSync('git', ['--exec-path'], { encoding: 'utf8', timeout: 10_000, env });
  const bin = join((r.stdout ?? '').trim(), process.platform === 'win32' ? 'git.exe' : 'git');
  if (r.status === 0 && existsSync(bin)) return bin;
  return Bun.which('git', { PATH: env.PATH }) || '/usr/bin/git';
}
const REAL_GIT = realGit();

function fixture(initial: Record<string, unknown> = {}, extraEnv: Record<string, string | undefined> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'mq-'));
  roots.push(root);
  const envBase = gitEnv({ GIT_ALLOW_PROTOCOL: 'file' });
  const git = (...args: string[]) => execFileSync(REAL_GIT, args, { cwd: root, encoding: 'utf8', timeout: 10_000, env: envBase }).trim();
  git('init', '-q', '--bare', '-b', 'main', 'origin');
  git('init', '-q', '-b', 'main', 'one');
  git('-C', 'one', 'config', 'user.name', 'Test User');
  git('-C', 'one', 'config', 'user.email', 'test@example.com');
  git('-C', 'one', 'commit', '-qm', 'seed', '--allow-empty');
  const pin = git('-C', 'one', 'rev-parse', 'HEAD');
  git('-C', 'one', 'remote', 'add', 'origin', join(root, 'origin'));
  git('-C', 'one', 'push', '-q', 'origin', 'main');
  git('clone', '-q', 'origin', 'two');
  git('-C', 'two', 'config', 'user.name', 'Test User');
  git('-C', 'two', 'config', 'user.email', 'test@example.com');
  const update = (changes: Record<string, unknown>) => writeFileSync(join(root, 'state'), JSON.stringify({ pin, ...initial, ...changes }));
  update({});
  copyFileSync(join(import.meta.dir, 'fixtures/merge-queue/gh.cjs'), join(root, 'gh'));
  chmodSync(join(root, 'gh'), 0o755);
  writeFileSync(join(root, 'git'), [
    '#!/bin/sh',
    'if [ "$1" = remote ] && [ "$2" = get-url ]; then echo https://github.com/example/app.git; exit 0; fi',
    'if [ "$1" = config ] && [ "$2" = --get ] && [ "$3" = remote.origin.url ]; then echo https://github.com/example/app.git; exit 0; fi',
    'if [ -f "' + root + '/fail-push" ] && [ "$1" = push ]; then',
    '  count=$(cat "' + root + '/push-count" 2>/dev/null || echo 0)',
    '  count=$((count + 1))',
    '  printf "%s" "$count" > "' + root + '/push-count"',
    '  target=$(cat "' + root + '/fail-push")',
    '  if [ "$count" = "$target" ]; then',
    '    if [ -f "' + root + '/fail-push-offline" ]; then printf "offline\\n" > "' + root + '/ls-remote-fail"; fi',
    '    exit 1',
    '  fi',
    'fi',
    'if [ -f "' + root + '/ls-remote-fail" ] && [ "$1" = ls-remote ]; then exit 1; fi',
    'case ":$PATH:" in *:"' + root + '":*) PATH=$(printf "%s" "$PATH" | tr ":" "\\n" | grep -vxF "' + root + '" | paste -sd: -) ;; esac',
    'export PATH',
    'exec "' + REAL_GIT + '" "$@"',
    '',
  ].join('\n'), { mode: 0o755 });
  const read = (name: string) => existsSync(join(root, name)) ? readFileSync(join(root, name), 'utf8') : '';
  writeFileSync(join(root, 'later.js'), 'const now = Date.now(); Date.now = () => now + 660000;');
  const run = async (args = '', clone = 'one', json = true, later = false, envOverride: Record<string, string | undefined> = {}) => {
    const prefix = later ? [process.execPath, ...bunIsolationArgs(), '--preload', join(root, 'later.js')] : [];
    const basePath = envOverride.PATH ?? extraEnv.PATH ?? process.env.PATH ?? '';
    const spawnEnv = gitEnv({
      PATH: root + ':' + basePath,
      HOME: join(root, 'home'),
      MQ_FIXTURE: root,
      GSTACK_STATE_ROOT: join(root, 'local'),
      GIT_ALLOW_PROTOCOL: 'file',
      GH_CONFIG_DIR: join(root, 'gh-config'),
      ...extraEnv,
      ...envOverride,
    });
    if (envOverride.PATH) spawnEnv.PATH = root + ':' + envOverride.PATH;
    const proc = Bun.spawn([...prefix, cli, ...args.split(' ').filter(Boolean), ...(json ? ['--json'] : [])], {
      cwd: join(root, clone), stdout: 'pipe', stderr: 'pipe', timeout: 25000, env: spawnEnv,
    });
    const [stdout, stderr, exit] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    if (json && !stdout) throw new Error('Empty output: ' + stderr);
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
    f.update({ nullUpdateRule: true });
    expect((await f.run()).data.landNow).toEqual([1]);
    f.update({ nonPrRuleset: true, noUpdateRule: true });
    expect((await f.run()).data.landNow).toEqual([1]);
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
  test('mixed IN_PROGRESS and FAILURE checks classify as failed/finishNext', async () => {
    const f = fixture({ mixedCi: true });
    const { data, exit } = await f.run();
    expect(exit).toBe(0);
    expect(data.rows[0].reasons).toContain('failed');
    expect(data.finishNext).toEqual([1]);
    expect(data.followUp).toEqual([]);
  }, 30000);
  test('prepare and depth-two CLI paths work end-to-end without writes', async () => {
    const f = fixture({ n: 2, draft: true });
    const prep = (await f.run('drain --prepare 1,2')).data.preview;
    const executed = await f.run('drain --prepare 1,2 --execute --confirm ' + prep.confirm);
    expect(executed.exit).toBe(0);
    expect(executed.data.action.work.map((w: { pr: number }) => w.pr)).toEqual([1, 2]);
    expect(f.read('writes')).toBe('');
    f.update({ n: 2, depthTwo: true, draft: false });
    const d2 = await f.run('drain --depth-two');
    expect(d2.exit).toBe(0);
    expect(d2.data.prefixes.proof).toHaveLength(2);
    expect(d2.data.prefixes.stop).toBeNull();
  }, 30000);
  test('git shim does not recurse when git on PATH is a PATH-resolving wrapper', async () => {
    const f = fixture();
    const wrapDir = join(f.root, 'wrap');
    mkdirSync(wrapDir);
    writeFileSync(join(wrapDir, 'git'), '#!/bin/sh\nexec git "$@"\n', { mode: 0o755 });
    const result = await f.run('', 'one', true, false, { PATH: wrapDir + ':' + process.env.PATH });
    expect(result.exit).toBe(0);
    expect(result.data.landNow).toEqual([1]);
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
  test('retro skips pre-window closed PRs and tolerates 404 compare on GCd merge commits', async () => {
    const f = fixture({ n: 2, oldClosed: true, merged: true, compare404: true });
    const ev = join(f.root, 'events.json');
    writeFileSync(ev, JSON.stringify([
      { repo: 'example/app', base: 'main', pr: 1, id: 'h1', sha: f.pin, at: '2025-04-01T00:00:00Z', kind: 'handoff' },
    ]));
    const res = await f.run('retro --since 2025-01-01 --until 2025-05-01 --handoff events:' + ev);
    expect(res.exit).toBe(0);
    expect(res.data.retro.missingStarts).toEqual([]);
    expect(res.data.retro.missingEnds).toEqual([1]);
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
      const result = await f.run(cmd + ' --execute --confirm ' + confirm);
      expect(result.exit).toBe('permission' in change ? 2 : 4);
      if (result.exit === 4) expect(result.data.preview.confirm).not.toBe(confirm);
    }
    expect(f.git('--git-dir=origin', 'for-each-ref', 'refs/notes')).toBe('');
  }, 30000);
  test('ref() ignores refs/heads/refs/notes/gstack-land suffix collisions', async () => {
    const f = fixture(), cmd = 'drain acquire --land 1', forgedOp = 'b'.repeat(32);
    const forgedLock = { pr: '1', holder: 'keeper', phase: 'waiting', started_at: '2025-01-01T00:00:00Z', phase_at: '2025-01-01T00:00:00Z',
      journal: 'merge-queue:' + JSON.stringify({ op: forgedOp, scope: 's', actor: 'keeper', repo: 'example/app', base: 'main', pin: f.pin,
        actions: [{ kind: 'land', pr: 1, head: f.pin, id: 'p1' }], pending: false, done: true, attempted: 0, expires: Date.now() + 600_000 }) };
    const mkCommit = (payload: unknown, msg: string) => {
      const blob = execFileSync(REAL_GIT, ['-C', 'one', 'hash-object', '-w', '--stdin'], {
        cwd: f.root, input: JSON.stringify(payload), encoding: 'utf8', env: gitEnv(), timeout: 10_000,
      }).trim();
      const tree = execFileSync(REAL_GIT, ['-C', 'one', 'mktree'], {
        cwd: f.root, input: '100644 blob ' + blob + '\tlock.json\n', encoding: 'utf8', env: gitEnv(), timeout: 10_000,
      }).trim();
      return f.git('-C', 'one', 'commit-tree', tree, '-m', msg);
    };
    const forged = mkCommit(forgedLock, 'forged branch');
    f.git('-C', 'one', 'push', '-q', 'origin', forged + ':refs/heads/refs/notes/gstack-land');
    // Resume must refuse forged branch when refs/notes/gstack-land is absent
    expect((await f.run('drain --reconcile ' + forgedOp)).exit).toBe(3);
    // Once refs/notes/gstack-land exists alongside refs/heads/refs/notes/gstack-land (which ls-remote sorts first),
    // acquire, reconcile, and release all resolve the exact refs/notes/gstack-land ref.
    expect((await f.run(cmd)).data.preview.lease).toBe('');
    // Coexisting refs/heads/refs/notes/gstack-land (sorted first by ls-remote) and real refs/notes/gstack-land:
    // resume() must reject the forged branch and read the real refs/notes/gstack-land commit.
    const realOp = 'c'.repeat(32);
    const realLock = { pr: '1', holder: 'keeper', phase: 'waiting', started_at: '2025-01-01T00:00:00Z', phase_at: '2025-01-01T00:00:00Z',
      journal: 'merge-queue:' + JSON.stringify({ op: realOp, scope: 's', actor: 'keeper', repo: 'example/app', base: 'main', pin: f.pin,
        actions: [{ kind: 'land', pr: 1, head: f.pin, id: 'p1' }], pending: false, done: true, attempted: 0, expires: Date.now() + 600_000 }) };
    const real = mkCommit(realLock, 'real lease');
    f.git('--git-dir=origin', 'update-ref', '-d', 'refs/heads/refs/notes/gstack-land');
    f.git('-C', 'one', 'push', '-q', 'origin', real + ':refs/notes/gstack-land');
    f.git('-C', 'one', 'push', '-q', 'origin', forged + ':refs/heads/refs/notes/gstack-land');
    expect((await f.run('drain --reconcile ' + forgedOp)).exit).toBe(3);
    const ok = await f.run('drain --reconcile ' + realOp);
    expect(ok.exit).toBe(0);
    expect(ok.data.action.outcomes).toEqual(['resolved']);
    expect((await f.run(cmd)).data.preview.lease).toBe(real);
  }, 30000);
  test('one writer survives CLI exit across clones, renews and arms once; merge readback precedes release', async () => {
    const f = fixture(), cmd = 'drain acquire --land 1';
    const { confirm, op } = (await f.run(cmd)).data.preview;
    const grant = ' --execute --confirm ' + confirm;
    const competitors = await Promise.all(['one', 'two'].map(clone => f.run(cmd + grant, clone)));
    expect(competitors.map(r => r.exit).sort()).toEqual([0, 4]);
    const clone = competitors[0].exit === 0 ? 'one' : 'two';
    const other = clone === 'one' ? 'two' : 'one';
    const step = (name: string) => f.run('drain ' + name + ' --op ' + op + grant, clone);
    f.update({ permission: 'READ' });
    expect((await f.run('drain renew --op ' + op + grant, other)).exit).toBe(2);
    expect(f.git('-C', other, 'for-each-ref', 'refs/notes')).toBe('');
    f.update({ permission: 'WRITE' });
    expect((await step('renew')).exit).toBe(0);
    f.update({ n: 2 });
    const drifted = await f.run('drain renew --op ' + op, clone);
    expect(drifted.exit).toBe(4);
    expect(drifted.data.fix).toContain('--reconcile ' + op);
    f.update({ n: 1 });
    expect((await step('arm')).exit).toBe(0);
    expect((await step('release')).exit).toBe(5);
    expect((await f.run('drain --reconcile ' + op, clone)).exit).toBe(5);
    f.update({ merged: true });
    expect((await f.run('drain --reconcile ' + op + grant, clone)).data.action.outcomes).toEqual(['merged']);
    expect((await step('release')).exit).toBe(0);
    expect(f.read('writes')).toBe('');
  }, 60000);
  test('a handoff past its deadline cannot silently renew, arm or be taken over', async () => {
    const f = fixture(), cmd = 'drain acquire --land 1';
    const { confirm, op } = (await f.run(cmd)).data.preview;
    const grant = ' --execute --confirm ' + confirm;
    expect((await f.run(cmd + grant)).exit).toBe(0);
    const stale = await f.run('drain renew --op ' + op + grant, 'one', true, true);
    expect(stale.exit).toBe(4);
    expect(stale.data.fix).toContain('expired');
    expect((await f.run(cmd + grant, 'two', true, true)).exit).toBe(4);
    expect((await f.run('drain --reconcile ' + op + grant)).data.action.outcomes).toEqual(['not sent']);
    expect((await f.run('drain release --op ' + op + grant)).exit).toBe(0);
    expect((await f.run('drain arm --op ' + op + grant)).exit).not.toBe(0);
    expect(f.read('writes')).toBe('');
  }, 30000);
  test('resume rejects corrupted remote Journal JSON with missing/non-numeric expires or bad kind', async () => {
    const f = fixture(), op = 'a'.repeat(32);
    const bad = { pr: '1', holder: 'keeper', phase: 'waiting', started_at: '2025-01-01T00:00:00Z', phase_at: '2025-01-01T00:00:00Z',
      journal: 'merge-queue:' + JSON.stringify({ op, scope: 'x', actor: 'keeper', repo: 'example/app', base: 'main', pin: f.pin,
        actions: [{ kind: 'land', pr: 1, head: f.pin, id: 'p1' }], pending: false, done: false, attempted: 0, expires: 'never' }) };
    const blob = execFileSync(REAL_GIT, ['-C', 'one', 'hash-object', '-w', '--stdin'], {
      cwd: f.root, input: JSON.stringify(bad), encoding: 'utf8', env: gitEnv(), timeout: 10_000,
    }).trim();
    const tree = execFileSync(REAL_GIT, ['-C', 'one', 'mktree'], {
      cwd: f.root, input: '100644 blob ' + blob + '\tlock.json\n', encoding: 'utf8', env: gitEnv(), timeout: 10_000,
    }).trim();
    const commit = f.git('-C', 'one', 'commit-tree', tree, '-m', 'corrupt');
    f.git('-C', 'one', 'push', '-q', 'origin', commit + ':refs/notes/gstack-land');
    expect((await f.run('drain --reconcile ' + op)).exit).toBe(3);
  }, 30000);
  test('a changed destination and a missing ship receipt block the handoff; cross-repo fails closed', async () => {
    const f = fixture(), cmd = 'drain acquire --land 1';
    const { confirm } = (await f.run(cmd)).data.preview;
    f.update({ n: 0 });
    expect((await f.run(cmd + ' --execute --confirm ' + confirm)).exit).toBe(4);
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
    f.update({ pin, repoName: 'other/app' });
    const foreign = (await f.run('--repo other/app')).data;
    expect(foreign.rows[0].reasons).toContain('ready_stale');
    expect(foreign.rows[0].reasons).not.toContain('ship_receipt');
    expect(f.git('--git-dir=origin', 'for-each-ref', 'refs/notes')).toBe('');
  }, 30000);
  test('refused second held.set push releases unarmed assign lease; unknown write on acquire is preserved; release failure reports effects applied', async () => {
    const f1 = fixture({ draft: true }), cmd1 = 'drain --assign 1:alice';
    const { confirm: c1 } = (await f1.run(cmd1)).data.preview;
    writeFileSync(join(f1.root, 'fail-push'), '2');
    const r1 = await f1.run(cmd1 + ' --execute --confirm ' + c1);
    expect(r1.exit).toBe(4);
    expect(f1.read('writes')).toBe('');
    const lock1 = JSON.parse(f1.git('--git-dir=origin', 'show', 'refs/notes/gstack-land:lock.json'));
    expect(lock1.released).toBe(true);
    const f2 = fixture(), cmd2 = 'drain acquire --land 1';
    const { confirm: c2 } = (await f2.run(cmd2)).data.preview;
    writeFileSync(join(f2.root, 'fail-push'), '2');
    writeFileSync(join(f2.root, 'fail-push-offline'), '1');
    const r2 = await f2.run(cmd2 + ' --execute --confirm ' + c2);
    expect(r2.exit).toBe(5);
    expect(r2.data.effects).toBe('unknown');
    const f3 = fixture({ draft: true }), cmd3 = 'drain --assign 1:alice';
    const { confirm: c3 } = (await f3.run(cmd3)).data.preview;
    writeFileSync(join(f3.root, 'fail-push'), '4');
    const r3 = await f3.run(cmd3 + ' --execute --confirm ' + c3);
    expect(r3.exit).toBe(5);
    expect(r3.data.effects).toBe('applied');
    expect(r3.data.op).toBeTruthy();
    expect(f3.read('writes')).toBe('p1\n');
  }, 60000);
  test('approved assignments add independent owners; success after timeout is never replayed', async () => {
    const f = fixture({ n: 2, draft: true, timeout: true }), cmd = 'drain --assign 1:alice,2:bob';
    const { confirm } = (await f.run(cmd)).data.preview;
    const run = () => f.run(cmd + ' --execute --confirm ' + confirm);
    expect((await run()).data.action.outcomes).toEqual(['assigned', 'assigned']);
    expect((await run()).exit).toBe(4);
    expect(f.read('writes').trim().split('\n').sort()).toEqual(['p1', 'p2']);
  }, 30000);
  test('assign state-matrix: pending blocks renew/arm/release; reconciles even after head push and releases', async () => {
    const f = fixture({ draft: true, timeout: true, unknownWrite: true }), cmd = 'drain --assign 1:alice';
    const { confirm, op } = (await f.run(cmd)).data.preview;
    const grant = ' --execute --confirm ' + confirm;
    const result = await f.run(cmd + grant);
    expect(result.exit).toBe(5);
    expect(result.stderr).toContain('side effects: unknown');
    expect(result.data.fix).toBe('/merge-queue drain --reconcile ' + op);
    expect((await f.run('drain --reconcile ' + op)).exit).toBe(5);
    expect((await f.run('drain release --op ' + op + grant)).exit).toBe(5);
    expect((await f.run('drain renew --op ' + op + grant)).exit).toBe(5);
    expect((await f.run('drain arm --op ' + op + grant)).exit).toBe(5);
    expect((await f.run(cmd + grant)).exit).toBe(4);
    writeFileSync(join(f.root, 'p1'), 'alice');
    f.update({ draft: true, head: B });
    const rec = await f.run('drain --reconcile ' + op + grant);
    expect(rec.exit).toBe(0);
    expect(rec.data.action.outcomes).toEqual(['assigned']);
    expect((await f.run('drain renew --op ' + op + grant)).exit).toBe(4);
    expect((await f.run('drain arm --op ' + op + grant)).exit).toBe(4);
    expect((await f.run('drain release --op ' + op + grant)).exit).toBe(0);
    const finalLock = JSON.parse(f.git('--git-dir=origin', 'show', 'refs/notes/gstack-land:lock.json'));
    expect(finalLock.released).toBe(true);
    expect(f.read('writes')).toBe('p1\n');
  }, 60000);
  test('enqueue state-matrix: explicit mutation, pending blocks renew/arm/release, reconciles and releases', async () => {
    const f = fixture({ queue: true, n: 2 }), cmd = 'drain --enqueue 1,2';
    const { confirm } = (await f.run(cmd)).data.preview;
    const result = await f.run(cmd + ' --execute --confirm ' + confirm);
    expect(result.data.action.outcomes).toEqual(['queued', 'queued']);
    expect(f.read('writes')).toBe('p1\np2\n');
    expect(f.read('calls')).toContain('expectedHeadOid');
    expect(f.read('calls')).not.toContain('enablePullRequestAutoMerge');
    const f2 = fixture({ queue: true, timeout: true, unknownWrite: true }), cmd2 = 'drain --enqueue 1';
    const { confirm: c2, op: op2 } = (await f2.run(cmd2)).data.preview;
    const grant2 = ' --execute --confirm ' + c2;
    expect((await f2.run(cmd2 + grant2)).exit).toBe(5);
    expect((await f2.run('drain --reconcile ' + op2)).exit).toBe(5);
    expect((await f2.run('drain release --op ' + op2 + grant2)).exit).toBe(5);
    expect((await f2.run('drain renew --op ' + op2 + grant2)).exit).toBe(5);
    expect((await f2.run('drain arm --op ' + op2 + grant2)).exit).toBe(5);
    writeFileSync(join(f2.root, 'p1'), 'queued');
    const rec2 = await f2.run('drain --reconcile ' + op2 + grant2);
    expect(rec2.exit).toBe(0);
    expect(rec2.data.action.outcomes).toEqual(['queued']);
    expect((await f2.run('drain renew --op ' + op2 + grant2)).exit).toBe(4);
    expect((await f2.run('drain arm --op ' + op2 + grant2)).exit).toBe(4);
    expect((await f2.run('drain release --op ' + op2 + grant2)).exit).toBe(0);
    const lock2 = JSON.parse(f2.git('--git-dir=origin', 'show', 'refs/notes/gstack-land:lock.json'));
    expect(lock2.released).toBe(true);
    expect(f2.read('writes')).toBe('p1\n');
  }, 60000);
});

test('slug() accepts GitHub hosts and proxy forms and rejects non-GitHub remotes', () => {
  expect(slug('https://github.com/Owner/Repo.git')).toBe('owner/repo');
  expect(slug('https://user@www.github.com/Owner/Repo/')).toBe('owner/repo');
  expect(slug('https://git.capy.ai/garrytan/gstack.git')).toBe('garrytan/gstack');
  expect(slug('git@github.com:garrytan/gstack.git')).toBe('garrytan/gstack');
  expect(slug('ssh://git@ssh.github.com:443/garrytan/gstack.git')).toBe('garrytan/gstack');
  for (const bad of ['http://github.com/a/b', 'https://gitlab.com/a/b', 'https://github.com/../b', '', null])
    expect(() => slug(bad)).toThrow(Failure);
});
test('requirements() does not treat review.platform on as mandatory GitHub approval freshness', () => {
  const t = { ...target, policy: { ...DEFAULT_POLICY, review: { ...DEFAULT_POLICY.review, platform: 'on' } } } as Target;
  expect(requirements(t).fresh).toBe(false);
  expect(requirements(t).established).toBe(true);
});
test('declared landers never fall through; train admission requires the next exact slot', () => {
  const p = { number: 8, headRefOid: B } as Pull;
  expect(route(target, p).command).toBe('/land-and-deploy');
  const stamp = { ...target, policy: { ...DEFAULT_POLICY, changelog_fragments: { dir: 'changes' } } };
  expect(route(stamp, p).command).toBe('gstack-ship-queue land --pr 8');
  expect(route({ ...stamp, policy: { ...stamp.policy, merge: 'direct' } }, p).command).toBe('gstack-ship-queue land --pr 8 --pin ' + B);
  const t = { ...target, policy: { ...DEFAULT_POLICY, train: {} } } as Target;
  const train = { nonce: 't1', merged: [], base: { ref: 'main', sha: A }, held: [], state: 'green', gated: true,
    verdict: { kind: 'green', landable: 1 }, slots: [{ pr: '8', head: B }] } as unknown as TrainRecord;
  expect(route(t, p, [train]).command).toBe('gstack-ship-queue train land --train t1 --pr 8');
  expect(route(t, { ...p, headRefOid: C }, [train]).command).toBeNull();
  expect(route({ ...t, pin: C }, p, [train]).command).toBeNull();
  // Plain train without stamped or gated is always refused by train-land (QUEUE_GATE_MISSING)
  const plainTrain = { nonce: 't2', merged: [], base: { ref: 'main', sha: A }, held: [], state: 'green', slots: [{ pr: '8', head: B }] } as unknown as TrainRecord;
  expect(route(t, p, [plainTrain]).command).toBeNull();
  // Terminal unlandable trains must not match even if verdict is populated
  for (const state of ['stale', 'superseded', 'merged', 'red-on-main', 'free-red'] as const) {
    expect(route(t, p, [{ ...train, state } as TrainRecord]).command).toBeNull();
  }
  // Attributed train with landable prefix > slot index remains landable
  expect(route(t, p, [{ ...train, state: 'attributed' } as TrainRecord]).command).toBe('gstack-ship-queue train land --train t1 --pr 8');
});
test('combined proof binds exact ancestry, requires established rules and all required checks', () => {
  const pulls = [1, 2].map((number, i) => ({ number, headRefOid: String(i).repeat(40), mergeQueueEntry: {
    id: 'e' + number, state: 'MERGEABLE', position: number, baseCommit: { oid: i ? B : A },
    headCommit: { oid: i ? C : B, tree: { oid: C }, parents: { totalCount: 2, nodes: [{ oid: i ? B : A }, { oid: String(i).repeat(40) }] } },
  } })) as Pull[];
  const nodes = pulls.map(p => ({ ...p.mergeQueueEntry, pullRequest: { number: p.number } }));
  const queue = () => ({ configuration: { mergingStrategy: 'ALLGREEN', maximumEntriesToBuild: 2 }, entries: { nodes } });
  const api = { queue, checks: () => [{ id: 'check', name: 'ci', state: 'SUCCESS', isRequired: true }] } as unknown as GitHub;
  const first = prefixes(api, target, pulls);
  expect(first.proof).toHaveLength(2);
  const reqTarget = { ...target, access: { ...target.access, rules: [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'ci' }, { context: 'lint' }] } }] } } as Target;
  expect(prefixes(api, reqTarget, pulls).proof).toHaveLength(0);
  const unreadTarget = { ...target, access: { ...target.access, readable: false } } as Target;
  expect(prefixes(api, unreadTarget, pulls).proof).toHaveLength(0);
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
test('evidence() and bounds() validate files, schemas, targets, conflicts and windows', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mq-ev-'));
  roots.push(dir);
  const validRow = { repo: 'example/app', base: 'main', pr: 1, id: 'e1', sha: A, at: '2025-01-02T00:00:00Z', kind: 'handoff' };
  const okFile = join(dir, 'ok.json');
  writeFileSync(okFile, JSON.stringify([validRow, validRow]));
  expect(evidence(okFile, target)).toHaveLength(1);
  expect(() => evidence(dir, target)).toThrow(Failure);
  for (const [name, payload] of [
    ['wrong-target', [{ ...validRow, repo: 'other/app' }]],
    ['bad-kind', [{ ...validRow, kind: 'bogus' }]],
    ['conflict-id', [validRow, { ...validRow, at: '2025-01-03T00:00:00Z' }]],
    ['bad-span', [{ ...validRow, kind: 'review', end: '2025-01-01T00:00:00Z' }]],
    ['bad-discard', [{ ...validRow, kind: 'discard', run: 'ci', attempt: 1, minutes: -1 }]],
  ] as const) {
    const f = join(dir, name + '.json');
    writeFileSync(f, JSON.stringify(payload));
    expect(() => evidence(f, target)).toThrow(Failure);
  }
  const now = Date.parse('2025-05-01T00:00:00Z');
  expect(bounds('2025-04-01T00:00:00Z', '2025-04-15T00:00:00Z', now)).toEqual([Date.parse('2025-04-01T00:00:00Z'), Date.parse('2025-04-15T00:00:00Z')]);
  expect(() => bounds('2025-05-02T00:00:00Z', undefined, now)).toThrow(Failure);
  expect(() => bounds('2025-04-10T00:00:00Z', '2025-04-05T00:00:00Z', now)).toThrow(Failure);
  expect(() => bounds('2025-04-01T00:00:00Z', '2025-06-01T00:00:00Z', now)).toThrow(Failure);
  expect(() => bounds('not-a-date', undefined, now)).toThrow(Failure);
});
test('first handoffs, withdrawals, open ages, overlapping waits, one discarded attempt and a linked revert', () => {
  const time = (n: number) => new Date(n * 60000).toISOString();
  const pulls = [105, 110, 190, 0, 0, 0, 195, 50, 0].map((end, i) => ({ number: i + 1, createdAt: time(0),
    mergedAt: end ? time(end) : null, mergeCommit: { oid: A }, state: end ? 'MERGED' : [3, 8].includes(i) ? 'CLOSED' : 'OPEN',
    timelineItems: i === 3 ? [{ __typename: 'ClosedEvent', createdAt: time(150) }] :
      i === 8 ? [{ __typename: 'ClosedEvent', createdAt: time(40) }] : [] })) as Pull[];
  const e = (pr: number, kind: Evidence['kind'], at: number, extras = {}) =>
    ({ pr, kind, at: time(at), sha: A, ...extras }) as Evidence;
  const loss = e(3, 'discard', 130, { run: 'ci', attempt: 1, minutes: 3, invalidated: true });
  const events = [95, 90, 100, 110, 120, 130].map((at, i) => e(i + 1, 'handoff', at)).concat([
    e(1, 'handoff', 101), e(3, 'review', 110, { end: time(130) }), e(3, 'review', 120, { end: time(140) }),
    e(3, 'test', 130, { end: time(150) }), e(3, 'idle', 130, { end: time(150) }), loss, loss, e(1, 'revert', 195, { revertPR: 7 })]);
  let verifiedCalls = 0;
  const r = retro(pulls, [100 * 60000, 200 * 60000], 'events:data', events, 200 * 60000, () => { verifiedCalls++; return true; });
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
  expect(verifiedCalls).toBe(4);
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
describe('failing-first reproducers for #5378 Round 2 blockers', () => {
  test('reproducer 1: cursor-relative filteredCount aliases and paginates >10 timelineItems and rejects mid-pagination drift', async () => {
    const mkApi = (page2FilteredCount: number, queries: string[] = []) => new GitHub('example/app', args => {
      const q = args.find(a => a.startsWith('query=')) ?? '';
      queries.push(q);
      const isFollowUp = q.includes('pullRequest(number:$pr)');
      const items = Array.from({ length: 12 }, (_, i) => ({
        __typename: 'LabeledEvent', id: `t${i}`, createdAt: '2025-04-01T00:00:00Z', label: { name: `l${i}` },
      }));
      const hasAlias = q.includes('totalCount: filteredCount');
      const tl = isFollowUp
        ? { totalCount: hasAlias ? page2FilteredCount : 25, pageInfo: { hasNextPage: false, endCursor: null }, nodes: items.slice(10) }
        : { totalCount: hasAlias ? 12 : 25, pageInfo: { hasNextPage: true, endCursor: '10' }, nodes: items.slice(0, 10) };
      if (isFollowUp) return { status: 0, stdout: JSON.stringify({ data: { repository: { pullRequest: { timelineItems: tl } } } }), stderr: '' };
      const empty = { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] };
      return {
        status: 0,
        stdout: JSON.stringify({ data: { repository: { pullRequests: { totalCount: 1, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{
          number: 1, id: 'p1', headRefOid: A, headRefName: 'work1', headRepository: { nameWithOwner: 'example/app' }, baseRefName: 'main', state: 'OPEN',
          updatedAt: '2025-04-02T00:00:00Z', mergedAt: null, mergeCommit: null, url: 'https://github.com/example/app/pull/1', createdAt: '2025-04-01T00:00:00Z',
          author: { login: 'dev1' }, body: '', isDraft: false, isCrossRepository: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: null,
          viewerCanAssign: true, isInMergeQueue: false, isMergeQueueEnabled: false, autoMergeRequest: null, mergeQueueEntry: null, stackEntry: null,
          timelineItems: tl, labels: empty, assignees: empty, reviewRequests: empty, latestOpinionatedReviews: empty,
        }] } } } }),
        stderr: '',
      };
    });
    const queries: string[] = [];
    const out: Pull[] = [];
    mkApi(2, queries).list('main', false, out);
    expect(out).toHaveLength(1);
    expect(out[0].timelineItems).toHaveLength(12);
    expect(queries).toHaveLength(2);
    expect(queries[0]).toContain('timelineItems(itemTypes:');
    expect(queries[0]).toContain('totalCount: filteredCount');
    expect(queries[0]).toContain('labels(first:10) { totalCount pageInfo');
    expect(queries[1]).toContain('totalCount: filteredCount');
    expect(() => mkApi(3).list('main', false, [])).toThrow(Failure);
    if (process.platform !== 'win32') {
      const f = fixture({ timelineMany: true });
      const res = await f.run('retro --since 2025-01-01 --until 2025-05-01 --handoff label:ready');
      expect(res.exit).toBe(0);
      expect(res.data.retro.flow.arrivals).toBe(1);
      expect(res.data.retro.missingStarts).toEqual([]);
    }
  }, 30000);

  test.skipIf(process.platform === 'win32')('reproducer 2: configured lander never calls bindShippedReceipt on unfetched PR heads', async () => {
    const f = fixture({ n: 2 });
    f.git('-C', 'one', 'checkout', '-q', '-b', 'policy');
    mkdirSync(join(f.root, 'one', '.gstack'), { recursive: true });
    writeFileSync(join(f.root, 'one', '.gstack', 'ship-policy.json'), JSON.stringify({
      merge: 'direct', min_gstack_version: '1.109.1.0', queue_mode: 'stamp-at-merge', changelog_fragments: { dir: 'changes' },
    }));
    f.git('-C', 'one', 'add', '.gstack/ship-policy.json');
    f.git('-C', 'one', 'commit', '-qm', 'base policy');
    const pin = f.git('-C', 'one', 'rev-parse', 'HEAD');
    f.git('-C', 'one', 'update-ref', 'refs/remotes/origin/main', pin);
    const unfetchedLight = 'd'.repeat(40);
    const unfetchedFull = 'e'.repeat(40);
    const mkBody = (pr: number, head: string, depth: 'light' | 'full', targeted?: boolean) => renderReceiptBlock({
      schema_version: 1, pr, head, base: 'main',
      review_depth: { depth, class: 'code', runtime_lines: 10, rules: 'r', base: pin, registry: pin, gate_scan: { tagged: 0, head }, reasons: [] },
      ...(targeted ? { review_targeted: { classes: ['money', 'gate', 'auth', 'secret'], rules: 'r', brief_sha: 'a'.repeat(64), product_patch_id: 'p', status: 'done', findings: 0, raised_by: 'targeted' } } : {}),
    });
    const repoKey = createHash('sha256').update('https://github.com/example/app').digest('hex').slice(0, 16);
    const readyDir = join(f.root, 'local', 'ship-queue', 'ready', repoKey);
    mkdirSync(readyDir, { recursive: true });
    for (const [pr, head] of [['1', unfetchedLight], ['2', unfetchedFull]] as const) {
      writeFileSync(join(readyDir, `${pr}-${head}.json`), JSON.stringify({
        schema: 1, kind: 'ready', repo_key: repoKey, pr, head, base_sha: pin,
      }));
    }
    f.update({
      pin, n: 2, noRequiredChecks: true,
      heads: { 1: unfetchedLight, 2: unfetchedFull },
      bodies: { 1: mkBody(1, unfetchedLight, 'light'), 2: mkBody(2, unfetchedFull, 'full', true) },
    });
    const res = await f.run();
    expect(res.exit).toBe(0);
    const r1 = res.data.rows.find((r: Row) => r.pr === 1);
    const r2 = res.data.rows.find((r: Row) => r.pr === 2);
    expect(r1.state).toBe('unknown');
    expect(r1.reasons).toContain('head_unfetched');
    expect(r1.reasons).not.toContain('ship_receipt');
    expect(r2.state).toBe('unknown');
    expect(r2.reasons).toContain('head_unfetched');
    expect(res.data.landNow).toEqual([]);
  }, 30000);

  test.skipIf(process.platform === 'win32')('reproducer 3: post-acquire drift rebinds preview to post-rollback lease and saved drift directs --reconcile', async () => {
    const f1 = fixture({ n: 1 }), cmd = 'drain acquire --land 1';
    const initial = (await f1.run(cmd)).data.preview;
    writeFileSync(join(f1.root, 'calls'), '');
    f1.update({ n: 1, driftFromCall: 3 });
    const drifted = await f1.run(cmd + ' --execute --confirm ' + initial.confirm);
    expect(drifted.exit).toBe(4);
    expect(drifted.data.preview).toBeTruthy();
    const lockAfterRollback = JSON.parse(f1.git('--git-dir=origin', 'show', 'refs/notes/gstack-land:lock.json'));
    expect(lockAfterRollback.released).toBe(true);
    f1.update({ n: 2 });
    const retry = await f1.run(cmd + ' --execute --confirm ' + drifted.data.preview.confirm);
    expect(retry.exit).toBe(0);

    const f2 = fixture({ n: 1 });
    const p2 = (await f2.run(cmd)).data.preview;
    const grant2 = ' --execute --confirm ' + p2.confirm;
    expect((await f2.run(cmd + grant2)).exit).toBe(0);
    writeFileSync(join(f2.root, 'calls'), '');
    f2.update({ n: 1, driftFromCall: 3 });
    const renewDrifted = await f2.run('drain renew --op ' + p2.op + grant2);
    expect(renewDrifted.exit).toBe(4);
    expect(renewDrifted.data.fix).toContain('--reconcile ' + p2.op);
    expect(renewDrifted.data.preview).toBeUndefined();
  }, 45000);

  test('reproducer 4: same-second ReopenedEvent and handoff does not double-count arrivals and reopens', () => {
    const iso = (n: number) => new Date(n * 60000).toISOString();
    const p = {
      number: 1, createdAt: iso(0), mergedAt: null, state: 'OPEN', url: 'https://github.com/example/app/pull/1',
      timelineItems: [
        { __typename: 'ClosedEvent', createdAt: iso(10) },
        { __typename: 'ReopenedEvent', createdAt: iso(20) },
        { __typename: 'LabeledEvent', createdAt: iso(20), label: { name: 'finished' } },
      ],
    } as Pull;
    const r = retro([p], [15 * 60000, 60 * 60000], 'label:finished', [], 60 * 60000, () => true);
    expect(r.flow).toEqual({ opening: 0, arrivals: 1, reopens: 0, landed: 0, withdrawals: 0, survivors: 1 });
    expect(r.reconciled).toBe(true);
  });

  test.skipIf(process.platform === 'win32')('reproducer 5: drain --assign validates repository.assignableUsers and rejects unknown/non-collaborators without deadlock', async () => {
    const f = fixture({ draft: true, assignable: ['alice', 'bob'], unknownUser: true });
    const prev = await f.run('drain --assign 1:outsider');
    expect(prev.exit).toBe(0);
    expect(prev.data.preview.scope.blockers.some((b: string) => /outsider/i.test(b))).toBe(true);
    expect(f.read('calls')).toContain('assignableUsers');
    expect(f.read('calls')).not.toContain('user(login');
    const execAttempt = await f.run('drain --assign 1:outsider --execute --confirm ' + prev.data.preview.confirm);
    expect(execAttempt.exit).toBe(4);
    expect(f.read('writes')).toBe('');
    expect(f.git('--git-dir=origin', 'for-each-ref', 'refs/notes')).toBe('');
    // Non-collaborator (global user exists, not in repository.assignableUsers) must also be rejected cleanly at preview without deadlocking lease
    f.update({ draft: true, assignable: ['alice', 'bob'], unknownUser: false });
    const prevNonCollab = await f.run('drain --assign 1:outsider');
    expect(prevNonCollab.exit).toBe(0);
    expect(prevNonCollab.data.preview.scope.blockers.some((b: string) => /outsider/i.test(b))).toBe(true);
    expect((await f.run('drain --assign 1:outsider --execute --confirm ' + prevNonCollab.data.preview.confirm)).exit).toBe(4);
    expect(f.git('--git-dir=origin', 'for-each-ref', 'refs/notes')).toBe('');
  }, 30000);
});

describe('polish hardening and negative-path coverage', () => {
  test.skipIf(process.platform === 'win32')('REST 429 and 401 inside api.gate() fail fast; PR body text never triggers false MQ_RATE_LIMIT', async () => {
    const f = fixture({ n: 3, gateRateLimit: true });
    const rl = await f.run();
    expect(rl.exit).toBe(3);
    expect(rl.data.code).toBe('MQ_RATE_LIMIT');
    expect(rl.data.retry).toBe(0);
    // Must stop on PR 1 rather than looping over PRs 2 and 3
    expect(f.read('calls').split('\n').filter(l => l.includes('"pr","view"')).length).toBe(1);

    const fAuth = fixture({ n: 2, gateAuthFail: true });
    const au = await fAuth.run();
    expect(au.exit).toBe(2);
    expect(au.data.code).toBe('MQ_GH_AUTH');

    // GraphQL partial failure whose stdout PR body says "rate limit" must NOT trigger MQ_RATE_LIMIT
    const api = new GitHub('example/app', () => ({
      status: 1,
      stdout: JSON.stringify({ data: { pullRequest: { body: 'HTTP 429 rate limit in PR description' } } }),
      stderr: 'gh: internal server error (HTTP 500)',
    }));
    try {
      api.identity();
      throw new Error('expected throw');
    } catch (e) {
      expect(e).toBeInstanceOf(Failure);
      expect((e as Failure).code).toBe('MQ_INCOMPLETE');
    }
  }, 30000);

  test.skipIf(process.platform === 'win32')('enqueue route rejects NO_CHECKS and non-required-only checks in inventory matching writer.ts', async () => {
    const f1 = fixture({ queue: true, queueNoChecks: true });
    const r1 = await f1.run();
    expect(r1.exit).toBe(0);
    expect(r1.data.landNow).toEqual([]);
    expect(r1.data.rows[0].reasons).toContain('checks_missing');

    const f2 = fixture({ queue: true, queueNoChecks: true, noRequiredChecks: true });
    const r2 = await f2.run();
    expect(r2.exit).toBe(0);
    expect(r2.data.landNow).toEqual([]);
    expect(r2.data.rows[0].reasons).toContain('checks_missing');
  }, 30000);

  test.skipIf(process.platform === 'win32')('contended remote lease surfaces holder, pr, phase and op; cross-checkout resume requires execute+confirm', async () => {
    const f = fixture(), cmd = 'drain acquire --land 1';
    const { confirm, op } = (await f.run(cmd)).data.preview;
    const grant = ' --execute --confirm ' + confirm;
    expect((await f.run(cmd + grant, 'one')).exit).toBe(0);
    // Cross-checkout resume (writer.ts:164): clone two has never fetched the lease commit yet
    const ro = await f.run('drain --reconcile ' + op, 'two');
    expect(ro.exit).toBe(3);
    // Unarmed release refuses before reconcile
    const earlyRel = await f.run('drain release --op ' + op + grant, 'one');
    expect(earlyRel.exit).toBe(3);
    // Clone two sees contended lock with holder/pr/phase/op surfaced
    const p2 = (await f.run(cmd, 'two')).data.preview;
    const contended = await f.run(cmd + ' --execute --confirm ' + p2.confirm, 'two');
    expect(contended.exit).toBe(4);
    expect(contended.data.lock).toMatchObject({ holder: 'keeper', pr: '1', phase: 'waiting', op });
    expect(contended.data.fix).toContain('keeper');
    expect(contended.data.fix).toContain(op);
    // Fresh clone three (never fetched lease object) reconciles cross-checkout with --execute --confirm via readLock()
    f.git('clone', '-q', 'origin', 'three');
    f.git('-C', 'three', 'config', 'user.name', 'Test User');
    f.git('-C', 'three', 'config', 'user.email', 'test@example.com');
    const crossRec = await f.run('drain --reconcile ' + op + grant, 'three');
    expect(crossRec.exit).toBe(0);
    expect(crossRec.data.action.outcomes).toEqual(['not sent']);
    expect((await f.run('drain release --op ' + op + grant, 'three')).exit).toBe(0);
  }, 45000);

  test.skipIf(process.platform === 'win32')('HEAD mismatch blocks acquire without leaking lease and keeps lease held on renew/arm', async () => {
    const f = fixture(), cmd = 'drain acquire --land 1';
    const { confirm, op } = (await f.run(cmd, 'one')).data.preview;
    const grant = ' --execute --confirm ' + confirm;
    // Move clone two HEAD away from PR 1 head
    f.git('-C', 'two', 'commit', '-qm', 'diverged', '--allow-empty');
    const badAcq = await f.run(cmd + grant, 'two');
    expect(badAcq.exit).toBe(4);
    expect(badAcq.data.fix).toContain('Checkout HEAD');
    expect(f.git('--git-dir=origin', 'for-each-ref', 'refs/notes')).toBe('');
    // Acquire from matching clone one, then shift HEAD in clone one and verify renew & arm refuse while keeping lease held
    expect((await f.run(cmd + grant, 'one')).exit).toBe(0);
    f.git('-C', 'one', 'commit', '-qm', 'shifted', '--allow-empty');
    const badRenew = await f.run('drain renew --op ' + op + grant, 'one');
    expect(badRenew.exit).toBe(4);
    expect(badRenew.data.fix).toContain('--reconcile ' + op);
    const badArm = await f.run('drain arm --op ' + op + grant, 'one');
    expect(badArm.exit).toBe(4);
    expect(badArm.data.fix).toContain('--reconcile ' + op);
    const stillHeld = JSON.parse(f.git('--git-dir=origin', 'show', 'refs/notes/gstack-land:lock.json'));
    expect(stillHeld.released).toBeUndefined();
    expect(stillHeld.holder).toBe('keeper');
  }, 45000);

  test.skipIf(process.platform === 'win32')('depth-two enqueue partial stop after PR 1 drift and plan blockers on non-empty/non-ALLGREEN queue', async () => {
    const fBad1 = fixture({ queue: true, n: 2, queueNonEmpty: true });
    const pBad1 = await fBad1.run('drain --enqueue 1,2');
    expect(pBad1.exit).toBe(0);
    expect(pBad1.data.preview.scope.blockers.length).toBeGreaterThan(0);
    expect((await fBad1.run('drain --enqueue 1,2 --execute --confirm ' + pBad1.data.preview.confirm)).exit).toBe(4);

    const fBad2 = fixture({ queue: true, n: 2, queueNotAllGreen: true });
    const pBad2 = await fBad2.run('drain --enqueue 1,2');
    expect(pBad2.exit).toBe(0);
    expect(pBad2.data.preview.scope.blockers.length).toBeGreaterThan(0);

    // Partial stop: PR 1 enqueues, then turns UNMERGEABLE -> PR 2 is NOT sent, lease settles and releases
    const fPartial = fixture({ queue: true, n: 2, queueDriftAfterFirst: true });
    const pPart = (await fPartial.run('drain --enqueue 1,2')).data.preview;
    const res = await fPartial.run('drain --enqueue 1,2 --execute --confirm ' + pPart.confirm);
    expect(res.exit).toBe(0);
    expect(res.data.action.outcomes).toEqual(['queued', 'not sent']);
    expect(fPartial.read('writes')).toBe('p1\n');
    const lock = JSON.parse(fPartial.git('--git-dir=origin', 'show', 'refs/notes/gstack-land:lock.json'));
    expect(lock.released).toBe(true);
  }, 45000);

  test.skipIf(process.platform === 'win32')('activeFreeze holds configured-lander PRs and route unknown blocks assign', async () => {
    const f = fixture({ n: 1, noRequiredChecks: true });
    f.git('-C', 'one', 'checkout', '-q', '-b', 'policy');
    mkdirSync(join(f.root, 'one', '.gstack'), { recursive: true });
    writeFileSync(join(f.root, 'one', '.gstack', 'ship-policy.json'), JSON.stringify({
      merge: 'direct', min_gstack_version: '1.109.1.0', queue_mode: 'stamp-at-merge', changelog_fragments: { dir: 'changes' },
    }));
    f.git('-C', 'one', 'add', '.gstack/ship-policy.json');
    f.git('-C', 'one', 'commit', '-qm', 'policy');
    const pin = f.git('-C', 'one', 'rev-parse', 'HEAD');
    f.git('-C', 'one', 'update-ref', 'refs/remotes/origin/main', pin);
    const repoKey = createHash('sha256').update('https://github.com/example/app').digest('hex').slice(0, 16);
    const freezeDir = join(f.root, 'local', 'ship-queue', 'freeze');
    mkdirSync(freezeDir, { recursive: true });
    writeFileSync(join(freezeDir, `${repoKey}.json`), JSON.stringify({
      schema: 1, kind: 'freeze', repo_key: repoKey, train: 't1', merged: [], unmerged: [],
      main: { sha: pin, tree: pin }, reason: 'main red', backstop: null, repair: null,
      created_at: '2026-01-01T00:00:00Z', cleared_at: null, cleared_by: null, updated_at: '2026-01-01T00:00:00Z',
    }));
    f.update({ pin, n: 1, noRequiredChecks: true });
    const frozen = await f.run();
    expect(frozen.exit).toBe(0);
    expect(frozen.data.rows[0].state).toBe('hold');
    expect(frozen.data.rows[0].reasons).toContain('hold');
    expect(frozen.data.followUp).toEqual([1]);
    expect(frozen.data.landNow).toEqual([]);

    // route === 'unknown' (stamp-at-merge without direct/train/changelog_fragments) blocks drain --assign
    writeFileSync(join(f.root, 'one', '.gstack', 'ship-policy.json'), JSON.stringify({
      min_gstack_version: '1.109.1.0', queue_mode: 'stamp-at-merge',
    }));
    f.git('-C', 'one', 'add', '.gstack/ship-policy.json');
    f.git('-C', 'one', 'commit', '-qm', 'stamp-at-merge only');
    const pin2 = f.git('-C', 'one', 'rev-parse', 'HEAD');
    f.git('-C', 'one', 'update-ref', 'refs/remotes/origin/main', pin2);
    f.update({ pin: pin2, n: 1, draft: true });
    const assignUnknown = await f.run('drain --assign 1:alice');
    expect(assignUnknown.exit).toBe(0);
    expect(assignUnknown.data.rows[0].route).toBe('unknown');
    expect(assignUnknown.data.preview.scope.blockers.some((b: string) => /configured coordinator/i.test(b))).toBe(true);
  }, 30000);

  test('evidence() enforces string owner and bounds() parses bare YYYY-MM-DD as UTC midnight and rejects invalid calendar dates', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mq-ev2-'));
    roots.push(dir);
    const baseRow = { repo: 'example/app', base: 'main', pr: 1, id: 'e1', sha: A, at: '2025-01-02T00:00:00Z', kind: 'handoff' };
    for (const badOwner of [123, false, '', {}]) {
      const f = join(dir, `owner-${typeof badOwner}-${String(badOwner)}.json`);
      writeFileSync(f, JSON.stringify([{ ...baseRow, owner: badOwner }]));
      expect(() => evidence(f, target)).toThrow(Failure);
    }
    const now = Date.parse('2025-05-01T00:00:00Z');
    expect(bounds('2025-04-01', '2025-04-15', now)).toEqual([Date.UTC(2025, 3, 1), Date.UTC(2025, 3, 15)]);
    expect(() => bounds('2025-02-30', '2025-04-15', now)).toThrow(Failure);
    expect(() => bounds('2025-04-01', '2025-04-31', now)).toThrow(Failure);
  });
});

describe('Pass 1 review fixes and regression coverage', () => {
  test('prefixes() stops serial-only when base policy is null and treats StatusContext EXPECTED as pending', () => {
    const pulls = [1, 2].map((number, i) => ({ number, headRefOid: String(i).repeat(40), mergeQueueEntry: {
      id: 'e' + number, state: 'MERGEABLE', position: number, baseCommit: { oid: i ? B : A },
      headCommit: { oid: i ? C : B, tree: { oid: C }, parents: { totalCount: 2, nodes: [{ oid: i ? B : A }, { oid: String(i).repeat(40) }] } },
    } })) as Pull[];
    const nodes = pulls.map(p => ({ ...p.mergeQueueEntry, pullRequest: { number: p.number } }));
    const mkApi = (checks: Check[]) => ({
      queue: () => ({ configuration: { mergingStrategy: 'ALLGREEN', maximumEntriesToBuild: 2 }, entries: { nodes } }),
      checks: () => checks,
    }) as unknown as GitHub;

    const okChecks: Check[] = [{ id: '1', name: 'ci', isRequired: true, status: 'COMPLETED', conclusion: 'SUCCESS', link: '' }];
    expect(prefixes(mkApi(okChecks), { ...target, policy: null } as unknown as Target, pulls)).toEqual({
      proof: [], stop: expect.stringContaining('base policy'),
    });

    const expectedStatus: Check[] = [{ id: 's1', name: 'deploy', isRequired: true, state: 'EXPECTED', link: '' }];
    const pExp = prefixes(mkApi(expectedStatus), target, pulls);
    expect(pExp.proof).toHaveLength(2);
    expect(pExp.proof[0].status).toBe('pending');
    expect(pExp.proof[1].status).toBe('pending');
  });

  test('evaluateChecks() enforces SUCCESS on policy required_checks, matrix prefixes for train, and maps EXPECTED to pending', () => {
    const tPolicy = {
      ...target,
      policy: {
        ...DEFAULT_POLICY,
        changelog_fragments: { dir: 'changes', required_checks: ['plain-title'] },
        train: { land: { required_checks: ['free-tests'] } },
      },
    } as unknown as Target;
    const req = requirements(tPolicy);
    // SKIPPED fails policy required_checks
    const evSkip = evaluateChecks(req, [
      { id: '1', name: 'plain-title', isRequired: true, status: 'COMPLETED', conclusion: 'SKIPPED', link: '' },
      { id: '2', name: 'free-tests (ubuntu)', isRequired: true, status: 'COMPLETED', conclusion: 'SUCCESS', link: '' },
    ]);
    expect(evSkip.failed?.name).toBe('plain-title');
    // Matrix prefix passes when every matching CheckRun is SUCCESS, fails if any shard is NEUTRAL/SKIPPED
    const evOk = evaluateChecks(req, [
      { id: '1', name: 'plain-title', isRequired: true, status: 'COMPLETED', conclusion: 'SUCCESS', link: '' },
      { id: '2', name: 'free-tests (ubuntu)', isRequired: true, status: 'COMPLETED', conclusion: 'SUCCESS', link: '' },
      { id: '3', name: 'free-tests (macos)', isRequired: true, status: 'COMPLETED', conclusion: 'SUCCESS', link: '' },
      { id: '4', name: 'commit-status', isRequired: false, state: 'EXPECTED', link: '' },
    ]);
    expect(evOk.missing).toEqual([]);
    expect(evOk.failed).toBeUndefined();
    expect(evOk.pending?.name).toBe('commit-status');
  });

  test('order() keeps PRs with unlanded external dependencies in unsorted; delays() uses integer ms; retro() rejects self-reverts', () => {
    const rows = [
      { pr: 1, state: 'dependency', reasons: ['dependency'], depends: [99] },
      { pr: 2, state: 'dependency', reasons: ['dependency'], depends: [1] },
      { pr: 3, state: 'eligible', reasons: [], depends: [] },
    ] as Row[];
    const ord = order(rows, []);
    expect(ord.groups).toEqual([[3]]);
    expect(ord.unsorted).toEqual([1, 2]);

    const p = {
      number: 1, createdAt: '2025-01-01T00:00:00Z', mergedAt: '2025-01-01T00:02:00Z',
      mergeCommit: { oid: A }, state: 'MERGED', url: 'https://github.com/example/app/pull/1', timelineItems: [],
    } as unknown as Pull;
    const r = retro([p], [Date.parse('2025-01-01T00:00:00Z'), Date.parse('2025-01-01T00:03:00Z')], 'events:x', [
      { pr: 1, id: 'h', repo: 'example/app', base: 'main', sha: A, at: '2025-01-01T00:00:00Z', kind: 'handoff' },
      { pr: 1, id: 'd1', repo: 'example/app', base: 'main', sha: A, at: '2025-01-01T00:00:00Z', end: '2025-01-01T00:00:01Z', kind: 'review' },
      { pr: 1, id: 'd2', repo: 'example/app', base: 'main', sha: A, at: '2025-01-01T00:00:01Z', end: '2025-01-01T00:00:32Z', kind: 'test' },
      { pr: 1, id: 'rv', repo: 'example/app', base: 'main', sha: A, at: '2025-01-01T00:02:00Z', kind: 'revert', revertPR: 1 },
    ], Date.parse('2025-01-01T00:03:00Z'), () => true);
    expect(r.nonAdditive).toBe(false);
    expect(r.verifiedReverts).toBeNull();

    const dir = mkdtempSync(join(tmpdir(), 'mq-selfrev-'));
    roots.push(dir);
    const revFile = join(dir, 'self.json');
    writeFileSync(revFile, JSON.stringify([
      { repo: 'example/app', base: 'main', pr: 1, id: 'rv1', sha: A, at: '2025-01-01T00:02:00Z', kind: 'revert', revertPR: 1 },
    ]));
    expect(() => evidence(revFile, target)).toThrow(Failure);
    expect(() => evidence('', target)).toThrow(Failure);
  });

  test('handoff() tolerates bounded clock skew on GitHub labels and rejects wild future timestamps', () => {
    const now = Date.parse('2025-01-01T00:00:04Z');
    const pSkew = {
      number: 1, createdAt: '2025-01-01T00:00:00Z',
      timelineItems: [{ __typename: 'LabeledEvent', id: 'l1', createdAt: '2025-01-01T00:00:05Z', label: { name: 'ready' } }],
    } as unknown as Pull;
    expect(handoff(pSkew, 'label:ready', [], now)).toBe(Date.parse('2025-01-01T00:00:05Z'));
    const pWild = {
      number: 1, createdAt: '2025-01-01T00:00:00Z',
      timelineItems: [{ __typename: 'LabeledEvent', id: 'l1', createdAt: '2025-01-01T00:10:00Z', label: { name: 'ready' } }],
    } as unknown as Pull;
    expect(() => handoff(pWild, 'label:ready', [], now)).toThrow(Failure);
  });

  test('actions() and parse() reject invalid combinations, duplicates, limits, bad logins and empty flag values', () => {
    for (const [k, v] of [
      ['land', '1,2'], ['enqueue', '1,2,3'], ['assign', '1:a,1:b'], ['assign', '1:bad_user'],
      ['prepare', '1,2,3,4,5,6,7,8,9,10,11'], ['land', '0'], ['land', 'abc'],
    ] as const) {
      expect(() => actions(k, v)).toThrow(Failure);
    }
    const validOp = 'a'.repeat(32);
    for (const argv of [
      ['drain', '--reconcile', ''],
      ['drain', 'renew', '--op', ''],
      ['inventory', '--events', ''],
      ['inventory', '--handoff', ''],
      ['inventory', '--repo', ''],
      ['inventory', '--base', ''],
      ['drain', '--reconcile', 'not-hex'],
      ['drain', '--reconcile', validOp, '--op', validOp],
      ['drain', 'renew', '--op', validOp, '--land', '1'],
      ['inventory', '--events', 'a.json', '--handoff', 'events:b.json'],
      ['drain', 'renew', '--op', validOp, '--abort'],
      ['inventory', '--abort'],
    ]) {
      expect(() => parse(argv)).toThrow(Failure);
    }
    expect(parse(['drain', '--reconcile', validOp, '--abort'])).toMatchObject({ cmd: 'drain', step: 'reconcile', op: validOp, abort: true });
  });

  test('delegated execute() returns { op, handoff } without touching refs/notes', async () => {
    const directTarget = {
      ...target,
      policy: { ...DEFAULT_POLICY, merge: 'direct', changelog_fragments: { dir: 'changes' } },
    } as unknown as Target;
    const p = { number: 7, id: 'p7', headRefOid: A, baseRefName: 'main', isMergeQueueEnabled: false, viewerCanAssign: true, assignees: [] } as unknown as Pull;
    const row: Row = {
      pr: 7, head: A, url: 'https://github.com/example/app/pull/7', owner: 'dev1', handoff: null, depends: [],
      state: 'eligible', reasons: [], next: 'Confirm the named route', advisory: [], unblocks: 0,
      route: 'direct', command: `gstack-ship-queue land --pr 7 --pin ${A}`, checks: [], decision: 'APPROVED', mergeStatus: 'CLEAN', evidence: 'ev',
    };
    const fakeApi = {} as GitHub;
    const prev = plan(fakeApi, directTarget, 'keeper', [row], [p], [{ kind: 'land', pr: 7 }]);
    expect(prev.delegated).toBe(true);
    expect(prev.lease).toBe('');
    const out = await execute(fakeApi, directTarget, prev, prev.confirm, 'acquire', undefined, async () => prev);
    expect(out).toEqual({ op: prev.op, handoff: `gstack-ship-queue land --pr 7 --pin ${A}` });
  });

  test('inventory() resolves --events depends (matching, stale, landed/unlanded external) and stackEntry parent', async () => {
    const mkPull = (n: number, extras: Partial<Pull> = {}): Pull => ({
      number: n, id: `p${n}`, headRefOid: A, headRefName: `b${n}`, headRepository: { nameWithOwner: 'example/app' },
      baseRefName: 'main', state: 'OPEN', updatedAt: '2025-04-02T00:00:00Z', mergedAt: null, mergeCommit: null,
      url: `https://github.com/example/app/pull/${n}`, createdAt: '2025-04-01T00:00:00Z', author: { login: 'dev' },
      body: '', isDraft: false, isCrossRepository: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
      reviewDecision: 'APPROVED', viewerCanAssign: true, isInMergeQueue: false, isMergeQueueEnabled: false,
      autoMergeRequest: null, mergeQueueEntry: null, stackEntry: null,
      timelineItems: [], labels: [], assignees: [], reviewRequests: [], latestOpinionatedReviews: [],
      ...extras,
    });
    const pulls = [
      mkPull(1, { stackEntry: { position: 1, stack: { id: 's1' } } }),
      mkPull(2, { stackEntry: { position: 2, stack: { id: 's1' } } }),
      mkPull(3),
    ];
    const fakeApi = {
      checks: () => [{ id: 'c1', name: 'ci', isRequired: true, status: 'COMPLETED', conclusion: 'SUCCESS', link: '' }],
      gate: async () => ({ verdict: 'PASS' }),
      lookup: (n: number) => mkPull(n, { state: n === 80 ? 'MERGED' : 'OPEN', mergedAt: n === 80 ? '2025-04-01T00:00:00Z' : null, mergeCommit: n === 80 ? { oid: B } : null }),
      landed: (p: Pull) => p.number === 80,
      list: (_b: string, _h: boolean, out: Pull[]) => { out.push(...pulls); },
    } as unknown as GitHub;
    const ev: Evidence[] = [
      { repo: 'example/app', base: 'main', pr: 3, id: 'd-landed', sha: A, at: '2025-04-01T00:00:00Z', kind: 'depends', predecessor: 80 },
      { repo: 'example/app', base: 'main', pr: 3, id: 'd-open', sha: A, at: '2025-04-01T00:00:00Z', kind: 'depends', predecessor: 81 },
      { repo: 'example/app', base: 'main', pr: 1, id: 'd-stale', sha: B, at: '2025-04-01T00:00:00Z', kind: 'depends', predecessor: 80 },
    ];
    const res = await inventory(fakeApi, target, pulls, { actor: 'keeper', permission: 'WRITE', defaultBase: 'main' }, ev, undefined, Date.parse('2025-04-03T00:00:00Z'));
    expect(res.rows.find(r => r.pr === 1)?.reasons).toContain('stale_dependency');
    expect(res.rows.find(r => r.pr === 2)?.depends).toEqual([1]);
    expect(res.rows.find(r => r.pr === 3)?.depends).toEqual([81]);
    expect(res.unsorted).toEqual([3]);
  });

  test.skipIf(process.platform === 'win32')('send() halts multi-assign on deterministic GraphQL rejection or 429 and releases lease cleanly', async () => {
    const f = fixture({ n: 2, draft: true, rejectMutation: true });
    const prev = (await f.run('drain --assign 1:alice,2:bob')).data.preview;
    const res = await f.run('drain --assign 1:alice,2:bob --execute --confirm ' + prev.confirm);
    expect(res.exit).toBe(3);
    expect(res.data.code).toBe('MQ_INCOMPLETE');
    expect(res.data.effects).toBe('none');
    expect(res.data.detail).toContain('Expected head mismatch');
    expect(f.read('writes')).toBe('p1\n');
    const lock = JSON.parse(f.git('--git-dir=origin', 'show', 'refs/notes/gstack-land:lock.json'));
    expect(lock.released).toBe(true);

    const f429 = fixture({ n: 2, draft: true, rateLimitMutation: true });
    const p429 = (await f429.run('drain --assign 1:alice,2:bob')).data.preview;
    const r429 = await f429.run('drain --assign 1:alice,2:bob --execute --confirm ' + p429.confirm);
    expect(r429.exit).toBe(3);
    expect(r429.data.code).toBe('MQ_RATE_LIMIT');
    expect(f429.read('writes')).toBe('p1\n');
    const lock429 = JSON.parse(f429.git('--git-dir=origin', 'show', 'refs/notes/gstack-land:lock.json'));
    expect(lock429.released).toBe(true);
  }, 45000);

  test.skipIf(process.platform === 'win32')('unknown write stops multi-assign, writes expires_at, refuses early --abort, and releases after expiry via --abort', async () => {
    const f = fixture({ n: 2, draft: true, timeout: true, unknownWrite: true });
    const prev = (await f.run('drain --assign 1:alice,2:bob')).data.preview;
    const grant = ' --execute --confirm ' + prev.confirm;
    const unk = await f.run('drain --assign 1:alice,2:bob' + grant);
    expect(unk.exit).toBe(5);
    expect(unk.data.detail).toContain('timed out');
    expect(unk.data.expiresAt).toBeTruthy();
    expect(f.read('writes')).toBe('p1\n');
    const heldLock = JSON.parse(f.git('--git-dir=origin', 'show', 'refs/notes/gstack-land:lock.json'));
    expect(heldLock.expires_at).toBeTruthy();
    // Premature --abort before expiry is refused (exit 5)
    expect((await f.run('drain --reconcile ' + prev.op + ' --abort' + grant)).exit).toBe(5);
    // After expiry (later=true), preview then execute --abort settles pending lock and release frees it
    const abPrev = await f.run('drain --reconcile ' + prev.op + ' --abort', 'one', true, true);
    expect(abPrev.exit).toBe(0);
    expect(abPrev.data.action.outcomes).toEqual(['aborted', 'not sent']);
    const abExec = await f.run('drain --reconcile ' + prev.op + ' --abort' + grant, 'one', true, true);
    expect(abExec.exit).toBe(0);
    expect((await f.run('drain release --op ' + prev.op + grant, 'one', true, true)).exit).toBe(0);
    const finalLock = JSON.parse(f.git('--git-dir=origin', 'show', 'refs/notes/gstack-land:lock.json'));
    expect(finalLock.released).toBe(true);
  }, 45000);

  test.skipIf(process.platform === 'win32')('classic branch protection merge queue works across inventory and drain --enqueue; unprotected fails closed', async () => {
    const f = fixture({ classicQueue: true });
    const inv = await f.run();
    expect(inv.exit).toBe(0);
    expect(inv.data.landNow).toEqual([1]);
    expect(inv.data.rows[0].route).toBe('enqueue');
    const prev = (await f.run('drain --enqueue 1')).data.preview;
    expect(prev.scope.blockers).toEqual([]);
    const exec = await f.run('drain --enqueue 1 --execute --confirm ' + prev.confirm);
    expect(exec.exit).toBe(0);
    expect(exec.data.action.outcomes).toEqual(['queued']);

    const fBad = fixture({ unprotectedQueue: true });
    const badInv = await fBad.run();
    expect(badInv.exit).toBe(0);
    expect(badInv.data.landNow).toEqual([]);
    expect(badInv.data.rows[0].reasons).toContain('queue_mismatch');
  }, 45000);

  test.skipIf(process.platform === 'win32')('classicOnlyAdmin reads /protection with null refUpdateRule; api.gate() queries graphql reset; StatusContext EXPECTED is pending', async () => {
    const f = fixture({ classicOnlyAdmin: true, noUpdateRule: true, review: true, statusExpected: true });
    const inv = await f.run();
    expect(inv.exit).toBe(0);
    expect(inv.data.rows[0].reasons).not.toContain('rules_unknown');
    expect(inv.data.rows[0].reasons).toContain('checks_missing');
    expect(inv.data.rows[0].reasons).toContain('pending');
    expect(inv.data.rows[0].reasons).not.toContain('failed');

    const fRl = fixture({ gateRateLimit: true });
    const rl = await fRl.run();
    expect(rl.exit).toBe(3);
    expect(rl.data.code).toBe('MQ_RATE_LIMIT');
    expect(rl.data.reset).toBe(new Date(1893459600 * 1000).toISOString());
  }, 30000);

  test.skipIf(process.platform === 'win32')('unrelated PR updatedAt/check churn keeps confirm digest valid; base move between --enqueue 1,2 reads back PR 1 cleanly', async () => {
    const f = fixture({ n: 2, noRequiredChecks: true });
    const prev = (await f.run('drain acquire --land 1')).data.preview;
    const grant = ' --execute --confirm ' + prev.confirm;
    expect((await f.run('drain acquire --land 1' + grant)).exit).toBe(0);
    f.update({ n: 2, noRequiredChecks: true, otherPrChurn: true });
    expect((await f.run('drain renew --op ' + prev.op + grant)).exit).toBe(0);

    const fMove = fixture({ queue: true, n: 2, baseMoveAfterFirst: true });
    const pMove = (await fMove.run('drain --enqueue 1,2')).data.preview;
    const rMove = await fMove.run('drain --enqueue 1,2 --execute --confirm ' + pMove.confirm);
    expect(rMove.exit).toBe(0);
    expect(rMove.data.action.outcomes).toEqual(['queued', 'not sent']);
    expect(fMove.read('writes')).toBe('p1\n');
    const lock = JSON.parse(fMove.git('--git-dir=origin', 'show', 'refs/notes/gstack-land:lock.json'));
    expect(lock.released).toBe(true);
  }, 45000);

  test.skipIf(process.platform === 'win32')('configured lander verifies remote refs/notes/gstack-trains freshness and locally-fetched bindShippedReceipt', async () => {
    const f = fixture({ n: 1, noRequiredChecks: true, forceGatePass: true });
    f.git('-C', 'one', 'checkout', '-q', '-b', 'policy');
    mkdirSync(join(f.root, 'one', '.gstack'), { recursive: true });
    writeFileSync(join(f.root, 'one', '.gstack', 'ship-policy.json'), JSON.stringify({
      merge: 'direct', min_gstack_version: '1.109.1.0', queue_mode: 'stamp-at-merge', changelog_fragments: { dir: 'changes' },
    }));
    f.git('-C', 'one', 'add', '.gstack/ship-policy.json');
    f.git('-C', 'one', 'commit', '-qm', 'base policy');
    const pin = f.git('-C', 'one', 'rev-parse', 'HEAD');
    f.git('-C', 'one', 'update-ref', 'refs/remotes/origin/main', pin);
    // Create a local PR commit on top of base pin so bindShippedReceipt runs on a real fetched commit
    f.git('-C', 'one', 'checkout', '-q', '-b', 'pr1');
    writeFileSync(join(f.root, 'one', 'README.md'), 'hello\n');
    f.git('-C', 'one', 'add', 'README.md');
    f.git('-C', 'one', 'commit', '-qm', 'pr1 change');
    const prHead = f.git('-C', 'one', 'rev-parse', 'HEAD');
    const badBody = renderReceiptBlock({
      schema_version: 1, pr: 1, head: prHead, base: 'main',
      review_depth: { depth: 'light', class: 'code', runtime_lines: 10, rules: 'r', base: pin, registry: pin, gate_scan: { tagged: 0, head: prHead }, reasons: [] },
    });
    const repoKey = createHash('sha256').update('https://github.com/example/app').digest('hex').slice(0, 16);
    const readyDir = join(f.root, 'local', 'ship-queue', 'ready', repoKey);
    mkdirSync(readyDir, { recursive: true });
    const readyRec = { schema: 1, kind: 'ready' as const, repo_key: repoKey, pr: '1', head: prHead, base_sha: pin,
      receipt: { pr: '1', head: prHead }, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' };
    writeFileSync(join(readyDir, `1-${prHead}.json`), JSON.stringify(readyRec));
    f.update({ pin, n: 1, noRequiredChecks: true, forceGatePass: true, heads: { 1: prHead }, bodies: { 1: badBody } });
    // Unpushed READY note -> ready_stale (and light receipt on non-doc / missing depth fails bindShippedReceipt)
    const unpushed = await f.run();
    expect(unpushed.exit).toBe(0);
    expect(unpushed.data.rows[0].reasons).toContain('ready_stale');
    // Push READY note to origin refs/notes/gstack-trains, but leave local checkout unsynced -> still ready_stale
    const blob = execFileSync(REAL_GIT, ['-C', 'two', 'hash-object', '-w', '--stdin'], {
      cwd: f.root, input: noteName(readyRec as any), encoding: 'utf8', env: gitEnv(), timeout: 10_000,
    }).trim();
    execFileSync(REAL_GIT, ['-C', 'two', 'notes', `--ref=${NOTES_REF}`, 'add', '-f', '-m', JSON.stringify(readyRec), blob], {
      cwd: f.root, encoding: 'utf8', env: gitEnv(), timeout: 10_000,
    });
    f.git('-C', 'two', 'push', '-q', 'origin', `${NOTES_REF}:${NOTES_REF}`);
    const staleNotes = await f.run();
    expect(staleNotes.exit).toBe(0);
    expect(staleNotes.data.rows[0].reasons).toContain('ready_stale');
    // Sync notes locally into clone one -> ready_stale clears!
    f.git('-C', 'one', 'fetch', '-q', 'origin', `+${NOTES_REF}:${NOTES_REMOTE_REF}`);
    const synced = await f.run();
    expect(synced.exit).toBe(0);
    expect(synced.data.rows[0].reasons).not.toContain('ready_stale');
    // Remote freeze note in synced refs/notes/gstack-trains holds PR even without local freeze JSON file
    const freezeRec = { schema: 1, kind: 'freeze' as const, repo_key: repoKey, train: 't1', merged: [], unmerged: [],
      main: { sha: pin, tree: pin }, reason: 'remote freeze', backstop: null, repair: null,
      created_at: '2026-01-01T00:00:00Z', cleared_at: null, cleared_by: null, updated_at: '2026-01-01T00:00:00Z' };
    const fBlob = execFileSync(REAL_GIT, ['-C', 'two', 'hash-object', '-w', '--stdin'], {
      cwd: f.root, input: noteName(freezeRec as any), encoding: 'utf8', env: gitEnv(), timeout: 10_000,
    }).trim();
    execFileSync(REAL_GIT, ['-C', 'two', 'notes', `--ref=${NOTES_REF}`, 'add', '-f', '-m', JSON.stringify(freezeRec), fBlob], {
      cwd: f.root, encoding: 'utf8', env: gitEnv(), timeout: 10_000,
    });
    f.git('-C', 'two', 'push', '-q', 'origin', `${NOTES_REF}:${NOTES_REF}`);
    f.git('-C', 'one', 'fetch', '-q', 'origin', `+${NOTES_REF}:${NOTES_REMOTE_REF}`);
    const frozenRemote = await f.run();
    expect(frozenRemote.exit).toBe(0);
    expect(frozenRemote.data.rows[0].state).toBe('hold');
    expect(frozenRemote.data.rows[0].reasons).toContain('hold');
  }, 45000);
});

