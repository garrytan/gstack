import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import {
  FetchGitHubTransport,
  GitHubActionsHistoryClient,
  HistoryDiskCache,
  collectJobsForRuns,
  collectWorkflowRunsBisected,
  jobAttemptCacheKey,
  normalizeJob,
  type HistoryTransport,
  type TransportResponse,
} from '../lib/github-actions-history';
import { redactHttpCredentials, summarizeSafeHttpErrorBody } from '../lib/github-actions-normalize';
import { redactStderrText } from '../lib/ci-audit/report';
import { ciAuditMain } from '../lib/ci-audit/cli';
import { CiAuditError, type AuditReport } from '../lib/ci-audit/types';
import {
  listRunArtifacts,
  listRunArtifactsWithStatus,
  listRunJobs,
  listRunJobsWithStatus,
  listWorkflowRuns,
  listWorkflowRunsWithStatus,
  type GhClient,
} from '../scripts/lib/ci-history';

const tmpDirs: string[] = [];
afterAll(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

function makeDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
  tmpDirs.push(dir);
  return dir;
}

interface SyntheticRun {
  id: number;
  createdSec: number;
  workflowId: number;
  path: string;
}

/**
 * Emulates GitHub's real Actions runs API quirks:
 * - Hard 1,000-result cap per query (pages 1..10 at per_page=100)
 * - Clamped total_count at 2,500 regardless of how many runs exist in range
 */
function makeClampedRunsTransport(allRuns: SyntheticRun[], opts: { remaining?: number } = {}): {
  transport: HistoryTransport;
  calls: string[];
} {
  const calls: string[] = [];
  const transport: HistoryTransport = {
    getRateLimitSnapshot: () => ({ remaining: opts.remaining ?? 5000, resetAtMs: Date.now() + 3600_000 }),
    async getJson(apiPath: string): Promise<TransportResponse> {
      calls.push(apiPath);
      const u = new URL(`https://api.github.com/${apiPath}`);
      if (u.pathname === '/repos/acme/big-ci') {
        return { status: 200, data: { private: false, visibility: 'public', default_branch: 'main' }, headers: {} };
      }
      if (u.pathname === '/repos/acme/big-ci/actions/workflows') {
        return { status: 200, data: { total_count: 1, workflows: [{ id: 42, name: 'CI', path: '.github/workflows/ci.yml', state: 'active' }] }, headers: {} };
      }
      if (u.pathname === '/repos/acme/big-ci/pulls') {
        return { status: 200, data: [], headers: {} };
      }
      if (u.pathname === '/repos/acme/big-ci/actions/caches') {
        return { status: 200, data: { total_count: 0, actions_caches: [] }, headers: {} };
      }
      if (u.pathname === '/repos/acme/big-ci/contents/.github/workflows') {
        return { status: 200, data: [], headers: {} };
      }
      const runsMatch = u.pathname.match(/^\/repos\/[^/]+\/[^/]+\/actions\/workflows\/(\d+)\/runs$/);
      if (runsMatch) {
        const wfId = Number(runsMatch[1]);
        const perPage = Number(u.searchParams.get('per_page') ?? '100');
        const page = Number(u.searchParams.get('page') ?? '1');
        const created = u.searchParams.get('created') ?? '';
        const [startStr, endStr] = created.split('..');
        const startSec = startStr ? Math.floor(Date.parse(startStr) / 1000) : 0;
        const endSec = endStr ? Math.floor(Date.parse(endStr) / 1000) : Number.MAX_SAFE_INTEGER;
        const matching = allRuns.filter((r) => r.workflowId === wfId && r.createdSec >= startSec && r.createdSec <= endSec);
        const clampedTotal = Math.min(matching.length, 2500);
        const capped = matching.slice(0, 1000);
        const startIdx = (page - 1) * perPage;
        const slice = capped.slice(startIdx, startIdx + perPage);
        return {
          status: 200,
          headers: { 'x-ratelimit-remaining': String(opts.remaining ?? 5000) },
          data: {
            total_count: clampedTotal,
            workflow_runs: slice.map((r) => ({
              id: r.id,
              workflow_id: r.workflowId,
              path: r.path,
              name: 'CI',
              head_sha: `sha-${r.id}`,
              head_branch: 'main',
              event: 'push',
              status: 'completed',
              conclusion: 'success',
              run_attempt: 1,
              created_at: new Date(r.createdSec * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z'),
              updated_at: new Date((r.createdSec + 60) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z'),
              run_started_at: new Date(r.createdSec * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z'),
              pull_requests: [],
            })),
          },
        };
      }
      if (/\/attempts\/\d+\/jobs/.test(u.pathname)) {
        return { status: 200, data: { total_count: 0, jobs: [] }, headers: {} };
      }
      return { status: 404, data: { message: 'Not Found' }, headers: {} };
    },
  };
  return { transport, calls };
}

describe('lib/github-actions-history honest adaptive bisection & clamp-safe leaf sums', () => {
  test('20,000 runs across 7 days with 2,500 total_count clamp and 1,000-result cap yields exact 20,000 leaf sum', async () => {
    const startSec = Math.floor(Date.parse('2026-11-01T00:00:00Z') / 1000);
    const spanSec = 7 * 86_400 - 1;
    const total = 20_000;
    const runs: SyntheticRun[] = Array.from({ length: total }, (_, i) => ({
      id: 100_000 + i,
      createdSec: startSec + Math.floor((i * spanSec) / total),
      workflowId: 42,
      path: '.github/workflows/ci.yml',
    }));

    const { transport } = makeClampedRunsTransport(runs);
    const res = await collectWorkflowRunsBisected(transport, {
      repo: 'acme/big-ci',
      workflowId: 42,
      workflowPath: '.github/workflows/ci.yml',
      startIso: '2026-11-01T00:00:00Z',
      endIso: '2026-11-07T23:59:59Z',
      maxListCalls: 1000,
      deadlineMs: Date.now() + 60_000,
    });

    expect(res.truncated).toBe(false);
    expect(res.coverage).toBe('exact');
    expect(res.uncoveredRanges).toEqual([]);
    expect(res.runs.length).toBe(20_000);
    expect(new Set(res.runs.map((r) => r.id)).size).toBe(20_000);
  });

  test('unsplittable 1-second burst (>1,000 runs in 1s) reports lower_bound and exits 4 CI_AUDIT_TRUNCATED', async () => {
    const burstSec = Math.floor(Date.parse('2026-11-03T12:00:00Z') / 1000);
    const runs: SyntheticRun[] = Array.from({ length: 1250 }, (_, i) => ({
      id: 200_000 + i,
      createdSec: burstSec,
      workflowId: 42,
      path: '.github/workflows/ci.yml',
    }));
    const { transport } = makeClampedRunsTransport(runs);

    const res = await collectWorkflowRunsBisected(transport, {
      repo: 'acme/big-ci',
      workflowId: 42,
      workflowPath: '.github/workflows/ci.yml',
      startIso: '2026-11-03T11:59:58Z',
      endIso: '2026-11-03T12:00:02Z',
      maxListCalls: 200,
      deadlineMs: Date.now() + 30_000,
    });
    expect(res.truncated).toBe(true);
    expect(res.coverage).toBe('lower_bound');
    expect(res.uncoveredRanges.some((u) => u.reason === 'unsplittable_1s_burst')).toBe(true);
    expect(res.truncationFlags).toContain('unsplittable-1s-burst');

    // End-to-end CLI exits 4 CI_AUDIT_TRUNCATED without --allow-partial, and 0 with --allow-partial
    const dir = makeDir('ci-audit-burst-');
    let out = '';
    let err = '';
    const code = await ciAuditMain(
      ['run', '--repo', 'acme/big-ci', '--root', dir, '--since', '2026-11-03', '--until', '2026-11-03', '--no-cache', '--json'],
      { stdout: (s) => { out += s; }, stderr: (s) => { err += s; }, cwd: () => dir, transport },
    );
    expect(code).toBe(4);
    expect(err).toContain('CI_AUDIT_TRUNCATED');
    expect(err).toContain('1-second burst');
    const parsed = JSON.parse(out) as AuditReport;
    expect(parsed.coverage).toBe('lower_bound');
    expect(parsed.status).toBe('incomplete');

    let outAllow = '';
    const allowCode = await ciAuditMain(
      ['run', '--repo', 'acme/big-ci', '--root', dir, '--since', '2026-11-03', '--until', '2026-11-03', '--no-cache', '--allow-partial', '--json'],
      { stdout: (s) => { outAllow += s; }, stderr: () => {}, cwd: () => dir, transport },
    );
    expect(allowCode).toBe(0);
    expect((JSON.parse(outAllow) as AuditReport).coverage).toBe('lower_bound');
  });

  test('--max-list-calls cap exits 4 CI_AUDIT_TRUNCATED naming --max-list-calls; forced throw in run mode exits 70', async () => {
    const startSec = Math.floor(Date.parse('2026-11-01T00:00:00Z') / 1000);
    const runs: SyntheticRun[] = Array.from({ length: 3000 }, (_, i) => ({
      id: 300_000 + i,
      createdSec: startSec + i * 10,
      workflowId: 42,
      path: '.github/workflows/ci.yml',
    }));
    const { transport } = makeClampedRunsTransport(runs);
    const dir = makeDir('ci-audit-list-cap-');
    let err = '';
    const code = await ciAuditMain(
      ['run', '--repo', 'acme/big-ci', '--root', dir, '--since', '2026-11-01', '--until', '2026-11-02', '--max-list-calls', '3', '--no-cache', '--json'],
      { stdout: () => {}, stderr: (s) => { err += s; }, cwd: () => dir, transport },
    );
    expect(code).toBe(4);
    expect(err).toContain('CI_AUDIT_TRUNCATED');
    expect(err).toContain('--max-list-calls');

    // Forced internal throw in run mode -> exit 70 with redacted mode-0600 trace
    const stateRoot = makeDir('ci-audit-run70-');
    const prevState = process.env.GSTACK_STATE_ROOT;
    process.env.GSTACK_STATE_ROOT = stateRoot;
    const fakeSecret = ['ghp', 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8'].join('_');
    let err70 = '';
    try {
      const code70 = await ciAuditMain(
        ['run', '--repo', 'acme/big-ci', '--root', dir],
        {
          stdout: () => {},
          stderr: (s) => { err70 += s; },
          cwd: () => dir,
          onBeforeExecute: () => { throw new Error(`unexpected failure token=${fakeSecret}`); },
        },
      );
      expect(code70).toBe(70);
      expect(err70).toContain('CI_AUDIT_INTERNAL');
      const m = err70.match(/redacted trace written to ([^)]+)/);
      expect(m).not.toBeNull();
      const body = fs.readFileSync(m![1]!, 'utf8');
      expect(body).not.toContain(fakeSecret);
      if (process.platform !== 'win32') {
        expect(fs.statSync(m![1]!).mode & 0o777).toBe(0o600);
      }
    } finally {
      if (prevState === undefined) delete process.env.GSTACK_STATE_ROOT;
      else process.env.GSTACK_STATE_ROOT = prevState;
    }
  });

  test('FetchGitHubTransport retries 429 honoring Retry-After, never retries 401/404, and enforces preflight rate-limit guard', async () => {
    const slept: number[] = [];
    let attempt429 = 0;
    const mockFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/retry-ok')) {
        attempt429++;
        if (attempt429 === 1) {
          return new Response('rate limited', { status: 429, headers: { 'retry-after': '1', 'x-github-request-id': 'REQ-429' } });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'x-ratelimit-remaining': '10' } });
      }
      if (url.includes('/unauth')) {
        return new Response('Bad credentials', { status: 401, headers: { 'x-github-request-id': 'REQ-401' } });
      }
      if (url.includes('/repos/acme/missing')) {
        return new Response('Not Found', { status: 404, headers: { 'x-github-request-id': 'REQ-404' } });
      }
      if (url.includes('/server-err')) {
        return new Response('Bad Gateway', { status: 502, headers: { 'x-github-request-id': 'REQ-502' } });
      }
      return new Response(JSON.stringify({ total_count: 500 }), { status: 200, headers: { 'x-ratelimit-remaining': '2' } });
    }) as typeof fetch;

    const transport = new FetchGitHubTransport({
      token: 'test-tok',
      apiBaseUrl: 'https://api.example.test',
      sleep: async (ms) => { slept.push(ms); },
      fetchFn: mockFetch,
    });

    const ok = await transport.getJson('retry-ok');
    expect(ok.status).toBe(200);
    expect(slept).toEqual([1000]);

    await expect(transport.getJson('unauth')).rejects.toMatchObject({ code: 'CI_AUDIT_GH_UNAUTHENTICATED', exitCode: 3 });
    await expect(transport.getJson('repos/acme/missing')).rejects.toMatchObject({ code: 'CI_AUDIT_REPO_NOT_FOUND', exitCode: 3 });
    await expect(transport.getJson('server-err')).rejects.toMatchObject({ code: 'CI_AUDIT_GH_API_ERROR', exitCode: 3 });

    // Preflight low rate limit -> CI_AUDIT_RATE_LIMIT_LOW (exit 3)
    const client = new GitHubActionsHistoryClient(transport);
    await expect(
      client.preflightWorkflowCounts('acme/low', [{ id: 1, name: 'CI', path: '.github/workflows/ci.yml', state: 'active' }], '2026-11-01T00:00:00Z', '2026-11-07T23:59:59Z', 50),
    ).rejects.toMatchObject({ code: 'CI_AUDIT_RATE_LIMIT_LOW', exitCode: 3 });
  });

  test('collectJobsForRuns paginates all attempts 1..run_attempt, caches privately, and cache prune clears entries', async () => {
    const dir = makeDir('ci-audit-cache-repo-');
    const stateRoot = makeDir('ci-audit-cache-state-');
    const prevState = process.env.GSTACK_STATE_ROOT;
    process.env.GSTACK_STATE_ROOT = stateRoot;
    try {
      const cache = new HistoryDiskCache({ repoRoot: dir, stateRoot, maxMb: 10 });
      let httpCalls = 0;
      const transport: HistoryTransport = {
        async getJson(apiPath: string): Promise<TransportResponse> {
          httpCalls++;
          const m = apiPath.match(/attempts\/(\d+)\/jobs/);
          const att = Number(m?.[1] ?? 1);
          return {
            status: 200,
            headers: {},
            data: {
              jobs: [{ id: att * 10, name: `job-${att}`, status: 'completed', conclusion: att === 2 ? 'success' : 'failure', started_at: '2026-11-01T00:00:00Z', completed_at: '2026-11-01T00:05:00Z', labels: ['ubuntu-24.04'] }],
            },
          };
        },
      };
      const run = {
        id: 777, workflow_id: 1, workflow_path: '.github/workflows/ci.yml', name: 'CI',
        head_sha: 'abc', head_branch: 'main', head_repository_full_name: 'acme/app',
        event: 'push', status: 'completed', conclusion: 'success', run_attempt: 2,
        created_at: '2026-11-01T00:00:00Z', updated_at: '2026-11-01T00:10:00Z', run_started_at: '2026-11-01T00:00:00Z', pull_requests: [],
      };
      const first = await collectJobsForRuns(transport, { repo: 'acme/app', runs: [run], maxJobCalls: 20, deadlineMs: Date.now() + 30_000, cache });
      expect(first.jobsByRunAttempt.size).toBe(2);
      expect(httpCalls).toBe(2);

      // 2nd run reads entirely from private disk cache (0 HTTP calls)
      const second = await collectJobsForRuns(transport, { repo: 'acme/app', runs: [run], maxJobCalls: 20, deadlineMs: Date.now() + 30_000, cache });
      expect(second.jobsByRunAttempt.size).toBe(2);
      expect(httpCalls).toBe(2);

      let pruneOut = '';
      const pruneCode = await ciAuditMain(['cache', 'prune', '--all', '--json', '--root', dir], {
        stdout: (s) => { pruneOut += s; },
        stderr: () => {},
        cwd: () => dir,
      });
      expect(pruneCode).toBe(0);
      const pruned = JSON.parse(pruneOut);
      expect(pruned.removedFiles).toBe(2);
      expect(pruned.remainingFiles).toBe(0);
    } finally {
      if (prevState === undefined) delete process.env.GSTACK_STATE_ROOT;
      else process.env.GSTACK_STATE_ROOT = prevState;
    }
  });
});

describe('scripts/lib/ci-history.ts additive truncation honesty (backward-compatible)', () => {
  test('listWorkflowRuns, listRunJobs, and listRunArtifacts set non-enumerable .truncated while preserving array equality', () => {
    const mkRuns = (n: number) => Array.from({ length: n }, (_, i) => ({
      id: i + 1, run_attempt: 1, head_sha: 'abc', head_branch: 'main', event: 'push',
      status: 'completed', conclusion: 'success', created_at: '2026-11-05T00:00:00Z', updated_at: '2026-11-05T00:05:00Z',
    }));
    const mkJobs = (n: number) => Array.from({ length: n }, (_, i) => ({ id: i + 1, name: `j-${i}`, conclusion: 'success', started_at: null, completed_at: null }));
    const mkArts = (n: number) => Array.from({ length: n }, (_, i) => ({ id: i + 1, name: `a-${i}`, size_in_bytes: 10, expired: false }));

    const cappedClient: GhClient = {
      getJson(apiPath: string) {
        if (apiPath.includes('/runs?')) return { total_count: 500, workflow_runs: mkRuns(100) };
        if (apiPath.includes('/jobs?')) return { total_count: 500, jobs: mkJobs(100) };
        if (apiPath.includes('/artifacts?')) return { total_count: 500, artifacts: mkArts(100) };
        return {};
      },
      downloadZip() {},
    };

    let truncCallbackFired = false;
    const cappedRuns = listWorkflowRuns(cappedClient, 'o/r', 'ci.yml', { since: '2026-11-01T00:00:00Z', maxPages: 1, onTruncated: () => { truncCallbackFired = true; } });
    expect(cappedRuns.length).toBe(100);
    expect(cappedRuns.truncated).toBe(true);
    expect(truncCallbackFired).toBe(true);
    expect(listWorkflowRunsWithStatus(cappedClient, 'o/r', 'ci.yml', { since: '2026-11-01T00:00:00Z', maxPages: 1 }).truncated).toBe(true);

    const cappedJobs = listRunJobs(cappedClient, 'o/r', 1, 1, 1);
    expect(cappedJobs.truncated).toBe(true);
    expect(listRunJobsWithStatus(cappedClient, 'o/r', 1, 1, 1).truncated).toBe(true);

    const cappedArts = listRunArtifacts(cappedClient, 'o/r', 1, 1);
    expect(cappedArts.truncated).toBe(true);
    expect(listRunArtifactsWithStatus(cappedClient, 'o/r', 1, 1).truncated).toBe(true);

    const completeClient: GhClient = {
      getJson(apiPath: string) {
        if (apiPath.includes('/runs?')) return { total_count: 2, workflow_runs: mkRuns(2) };
        if (apiPath.includes('/jobs?')) return { total_count: 2, jobs: mkJobs(2) };
        if (apiPath.includes('/artifacts?')) return { total_count: 2, artifacts: mkArts(2) };
        return {};
      },
      downloadZip() {},
    };
    const okRuns = listWorkflowRuns(completeClient, 'o/r', 'ci.yml', { since: '2026-11-01T00:00:00Z' });
    expect(okRuns.truncated).toBe(false);
    expect(okRuns.map((r) => r.id)).toEqual([1, 2]);
    expect(listRunJobs(completeClient, 'o/r', 1).truncated).toBe(false);
    expect(listRunArtifacts(completeClient, 'o/r', 1).truncated).toBe(false);
  });
});

describe('Step 11 transport & preflight boundary hardening', () => {
  test('FetchGitHubTransport turns mid-request AbortError/TimeoutError near deadline into CI_AUDIT_TRUNCATED (--deadline-s)', async () => {
    let now = 1_000_000;
    const deadlineMs = now + 500;
    const transport = new FetchGitHubTransport({
      token: 'test-token',
      deadlineMs,
      nowMs: () => now,
      fetchFn: (async () => {
        now = deadlineMs + 10;
        const err = new Error('The operation was aborted due to timeout');
        err.name = 'TimeoutError';
        throw err;
      }) as unknown as typeof fetch,
    });

    let caught: unknown;
    try {
      await transport.getJson('repos/acme/app/actions/workflows/1/runs?per_page=100&page=1');
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(CiAuditError);
    expect((caught as CiAuditError).code).toBe('CI_AUDIT_TRUNCATED');
    expect((caught as CiAuditError).exitCode).toBe(4);
    expect((caught as CiAuditError).detail).toBe('--deadline-s');
  });

  test('preflightWorkflowCounts bounds calls by maxListCalls and records truncation', async () => {
    let calls = 0;
    const transport: HistoryTransport = {
      async getJson() {
        calls++;
        return { status: 200, headers: {}, data: { total_count: 5 } };
      },
    };
    const client = new GitHubActionsHistoryClient(transport);
    const workflows = Array.from({ length: 6 }, (_, i) => ({
      id: i + 1, name: `wf-${i + 1}`, path: `.github/workflows/wf-${i + 1}.yml`, state: 'active',
    }));
    const pre = await client.preflightWorkflowCounts(
      'acme/many',
      workflows,
      '2026-11-01T00:00:00Z',
      '2026-11-07T23:59:59Z',
      50,
      { maxListCalls: 2, deadlineMs: Date.now() + 60_000 },
    );
    expect(calls).toBe(2);
    expect(pre.listCallsUsed).toBe(2);
    expect(pre.truncated).toBe(true);
    expect(pre.truncationFlags).toContain('--max-list-calls');
    expect(pre.uncoveredRanges.length).toBe(4);
  });

  test('normalizeJob bounds untrusted fields and compacts unexecuted steps; v2 gzip cache enforces 16MB gunzip cap and v1-first prune', () => {
    const raw = {
      id: 42,
      name: 'x'.repeat(400),
      status: 'completed',
      conclusion: 'success',
      created_at: '2026-12-08T00:00:00Z',
      started_at: '2026-12-08T00:00:02Z',
      completed_at: '2026-12-08T00:00:30Z',
      labels: Array.from({ length: 50 }, (_, i) => 'lbl-' + i + '-' + 'y'.repeat(200)),
      steps: [
        { number: 1, name: 'unexecuted', conclusion: null, started_at: null, completed_at: null },
        ...Array.from({ length: 520 }, (_, i) => ({
          number: i + 2,
          name: 'step-' + i + '-' + 'z'.repeat(300),
          conclusion: 'success',
          started_at: '2026-12-08T00:00:02Z',
          completed_at: '2026-12-08T00:00:03Z',
        })),
      ],
    };
    const norm = normalizeJob(raw, 100, 1, 'CI');
    expect(norm.name.length).toBe(256);
    expect(norm.labels.length).toBe(32);
    expect(norm.labels[0]!.length).toBe(128);
    expect(norm.steps!.length).toBe(500);
    expect(norm.steps![0]!.name.startsWith('step-0-')).toBe(true);
    expect(norm.steps![0]!.name.length).toBe(256);
    expect(norm.created_at).toBe('2026-12-08T00:00:00Z');

    // v2 cache key + gzip round-trip + 16 MB gunzip bomb rejection + v1-first prune
    const dir = makeDir('ci-hist-v2cache-');
    const stateRoot = path.join(dir, 'state');
    const cache = new HistoryDiskCache({ repoRoot: dir, stateRoot });
    const now = Date.parse('2026-12-08T12:00:00Z');
    const v2Key = jobAttemptCacheKey(100, 1);
    expect(v2Key).toBe('jobs:v2:100:1');
    cache.set('acme/app', v2Key, [norm], now);
    expect(cache.has('acme/app', v2Key, now)).toBe(true);
    const roundTrip = cache.get<typeof norm[]>('acme/app', v2Key, now);
    expect(roundTrip?.length).toBe(1);
    expect(roundTrip![0]!.steps?.length).toBe(500);

    // Verify file on disk is actually gzip-compressed (.v2.json.gz)
    const repoCacheDir = fs.readdirSync(cache.cacheRoot).map((n) => path.join(cache.cacheRoot, n)).find((p) => fs.statSync(p).isDirectory())!;
    const v2Files = fs.readdirSync(repoCacheDir).filter((f) => f.endsWith('.v2.json.gz'));
    expect(v2Files.length).toBe(1);

    // Replace gzip file with a >16 MB decompressed bomb (tiny compressed zeros -> >17 MB uncompressed) -> cache.get must refuse cleanly!
    const bombBuf = zlib.gzipSync(Buffer.alloc(17 * 1024 * 1024, 0x20));
    fs.writeFileSync(path.join(repoCacheDir, v2Files[0]!), bombBuf);
    expect(cache.get('acme/app', v2Key, now)).toBeNull();

    // v1-first eviction priority: seed one large v1 entry (newer mtime) and one valid v2 entry (older mtime)
    const dir2 = makeDir('ci-hist-prune-');
    const cache2 = new HistoryDiskCache({ repoRoot: dir2, stateRoot: path.join(dir2, 'state') });
    cache2.set('acme/app', jobAttemptCacheKey(200, 1), [{ id: 1, pad: 'a'.repeat(50_000) }], now - 10_000);
    cache2.set('acme/app', 'jobs:200:1', [{ id: 1, pad: 'b'.repeat(600_000) }], now);
    // Prune with a tight maxMb that forces eviction -> v1 must be evicted while v2 survives!
    const pruned = cache2.prune({ maxMb: 0.1, nowMs: now });
    expect(pruned.removedFiles).toBeGreaterThanOrEqual(1);
    expect(cache2.has('acme/app', 'jobs:200:1', now)).toBe(false);
    expect(cache2.has('acme/app', jobAttemptCacheKey(200, 1), now)).toBe(true);
  });

  test('an API error message is masked before it is cut to 120 characters', () => {
    const sample = ['ghp', 'a1B2'.repeat(9)].join('_');
    const straddlingToken = summarizeSafeHttpErrorBody(JSON.stringify({ message: `${'x'.repeat(100)} ${sample} tail` }));
    expect(straddlingToken).not.toContain('ghp_a1B2');
    expect(straddlingToken.length).toBeLessThanOrEqual(120);
    const straddlingUrl = summarizeSafeHttpErrorBody(JSON.stringify({ message: `${'y'.repeat(96)} https://user:${'hunter2'.repeat(4)}@proxy.example/x` }));
    expect(straddlingUrl).not.toContain('hunter2');
    expect(straddlingUrl.length).toBeLessThanOrEqual(120);
  });

  test('redacts Authorization Bearer/Basic headers and bare Bearer/Basic tokens case-insensitively before slicing', () => {
    const basicB64 = Buffer.from('deploy:s3cr3tPass!').toString('base64');
    const shortBasic = Buffer.from('a:b').toString('base64'); // 4 chars: YTpi
    const opaqueBearer = ['tok', 'alpha', '987654321'].join('_');

    // Explicit Authorization / Proxy-Authorization headers (mixed case, short & long, quoted)
    const cases: Array<[string, string]> = [
      [`Authorization: Bearer ${opaqueBearer} rejected`, opaqueBearer],
      [`authorization: bearer short1 rejected`, 'short1'],
      [`AUTHORIZATION: BASIC ${basicB64} denied`, basicB64],
      [`authorization: basic ${shortBasic} denied`, shortBasic],
      [`Proxy-Authorization: Basic "${basicB64}" failed`, basicB64],
      [`Proxy-Authorization: Bearer 'short2' failed`, 'short2'],
      // Bare Bearer/Basic patterns without an Authorization prefix
      [`upstream rejected Bearer ${opaqueBearer} at edge`, opaqueBearer],
      [`upstream rejected bearer ${opaqueBearer} at edge`, opaqueBearer],
      [`upstream rejected Basic ${basicB64} at edge`, basicB64],
      [`upstream rejected basic ${basicB64} at edge`, basicB64],
    ];
    for (const [msg, secret] of cases) {
      const out = summarizeSafeHttpErrorBody(JSON.stringify({ message: msg }));
      expect(out).not.toContain(secret);
      expect(out).toContain('[REDACTED]');
      // Double-redaction via CLI stderr scrubber stays idempotent (never turns [REDACTED] into [REDACTED]])
      const twice = redactStderrText(out);
      expect(twice).not.toContain(secret);
      expect(twice).not.toContain('[REDACTED]]');
    }

    // Straddling the 120-character output cut and leading whitespace padding
    const straddlingBearer = summarizeSafeHttpErrorBody(JSON.stringify({ message: `${'z'.repeat(108)} Bearer ${opaqueBearer}` }));
    expect(straddlingBearer).not.toContain('tok_');
    expect(straddlingBearer.length).toBeLessThanOrEqual(120);

    const straddlingBasic = summarizeSafeHttpErrorBody(JSON.stringify({ message: `${'z'.repeat(108)} Basic ${basicB64}` }));
    expect(straddlingBasic).not.toContain(basicB64.slice(0, 4));
    expect(straddlingBasic.length).toBeLessThanOrEqual(120);

    const paddedBearer = summarizeSafeHttpErrorBody(JSON.stringify({ message: `${' '.repeat(4090)}Bearer ${opaqueBearer}` }));
    expect(paddedBearer).not.toContain(opaqueBearer);
    expect(paddedBearer).toBe('Bearer [REDACTED]');

    // Marker-only PEM secret following Authorization: Bearer still fails closed to [REDACTED]
    const pemMarker = ['-----BEGIN ', 'PRIVATE KEY-----'].join('');
    const pemOut = summarizeSafeHttpErrorBody(JSON.stringify({ message: `Authorization: Bearer ${pemMarker} body` }));
    expect(pemOut).toBe('[REDACTED]');

    // Short valid bare Basic credentials (including trailing period) are redacted without mangling English prose
    expect(summarizeSafeHttpErrorBody(JSON.stringify({ message: 'rejected Basic dTpw at proxy' }))).toBe(
      'rejected Basic [REDACTED] at proxy',
    );
    expect(summarizeSafeHttpErrorBody(JSON.stringify({ message: 'rejected Basic dTpw.' }))).toBe(
      'rejected Basic [REDACTED].',
    );
    expect(summarizeSafeHttpErrorBody(JSON.stringify({ message: 'Basic auth failed: repository not found' }))).toBe(
      'Basic auth failed: repository not found',
    );

    // URL passwords containing punctuation, '@', '#', or '?' (including dotless proxy/DB hosts) are masked whole
    const punctUrl = ['sftp://deploy', ':violet!orchid', '@files.acme.net/upload'].join('');
    const punctSummary = summarizeSafeHttpErrorBody(JSON.stringify({ message: `upstream ${punctUrl} failed` }));
    expect(punctSummary).not.toContain('violet');
    expect(punctSummary).not.toContain('orchid');
    expect(redactStderrText(punctUrl)).toBe('sftp://[REDACTED]@files.acme.net/upload');

    const httpAtUrl = ['http://deploy', ':pa@ss', '@corp-proxy/fetch'].join('');
    expect(redactStderrText(httpAtUrl)).toBe('http://[REDACTED]@corp-proxy/fetch');
    expect(summarizeSafeHttpErrorBody(JSON.stringify({ message: `failed ${httpAtUrl}` }))).toBe(
      'failed http://[REDACTED]@corp-proxy/fetch',
    );

    const pgAtUrl = ['postgres://app', ':pa@ss', '@db-host/app'].join('');
    expect(redactStderrText(pgAtUrl)).toBe('postgres://[REDACTED]@db-host/app');
    expect(redactStderrText(['http://alice@acme.org', ':mysecret', '@proxy/path'].join(''))).toBe('http://[REDACTED]@proxy/path');
    expect(redactStderrText(['sftp://deploy', ':vio#let', '@corp-proxy/upload'].join(''))).toBe('sftp://[REDACTED]@corp-proxy/upload');
    expect(redactStderrText(['sftp://deploy', ':1234#abc', '@files.acme.net/upload'].join(''))).toBe('sftp://[REDACTED]@files.acme.net/upload');
    expect(redactStderrText(['sftp://', ':1234#abc', '@files.acme.net/upload'].join(''))).toBe('sftp://[REDACTED]@files.acme.net/upload');
    expect(redactStderrText(['ftp://backup', ':pa?ss', '@files.acme.net/x'].join(''))).toBe('ftp://[REDACTED]@files.acme.net/x');
    expect(redactStderrText(['ftp://backup', ':99?secret', '@files.acme.net/x'].join(''))).toBe('ftp://[REDACTED]@files.acme.net/x');
    expect(redactStderrText('https://example.com?email=a@b.com')).toBe('https://example.com?email=[REDACTED-pii.email]');
    expect(redactStderrText('https://example.com:8443/path?email=a@b.com')).toBe('https://example.com:8443/path?email=[REDACTED-pii.email]');
    expect(redactHttpCredentials(['Authorization: token ', '0123456789abcdef'.repeat(2), '01234567'].join(''))).toBe(
      'Authorization: token [REDACTED]',
    );

    // Folded / newline-split auth headers and bare tokens stay redacted in raw stderr/trace paths
    expect(redactHttpCredentials(`Authorization: Basic\r\n  ${basicB64}`)).not.toContain(basicB64);
    expect(redactHttpCredentials(`Bearer\n${opaqueBearer}`)).not.toContain(opaqueBearer);
    expect(redactHttpCredentials('Authorization: Bearer abc]defghijklmn')).toBe('Authorization: Bearer [REDACTED]');
    expect(redactHttpCredentials('Authorization: Bearer [REDACTED-github.pat] ok')).toBe(
      'Authorization: Bearer [REDACTED-github.pat] ok',
    );

    // Messages over 4096 chars omit raw text rather than cutting before redacting a long credential
    const hugeUrlMsg = `https://user:${'p'.repeat(4200)}@proxy.example/x`;
    const hugeSummary = summarizeSafeHttpErrorBody(JSON.stringify({ message: hugeUrlMsg }));
    expect(hugeSummary).not.toContain('pppp');
    expect(hugeSummary).toMatch(/^long JSON error message \(\d+ bytes\)$/);
  });
});
