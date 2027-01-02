import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { loadBillingCsvFiles, parseBillingCsvTexts } from '../lib/ci-audit/billing-csv';
import { runCi00WeeklyDelta } from '../lib/ci-audit/checks/ci00-weekly-delta';
import { runCi09bLiveVms } from '../lib/ci-audit/checks/ci09b-live-vms';
import { runDiffAudit } from '../lib/ci-audit/checks/registry';
import { ciAuditMain } from '../lib/ci-audit/cli';
import { collectRepoRuntimeData, inferLocalGitHubOriginRepo, parseGitHubOriginUrl, resolveAuditedGitHubHost } from '../lib/ci-audit/github';
import { runLiveAudit } from '../lib/ci-audit/runtime';
import { expectedAttemptCalls, reconcileFetchedRunWeights, selectPassBAndPassARuns } from '../lib/ci-audit/sampling';
import { extractSnapshotsFromText, formatSnapshotMarker } from '../lib/ci-audit/snapshot';
import { CiAuditError, DEFAULT_THRESHOLDS, type AuditReport, type CiAuditWeeklySnapshot } from '../lib/ci-audit/types';
import { FetchGitHubTransport, GitHubActionsHistoryClient, HistoryDiskCache, jobAttemptCacheKey, type HistoryRun, type HistoryTransport, type TransportResponse } from '../lib/github-actions-history';
import { spawnSync } from '../lib/spawn-sync';

const ROOT = path.resolve(import.meta.dir, '..');
const BIN = path.join(ROOT, 'bin', 'gstack-ci-audit');
const tmpDirs: string[] = [];
afterAll(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

function makeDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
  tmpDirs.push(dir);
  return dir;
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body, 'utf8');
  }
}

function initGitWithOrigin(dir: string, originRepo: string): void {
  const git = (args: string[]) => {
    const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', timeout: 15_000 });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  };
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'ci-audit-test@example.com']);
  git(['config', 'user.name', 'CI Audit Test']);
  git(['remote', 'add', 'origin', `https://github.com/${originRepo}.git`]);
}

interface ReplayFixtures {
  visibility: 'public' | 'private';
  workflows: Array<{ id: number; name: string; path: string; yaml: string }>;
  runs: Array<{
    id: number;
    workflow_id: number;
    path: string;
    name: string;
    head_sha: string;
    head_branch: string;
    event: string;
    conclusion: string;
    run_attempt?: number;
    created_at: string;
    run_started_at: string;
    updated_at: string;
    pull_requests?: Array<{ number: number }>;
    jobs: Array<{
      id: number;
      name: string;
      conclusion: string;
      started_at: string | null;
      completed_at: string | null;
      labels: string[];
      steps?: Array<{ number: number; name: string; conclusion: string; started_at: string; completed_at: string }>;
    }>;
  }>;
  mergedPrs: Array<{
    number: number;
    merged_at: string;
    merge_commit_sha: string;
    head_ref: string;
    head_repo_full_name: string;
    base_ref: string;
  }>;
  caches: Array<{ id: number; key: string; size_in_bytes: number; created_at: string; last_accessed_at: string }>;
}

function makeReplayTransport(byRepo: Record<string, ReplayFixtures>): HistoryTransport {
  return {
    getRateLimitSnapshot: () => ({ remaining: 4800, resetAtMs: Date.now() + 3600_000 }),
    async getJson(apiPath: string): Promise<TransportResponse> {
      const u = new URL(`https://api.github.com/${apiPath}`);
      const mRepo = u.pathname.match(/^\/repos\/([^/]+\/[^/]+)(?:\/(.*))?$/);
      if (!mRepo) return { status: 404, data: { message: 'Not Found' }, headers: {} };
      const repo = mRepo[1]!;
      const rest = mRepo[2] ?? '';
      const fx = byRepo[repo];
      if (!fx) return { status: 404, data: { message: 'Not Found' }, headers: {} };

      if (rest === '') {
        return {
          status: 200,
          headers: { 'x-ratelimit-remaining': '4800' },
          data: { private: fx.visibility === 'private', visibility: fx.visibility, default_branch: 'main' },
        };
      }
      if (rest === 'actions/workflows') {
        return {
          status: 200,
          headers: {},
          data: { total_count: fx.workflows.length, workflows: fx.workflows.map((w) => ({ id: w.id, name: w.name, path: w.path, state: 'active' })) },
        };
      }
      if (rest === 'pulls') {
        return {
          status: 200,
          headers: {},
          data: fx.mergedPrs.map((p) => ({
            number: p.number,
            merged_at: p.merged_at,
            updated_at: p.merged_at,
            merge_commit_sha: p.merge_commit_sha,
            head: { ref: p.head_ref, repo: { full_name: p.head_repo_full_name } },
            base: { ref: p.base_ref },
          })),
        };
      }
      if (rest === 'actions/caches') {
        return { status: 200, headers: {}, data: { total_count: fx.caches.length, actions_caches: fx.caches } };
      }
      if (rest === 'contents/.github/workflows') {
        return {
          status: 200,
          headers: {},
          data: fx.workflows.map((w) => ({
            type: 'file',
            name: path.basename(w.path),
            size: Buffer.byteLength(w.yaml, 'utf8'),
          })),
        };
      }
      const wfContent = rest.match(/^contents\/(\.github\/workflows\/[^/]+)$/);
      if (wfContent) {
        const wf = fx.workflows.find((w) => w.path === wfContent[1]);
        if (!wf) return { status: 404, data: { message: 'Not Found' }, headers: {} };
        return { status: 200, headers: {}, data: { encoding: 'base64', content: Buffer.from(wf.yaml, 'utf8').toString('base64') } };
      }
      const wfRuns = rest.match(/^actions\/workflows\/(\d+)\/runs$/);
      if (wfRuns) {
        const wfId = Number(wfRuns[1]);
        const perPage = Number(u.searchParams.get('per_page') ?? '100');
        const page = Number(u.searchParams.get('page') ?? '1');
        const matching = fx.runs.filter((r) => r.workflow_id === wfId);
        const start = (page - 1) * perPage;
        const slice = matching.slice(start, start + perPage);
        return {
          status: 200,
          headers: { 'x-ratelimit-remaining': '4800' },
          data: {
            total_count: matching.length,
            workflow_runs: slice.map((r) => ({
              id: r.id,
              workflow_id: r.workflow_id,
              path: r.path,
              name: r.name,
              head_sha: r.head_sha,
              head_branch: r.head_branch,
              head_repository: { full_name: repo },
              event: r.event,
              status: 'completed',
              conclusion: r.conclusion,
              run_attempt: r.run_attempt ?? 1,
              created_at: r.created_at,
              updated_at: r.updated_at,
              run_started_at: r.run_started_at,
              pull_requests: r.pull_requests ?? [],
            })),
          },
        };
      }
      const jobMatch = rest.match(/^actions\/runs\/(\d+)\/attempts\/(\d+)\/jobs$/);
      if (jobMatch) {
        const runId = Number(jobMatch[1]);
        const page = Number(u.searchParams.get('page') ?? '1');
        if (page > 1) return { status: 200, headers: {}, data: { jobs: [] } };
        const run = fx.runs.find((r) => r.id === runId);
        return {
          status: 200,
          headers: {},
          data: {
            total_count: run?.jobs.length ?? 0,
            jobs: (run?.jobs ?? []).map((j) => ({ ...j, status: 'completed' })),
          },
        };
      }
      return { status: 404, data: { message: 'Not Found' }, headers: {} };
    },
  };
}

function buildSanitizedBeforeFixture(): { repoDir: string; csvPath: string; priorPath: string; vmsPath: string; keepPath: string; transport: HistoryTransport } {
  const repoDir = makeDir('ci-audit-replay-before-');
  initGitWithOrigin(repoDir, 'acme/sample-ci');

  const ciYml = [
    'name: Main CI',
    'on:',
    '  pull_request:',
    '  push:',
    '    branches: [main]',
    'jobs:',
    '  reuse:',
    '    runs-on: ubuntu-24.04',
    '    steps:',
    '      - run: echo reuse',
    '  suite:',
    '    runs-on: ubicloud-standard-8',
    '    steps:',
    '      - run: echo test',
    '  soak_dyn:',
    '    runs-on: ${{ needs.plan.outputs.runner }}',
    '    steps:',
    '      - id: wait_step',
    '        run: sleep 180',
    '',
  ].join('\n');

  const lightPaidYml = [
    'name: Light Public Check',
    'on: workflow_dispatch',
    'jobs:',
    '  quick:',
    '    runs-on: ubicloud-standard-4',
    '    steps:',
    '      - run: echo quick',
    '',
  ].join('\n');

  const lintYml = [
    'name: Lint',
    'on: pull_request',
    'concurrency:',
    '  group: lint-${{ github.event.pull_request.number || github.run_id }}',
    '  cancel-in-progress: true',
    'jobs:',
    '  lint:',
    '    runs-on: ubuntu-24.04',
    '    steps:',
    '      - run: echo lint',
    '',
  ].join('\n');

  writeFiles(repoDir, {
    '.github/workflows/ci.yml': ciYml,
    '.github/workflows/light-paid.yml': lightPaidYml,
    '.github/workflows/lint.yml': lintYml,
  });

  // 6 merged PRs in Nov 2026
  const mergedPrs = Array.from({ length: 6 }, (_, i) => ({
    number: 101 + i,
    merged_at: `2026-11-0${i + 2}T18:00:00Z`,
    merge_commit_sha: `merge-sha-${101 + i}`,
    head_ref: `feat/pr-${101 + i}`,
    head_repo_full_name: 'acme/sample-ci',
    base_ref: 'main',
  }));

  const runs: ReplayFixtures['runs'] = [];
  let nextRunId = 1000;
  let nextJobId = 5000;

  // For each of 6 PRs: 2 overlapping PR runs + 1 post-merge full run (3x = 18 runs across 6 PRs -> 3.00x > 1.5x!)
  // Reuse succeeds in only 2 of 8 eligible runs (25% < 70%).
  // 4 runs fail/cancel (high waste >15%).
  for (let i = 0; i < 6; i++) {
    const pr = mergedPrs[i]!;
    const day = `2026-11-0${i + 2}`;
    const r1Id = nextRunId++;
    const r2Id = nextRunId++;
    const r3Id = nextRunId++;

    // Earlier PR run overlapping with r2Id without cancellation -> triggers runtime CI-06 & CI-02 & CI-07
    runs.push({
      id: r1Id, workflow_id: 1, path: '.github/workflows/ci.yml', name: 'Main CI',
      head_sha: `pr-sha-${pr.number}-a`, head_branch: pr.head_ref, event: 'pull_request',
      conclusion: i < 3 ? 'cancelled' : 'failure',
      created_at: `${day}T10:00:00Z`, run_started_at: `${day}T10:00:00Z`, updated_at: `${day}T10:20:00Z`,
      pull_requests: [{ number: pr.number }],
      jobs: [
        { id: nextJobId++, name: 'suite', conclusion: i < 3 ? 'cancelled' : 'failure', started_at: `${day}T10:00:00Z`, completed_at: `${day}T10:20:00Z`, labels: ['ubicloud-standard-8'] },
      ],
    });
    // Second PR run (joined via head_branch when pull_requests omitted on i>=3)
    runs.push({
      id: r2Id, workflow_id: 1, path: '.github/workflows/ci.yml', name: 'Main CI',
      head_sha: `pr-sha-${pr.number}-b`, head_branch: pr.head_ref, event: 'pull_request',
      conclusion: 'success',
      created_at: `${day}T10:05:00Z`, run_started_at: `${day}T10:05:00Z`, updated_at: `${day}T10:25:00Z`,
      pull_requests: i < 3 ? [{ number: pr.number }] : [],
      jobs: [
        { id: nextJobId++, name: 'suite', conclusion: 'success', started_at: `${day}T10:05:00Z`, completed_at: `${day}T10:25:00Z`, labels: ['ubicloud-standard-8'] },
        { id: nextJobId++, name: 'soak_dyn', conclusion: 'success', started_at: `${day}T10:05:00Z`, completed_at: `${day}T10:15:00Z`, labels: ['ubicloud-standard-16'] },
      ],
    });
    // Post-merge main push (joined via merge_commit_sha); reuse fails on i>=2
    const reuseOk = i < 2;
    runs.push({
      id: r3Id, workflow_id: 1, path: '.github/workflows/ci.yml', name: 'Main CI',
      head_sha: pr.merge_commit_sha, head_branch: 'main', event: 'push',
      conclusion: 'success',
      created_at: `${day}T18:01:00Z`, run_started_at: `${day}T18:01:00Z`, updated_at: `${day}T18:16:00Z`,
      pull_requests: [],
      jobs: [
        { id: nextJobId++, name: 'reuse', conclusion: reuseOk ? 'success' : 'failure', started_at: `${day}T18:01:00Z`, completed_at: `${day}T18:02:00Z`, labels: ['ubuntu-24.04'] },
        reuseOk
          ? { id: nextJobId++, name: 'suite', conclusion: 'skipped', started_at: null, completed_at: null, labels: ['ubicloud-standard-8'] }
          : { id: nextJobId++, name: 'suite', conclusion: 'success', started_at: `${day}T18:02:00Z`, completed_at: `${day}T18:16:00Z`, labels: ['ubicloud-standard-8'] },
      ],
    });
    // Distinct Lint workflow runs 1x per PR (must NOT be flagged by CI-02!)
    runs.push({
      id: nextRunId++, workflow_id: 3, path: '.github/workflows/lint.yml', name: 'Lint',
      head_sha: `pr-sha-${pr.number}-b`, head_branch: pr.head_ref, event: 'pull_request',
      conclusion: 'success',
      created_at: `${day}T10:05:00Z`, run_started_at: `${day}T10:05:00Z`, updated_at: `${day}T10:08:00Z`,
      pull_requests: [{ number: pr.number }],
      jobs: [
        { id: nextJobId++, name: 'lint', conclusion: 'success', started_at: `${day}T10:05:00Z`, completed_at: `${day}T10:08:00Z`, labels: ['ubuntu-24.04'] },
      ],
    });
  }

  // Low-concurrency paid workflow on public repo (eligible for free standard ubuntu-24.04 -> CI-05!)
  for (let i = 0; i < 4; i++) {
    const day = `2026-11-0${i + 2}`;
    runs.push({
      id: nextRunId++, workflow_id: 2, path: '.github/workflows/light-paid.yml', name: 'Light Public Check',
      head_sha: `light-${i}`, head_branch: 'main', event: 'workflow_dispatch',
      conclusion: 'success',
      created_at: `${day}T12:00:00Z`, run_started_at: `${day}T12:00:00Z`, updated_at: `${day}T12:15:00Z`,
      jobs: [
        { id: nextJobId++, name: 'quick', conclusion: 'success', started_at: `${day}T12:00:00Z`, completed_at: `${day}T12:15:00Z`, labels: ['ubicloud-standard-4'] },
      ],
    });
  }

  // 9.2 GB of 10 GB cache quota, 60% unaccessed older than 24h -> triggers CI-03b!
  const gb = 1024 * 1024 * 1024;
  const caches = [
    { id: 1, key: 'stale-run-1', size_in_bytes: Math.round(5.6 * gb), created_at: '2026-11-01T00:00:00Z', last_accessed_at: '2026-11-01T00:00:00Z' },
    { id: 2, key: 'active-deps', size_in_bytes: Math.round(3.6 * gb), created_at: '2026-11-01T00:00:00Z', last_accessed_at: '2026-11-07T12:00:00Z' },
  ];

  // Sanitized Ubicloud billing CSV with exact 1.60x Premium surcharge ($0.00800 vs $0.00500 standard list as of Nov 2026)
  const csvPath = path.join(repoDir, 'invoice-nov2026.csv');
  fs.writeFileSync(
    csvPath,
    [
      'date,provider,repo,runner_label,minutes,billed_usd,row_type',
      '2026-11-02,ubicloud,acme/sample-ci,ubicloud-premium-8,50000,400.00,usage',
      '2026-11-04,ubicloud,acme/sample-bench,ubicloud-standard-4,10000,25.00,usage',
      '2026-11-05,ubicloud,,ubicloud-standard-8,5000,25.00,unallocated',
      '2026-11-06,ubicloud,,Promo Credit,0,-10.00,credit',
    ].join('\n') + '\n',
  );

  // Prior 4-week baseline snapshots (~180 min / $120/wk vs current week jump -> triggers CI-00!)
  const priorPath = path.join(repoDir, 'prior-snapshots.json');
  const priorSnaps: CiAuditWeeklySnapshot[] = [1, 2, 3, 4].map((w) => ({
    schema_version: 1,
    week_end: `2026-10-${String(w * 7).padStart(2, '0')}`,
    window_days: 7,
    repos: ['acme/sample-ci', 'acme/sample-bench'],
    total_minutes: 180,
    estimated_usd: 1.0,
    billed_usd: 120.0,
    cost_basis: 'billed_csv',
    ci95_half_width_minutes: 0,
    coverage: 'exact',
    runs_count: 10,
  }));
  fs.writeFileSync(priorPath, JSON.stringify({ schema_version: 1, snapshots: priorSnaps }, null, 2));

  // Live ephemeral VMs JSON + keep file (1 expired/unlisted aged VM, 1 valid kept VM)
  const vmsPath = path.join(repoDir, 'live-vms.json');
  fs.writeFileSync(vmsPath, JSON.stringify([
    { name: 'runner-orphan-1', size: 'standard-16', location: 'us-east-a2', age_hours: 48 },
    { name: 'runner-kept-1', size: 'standard-4', location: 'us-east-a2', age_hours: 48 },
    { name: 'runner-fresh-1', size: 'standard-4', location: 'us-east-a2', age_hours: 3 },
  ]));
  const keepPath = path.join(repoDir, 'keep.md');
  fs.writeFileSync(keepPath, '| VM | until |\n|---|---|\n| runner-kept-1 | 2026-12-31 |\n');

  const benchWorkflow = 'name: Bench\non: workflow_dispatch\njobs:\n  b: { runs-on: ubicloud-standard-4, steps: [{ run: echo bench }] }\n';
  const transport = makeReplayTransport({
    'acme/sample-ci': {
      visibility: 'public',
      workflows: [
        { id: 1, name: 'Main CI', path: '.github/workflows/ci.yml', yaml: ciYml },
        { id: 2, name: 'Light Public Check', path: '.github/workflows/light-paid.yml', yaml: lightPaidYml },
        { id: 3, name: 'Lint', path: '.github/workflows/lint.yml', yaml: lintYml },
      ],
      runs,
      mergedPrs,
      caches,
    },
    'acme/sample-bench': {
      visibility: 'public',
      workflows: [{ id: 10, name: 'Bench', path: '.github/workflows/bench.yml', yaml: benchWorkflow }],
      runs: [
        {
          id: 9001, workflow_id: 10, path: '.github/workflows/bench.yml', name: 'Bench',
          head_sha: 'b-sha-1', head_branch: 'main', event: 'workflow_dispatch', conclusion: 'success',
          created_at: '2026-11-04T12:00:00Z', run_started_at: '2026-11-04T12:00:00Z', updated_at: '2026-11-04T12:10:00Z',
          jobs: [{ id: 9101, name: 'b', conclusion: 'success', started_at: '2026-11-04T12:00:00Z', completed_at: '2026-11-04T12:10:00Z', labels: ['ubicloud-standard-4'] }],
        },
      ],
      mergedPrs: [],
      caches: [],
    },
  });

  return { repoDir, csvPath, priorPath, vmsPath, keepPath, transport };
}

describe('sanitized Oct-Nov 2026 retrospective replay (all CI-00..CI-09 checks, 1.60x CSV, fleet rollup, deduplication)', () => {
  test('before-fixes replay catches CI-00..CI-09 + 1.60x surcharge, reconciles ledger, and enforces deduplicated_savings <= observed_total', async () => {
    const fx = buildSanitizedBeforeFixture();
    const snapOut = path.join(fx.repoDir, 'next-snapshots.json');
    let out = '';
    let err = '';

    const code = await ciAuditMain(
      [
        'run',
        '--root', fx.repoDir,
        '--repo', 'acme/sample-ci',
        '--repo', 'acme/sample-bench',
        '--billing-csv', fx.csvPath,
        '--prior-snapshots', fx.priorPath,
        '--snapshot-out', snapOut,
        '--vms-json', fx.vmsPath,
        '--keep-file', fx.keepPath,
        '--since', '2026-11-01',
        '--until', '2026-11-07',
        '--today', '2026-11-08',
        '--no-cache',
        '--json',
      ],
      { stdout: (s) => { out += s; }, stderr: (s) => { err += s; }, cwd: () => fx.repoDir, transport: fx.transport },
    );

    expect(code).toBe(0);
    expect(err).toBe('');
    const report = JSON.parse(out) as AuditReport;
    expect(report.mode).toBe('run');
    expect(report.coverage).toBe('exact');
    expect(report.runtime).toBeDefined();
    const rt = report.runtime!;

    // Reconciled ledger: Account Total ($440.00) = Matched ($425.00) + Unallocated ($25.00) + Adjustments (-$10.00)
    expect(rt.ledger).toBeDefined();
    expect(rt.ledger!.account_total_usd).toBe(440);
    expect(rt.ledger!.matched_repos_usd).toBe(425);
    expect(rt.ledger!.unallocated_pool_usd).toBe(25);
    expect(rt.ledger!.adjustments_usd).toBe(-10);
    expect(rt.ledger!.reconciliation_delta_usd).toBe(0);

    // Every check CI-00..CI-09 fired accurately
    const ids = new Set(report.findings.map((f) => f.id));
    expect(ids.has('CI-00')).toBe(true);
    expect(ids.has('CI-01')).toBe(true);
    expect(ids.has('CI-02')).toBe(true);
    expect(ids.has('CI-03a')).toBe(true);
    expect(ids.has('CI-03b')).toBe(true);
    expect(ids.has('CI-04')).toBe(true);
    expect(ids.has('CI-05')).toBe(true);
    expect(ids.has('CI-06')).toBe(true);
    expect(ids.has('CI-07')).toBe(true);
    expect(ids.has('CI-09b')).toBe(true);
    expect(ids.has('CI-09c')).toBe(true);

    // CI-01 caught exact 1.60x surcharge ($400 billed vs $250 standard list = +$150)
    const ci01 = report.findings.find((f) => f.id === 'CI-01' && f.file === 'billing-csv')!;
    expect(ci01.severity).toBe('critical');
    expect(ci01.evidence).toContain('1.60x');
    expect(ci01.savings_usd).toBe(150);

    // CI-02 flagged ci.yml, NOT distinct workflow lint.yml
    expect(report.findings.some((f) => f.id === 'CI-02' && f.file === '.github/workflows/ci.yml')).toBe(true);
    expect(report.findings.some((f) => f.id === 'CI-02' && f.file === '.github/workflows/lint.yml')).toBe(false);

    // CI-04 resolved runtime job.labels for dynamic soak_dyn -> confirmed paid 16-vCPU finding
    expect(report.findings.some((f) => f.id === 'CI-04' && f.status === 'open' && f.evidence.includes('ubicloud-standard-16'))).toBe(true);
    expect(report.findings.some((f) => f.id === 'CI-04' && f.status === 'unverified_dynamic')).toBe(false);

    // CI-07 separates observed failed execution from avoidable cancel/repeat waste
    const ci07 = report.findings.find((f) => f.id === 'CI-07')!;
    expect(ci07.evidence).toContain('observed failed execution');
    expect(ci07.evidence).toContain('avoidable cancelled/repeat waste');

    // CI-09b flagged runner-orphan-1, skipped runner-kept-1 (valid future keep) and runner-fresh-1 (3h)
    const ci09b = report.findings.filter((f) => f.id === 'CI-09b');
    expect(ci09b.map((f) => f.fingerprint)).toEqual(['CI-09b:live-vm:runner-orphan-1']);

    // Remote repo acme/sample-bench marked local script checks unavailable: no_local_checkout
    expect(report.checks.find((c) => c.id === 'CI-08')?.note).toContain('unavailable: no_local_checkout');
    expect(rt.per_repo.length).toBe(2);
    expect(rt.per_repo.find((r) => r.repo === 'acme/sample-bench')?.local_checkout).toBe(false);
    const mainRepoBreakdown = rt.per_repo.find((r) => r.repo === 'acme/sample-ci')!;
    expect(mainRepoBreakdown.deduplicated_savings_usd).toBeGreaterThan(0);
    expect(mainRepoBreakdown.deduplicated_savings_minutes).toBeGreaterThan(0);

    // Mathematical invariant: deduplicated savings <= observed total
    const observedMaxUsd = Math.max(rt.estimated_usd, rt.billed_usd ?? 0);
    expect(rt.deduplicated_savings_usd).toBeLessThanOrEqual(observedMaxUsd);
    expect(rt.deduplicated_savings_minutes).toBeLessThanOrEqual(rt.total_minutes);
    expect(rt.deduplicated_savings_usd).toBeGreaterThan(150);

    // Snapshot persisted cleanly with updated rolling history
    const saved = JSON.parse(fs.readFileSync(snapOut, 'utf8'));
    expect(saved.snapshots.length).toBe(5);
  });

  test('offline --billing-csv catches 1.60x surcharge with 0 GitHub API calls and refuses disjoint --since/--until with CI_AUDIT_CSV_PERIOD_MISMATCH', async () => {
    const fx = buildSanitizedBeforeFixture();
    let out = '';
    const code = await ciAuditMain(
      ['run', '--offline', '--root', fx.repoDir, '--billing-csv', fx.csvPath, '--today', '2026-11-08', '--json'],
      { stdout: (s) => { out += s; }, stderr: () => {}, cwd: () => fx.repoDir },
    );
    expect(code).toBe(0);
    const report = JSON.parse(out) as AuditReport;
    expect(report.findings.some((f) => f.id === 'CI-01' && f.evidence.includes('1.60x'))).toBe(true);
    expect(report.runtime?.ledger?.reconciliation_delta_usd).toBe(0);

    let errMismatch = '';
    const mismatchCode = await ciAuditMain(
      ['run', '--offline', '--root', fx.repoDir, '--billing-csv', fx.csvPath, '--since', '2026-09-01', '--until', '2026-09-07'],
      { stdout: () => {}, stderr: (s) => { errMismatch += s; }, cwd: () => fx.repoDir },
    );
    expect(mismatchCode).toBe(2);
    expect(errMismatch).toContain('CI_AUDIT_CSV_PERIOD_MISMATCH');
  });

  test('after-fixes replay drops to 0 Critical / 0 High findings; private repo never told ubuntu-latest is free', async () => {
    const dir = makeDir('ci-audit-replay-after-');
    initGitWithOrigin(dir, 'acme/sample-clean');
    const cleanYml = [
      'name: Clean CI',
      'on:',
      '  pull_request:',
      '  push:',
      '    branches: [main]',
      'concurrency:',
      '  group: clean-${{ github.event.pull_request.number || github.run_id }}',
      "  cancel-in-progress: ${{ github.event_name == 'pull_request' }}",
      'jobs:',
      '  reuse:',
      '    runs-on: ubuntu-24.04',
      '    steps: [{ run: echo reuse }]',
      '  suite:',
      '    runs-on: ubuntu-24.04',
      '    steps: [{ run: echo test }]',
      '',
    ].join('\n');
    writeFiles(dir, {
      '.github/workflows/ci.yml': cleanYml,
      '.gstack/ci-audit.json': JSON.stringify({
        schema_version: 1,
        repo_visibility: 'public',
        billing_alert: { provider: 'ubicloud', threshold_usd: 500, verified_at: '2026-11-01' },
      }),
    });
    const cleanCsv = path.join(dir, 'clean.csv');
    fs.writeFileSync(cleanCsv, 'date,provider,repo,runner_label,minutes,billed_usd\n2026-11-04,ubicloud,acme/sample-clean,ubicloud-standard-4,1000,1.60\n');
    const transport = makeReplayTransport({
      'acme/sample-clean': {
        visibility: 'public',
        workflows: [{ id: 1, name: 'Clean CI', path: '.github/workflows/ci.yml', yaml: cleanYml }],
        runs: Array.from({ length: 6 }, (_, i) => ({
          id: 2000 + i, workflow_id: 1, path: '.github/workflows/ci.yml', name: 'Clean CI',
          head_sha: `c-${i}`, head_branch: `b-${i}`, event: 'pull_request', conclusion: 'success',
          created_at: `2026-11-0${i + 1}T10:00:00Z`, run_started_at: `2026-11-0${i + 1}T10:00:00Z`, updated_at: `2026-11-0${i + 1}T10:05:00Z`,
          pull_requests: [{ number: 200 + i }],
          jobs: [
            { id: 8000 + i * 2, name: 'reuse', conclusion: 'success', started_at: `2026-11-0${i + 1}T10:00:00Z`, completed_at: `2026-11-0${i + 1}T10:01:00Z`, labels: ['ubuntu-24.04'] },
            { id: 8001 + i * 2, name: 'suite', conclusion: 'skipped', started_at: null, completed_at: null, labels: ['ubuntu-24.04'] },
          ],
        })),
        mergedPrs: Array.from({ length: 6 }, (_, i) => ({
          number: 200 + i, merged_at: `2026-11-0${i + 1}T12:00:00Z`, merge_commit_sha: `m-${i}`,
          head_ref: `b-${i}`, head_repo_full_name: 'acme/sample-clean', base_ref: 'main',
        })),
        caches: [],
      },
      'acme/private-app': {
        visibility: 'private',
        workflows: [{ id: 9, name: 'App', path: '.github/workflows/app.yml', yaml: 'name: App\non: workflow_dispatch\njobs:\n  j: { runs-on: ubicloud-standard-4, steps: [{ run: echo ok }] }\n' }],
        runs: [{
          id: 9500, workflow_id: 9, path: '.github/workflows/app.yml', name: 'App',
          head_sha: 'p1', head_branch: 'main', event: 'workflow_dispatch', conclusion: 'success',
          created_at: '2026-11-04T10:00:00Z', run_started_at: '2026-11-04T10:00:00Z', updated_at: '2026-11-04T10:20:00Z',
          jobs: [{ id: 9600, name: 'j', conclusion: 'success', started_at: '2026-11-04T10:00:00Z', completed_at: '2026-11-04T10:20:00Z', labels: ['ubicloud-standard-4'] }],
        }],
        mergedPrs: [],
        caches: [],
      },
    });

    let out = '';
    const code = await ciAuditMain(
      ['run', '--root', dir, '--repo', 'acme/sample-clean', '--billing-csv', cleanCsv, '--today', '2026-11-07', '--no-cache', '--json'],
      { stdout: (s) => { out += s; }, stderr: () => {}, cwd: () => dir, transport },
    );
    expect(code).toBe(0);
    const rep = JSON.parse(out) as AuditReport;
    expect(rep.counts.critical).toBe(0);
    expect(rep.counts.high).toBe(0);

    // Private repo MUST return CI-05 not_applicable and NEVER recommend ubuntu-latest as free
    let privOut = '';
    const privCode = await ciAuditMain(
      ['run', '--root', dir, '--repo', 'acme/private-app', '--since', '2026-11-01', '--until', '2026-11-07', '--no-cache', '--json'],
      { stdout: (s) => { privOut += s; }, stderr: () => {}, cwd: () => dir, transport },
    );
    expect(privCode).toBe(0);
    const privRep = JSON.parse(privOut) as AuditReport;
    expect(privRep.checks.find((c) => c.id === 'CI-05')?.status).toBe('not_applicable');
    expect(privRep.findings.some((f) => f.id === 'CI-05')).toBe(false);
  });

  test('CI-00 honesty guards (estimated_minutes_only, 95% CI half-width) & CI-09b failed explicit VM source exits 4', async () => {
    const baseSnap: CiAuditWeeklySnapshot = {
      schema_version: 1, week_end: '2026-10-25', window_days: 7, repos: ['acme/x'],
      total_minutes: 1000, estimated_usd: 10, cost_basis: 'estimated_minutes_only',
      ci95_half_width_minutes: 0, coverage: 'exact', runs_count: 50,
    };
    // Noisy sample: 95% CI half-width 200 >= 0.5 * 25% * 1000 (125) -> unverified insufficient_sample
    const noisy = runCi00WeeklyDelta(
      { ...baseSnap, week_end: '2026-11-01', total_minutes: 1400, estimated_usd: 14, ci95_half_width_minutes: 200 },
      [baseSnap],
      DEFAULT_THRESHOLDS,
    );
    expect(noisy.summary.status).toBe('unverified');
    expect(noisy.summary.note).toContain('insufficient_sample');
    expect(noisy.summary.note).toContain('estimated_minutes_only');

    // Clean jump without CSV -> labels estimated_minutes_only plainly
    const jumped = runCi00WeeklyDelta(
      { ...baseSnap, week_end: '2026-11-01', total_minutes: 1400, estimated_usd: 14, ci95_half_width_minutes: 10 },
      [baseSnap],
      DEFAULT_THRESHOLDS,
    );
    expect(jumped.findings.length).toBe(1);
    expect(jumped.findings[0]!.title).toContain('estimated_minutes_only');

    // Failed explicit --check-ubicloud-vms exits 4 CI_AUDIT_INCOMPLETE unless --allow-partial
    const dir = makeDir('ci-audit-vm-fail-');
    let err = '';
    const failCode = await ciAuditMain(
      ['run', '--offline', '--root', dir, '--check-ubicloud-vms', '--json'],
      {
        stdout: () => {},
        stderr: (s) => { err += s; },
        cwd: () => dir,
        ubicloudLister: () => ({ ok: false, error: 'UBICLOUD_API_KEY missing' }),
      },
    );
    expect(failCode).toBe(4);
    expect(err).toContain('CI_AUDIT_INCOMPLETE');

    const allowCode = await ciAuditMain(
      ['run', '--offline', '--root', dir, '--check-ubicloud-vms', '--allow-partial', '--json'],
      {
        stdout: () => {},
        stderr: () => {},
        cwd: () => dir,
        ubicloudLister: () => ({ ok: false, error: 'UBICLOUD_API_KEY missing' }),
      },
    );
    expect(allowCode).toBe(0);
  });
});

describe('isolated non-gstack weekly smoke test & consecutive fresh-runner cold-start + workflow contracts', () => {
  test('unmodified weekly command path runs end-to-end in an isolated non-gstack repo across 2 fresh cold starts', async () => {
    let weekMode: 'week1' | 'week2' = 'week1';
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const u = new URL(req.url);
        const h = { 'content-type': 'application/json', 'x-ratelimit-remaining': '4900' };
        if (u.pathname === '/repos/external/demo-app') {
          return new Response(JSON.stringify({ private: false, visibility: 'public', default_branch: 'main' }), { headers: h });
        }
        if (u.pathname === '/repos/external/demo-app/actions/workflows') {
          return new Response(JSON.stringify({ total_count: 1, workflows: [{ id: 7, name: 'Build', path: '.github/workflows/build.yml', state: 'active' }] }), { headers: h });
        }
        if (u.pathname === '/repos/external/demo-app/actions/workflows/7/runs') {
          const runCount = weekMode === 'week1' ? 2 : 5;
          const date = weekMode === 'week1' ? '2026-11-10' : '2026-11-17';
          const runs = Array.from({ length: runCount }, (_, i) => ({
            id: (weekMode === 'week1' ? 100 : 200) + i,
            workflow_id: 7,
            path: '.github/workflows/build.yml',
            name: 'Build',
            head_sha: `sha-${i}`,
            head_branch: 'main',
            event: 'push',
            status: 'completed',
            conclusion: 'success',
            run_attempt: 1,
            created_at: `${date}T10:0${i}:00Z`,
            updated_at: `${date}T10:2${i}:00Z`,
            run_started_at: `${date}T10:0${i}:00Z`,
            pull_requests: [],
          }));
          return new Response(JSON.stringify({ total_count: runs.length, workflow_runs: runs }), { headers: h });
        }
        const jm = u.pathname.match(/^\/repos\/external\/demo-app\/actions\/runs\/(\d+)\/attempts\/1\/jobs$/);
        if (jm) {
          const date = weekMode === 'week1' ? '2026-11-10' : '2026-11-17';
          return new Response(
            JSON.stringify({
              total_count: 1,
              jobs: [{ id: Number(jm[1]) * 10, name: 'build', status: 'completed', conclusion: 'success', started_at: `${date}T10:00:00Z`, completed_at: `${date}T10:20:00Z`, labels: ['ubuntu-24.04'] }],
            }),
            { headers: h },
          );
        }
        if (u.pathname === '/repos/external/demo-app/pulls') return new Response('[]', { headers: h });
        if (u.pathname === '/repos/external/demo-app/actions/caches') return new Response(JSON.stringify({ total_count: 0, actions_caches: [] }), { headers: h });
        return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404, headers: h });
      },
    });

    try {
      // Isolated non-gstack repo in temp dir
      const extRepo = makeDir('ci-audit-non-gstack-');
      initGitWithOrigin(extRepo, 'external/demo-app');
      writeFiles(extRepo, {
        '.github/workflows/build.yml': [
          'name: Build',
          'on:',
          '  pull_request:',
          'concurrency:',
          '  group: build-${{ github.event.pull_request.number || github.run_id }}',
          '  cancel-in-progress: true',
          'jobs:',
          '  build:',
          '    runs-on: ubuntu-24.04',
          '    steps:',
          '      - run: echo build',
          '',
        ].join('\n'),
      });

      // Cold start #1 (fresh runner temp dir, empty prior issue body)
      const runnerTemp1 = makeDir('ci-audit-cold1-');
      const prior1 = path.join(runnerTemp1, 'prior-issue.md');
      const snap1 = path.join(runnerTemp1, 'next-snapshots.json');
      const md1 = path.join(runnerTemp1, 'ci-audit.md');
      fs.writeFileSync(prior1, '');

      const runAsyncCli = async (cliArgs: string[]) => {
        const proc = Bun.spawn([process.execPath, ...bunIsolationArgs(), BIN, ...cliArgs], {
          cwd: extRepo,
          stdout: 'pipe',
          stderr: 'pipe',
          env: { ...process.env, GH_TOKEN: 'fake-token', GSTACK_CI_AUDIT_GH_API_URL: `http://127.0.0.1:${server.port}` },
        });
        const [stdout, stderr, status] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        return { status, stdout, stderr };
      };

      const run1 = await runAsyncCli([
        'run', '--repo', 'external/demo-app', '--root', extRepo, '--days', '7', '--today', '2026-11-11',
        '--public-safe', '--fail-on', 'none', '--allow-partial', '--prior-snapshots', prior1,
        '--snapshot-out', snap1, '--markdown-out', md1, '--no-cache', '--json',
      ]);
      expect(run1.status).toBe(0);
      const rep1 = JSON.parse(run1.stdout) as AuditReport;
      expect(rep1.runtime?.total_minutes).toBe(40);
      expect(rep1.checks.find((c) => c.id === 'CI-00')?.status).toBe('unverified');
      expect(fs.readFileSync(md1, 'utf8')).toContain('CI_AUDIT:');

      // Simulate tracking issue body persisted on GitHub between cold starts
      const savedSnaps1 = JSON.parse(fs.readFileSync(snap1, 'utf8')).snapshots;
      const issueBodyAfterWeek1 = `<!-- gstack-ci-audit:weekly -->\n${fs.readFileSync(md1, 'utf8')}\n${formatSnapshotMarker(savedSnaps1)}\n`;

      // Cold start #2 (brand-new fresh runner temp dir, reading ONLY the tracking issue body from Week 1)
      weekMode = 'week2';
      const runnerTemp2 = makeDir('ci-audit-cold2-');
      const prior2 = path.join(runnerTemp2, 'prior-issue.md');
      const snap2 = path.join(runnerTemp2, 'next-snapshots.json');
      const md2 = path.join(runnerTemp2, 'ci-audit.md');
      fs.writeFileSync(prior2, issueBodyAfterWeek1);

      const run2 = await runAsyncCli([
        'run', '--repo', 'external/demo-app', '--root', extRepo, '--days', '7', '--today', '2026-11-18',
        '--public-safe', '--fail-on', 'none', '--allow-partial', '--prior-snapshots', prior2,
        '--snapshot-out', snap2, '--markdown-out', md2, '--no-cache', '--json',
      ]);
      expect(run2.status).toBe(0);
      const rep2 = JSON.parse(run2.stdout) as AuditReport;
      expect(rep2.runtime?.total_minutes).toBe(100);
      // 40 min -> 100 min (+150%) triggers Critical CI-00 alarm labeled estimated_minutes_only!
      const ci00 = rep2.findings.find((f) => f.id === 'CI-00')!;
      expect(ci00).toBeDefined();
      expect(ci00.severity).toBe('critical');
      expect(ci00.title).toContain('estimated_minutes_only');
      expect(JSON.parse(fs.readFileSync(snap2, 'utf8')).snapshots.length).toBe(2);
    } finally {
      server.stop(true);
    }
  });

  test('active weekly workflow and standalone templates enforce schedule, free runner, concurrency, permissions, bot-only issue lookup, pinned GSTACK_REF, and zero static findings', () => {
    const activeRaw = fs.readFileSync(path.join(ROOT, '.github/workflows/ci-audit-weekly.yml'), 'utf8');
    const tplWeeklyRaw = fs.readFileSync(path.join(ROOT, 'ci-audit/templates/ci-audit-weekly.yml'), 'utf8');
    const tplPrRaw = fs.readFileSync(path.join(ROOT, 'ci-audit/templates/ci-audit-pr.yml'), 'utf8');

    const active = Bun.YAML.parse(activeRaw) as any;
    expect(active.on.schedule).toEqual([{ cron: '0 11 * * 1' }]);
    expect(active.permissions).toEqual({ contents: 'read', actions: 'read', 'pull-requests': 'read', issues: 'write' });
    expect(active.concurrency['cancel-in-progress']).toBe(true);
    expect(active.jobs['ci-audit']['runs-on']).toBe('ubuntu-24.04');
    // Weekly audit raises list/job/deadline budgets above the 120s default so Pass-A completes on high-volume repos.
    expect(activeRaw).toContain('--deadline-s 600');
    expect(activeRaw).toContain('--max-list-calls 300');
    expect(activeRaw).toContain('--max-job-calls 250');

    // Tracking-issue lookup must filter strictly to bot-authored issues so external
    // issues carrying the weekly marker cannot poison --prior-snapshots.
    for (const wf of [activeRaw, tplWeeklyRaw]) {
      expect(wf).toContain('author:app/github-actions');
      expect(wf).toContain('github-actions[bot]');
      expect(wf).toContain('sort_by(.number) | .[0]');
      expect(wf).toContain('lookup_ok=true');
      expect(wf).toContain('valid_report=true');
      expect(wf).toContain("steps.audit.outputs.exit != '0'");
      expect(wf).toContain("format('refs/heads/{0}', github.event.repository.default_branch)");
      expect(wf).toContain('head -c 55000');
      expect(wf).not.toContain("2>/dev/null || echo '[]'");
      expect(wf).toContain('if [ -z "$SNAPSHOT_LINE" ] && [ -s "$RUNNER_TEMP/prior-issue.md" ]');
    }

    // Downstream templates must never default to floating main; weekly template ships
    // a fail-loud placeholder until a post-merge release tag exists, and every flag it
    // passes is supported by lib/ci-audit/cli.ts.
    for (const tpl of [tplWeeklyRaw, tplPrRaw]) {
      expect(tpl).not.toMatch(/GSTACK_REF:\s*main\b/);
    }
    for (const tpl of [tplWeeklyRaw, tplPrRaw]) {
      expect(tpl).not.toContain('GSTACK_REF: v1.107.0.0');
      expect(tpl).toContain('GSTACK_REF: "<pin-to-gstack-release-tag-or-40-char-sha>"');
      expect(tpl).toContain('exit 2');
    }
    const cliSrc = fs.readFileSync(path.join(ROOT, 'lib/ci-audit/cli.ts'), 'utf8');
    for (const flag of ['--repo', '--root', '--days', '--public-safe', '--fail-on', '--allow-partial', '--prior-snapshots', '--snapshot-out', '--markdown-out', '--json']) {
      expect(tplWeeklyRaw).toContain(flag);
      expect(cliSrc).toContain(`'${flag}'`);
    }

    // Exercise the exact bot-author selection logic against a list containing a newer
    // outsider-authored issue with a poisoned snapshot and an older bot-authored issue.
    const poisonedSnap = formatSnapshotMarker([{
      schema_version: 1,
      week_end: '2026-11-08',
      window_days: 7,
      repos: ['org/demo'],
      total_minutes: 999_999,
      estimated_usd: 6000,
      cost_basis: 'estimated_minutes_only',
      ci95_half_width_minutes: 0,
      coverage: 'exact',
      runs_count: 100,
    }]);
    const legitSnap = formatSnapshotMarker([{
      schema_version: 1,
      week_end: '2026-11-08',
      window_days: 7,
      repos: ['org/demo'],
      total_minutes: 100,
      estimated_usd: 0.6,
      cost_basis: 'estimated_minutes_only',
      ci95_half_width_minutes: 0,
      coverage: 'exact',
      runs_count: 10,
    }]);
    const issuesFixture = [
      {
        number: 999,
        state: 'OPEN',
        author: { login: 'external-attacker' },
        body: `<!-- gstack-ci-audit:weekly -->\n${poisonedSnap}`,
      },
      {
        number: 42,
        state: 'OPEN',
        author: { login: 'github-actions[bot]' },
        body: `<!-- gstack-ci-audit:weekly -->\n${legitSnap}`,
      },
    ];
    const selected = issuesFixture.find(
      (i) => i.author?.login === 'app/github-actions' || i.author?.login === 'github-actions[bot]',
    );
    expect(selected?.number).toBe(42);
    expect(extractSnapshotsFromText(selected!.body).map((s) => s.total_minutes)).toEqual([100]);

    // Missing or malformed snapshots degrade safely to empty without crashing,
    // and prior snapshot lines survive when next-snapshots.json is absent.
    expect(extractSnapshotsFromText('<!-- gstack-ci-audit:weekly -->\nNo snapshot yet')).toEqual([]);
    expect(extractSnapshotsFromText('<!-- gstack-ci-audit:snapshot {not-json} -->')).toEqual([]);
    const fallbackMatch = selected!.body.match(/<!-- gstack-ci-audit:snapshot .* -->/);
    expect(fallbackMatch?.[0]).toContain('"total_minutes":100');

    // Copy both standalone templates into a temp repo and prove gstack-ci-audit static reports 0 findings on them
    const tplDir = makeDir('ci-audit-tpl-check-');
    writeFiles(tplDir, {
      '.github/workflows/ci-audit-weekly.yml': tplWeeklyRaw,
      '.github/workflows/ci-audit-pr.yml': tplPrRaw,
    });
    const res = spawnSync(process.execPath, [...bunIsolationArgs(), BIN, 'static', '--no-config', '--no-waivers', '--json', '--root', tplDir], {
      cwd: tplDir,
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(res.status).toBe(0);
    const rep = JSON.parse(res.stdout) as AuditReport;
    expect(rep.workflows_parsed).toBe(2);
    expect(rep.findings).toEqual([]);
  });

  test('Pass-B reweighting stays unbiased when retries exhaust --max-job-calls mid-sample', async () => {
    const repoDir = makeDir('ci-audit-retry-storm-');
    writeFiles(repoDir, {
      '.github/workflows/ci.yml': `name: CI
on: [push]
jobs:
  test:
    runs-on: ubuntu-24.04
    steps:
      - run: echo ok
`,
    });

    // 1,000 runs, each retried once (run_attempt = 2 -> 2 API calls per run).
    // Alternating 10-minute and 20-minute runs per attempt -> 20 or 40 min/run,
    // exact mean 30 min/run, exact true total = 30,000 minutes.
    const runs = Array.from({ length: 1000 }, (_, i) => ({
      id: 50_000 + i,
      workflow_id: 1,
      name: 'CI',
      path: '.github/workflows/ci.yml',
      event: 'push',
      status: 'completed',
      conclusion: 'success',
      run_attempt: 2,
      head_sha: `sha${String(i).padStart(4, '0')}`,
      head_branch: 'main',
      created_at: new Date(Date.parse('2026-11-12T00:00:00Z') + i * 500_000).toISOString(),
      updated_at: new Date(Date.parse('2026-11-12T00:10:00Z') + i * 500_000).toISOString(),
      pull_requests: [],
    }));
    const jobMinByRunId = new Map<number, number>(runs.map((r, i) => [r.id, i % 2 === 0 ? 10 : 20]));

    const transport: HistoryTransport = {
      getRateLimitSnapshot: () => ({ remaining: 4800, resetAtMs: Date.now() + 3600_000 }),
      async getJson(apiPath: string): Promise<TransportResponse> {
        const endpoint = apiPath.startsWith('/') ? apiPath : `/${apiPath}`;
        if (endpoint === '/repos/org/retry-storm') return { status: 200, headers: {}, data: { private: true, visibility: 'private', default_branch: 'main' } };
        if (endpoint.startsWith('/repos/org/retry-storm/actions/workflows') && !endpoint.includes('/runs')) {
          return {
            status: 200,
            headers: {},
            data: { total_count: 1, workflows: [{ id: 1, name: 'CI', path: '.github/workflows/ci.yml', state: 'active' }] },
          };
        }
        if (endpoint.startsWith('/repos/org/retry-storm/actions/workflows/1/runs')) {
          const u = new URL(`https://api.github.com${endpoint}`);
          const page = Number(u.searchParams.get('page') ?? '1');
          const created = u.searchParams.get('created') ?? '';
          const [loIso, hiIso] = created.split('..');
          const lo = Date.parse(loIso!);
          const hi = Date.parse(hiIso!);
          const filtered = runs.filter((r) => {
            const ms = Date.parse(r.created_at);
            return ms >= lo && ms <= hi;
          });
          const slice = filtered.slice((page - 1) * 100, page * 100);
          return { status: 200, headers: {}, data: { total_count: filtered.length, workflow_runs: slice } };
        }
        const attemptMatch = endpoint.match(/\/actions\/runs\/(\d+)\/attempts\/(\d+)\/jobs/);
        if (attemptMatch) {
          const runId = Number(attemptMatch[1]);
          const attempt = Number(attemptMatch[2]);
          const mins = jobMinByRunId.get(runId) ?? 10;
          return {
            status: 200,
            headers: {},
            data: {
              total_count: 1,
              jobs: [{
                id: runId * 10 + attempt,
                run_id: runId,
                run_attempt: attempt,
                name: 'test',
                status: 'completed',
                conclusion: attempt === 1 ? 'failure' : 'success',
                started_at: '2026-11-11T00:00:00Z',
                completed_at: new Date(Date.parse('2026-11-11T00:00:00Z') + mins * 60_000).toISOString(),
                labels: ['ubuntu-24.04'],
              }],
            },
          };
        }
        if (endpoint.startsWith('/repos/org/retry-storm/pulls') || endpoint.startsWith('/repos/org/retry-storm/actions/caches')) {
          return { status: 200, headers: {}, data: endpoint.includes('caches') ? { total_count: 0, actions_caches: [] } : [] };
        }
        return { status: 404, headers: {}, data: {} };
      },
    };

    const res = await runLiveAudit({
      repos: ['org/retry-storm'],
      repoRoot: repoDir,
      days: 7,
      todayIsoDate: '2026-11-18',
      maxJobCalls: 120, // Exhausts mid-Pass-B because each retried run takes 2 calls
      noCache: true,
      allowPartial: true,
      failOn: 'none',
      transport,
    });

    const total = res.report.runtime!.total_minutes;
    const hw = res.report.runtime!.ci95_half_width_minutes;
    // Unfetched Pass-B runs must NOT be counted as 0 minutes (which would yield ~15,000 min).
    expect(total).toBeGreaterThan(26_000);
    expect(total).toBeLessThan(34_000);
    expect(Math.abs(total - 30_000)).toBeLessThanOrEqual(hw + 1);
  });
});

describe('Step 11 audit hardening regressions (all 15 root causes + init-config --json)', () => {
  test('default 7-day window covers 7 completed UTC days ending yesterday 23:59:59Z and --public-safe redacts nested repos & --snapshot-out', async () => {
    const dir = makeDir('ci-audit-s11-win-');
    const leakedRepo = `${dir}/secret-tenant`;
    const csvPath = path.join(dir, 'bill.csv');
    const snapOut = path.join(dir, 'snaps.json');
    fs.writeFileSync(
      csvPath,
      `date,provider,repo,runner_label,minutes,billed_usd\n2026-11-03,ubicloud,${leakedRepo},ubicloud-standard-4,100,0.16\n`,
    );
    const transport = makeReplayTransport({
      [leakedRepo]: {
        visibility: 'private',
        workflows: [{ id: 1, name: 'CI', path: '.github/workflows/ci.yml', yaml: 'name: CI\non: push\njobs:\n  j: { runs-on: ubuntu-24.04, steps: [{ run: echo hi }] }\n' }],
        runs: [{
          id: 1, workflow_id: 1, path: '.github/workflows/ci.yml', name: 'CI',
          head_sha: 'a', head_branch: 'main', event: 'push', conclusion: 'success',
          created_at: '2026-11-05T12:00:00Z', run_started_at: '2026-11-05T12:00:00Z', updated_at: '2026-11-05T12:01:00Z',
          jobs: [{ id: 11, name: 'j', conclusion: 'success', started_at: '2026-11-05T12:00:00Z', completed_at: '2026-11-05T12:01:00Z', labels: ['ubuntu-24.04'] }],
        }],
        mergedPrs: [],
        caches: [],
      },
    });

    let outNoCsv = '';
    const c1 = await ciAuditMain(
      ['run', '--root', dir, '--repo', leakedRepo, '--today', '2026-11-09', '--public-safe', '--no-cache', '--json'],
      { stdout: (s) => { outNoCsv += s; }, stderr: () => {}, cwd: () => dir, transport },
    );
    expect(c1).toBe(0);
    const r1 = JSON.parse(outNoCsv) as AuditReport;
    expect(r1.runtime!.window_start).toBe('2026-11-02T00:00:00Z');
    expect(r1.runtime!.window_end).toBe('2026-11-08T23:59:59Z');
    expect(outNoCsv).not.toContain(dir);

    let outCsv = '';
    const c2 = await ciAuditMain(
      ['run', '--root', dir, '--repo', leakedRepo, '--billing-csv', csvPath, '--snapshot-out', snapOut, '--today', '2026-11-09', '--public-safe', '--no-cache', '--json'],
      { stdout: (s) => { outCsv += s; }, stderr: () => {}, cwd: () => dir, transport },
    );
    expect(c2).toBe(0);
    expect(outCsv).not.toContain(dir);
    const r2 = JSON.parse(outCsv) as AuditReport;
    expect(r2.runtime!.snapshot!.repos[0]).toBe('[repo]/secret-tenant');
    expect(r2.runtime!.per_repo[0]!.repo).toBe('[repo]/secret-tenant');
    expect(Object.keys(r2.runtime!.ledger!.by_repo_usd)).toEqual(['[repo]/secret-tenant']);
    const onDiskSnaps = fs.readFileSync(snapOut, 'utf8');
    expect(onDiskSnaps).not.toContain(dir);
    expect(onDiskSnaps).toContain('[repo]/secret-tenant');
  });

  test('CI-00 excludes lower_bound/mismatched baselines, fires billed-USD alarm even when minutes are noisy, and gates sample_insufficient', () => {
    const mkSnap = (ov: Partial<CiAuditWeeklySnapshot>): CiAuditWeeklySnapshot => ({
      schema_version: 1,
      week_end: '2026-10-25',
      window_days: 7,
      repos: ['acme/app'],
      total_minutes: 1000,
      estimated_usd: 5,
      billed_usd: 100,
      cost_basis: 'billed_csv',
      ci95_half_width_minutes: 0,
      coverage: 'exact',
      runs_count: 50,
      ...ov,
    });

    const mixedPrior = [
      mkSnap({ week_end: '2026-10-04', total_minutes: 1000, coverage: 'exact' }),
      mkSnap({ week_end: '2026-10-11', total_minutes: 1000, coverage: 'exact' }),
      mkSnap({ week_end: '2026-10-18', total_minutes: 1000, coverage: 'exact' }),
      mkSnap({ week_end: '2026-10-25', total_minutes: 100, coverage: 'lower_bound' }),
      mkSnap({ week_end: '2026-10-26', total_minutes: 100, repos: ['acme/other'] }),
      mkSnap({ week_end: '2026-10-27', total_minutes: 100, window_days: 30 }),
    ];
    const stable = runCi00WeeklyDelta(
      mkSnap({ week_end: '2026-11-01', total_minutes: 1050, billed_usd: undefined, cost_basis: 'estimated_minutes_only' }),
      mixedPrior.map((s) => ({ ...s, billed_usd: undefined, cost_basis: 'estimated_minutes_only' })),
      DEFAULT_THRESHOLDS,
    );
    expect(stable.findings).toHaveLength(0);

    const noisyMinExactBill = runCi00WeeklyDelta(
      mkSnap({ week_end: '2026-11-01', total_minutes: 1100, ci95_half_width_minutes: 500, coverage: 'lower_bound', sample_insufficient: true, billed_usd: 220 }),
      mixedPrior.slice(0, 3),
      DEFAULT_THRESHOLDS,
    );
    expect(noisyMinExactBill.summary.status).toBe('findings');
    expect(noisyMinExactBill.findings[0]!.severity).toBe('critical');
    expect(noisyMinExactBill.findings[0]!.evidence).toContain('billed_csv');
    expect(noisyMinExactBill.findings[0]!.evidence).toContain('+120.0% USD');

    const insuff = runCi00WeeklyDelta(
      mkSnap({ week_end: '2026-11-01', total_minutes: 2500, billed_usd: undefined, cost_basis: 'estimated_minutes_only', sample_insufficient: true }),
      mixedPrior.slice(0, 3).map((s) => ({ ...s, billed_usd: undefined, cost_basis: 'estimated_minutes_only' })),
      DEFAULT_THRESHOLDS,
    );
    expect(insuff.summary.status).toBe('unverified');
    expect(insuff.findings).toHaveLength(0);
  });

  test('billing CSV classifies actions_linux_8_core, keeps $0 free usage minutes, and slices monthly exports to explicit --since/--until', async () => {
    const dir = makeDir('ci-audit-s11-csv-');
    const csvPath = path.join(dir, 'monthly.csv');
    fs.writeFileSync(
      csvPath,
      [
        'date,provider,repo,runner_label,minutes,billed_usd',
        '2026-11-02,github,acme/app,actions_linux_8_core,100,4.40',
        '2026-11-03,github,acme/app,ubuntu-latest,999,0.00',
        '2026-11-25,github,acme/app,actions_linux_8_core,500,22.00',
      ].join('\n') + '\n',
    );

    const parsedFull = loadBillingCsvFiles([csvPath]);
    const largerSku = parsedFull.skuSummaries.find((s) => s.sku === 'ubuntu-latest-8-cores')!;
    expect(largerSku.expectedListRate).toBe(0.022);
    expect(largerSku.multiplier).toBeCloseTo(2.0, 2);
    expect(parsedFull.totalUsageMinutes).toBe(1599);

    let out = '';
    const code = await ciAuditMain(
      ['run', '--root', dir, '--offline', '--billing-csv', csvPath, '--since', '2026-11-01', '--until', '2026-11-07', '--json'],
      { stdout: (s) => { out += s; }, stderr: () => {}, cwd: () => dir },
    );
    expect(code).toBe(0);
    const rep = JSON.parse(out) as AuditReport;
    expect(rep.runtime!.billed_usd).toBe(4.4);
    expect(rep.runtime!.total_minutes).toBe(1099);
    expect(rep.findings.some((f) => f.id === 'CI-01' && f.evidence.includes('2.00x'))).toBe(true);
  });

  test('CI-03a treats exit-0 reuse job with non-skipped sibling as a miss, CI-02 claims savings only above threshold, and GitHub metered jobs round up to whole minutes', async () => {
    const dir = makeDir('ci-audit-s11-reuse-');
    const yml = 'name: CI\non: pull_request\nconcurrency:\n  group: ci-${{ github.run_id }}\n  cancel-in-progress: true\njobs:\n  reuse: { runs-on: ubuntu-24.04, steps: [{ run: echo reuse }] }\n  suite: { needs: reuse, runs-on: ubuntu-24.04, steps: [{ run: echo test }] }\n';
    writeFiles(dir, { '.github/workflows/ci.yml': yml });

    const runs = Array.from({ length: 6 }, (_, i) => ({
      id: 300 + i, workflow_id: 1, path: '.github/workflows/ci.yml', name: 'CI',
      head_sha: `s-${i}`, head_branch: `b-${Math.min(i, 4)}`, event: 'pull_request', conclusion: 'success',
      created_at: `2026-11-0${Math.min(i + 1, 6)}T10:00:00Z`, run_started_at: `2026-11-0${Math.min(i + 1, 6)}T10:00:00Z`, updated_at: `2026-11-0${Math.min(i + 1, 6)}T10:01:00Z`,
      pull_requests: [{ number: 50 + Math.min(i, 4) }],
      jobs: [
        { id: 3000 + i * 2, name: 'reuse', conclusion: 'success', started_at: '2026-11-02T10:00:00Z', completed_at: '2026-11-02T10:00:10Z', labels: ['ubuntu-24.04'] },
        { id: 3001 + i * 2, name: 'suite', conclusion: 'success', started_at: '2026-11-02T10:00:10Z', completed_at: '2026-11-02T10:00:20Z', labels: ['ubuntu-24.04'] },
      ],
    }));
    const transport = makeReplayTransport({
      'acme/private-reuse': {
        visibility: 'private',
        workflows: [{ id: 1, name: 'CI', path: '.github/workflows/ci.yml', yaml: yml }],
        runs,
        mergedPrs: Array.from({ length: 5 }, (_, i) => ({
          number: 50 + i, merged_at: `2026-11-0${i + 2}T12:00:00Z`, merge_commit_sha: `m-${i}`,
          head_ref: `b-${i}`, head_repo_full_name: 'acme/private-reuse', base_ref: 'main',
        })),
        caches: [],
      },
    });

    const res = await runLiveAudit({
      repos: ['acme/private-reuse'],
      repoRoot: dir,
      since: '2026-11-01',
      until: '2026-11-07',
      todayIsoDate: '2026-11-08',
      noCache: true,
      transport,
    });
    expect(res.exitCode).toBe(0);
    expect(res.report.findings.some((f) => f.id === 'CI-03a')).toBe(true);
    expect(res.report.checks.find((c) => c.id === 'CI-02')?.status).toBe('pass');
    expect(res.report.runtime!.savings_by_check_usd['CI-02'] ?? 0).toBe(0);
    expect(res.report.runtime!.deduplicated_savings_usd).toBe(0);
    expect(res.report.runtime!.total_minutes).toBeCloseTo(2.0, 1);
    expect(res.report.runtime!.estimated_usd).toBeCloseTo(0.07, 2);
  });

  test('CI-09b parses ubirun-*-<epoch>- VM ages and marks unknown-age VMs incomplete (exit 4 unless --allow-partial)', async () => {
    const dir = makeDir('ci-audit-s11-vm-');
    const nowEpoch = Math.floor(Date.parse('2026-11-08T12:00:00Z') / 1000);
    const oldEpoch = nowEpoch - 30 * 3600;
    const vmsPath = path.join(dir, 'vms.json');
    const csvPath = path.join(dir, 'b.csv');
    fs.writeFileSync(csvPath, 'date,provider,repo,runner_label,minutes,billed_usd\n2026-11-05,ubicloud,acme/x,ubicloud-standard-4,10,0.02\n');

    fs.writeFileSync(vmsPath, JSON.stringify([
      { name: `ubirun-gstack-${oldEpoch}-abc-t4`, size: 'standard-4', location: 'us-east-a2' },
      { name: `ubirun-${oldEpoch}-def`, size: 'standard-4', location: 'us-east-a2' },
    ]));
    let out1 = '';
    const c1 = await ciAuditMain(
      ['run', '--root', dir, '--offline', '--billing-csv', csvPath, '--vms-json', vmsPath, '--today', '2026-11-08', '--json'],
      { stdout: (s) => { out1 += s; }, stderr: () => {}, cwd: () => dir, nowMs: () => nowEpoch * 1000 },
    );
    expect(c1).toBe(0);
    const r1 = JSON.parse(out1) as AuditReport;
    expect(r1.findings.filter((f) => f.id === 'CI-09b').length).toBe(2);

    fs.writeFileSync(vmsPath, JSON.stringify([{ name: 'mystery-vm-no-epoch' }]));
    let out2 = '';
    let err2 = '';
    const c2 = await ciAuditMain(
      ['run', '--root', dir, '--offline', '--billing-csv', csvPath, '--vms-json', vmsPath, '--today', '2026-11-08', '--json'],
      { stdout: (s) => { out2 += s; }, stderr: (s) => { err2 += s; }, cwd: () => dir, nowMs: () => nowEpoch * 1000 },
    );
    expect(c2).toBe(4);
    expect(err2).toContain('CI_AUDIT_INCOMPLETE');
    const r2 = JSON.parse(out2) as AuditReport;
    expect(r2.checks.find((c) => c.id === 'CI-09b')?.status).toBe('unverified');
  });

  test('fleet deadline expiration degrades gracefully with --allow-partial, records --deadline-s, guards CI-05 on incomplete Pass-A, skips saving truncated snapshot, and prunes disk cache', async () => {
    const dir = makeDir('ci-audit-s11-deadline-');
    const stateDir = makeDir('ci-audit-s11-state-');
    const prevState = process.env.GSTACK_STATE_ROOT;
    process.env.GSTACK_STATE_ROOT = stateDir;
    try {
      const cache = new HistoryDiskCache({ repoRoot: dir, ttlDays: 30, maxMb: 10 });
      const oldNow = Date.parse('2026-11-08T12:00:00Z');
      cache.set('acme/a', 'jobs:stale:1', [{ id: 1, run_id: 1, run_attempt: 1, workflow_name: 'CI', name: 'j', status: 'completed', conclusion: 'success', started_at: null, completed_at: null, labels: [] }], oldNow - 45 * 86_400_000);
      const listCacheJson = (root: string): string[] => {
        const out: string[] = [];
        if (!fs.existsSync(root)) return out;
        for (const e of fs.readdirSync(root, { withFileTypes: true })) {
          const p = path.join(root, e.name);
          if (e.isDirectory()) out.push(...listCacheJson(p));
          else if (e.name.endsWith('.json')) out.push(p);
        }
        return out;
      };
      const staleFiles = listCacheJson(cache.cacheRoot);
      expect(staleFiles.length).toBe(1);
      const stalePath = staleFiles[0]!;
      const staleSec = (oldNow - 45 * 86_400_000) / 1000;
      fs.utimesSync(stalePath, staleSec, staleSec);

      let fakeNow = oldNow;
      const yml = 'name: Paid\non: push\njobs:\n  j: { runs-on: ubicloud-standard-4, steps: [{ run: echo hi }] }\n';
      const baseTransport = makeReplayTransport({
        'acme/a': {
          visibility: 'public',
          workflows: [{ id: 1, name: 'Paid', path: '.github/workflows/paid.yml', yaml: yml }],
          runs: Array.from({ length: 4 }, (_, i) => ({
            id: 10 + i, workflow_id: 1, path: '.github/workflows/paid.yml', name: 'Paid',
            head_sha: `h${i}`, head_branch: 'main', event: 'push', conclusion: 'success',
            created_at: `2026-11-0${i + 2}T10:00:00Z`, run_started_at: `2026-11-0${i + 2}T10:00:00Z`, updated_at: `2026-11-0${i + 2}T10:10:00Z`,
            jobs: [{ id: 100 + i, name: 'j', conclusion: 'success', started_at: `2026-11-0${i + 2}T10:00:00Z`, completed_at: `2026-11-0${i + 2}T10:10:00Z`, labels: ['ubicloud-standard-4'] }],
          })),
          mergedPrs: [],
          caches: [],
        },
        'acme/b': {
          visibility: 'public',
          workflows: [{ id: 2, name: 'Paid', path: '.github/workflows/paid.yml', yaml: yml }],
          runs: [],
          mergedPrs: [],
          caches: [],
        },
      });
      const transport: HistoryTransport = {
        async getJson(apiPath: string): Promise<TransportResponse> {
          if (apiPath.includes('/jobs')) fakeNow += 2000;
          return baseTransport.getJson(apiPath);
        },
      };

      const snapOut = path.join(dir, 'out-snaps.json');
      const res = await runLiveAudit({
        repos: ['acme/a', 'acme/b'],
        repoRoot: dir,
        since: '2026-11-01',
        until: '2026-11-07',
        todayIsoDate: '2026-11-08',
        deadlineSeconds: 1,
        allowPartial: true,
        snapshotOutPath: snapOut,
        nowMs: () => fakeNow,
        transport,
      });

      expect(res.exitCode).toBe(0);
      expect(res.report.coverage).toBe('lower_bound');
      expect(res.report.runtime!.truncation_flags).toContain('--deadline-s');
      expect(res.report.runtime!.truncation_flags).not.toContain('--max-job-calls');
      expect(res.report.runtime!.uncovered_ranges.some((u) => u.reason === 'deadline')).toBe(true);
      expect(res.report.checks.find((c) => c.id === 'CI-05')?.status).toBe('unverified');
      const saved = JSON.parse(fs.readFileSync(snapOut, 'utf8'));
      expect(saved.snapshots).toHaveLength(0);
      // Stale 45-day-old file must already be unlinked on disk by runLiveAudit's cache.prune()
      expect(fs.existsSync(stalePath)).toBe(false);
    } finally {
      if (prevState === undefined) delete process.env.GSTACK_STATE_ROOT;
      else process.env.GSTACK_STATE_ROOT = prevState;
    }
  });

  test('init-config --json emits structured JSON output', async () => {
    const dir = makeDir('ci-audit-s11-init-');
    let out = '';
    const code = await ciAuditMain(
      ['init-config', '--root', dir, '--json'],
      { stdout: (s) => { out += s; }, stderr: () => {}, cwd: () => dir },
    );
    expect(code).toBe(0);
    const parsed = JSON.parse(out);
    expect(parsed.schema_version).toBe(1);
    expect(parsed.status).toBe('created');
    expect(parsed.path).toContain(path.join('.gstack', 'ci-audit.json'));
  });
});

describe('Final read-only review blocker regressions (#1-#10)', () => {
  test('#1 sampled busy repo (>200 runs/wk) stays exact, fires CI-00 Critical on +300% jump, and persists weekly snapshot', async () => {
    const dir = makeDir('ci-audit-r2-sampled-');
    const yml = 'name: CI\non: push\njobs:\n  j: { runs-on: ubuntu-24.04, steps: [{ run: echo ok }] }\n';
    writeFiles(dir, { '.github/workflows/ci.yml': yml });

    // 400 completed runs (10 min each = 4000 min) > default maxJobCalls (200)
    const runs = Array.from({ length: 400 }, (_, i) => {
      const day = 1 + (i % 7);
      const hr = Math.floor(i / 20) % 24;
      const min = (i * 3) % 50;
      const start = `2026-11-0${day}T${String(hr).padStart(2, '0')}:${String(min).padStart(2, '0')}:00Z`;
      const end = new Date(Date.parse(start) + 10 * 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
      return {
        id: 50_000 + i, workflow_id: 1, path: '.github/workflows/ci.yml', name: 'CI',
        head_sha: `s${i}`, head_branch: 'main', event: 'push', conclusion: 'success',
        created_at: start, run_started_at: start, updated_at: end,
        jobs: [{ id: 500_000 + i, name: 'j', conclusion: 'success', started_at: start, completed_at: end, labels: ['ubuntu-24.04'] }],
      };
    });
    const transport = makeReplayTransport({
      'acme/busy': {
        visibility: 'public',
        workflows: [{ id: 1, name: 'CI', path: '.github/workflows/ci.yml', yaml: yml }],
        runs,
        mergedPrs: [],
        caches: [],
      },
    });
    const priorPath = path.join(dir, 'prior.json');
    const snapOut = path.join(dir, 'out.json');
    fs.writeFileSync(priorPath, JSON.stringify({
      schema_version: 1,
      snapshots: [1, 2, 3, 4].map((w) => ({
        schema_version: 1, week_end: `2026-10-${String(w * 7).padStart(2, '0')}`, window_days: 7,
        repos: ['acme/busy'], total_minutes: 1000, estimated_usd: 0, cost_basis: 'estimated_minutes_only',
        ci95_half_width_minutes: 0, coverage: 'exact', runs_count: 100,
      })),
    }));

    const res = await runLiveAudit({
      repos: ['acme/busy'], repoRoot: dir, since: '2026-11-01', until: '2026-11-07', todayIsoDate: '2026-11-08',
      priorSnapshotsPath: priorPath, snapshotOutPath: snapOut, noCache: true, transport,
    });
    expect(res.exitCode).toBe(0);
    expect(res.report.coverage).toBe('exact');
    expect(res.report.findings.some((f) => f.id === 'CI-00' && f.severity === 'critical')).toBe(true);
    const saved = JSON.parse(fs.readFileSync(snapOut, 'utf8'));
    expect(saved.snapshots.length).toBe(5);
    expect(saved.snapshots[4].week_end).toBe('2026-11-07');
  });

  test('#2 CI-03a recognizes reuse hits when an if: always() aggregate job runs (free-tests.yml pattern) and still catches misses with unrelated skipped jobs', async () => {
    const dir = makeDir('ci-audit-r2-reuse-');
    const yml = [
      'name: Free Tests',
      'on: pull_request',
      'jobs:',
      '  reuse:',
      '    runs-on: ubuntu-24.04',
      '    steps: [{ run: echo check }]',
      '  docs-lane:',
      '    if: false',
      '    runs-on: ubuntu-24.04',
      '    steps: [{ run: echo docs }]',
      '  free-suite:',
      "    needs: reuse",
      "    if: ${{ !cancelled() && needs.reuse.outputs.reused != 'true' }}",
      '    runs-on: ubuntu-24.04',
      '    steps: [{ run: echo test }]',
      '  free-tests:',
      '    needs: [reuse, free-suite]',
      '    if: always()',
      '    runs-on: ubuntu-24.04',
      '    steps: [{ run: echo aggregate }]',
    ].join('\n') + '\n';
    writeFiles(dir, { '.github/workflows/free-tests.yml': yml });

    // 6 real reuse hits: free-suite (1) skipped, free-tests (if: always()) succeeded -> 100% hit rate (PASS!)
    const hitRuns = Array.from({ length: 6 }, (_, i) => ({
      id: 100 + i, workflow_id: 1, path: '.github/workflows/free-tests.yml', name: 'Free Tests',
      head_sha: `h${i}`, head_branch: 'main', event: 'pull_request', conclusion: 'success',
      created_at: `2026-11-0${i + 1}T10:00:00Z`, run_started_at: `2026-11-0${i + 1}T10:00:00Z`, updated_at: `2026-11-0${i + 1}T10:01:00Z`,
      jobs: [
        { id: 1000 + i * 4, name: 'reuse', conclusion: 'success', started_at: '2026-11-02T10:00:00Z', completed_at: '2026-11-02T10:00:30Z', labels: ['ubuntu-24.04'] },
        { id: 1001 + i * 4, name: 'free-suite (1)', conclusion: 'skipped', started_at: null, completed_at: null, labels: ['ubuntu-24.04'] },
        { id: 1002 + i * 4, name: 'free-tests', conclusion: 'success', started_at: '2026-11-02T10:00:30Z', completed_at: '2026-11-02T10:00:40Z', labels: ['ubuntu-24.04'] },
      ],
    }));
    const hitRes = await runLiveAudit({
      repos: ['acme/hits'], repoRoot: dir, since: '2026-11-01', until: '2026-11-07', todayIsoDate: '2026-11-08', noCache: true,
      transport: makeReplayTransport({ 'acme/hits': { visibility: 'public', workflows: [{ id: 1, name: 'Free Tests', path: '.github/workflows/free-tests.yml', yaml: yml }], runs: hitRuns, mergedPrs: [], caches: [] } }),
    });
    expect(hitRes.report.checks.find((c) => c.id === 'CI-03a')?.status).toBe('pass');
    expect(hitRes.report.findings.some((f) => f.id === 'CI-03a')).toBe(false);

    // 6 real misses where unrelated docs-lane is skipped BUT reuse-gated free-suite (1) ran -> 0% hit rate (FINDING!)
    const missRuns = Array.from({ length: 6 }, (_, i) => ({
      id: 200 + i, workflow_id: 1, path: '.github/workflows/free-tests.yml', name: 'Free Tests',
      head_sha: `m${i}`, head_branch: 'main', event: 'pull_request', conclusion: 'success',
      created_at: `2026-11-0${i + 1}T10:00:00Z`, run_started_at: `2026-11-0${i + 1}T10:00:00Z`, updated_at: `2026-11-0${i + 1}T10:05:00Z`,
      jobs: [
        { id: 2000 + i * 4, name: 'reuse', conclusion: 'success', started_at: '2026-11-02T10:00:00Z', completed_at: '2026-11-02T10:00:30Z', labels: ['ubuntu-24.04'] },
        { id: 2001 + i * 4, name: 'docs-lane', conclusion: 'skipped', started_at: null, completed_at: null, labels: ['ubuntu-24.04'] },
        { id: 2002 + i * 4, name: 'free-suite (1)', conclusion: 'success', started_at: '2026-11-02T10:00:30Z', completed_at: '2026-11-02T10:04:00Z', labels: ['ubuntu-24.04'] },
        { id: 2003 + i * 4, name: 'free-tests', conclusion: 'success', started_at: '2026-11-02T10:04:00Z', completed_at: '2026-11-02T10:04:10Z', labels: ['ubuntu-24.04'] },
      ],
    }));
    const missRes = await runLiveAudit({
      repos: ['acme/misses'], repoRoot: dir, since: '2026-11-01', until: '2026-11-07', todayIsoDate: '2026-11-08', noCache: true,
      transport: makeReplayTransport({ 'acme/misses': { visibility: 'public', workflows: [{ id: 1, name: 'Free Tests', path: '.github/workflows/free-tests.yml', yaml: yml }], runs: missRuns, mergedPrs: [], caches: [] } }),
    });
    expect(missRes.report.findings.some((f) => f.id === 'CI-03a')).toBe(true);
  });

  test('#3 CI-09b matches ubi-runner prefix and org owner= keep-file entries, and #4 --public-safe strips extra prior snapshot fields', async () => {
    const dir = makeDir('ci-audit-r2-keep-');
    const csvPath = path.join(dir, 'b.csv');
    const vmsPath = path.join(dir, 'vms.json');
    const keepPath = path.join(dir, 'keep.md');
    const priorPath = path.join(dir, 'prior.json');
    const snapOut = path.join(dir, 'snaps.json');
    fs.writeFileSync(csvPath, 'date,provider,repo,runner_label,minutes,billed_usd\n2026-11-05,ubicloud,acme/x,ubicloud-standard-4,10,0.02\n');
    fs.writeFileSync(keepPath, [
      '# Org keep list',
      '- owner=evalcrew | long run | until=2026-12-31',
      'ubirun-team- until=2026-12-31',
      '| ubirun-gstack-173000 | soak | 2026-12-31 |',
    ].join('\n') + '\n');
    fs.writeFileSync(vmsPath, JSON.stringify([
      { name: 'ubirun-evalcrew-1730000001-a-t24', age_hours: 48 },
      { name: 'ubirun-team-1730000002-b-t24', age_hours: 48 },
      { name: 'ubirun-gstack-1730009999-c-t24', age_hours: 48 },
      { name: 'ubirun-unkept-1730000003-d-t4', age_hours: 48 },
    ]));
    // Prior snapshot carrying an injected private extra field
    fs.writeFileSync(priorPath, JSON.stringify({
      schema_version: 1,
      snapshots: [{
        schema_version: 1, week_end: '2026-10-25', window_days: 7, repos: ['acme/x'],
        total_minutes: 10, estimated_usd: 0.02, billed_usd: 0.02, cost_basis: 'billed_csv',
        ci95_half_width_minutes: 0, coverage: 'exact', runs_count: 1,
        private_note: 'SUPER_SECRET_LEAK_TOKEN',
      }],
    }));

    let out = '';
    const code = await ciAuditMain(
      ['run', '--root', dir, '--offline', '--billing-csv', csvPath, '--vms-json', vmsPath, '--keep-file', keepPath, '--prior-snapshots', priorPath, '--snapshot-out', snapOut, '--public-safe', '--today', '2026-11-08', '--json'],
      { stdout: (s) => { out += s; }, stderr: () => {}, cwd: () => dir },
    );
    expect(code).toBe(0);
    const rep = JSON.parse(out) as AuditReport;
    const ci09b = rep.findings.filter((f) => f.id === 'CI-09b');
    expect(ci09b.length).toBe(1);
    expect(ci09b[0]!.fingerprint).toContain('CI-09b:live-vm:ubirun-unkept-');
    const savedRaw = fs.readFileSync(snapOut, 'utf8');
    expect(savedRaw).not.toContain('private_note');
    expect(savedRaw).not.toContain('SUPER_SECRET_LEAK_TOKEN');
  });

  test('#6 blank required CSV money cell throws CI_AUDIT_CSV_INVALID while explicit 0.00 succeeds', () => {
    const dir = makeDir('ci-audit-r2-csv-');
    const badCsv = path.join(dir, 'truncated.csv');
    fs.writeFileSync(badCsv, 'date,provider,repo,runner_label,minutes,billed_usd\n2026-11-02,ubicloud,acme/a,ubicloud-standard-4,100,\n');
    expect(() => loadBillingCsvFiles([badCsv])).toThrow(/non-numeric amount/i);

    const zeroCsv = path.join(dir, 'zero.csv');
    fs.writeFileSync(zeroCsv, 'date,provider,repo,runner_label,minutes,billed_usd\n2026-11-02,github,acme/a,ubuntu-latest,100,0.00\n');
    const ok = loadBillingCsvFiles([zeroCsv]);
    expect(ok.ledger.account_total_usd).toBe(0);
    expect(ok.totalUsageMinutes).toBe(100);
  });

  test('#7 label order independence, #8 CI-06 supersession clipping, and #9 fleet CI-05 shared-owner concurrency headroom', async () => {
    const dir = makeDir('ci-audit-r2-runtime-');
    const paidYml = 'name: Paid\non: pull_request\njobs:\n  j: { runs-on: ubicloud-standard-8, steps: [{ run: echo hi }] }\n';
    writeFiles(dir, { '.github/workflows/paid.yml': paidYml });

    // Repo A: label order ['self-hosted','linux','ubicloud-standard-8'] + overlapping PR run where 54 of 60 min finished before supersession (only 6 min avoidable!)
    // Plus 2 simultaneous paid workflows across acme/a and acme/b against a tight concurrency cap of 2 -> only ONE can migrate!
    const transport = makeReplayTransport({
      'acme/a': {
        visibility: 'public',
        workflows: [{ id: 1, name: 'Paid', path: '.github/workflows/paid.yml', yaml: paidYml }],
        runs: [
          {
            id: 1, workflow_id: 1, path: '.github/workflows/paid.yml', name: 'Paid',
            head_sha: 's1', head_branch: 'feat', event: 'pull_request', conclusion: 'success',
            created_at: '2026-11-02T10:00:00Z', run_started_at: '2026-11-02T10:00:00Z', updated_at: '2026-11-02T11:00:00Z',
            pull_requests: [{ number: 7 }],
            jobs: [
              { id: 11, name: 'early-done', conclusion: 'success', started_at: '2026-11-02T10:00:00Z', completed_at: '2026-11-02T10:20:00Z', labels: ['self-hosted', 'linux', 'ubicloud-standard-8'] },
              { id: 12, name: 'long-job', conclusion: 'success', started_at: '2026-11-02T10:00:00Z', completed_at: '2026-11-02T11:00:00Z', labels: ['self-hosted', 'linux', 'ubicloud-standard-8'] },
            ],
          },
          {
            id: 2, workflow_id: 1, path: '.github/workflows/paid.yml', name: 'Paid',
            head_sha: 's2', head_branch: 'feat', event: 'pull_request', conclusion: 'success',
            created_at: '2026-11-02T10:54:00Z', run_started_at: '2026-11-02T10:54:00Z', updated_at: '2026-11-02T11:10:00Z',
            pull_requests: [{ number: 7 }],
            jobs: [
              { id: 21, name: 'long-job', conclusion: 'success', started_at: '2026-11-02T10:54:00Z', completed_at: '2026-11-02T11:10:00Z', labels: ['ubicloud-standard-8', 'self-hosted'] },
            ],
          },
        ],
        mergedPrs: [],
        caches: [],
      },
      'acme/b': {
        visibility: 'public',
        workflows: [{ id: 2, name: 'PaidB', path: '.github/workflows/paid-b.yml', yaml: paidYml }],
        runs: [{
          id: 3, workflow_id: 2, path: '.github/workflows/paid-b.yml', name: 'PaidB',
          head_sha: 'b1', head_branch: 'main', event: 'push', conclusion: 'success',
          created_at: '2026-11-02T10:00:00Z', run_started_at: '2026-11-02T10:00:00Z', updated_at: '2026-11-02T10:30:00Z',
          jobs: [
            { id: 31, name: 'j1', conclusion: 'success', started_at: '2026-11-02T10:00:00Z', completed_at: '2026-11-02T10:30:00Z', labels: ['ubicloud-standard-8'] },
            { id: 32, name: 'j2', conclusion: 'success', started_at: '2026-11-02T10:00:00Z', completed_at: '2026-11-02T10:30:00Z', labels: ['ubicloud-standard-8'] },
          ],
        }],
        mergedPrs: [],
        caches: [],
      },
    });

    const cfgPath = path.join(dir, 'cfg.json');
    fs.writeFileSync(cfgPath, JSON.stringify({ schema_version: 1, thresholds: { github_standard_concurrency_limit: 3 } }));

    const res = await runLiveAudit({
      repos: ['acme/a', 'acme/b'], repoRoot: dir, configPath: cfgPath,
      since: '2026-11-01', until: '2026-11-07', todayIsoDate: '2026-11-08', noCache: true, transport,
    });
    // #7: ubicloud-standard-8 ($0.005/min as of Nov 2026) priced identically regardless of 'self-hosted' label order:
    // acme/a total = 20 + 60 + 16 = 96 min @ $0.005 = $0.48 (not fallback $0.006 = $0.58)
    const repoA = res.report.runtime!.per_repo.find((p) => p.repo === 'acme/a')!;
    expect(repoA.estimated_usd).toBeCloseTo(0.48, 2);

    // #8: CI-06 clipped earlier run to post-10:54 supersession (~6.0 min, NOT 80.0 min)
    const ci06 = res.report.findings.find((f) => f.id === 'CI-06' && f.fingerprint.includes('runtime-overlap'))!;
    expect(ci06.evidence).toContain('~6.0 min');

    // #9: shared owner 'acme' limit=3: repoA peak=2 + repoB peak=2 = 4 > 3, so at most ONE repo's workflow gets CI-05
    const ci05s = res.report.findings.filter((f) => f.id === 'CI-05');
    expect(ci05s.length).toBe(1);
  });

  test('#10 diff mode resolves a fixed literal job even when an unrelated new dynamic job is added in the same workflow', () => {
    const dir = makeDir('ci-audit-r2-diff-');
    const git = (args: string[]) => spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', timeout: 10_000 });
    git(['init', '-b', 'main']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test']);
    writeFiles(dir, {
      '.github/workflows/ci.yml': 'name: CI\non: pull_request\nconcurrency:\n  group: ci-${{ github.run_id }}\n  cancel-in-progress: true\njobs:\n  job_a:\n    runs-on: ubicloud-premium-8\n    steps: [{ run: echo a }]\n',
    });
    git(['add', '.']);
    git(['commit', '-m', 'base']);

    // Fix job_a to free ubuntu-24.04 AND add unrelated dynamic job_b in the same file
    writeFiles(dir, {
      '.github/workflows/ci.yml': 'name: CI\non: pull_request\nconcurrency:\n  group: ci-${{ github.run_id }}\n  cancel-in-progress: true\njobs:\n  job_a:\n    runs-on: ubuntu-24.04\n    steps: [{ run: echo a }]\n  job_b:\n    runs-on: ${{ inputs.runner }}\n    steps: [{ run: echo b }]\n',
    });
    const res = runDiffAudit({ repoRoot: dir, baseRef: 'HEAD', todayIsoDate: '2026-11-08' });
    expect(res.exitCode).toBe(0);
    expect(res.report.diff!.resolved_fingerprints.some((fp) => fp.includes('job_a'))).toBe(true);
  });
});

describe('ci-audit sampling, keep-file normalization, billing CSV join, and CI-00 lower-bound regressions', () => {
  test('retry-aware job-call budgeting fits busy retried repos inside --max-job-calls and keeps coverage exact', async () => {
    const dir = makeDir('ci-audit-retry-budget-');
    const yml = 'name: CI\non: push\njobs:\n  j: { runs-on: ubuntu-24.04, steps: [{ run: echo ok }] }\n';
    writeFiles(dir, { '.github/workflows/ci.yml': yml });

    // 300 runs: 20% retried once (run_attempt=2), 10% retried twice (run_attempt=3) -> 420 expected calls > default 200.
    // Total weekly minutes ~3,300 min vs 1,000 min baseline (+230% -> CI-00 Critical, tight 95% CI).
    const runs = Array.from({ length: 300 }, (_, i) => {
      const attempt = i % 10 === 0 ? 3 : i % 4 === 0 ? 2 : 1;
      const perAttemptMins = attempt === 3 ? 4 : attempt === 2 ? 6 : 10;
      const startMs = Date.parse('2026-11-01T00:00:00Z') + i * 30 * 60_000;
      const start = new Date(startMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
      const end = new Date(startMs + perAttemptMins * 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
      return {
        id: 70_000 + i,
        workflow_id: 1,
        path: '.github/workflows/ci.yml',
        name: 'CI',
        head_sha: `sha${i}`,
        head_branch: 'main',
        event: 'push',
        conclusion: 'success',
        run_attempt: attempt,
        created_at: start,
        run_started_at: start,
        updated_at: end,
        jobs: [{ id: 700_000 + i, name: 'j', conclusion: 'success', started_at: start, completed_at: end, labels: ['ubuntu-24.04'] }],
      };
    });

    const priorPath = path.join(dir, 'prior.json');
    const snapOut = path.join(dir, 'out.json');
    fs.writeFileSync(priorPath, JSON.stringify({
      schema_version: 1,
      snapshots: [1, 2, 3, 4].map((w) => ({
        schema_version: 1,
        week_end: `2026-10-${String(w * 7).padStart(2, '0')}`,
        window_days: 7,
        repos: ['acme/retried'],
        total_minutes: 1000,
        estimated_usd: 0,
        cost_basis: 'estimated_minutes_only',
        ci95_half_width_minutes: 0,
        coverage: 'exact',
        runs_count: 100,
      })),
    }));

    const transport = makeReplayTransport({
      'acme/retried': {
        visibility: 'public',
        workflows: [{ id: 1, name: 'CI', path: '.github/workflows/ci.yml', yaml: yml }],
        runs,
        mergedPrs: [],
        caches: [],
      },
    });

    const res = await runLiveAudit({
      repos: ['acme/retried'],
      repoRoot: dir,
      since: '2026-11-01',
      until: '2026-11-07',
      todayIsoDate: '2026-11-08',
      maxJobCalls: 200,
      priorSnapshotsPath: priorPath,
      snapshotOutPath: snapOut,
      noCache: true,
      transport,
    });

    expect(res.exitCode).toBe(0);
    expect(res.report.coverage).toBe('exact');
    expect(res.report.runtime!.truncation_flags).not.toContain('--max-job-calls');
    expect(res.report.runtime!.uncovered_ranges).toEqual([]);
    expect(res.report.findings.some((f) => f.id === 'CI-00' && f.severity === 'critical')).toBe(true);
    const saved = JSON.parse(fs.readFileSync(snapOut, 'utf8'));
    expect(saved.snapshots.length).toBe(5);

    // Extreme multi-workflow skew: one heavy retried workflow (60 attempts) + 200 single-attempt runs under 100 calls.
    const skewedRuns: HistoryRun[] = [
      {
        id: 99_999, workflow_id: 2, workflow_path: '.github/workflows/heavy.yml', name: 'Heavy',
        head_sha: 'h0', head_branch: 'main', head_repository_full_name: 'acme/skew',
        event: 'push', status: 'completed', conclusion: 'success', run_attempt: 60,
        created_at: '2026-11-02T00:00:00Z', updated_at: '2026-11-02T00:10:00Z', run_started_at: '2026-11-02T00:00:00Z', pull_requests: [],
      },
      ...Array.from({ length: 200 }, (_, i) => ({
        id: 80_000 + i, workflow_id: 1, workflow_path: '.github/workflows/ci.yml', name: 'CI',
        head_sha: `s${i}`, head_branch: 'main', head_repository_full_name: 'acme/skew',
        event: 'push', status: 'completed', conclusion: 'success', run_attempt: 1,
        created_at: new Date(Date.parse('2026-11-01T00:00:00Z') + i * 20 * 60_000).toISOString(),
        updated_at: new Date(Date.parse('2026-11-01T00:05:00Z') + i * 20 * 60_000).toISOString(),
        run_started_at: new Date(Date.parse('2026-11-01T00:00:00Z') + i * 20 * 60_000).toISOString(),
        pull_requests: [],
      })),
    ];
    const sel = selectPassBAndPassARuns(skewedRuns, 100);
    const plannedCalls = sel.selectedRuns.reduce((sum, r) => sum + expectedAttemptCalls(r), 0);
    expect(plannedCalls).toBeLessThanOrEqual(100);
    expect(sel.passBRunWeights.has(99_999)).toBe(true);
  });

  test('hash-stratified sampling resists periodic alternating workloads and 100% census assigns weight 1 to concurrency-only runs', async () => {
    const dir = makeDir('ci-audit-periodic-census-');
    const yml = 'name: CI\non: push\njobs:\n  j: { runs-on: ubuntu-24.04, steps: [{ run: echo ok }] }\n';
    writeFiles(dir, { '.github/workflows/ci.yml': yml });

    // 28 alternating 60m / 1m runs (14 x 60m + 14 x 1m = exact 854 min).
    // Fixed-midpoint systematic sampling previously aliased to 28m with 0 CI half-width.
    const alternatingRuns = Array.from({ length: 28 }, (_, i) => {
      const mins = i % 2 === 0 ? 60 : 1;
      const startMs = Date.parse('2026-11-01T00:00:00Z') + i * 5 * 3_600_000;
      const start = new Date(startMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
      const end = new Date(startMs + mins * 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
      return {
        id: 1000 + i,
        workflow_id: 1,
        path: '.github/workflows/ci.yml',
        name: 'CI',
        head_sha: `alt${i}`,
        head_branch: 'main',
        event: 'push',
        conclusion: 'success',
        created_at: start,
        run_started_at: start,
        updated_at: end,
        jobs: [{ id: 10_000 + i, name: 'j', conclusion: 'success', started_at: start, completed_at: end, labels: ['ubuntu-24.04'] }],
      };
    });

    const altRes = await runLiveAudit({
      repos: ['acme/alternating'],
      repoRoot: dir,
      since: '2026-11-01',
      until: '2026-11-07',
      todayIsoDate: '2026-11-08',
      maxJobCalls: 20,
      noCache: true,
      transport: makeReplayTransport({
        'acme/alternating': {
          visibility: 'public',
          workflows: [{ id: 1, name: 'CI', path: '.github/workflows/ci.yml', yaml: yml }],
          runs: alternatingRuns,
          mergedPrs: [],
          caches: [],
        },
      }),
    });

    expect(altRes.exitCode).toBe(0);
    expect(altRes.report.coverage).toBe('exact');
    expect(altRes.report.runtime!.total_minutes).toBeGreaterThan(300);
    expect(altRes.report.runtime!.ci95_half_width_minutes).toBeGreaterThan(0);
    expect(Math.abs(altRes.report.runtime!.total_minutes - 854)).toBeLessThanOrEqual(
      altRes.report.runtime!.ci95_half_width_minutes + 1,
    );

    // 100% census with 150 runs under default maxJobCalls=200: 130 quiet 1m runs + 20 simultaneous 60m burst runs = exact 1,330 min.
    // Previously Pass B capped at 130 runs and Pass A fetched the 20 burst runs at weight 0.
    const censusRuns = [
      ...Array.from({ length: 130 }, (_, i) => {
        const startMs = Date.parse('2026-11-01T00:00:00Z') + i * 60 * 60_000;
        const start = new Date(startMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
        const end = new Date(startMs + 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
        return {
          id: 2000 + i,
          workflow_id: 1,
          path: '.github/workflows/ci.yml',
          name: 'CI',
          head_sha: `q${i}`,
          head_branch: 'main',
          event: 'push',
          conclusion: 'success',
          created_at: start,
          run_started_at: start,
          updated_at: end,
          jobs: [{ id: 20_000 + i, name: 'j', conclusion: 'success', started_at: start, completed_at: end, labels: ['ubuntu-24.04'] }],
        };
      }),
      ...Array.from({ length: 20 }, (_, i) => {
        const start = '2026-11-07T12:00:00Z';
        const end = '2026-11-07T13:00:00Z';
        return {
          id: 3000 + i,
          workflow_id: 1,
          path: '.github/workflows/ci.yml',
          name: 'CI',
          head_sha: `b${i}`,
          head_branch: 'main',
          event: 'push',
          conclusion: 'success',
          created_at: start,
          run_started_at: start,
          updated_at: end,
          jobs: [{ id: 30_000 + i, name: 'j', conclusion: 'success', started_at: start, completed_at: end, labels: ['ubuntu-24.04'] }],
        };
      }),
    ];

    const censusClient = new GitHubActionsHistoryClient(makeReplayTransport({
      'acme/census': {
        visibility: 'public',
        workflows: [{ id: 1, name: 'CI', path: '.github/workflows/ci.yml', yaml: yml }],
        runs: censusRuns,
        mergedPrs: [],
        caches: [],
      },
    }));
    const collected = await collectRepoRuntimeData({
      repo: 'acme/census',
      repoRoot: dir,
      startIso: '2026-11-01T00:00:00Z',
      endIso: '2026-11-07T23:59:59Z',
      client: censusClient,
      maxListCalls: 100,
      maxJobCalls: 200,
      deadlineMs: Date.now() + 30_000,
    });
    expect(collected.coverage).toBe('exact');
    expect(collected.ci95HalfWidthMinutes).toBe(0);
    expect(collected.totalMinutes).toBe(1330);
    expect(collected.passBRunWeights.size).toBe(150);
    for (const r of censusRuns) {
      expect(collected.passBRunWeights.get(r.id)).toBe(1);
    }

    // Direct census promotion check: even if Pass B strata only covered 8 of 10 runs and 2 concurrency-only runs
    // completed a 100% fetch, reconcileFetchedRunWeights assigns census weight 1 to all 10 runs.
    const tenRuns: HistoryRun[] = Array.from({ length: 10 }, (_, i) => ({
      id: 4000 + i, workflow_id: 1, workflow_path: '.github/workflows/ci.yml', name: 'CI',
      head_sha: `r${i}`, head_branch: 'main', head_repository_full_name: 'acme/ten',
      event: 'push', status: 'completed', conclusion: 'success', run_attempt: 1,
      created_at: `2026-11-02T0${i}:00:00Z`, updated_at: `2026-11-02T0${i}:05:00Z`, run_started_at: `2026-11-02T0${i}:00:00Z`, pull_requests: [],
    }));
    const partialStrata = [{ workflowPath: '.github/workflows/ci.yml', stratumSize: 10, sampledRunIds: tenRuns.slice(0, 8).map((r) => r.id), weight: 1.25 }];
    const reconciled = reconcileFetchedRunWeights(
      tenRuns,
      partialStrata,
      new Set(tenRuns.map((r) => r.id)),
      'acme/ten',
      '2026-11-01T00:00:00Z',
      '2026-11-07T23:59:59Z',
      'job_call_cap',
    );
    expect(reconciled.allRunsFetched).toBe(true);
    expect(reconciled.effectiveWeights.size).toBe(10);
    expect(reconciled.effectiveWeights.get(4008)).toBe(1);
    expect(reconciled.effectiveWeights.get(4009)).toBe(1);
  });

  test('CI-09b normalizes hyphenated owner= and ubirun- keep-file prefixes without prefix collisions', () => {
    const dir = makeDir('ci-audit-ci09b-norm-');
    const keepPath = path.join(dir, 'keep.md');
    const vmsPath = path.join(dir, 'vms.json');
    fs.writeFileSync(keepPath, [
      '# Keep list',
      '- owner=TEAM-237 | eval soak | until=2026-12-31',
      '| owner=OPS_42 | nightly | 2026-12-31 |',
      'ubirun-ALPHA-99- until=2026-12-31',
      '| ubirun-BETA-12-173000 | pinned | 2026-12-31 |',
      '- owner=TEAM | short owner | until=2026-12-31',
    ].join('\n') + '\n');
    fs.writeFileSync(vmsPath, JSON.stringify([
      { name: 'ubirun-team237-1730000001-a-t24', age_hours: 48 },
      { name: 'ubirun-ops42-1730000002-b-t24', age_hours: 48 },
      { name: 'ubirun-alpha99-1730000003-c-t24', age_hours: 48 },
      { name: 'ubirun-beta12-1730009999-d-t24', age_hours: 48 },
      { name: 'custom-host-1', owner: 'team237', age_hours: 48 },
      { name: 'ubirun-team2370-1730000004-e-t24', age_hours: 48 },
      { name: 'ubirun-alpha990-1730000005-f-t24', age_hours: 48 },
      { name: 'ubirun-beta12-1740000000-g-t24', age_hours: 48 },
      { name: 'ubirun-team-999-1730000006-h-t24', age_hours: 48 },
    ]));

    const res = runCi09bLiveVms({
      vmsJsonPath: vmsPath,
      keepFilePath: keepPath,
      todayIsoDate: '2026-11-08',
      thresholds: DEFAULT_THRESHOLDS,
    });
    expect(res.sourceFailed).toBe(false);
    expect(res.findings.map((f) => f.key_path).sort()).toEqual([
      'vm:ubirun-alpha990-1730000005-f-t24',
      'vm:ubirun-beta12-1740000000-g-t24',
      'vm:ubirun-team-999-1730000006-h-t24',
      'vm:ubirun-team2370-1730000004-e-t24',
    ]);
  });

  test('billing CSV joins GitHub Organization + unqualified Repository, rejects invalid runner quantities, and separates Copilot/Packages/LFS', async () => {
    const dir = makeDir('ci-audit-gh-csv-');
    const csvPath = path.join(dir, 'github-enhanced.csv');
    const csvText = [
      'Date,Product,SKU,Quantity,Unit Type,Gross Amount,Discount Amount,Net Amount,Organization,Repository',
      '2026-11-02,Actions,Actions Linux 8-core,100,minutes,4.40,0.00,4.40,acme,app',
      '2026-11-02,Actions,Actions Linux,50,minutes,0.00,0.00,0.00,acme,acme/app',
      '2026-11-03,Actions,Actions Linux,20,minutes,1.00,0.00,1.00,acme,',
      '2026-11-02,Copilot,copilot_for_business,5,user-month,95.00,0.00,95.00,acme,app',
      '2026-11-02,Packages,packages_storage,20,GB-month,5.00,0.00,5.00,acme,app',
      '2026-11-02,Git LFS,git_lfs_storage,10,GB,5.00,0.00,5.00,acme,app',
      '2026-11-04,Copilot,copilot_credit,0,user-month,-10.00,0.00,-10.00,acme,',
    ].join('\n') + '\n';
    fs.writeFileSync(csvPath, csvText);

    const parsed = loadBillingCsvFiles([csvPath], { targetRepos: ['acme/app'] });
    expect(parsed.formats).toEqual(['github-actions']);
    expect(parsed.ledger.account_total_usd).toBe(100.4);
    expect(parsed.ledger.matched_repos_usd).toBe(4.4);
    expect(parsed.ledger.unallocated_pool_usd).toBe(1);
    expect(parsed.ledger.adjustments_usd).toBe(0);
    expect(parsed.ledger.non_actions_usd).toBe(95);
    expect(parsed.ledger.reconciliation_delta_usd).toBe(0);
    expect(parsed.ledger.by_repo_usd).toEqual({ 'acme/app': 4.4 });
    expect(parsed.totalUsageMinutes).toBe(170);
    expect(parsed.skuSummaries.map((s) => s.sku)).toEqual(['ubuntu-latest', 'ubuntu-latest-8-cores']);

    let mdOut = '';
    const mdCode = await ciAuditMain(
      ['run', '--offline', '--root', dir, '--repo', 'acme/app', '--billing-csv', csvPath, '--today', '2026-11-08'],
      { stdout: (s) => { mdOut += s; }, stderr: () => {}, cwd: () => dir },
    );
    expect(mdCode).toBe(0);
    expect(mdOut).toContain('Non-Actions $95.00');
    expect(mdOut).toContain('$5.40 billed');
    expect(mdOut).toContain('2.00x');

    // Invalid runner usage quantities must reject with CI_AUDIT_CSV_INVALID rather than defaulting to 0.
    for (const badQty of ['abc', '', '-25', '100 min']) {
      const badCsv = [
        'Date,Product,SKU,Quantity,Unit Type,Net Amount,Organization,Repository',
        `2026-11-02,Actions,Actions Linux,${badQty},minutes,4.40,acme,app`,
      ].join('\n') + '\n';
      expect(() => parseBillingCsvTexts([{ label: 'bad.csv', text: badCsv }])).toThrow(/invalid runner usage quantity/i);
    }

    // Explicit 0 quantity on a $0 row still parses cleanly.
    const zeroQtyCsv = 'Date,Product,SKU,Quantity,Unit Type,Net Amount,Organization,Repository\n2026-11-02,Actions,Actions Linux,0,minutes,0.00,acme,app\n';
    const zeroParsed = parseBillingCsvTexts([{ label: 'zero.csv', text: zeroQtyCsv }]);
    expect(zeroParsed.totalUsageMinutes).toBe(0);
  });

  test('CI-00 fires when even lower_bound exceeds threshold while staying unverified below threshold or on insufficient samples', () => {
    const mkSnap = (ov: Partial<CiAuditWeeklySnapshot>): CiAuditWeeklySnapshot => ({
      schema_version: 1,
      week_end: '2026-10-25',
      window_days: 7,
      repos: ['acme/app'],
      total_minutes: 1000,
      estimated_usd: 10,
      cost_basis: 'estimated_minutes_only',
      ci95_half_width_minutes: 0,
      coverage: 'exact',
      runs_count: 50,
      ...ov,
    });
    const prior = [
      mkSnap({ week_end: '2026-10-04' }),
      mkSnap({ week_end: '2026-10-11' }),
      mkSnap({ week_end: '2026-10-18' }),
    ];

    const lbHigh = runCi00WeeklyDelta(
      mkSnap({ week_end: '2026-11-01', total_minutes: 1400, estimated_usd: 14, ci95_half_width_minutes: 20, coverage: 'lower_bound' }),
      prior,
      DEFAULT_THRESHOLDS,
    );
    expect(lbHigh.summary.status).toBe('findings');
    expect(lbHigh.findings).toHaveLength(1);
    expect(lbHigh.findings[0]!.severity).toBe('high');
    expect(lbHigh.findings[0]!.title).toContain('at least +38.0%');
    expect(lbHigh.findings[0]!.savings_minutes).toBe(380);

    // Lower-bound point estimate (+25%) whose conservative lower CI bound (+15%) is below threshold MUST stay unverified.
    const lbEdgeCi = runCi00WeeklyDelta(
      mkSnap({ week_end: '2026-11-01', total_minutes: 1250, estimated_usd: 12.5, ci95_half_width_minutes: 100, coverage: 'lower_bound' }),
      prior,
      DEFAULT_THRESHOLDS,
    );
    expect(lbEdgeCi.summary.status).toBe('unverified');
    expect(lbEdgeCi.findings).toHaveLength(0);
    expect(lbHigh.findings[0]!.evidence).toContain('coverage=lower_bound');

    const lbCrit = runCi00WeeklyDelta(
      mkSnap({ week_end: '2026-11-01', total_minutes: 1600, estimated_usd: 16, coverage: 'lower_bound' }),
      prior,
      DEFAULT_THRESHOLDS,
    );
    expect(lbCrit.summary.status).toBe('findings');
    expect(lbCrit.findings[0]!.severity).toBe('critical');

    // Below threshold on lower_bound MUST stay unverified (never falsely pass).
    const lbBelow = runCi00WeeklyDelta(
      mkSnap({ week_end: '2026-11-01', total_minutes: 1100, estimated_usd: 11, coverage: 'lower_bound' }),
      prior,
      DEFAULT_THRESHOLDS,
    );
    expect(lbBelow.summary.status).toBe('unverified');
    expect(lbBelow.findings).toHaveLength(0);

    // sample_insufficient or wide CI half-width on lower_bound still stays unverified.
    const lbInsuff = runCi00WeeklyDelta(
      mkSnap({ week_end: '2026-11-01', total_minutes: 2000, estimated_usd: 20, coverage: 'lower_bound', sample_insufficient: true }),
      prior,
      DEFAULT_THRESHOLDS,
    );
    expect(lbInsuff.summary.status).toBe('unverified');
    expect(lbInsuff.findings).toHaveLength(0);

    const lbWideCi = runCi00WeeklyDelta(
      mkSnap({ week_end: '2026-11-01', total_minutes: 2000, estimated_usd: 20, coverage: 'lower_bound', ci95_half_width_minutes: 200 }),
      prior,
      DEFAULT_THRESHOLDS,
    );
    expect(lbWideCi.summary.status).toBe('unverified');
    expect(lbWideCi.findings).toHaveLength(0);
  });

  test('round-2 regressions: cache-aware retry budget, offline CSV matchedUsageMinutes, billed_scope isolation, format-scoped non-Actions, and strict comma quantities', async () => {
    const dir = makeDir('ci-audit-r2-');
    const yml = 'name: CI\non: push\njobs:\n  j: { runs-on: ubuntu-24.04, steps: [{ run: echo ok }] }\n';
    writeFiles(dir, { '.github/workflows/ci.yml': yml });

    // 1. Cache-aware retry budgeting: 60 two-attempt runs already cached under maxJobCalls=100 achieve 100% census with 0 API calls.
    const cachedRuns = Array.from({ length: 60 }, (_, i) => {
      const startMs = Date.parse('2026-11-01T00:00:00Z') + i * 2 * 3_600_000;
      const start = new Date(startMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
      const end = new Date(startMs + 10 * 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
      return {
        id: 50_000 + i,
        workflow_id: 1,
        path: '.github/workflows/ci.yml',
        name: 'CI',
        head_sha: `c${i}`,
        head_branch: 'main',
        event: 'push',
        conclusion: 'success',
        run_attempt: 2,
        created_at: start,
        run_started_at: start,
        updated_at: end,
        jobs: [{ id: 500_000 + i, name: 'j', conclusion: 'success', started_at: start, completed_at: end, labels: ['ubuntu-24.04'] }],
      };
    });
    const cache = new HistoryDiskCache({ repoRoot: dir, stateRoot: path.join(dir, 'state') });
    const cacheNow = Date.now();
    for (const r of cachedRuns) {
      for (const attempt of [1, 2]) {
        cache.set(
          'acme/cached',
          jobAttemptCacheKey(r.id, attempt),
          r.jobs.map((j) => ({
            ...j,
            id: j.id + attempt * 1000,
            run_id: r.id,
            run_attempt: attempt,
            workflow_name: r.name,
            status: 'completed',
          })),
          cacheNow,
        );
      }
    }
    let jobEndpointCalls = 0;
    const baseTransport = makeReplayTransport({
      'acme/cached': {
        visibility: 'public',
        workflows: [{ id: 1, name: 'CI', path: '.github/workflows/ci.yml', yaml: yml }],
        runs: cachedRuns,
        mergedPrs: [],
        caches: [],
      },
    });
    const countingClient = new GitHubActionsHistoryClient({
      getRateLimitSnapshot: baseTransport.getRateLimitSnapshot,
      async getJson(apiPath: string, opts?: { timeoutMs?: number }): Promise<TransportResponse> {
        if (apiPath.includes('/jobs')) jobEndpointCalls++;
        return baseTransport.getJson(apiPath, opts);
      },
    });
    const cachedCollected = await collectRepoRuntimeData({
      repo: 'acme/cached',
      repoRoot: dir,
      startIso: '2026-11-01T00:00:00Z',
      endIso: '2026-11-07T23:59:59Z',
      client: countingClient,
      cache,
      maxListCalls: 100,
      maxJobCalls: 100,
      deadlineMs: Date.now() + 30_000,
    });
    expect(jobEndpointCalls).toBe(0);
    expect(cachedCollected.coverage).toBe('exact');
    expect(cachedCollected.ci95HalfWidthMinutes).toBe(0);
    expect(cachedCollected.passBRunWeights.size).toBe(60);
    expect(cachedCollected.totalMinutes).toBe(1200);

    // 2. Offline CSV scoped to --repo records matchedUsageMinutes (100, not 1000 across unrelated repos) and does not compare CSV minutes to live runs.
    const multiRepoCsv = path.join(dir, 'multi.csv');
    fs.writeFileSync(multiRepoCsv, [
      'Date,Product,SKU,Quantity,Unit Type,Net Amount,Organization,Repository',
      '2026-11-02,Actions,Actions Linux,100,minutes,10.00,acme,app',
      '2026-11-02,Actions,Actions Linux,900,minutes,90.00,acme,docs',
      '2026-11-02,Copilot,copilot_for_business,5,user-month,95.00,acme,app',
    ].join('\n') + '\n');
    const parsedMulti = loadBillingCsvFiles([multiRepoCsv], { targetRepos: ['acme/app'] });
    expect(parsedMulti.totalUsageMinutes).toBe(1000);
    expect(parsedMulti.matchedUsageMinutes).toBe(100);

    const priorPath = path.join(dir, 'prior-scoped.json');
    const snapOut = path.join(dir, 'snap-out.json');
    fs.writeFileSync(priorPath, JSON.stringify({
      schema_version: 1,
      snapshots: [
        {
          schema_version: 1, week_end: '2026-10-18', window_days: 7, repos: ['acme/app'],
          total_minutes: 100, estimated_usd: 1, billed_usd: 150,
          cost_basis: 'billed_csv', ci95_half_width_minutes: 0, coverage: 'exact', runs_count: 50,
        },
        {
          schema_version: 1, week_end: '2026-10-25', window_days: 7, repos: ['acme/app'],
          total_minutes: 100, estimated_usd: 1, billed_usd: 150,
          cost_basis: 'billed_csv', ci95_half_width_minutes: 0, coverage: 'exact', runs_count: 50,
        },
      ],
    }));
    let jsonOut = '';
    const offlineCode = await ciAuditMain(
      [
        'run', '--offline', '--json', '--root', dir, '--repo', 'acme/app',
        '--billing-csv', multiRepoCsv, '--prior-snapshots', priorPath, '--snapshot-out', snapOut, '--today', '2026-11-08',
      ],
      { stdout: (s) => { jsonOut += s; }, stderr: () => {}, cwd: () => dir },
    );
    expect(offlineCode).toBe(0);
    const offlineReport = JSON.parse(jsonOut) as AuditReport;
    expect(offlineReport.findings.some((f) => f.id === 'CI-00')).toBe(false);
    expect(offlineReport.checks.find((c) => c.id === 'CI-00')?.status).toBe('unverified');
    const savedSnaps = JSON.parse(fs.readFileSync(snapOut, 'utf8')).snapshots as CiAuditWeeklySnapshot[];
    const latestSnap = savedSnaps[savedSnaps.length - 1]!;
    expect(latestSnap.total_minutes).toBe(100);
    expect(latestSnap.billed_scope).toBe('actions_only');

    // 3. billed_scope='actions_only' excludes pre-upgrade un-scoped snapshots, while firing against prior actions_only snapshots.
    const mkBilled = (ov: Partial<CiAuditWeeklySnapshot>): CiAuditWeeklySnapshot => ({
      schema_version: 1, week_end: '2026-10-25', window_days: 7, repos: ['acme/app'],
      total_minutes: 100, estimated_usd: 1, billed_usd: 100, cost_basis: 'billed_csv',
      ci95_half_width_minutes: 0, coverage: 'exact', runs_count: 20, ...ov,
    });
    const curActionsOnly = mkBilled({ week_end: '2026-11-01', billed_usd: 60, billed_scope: 'actions_only', runs_count: 0, coverage: 'lower_bound' });
    const vsLegacy = runCi00WeeklyDelta(curActionsOnly, [mkBilled({ billed_usd: 150 })], DEFAULT_THRESHOLDS);
    expect(vsLegacy.summary.status).toBe('unverified');
    const vsScoped = runCi00WeeklyDelta(curActionsOnly, [mkBilled({ billed_usd: 30, billed_scope: 'actions_only' })], DEFAULT_THRESHOLDS);
    expect(vsScoped.summary.status).toBe('findings');
    expect(vsScoped.findings[0]!.severity).toBe('critical');

    // 4. Format-scoped non-Actions: Ubicloud / generic custom runner names containing 'copilot'/'packages' stay usage rows.
    const ubiCsv = [
      'date,project,resource,quantity,unit,amount',
      '2026-11-02,gstack,standard-4 copilot-evals runner,120,minutes,0.24',
    ].join('\n') + '\n';
    const parsedUbi = parseBillingCsvTexts([{ label: 'ubi.csv', text: ubiCsv }]);
    expect(parsedUbi.formats).toEqual(['ubicloud']);
    expect(parsedUbi.ledger.non_actions_usd).toBe(0);
    expect(parsedUbi.totalUsageMinutes).toBe(120);

    const genericCsv = [
      'date,provider,repo,runner_label,minutes,billed_usd',
      '2026-11-02,custom,acme/app,packages-builder,60,1.20',
    ].join('\n') + '\n';
    const parsedGen = parseBillingCsvTexts([{ label: 'generic.csv', text: genericCsv }], { targetRepos: ['acme/app'] });
    expect(parsedGen.formats).toEqual(['generic']);
    expect(parsedGen.ledger.non_actions_usd).toBe(0);
    expect(parsedGen.ledger.matched_repos_usd).toBe(1.2);
    expect(parsedGen.matchedUsageMinutes).toBe(60);

    // 5. Strict comma grouping and missing Quantity column on GitHub time-unit rows reject with CI_AUDIT_CSV_INVALID.
    for (const badQty of ['1,2', '12,34', '1,23']) {
      const badComma = `Date,Product,SKU,Quantity,Unit Type,Net Amount,Organization,Repository\n2026-11-02,Actions,Actions Linux,"${badQty}",minutes,4.40,acme,app\n`;
      expect(() => parseBillingCsvTexts([{ label: 'bad-comma.csv', text: badComma }])).toThrow(/invalid runner usage quantity/i);
    }
    const validComma = 'Date,Product,SKU,Quantity,Unit Type,Net Amount,Organization,Repository\n2026-11-02,Actions,Actions Linux,"1,234.5",minutes,9.88,acme,app\n';
    expect(parseBillingCsvTexts([{ label: 'ok-comma.csv', text: validComma }]).totalUsageMinutes).toBe(1234.5);

    const missingQtyCol = 'Date,Product,SKU,Unit Type,Net Amount,Organization,Repository\n2026-11-02,Actions,Actions Linux,minutes,4.40,acme,app\n';
    expect(() => parseBillingCsvTexts([{ label: 'no-qty.csv', text: missingQtyCol }])).toThrow(/missing quantity column/i);

    // Round-3 hardening regressions:
    // A. lower_bound never triggers solely on estimated_usd (no dollar CI), and aligns savings_usd + evidence with lower-bound minutes.
    const mkExact = (ov: Partial<CiAuditWeeklySnapshot>): CiAuditWeeklySnapshot => ({
      schema_version: 1, week_end: '2026-10-25', window_days: 7, repos: ['acme/app'],
      total_minutes: 1000, estimated_usd: 100, cost_basis: 'estimated_minutes_only',
      ci95_half_width_minutes: 0, coverage: 'exact', runs_count: 50, ...ov,
    });
    const exactPrior = [mkExact({ week_end: '2026-10-04' }), mkExact({ week_end: '2026-10-11' }), mkExact({ week_end: '2026-10-18' })];
    const lbUsdOnly = runCi00WeeklyDelta(
      mkExact({ week_end: '2026-11-01', total_minutes: 1000, estimated_usd: 200, ci95_half_width_minutes: 0, coverage: 'lower_bound' }),
      exactPrior,
      DEFAULT_THRESHOLDS,
    );
    expect(lbUsdOnly.summary.status).toBe('unverified');
    expect(lbUsdOnly.findings).toHaveLength(0);

    const lbBoth = runCi00WeeklyDelta(
      mkExact({ week_end: '2026-11-01', total_minutes: 2000, estimated_usd: 200, ci95_half_width_minutes: 100, coverage: 'lower_bound' }),
      exactPrior,
      DEFAULT_THRESHOLDS,
    );
    expect(lbBoth.summary.status).toBe('findings');
    expect(lbBoth.findings[0]!.title).toContain('at least +90.0%');
    expect(lbBoth.findings[0]!.savings_minutes).toBe(900);
    expect(lbBoth.findings[0]!.savings_usd).toBe(90);
    expect(lbBoth.findings[0]!.evidence).toContain('lower bound 1900.0 min');
    expect(lbBoth.findings[0]!.evidence).toContain('$190.00');

    // B. GitHub CSV with $0 non-Actions still tags billed_scope='actions_only', and offline --repo aligns estimated_usd to matched_repos_usd.
    expect(latestSnap.estimated_usd).toBe(10);
    const ghZeroNonActCsv = path.join(dir, 'gh-zero-nonact.csv');
    const ghZeroSnapOut = path.join(dir, 'gh-zero-snap.json');
    fs.writeFileSync(ghZeroNonActCsv, 'Date,Product,SKU,Quantity,Unit Type,Net Amount,Organization,Repository\n2026-10-25,Actions,Actions Linux,100,minutes,100.00,acme,app\n');
    expect(await ciAuditMain(
      ['run', '--offline', '--json', '--root', dir, '--repo', 'acme/app', '--billing-csv', ghZeroNonActCsv, '--snapshot-out', ghZeroSnapOut, '--today', '2026-10-26'],
      { stdout: () => {}, stderr: () => {}, cwd: () => dir },
    )).toBe(0);
    const w1Snap = (JSON.parse(fs.readFileSync(ghZeroSnapOut, 'utf8')).snapshots as CiAuditWeeklySnapshot[])[0]!;
    expect(w1Snap.billed_scope).toBe('actions_only');
    const w2Jump = runCi00WeeklyDelta(
      { ...w1Snap, week_end: '2026-11-01', billed_usd: 200, billed_scope: 'actions_only', runs_count: 0, coverage: 'lower_bound' },
      [w1Snap],
      DEFAULT_THRESHOLDS,
    );
    expect(w2Jump.summary.status).toBe('findings');
    expect(w2Jump.findings[0]!.severity).toBe('critical');

    // C. Cap-respecting fallback when a single workflow exceeds maxJobCalls, plus requestedPassAIds tracking for passAComplete.
    const capRuns: HistoryRun[] = [
      {
        id: 70_000, workflow_id: 2, workflow_path: '.github/workflows/huge.yml', name: 'Huge',
        head_sha: 'h0', head_branch: 'main', head_repository_full_name: 'acme/cap',
        event: 'push', status: 'completed', conclusion: 'success', run_attempt: 60,
        created_at: '2026-11-02T00:00:00Z', updated_at: '2026-11-02T00:10:00Z', run_started_at: '2026-11-02T00:00:00Z', pull_requests: [],
      },
      ...Array.from({ length: 200 }, (_, i) => ({
        id: 71_000 + i, workflow_id: 1, workflow_path: '.github/workflows/ci.yml', name: 'CI',
        head_sha: `c${i}`, head_branch: 'main', head_repository_full_name: 'acme/cap',
        event: 'push', status: 'completed', conclusion: 'success', run_attempt: 1,
        created_at: '2026-11-02T01:00:00Z', updated_at: '2026-11-02T01:05:00Z', run_started_at: '2026-11-02T01:00:00Z', pull_requests: [],
      })),
    ];
    const capSel = selectPassBAndPassARuns(capRuns, 20);
    const capPlannedCalls = capSel.selectedRuns.reduce((s, r) => s + expectedAttemptCalls(r), 0);
    expect(capPlannedCalls).toBeLessThanOrEqual(20);
    expect(capSel.strata.find((s) => s.workflowPath === '.github/workflows/huge.yml')!.sampledRunIds).toEqual([]);
    const ciSampled = capSel.strata
      .filter((s) => s.workflowPath === '.github/workflows/ci.yml')
      .reduce((sum, s) => sum + s.sampledRunIds.length, 0);
    expect(ciSampled).toBeGreaterThanOrEqual(10);
    expect(capSel.passBRunWeights.size).toBe(ciSampled);

    const burstRuns: HistoryRun[] = Array.from({ length: 100 }, (_, i) => ({
      id: 75_000 + i, workflow_id: 1, workflow_path: '.github/workflows/burst.yml', name: 'Burst',
      head_sha: `b${i}`, head_branch: 'main', head_repository_full_name: 'acme/burst',
      event: 'push', status: 'completed', conclusion: 'success', run_attempt: i === 0 ? 15 : 1,
      created_at: '2026-11-02T12:00:00Z', updated_at: '2026-11-02T12:10:00Z', run_started_at: '2026-11-02T12:00:00Z', pull_requests: [],
    }));
    const burstSel = selectPassBAndPassARuns(burstRuns, 20);
    expect(burstSel.requestedPassAIds.size).toBeGreaterThanOrEqual(burstSel.passAIds.size);
    const burstMissing = [...burstSel.requestedPassAIds].filter((id) => !burstSel.passAIds.has(id));
    if (burstMissing.length > 0) {
      expect(burstMissing.every((id) => !burstSel.selectedRuns.some((r) => r.id === id))).toBe(true);
    }

    // D. Ubicloud 'service' column stays usage, unknown GitHub product ('Code Security') is non_actions, scientific notation + storage quantities parse cleanly.
    const ubiServiceCsv = 'date,project,service,quantity,unit,amount\n2026-11-02,gstack,standard-4 copilot-evals runner,120,minutes,0.24\n';
    const parsedUbiService = parseBillingCsvTexts([{ label: 'ubi-svc.csv', text: ubiServiceCsv }]);
    expect(parsedUbiService.formats).toEqual(['ubicloud']);
    expect(parsedUbiService.ledger.non_actions_usd).toBe(0);
    expect(parsedUbiService.totalUsageMinutes).toBe(120);

    const ghExtraCsv = [
      'Date,Product,SKU,Quantity,Unit Type,Net Amount,Organization,Repository',
      '2026-11-02,Code Security,code_security_seats,3,user-month,57.00,acme,app',
      '2026-11-02,Actions,actions_storage,1.5e-05,GigabyteHours,0.01,acme,app',
      '2026-11-02,Actions,Actions Linux,.5,minutes,0.00,acme,app',
    ].join('\n') + '\n';
    const parsedGhExtra = parseBillingCsvTexts([{ label: 'gh-extra.csv', text: ghExtraCsv }], { targetRepos: ['acme/app'] });
    expect(parsedGhExtra.ledger.non_actions_usd).toBe(57);
    expect(parsedGhExtra.ledger.matched_repos_usd).toBe(0.01);
    expect(parsedGhExtra.totalUsageMinutes).toBe(0.5);

    // E. CI-09b matches digit-leading owners normalized with 'u' prefix (matching ubi-runner.sh).
    const digitKeep = path.join(dir, 'digit-keep.md');
    const digitVms = path.join(dir, 'digit-vms.json');
    fs.writeFileSync(digitKeep, '- owner=7-team | soak | until=2026-12-31\n');
    fs.writeFileSync(digitVms, JSON.stringify([
      { name: 'ubirun-u7team-1730000001-a-t24', age_hours: 48 },
      { name: 'ubirun-u8team-1730000002-b-t24', age_hours: 48 },
    ]));
    const digitRes = runCi09bLiveVms({ vmsJsonPath: digitVms, keepFilePath: digitKeep, todayIsoDate: '2026-11-08', thresholds: DEFAULT_THRESHOLDS });
    expect(digitRes.findings.map((f) => f.key_path)).toEqual(['vm:ubirun-u8team-1730000002-b-t24']);

    // F. HistoryDiskCache.has() uses stat-only TTL check without reading JSON (v2 key hits; legacy v1 key misses).
    expect(cache.has('acme/cached', jobAttemptCacheKey(cachedRuns[0]!.id, 1), cacheNow)).toBe(true);
    expect(cache.has('acme/cached', `jobs:${cachedRuns[0]!.id}:1`, cacheNow)).toBe(false);
    expect(cache.has('acme/cached', 'jobs:9999999:1', cacheNow)).toBe(false);
  });

  test('fleet run mode produces per-repo speed sections with repo-scoped fingerprints, supports --no-speed, populates snapshot PR latency, and keeps CI-13 out of SavingsAttributor', async () => {
    const dir = makeDir('ci-audit-fleet-speed-');
    const mkRepoFx = (durS: number) => ({
      visibility: 'private' as const,
      workflows: [{
        id: 1,
        name: 'PR',
        path: '.github/workflows/pr.yml',
        yaml: 'name: PR\non: pull_request\njobs:\n  unit: { runs-on: ubuntu-24.04, timeout-minutes: 10, steps: [{ run: echo test }] }\n',
      }],
      runs: Array.from({ length: 6 }, (_, i) => ({
        id: 100 + i,
        workflow_id: 1,
        path: '.github/workflows/pr.yml',
        name: 'PR',
        head_sha: 'sha' + i,
        head_branch: 'feat',
        event: 'pull_request',
        conclusion: 'success',
        created_at: `2026-11-0${2 + (i % 5)}T10:00:00Z`,
        run_started_at: `2026-11-0${2 + (i % 5)}T10:00:00Z`,
        updated_at: `2026-11-0${2 + (i % 5)}T10:0${Math.floor(durS / 60)}:${String(durS % 60).padStart(2, '0')}Z`,
        jobs: [{
          id: 1000 + i,
          name: 'unit',
          conclusion: 'success',
          started_at: `2026-11-0${2 + (i % 5)}T10:00:00Z`,
          completed_at: `2026-11-0${2 + (i % 5)}T10:0${Math.floor(durS / 60)}:${String(durS % 60).padStart(2, '0')}Z`,
          labels: ['ubuntu-24.04'],
        }],
      })),
      mergedPrs: [],
      caches: [],
    });

    const transport = makeReplayTransport({
      'acme/alpha': mkRepoFx(130),
      'acme/beta': mkRepoFx(140),
    });

    let outFleet = '';
    const cFleet = await ciAuditMain(
      ['run', '--root', dir, '--repo', 'acme/alpha', '--repo', 'acme/beta', '--today', '2026-11-09', '--no-cache', '--json'],
      { stdout: (s) => { outFleet += s; }, stderr: () => {}, cwd: () => dir, transport },
    );
    expect(cFleet).toBe(0);
    const rep = JSON.parse(outFleet) as AuditReport;
    // All new check IDs CI-10..CI-14 appear in merged check summaries
    const ids = rep.checks.map((c) => c.id);
    for (const id of ['CI-10', 'CI-11', 'CI-12', 'CI-13', 'CI-14'] as const) {
      expect(ids).toContain(id);
    }
    // Per-repo speed sections + distinct repo-scoped CI-13 fingerprints for identical job name "unit"
    expect(rep.speed?.per_repo?.length).toBe(2);
    const ci13 = rep.findings.filter((f) => f.id === 'CI-13');
    expect(ci13.length).toBe(2);
    expect(new Set(ci13.map((f) => f.fingerprint)).size).toBe(2);
    // CI-13 is never passed into cost SavingsAttributor (no savings_usd on CI-13)
    expect(ci13.every((f) => f.savings_usd === undefined)).toBe(true);
    // Multi-repo fleet keeps top-level percentiles null (never copies repo 1 as fleet-wide); per_repo holds exact repo numbers
    expect(rep.speed?.wall_p50_s).toBeNull();
    expect(rep.speed?.per_repo?.[0]?.wall_p50_s).toBe(130);
    expect(rep.speed?.per_repo?.[1]?.wall_p50_s).toBe(140);
    expect(rep.runtime?.snapshot?.pr_wall_p50_s).toBeUndefined();

    // Single-repo audit populates weekly snapshot PR latency fields
    let outSingle = '';
    expect(await ciAuditMain(
      ['run', '--root', dir, '--repo', 'acme/alpha', '--today', '2026-11-09', '--no-cache', '--json'],
      { stdout: (s) => { outSingle += s; }, stderr: () => {}, cwd: () => dir, transport },
    )).toBe(0);
    const repSingle = JSON.parse(outSingle) as AuditReport;
    expect(repSingle.runtime?.snapshot?.pr_wall_p50_s).toBe(130);
    expect(repSingle.runtime?.snapshot?.pr_long_pole_job).toBe('unit');

    // --no-speed escape hatch omits speed section cleanly
    let outNoSpeed = '';
    const cNoSpeed = await ciAuditMain(
      ['run', '--root', dir, '--repo', 'acme/alpha', '--today', '2026-11-09', '--no-speed', '--no-cache', '--json'],
      { stdout: (s) => { outNoSpeed += s; }, stderr: () => {}, cwd: () => dir, transport },
    );
    expect(cNoSpeed).toBe(0);
    expect((JSON.parse(outNoSpeed) as AuditReport).speed).toBeUndefined();

    // Offline CSV mode makes 0 transport calls
    const csvPath = path.join(dir, 'offline.csv');
    fs.writeFileSync(csvPath, 'date,provider,repo,runner_label,minutes,billed_usd\n2026-11-03,ubicloud,acme/alpha,ubicloud-standard-4,60,0.12\n');
    let offlineCalls = 0;
    const offlineGuard: HistoryTransport = {
      async getJson() { offlineCalls++; return { status: 500, headers: {}, data: {} }; },
    };
    const cOff = await ciAuditMain(
      ['run', '--root', dir, '--offline', '--billing-csv', csvPath, '--today', '2026-11-09', '--json'],
      { stdout: () => {}, stderr: () => {}, cwd: () => dir, transport: offlineGuard },
    );
    expect(cOff).toBe(0);
    expect(offlineCalls).toBe(0);
  });
});

describe('run mode keeps checks[] and findings[] consistent for runtime speed findings', () => {
  test('an open runtime CI-14 finding turns the CI-14 check row to findings, and waiving it turns the row back to pass', async () => {
    const dir = makeDir('ci-audit-run-ci14-summary-');
    const at = (base: number, offsetS: number) => new Date(base + offsetS * 1000).toISOString();
    const transport = makeReplayTransport({
      'acme/app': {
        visibility: 'public',
        // No dependency install step: static CI-14 alone reports not_applicable.
        workflows: [{ id: 1, name: 'CI', path: '.github/workflows/ci.yml', yaml: 'name: CI\non: pull_request\njobs:\n  unit: { runs-on: ubuntu-24.04, timeout-minutes: 10, steps: [{ run: echo hi }] }\n' }],
        runs: Array.from({ length: 6 }, (_, i) => {
          const base = Date.parse('2026-11-05T12:00:00Z') + i * 3600_000;
          return {
            id: 100 + i, workflow_id: 1, path: '.github/workflows/ci.yml', name: 'CI',
            head_sha: `sha${i}`, head_branch: 'feat', event: 'pull_request', conclusion: 'success',
            created_at: at(base, 0), run_started_at: at(base, 0), updated_at: at(base, 60),
            pull_requests: [{ number: 1 }],
            jobs: [{
              id: 1000 + i, name: 'unit', conclusion: 'success', started_at: at(base, 0), completed_at: at(base, 60), labels: ['ubuntu-24.04'],
              steps: [
                { number: 1, name: 'Cache cargo', conclusion: 'success', started_at: at(base, 0), completed_at: at(base, 5) },
                { number: 2, name: 'Run tests', conclusion: 'success', started_at: at(base, 5), completed_at: at(base, 40) },
                { number: 3, name: 'Post Cache cargo', conclusion: 'success', started_at: at(base, 40), completed_at: at(base, 60) },
              ],
            }],
          };
        }),
        mergedPrs: [],
        caches: [],
      },
    });
    const run = async (extra: string[]) => {
      let out = '';
      const code = await ciAuditMain(
        ['run', '--root', dir, '--repo', 'acme/app', '--today', '2026-11-09', '--no-cache', '--json', ...extra],
        { stdout: (s) => { out += s; }, stderr: () => {}, cwd: () => dir, transport },
      );
      expect(code).toBe(0);
      return JSON.parse(out) as AuditReport;
    };

    const open = await run([]);
    const openCi14 = open.findings.filter((f) => f.id === 'CI-14' && f.status !== 'candidate');
    expect(openCi14.map((f) => f.category)).toEqual(['cache-save-tax']);
    expect(open.checks.find((c) => c.id === 'CI-14')).toMatchObject({ status: 'findings', findings_count: 1 });

    fs.mkdirSync(path.join(dir, '.gstack'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.gstack', 'ci-audit.json'), JSON.stringify({
      schema_version: 1,
      waivers: [{ fingerprint: openCi14[0]!.fingerprint, reason: 'cache is populated on main', expires: '2099-01-01', approved_by: 'maintainer' }],
    }));
    const waived = await run([]);
    expect(waived.findings.filter((f) => f.id === 'CI-14' && f.status !== 'candidate')).toEqual([]);
    expect(waived.waived_findings.map((f) => f.id)).toContain('CI-14');
    expect(waived.checks.find((c) => c.id === 'CI-14')?.findings_count).toBe(0);
    expect(waived.checks.find((c) => c.id === 'CI-14')?.status).not.toBe('findings');
  });

  test('multi-repo run scopes local unscoped waivers to the checkout origin repo and disables unscoped fallback for explicit --config', async () => {
    const dir = makeDir('ci-audit-fleet-waiver-scope-');
    const git = (args: string[]) => spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', timeout: 15_000 });
    expect(git(['init', '-b', 'main']).status).toBe(0);
    expect(git(['remote', 'add', 'origin', 'https://github.com/acme/beta.git']).status).toBe(0);

    const wfYaml = [
      'name: CI',
      'on: pull_request',
      'jobs:',
      '  build:',
      '    runs-on: ubuntu-24.04',
      '    timeout-minutes: 10',
      '    steps:',
      '      - uses: actions/checkout@v4',
      '        with:',
      '          fetch-depth: 0',
      '      - run: echo ok',
      '',
    ].join('\n');
    const unscopedWaiverFp = 'CI-10:.github/workflows/ci.yml:jobs.build:uses-actions-checkout';
    writeFiles(dir, {
      '.github/workflows/ci.yml': wfYaml,
      '.gstack/ci-audit.json': JSON.stringify({
        schema_version: 1,
        waivers: [{ fingerprint: unscopedWaiverFp, reason: 'legacy beta checkout waiver', expires: '2099-01-01', approved_by: 'maintainer' }],
      }),
    });

    const mkRepo = () => ({
      visibility: 'public' as const,
      workflows: [{ id: 1, name: 'CI', path: '.github/workflows/ci.yml', yaml: wfYaml }],
      runs: [],
      mergedPrs: [],
      caches: [],
    });
    const transport = makeReplayTransport({ 'acme/alpha': mkRepo(), 'acme/beta': mkRepo() });

    // Multi-repo run from acme/beta checkout: acme/beta's unscoped waiver waives only acme/beta, never acme/alpha
    let outWorktree = '';
    expect(await ciAuditMain(
      ['run', '--root', dir, '--repo', 'acme/alpha', '--repo', 'acme/beta', '--today', '2026-11-09', '--no-cache', '--no-speed', '--json'],
      { stdout: (s) => { outWorktree += s; }, stderr: () => {}, cwd: () => dir, transport },
    )).toBe(0);
    const repWorktree = JSON.parse(outWorktree) as AuditReport;
    expect(repWorktree.findings.filter((f) => f.id === 'CI-10').map((f) => f.fingerprint)).toEqual([
      'CI-10:acme/alpha:.github/workflows/ci.yml:jobs.build:uses-actions-checkout',
    ]);
    expect(repWorktree.waived_findings.filter((f) => f.id === 'CI-10').map((f) => f.fingerprint)).toEqual([
      'CI-10:acme/beta:.github/workflows/ci.yml:jobs.build:uses-actions-checkout',
    ]);

    // Multi-repo run with explicit --config: unscoped waiver never applies; explicit repo-scoped waiver applies only to named repo
    const fleetCfgPath = path.join(dir, 'fleet-config.json');
    fs.writeFileSync(fleetCfgPath, JSON.stringify({
      schema_version: 1,
      waivers: [
        { fingerprint: unscopedWaiverFp, reason: 'ambiguous unscoped', expires: '2099-01-01', approved_by: 'maintainer' },
        { fingerprint: 'CI-10:acme/alpha:.github/workflows/ci.yml:jobs.build:uses-actions-checkout', reason: 'explicit alpha', expires: '2099-01-01', approved_by: 'maintainer' },
      ],
    }));
    let outExplicit = '';
    expect(await ciAuditMain(
      ['run', '--root', dir, '--config', fleetCfgPath, '--repo', 'acme/alpha', '--repo', 'acme/beta', '--today', '2026-11-09', '--no-cache', '--no-speed', '--json'],
      { stdout: (s) => { outExplicit += s; }, stderr: () => {}, cwd: () => dir, transport },
    )).toBe(0);
    const repExplicit = JSON.parse(outExplicit) as AuditReport;
    expect(repExplicit.findings.filter((f) => f.id === 'CI-10').map((f) => f.fingerprint)).toEqual([
      'CI-10:acme/beta:.github/workflows/ci.yml:jobs.build:uses-actions-checkout',
    ]);
    expect(repExplicit.waived_findings.filter((f) => f.id === 'CI-10').map((f) => f.fingerprint)).toEqual([
      'CI-10:acme/alpha:.github/workflows/ci.yml:jobs.build:uses-actions-checkout',
    ]);

    // Multi-repo run with --remote disables local-checkout unscoped waiver authority
    let outRemote = '';
    expect(await ciAuditMain(
      ['run', '--root', dir, '--remote', '--repo', 'acme/alpha', '--repo', 'acme/beta', '--today', '2026-11-09', '--no-cache', '--no-speed', '--json'],
      { stdout: (s) => { outRemote += s; }, stderr: () => {}, cwd: () => dir, transport },
    )).toBe(0);
    const repRemote = JSON.parse(outRemote) as AuditReport;
    expect(repRemote.findings.filter((f) => f.id === 'CI-10').length).toBe(2);
    expect(repRemote.waived_findings.filter((f) => f.id === 'CI-10')).toEqual([]);

    // Multi-repo run whose second repo is skipped by --deadline-s still scopes the first repo's fingerprints and blocks waiver bleed
    const baseMs = Date.parse('2026-11-09T12:00:00Z');
    let deadlineHit = false;
    const partialTransport: HistoryTransport = {
      ...(transport.getRateLimitSnapshot ? { getRateLimitSnapshot: () => transport.getRateLimitSnapshot!() } : {}),
      async getJson(reqPath: string) {
        const res = await transport.getJson(reqPath);
        if (reqPath.includes('repos/acme/alpha/actions/workflows/1/runs')) deadlineHit = true;
        return res;
      },
    };
    let outPartial = '';
    expect(await ciAuditMain(
      ['run', '--root', dir, '--repo', 'acme/alpha', '--repo', 'acme/beta', '--today', '2026-11-09', '--deadline-s', '5', '--allow-partial', '--no-cache', '--no-speed', '--json'],
      { stdout: (s) => { outPartial += s; }, stderr: () => {}, cwd: () => dir, transport: partialTransport, nowMs: () => (deadlineHit ? baseMs + 10_000 : baseMs) },
    )).toBe(0);
    const repPartial = JSON.parse(outPartial) as AuditReport;
    expect(repPartial.runtime?.per_repo.map((r) => r.repo)).toEqual(['acme/alpha']);
    expect(repPartial.findings.filter((f) => f.id === 'CI-10').map((f) => f.fingerprint)).toEqual([
      'CI-10:acme/alpha:.github/workflows/ci.yml:jobs.build:uses-actions-checkout',
    ]);
    expect(repPartial.waived_findings.filter((f) => f.id === 'CI-10')).toEqual([]);

    // Non-GitHub, local-path, mismatched API host, or ambiguous multi-URL origins never grant GitHub waiver authority
    expect(resolveAuditedGitHubHost(undefined)).toBe('github.com');
    expect(resolveAuditedGitHubHost('https://api.github.com')).toBe('github.com');
    expect(resolveAuditedGitHubHost('https://ghe.internal/api/v3')).toBe('ghe.internal');
    expect(resolveAuditedGitHubHost('not-a-url')).toBeNull();
    expect(parseGitHubOriginUrl('https://github.com/acme/beta.git', 'github.com')).toBe('acme/beta');
    expect(parseGitHubOriginUrl('git@github.com:acme/beta.git', 'github.com')).toBe('acme/beta');
    expect(parseGitHubOriginUrl('https://gitlab.example.com/acme/beta.git', 'github.com')).toBeNull();
    expect(parseGitHubOriginUrl('/tmp/local/acme/beta', 'github.com')).toBeNull();
    expect(parseGitHubOriginUrl('https://ghe.internal/acme/beta.git', 'ghe.internal')).toBe('acme/beta');
    expect(parseGitHubOriginUrl('https://ghe.internal/acme/beta.git', 'github.com')).toBeNull();
    expect(parseGitHubOriginUrl('https://github.com/acme/beta.git', null)).toBeNull();

    // Multi-URL origin pointing to two distinct repos declines unscoped waiver authority
    const multiUrlDir = makeDir('ci-audit-multi-origin-');
    expect(spawnSync('git', ['-C', multiUrlDir, 'init', '-b', 'main'], { timeout: 15_000 }).status).toBe(0);
    expect(spawnSync('git', ['-C', multiUrlDir, 'remote', 'add', 'origin', 'https://github.com/acme/alpha.git'], { timeout: 15_000 }).status).toBe(0);
    expect(inferLocalGitHubOriginRepo(multiUrlDir, 'github.com')).toBe('acme/alpha');
    expect(spawnSync('git', ['-C', multiUrlDir, 'config', '--add', 'remote.origin.url', 'https://github.com/acme/beta.git'], { timeout: 15_000 }).status).toBe(0);
    expect(inferLocalGitHubOriginRepo(multiUrlDir, 'github.com')).toBeNull();

    // Backward-compatible single-repo run still applies the worktree's unscoped waiver directly
    let outSingle = '';
    expect(await ciAuditMain(
      ['run', '--root', dir, '--repo', 'acme/beta', '--today', '2026-11-09', '--no-cache', '--no-speed', '--json'],
      { stdout: (s) => { outSingle += s; }, stderr: () => {}, cwd: () => dir, transport },
    )).toBe(0);
    const repSingle = JSON.parse(outSingle) as AuditReport;
    expect(repSingle.findings.filter((f) => f.id === 'CI-10')).toEqual([]);
    expect(repSingle.waived_findings.filter((f) => f.id === 'CI-10').map((f) => f.fingerprint)).toEqual([unscopedWaiverFp]);
  });
});

describe('historical rate lookup and hardened date/SKU normalization in billing CSV', () => {
  test('billing CSV evaluates each row against its effective-date schedule (pre-May 2026, May-Aug 2026, Sep 2026+, and pre-2026 GitHub)', () => {
    const aprCsv = [
      'date,provider,repo,runner_label,minutes,billed_usd',
      '2026-04-15,ubicloud,acme/app,ubicloud-standard-8,10000,32.00',
    ].join('\n') + '\n';
    const parsedApr = parseBillingCsvTexts([{ label: 'apr2026.csv', text: aprCsv }]);
    expect(parsedApr.skuSummaries[0]!.expectedListRate).toBe(0.0032);
    expect(parsedApr.skuSummaries[0]!.multiplier).toBeCloseTo(1.0, 4);
    expect(parsedApr.skuSummaries[0]!.extraUsd).toBe(0);

    const dec2025Csv = [
      'date,product,sku,quantity,unit_type,net_amount,organization,repository',
      '2025-12-15,Actions,linux_8_core,100,Minutes,3.20,acme,app',
    ].join('\n') + '\n';
    const parsedDec = parseBillingCsvTexts([{ label: 'dec2025.csv', text: dec2025Csv }]);
    expect(parsedDec.skuSummaries[0]!.sku).toBe('ubuntu-latest-8-cores');
    expect(parsedDec.skuSummaries[0]!.expectedListRate).toBe(0.032);
    expect(parsedDec.skuSummaries[0]!.multiplier).toBeCloseTo(1.0, 4);
    expect(parsedDec.skuSummaries[0]!.extraUsd).toBe(0);

    const boundaryCsv = [
      'date,provider,repo,runner_label,minutes,billed_usd',
      '2026-08-31,ubicloud,acme/app,ubicloud-standard-8,1000,4.00',
      '2026-09-02,ubicloud,acme/app,ubicloud-standard-8,1000,5.00',
    ].join('\n') + '\n';
    const parsedBoundary = parseBillingCsvTexts([{ label: 'boundary.csv', text: boundaryCsv }]);
    expect(parsedBoundary.skuSummaries[0]!.expectedListRate).toBe(0.0045);
    expect(parsedBoundary.skuSummaries[0]!.multiplier).toBeCloseTo(1.0, 4);
    expect(parsedBoundary.skuSummaries[0]!.extraUsd).toBe(0);

    const ghSkuCsv = [
      'date,product,sku,quantity,unit_type,net_amount,organization,repository',
      '2026-11-10,Actions,actions_linux_slim,100,Minutes,0.20,acme,private-app',
      '2026-11-10,Actions,actions_linux_arm,100,Minutes,0.50,acme,private-app',
      '2026-11-10,Actions,actions_windows_arm,100,Minutes,1.00,acme,private-app',
      '2026-11-10,Actions,macos_l,100,Minutes,7.70,acme,private-app',
      '2026-11-10,Actions,macos_xl,100,Minutes,10.20,acme,private-app',
    ].join('\n') + '\n';
    const parsedGhSkus = parseBillingCsvTexts([{ label: 'gh-skus.csv', text: ghSkuCsv }]);
    const bySku = new Map(parsedGhSkus.skuSummaries.map((s) => [s.sku, s]));
    expect(bySku.get('ubuntu-slim')?.expectedListRate).toBe(0.002);
    expect(bySku.get('ubuntu-24.04-arm')?.expectedListRate).toBe(0.005);
    expect(bySku.get('windows-11-arm')?.expectedListRate).toBe(0.01);
    expect(bySku.get('macos-latest-large')?.expectedListRate).toBe(0.077);
    expect(bySku.get('macos-latest-xlarge')?.expectedListRate).toBe(0.102);
    for (const s of parsedGhSkus.skuSummaries) {
      expect(s.multiplier).toBeCloseTo(1.0, 4);
      expect(s.extraUsd).toBe(0);
    }
  });

  test('billing CSV accepts UTC/naive/2-digit-offset and non-ISO dates without UTC+ host-timezone backward shifts', () => {
    const timestampsCsv = [
      'date,provider,repo,runner_label,minutes,billed_usd',
      '2026-09-01 00:00:00 UTC,ubicloud,acme/a,ubicloud-standard-8,100,0.50',
      '2026-09-01 12:34:56+00,ubicloud,acme/a,ubicloud-standard-8,100,0.50',
      '2026-09-01T12:34:56,ubicloud,acme/a,ubicloud-standard-8,100,0.50',
      '2026-09-01 12:34:56,ubicloud,acme/a,ubicloud-standard-8,100,0.50',
      '2026-08-31 23:30:00-08,ubicloud,acme/a,ubicloud-standard-8,100,0.50',
      'Sep 1 2026,ubicloud,acme/a,ubicloud-standard-8,100,0.50',
      '09/01/2026,ubicloud,acme/a,ubicloud-standard-8,100,0.50',
      '2026/09/01,ubicloud,acme/a,ubicloud-standard-8,100,0.50',
      '"Tue, 01 Sep 2026 00:00:00 GMT",ubicloud,acme/a,ubicloud-standard-8,100,0.50',
    ].join('\n') + '\n';

    const parsed = parseBillingCsvTexts([{ label: 'ts.csv', text: timestampsCsv }]);
    expect(parsed.rows.map((r) => r.date)).toEqual(new Array(9).fill('2026-09-01'));
    expect(parsed.skuSummaries[0]!.expectedListRate).toBe(0.005);
    expect(parsed.skuSummaries[0]!.multiplier).toBeCloseTo(1.0, 4);
    expect(parsed.skuSummaries[0]!.extraUsd).toBe(0);

    // Verify in UTC+9 and UTC-8 subprocesses that non-ISO dates ("Sep 1 2026", "09/01/2026") never shift with host TZ
    const tzCsv = [
      'date,provider,repo,runner_label,minutes,billed_usd',
      'Sep 1 2026,ubicloud,acme/a,ubicloud-standard-8,100,0.50',
      '09/01/2026,ubicloud,acme/a,ubicloud-standard-8,100,0.50',
      '2026-09-01 00:00:00 UTC,ubicloud,acme/a,ubicloud-standard-8,100,0.50',
    ].join('\n') + '\n';
    for (const tz of ['Asia/Tokyo', 'America/Los_Angeles']) {
      const tzProbe = spawnSync(
        'bun',
        [
          ...bunIsolationArgs(),
          '-e',
          `import { parseBillingCsvTexts } from './lib/ci-audit/billing-csv'; const res = parseBillingCsvTexts([{ label: 'tz.csv', text: ${JSON.stringify(tzCsv)} }]); console.log(JSON.stringify(res.rows.map((r) => r.date)));`,
        ],
        { cwd: ROOT, env: { ...process.env, TZ: tz }, encoding: 'utf8', timeout: 15_000 },
      );
      expect(tzProbe.status).toBe(0);
      expect(JSON.parse(tzProbe.stdout.trim())).toEqual(['2026-09-01', '2026-09-01', '2026-09-01']);
    }

    // Impossible dates and out-of-range years fail closed with CI_AUDIT_CSV_INVALID
    for (const badDate of ['2026-04-31', '02/30/2026', 'Sep 31 2026', '0999-12-31', '9999-12-31T23:00:00-02:00']) {
      expect(() =>
        parseBillingCsvTexts([{ label: 'bad-date.csv', text: `date,provider,repo,runner_label,minutes,billed_usd\n${badDate},ubicloud,acme/app,ubicloud-standard-8,100,0.50\n` }]),
      ).toThrow(/CI_AUDIT_CSV_INVALID|invalid date/i);
    }
  });

  test('billing CSV scopes SKU normalization strictly to provider, honors customRates, and preserves premium overrides', () => {
    // Provider=custom bare SKUs must never be rewritten to GitHub SKUs or bypass customRates
    const customCsv = [
      'date,provider,repo,runner_label,minutes,billed_usd',
      '2026-11-10,custom,acme/a,linux-8-cores,100,2.50',
      '2026-11-10,custom,acme/a,linux-arm,100,2.00',
      '2026-11-10,custom,acme/a,windows-arm,100,2.00',
      '2026-11-10,custom,acme/a,linux-slim,100,1.00',
      '2026-11-10,custom,acme/a,myvendor_actions_linux_8_cores,100,3.00',
    ].join('\n') + '\n';

    const parsedCustom = parseBillingCsvTexts(
      [{ label: 'custom.csv', text: customCsv }],
      {
        customRates: {
          'linux-8-cores': 0.01,
          'linux-arm': 0.01,
          'windows-arm': 0.01,
          'linux-slim': 0.005,
          myvendor_actions_linux_8_cores: 0.015,
        },
      },
    );
    const byCustomSku = new Map(parsedCustom.skuSummaries.map((s) => [s.sku, s]));
    expect(byCustomSku.get('linux-8-cores')?.expectedSource).toBe('config');
    expect(byCustomSku.get('linux-8-cores')?.expectedListRate).toBe(0.01);
    expect(byCustomSku.get('linux-8-cores')?.multiplier).toBeCloseTo(2.5, 4);
    expect(byCustomSku.get('linux-8-cores')?.extraUsd).toBe(1.5);
    expect(byCustomSku.get('linux-arm')?.expectedListRate).toBe(0.01);
    expect(byCustomSku.get('windows-arm')?.expectedListRate).toBe(0.01);
    expect(byCustomSku.get('linux-slim')?.expectedListRate).toBe(0.005);
    expect(byCustomSku.get('myvendor_actions_linux_8_cores')?.expectedListRate).toBe(0.015);
    expect(byCustomSku.has('ubuntu-latest-8-cores')).toBe(false);

    // GitHub provider rows still normalize bare and actions_-prefixed SKUs (with anchored actions_ regex)
    const ghCsv = [
      'date,provider,repo,runner_label,minutes,billed_usd',
      '2026-08-31T23:30:00-08:00,ubicloud,acme/app,ubicloud-standard-16-ubuntu-24.04,1000,10.00',
      '2026-06-15,ubicloud,acme/app,ubicloud-premium-8,1000,6.40',
      '2026-11-10,github,acme/app,linux_slim,100,0.20',
      '2026-11-10,github,acme/app,linux_2_core_advanced,100,0.60',
      '2026-11-10,github,acme/app,linux_2_core,100,0.60',
      '2026-11-10,github,acme/app,linux_arm,100,0.50',
      '2026-11-10,github,acme/app,windows_arm,100,1.00',
      '2026-11-10,github,acme/app,linux_8_core_arm64,100,1.40',
      '2026-11-10,github,acme/app,windows_4_core_arm,100,1.40',
      '2026-11-10,github,acme/app,myvendor_actions_linux_8_cores,100,1.00',
      '2026-11-10,ubicloud,acme/app,constructor,10,1.00',
    ].join('\n') + '\n';

    const parsed = parseBillingCsvTexts([{ label: 'surcharges.csv', text: ghCsv }]);
    const ubi16 = parsed.skuSummaries.find((s) => s.sku === 'ubicloud-standard-16')!;
    expect(ubi16.expectedListRate).toBe(0.01);
    expect(ubi16.multiplier).toBeCloseTo(1.0, 4);
    expect(ubi16.extraUsd).toBe(0);

    const prem = parsed.skuSummaries.find((s) => s.sku === 'ubicloud-premium-8')!;
    expect(prem.expectedListRate).toBe(0.004);
    expect(prem.multiplier).toBeCloseTo(1.6, 4);
    expect(prem.extraUsd).toBe(2.4);

    // Explicit customRates['ubicloud-premium-8'] is honored instead of clobbered by standard tier
    const overridden = parseBillingCsvTexts(
      [{ label: 'prem-override.csv', text: 'date,provider,repo,runner_label,minutes,billed_usd\n2026-11-10,ubicloud,acme/app,ubicloud-premium-8,1000,8.00\n' }],
      { customRates: { 'ubicloud-premium-8': 0.008 } },
    );
    expect(overridden.skuSummaries[0]!.expectedSource).toBe('config');
    expect(overridden.skuSummaries[0]!.expectedListRate).toBe(0.008);
    expect(overridden.skuSummaries[0]!.multiplier).toBeCloseTo(1.0, 4);
    expect(overridden.skuSummaries[0]!.extraUsd).toBe(0);

    expect(parsed.skuSummaries.find((s) => s.sku === 'ubuntu-slim')?.expectedListRate).toBe(0.002);
    expect(parsed.skuSummaries.find((s) => s.sku === 'ubuntu-latest')?.expectedListRate).toBe(0.006);
    expect(parsed.skuSummaries.find((s) => s.sku === 'ubuntu-24.04-arm')?.expectedListRate).toBe(0.005);
    expect(parsed.skuSummaries.find((s) => s.sku === 'windows-11-arm')?.expectedListRate).toBe(0.01);
    expect(parsed.skuSummaries.find((s) => s.sku === 'ubuntu-latest-8-cores-arm')?.expectedListRate).toBe(0.014);
    expect(parsed.skuSummaries.find((s) => s.sku === 'windows-latest-4-cores-arm')?.expectedListRate).toBe(0.014);
    expect(parsed.skuSummaries.find((s) => s.sku === 'myvendor_actions_linux_8_cores')?.expectedSource).toBe('unknown');
    const ctor = parsed.skuSummaries.find((s) => s.sku === 'constructor')!;
    expect(ctor.expectedListRate).toBeNull();
    expect(ctor.expectedSource).toBe('unknown');

    // Standard-counterpart customRates baseline applies to ubicloud-premium-* when no exact premium override exists
    const stdCounterpart = parseBillingCsvTexts(
      [{ label: 'std-counterpart.csv', text: 'date,provider,repo,runner_label,minutes,billed_usd\n2026-11-10,ubicloud,acme/app,ubicloud-premium-8,1000,9.00\n' }],
      { customRates: { 'ubicloud-standard-8': 0.0045 } },
    );
    expect(stdCounterpart.skuSummaries[0]!.expectedSource).toBe('config');
    expect(stdCounterpart.skuSummaries[0]!.expectedListRate).toBe(0.0045);
    expect(stdCounterpart.skuSummaries[0]!.multiplier).toBeCloseTo(2.0, 4);
    expect(stdCounterpart.skuSummaries[0]!.extraUsd).toBe(4.5);

    // Non-ISO UTC/tz rollover, non-alphanumeric Ubicloud SKU delimiters, exact Ubicloud SKU on provider=other, and vCPU bounds
    const edgeCsv = [
      'date,provider,repo,runner_label,minutes,billed_usd',
      'Sep 1 2026 UTC,ubicloud,acme/app,"Actions Runner (ubicloud-standard-8)",100,0.50',
      '08/31/2026 23:30:00-08:00,other,acme/app,ubicloud-standard-8,100,0.50',
      '2026-11-10,ubicloud,acme/app,ubicloud-standard-0,10,0.10',
      '2026-11-10,ubicloud,acme/app,ubicloud-standard-99999,10,0.10',
      '2026-11-10,github,acme/app,linux_0_core,10,0.10',
      '2026-11-10,github,acme/app,linux_99999_core,10,0.10',
    ].join('\n') + '\n';
    const parsedEdge = parseBillingCsvTexts([{ label: 'edge.csv', text: edgeCsv }]);
    expect(parsedEdge.rows[0]!.date).toBe('2026-09-01');
    expect(parsedEdge.rows[1]!.date).toBe('2026-09-01');
    const ubiEdge = parsedEdge.skuSummaries.find((s) => s.sku === 'ubicloud-standard-8')!;
    expect(ubiEdge.minutes).toBe(200);
    expect(ubiEdge.expectedListRate).toBe(0.005);
    expect(ubiEdge.multiplier).toBeCloseTo(1.0, 4);
    for (const badSku of ['ubicloud-standard-0', 'ubicloud-standard-99999', 'linux_0_core', 'linux_99999_core']) {
      const s = parsedEdge.skuSummaries.find((x) => x.sku === badSku)!;
      expect(s.expectedListRate).toBeNull();
      expect(s.expectedSource).toBe('unknown');
    }

    // Provider-scoped Ubicloud normalization: custom honors customRates, detached tokens stay unknown, GitHub rows untouched
    const scopedRes = parseBillingCsvTexts(
      [{
        label: 'scoped-ubicloud.csv',
        text: [
          'date,provider,repo,runner_label,minutes,billed_usd',
          '2026-11-10,custom,acme/a,ubicloud-standard-8-dedicated,100,2.00',
          '2026-11-10,other,acme/a,migrated-from-ubicloud standard-8,100,2.00',
          '2026-11-10,github,acme/a,"Actions Runner (ubicloud-standard-8)",100,0.50',
        ].join('\n') + '\n',
      }],
      { customRates: { 'ubicloud-standard-8-dedicated': 0.02 } },
    );
    const customDedicated = scopedRes.skuSummaries.find((s) => s.sku === 'ubicloud-standard-8-dedicated');
    expect(customDedicated?.expectedSource).toBe('config');
    expect(customDedicated?.expectedListRate).toBe(0.02);
    expect(customDedicated?.multiplier).toBeCloseTo(1.0, 4);
    expect(customDedicated?.extraUsd).toBe(0);
    const detached = scopedRes.skuSummaries.find((s) => s.sku === 'migrated-from-ubicloud standard-8');
    expect(detached?.expectedSource).toBe('unknown');
    expect(detached?.expectedListRate).toBeNull();
    expect(scopedRes.rows[2]!.sku).toBe('actions runner (ubicloud-standard-8)');
    const ghWrappedUbi = scopedRes.skuSummaries.find((s) => s.sku === 'actions runner (ubicloud-standard-8)');
    expect(ghWrappedUbi?.expectedSource).toBe('unknown');

    // Out-of-bounds ubicloud-premium-0 never inherits customRates['ubicloud-standard-0']
    const premZeroBilling = parseBillingCsvTexts(
      [{ label: 'prem-zero.csv', text: 'date,provider,repo,runner_label,minutes,billed_usd\n2026-11-10,ubicloud,acme/a,ubicloud-premium-0,10,0.10\n' }],
      { customRates: { 'ubicloud-standard-0': 0.01 } },
    );
    expect(premZeroBilling.skuSummaries[0]!.expectedSource).toBe('unknown');
    expect(premZeroBilling.skuSummaries[0]!.expectedListRate).toBeNull();

    // Unknown month name and invalid offsets fail closed
    for (const bad of ['Foo 1 2026', '2026-09-01T00:00:00+24:00', '2026-09-01T00:00:00-00:60']) {
      expect(() =>
        parseBillingCsvTexts([{ label: 'bad.csv', text: `date,provider,repo,runner_label,minutes,billed_usd\n${bad},ubicloud,acme/app,ubicloud-standard-8,100,0.50\n` }]),
      ).toThrow(/CI_AUDIT_CSV_INVALID|invalid date/i);
    }
  });
});


/** A transport over makeReplayTransport's data that answers through the real HTTP client, with a 502 for every path `fails` names. */
function flakyTransport(data: HistoryTransport, fails: (apiPath: string) => boolean): HistoryTransport {
  return new FetchGitHubTransport({
    token: 'test-tok',
    apiBaseUrl: 'https://api.example.test',
    sleep: async () => {},
    fetchFn: (async (input: string | URL | Request) => {
      const apiPath = String(input).replace('https://api.example.test/', '');
      if (fails(apiPath)) return new Response('Bad Gateway', { status: 502 });
      const res = await data.getJson(apiPath);
      return new Response(JSON.stringify(res.data), { status: res.status, headers: res.headers });
    }) as typeof fetch,
  });
}

describe('run when GitHub fails on some requests', () => {
  const yml = 'name: CI\non: push\njobs:\n  j: { runs-on: ubicloud-standard-4, steps: [{ run: echo hi }] }\n';
  const repo = (firstId: number): ReplayFixtures => ({
    visibility: 'public',
    workflows: [
      { id: 1, name: 'CI', path: '.github/workflows/ci.yml', yaml: yml },
      { id: 2, name: 'Docs', path: '.github/workflows/docs.yml', yaml: yml },
    ],
    runs: Array.from({ length: 4 }, (_, i) => ({
      id: firstId + i, workflow_id: i < 3 ? 1 : 2, path: i < 3 ? '.github/workflows/ci.yml' : '.github/workflows/docs.yml', name: i < 3 ? 'CI' : 'Docs',
      head_sha: `h${i}`, head_branch: 'main', event: 'push', conclusion: 'success',
      created_at: `2026-11-0${i + 2}T10:00:00Z`, run_started_at: `2026-11-0${i + 2}T10:00:00Z`, updated_at: `2026-11-0${i + 2}T10:10:00Z`,
      jobs: [{ id: firstId * 10 + i, name: 'j', conclusion: 'success', started_at: `2026-11-0${i + 2}T10:00:00Z`, completed_at: `2026-11-0${i + 2}T10:10:00Z`, labels: ['ubicloud-standard-4'] }],
    })),
    mergedPrs: [],
    caches: [],
  });
  const audit = (fails: (apiPath: string) => boolean, repos = ['acme/a'], allowPartial = false) => {
    const dir = makeDir('ci-audit-flaky-');
    return runLiveAudit({
      repos, repoRoot: dir, since: '2026-11-01', until: '2026-11-07', todayIsoDate: '2026-11-08', noCache: true, allowPartial,
      transport: flakyTransport(makeReplayTransport({ 'acme/a': repo(10), 'acme/b': repo(50) }), fails),
    });
  };
  const gaps = (res: Awaited<ReturnType<typeof audit>>) => res.report.runtime!.uncovered_ranges.map((u) => `${u.repo} ${u.workflow} ${u.reason}`);

  test('a job page that keeps failing costs only that run', async () => {
    const whole = await audit(() => false);
    const res = await audit((p) => p.includes('/runs/11/attempts/'));
    expect(whole.exitCode).toBe(0);
    expect(res.exitCode).toBe(4);
    expect(res.incompleteCode).toBe('CI_AUDIT_TRUNCATED');
    expect(res.incompleteDetail).toContain('.github/workflows/ci.yml');
    expect(res.incompleteDetail).not.toContain('raise');
    expect(gaps(res)).toEqual(['acme/a .github/workflows/ci.yml api_error']);
    expect(res.report.coverage).toBe('lower_bound');
    expect(res.report.runtime!.total_minutes).toBeGreaterThan(0);
    expect((await audit((p) => p.includes('/runs/11/attempts/'), ['acme/a'], true)).exitCode).toBe(0);
  });

  test('a workflow whose runs cannot be counted or listed is named, and the other one is still measured', async () => {
    for (const perPage of ['per_page=1&', 'per_page=100&']) {
      const res = await audit((p) => p.includes('/workflows/2/runs') && p.includes(perPage));
      expect(res.exitCode).toBe(4);
      expect(gaps(res)).toEqual(['acme/a .github/workflows/docs.yml api_error']);
      expect(res.report.runtime!.total_minutes).toBe(30);
    }
  });

  test('an unread pull request or cache list leaves its check unverified instead of passed', async () => {
    const res = await audit((p) => p.includes('/pulls?') || p.includes('/actions/caches'));
    expect(res.exitCode).toBe(4);
    const status = (id: string) => res.report.checks.find((c) => c.id === id)?.status;
    expect([status('CI-02'), status('CI-03b')]).toEqual(['unverified', 'unverified']);
    expect(res.report.runtime!.total_minutes).toBe(40);
  });

  test('one repository out of reach leaves the others in the report', async () => {
    const res = await audit((p) => p.startsWith('repos/acme/a'), ['acme/a', 'acme/b']);
    expect(res.exitCode).toBe(4);
    expect(gaps(res)).toEqual(['acme/a * api_error']);
    expect(res.incompleteDetail).toContain('acme/a');
    expect(res.report.runtime!.total_minutes).toBe(40);
  });

  test('when GitHub answers nothing, or no workflow can be counted, it stops with the error', async () => {
    await expect(audit(() => true)).rejects.toMatchObject({ code: 'CI_AUDIT_GH_API_ERROR', exitCode: 3 });
    await expect(audit((p) => p.includes('/runs?'))).rejects.toMatchObject({ code: 'CI_AUDIT_GH_API_ERROR', exitCode: 3 });
  });

  test('a refused request still stops it', async () => {
    const data = makeReplayTransport({ 'acme/a': repo(10) });
    const refused: HistoryTransport = {
      async getJson(apiPath: string) {
        if (apiPath.includes('/jobs')) throw new CiAuditError('CI_AUDIT_GH_API_ERROR', 3, 'HTTP 403');
        return data.getJson(apiPath);
      },
    };
    await expect(runLiveAudit({ repos: ['acme/a'], repoRoot: makeDir('ci-audit-refused-'), since: '2026-11-01', until: '2026-11-07', todayIsoDate: '2026-11-08', noCache: true, transport: refused }))
      .rejects.toMatchObject({ exitCode: 3 });
  });
});
