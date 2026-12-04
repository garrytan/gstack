import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bunIsolationArgs } from '../lib/bun-isolation';
import { ciAuditMain } from '../lib/ci-audit/cli';
import { runCi00WeeklyDelta } from '../lib/ci-audit/checks/ci00-weekly-delta';
import { runLiveAudit } from '../lib/ci-audit/runtime';
import { extractSnapshotsFromText, formatSnapshotMarker } from '../lib/ci-audit/snapshot';
import { DEFAULT_THRESHOLDS, type AuditReport, type CiAuditWeeklySnapshot } from '../lib/ci-audit/types';
import type { HistoryTransport, TransportResponse } from '../lib/github-actions-history';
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
      started_at: string;
      completed_at: string;
      labels: string[];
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
        ...(reuseOk ? [] : [{ id: nextJobId++, name: 'suite', conclusion: 'success', started_at: `${day}T18:02:00Z`, completed_at: `${day}T18:16:00Z`, labels: ['ubicloud-standard-8'] }]),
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

  // Sanitized Ubicloud + GitHub billing CSV with exact 1.60x Premium surcharge ($0.00512 vs $0.00320 standard list)
  const csvPath = path.join(repoDir, 'invoice-nov2026.csv');
  fs.writeFileSync(
    csvPath,
    [
      'date,provider,repo,runner_label,minutes,billed_usd,row_type',
      '2026-11-02,ubicloud,acme/sample-ci,ubicloud-premium-8,50000,256.00,usage',
      '2026-11-04,ubicloud,acme/sample-bench,ubicloud-standard-4,10000,16.00,usage',
      '2026-11-05,ubicloud,,ubicloud-standard-8,5000,16.00,unallocated',
      '2026-11-06,ubicloud,,Promo Credit,0,-10.00,credit',
    ].join('\n') + '\n',
  );

  // Prior 4-week baseline snapshots (~180 min / $120/wk vs current week jump -> triggers CI-00!)
  const priorPath = path.join(repoDir, 'prior-snapshots.json');
  const priorSnaps: CiAuditWeeklySnapshot[] = [1, 2, 3, 4].map((w) => ({
    schema_version: 1,
    week_end: `2026-10-${String(w * 7).padStart(2, '0')}`,
    window_days: 7,
    repos: ['acme/sample-ci'],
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

    // Reconciled ledger: Account Total ($278.00) = Matched ($272.00) + Unallocated ($16.00) + Adjustments (-$10.00)
    expect(rt.ledger).toBeDefined();
    expect(rt.ledger!.account_total_usd).toBe(278);
    expect(rt.ledger!.matched_repos_usd).toBe(272);
    expect(rt.ledger!.unallocated_pool_usd).toBe(16);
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

    // CI-01 caught exact 1.60x surcharge ($256 billed vs $160 standard list = +$96)
    const ci01 = report.findings.find((f) => f.id === 'CI-01' && f.file === 'billing-csv')!;
    expect(ci01.severity).toBe('critical');
    expect(ci01.evidence).toContain('1.60x');
    expect(ci01.savings_usd).toBe(96);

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

    // Mathematical invariant: deduplicated savings <= observed total
    const observedMaxUsd = Math.max(rt.estimated_usd, rt.billed_usd ?? 0);
    expect(rt.deduplicated_savings_usd).toBeLessThanOrEqual(observedMaxUsd);
    expect(rt.deduplicated_savings_minutes).toBeLessThanOrEqual(rt.total_minutes);
    expect(rt.deduplicated_savings_usd).toBeGreaterThan(96);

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
            { id: 8001 + i * 2, name: 'suite', conclusion: 'success', started_at: `2026-11-0${i + 1}T10:01:00Z`, completed_at: `2026-11-0${i + 1}T10:05:00Z`, labels: ['ubuntu-24.04'] },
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

    // Tracking-issue lookup must filter strictly to bot-authored issues so external
    // issues carrying the weekly marker cannot poison --prior-snapshots.
    for (const wf of [activeRaw, tplWeeklyRaw]) {
      expect(wf).toContain('author:app/github-actions');
      expect(wf).toContain('github-actions[bot]');
      expect(wf).toContain('if [ -z "$SNAPSHOT_LINE" ] && [ -s "$RUNNER_TEMP/prior-issue.md" ]');
    }

    // Downstream templates must never default to floating main; weekly template ships
    // a fail-loud placeholder until a post-merge release tag exists, and every flag it
    // passes is supported by lib/ci-audit/cli.ts.
    for (const tpl of [tplWeeklyRaw, tplPrRaw]) {
      expect(tpl).not.toMatch(/GSTACK_REF:\s*main\b/);
    }
    expect(tplWeeklyRaw).not.toContain('GSTACK_REF: v1.107.0.0');
    expect(tplWeeklyRaw).toContain('GSTACK_REF: "<pin-to-gstack-release-tag-or-40-char-sha>"');
    expect(tplWeeklyRaw).toContain('exit 2');
    expect(tplPrRaw).toMatch(/GSTACK_REF:\s*v\d+\.\d+/);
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
