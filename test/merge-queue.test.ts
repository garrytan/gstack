import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync, spawnSync as rawSpawnSync } from 'node:child_process';
import { DEFAULT_POLICY } from '../lib/ship-policy';
import { locate } from '../lib/approval-record';
import { GATE_SOURCE, gateDispositionDigest, gateDispositionRow } from '../lib/gate-dispositions';
import { orderReceipt, renderReceiptBlock } from '../lib/ship-receipt';
import { parse } from '../lib/merge-queue/cli';
import { drainPreview, evaluateChecks, inventory, order, prefixes, requirements, route, type Row } from '../lib/merge-queue/inventory';
import { Failure, GitHub, slug, type Check, type Pull, type Target } from '../lib/merge-queue/provider';
import { bounds, evidence, handoff, retro, type Evidence } from '../lib/merge-queue/retro';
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
    'if [ -f "' + root + '/ls-remote-fail" ] && [ "$1" = ls-remote ]; then exit 1; fi',
    'case ":$PATH:" in *:"' + root + '":*) PATH=$(printf "%s" "$PATH" | tr ":" "\n" | grep -vxF "' + root + '" | paste -sd: -) ;; esac',
    'export PATH',
    'exec "' + REAL_GIT + '" "$@"',
    '',
  ].join('\n'), { mode: 0o755 });
  const read = (name: string) => existsSync(join(root, name)) ? readFileSync(join(root, name), 'utf8') : '';
  const run = async (args = '', clone = 'one', json = true, envOverride: Record<string, string | undefined> = {}) => {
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
    const proc = Bun.spawn([cli, ...args.split(' ').filter(Boolean), ...(json ? ['--json'] : [])], {
      cwd: join(root, clone), stdout: 'pipe', stderr: 'pipe', timeout: 25000, env: spawnEnv,
    });
    const [stdout, stderr, exit] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    if (json && !stdout) throw new Error('Empty output: ' + stderr);
    return { exit, stderr, stdout, data: json ? JSON.parse(stdout) : null };
  };
  return { root, git, pin, update, run, read };
}

function pushTrainNote(f: ReturnType<typeof fixture>, record: Record<string, unknown>) {
  const blob = execFileSync(REAL_GIT, ['-C', 'two', 'hash-object', '-w', '--stdin'], {
    cwd: f.root, input: noteName(record as any), encoding: 'utf8', env: gitEnv(), timeout: 10_000,
  }).trim();
  execFileSync(REAL_GIT, ['-C', 'two', 'notes', `--ref=${NOTES_REF}`, 'add', '-f', '-m', JSON.stringify(record), blob], {
    cwd: f.root, encoding: 'utf8', env: gitEnv(), timeout: 10_000,
  });
  f.git('-C', 'two', 'push', '-q', 'origin', `${NOTES_REF}:${NOTES_REF}`);
  f.git('-C', 'one', 'fetch', '-q', 'origin', `+${NOTES_REF}:${NOTES_REMOTE_REF}`);
}

describe.skipIf(process.platform === 'win32')('registered merge queue command (read-only v1)', () => {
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
    const { data } = await f.run('drain --dry-run');
    expect(data.rows).toHaveLength(207);
    expect(data.preview.dryRun).toBe(true);
    expect(data.preview.effects).toBe('none');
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

  test('drain --dry-run and drain --depth-two work end-to-end without writes', async () => {
    const f = fixture({ n: 2 });
    const dry = await f.run('drain --dry-run');
    expect(dry.exit).toBe(0);
    expect(dry.data.preview).toMatchObject({
      dryRun: true,
      effects: 'none',
      serialOrder: [1, 2],
      unresolved: [],
    });
    expect(dry.data.preview.steps.map((s: { pr: number }) => s.pr)).toEqual([1, 2]);
    expect(f.read('calls')).not.toContain('mutation');

    f.update({ n: 2, depthTwo: true, draft: false });
    const d2 = await f.run('drain --dry-run --depth-two');
    expect(d2.exit).toBe(0);
    expect(d2.data.prefixes.proof).toHaveLength(2);
    expect(d2.data.prefixes.proof.map((p: { status: string }) => p.status)).toEqual(['observed', 'observed']);
    expect(d2.data.prefixes.stop).toBeNull();
  }, 30000);

  test('git shim does not recurse when git on PATH is a PATH-resolving wrapper', async () => {
    const f = fixture();
    const wrapDir = join(f.root, 'wrap');
    mkdirSync(wrapDir);
    writeFileSync(join(wrapDir, 'git'), '#!/bin/sh\nexec git "$@"\n', { mode: 0o755 });
    const result = await f.run('', 'one', true, { PATH: wrapDir + ':' + process.env.PATH });
    expect(result.exit).toBe(0);
    expect(result.data.landNow).toEqual([1]);
  }, 30000);

  test('inventory, drain, drain --dry-run, and retro leave provider, checkout and refs unchanged', async () => {
    const f = fixture(), refs = f.git('-C', 'one', 'show-ref');
    for (const cmd of ['', 'inventory', 'drain', 'drain --dry-run', 'retro --since 2024-01-01']) {
      const result = await f.run(cmd);
      expect(result.exit).toBe(0);
      if (cmd.startsWith('retro')) expect(result.data.retro.landedMinutes).toEqual({ n: 0, median: null, p90: null });
    }
    expect(f.git('-C', 'one', 'show-ref')).toBe(refs);
    expect(f.git('-C', 'one', 'status', '--porcelain')).toBe('');
    expect(f.git('--git-dir=origin', 'for-each-ref', 'refs/notes')).toBe('');
    expect(f.read('calls')).not.toContain('mutation');
  }, 30000);

  test('removed mutation subcommands and flags are rejected cleanly with zero side effects', async () => {
    const f = fixture();
    for (const cmd of [
      'drain --execute --confirm abc',
      'drain --land 1',
      'drain --enqueue 1',
      'drain --assign 1:alice',
      'drain --prepare 1',
      'drain --reconcile ' + 'a'.repeat(32),
      'drain acquire',
    ]) {
      const res = await f.run(cmd);
      expect(res.exit).toBe(3);
      expect(res.data.code).toBe('MQ_INCOMPLETE');
      expect(res.data.effects).toBe('none');
    }
    expect(f.git('--git-dir=origin', 'for-each-ref', 'refs/notes')).toBe('');
    expect(f.read('calls')).toBe('');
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
      ['host', 'MQ_HOST_UNSUPPORTED', 2],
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
    f.update({ drift: true, n: 105, draft: true });
    const drifted = await f.run();
    expect(drifted.exit).toBe(0);
    expect(drifted.data.coverage).toMatchObject({ complete: false, drifted: true, removed: [105] });
    expect(drifted.data.rows.find((r: Row) => r.pr === 105).state).toBe('unknown');
    expect(drifted.data.rows.find((r: Row) => r.pr === 105).reasons).toContain('membership_changed');
    expect(drifted.data.rows.find((r: Row) => r.pr === 1).state).toBe('draft');
    expect(drifted.data.confidence.level).toBe('degraded');
    f.update({ old: true });
    expect((await f.run('', 'one', false)).stderr).toContain('MQ_GH_VERSION');
  }, 30000);

  test('configured lander blocks missing ship receipt and cross-repo fails closed', async () => {
    const f = fixture();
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
    const report = (await f.run('drain --dry-run')).data;
    expect(report.rows[0].route).toBe('direct');
    expect(report.rows[0].reasons).toContain('ship_receipt');
    expect(report.landNow).toEqual([]);
    expect(report.preview.dryRun).toBe(true);
    f.update({ pin, repoName: 'other/app' });
    const foreign = (await f.run('--repo other/app')).data;
    expect(foreign.rows[0].reasons).toContain('ready_stale');
    expect(foreign.rows[0].reasons).not.toContain('ship_receipt');
    expect(f.git('--git-dir=origin', 'for-each-ref', 'refs/notes')).toBe('');
  }, 30000);

  test('read-only viewer marks items unknown/permission without failing command', async () => {
    const f = fixture({ permission: 'READ' });
    const res = await f.run('drain --dry-run');
    expect(res.exit).toBe(0);
    expect(res.data.landNow).toEqual([]);
    expect(res.data.rows[0].state).toBe('unknown');
    expect(res.data.rows[0].reasons).toContain('permission');
    expect(res.data.preview.serialOrder).toEqual([]);
  }, 30000);
});

describe('failing-first reproducers for #5437 Pass 2 read-only blockers', () => {
  test.skipIf(process.platform === 'win32')('inventory.ts:244 rejects local-only and divergent remote train notes; accepts synced remote train note', async () => {
    const f = fixture({ n: 1, noRequiredChecks: true, forceGatePass: true });
    f.git('-C', 'one', 'checkout', '-q', '-b', 'policy');
    mkdirSync(join(f.root, 'one', '.gstack'), { recursive: true });
    writeFileSync(join(f.root, 'one', '.gstack', 'ship-policy.json'), JSON.stringify({
      merge: 'train',
      min_gstack_version: '1.109.1.0',
      queue_mode: 'stamp-at-merge',
      train: {
        gate_workflow: 'evals.yml',
        free_workflow: 'free-tests.yml',
        full_gate_check: 'gstack/full-gate',
        record_artifact: 'gstack-train-record',
        max_size: 5,
        fill_hours: 1,
        screen_selection: 'gstack-paid',
        trial_reservation_usd: 1.5,
      },
    }));
    f.git('-C', 'one', 'add', '.gstack/ship-policy.json');
    f.git('-C', 'one', 'commit', '-qm', 'train policy');
    const pin = f.git('-C', 'one', 'rev-parse', 'HEAD');
    f.git('-C', 'one', 'update-ref', 'refs/remotes/origin/main', pin);
    f.git('-C', 'one', 'checkout', '-q', '-b', 'pr1');
    writeFileSync(join(f.root, 'one', 'README.md'), 'train change\n');
    f.git('-C', 'one', 'add', 'README.md');
    f.git('-C', 'one', 'commit', '-qm', 'pr1');
    const prHead = f.git('-C', 'one', 'rev-parse', 'HEAD');

    const repoKey = createHash('sha256').update('https://github.com/example/app').digest('hex').slice(0, 16);
    const localTrainDir = join(f.root, 'local', 'ship-queue', 'trains', 't-live');
    mkdirSync(localTrainDir, { recursive: true });
    const trainRec = {
      schema: 1,
      kind: 'train',
      nonce: 't-live',
      key: 'k',
      repo_key: repoKey,
      repo: 'example/app',
      base: { ref: 'main', sha: pin },
      policy: 'p',
      slots: [{ pr: '1', head: prHead, ready_at: '2026-01-01T00:00:00Z', screen: { choice: 'no-screen', policy: null, nonce: null, run: null, merge_sha: null } }],
      held: [],
      prefixes: [],
      head: prHead,
      tree: pin,
      branch: 'train/t-live',
      urgent: false,
      repair: false,
      state: 'green',
      free: null,
      attempts: [],
      merged: [],
      superseded_by: null,
      gated: [{ index: 1, ref: 'train-prefix/t-live/t1', commit: prHead, tree: pin, outcome: 'GREEN', red: [], detail: null }],
      verdict: { kind: 'green', landable: 1, culprit: null, at: '2026-01-01T00:00:00Z' },
      effects: [],
      error: null,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
    };
    writeFileSync(join(localTrainDir, 'train.json'), JSON.stringify(trainRec));
    f.update({ pin, n: 1, noRequiredChecks: true, forceGatePass: true, heads: { 1: prHead } });

    // Case 1: Local-only train note (remote has no refs/notes/gstack-trains at all) -> MUST be ignored!
    const localOnly = await f.run();
    expect(localOnly.exit).toBe(0);
    expect(localOnly.data.rows[0].route).toBe('train');
    expect(localOnly.data.rows[0].command).toBeNull();
    expect(localOnly.data.rows[0].reasons).toContain('route_unknown');
    expect(localOnly.data.landNow).toEqual([]);

    // Case 2: Remote refs/notes/gstack-trains exists and is fetched, but remote train note says state='stale' (divergent from local 'green') -> MUST be rejected!
    pushTrainNote(f, { ...trainRec, state: 'stale', verdict: { kind: 'incomplete', landable: 0, culprit: null, at: '2026-01-01T00:05:00Z' } });
    const diverged = await f.run();
    expect(diverged.exit).toBe(0);
    expect(diverged.data.rows[0].route).toBe('train');
    expect(diverged.data.rows[0].command).toBeNull();
    expect(diverged.data.rows[0].reasons).toContain('route_unknown');
    expect(diverged.data.landNow).toEqual([]);

    // Case 3: Remote train note matches local train record -> train land command is accepted!
    pushTrainNote(f, trainRec);
    const matched = await f.run();
    expect(matched.exit).toBe(0);
    expect(matched.data.rows[0].route).toBe('train');
    expect(matched.data.rows[0].command).toBe('gstack-ship-queue train land --train t-live --pr 1');
    expect(matched.data.rows[0].reasons).not.toContain('route_unknown');

    // Case 4: A second local train targeting PR 1 whose remote note diverges blocks PR 1 fail-closed!
    const otherDir = join(f.root, 'local', 'ship-queue', 'trains', 't-other');
    mkdirSync(otherDir, { recursive: true });
    const otherLocal = { ...trainRec, nonce: 't-other', branch: 'train/t-other', state: 'built', verdict: undefined };
    writeFileSync(join(otherDir, 'train.json'), JSON.stringify(otherLocal));
    pushTrainNote(f, { ...trainRec, nonce: 't-other', branch: 'train/t-other' });
    const competing = await f.run();
    expect(competing.exit).toBe(0);
    expect(competing.data.rows[0].command).toBeNull();
    expect(competing.data.rows[0].reasons).toContain('route_unknown');
  }, 45000);

  test.skipIf(process.platform === 'win32')('inventory.ts:170 requires remoteReady.base_sha === t.pin on stamp routes', async () => {
    const f = fixture({ n: 1, noRequiredChecks: true, forceGatePass: true });
    f.git('-C', 'one', 'checkout', '-q', '-b', 'policy');
    mkdirSync(join(f.root, 'one', '.gstack'), { recursive: true });
    writeFileSync(join(f.root, 'one', '.gstack', 'ship-policy.json'), JSON.stringify({
      merge: 'train',
      min_gstack_version: '1.109.1.0',
      queue_mode: 'stamp-at-merge',
      changelog_fragments: { dir: 'changes' },
    }));
    f.git('-C', 'one', 'add', '.gstack/ship-policy.json');
    f.git('-C', 'one', 'commit', '-qm', 'stamp policy');
    const pin = f.git('-C', 'one', 'rev-parse', 'HEAD');
    f.git('-C', 'one', 'update-ref', 'refs/remotes/origin/main', pin);
    f.git('-C', 'one', 'checkout', '-q', '-b', 'pr1');
    writeFileSync(join(f.root, 'one', 'README.md'), 'stamp change\n');
    f.git('-C', 'one', 'add', 'README.md');
    f.git('-C', 'one', 'commit', '-qm', 'pr1');
    const prHead = f.git('-C', 'one', 'rev-parse', 'HEAD');

    const repoKey = createHash('sha256').update('https://github.com/example/app').digest('hex').slice(0, 16);
    const readyDir = join(f.root, 'local', 'ship-queue', 'ready', repoKey);
    mkdirSync(readyDir, { recursive: true });
    const localReady = {
      schema: 1, kind: 'ready' as const, repo_key: repoKey, pr: '1', head: prHead, base_sha: pin,
      ready_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
    };
    writeFileSync(join(readyDir, `1-${prHead}.json`), JSON.stringify(localReady));
    f.update({ pin, n: 1, noRequiredChecks: true, forceGatePass: true, heads: { 1: prHead } });

    // Remote READY note has a stale base_sha (!== pin) while local READY file has base_sha === pin -> MUST be ready_stale!
    pushTrainNote(f, { ...localReady, base_sha: '0'.repeat(40) });
    const staleBase = await f.run();
    expect(staleBase.exit).toBe(0);
    expect(staleBase.data.rows[0].route).toBe('stamp');
    expect(staleBase.data.rows[0].reasons).toContain('ready_stale');
    expect(staleBase.data.landNow).toEqual([]);

    // Once remote READY note matches base_sha === pin -> ready_stale clears!
    pushTrainNote(f, localReady);
    const validBase = await f.run();
    expect(validBase.exit).toBe(0);
    expect(validBase.data.rows[0].route).toBe('stamp');
    expect(validBase.data.rows[0].reasons).not.toContain('ready_stale');
  }, 45000);

  test.skipIf(process.platform === 'win32')('inventory.ts:122 blocks queue_mismatch when classicQueueAvailable and PR reports isMergeQueueEnabled=false', async () => {
    const f = fixture({ n: 2, classicQueueMismatch: true });
    const res = await f.run();
    expect(res.exit).toBe(0);
    const r1 = res.data.rows.find((r: Row) => r.pr === 1);
    const r2 = res.data.rows.find((r: Row) => r.pr === 2);
    expect(r1.route).toBe('enqueue');
    expect(r1.reasons).not.toContain('queue_mismatch');
    expect(r2.reasons).toContain('queue_mismatch');
    expect(res.data.landNow).toEqual([1]);
  }, 30000);

  test('prefixes() keeps QUEUED and AWAITING_CHECKS entries pending even when !ev.pending, and stops on UNMERGEABLE or unknown state', () => {
    const mkPulls = (s1: string, s2: string) => [1, 2].map((number, i) => ({ number, headRefOid: String(i).repeat(40), mergeQueueEntry: {
      id: 'e' + number, state: i === 0 ? s1 : s2, position: number, baseCommit: { oid: i ? B : A },
      headCommit: { oid: i ? C : B, tree: { oid: C }, parents: { totalCount: 2, nodes: [{ oid: i ? B : A }, { oid: String(i).repeat(40) }] } },
    } })) as Pull[];
    const runPrefixes = (s1: string, s2: string) => {
      const pulls = mkPulls(s1, s2);
      const nodes = pulls.map(p => ({ ...p.mergeQueueEntry, pullRequest: { number: p.number } }));
      const api = {
        queue: () => ({ configuration: { mergingStrategy: 'ALLGREEN', maximumEntriesToBuild: 2 }, entries: { nodes } }),
        checks: () => [{ id: 'check', name: 'ci', state: 'SUCCESS', isRequired: true }],
      } as unknown as GitHub;
      return prefixes(api, target, pulls);
    };
    for (const st of ['AWAITING_CHECKS', 'QUEUED'] as const) {
      const res = runPrefixes(st, 'MERGEABLE');
      expect(res.proof).toHaveLength(2);
      expect(res.proof[0].status).toBe('pending');
      expect(res.proof[1].status).toBe('pending');
    }
    const locked = runPrefixes('LOCKED', 'MERGEABLE');
    expect(locked.proof.map(p => p.status)).toEqual(['observed', 'observed']);
    expect(runPrefixes('UNKNOWN_STATE', 'MERGEABLE').proof).toHaveLength(0);
  });

  test.skipIf(process.platform === 'win32')('blocks configured landers when security-class or approval-store owner gate dispositions are present even if ReadyReceipt omits them', async () => {
    const f = fixture({ n: 1, noRequiredChecks: true, forceGatePass: true });
    f.git('-C', 'one', 'checkout', '-q', '-b', 'policy');
    mkdirSync(join(f.root, 'one', '.gstack'), { recursive: true });
    writeFileSync(join(f.root, 'one', '.gstack', 'ship-policy.json'), JSON.stringify({
      merge: 'direct',
      min_gstack_version: '1.109.1.0',
      queue_mode: 'stamp-at-merge',
      changelog_fragments: { dir: 'changes' },
    }));
    f.git('-C', 'one', 'add', '.gstack/ship-policy.json');
    f.git('-C', 'one', 'commit', '-qm', 'direct policy');
    const pin = f.git('-C', 'one', 'rev-parse', 'HEAD');
    f.git('-C', 'one', 'update-ref', 'refs/remotes/origin/main', pin);
    f.git('-C', 'one', 'checkout', '-q', '-b', 'work1');
    writeFileSync(join(f.root, 'one', 'README.md'), 'direct change\n');
    f.git('-C', 'one', 'add', 'README.md');
    f.git('-C', 'one', 'commit', '-qm', 'pr1');
    const prHead = f.git('-C', 'one', 'rev-parse', 'HEAD');

    const repoKey = createHash('sha256').update('https://github.com/example/app').digest('hex').slice(0, 16);
    const readyDir = join(f.root, 'local', 'ship-queue', 'ready', repoKey);
    mkdirSync(readyDir, { recursive: true });
    const readyRec = {
      schema: 1, kind: 'ready' as const, repo_key: repoKey, pr: '1', head: prHead, base_sha: pin,
      ready_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
    };
    writeFileSync(join(readyDir, `1-${prHead}.json`), JSON.stringify(readyRec));
    pushTrainNote(f, readyRec);

    // Control: clean receipt, synced READY note, no gate dispositions -> eligible in landNow & drainPreview.steps
    const cleanBody = renderReceiptBlock(orderReceipt({ schema_version: 1, pr: 1, head: prHead, base: 'main' }));
    f.update({ pin, head: prHead, n: 1, noRequiredChecks: true, forceGatePass: true, heads: { 1: prHead }, bodies: { 1: cleanBody } });
    const clean = await f.run('drain --dry-run');
    expect(clean.exit).toBe(0);
    expect(clean.data.rows[0].reasons).toEqual([]);
    expect(clean.data.landNow).toEqual([1]);
    expect(clean.data.preview.steps.map((s: { pr: number }) => s.pr)).toEqual([1]);

    // Case 1: security-class gate disposition on bound ship receipt (omitted from ReadyReceipt.gate_dispositions per lib/gate-dispositions.ts)
    const secBody = renderReceiptBlock(orderReceipt({
      schema_version: 1, pr: 1, head: prHead, base: 'main',
      gate_dispositions: [{
        finding: 'redacted', gate_id: 'sec-gate-1', head: prHead, by: 'owner',
        reason: 'redacted', words: 'redacted', at: '2026-01-01T00:00:00Z', approval: 'a-123456789abc',
      }],
    }));
    f.update({ pin, head: prHead, n: 1, noRequiredChecks: true, forceGatePass: true, heads: { 1: prHead }, bodies: { 1: secBody } });
    const secRes = await f.run('drain --dry-run');
    expect(secRes.exit).toBe(0);
    expect(secRes.data.landNow).toEqual([]);
    expect(secRes.data.preview.steps).toEqual([]);
    expect(secRes.data.rows[0].state).toBe('unknown');
    expect(secRes.data.rows[0].reasons).toContain('gate_disposition');

    // Case 2: valid signed gate_disposition row in branch approval store with ReadyReceipt.gate_dispositions omitted (trainReady / security path)
    const { scope, ask } = gateDispositionRow('lib/auth.ts:12:security', 'g-99', prHead, 'owner waiver');
    const date = '2026-01-01', by = 'owner', words = 'approved waiver';
    const id = 'a-' + createHash('sha256').update([GATE_SOURCE, date, ask, words, by].join('\u0000')).digest('hex').slice(0, 12);
    const baseRow = {
      schema_version: 1 as const, id, date, ask, words, by, scope,
      pending: 'none', outcome: 'approved' as const, source: GATE_SOURCE,
      branch: 'work1', recorded_at: '2026-01-01T00:00:00Z',
    };
    const signedRow = { ...baseRow, digest: gateDispositionDigest(baseRow) };
    const loc = locate({
      cwd: join(f.root, 'one'),
      env: { ...process.env, PATH: f.root + ':' + (process.env.PATH ?? ''), GSTACK_STATE_ROOT: join(f.root, 'local'), GSTACK_APPROVALS_DIR: join(f.root, 'approvals') },
      branch: 'work1',
    });
    if ('code' in loc || !loc.mirror) throw new Error('expected approval mirror location');
    mkdirSync(join(loc.mirror, '..'), { recursive: true });
    writeFileSync(loc.mirror, JSON.stringify(signedRow) + '\n');
    f.update({ pin, head: prHead, n: 1, noRequiredChecks: true, forceGatePass: true, heads: { 1: prHead }, bodies: { 1: cleanBody } });
    const storeRes = await f.run('drain --dry-run', 'one', true, { GSTACK_APPROVALS_DIR: join(f.root, 'approvals') });
    expect(storeRes.exit).toBe(0);
    expect(storeRes.data.landNow).toEqual([]);
    expect(storeRes.data.preview.steps).toEqual([]);
    expect(storeRes.data.rows[0].state).toBe('unknown');
    expect(storeRes.data.rows[0].reasons).toContain('gate_disposition');
  }, 45000);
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

test('declared landers never fall through; enqueue points to head-pinned gh pr merge; train admission requires exact slot', () => {
  const p = { number: 8, headRefOid: B, isMergeQueueEnabled: false } as Pull;
  expect(route(target, p).command).toBe('/land-and-deploy');
  expect(route(target, { ...p, isMergeQueueEnabled: true }).command).toBe(`gh pr merge 8 --repo example/app --match-head-commit ${B}`);
  const stamp = { ...target, policy: { ...DEFAULT_POLICY, changelog_fragments: { dir: 'changes' } } };
  expect(route(stamp, p).command).toBe('gstack-ship-queue land --pr 8');
  expect(route({ ...stamp, policy: { ...stamp.policy, merge: 'direct' } }, p).command).toBe('gstack-ship-queue land --pr 8 --pin ' + B);
  const t = { ...target, policy: { ...DEFAULT_POLICY, train: {} } } as Target;
  const train = { nonce: 't1', merged: [], base: { ref: 'main', sha: A }, held: [], state: 'green', gated: true,
    verdict: { kind: 'green', landable: 1 }, slots: [{ pr: '8', head: B }] } as unknown as TrainRecord;
  expect(route(t, p, [train]).command).toBe('gstack-ship-queue train land --train t1 --pr 8');
  expect(route(t, { ...p, headRefOid: C }, [train]).command).toBeNull();
  expect(route({ ...t, pin: C }, p, [train]).command).toBeNull();
  const plainTrain = { nonce: 't2', merged: [], base: { ref: 'main', sha: A }, held: [], state: 'green', slots: [{ pr: '8', head: B }] } as unknown as TrainRecord;
  expect(route(t, p, [plainTrain]).command).toBeNull();
  for (const state of ['stale', 'superseded', 'merged', 'red-on-main', 'free-red'] as const) {
    expect(route(t, p, [{ ...train, state } as TrainRecord]).command).toBeNull();
  }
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

test('ranking is stable, unlocks first and isolates cycles; drainPreview binds layers and serial steps', () => {
  const rows = [1, 2, 3, 4, 5].map(pr => ({
    pr, head: A, owner: 'dev', route: 'land-and-deploy', command: '/land-and-deploy',
    state: pr <= 2 ? 'eligible' : 'dependency',
    reasons: pr <= 2 ? [] : ['dependency'], depends: [[], [], [2], [5], [4]][pr - 1],
  })) as Row[];
  const ord = order(rows, []);
  expect(ord.landNow).toEqual([2, 1]);
  expect(order([...rows].reverse(), []).landNow).toEqual([2, 1]);
  expect(ord.unsorted).toEqual([4, 5]);
  const prev = drainPreview(target, 'keeper', ord);
  expect(prev.dryRun).toBe(true);
  expect(prev.effects).toBe('none');
  expect(prev.serialOrder).toEqual([2, 1]);
  expect(prev.unresolved).toEqual([4, 5]);
  expect(prev.steps.map(s => s.pr)).toEqual([2, 1]);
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

describe('regression coverage from prior review rounds', () => {
  test('cursor-relative filteredCount aliases and paginates >10 timelineItems and rejects mid-pagination drift', async () => {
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
          isInMergeQueue: false, isMergeQueueEnabled: false, autoMergeRequest: null, mergeQueueEntry: null, stackEntry: null,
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

  test.skipIf(process.platform === 'win32')('configured lander never calls bindShippedReceipt on unfetched PR heads', async () => {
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

  test('same-second ReopenedEvent and handoff does not double-count arrivals and reopens', () => {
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

  test.skipIf(process.platform === 'win32')('REST 429 and 401 inside api.gate() fail fast; PR body text never triggers false MQ_RATE_LIMIT', async () => {
    const f = fixture({ n: 3, gateRateLimit: true });
    const rl = await f.run();
    expect(rl.exit).toBe(3);
    expect(rl.data.code).toBe('MQ_RATE_LIMIT');
    expect(rl.data.retry).toBe(0);
    expect(f.read('calls').split('\n').filter(l => l.includes('"pr","view"')).length).toBe(1);

    const fAuth = fixture({ n: 2, gateAuthFail: true });
    const au = await fAuth.run();
    expect(au.exit).toBe(2);
    expect(au.data.code).toBe('MQ_GH_AUTH');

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

  test.skipIf(process.platform === 'win32')('enqueue route rejects NO_CHECKS and non-required-only checks in inventory', async () => {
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

  test.skipIf(process.platform === 'win32')('activeFreeze holds configured-lander PRs and stamp-at-merge without lander reports route unknown', async () => {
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

    writeFileSync(join(f.root, 'one', '.gstack', 'ship-policy.json'), JSON.stringify({
      min_gstack_version: '1.109.1.0', queue_mode: 'stamp-at-merge',
    }));
    f.git('-C', 'one', 'add', '.gstack/ship-policy.json');
    f.git('-C', 'one', 'commit', '-qm', 'stamp-at-merge only');
    const pin2 = f.git('-C', 'one', 'rev-parse', 'HEAD');
    f.git('-C', 'one', 'update-ref', 'refs/remotes/origin/main', pin2);
    f.update({ pin: pin2, n: 1, draft: true });
    const unknownRoute = await f.run();
    expect(unknownRoute.exit).toBe(0);
    expect(unknownRoute.data.rows[0].route).toBe('unknown');
    expect(unknownRoute.data.rows[0].reasons).toContain('route_unknown');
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
    const evSkip = evaluateChecks(req, [
      { id: '1', name: 'plain-title', isRequired: true, status: 'COMPLETED', conclusion: 'SKIPPED', link: '' },
      { id: '2', name: 'free-tests (ubuntu)', isRequired: true, status: 'COMPLETED', conclusion: 'SUCCESS', link: '' },
    ]);
    expect(evSkip.failed?.name).toBe('plain-title');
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

  test('parse() accepts read-only options and rejects removed mutation flags and bad combinations', () => {
    expect(parse(['inventory'])).toMatchObject({ cmd: 'inventory' });
    expect(parse(['drain', '--dry-run', '--depth-two'])).toMatchObject({ cmd: 'drain', 'dry-run': true, 'depth-two': true });
    expect(parse(['retro', '--since', '2025-01-01'])).toMatchObject({ cmd: 'retro', since: '2025-01-01' });
    for (const argv of [
      ['inventory', '--events', ''],
      ['inventory', '--handoff', ''],
      ['inventory', '--repo', ''],
      ['inventory', '--base', ''],
      ['inventory', '--events', 'a.json', '--handoff', 'events:b.json'],
      ['inventory', '--dry-run'],
      ['inventory', '--depth-two'],
      ['retro', '--dry-run'],
      ['drain', '--since', '2025-01-01'],
      ['drain', 'acquire'],
      ['drain', '--execute'],
      ['drain', '--confirm', 'abc'],
      ['drain', '--land', '1'],
      ['drain', '--enqueue', '1'],
      ['drain', '--assign', '1:alice'],
      ['drain', '--prepare', '1'],
      ['drain', '--reconcile', 'a'.repeat(32)],
      ['drain', '--op', 'a'.repeat(32)],
      ['drain', '--abort'],
    ]) {
      expect(() => parse(argv)).toThrow(Failure);
    }
  });

  test('inventory() resolves --events depends (matching, stale, landed/unlanded external) and stackEntry parent', async () => {
    const mkPull = (n: number, extras: Partial<Pull> = {}): Pull => ({
      number: n, id: `p${n}`, headRefOid: A, headRefName: `b${n}`, headRepository: { nameWithOwner: 'example/app' },
      baseRefName: 'main', state: 'OPEN', updatedAt: '2025-04-02T00:00:00Z', mergedAt: null, mergeCommit: null,
      url: `https://github.com/example/app/pull/${n}`, createdAt: '2025-04-01T00:00:00Z', author: { login: 'dev' },
      body: '', isDraft: false, isCrossRepository: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
      reviewDecision: 'APPROVED', isInMergeQueue: false, isMergeQueueEnabled: false,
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

  test.skipIf(process.platform === 'win32')('classic branch protection merge queue works in inventory; unprotected fails closed', async () => {
    const f = fixture({ classicQueue: true });
    const inv = await f.run();
    expect(inv.exit).toBe(0);
    expect(inv.data.landNow).toEqual([1]);
    expect(inv.data.rows[0].route).toBe('enqueue');
    expect(inv.data.rows[0].command).toBe(`gh pr merge 1 --repo example/app --match-head-commit ${f.pin}`);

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
    const unpushed = await f.run();
    expect(unpushed.exit).toBe(0);
    expect(unpushed.data.rows[0].reasons).toContain('ready_stale');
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
    f.git('-C', 'one', 'fetch', '-q', 'origin', `+${NOTES_REF}:${NOTES_REMOTE_REF}`);
    const synced = await f.run();
    expect(synced.exit).toBe(0);
    expect(synced.data.rows[0].reasons).not.toContain('ready_stale');
    const freezeRec = { schema: 1, kind: 'freeze' as const, repo_key: repoKey, train: 't1', merged: [], unmerged: [],
      main: { sha: pin, tree: pin }, reason: 'remote freeze', backstop: null, repair: null,
      created_at: '2026-01-01T00:00:00Z', cleared_at: null, cleared_by: null, updated_at: '2026-01-01T00:00:00Z' };
    pushTrainNote(f, freezeRec);
    const frozenRemote = await f.run();
    expect(frozenRemote.exit).toBe(0);
    expect(frozenRemote.data.rows[0].state).toBe('hold');
    expect(frozenRemote.data.rows[0].reasons).toContain('hold');
  }, 45000);
});
