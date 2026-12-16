import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { noteBlobSha, readyHandoffEventsAsync, repoKeysFor, resolveNotesSource } from '../lib/merge-queue/notes';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync, spawnSync as rawSpawnSync } from 'node:child_process';
import { DEFAULT_POLICY } from '../lib/ship-policy';
import { orderReceipt, renderReceiptBlock } from '../lib/ship-receipt';
import { parse } from '../lib/merge-queue/cli';
import { evaluateChecks, inventory, latestChecks, requirements, resolveAuthority, type Row } from '../lib/merge-queue/inventory';
import { Failure, GitHub, mapConcurrent, type Check, type Pull, type Target } from '../lib/merge-queue/provider';
import { retro } from '../lib/merge-queue/retro';
import { noteName, NOTES_REF, NOTES_REMOTE_REF } from '../crew/lib/ship-queue-train-record';
import { gitEnv } from './helpers/git-env';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const cli = resolve(import.meta.dir, '../bin/gstack-merge-queue');
const A = 'a'.repeat(40), B = 'b'.repeat(40);
const target = {
  repo: 'example/app', base: 'main', pin: A, policy: DEFAULT_POLICY,
  access: { protected: false, update: null, reviews: null, classicReadable: true, classicChecks: [], rules: [], readable: true },
} as unknown as Target;

function realGit(): string {
  const r = rawSpawnSync('git', ['--exec-path'], { encoding: 'utf8', timeout: 10_000, env: process.env });
  const bin = join((r.stdout ?? '').trim(), process.platform === 'win32' ? 'git.exe' : 'git');
  return r.status === 0 && existsSync(bin) ? bin : (Bun.which('git') || '/usr/bin/git');
}
const REAL_GIT = realGit();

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

describe('merge-queue Capy regressions: GitHub App auth, superseded checks, cross-machine READY, retro depth, and 214+ PR scale/drift', () => {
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
