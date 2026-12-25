import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync, spawnSync as rawSpawnSync } from 'node:child_process';
import { DEFAULT_POLICY } from '../lib/ship-policy';
import { buildRow, locate } from '../lib/approval-record';
import { GATE_SOURCE, gateDispositionDigest, gateDispositionRow, recordGateDisposition } from '../lib/gate-dispositions';
import { orderReceipt, renderReceiptBlock } from '../lib/ship-receipt';
import { parse } from '../lib/merge-queue/cli';
import { evaluateCheckSuites, latestChecks, supersededDroppedChecks } from '../lib/merge-queue/check-suites';
import { drainPreview, evaluateChecks, inventory, order, prefixes, requirements, resolveAuthority, route, type Row } from '../lib/merge-queue/inventory';
import { noteBlobSha, readyHandoffEventsAsync, repoKeysFor, resolveNotesSource } from '../lib/merge-queue/notes';
import { Failure, GitHub, gitRaw, mapConcurrent, runConcurrentPair, slug, type Check, type Pull, type Target } from '../lib/merge-queue/provider';
import { verifyUnfetchedReceiptDepth } from '../lib/merge-queue/provider-helpers';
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

describe('merge-queue Capy regressions: GitHub App auth, superseded checks, cross-machine READY, retro depth, and 214+ PR scale/drift', () => {
  function fixture(initial: Record<string, unknown> = {}) {
    const root = mkdtempSync(join(tmpdir(), 'mq-capy-'));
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
    const ghSrc = readFileSync(join(import.meta.dir, 'fixtures/merge-queue/gh.cjs'), 'utf8')
      .replace("viewerPermission: state.permission || 'WRITE'", "viewerPermission: 'permission' in state ? state.permission : 'WRITE'")
      .replace("if (path !== 'graphql') fail('unexpected read');", "if (path === 'user' || path === 'repos/example/app' || path.includes('/collaborators/')) fail('HTTP 403');\nif (path !== 'graphql') fail('unexpected read');");
    writeFileSync(join(root, 'gh'), ghSrc, { mode: 0o755 });
    writeFileSync(join(root, 'git'), [
      '#!/bin/sh',
      'if [ "$1" = remote ] && [ "$2" = get-url ]; then echo https://github.com/example/app.git; exit 0; fi',
      'if [ "$1" = config ] && [ "$2" = --get ] && [ "$3" = remote.origin.url ]; then echo https://github.com/example/app.git; exit 0; fi',
      'case ":$PATH:" in *:"' + root + '":*) PATH=$(printf "%s" "$PATH" | tr ":" "\n" | grep -vxF "' + root + '" | paste -sd: -) ;; esac',
      'export PATH',
      'exec "' + REAL_GIT + '" "$@"',
      '',
    ].join('\n'), { mode: 0o755 });
    const read = (name: string) => existsSync(join(root, name)) ? readFileSync(join(root, name), 'utf8') : '';
    const run = async (args = '', clone = 'one', json = true, stateRoot = join(root, 'local-' + clone)) => {
      const spawnEnv = gitEnv({
        PATH: root + ':' + (process.env.PATH ?? ''),
        HOME: join(root, 'home-' + clone),
        MQ_FIXTURE: root,
        GSTACK_STATE_ROOT: stateRoot,
        GIT_ALLOW_PROTOCOL: 'file',
        GH_CONFIG_DIR: join(root, 'gh-config'),
      });
      const proc = Bun.spawn([cli, ...args.split(' ').filter(Boolean), ...(json ? ['--json'] : [])], {
        cwd: join(root, clone), stdout: 'pipe', stderr: 'pipe', timeout: 25000, env: spawnEnv,
      });
      const [stdout, stderr, exit] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      if (json && !stdout) throw new Error('Empty output: ' + stderr);
      return { exit, stderr, stdout, data: json ? JSON.parse(stdout) : null };
    };
    return { root, git, pin, update, run, read };
  }

  function pushTrainNote(f: ReturnType<typeof fixture>, record: Record<string, unknown>, fromClone = 'one') {
    const blob = execFileSync(REAL_GIT, ['-C', fromClone, 'hash-object', '-w', '--stdin'], {
      cwd: f.root, input: noteName(record as any), encoding: 'utf8', env: gitEnv(), timeout: 10_000,
    }).trim();
    execFileSync(REAL_GIT, ['-C', fromClone, 'notes', `--ref=${NOTES_REF}`, 'add', '-f', '-m', JSON.stringify(record), blob], {
      cwd: f.root, encoding: 'utf8', env: gitEnv(), timeout: 10_000,
    });
    f.git('-C', fromClone, 'push', '-q', 'origin', `${NOTES_REF}:${NOTES_REF}`);
  }

  function mkPull(n: number, extras: Partial<Pull> = {}): Pull {
    return {
      number: n, id: `p${n}`, headRefOid: A, headRefName: `work${n}`,
      headRepository: { nameWithOwner: 'example/app' }, baseRefName: 'main', state: 'OPEN',
      updatedAt: '2025-04-02T00:00:00Z', mergedAt: null, mergeCommit: null,
      url: `https://github.com/example/app/pull/${n}`, createdAt: '2025-04-01T00:00:00Z',
      author: { login: 'dev' }, body: '', isDraft: false, isCrossRepository: false,
      mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: 'APPROVED',
      isInMergeQueue: false, isMergeQueueEnabled: false, autoMergeRequest: null,
      mergeQueueEntry: null, stackEntry: null, timelineItems: [], labels: [],
      assignees: [], reviewRequests: [], latestOpinionatedReviews: [],
      ...extras,
    };
  }

  test('Defect 1: GitHub App null viewerPermission classifies verified vs insufficient vs unknown and never grants on unknown', async () => {
    const mkApi = (
      viewerPermission: string | null,
      restPerms: Record<string, boolean> | null,
      userResp?: { login: string; type: string } | null,
      collabResp?: Record<string, unknown> | null,
    ) => new GitHub('example/app', args => {
      if (args[0] === 'api' && args[1] === 'graphql') {
        return {
          status: 0, stderr: '',
          stdout: JSON.stringify({
            data: {
              viewer: { login: 'capy-ai[bot]' },
              repository: { nameWithOwner: 'example/app', viewerPermission, defaultBranchRef: { name: 'main' } },
            },
          }),
        };
      }
      if (args[0] === 'api' && args[1] === 'repos/example/app') {
        if (!restPerms) return { status: 1, stdout: '', stderr: 'HTTP 403' };
        return { status: 0, stderr: '', stdout: JSON.stringify({ full_name: 'example/app', permissions: restPerms }) };
      }
      if (args[0] === 'api' && args[1] === 'user') {
        if (!userResp) return { status: 1, stdout: '', stderr: 'HTTP 403' };
        return { status: 0, stderr: '', stdout: JSON.stringify(userResp) };
      }
      if (args[0] === 'api' && args[1].startsWith('repos/example/app/collaborators/')) {
        if (!collabResp) return { status: 1, stdout: '', stderr: 'HTTP 403' };
        return { status: 0, stderr: '', stdout: JSON.stringify(collabResp) };
      }
      return { status: 1, stdout: '', stderr: 'HTTP 404' };
    });

    // 1. Verified via REST repository permissions
    const verifiedRest = mkApi(null, { admin: false, maintain: false, push: true, triage: true, pull: true }).identity();
    expect(verifiedRest.authority).toBe('verified');
    expect(verifiedRest.permission).toBe('WRITE');

    // 2. Verified via Capy linked user + collaborator permission when REST repo perms are all-false (installation token shape)
    const verifiedCollab = mkApi(
      null,
      { admin: false, maintain: false, push: false, triage: false, pull: false },
      { login: 'maintainer1', type: 'User' },
      { permission: 'admin', role_name: 'admin', user: { login: 'maintainer1' } },
    ).identity();
    expect(verifiedCollab.authority).toBe('verified');
    expect(verifiedCollab.permission).toBe('ADMIN');
    expect(verifiedCollab.authenticatedUser).toBe('maintainer1');

    // 3. Insufficient via linked user with read-only permission
    const insufficientCollab = mkApi(
      null,
      { admin: false, maintain: false, push: false, triage: false, pull: false },
      { login: 'reader1', type: 'User' },
      { permission: 'read', role_name: 'read', user: { login: 'reader1' } },
    ).identity();
    expect(insufficientCollab.authority).toBe('insufficient');
    expect(insufficientCollab.permission).toBe('READ');

    // 4. Pure GitHub App token with no positive evidence -> unknown (NEVER grants!)
    const unknown = mkApi(null, { admin: false, maintain: false, push: false, triage: false, pull: false }, null, null).identity();
    expect(unknown.authority).toBe('unknown');
    expect(unknown.permission).toBeNull();

    // 5. Explicit GraphQL READ -> insufficient
    const insufficient = mkApi('READ', null).identity();
    expect(insufficient.authority).toBe('insufficient');

    // 6. Verify inventory blocks with distinct permission_unknown when authority is unknown and exposes unknown stateCounts
    const pulls = [mkPull(1)];
    const fakeApi = {
      checks: () => [{ id: 'c1', name: 'ci', isRequired: true, status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2025-04-01T00:05:00Z', link: '' }],
      gate: async () => ({ verdict: 'PASS' }),
      list: (_b: string, _h: boolean, out: Pull[]) => { out.push(...pulls); },
    } as unknown as GitHub;
    const unkInv = await inventory(fakeApi, target, pulls, unknown, [], undefined, Date.parse('2025-04-03T00:00:00Z'));
    expect(unkInv.landNow).toEqual([]);
    expect(unkInv.rows[0].state).toBe('unknown');
    expect(unkInv.rows[0].reasons).toContain('permission_unknown');
    expect(unkInv.stateCounts.unknown).toBe(1);

    // 7. viewerCanPush: false overrides even verified permission
    const deniedPushTarget = { ...target, access: { ...target.access, update: { requiredApprovingReviewCount: 0, requiredStatusCheckContexts: [], requiresCodeOwnerReviews: false, viewerCanPush: false } } } as unknown as Target;
    expect(resolveAuthority(verifiedRest, deniedPushTarget).authority).toBe('insufficient');
  });

  test('Defect 2: evaluateChecks uses newest run per (name, provider); superseded cancellation cannot poison success while real failures still block', () => {
    const req = requirements(target);
    // Superseded CANCELLED run followed by newer SUCCESS from same app -> PASS
    const supersededChecks: Check[] = [
      {
        id: 'cr-old', databaseId: 100, name: 'Plain title', isRequired: true, status: 'COMPLETED', conclusion: 'CANCELLED',
        startedAt: '2026-12-15T21:50:40Z', completedAt: '2026-12-15T21:50:59Z', link: 'https://ci/old',
        checkSuite: { app: { slug: 'github-actions', id: 'APP1' } },
      },
      {
        id: 'cr-new', databaseId: 200, name: 'Plain title', isRequired: true, status: 'COMPLETED', conclusion: 'SUCCESS',
        startedAt: '2026-12-15T21:51:10Z', completedAt: '2026-12-15T21:51:24Z', link: 'https://ci/new',
        checkSuite: { app: { slug: 'github-actions', id: 'APP1' } },
      },
    ];
    const evSuperseded = evaluateChecks(req, supersededChecks);
    expect(evSuperseded.failed).toBeUndefined();
    expect(evSuperseded.pending).toBeUndefined();
    expect(evSuperseded.missing).toEqual([]);

    // Negative control 1: newer FAILURE after older SUCCESS must still fail
    const newerFailure: Check[] = [
      {
        id: 'cr-1', databaseId: 100, name: 'Plain title', isRequired: true, status: 'COMPLETED', conclusion: 'SUCCESS',
        startedAt: '2026-12-15T21:50:40Z', completedAt: '2026-12-15T21:50:59Z', link: 'https://ci/1',
        checkSuite: { app: { slug: 'github-actions', id: 'APP1' } },
      },
      {
        id: 'cr-2', databaseId: 200, name: 'Plain title', isRequired: true, status: 'COMPLETED', conclusion: 'FAILURE',
        startedAt: '2026-12-15T21:51:10Z', completedAt: '2026-12-15T21:51:24Z', link: 'https://ci/2',
        checkSuite: { app: { slug: 'github-actions', id: 'APP1' } },
      },
    ];
    expect(evaluateChecks(req, newerFailure).failed?.name).toBe('Plain title');

    // Negative control 2: different provider failing same check name must still fail
    const diffProvider: Check[] = [
      {
        id: 'cr-a', databaseId: 100, name: 'build', isRequired: true, status: 'COMPLETED', conclusion: 'FAILURE',
        startedAt: '2026-12-15T21:50:40Z', completedAt: '2026-12-15T21:50:59Z', link: 'https://ci/a',
        checkSuite: { app: { slug: 'external-ci', id: 'APP2' } },
      },
      {
        id: 'cr-b', databaseId: 200, name: 'build', isRequired: true, status: 'COMPLETED', conclusion: 'SUCCESS',
        startedAt: '2026-12-15T21:51:10Z', completedAt: '2026-12-15T21:51:24Z', link: 'https://ci/b',
        checkSuite: { app: { slug: 'github-actions', id: 'APP1' } },
      },
    ];
    expect(evaluateChecks(req, diffProvider).failed?.name).toBe('build');

    // Negative control 3: in-progress rerun after older SUCCESS must report pending
    const rerunPending: Check[] = [
      {
        id: 'cr-done', databaseId: 100, name: 'tests', isRequired: true, status: 'COMPLETED', conclusion: 'SUCCESS',
        startedAt: '2026-12-15T21:50:40Z', completedAt: '2026-12-15T21:50:59Z', link: 'https://ci/done',
        checkSuite: { app: { slug: 'github-actions', id: 'APP1' } },
      },
      {
        id: 'cr-run', databaseId: 200, name: 'tests', isRequired: true, status: 'IN_PROGRESS', conclusion: undefined,
        startedAt: '2026-12-15T21:51:10Z', link: 'https://ci/run',
        checkSuite: { app: { slug: 'github-actions', id: 'APP1' } },
      },
    ];
    expect(evaluateChecks(req, rerunPending).pending?.name).toBe('tests');

    // Negative control 4: untimestamped completed checks fail closed (cannot collapse)
    const noTimestamps: Check[] = [
      { id: 'c1', name: 'lint', isRequired: true, status: 'COMPLETED', conclusion: 'FAILURE', link: '' },
      { id: 'c2', name: 'lint', isRequired: true, status: 'COMPLETED', conclusion: 'SUCCESS', link: '' },
    ];
    expect(evaluateChecks(req, noTimestamps).failed?.name).toBe('lint');
  });

  test.skipIf(process.platform === 'win32')('Defect 3: cross-machine operator verifies synced remote READY without local READY file or locally fetched PR head, and rejects stale/mismatched notes', async () => {
    const f = fixture({ n: 1, noRequiredChecks: true, forceGatePass: true });
    f.git('-C', 'one', 'checkout', '-q', '-b', 'policy');
    mkdirSync(join(f.root, 'one', '.gstack'), { recursive: true });
    writeFileSync(join(f.root, 'one', '.gstack', 'ship-policy.json'), JSON.stringify({
      merge: 'direct', min_gstack_version: '1.109.1.0', queue_mode: 'stamp-at-merge', changelog_fragments: { dir: 'changes' },
    }));
    f.git('-C', 'one', 'add', '.gstack/ship-policy.json');
    f.git('-C', 'one', 'commit', '-qm', 'base policy');
    f.git('-C', 'one', 'push', '-q', 'origin', 'HEAD:main');
    const pin = f.git('-C', 'one', 'rev-parse', 'HEAD');
    f.git('-C', 'one', 'update-ref', 'refs/remotes/origin/main', pin);
    f.git('-C', 'two', 'fetch', '-q', 'origin', 'main');

    // Create PR head commit ONLY in clone 'one' (never pushed to origin, never fetched into clone 'two')
    f.git('-C', 'one', 'checkout', '-q', '-b', 'pr1');
    writeFileSync(join(f.root, 'one', 'README.md'), 'cross-machine ready\n');
    f.git('-C', 'one', 'add', 'README.md');
    f.git('-C', 'one', 'commit', '-qm', 'pr1');
    const prHead = f.git('-C', 'one', 'rev-parse', 'HEAD');

    const repoKey = createHash('sha256').update('https://github.com/example/app').digest('hex').slice(0, 16);
    const readyRec = {
      schema: 1, kind: 'ready' as const, repo_key: repoKey, pr: '1', head: prHead, base_sha: pin,
      ready_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
    };
    pushTrainNote(f, readyRec, 'one');
    f.git('-C', 'two', 'fetch', '-q', 'origin', `+${NOTES_REF}:${NOTES_REMOTE_REF}`);

    const cleanBody = renderReceiptBlock(orderReceipt({ schema_version: 1, pr: 1, head: prHead, base: 'main' }));
    f.update({ pin, head: prHead, n: 1, noRequiredChecks: true, forceGatePass: true, heads: { 1: prHead }, bodies: { 1: cleanBody } });

    const res = await f.run('drain --dry-run', 'two');
    expect(res.exit).toBe(0);
    expect(res.data.rows[0].reasons).not.toContain('ready_stale');
    expect(res.data.rows[0].reasons).not.toContain('head_unfetched');
    expect(res.data.landNow).toEqual([1]);

    // Negative control: mismatched head in READY note must be rejected fail-closed
    const staleRec = { ...readyRec, head: B };
    // Overwrite note at PR 1's real head key with mismatched head payload
    const blob = execFileSync(REAL_GIT, ['-C', 'one', 'hash-object', '-w', '--stdin'], {
      cwd: f.root, input: noteName(readyRec as any), encoding: 'utf8', env: gitEnv(), timeout: 10_000,
    }).trim();
    execFileSync(REAL_GIT, ['-C', 'one', 'notes', `--ref=${NOTES_REF}`, 'add', '-f', '-m', JSON.stringify(staleRec), blob], {
      cwd: f.root, encoding: 'utf8', env: gitEnv(), timeout: 10_000,
    });
    f.git('-C', 'one', 'push', '-q', 'origin', `${NOTES_REF}:${NOTES_REF}`);
    f.git('-C', 'two', 'fetch', '-q', 'origin', `+${NOTES_REF}:${NOTES_REMOTE_REF}`);
    const bad = await f.run('drain --dry-run', 'two');
    expect(bad.exit).toBe(0);
    expect(bad.data.rows[0].reasons).toContain('ready_stale');
    expect(bad.data.landNow).toEqual([]);
  }, 45000);

  test.skipIf(process.platform === 'win32')('Defect 4: retro extracts real READY note handoff timestamps end-to-end, chooses earliest across heads, reports N/M coverage, and never invents waits', async () => {
    expect(() => parse(['retro', '--since', '2025-01-01', '--handoff', 'notes'])).not.toThrow();

    // Unit check: 0/3 missing starts reports 0% usable coverage and never invents from createdAt
    const emptyPulls = [1, 2, 3].map(n => ({
      number: n, createdAt: '2025-01-01T00:00:00Z', mergedAt: '2025-01-02T00:00:00Z',
      mergeCommit: { oid: A }, state: 'MERGED', url: `https://github.com/example/app/pull/${n}`, timelineItems: [],
    })) as unknown as Pull[];
    const r0 = retro(emptyPulls, [Date.parse('2025-01-01T00:00:00Z'), Date.parse('2025-01-03T00:00:00Z')], undefined, [], Date.parse('2025-01-03T00:00:00Z'), () => true);
    expect(r0.missingStarts).toEqual([1, 2, 3]);
    expect(r0.landedMinutes).toEqual({ n: 0, median: null, p90: null });
    expect(r0.timingCoverage).toEqual({
      total: 3, knownStarts: 0, measured: 0, missingStarts: 3, missingEnds: 0,
      startCoverage: '0/3', usableCoverage: '0/3', usablePct: 0,
    });

    // End-to-end CLI check: 3 merged PRs in window (merged at 2025-04-02T00:00:00Z):
    // PR 1 has two READY notes (earliest 2025-04-01T23:00:00Z -> 60m wait, later 2025-04-01T23:30:00Z -> ignored because earliest wins)
    // PR 2 has one READY note (2025-04-01T22:00:00Z -> 120m wait)
    // PR 3 has NO READY note -> must stay in missingStarts (NEVER invented from createdAt!)
    const f = fixture({ n: 3, merged: true });
    const repoKey = createHash('sha256').update('https://github.com/example/app').digest('hex').slice(0, 16);
    pushTrainNote(f, {
      schema: 1, kind: 'ready', repo_key: repoKey, pr: '1', head: B, base_sha: f.pin,
      ready_at: '2025-04-01T23:00:00Z', updated_at: '2025-04-01T23:00:00Z',
    }, 'one');
    pushTrainNote(f, {
      schema: 1, kind: 'ready', repo_key: repoKey, pr: '1', head: f.pin, base_sha: f.pin,
      ready_at: '2025-04-01T23:30:00Z', updated_at: '2025-04-01T23:30:00Z',
    }, 'one');
    pushTrainNote(f, {
      schema: 1, kind: 'ready', repo_key: repoKey, pr: '2', head: f.pin, base_sha: f.pin,
      ready_at: '2025-04-01T22:00:00Z', updated_at: '2025-04-01T22:00:00Z',
    }, 'one');
    f.git('-C', 'one', 'fetch', '-q', 'origin', `+${NOTES_REF}:${NOTES_REMOTE_REF}`);

    // Bare retro without --handoff must keep starts unknown (0/3) and never silently read an undeclared source
    const bareRes = await f.run('retro --since 2025-04-01 --until 2025-04-03', 'one', true);
    expect(bareRes.exit).toBe(0);
    expect(bareRes.data.retro.source).toBe('unknown');
    expect(bareRes.data.retro.timingCoverage.startCoverage).toBe('0/3');

    const jsonRes = await f.run('retro --since 2025-04-01 --until 2025-04-03 --handoff notes', 'one', true);
    expect(jsonRes.exit).toBe(0);
    expect(jsonRes.data.retro.source).toBe('notes:gstack-trains');
    expect(jsonRes.data.retro.missingStarts).toEqual([3]);
    expect(jsonRes.data.retro.landedMinutes).toEqual({ n: 2, median: 90, p90: 120 });
    expect(jsonRes.data.retro.timingCoverage).toEqual({
      total: 3, knownStarts: 2, measured: 2, missingStarts: 1, missingEnds: 0,
      startCoverage: '2/3', usableCoverage: '2/3', usablePct: 66.7,
    });

    const textRes = await f.run('retro --since 2025-04-01 --until 2025-04-03 --handoff notes', 'one', false);
    expect(textRes.exit).toBe(0);
    expect(textRes.stdout).toContain('Start-time coverage: 2/3 (1 missing starts)');
    expect(textRes.stdout).toContain('Usable timing coverage: 66.7% (2/3 measured');
  }, 45000);

  test('Defect 5: 214+ PR full-repo inventory batches check queries, tolerates unrelated mid-scan membership drift without wiping other PRs, separates completeness vs confidence, and reports metrics', async () => {
    // 1. CLI accepts optional --first-party and --author filters
    expect(parse(['inventory', '--first-party'])).toMatchObject({ cmd: 'inventory', 'first-party': true });
    expect(parse(['inventory', '--author', 'garrytan'])).toMatchObject({ cmd: 'inventory', author: 'garrytan' });

    // 2. Full 214-PR repo with 1 PR arriving mid-scan (#215) and 1 PR closing mid-scan (#214):
    //    - Must NOT throw MQ_INCOMPLETE or wipe PRs #1..#213
    //    - Must batch statusCheckRollup (<< 214 check calls!)
    //    - Must keep changed/added/removed PRs explicitly unknown with membership_changed
    //    - Must report inventory completeness (coverage) and recommendation confidence (confidence) separately
    const pulls = Array.from({ length: 214 }, (_, i) => mkPull(i + 1, {
      headRefOid: String(i + 1).padStart(40, 'a'),
      isDraft: i >= 100, // 100 mergeable non-drafts + 114 drafts = 214 open PRs
    }));
    let checkBatchCalls = 0;
    let perPrCheckCalls = 0;
    const fakeApi = {
      checksBatch: (batch: Pull[]) => {
        checkBatchCalls++;
        const out = new Map<number, Check[]>();
        for (const p of batch) {
          out.set(p.number, [{
            id: `c-${p.number}`, databaseId: p.number, name: 'ci', isRequired: true,
            status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2025-04-01T00:05:00Z', link: '',
          }]);
        }
        return out;
      },
      checks: (p: Pull) => {
        perPrCheckCalls++;
        return [{
          id: `c-${p.number}`, databaseId: p.number, name: 'ci', isRequired: true,
          status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2025-04-01T00:05:00Z', link: '',
        }];
      },
      gate: async () => ({ verdict: 'PASS' }),
      list: (_b: string, _h: boolean, out: Pull[], verify?: boolean) => {
        if (verify) {
          // Simulate #214 closed/merged and #215 opened mid-scan!
          out.push(...pulls.slice(0, 213), mkPull(215, { headRefOid: B }));
        } else {
          out.push(...pulls);
        }
      },
    } as unknown as GitHub;

    const rep = await inventory(
      fakeApi, target, pulls,
      { actor: 'keeper', permission: 'WRITE', authority: 'verified', authoritySource: 'graphql.viewerPermission', defaultBase: 'main' },
      [], undefined, Date.parse('2025-04-03T00:00:00Z'),
    ) as any;

    expect(checkBatchCalls).toBeGreaterThan(0);
    expect(perPrCheckCalls).toBe(0);
    expect(rep.landNow).toHaveLength(100);
    expect(rep.rows.find((r: Row) => r.pr === 214)?.state).toBe('unknown');
    expect(rep.rows.find((r: Row) => r.pr === 214)?.reasons).toContain('membership_changed');
    expect(rep.rows.find((r: Row) => r.pr === 215)?.state).toBe('unknown');
    expect(rep.rows.find((r: Row) => r.pr === 215)?.reasons).toContain('membership_changed');
    expect(rep.drift).toEqual({ added: [215], removed: [214], headChanged: [] });
    expect(rep.confidence).toMatchObject({ level: 'degraded', verifiedAuthority: true, driftedCount: 2 });
  });

  test.skipIf(process.platform === 'win32')('CLI exposes metrics, separate completeness vs confidence, unknown authority visibility, and --first-party/--author with full targetTotal', async () => {
    const f = fixture({ n: 3 });
    const filtered = await f.run('inventory --author dev2', 'one', true);
    expect(filtered.exit).toBe(0);
    expect(filtered.data.rows.map((r: Row) => r.pr)).toEqual([2]);
    expect(filtered.data.coverage).toMatchObject({ complete: false, observed: 1, targetTotal: 3, filtered: true, filter: { author: 'dev2' } });
    expect(filtered.data.confidence.reasons).toContain('filtered_view');
    expect(filtered.data.metrics.apiCalls.total).toBeGreaterThan(0);
    expect(typeof filtered.data.metrics.elapsedMs).toBe('number');

    const textOut = await f.run('inventory --author dev2', 'one', false);
    expect(textOut.exit).toBe(0);
    expect(textOut.stdout).toContain('Inventory completeness: filtered (1/3 observed)');
    expect(textOut.stdout).toContain('Recommendation confidence: degraded');
    expect(textOut.stdout).toContain('Metrics:');

    // Unknown authority (null viewerPermission with no REST permissions and no viewerCanPush) explicitly surfaced in JSON + text
    f.update({ n: 1, permission: null, noUpdateRule: true });
    const unkJson = await f.run('drain --dry-run', 'one', true);
    expect(unkJson.exit).toBe(0);
    expect(unkJson.data.authority).toBe('unknown');
    expect(unkJson.data.landNow).toEqual([]);
    expect(unkJson.data.rows[0].state).toBe('unknown');
    expect(unkJson.data.rows[0].reasons).toContain('permission_unknown');
    expect(unkJson.data.confidence).toMatchObject({ level: 'low', verifiedAuthority: false, unknownCount: 1 });
    expect(unkJson.data.confidence.reasons).toContain('authority_unknown');

    const unkText = await f.run('drain --dry-run', 'one', false);
    expect(unkText.exit).toBe(0);
    expect(unkText.stdout).toContain('authority=unknown');
    expect(unkText.stdout).toContain('unknown=1');
  }, 45000);

  test('Pass 1 regressions: GitHub GraphQL notes reader, notesTree/fanout/truncation/rate-limit, legacy freeze key, and multi-head READY lookup', async () => {
    const repo = 'example/app';
    const keys = repoKeysFor(repo);
    const primaryKey = keys[0]!;
    const legacyKey = keys.find(k => k !== primaryKey) ?? primaryKey;
    const notesOid = '1'.repeat(40);
    const freezeTarget = noteBlobSha(`gstack-trains:freeze:${legacyKey}`);
    const readyHead1 = '2'.repeat(40);
    const readyHead2 = '3'.repeat(40);
    const readyTarget1 = noteBlobSha(`gstack-trains:ready:${primaryKey}:7:${readyHead1}`);
    const readyBlob1 = '4'.repeat(40);
    const freezeBlob = '5'.repeat(40);

    const mockGh = (args: string[]) => {
      const joined = args.join(' ');
      if (joined.includes('ref(qualifiedName:$ref)')) {
        return { status: 0, stdout: JSON.stringify({ data: { repository: { ref: { name: 'refs/notes/gstack-trains', target: { oid: notesOid } } } } }), stderr: '' };
      }
      if (joined.includes(`repos/${repo}/git/trees/${notesOid}?recursive=1`)) {
        return {
          status: 0,
          stdout: JSON.stringify({
            truncated: false,
            tree: [
              { path: `${freezeTarget.slice(0, 2)}/${freezeTarget.slice(2)}`, sha: freezeBlob, type: 'blob' },
              { path: `${readyTarget1.slice(0, 2)}/${readyTarget1.slice(2, 4)}/${readyTarget1.slice(4)}`, sha: readyBlob1, type: 'blob' },
            ],
          }),
          stderr: '',
        };
      }
      if (joined.includes('object(oid:')) {
        const repoObj: Record<string, any> = {};
        for (const a of args) {
          const m = /^(o\d+)=([a-f0-9]{40})$/.exec(a);
          if (!m) continue;
          const idx = m[1]!.slice(1);
          if (m[2] === freezeBlob) {
            repoObj[`b${idx}`] = { text: JSON.stringify({ schema: 1, kind: 'freeze', reason: 'legacy freeze' }), isTruncated: false };
          } else if (m[2] === readyBlob1) {
            repoObj[`b${idx}`] = { text: JSON.stringify({ schema: 1, kind: 'ready', repo_key: primaryKey, pr: '7', head: readyHead1, base_sha: A, ready_at: '2025-04-01T10:00:00Z' }), isTruncated: false };
          }
        }
        return { status: 0, stdout: JSON.stringify({ data: { repository: repoObj } }), stderr: '' };
      }
      return { status: 1, stdout: '', stderr: 'HTTP 404 Not Found' };
    };
    const api = new GitHub(repo, mockGh);
    const reader = resolveNotesSource(api, false, true);
    expect(reader.ok).toBe(true);
    expect(reader.mode).toBe('github');
    const freeze = reader.read<{ kind: string; reason: string }>(`gstack-trains:freeze:${legacyKey}`, true);
    expect(freeze?.reason).toBe('legacy freeze');

    const stampedPull = mkPull(7, { headRefOid: readyHead2, createdAt: '2025-04-01T00:00:00Z' });
    const evs = await readyHandoffEventsAsync(reader, keys, { repo, base: 'main' }, [stampedPull], Date.parse('2025-04-02T00:00:00Z'));
    expect(evs).toHaveLength(1);
    expect(evs[0]!.sha).toBe(readyHead1);
    expect(reader.notesScope).toBe('all-heads');

    const truncApi = new GitHub(repo, (args: string[]) => {
      const joined = args.join(' ');
      if (joined.includes('git/trees/')) return { status: 1, stdout: '', stderr: 'HTTP 404' };
      if (joined.includes('entries { name type }')) return { status: 0, stdout: JSON.stringify({ data: { repository: { object: { entries: [] } } } }), stderr: '' };
      if (joined.includes('isTruncated')) return { status: 0, stdout: JSON.stringify({ data: { repository: { p0_0: { text: '', isTruncated: true } } } }), stderr: '' };
      return { status: 1, stdout: '', stderr: 'HTTP 404' };
    });
    expect(() => truncApi.noteBlobs(notesOid, [freezeTarget])).toThrow(Failure);

    const rlApi = new GitHub(repo, (args: string[]) => {
      const joined = args.join(' ');
      if (joined.includes('git/trees/')) return { status: 1, stdout: '', stderr: 'HTTP 404' };
      if (joined.includes('rate_limit')) return { status: 0, stdout: '1800000000', stderr: '' };
      return { status: 1, stdout: '', stderr: 'HTTP 429 rate limit exceeded' };
    });
    expect(() => rlApi.noteBlobs(notesOid, [freezeTarget])).toThrow(/Rate limited/);
  });

  test('Pass 1 regressions: GitHub.checksBatch chunking, >100 overflow pagination, null rollup, duplicate ID rejection, landedBatchAsync, and mapConcurrent abort', async () => {
    const repo = 'example/app';
    const pulls = Array.from({ length: 22 }, (_, i) => mkPull(i + 1, { headRefOid: String(i + 1).padStart(40, 'b') }));
    let batchQueries = 0;
    const api = new GitHub(repo, (args: string[]) => {
      const joined = args.join(' ');
      if (joined.includes('c0: object(expression:')) {
        batchQueries++;
        const repoObj: Record<string, any> = {};
        for (const a of args) {
          const m = /^oid(\d+)=([a-f0-9]{40})$/.exec(a);
          if (!m) continue;
          const idx = m[1]!;
          const oid = m[2]!;
          if (oid === pulls[0]!.headRefOid) {
            repoObj[`c${idx}`] = { oid, statusCheckRollup: null };
          } else if (oid === pulls[1]!.headRefOid) {
            repoObj[`c${idx}`] = { oid, statusCheckRollup: { contexts: { totalCount: 2, pageInfo: { hasNextPage: true, endCursor: 'cur1' }, nodes: [{ id: 'ov-1', name: 'ci', isRequired: true, status: 'COMPLETED', conclusion: 'SUCCESS', link: '' }] } } };
          } else {
            repoObj[`c${idx}`] = { oid, statusCheckRollup: { contexts: { totalCount: 1, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ id: `k-${oid}`, name: 'ci', isRequired: true, status: 'COMPLETED', conclusion: 'SUCCESS', link: '' }] } } };
          }
        }
        return { status: 0, stdout: JSON.stringify({ data: { repository: repoObj } }), stderr: '' };
      }
      if (joined.includes('after:$cursor')) {
        const isSecond = joined.includes('cursor=cur1');
        return {
          status: 0,
          stdout: JSON.stringify({
            data: {
              repository: {
                object: {
                  oid: pulls[1]!.headRefOid,
                  statusCheckRollup: {
                    contexts: isSecond
                      ? { totalCount: 2, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ id: 'ov-2', name: 'lint', isRequired: true, status: 'COMPLETED', conclusion: 'SUCCESS', link: '' }] }
                      : { totalCount: 2, pageInfo: { hasNextPage: true, endCursor: 'cur1' }, nodes: [{ id: 'ov-1', name: 'ci', isRequired: true, status: 'COMPLETED', conclusion: 'SUCCESS', link: '' }] },
                  },
                },
              },
            },
          }),
          stderr: '',
        };
      }
      if (joined.includes('/compare/')) {
        return { status: 0, stdout: JSON.stringify({ status: 'ahead', merge_base_commit: { sha: B } }), stderr: '' };
      }
      return { status: 1, stdout: '', stderr: 'HTTP 404' };
    });

    const batched = api.checksBatch(pulls);
    expect(batchQueries).toBe(2);
    expect(batched?.get(1)).toEqual([]);
    expect(batched?.get(2)?.map(c => c.id)).toEqual(['ov-1', 'ov-2']);
    expect(batched?.get(22)?.[0]?.name).toBe('ci');

    const landedMap = await api.landedBatchAsync([mkPull(9, { state: 'MERGED', mergedAt: '2025-04-02T00:00:00Z', mergeCommit: { oid: B } })], target);
    expect(landedMap.get(9)).toBe(true);

    const dupApi = new GitHub(repo, () => ({
      status: 0,
      stdout: JSON.stringify({ data: { repository: { c0: { oid: pulls[0]!.headRefOid, statusCheckRollup: { contexts: { totalCount: 2, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [
        { id: 'dup', name: 'ci', isRequired: true, status: 'COMPLETED', conclusion: 'SUCCESS', link: '' },
        { id: 'dup', name: 'ci', isRequired: true, status: 'COMPLETED', conclusion: 'SUCCESS', link: '' },
      ] } } } } } }),
      stderr: '',
    }));
    expect(() => dupApi.checksBatch([pulls[0]!])).toThrow(Failure);

    const started: number[] = [];
    await expect(mapConcurrent([1, 2, 3, 4, 5, 6, 7, 8], 2, async (n, signal) => {
      started.push(n);
      if (n === 1) throw new Failure('MQ_RATE_LIMIT', 'rate limited');
      await new Promise(r => setTimeout(r, 25));
      if (signal.aborted) return -1;
      return n;
    })).rejects.toThrow(/rate limited/);
    expect(started.length).toBeLessThan(8);
  });

  test('Pass 1 regressions: latestChecks workflow separation, tie eviction, older-pending vs newer-failure, classic 403 unknown, superseded gate reconciliation, and filtered drift isolation', async () => {
    const req = requirements(target);

    const twoWorkflows: Check[] = [
      { id: 'w1', databaseId: 1, name: 'build', isRequired: true, status: 'COMPLETED', conclusion: 'FAILURE', completedAt: '2025-04-01T00:01:00Z', link: '', checkSuite: { app: { id: 'gh-actions', slug: 'github-actions' }, workflowRun: { workflow: { id: 'wf-linux', name: 'Linux' } } } },
      { id: 'w2', databaseId: 2, name: 'build', isRequired: true, status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2025-04-01T00:02:00Z', link: '', checkSuite: { app: { id: 'gh-actions', slug: 'github-actions' }, workflowRun: { workflow: { id: 'wf-macos', name: 'macOS' } } } },
    ];
    expect(latestChecks(twoWorkflows)).toHaveLength(2);
    expect(evaluateChecks(req, twoWorkflows).failed?.name).toBe('build');

    const tieThenPass: Check[] = [
      { id: 's1', name: 'ci/lint', isRequired: true, state: 'FAILURE', createdAt: '2025-04-01T00:01:00Z', updatedAt: '2025-04-01T00:01:00Z', link: '' },
      { id: 's2', name: 'ci/lint', isRequired: true, state: 'ERROR', createdAt: '2025-04-01T00:01:00Z', updatedAt: '2025-04-01T00:01:00Z', link: '' },
      { id: 's3', name: 'ci/lint', isRequired: true, state: 'SUCCESS', createdAt: '2025-04-01T00:02:00Z', updatedAt: '2025-04-01T00:02:00Z', link: '' },
    ];
    expect(latestChecks(tieThenPass).map(c => c.id)).toEqual(['s3']);
    expect(evaluateChecks(req, tieThenPass).failed).toBeUndefined();

    const olderPendingNewerFail: Check[] = [
      { id: 'p1', databaseId: 10, name: 'ci', isRequired: true, status: 'QUEUED', startedAt: '2025-04-01T00:01:00Z', link: '' },
      { id: 'f2', databaseId: 20, name: 'ci', isRequired: true, status: 'COMPLETED', conclusion: 'FAILURE', startedAt: '2025-04-01T00:05:00Z', completedAt: '2025-04-01T00:06:00Z', link: '' },
    ];
    expect(evaluateChecks(req, olderPendingNewerFail).failed?.name).toBe('ci');

    const classic403Target = {
      ...target,
      access: { protected: true, update: null, classic: false, reviews: null, classicReadable: false, classicChecks: [], rules: [], readable: true },
    } as unknown as Target;
    const c403Api = {
      checks: () => [{ id: 'c1', databaseId: 1, name: 'ci', isRequired: true, status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2025-04-01T00:05:00Z', link: '' }],
      gate: async () => ({ verdict: 'PASS', lines: [] }),
      list: (_b: string, _h: boolean, out: Pull[]) => { out.push(mkPull(1)); },
    } as unknown as GitHub;
    const c403Rep = await inventory(
      c403Api, classic403Target, [mkPull(1)],
      { actor: 'capy-ai[bot]', permission: 'ADMIN', authority: 'verified', authoritySource: 'rest.collaborator.permission', defaultBase: 'main' },
      [], undefined, Date.parse('2025-04-03T00:00:00Z'),
    );
    expect(c403Rep.landNow).toEqual([]);
    expect(c403Rep.rows[0]!.state).toBe('unknown');
    expect(c403Rep.rows[0]!.reasons).toContain('rules_unknown');

    const supApi = {
      checks: () => [
        { id: 'old', databaseId: 1, name: 'Plain title', isRequired: false, status: 'COMPLETED', conclusion: 'CANCELLED', completedAt: '2025-04-01T00:01:00Z', link: 'https://ci/old' },
        { id: 'new', databaseId: 2, name: 'Plain title', isRequired: false, status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2025-04-01T00:02:00Z', link: 'https://ci/new' },
      ],
      gate: async () => ({
        verdict: 'FAIL',
        sha: A,
        lines: ['CHECK\tPlain title\tcancel\trequired=n\thttps://ci/old'],
        headGreen: true,
        rawChecks: [
          { name: 'Plain title', bucket: 'cancel', link: 'https://ci/old' },
          { name: 'Plain title', bucket: 'pass', link: 'https://ci/new' },
        ],
      }),
      list: (_b: string, _h: boolean, out: Pull[]) => { out.push(mkPull(1)); },
    } as unknown as GitHub;
    const supRep = await inventory(
      supApi, target, [mkPull(1)],
      { actor: 'keeper', permission: 'WRITE', authority: 'verified', authoritySource: 'graphql.viewerPermission', defaultBase: 'main' },
      [], undefined, Date.parse('2025-04-03T00:00:00Z'),
    );
    expect(supRep.landNow).toEqual([1]);

    const p1 = mkPull(1, { author: { login: 'dev1' } });
    const p2 = mkPull(2, { author: { login: 'other' } });
    const fltApi = {
      checks: () => [{ id: 'c1', databaseId: 1, name: 'ci', isRequired: true, status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2025-04-01T00:05:00Z', link: '' }],
      gate: async () => ({ verdict: 'PASS', lines: [] }),
      list: (_b: string, _h: boolean, out: Pull[]) => { out.push(p1, p2); },
    } as unknown as GitHub;
    const fltRep = await inventory(
      fltApi, target, [p1],
      { actor: 'keeper', permission: 'WRITE', authority: 'verified', authoritySource: 'graphql.viewerPermission', defaultBase: 'main' },
      [], undefined, Date.parse('2025-04-03T00:00:00Z'), undefined, new Set([p1.id]), true,
    );
    expect(fltRep.rows.map(r => r.pr)).toEqual([1]);
    expect(fltRep.drift.added).toEqual([2]);
    expect(fltRep.confidence.reasons).toContain('filtered_view');
  });
});

describe('GST-7034 Pass-2 regressions (failing-first against f5a639ac, passing on clean rebuild)', () => {
  const verifiedId = {
    actor: 'keeper', permission: 'WRITE', authority: 'verified' as const,
    authoritySource: 'graphql.viewerPermission', defaultBase: 'main',
  };


  function mkPull(n: number, extras: Partial<Pull> = {}): Pull {
    return {
      number: n, id: 'p' + n, headRefOid: A, headRefName: 'work' + n,
      headRepository: { nameWithOwner: 'example/app' }, baseRefName: 'main', state: 'OPEN',
      updatedAt: '2025-04-02T00:00:00Z', mergedAt: null, mergeCommit: null,
      url: 'https://github.com/example/app/pull/' + n, createdAt: '2025-04-01T00:00:00Z',
      author: { login: 'dev' }, body: '', isDraft: false, isCrossRepository: false,
      mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: 'APPROVED',
      isInMergeQueue: false, isMergeQueueEnabled: false, autoMergeRequest: null,
      mergeQueueEntry: null, stackEntry: null, timelineItems: [], labels: [],
      assignees: [], reviewRequests: [], latestOpinionatedReviews: [],
      ...extras,
    };
  }

  function cliFixture(initial: Record<string, unknown> = {}) {
    const root = mkdtempSync(join(tmpdir(), 'mq-p2-'));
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
    const ghSrc = readFileSync(join(import.meta.dir, 'fixtures/merge-queue/gh.cjs'), 'utf8')
      .replace("viewerPermission: state.permission || 'WRITE'", "viewerPermission: 'permission' in state ? state.permission : 'WRITE'")
      .replace("if (path !== 'graphql') fail('unexpected read');", "if (path === 'user' || path === 'repos/example/app' || path.includes('/collaborators/')) fail('HTTP 403');\nif (path !== 'graphql') fail('unexpected read');")
      .replace("if (path.includes('/branches/')) out({ commit: { sha: state.pin }, protected: state.unprotectedQueue ? false : true });", "if (path.includes('/branches/')) { const curPin = state.movePinAfterList && fs.existsSync(dir + '/listed') ? state.movePinAfterList : state.pin; out({ commit: { sha: curPin }, protected: state.unprotectedQueue ? false : true }); }")
      .replace("ref: { target: { oid: state.pin },", "ref: { target: { oid: (state.movePinAfterList && fs.existsSync(dir + '/listed') ? state.movePinAfterList : state.pin) },")
      .replace("repo({ pullRequests: result });", "fs.writeFileSync(dir + '/listed', '1');\n  repo({ pullRequests: result });");
    writeFileSync(join(root, 'gh'), ghSrc, { mode: 0o755 });
    writeFileSync(join(root, 'git'), [
      '#!/bin/sh',
      'if [ "$1" = remote ] && [ "$2" = get-url ]; then echo https://github.com/example/app.git; exit 0; fi',
      'if [ "$1" = config ] && [ "$2" = --get ] && [ "$3" = remote.origin.url ]; then echo https://github.com/example/app.git; exit 0; fi',
      'case ":$PATH:" in *:"' + root + '":*) PATH=$(printf "%s" "$PATH" | tr ":" "\\n" | grep -vxF "' + root + '" | paste -sd: -) ;; esac',
      'export PATH',
      'exec "' + REAL_GIT + '" "$@"',
      '',
    ].join('\n'), { mode: 0o755 });
    const run = async (args = '', clone = 'one', json = true, extraEnv: Record<string, string> = {}) => {
      const spawnEnv = gitEnv({
        PATH: root + ':' + (process.env.PATH ?? ''),
        HOME: join(root, 'home-' + clone),
        MQ_FIXTURE: root,
        GSTACK_STATE_ROOT: join(root, 'local-' + clone),
        GIT_ALLOW_PROTOCOL: 'file',
        GH_CONFIG_DIR: join(root, 'gh-config'),
        ...extraEnv,
      });
      const proc = Bun.spawn([cli, ...args.split(' ').filter(Boolean), ...(json ? ['--json'] : [])], {
        cwd: join(root, clone), stdout: 'pipe', stderr: 'pipe', timeout: 25_000, env: spawnEnv,
      });
      const [stdout, stderr, exit] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      if (json && !stdout) throw new Error('Empty output: ' + stderr);
      return { exit, stderr, stdout, data: json ? JSON.parse(stdout) : null };
    };
    return { root, git, pin, update, run };
  }

  function pushTrainNote(f: ReturnType<typeof cliFixture>, record: Record<string, unknown>, fromClone = 'one', rawText?: string) {
    const blob = execFileSync(REAL_GIT, ['-C', fromClone, 'hash-object', '-w', '--stdin'], {
      cwd: f.root, input: noteName(record as any), encoding: 'utf8', env: gitEnv(), timeout: 10_000,
    }).trim();
    execFileSync(REAL_GIT, ['-C', fromClone, 'notes', '--ref=' + NOTES_REF, 'add', '-f', '-m', rawText ?? JSON.stringify(record), blob], {
      cwd: f.root, encoding: 'utf8', env: gitEnv(), timeout: 10_000,
    });
    f.git('-C', fromClone, 'push', '-q', 'origin', NOTES_REF + ':' + NOTES_REF);
  }

  test('Pass-2 #1: batched GraphQL queries Commit.checkSuites(first: 50), blocks 0-job failed workflow runs, and fails closed to api.gate on missing/truncated/earlier-attempt suites', async () => {
    const p1 = mkPull(1, { headRefOid: A });
    let capturedQuery = '';
    let gateCalls = 0;

    const mkSuiteApi = (suitePayload: unknown, gateVerdict: 'PASS' | 'FAIL' = 'FAIL') => {
      gateCalls = 0;
      const gh = (args: string[]) => {
        const joined = args.join(' ');
        if (joined.includes('c0: object(expression:')) {
          capturedQuery = joined;
          const commit: Record<string, unknown> = {
            oid: A,
            statusCheckRollup: {
              contexts: {
                totalCount: 1,
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [{
                  id: 'cr-pass', databaseId: 10, name: 'Free Tests', isRequired: true,
                  status: 'COMPLETED', conclusion: 'SUCCESS',
                  startedAt: '2025-04-01T00:01:00Z', completedAt: '2025-04-01T00:05:00Z',
                  link: 'https://ci/pass',
                  checkSuite: { id: 'CS_PASS', app: { slug: 'github-actions', id: 'APP1' }, workflowRun: { workflow: { id: 'WF_TESTS', name: 'Free Tests' } } },
                }],
              },
            },
          };
          if (suitePayload !== undefined) commit.checkSuites = suitePayload;
          return { status: 0, stdout: JSON.stringify({ data: { repository: { c0: commit } } }), stderr: '' };
        }
        if (joined.includes('pullRequests(')) {
          return {
            status: 0,
            stdout: JSON.stringify({
              data: {
                repository: {
                  pullRequests: {
                    totalCount: 1,
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [{ id: p1.id, number: 1, headRefOid: A, headRefName: 'work1', headRepository: { nameWithOwner: 'example/app' }, baseRefName: 'main', state: 'OPEN', updatedAt: p1.updatedAt, mergedAt: null, mergeCommit: null }],
                  },
                },
              },
            }),
            stderr: '',
          };
        }
        return { status: 1, stdout: '', stderr: 'HTTP 404' };
      };
      const api = new GitHub('example/app', gh);
      api.gate = (async () => {
        gateCalls++;
        return { verdict: gateVerdict, sha: A, lines: gateVerdict === 'FAIL' ? ['CHECK\tQuality gate (run 99, no jobs)\tfail\trequired=n\t'] : [] };
      }) as typeof api.gate;
      return api;
    };

    // 1a. 0-job failed workflow checkSuite alongside passing statusCheckRollup must block (landNow = [], state = 'ci')
    const joblessFailApi = mkSuiteApi({
      totalCount: 2,
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: [
        {
          id: 'CS_PASS', status: 'COMPLETED', conclusion: 'SUCCESS', createdAt: '2025-04-01T00:00:00Z',
          app: { slug: 'github-actions' },
          workflowRun: { databaseId: 100, url: 'https://ci/runs/100', runNumber: 1, runAttempt: 1, createdAt: '2025-04-01T00:00:00Z', file: { path: '.github/workflows/free-tests.yml' }, workflow: { id: 'WF_TESTS', name: 'Free Tests' } },
          checkRuns: { totalCount: 1 },
        },
        {
          id: 'CS_JOBLESS_FAIL', status: 'COMPLETED', conclusion: 'FAILURE', createdAt: '2025-04-01T00:01:00Z',
          app: { slug: 'github-actions' },
          workflowRun: { databaseId: 101, url: 'https://ci/runs/101', runNumber: 2, runAttempt: 1, createdAt: '2025-04-01T00:01:00Z', file: { path: '.github/workflows/quality-gate.yml' }, workflow: { id: 'WF_QG', name: 'Quality gate' } },
          checkRuns: { totalCount: 0 },
        },
      ],
    });
    const repJobless = await inventory(joblessFailApi, target, [p1], verifiedId, [], undefined, Date.parse('2025-04-03T00:00:00Z'));
    expect(capturedQuery).toContain('checkSuites(first: 50)');
    expect(repJobless.landNow).toEqual([]);
    expect(repJobless.rows[0]!.state).toBe('ci');
    expect(gateCalls).toBe(0);

    // 1b. Missing checkSuites must FAIL CLOSED to api.gate(p) (zero fail-open!)
    const missingSuitesApi = mkSuiteApi(undefined, 'FAIL');
    const repMissing = await inventory(missingSuitesApi, target, [p1], verifiedId, [], undefined, Date.parse('2025-04-03T00:00:00Z'));
    expect(gateCalls).toBe(1);
    expect(repMissing.landNow).toEqual([]);
    expect(repMissing.rows[0]!.state).toBe('ci');

    // 1c. Truncated checkSuites (hasNextPage: true) must FAIL CLOSED to api.gate(p)
    const truncatedSuitesApi = mkSuiteApi({
      totalCount: 51,
      pageInfo: { hasNextPage: true, endCursor: 'cur50' },
      nodes: [{
        id: 'CS_PASS', status: 'COMPLETED', conclusion: 'SUCCESS', createdAt: '2025-04-01T00:00:00Z',
        app: { slug: 'github-actions' },
        workflowRun: { databaseId: 100, url: 'https://ci/runs/100', runNumber: 1, runAttempt: 1, createdAt: '2025-04-01T00:00:00Z', workflow: { id: 'WF_TESTS', name: 'Free Tests' } },
        checkRuns: { totalCount: 1 },
      }],
    }, 'FAIL');
    const repTrunc = await inventory(truncatedSuitesApi, target, [p1], verifiedId, [], undefined, Date.parse('2025-04-03T00:00:00Z'));
    expect(gateCalls).toBe(1);
    expect(repTrunc.landNow).toEqual([]);
    expect(repTrunc.rows[0]!.state).toBe('ci');

    // 1d. Earlier-attempt hidden failure (GST-2252: runAttempt > 1 / checkRuns.totalCount > 0 missing from rollup) must FAIL CLOSED to api.gate(p)
    const earlierAttemptApi = mkSuiteApi({
      totalCount: 2,
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: [
        {
          id: 'CS_PASS', status: 'COMPLETED', conclusion: 'SUCCESS', createdAt: '2025-04-01T00:00:00Z',
          app: { slug: 'github-actions' },
          workflowRun: { databaseId: 100, url: 'https://ci/runs/100', runNumber: 1, runAttempt: 1, createdAt: '2025-04-01T00:00:00Z', workflow: { id: 'WF_TESTS', name: 'Free Tests' } },
          checkRuns: { totalCount: 1 },
        },
        {
          id: 'CS_HIDDEN', status: 'COMPLETED', conclusion: 'CANCELLED', createdAt: '2025-04-01T00:01:00Z',
          app: { slug: 'github-actions' },
          workflowRun: { databaseId: 102, url: 'https://ci/runs/102', runNumber: 3, runAttempt: 2, createdAt: '2025-04-01T00:01:00Z', workflow: { id: 'WF_OTHER', name: 'Checks' } },
          checkRuns: { totalCount: 1 },
        },
      ],
    }, 'FAIL');
    const repHidden = await inventory(earlierAttemptApi, target, [p1], verifiedId, [], undefined, Date.parse('2025-04-03T00:00:00Z'));
    expect(gateCalls).toBe(1);
    expect(repHidden.landNow).toEqual([]);
    expect(repHidden.rows[0]!.state).toBe('ci');

    // 1e. Earlier 0-job failure replaced by newer started run of same workflow passes in O(N/20), while newer 0-job failure after older passing run still blocks
    const replacedFailApi = mkSuiteApi({
      totalCount: 2,
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: [
        {
          id: 'CS_OLD_JOBLESS_FAIL', status: 'COMPLETED', conclusion: 'STARTUP_FAILURE', createdAt: '2025-04-01T00:00:00Z',
          app: { slug: 'github-actions' },
          workflowRun: { databaseId: 90, url: 'https://ci/runs/90', runNumber: 1, runAttempt: 1, event: 'pull_request', createdAt: '2025-04-01T00:00:00Z', workflow: { id: 'WF_TESTS', name: 'Free Tests' } },
          checkRuns: { totalCount: 0 },
        },
        {
          id: 'CS_PASS', status: 'COMPLETED', conclusion: 'SUCCESS', createdAt: '2025-04-01T00:02:00Z',
          app: { slug: 'github-actions' },
          workflowRun: { databaseId: 100, url: 'https://ci/runs/100', runNumber: 2, runAttempt: 1, event: 'pull_request', createdAt: '2025-04-01T00:02:00Z', workflow: { id: 'WF_TESTS', name: 'Free Tests' } },
          checkRuns: { totalCount: 1 },
        },
      ],
    }, 'FAIL');
    const repReplaced = await inventory(replacedFailApi, target, [p1], verifiedId, [], undefined, Date.parse('2025-04-03T00:00:00Z'));
    expect(gateCalls).toBe(0);
    expect(repReplaced.landNow).toEqual([1]);

    const newerJoblessAfterPassApi = mkSuiteApi({
      totalCount: 2,
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: [
        {
          id: 'CS_PASS', status: 'COMPLETED', conclusion: 'SUCCESS', createdAt: '2025-04-01T00:00:00Z',
          app: { slug: 'github-actions' },
          workflowRun: { databaseId: 100, url: 'https://ci/runs/100', runNumber: 1, runAttempt: 1, createdAt: '2025-04-01T00:00:00Z', workflow: { id: 'WF_TESTS', name: 'Free Tests' } },
          checkRuns: { totalCount: 1 },
        },
        {
          id: 'CS_NEW_JOBLESS_FAIL', status: 'COMPLETED', conclusion: 'FAILURE', createdAt: '2025-04-01T00:05:00Z',
          app: { slug: 'github-actions' },
          workflowRun: { databaseId: 105, url: 'https://ci/runs/105', runNumber: 2, runAttempt: 1, createdAt: '2025-04-01T00:05:00Z', workflow: { id: 'WF_TESTS', name: 'Free Tests' } },
          checkRuns: { totalCount: 0 },
        },
      ],
    }, 'FAIL');
    const repNewerFail = await inventory(newerJoblessAfterPassApi, target, [p1], verifiedId, [], undefined, Date.parse('2025-04-03T00:00:00Z'));
    expect(gateCalls).toBe(0);
    expect(repNewerFail.landNow).toEqual([]);
    expect(repNewerFail.rows[0]!.state).toBe('ci');

    // 1f. Clean complete checkSuites (including inert installed-app QUEUED 0-job suites) passes in O(N/20) with 0 gate calls
    const cleanSuitesApi = mkSuiteApi({
      totalCount: 2,
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: [
        {
          id: 'CS_IDLE_APP', status: 'QUEUED', conclusion: null, createdAt: '2025-04-01T00:00:00Z',
          app: { slug: 'vercel' }, workflowRun: null, checkRuns: { totalCount: 0 },
        },
        {
          id: 'CS_PASS', status: 'COMPLETED', conclusion: 'SUCCESS', createdAt: '2025-04-01T00:00:00Z',
          app: { slug: 'github-actions' },
          workflowRun: { databaseId: 100, url: 'https://ci/runs/100', runNumber: 1, runAttempt: 1, createdAt: '2025-04-01T00:00:00Z', workflow: { id: 'WF_TESTS', name: 'Free Tests' } },
          checkRuns: { totalCount: 1 },
        },
      ],
    }, 'FAIL');
    const repClean = await inventory(cleanSuitesApi, target, [p1], verifiedId, [], undefined, Date.parse('2025-04-03T00:00:00Z'));
    expect(gateCalls).toBe(0);
    expect(repClean.landNow).toEqual([1]);
  });

  test('Pass-2 #2: gateOnlySuperseded requires non-empty link matching a specifically dropped check run and never reconciles PENDING or empty-link ciAtHead failures', async () => {
    const rollup: Check[] = [
      { id: 'old', databaseId: 1, name: 'Plain title', isRequired: false, status: 'COMPLETED', conclusion: 'CANCELLED', completedAt: '2025-04-01T00:01:00Z', link: 'https://ci/runs/old' },
      { id: 'new', databaseId: 2, name: 'Plain title', isRequired: false, status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2025-04-01T00:02:00Z', link: 'https://ci/runs/new' },
    ];
    const runGate = async (
      verdict: 'FAIL' | 'PENDING',
      lines: string[],
      extra: { headGreen?: boolean; rawChecks?: { name: string; bucket: string; link: string }[] } = {},
    ) => {
      const api = {
        checks: () => rollup,
        gate: async () => ({ verdict, sha: A, lines, ...extra }),
        list: (_b: string, _h: boolean, out: Pull[]) => { out.push(mkPull(1)); },
      } as unknown as GitHub;
      return inventory(api, target, [mkPull(1)], verifiedId, [], undefined, Date.parse('2025-04-03T00:00:00Z'));
    };

    const emptyLink = await runGate('FAIL', ['CHECK\tPlain title\tfail\trequired=n\t'], { headGreen: false, rawChecks: [{ name: 'Plain title', bucket: 'fail', link: '' }] });
    expect(emptyLink.landNow).toEqual([]);
    expect(emptyLink.rows[0]!.reasons).toContain('gate_fail');

    const pendingRerun = await runGate('PENDING', ['CHECK\tPlain title\tpending\trequired=n\thttps://ci/runs/old'], { headGreen: false });
    expect(pendingRerun.landNow).toEqual([]);
    expect(pendingRerun.rows[0]!.reasons).toContain('gate_pending');

    const unseenLink = await runGate('FAIL', ['CHECK\tPlain title\tfail\trequired=n\thttps://ci/runs/brand-new-fail'], { headGreen: true, rawChecks: [{ name: 'Plain title', bucket: 'fail', link: 'https://ci/runs/brand-new-fail' }] });
    expect(unseenLink.landNow).toEqual([]);
    expect(unseenLink.rows[0]!.reasons).toContain('gate_fail');

    // Red-team #1: ciAtHead failed on same check name 'Plain title' even though runCiGate collapsed lines to dropped link L1 -> MUST block
    const maskedHeadFail = await runGate('FAIL', ['CHECK\tPlain title\tcancel\trequired=n\thttps://ci/runs/old'], {
      headGreen: false,
      rawChecks: [{ name: 'Plain title', bucket: 'cancel', link: 'https://ci/runs/old' }],
    });
    expect(maskedHeadFail.landNow).toEqual([]);
    expect(maskedHeadFail.rows[0]!.reasons).toContain('gate_fail');

    // Red-team #1: gh pr checks also returned a newer pending/failing run L3 on same check name -> MUST block
    const maskedPendingRaw = await runGate('FAIL', ['CHECK\tPlain title\tcancel\trequired=n\thttps://ci/runs/old'], {
      headGreen: true,
      rawChecks: [
        { name: 'Plain title', bucket: 'cancel', link: 'https://ci/runs/old' },
        { name: 'Plain title', bucket: 'pending', link: 'https://ci/runs/newer-pending' },
      ],
    });
    expect(maskedPendingRaw.landNow).toEqual([]);
    expect(maskedPendingRaw.rows[0]!.reasons).toContain('gate_fail');

    const exactMatch = await runGate('FAIL', ['CHECK\tPlain title\tcancel\trequired=n\thttps://ci/runs/old'], {
      headGreen: true,
      rawChecks: [
        { name: 'Plain title', bucket: 'cancel', link: 'https://ci/runs/old' },
        { name: 'Plain title', bucket: 'pass', link: 'https://ci/runs/new' },
      ],
    });
    expect(exactMatch.landNow).toEqual([1]);
  });

  test('Pass-2 #3: AbortController preserves first real MQ_RATE_LIMIT/MQ_GH_AUTH error and mapConcurrent rejects instead of returning a sparse array on abort', async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(mapConcurrent([1, 2, 3], 2, async n => n, preAborted.signal)).rejects.toThrow(Failure);

    const midAbort = new AbortController();
    await expect(mapConcurrent([1, 2, 3, 4], 1, async n => {
      if (n === 1) midAbort.abort();
      return n;
    }, midAbort.signal)).rejects.toThrow(Failure);

    const directPolicyTarget = {
      ...target,
      policy: { ...DEFAULT_POLICY, merge: 'direct' as const },
    } as unknown as Target;
    const slowNotes = {
      ok: true,
      mode: 'github' as const,
      remoteSha: B,
      matchedRef: null,
      prefetch() {},
      async prefetchAsync(_keys: readonly string[], signal?: AbortSignal) {
        await new Promise<void>((_, reject) => {
          const done = () => reject(new Failure('MQ_INCOMPLETE', 'Aborted concurrent provider request.'));
          if (signal?.aborted) { done(); return; }
          signal?.addEventListener('abort', done, { once: true });
        });
      },
      read: () => null,
      listReady: () => [],
    };
    const rateLimitedApi = {
      async checksBatchAsync() {
        await new Promise(r => setTimeout(r, 15));
        throw new Failure('MQ_RATE_LIMIT', 'Rate limited; reset 2026-01-01T00:00:00.000Z.');
      },
      list: (_b: string, _h: boolean, out: Pull[]) => { out.push(mkPull(1)); },
    } as unknown as GitHub;
    let caught: unknown;
    try {
      await inventory(rateLimitedApi, directPolicyTarget, [mkPull(1)], verifiedId, [], undefined, Date.parse('2025-04-03T00:00:00Z'), slowNotes);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Failure);
    expect((caught as Failure).code).toBe('MQ_RATE_LIMIT');

    // 3c. runConcurrentPair (shared with cli.ts retro) preserves branch 1 MQ_GH_AUTH over branch 0 synthetic abort
    let authErr: unknown;
    try {
      await runConcurrentPair(
        async signal => new Promise<void>((_, reject) => {
          const onAbort = () => reject(new Failure('MQ_INCOMPLETE', 'Aborted concurrent provider request.'));
          if (signal.aborted) { onAbort(); return; }
          signal.addEventListener('abort', onAbort, { once: true });
        }),
        async () => {
          await new Promise(r => setTimeout(r, 10));
          throw new Failure('MQ_GH_AUTH', 'Check gh auth status for github.com.');
        },
      );
    } catch (err) {
      authErr = err;
    }
    expect(authErr).toBeInstanceOf(Failure);
    expect((authErr as Failure).code).toBe('MQ_GH_AUTH');
  });

  test('Pass-2 #4: retro --handoff notes fetches PR bodies (includeBody=true) and recovers carry.from READY notes on >400-note repos', async () => {
    const repo = 'example/app';
    const keys = repoKeysFor(repo);
    const primaryKey = keys[0]!;
    const notesOid = '1'.repeat(40);
    const carryFrom = '2'.repeat(40);
    const finalHead = '3'.repeat(40);
    const readyTarget = noteBlobSha('gstack-trains:ready:' + primaryKey + ':42:' + carryFrom);
    const readyBlob = '4'.repeat(40);
    const bodyWithCarry = renderReceiptBlock(orderReceipt({
      schema_version: 1, pr: 42, head: finalHead, base: 'main',
      carry: {
        from: carryFrom, product_patch_id: '5'.repeat(40), reason: 'base-only',
        range_diff: 'clean', merge_commits: 1, changed_paths: [], covers: [], reruns: [],
      },
    }));

    let listQuery = '';
    const mockGh = (args: string[]) => {
      const joined = args.join(' ');
      if (joined.includes('pullRequests(')) {
        listQuery = joined;
        const includesBody = /\bbody\b/.test(joined);
        return {
          status: 0,
          stdout: JSON.stringify({
            data: {
              repository: {
                pullRequests: {
                  totalCount: 1,
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [{
                    id: 'p42', number: 42, headRefOid: finalHead, headRefName: 'feat',
                    headRepository: { nameWithOwner: repo }, baseRefName: 'main', state: 'MERGED',
                    url: 'https://github.com/' + repo + '/pull/42',
                    createdAt: '2025-04-01T00:00:00Z', updatedAt: '2025-04-02T00:00:00Z',
                    mergedAt: '2025-04-02T00:00:00Z', mergeCommit: { oid: A },
                    author: { login: 'dev' },
                    ...(includesBody ? { body: bodyWithCarry } : {}),
                    timelineItems: { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
                  }],
                },
              },
            },
          }),
          stderr: '',
        };
      }
      if (joined.includes('ref(qualifiedName:$ref)')) {
        return { status: 0, stdout: JSON.stringify({ data: { repository: { ref: { name: 'refs/notes/gstack-trains', target: { oid: notesOid } } } } }), stderr: '' };
      }
      if (joined.includes('repos/' + repo + '/git/trees/' + notesOid + '?recursive=1')) {
        const tree = [
          { path: readyTarget.slice(0, 2) + '/' + readyTarget.slice(2), sha: readyBlob, type: 'blob' },
          ...Array.from({ length: 404 }, (_, i) => {
            const h = String(i + 1000).padStart(40, '0');
            return { path: h.slice(0, 2) + '/' + h.slice(2), sha: String(i + 5000).padStart(40, '0'), type: 'blob' };
          }),
        ];
        return { status: 0, stdout: JSON.stringify({ truncated: false, tree }), stderr: '' };
      }
      if (joined.includes('object(oid:')) {
        const repoObj: Record<string, unknown> = {};
        for (const a of args) {
          const m = /^(o\d+)=([a-f0-9]{40})$/.exec(a);
          if (!m) continue;
          const idx = m[1]!.slice(1);
          if (m[2] === readyBlob) {
            repoObj['b' + idx] = {
              text: JSON.stringify({ schema: 1, kind: 'ready', repo_key: primaryKey, pr: '42', head: carryFrom, base_sha: A, ready_at: '2025-04-01T23:00:00Z' }),
              isTruncated: false,
            };
          }
        }
        return { status: 0, stdout: JSON.stringify({ data: { repository: repoObj } }), stderr: '' };
      }
      return { status: 1, stdout: '', stderr: 'HTTP 404' };
    };

    const api = new GitHub(repo, mockGh);
    const out: Pull[] = [];
    (api.list as any)('main', true, out, false, undefined, true, true);
    expect(listQuery).toMatch(/\bbody\b/);
    expect(out[0]?.body).toContain('gstack-ship-receipt');

    const reader = resolveNotesSource(api, false, true);
    const evs = await readyHandoffEventsAsync(reader, keys, { repo, base: 'main' }, out, Date.parse('2025-04-03T00:00:00Z'));
    expect(reader.notesScope).toBe('candidate-heads');
    expect(evs).toHaveLength(1);
    expect(evs[0]!.sha).toBe(carryFrom);
    expect(evs[0]!.at).toBe('2025-04-01T23:00:00Z');
  });

  test('Pass-2 #5: checksBatch and checksBatchAsync with allowMissing:true populate [] on null commit so retro never falls through to api.checks', async () => {
    const p1 = mkPull(11, { headRefOid: A });
    const api = new GitHub('example/app', () => ({
      status: 0,
      stdout: JSON.stringify({ data: { repository: { c0: null } } }),
      stderr: '',
    }));
    const syncMap = api.checksBatch([p1], { allowMissing: true });
    expect(syncMap?.has(11)).toBe(true);
    expect(syncMap?.get(11)).toEqual([]);

    const missing = new Set<number>();
    const asyncMap = await api.checksBatchAsync([p1], { allowMissing: true, missingOut: missing });
    expect(asyncMap?.has(11)).toBe(true);
    expect(asyncMap?.get(11)).toEqual([]);
    expect(missing.has(11)).toBe(true);

    // 5b. inventory() isolates null-commit PR as unknown/head_commit_missing while unaffected PR stays eligible
    const pHealthy = mkPull(12, { headRefOid: B });
    const invTarget: Target = {
      repo: 'example/app', base: 'main', pin: A, policy: { bump: 'never' }, policyDigest: 'p',
      access: { protected: false, update: null, reviews: null, classicReadable: true, classicChecks: [], rules: [], readable: true },
    } as unknown as Target;
    const invApi = {
      checksBatchAsync: async (pulls: readonly Pull[], opts: { allowMissing?: boolean; includeSuites?: boolean; suitesOut?: Map<number, any>; missingOut?: Set<number> } = {}) => {
        const res = new Map<number, Check[]>();
        for (const p of pulls) {
          if (p.number === 11) {
            opts.missingOut?.add(11);
            res.set(11, []);
            opts.suitesOut?.set(11, null);
          } else {
            res.set(12, [{ id: 'ok-12', name: 'ci', isRequired: true, status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2025-04-01T00:00:00Z', link: 'https://ci/12' }]);
            opts.suitesOut?.set(12, {
              totalCount: 1,
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [{
                id: 'CS_12', status: 'COMPLETED', conclusion: 'SUCCESS', createdAt: '2025-04-01T00:00:00Z',
                app: { slug: 'github-actions' },
                workflowRun: { databaseId: 12, url: 'https://ci/runs/12', runNumber: 1, runAttempt: 1, createdAt: '2025-04-01T00:00:00Z', file: { path: '.github/workflows/ci.yml' }, workflow: { id: 'WF_CI', name: 'CI' } },
                checkRuns: { totalCount: 1 },
              }],
            });
          }
        }
        return res;
      },
      list: (_b: string, _h: boolean, out: Pull[]) => { out.push(p1, pHealthy); },
      gate: async () => { throw new Error('gate must not run for null-commit or clean-suite PR'); },
      checks: () => { throw new Error('single api.checks must not run for null-commit PR'); },
    } as unknown as GitHub;
    const rep = await inventory(invApi, invTarget, [p1, pHealthy], { actor: 'garrytan', permission: 'ADMIN', defaultBase: 'main', authority: 'verified' }, [], undefined, Date.parse('2025-04-03T00:00:00Z'));
    const rMissing = rep.rows.find(r => r.pr === 11);
    const rOk = rep.rows.find(r => r.pr === 12);
    expect(rMissing?.state).toBe('unknown');
    expect(rMissing?.reasons).toContain('head_commit_missing');
    expect(rMissing?.command).toBeNull();
    expect(rOk?.state).toBe('eligible');
    expect(rep.landNow).toEqual([12]);

    // 5c. checksBatch halves chunk on GitHub RESOURCE_LIMITS_EXCEEDED (>10 commits) and fails closed on size=1
    const many = Array.from({ length: 16 }, (_, i) => mkPull(i + 1, { headRefOid: String(i + 1).padStart(40, 'a') }));
    const chunkSizesSeen: number[] = [];
    const splitApi = new GitHub('example/app', (args: string[]) => {
      const oids = args.filter(a => /^oid\d+=/.test(a)).map(a => a.split('=')[1]!);
      chunkSizesSeen.push(oids.length);
      if (oids.length > 10) {
        return {
          status: 1,
          stdout: JSON.stringify({ errors: [{ type: 'RESOURCE_LIMITS_EXCEEDED', message: 'Resource limits for this query exceeded.' }] }),
          stderr: 'gh: Resource limits for this query exceeded.',
        };
      }
      const repoObj: Record<string, unknown> = {};
      oids.forEach((oid, idx) => {
        repoObj['c' + idx] = {
          oid,
          statusCheckRollup: { contexts: { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } },
          checkSuites: { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
        };
      });
      return { status: 0, stdout: JSON.stringify({ data: { repository: repoObj } }), stderr: '' };
    });
    const splitRes = splitApi.checksBatch(many, { includeSuites: true });
    expect(splitRes?.size).toBe(16);
    expect(chunkSizesSeen).toEqual([16, 8, 8]);
  });

  test.skipIf(process.platform === 'win32')('Pass-2 #6: unfetched READY enforces blank headRefName, gstack_version without review_depth, gate_scan.tagged=null, invalid platform depth, base_sha===pin, and ignores old-head dispositions', async () => {
    const f = cliFixture({ n: 1, noRequiredChecks: true, forceGatePass: true });
    f.git('-C', 'one', 'checkout', '-q', '-b', 'policy');
    mkdirSync(join(f.root, 'one', '.gstack'), { recursive: true });
    writeFileSync(join(f.root, 'one', '.gstack', 'ship-policy.json'), JSON.stringify({
      merge: 'direct', min_gstack_version: '1.109.1.0', queue_mode: 'stamp-at-merge', changelog_fragments: { dir: 'changes' },
    }));
    f.git('-C', 'one', 'add', '.gstack/ship-policy.json');
    f.git('-C', 'one', 'commit', '-qm', 'base policy');
    f.git('-C', 'one', 'push', '-q', 'origin', 'HEAD:main');
    const pin = f.git('-C', 'one', 'rev-parse', 'HEAD');
    f.git('-C', 'one', 'update-ref', 'refs/remotes/origin/main', pin);
    f.git('-C', 'two', 'fetch', '-q', 'origin', 'main');

    f.git('-C', 'one', 'checkout', '-q', '-b', 'work1');
    writeFileSync(join(f.root, 'one', 'a.txt'), 'v1\n');
    f.git('-C', 'one', 'add', 'a.txt');
    f.git('-C', 'one', 'commit', '-qm', 'old head');
    const oldHead = f.git('-C', 'one', 'rev-parse', 'HEAD');
    writeFileSync(join(f.root, 'one', 'a.txt'), 'v2\n');
    f.git('-C', 'one', 'add', 'a.txt');
    f.git('-C', 'one', 'commit', '-qm', 'new head');
    const newHead = f.git('-C', 'one', 'rev-parse', 'HEAD');

    const repoKey = createHash('sha256').update('https://github.com/example/app').digest('hex').slice(0, 16);
    const readyRec = {
      schema: 1, kind: 'ready' as const, repo_key: repoKey, pr: '1', head: newHead, base_sha: pin,
      ready_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
    };
    pushTrainNote(f, readyRec, 'one');
    f.git('-C', 'two', 'fetch', '-q', 'origin', '+' + NOTES_REF + ':' + NOTES_REMOTE_REF);

    // 6a. gstack_version without review_depth must block ship_receipt on unfetched READY
    const missingDepthBody = renderReceiptBlock(orderReceipt({
      schema_version: 1, pr: 1, head: newHead, base: 'main', gstack_version: '1.112.0.0',
    }));
    f.update({ pin, head: newHead, n: 1, noRequiredChecks: true, forceGatePass: true, heads: { 1: newHead }, bodies: { 1: missingDepthBody } });
    const resNoDepth = await f.run('drain --dry-run', 'two');
    expect(resNoDepth.exit).toBe(0);
    expect(resNoDepth.data.landNow).toEqual([]);
    expect(resNoDepth.data.rows[0].reasons).toContain('ship_receipt');

    // 6b. Old-head gate disposition in clone 'two' approval store must NOT permanently block newer head on same branch
    const cleanBody = renderReceiptBlock(orderReceipt({ schema_version: 1, pr: 1, head: newHead, base: 'main' }));
    const twoState = join(f.root, 'local-two');
    const loc = locate({ cwd: join(f.root, 'two'), env: gitEnv({ GSTACK_STATE_ROOT: twoState }), branch: 'work1' });
    expect('code' in loc).toBe(false);
    if (!('code' in loc)) {
      const dispSpec = gateDispositionRow('fp-old', 'gate-1', oldHead, 'old head waiver');
      const built = buildRow({
        ask: dispSpec.ask, scope: dispSpec.scope, words: 'approved old head', by: 'owner',
        source: 'gate', outcome: 'approved', pending: 'none', date: '2026-01-01',
      }, 'work1');
      expect('code' in built).toBe(false);
      if (!('code' in built)) {
        const recRes = recordGateDisposition(join(f.root, 'two'), loc, built);
        expect('code' in recRes).toBe(false);
      }
    }
    f.update({ pin, head: newHead, n: 1, noRequiredChecks: true, forceGatePass: true, heads: { 1: newHead }, bodies: { 1: cleanBody } });
    const resOldDisp = await f.run('drain --dry-run', 'two');
    expect(resOldDisp.exit).toBe(0);
    // Red-team #2: unfetched head cannot prove oldHead is NOT an ancestor (security dispositions are stripped from READY notes), so fail closed with head_unfetched
    expect(resOldDisp.data.rows[0].state).toBe('unknown');
    expect(resOldDisp.data.rows[0].reasons).toContain('head_unfetched');
    expect(resOldDisp.data.landNow).toEqual([]);

    // 6c. remoteReady.base_sha !== pin on unfetched READY must fail closed
    const staleBaseRec = { ...readyRec, base_sha: B };
    pushTrainNote(f, staleBaseRec, 'one');
    f.git('-C', 'two', 'fetch', '-q', 'origin', '+' + NOTES_REF + ':' + NOTES_REMOTE_REF);
    const resStaleBase = await f.run('drain --dry-run', 'two');
    expect(resStaleBase.exit).toBe(0);
    expect(resStaleBase.data.landNow).toEqual([]);

    // 6d. Blank headRefName, gate_scan.tagged===null, invalid platform depth, and unfetched exceptionProblems all fail closed
    const directPolicy = { ...DEFAULT_POLICY, merge: 'direct' as const };
    const directTarget = { ...target, policy: directPolicy } as unknown as Target;
    const notesStub = {
      ok: true, mode: 'github' as const, remoteSha: C, matchedRef: null,
      prefetch() {}, async prefetchAsync() {},
      read<T>(key: string) {
        if (key.includes(':ready:')) {
          return { schema: 1, kind: 'ready', repo_key: repoKeysFor('example/app')[0]!, pr: '1', head: B, base_sha: A, ready_at: '2026-01-01T00:00:00Z' } as unknown as T;
        }
        return null;
      },
      listReady: () => [],
    };
    const mkUnitApi = (pull: Pull) => ({
      checks: () => [{ id: 'c1', name: 'ci', isRequired: true, status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2025-04-01T00:05:00Z', link: 'https://ci/1' }],
      gate: async () => ({ verdict: 'PASS', sha: B, lines: [] }),
      list: (_b: string, _h: boolean, out: Pull[]) => { out.push(pull); },
    }) as unknown as GitHub;

    const blankBranchPull = mkPull(1, { headRefOid: B, headRefName: '   ', body: renderReceiptBlock(orderReceipt({ schema_version: 1, pr: 1, head: B, base: 'main' })) });
    const repBlank = await inventory(mkUnitApi(blankBranchPull), directTarget, [blankBranchPull], verifiedId, [], undefined, Date.parse('2025-04-03T00:00:00Z'), notesStub);
    expect(repBlank.landNow).toEqual([]);
    expect(repBlank.rows[0]!.reasons).toContain('gate_disposition');

    const nullScanPull = mkPull(1, {
      headRefOid: B, headRefName: 'work1',
      body: renderReceiptBlock(orderReceipt({
        schema_version: 1, pr: 1, head: B, base: 'main', gstack_version: '1.112.0.0',
        review_depth: { depth: 'light', class: 'code', runtime_lines: 5, rules: 'h', base: A, registry: A, gate_scan: { tagged: null, head: B }, reasons: [], risk: [], mode: 'lean' },
      } as any)),
    });
    const repNullScan = await inventory(mkUnitApi(nullScanPull), directTarget, [nullScanPull], verifiedId, [], undefined, Date.parse('2025-04-03T00:00:00Z'), notesStub);
    expect(repNullScan.landNow).toEqual([]);
    expect(repNullScan.rows[0]!.reasons).toContain('ship_receipt');

    const badPlatformPull = mkPull(1, {
      headRefOid: B, headRefName: 'work1',
      body: renderReceiptBlock(orderReceipt({
        schema_version: 1, pr: 1, head: B, base: 'main', gstack_version: '1.112.0.0',
        review_depth: { depth: 'platform', class: 'docs', runtime_lines: 0, rules: 'h', base: A, registry: A, gate_scan: { tagged: 0, head: B }, reasons: [], risk: [], mode: 'platform', platform_review: { id: 'rev1', head: B } },
      } as any)),
    });
    const repBadPlat = await inventory(mkUnitApi(badPlatformPull), directTarget, [badPlatformPull], verifiedId, [], undefined, Date.parse('2025-04-03T00:00:00Z'), notesStub);
    expect(repBadPlat.landNow).toEqual([]);
    expect(repBadPlat.rows[0]!.reasons).toContain('ship_receipt');

    const badExPull = mkPull(1, {
      headRefOid: B, headRefName: 'work1',
      body: renderReceiptBlock(orderReceipt({
        schema_version: 1, pr: 1, head: B, base: 'main', review_loop_exception: { reason: 'legacy' },
      } as any)),
    });
    const repBadEx = await inventory(mkUnitApi(badExPull), directTarget, [badExPull], verifiedId, [], undefined, Date.parse('2025-04-03T00:00:00Z'), notesStub);
    expect(repBadEx.landNow).toEqual([]);
    expect(repBadEx.rows[0]!.reasons).toContain('ship_receipt');

    // Red-team #5: empty gate_scan.head '' blocks unfetched READY; an older receipt's targeted record never does
    const emptyScanHeadPull = mkPull(1, {
      headRefOid: B, headRefName: 'work1',
      body: renderReceiptBlock(orderReceipt({
        schema_version: 1, pr: 1, head: B, base: 'main', gstack_version: '1.112.0.0',
        review_depth: { depth: 'light', class: 'code', runtime_lines: 5, rules: 'h', base: A, registry: A, gate_scan: { tagged: 0, head: '' }, reasons: [], risk: [], mode: 'lean' },
      } as any)),
    });
    const repEmptyScan = await inventory(mkUnitApi(emptyScanHeadPull), directTarget, [emptyScanHeadPull], verifiedId, [], undefined, Date.parse('2025-04-03T00:00:00Z'), notesStub);
    expect(repEmptyScan.landNow).toEqual([]);
    expect(repEmptyScan.rows[0]!.reasons).toContain('ship_receipt');

    const badTargetedPull = mkPull(1, {
      headRefOid: B, headRefName: 'work1',
      body: renderReceiptBlock(orderReceipt({
        schema_version: 1, pr: 1, head: B, base: 'main', gstack_version: '1.112.0.0',
        review_depth: { depth: 'full', class: 'gate', runtime_lines: 20, rules: 'h', base: A, registry: A, gate_scan: { tagged: 1, head: B }, reasons: ['gate-class'], risk: [], mode: 'lean' },
        review_targeted: { classes: ['gate'], rules: 'r', brief_sha: 'b', product_patch_id: A, status: 'failed', findings: 1, raised_by: 'targeted' },
      } as any)),
    });
    const repBadTargeted = await inventory(mkUnitApi(badTargetedPull), directTarget, [badTargetedPull], verifiedId, [], undefined, Date.parse('2025-04-03T00:00:00Z'), notesStub);
    expect(repBadTargeted.rows[0]!.reasons).not.toContain('ship_receipt');
  }, 45_000);

  test('Pass-2 #7: missing GraphQL notes blobs fail closed, missing alias fails closed, malformed freeze fails closed, and gitEnv runs under C locale', async () => {
    const repo = 'example/app';
    const blobSha = '4'.repeat(40);
    const targetOid = '5'.repeat(40);

    // 7a. noteBlobsByOid must throw MQ_INCOMPLETE when GraphQL returns null for a blob already proven in notesTree
    const nullBlobApi = new GitHub(repo, () => ({
      status: 0, stdout: JSON.stringify({ data: { repository: { b0: null } } }), stderr: '',
    }));
    expect(() => nullBlobApi.noteBlobsByOid([{ targetOid, blobSha }])).toThrow(Failure);

    // 7b. noteBlobs must throw MQ_INCOMPLETE when GraphQL response omits an expected alias (no own property)
    const missingAliasApi = new GitHub(repo, (args: string[]) => {
      const joined = args.join(' ');
      if (joined.includes('git/trees/')) return { status: 1, stdout: '', stderr: 'HTTP 404' };
      if (joined.includes('entries { name type }')) return { status: 0, stdout: JSON.stringify({ data: { repository: { object: { entries: [] } } } }), stderr: '' };
      return { status: 0, stdout: JSON.stringify({ data: { repository: {} } }), stderr: '' };
    });
    expect(() => missingAliasApi.noteBlobs(A, [targetOid])).toThrow(Failure);

    // 7c. gitRaw sets LC_ALL=C (smoke check)
    const ver = gitRaw('--version');
    expect(ver.status).toBe(0);
    expect(ver.stdout).toMatch(/^git version /);

    // 7c2. noteBlobsByOidAsync and noteBlobsAsync fail closed identically
    await expect(nullBlobApi.noteBlobsByOidAsync([{ targetOid, blobSha }])).rejects.toThrow(Failure);
    await expect(missingAliasApi.noteBlobsAsync(A, [targetOid])).rejects.toThrow(Failure);

    // 7c3. resolveNotesSource fails closed when ls-remote origin and GraphQL notesRef disagree
    const cwdBefore = process.cwd();
    const mismatchRoot = mkdtempSync(join(tmpdir(), 'mq-notes-mismatch-'));
    roots.push(mismatchRoot);
    try {
      const g = (...a: string[]) => execFileSync(REAL_GIT, a, { cwd: mismatchRoot, encoding: 'utf8', timeout: 10_000, env: gitEnv({ GIT_ALLOW_PROTOCOL: 'file' }) }).trim();
      g('init', '-q', '--bare', '-b', 'main', 'origin');
      g('init', '-q', '-b', 'main', 'work');
      g('-C', 'work', 'config', 'user.name', 'Test User');
      g('-C', 'work', 'config', 'user.email', 'test@example.com');
      g('-C', 'work', 'commit', '-qm', 'seed', '--allow-empty');
      g('-C', 'work', 'remote', 'add', 'origin', join(mismatchRoot, 'origin'));
      g('-C', 'work', 'push', '-q', 'origin', 'main');
      const head = g('-C', 'work', 'rev-parse', 'HEAD');
      g('-C', 'work', 'notes', '--ref=' + NOTES_REF, 'add', '-f', '-m', '{}', head);
      g('-C', 'work', 'push', '-q', 'origin', NOTES_REF + ':' + NOTES_REF);
      // Delete local notes ref so resolveNotesSource falls through to GraphQL notesRef
      g('-C', 'work', 'update-ref', '-d', NOTES_REF);
      process.chdir(join(mismatchRoot, 'work'));
      const disagreeApi = new GitHub(repo, () => ({
        status: 0,
        stdout: JSON.stringify({ data: { repository: { ref: { name: NOTES_REF, target: { oid: C } } } } }),
        stderr: '',
      }));
      const res = resolveNotesSource(disagreeApi, true, true);
      expect(res.ok).toBe(false);
      expect(res.mode).toBe('unavailable');
    } finally {
      process.chdir(cwdBefore);
    }

    // 7d. Malformed freeze-note JSON throws MQ_INCOMPLETE
    const directPolicy = { ...DEFAULT_POLICY, merge: 'direct' as const };
    const directTarget = { ...target, policy: directPolicy } as unknown as Target;
    const badFreezeNotes = {
      ok: true, mode: 'github' as const, remoteSha: C, matchedRef: null,
      prefetch() {}, async prefetchAsync() {},
      read<T>(_key: string, strict = false) {
        if (strict) throw new Failure('MQ_INCOMPLETE', 'Malformed JSON in freeze note');
        return null as T | null;
      },
      listReady: () => [],
    };
    const fakeApi = {
      checks: () => [{ id: 'c1', name: 'ci', isRequired: true, status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2025-04-01T00:05:00Z', link: 'https://ci/1' }],
      gate: async () => ({ verdict: 'PASS', sha: B, lines: [] }),
      list: (_b: string, _h: boolean, out: Pull[]) => { out.push(mkPull(1, { headRefOid: B })); },
    } as unknown as GitHub;
    await expect(
      inventory(fakeApi, directTarget, [mkPull(1, { headRefOid: B })], verifiedId, [], undefined, Date.parse('2025-04-03T00:00:00Z'), badFreezeNotes),
    ).rejects.toThrow(Failure);
  });

  test.skipIf(process.platform === 'win32')('Pass-2 #7e: baseMoved mid-scan downgrades eligible non-stamp/train rows to unknown base_changed and clears command', async () => {
    const f = cliFixture({ n: 1, noRequiredChecks: true, forceGatePass: true });
    f.git('-C', 'one', 'commit', '-qm', 'next base', '--allow-empty');
    const pin2 = f.git('-C', 'one', 'rev-parse', 'HEAD');
    f.git('-C', 'one', 'push', '-q', 'origin', 'main');
    f.update({ pin: f.pin, head: f.pin, n: 1, noRequiredChecks: true, forceGatePass: true, movePinAfterList: pin2 });
    const res = await f.run('drain --dry-run', 'one', true);
    expect(res.exit).toBe(0);
    expect(res.data.landNow).toEqual([]);
    expect(res.data.rows[0].state).toBe('unknown');
    expect(res.data.rows[0].reasons).toContain('base_changed');
    expect(res.data.rows[0].command).toBeNull();
    expect(res.data.coverage.baseMoved).toEqual({ from: f.pin, to: pin2 });

    // Also verify retro handoffExtraction distinguishes bare (no_handoff_source) vs --handoff notes (all-heads)
    f.update({ pin: pin2, head: pin2, n: 1, merged: true, noRequiredChecks: true });
    const bareRetro = await f.run('retro --since 2025-04-01 --until 2025-04-03', 'one', true);
    expect(bareRetro.exit).toBe(0);
    expect(bareRetro.data.retro.handoffExtraction).toMatchObject({
      source: 'unknown', scope: 'none', exhaustive: false, missingStartsReason: 'no_handoff_source',
    });
    const repoKey = createHash('sha256').update('https://github.com/example/app').digest('hex').slice(0, 16);
    pushTrainNote(f, { schema: 1, kind: 'ready', repo_key: repoKey, pr: '1', head: pin2, base_sha: pin2, ready_at: '2025-04-01T23:00:00Z', updated_at: '2025-04-01T23:00:00Z' }, 'one');
    f.git('-C', 'one', 'fetch', '-q', 'origin', '+' + NOTES_REF + ':' + NOTES_REMOTE_REF);
    const notesRetro = await f.run('retro --since 2025-04-01 --until 2025-04-03 --handoff notes', 'one', true);
    expect(notesRetro.exit).toBe(0);
    expect(notesRetro.data.retro.handoffExtraction).toMatchObject({
      source: 'notes:gstack-trains', scope: 'all-heads', exhaustive: true, candidateBodiesIncluded: true, missingStartsReason: 'genuinely_unavailable_in_source',
    });
  }, 45_000);

  test('Pass-1 review fixes: identity non-bot/403 hardening, evaluateCheckSuites full branch matrix, and true async checksBatchAsync/noteBlobsAsync paths', async () => {
    const repo = 'example/app';
    // Red-team #3a: non-bot human with null viewerPermission + all-false REST permissions -> insufficient (NONE), never calls /collaborators
    let collabCalls = 0;
    const mkIdApi = (actor: string, repoStatus: number, perms: Record<string, boolean> | null) => new GitHub(repo, (args: string[]) => {
      const joined = args.join(' ');
      if (joined.includes('viewerPermission')) {
        return { status: 0, stdout: JSON.stringify({ data: { viewer: { login: actor }, repository: { nameWithOwner: repo, viewerPermission: null, defaultBranchRef: { name: 'main' } } } }), stderr: '' };
      }
      if (args[1] === 'repos/' + repo) {
        return repoStatus === 200
          ? { status: 0, stdout: JSON.stringify({ full_name: repo, permissions: perms }), stderr: '' }
          : { status: 1, stdout: '', stderr: 'gh: HTTP ' + repoStatus };
      }
      if (args[1] === 'user') return { status: 0, stdout: JSON.stringify({ login: 'garrytan', type: 'User' }), stderr: '' };
      if (args[1]?.includes('/collaborators/')) {
        collabCalls++;
        return { status: 0, stdout: JSON.stringify({ permission: 'admin', user: { login: 'garrytan' } }), stderr: '' };
      }
      return { status: 1, stdout: '', stderr: 'HTTP 404' };
    });

    const humanAllFalse = mkIdApi('garrytan', 200, { admin: false, maintain: false, push: false, triage: false, pull: false }).identity();
    expect(humanAllFalse.authority).toBe('insufficient');
    expect(humanAllFalse.permission).toBe('NONE');
    expect(collabCalls).toBe(0);

    const bot403 = mkIdApi('capy-ai[bot]', 403, null).identity();
    expect(bot403.authority).toBe('unknown');
    expect(collabCalls).toBe(0);

    const botAppSentinel = mkIdApi('capy-ai[bot]', 200, { admin: false, maintain: false, push: false, triage: false, pull: false }).identity();
    expect(botAppSentinel.authority).toBe('verified');
    expect(botAppSentinel.authenticatedUser).toBe('garrytan');
    expect(collabCalls).toBe(1);

    // Red-team #4 & Specialist #2: direct evaluateCheckSuites coverage for every fail-closed & per-suite linked branch
    const passCheck = (sid: string): Check => ({
      id: 'cr-' + sid, name: 'ci', isRequired: true, status: 'COMPLETED', conclusion: 'SUCCESS',
      completedAt: '2025-04-01T00:00:00Z', link: 'https://ci/1', checkSuite: { id: sid, app: { slug: 'github-actions' } },
    });
    expect(evaluateCheckSuites(null, []).kind).toBe('fallback');
    expect(evaluateCheckSuites({ totalCount: -1, pageInfo: { hasNextPage: false }, nodes: [] }, []).kind).toBe('fallback');
    expect(evaluateCheckSuites({ totalCount: 0, pageInfo: null, nodes: [] }, []).kind).toBe('fallback');
    expect(evaluateCheckSuites({ totalCount: 2, pageInfo: { hasNextPage: false }, nodes: [] }, []).kind).toBe('fallback');
    expect(evaluateCheckSuites({ totalCount: 1, pageInfo: { hasNextPage: false }, nodes: [null] }, []).kind).toBe('fallback');
    expect(evaluateCheckSuites({ totalCount: 1, pageInfo: { hasNextPage: false }, nodes: [{ id: 's1', status: 'COMPLETED', checkRuns: { totalCount: -1 } }] }, []).kind).toBe('fallback');
    expect(evaluateCheckSuites({ totalCount: 2, pageInfo: { hasNextPage: false }, nodes: [
      { id: 'dup', status: 'COMPLETED', conclusion: 'SUCCESS', checkRuns: { totalCount: 0 } },
      { id: 'dup', status: 'COMPLETED', conclusion: 'SUCCESS', checkRuns: { totalCount: 0 } },
    ] }, []).kind).toBe('fallback');
    expect(evaluateCheckSuites({ totalCount: 0, pageInfo: { hasNextPage: false }, nodes: [] }, [passCheck('s1')]).kind).toBe('fallback');
    expect(evaluateCheckSuites({
      totalCount: 1, pageInfo: { hasNextPage: false },
      nodes: [{ id: 's1', status: 'IN_PROGRESS', conclusion: null, workflowRun: { databaseId: 1, runAttempt: 1 }, checkRuns: { totalCount: 0 } }],
    }, [passCheck('s1')])).toEqual({ kind: 'fallback', reason: 'workflow_run_in_flight_no_jobs' });
    expect(evaluateCheckSuites({
      totalCount: 1, pageInfo: { hasNextPage: false },
      nodes: [{ id: 's1', status: 'IN_PROGRESS', conclusion: null, workflowRun: null, checkRuns: { totalCount: 0 } }],
    }, [])).toEqual({ kind: 'fallback', reason: 'check_suite_in_progress_no_jobs' });
    expect(evaluateCheckSuites({
      totalCount: 1, pageInfo: { hasNextPage: false },
      nodes: [{ id: 's1', status: 'COMPLETED', conclusion: 'FAILURE', workflowRun: null, app: { slug: 'custom-app' }, checkRuns: { totalCount: 0 } }],
    }, [])).toEqual({ kind: 'failed', name: 'custom-app (suite s1, no jobs)' });
    expect(evaluateCheckSuites({
      totalCount: 1, pageInfo: { hasNextPage: false },
      nodes: [{ id: 's1', status: 'COMPLETED', conclusion: 'FAILURE', workflowRun: null, checkRuns: { totalCount: 1 } }],
    }, [passCheck('s1')])).toEqual({ kind: 'fallback', reason: 'failed_suite_needs_gate' });
    // A later run whose only job was skipped checked nothing, so the failed run before it still counts; a later run that passed replaces it
    const titleRun = (id: string, databaseId: number, conclusion: string, totalCount: number) => ({
      id, status: 'COMPLETED', conclusion, checkRuns: { totalCount },
      workflowRun: { databaseId, runAttempt: 1, event: 'pull_request_target', createdAt: `2025-04-01T00:0${databaseId}:00Z`, workflow: { id: 'W1', name: 'Plain title' } },
    });
    const afterFailure = (conclusion: string) => evaluateCheckSuites(
      { totalCount: 2, pageInfo: { hasNextPage: false }, nodes: [titleRun('F', 1, 'FAILURE', 0), titleRun('L', 2, conclusion, 1)] },
      [{ ...passCheck('L'), conclusion }],
    );
    expect(afterFailure('SKIPPED')).toMatchObject({ kind: 'failed', name: 'Plain title (run 1, no jobs)' });
    expect(afterFailure('SUCCESS')).toEqual({ kind: 'ok' });
    // Per-suite linked checkSuite.id catches second suite S2 whose runs are missing from rollup even though S1 is present
    expect(evaluateCheckSuites({
      totalCount: 2, pageInfo: { hasNextPage: false },
      nodes: [
        { id: 'S1', status: 'COMPLETED', conclusion: 'SUCCESS', checkRuns: { totalCount: 1 } },
        { id: 'S2', status: 'COMPLETED', conclusion: 'SUCCESS', checkRuns: { totalCount: 1 } },
      ],
    }, [passCheck('S1')])).toEqual({ kind: 'fallback', reason: 'suite_runs_missing_from_rollup' });
    // Per-suite linked checkSuite.id catches S2 CANCELLED missing from rollup even when S1 had a CANCELLED run
    expect(evaluateCheckSuites({
      totalCount: 2, pageInfo: { hasNextPage: false },
      nodes: [
        { id: 'S1', status: 'COMPLETED', conclusion: 'CANCELLED', checkRuns: { totalCount: 1 } },
        { id: 'S2', status: 'COMPLETED', conclusion: 'CANCELLED', checkRuns: { totalCount: 1 } },
      ],
    }, [
      { id: 'c1', name: 'ci', isRequired: true, status: 'COMPLETED', conclusion: 'CANCELLED', completedAt: '2025-04-01T00:00:00Z', link: 'https://ci/1', checkSuite: { id: 'S1' } },
      passCheck('S2'),
    ])).toEqual({ kind: 'fallback', reason: 'cancelled_suite_unseen_in_rollup' });

    // Specialist #1 & Red-team #6: true async runner exercises checksBatchAsync (splitting, overflow + suitesOut nulling, MQ_RATE_LIMIT precedence over unsupported) and noteBlobsByOidAsync
    const asyncPulls = Array.from({ length: 24 }, (_, i) => mkPull(i + 1, { headRefOid: String(i + 1).padStart(40, 'c') }));
    const asyncSplitSizes: number[] = [];
    const asyncApi = new GitHub(repo, () => ({ status: 1, stdout: '', stderr: 'sync must not run' }), async (args: string[]) => {
      const joined = args.join(' ');
      if (joined.includes('c0: object(expression:')) {
        const oids = args.filter(a => /^oid\d+=/.test(a)).map(a => a.split('=')[1]!);
        asyncSplitSizes.push(oids.length);
        if (oids.length > 10) {
          return { status: 1, stdout: JSON.stringify({ errors: [{ type: 'RESOURCE_LIMITS_EXCEEDED', message: 'Resource limits for this query exceeded.' }] }), stderr: 'gh: Resource limits for this query exceeded.' };
        }
        const repoObj: Record<string, unknown> = {};
        oids.forEach((oid, idx) => {
          repoObj['c' + idx] = oid === asyncPulls[0]!.headRefOid
            ? {
                oid,
                statusCheckRollup: { contexts: { totalCount: 2, pageInfo: { hasNextPage: true, endCursor: 'p1' }, nodes: [{ id: 'a1', name: 'ci', isRequired: true, status: 'COMPLETED', conclusion: 'SUCCESS', link: '' }] } },
                checkSuites: { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
              }
            : {
                oid,
                statusCheckRollup: { contexts: { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } },
                checkSuites: { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
              };
        });
        return { status: 0, stdout: JSON.stringify({ data: { repository: repoObj } }), stderr: '' };
      }
      if (joined.includes('after:$cursor')) {
        const page2 = joined.includes('cursor=p1');
        return {
          status: 0,
          stdout: JSON.stringify({
            data: {
              repository: {
                object: {
                  oid: asyncPulls[0]!.headRefOid,
                  statusCheckRollup: {
                    contexts: page2
                      ? { totalCount: 2, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ id: 'a2', name: 'lint', isRequired: true, status: 'COMPLETED', conclusion: 'SUCCESS', link: '' }] }
                      : { totalCount: 2, pageInfo: { hasNextPage: true, endCursor: 'p1' }, nodes: [{ id: 'a1', name: 'ci', isRequired: true, status: 'COMPLETED', conclusion: 'SUCCESS', link: '' }] },
                  },
                },
              },
            },
          }),
          stderr: '',
        };
      }
      if (joined.includes('object(oid:')) {
        return { status: 0, stdout: JSON.stringify({ data: { repository: { b0: null } } }), stderr: '' };
      }
      return { status: 1, stdout: '', stderr: 'HTTP 404' };
    });
    const suitesOut = new Map<number, any>();
    const asyncMap = await asyncApi.checksBatchAsync(asyncPulls, { includeSuites: true, suitesOut });
    expect(asyncMap?.size).toBe(24);
    expect(asyncMap?.get(1)?.map(c => c.id)).toEqual(['a1', 'a2']);
    expect(suitesOut.get(1)).toBeNull();
    expect(asyncSplitSizes.some(n => n <= 10)).toBe(true);
    await expect(asyncApi.noteBlobsByOidAsync([{ targetOid: A, blobSha: B }])).rejects.toThrow(Failure);

    // Red-team #6: MQ_RATE_LIMIT thrown by one chunk MUST NOT be swallowed when another chunk concurrently returns unsupported
    let chunkCall = 0;
    const rlRaceApi = new GitHub(repo, (args: string[]) => {
      if (args[0] === 'api' && args[1] === 'rate_limit') return { status: 0, stdout: '1800000000', stderr: '' };
      return { status: 1, stdout: '', stderr: 'HTTP 404' };
    }, async () => {
      const n = ++chunkCall;
      if (n === 1) {
        return { status: 1, stdout: '', stderr: 'gh: API rate limit exceeded (HTTP 429)' };
      }
      return { status: 0, stdout: JSON.stringify({ data: { repository: {} } }), stderr: '' };
    });
    let rlErr: unknown;
    try {
      await rlRaceApi.checksBatchAsync(asyncPulls, { includeSuites: true });
    } catch (e) { rlErr = e; }
    expect(rlErr).toBeInstanceOf(Failure);
    expect((rlErr as Failure).code).toBe('MQ_RATE_LIMIT');
  });

  test('Pass-2 review fixes: verifyUnfetchedReceiptDepth enforces risk:auth/money/secret, declared vs detected risk, gate_scan.tagged>0 vs class:gate, classifier errors, depthFor parity, and platformFits', () => {
    const baseRd = (over: Record<string, unknown> = {}) => ({
      depth: 'full', class: 'code', runtime_lines: 10, rules: 'r', base: A, registry: A,
      gate_scan: { tagged: 0, head: B }, reasons: ['runtime=10'], risk: [], mode: 'lean', ...over,
    });
    const mkReceipt = (over: Record<string, unknown> = {}) => orderReceipt({
      schema_version: 1, pr: 1, head: B, base: 'main', gstack_version: '1.112.0.0',
      review_depth: baseRd(), ...over,
    } as any);

    // 1. risk:auth (both via rd.risk and reasons without trailing space) needs no targeted record
    expect(verifyUnfetchedReceiptDepth(mkReceipt({
      review_depth: baseRd({ reasons: ['risk:auth', 'runtime=10'], risk: ['auth'] }),
    }), B, DEFAULT_POLICY)).toEqual([]);

    // 2. --declare-risk sets risk:['auth'], declared:['auth'], detected:[] needs none either
    expect(verifyUnfetchedReceiptDepth(mkReceipt({
      review_depth: baseRd({ reasons: ['risk:auth', 'runtime=10'], risk: ['auth'], declared: ['auth'], detected: [] }),
    }), B, DEFAULT_POLICY)).toEqual([]);

    // 3. class:'gate' with gate_scan.tagged === 0 needs none
    expect(verifyUnfetchedReceiptDepth(mkReceipt({
      review_depth: baseRd({ class: 'gate', gate_scan: { tagged: 0, head: B }, reasons: ['gate-class', 'runtime=10'] }),
    }), B, DEFAULT_POLICY)).toEqual([]);

    // 4. class:'gate' with gate_scan.tagged === 1 needs none, and a class below gate still blocks
    expect(verifyUnfetchedReceiptDepth(mkReceipt({
      review_depth: baseRd({ class: 'gate', gate_scan: { tagged: 1, head: B }, reasons: ['gate-class', 'runtime=10'] }),
    }), B, DEFAULT_POLICY)).toEqual([]);
    expect(verifyUnfetchedReceiptDepth(mkReceipt({
      review_depth: baseRd({ class: 'code', depth: 'light', gate_scan: { tagged: 1, head: B }, reasons: ['runtime=10'] }),
    }), B, DEFAULT_POLICY).some(p => p.includes('below required full depth'))).toBe(true);

    // 5. Classifier error in rd.reasons (error:scope_error) still needs full depth, with or without an older targeted record
    expect(verifyUnfetchedReceiptDepth(mkReceipt({
      review_depth: baseRd({ reasons: ['error:scope_error', 'runtime=10'] }),
      review_targeted: { status: 'done', classes: ['gate'] },
    }), B, DEFAULT_POLICY)).toEqual([]);
    expect(verifyUnfetchedReceiptDepth(mkReceipt({
      review_depth: baseRd({ depth: 'light', reasons: ['error:scope_error', 'runtime=10'] }),
      review_targeted: { status: 'done', classes: ['money', 'gate', 'auth', 'secret'] },
    }), B, DEFAULT_POLICY).some(p => p.includes('below required full depth'))).toBe(true);
    expect(verifyUnfetchedReceiptDepth(mkReceipt({
      review_depth: baseRd({ reasons: ['error:scope_error', 'runtime=10'] }),
      review_targeted: { status: 'done', classes: ['money', 'gate', 'auth', 'secret'] },
    }), B, DEFAULT_POLICY)).toEqual([]);

    // 6. depthFor parity: light/standard depth rejected whenever class==='gate', risk non-empty, gate_scan.tagged>0, or error:*
    expect(verifyUnfetchedReceiptDepth(mkReceipt({
      review_depth: baseRd({ depth: 'light', class: 'gate', reasons: ['gate-class', 'runtime=10'] }),
    }), B, DEFAULT_POLICY).some(p => p.includes('below required full depth'))).toBe(true);
    expect(verifyUnfetchedReceiptDepth(mkReceipt({
      review_depth: baseRd({ depth: 'standard', risk: ['auth'], reasons: ['risk:auth', 'runtime=10'] }),
      review_targeted: { status: 'done', classes: ['auth'] },
    }), B, DEFAULT_POLICY).some(p => p.includes('below required full depth'))).toBe(true);
    expect(verifyUnfetchedReceiptDepth(mkReceipt({
      review_depth: baseRd({ depth: 'light', reasons: ['error:binary_code_path', 'runtime=10'] }),
    }), B, DEFAULT_POLICY).some(p => p.includes('below required full depth'))).toBe(true);

    // 7. platform depth requires review.platform==='on', docs/tests class, runtime_lines===0, no risk/gate/errors, and matching platform_review
    const platformOn = { ...DEFAULT_POLICY, review: { ...DEFAULT_POLICY.review, platform: 'on' as const } };
    expect(verifyUnfetchedReceiptDepth(mkReceipt({
      review_depth: baseRd({ depth: 'platform', class: 'code', runtime_lines: 5, platform_review: { id: 'r1', head: B } }),
    }), B, platformOn).some(p => p.includes('platform review depth is invalid'))).toBe(true);
    expect(verifyUnfetchedReceiptDepth(mkReceipt({
      review_depth: baseRd({ depth: 'platform', class: 'docs', runtime_lines: 0, reasons: ['runtime=0'], platform_review: { id: 'r1', head: B } }),
    }), B, platformOn)).toEqual([]);
  });

  test('Pass-3 blockers: same-checkSuite.id concurrent workflow jobs never collapse or reconcile as superseded, and evaluateCheckSuites fails closed on unlinked/mixed/partial/invalid-attempt suites', () => {
    // Blocker #1a: Two concurrent live jobs in the SAME checkSuite.id ('S1') with identical display name 'build'
    const s1Fail: Check = {
      id: 'CR1', databaseId: 1001, name: 'build', status: 'COMPLETED', conclusion: 'FAILURE',
      startedAt: '2026-05-01T10:00:00Z', completedAt: '2026-05-01T10:01:00Z',
      link: 'https://github.com/o/r/actions/runs/500/job/1001', isRequired: true,
      checkSuite: { id: 'S1', app: { slug: 'github-actions', id: 'A1' }, workflowRun: { workflow: { id: 'WF1', name: 'CI' } } },
    };
    const s1Pass: Check = {
      ...s1Fail, id: 'CR2', databaseId: 1002, conclusion: 'SUCCESS', completedAt: '2026-05-01T10:02:00Z',
      link: 'https://github.com/o/r/actions/runs/500/job/1002',
    };
    const effSameSuite = latestChecks([s1Fail, s1Pass]);
    expect(effSameSuite.map(c => c.id)).toEqual(['CR1', 'CR2']);
    expect(supersededDroppedChecks([s1Fail, s1Pass], effSameSuite).size).toBe(0);
    // Even if an external caller dropped CR1 while keeping CR2 from S1, supersededDroppedChecks never treats same-suite CR1 as superseded
    expect(supersededDroppedChecks([s1Fail, s1Pass], [s1Pass]).size).toBe(0);

    // Blocker #1b: Same-suite pending job starting AFTER failed sibling must not hide failed sibling
    const s1Pending: Check = {
      ...s1Fail, id: 'CR_PEND', databaseId: 1003, status: 'IN_PROGRESS', conclusion: undefined,
      startedAt: '2026-05-01T10:02:00Z', completedAt: undefined,
      link: 'https://github.com/o/r/actions/runs/500/job/1003',
    };
    expect(latestChecks([s1Fail, s1Pending]).map(c => c.id)).toEqual(['CR1', 'CR_PEND']);

    // Blocker #1c: Newer workflow run (distinct checkSuite.id 'S2') DOES legitimately supersede older suite 'S1'
    const s2Pass: Check = {
      ...s1Fail, id: 'CR3', databaseId: 2001, conclusion: 'SUCCESS',
      startedAt: '2026-05-01T10:10:00Z', completedAt: '2026-05-01T10:11:00Z',
      link: 'https://github.com/o/r/actions/runs/501/job/2001',
      checkSuite: { id: 'S2', app: { slug: 'github-actions', id: 'A1' }, workflowRun: { workflow: { id: 'WF1', name: 'CI' } } },
    };
    const effNewSuite = latestChecks([s1Fail, s2Pass]);
    expect(effNewSuite.map(c => c.id)).toEqual(['CR3']);
    expect(supersededDroppedChecks([s1Fail, s2Pass], effNewSuite).has('build\0fail\0https://github.com/o/r/actions/runs/500/job/1001')).toBe(true);

    // Blocker #2a: CheckRun whose checkSuite.id is absent from suiteIds fails closed to fallback
    const mkRun = (id: string, sid?: string): Check => ({
      id, name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS', link: '', isRequired: true,
      ...(sid ? { checkSuite: { id: sid, app: { slug: 'github-actions' } } } : {}),
    });
    expect(evaluateCheckSuites({
      totalCount: 1, pageInfo: { hasNextPage: false },
      nodes: [{ id: 'S1', status: 'COMPLETED', conclusion: 'SUCCESS', checkRuns: { totalCount: 1 } }],
    }, [mkRun('r1', 'S_OTHER')])).toEqual({ kind: 'fallback', reason: 'check_run_suite_unlinked' });

    // Blocker #2b: Mixed linked and unlinked CheckRuns fail closed to fallback
    expect(evaluateCheckSuites({
      totalCount: 2, pageInfo: { hasNextPage: false },
      nodes: [
        { id: 'S1', status: 'COMPLETED', conclusion: 'SUCCESS', checkRuns: { totalCount: 1 } },
        { id: 'S2', status: 'COMPLETED', conclusion: 'SUCCESS', checkRuns: { totalCount: 1 } },
      ],
    }, [mkRun('r1', 'S1'), mkRun('r2')])).toEqual({ kind: 'fallback', reason: 'check_run_suite_mixed' });

    // Blocker #2c: Unlinked CheckRuns across >1 suites with runCount > 0 fail closed to fallback
    expect(evaluateCheckSuites({
      totalCount: 2, pageInfo: { hasNextPage: false },
      nodes: [
        { id: 'S1', status: 'COMPLETED', conclusion: 'SUCCESS', checkRuns: { totalCount: 1 } },
        { id: 'S2', status: 'COMPLETED', conclusion: 'SUCCESS', checkRuns: { totalCount: 1 } },
      ],
    }, [mkRun('r1'), mkRun('r2')])).toEqual({ kind: 'fallback', reason: 'check_run_suite_ambiguous' });

    // Blocker #2d: Partial rollup where suiteRuns.length < runCount fails closed to fallback
    expect(evaluateCheckSuites({
      totalCount: 1, pageInfo: { hasNextPage: false },
      nodes: [{ id: 'S1', status: 'COMPLETED', conclusion: 'SUCCESS', checkRuns: { totalCount: 2 } }],
    }, [mkRun('r1', 'S1')])).toEqual({ kind: 'fallback', reason: 'suite_runs_missing_from_rollup' });

    // Blocker #2e: Workflow suite with missing/null/0/non-integer runAttempt fails closed to fallback
    for (const badAttempt of [undefined, null, 0, -1, 1.5]) {
      expect(evaluateCheckSuites({
        totalCount: 1, pageInfo: { hasNextPage: false },
        nodes: [{
          id: 'S1', status: 'COMPLETED', conclusion: 'SUCCESS', checkRuns: { totalCount: 1 },
          workflowRun: { databaseId: 1, runNumber: 1, runAttempt: badAttempt as any, workflow: { id: 'WF1', name: 'CI' } },
        }],
      }, [mkRun('r1', 'S1')])).toEqual({ kind: 'fallback', reason: 'workflow_run_attempt_invalid' });
    }

    // Positive control: linked suite with exact runCount match and runAttempt: 1 returns ok
    expect(evaluateCheckSuites({
      totalCount: 1, pageInfo: { hasNextPage: false },
      nodes: [{
        id: 'S1', status: 'COMPLETED', conclusion: 'SUCCESS', checkRuns: { totalCount: 2 },
        workflowRun: { databaseId: 1, runNumber: 1, runAttempt: 1, workflow: { id: 'WF1', name: 'CI' } },
      }],
    }, [mkRun('r1', 'S1'), mkRun('r2', 'S1')])).toEqual({ kind: 'ok' });
  });
});
