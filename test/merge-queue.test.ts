import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync, spawnSync as rawSpawnSync } from 'node:child_process';
import { DEFAULT_POLICY } from '../lib/ship-policy';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { order, requirements, route, type Row } from '../lib/merge-queue/inventory';
import { Failure, GitHub, slug, type Pull, type Target } from '../lib/merge-queue/provider';
import { bounds, evidence, retro, type Evidence } from '../lib/merge-queue/retro';
import { prefixes } from '../lib/merge-queue/writer';
import type { TrainRecord } from '../crew/lib/ship-queue-train-record';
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
  const train = { nonce: 't1', merged: [], base: { ref: 'main', sha: A }, held: [], state: 'green', slots: [{ pr: '8', head: B }] } as unknown as TrainRecord;
  expect(route(t, p, [train]).command).toBe('gstack-ship-queue train land --train t1 --pr 8');
  expect(route(t, { ...p, headRefOid: C }, [train]).command).toBeNull();
  expect(route({ ...t, pin: C }, p, [train]).command).toBeNull();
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
test('timelineItems aliases filteredCount on initial and paginated queries while unfiltered items exist', async () => {
  const queries: string[] = [];
  const api = new GitHub('example/app', args => {
    const q = args.find(a => a.startsWith('query=')) ?? '';
    queries.push(q);
    const isFollowUp = q.includes('pullRequest(number:$pr)');
    const items = Array.from({ length: 12 }, (_, i) => ({ __typename: 'LabeledEvent', id: `t${i}`, createdAt: '2025-04-01T00:00:00Z', label: { name: `l${i}` } }));
    const hasAlias = q.includes('totalCount: filteredCount');
    const tl = isFollowUp
      ? { totalCount: hasAlias ? 12 : 25, pageInfo: { hasNextPage: false, endCursor: null }, nodes: items.slice(10) }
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
  const out: Pull[] = [];
  api.list('main', false, out);
  expect(out).toHaveLength(1);
  expect(out[0].timelineItems).toHaveLength(12);
  expect(queries).toHaveLength(2);
  expect(queries[0]).toContain('timelineItems(itemTypes:');
  expect(queries[0]).toContain('totalCount: filteredCount');
  expect(queries[0]).toContain('labels(first:10) { totalCount pageInfo');
  expect(queries[1]).toContain('timelineItems(itemTypes:');
  expect(queries[1]).toContain('totalCount: filteredCount');
  if (process.platform !== 'win32') {
    const f = fixture({ timelineMany: true });
    const res = await f.run('retro --since 2025-01-01 --until 2025-05-01 --handoff label:ready');
    expect(res.exit).toBe(0);
    expect(res.data.retro.flow.arrivals).toBe(1);
    expect(res.data.retro.missingStarts).toEqual([]);
  }
});

