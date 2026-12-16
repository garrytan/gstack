import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync as rawSpawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { noteName, NOTES_REF, NOTES_REMOTE_REF } from '../crew/lib/ship-queue-train-record';
import { buildRow, locate } from '../lib/approval-record';
import { gateDispositionRow, recordGateDisposition } from '../lib/gate-dispositions';
import { evaluateCheckSuites, latestChecks, supersededDroppedChecks } from '../lib/merge-queue/check-suites';
import { inventory } from '../lib/merge-queue/inventory';
import { noteBlobSha, readyHandoffEventsAsync, repoKeysFor, resolveNotesSource } from '../lib/merge-queue/notes';
import { Failure, GitHub, gitRaw, mapConcurrent, runConcurrentPair, type Check, type Pull, type Target } from '../lib/merge-queue/provider';
import { verifyUnfetchedReceiptDepth } from '../lib/merge-queue/provider-helpers';
import { DEFAULT_POLICY } from '../lib/ship-policy';
import { orderReceipt, renderReceiptBlock } from '../lib/ship-receipt';
import { gitEnv } from './helpers/git-env';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const cli = resolve(import.meta.dir, '../bin/gstack-merge-queue');
const A = 'a'.repeat(40), B = 'b'.repeat(40), C = 'c'.repeat(40);
const target = {
  repo: 'example/app', base: 'main', pin: A, policy: DEFAULT_POLICY,
  access: { protected: false, update: null, reviews: null, classicReadable: true, classicChecks: [], rules: [], readable: true },
} as unknown as Target;
const verifiedId = {
  actor: 'keeper', permission: 'WRITE', authority: 'verified' as const,
  authoritySource: 'graphql.viewerPermission', defaultBase: 'main',
};

function realGit(): string {
  const r = rawSpawnSync('git', ['--exec-path'], { encoding: 'utf8', timeout: 10_000, env: process.env });
  const bin = join((r.stdout ?? '').trim(), process.platform === 'win32' ? 'git.exe' : 'git');
  return r.status === 0 && existsSync(bin) ? bin : (Bun.which('git') || '/usr/bin/git');
}
const REAL_GIT = realGit();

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

describe('GST-7034 Pass-2 regressions (failing-first against f5a639ac, passing on clean rebuild)', () => {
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
          workflowRun: { databaseId: 90, url: 'https://ci/runs/90', runNumber: 1, runAttempt: 1, createdAt: '2025-04-01T00:00:00Z', workflow: { id: 'WF_TESTS', name: 'Free Tests' } },
          checkRuns: { totalCount: 0 },
        },
        {
          id: 'CS_PASS', status: 'COMPLETED', conclusion: 'SUCCESS', createdAt: '2025-04-01T00:02:00Z',
          app: { slug: 'github-actions' },
          workflowRun: { databaseId: 100, url: 'https://ci/runs/100', runNumber: 2, runAttempt: 1, createdAt: '2025-04-01T00:02:00Z', workflow: { id: 'WF_TESTS', name: 'Free Tests' } },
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

    // Red-team #5: empty gate_scan.head '' and review_targeted status !== 'done' or missing gate class block unfetched READY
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
    expect(repBadTargeted.landNow).toEqual([]);
    expect(repBadTargeted.rows[0]!.reasons).toContain('ship_receipt');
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

    // 1. risk:auth (both via rd.risk and reasons without trailing space) requires targeted auth
    expect(verifyUnfetchedReceiptDepth(mkReceipt({
      review_depth: baseRd({ reasons: ['risk:auth', 'runtime=10'], risk: ['auth'] }),
    }), B, DEFAULT_POLICY).some(p => p.includes('required targeted review class auth'))).toBe(true);

    // 2. --declare-risk sets risk:['auth'], declared:['auth'], detected:[] -> must NOT falsely require targeted auth
    expect(verifyUnfetchedReceiptDepth(mkReceipt({
      review_depth: baseRd({ reasons: ['risk:auth', 'runtime=10'], risk: ['auth'], declared: ['auth'], detected: [] }),
    }), B, DEFAULT_POLICY)).toEqual([]);

    // 3. class:'gate' with gate_scan.tagged === 0 must NOT require targeted 'gate'
    expect(verifyUnfetchedReceiptDepth(mkReceipt({
      review_depth: baseRd({ class: 'gate', gate_scan: { tagged: 0, head: B }, reasons: ['gate-class', 'runtime=10'] }),
    }), B, DEFAULT_POLICY)).toEqual([]);

    // 4. class:'gate' with gate_scan.tagged === 1 without review_targeted MUST block
    expect(verifyUnfetchedReceiptDepth(mkReceipt({
      review_depth: baseRd({ class: 'gate', gate_scan: { tagged: 1, head: B }, reasons: ['gate-class', 'runtime=10'] }),
    }), B, DEFAULT_POLICY).some(p => p.includes('required targeted review class gate'))).toBe(true);

    // 5. Classifier error in rd.reasons (error:scope_error) forces all four targeted classes
    expect(verifyUnfetchedReceiptDepth(mkReceipt({
      review_depth: baseRd({ reasons: ['error:scope_error', 'runtime=10'] }),
      review_targeted: { status: 'done', classes: ['gate'] },
    }), B, DEFAULT_POLICY).some(p => p.includes('required targeted review class'))).toBe(true);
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
